//! 抓包流有界环形缓冲存储与多编码 Body 自动解压/分类模块。
//!
//! 资源上界：
//! - 最多保留 `5_000` 条抓包记录；
//! - 内存 Body 总量上限 `128 MiB`（超出后从头部淘汰最旧流）；
//! - 单条请求/响应体截断上限 `2 MiB`；单条 WebSocket 连接最多记录 `1_000` 帧。

use crate::models::{
    ProxyDecodedBody, ProxyFlowDetail, ProxyFlowFilter, ProxyFlowListPage, ProxyFlowSummary,
    ProxyHeaderPair, ProxyWsFrame,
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
    pub estimated_bytes: usize,
}

impl CapturedFlow {
    /// 重新计算该记录占用的估算内存字节数。
    pub fn recompute_bytes(&mut self) {
        let ws_bytes: usize = self
            .ws_frames
            .iter()
            .map(|f| f.payload_text.as_ref().map(|s| s.len()).unwrap_or(0) + 64)
            .sum();
        self.estimated_bytes = 512 + self.req_body.len() + self.res_body.len() + ws_bytes;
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
            let frame_bytes = frame.payload_text.as_ref().map(|s| s.len()).unwrap_or(0) + 64;
            let cur_ws_bytes: usize = flow
                .ws_frames
                .iter()
                .map(|f| f.payload_text.as_ref().map(|s| s.len()).unwrap_or(0) + 64)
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
    pub fn list_flows(&self, filter: &ProxyFlowFilter) -> ProxyFlowListPage {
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
        let only_json = filter.only_json.unwrap_or(false);

        let items: Vec<ProxyFlowSummary> = self
            .flows
            .iter()
            .filter(|f| {
                let s = &f.summary;
                if let Some(ref m) = method
                    && s.method.to_ascii_uppercase() != *m
                {
                    return false;
                }
                if let Some(ref h) = host
                    && !s.host.to_ascii_lowercase().contains(h)
                {
                    return false;
                }
                if let Some(ref g) = sg {
                    match g.as_str() {
                        "2xx" if !matches!(s.status, Some(200..=299)) => return false,
                        "3xx" if !matches!(s.status, Some(300..=399)) => return false,
                        "4xx" if !matches!(s.status, Some(400..=499)) => return false,
                        "5xx" if !matches!(s.status, Some(500..=599)) => return false,
                        "ws" if s.scheme != "ws" && s.scheme != "wss" => return false,
                        "error" if s.state != "error" && !s.tls_handshake_failed => return false,
                        _ => {}
                    }
                }
                if only_json {
                    let ct = s.content_type.to_ascii_lowercase();
                    let req_ct = header_value(&f.req_headers, "content-type")
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if !ct.contains("json") && !req_ct.contains("json") {
                        return false;
                    }
                }
                if let Some(ref needle) = q {
                    let hit = s.url.to_ascii_lowercase().contains(needle)
                        || s.method.to_ascii_lowercase().contains(needle)
                        || s.content_type.to_ascii_lowercase().contains(needle)
                        || s.error
                            .as_deref()
                            .is_some_and(|e| e.to_ascii_lowercase().contains(needle));
                    if !hit {
                        return false;
                    }
                }
                true
            })
            .map(|f| f.summary.clone())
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

/// 将克隆的抓包记录解码为完整详情并生成 cURL（复用已解压请求体，避免二次解压）。
pub fn build_flow_detail(f: &CapturedFlow) -> ProxyFlowDetail {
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

    ProxyFlowDetail {
        summary: f.summary.clone(),
        req_headers: f.req_headers.clone(),
        res_headers: f.res_headers.clone(),
        req_body,
        res_body,
        ws_frames: f.ws_frames.clone(),
        curl,
    }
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
        };
    }

    let (decoded, decomp_trunc) = decompress_body(raw, content_encoding);
    let truncated = raw_truncated || decomp_trunc;
    let lower_mime = mime.to_ascii_lowercase();

    if lower_mime.starts_with("image/") && !raw_truncated {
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
        };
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
            };
        }
        let is_text_mime = lower_mime.is_empty()
            || lower_mime.starts_with("text/")
            || lower_mime.contains("xml")
            || lower_mime.contains("javascript")
            || lower_mime.contains("x-www-form-urlencoded")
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
    }
}
