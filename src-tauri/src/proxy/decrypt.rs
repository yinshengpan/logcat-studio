//! 按域名匹配的通用请求/响应载荷自动解密引擎（支持整段 `AES-GCM` / `AES-ECB` 与声明式字段信封 `envelope`）。
//!
//! 职责边界与安全不变量：
//! - 内核 100% 通用，不包含任何特定厂商协议硬编码；复杂协议通过声明式 [`ProxyDecryptEnvelope`] 规则扩展；
//! - 密钥仅驻留内存并以 [`Zeroizing`] 托管，自定义 [`std::fmt::Debug`] 绝不打印密钥字节；
//! - 任何错误文案与诊断提示严禁回显密钥内容或原始 Debug Header 内容；
//! - [`extract_and_strip_decrypt_context`] 在转发给上游前强制移除调试密钥 Header（命中规则或默认头均剥离）；
//! - 仅在详情视图或摘要缓存计算解密结果，不修改原始抓包密文与 HAR 导出内容。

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
use serde_json::Value;
use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::fmt;
use std::hash::{Hash, Hasher};
use std::io::Read;
use zeroize::Zeroizing;

/// Debug 包透传单次请求对称密钥的默认 HTTP 请求头名。
pub const DEFAULT_DECRYPT_HEADER: &str = "X-Logcat-Studio-Decrypt-Key";
/// 解密 Header 最大允许长度（`64 KiB`）。
const MAX_DECRYPT_HEADER_BYTES: usize = 64 * 1024;
/// 批量嵌套载荷单条请求最多保存的子密钥数量。
const MAX_BATCH_SUB_KEYS: usize = 128;
/// 批量嵌套载荷错误明细最多保留条数。
const MAX_BATCH_ERRORS: usize = 20;
/// 列表展示摘要标签的最大字符长度。
const MAX_DECRYPT_LABEL_CHARS: usize = 96;
/// `AES-GCM` nonce（12B）与 authentication tag（16B）长度。
const GCM_NONCE_LEN: usize = 12;
const GCM_TAG_LEN: usize = 16;

type Aes192Gcm = AesGcm<Aes192, U12>;

struct ParsedDecryptHeader {
    key: Zeroizing<Vec<u8>>,
    algo_hint: Option<String>,
    sub_keys: HashMap<String, Zeroizing<Vec<u8>>>,
    warnings: Vec<String>,
}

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
    /// Debug Header 存在但解析失败时的安全错误说明（不包含 Header 原文与密钥）
    pub header_error: Option<String>,
    /// 解析 Header 时产生的非致命提示（如 subKeys 超限）
    pub warnings: Vec<String>,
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
            .field("has_header_error", &self.header_error.is_some())
            .field("warnings_count", &self.warnings.len())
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
        let warn_bytes: usize = self.warnings.iter().map(|s| s.len() + 24).sum();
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
                    + e.label_fields.len()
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
            + self.header_error.as_ref().map(|s| s.len()).unwrap_or(0)
            + env_bytes
            + self.key.len()
            + sub_bytes
            + warn_bytes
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

/// 批量子载荷展开结果汇总。
struct BatchExpandResult {
    decrypted: usize,
    total: usize,
    errors: Vec<String>,
}

/// 计算当前解密规则集合的确定性指纹，用于流详情解密缓存自动失效。
pub fn compute_rules_signature(rules: &[ProxyDecryptRule]) -> u64 {
    let mut hasher = DefaultHasher::new();
    rules.len().hash(&mut hasher);
    for r in rules {
        r.id.hash(&mut hasher);
        r.enabled.hash(&mut hasher);
        r.host_pattern.hash(&mut hasher);
        r.path_pattern.hash(&mut hasher);
        r.preset.hash(&mut hasher);
        r.key_source.hash(&mut hasher);
        r.header_name.hash(&mut hasher);
        r.static_key.hash(&mut hasher);
        r.strip_header.hash(&mut hasher);
        if let Some(e) = r.envelope.as_ref() {
            1u8.hash(&mut hasher);
            e.req_source.hash(&mut hasher);
            e.req_field.hash(&mut hasher);
            e.res_source.hash(&mut hasher);
            e.res_field.hash(&mut hasher);
            e.algorithm.hash(&mut hasher);
            e.algorithm_field.hash(&mut hasher);
            let mut entries: Vec<(&String, &String)> = e.algorithm_map.iter().collect();
            entries.sort_by(|a, b| a.0.cmp(b.0));
            entries.hash(&mut hasher);
            e.res_compress_header.hash(&mut hasher);
            e.res_sign_field.hash(&mut hasher);
            e.res_sign_template.hash(&mut hasher);
            e.batch_array_field.hash(&mut hasher);
            e.batch_id_field.hash(&mut hasher);
            e.batch_cipher_field.hash(&mut hasher);
            e.batch_algorithm_field.hash(&mut hasher);
            e.label_fields.hash(&mut hasher);
        } else {
            0u8.hash(&mut hasher);
        }
    }
    hasher.finish()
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

/// 解析对称密钥材料（支持 `b64:`、`hex:`、可选裸 Base64 回退与裸 UTF-8，要求 16/24/32 字节）。
fn parse_key_material_flexible(
    raw: &str,
    try_raw_base64: bool,
) -> Result<Zeroizing<Vec<u8>>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Empty AES key".to_string());
    }
    let bytes = if let Some(b64) = trimmed.strip_prefix("b64:") {
        base64_decode_flexible(b64).map_err(|_| "Invalid b64: AES key encoding".to_string())?
    } else if let Some(hex) = trimmed.strip_prefix("hex:") {
        hex_decode(hex).map_err(|_| "Invalid hex: AES key encoding".to_string())?
    } else if try_raw_base64 {
        if let Ok(decoded) = base64_decode_flexible(trimmed)
            && matches!(decoded.len(), 16 | 24 | 32)
        {
            decoded
        } else {
            trimmed.as_bytes().to_vec()
        }
    } else {
        trimmed.as_bytes().to_vec()
    };
    if matches!(bytes.len(), 16 | 24 | 32) {
        Ok(Zeroizing::new(bytes))
    } else {
        Err(format!(
            "Invalid AES key length: got {} bytes (expected 16, 24, or 32 bytes)",
            bytes.len()
        ))
    }
}

/// 解析用户或调试 Header 传入的对称密钥（支持 `b64:`、`hex:` 或裸 UTF-8 文本）。
fn parse_key_material(raw: &str) -> Option<Zeroizing<Vec<u8>>> {
    parse_key_material_flexible(raw, false).ok()
}

/// 解析单个 Header 文本为结构化解密信息，失败时返回不含密钥内容的诊断错误。
fn parse_decrypt_header_value(raw: &str) -> Result<ParsedDecryptHeader, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Decrypt header is empty".to_string());
    }
    if trimmed.len() > MAX_DECRYPT_HEADER_BYTES {
        return Err(format!(
            "Decrypt header exceeds {} KiB limit",
            MAX_DECRYPT_HEADER_BYTES / 1024
        ));
    }

    // 优先尝试解析 Base64 包裹的 JSON 结构载荷（支持携带 alg/et 与批量 subKeys）
    if let Ok(decoded) = base64_decode_flexible(trimmed)
        && let Ok(text) = std::str::from_utf8(&decoded)
        && text.trim_start().starts_with('{')
    {
        let payload: HeaderKeyPayload = serde_json::from_str(text)
            .map_err(|_| "Invalid JSON structure inside decrypt header".to_string())?;
        let main_key = parse_key_material_flexible(&payload.key, true)
            .map_err(|e| format!("Invalid header main key: {e}"))?;
        let mut warnings = Vec::new();
        let total_sub_keys = payload.sub_keys.len();
        if total_sub_keys > MAX_BATCH_SUB_KEYS {
            warnings.push(format!(
                "Header subKeys ({total_sub_keys}) exceeded limit {MAX_BATCH_SUB_KEYS}; extra entries ignored"
            ));
        }
        let mut sub_keys = HashMap::new();
        let mut skipped_sub = 0usize;
        for (req_id, key_raw) in payload.sub_keys.into_iter().take(MAX_BATCH_SUB_KEYS) {
            let rid = req_id.trim();
            if rid.is_empty() {
                skipped_sub += 1;
                continue;
            }
            match parse_key_material_flexible(&key_raw, true) {
                Ok(sk) => {
                    sub_keys.insert(rid.to_string(), sk);
                }
                Err(_) => {
                    skipped_sub += 1;
                }
            }
        }
        if skipped_sub > 0 {
            warnings.push(format!(
                "Skipped {skipped_sub} invalid subKey entry(ies) in decrypt header"
            ));
        }
        let algo_hint = payload
            .alg
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        return Ok(ParsedDecryptHeader {
            key: main_key,
            algo_hint,
            sub_keys,
            warnings,
        });
    }

    let key = parse_key_material_flexible(trimmed, false).map_err(|e| {
        format!("Invalid decrypt header key (supports UTF-8, hex:, b64: or Base64 JSON): {e}")
    })?;
    Ok(ParsedDecryptHeader {
        key,
        algo_hint: None,
        sub_keys: HashMap::new(),
        warnings: Vec::new(),
    })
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
pub(crate) fn strip_configured_debug_headers(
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
/// - 仅 `key_source == "header"` 时在抓包阶段保存内存上下文；`static` 规则在详情视图/列表摘要按需匹配，避免无关请求误标 `decrypted`；
/// - 若请求头存在但解析失败，返回携带 `header_error` 的上下文（不回显密钥内容），使列表与详情能显式提示原因。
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
    match parse_decrypt_header_value(&raw) {
        Ok(parsed) => Some(FlowDecryptContext {
            preset: rule.preset.clone(),
            rule_name: effective_rule_name(rule),
            key_source: "header".to_string(),
            algo_hint: parsed.algo_hint,
            envelope: rule.envelope.clone(),
            key: parsed.key,
            sub_keys: parsed.sub_keys,
            header_error: None,
            warnings: parsed.warnings,
        }),
        Err(err) => Some(FlowDecryptContext {
            preset: rule.preset.clone(),
            rule_name: effective_rule_name(rule),
            key_source: "header".to_string(),
            algo_hint: None,
            envelope: rule.envelope.clone(),
            key: Zeroizing::new(Vec::new()),
            sub_keys: HashMap::new(),
            header_error: Some(err),
            warnings: Vec::new(),
        }),
    }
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
        header_error: None,
        warnings: Vec::new(),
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

/// 判断字节切片是否具备 GZIP 魔数（`0x1F 0x8B`）。
#[inline]
fn is_gzip_magic(data: &[u8]) -> bool {
    data.len() >= 2 && data[0] == 0x1f && data[1] == 0x8b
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

/// 按需扫描表单或查询串中的单个键，避免对大型表单做全量解码分配。
fn find_form_value_lazy(raw: &str, target_key: &str) -> Option<String> {
    for pair in raw.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        // 仅当未包含编码符号时直接比对字节，避免多余解码
        let matched = if !k.contains('%') && !k.contains('+') {
            k == target_key
        } else {
            decode_form_component(k) == target_key
        };
        if matched {
            return Some(decode_form_component(v));
        }
    }
    None
}

/// 将逗号分隔的候选字段配置拆分为去空白列表。
fn split_field_candidates(raw: &str) -> Vec<&str> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect()
}

/// 在 JSON 值中按路径查找（优先精确键匹配，再按 `.` 分隔嵌套路径逐级查找）。
fn lookup_json_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    if let Some(v) = root.as_object().and_then(|m| m.get(path)) {
        return Some(v);
    }
    if !path.contains('.') {
        return None;
    }
    let mut cur = root;
    for seg in path.split('.').map(str::trim).filter(|s| !s.is_empty()) {
        cur = cur.as_object()?.get(seg)?;
    }
    Some(cur)
}

/// 在可变 JSON 值中按路径查找目标数组或节点（优先精确键匹配，再按 `.` 分隔嵌套路径）。
fn lookup_json_path_mut<'a>(root: &'a mut Value, path: &str) -> Option<&'a mut Value> {
    if let Some(map) = root.as_object()
        && map.contains_key(path)
    {
        return root.as_object_mut()?.get_mut(path);
    }
    if !path.contains('.') {
        return None;
    }
    let mut cur = root;
    for seg in path.split('.').map(str::trim).filter(|s| !s.is_empty()) {
        cur = cur.as_object_mut()?.get_mut(seg)?;
    }
    Some(cur)
}

/// 在 JSON 值中依次尝试逗号分隔的多个候选字段/路径，返回首个命中的节点。
fn lookup_json_candidates<'a>(root: &'a Value, raw_candidates: &str) -> Option<&'a Value> {
    for cand in split_field_candidates(raw_candidates) {
        if let Some(v) = lookup_json_path(root, cand) {
            return Some(v);
        }
    }
    None
}

/// 在表单/查询串中依次尝试逗号分隔的多个候选字段名，返回首个非空值。
fn find_form_candidates_lazy(raw: &str, raw_candidates: &str) -> Option<String> {
    for cand in split_field_candidates(raw_candidates) {
        if let Some(v) = find_form_value_lazy(raw, cand)
            && !v.is_empty()
        {
            return Some(v);
        }
    }
    None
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

/// 根据字段值与声明式映射表解析最终对称算法、展示标签及未命中映射时的诊断提示。
fn resolve_algorithm(
    field_val: Option<&str>,
    env: &ProxyDecryptEnvelope,
) -> (&'static str, String, Option<String>) {
    let field_name = env.algorithm_field.trim();
    if let Some(val) = field_val.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(mapped) = env.algorithm_map.get(val) {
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
            return (canonical, label, None);
        }
        if !env.algorithm_map.is_empty() {
            let canonical = normalize_algo(&env.algorithm);
            let base = if canonical == "aes_ecb" {
                "AES-ECB"
            } else {
                "AES-GCM"
            };
            let sel = if field_name.is_empty() {
                val.to_string()
            } else {
                format!("{field_name}={val}")
            };
            let warn = format!("Unmapped algorithm selector '{sel}'; falling back to {base}");
            return (canonical, format!("{base} ({sel}*)"), Some(warn));
        }
    }
    let canonical = normalize_algo(&env.algorithm);
    let base = if canonical == "aes_ecb" {
        "AES-ECB"
    } else {
        "AES-GCM"
    };
    (canonical, base.to_string(), None)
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

/// 按模板以字节方式渲染待验签数据（支持 `{{key}}` 原始二进制字节与响应 JSON 顶层/嵌套 `{{field}}` 占位符）。
fn render_sign_template_bytes(template: &str, root: &Value, key: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(template.len() + 64);
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        out.extend_from_slice(&rest.as_bytes()[..start]);
        let after = &rest[start + 2..];
        let end = after.find("}}")?;
        let token = after[..end].trim();
        if token == "key" {
            out.extend_from_slice(key);
        } else {
            let val = lookup_json_path(root, token)?;
            out.extend_from_slice(json_value_to_plain_string(val).as_bytes());
        }
        rest = &after[end + 2..];
    }
    out.extend_from_slice(rest.as_bytes());
    Some(out)
}

/// 按声明式模板计算 MD5 验签结果（忽略大小写，兼容非 UTF-8 密钥字节）。
fn verify_envelope_sign(root: &Value, env: &ProxyDecryptEnvelope, key: &[u8]) -> Option<bool> {
    let sign_field = env.res_sign_field.trim();
    let sign_tpl = env.res_sign_template.trim();
    if sign_field.is_empty() || sign_tpl.is_empty() {
        return None;
    }
    let actual = lookup_json_path(root, sign_field)?.as_str()?;
    if actual.is_empty() {
        return None;
    }
    let plain = render_sign_template_bytes(sign_tpl, root, key)?;
    let digest = Md5::digest(&plain);
    let expected = format!("{digest:x}");
    Some(actual.eq_ignore_ascii_case(&expected))
}

/// 将解密后字节写入 JSON 嵌套字段位置（仅支持精确键或点分嵌套路径）。
fn set_json_path(root: &mut Value, path: &str, replacement: Value) {
    if let Some(obj) = root.as_object_mut()
        && (!path.contains('.') || obj.contains_key(path))
    {
        obj.insert(path.to_string(), replacement);
        return;
    }
    let mut parts: Vec<&str> = path
        .split('.')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let Some(last) = parts.pop() else {
        return;
    };
    let mut cur = root;
    for seg in parts {
        let Some(next) = cur.as_object_mut().and_then(|m| m.get_mut(seg)) else {
            return;
        };
        cur = next;
    }
    if let Some(obj) = cur.as_object_mut() {
        obj.insert(last.to_string(), replacement);
    }
}

/// 展开外层解密 JSON（请求或响应）中声明的批量子载荷数组，并记录失败明细。
fn expand_envelope_batch_items(
    root: &mut Value,
    env: &ProxyDecryptEnvelope,
    outer_algo: &str,
    sub_keys: &HashMap<String, Zeroizing<Vec<u8>>>,
) -> Option<BatchExpandResult> {
    let arr_field = env.batch_array_field.trim();
    let id_field = env.batch_id_field.trim();
    let cipher_field = env.batch_cipher_field.trim();
    if arr_field.is_empty() || id_field.is_empty() || cipher_field.is_empty() {
        return None;
    }
    let algo_field = env.batch_algorithm_field.trim();
    let items = lookup_json_path_mut(root, arr_field).and_then(Value::as_array_mut)?;
    if items.is_empty() {
        return None;
    }
    let total = items.len();
    let mut decrypted = 0usize;
    let mut errors = Vec::new();
    let push_err = |errors: &mut Vec<String>, msg: String| {
        if errors.len() < MAX_BATCH_ERRORS {
            errors.push(msg);
        }
    };

    for (idx, item) in items.iter_mut().enumerate() {
        if !item.is_object() {
            continue;
        }
        let Some(sub_id) = lookup_json_path(item, id_field).and_then(json_scalar_to_string) else {
            push_err(
                &mut errors,
                format!("#{idx}: missing id field '{id_field}'"),
            );
            continue;
        };
        let Some(sub_key) = sub_keys.get(&sub_id) else {
            push_err(&mut errors, format!("{sub_id}: missing subKey"));
            continue;
        };
        let Some(cipher_str) = lookup_json_path(item, cipher_field)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
        else {
            push_err(
                &mut errors,
                format!("{sub_id}: empty cipher field '{cipher_field}'"),
            );
            continue;
        };
        let sub_algo = if !algo_field.is_empty()
            && let Some(val) = lookup_json_path(item, algo_field).and_then(json_scalar_to_string)
            && let Some(mapped) = env.algorithm_map.get(val.trim())
        {
            normalize_algo(mapped)
        } else {
            outer_algo
        };
        match decrypt_by_algo(&cipher_str, sub_algo, sub_key) {
            Ok(plain_bytes) => {
                let (final_bytes, _) = if is_gzip_magic(&plain_bytes) {
                    gunzip_bounded(&plain_bytes, MAX_DECOMPRESSED_BODY_BYTES)
                        .unwrap_or((plain_bytes, false))
                } else {
                    (plain_bytes, false)
                };
                match String::from_utf8(final_bytes) {
                    Ok(plain_str) => {
                        let replacement = serde_json::from_str::<Value>(&plain_str)
                            .unwrap_or(Value::String(plain_str));
                        set_json_path(item, cipher_field, replacement);
                        decrypted += 1;
                    }
                    Err(_) => {
                        push_err(
                            &mut errors,
                            format!("{sub_id}: decrypted bytes are not valid UTF-8"),
                        );
                    }
                }
            }
            Err(err) => {
                push_err(&mut errors, format!("{sub_id}: {err}"));
            }
        }
    }
    Some(BatchExpandResult {
        decrypted,
        total,
        errors,
    })
}

/// 按规则的 `label_fields`（逗号分隔字段名）提取简短业务摘要标签（如 `foo.bar · 1.0`）。
pub fn extract_flow_label(
    flow: &CapturedFlow,
    label_fields: &str,
    dec_req_json: Option<&Value>,
    dec_res_json: Option<&Value>,
) -> Option<String> {
    let fields = split_field_candidates(label_fields);
    if fields.is_empty() {
        return None;
    }
    let query = flow
        .summary
        .path
        .split_once('?')
        .map(|(_, q)| q)
        .unwrap_or("");
    let req_enc = header_value(&flow.req_headers, "content-encoding");
    let (req_decoded, _) = decompress_body(&flow.req_body, req_enc);
    let req_text = std::str::from_utf8(&req_decoded).ok().unwrap_or("");
    let req_json_val = if req_text.trim_start().starts_with('{') {
        serde_json::from_str::<Value>(req_text).ok()
    } else {
        None
    };

    let mut parts: Vec<String> = Vec::new();
    for field in fields {
        if parts.len() >= 4 {
            break;
        }
        let val = dec_req_json
            .and_then(|j| lookup_json_path(j, field))
            .and_then(json_scalar_to_string)
            .or_else(|| {
                if !query.is_empty() {
                    find_form_value_lazy(query, field).filter(|s| !s.is_empty())
                } else {
                    None
                }
            })
            .or_else(|| {
                req_json_val
                    .as_ref()
                    .and_then(|j| lookup_json_path(j, field))
                    .and_then(json_scalar_to_string)
            })
            .or_else(|| {
                if req_json_val.is_none() && !req_text.is_empty() {
                    find_form_value_lazy(req_text, field).filter(|s| !s.is_empty())
                } else {
                    None
                }
            })
            .or_else(|| {
                dec_res_json
                    .and_then(|j| lookup_json_path(j, field))
                    .and_then(json_scalar_to_string)
            });

        if let Some(v) = val.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
            && !parts.contains(&v)
        {
            parts.push(v);
        }
    }

    if parts.is_empty() {
        return None;
    }
    let joined = parts.join(" · ");
    let truncated: String = joined.chars().take(MAX_DECRYPT_LABEL_CHARS).collect();
    Some(truncated)
}

/// 从请求体、URL Query、请求头或上下文提示中按信封配置提取 `(密文, 动态算法字段值)`。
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
    let query = flow
        .summary
        .path
        .split_once('?')
        .map(|(_, q)| q)
        .unwrap_or("");
    let content_type = header_value(&flow.req_headers, "content-type")
        .unwrap_or("")
        .to_ascii_lowercase();

    let extract_json = || -> (Option<String>, Option<String>) {
        if let Ok(val) = serde_json::from_str::<Value>(req_text) {
            let cipher = lookup_json_candidates(&val, req_field)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let algo = (!algo_field.is_empty())
                .then(|| lookup_json_candidates(&val, algo_field).map(json_value_to_plain_string))
                .flatten();
            (cipher, algo)
        } else {
            (None, None)
        }
    };

    let extract_form = || -> (Option<String>, Option<String>) {
        let cipher = find_form_candidates_lazy(req_text, req_field);
        let algo = (!algo_field.is_empty())
            .then(|| find_form_candidates_lazy(req_text, algo_field))
            .flatten();
        (cipher, algo)
    };

    let (mut cipher_opt, mut algo_val) = match env.req_source.as_str() {
        "form" if !req_field.is_empty() => extract_form(),
        "json" if !req_field.is_empty() => extract_json(),
        "auto" if !req_field.is_empty() => {
            let prefer_json =
                content_type.contains("json") || req_text.trim_start().starts_with('{');
            if prefer_json {
                let (c, a) = extract_json();
                if c.is_some() {
                    (c, a)
                } else {
                    let (fc, fa) = extract_form();
                    (fc, a.or(fa))
                }
            } else {
                let (c, a) = extract_form();
                if c.is_some() {
                    (c, a)
                } else {
                    let (jc, ja) = extract_json();
                    (jc, a.or(ja))
                }
            }
        }
        "body" => {
            let trimmed = req_text.trim();
            ((!trimmed.is_empty()).then(|| trimmed.to_string()), None)
        }
        _ => (None, None),
    };

    // 请求体未命中密文且非整段 body 模式时，回退 URL Query 参数提取（覆盖 GET / 查询串网关）
    if cipher_opt.is_none()
        && env.req_source != "body"
        && !req_field.is_empty()
        && !query.is_empty()
    {
        cipher_opt = find_form_candidates_lazy(query, req_field);
    }

    if algo_val.is_none() && !algo_field.is_empty() {
        if !query.is_empty() {
            algo_val = find_form_candidates_lazy(query, algo_field);
        }
        if algo_val.is_none() {
            for cand in split_field_candidates(algo_field) {
                if let Some(v) = header_value(&flow.req_headers, cand)
                    && !v.trim().is_empty()
                {
                    algo_val = Some(v.to_string());
                    break;
                }
            }
        }
    }
    if algo_val.is_none() {
        algo_val = ctx.algo_hint.clone();
    }

    (cipher_opt, algo_val)
}

/// 构造单个解密失败视图。
fn make_error_view(
    rule_name: &str,
    algorithm: &str,
    error: String,
    warnings: Vec<String>,
) -> ProxyDecryptedView {
    ProxyDecryptedView {
        status: "error".to_string(),
        rule_name: rule_name.to_string(),
        algorithm: algorithm.to_string(),
        signature_valid: None,
        gunzipped: false,
        batch_decrypted_count: None,
        batch_total_count: None,
        batch_errors: Vec::new(),
        warnings,
        body: None,
        error: Some(error),
    }
}

/// 执行通用声明式字段信封解密（覆盖 `auto`/表单/JSON/Query/整段请求、动态算法、MD5 字节模板验签、魔数 GZIP 与双端批量展开）。
fn decrypt_envelope_flow(
    flow: &CapturedFlow,
    ctx: &FlowDecryptContext,
    env: &ProxyDecryptEnvelope,
) -> (Option<ProxyDecryptedView>, Option<ProxyDecryptedView>) {
    let (req_cipher, algo_val) = extract_req_envelope_parts(flow, ctx, env);
    let (algo, algo_label, algo_warn) = resolve_algorithm(algo_val.as_deref(), env);
    let mut base_warnings = ctx.warnings.clone();
    if let Some(w) = algo_warn {
        base_warnings.push(w);
    }

    let req_decrypted =
        req_cipher.map(
            |cipher_str| match decrypt_by_algo(&cipher_str, algo, &ctx.key) {
                Ok(plain_bytes) => {
                    let mut batch_decrypted_count = None;
                    let mut batch_total_count = None;
                    let mut batch_errors = Vec::new();
                    let final_body = if let Ok(text) = std::str::from_utf8(&plain_bytes)
                        && let Ok(mut json_val) = serde_json::from_str::<Value>(text)
                    {
                        if let Some(batch) =
                            expand_envelope_batch_items(&mut json_val, env, algo, &ctx.sub_keys)
                        {
                            batch_decrypted_count = Some(batch.decrypted);
                            batch_total_count = Some(batch.total);
                            batch_errors = batch.errors;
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
                        batch_errors,
                        warnings: base_warnings.clone(),
                        body: Some(final_body),
                        error: None,
                    }
                }
                Err(err) => {
                    make_error_view(&ctx.rule_name, &algo_label, err, base_warnings.clone())
                }
            },
        );

    let res_decrypted =
        decrypt_envelope_response(flow, ctx, env, algo, &algo_label, &base_warnings);
    (req_decrypted, res_decrypted)
}

/// 解密声明式信封响应（支持 JSON 嵌套/多候选提取、整段正文、MD5 字节模板验签、魔数 GZIP 兜底与批量子载荷展开）。
fn decrypt_envelope_response(
    flow: &CapturedFlow,
    ctx: &FlowDecryptContext,
    env: &ProxyDecryptEnvelope,
    algo: &str,
    algo_label: &str,
    base_warnings: &[String],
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
            let cipher = lookup_json_candidates(&json_val, res_field)?.as_str()?;
            if cipher.is_empty() {
                return None;
            }
            let sig = verify_envelope_sign(&json_val, env, &ctx.key);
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

    let mut warnings = base_warnings.to_vec();
    match decrypt_by_algo(&cipher_str, algo, &ctx.key) {
        Ok(plain_bytes) => {
            let compress_hdr = env.res_compress_header.trim();
            let header_claims_gzip = !compress_hdr.is_empty()
                && header_value(&flow.res_headers, compress_hdr)
                    .is_some_and(|v| v.to_ascii_lowercase().contains("gzip"));
            let has_gz_magic = is_gzip_magic(&plain_bytes);

            let (final_bytes, gunzipped, gz_truncated) = if has_gz_magic {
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
                            batch_errors: Vec::new(),
                            warnings,
                            body: None,
                            error: Some(err),
                        });
                    }
                }
            } else {
                if header_claims_gzip {
                    warnings.push(
                        "Response header declared gzip, but decrypted payload is not gzip; shown as-is"
                            .to_string(),
                    );
                }
                (plain_bytes, false, false)
            };

            let mut batch_decrypted_count = None;
            let mut batch_total_count = None;
            let mut batch_errors = Vec::new();
            let body = if !gz_truncated
                && let Ok(text) = std::str::from_utf8(&final_bytes)
                && let Ok(mut json_val) = serde_json::from_str::<Value>(text)
            {
                if let Some(batch) =
                    expand_envelope_batch_items(&mut json_val, env, algo, &ctx.sub_keys)
                {
                    batch_decrypted_count = Some(batch.decrypted);
                    batch_total_count = Some(batch.total);
                    batch_errors = batch.errors;
                }
                match serde_json::to_string_pretty(&json_val) {
                    Ok(pretty) => {
                        decode_body_for_display(pretty.as_bytes(), "application/json", None, false)
                    }
                    Err(_) => make_decrypted_body(&final_bytes, false),
                }
            } else {
                make_decrypted_body(&final_bytes, gz_truncated)
            };

            Some(ProxyDecryptedView {
                status: "ok".to_string(),
                rule_name: ctx.rule_name.clone(),
                algorithm: algo_label.to_string(),
                signature_valid,
                gunzipped,
                batch_decrypted_count,
                batch_total_count,
                batch_errors,
                warnings,
                body: Some(body),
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
            batch_errors: Vec::new(),
            warnings,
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
        Ok(plain_bytes) => {
            let (final_bytes, gunzipped, truncated) = if is_gzip_magic(&plain_bytes) {
                match gunzip_bounded(&plain_bytes, MAX_DECOMPRESSED_BODY_BYTES) {
                    Ok((uz, tr)) => (uz, true, tr),
                    Err(_) => (plain_bytes, false, false),
                }
            } else {
                (plain_bytes, false, false)
            };
            Some(ProxyDecryptedView {
                status: "ok".to_string(),
                rule_name: ctx.rule_name.clone(),
                algorithm: algo_label,
                signature_valid: None,
                gunzipped,
                batch_decrypted_count: None,
                batch_total_count: None,
                batch_errors: Vec::new(),
                warnings: ctx.warnings.clone(),
                body: Some(make_decrypted_body(&final_bytes, truncated)),
                error: None,
            })
        }
        Err(err) => Some(make_error_view(
            &ctx.rule_name,
            &algo_label,
            err,
            ctx.warnings.clone(),
        )),
    }
}

/// 综合请求与响应解密视图，计算列表摘要 `(decrypted, decrypt_status)`。
pub fn summarize_decrypt_status(
    req_dec: Option<&ProxyDecryptedView>,
    res_dec: Option<&ProxyDecryptedView>,
) -> (bool, Option<String>) {
    let any_error = req_dec.is_some_and(|v| v.status == "error")
        || res_dec.is_some_and(|v| v.status == "error");
    if any_error {
        return (true, Some("error".to_string()));
    }
    if res_dec.is_some_and(|v| v.signature_valid == Some(false)) {
        return (true, Some("sign_fail".to_string()));
    }
    let any_ok =
        req_dec.is_some_and(|v| v.status == "ok") || res_dec.is_some_and(|v| v.status == "ok");
    if any_ok {
        return (true, Some("ok".to_string()));
    }
    (false, None)
}

/// 对单条抓包流的请求体与响应体执行解密并返回双端预览视图。
pub fn decrypt_flow_bodies(
    flow: &CapturedFlow,
    ctx: &FlowDecryptContext,
) -> (Option<ProxyDecryptedView>, Option<ProxyDecryptedView>) {
    if let Some(err) = ctx.header_error.as_deref() {
        let algo = match ctx.preset.as_str() {
            "aes_ecb" => "AES-ECB",
            "envelope" => "Envelope",
            _ => "AES-GCM",
        };
        let err_view = make_error_view(&ctx.rule_name, algo, err.to_string(), ctx.warnings.clone());
        let has_req = !flow.req_body.is_empty();
        let has_res = !flow.res_body.is_empty();
        return if has_req || !has_res {
            (Some(err_view), None)
        } else {
            (None, Some(err_view))
        };
    }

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
