//! 抓包流有界环形缓冲存储与多编码 Body 自动解压/分类模块。
//!
//! 资源上界：
//! - 最多保留 `5_000` 条抓包记录；
//! - 内存 Body 总量上限 `128 MiB`（超出后从头部淘汰最旧流）；
//! - 单条请求/响应体截断上限 `2 MiB`；单条 WebSocket 连接最多记录 `1_000` 帧。

use crate::models::{
    ProxyDecodedBody, ProxyDecryptRule, ProxyFlowDetail, ProxyFlowFilter, ProxyFlowListPage,
    ProxyFlowSummary, ProxyHeaderPair, ProxyMultipartPart, ProxyWsFrame,
};
use base64::Engine;
use flate2::read::{DeflateDecoder, GzDecoder, ZlibDecoder};
use std::collections::VecDeque;
use std::io::Read;

pub const MAX_CAPTURE_FLOWS: usize = 5_000;
pub const MAX_CAPTURE_TOTAL_BYTES: usize = 128 * 1024 * 1024;
pub const MAX_SINGLE_BODY_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_DECOMPRESSED_BODY_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_WS_FRAMES_PER_FLOW: usize = 1_000;
pub const MAX_WS_BYTES_PER_FLOW: usize = 16 * 1024 * 1024;
const MAX_BINARY_HEX_BYTES: usize = 8 * 1024;
const MAX_MULTIPART_PARTS: usize = 100;
const MAX_MULTIPART_TEXT_PREVIEW_BYTES: usize = 512 * 1024;
const MAX_MULTIPART_IMAGE_BYTES: usize = 2 * 1024 * 1024;
const MAX_MULTIPART_HEX_BYTES: usize = 4 * 1024;

/// 单条抓包流内存中的解密视图缓存（按规则指纹与正文长度校验有效性，不序列化、不计入 HAR）。
#[derive(Debug, Clone)]
pub struct DecryptedFlowCache {
    pub rule_sig: u64,
    pub req_len: usize,
    pub res_len: usize,
    pub req: Option<crate::models::ProxyDecryptedView>,
    pub res: Option<crate::models::ProxyDecryptedView>,
    pub decrypted: bool,
    pub status: Option<String>,
    pub label: Option<String>,
    /// 预先小写化的解密请求正文检索索引（上限 256 KiB，在 `spawn_blocking` 中构建一次）。
    pub req_search_lower: Option<String>,
    /// 预先小写化的解密响应正文检索索引（上限 256 KiB，在 `spawn_blocking` 中构建一次）。
    pub res_search_lower: Option<String>,
}

const MAX_DECRYPT_SEARCH_INDEX_BYTES: usize = 256 * 1024;

fn build_search_lower_capped(view: &Option<crate::models::ProxyDecryptedView>) -> Option<String> {
    let text = view
        .as_ref()
        .and_then(|v| v.body.as_ref())
        .and_then(|b| b.text.as_deref())?;
    let mut end = text.len().min(MAX_DECRYPT_SEARCH_INDEX_BYTES);
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    Some(text[..end].to_ascii_lowercase())
}

impl DecryptedFlowCache {
    fn estimated_bytes(&self) -> usize {
        let view_bytes = |v: &Option<crate::models::ProxyDecryptedView>| {
            v.as_ref()
                .map(|x| {
                    128 + x
                        .body
                        .as_ref()
                        .and_then(|b| b.text.as_ref())
                        .map(|s| s.len())
                        .unwrap_or(0)
                        + x.error.as_ref().map(|s| s.len()).unwrap_or(0)
                        + x.warnings.iter().map(|s| s.len() + 24).sum::<usize>()
                        + x.batch_errors.iter().map(|s| s.len() + 24).sum::<usize>()
                })
                .unwrap_or(0)
        };
        64 + view_bytes(&self.req)
            + view_bytes(&self.res)
            + self.label.as_ref().map(|s| s.len()).unwrap_or(0)
            + self.req_search_lower.as_ref().map(|s| s.len()).unwrap_or(0)
            + self.res_search_lower.as_ref().map(|s| s.len()).unwrap_or(0)
    }
}

/// 内存中保存的单条完整抓包记录。
#[derive(Debug, Clone)]
pub struct CapturedFlow {
    pub summary: ProxyFlowSummary,
    pub req_headers: Vec<ProxyHeaderPair>,
    pub res_headers: Vec<ProxyHeaderPair>,
    pub req_body: Vec<u8>,
    pub req_truncated: bool,
    pub res_body: Vec<u8>,
    pub res_truncated: bool,
    pub ws_frames: Vec<ProxyWsFrame>,
    /// 仅驻留内存的解密上下文（不序列化，不写入 HAR）
    pub decrypt_ctx: Option<super::decrypt::FlowDecryptContext>,
    /// 详情视图计算后的内存解密缓存（随流淘汰，按规则指纹自动失效）
    pub decrypted_cache: Option<DecryptedFlowCache>,
    pub estimated_bytes: usize,
}

impl CapturedFlow {
    /// 重新计算该记录占用的估算内存字节数。
    pub fn recompute_bytes(&mut self) {
        let ws_bytes: usize = self
            .ws_frames
            .iter()
            .map(|f| {
                f.payload_text.as_ref().map(|s| s.len()).unwrap_or(0)
                    + f.raw_payload.as_ref().map(|b| b.len()).unwrap_or(0)
                    + 64
            })
            .sum();
        let dec_bytes = self
            .decrypt_ctx
            .as_ref()
            .map(|c| c.estimated_bytes())
            .unwrap_or(0)
            + self
                .decrypted_cache
                .as_ref()
                .map(|c| c.estimated_bytes())
                .unwrap_or(0);
        self.estimated_bytes =
            512 + self.req_body.len() + self.res_body.len() + ws_bytes + dec_bytes;
    }
}

/// 线程安全有界抓包缓冲（外层通过 `tokio::sync::Mutex` 或 `std::sync::Mutex` 同步）。
#[derive(Debug, Default)]
pub struct ProxyFlowStore {
    flows: VecDeque<CapturedFlow>,
    next_id: u64,
    next_ws_id: u64,
    total_bytes: usize,
}

impl ProxyFlowStore {
    /// 创建空抓包存储。
    pub fn new() -> Self {
        Self {
            flows: VecDeque::new(),
            next_id: 1,
            next_ws_id: 1,
            total_bytes: 0,
        }
    }

    /// 分配新流 ID 并入队，同时强制执行条数与总内存淘汰。
    pub fn insert_flow(&mut self, mut flow: CapturedFlow) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        flow.summary.id = id;
        flow.recompute_bytes();
        self.total_bytes = self.total_bytes.saturating_add(flow.estimated_bytes);
        self.flows.push_back(flow);
        self.enforce_limits();
        id
    }

    /// 按 ID 二分查找流并就地更新，同步维护总字节计数。
    pub fn mutate_flow<F>(&mut self, id: u64, f: F) -> bool
    where
        F: FnOnce(&mut CapturedFlow),
    {
        if let Ok(pos) = self.flows.binary_search_by_key(&id, |x| x.summary.id) {
            let old_bytes = self.flows[pos].estimated_bytes;
            f(&mut self.flows[pos]);
            self.flows[pos].recompute_bytes();
            let new_bytes = self.flows[pos].estimated_bytes;
            self.total_bytes = self
                .total_bytes
                .saturating_sub(old_bytes)
                .saturating_add(new_bytes);
            self.enforce_limits();
            true
        } else {
            false
        }
    }

    /// 按 ID 二分查找并克隆单条流（供释放锁后在阻塞线程池执行解压与 cURL 构造）。
    pub fn clone_flow(&self, id: u64) -> Option<CapturedFlow> {
        let pos = self
            .flows
            .binary_search_by_key(&id, |x| x.summary.id)
            .ok()?;
        Some(self.flows[pos].clone())
    }

    /// 向指定 WebSocket 流追加数据帧（超出帧数或单流 `16 MiB` 预算时停止追加载荷但保持计数递增）。
    pub fn append_ws_frame(&mut self, flow_id: u64, mut frame: ProxyWsFrame) -> bool {
        let ws_id = self.next_ws_id;
        self.next_ws_id += 1;
        frame.id = ws_id;
        self.mutate_flow(flow_id, |flow| {
            let frame_bytes = frame.payload_text.as_ref().map(|s| s.len()).unwrap_or(0)
                + frame.raw_payload.as_ref().map(|b| b.len()).unwrap_or(0)
                + 64;
            let cur_ws_bytes: usize = flow
                .ws_frames
                .iter()
                .map(|f| {
                    f.payload_text.as_ref().map(|s| s.len()).unwrap_or(0)
                        + f.raw_payload.as_ref().map(|b| b.len()).unwrap_or(0)
                        + 64
                })
                .sum();
            if flow.ws_frames.len() < MAX_WS_FRAMES_PER_FLOW
                && cur_ws_bytes.saturating_add(frame_bytes) <= MAX_WS_BYTES_PER_FLOW
            {
                flow.ws_frames.push(frame);
            }
            flow.summary.ws_frame_count = flow.summary.ws_frame_count.saturating_add(1);
        })
    }

    /// 清空全部抓包记录（保留 `next_id` 递增）。
    pub fn clear(&mut self) {
        self.flows.clear();
        self.total_bytes = 0;
    }

    /// 返回 `(count, total_bytes, latest_id)` 统计快照。
    pub fn stats(&self) -> (usize, usize, u64) {
        let latest = self.flows.back().map(|f| f.summary.id).unwrap_or(0);
        (self.flows.len(), self.total_bytes, latest)
    }

    /// 按筛选条件返回抓包摘要列表（最新在后）。
    #[allow(dead_code)]
    pub fn list_flows(&self, filter: &ProxyFlowFilter) -> ProxyFlowListPage {
        self.list_flows_with_rules(filter, &[])
    }

    /// 按筛选条件与当前解密规则返回抓包摘要列表（支持业务标签与已缓存解密明文检索）。
    pub fn list_flows_with_rules(
        &self,
        filter: &ProxyFlowFilter,
        decrypt_rules: &[ProxyDecryptRule],
    ) -> ProxyFlowListPage {
        let rule_sig = super::decrypt::compute_rules_signature(decrypt_rules);
        let q = filter
            .query
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let method = filter
            .method
            .as_deref()
            .map(|s| s.trim().to_ascii_uppercase())
            .filter(|s| !s.is_empty() && s != "ALL");
        let sg = filter
            .status_group
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty() && s != "all");
        let host = filter
            .host
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let include_hosts: Vec<String> = filter
            .include_hosts
            .iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        let exclude_hosts: Vec<String> = filter
            .exclude_hosts
            .iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        let only_json = filter.only_json.unwrap_or(false);

        let items: Vec<ProxyFlowSummary> = self
            .flows
            .iter()
            .filter_map(|f| {
                let s = &f.summary;
                if let Some(ref m) = method
                    && s.method.to_ascii_uppercase() != *m
                {
                    return None;
                }
                if let Some(ref h) = host
                    && !s.host.to_ascii_lowercase().contains(h)
                {
                    return None;
                }
                if !include_hosts.is_empty()
                    && !include_hosts
                        .iter()
                        .any(|pat| super::server::host_matches_pattern(&s.host, pat))
                {
                    return None;
                }
                if exclude_hosts
                    .iter()
                    .any(|pat| super::server::host_matches_pattern(&s.host, pat))
                {
                    return None;
                }
                if let Some(ref g) = sg {
                    match g.as_str() {
                        "2xx" if !matches!(s.status, Some(200..=299)) => return None,
                        "3xx" if !matches!(s.status, Some(300..=399)) => return None,
                        "4xx" if !matches!(s.status, Some(400..=499)) => return None,
                        "5xx" if !matches!(s.status, Some(500..=599)) => return None,
                        "ws" if s.scheme != "ws" && s.scheme != "wss" => return None,
                        "error" if s.state != "error" && !s.tls_handshake_failed => return None,
                        _ => {}
                    }
                }
                if only_json {
                    let ct = s.content_type.to_ascii_lowercase();
                    let req_ct = header_value(&f.req_headers, "content-type")
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if !ct.contains("json") && !req_ct.contains("json") {
                        return None;
                    }
                }

                let mut summary = s.clone();
                let valid_cache = f.decrypted_cache.as_ref().filter(|c| {
                    c.rule_sig == rule_sig
                        && c.req_len == f.req_body.len()
                        && c.res_len == f.res_body.len()
                });
                if let Some(cache) = valid_cache {
                    summary.decrypted = cache.decrypted;
                    summary.decrypt_status = cache.status.clone();
                    if cache.label.is_some() {
                        summary.decrypt_label = cache.label.clone();
                    }
                } else if f.decrypt_ctx.is_none()
                    && !decrypt_rules.is_empty()
                    && let Some(rule) = super::decrypt::find_matching_decrypt_rule(
                        &summary.host,
                        &summary.path,
                        decrypt_rules,
                    )
                    && rule.key_source == "static"
                    && (!f.req_body.is_empty() || !f.res_body.is_empty())
                {
                    // 仅标注匹配状态，不在持有 store 锁的列表请求内同步解压/解析 JSON，
                    // 业务标签在查看详情（spawn_blocking）时提取并缓存回填
                    summary.decrypted = true;
                    summary.decrypt_status = Some("matched".to_string());
                }

                if let Some(ref needle) = q {
                    let hit_cache = valid_cache.is_some_and(|c| {
                        c.req_search_lower
                            .as_deref()
                            .is_some_and(|t| t.contains(needle))
                            || c.res_search_lower
                                .as_deref()
                                .is_some_and(|t| t.contains(needle))
                    });
                    let hit = summary.url.to_ascii_lowercase().contains(needle)
                        || summary.method.to_ascii_lowercase().contains(needle)
                        || summary.content_type.to_ascii_lowercase().contains(needle)
                        || summary
                            .decrypt_label
                            .as_deref()
                            .is_some_and(|l| l.to_ascii_lowercase().contains(needle))
                        || summary
                            .error
                            .as_deref()
                            .is_some_and(|e| e.to_ascii_lowercase().contains(needle))
                        || hit_cache;
                    if !hit {
                        return None;
                    }
                }
                Some(summary)
            })
            .collect();

        ProxyFlowListPage {
            total_count: self.flows.len(),
            total_bytes: self.total_bytes,
            items,
        }
    }

    /// 返回全部（或指定 ID 集合）的流快照切片引用，供导出 HAR 1.2 使用。
    pub fn snapshot_for_export(&self, ids: Option<&[u64]>) -> Vec<CapturedFlow> {
        match ids {
            Some(filter_ids) if !filter_ids.is_empty() => self
                .flows
                .iter()
                .filter(|f| filter_ids.contains(&f.summary.id))
                .cloned()
                .collect(),
            _ => self.flows.iter().cloned().collect(),
        }
    }

    fn enforce_limits(&mut self) {
        while self.flows.len() > MAX_CAPTURE_FLOWS
            || (self.total_bytes > MAX_CAPTURE_TOTAL_BYTES && self.flows.len() > 1)
        {
            if let Some(evicted) = self.flows.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.estimated_bytes);
            } else {
                break;
            }
        }
    }
}

/// 将克隆的抓包记录解码为完整详情，并结合内存解密缓存、解密上下文或当前静态解密规则生成解密视图。
#[allow(dead_code)]
pub fn build_flow_detail_with_rules(
    f: &CapturedFlow,
    decrypt_rules: &[ProxyDecryptRule],
) -> ProxyFlowDetail {
    let (detail, _cache) = build_flow_detail_and_cache(f, decrypt_rules);
    detail
}

/// 生成完整详情与可回填的内存解密缓存（命中有效缓存时跳过重复 AES 解密、GZIP 解压与 Pretty JSON）。
pub fn build_flow_detail_and_cache(
    f: &CapturedFlow,
    decrypt_rules: &[ProxyDecryptRule],
) -> (ProxyFlowDetail, Option<DecryptedFlowCache>) {
    let req_ct = header_value(&f.req_headers, "content-type").unwrap_or("");
    let req_enc = header_value(&f.req_headers, "content-encoding");
    let res_ct = header_value(&f.res_headers, "content-type").unwrap_or("");
    let res_enc = header_value(&f.res_headers, "content-encoding");

    let req_body = decode_body_for_display(&f.req_body, req_ct, req_enc, f.req_truncated);
    let res_body = decode_body_for_display(&f.res_body, res_ct, res_enc, f.res_truncated);
    let decoded_req_text = match req_body.kind.as_str() {
        "json" | "text" => req_body.text.as_deref(),
        _ => None,
    };
    let curl = super::har::build_curl_command_with_decoded(f, decoded_req_text);
    let rule_sig = super::decrypt::compute_rules_signature(decrypt_rules);

    let (req_decrypted, res_decrypted, new_cache) = if let Some(cached) =
        f.decrypted_cache.as_ref().filter(|c| {
            c.rule_sig == rule_sig && c.req_len == f.req_body.len() && c.res_len == f.res_body.len()
        }) {
        (cached.req.clone(), cached.res.clone(), None)
    } else {
        let mut label_fields = String::new();
        let (req_dec, res_dec) = if let Some(ctx) = f.decrypt_ctx.as_ref() {
            if let Some(env) = ctx.envelope.as_ref() {
                label_fields = env.label_fields.clone();
            }
            super::decrypt::decrypt_flow_bodies(f, ctx)
        } else {
            match super::decrypt::lookup_static_decrypt_context(
                &f.summary.host,
                &f.summary.path,
                decrypt_rules,
            ) {
                Some(super::decrypt::StaticDecryptLookup::Context(ctx)) => {
                    if let Some(env) = ctx.envelope.as_ref() {
                        label_fields = env.label_fields.clone();
                    }
                    super::decrypt::decrypt_flow_bodies(f, &ctx)
                }
                Some(super::decrypt::StaticDecryptLookup::InvalidKey {
                    rule_name,
                    algorithm,
                    error,
                }) => {
                    let make_err = || crate::models::ProxyDecryptedView {
                        status: "error".to_string(),
                        rule_name: rule_name.clone(),
                        algorithm: algorithm.clone(),
                        signature_valid: None,
                        gunzipped: false,
                        batch_decrypted_count: None,
                        batch_total_count: None,
                        batch_errors: Vec::new(),
                        warnings: Vec::new(),
                        body: None,
                        error: Some(error.clone()),
                    };
                    (
                        (!f.req_body.is_empty()).then(make_err),
                        (!f.res_body.is_empty()).then(make_err),
                    )
                }
                None => (None, None),
            }
        };

        let (dec_flag, dec_status) =
            super::decrypt::summarize_decrypt_status(req_dec.as_ref(), res_dec.as_ref());
        let label = if !label_fields.trim().is_empty() {
            let dec_req_json = req_dec
                .as_ref()
                .filter(|v| v.status == "ok")
                .and_then(|v| v.body.as_ref())
                .and_then(|b| b.text.as_deref())
                .and_then(|t| serde_json::from_str::<serde_json::Value>(t).ok());
            let dec_res_json = res_dec
                .as_ref()
                .filter(|v| v.status == "ok")
                .and_then(|v| v.body.as_ref())
                .and_then(|b| b.text.as_deref())
                .and_then(|t| serde_json::from_str::<serde_json::Value>(t).ok());
            super::decrypt::extract_flow_label(
                f,
                &label_fields,
                dec_req_json.as_ref(),
                dec_res_json.as_ref(),
            )
        } else {
            f.summary.decrypt_label.clone()
        };
        let cache = (req_dec.is_some() || res_dec.is_some() || label.is_some()).then(|| {
            let req_search_lower = build_search_lower_capped(&req_dec);
            let res_search_lower = build_search_lower_capped(&res_dec);
            DecryptedFlowCache {
                rule_sig,
                req_len: f.req_body.len(),
                res_len: f.res_body.len(),
                req: req_dec.clone(),
                res: res_dec.clone(),
                decrypted: dec_flag,
                status: dec_status,
                label,
                req_search_lower,
                res_search_lower,
            }
        });
        (req_dec, res_dec, cache)
    };

    let mut summary = f.summary.clone();
    let (dec_flag, dec_status) =
        super::decrypt::summarize_decrypt_status(req_decrypted.as_ref(), res_decrypted.as_ref());
    if dec_flag {
        summary.decrypted = true;
        summary.decrypt_status = dec_status;
    }
    if let Some(cache) = new_cache.as_ref() {
        if cache.label.is_some() {
            summary.decrypt_label = cache.label.clone();
        }
    } else if let Some(cached) = f.decrypted_cache.as_ref()
        && cached.rule_sig == rule_sig
        && cached.req_len == f.req_body.len()
        && cached.res_len == f.res_body.len()
        && cached.label.is_some()
    {
        summary.decrypt_label = cached.label.clone();
    }

    (
        ProxyFlowDetail {
            summary,
            req_headers: f.req_headers.clone(),
            res_headers: f.res_headers.clone(),
            req_body,
            res_body,
            req_decrypted,
            res_decrypted,
            ws_frames: f.ws_frames.clone(),
            curl,
        },
        new_cache,
    )
}

/// 按大小写不敏感查找首个请求/响应头值。
pub fn header_value<'a>(headers: &'a [ProxyHeaderPair], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str())
}

/// 精简 `Content-Type`（去掉 `; charset=...` 参数）。
pub fn short_mime(content_type: &str) -> String {
    content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_string()
}

/// 按 `Content-Encoding` 有界解压（防 Zip Bomb），返回 `(bytes, truncated)`。
pub fn decompress_body(raw: &[u8], encoding: Option<&str>) -> (Vec<u8>, bool) {
    let enc = encoding
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if raw.is_empty() || enc.is_empty() || enc == "identity" {
        return (raw.to_vec(), false);
    }
    let cap = MAX_DECOMPRESSED_BODY_BYTES.saturating_add(1) as u64;
    let mut out = Vec::new();
    let res = match enc.as_str() {
        e if e.contains("gzip") => GzDecoder::new(raw).take(cap).read_to_end(&mut out),
        e if e.contains("deflate") => {
            let r = ZlibDecoder::new(raw).take(cap).read_to_end(&mut out);
            if r.is_ok() && !out.is_empty() {
                r
            } else {
                out.clear();
                DeflateDecoder::new(raw).take(cap).read_to_end(&mut out)
            }
        }
        e if e.contains("zstd") => match zstd::stream::Decoder::new(raw) {
            Ok(dec) => dec.take(cap).read_to_end(&mut out),
            Err(e) => Err(e),
        },
        e if e.contains("br") => brotli::Decompressor::new(raw, 4096)
            .take(cap)
            .read_to_end(&mut out),
        _ => return (raw.to_vec(), false),
    };

    if let Err(e) = res {
        if e.kind() == std::io::ErrorKind::UnexpectedEof && !out.is_empty() {
            if out.len() > MAX_DECOMPRESSED_BODY_BYTES {
                out.truncate(MAX_DECOMPRESSED_BODY_BYTES);
            }
            return (out, true);
        }
        return (raw.to_vec(), false);
    }
    if out.is_empty() {
        return (raw.to_vec(), false);
    }
    let truncated = out.len() > MAX_DECOMPRESSED_BODY_BYTES;
    if truncated {
        out.truncate(MAX_DECOMPRESSED_BODY_BYTES);
    }
    (out, truncated)
}

/// 生成十六进制 + ASCII 对照预览。
fn format_hex_dump(bytes: &[u8]) -> String {
    let mut out = String::new();
    for (row, chunk) in bytes.chunks(16).enumerate() {
        out.push_str(&format!("{:08x}  ", row * 16));
        for i in 0..16 {
            if let Some(&b) = chunk.get(i) {
                out.push_str(&format!("{b:02x} "));
            } else {
                out.push_str("   ");
            }
            if i == 7 {
                out.push(' ');
            }
        }
        out.push_str(" |");
        for &b in chunk {
            out.push(if (0x20..=0x7E).contains(&b) {
                b as char
            } else {
                '.'
            });
        }
        out.push_str("|\n");
    }
    out
}

/// 按 UTF-8 字符边界安全截断文本预览，防止多字节字符切分 panic。
fn truncate_utf8_preview(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}

/// 从 `Content-Type` 中大小写不敏感提取 `multipart/form-data` 的 `boundary` 参数（按 `=` 拆分，避免非 ASCII 字节切片 panic）。
fn extract_multipart_boundary(content_type: &str) -> Option<String> {
    for part in content_type.split(';').skip(1) {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=')
            && k.trim().eq_ignore_ascii_case("boundary")
        {
            let val = v.trim();
            let unquoted = val
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .unwrap_or(val)
                .trim();
            if !unquoted.is_empty() {
                return Some(unquoted.to_string());
            }
        }
    }
    None
}

/// 对 RFC 5987 `filename*=UTF-8''...` 的 percent-encoding 做轻量安全解码。
fn decode_rfc5987_filename(encoded: &str) -> String {
    let raw = encoded
        .split_once("''")
        .map(|(_, rest)| rest)
        .unwrap_or(encoded);
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// 解析 `Content-Disposition` 头部中的 `name` 与 `filename`（兼容 `filename*`）。
fn parse_content_disposition(value: &str) -> (String, Option<String>) {
    let mut name = String::new();
    let mut filename: Option<String> = None;
    let mut filename_ext: Option<String> = None;
    for part in value.split(';').skip(1) {
        let Some((k, v)) = part.trim().split_once('=') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim();
        let unquoted = val
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .unwrap_or(val)
            .to_string();
        match key.as_str() {
            "name" => name = unquoted,
            "filename" => filename = Some(unquoted),
            "filename*" => filename_ext = Some(decode_rfc5987_filename(&unquoted)),
            _ => {}
        }
    }
    (name, filename_ext.or(filename))
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// 解析 `multipart/form-data` 原始字节流，最多返回 [`MAX_MULTIPART_PARTS`] 个分段；
/// 当 `body_truncated` 为 `true` 且末尾缺少闭合 boundary 时，保留最后一段并标记 `truncated = true`。
fn parse_multipart_form_data(
    body: &[u8],
    boundary: &str,
    body_truncated: bool,
) -> Vec<ProxyMultipartPart> {
    let delimiter = format!("--{boundary}");
    let delim_bytes = delimiter.as_bytes();
    let mut parts = Vec::new();
    let mut search_pos = 0;

    while parts.len() < MAX_MULTIPART_PARTS {
        let Some(rel_start) = find_subslice(&body[search_pos..], delim_bytes) else {
            break;
        };
        let after_delim = search_pos + rel_start + delim_bytes.len();
        if after_delim >= body.len() {
            break;
        }
        // `--` 表示 epilogue 结束标记
        if body[after_delim..].starts_with(b"--") {
            break;
        }
        // 跳过 delimiter 后的行结束符
        let part_start = if body[after_delim..].starts_with(b"\r\n") {
            after_delim + 2
        } else if body[after_delim..].starts_with(b"\n") {
            after_delim + 1
        } else {
            search_pos = after_delim;
            continue;
        };

        let (mut chunk, is_tail_truncated) =
            if let Some(rel_next) = find_subslice(&body[part_start..], delim_bytes) {
                let next_delim_pos = part_start + rel_next;
                search_pos = next_delim_pos;
                (&body[part_start..next_delim_pos], false)
            } else if body_truncated {
                (&body[part_start..], true)
            } else {
                break;
            };
        // 非截断尾分段剥离紧邻下一个 boundary 前的 CRLF / LF
        if !is_tail_truncated {
            if let Some(stripped) = chunk.strip_suffix(b"\r\n") {
                chunk = stripped;
            } else if let Some(stripped) = chunk.strip_suffix(b"\n") {
                chunk = stripped;
            }
        }

        // 按空行分离 Part Header 与 Body（兼容 CRLF 与 LF）
        let (header_bytes, payload) = if let Some(idx) = find_subslice(chunk, b"\r\n\r\n") {
            (&chunk[..idx], &chunk[idx + 4..])
        } else if let Some(idx) = find_subslice(chunk, b"\n\n") {
            (&chunk[..idx], &chunk[idx + 2..])
        } else if is_tail_truncated {
            break;
        } else {
            continue;
        };

        let header_text = String::from_utf8_lossy(header_bytes);
        let mut name = String::new();
        let mut filename: Option<String> = None;
        let mut content_type: Option<String> = None;

        for line in header_text.lines() {
            let Some((hk, hv)) = line.split_once(':') else {
                continue;
            };
            let hk_lower = hk.trim().to_ascii_lowercase();
            let hv_trim = hv.trim();
            if hk_lower == "content-disposition" {
                let (n, f) = parse_content_disposition(hv_trim);
                name = n;
                filename = f;
            } else if hk_lower == "content-type" && !hv_trim.is_empty() {
                content_type = Some(short_mime(hv_trim));
            }
        }

        let lower_ct = content_type.as_deref().unwrap_or("").to_ascii_lowercase();
        let size = payload.len();

        let part = if lower_ct.starts_with("image/") && lower_ct != "image/svg+xml" {
            let (data_uri, truncated) = if !is_tail_truncated && size <= MAX_MULTIPART_IMAGE_BYTES {
                let b64 = base64::engine::general_purpose::STANDARD.encode(payload);
                (Some(format!("data:{lower_ct};base64,{b64}")), false)
            } else {
                (None, true)
            };
            ProxyMultipartPart {
                name,
                filename,
                content_type,
                size,
                kind: "image".to_string(),
                text: None,
                data_uri,
                truncated,
            }
        } else if let Ok(text) = std::str::from_utf8(payload)
            && !payload.iter().take(512).any(|&b| b == 0)
        {
            let trimmed = text.trim_start();
            let is_json = lower_ct.contains("json")
                || ((trimmed.starts_with('{') || trimmed.starts_with('['))
                    && serde_json::from_str::<serde_json::Value>(trimmed).is_ok());
            let (preview, text_truncated) =
                truncate_utf8_preview(text, MAX_MULTIPART_TEXT_PREVIEW_BYTES);
            let data_uri = if !is_tail_truncated
                && lower_ct == "image/svg+xml"
                && size <= MAX_MULTIPART_IMAGE_BYTES
            {
                let b64 = base64::engine::general_purpose::STANDARD.encode(payload);
                Some(format!("data:image/svg+xml;base64,{b64}"))
            } else {
                None
            };
            ProxyMultipartPart {
                name,
                filename,
                content_type,
                size,
                kind: if is_json { "json" } else { "text" }.to_string(),
                text: Some(preview),
                data_uri,
                truncated: is_tail_truncated || text_truncated,
            }
        } else {
            let hex_len = size.min(MAX_MULTIPART_HEX_BYTES);
            ProxyMultipartPart {
                name,
                filename,
                content_type,
                size,
                kind: "binary".to_string(),
                text: Some(format_hex_dump(&payload[..hex_len])),
                data_uri: None,
                truncated: is_tail_truncated || size > hex_len,
            }
        };

        parts.push(part);
        if is_tail_truncated {
            break;
        }
    }

    parts
}

/// 自动解压并分类请求/响应体，生成前端可直接渲染的 [`ProxyDecodedBody`]。
pub fn decode_body_for_display(
    raw: &[u8],
    content_type: &str,
    content_encoding: Option<&str>,
    raw_truncated: bool,
) -> ProxyDecodedBody {
    let mime = short_mime(content_type);
    let mime_opt = (!mime.is_empty()).then(|| mime.clone());
    let enc_opt = content_encoding
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if raw.is_empty() {
        return ProxyDecodedBody {
            kind: "empty".to_string(),
            text: None,
            data_uri: None,
            mime: mime_opt,
            raw_size: 0,
            decoded_size: 0,
            truncated: raw_truncated,
            encoding: enc_opt,
            multipart_parts: Vec::new(),
        };
    }

    let (decoded, decomp_trunc) = decompress_body(raw, content_encoding);
    let truncated = raw_truncated || decomp_trunc;
    let lower_mime = mime.to_ascii_lowercase();

    // SVG 属于文本型矢量图：同时返回源码 text 与安全 Data URI，便于前端在预览/源码之间切换
    if lower_mime == "image/svg+xml"
        && let Ok(text) = std::str::from_utf8(&decoded)
    {
        let data_uri = if !truncated && decoded.len() <= MAX_DECOMPRESSED_BODY_BYTES {
            let b64 = base64::engine::general_purpose::STANDARD.encode(&decoded);
            Some(format!("data:image/svg+xml;base64,{b64}"))
        } else {
            None
        };
        return ProxyDecodedBody {
            kind: "text".to_string(),
            text: Some(text.to_string()),
            data_uri,
            mime: mime_opt,
            raw_size: raw.len(),
            decoded_size: decoded.len(),
            truncated,
            encoding: enc_opt,
            multipart_parts: Vec::new(),
        };
    }

    if lower_mime.starts_with("image/") && !truncated {
        let data_uri = if decoded.len() <= MAX_DECOMPRESSED_BODY_BYTES {
            let b64 = base64::engine::general_purpose::STANDARD.encode(&decoded);
            Some(format!("data:{lower_mime};base64,{b64}"))
        } else {
            None
        };
        return ProxyDecodedBody {
            kind: "image".to_string(),
            text: None,
            data_uri,
            mime: mime_opt,
            raw_size: raw.len(),
            decoded_size: decoded.len(),
            truncated: truncated || decoded.len() > MAX_DECOMPRESSED_BODY_BYTES,
            encoding: enc_opt,
            multipart_parts: Vec::new(),
        };
    }

    if lower_mime == "multipart/form-data"
        && let Some(boundary) = extract_multipart_boundary(content_type)
    {
        let parts = parse_multipart_form_data(&decoded, &boundary, truncated);
        if !parts.is_empty() {
            let raw_preview = std::str::from_utf8(&decoded)
                .ok()
                .map(|s| truncate_utf8_preview(s, MAX_MULTIPART_TEXT_PREVIEW_BYTES).0);
            return ProxyDecodedBody {
                kind: "multipart".to_string(),
                text: raw_preview,
                data_uri: None,
                mime: mime_opt,
                raw_size: raw.len(),
                decoded_size: decoded.len(),
                truncated,
                encoding: enc_opt,
                multipart_parts: parts,
            };
        }
    }

    if let Ok(text) = std::str::from_utf8(&decoded) {
        let trimmed = text.trim_start();
        let is_json = lower_mime.contains("json")
            || ((trimmed.starts_with('{') || trimmed.starts_with('['))
                && serde_json::from_str::<serde_json::Value>(trimmed).is_ok());
        if is_json {
            return ProxyDecodedBody {
                kind: "json".to_string(),
                text: Some(text.to_string()),
                data_uri: None,
                mime: mime_opt,
                raw_size: raw.len(),
                decoded_size: decoded.len(),
                truncated,
                encoding: enc_opt,
                multipart_parts: Vec::new(),
            };
        }
        let is_text_mime = lower_mime.is_empty()
            || lower_mime.starts_with("text/")
            || lower_mime.contains("xml")
            || lower_mime.contains("javascript")
            || lower_mime.contains("x-www-form-urlencoded")
            || lower_mime.contains("multipart/form-data")
            || lower_mime.contains("svg")
            || lower_mime.contains("graphql");
        if is_text_mime && !decoded.iter().take(512).any(|&b| b == 0) {
            return ProxyDecodedBody {
                kind: "text".to_string(),
                text: Some(text.to_string()),
                data_uri: None,
                mime: mime_opt,
                raw_size: raw.len(),
                decoded_size: decoded.len(),
                truncated,
                encoding: enc_opt,
                multipart_parts: Vec::new(),
            };
        }
    }

    let hex_len = decoded.len().min(MAX_BINARY_HEX_BYTES);
    ProxyDecodedBody {
        kind: "binary".to_string(),
        text: Some(format_hex_dump(&decoded[..hex_len])),
        data_uri: None,
        mime: mime_opt,
        raw_size: raw.len(),
        decoded_size: decoded.len(),
        truncated: truncated || decoded.len() > hex_len,
        encoding: enc_opt,
        multipart_parts: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_multipart_boundary() {
        assert_eq!(
            extract_multipart_boundary("multipart/form-data; boundary=----WebKitFormBoundaryABC"),
            Some("----WebKitFormBoundaryABC".to_string())
        );
        assert_eq!(
            extract_multipart_boundary(r#"multipart/form-data; BOUNDARY="abc-123"; charset=utf-8"#),
            Some("abc-123".to_string())
        );
        assert_eq!(extract_multipart_boundary("application/json"), None);
        // 多字节 UTF-8 参数跨字节索引 9 不 panic
        assert_eq!(
            extract_multipart_boundary("multipart/form-data; 名称=值; boundary=utf8-ok"),
            Some("utf8-ok".to_string())
        );
        assert_eq!(
            extract_multipart_boundary("multipart/form-data; a\u{FFFD}\u{FFFD}\u{FFFD}"),
            None
        );
    }

    #[test]
    fn test_truncated_multipart_and_decompressed_image() {
        let raw = b"--B1\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.png\"\r\nContent-Type: image/png\r\n\r\n\x89PNG\r\npartial";
        let decoded = decode_body_for_display(raw, "multipart/form-data; boundary=B1", None, true);
        assert_eq!(decoded.kind, "multipart");
        assert_eq!(decoded.multipart_parts.len(), 1);
        assert!(decoded.multipart_parts[0].truncated);
        assert!(decoded.multipart_parts[0].data_uri.is_none());

        // 解压后超 4 MiB 截断的图片不生成损坏 data_uri
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        std::io::Write::write_all(&mut gz, &vec![0x42u8; MAX_DECOMPRESSED_BODY_BYTES + 1024])
            .unwrap();
        let compressed = gz.finish().unwrap();
        let img = decode_body_for_display(&compressed, "image/png", Some("gzip"), false);
        assert!(img.truncated);
        assert!(img.data_uri.is_none());
    }

    #[test]
    fn test_parse_multipart_form_data_mixed_parts() {
        let mut raw = Vec::new();
        raw.extend_from_slice(
            b"--B123\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\nhello world\r\n",
        );
        raw.extend_from_slice(
            b"--B123\r\nContent-Disposition: form-data; name=\"meta\"\r\nContent-Type: application/json\r\n\r\n{\"a\":1}\r\n",
        );
        raw.extend_from_slice(
            b"--B123\r\nContent-Disposition: form-data; name=\"avatar\"; filename*=UTF-8''%E5%A4%B4%E5%83%8F.png\r\nContent-Type: image/png\r\n\r\n",
        );
        raw.extend_from_slice(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
        raw.extend_from_slice(b"\r\n--B123--\r\n");

        let decoded =
            decode_body_for_display(&raw, "multipart/form-data; boundary=B123", None, false);
        assert_eq!(decoded.kind, "multipart");
        assert_eq!(decoded.multipart_parts.len(), 3);
        assert_eq!(decoded.multipart_parts[0].name, "title");
        assert_eq!(decoded.multipart_parts[0].kind, "text");
        assert_eq!(
            decoded.multipart_parts[0].text.as_deref(),
            Some("hello world")
        );
        assert_eq!(decoded.multipart_parts[1].kind, "json");
        assert_eq!(
            decoded.multipart_parts[1].text.as_deref(),
            Some("{\"a\":1}")
        );
        assert_eq!(
            decoded.multipart_parts[2].filename.as_deref(),
            Some("头像.png")
        );
        assert_eq!(decoded.multipart_parts[2].kind, "image");
        assert!(
            decoded.multipart_parts[2]
                .data_uri
                .as_deref()
                .is_some_and(|u| u.starts_with("data:image/png;base64,"))
        );
    }

    #[test]
    fn test_decode_svg_returns_text_and_data_uri() {
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>"#;
        let decoded = decode_body_for_display(svg, "image/svg+xml; charset=utf-8", None, false);
        assert_eq!(decoded.kind, "text");
        assert!(decoded.text.as_deref().is_some_and(|t| t.contains("<svg")));
        assert!(
            decoded
                .data_uri
                .as_deref()
                .is_some_and(|u| u.starts_with("data:image/svg+xml;base64,"))
        );
    }
}
