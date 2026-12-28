//! 抓包主动调试规则引擎（Map Local / Map Remote、请求/响应断点挂起枢纽与弱网限速计算）。
//!
//! 职责边界：
//! - URL 通配/子串匹配与 HTTP 方法匹配；
//! - Map Local 响应构造（内联文本或带 `4 MiB` 大小上限校验的本地文件）；
//! - Map Remote 目标 URL 解析与路径重写；
//! - 弱网延迟 / 限速 / 丢包判定；
//! - [`BreakpointHub`] 管理所有挂起中的请求/响应断点 `oneshot` 通道，支持停机/关闭时一键全量放行，防止任务泄漏。

use crate::models::{
    ProxyBreakpointHit, ProxyBreakpointResolution, ProxyBreakpointRule, ProxyDebugConfig,
    ProxyHeaderPair, ProxyRewriteRule,
};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::oneshot;

/// Map Local 读取本地文件的最大允许字节数（`4 MiB`）。
pub const MAX_MAP_LOCAL_FILE_BYTES: u64 = 4 * 1024 * 1024;
/// 单次断点等待用户处理的最长超时时间（超时后自动无修改放行，避免客户端无限挂死）。
pub const BREAKPOINT_TIMEOUT_SECS: u64 = 120;
/// 弱网单包最大 pacing 阻塞时间，确保停止代理时能及时响应取消。
const MAX_PACING_DELAY_MS: u64 = 10_000;

static LOSS_COUNTER: AtomicU64 = AtomicU64::new(0);

/// 挂起中的单条断点记录。
struct PendingBreakpoint {
    hit: ProxyBreakpointHit,
    tx: oneshot::Sender<ProxyBreakpointResolution>,
}

/// 获取断点列表锁（容忍 poison，临界区不会 panic 于持锁状态下破坏数据）。
fn lock_pending(
    m: &StdMutex<Vec<PendingBreakpoint>>,
) -> std::sync::MutexGuard<'_, Vec<PendingBreakpoint>> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// RAII 守卫：future 因客户端断连或停机被取消（`Drop`）时同步移除对应断点，并通知前端同步挂起数。
pub struct BreakpointGuard {
    hub: Arc<BreakpointHub>,
    id: String,
    notify: Option<Arc<tokio::sync::Notify>>,
}

impl BreakpointGuard {
    /// 为指定断点 ID 创建清理守卫。
    pub fn new(
        hub: Arc<BreakpointHub>,
        id: String,
        notify: Option<Arc<tokio::sync::Notify>>,
    ) -> Self {
        Self { hub, id, notify }
    }
}

impl Drop for BreakpointGuard {
    fn drop(&mut self) {
        if self.hub.remove(&self.id)
            && let Some(ref notify) = self.notify
        {
            notify.notify_one();
        }
    }
}

/// 线程安全的断点挂起与放行枢纽。
#[derive(Default)]
pub struct BreakpointHub {
    /// 叶子 `std::sync::Mutex`：临界区内绝不跨 `.await`，使 [`BreakpointGuard`] 可在 `Drop` 中同步清理。
    pending: StdMutex<Vec<PendingBreakpoint>>,
    seq: AtomicU64,
}

impl BreakpointHub {
    /// 创建空断点枢纽。
    pub fn new() -> Self {
        Self {
            pending: StdMutex::new(Vec::new()),
            seq: AtomicU64::new(1),
        }
    }

    /// 登记一条新命中的断点并分配唯一 ID，返回 `(带 ID 的快照, 放行接收通道)`。
    pub async fn register(
        &self,
        mut hit: ProxyBreakpointHit,
    ) -> (
        ProxyBreakpointHit,
        oneshot::Receiver<ProxyBreakpointResolution>,
    ) {
        let num = self.seq.fetch_add(1, Ordering::Relaxed);
        hit.id = format!("bp-{num}");
        let (tx, rx) = oneshot::channel();
        let out_hit = hit.clone();
        lock_pending(&self.pending).push(PendingBreakpoint { hit, tx });
        (out_hit, rx)
    }

    /// 返回当前全部等待中的断点快照列表。
    pub async fn list(&self) -> Vec<ProxyBreakpointHit> {
        lock_pending(&self.pending)
            .iter()
            .map(|p| p.hit.clone())
            .collect()
    }

    /// 返回当前挂起断点数。
    pub async fn count(&self) -> usize {
        lock_pending(&self.pending).len()
    }

    /// 按 ID 提交用户决策并唤醒对应挂起任务。
    pub async fn resolve(&self, id: &str, resolution: ProxyBreakpointResolution) -> bool {
        let removed = {
            let mut list = lock_pending(&self.pending);
            list.iter()
                .position(|p| p.hit.id == id)
                .map(|pos| list.remove(pos))
        };
        if let Some(entry) = removed {
            let _ = entry.tx.send(resolution);
            true
        } else {
            false
        }
    }

    /// 移除已超时的断点记录（若仍在等待列表中），返回是否实际移除了条目。
    pub fn remove(&self, id: &str) -> bool {
        let mut list = lock_pending(&self.pending);
        if let Some(pos) = list.iter().position(|p| p.hit.id == id) {
            list.remove(pos);
            true
        } else {
            false
        }
    }

    /// 无条件放行全部挂起中的断点（停止代理、禁用断点或应用退出时调用，防止连接悬挂）。
    pub async fn release_all(&self) {
        let drained: Vec<PendingBreakpoint> = {
            let mut list = lock_pending(&self.pending);
            std::mem::take(&mut *list)
        };
        for entry in drained {
            let _ = entry.tx.send(ProxyBreakpointResolution {
                action: "passthrough".to_string(),
                method: None,
                url: None,
                status: None,
                headers: None,
                body_text: None,
            });
        }
    }
}

/// 大小写不敏感的 URL 匹配：含 `*` 时按通配符顺序匹配分段，否则按子串匹配。
pub fn url_matches_pattern(url: &str, pattern: &str) -> bool {
    let pat = pattern.trim().to_ascii_lowercase();
    if pat.is_empty() {
        return false;
    }
    let hay = url.to_ascii_lowercase();
    if !pat.contains('*') {
        return hay.contains(&pat);
    }

    let parts: Vec<&str> = pat.split('*').collect();
    let mut pos = 0usize;
    let first_anchored = !pat.starts_with('*');
    let last_anchored = !pat.ends_with('*');

    for (idx, part) in parts.iter().enumerate() {
        if part.is_empty() {
            continue;
        }
        if idx == 0 && first_anchored {
            if !hay[pos..].starts_with(part) {
                return false;
            }
            pos += part.len();
        } else if idx == parts.len() - 1 && last_anchored {
            return hay[pos..].ends_with(part);
        } else if let Some(rel) = hay[pos..].find(part) {
            pos += rel + part.len();
        } else {
            return false;
        }
    }
    true
}

/// 校验 HTTP 方法是否命中规则（空、`ALL` 或缺省时匹配全部方法）。
pub fn method_matches(req_method: &str, rule_method: Option<&str>) -> bool {
    let Some(raw) = rule_method else {
        return true;
    };
    let clean = raw.trim();
    clean.is_empty() || clean.eq_ignore_ascii_case("ALL") || req_method.eq_ignore_ascii_case(clean)
}

/// 查找首个启用的命中 Map Local / Map Remote 重写规则。
pub fn find_matching_rewrite_rule<'a>(
    url: &str,
    method: &str,
    rules: &'a [ProxyRewriteRule],
) -> Option<&'a ProxyRewriteRule> {
    rules.iter().find(|r| {
        r.enabled
            && method_matches(method, r.method.as_deref())
            && url_matches_pattern(url, &r.match_pattern)
    })
}

/// 查找首个启用的命中断点规则（要求总开关 `breakpoints_enabled` 开启）。
pub fn find_matching_breakpoint_rule<'a>(
    url: &str,
    method: &str,
    phase: &str,
    cfg: &'a ProxyDebugConfig,
) -> Option<&'a ProxyBreakpointRule> {
    if !cfg.breakpoints_enabled {
        return None;
    }
    cfg.breakpoint_rules.iter().find(|r| {
        if !r.enabled {
            return false;
        }
        let phase_ok = match phase {
            "request" => r.break_request,
            "response" => r.break_response,
            _ => false,
        };
        phase_ok
            && method_matches(method, r.method.as_deref())
            && url_matches_pattern(url, &r.match_pattern)
    })
}

/// 构造 Map Local 响应的状态码、响应头与响应体（文件模式打开后校验大小并拦截 `blocked_dirs` 敏感目录）。
pub fn build_map_local_payload(
    rule: &ProxyRewriteRule,
    blocked_dirs: &[std::path::PathBuf],
) -> Result<(u16, Vec<ProxyHeaderPair>, Vec<u8>), String> {
    let status = if (100..=599).contains(&rule.local_status) {
        rule.local_status
    } else {
        200
    };

    let body = if rule.local_body_source == "file" {
        let raw_path = rule.local_file_path.trim();
        if raw_path.is_empty() || raw_path.starts_with('-') {
            return Err("Invalid Map Local file path".to_string());
        }
        let clean = crate::adb::strip_windows_verbatim_prefix_str(raw_path);
        let file_path = Path::new(clean);
        if !blocked_dirs.is_empty()
            && let Ok(canon_file) = std::fs::canonicalize(file_path)
            && blocked_dirs.iter().any(|dir| {
                std::fs::canonicalize(dir)
                    .map(|canon_dir| canon_file.starts_with(&canon_dir))
                    .unwrap_or(false)
            })
        {
            return Err(
                "Map Local cannot read files inside application data or config directory"
                    .to_string(),
            );
        }
        let file = std::fs::File::open(file_path)
            .map_err(|e| format!("Map Local file not accessible ({clean}): {e}"))?;
        let meta = file
            .metadata()
            .map_err(|e| format!("Map Local file metadata failed ({clean}): {e}"))?;
        if !meta.is_file() {
            return Err(format!("Map Local path is not a file: {clean}"));
        }
        if meta.len() > MAX_MAP_LOCAL_FILE_BYTES {
            return Err(format!(
                "Map Local file exceeds 4 MiB limit ({} bytes)",
                meta.len()
            ));
        }
        let mut buf = Vec::new();
        file.take(MAX_MAP_LOCAL_FILE_BYTES.saturating_add(1))
            .read_to_end(&mut buf)
            .map_err(|e| format!("Failed to read Map Local file: {e}"))?;
        if buf.len() as u64 > MAX_MAP_LOCAL_FILE_BYTES {
            return Err("Map Local file exceeds 4 MiB limit".to_string());
        }
        buf
    } else {
        rule.local_body.as_bytes().to_vec()
    };

    let mut headers = Vec::new();
    let mut has_ct = false;
    for h in &rule.local_headers {
        let name = h.name.trim();
        if name.is_empty() {
            continue;
        }
        if name.eq_ignore_ascii_case("content-type") {
            has_ct = true;
        }
        headers.push(ProxyHeaderPair {
            name: name.to_string(),
            value: h.value.clone(),
        });
    }
    if !has_ct {
        let ct = rule.local_content_type.trim();
        if !ct.is_empty() {
            headers.push(ProxyHeaderPair {
                name: "Content-Type".to_string(),
                value: ct.to_string(),
            });
        }
    }
    headers.push(ProxyHeaderPair {
        name: "X-Logcat-Studio-Mock".to_string(),
        value: "map-local".to_string(),
    });

    Ok((status, headers, body))
}

/// 解析绝对 `http://` 或 `https://` URL，返回 `(scheme, host, port, path_and_query)`（拒绝控制字符与空白防 CRLF 注入）。
pub fn parse_http_url(raw: &str) -> Result<(String, String, u16, String), String> {
    let trimmed = raw.trim();
    if trimmed.bytes().any(|b| b < 0x20 || b == 0x7F) {
        return Err("URL must not contain control characters".to_string());
    }
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", r)
    } else {
        return Err("URL must start with http:// or https://".to_string());
    };

    let (raw_authority, path_and_query) = match rest.find(['/', '?', '#']) {
        Some(idx) => {
            let auth = &rest[..idx];
            let tail = &rest[idx..];
            let tail = tail.split('#').next().unwrap_or(tail);
            if tail.starts_with('?') {
                (auth, format!("/{tail}"))
            } else if tail.is_empty() {
                (auth, "/".to_string())
            } else {
                (auth, tail.to_string())
            }
        }
        None => (rest, "/".to_string()),
    };

    if path_and_query.bytes().any(|b| b <= 0x20 || b == 0x7F) {
        return Err("URL path must not contain whitespace or control characters".to_string());
    }

    // 剥离可选的 `userinfo@`
    let authority = raw_authority
        .rsplit_once('@')
        .map(|(_, a)| a)
        .unwrap_or(raw_authority);

    let default_port = if scheme == "https" { 443 } else { 80 };
    let (host, port) = if let Some(r) = authority.strip_prefix('[') {
        let (h, after) = r
            .split_once(']')
            .ok_or_else(|| "Invalid IPv6 host in URL".to_string())?;
        let p = after
            .strip_prefix(':')
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(default_port);
        (h.to_string(), p)
    } else if let Some((h, p_str)) = authority.rsplit_once(':') {
        if let Ok(p) = p_str.parse::<u16>() {
            (h.to_string(), p)
        } else {
            (authority.to_string(), default_port)
        }
    } else {
        (authority.to_string(), default_port)
    };

    if host.trim().is_empty() || host.bytes().any(|b| b <= 0x20 || b == 0x7F) {
        return Err("Invalid URL host".to_string());
    }
    Ok((scheme.to_string(), host, port, path_and_query))
}

/// Map Remote 重写目标地址：若 `remote_target` 含明确非根路径或查询串则替换，否则保留原请求的 `path_and_query`。
pub fn rewrite_target_url(
    orig_path_and_query: &str,
    remote_target: &str,
) -> Result<(String, String, u16, String), String> {
    let (scheme, host, port, target_pq) = parse_http_url(remote_target)?;
    let eff_pq = if target_pq != "/" {
        target_pq
    } else {
        orig_path_and_query.to_string()
    };
    Ok((scheme, host, port, eff_pq))
}

/// 轻量无外部依赖的弱网丢包概率判定（`0` 永不丢包，`100` 必定丢包）。
pub fn should_drop_packet(loss_pct: u8) -> bool {
    if loss_pct == 0 {
        return false;
    }
    if loss_pct >= 100 {
        return true;
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    let seq = LOSS_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mixed = nanos
        .wrapping_mul(6364136223846793005)
        .wrapping_add(seq.wrapping_mul(1442695040888963407));
    ((mixed >> 16) % 100) < u64::from(loss_pct)
}

/// 计算指定字节数在 `kbps` 速率上限下应等待的 pacing 时长（单块封顶 `10s`）。
pub fn compute_pacing_delay(bytes: usize, kbps: u64) -> Option<Duration> {
    if bytes == 0 || kbps == 0 {
        return None;
    }
    let denom = kbps.saturating_mul(1024);
    if denom == 0 {
        return None;
    }
    let ms = ((bytes as u128).saturating_mul(1000) / u128::from(denom)) as u64;
    let clamped = ms.min(MAX_PACING_DELAY_MS);
    (clamped > 0).then(|| Duration::from_millis(clamped))
}
