//! 按域名匹配的通用请求/响应载荷自动解密引擎（支持整段 `AES-GCM` / `AES-ECB` 与声明式字段信封 `envelope`）。
//!
//! 职责边界与安全不变量：
//! - 内核 100% 通用，不包含任何特定厂商协议硬编码；复杂协议通过声明式 [`ProxyDecryptEnvelope`] 规则扩展；
//! - 密钥仅驻留内存并以 [`Zeroizing`] 托管，自定义 [`std::fmt::Debug`] 绝不打印密钥字节；
//! - 任何错误文案严禁回显密钥内容；
//! - [`extract_and_strip_decrypt_context`] 在转发给上游前强制移除调试密钥 Header（命中规则或默认头均剥离）；
//! - 仅在详情视图计算解密结果，不修改原始抓包密文与 HAR 导出内容。

use crate::models::{ProxyDecryptEnvelope, ProxyDecryptRule, ProxyDecryptedView, ProxyHeaderPair};
use crate::proxy::store::{
    CapturedFlow, MAX_DECOMPRESSED_BODY_BYTES, decode_body_for_display, decompress_body,
    header_value,
};
#[allow(deprecated)]
use aes::cipher::{BlockDecrypt, KeyInit, generic_array::GenericArray};
use aes::{Aes128, Aes192, Aes256};
use aes_gcm::aead::{Aead, Payload, consts::U12};
use aes_gcm::{Aes128Gcm, Aes256Gcm, AesGcm, Nonce};
use base64::Engine;
use flate2::read::GzDecoder;
use http::HeaderMap;
use http::header::HeaderName;
use md5::{Digest, Md5};
use serde::Deserialize;
use serde_json::{Map as JsonMap, Value};
use std::collections::HashMap;
use std::fmt;
use std::io::Read;
use zeroize::Zeroizing;

/// Debug 包透传单次请求对称密钥的默认 HTTP 请求头名。
pub const DEFAULT_DECRYPT_HEADER: &str = "X-Logcat-Studio-Decrypt-Key";
/// 解密 Header 最大允许长度（`64 KiB`）。
const MAX_DECRYPT_HEADER_BYTES: usize = 64 * 1024;
/// 批量嵌套载荷单条请求最多保存的子密钥数量。
const MAX_BATCH_SUB_KEYS: usize = 128;
/// `AES-GCM` nonce（12B）与 authentication tag（16B）长度。
const GCM_NONCE_LEN: usize = 12;
const GCM_TAG_LEN: usize = 16;

type Aes192Gcm = AesGcm<Aes192, U12>;

type ParsedDecryptHeader = (
    Zeroizing<Vec<u8>>,
    Option<String>,
    HashMap<String, Zeroizing<Vec<u8>>>,
);

/// 随单条抓包流保存在内存中的解密上下文（绝不序列化到 IPC 或 HAR）。
#[derive(Clone)]
pub struct FlowDecryptContext {
    pub preset: String,
    pub rule_name: String,
    pub key_source: String,
    pub algo_hint: Option<String>,
    pub envelope: Option<ProxyDecryptEnvelope>,
    pub key: Zeroizing<Vec<u8>>,
    pub sub_keys: HashMap<String, Zeroizing<Vec<u8>>>,
}

impl fmt::Debug for FlowDecryptContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FlowDecryptContext")
            .field("preset", &self.preset)
            .field("rule_name", &self.rule_name)
            .field("key_source", &self.key_source)
            .field("algo_hint", &self.algo_hint)
            .field("has_envelope", &self.envelope.is_some())
            .field("key", &"<redacted>")
            .field("sub_keys_count", &self.sub_keys.len())
            .finish()
    }
}

impl FlowDecryptContext {
    /// 估算该解密上下文占用的堆内存字节数（供 `CapturedFlow::recompute_bytes` 使用）。
    pub fn estimated_bytes(&self) -> usize {
        let sub_bytes: usize = self
            .sub_keys
            .iter()
            .map(|(k, v)| k.len() + v.len() + 48)
            .sum();
        let env_bytes = self
            .envelope
            .as_ref()
            .map(|e| {
                128 + e.req_field.len()
                    + e.res_field.len()
                    + e.algorithm_field.len()
                    + e.res_compress_header.len()
                    + e.res_sign_field.len()
                    + e.res_sign_template.len()
                    + e.batch_array_field.len()
                    + e.batch_id_field.len()
                    + e.batch_cipher_field.len()
                    + e.batch_algorithm_field.len()
                    + e.algorithm_map
                        .iter()
                        .map(|(k, v)| k.len() + v.len() + 32)
                        .sum::<usize>()
            })
            .unwrap_or(0);
        64 + self.preset.len()
            + self.rule_name.len()
            + self.key_source.len()
            + self.algo_hint.as_ref().map(|s| s.len()).unwrap_or(0)
            + env_bytes
            + self.key.len()
            + sub_bytes
    }
}

/// 调试 Header 内的结构化 Base64 JSON 载荷（兼容通用 `alg` 与协议扩展字段别名 `et`）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeaderKeyPayload {
    #[serde(default)]
    #[allow(dead_code)]
    v: Option<u32>,
    #[serde(default, alias = "et")]
    alg: Option<String>,
    key: String,
    #[serde(default)]
    sub_keys: HashMap<String, String>,
}

/// 返回首个启用的域名（及可选路径）匹配的解密规则。
pub fn find_matching_decrypt_rule<'a>(
    host: &str,
    path: &str,
    rules: &'a [ProxyDecryptRule],
) -> Option<&'a ProxyDecryptRule> {
    rules.iter().find(|r| {
        if !r.enabled || !super::server::host_matches_pattern(host, &r.host_pattern) {
            return false;
        }
        let pp = r.path_pattern.trim();
        if pp.is_empty() {
            true
        } else {
            super::rules::url_matches_pattern(path, pp)
        }
    })
}

/// 灵活解码 Base64 字符串（剔除空白后依次尝试标准/无填充/URL-safe 变体）。
pub fn base64_decode_flexible(s: &str) -> Result<Vec<u8>, String> {
    let cleaned: String = s.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    if cleaned.is_empty() {
        return Err("Empty Base64 payload".to_string());
    }
    base64::engine::general_purpose::STANDARD
        .decode(&cleaned)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(&cleaned))
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(&cleaned))
        .or_else(|_| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(&cleaned))
        .map_err(|_| "Invalid Base64 encoding".to_string())
}

/// 解码十六进制字符串（剔除空白与可选 `:`）。
fn hex_decode(s: &str) -> Result<Vec<u8>, String> {
    let cleaned: String = s
        .chars()
        .filter(|c| !c.is_ascii_whitespace() && *c != ':')
        .collect();
    if cleaned.is_empty() || !cleaned.len().is_multiple_of(2) {
        return Err("Invalid hex key length".to_string());
    }
    let mut out = Vec::with_capacity(cleaned.len() / 2);
    let bytes = cleaned.as_bytes();
    for i in (0..bytes.len()).step_by(2) {
        let pair = std::str::from_utf8(&bytes[i..i + 2]).map_err(|_| "Invalid hex key")?;
        let b = u8::from_str_radix(pair, 16).map_err(|_| "Invalid hex key")?;
        out.push(b);
    }
    Ok(out)
}

/// 解析用户或调试 Header 传入的对称密钥（支持 `b64:`、`hex:` 或裸 UTF-8 文本，要求 16/24/32 字节）。
fn parse_key_material(raw: &str) -> Option<Zeroizing<Vec<u8>>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bytes = if let Some(b64) = trimmed.strip_prefix("b64:") {
        base64_decode_flexible(b64).ok()?
    } else if let Some(hex) = trimmed.strip_prefix("hex:") {
        hex_decode(hex).ok()?
    } else {
        trimmed.as_bytes().to_vec()
    };
    if matches!(bytes.len(), 16 | 24 | 32) {
        Some(Zeroizing::new(bytes))
    } else {
        None
    }
}

/// 解析单个 Header 文本为 `(主密钥, 可选算法提示, 可选批量子密钥映射)`。
fn parse_decrypt_header_value(raw: &str) -> Option<ParsedDecryptHeader> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_DECRYPT_HEADER_BYTES {
        return None;
    }
    if let Ok(decoded) = base64_decode_flexible(trimmed)
        && let Ok(text) = std::str::from_utf8(&decoded)
        && let Ok(payload) = serde_json::from_str::<HeaderKeyPayload>(text)
        && let Ok(main_key) = base64_decode_flexible(&payload.key)
        && matches!(main_key.len(), 16 | 24 | 32)
    {
        let mut sub_keys = HashMap::new();
        for (req_id, key_b64) in payload.sub_keys.into_iter().take(MAX_BATCH_SUB_KEYS) {
            let rid = req_id.trim();
            if rid.is_empty() {
                continue;
            }
            if let Ok(sk) = base64_decode_flexible(&key_b64)
                && matches!(sk.len(), 16 | 24 | 32)
            {
                sub_keys.insert(rid.to_string(), Zeroizing::new(sk));
            }
        }
        let algo_hint = payload
            .alg
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        return Some((Zeroizing::new(main_key), algo_hint, sub_keys));
    }

    let key = parse_key_material(trimmed)?;
    Some((key, None, HashMap::new()))
}

/// 标准化规则展示名称（缺省时回退为 `host_pattern`）。
fn effective_rule_name(rule: &ProxyDecryptRule) -> String {
    let n = rule.name.trim();
    if n.is_empty() {
        rule.host_pattern.trim().to_string()
    } else {
        n.to_string()
    }
}

/// 强制剥离默认调试头以及所有启用了 `strip_header` 的规则自定义调试头（跳过显式关闭剥离的当前命中头）。
fn strip_configured_debug_headers(
    rules: &[ProxyDecryptRule],
    headers: &mut HeaderMap,
    skip_header: Option<&str>,
) {
    let should_skip = |name: &str| skip_header.is_some_and(|s| s.eq_ignore_ascii_case(name));
    if !should_skip(DEFAULT_DECRYPT_HEADER) {
        headers.remove(DEFAULT_DECRYPT_HEADER.to_ascii_lowercase().as_str());
    }
    for r in rules {
        if !r.strip_header {
            continue;
        }
        let custom = r.header_name.trim();
        if custom.is_empty() || should_skip(custom) {
            continue;
        }
        if let Ok(hn) = HeaderName::from_bytes(custom.to_ascii_lowercase().as_bytes()) {
            headers.remove(&hn);
        }
    }
}

/// 从请求头中提取解密上下文并按策略强制剥离调试头（转发给上游之前调用）。
///
/// 安全保证：
/// - 即使规则未命中或被临时禁用，也会剥离默认头与所有配置了 `strip_header == true` 的自定义头；
/// - 仅 `key_source == "header"` 时在抓包阶段保存内存上下文；`static` 规则在详情视图按需解密，避免无关请求误标 `decrypted`。
pub fn extract_and_strip_decrypt_context(
    host: &str,
    path: &str,
    rules: &[ProxyDecryptRule],
    headers: &mut HeaderMap,
) -> Option<FlowDecryptContext> {
    let rule = find_matching_decrypt_rule(host, path, rules);
    let Some(rule) = rule else {
        strip_configured_debug_headers(rules, headers, None);
        return None;
    };

    let hdr_name_raw = if rule.header_name.trim().is_empty() {
        DEFAULT_DECRYPT_HEADER
    } else {
        rule.header_name.trim()
    };
    let hdr_name_opt = HeaderName::from_bytes(hdr_name_raw.to_ascii_lowercase().as_bytes()).ok();

    let hdr_value = if rule.key_source == "header" {
        hdr_name_opt
            .as_ref()
            .and_then(|hn| headers.get(hn))
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    } else {
        None
    };

    let skip_header = (!rule.strip_header).then_some(hdr_name_raw);
    strip_configured_debug_headers(rules, headers, skip_header);

    if rule.key_source != "header" {
        return None;
    }

    let raw = hdr_value?;
    let (key, algo_hint, sub_keys) = parse_decrypt_header_value(&raw)?;
    Some(FlowDecryptContext {
        preset: rule.preset.clone(),
        rule_name: effective_rule_name(rule),
        key_source: "header".to_string(),
        algo_hint,
        envelope: rule.envelope.clone(),
        key,
        sub_keys,
    })
}

/// 静态密钥规则查询结果（区分可用上下文与密钥长度/格式错误）。
pub enum StaticDecryptLookup {
    Context(Box<FlowDecryptContext>),
    InvalidKey {
        rule_name: String,
        algorithm: String,
        error: String,
    },
}

/// 为已抓包的记录按当前静态密钥规则构造解密上下文（或明确报告静态密钥格式错误）。
pub fn lookup_static_decrypt_context(
    host: &str,
    path: &str,
    rules: &[ProxyDecryptRule],
) -> Option<StaticDecryptLookup> {
    let rule = find_matching_decrypt_rule(host, path, rules)?;
    if rule.key_source != "static" {
        return None;
    }
    let Some(key) = parse_key_material(&rule.static_key) else {
        let algorithm = match rule.preset.as_str() {
            "aes_ecb" => "AES-ECB",
            "envelope" => "Envelope",
            _ => "AES-GCM",
        }
        .to_string();
        return Some(StaticDecryptLookup::InvalidKey {
            rule_name: effective_rule_name(rule),
            algorithm,
            error: "Invalid static AES key (expected 16, 24, or 32 bytes; supports UTF-8, hex: or b64:)"
                .to_string(),
        });
    };
    Some(StaticDecryptLookup::Context(Box::new(FlowDecryptContext {
        preset: rule.preset.clone(),
        rule_name: effective_rule_name(rule),
        key_source: "static".to_string(),
        algo_hint: None,
        envelope: rule.envelope.clone(),
        key,
        sub_keys: HashMap::new(),
    })))
}

/// 解密前置 12 字节随机 Nonce、后置 16 字节 Tag、无 AAD 的 `AES-GCM` 密文。
#[allow(deprecated)]
pub fn aes_gcm_decrypt_appended_nonce(
    key: &[u8],
    cipher_with_nonce: &[u8],
) -> Result<Vec<u8>, String> {
    if cipher_with_nonce.len() < GCM_NONCE_LEN + GCM_TAG_LEN {
        return Err("Ciphertext too short for AES-GCM (expected >= 28 bytes)".to_string());
    }
    let (nonce_bytes, ct_and_tag) = cipher_with_nonce.split_at(GCM_NONCE_LEN);
    let nonce = Nonce::from_slice(nonce_bytes);
    let payload = Payload {
        msg: ct_and_tag,
        aad: &[],
    };
    let res = match key.len() {
        16 => {
            let cipher = Aes128Gcm::new_from_slice(key).map_err(|_| "Invalid AES-128 key")?;
            cipher.decrypt(nonce, payload)
        }
        24 => {
            let cipher = Aes192Gcm::new_from_slice(key).map_err(|_| "Invalid AES-192 key")?;
            cipher.decrypt(nonce, payload)
        }
        32 => {
            let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "Invalid AES-256 key")?;
            cipher.decrypt(nonce, payload)
        }
        _ => return Err("Unsupported AES key length (expected 16, 24, or 32 bytes)".to_string()),
    };
    res.map_err(|_| "AES-GCM decryption or authentication failed".to_string())
}

/// 逐块执行 `AES/ECB/PKCS5Padding`（PKCS#7）解密并校验剥离填充。
#[allow(deprecated)]
pub fn aes_ecb_pkcs7_decrypt(key: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    if ciphertext.is_empty() || !ciphertext.len().is_multiple_of(16) {
        return Err("Ciphertext length must be a non-zero multiple of 16 bytes".to_string());
    }
    let mut buf = ciphertext.to_vec();
    match key.len() {
        16 => {
            let cipher = Aes128::new_from_slice(key).map_err(|_| "Invalid AES-128 key")?;
            for chunk in buf.as_chunks_mut::<16>().0 {
                cipher.decrypt_block(GenericArray::from_mut_slice(chunk));
            }
        }
        24 => {
            let cipher = Aes192::new_from_slice(key).map_err(|_| "Invalid AES-192 key")?;
            for chunk in buf.as_chunks_mut::<16>().0 {
                cipher.decrypt_block(GenericArray::from_mut_slice(chunk));
            }
        }
        32 => {
            let cipher = Aes256::new_from_slice(key).map_err(|_| "Invalid AES-256 key")?;
            for chunk in buf.as_chunks_mut::<16>().0 {
                cipher.decrypt_block(GenericArray::from_mut_slice(chunk));
            }
        }
        _ => return Err("Unsupported AES key length (expected 16, 24, or 32 bytes)".to_string()),
    }

    let pad = *buf.last().ok_or("Empty decrypted buffer")? as usize;
    if pad == 0 || pad > 16 || pad > buf.len() {
        return Err("Invalid PKCS#7 padding in decrypted AES-ECB data".to_string());
    }
    if buf[buf.len() - pad..].iter().any(|&b| b as usize != pad) {
        return Err("Invalid PKCS#7 padding bytes in decrypted AES-ECB data".to_string());
    }
    buf.truncate(buf.len() - pad);
    Ok(buf)
}

/// 在大小上限保护下执行 GZIP 解压，返回 `(解压结果, 是否因超出上限被截断)`。
fn gunzip_bounded(data: &[u8], max_bytes: usize) -> Result<(Vec<u8>, bool), String> {
    let mut decoder = GzDecoder::new(data);
    let mut out = Vec::new();
    decoder
        .by_ref()
        .take(max_bytes.saturating_add(1) as u64)
        .read_to_end(&mut out)
        .map_err(|e| format!("GZIP decompression failed: {e}"))?;
    let truncated = out.len() > max_bytes;
    if truncated {
        out.truncate(max_bytes);
    }
    Ok((out, truncated))
}

/// 解码 `application/x-www-form-urlencoded` 参数组件（`+` 转空格，支持 UTF-8 `%XX`）。
fn decode_form_component(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3])
                    && let Ok(val) = u8::from_str_radix(hex, 16)
                {
                    out.push(val);
                    i += 3;
                    continue;
                }
                out.push(b'%');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 解析表单或查询串为有序键值对列表。
fn parse_form_pairs(body: &str) -> Vec<(String, String)> {
    body.split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            (decode_form_component(k), decode_form_component(v))
        })
        .collect()
}

fn find_form_value<'a>(pairs: &'a [(String, String)], key: &str) -> Option<&'a str> {
    pairs
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
}

fn json_value_to_plain_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// 将算法名归一化为 `"aes_gcm"` 或 `"aes_ecb"`。
fn normalize_algo(raw: &str) -> &'static str {
    if raw.trim().eq_ignore_ascii_case("aes_ecb") {
        "aes_ecb"
    } else {
        "aes_gcm"
    }
}

/// 根据字段值与声明式映射表解析最终对称算法及展示标签。
fn resolve_algorithm(
    field_val: Option<&str>,
    env: &ProxyDecryptEnvelope,
) -> (&'static str, String) {
    let field_name = env.algorithm_field.trim();
    if let Some(val) = field_val.map(str::trim).filter(|s| !s.is_empty())
        && let Some(mapped) = env.algorithm_map.get(val)
    {
        let canonical = normalize_algo(mapped);
        let base = if canonical == "aes_ecb" {
            "AES-ECB"
        } else {
            "AES-GCM"
        };
        let label = if field_name.is_empty() {
            base.to_string()
        } else {
            format!("{base} ({field_name}={val})")
        };
        return (canonical, label);
    }
    let canonical = normalize_algo(&env.algorithm);
    let base = if canonical == "aes_ecb" {
        "AES-ECB"
    } else {
        "AES-GCM"
    };
    (canonical, base.to_string())
}

/// 根据算法标识执行 Base64 解码与对称解密。
fn decrypt_by_algo(b64_cipher: &str, algo: &str, key: &[u8]) -> Result<Vec<u8>, String> {
    let cipher_bytes = base64_decode_flexible(b64_cipher)?;
    if algo == "aes_ecb" {
        aes_ecb_pkcs7_decrypt(key, &cipher_bytes)
    } else {
        aes_gcm_decrypt_appended_nonce(key, &cipher_bytes)
    }
}

/// 将解密后明文封装为前端展示用的 `ProxyDecodedBody`（优先 Pretty JSON，并透传截断标志）。
fn make_decrypted_body(plain_bytes: &[u8], truncated: bool) -> crate::models::ProxyDecodedBody {
    if !truncated
        && let Ok(text) = std::str::from_utf8(plain_bytes)
        && let Ok(val) = serde_json::from_str::<Value>(text)
        && let Ok(pretty) = serde_json::to_string_pretty(&val)
    {
        return decode_body_for_display(pretty.as_bytes(), "application/json", None, false);
    }
    decode_body_for_display(plain_bytes, "text/plain; charset=utf-8", None, truncated)
}

fn json_scalar_to_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => (!s.is_empty()).then(|| s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

/// 按模板渲染待验签字符串（支持 `{{key}}` 与响应 JSON 任意顶层 `{{field}}` 占位符）。
fn render_sign_template(
    template: &str,
    obj: &JsonMap<String, Value>,
    key_str: &str,
) -> Option<String> {
    let mut out = String::with_capacity(template.len() + 64);
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let end = after.find("}}")?;
        let token = after[..end].trim();
        if token == "key" {
            out.push_str(key_str);
        } else {
            let val = obj.get(token)?;
            out.push_str(&json_value_to_plain_string(val));
        }
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    Some(out)
}

/// 按声明式模板计算 MD5 验签结果（忽略大小写）。
fn verify_envelope_sign(
    obj: &JsonMap<String, Value>,
    env: &ProxyDecryptEnvelope,
    key: &[u8],
) -> Option<bool> {
    let sign_field = env.res_sign_field.trim();
    let sign_tpl = env.res_sign_template.trim();
    if sign_field.is_empty() || sign_tpl.is_empty() {
        return None;
    }
    let actual = obj.get(sign_field)?.as_str()?;
    if actual.is_empty() {
        return None;
    }
    let key_str = std::str::from_utf8(key).ok()?;
    let plain = render_sign_template(sign_tpl, obj, key_str)?;
    let digest = Md5::digest(plain.as_bytes());
    let expected = format!("{digest:x}");
    Some(actual.eq_ignore_ascii_case(&expected))
}

/// 展开外层解密 JSON 中声明的批量子载荷数组。
fn expand_envelope_batch_items(
    obj: &mut JsonMap<String, Value>,
    env: &ProxyDecryptEnvelope,
    outer_algo: &str,
    sub_keys: &HashMap<String, Zeroizing<Vec<u8>>>,
) -> Option<(usize, usize)> {
    let arr_field = env.batch_array_field.trim();
    let id_field = env.batch_id_field.trim();
    let cipher_field = env.batch_cipher_field.trim();
    if arr_field.is_empty() || id_field.is_empty() || cipher_field.is_empty() {
        return None;
    }
    let algo_field = env.batch_algorithm_field.trim();
    let items = obj.get_mut(arr_field).and_then(Value::as_array_mut)?;
    if items.is_empty() {
        return None;
    }
    let total = items.len();
    let mut decrypted_count = 0usize;
    for item in items.iter_mut() {
        let Some(item_obj) = item.as_object_mut() else {
            continue;
        };
        let Some(sub_id) = item_obj.get(id_field).and_then(json_scalar_to_string) else {
            continue;
        };
        let Some(sub_key) = sub_keys.get(&sub_id) else {
            continue;
        };
        let Some(cipher_str) = item_obj
            .get(cipher_field)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
        else {
            continue;
        };
        let sub_algo = if !algo_field.is_empty()
            && let Some(val) = item_obj.get(algo_field).and_then(json_scalar_to_string)
            && let Some(mapped) = env.algorithm_map.get(val.trim())
        {
            normalize_algo(mapped)
        } else {
            outer_algo
        };
        if let Ok(plain_bytes) = decrypt_by_algo(&cipher_str, sub_algo, sub_key)
            && let Ok(plain_str) = String::from_utf8(plain_bytes)
        {
            let replacement =
                serde_json::from_str::<Value>(&plain_str).unwrap_or(Value::String(plain_str));
            item_obj.insert(cipher_field.to_string(), replacement);
            decrypted_count += 1;
        }
    }
    Some((decrypted_count, total))
}

/// 从请求体、查询参数、请求头或上下文提示中按信封配置提取 `(密文, 动态算法字段值)`。
fn extract_req_envelope_parts(
    flow: &CapturedFlow,
    ctx: &FlowDecryptContext,
    env: &ProxyDecryptEnvelope,
) -> (Option<String>, Option<String>) {
    let req_enc = header_value(&flow.req_headers, "content-encoding");
    let (req_decoded, _) = decompress_body(&flow.req_body, req_enc);
    let req_text = std::str::from_utf8(&req_decoded).ok().unwrap_or("");
    let req_field = env.req_field.trim();
    let algo_field = env.algorithm_field.trim();

    let (cipher_opt, mut algo_val) = match env.req_source.as_str() {
        "form" if !req_field.is_empty() => {
            let pairs = parse_form_pairs(req_text);
            let cipher = find_form_value(&pairs, req_field)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let algo = (!algo_field.is_empty())
                .then(|| find_form_value(&pairs, algo_field).map(str::to_string))
                .flatten();
            (cipher, algo)
        }
        "json" if !req_field.is_empty() => {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(req_text) {
                let cipher = map
                    .get(req_field)
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let algo = (!algo_field.is_empty())
                    .then(|| map.get(algo_field).map(json_value_to_plain_string))
                    .flatten();
                (cipher, algo)
            } else {
                (None, None)
            }
        }
        "body" => {
            let trimmed = req_text.trim();
            ((!trimmed.is_empty()).then(|| trimmed.to_string()), None)
        }
        _ => (None, None),
    };

    if algo_val.is_none() && !algo_field.is_empty() {
        if let Some((_, query)) = flow.summary.path.split_once('?') {
            let q_pairs = parse_form_pairs(query);
            algo_val = find_form_value(&q_pairs, algo_field).map(str::to_string);
        }
        if algo_val.is_none() {
            algo_val = header_value(&flow.req_headers, algo_field).map(str::to_string);
        }
    }
    if algo_val.is_none() {
        algo_val = ctx.algo_hint.clone();
    }

    (cipher_opt, algo_val)
}

/// 执行通用声明式字段信封解密（覆盖表单/JSON/整段请求、动态算法映射、MD5 模板验签、GZIP 解压与批量嵌套展开）。
fn decrypt_envelope_flow(
    flow: &CapturedFlow,
    ctx: &FlowDecryptContext,
    env: &ProxyDecryptEnvelope,
) -> (Option<ProxyDecryptedView>, Option<ProxyDecryptedView>) {
    let (req_cipher, algo_val) = extract_req_envelope_parts(flow, ctx, env);
    let (algo, algo_label) = resolve_algorithm(algo_val.as_deref(), env);

    let req_decrypted =
        req_cipher.map(
            |cipher_str| match decrypt_by_algo(&cipher_str, algo, &ctx.key) {
                Ok(plain_bytes) => {
                    let mut batch_decrypted_count = None;
                    let mut batch_total_count = None;
                    let final_body = if let Ok(text) = std::str::from_utf8(&plain_bytes)
                        && let Ok(mut json_val) = serde_json::from_str::<Value>(text)
                    {
                        if let Some(obj) = json_val.as_object_mut()
                            && let Some((dec_n, tot_n)) =
                                expand_envelope_batch_items(obj, env, algo, &ctx.sub_keys)
                        {
                            batch_decrypted_count = Some(dec_n);
                            batch_total_count = Some(tot_n);
                        }
                        match serde_json::to_string_pretty(&json_val) {
                            Ok(pretty) => decode_body_for_display(
                                pretty.as_bytes(),
                                "application/json",
                                None,
                                false,
                            ),
                            Err(_) => make_decrypted_body(&plain_bytes, false),
                        }
                    } else {
                        make_decrypted_body(&plain_bytes, false)
                    };
                    ProxyDecryptedView {
                        status: "ok".to_string(),
                        rule_name: ctx.rule_name.clone(),
                        algorithm: algo_label.clone(),
                        signature_valid: None,
                        gunzipped: false,
                        batch_decrypted_count,
                        batch_total_count,
                        body: Some(final_body),
                        error: None,
                    }
                }
                Err(err) => ProxyDecryptedView {
                    status: "error".to_string(),
                    rule_name: ctx.rule_name.clone(),
                    algorithm: algo_label.clone(),
                    signature_valid: None,
                    gunzipped: false,
                    batch_decrypted_count: None,
                    batch_total_count: None,
                    body: None,
                    error: Some(err),
                },
            },
        );

    let res_decrypted = decrypt_envelope_response(flow, ctx, env, algo, &algo_label);
    (req_decrypted, res_decrypted)
}

/// 解密声明式信封响应（支持 JSON 字段提取 / 整段正文、MD5 模板验签与指定响应头触发 GZIP 解压）。
fn decrypt_envelope_response(
    flow: &CapturedFlow,
    ctx: &FlowDecryptContext,
    env: &ProxyDecryptEnvelope,
    algo: &str,
    algo_label: &str,
) -> Option<ProxyDecryptedView> {
    if flow.res_body.is_empty() {
        return None;
    }
    let res_enc = header_value(&flow.res_headers, "content-encoding");
    let (res_decoded, _) = decompress_body(&flow.res_body, res_enc);
    let res_text = std::str::from_utf8(&res_decoded).ok()?;

    let (cipher_str, signature_valid) = match env.res_source.as_str() {
        "json" => {
            let res_field = env.res_field.trim();
            if res_field.is_empty() {
                return None;
            }
            let json_val: Value = serde_json::from_str(res_text).ok()?;
            let obj = json_val.as_object()?;
            let cipher = obj.get(res_field)?.as_str()?;
            if cipher.is_empty() {
                return None;
            }
            let sig = verify_envelope_sign(obj, env, &ctx.key);
            (cipher.to_string(), sig)
        }
        "body" => {
            let trimmed = res_text.trim();
            if trimmed.is_empty() {
                return None;
            }
            (trimmed.to_string(), None)
        }
        _ => return None,
    };

    match decrypt_by_algo(&cipher_str, algo, &ctx.key) {
        Ok(plain_bytes) => {
            let compress_hdr = env.res_compress_header.trim();
            let needs_gunzip = !compress_hdr.is_empty()
                && header_value(&flow.res_headers, compress_hdr)
                    .is_some_and(|v| v.to_ascii_lowercase().contains("gzip"));
            let (final_bytes, gunzipped, gz_truncated) = if needs_gunzip {
                match gunzip_bounded(&plain_bytes, MAX_DECOMPRESSED_BODY_BYTES) {
                    Ok((uz, truncated)) => (uz, true, truncated),
                    Err(err) => {
                        return Some(ProxyDecryptedView {
                            status: "error".to_string(),
                            rule_name: ctx.rule_name.clone(),
                            algorithm: algo_label.to_string(),
                            signature_valid,
                            gunzipped: false,
                            batch_decrypted_count: None,
                            batch_total_count: None,
                            body: None,
                            error: Some(err),
                        });
                    }
                }
            } else {
                (plain_bytes, false, false)
            };
            Some(ProxyDecryptedView {
                status: "ok".to_string(),
                rule_name: ctx.rule_name.clone(),
                algorithm: algo_label.to_string(),
                signature_valid,
                gunzipped,
                batch_decrypted_count: None,
                batch_total_count: None,
                body: Some(make_decrypted_body(&final_bytes, gz_truncated)),
                error: None,
            })
        }
        Err(err) => Some(ProxyDecryptedView {
            status: "error".to_string(),
            rule_name: ctx.rule_name.clone(),
            algorithm: algo_label.to_string(),
            signature_valid,
            gunzipped: false,
            batch_decrypted_count: None,
            batch_total_count: None,
            body: None,
            error: Some(err),
        }),
    }
}

/// 解密通用 Base64 `AES-GCM` 或 `AES-ECB` 整段正文。
fn decrypt_generic_body(
    raw: &[u8],
    headers: &[ProxyHeaderPair],
    ctx: &FlowDecryptContext,
) -> Option<ProxyDecryptedView> {
    if raw.is_empty() {
        return None;
    }
    let enc = header_value(headers, "content-encoding");
    let (decoded, _) = decompress_body(raw, enc);
    let text = std::str::from_utf8(&decoded).ok()?.trim();
    if text.is_empty() {
        return None;
    }
    let is_ecb = ctx.preset == "aes_ecb";
    let algo_label = if is_ecb { "AES-ECB" } else { "AES-GCM" }.to_string();
    let res = base64_decode_flexible(text).and_then(|bytes| {
        if is_ecb {
            aes_ecb_pkcs7_decrypt(&ctx.key, &bytes)
        } else {
            aes_gcm_decrypt_appended_nonce(&ctx.key, &bytes)
        }
    });
    match res {
        Ok(plain_bytes) => Some(ProxyDecryptedView {
            status: "ok".to_string(),
            rule_name: ctx.rule_name.clone(),
            algorithm: algo_label,
            signature_valid: None,
            gunzipped: false,
            batch_decrypted_count: None,
            batch_total_count: None,
            body: Some(make_decrypted_body(&plain_bytes, false)),
            error: None,
        }),
        Err(err) => Some(ProxyDecryptedView {
            status: "error".to_string(),
            rule_name: ctx.rule_name.clone(),
            algorithm: algo_label,
            signature_valid: None,
            gunzipped: false,
            batch_decrypted_count: None,
            batch_total_count: None,
            body: None,
            error: Some(err),
        }),
    }
}

/// 对单条抓包流的请求体与响应体执行解密并返回双端预览视图。
pub fn decrypt_flow_bodies(
    flow: &CapturedFlow,
    ctx: &FlowDecryptContext,
) -> (Option<ProxyDecryptedView>, Option<ProxyDecryptedView>) {
    match ctx.preset.as_str() {
        "envelope" => ctx
            .envelope
            .as_ref()
            .map(|env| decrypt_envelope_flow(flow, ctx, env))
            .unwrap_or((None, None)),
        "aes_gcm" | "aes_ecb" => (
            decrypt_generic_body(&flow.req_body, &flow.req_headers, ctx),
            decrypt_generic_body(&flow.res_body, &flow.res_headers, ctx),
        ),
        _ => (None, None),
    }
}
