//! 会话状态与核心数据结构模块。
//!
//! 负责维护全局 [`AppState`]、单路日志流的环形缓冲区 [`StreamStore`]、
//! 自动补全去重集合 [`LruSet`]、面板增量查询缓存 [`PaneCache`] 及录屏会话状态，
//! 并对外导出流管理、设备控制、面板查询、导入导出、媒体与调试工具等子模块。

use crate::adb::{
    AdbSource, MdnsService, ResolvedAdb, configure_background_command, fetch_process_map,
    get_foreground_package as adb_get_foreground_package, list_devices_cached,
    list_installed_packages, parse_mdns_services, parse_wlan_ip, resolve_adb_info_with_resource,
    run_adb_bytes, run_adb_capture, run_adb_capture_timeout,
};
use crate::logcat_io::{export_logcat_json, export_plain_text, import_logcat_auto};
use crate::models::{
    AutocompleteSuggestions, CrashSummaryItem, DeviceInfo, DiagnosticsInfo, DisplayRow, EntryType,
    FoldRuleInput, LogEntry, LogLevel, MarkerTick, PackageAliasMap, QueryEvalResult,
    StreamStatusEvent, StreamUpdateEvent, TimestampMatchResult,
};
use crate::parser::{LogcatStreamAssembler, now_epoch};
use crate::query::{CompiledQuery, compile_query};
use crate::retrace::{Mapping, index_mapping_file};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use regex::RegexBuilder;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{Mutex, Notify, RwLock, watch};

/// 生成进程内唯一临时序号，避免同毫秒并发拉取/推送/安装临时文件撞名。
pub(super) fn next_temp_seq() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    SEQ.fetch_add(1, Ordering::Relaxed)
}

/// 暴露给同 crate 模块（如 `xlog.rs` 临时文件命名）使用的进程内唯一序号生成器。
pub(crate) fn next_temp_seq_pub() -> u64 {
    next_temp_seq()
}

/// 生成仅当前所有者可访问的私有目录（拒绝复用已存在符号链接，Unix 下收紧权限为 `0o700`）。
pub(super) fn create_private_dir_sync(path: &std::path::Path) -> Result<(), String> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("Refusing to reuse non-directory or symlink temp path".to_string());
        }
    } else {
        std::fs::create_dir_all(path).map_err(|e| format!("Failed to create temp dir: {e}"))?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Failed to set private temp dir permissions: {e}"))?;
    }
    Ok(())
}

/// 清洗从设备拉取到本地临时目录的文件名，避免特殊字符造成路径异常。
pub(super) fn sanitize_local_filename(name: &str, fallback: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.').trim();
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

/// 执行 `adb pull <remote> <local>`，在 Windows 非 ASCII 本地目标路径失败时自动经纯 ASCII 临时文件兜底并清理。
pub(super) async fn adb_pull_file_with_ascii_fallback(
    adb: &std::path::Path,
    serial: &str,
    remote_path: &str,
    local_target: &str,
    timeout: Duration,
    tmp_prefix: &str,
    tmp_ext: &str,
) -> Result<(), String> {
    match run_adb_capture_timeout(
        adb,
        &["-s", serial, "pull", remote_path, local_target],
        timeout,
    )
    .await
    {
        Ok(_) => Ok(()),
        Err(first_err) => {
            if !cfg!(target_os = "windows")
                || local_target.is_ascii()
                || !should_retry_ascii_temp_path(&first_err)
            {
                return Err(first_err);
            }
            let tmp_dir = select_ascii_pull_temp_dir_async().await;
            let tmp_file = tmp_dir.join(format!(
                "{tmp_prefix}_{}_{}_{}{tmp_ext}",
                std::process::id(),
                chrono::Utc::now().timestamp_millis(),
                next_temp_seq()
            ));
            let tmp_str = tmp_file.to_string_lossy().to_string();
            if let Err(retry_err) = run_adb_capture_timeout(
                adb,
                &["-s", serial, "pull", remote_path, &tmp_str],
                timeout,
            )
            .await
            {
                let _ = tokio::fs::remove_file(&tmp_file).await;
                return Err(format!("{first_err} (ASCII fallback failed: {retry_err})"));
            }
            let dst = local_target.to_string();
            tokio::task::spawn_blocking(move || {
                let copy_res = std::fs::copy(&tmp_file, &dst)
                    .map(|_| ())
                    .map_err(|e| format!("Failed to save file: {e}"));
                let _ = std::fs::remove_file(&tmp_file);
                copy_res
            })
            .await
            .map_err(|e| format!("Save file task failed: {e}"))?
        }
    }
}

/// 执行本地文件传向设备的 `adb install` / `adb push`，在 Windows 非 ASCII 源路径失败时经纯 ASCII 临时文件重试。
/// 拷贝中途失败时立即删除半成品临时文件，避免残留大体积 `.apk` / `.tmp`。
pub(crate) async fn adb_transfer_local_file_with_ascii_fallback(
    adb: &std::path::Path,
    args: &[&str],
    local_arg_index: usize,
    local_src: &std::path::Path,
    timeout: Duration,
    tmp_prefix: &str,
    tmp_ext: &str,
) -> Result<String, String> {
    let local_str = args.get(local_arg_index).copied().unwrap_or_default();
    match run_adb_capture_timeout(adb, args, timeout).await {
        Ok(out) => Ok(out),
        Err(first_err) => {
            if !cfg!(target_os = "windows")
                || local_str.is_ascii()
                || !should_retry_ascii_temp_path(&first_err)
            {
                return Err(first_err);
            }
            let tmp_dir = select_ascii_pull_temp_dir_async().await;
            let tmp_file = tmp_dir.join(format!(
                "{tmp_prefix}_{}_{}_{}{tmp_ext}",
                std::process::id(),
                chrono::Utc::now().timestamp_millis(),
                next_temp_seq()
            ));
            let tmp_str = tmp_file.to_string_lossy().to_string();
            let src_clone = local_src.to_path_buf();
            let tmp_clone = tmp_file.clone();
            let copy_res = tokio::task::spawn_blocking(move || {
                let res = std::fs::copy(&src_clone, &tmp_clone);
                if res.is_err() {
                    let _ = std::fs::remove_file(&tmp_clone);
                }
                res
            })
            .await
            .map_err(|e| format!("Copy temp file task failed: {e}"))?;
            if copy_res.is_err() {
                return Err(first_err);
            }
            let mut retry_args = args.to_vec();
            if let Some(slot) = retry_args.get_mut(local_arg_index) {
                *slot = &tmp_str;
            }
            let res = run_adb_capture_timeout(adb, &retry_args, timeout).await;
            let _ = tokio::fs::remove_file(&tmp_file).await;
            res.map_err(|retry_err| format!("{first_err} (ASCII fallback failed: {retry_err})"))
        }
    }
}

/// 判断 `adb` 错误是否值得在 Windows 非 ASCII 路径下拷贝到 ASCII 临时目录重试。
/// 对明确的设备离线、未授权、超时、空间不足或安装业务错误直接快速失败，避免无意义拷贝大文件。
pub(super) fn should_retry_ascii_temp_path(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    !lower.contains("device offline")
        && !lower.contains("device not found")
        && !lower.contains("no devices")
        && !lower.contains("unauthorized")
        && !lower.contains("install_failed_")
        && !lower.contains("install_parse_failed_")
        && !lower.contains("no space left")
        && !lower.contains("permission denied")
        && !lower.contains("remote object")
        && !lower.contains("timed out")
}

/// 有界最近最少使用（LRU）字符串集合，用于维护 Tag、包名与进程名的自动补全候选集。
///
/// 通过单调递增序号 `seq` 结合惰性淘汰队列 `order` 实现均摊 O(1) 的插入与容量控制，
/// 避免在更新已有元素热度时线性扫描 `VecDeque`。
pub struct LruSet {
    max_len: usize,
    seq: u64,
    items: HashMap<Arc<str>, u64>,
    order: VecDeque<(Arc<str>, u64)>,
}

impl LruSet {
    /// 创建一个最大容量为 `max_len` 的 [`LruSet`]。
    pub fn new(max_len: usize) -> Self {
        Self {
            max_len,
            seq: 0,
            items: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    /// 插入或刷新一个元素；已存在时零分配复用既有 `Arc<str>`，超出 `max_len` 时淘汰最久未更新的条目。
    pub fn insert(&mut self, value: &str) {
        self.seq += 1;
        let stamp = self.seq;
        let key: Arc<str> = if let Some((existing, _)) = self.items.get_key_value(value) {
            let k = Arc::clone(existing);
            if let Some(entry_stamp) = self.items.get_mut(value) {
                *entry_stamp = stamp;
            }
            k
        } else {
            let k: Arc<str> = Arc::from(value);
            self.items.insert(Arc::clone(&k), stamp);
            k
        };
        self.order.push_back((key, stamp));
        // 惰性淘汰：只有队列头部的版本号与哈希表中最新版本号一致时，才说明该键未被后续重新插入刷新，可以安全移除。
        while self.items.len() > self.max_len {
            let Some((old_val, old_stamp)) = self.order.pop_front() else {
                break;
            };
            if self.items.get(&old_val).copied() == Some(old_stamp) {
                self.items.remove(&old_val);
            }
        }
        // 当唯一键数长期低于 max_len 时，重复刷新会导致 order 不断堆积过期版本号；超阈值时原地压缩回收内存。
        let compact_threshold = self.max_len.saturating_mul(2).max(64);
        if self.order.len() > compact_threshold {
            self.order
                .retain(|(k, s)| self.items.get(k).copied() == Some(*s));
        }
    }

    /// 返回按字典序排序后的全部候选字符串，供前端自动补全使用。
    pub fn to_sorted_vec(&self) -> Vec<String> {
        let mut out: Vec<String> = self.items.keys().map(|k| k.as_ref().to_string()).collect();
        out.sort();
        out
    }
}

/// 暂停窗格持有的零拷贝日志快照（共享 `Arc<LogEntry>`，与实时 `StreamStore` 生命周期解耦）。
///
/// 内部 `entries` 按 `id` 严格连续递增，支持 O(1) 下标定位；即使实时流环形缓冲后续发生淘汰，
/// 暂停窗格的滚动切片、查询重算、页内搜索、崩溃汇总与导出均继续完整可读；
/// `captured_at_sec` 固定 `age:` 时间窗过滤基准，防止暂停良久后重算筛选导致快照被清空。
#[derive(Debug, Clone)]
pub struct PauseSnapshot {
    pub stream_key: String,
    pub min_entry_id: u64,
    pub max_entry_id: u64,
    pub captured_at_sec: i64,
    pub entries: Vec<Arc<LogEntry>>,
}

impl PauseSnapshot {
    /// 按全局递增 `id` 在 O(1) 时间内查找快照中的日志条目。
    pub fn get_by_id(&self, id: u64) -> Option<&LogEntry> {
        let first_id = self.entries.first()?.id;
        if id < first_id {
            return None;
        }
        self.entries.get((id - first_id) as usize).map(Arc::as_ref)
    }

    /// 按全局递增 `id` 在 O(1) 时间内克隆快照条目的零拷贝 `Arc<LogEntry>`。
    pub fn get_arc_by_id(&self, id: u64) -> Option<Arc<LogEntry>> {
        let first_id = self.entries.first()?.id;
        if id < first_id {
            return None;
        }
        self.entries.get((id - first_id) as usize).cloned()
    }

    /// 返回快照首条日志 ID（快照为空时返回 `None`）。
    pub fn front_id(&self) -> Option<u64> {
        self.entries.first().map(|e| e.id)
    }
}

/// 单路设备或离线日志流的内存存储与环形缓冲区。
///
/// 按字节上限 `max_bytes` 维护有序日志序列 `entries`（`id` 从 1 连续递增），
/// 同时保存进程 PID 到名称的映射、PID 回填版本号以及用于停止/唤醒后台任务的信号通道。
pub struct StreamStore {
    pub serial: String,
    pub is_offline: bool,
    pub entries: VecDeque<Arc<LogEntry>>,
    pub total_bytes: usize,
    pub max_bytes: usize,
    pub next_id: u64,
    pub pid_map: HashMap<u32, String>,
    pub backfill_version: u64,
    pub known_tags: LruSet,
    pub known_packages: LruSet,
    pub known_processes: LruSet,
    pub cancel_tx: Option<watch::Sender<bool>>,
    pub refresh_pids: Arc<Notify>,
    pub created_at: std::time::Instant,
    pub last_emit_at: Option<std::time::Instant>,
    pub has_unemitted: bool,
    pub reader_handle: Option<tauri::async_runtime::JoinHandle<()>>,
    pub tracker_handle: Option<tauri::async_runtime::JoinHandle<()>>,
}

impl StreamStore {
    /// 创建新的 [`StreamStore`] 实例。
    ///
    /// - `serial`: 设备序列号或离线流标识
    /// - `is_offline`: 是否为导入的离线日志流
    /// - `max_bytes`: 环形缓冲区允许占用的最大近似字节数
    pub fn new(serial: String, is_offline: bool, max_bytes: usize) -> Self {
        Self {
            serial,
            is_offline,
            entries: VecDeque::with_capacity(4096),
            total_bytes: 0,
            max_bytes,
            next_id: 1,
            pid_map: HashMap::new(),
            backfill_version: 0,
            known_tags: LruSet::new(4000),
            known_packages: LruSet::new(4000),
            known_processes: LruSet::new(2000),
            cancel_tx: None,
            refresh_pids: Arc::new(Notify::new()),
            created_at: std::time::Instant::now(),
            last_emit_at: None,
            has_unemitted: false,
            reader_handle: None,
            tracker_handle: None,
        }
    }

    /// 追加一条日志条目到环形缓冲区，并在超出字节上限时淘汰最旧条目。
    pub fn push_entry(&mut self, mut entry: LogEntry) {
        entry.id = self.next_id;
        self.next_id += 1;

        // 若原始日志未带包名（常见于早期系统日志或仅含 PID 的格式），尝试用已缓存的 pid_map 即时补全。
        if entry.package_name.is_empty()
            && entry.pid > 0
            && let Some(proc_name) = self.pid_map.get(&entry.pid)
        {
            entry.process_name = proc_name.clone();
            entry.package_name = extract_package_from_process(proc_name);
        }

        if !entry.tag.is_empty() {
            self.known_tags.insert(&entry.tag);
        }
        if !entry.package_name.is_empty() {
            self.known_packages.insert(&entry.package_name);
        }
        if !entry.process_name.is_empty() {
            self.known_processes.insert(&entry.process_name);
        }

        self.total_bytes += entry.approx_bytes();
        self.entries.push_back(Arc::new(entry));

        // 环形淘汰时至少保留最新 1 条日志，避免单条超大堆栈日志刚写入就被立即驱逐。
        while self.total_bytes > self.max_bytes && self.entries.len() > 1 {
            if let Some(popped) = self.entries.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(popped.approx_bytes());
            }
        }
    }

    /// 根据全局递增 `id` 在 O(1) 时间内查找日志条目；若已被环形淘汰则返回 `None`。
    pub fn get_by_id(&self, id: u64) -> Option<&LogEntry> {
        let first_id = self.entries.front()?.id;
        if id < first_id {
            return None;
        }
        // `entries` 中的条目 ID 从 `first_id` 起严格连续递增，因此可直接通过偏移量索引。
        self.entries.get((id - first_id) as usize).map(Arc::as_ref)
    }

    /// 根据全局递增 `id` 在 O(1) 时间内克隆零拷贝 `Arc<LogEntry>`；若已被环形淘汰则返回 `None`。
    pub fn get_arc_by_id(&self, id: u64) -> Option<Arc<LogEntry>> {
        let first_id = self.entries.front()?.id;
        if id < first_id {
            return None;
        }
        // `entries` 中的条目 ID 从 `first_id` 起严格连续递增，因此可直接通过偏移量索引。
        self.entries.get((id - first_id) as usize).cloned()
    }

    /// 截取 `[min_entry_id, max_entry_id]` 区间内的零拷贝 `Arc<LogEntry>` 冻结快照，
    /// 供暂停窗格脱离实时环形缓冲淘汰独立保留现场。
    pub fn snapshot_range(
        &self,
        stream_key: &str,
        min_entry_id: u64,
        max_entry_id: u64,
        captured_at_sec: i64,
    ) -> PauseSnapshot {
        let Some(front) = self.entries.front() else {
            return PauseSnapshot {
                stream_key: stream_key.to_string(),
                min_entry_id,
                max_entry_id,
                captured_at_sec,
                entries: Vec::new(),
            };
        };
        let front_id = front.id;
        if max_entry_id < front_id {
            return PauseSnapshot {
                stream_key: stream_key.to_string(),
                min_entry_id,
                max_entry_id,
                captured_at_sec,
                entries: Vec::new(),
            };
        }
        let start_id = min_entry_id.max(front_id);
        if start_id > max_entry_id {
            return PauseSnapshot {
                stream_key: stream_key.to_string(),
                min_entry_id,
                max_entry_id,
                captured_at_sec,
                entries: Vec::new(),
            };
        }
        let start_idx = (start_id - front_id) as usize;
        let end_idx_excl = ((max_entry_id - front_id) as usize)
            .saturating_add(1)
            .min(self.entries.len());
        if start_idx >= end_idx_excl {
            return PauseSnapshot {
                stream_key: stream_key.to_string(),
                min_entry_id,
                max_entry_id,
                captured_at_sec,
                entries: Vec::new(),
            };
        }
        let entries: Vec<Arc<LogEntry>> = self
            .entries
            .range(start_idx..end_idx_excl)
            .map(Arc::clone)
            .collect();
        PauseSnapshot {
            stream_key: stream_key.to_string(),
            min_entry_id,
            max_entry_id,
            captured_at_sec,
            entries,
        }
    }

    /// 清空当前缓冲的所有日志条目并重置字节计数，保留递增 `next_id` 以维持各面板游标单调性。
    pub fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
    }
}

/// 从进程名中提取应用包名；以 `[` 开头的是内核线程（如 `[kworker/...]`），没有对应包名。
fn extract_package_from_process(proc_name: &str) -> String {
    if proc_name.starts_with('[') {
        return String::new();
    }
    proc_name.to_string()
}

/// `DisplaySlot.level_flags` 位掩码（仅对未折叠的真实日志置位，供满缓冲增量淘汰同步扣减统计）。
pub(super) const SLOT_FLAG_ERR: u8 = 1;
pub(super) const SLOT_FLAG_WARN: u8 = 2;
pub(super) const SLOT_FLAG_CRASH: u8 = 4;

/// 面板折叠渲染槽位，表示一条可见日志及其后折叠的连续同类条目数量。
#[derive(Debug, Clone)]
pub struct DisplaySlot {
    pub entry_id: u64,
    pub folded_count: usize,
    pub folded_label: Option<String>,
    pub folded_expanded: bool,
    pub level_flags: u8,
}

/// 当前面板匹配日志的统计快照（时间轴标记及各级别计数）。
#[derive(Debug, Clone)]
pub struct StatsSnapshot {
    pub markers: Vec<MarkerTick>,
    pub error_count: usize,
    pub warn_count: usize,
    pub crash_count: usize,
    pub has_crash_in_window: bool,
    pub last_markers_at: Option<std::time::Instant>,
    pub markers_dirty: bool,
}

/// 单个前端日志面板的增量过滤与折叠缓存。
///
/// 通过记录上次扫描游标 `last_scanned_id` 以及 `aliases_version`、`backfill_version`、`fold_sig` 等版本戳，
/// 在流追加新日志时仅增量评估新增部分；当过滤条件、别名或回填状态变化时自动失效并全量重建。
pub struct PaneCache {
    pub stream_key: String,
    pub query_str: String,
    pub case_sensitive: bool,
    pub min_entry_id: u64,
    pub max_entry_id: Option<u64>,
    pub paused_snapshot: Option<Arc<PauseSnapshot>>,
    pub aliases_version: u64,
    pub backfill_version: u64,
    pub last_scanned_id: u64,
    pub compiled: Option<CompiledQuery>,
    pub query_error: Option<String>,
    pub last_age_eval_sec: i64,
    /// `TimeBound::TimeOfDay`（`from:HH:MM:SS` / `to:HH:MM:SS`）求值时使用的本地锚定日期，跨午夜或设备日期变化时触发全量重建。
    pub time_anchor_date: Option<chrono::NaiveDate>,
    pub matched_ids: VecDeque<u64>,
    pub display_slots: VecDeque<DisplaySlot>,
    pub fold_sig: u64,
    pub folds_initialized: bool,
    pub(super) compiled_folds: Vec<CompiledFoldRule>,
    pub stats: Option<StatsSnapshot>,
    /// 后端主动清空/重启/解绑流后置位，确保共享同一流的兄弟窗格下次 sync 收到全量失效哨兵 `u32::MAX`
    pub(super) pending_full_invalidate: bool,
}

impl Default for PaneCache {
    fn default() -> Self {
        Self {
            stream_key: String::new(),
            query_str: String::new(),
            case_sensitive: false,
            min_entry_id: 0,
            max_entry_id: None,
            paused_snapshot: None,
            aliases_version: u64::MAX,
            backfill_version: u64::MAX,
            last_scanned_id: 0,
            compiled: None,
            query_error: None,
            last_age_eval_sec: 0,
            time_anchor_date: None,
            matched_ids: VecDeque::new(),
            display_slots: VecDeque::new(),
            fold_sig: 0,
            folds_initialized: false,
            compiled_folds: Vec::new(),
            stats: None,
            pending_full_invalidate: false,
        }
    }
}

/// 正在进行的设备录屏会话，记录设备端临时文件路径、原 `show_touches` 值、精确远端 PID、诊断输出与子进程句柄。
pub struct ScreenRecordSession {
    pub remote_path: String,
    pub restore_show_touches: Option<String>,
    pub child: Option<tokio::process::Child>,
    /// 设备端 `screenrecord` 精确 PID（由 `echo __REC_PID__:$$; exec screenrecord ...` 捕获，0 表示尚未捕获）
    pub remote_pid: Arc<std::sync::atomic::AtomicU32>,
    /// 有界收集的 `screenrecord` stdout/stderr 诊断输出（上限 8 KiB）
    pub output_tail: Arc<std::sync::Mutex<String>>,
    /// 标记子进程是否在用户点击停止前已提前退出
    pub exited_early: bool,
    /// 标记封尾等待 8s 后仍超时被迫强杀
    pub timed_out_finalize: bool,
}

/// 缓存的设备基础属性元组：`(model, android_version, api_level)`。
pub type DevicePropTuple = (String, String, Option<u32>);

/// 独立工具窗口的串行创建锁与原子启动状态（`(ready, pending_launch)` 合入同一把锁，消除双投递或丢失竞态）。
pub struct ToolWindowSlot<T> {
    pub lock: Mutex<()>,
    pub state: Mutex<(bool, Option<T>)>,
}

impl<T> Default for ToolWindowSlot<T> {
    fn default() -> Self {
        Self {
            lock: Mutex::new(()),
            state: Mutex::new((false, None)),
        }
    }
}

/// Android 零售 Root 机的 `su` 调用约定（兼容 Magisk / KernelSU / APatch 与旧版 `su 0 sh -c`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SuMode {
    DashC,
    ZeroShC,
}

/// 包装一条需要在 Android `su` 提权下执行的 shell 命令。
pub fn wrap_su_command(cmd: &str, mode: SuMode) -> String {
    let quoted = crate::session::adb_tools::shell_single_quote(cmd);
    match mode {
        SuMode::DashC => format!("su -c {quoted}"),
        SuMode::ZeroShC => format!("su 0 sh -c {quoted}"),
    }
}

/// ADB 可执行路径解析与设备元信息叶子缓存服务。
///
/// 内部各 `Mutex` 缓存表均为叶子锁，严禁持有期间执行任何外部进程或 `.await` 阻塞 I/O。
pub struct AdbService {
    pub custom_adb_path: RwLock<Option<String>>,
    /// 串行化 `set_adb_path` 切换流程，避免并发变更导致实时日志流被误清空丢弃
    pub adb_path_lock: Mutex<()>,
    pub resource_dir: RwLock<Option<PathBuf>>,
    pub resolved_adb_cache: RwLock<Option<ResolvedAdb>>,
    pub adb_cache_gen: std::sync::atomic::AtomicU64,
    pub prop_cache: Mutex<HashMap<String, DevicePropTuple>>,
    /// 设备已安装应用 APK 路径缓存：`(serial, package_name) -> apk_path`（叶子锁，严禁跨 `.await` 持锁）
    pub pkg_apk_cache: Mutex<HashMap<(String, String), String>>,
    /// 设备应用显示名称缓存：`(serial, apk_path, prefer_zh) -> Option<app_name>`（`None` 为负缓存，叶子锁，严禁跨 `.await` 持锁）
    pub app_label_cache: Mutex<HashMap<(String, String, bool), Option<String>>>,
    /// 设备 `adb shell -T` 二进制无损通道探测缓存：`(adb_path, serial) -> is_binary_safe`（叶子锁，严禁跨 `.await` 持锁）
    pub shell_t_cache: Mutex<HashMap<(PathBuf, String), bool>>,
    /// 设备 Android API 等级缓存：`serial -> Option<sdk_int>`（叶子锁，严禁跨 `.await` 持锁）
    pub sdk_level_cache: Mutex<HashMap<String, Option<u32>>>,
    /// 设备 `su` Root 可用性与调用格式缓存：`serial -> Option<SuMode>`（叶子锁，严禁跨 `.await` 持锁）
    pub su_mode_cache: Mutex<HashMap<String, Option<SuMode>>>,
    /// 设备 `/system/bin/unzip` 可用性缓存：`serial -> bool`（叶子锁，严禁跨 `.await` 持锁）
    pub unzip_available_cache: Mutex<HashMap<String, bool>>,
    /// 已部署剪贴板 DEX 桥接器的设备集合：`(adb_path, serial)`（叶子锁，严禁跨 `.await` 持锁）
    pub clip_bridge_deployed: Mutex<HashSet<(PathBuf, String)>>,
}

impl AdbService {
    /// 初始化空的 ADB 路径与设备属性缓存服务。
    pub fn new() -> Self {
        Self {
            custom_adb_path: RwLock::new(None),
            adb_path_lock: Mutex::new(()),
            resource_dir: RwLock::new(None),
            resolved_adb_cache: RwLock::new(None),
            adb_cache_gen: std::sync::atomic::AtomicU64::new(0),
            prop_cache: Mutex::new(HashMap::new()),
            pkg_apk_cache: Mutex::new(HashMap::new()),
            app_label_cache: Mutex::new(HashMap::new()),
            shell_t_cache: Mutex::new(HashMap::new()),
            sdk_level_cache: Mutex::new(HashMap::new()),
            su_mode_cache: Mutex::new(HashMap::new()),
            unzip_available_cache: Mutex::new(HashMap::new()),
            clip_bridge_deployed: Mutex::new(HashSet::new()),
        }
    }

    /// 清除已缓存的 ADB 解析结果与设备属性退避缓存（在持有写锁期间递增代次并清空，消除并发 TOCTOU 竞态）。
    pub async fn invalidate_adb_cache(&self) {
        let mut cache_guard = self.resolved_adb_cache.write().await;
        self.adb_cache_gen
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        *cache_guard = None;
        self.sdk_level_cache.lock().await.clear();
        self.su_mode_cache.lock().await.clear();
        self.unzip_available_cache.lock().await.clear();
        crate::adb::clear_prop_fail_backoff();
    }

    /// 解析当前生效的 ADB 可执行文件路径与来源分类（带锁内代次校验缓存，防并发探测覆盖最新 `set_adb_path`）。
    pub async fn get_adb_info(&self) -> Option<ResolvedAdb> {
        if let Some(cached) = self.resolved_adb_cache.read().await.clone() {
            return Some(cached);
        }
        let cache_gen = self.adb_cache_gen.load(std::sync::atomic::Ordering::SeqCst);
        let custom = self.custom_adb_path.read().await.clone();
        let resource_dir = self.resource_dir.read().await.clone();
        let resolved = tokio::task::spawn_blocking(move || {
            resolve_adb_info_with_resource(custom.as_deref(), resource_dir.as_deref())
        })
        .await
        .ok()
        .flatten();
        let mut cache_guard = self.resolved_adb_cache.write().await;
        if self.adb_cache_gen.load(std::sync::atomic::Ordering::SeqCst) == cache_gen {
            *cache_guard = resolved.clone();
        }
        resolved
    }

    /// 解析当前生效的 ADB 可执行文件路径（自定义路径 -> 系统 SDK / PATH -> 便携目录 -> 随包内置兜底）。
    pub async fn get_adb_path(&self) -> Option<PathBuf> {
        self.get_adb_info().await.map(|r| r.path)
    }
}

/// 实时/离线日志流、窗格增量缓存、包名别名与 R8 混淆映射核心服务。
///
/// # 锁顺序
/// 严格遵循 `streams` → [`StreamStore`] → [`PaneCache`]，外层 `pane_caches` 仅瞬时克隆句柄后立即释放。
pub struct LogStreamService {
    pub max_buffer_bytes: RwLock<usize>,
    /// 包名别名映射与其单调版本号（合入单锁原子读写，彻底消除双锁撕裂读竞态）
    pub aliases_state: RwLock<(Arc<PackageAliasMap>, u64)>,
    pub streams: Mutex<HashMap<String, Arc<Mutex<StreamStore>>>>,
    /// 正在 `sync_pane_query` 中绑定至窗格的在途流引用计数（叶子同步锁，严禁跨 `.await` 持锁；防绑定与孤儿流回收 TOCTOU）。
    pub in_flight_stream_bindings: std::sync::Mutex<HashMap<String, usize>>,
    /// 单调递增的流绑定完成代次：每次窗格完成流绑定释放守卫前递增，供孤儿流回收二次校验是否并发落盘。
    pub stream_bind_epoch: std::sync::atomic::AtomicU64,
    /// 当主动查询返回空设备列表时置位，提示后台 watcher 下一轮清空去重快照并重新推送，防止冷启动丢包死锁。
    pub(super) device_watcher_resync: std::sync::atomic::AtomicBool,
    pub offline_devices: Mutex<Vec<DeviceInfo>>,
    pub offline_counter: Mutex<u64>,
    pub pane_caches: Mutex<HashMap<String, Arc<Mutex<PaneCache>>>>,
    pub mapping: RwLock<Option<Arc<Mapping>>>,
    /// 单调递增的 Mapping 加载/清空代次（用于使 APK 反编译缓存感知原地覆写重加载）。
    pub mapping_rev: std::sync::atomic::AtomicU64,
    pub shutdown_tx: watch::Sender<bool>,
}

impl LogStreamService {
    /// 初始化日志流服务（默认单设备缓冲上限 20 MB，预置空的 `mine` 包别名）。
    pub fn new() -> Self {
        let mut default_aliases = HashMap::new();
        default_aliases.insert("mine".to_string(), Vec::new());
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        Self {
            max_buffer_bytes: RwLock::new(20 * 1024 * 1024),
            aliases_state: RwLock::new((Arc::new(default_aliases), 1)),
            streams: Mutex::new(HashMap::new()),
            in_flight_stream_bindings: std::sync::Mutex::new(HashMap::new()),
            stream_bind_epoch: std::sync::atomic::AtomicU64::new(0),
            device_watcher_resync: std::sync::atomic::AtomicBool::new(false),
            offline_devices: Mutex::new(Vec::new()),
            offline_counter: Mutex::new(1),
            pane_caches: Mutex::new(HashMap::new()),
            mapping: RwLock::new(None),
            mapping_rev: std::sync::atomic::AtomicU64::new(0),
            shutdown_tx,
        }
    }

    /// 瞬时获取指定窗格的独立缓存锁句柄（不长期持有外层 Map 锁）。
    pub(crate) async fn get_pane_cache(&self, pane_id: &str) -> Option<Arc<Mutex<PaneCache>>> {
        self.pane_caches.lock().await.get(pane_id).cloned()
    }

    /// 瞬时获取或创建指定窗格的独立缓存锁句柄（不长期持有外层 Map 锁）。
    pub(crate) async fn get_or_create_pane_cache(&self, pane_id: &str) -> Arc<Mutex<PaneCache>> {
        let mut map = self.pane_caches.lock().await;
        map.entry(pane_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(PaneCache::default())))
            .clone()
    }

    /// 瞬时快照所有活跃窗格的缓存句柄列表，避免遍历期间长时间锁住外层 Map。
    pub(crate) async fn snapshot_all_pane_caches(&self) -> Vec<(String, Arc<Mutex<PaneCache>>)> {
        self.pane_caches
            .lock()
            .await
            .iter()
            .map(|(k, v)| (k.clone(), Arc::clone(v)))
            .collect()
    }

    /// 登记一次在途窗格流绑定，返回 RAII 守卫；在守卫释放前孤儿流回收不会误杀对应 `stream_key`。
    pub(super) fn begin_stream_bind(&self, stream_key: &str) -> StreamBindGuard<'_> {
        {
            let mut map = self
                .in_flight_stream_bindings
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *map.entry(stream_key.to_string()).or_insert(0) += 1;
        }
        StreamBindGuard {
            streams: self,
            stream_key: stream_key.to_string(),
        }
    }
}

/// 设备工具状态服务：托管录屏会话、Bugreport 任务、scrcpy 投屏会话及 ADB/Xlog 工具窗口槽位与原生窗口主题。
pub struct DeviceToolsState {
    pub screen_records: Mutex<HashMap<String, Arc<Mutex<ScreenRecordSession>>>>,
    /// 按设备互斥托管的后台 Bugreport 采集任务表（叶子锁，严禁跨 `.await` 持锁）
    pub bugreport_jobs: Mutex<HashMap<String, BugreportJobHandle>>,
    /// 当前正在启动或运行中的 scrcpy 投屏会话表（叶子同步锁，严禁跨 `.await` 持锁；用于按设备防重、运行态广播与退出关闭）
    pub active_scrcpy: Arc<std::sync::Mutex<HashMap<String, ScrcpySessionEntry>>>,
    /// 独立「ADB 工具箱」窗口串行锁与原子启动状态
    pub adb_tools_window: ToolWindowSlot<crate::models::AdbToolsWindowLaunch>,
    /// 独立「Xlog 解密」窗口串行锁与原子启动状态
    pub xlog_window: ToolWindowSlot<crate::models::XlogWindowLaunch>,
    /// 记录最近一次由前端同步的原生窗口主题，供新建副窗口（如存储检查器）冷启时直接应用
    pub current_window_theme: std::sync::RwLock<Option<tauri::Theme>>,
    /// 有界脱敏错误摘要缓冲（最多保留 64 条，供诊断信息包导出；叶子锁，严禁跨 `.await` 持锁）
    pub recent_errors: std::sync::Mutex<VecDeque<String>>,
    /// 无锁记录运行中的 Bugreport 数量，供 ADB 工具箱关窗拦截使用。
    pub active_bugreport_count: std::sync::atomic::AtomicUsize,
}

impl DeviceToolsState {
    /// 初始化空的设备工具会话与副窗口状态。
    pub fn new() -> Self {
        Self {
            screen_records: Mutex::new(HashMap::new()),
            bugreport_jobs: Mutex::new(HashMap::new()),
            active_scrcpy: Arc::new(std::sync::Mutex::new(HashMap::new())),
            adb_tools_window: ToolWindowSlot::default(),
            xlog_window: ToolWindowSlot::default(),
            current_window_theme: std::sync::RwLock::new(None),
            recent_errors: std::sync::Mutex::new(VecDeque::with_capacity(64)),
            active_bugreport_count: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    /// 无锁判断是否存在正在执行的 Bugreport 任务。
    pub fn has_active_bugreports(&self) -> bool {
        self.active_bugreport_count
            .load(std::sync::atomic::Ordering::Acquire)
            > 0
    }

    /// 追加一条带 UTC 时间戳的脱敏截断错误摘要至有界缓冲（最多保留 64 条）。
    pub fn record_diagnostic_error(&self, msg: &str) {
        const MAX_ERRORS: usize = 64;
        let sanitized = tools::redact_diagnostic_text(msg);
        if sanitized.is_empty() {
            return;
        }
        let stamped = format!(
            "{} {sanitized}",
            chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ")
        );
        let mut guard = self.recent_errors.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_ERRORS {
            guard.pop_front();
        }
        guard.push_back(stamped);
    }
}

/// 应用存储检查器独立状态服务：托管窗口启动槽位、未保存 KV 脏草稿标记与 SQLite 临时快照表。
pub struct StorageInspectorState {
    /// 独立「应用存储检查器」窗口串行锁与原子启动状态
    pub storage_window: ToolWindowSlot<StorageWindowLaunch>,
    /// 独立「应用存储检查器」当前是否存在未保存的 KV 草稿（供原生关窗事件拦截确认）
    pub storage_kv_dirty: std::sync::atomic::AtomicBool,
    /// 已打开的 SQLite 只读快照登记表（退出或超限时自动清理临时目录）
    pub storage_snapshots: Mutex<HashMap<String, StorageSnapshotEntry>>,
}

impl StorageInspectorState {
    /// 初始化空的应用存储检查器状态。
    pub fn new() -> Self {
        Self {
            storage_window: ToolWindowSlot::default(),
            storage_kv_dirty: std::sync::atomic::AtomicBool::new(false),
            storage_snapshots: Mutex::new(HashMap::new()),
        }
    }
}

/// Tauri 后端跨领域聚合状态门面（由 4 个独立 `.manage()` 领域 Service 组合而成）。
///
/// 单域命令可直接注入 `Arc<AdbService>` / `Arc<LogStreamService>` / `Arc<DeviceToolsState>` / `Arc<StorageInspectorState>`；
/// 跨领域编排命令与集成测试可通过 [`AppState`] 统一访问四个子领域服务。
///
/// # 锁顺序与并发注意点
/// - 同时持有 `log_streams.streams` 与某个 [`StreamStore`] 锁时，必须严格先获取 `streams` 再获取 `StreamStore`（禁止反向加锁）。
/// - 同时持有 [`StreamStore`] 与某个窗格的 [`PaneCache`] 锁时，必须严格先获取 `StreamStore` 再获取 `PaneCache`（或先拷贝所需槽位释放 `PaneCache` 后再锁 `StreamStore`，禁止 `PaneCache -> StreamStore` 反向加锁）。
/// - 外层 `pane_caches` Map 锁仅用于瞬时读取/插入/删除 `Arc<Mutex<PaneCache>>` 后立即释放，严禁在持有 Map 锁期间等待任何内层锁或执行扫描。
/// - `adb.*` 与 `device_tools.*` 中的各缓存/任务表均为叶子锁，禁止与其他业务锁嵌套或跨 `.await` 持有。
pub struct AppState {
    pub adb: Arc<AdbService>,
    pub log_streams: Arc<LogStreamService>,
    pub device_tools: Arc<DeviceToolsState>,
    pub storage: Arc<StorageInspectorState>,
    pub ios: Arc<crate::ios::IosDeviceCache>,
}

/// 在途窗格流绑定 RAII 守卫：离开作用域时先递增 `stream_bind_epoch` 再递减在途计数，
/// 确保孤儿流回收既能拦住在途绑定，又能在绑定落盘后通过代次变化重试确认而不误杀新绑定流。
pub(super) struct StreamBindGuard<'a> {
    streams: &'a LogStreamService,
    stream_key: String,
}

impl Drop for StreamBindGuard<'_> {
    fn drop(&mut self) {
        self.streams
            .stream_bind_epoch
            .fetch_add(1, std::sync::atomic::Ordering::Release);
        let mut map = self
            .streams
            .in_flight_stream_bindings
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(cnt) = map.get_mut(&self.stream_key) {
            if *cnt <= 1 {
                map.remove(&self.stream_key);
            } else {
                *cnt -= 1;
            }
        }
    }
}

impl AppState {
    /// 由 4 个独立 Tauri 托管领域服务构建聚合门面（共享同一批 `Arc` 实例）。
    pub fn from_services(
        adb: Arc<AdbService>,
        log_streams: Arc<LogStreamService>,
        device_tools: Arc<DeviceToolsState>,
        storage: Arc<StorageInspectorState>,
    ) -> Self {
        Self {
            adb,
            log_streams,
            device_tools,
            storage,
            ios: Arc::new(crate::ios::IosDeviceCache::new()),
        }
    }

    /// 初始化默认全局应用状态（供单元测试或独立装配使用）。
    #[cfg(test)]
    pub fn new() -> Self {
        Self::from_services(
            Arc::new(AdbService::new()),
            Arc::new(LogStreamService::new()),
            Arc::new(DeviceToolsState::new()),
            Arc::new(StorageInspectorState::new()),
        )
    }

    /// 瞬时获取指定窗格的独立缓存锁句柄（不长期持有外层 Map 锁）。
    pub(crate) async fn get_pane_cache(&self, pane_id: &str) -> Option<Arc<Mutex<PaneCache>>> {
        self.log_streams.get_pane_cache(pane_id).await
    }

    /// 瞬时获取或创建指定窗格的独立缓存锁句柄（不长期持有外层 Map 锁）。
    pub(crate) async fn get_or_create_pane_cache(&self, pane_id: &str) -> Arc<Mutex<PaneCache>> {
        self.log_streams.get_or_create_pane_cache(pane_id).await
    }

    /// 瞬时快照所有活跃窗格的缓存句柄列表，避免遍历期间长时间锁住外层 Map。
    pub(crate) async fn snapshot_all_pane_caches(&self) -> Vec<(String, Arc<Mutex<PaneCache>>)> {
        self.log_streams.snapshot_all_pane_caches().await
    }

    /// 登记一次在途窗格流绑定，返回 RAII 守卫；在守卫释放前孤儿流回收不会误杀对应 `stream_key`。
    pub(super) fn begin_stream_bind(&self, stream_key: &str) -> StreamBindGuard<'_> {
        self.log_streams.begin_stream_bind(stream_key)
    }

    /// 清除已缓存的 ADB 解析结果与设备属性退避缓存。
    pub async fn invalidate_adb_cache(&self) {
        self.adb.invalidate_adb_cache().await;
    }

    /// 解析当前生效的 ADB 可执行文件路径与来源分类。
    pub async fn get_adb_info(&self) -> Option<ResolvedAdb> {
        self.adb.get_adb_info().await
    }

    /// 解析当前生效的 ADB 可执行文件路径（自定义路径 -> 系统 SDK / PATH -> 便携目录 -> 随包内置兜底）。
    pub async fn get_adb_path(&self) -> Option<PathBuf> {
        self.adb.get_adb_path().await
    }

    /// 探测并缓存 Android 设备的 `ro.build.version.sdk` API 等级。
    pub async fn get_android_sdk_level(&self, adb: &Path, serial: &str) -> Option<u32> {
        if let Some(cached) = self.adb.sdk_level_cache.lock().await.get(serial).copied() {
            return cached;
        }
        let sdk = run_adb_capture_timeout(
            adb,
            &["-s", serial, "shell", "getprop", "ro.build.version.sdk"],
            Duration::from_secs(4),
        )
        .await
        .ok()
        .and_then(|out| out.trim().parse::<u32>().ok())
        .filter(|&v| (1..=100).contains(&v));
        let mut guard = self.adb.sdk_level_cache.lock().await;
        if guard.len() > 256 {
            guard.clear();
        }
        guard.insert(serial.to_string(), sdk);
        sdk
    }

    /// 探测并缓存 Android 零售 Root 机可用的 `su` 调用模式（兼容 `su -c` 与 `su 0 sh -c`）。
    pub async fn get_android_su_mode(&self, adb: &Path, serial: &str) -> Option<SuMode> {
        if let Some(cached) = self.adb.su_mode_cache.lock().await.get(serial).copied() {
            return cached;
        }
        let mut detected = None;
        for (mode, probe) in [
            (SuMode::DashC, "su -c id"),
            (SuMode::ZeroShC, "su 0 sh -c id"),
        ] {
            if let Ok(out) = run_adb_capture_timeout(
                adb,
                &["-s", serial, "shell", probe],
                Duration::from_secs(4),
            )
            .await
                && out.contains("uid=0")
            {
                detected = Some(mode);
                break;
            }
        }
        let mut guard = self.adb.su_mode_cache.lock().await;
        if guard.len() > 256 {
            guard.clear();
        }
        guard.insert(serial.to_string(), detected);
        detected
    }

    /// 探测并缓存 Android 设备是否内置可用的 `unzip` 命令。
    pub async fn is_android_unzip_available(&self, adb: &Path, serial: &str) -> bool {
        if let Some(cached) = self
            .adb
            .unzip_available_cache
            .lock()
            .await
            .get(serial)
            .copied()
        {
            return cached;
        }
        let ok = run_adb_capture_timeout(
            adb,
            &[
                "-s",
                serial,
                "shell",
                "command -v unzip >/dev/null 2>&1 && echo __OK__ || ([ -x /system/bin/unzip ] && echo __OK__ || echo __NO__)",
            ],
            Duration::from_secs(4),
        )
        .await
        .is_ok_and(|out| out.contains("__OK__"));
        let mut guard = self.adb.unzip_available_cache.lock().await;
        if guard.len() > 256 {
            guard.clear();
        }
        guard.insert(serial.to_string(), ok);
        ok
    }
}

mod stream;
pub use stream::*;
mod device;
pub(crate) mod driver;
pub use device::*;
mod pane;
pub use pane::*;
mod chunked;
pub use chunked::*;
mod io;
pub use io::*;
pub(super) mod media;
pub use media::*;
pub(super) mod actions;
pub use actions::*;
pub(crate) mod adb_tools;
pub use adb_tools::*;
mod bugreport;
pub use bugreport::*;
pub(super) mod device_explorer;
pub use device_explorer::*;
pub(super) mod clipboard;
pub use clipboard::*;
mod storage_inspector;
pub use storage_inspector::*;
mod tools;
pub use tools::*;
mod scrcpy;
pub use scrcpy::*;
mod apk_inspector;
pub use apk_inspector::*;
mod proxy;
pub use proxy::*;

/// 校验允许传入 `adb logcat -b` 的缓冲区名称白名单，防止 `-` 参数注入。
pub(super) fn is_valid_buffer_name(name: &str) -> bool {
    matches!(
        name,
        "main" | "system" | "crash" | "events" | "radio" | "all" | "default" | "kernel"
    )
}

/// 校验并规范化缓冲区列表：为空时回退默认 `main`/`system`/`crash`，存在非法名称时返回错误。
pub(super) fn normalize_and_validate_buffers(buffers: Vec<String>) -> Result<Vec<String>, String> {
    let mut norm = if buffers.is_empty() {
        vec![
            "main".to_string(),
            "system".to_string(),
            "crash".to_string(),
        ]
    } else {
        buffers
    };
    for b in &mut norm {
        *b = b.trim().to_ascii_lowercase();
        if !is_valid_buffer_name(b) {
            return Err(format!("Invalid logcat buffer name: {b}"));
        }
    }
    norm.sort();
    norm.dedup();
    Ok(norm)
}

/// 校验无线 ADB 连接/配对地址（如 `192.168.1.50:5555`、`[fe80::1]:5555`），禁止空白与 `-` 开头选项注入。
pub(super) fn is_valid_wifi_addr(addr: &str) -> bool {
    let t = addr.trim();
    !t.is_empty()
        && t.len() <= 128
        && !t.starts_with('-')
        && t.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '.' | ':' | '[' | ']' | '%' | '-' | '_')
        })
}

#[cfg(test)]
mod pane_tests;

#[cfg(test)]
mod tests {
    use super::*;

    fn make_entry(msg: &str) -> LogEntry {
        LogEntry {
            id: 0,
            entry_type: EntryType::Log,
            timestamp_sec: 1_700_000_000,
            timestamp_nanos: 0,
            pid: 100,
            tid: 100,
            uid: None,
            level: LogLevel::Info,
            tag: "Test".to_string(),
            package_name: "com.demo".to_string(),
            process_name: "com.demo".to_string(),
            message: msg.to_string(),
            is_crash: false,
            is_stacktrace: false,
            line_count: 1,
            buffer: String::new(),
        }
    }

    #[test]
    fn test_stream_store_ring_eviction_and_lookup() {
        let one = make_entry(&"a".repeat(120)).approx_bytes();
        let mut store = StreamStore::new("test".to_string(), false, one * 2 + one / 2);
        store.push_entry(make_entry(&"a".repeat(120)));
        store.push_entry(make_entry(&"b".repeat(120)));
        store.push_entry(make_entry(&"c".repeat(120)));
        // ID 从 1 起顺序分配；缓冲区写满后最旧的条目（id=1）必须被淘汰
        assert!(store.get_by_id(1).is_none());
        assert!(store.get_by_id(2).is_some());
        assert!(store.get_by_id(3).is_some());
        assert_eq!(store.entries.len(), 2);
    }

    #[test]
    fn test_find_file_under_root_prefers_package_hint() {
        let root =
            std::env::temp_dir().join(format!("logcat_studio_find_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let p1 = root.join("app/src/main/java/com/other/MainActivity.kt");
        let p2 = root.join("app/src/main/java/com/demo/ui/MainActivity.kt");
        std::fs::create_dir_all(p1.parent().unwrap()).unwrap();
        std::fs::create_dir_all(p2.parent().unwrap()).unwrap();
        std::fs::write(&p1, b"class MainActivity").unwrap();
        std::fs::write(&p2, b"class MainActivity").unwrap();

        let found = find_file_under_root(root.clone(), "MainActivity.kt", Some("com.demo.ui"))
            .expect("should find matching file");
        assert_eq!(found, p2);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_parse_runtime_permissions() {
        let dump = "    runtime permissions:\n      android.permission.CAMERA: granted=true, flags=[ USER_SET]\n      android.permission.RECORD_AUDIO: granted=false, flags=[ ]\n    User 10: ceDataInode=1\n";
        assert_eq!(
            parse_runtime_permissions(dump, true),
            vec!["android.permission.CAMERA"]
        );
        assert_eq!(
            parse_runtime_permissions(dump, false),
            vec!["android.permission.RECORD_AUDIO"]
        );
    }

    #[test]
    fn test_input_validation_rejects_shell_metacharacters() {
        assert!(is_valid_package_name("com.example.app"));
        assert!(is_valid_package_name(
            "android.permission.POST_NOTIFICATIONS"
        ));
        for bad in [
            "",
            "a;rm -rf /",
            "com.x$(id)",
            "com x",
            "a|b",
            "a&b",
            "`id`",
            ".a",
            "a.",
            "1abc",
            "a\nb",
        ] {
            assert!(!is_valid_package_name(bad), "{bad:?} should be rejected");
        }
        assert!(is_valid_serial("emulator-5554"));
        assert!(is_valid_serial("192.168.1.5:5555"));
        for bad in ["", "-s", "a b", "a;b", "x$(id)"] {
            assert!(!is_valid_serial(bad), "{bad:?} should be rejected");
        }
    }

    #[test]
    fn test_lru_set_order_bounded_under_duplicate_inserts() {
        let mut set = LruSet::new(16);
        for _ in 0..10_000 {
            set.insert("RepeatedTag");
        }
        assert_eq!(set.items.len(), 1);
        assert!(
            set.order.len() <= 16 * 2 + 1,
            "order grew to {}",
            set.order.len()
        );

        // 插入超过 max_len 的唯一键，应淘汰最早的键
        for i in 0..20 {
            set.insert(&format!("Tag{i}"));
        }
        assert_eq!(set.items.len(), 16);
        assert!(!set.items.contains_key("RepeatedTag"));
        assert!(set.items.contains_key("Tag19"));
    }

    #[test]
    fn test_age_filter_inspection() {
        let q1 = compile_query("age:5m tag:Net", false).unwrap();
        assert!(q1.has_age_filter);
        assert!(!q1.has_negated_age);

        let q2 = compile_query("-age:5m", false).unwrap();
        assert!(q2.has_age_filter);
        assert!(q2.has_negated_age);
    }

    #[test]
    fn test_should_retry_ascii_temp_path() {
        assert!(should_retry_ascii_temp_path(
            "adb: error: cannot stat 'C:\\Users\\张三\\app.apk': No such file or directory"
        ));
        assert!(should_retry_ascii_temp_path(
            "adb: error: failed to create file 'C:\\中文\\out.txt': does not exist"
        ));
        assert!(!should_retry_ascii_temp_path(
            "adb: error: remote object '/sdcard/missing.log' does not exist"
        ));
        assert!(!should_retry_ascii_temp_path("error: device offline"));
        assert!(!should_retry_ascii_temp_path(
            "Failure [INSTALL_FAILED_VERSION_DOWNGRADE]"
        ));
        assert!(!should_retry_ascii_temp_path("command timed out"));
    }

    #[test]
    fn test_snapshot_range_handles_out_of_bounds_start_without_panic() {
        let mut store = StreamStore::new("dev".to_string(), false, 1024 * 1024);
        for i in 1..=5u64 {
            let entry = LogEntry {
                id: i,
                entry_type: EntryType::Log,
                timestamp_sec: 100 + i as i64,
                timestamp_nanos: 0,
                pid: 1,
                tid: 1,
                uid: None,
                level: LogLevel::Info,
                tag: "Tag".to_string(),
                package_name: "com.demo".to_string(),
                process_name: "com.demo".to_string(),
                message: format!("msg {i}"),
                is_crash: false,
                is_stacktrace: false,
                line_count: 1,
                buffer: "main".to_string(),
            };
            store.push_entry(entry);
        }
        let empty = store.snapshot_range("live:dev:main", 4000, 4500, 100);
        assert!(empty.entries.is_empty());

        let valid = store.snapshot_range("live:dev:main", 2, 4, 100);
        assert_eq!(valid.entries.len(), 3);
        assert_eq!(valid.entries[0].id, 2);
        assert_eq!(valid.entries[2].id, 4);
    }
}
