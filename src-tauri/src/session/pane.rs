//! 窗格查询求值、增量缓存维护、日志折叠分组、滚动条标记降采样及崩溃汇总模块。
//!
//! 负责将前端的查询条件与折叠规则编译并应用到 `StreamStore` 的环形缓冲区，
//! 在保证与全量重建结果一致的前提下尽量走增量更新路径，并为虚拟列表提供按切片和按时间戳检索能力。

use super::*;

/// 已编译的日志折叠匹配规则类型。
pub(super) enum CompiledFoldKind {
    /// 按精确 Tag 匹配（内部存储为小写形式以实现大小写不敏感比对）。
    Tag(String),
    /// 按消息体子串包含匹配（内部存储为小写形式）。
    Contains(String),
    /// 按大小写不敏感的正则表达式同时匹配 Tag 或消息体。
    Regex(regex::Regex),
}

/// 单条已编译的折叠规则及其在界面上展示的折叠标签文本。
pub(crate) struct CompiledFoldRule {
    label: String,
    kind: CompiledFoldKind,
}

/// 将前端传入的折叠规则列表编译为可快速匹配的内部规则结构（自动按规范键去重）。
///
/// 会跳过未启用或模式为空的规则；对 `tag`/`message_contains` 按 ASCII 小写去重、
/// 对 `regex` 按原文去重（保留 `\d`/`\D` 等大小写语义）；无效正则也会被静默忽略。
pub(super) fn compile_fold_rules(rules: &[FoldRuleInput]) -> Vec<CompiledFoldRule> {
    let mut out = Vec::new();
    let mut seen: std::collections::HashSet<(u8, String)> = std::collections::HashSet::new();
    for r in rules {
        if !r.enabled || r.pattern.trim().is_empty() {
            continue;
        }
        let pat = r.pattern.trim();
        match r.kind.as_str() {
            "tag" => {
                let canon = pat.to_ascii_lowercase();
                if !seen.insert((0, canon.clone())) {
                    continue;
                }
                out.push(CompiledFoldRule {
                    label: format!("Tag: {pat}"),
                    kind: CompiledFoldKind::Tag(canon),
                });
            }
            "message_contains" => {
                let canon = pat.to_lowercase();
                if !seen.insert((1, canon.clone())) {
                    continue;
                }
                out.push(CompiledFoldRule {
                    label: format!("Contains: {pat}"),
                    kind: CompiledFoldKind::Contains(canon),
                });
            }
            "regex" => {
                if !seen.insert((2, pat.to_string())) {
                    continue;
                }
                if let Ok(re) = RegexBuilder::new(pat)
                    .case_insensitive(true)
                    .size_limit(2 * 1024 * 1024)
                    .build()
                {
                    out.push(CompiledFoldRule {
                        label: format!("Regex: {pat}"),
                        kind: CompiledFoldKind::Regex(re),
                    });
                }
            }
            _ => {}
        }
    }
    out
}

/// 判断单条日志是否命中已编译的折叠规则，命中时返回首条匹配规则的展示标签。
///
/// 仅对普通日志条目（`EntryType::Log`）生效，系统分隔行等非日志条目不参与折叠。
pub(super) fn match_fold_rule<'a>(
    entry: &LogEntry,
    compiled: &'a [CompiledFoldRule],
) -> Option<&'a str> {
    if entry.entry_type != EntryType::Log {
        return None;
    }
    for r in compiled {
        let hit = match &r.kind {
            CompiledFoldKind::Tag(t) => entry.tag.eq_ignore_ascii_case(t),
            CompiledFoldKind::Contains(c) => crate::query::contains_ignore_case(&entry.message, c),
            CompiledFoldKind::Regex(re) => re.is_match(&entry.message) || re.is_match(&entry.tag),
        };
        if hit {
            return Some(r.label.as_str());
        }
    }
    None
}

/// 在多线程 Tokio 运行时上将高耗时纯 CPU 扫描让出 async worker（`block_in_place`），
/// 在 `current_thread` 运行时或无运行时上下文下直接同步执行，避免测试环境 panic。
fn run_cpu_bound<R, F: FnOnce() -> R>(f: F) -> R {
    if tokio::runtime::Handle::try_current()
        .is_ok_and(|h| h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
    {
        tokio::task::block_in_place(f)
    } else {
        f()
    }
}

/// 供高耗时全量求值脱离 `StreamStore` 互斥锁使用的轻量化只读快照（仅克隆 `Arc<LogEntry>` 指针；
/// 暂停态复用既有 `PauseSnapshot` 时仅采集轻量元信息，避免无谓克隆整段条目队列）。
struct EvalStoreSnapshot {
    entries: Vec<Arc<LogEntry>>,
    total_buffered_meta: usize,
    first_id_meta: Option<u64>,
    total_bytes: usize,
    backfill_version: u64,
}

impl EvalStoreSnapshot {
    fn from_store(store: &StreamStore) -> Self {
        let entries: Vec<Arc<LogEntry>> = store.entries.iter().map(Arc::clone).collect();
        let total_buffered_meta = entries.len();
        let first_id_meta = entries.first().map(|e| e.id);
        Self {
            entries,
            total_buffered_meta,
            first_id_meta,
            total_bytes: store.total_bytes,
            backfill_version: store.backfill_version,
        }
    }

    /// 仅复制缓冲统计元数据（供已处于暂停快照且可复用的重算路径，零条目克隆）。
    fn metadata_only(store: &StreamStore) -> Self {
        Self {
            entries: Vec::new(),
            total_buffered_meta: store.entries.len(),
            first_id_meta: store.entries.front().map(|e| e.id),
            total_bytes: store.total_bytes,
            backfill_version: store.backfill_version,
        }
    }

    fn front_id(&self) -> Option<u64> {
        self.entries.first().map(|e| e.id).or(self.first_id_meta)
    }

    fn get_by_id(&self, id: u64) -> Option<&LogEntry> {
        let first_id = self.entries.first()?.id;
        if id < first_id {
            return None;
        }
        let idx = (id - first_id) as usize;
        self.entries
            .get(idx)
            .filter(|e| e.id == id)
            .map(Arc::as_ref)
    }

    fn get_arc_by_id(&self, id: u64) -> Option<Arc<LogEntry>> {
        let first_id = self.entries.first()?.id;
        if id < first_id {
            return None;
        }
        let idx = (id - first_id) as usize;
        self.entries.get(idx).filter(|e| e.id == id).cloned()
    }

    fn snapshot_range(
        &self,
        stream_key: &str,
        min_entry_id: u64,
        max_entry_id: u64,
        captured_at_sec: i64,
    ) -> PauseSnapshot {
        let mut entries = Vec::new();
        if let Some(front_id) = self.front_id() {
            let skip = min_entry_id.saturating_sub(front_id) as usize;
            for entry in self.entries.iter().skip(skip) {
                if entry.id > max_entry_id {
                    break;
                }
                entries.push(Arc::clone(entry));
            }
        }
        PauseSnapshot {
            stream_key: stream_key.to_string(),
            min_entry_id,
            max_entry_id,
            captured_at_sec,
            entries,
        }
    }
}

/// 统一封装窗格读取数据源（实时流环形缓冲、暂停冻结快照或脱锁求值快照）。
#[derive(Clone, Copy)]
enum LogSource<'a> {
    Live(&'a StreamStore),
    Snapshot(&'a PauseSnapshot),
    EvalSnapshot(&'a EvalStoreSnapshot),
}

impl<'a> LogSource<'a> {
    fn front_id(&self) -> Option<u64> {
        match self {
            Self::Live(s) => s.entries.front().map(|e| e.id),
            Self::Snapshot(s) => s.front_id(),
            Self::EvalSnapshot(s) => s.front_id(),
        }
    }

    fn get_by_id(&self, id: u64) -> Option<&'a LogEntry> {
        match self {
            Self::Live(s) => s.get_by_id(id),
            Self::Snapshot(s) => s.get_by_id(id),
            Self::EvalSnapshot(s) => s.get_by_id(id),
        }
    }

    fn get_arc_by_id(&self, id: u64) -> Option<Arc<LogEntry>> {
        match self {
            Self::Live(s) => s.get_arc_by_id(id),
            Self::Snapshot(s) => s.get_arc_by_id(id),
            Self::EvalSnapshot(s) => s.get_arc_by_id(id),
        }
    }

    fn total_buffered(&self) -> usize {
        match self {
            Self::Live(s) => s.entries.len(),
            Self::Snapshot(s) => s.entries.len(),
            Self::EvalSnapshot(s) => s.total_buffered_meta,
        }
    }

    fn total_bytes(&self) -> usize {
        match self {
            Self::Live(s) => s.total_bytes,
            Self::Snapshot(_) => 0,
            Self::EvalSnapshot(s) => s.total_bytes,
        }
    }

    fn backfill_version(&self) -> u64 {
        match self {
            Self::Live(s) => s.backfill_version,
            Self::Snapshot(_) => 0,
            Self::EvalSnapshot(s) => s.backfill_version,
        }
    }

    fn snapshot_range(
        &self,
        stream_key: &str,
        min_entry_id: u64,
        max_entry_id: u64,
        captured_at_sec: i64,
    ) -> PauseSnapshot {
        match self {
            Self::Live(s) => {
                s.snapshot_range(stream_key, min_entry_id, max_entry_id, captured_at_sec)
            }
            Self::EvalSnapshot(s) => {
                s.snapshot_range(stream_key, min_entry_id, max_entry_id, captured_at_sec)
            }
            Self::Snapshot(s) => PauseSnapshot {
                stream_key: stream_key.to_string(),
                min_entry_id,
                max_entry_id,
                captured_at_sec,
                entries: s
                    .entries
                    .iter()
                    .filter(|e| e.id >= min_entry_id && e.id <= max_entry_id)
                    .map(Arc::clone)
                    .collect(),
            },
        }
    }

    fn latest_valid_local_date(&self) -> Option<chrono::NaiveDate> {
        let rev_find = |ts_sec: i64| -> Option<chrono::NaiveDate> {
            if ts_sec <= 0 {
                return None;
            }
            chrono::DateTime::from_timestamp(ts_sec, 0)
                .map(|dt| dt.with_timezone(&chrono::Local).date_naive())
        };
        match self {
            Self::Live(s) => s
                .entries
                .iter()
                .rev()
                .find_map(|e| rev_find(e.timestamp_sec)),
            Self::Snapshot(s) => s
                .entries
                .iter()
                .rev()
                .find_map(|e| rev_find(e.timestamp_sec)),
            Self::EvalSnapshot(s) => s
                .entries
                .iter()
                .rev()
                .find_map(|e| rev_find(e.timestamp_sec)),
        }
    }

    fn for_each_from_skip(&self, skip: usize, mut f: impl FnMut(&'a LogEntry) -> bool) {
        match self {
            Self::Live(s) => {
                for entry in s.entries.iter().skip(skip) {
                    if !f(entry.as_ref()) {
                        break;
                    }
                }
            }
            Self::Snapshot(s) => {
                for entry in s.entries.iter().skip(skip) {
                    if !f(entry.as_ref()) {
                        break;
                    }
                }
            }
            Self::EvalSnapshot(s) => {
                for entry in s.entries.iter().skip(skip) {
                    if !f(entry.as_ref()) {
                        break;
                    }
                }
            }
        }
    }
}

/// 大缓冲区阈值：超过该槽位/条目数且触发全量重算或崩溃聚合时迁出 async worker。
const HEAVY_SCAN_THRESHOLD: usize = 2_000;

/// 当窗格切向尚未就绪的目标流时，解除该窗格缓存对旧流的引用并释放旧暂停快照；
/// 返回 `true` 表示旧流为实时流，调用方应在放锁后触发孤儿流回收。
///
/// 注意：将 `cache.stream_key` 清为空串而非写入未就绪的 `target_stream_key`，
/// 确保目标流就绪后下次 `sync_pane_query` 仍满足 `cache.stream_key != stream_key` 并触发完整初始化。
pub(super) async fn detach_pane_cache_on_missing_stream(
    state: &AppState,
    pane_id: &str,
    target_stream_key: &str,
) -> bool {
    let Some(cache_arc) = state.get_pane_cache(pane_id).await else {
        return false;
    };
    let mut cache = cache_arc.lock().await;
    let should_prune = !cache.stream_key.is_empty()
        && !cache.stream_key.starts_with("offline://")
        && cache.stream_key != target_stream_key;
    if !cache.stream_key.is_empty() && cache.stream_key != target_stream_key {
        cache.stream_key.clear();
        cache.paused_snapshot = None;
        cache.matched_ids.clear();
        cache.display_slots.clear();
        cache.stats = None;
        cache.last_scanned_id = 0;
    }
    should_prune
}

/// 同步并求值指定窗格的查询过滤结果，返回总览统计、降采样滚动条标记及尾部最新条目。
///
/// - `pane_id`: 窗格唯一标识，对应 `AppState::pane_caches` 中的独立增量缓存。
/// - `stream_key`: 绑定的日志流标识；若流尚不存在则返回空结果。
/// - `min_entry_id` / `max_entry_id`: 可选的日志 ID 起止范围（用于时间冻结或局部窗口过滤）。
/// - `fold_rules` / `expanded_fold_ids`: 连续同类日志折叠规则及用户手动展开的折叠首行 ID 集合。
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn sync_pane_query(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    query: String,
    case_sensitive: bool,
    min_entry_id: u64,
    max_entry_id: Option<u64>,
    fold_rules: Option<Vec<FoldRuleInput>>,
    expanded_fold_ids: Option<Vec<u64>>,
) -> Result<QueryEvalResult, String> {
    let _bind_guard = state.begin_stream_bind(&stream_key);
    let store_opt = state
        .log_streams
        .streams
        .lock()
        .await
        .get(&stream_key)
        .cloned();
    let Some(store_arc) = store_opt else {
        drop(_bind_guard);
        if detach_pane_cache_on_missing_stream(&state, &pane_id, &stream_key).await {
            prune_orphan_live_streams(&state).await;
        }
        return Ok(QueryEvalResult {
            total_buffered: 0,
            filtered_count: 0,
            first_entry_id: 0,
            buffer_first_entry_id: 0,
            front_evicted: 0,
            tail_start_index: 0,
            tail_entries: Vec::new(),
            error_count: 0,
            warn_count: 0,
            crash_count: 0,
            buffer_bytes: 0,
            markers: Vec::new(),
            query_error: None,
            query_name: None,
        });
    };

    let (aliases, aliases_ver) = {
        let g = state.log_streams.aliases_state.read().await;
        (Arc::clone(&g.0), g.1)
    };
    let now_sec = now_epoch().0;

    let cache_arc = state.get_or_create_pane_cache(&pane_id).await;
    let (result, should_prune) = {
        let store = store_arc.lock().await;
        let mut cache_guard = cache_arc.lock().await;
        let cache = &mut *cache_guard;
        let should_prune = !cache.stream_key.is_empty()
            && !cache.stream_key.starts_with("offline://")
            && cache.stream_key != stream_key;
        // 仅计算一次折叠签名并传入 evaluate_pane_with_sig，避免重复克隆、排序与哈希
        let fold_sig = compute_fold_sig(fold_rules.as_deref(), expanded_fold_ids.as_deref());
        let fold_rules_changed = !cache.folds_initialized || cache.fold_sig != fold_sig;
        let can_reuse_paused = max_entry_id.is_some_and(|max_id| {
            cache.paused_snapshot.as_ref().is_some_and(|s| {
                s.stream_key == stream_key
                    && s.max_entry_id == max_id
                    && s.min_entry_id <= min_entry_id
            })
        });
        // 暂停态 `age:` 基准时间锚定在快照抓取时刻，不应随实时钟每秒触发重算或全量克隆
        let age_reeval_due = max_entry_id.is_none()
            && cache.last_age_eval_sec != now_sec
            && cache.compiled.as_ref().is_some_and(|c| c.has_age_filter);
        let time_anchor_changed = cache
            .compiled
            .as_ref()
            .is_some_and(|c| c.has_time_of_day_filter)
            && {
                let latest_date = if can_reuse_paused {
                    cache
                        .paused_snapshot
                        .as_deref()
                        .and_then(|s| LogSource::Snapshot(s).latest_valid_local_date())
                } else {
                    LogSource::Live(&store).latest_valid_local_date()
                };
                cache.time_anchor_date != latest_date
            };
        let scan_len = if can_reuse_paused {
            cache
                .paused_snapshot
                .as_ref()
                .map_or(0, |s| s.entries.len())
        } else {
            store.entries.len()
        };
        let markers_rebuild_due = cache.stats.as_ref().is_none_or(|s| {
            let interval_elapsed = s
                .last_markers_at
                .is_none_or(|t| t.elapsed() >= std::time::Duration::from_millis(200));
            interval_elapsed
                && (s.markers_dirty || cache.last_scanned_id < store.next_id.saturating_sub(1))
        });
        let eviction_pending = store
            .entries
            .front()
            .is_some_and(|f| cache.matched_ids.front().is_some_and(|&id| id < f.id));
        let likely_heavy_eval = scan_len >= HEAVY_SCAN_THRESHOLD
            && (cache.stream_key != stream_key
                || cache.query_str != query
                || cache.case_sensitive != case_sensitive
                || cache.min_entry_id != min_entry_id
                || cache.max_entry_id != max_entry_id
                || cache.aliases_version != aliases_ver
                || (!can_reuse_paused && cache.backfill_version != store.backfill_version)
                || fold_rules_changed
                || age_reeval_due
                || time_anchor_changed
                || markers_rebuild_due
                || eviction_pending);
        let res = if likely_heavy_eval {
            // 大缓冲全量重算前先做廉价 `Arc` 指针快照（暂停态复用快照时仅采集元信息）并立即释放 `StreamStore` 锁，
            // 避免阻塞后台实时日志入队（commit_batch）与同流其他分屏读取。
            let eval_snap = if can_reuse_paused {
                EvalStoreSnapshot::metadata_only(&store)
            } else {
                EvalStoreSnapshot::from_store(&store)
            };
            drop(store);
            run_cpu_bound(|| {
                evaluate_pane_with_source(
                    cache,
                    LogSource::EvalSnapshot(&eval_snap),
                    &aliases,
                    aliases_ver,
                    now_sec,
                    stream_key,
                    query,
                    case_sensitive,
                    min_entry_id,
                    max_entry_id,
                    fold_rules,
                    expanded_fold_ids,
                    Some(fold_sig),
                )
            })
        } else {
            evaluate_pane_with_source(
                cache,
                LogSource::Live(&store),
                &aliases,
                aliases_ver,
                now_sec,
                stream_key,
                query,
                case_sensitive,
                min_entry_id,
                max_entry_id,
                fold_rules,
                expanded_fold_ids,
                Some(fold_sig),
            )
        };
        (res, should_prune)
    };
    drop(_bind_guard);

    if should_prune {
        prune_orphan_live_streams(&state).await;
    }

    Ok(result)
}

/// 计算折叠规则与展开集合的稳定哈希签名（仅排序已展开 ID，避免无谓规则克隆）。
fn compute_fold_sig(
    fold_rules: Option<&[FoldRuleInput]>,
    expanded_fold_ids: Option<&[u64]>,
) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    if let Some(rules) = fold_rules {
        for r in rules {
            r.id.hash(&mut hasher);
            r.kind.hash(&mut hasher);
            r.pattern.hash(&mut hasher);
            r.enabled.hash(&mut hasher);
        }
    }
    if let Some(exp) = expanded_fold_ids {
        let mut sorted = exp.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        sorted.hash(&mut hasher);
    }
    hasher.finish()
}

/// 针对单个窗格执行纯内存的缓存维护与查询求值（与 Tauri 命令解耦以便单元测试）。
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn evaluate_pane(
    cache: &mut PaneCache,
    store: &StreamStore,
    aliases: &PackageAliasMap,
    aliases_ver: u64,
    now_sec: i64,
    stream_key: String,
    query: String,
    case_sensitive: bool,
    min_entry_id: u64,
    max_entry_id: Option<u64>,
    fold_rules: Option<Vec<FoldRuleInput>>,
    expanded_fold_ids: Option<Vec<u64>>,
) -> QueryEvalResult {
    evaluate_pane_with_source(
        cache,
        LogSource::Live(store),
        aliases,
        aliases_ver,
        now_sec,
        stream_key,
        query,
        case_sensitive,
        min_entry_id,
        max_entry_id,
        fold_rules,
        expanded_fold_ids,
        None,
    )
}

/// 阶段 1 输出：快照生命周期与 `matched_ids` 扫描结果。
struct EvalPrepareOutcome {
    active_snapshot: Option<Arc<PauseSnapshot>>,
    entered_snapshot: bool,
    exited_snapshot: bool,
    content_rebuilt: bool,
    needs_full_rebuild: bool,
    slots_dirty: bool,
    age_full_invalidate: bool,
    front_evicted_raw: usize,
    new_start: usize,
}

/// 阶段 2 输出：展示槽位更新摘要与前端缓存失效指示。
struct SlotUpdateOutcome {
    slots_changed: bool,
    used_incremental_slots: bool,
    incremental_tail_start_slot: usize,
    evicted_err: usize,
    evicted_warn: usize,
    evicted_crash: bool,
    front_evicted: usize,
}

/// 计算单条日志在展示槽位上的快速级别/崩溃标记位。
#[inline]
fn slot_flags_for(entry: &LogEntry) -> u8 {
    if entry.entry_type != EntryType::Log {
        return 0;
    }
    let mut flags = 0u8;
    match entry.level {
        LogLevel::Error | LogLevel::Assert => flags |= SLOT_FLAG_ERR,
        LogLevel::Warn => flags |= SLOT_FLAG_WARN,
        _ => {}
    }
    if entry.is_crash {
        flags |= SLOT_FLAG_CRASH;
    }
    flags
}

/// 阶段 1：维护暂停快照生命周期、判定全量重建条件、裁剪淘汰 ID 并增量扫描新日志写入 `matched_ids`。
#[allow(clippy::too_many_arguments)]
fn prepare_eval_snapshot_and_matches(
    cache: &mut PaneCache,
    base_source: LogSource<'_>,
    aliases: &PackageAliasMap,
    aliases_ver: u64,
    now_sec: i64,
    stream_key: String,
    query: String,
    case_sensitive: bool,
    min_entry_id: u64,
    max_entry_id: Option<u64>,
) -> EvalPrepareOutcome {
    // 维护零拷贝暂停快照：暂停期间锁定区间内的 Arc<LogEntry>，与实时流环形淘汰解耦；取消暂停立即释放
    let had_snapshot = cache.paused_snapshot.is_some();
    let active_snapshot: Option<Arc<PauseSnapshot>> = if let Some(max_id) = max_entry_id {
        let reuse = cache.paused_snapshot.as_ref().is_some_and(|s| {
            s.stream_key == stream_key && s.max_entry_id == max_id && s.min_entry_id <= min_entry_id
        });
        if reuse {
            cache.paused_snapshot.clone()
        } else {
            let snap =
                Arc::new(base_source.snapshot_range(&stream_key, min_entry_id, max_id, now_sec));
            cache.paused_snapshot = Some(Arc::clone(&snap));
            Some(snap)
        }
    } else {
        cache.paused_snapshot = None;
        None
    };
    let entered_snapshot = !had_snapshot && active_snapshot.is_some();
    let exited_snapshot = had_snapshot && active_snapshot.is_none();
    // 暂停期间将 `age:` 过滤基准时间锚定在快照抓取时刻，避免长时间暂停后改筛选或展开折叠导致快照被误清零
    let eval_now_sec = active_snapshot
        .as_ref()
        .map_or(now_sec, |s| s.captured_at_sec);
    let source = match active_snapshot.as_deref() {
        Some(s) => LogSource::Snapshot(s),
        None => base_source,
    };
    // 已处于暂停快照期间忽略实时流后续 PID 回填版本号变化，避免无谓重建冻结快照；
    // 刚进入暂停快照的当帧仍核对一次回填版本号，确保进入暂停瞬间携带并发回填变化时触发前端清缓存。
    let effective_backfill = if active_snapshot.is_some() && !entered_snapshot {
        cache.backfill_version
    } else {
        base_source.backfill_version()
    };

    // 若已编译查询包含纯当日时间（`from:HH:MM:SS` / `to:HH:MM:SS`），检测最新日志本地日期是否变化（跨午夜或设备改时），
    // 锚定日期变化时必须触发全量重算以保证增量结果与冷启动全量结果一致。
    let existing_has_tod = cache
        .compiled
        .as_ref()
        .is_some_and(|c| c.has_time_of_day_filter);
    let pre_time_anchor = if existing_has_tod {
        source.latest_valid_local_date()
    } else {
        None
    };
    let time_anchor_changed = existing_has_tod && cache.time_anchor_date != pre_time_anchor;

    // 区分“内容语义变化触发的重建”与“仅进入暂停快照（max_entry_id 变化）”：
    // 若进入暂停快照的同时叠加了查询/别名/回填/时间锚点变化，仍须向前端返回全量失效哨兵。
    let content_rebuilt = cache.stream_key != stream_key
        || cache.query_str != query
        || cache.case_sensitive != case_sensitive
        || cache.min_entry_id != min_entry_id
        || cache.aliases_version != aliases_ver
        || cache.backfill_version != effective_backfill
        || time_anchor_changed;
    let needs_full_rebuild = content_rebuilt || cache.max_entry_id != max_entry_id;

    if needs_full_rebuild {
        cache.stream_key = stream_key;
        cache.query_str = query.clone();
        cache.case_sensitive = case_sensitive;
        cache.min_entry_id = min_entry_id;
        cache.max_entry_id = max_entry_id;
        cache.aliases_version = aliases_ver;
        cache.backfill_version = effective_backfill;
        cache.last_age_eval_sec = eval_now_sec;
        cache.matched_ids.clear();
        cache.display_slots.clear();
        cache.last_scanned_id = 0;

        match compile_query(&query, case_sensitive) {
            Ok(compiled) => {
                cache.compiled = Some(compiled);
                cache.query_error = None;
            }
            Err(err) => {
                cache.compiled = None;
                cache.query_error = Some(err);
            }
        }
    }

    // 裁剪已被数据源从头部淘汰的 matched_ids（entry id 严格递增，可用二分查找 O(log N) 定位分界点）
    let mut front_evicted_raw = 0usize;
    let mut slots_dirty = needs_full_rebuild;
    if let Some(front_id) = source.front_id() {
        let first_keep = cache.matched_ids.partition_point(|&id| id < front_id);
        if first_keep >= cache.matched_ids.len() {
            if !cache.matched_ids.is_empty() {
                front_evicted_raw = cache.matched_ids.len();
                cache.matched_ids.clear();
            }
        } else if first_keep > 0 {
            front_evicted_raw = first_keep;
            cache.matched_ids.drain(0..first_keep);
        }
    } else if !cache.matched_ids.is_empty() {
        front_evicted_raw = cache.matched_ids.len();
        cache.matched_ids.clear();
    }

    // 若查询包含纯当日时间（`from:HH:MM:SS` / `to:HH:MM:SS`），按当前流最新有效日志条目的本地日期作为锚定基准，
    // 使历史日期的离线日志文件也能精准匹配纯时间边界
    let time_anchor_date = cache
        .compiled
        .as_ref()
        .filter(|c| c.has_time_of_day_filter)
        .and_then(|_| source.latest_valid_local_date());
    if needs_full_rebuild {
        cache.time_anchor_date = time_anchor_date;
    }

    // 对含 `age:` 的查询每秒最多执行一次增量重算，避免同一秒内重复全量或重编译查询
    let mut age_full_invalidate = false;
    if !needs_full_rebuild
        && cache.last_age_eval_sec != eval_now_sec
        && let Some(ref compiled) = cache.compiled
        && compiled.has_age_filter
    {
        cache.last_age_eval_sec = eval_now_sec;
        slots_dirty = true;
        if compiled.has_negated_age {
            // 否定形式的 `-age:` 会随时间推移让原本不匹配的旧日志重新变成匹配，重置游标并通知前端全量清缓存
            cache.matched_ids.clear();
            cache.display_slots.clear();
            cache.last_scanned_id = 0;
            age_full_invalidate = true;
        } else {
            let prev_ids: Vec<u64> = cache.matched_ids.iter().copied().collect();
            cache.matched_ids.retain(|&id| {
                source.get_by_id(id).is_some_and(|e| {
                    compiled.matches_with_anchor(e, aliases, eval_now_sec, time_anchor_date)
                })
            });
            // 检查被移除的 ID 是否严格构成前部连续前缀；若涉及中间移除（如 `tag:Foo | age:30s`），触发全量缓存失效
            let kept_len = cache.matched_ids.len();
            let removed = prev_ids.len().saturating_sub(kept_len);
            let prefix_only = removed <= prev_ids.len()
                && cache
                    .matched_ids
                    .iter()
                    .enumerate()
                    .all(|(idx, &id)| prev_ids[idx + removed] == id);
            if prefix_only {
                front_evicted_raw += removed;
            } else {
                age_full_invalidate = true;
            }
        }
    }

    // 利用连续自增的 entry id 直接计算跳过偏移量，实现 O(1) 定位到未扫描起点
    let new_start = cache.matched_ids.len();
    if let Some(ref compiled) = cache.compiled
        && let Some(front_id) = source.front_id()
    {
        let start_scan_id = cache.last_scanned_id.max(min_entry_id.saturating_sub(1));
        let skip_count = start_scan_id.saturating_add(1).saturating_sub(front_id) as usize;
        source.for_each_from_skip(skip_count, |entry| {
            if let Some(max_id) = max_entry_id
                && entry.id > max_id
            {
                return false;
            }
            if compiled.matches_with_anchor(entry, aliases, eval_now_sec, time_anchor_date) {
                cache.matched_ids.push_back(entry.id);
            }
            cache.last_scanned_id = entry.id;
            true
        });
    }

    EvalPrepareOutcome {
        active_snapshot,
        entered_snapshot,
        exited_snapshot,
        content_rebuilt,
        needs_full_rebuild,
        slots_dirty,
        age_full_invalidate,
        front_evicted_raw,
        new_start,
    }
}

/// 阶段 2：编译/比对折叠规则并维护 `display_slots`（无折叠 1:1 增量、有折叠增量或安全回退全量重建）。
#[allow(clippy::too_many_arguments)]
fn update_display_slots(
    cache: &mut PaneCache,
    source: LogSource<'_>,
    prep: &EvalPrepareOutcome,
    prev_slots_len: usize,
    prev_first_slot_id: Option<u64>,
    fold_rules: Option<Vec<FoldRuleInput>>,
    expanded_fold_ids: Option<Vec<u64>>,
    precomputed_fold_sig: Option<u64>,
) -> (SlotUpdateOutcome, bool) {
    let fold_sig = precomputed_fold_sig
        .unwrap_or_else(|| compute_fold_sig(fold_rules.as_deref(), expanded_fold_ids.as_deref()));
    let expanded_set: HashSet<u64> = expanded_fold_ids.unwrap_or_default().into_iter().collect();

    let folds_changed = !cache.folds_initialized || cache.fold_sig != fold_sig;
    if folds_changed {
        // 仅在首次或折叠规则/展开集合变化时重新编译正则，避免含无效正则的规则在每帧反复重编
        cache.compiled_folds = fold_rules
            .as_deref()
            .map(compile_fold_rules)
            .unwrap_or_default();
        cache.folds_initialized = true;
    }
    cache.fold_sig = fold_sig;
    let compiled_folds = &cache.compiled_folds;

    let mut slots_changed = true;
    let mut evicted_err = 0usize;
    let mut evicted_warn = 0usize;
    let mut evicted_crash = false;
    let mut used_incremental_slots = false;
    let mut incremental_tail_start_slot = prev_slots_len;
    let mut fallback_full_slots = false;
    let mut mutated_expanded_header_idx: Option<usize> = None;

    if compiled_folds.is_empty() {
        // 未启用折叠规则时，display_slots 与 matched_ids 保持 1:1 映射，可直接走头部裁剪 + 尾部追加的增量路径
        let can_incremental = !prep.slots_dirty
            && !folds_changed
            && cache.display_slots.len() == prep.new_start + prep.front_evicted_raw;
        if can_incremental {
            used_incremental_slots = true;
            if prep.front_evicted_raw > 0 {
                for slot in cache.display_slots.range(..prep.front_evicted_raw) {
                    if slot.level_flags & SLOT_FLAG_ERR != 0 {
                        evicted_err += 1;
                    }
                    if slot.level_flags & SLOT_FLAG_WARN != 0 {
                        evicted_warn += 1;
                    }
                    if slot.level_flags & SLOT_FLAG_CRASH != 0 {
                        evicted_crash = true;
                    }
                }
                cache.display_slots.drain(0..prep.front_evicted_raw);
            }
            incremental_tail_start_slot = cache.display_slots.len();
            slots_changed = prep.front_evicted_raw > 0 || cache.matched_ids.len() > prep.new_start;
            cache
                .display_slots
                .reserve(cache.matched_ids.len() - prep.new_start);
            for &eid in cache.matched_ids.range(prep.new_start..) {
                let flags = source.get_by_id(eid).map_or(0, slot_flags_for);
                cache.display_slots.push_back(DisplaySlot {
                    entry_id: eid,
                    folded_count: 1,
                    folded_label: None,
                    folded_expanded: false,
                    level_flags: flags,
                });
            }
        } else {
            cache.display_slots.clear();
            cache.display_slots.reserve(cache.matched_ids.len());
            for &eid in &cache.matched_ids {
                let flags = source.get_by_id(eid).map_or(0, slot_flags_for);
                cache.display_slots.push_back(DisplaySlot {
                    entry_id: eid,
                    folded_count: 1,
                    folded_label: None,
                    folded_expanded: false,
                    level_flags: flags,
                });
            }
        }
    } else {
        // 启用折叠规则（包含已展开折叠组）时：若头部淘汰未触及展开态折叠组，走 O(淘汰量 + 新增量) 增量路径；
        // 若头部淘汰触及展开态折叠组（罕见边界），安全回退全量重建以保证计数与成员槽位 100% 精确一致。
        let can_try_incremental_fold = !prep.slots_dirty && !folds_changed;
        let front_eviction_hits_expanded = if can_try_incremental_fold && prep.front_evicted_raw > 0
        {
            let mut rem_check = prep.front_evicted_raw;
            let mut hits = false;
            for slot in &cache.display_slots {
                if rem_check == 0 {
                    break;
                }
                if slot.folded_expanded {
                    hits = true;
                    break;
                }
                if rem_check >= slot.folded_count {
                    rem_check -= slot.folded_count;
                } else {
                    if let Some(&new_first_id) = cache.matched_ids.front()
                        && expanded_set.contains(&new_first_id)
                    {
                        hits = true;
                    }
                    rem_check = 0;
                }
            }
            hits
        } else {
            false
        };

        if can_try_incremental_fold && !front_eviction_hits_expanded {
            used_incremental_slots = true;
            let mut rem = prep.front_evicted_raw;
            while rem > 0 {
                let Some(front) = cache.display_slots.front_mut() else {
                    break;
                };
                if rem >= front.folded_count {
                    rem -= front.folded_count;
                    if front.folded_label.is_none() {
                        if front.level_flags & SLOT_FLAG_ERR != 0 {
                            evicted_err += 1;
                        }
                        if front.level_flags & SLOT_FLAG_WARN != 0 {
                            evicted_warn += 1;
                        }
                        if front.level_flags & SLOT_FLAG_CRASH != 0 {
                            evicted_crash = true;
                        }
                    }
                    cache.display_slots.pop_front();
                } else {
                    front.folded_count -= rem;
                    if let Some(&new_first_id) = cache.matched_ids.front() {
                        front.entry_id = new_first_id;
                    }
                    rem = 0;
                }
            }
            incremental_tail_start_slot = cache.display_slots.len();
            slots_changed = prep.front_evicted_raw > 0 || cache.matched_ids.len() > prep.new_start;
            let mut tail_expanded_hdr: Option<usize> = None;
            for &eid in cache.matched_ids.range(prep.new_start..) {
                let Some(entry) = source.get_by_id(eid) else {
                    continue;
                };
                if let Some(label) = match_fold_rule(entry, compiled_folds) {
                    if let Some(hdr_idx) = tail_expanded_hdr
                        && let Some(hdr) = cache.display_slots.get_mut(hdr_idx)
                        && hdr.folded_expanded
                        && hdr.folded_label.as_deref() == Some(label)
                    {
                        hdr.folded_count += 1;
                        mutated_expanded_header_idx = Some(
                            mutated_expanded_header_idx.map_or(hdr_idx, |prev| prev.min(hdr_idx)),
                        );
                        cache.display_slots.push_back(DisplaySlot {
                            entry_id: eid,
                            folded_count: 1,
                            folded_label: None,
                            folded_expanded: false,
                            level_flags: slot_flags_for(entry),
                        });
                        continue;
                    }

                    if let Some(last_slot) = cache.display_slots.back_mut()
                        && !last_slot.folded_expanded
                        && last_slot.folded_label.as_deref() == Some(label)
                    {
                        last_slot.folded_count += 1;
                        tail_expanded_hdr = None;
                        continue;
                    }

                    let mut appended_to_expanded = false;
                    if let Some(last_slot) = cache.display_slots.back()
                        && last_slot.folded_label.is_none()
                        && source.get_by_id(last_slot.entry_id).is_some_and(|prev| {
                            match_fold_rule(prev, compiled_folds) == Some(label)
                        })
                    {
                        let mut members_after = 0usize;
                        let mut idx = cache.display_slots.len();
                        while idx > 0 {
                            idx -= 1;
                            let slot = &cache.display_slots[idx];
                            if slot.folded_label.is_none() {
                                members_after += 1;
                            } else {
                                if slot.folded_expanded
                                    && slot.folded_label.as_deref() == Some(label)
                                    && slot.folded_count == members_after
                                {
                                    cache.display_slots[idx].folded_count += 1;
                                    mutated_expanded_header_idx = Some(
                                        mutated_expanded_header_idx
                                            .map_or(idx, |prev| prev.min(idx)),
                                    );
                                    cache.display_slots.push_back(DisplaySlot {
                                        entry_id: eid,
                                        folded_count: 1,
                                        folded_label: None,
                                        folded_expanded: false,
                                        level_flags: slot_flags_for(entry),
                                    });
                                    tail_expanded_hdr = Some(idx);
                                    appended_to_expanded = true;
                                }
                                break;
                            }
                        }
                    }

                    if !appended_to_expanded {
                        if expanded_set.contains(&eid) {
                            let hdr_idx = cache.display_slots.len();
                            cache.display_slots.push_back(DisplaySlot {
                                entry_id: eid,
                                folded_count: 1,
                                folded_label: Some(label.to_string()),
                                folded_expanded: true,
                                level_flags: 0,
                            });
                            cache.display_slots.push_back(DisplaySlot {
                                entry_id: eid,
                                folded_count: 1,
                                folded_label: None,
                                folded_expanded: false,
                                level_flags: slot_flags_for(entry),
                            });
                            tail_expanded_hdr = Some(hdr_idx);
                        } else {
                            cache.display_slots.push_back(DisplaySlot {
                                entry_id: eid,
                                folded_count: 1,
                                folded_label: Some(label.to_string()),
                                folded_expanded: false,
                                level_flags: 0,
                            });
                            tail_expanded_hdr = None;
                        }
                    }
                } else {
                    tail_expanded_hdr = None;
                    cache.display_slots.push_back(DisplaySlot {
                        entry_id: eid,
                        folded_count: 1,
                        folded_label: None,
                        folded_expanded: false,
                        level_flags: slot_flags_for(entry),
                    });
                }
            }
        } else {
            if front_eviction_hits_expanded {
                fallback_full_slots = true;
            }
            cache.display_slots.clear();
            let mut i = 0;
            let len = cache.matched_ids.len();
            while i < len {
                let eid = cache.matched_ids[i];
                let Some(entry) = source.get_by_id(eid) else {
                    i += 1;
                    continue;
                };
                if let Some(label) = match_fold_rule(entry, compiled_folds) {
                    let mut j = i + 1;
                    while j < len {
                        let next_id = cache.matched_ids[j];
                        if let Some(next_entry) = source.get_by_id(next_id)
                            && match_fold_rule(next_entry, compiled_folds) == Some(label)
                        {
                            j += 1;
                            continue;
                        }
                        break;
                    }
                    let run_len = j - i;
                    if expanded_set.contains(&eid) {
                        cache.display_slots.push_back(DisplaySlot {
                            entry_id: eid,
                            folded_count: run_len,
                            folded_label: Some(label.to_string()),
                            folded_expanded: true,
                            level_flags: 0,
                        });
                        for k in i..j {
                            let k_id = cache.matched_ids[k];
                            let flags = source.get_by_id(k_id).map_or(0, slot_flags_for);
                            cache.display_slots.push_back(DisplaySlot {
                                entry_id: k_id,
                                folded_count: 1,
                                folded_label: None,
                                folded_expanded: false,
                                level_flags: flags,
                            });
                        }
                    } else {
                        cache.display_slots.push_back(DisplaySlot {
                            entry_id: eid,
                            folded_count: run_len,
                            folded_label: Some(label.to_string()),
                            folded_expanded: false,
                            level_flags: 0,
                        });
                    }
                    i = j;
                } else {
                    cache.display_slots.push_back(DisplaySlot {
                        entry_id: eid,
                        folded_count: 1,
                        folded_label: None,
                        folded_expanded: false,
                        level_flags: slot_flags_for(entry),
                    });
                    i += 1;
                }
            }
        }
    }

    let new_first_slot_id = cache.display_slots.front().map(|s| s.entry_id);
    let entered_snapshot_changed = prep.entered_snapshot
        && (prev_first_slot_id != new_first_slot_id || prev_slots_len != cache.display_slots.len());
    // 若增量路径修改了位于末尾 100 行随路窗口之前的已展开折叠组标题计数，前端无法靠 tail_entries 自动覆盖，须全量失效
    let mutated_header_before_tail = mutated_expanded_header_idx
        .is_some_and(|hdr_idx| hdr_idx < cache.display_slots.len().saturating_sub(100));
    let front_evicted = if prep.age_full_invalidate
        || fallback_full_slots
        || prep.exited_snapshot
        || entered_snapshot_changed
        || mutated_header_before_tail
        || ((prep.content_rebuilt || (prep.needs_full_rebuild && !prep.entered_snapshot))
            && prev_slots_len > 0)
    {
        u32::MAX as usize
    } else if compiled_folds.is_empty() {
        prep.front_evicted_raw
    } else if prev_first_slot_id != new_first_slot_id && prep.front_evicted_raw > 0 {
        u32::MAX as usize
    } else {
        0
    };

    (
        SlotUpdateOutcome {
            slots_changed,
            used_incremental_slots,
            incremental_tail_start_slot,
            evicted_err,
            evicted_warn,
            evicted_crash,
            front_evicted,
        },
        folds_changed,
    )
}

/// 阶段 3 输出：滚动条标记与级别/崩溃统计汇总。
struct EvalStatsOutcome {
    markers: Vec<MarkerTick>,
    err_cnt: usize,
    warn_cnt: usize,
    crash_cnt: usize,
}

/// 阶段 3：维护按桶降采样的滚动条标记（200ms 节流 + 静默补齐）与 E/W/Crash 统计。
fn update_pane_stats_and_markers(
    cache: &mut PaneCache,
    source: LogSource<'_>,
    prep: &EvalPrepareOutcome,
    slot_out: &SlotUpdateOutcome,
    folds_changed: bool,
) -> EvalStatsOutcome {
    let total_display = cache.display_slots.len();
    const MAX_MARKER_BUCKETS: usize = 480;
    let can_incremental_stats = slot_out.used_incremental_slots
        && !prep.slots_dirty
        && !folds_changed
        && !prep.age_full_invalidate
        && cache.stats.is_some();

    if !slot_out.slots_changed
        && let Some(ref s) = cache.stats
        && (!s.markers_dirty
            || s.last_markers_at
                .is_some_and(|t| t.elapsed() < std::time::Duration::from_millis(200)))
    {
        return EvalStatsOutcome {
            markers: s.markers.clone(),
            err_cnt: s.error_count,
            warn_cnt: s.warn_count,
            crash_cnt: s.crash_count,
        };
    }

    if !slot_out.slots_changed
        && cache.stats.as_ref().is_some_and(|s| s.markers_dirty)
        && let Some(prev) = cache.stats.take()
    {
        let built = build_marker_ticks(&cache.display_slots, MAX_MARKER_BUCKETS);
        cache.stats = Some(StatsSnapshot {
            markers: built.clone(),
            error_count: prev.error_count,
            warn_count: prev.warn_count,
            crash_count: prev.crash_count,
            has_crash_in_window: prev.has_crash_in_window,
            last_markers_at: Some(std::time::Instant::now()),
            markers_dirty: false,
        });
        return EvalStatsOutcome {
            markers: built,
            err_cnt: prev.error_count,
            warn_cnt: prev.warn_count,
            crash_cnt: prev.crash_count,
        };
    }

    if can_incremental_stats && let Some(prev) = cache.stats.take() {
        let mut err_cnt = prev.error_count.saturating_sub(slot_out.evicted_err);
        let mut warn_cnt = prev.warn_count.saturating_sub(slot_out.evicted_warn);
        let mut added_crash = false;
        let tail_range_start = slot_out.incremental_tail_start_slot.min(total_display);
        for slot in cache.display_slots.range(tail_range_start..) {
            if slot.folded_label.is_none() {
                if slot.level_flags & SLOT_FLAG_ERR != 0 {
                    err_cnt += 1;
                }
                if slot.level_flags & SLOT_FLAG_WARN != 0 {
                    warn_cnt += 1;
                }
                if slot.level_flags & SLOT_FLAG_CRASH != 0 {
                    added_crash = true;
                }
            }
        }
        let (crash_cnt, has_crash_in_window) =
            if added_crash || (slot_out.evicted_crash && prev.has_crash_in_window) {
                let cnt = count_pane_crashes(cache, source);
                (cnt, cnt > 0)
            } else {
                (prev.crash_count, prev.has_crash_in_window)
            };
        let should_rebuild_markers = total_display <= MAX_MARKER_BUCKETS
            || prev
                .last_markers_at
                .is_none_or(|t| t.elapsed() >= std::time::Duration::from_millis(200));
        let (markers, last_markers_at, markers_dirty) = if should_rebuild_markers {
            let built = build_marker_ticks(&cache.display_slots, MAX_MARKER_BUCKETS);
            (built, Some(std::time::Instant::now()), false)
        } else {
            (prev.markers, prev.last_markers_at, true)
        };
        cache.stats = Some(StatsSnapshot {
            markers: markers.clone(),
            error_count: err_cnt,
            warn_count: warn_cnt,
            crash_count: crash_cnt,
            has_crash_in_window,
            last_markers_at,
            markers_dirty,
        });
        return EvalStatsOutcome {
            markers,
            err_cnt,
            warn_cnt,
            crash_cnt,
        };
    }

    let mut bucket_levels: Vec<Option<(usize, u8)>> = if total_display > 0 {
        vec![None; total_display.min(MAX_MARKER_BUCKETS)]
    } else {
        Vec::new()
    };
    let mut err_cnt = 0usize;
    let mut warn_cnt = 0usize;
    let mut raw_crash_cnt = 0usize;

    for (idx, slot) in cache.display_slots.iter().enumerate() {
        if slot.folded_label.is_none() {
            let lvl_u8 = if slot.level_flags & SLOT_FLAG_ERR != 0 {
                err_cnt += 1;
                Some(LogLevel::Error as u8)
            } else if slot.level_flags & SLOT_FLAG_WARN != 0 {
                warn_cnt += 1;
                Some(LogLevel::Warn as u8)
            } else {
                None
            };
            if let Some(lv) = lvl_u8 {
                record_marker_bucket(&mut bucket_levels, idx, total_display, lv);
            }
            if slot.level_flags & SLOT_FLAG_CRASH != 0 {
                raw_crash_cnt += 1;
            }
        }
    }

    let crash_cnt = if raw_crash_cnt == 0 {
        0
    } else {
        count_pane_crashes(cache, source)
    };
    let markers = finalize_marker_buckets(bucket_levels);
    cache.stats = Some(StatsSnapshot {
        markers: markers.clone(),
        error_count: err_cnt,
        warn_count: warn_cnt,
        crash_count: crash_cnt,
        has_crash_in_window: raw_crash_cnt > 0,
        last_markers_at: Some(std::time::Instant::now()),
        markers_dirty: false,
    });
    EvalStatsOutcome {
        markers,
        err_cnt,
        warn_cnt,
        crash_cnt,
    }
}

/// 阶段 4：提取末尾最多 100 条随路展示行并组装 [`QueryEvalResult`]。
fn build_eval_tail_result(
    cache: &PaneCache,
    base_source: LogSource<'_>,
    source: LogSource<'_>,
    front_evicted: usize,
    stats: EvalStatsOutcome,
) -> QueryEvalResult {
    let total_display = cache.display_slots.len();
    let tail_start_index = total_display.saturating_sub(100);
    let tail_entries: Vec<DisplayRow> = cache
        .display_slots
        .range(tail_start_index..)
        .filter_map(|slot| {
            source
                .get_by_id(slot.entry_id)
                .cloned()
                .map(|entry| DisplayRow {
                    entry,
                    folded_count: slot.folded_count,
                    folded_label: slot.folded_label.clone(),
                    folded_expanded: slot.folded_expanded,
                })
        })
        .collect();

    QueryEvalResult {
        total_buffered: base_source.total_buffered(),
        filtered_count: total_display,
        first_entry_id: cache.display_slots.front().map(|s| s.entry_id).unwrap_or(0),
        buffer_first_entry_id: base_source.front_id().unwrap_or(0),
        front_evicted,
        tail_start_index,
        tail_entries,
        error_count: stats.err_cnt,
        warn_count: stats.warn_cnt,
        crash_count: stats.crash_cnt,
        buffer_bytes: base_source.total_bytes(),
        markers: stats.markers,
        query_error: cache.query_error.clone(),
        query_name: cache.compiled.as_ref().and_then(|c| c.name.clone()),
    }
}

/// 执行窗格缓存维护与查询求值（编排 4 个阶段：快照与匹配 → 展示槽位 → 统计与标记 → 尾部载荷）。
#[allow(clippy::too_many_arguments)]
fn evaluate_pane_with_source(
    cache: &mut PaneCache,
    base_source: LogSource<'_>,
    aliases: &PackageAliasMap,
    aliases_ver: u64,
    now_sec: i64,
    stream_key: String,
    query: String,
    case_sensitive: bool,
    min_entry_id: u64,
    max_entry_id: Option<u64>,
    fold_rules: Option<Vec<FoldRuleInput>>,
    expanded_fold_ids: Option<Vec<u64>>,
    precomputed_fold_sig: Option<u64>,
) -> QueryEvalResult {
    let prev_slots_len = cache.display_slots.len();
    let prev_first_slot_id = cache.display_slots.front().map(|s| s.entry_id);

    let prep = prepare_eval_snapshot_and_matches(
        cache,
        base_source,
        aliases,
        aliases_ver,
        now_sec,
        stream_key,
        query,
        case_sensitive,
        min_entry_id,
        max_entry_id,
    );
    let source = match prep.active_snapshot.as_deref() {
        Some(s) => LogSource::Snapshot(s),
        None => base_source,
    };
    let (slot_out, folds_changed) = update_display_slots(
        cache,
        source,
        &prep,
        prev_slots_len,
        prev_first_slot_id,
        fold_rules,
        expanded_fold_ids,
        precomputed_fold_sig,
    );
    let stats = update_pane_stats_and_markers(cache, source, &prep, &slot_out, folds_changed);
    build_eval_tail_result(cache, base_source, source, slot_out.front_evicted, stats)
}

/// 按偏移量和条数分页读取指定窗格当前 `display_slots` 的展示行数据（供虚拟滚动列表按需加载）。
///
/// 返回数组与请求区间 `[offset, offset + limit)` 严格一一对应：
/// - 若窗格处于暂停快照态，直接从冻结快照读取，确保实时流淘汰后仍完整可读；
/// - 若实时流某槽位在锁切换窗口期恰好被淘汰，对应位置返回 `None` 而不前移后续行，避免前端写错行下标。
#[tauri::command]
pub async fn get_pane_slice(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    offset: usize,
    limit: usize,
) -> Result<Vec<Option<DisplayRow>>, String> {
    // 先从独立 PaneCache 拷贝目标槽位与可选暂停快照并立即释放锁；
    // 命中快照时完全无需争用 `state.log_streams.streams` 或 `StreamStore` 锁。
    let (slots, snapshot): (Vec<DisplaySlot>, Option<Arc<PauseSnapshot>>) = {
        let Some(cache_arc) = state.get_pane_cache(&pane_id).await else {
            return Ok(Vec::new());
        };
        let cache = cache_arc.lock().await;
        if cache.stream_key != stream_key || offset >= cache.display_slots.len() {
            return Ok(Vec::new());
        }
        let end = offset.saturating_add(limit).min(cache.display_slots.len());
        (
            cache.display_slots.range(offset..end).cloned().collect(),
            cache.paused_snapshot.clone(),
        )
    };

    if let Some(snap) = snapshot {
        let out = slots
            .iter()
            .map(|slot| {
                snap.get_by_id(slot.entry_id).map(|e| DisplayRow {
                    entry: e.clone(),
                    folded_count: slot.folded_count,
                    folded_label: slot.folded_label.clone(),
                    folded_expanded: slot.folded_expanded,
                })
            })
            .collect();
        return Ok(out);
    }

    let store_opt = state
        .log_streams
        .streams
        .lock()
        .await
        .get(&stream_key)
        .cloned();
    let Some(store_arc) = store_opt else {
        return Ok(Vec::new());
    };
    let store = store_arc.lock().await;
    let out = slots
        .iter()
        .map(|slot| {
            store.get_by_id(slot.entry_id).map(|e| DisplayRow {
                entry: e.clone(),
                folded_count: slot.folded_count,
                folded_label: slot.folded_label.clone(),
                folded_expanded: slot.folded_expanded,
            })
        })
        .collect();
    Ok(out)
}

/// 根据目标时间戳（秒 + 纳秒）在当前窗格有序 `display_slots` 中二分查找最接近的行索引。
///
/// 用于跨分屏时间同步跳转；若目标时间位于两条相邻日志之间，则选取时间差绝对值更小的一侧。
#[tauri::command]
pub async fn find_index_by_timestamp(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    target_sec: i64,
    target_nanos: u32,
) -> Result<Option<usize>, String> {
    let store_opt = state
        .log_streams
        .streams
        .lock()
        .await
        .get(&stream_key)
        .cloned();
    let Some(store_arc) = store_opt else {
        return Ok(None);
    };
    let Some(cache_arc) = state.get_pane_cache(&pane_id).await else {
        return Ok(None);
    };
    let target = (target_sec as i128) * 1_000_000_000 + (target_nanos as i128);
    let store = store_arc.lock().await;
    let cache = cache_arc.lock().await;
    if cache.stream_key != stream_key {
        return Ok(None);
    }
    let slots_len = cache.display_slots.len();
    if slots_len == 0 {
        return Ok(None);
    }

    // 大缓冲场景下脱锁快照并迁出异步工作线程，避免非单调时间戳退化为 O(N) 线性扫描时长期占用 StreamStore 与 PaneCache 双锁
    if slots_len >= HEAVY_SCAN_THRESHOLD {
        let slot_ids: Vec<u64> = cache.display_slots.iter().map(|s| s.entry_id).collect();
        if let Some(snap) = cache.paused_snapshot.clone() {
            drop(cache);
            drop(store);
            let idx = run_cpu_bound(|| {
                let slot_ts = |i: usize| -> i128 {
                    snap.get_by_id(slot_ids[i])
                        .map(|e| {
                            (e.timestamp_sec as i128) * 1_000_000_000 + (e.timestamp_nanos as i128)
                        })
                        .unwrap_or(0)
                };
                find_closest_slot_index(slot_ids.len(), target, slot_ts)
            });
            return Ok(Some(idx));
        }
        let eval_snap = EvalStoreSnapshot::from_store(&store);
        drop(cache);
        drop(store);
        let idx = run_cpu_bound(|| {
            let slot_ts = |i: usize| -> i128 {
                eval_snap
                    .get_by_id(slot_ids[i])
                    .map(|e| {
                        (e.timestamp_sec as i128) * 1_000_000_000 + (e.timestamp_nanos as i128)
                    })
                    .unwrap_or(0)
            };
            find_closest_slot_index(slot_ids.len(), target, slot_ts)
        });
        return Ok(Some(idx));
    }

    let source = match cache.paused_snapshot.as_deref() {
        Some(s) => LogSource::Snapshot(s),
        None => LogSource::Live(&store),
    };
    let slots = &cache.display_slots;
    let slot_ts = |idx: usize| -> i128 {
        source
            .get_by_id(slots[idx].entry_id)
            .map(|e| (e.timestamp_sec as i128) * 1_000_000_000 + (e.timestamp_nanos as i128))
            .unwrap_or(0)
    };
    Ok(Some(find_closest_slot_index(slots.len(), target, slot_ts)))
}

/// 在展示槽位中查找最接近目标纳秒时间戳的索引：
/// 正常单调递增场景走 O(log N) 二分查找；若抽样检测到多缓冲区交错或 NTP 时钟回拨导致的乱序，退化为 O(N) 最近邻扫描。
pub(super) fn find_closest_slot_index<F>(len: usize, target: i128, slot_ts: F) -> usize
where
    F: Fn(usize) -> i128,
{
    if len <= 1 {
        return 0;
    }
    // 对首尾及若干均匀采样点检查单调性（几乎零开销，可捕获多缓冲区混排或时钟回拨）
    let mut disordered = slot_ts(0) > slot_ts(len - 1);
    if !disordered && len > 4 {
        let step = (len - 1).div_ceil(8).max(1);
        let mut prev = slot_ts(0);
        let mut probe = step;
        while probe < len {
            let cur = slot_ts(probe);
            if cur < prev {
                disordered = true;
                break;
            }
            prev = cur;
            probe = probe.saturating_add(step);
        }
    }
    if disordered {
        let mut best_idx = 0usize;
        let mut best_diff = (target - slot_ts(0)).abs();
        for i in 1..len {
            let diff = (target - slot_ts(i)).abs();
            if diff < best_diff {
                best_diff = diff;
                best_idx = i;
            }
        }
        return best_idx;
    }

    let mut lo = 0usize;
    let mut hi = len;
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        if slot_ts(mid) < target {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    if lo == 0 {
        return 0;
    }
    if lo >= len {
        return len - 1;
    }
    let diff_prev = (target - slot_ts(lo - 1)).abs();
    let diff_curr = (slot_ts(lo) - target).abs();
    if diff_prev <= diff_curr { lo - 1 } else { lo }
}

/// 获取指定日志流当前已分配的最新条目 ID（即 `next_id - 1`）；流不存在时返回 `0`。
#[tauri::command]
pub async fn get_latest_entry_id(
    state: tauri::State<'_, AppState>,
    stream_key: String,
) -> Result<u64, String> {
    let store_opt = state
        .log_streams
        .streams
        .lock()
        .await
        .get(&stream_key)
        .cloned();
    if let Some(store_arc) = store_opt {
        let store = store_arc.lock().await;
        return Ok(store.next_id.saturating_sub(1));
    }
    Ok(0)
}

/// 在当前窗格已过滤的展示槽位中执行窗格内搜索（Cmd/Ctrl+F），返回所有命中行的展示索引。
///
/// 会同时匹配 `message`、`tag` 与 `package_name`；支持普通子串或正则表达式及大小写开关。
#[tauri::command]
pub async fn find_in_pane(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    pattern: String,
    is_regex: bool,
    case_sensitive: bool,
) -> Result<Vec<usize>, String> {
    if pattern.is_empty() {
        return Ok(Vec::new());
    }
    let store_opt = state
        .log_streams
        .streams
        .lock()
        .await
        .get(&stream_key)
        .cloned();
    let Some(store_arc) = store_opt else {
        return Ok(Vec::new());
    };
    // 拷贝当前展示槽位 ID、展开标题标记与可选暂停快照后立即释放独立 PaneCache 锁，避免正则编译或扫描期间长期占用缓存锁
    let (ids, snapshot): (Vec<(u64, bool)>, Option<Arc<PauseSnapshot>>) = {
        match state.get_pane_cache(&pane_id).await {
            Some(cache_arc) => {
                let c = cache_arc.lock().await;
                if c.stream_key == stream_key {
                    (
                        c.display_slots
                            .iter()
                            .map(|s| (s.entry_id, s.folded_expanded))
                            .collect(),
                        c.paused_snapshot.clone(),
                    )
                } else {
                    (Vec::new(), None)
                }
            }
            None => (Vec::new(), None),
        }
    };
    let re = if is_regex {
        Some(
            regex::RegexBuilder::new(&pattern)
                .case_insensitive(!case_sensitive)
                .size_limit(2 * 1024 * 1024)
                .build()
                .map_err(|e| format!("Invalid regex: {e}"))?,
        )
    } else {
        None
    };
    let pat_lower = pattern.to_lowercase();

    // 短持锁克隆目标条目的 `Arc<LogEntry>` 后立即释放 `StreamStore` 锁，避免大缓冲扫描阻塞实时写入与分屏切片
    let entries_to_scan: Vec<(usize, Arc<LogEntry>)> = if let Some(ref snap) = snapshot {
        ids.into_iter()
            .enumerate()
            .filter_map(|(idx, (eid, is_expanded_header))| {
                if is_expanded_header {
                    return None;
                }
                snap.get_arc_by_id(eid).map(|e| (idx, e))
            })
            .collect()
    } else {
        let store_guard = store_arc.lock().await;
        ids.into_iter()
            .enumerate()
            .filter_map(|(idx, (eid, is_expanded_header))| {
                if is_expanded_header {
                    return None;
                }
                store_guard.get_arc_by_id(eid).map(|e| (idx, e))
            })
            .collect()
    };

    // 将全量文本/正则检索移入独立阻塞线程池，防止 256 MB 级大缓冲扫描阻塞 Tokio async worker
    let hits = tokio::task::spawn_blocking(move || {
        let mut hits = Vec::new();
        for (idx, entry) in entries_to_scan {
            let matched = if let Some(ref r) = re {
                r.is_match(&entry.message)
                    || r.is_match(&entry.tag)
                    || r.is_match(&entry.package_name)
            } else if case_sensitive {
                entry.message.contains(&pattern)
                    || entry.tag.contains(&pattern)
                    || entry.package_name.contains(&pattern)
            } else {
                crate::query::contains_ignore_case(&entry.message, &pat_lower)
                    || crate::query::contains_ignore_case(&entry.tag, &pat_lower)
                    || crate::query::contains_ignore_case(&entry.package_name, &pat_lower)
            };
            if matched {
                hits.push(idx);
            }
        }
        hits
    })
    .await
    .map_err(|e| format!("Find task failed: {e}"))?;
    Ok(hits)
}

/// 获取指定日志流中已记录的 Tag、包名与进程名排序列表，用于查询输入框自动补全。
#[tauri::command]
pub async fn get_autocomplete_suggestions(
    state: tauri::State<'_, AppState>,
    stream_key: String,
) -> Result<AutocompleteSuggestions, String> {
    let store_opt = state
        .log_streams
        .streams
        .lock()
        .await
        .get(&stream_key)
        .cloned();
    let Some(store_arc) = store_opt else {
        return Ok(AutocompleteSuggestions {
            tags: Vec::new(),
            packages: Vec::new(),
            processes: Vec::new(),
        });
    };
    let store = store_arc.lock().await;
    Ok(AutocompleteSuggestions {
        tags: store.known_tags.to_sorted_vec(),
        packages: store.known_packages.to_sorted_vec(),
        processes: store.known_processes.to_sorted_vec(),
    })
}

/// 判断单行文本是否为崩溃/tombstone 样板头行（摘要提取时应跳过）。
fn is_crash_boilerplate(line: &str) -> bool {
    line.starts_with("*** ***")
        || line.starts_with("Build fingerprint:")
        || line.starts_with("Revision:")
        || line.starts_with("ABI:")
        || line.starts_with("Timestamp:")
        || line.starts_with("Process uptime:")
        || line.starts_with("Cmdline:")
        || line.starts_with("pid:")
        || line.starts_with("Process:")
        || line.starts_with("PID:")
}

/// 从多行崩溃堆栈文本中提取最具代表性的单行摘要（最多 160 个字符，超出部分以 `…` 截断）。
///
/// 跳过 tombstone 与进程样板头行，按根因优先级依次选取：
/// 1. `Caused by:`
/// 2. `Fatal signal ` / `Abort message:` / `Scudo ERROR:` / `JNI DETECTED ERROR IN APPLICATION` / `FORTIFY:`
/// 3. `ANR in ` / `Application is not responding:` / `Reason:`
/// 4. 包含 `Exception` 或 `Error` 的非样板行（排除 `FATAL EXCEPTION:` 与 `at ` 堆栈帧）
/// 5. 首条非样板非空行，最后回退到首条非空行。
pub(super) fn summarize_crash_message(message: &str) -> String {
    let lines: Vec<&str> = message
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();

    let best = lines
        .iter()
        .find(|l| l.starts_with("Caused by:"))
        .or_else(|| {
            lines.iter().find(|l| {
                l.contains("Fatal signal ")
                    || l.contains("Abort message:")
                    || l.contains("Scudo ERROR:")
                    || l.contains("JNI DETECTED ERROR IN APPLICATION")
                    || l.contains("FORTIFY:")
            })
        })
        .or_else(|| lines.iter().find(|l| l.starts_with("ANR in ")))
        .or_else(|| {
            lines
                .iter()
                .find(|l| l.starts_with("Application is not responding:"))
        })
        .or_else(|| lines.iter().find(|l| l.starts_with("Reason:")))
        .or_else(|| {
            lines.iter().find(|l| {
                !is_crash_boilerplate(l)
                    && !l.starts_with("FATAL EXCEPTION:")
                    && !l.starts_with("at ")
                    && (l.contains("Exception") || l.contains("Error"))
            })
        })
        .or_else(|| {
            lines.iter().find(|l| {
                !is_crash_boilerplate(l)
                    && !l.starts_with("FATAL EXCEPTION:")
                    && !l.starts_with("at ")
            })
        })
        .or_else(|| lines.first())
        .copied()
        .unwrap_or("");
    // 限制摘要长度以适配崩溃抽屉列表的单行紧凑展示（按 Unicode 字符数截断以免切碎多字节字符）
    const MAX_CHARS: usize = 160;
    if best.chars().count() > MAX_CHARS {
        let mut s: String = best.chars().take(MAX_CHARS - 1).collect();
        s.push('…');
        s
    } else {
        best.to_string()
    }
}

/// 判断 Tag 是否属于 Native Crash 关联输出组件（`DEBUG`/`crash_dump*`/`libc`/`tombstoned`）。
fn is_native_crash_merge_tag(tag: &str) -> bool {
    tag.eq_ignore_ascii_case("DEBUG")
        || tag.eq_ignore_ascii_case("crash_dump64")
        || tag.eq_ignore_ascii_case("crash_dump32")
        || tag.eq_ignore_ascii_case("libc")
        || tag.eq_ignore_ascii_case("tombstoned")
}

/// 判断 Tag 是否属于系统 ANR 管理组件（用于与 `InputDispatcher` 归并）。
fn is_anr_manager_tag(tag: &str) -> bool {
    tag.eq_ignore_ascii_case("ActivityManager")
        || tag.eq_ignore_ascii_case("AnrHelper")
        || tag.eq_ignore_ascii_case("ActivityManagerService")
        || tag.eq_ignore_ascii_case("ProcessErrorStateRecord")
}

/// 判断两个 Tag 是否构成 `InputDispatcher` 与系统 ANR 管理器的成对上报关系。
fn is_anr_tag_pair(a: &str, b: &str) -> bool {
    (a.eq_ignore_ascii_case("InputDispatcher") && is_anr_manager_tag(b))
        || (b.eq_ignore_ascii_case("InputDispatcher") && is_anr_manager_tag(a))
}

/// 共享崩溃去重合并判定，供 [`collect_pane_crashes`] 与 [`count_pane_crashes`] 复用以保证角标与抽屉口径一致。
fn should_merge_crash_fields(
    prev_kind: crate::parser::CrashKind,
    prev_ts: i64,
    prev_pid: u32,
    prev_tag: &str,
    prev_pkg: &str,
    entry: &LogEntry,
    kind: crate::parser::CrashKind,
) -> bool {
    if prev_kind != kind {
        return false;
    }
    let dt = entry.timestamp_sec.abs_diff(prev_ts);
    match kind {
        crate::parser::CrashKind::NativeCrash => {
            dt <= 2
                && (entry.pid == prev_pid
                    || is_native_crash_merge_tag(&entry.tag)
                    || is_native_crash_merge_tag(prev_tag))
        }
        crate::parser::CrashKind::Anr => {
            dt <= 3
                && (entry.pid == prev_pid
                    || (!entry.package_name.is_empty() && entry.package_name == prev_pkg)
                    || is_anr_tag_pair(prev_tag, &entry.tag))
        }
        crate::parser::CrashKind::JavaCrash => false,
    }
}

/// 判断当前崩溃日志是否应与前一条已汇总的崩溃项合并去重。
fn should_merge_crash_item(
    prev: &CrashSummaryItem,
    entry: &LogEntry,
    kind: crate::parser::CrashKind,
) -> bool {
    let prev_kind = match prev.kind.as_str() {
        "java_crash" => crate::parser::CrashKind::JavaCrash,
        "native_crash" => crate::parser::CrashKind::NativeCrash,
        "anr" => crate::parser::CrashKind::Anr,
        _ => return false,
    };
    should_merge_crash_fields(
        prev_kind,
        prev.timestamp_sec,
        prev.pid,
        &prev.tag,
        &prev.package_name,
        entry,
        kind,
    )
}

/// 将关联日志正文并入已有崩溃摘要项：避免重复追加相同文本，补全缺失包名并重新提炼摘要。
fn merge_crash_entry(prev: &mut CrashSummaryItem, entry: &LogEntry) {
    let trimmed = entry.message.trim();
    if !trimmed.is_empty() && !prev.message.contains(trimmed) {
        if !prev.message.is_empty() {
            prev.message.push('\n');
        }
        prev.message.push_str(&entry.message);
    }
    if prev.package_name.is_empty() && !entry.package_name.is_empty() {
        prev.package_name = entry.package_name.clone();
    }
    prev.summary = summarize_crash_message(&prev.message);
}

/// 轻量级崩溃去重计数：与 [`collect_pane_crashes`] 保持完全一致的合并口径，但不克隆 `message`/`tag`/`summary`。
fn count_pane_crashes(cache: &PaneCache, source: LogSource<'_>) -> usize {
    let mut count = 0usize;
    let mut last_kind: Option<crate::parser::CrashKind> = None;
    let mut last_ts: i64 = 0;
    let mut last_pid: u32 = 0;
    let mut last_tag: &str = "";
    let mut last_pkg: &str = "";

    for slot in &cache.display_slots {
        if slot.folded_label.is_some() || slot.level_flags & SLOT_FLAG_CRASH == 0 {
            continue;
        }
        if let Some(entry) = source.get_by_id(slot.entry_id)
            && entry.entry_type == EntryType::Log
            && entry.is_crash
        {
            let kind = crate::parser::detect_crash_kind(&entry.tag, entry.level, &entry.message)
                .unwrap_or(crate::parser::CrashKind::JavaCrash);
            let merge = last_kind.is_some_and(|pk| {
                should_merge_crash_fields(pk, last_ts, last_pid, last_tag, last_pkg, entry, kind)
            });
            if merge {
                if last_pkg.is_empty() && !entry.package_name.is_empty() {
                    last_pkg = &entry.package_name;
                }
                continue;
            }
            count += 1;
            last_kind = Some(kind);
            last_ts = entry.timestamp_sec;
            last_pid = entry.pid;
            last_tag = &entry.tag;
            last_pkg = &entry.package_name;
        }
    }
    count
}

/// 将指定行下标与严重级别写入降采样桶，同桶保留更高严重级别。
#[inline]
fn record_marker_bucket(
    buckets: &mut [Option<(usize, u8)>],
    idx: usize,
    total_display: usize,
    lv: u8,
) {
    let b_len = buckets.len();
    if b_len == 0 || total_display == 0 {
        return;
    }
    let b_idx = (idx * b_len) / total_display;
    match buckets[b_idx] {
        Some((_, prev_lv)) if prev_lv >= lv => {}
        _ => buckets[b_idx] = Some((idx, lv)),
    }
}

/// 将降采样桶转换为按索引排序的 [`MarkerTick`] 列表。
#[inline]
fn finalize_marker_buckets(buckets: Vec<Option<(usize, u8)>>) -> Vec<MarkerTick> {
    buckets
        .into_iter()
        .flatten()
        .map(|(filtered_index, level)| MarkerTick {
            filtered_index,
            level,
        })
        .collect()
}

/// 按最多 `max_buckets` 桶对 `display_slots` 中的未折叠 WARN/ERROR 行执行降采样。
fn build_marker_ticks(slots: &VecDeque<DisplaySlot>, max_buckets: usize) -> Vec<MarkerTick> {
    let total_display = slots.len();
    if total_display == 0 || max_buckets == 0 {
        return Vec::new();
    }
    let mut bucket_levels = vec![None; total_display.min(max_buckets)];
    for (idx, slot) in slots.iter().enumerate() {
        if slot.folded_label.is_none() {
            let lv = if slot.level_flags & SLOT_FLAG_ERR != 0 {
                Some(LogLevel::Error as u8)
            } else if slot.level_flags & SLOT_FLAG_WARN != 0 {
                Some(LogLevel::Warn as u8)
            } else {
                None
            };
            if let Some(lv) = lv {
                record_marker_bucket(&mut bucket_levels, idx, total_display, lv);
            }
        }
    }
    finalize_marker_buckets(bucket_levels)
}

/// 从已筛选的 `(filtered_index, Arc<LogEntry>)` 崩溃候选列表汇总并去重合并为 [`CrashSummaryItem`]。
fn build_crash_summaries(
    candidates: impl IntoIterator<Item = (usize, Arc<LogEntry>)>,
) -> Vec<CrashSummaryItem> {
    let mut out: Vec<CrashSummaryItem> = Vec::new();
    for (idx, entry) in candidates {
        let kind = crate::parser::detect_crash_kind(&entry.tag, entry.level, &entry.message)
            .unwrap_or(crate::parser::CrashKind::JavaCrash);
        if let Some(prev) = out.last_mut()
            && should_merge_crash_item(prev, &entry, kind)
        {
            merge_crash_entry(prev, &entry);
            continue;
        }
        out.push(CrashSummaryItem {
            filtered_index: idx,
            entry_id: entry.id,
            kind: kind.as_str().to_string(),
            timestamp_sec: entry.timestamp_sec,
            timestamp_nanos: entry.timestamp_nanos,
            pid: entry.pid,
            tag: entry.tag.clone(),
            package_name: entry.package_name.clone(),
            summary: summarize_crash_message(&entry.message),
            message: entry.message.clone(),
        });
    }
    out
}

/// 遍历窗格当前的 `display_slots`，汇总所有未折叠的崩溃/ANR 条目及其在窗格中的跳转索引，
/// 并对短时间窗口内拆分为多条日志的 Native Crash 与 ANR 事件执行去重合并。
#[cfg(test)]
pub(super) fn collect_pane_crashes(
    cache: &PaneCache,
    store: &StreamStore,
) -> Vec<CrashSummaryItem> {
    let source = match cache.paused_snapshot.as_deref() {
        Some(s) => LogSource::Snapshot(s),
        None => LogSource::Live(store),
    };
    let candidates = cache
        .display_slots
        .iter()
        .enumerate()
        .filter_map(|(idx, slot)| {
            // 折叠组汇总行不作为独立崩溃条目上报，保持与上方统计计数口径一致
            if slot.folded_label.is_some() || slot.level_flags & SLOT_FLAG_CRASH == 0 {
                return None;
            }
            let entry = source.get_arc_by_id(slot.entry_id)?;
            if entry.entry_type == EntryType::Log && entry.is_crash {
                Some((idx, entry))
            } else {
                None
            }
        });
    build_crash_summaries(candidates)
}

/// 批量解析指定日志条目 ID 在当前窗格过滤槽位 `display_slots` 中的行下标（单次扫描，替代前端串行分页拉取）。
#[tauri::command]
pub async fn resolve_entry_indices(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    entry_ids: Vec<u64>,
) -> Result<Vec<(u64, usize)>, String> {
    if entry_ids.is_empty() {
        return Ok(Vec::new());
    }
    let targets: HashSet<u64> = entry_ids.into_iter().collect();
    let Some(cache_arc) = state.get_pane_cache(&pane_id).await else {
        return Ok(Vec::new());
    };
    let cache = cache_arc.lock().await;
    let mut out = Vec::with_capacity(targets.len());
    for (idx, slot) in cache.display_slots.iter().enumerate() {
        if slot.folded_expanded {
            continue;
        }
        if targets.contains(&slot.entry_id) {
            out.push((slot.entry_id, idx));
            if out.len() == targets.len() {
                break;
            }
        }
    }
    Ok(out)
}

/// 获取指定窗格当前可见结果中的所有崩溃与 ANR 汇总列表，供崩溃抽屉面板展示和点击跳转。
#[tauri::command]
pub async fn get_pane_crashes(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
) -> Result<Vec<CrashSummaryItem>, String> {
    let store_opt = state
        .log_streams
        .streams
        .lock()
        .await
        .get(&stream_key)
        .cloned();
    let Some(store_arc) = store_opt else {
        return Ok(Vec::new());
    };
    let Some(cache_arc) = state.get_pane_cache(&pane_id).await else {
        return Ok(Vec::new());
    };
    // 与 sync_pane_query 保持统一锁序（store_arc -> PaneCache），仅在锁内收集崩溃候选 `Arc<LogEntry>` 后立即放锁。
    let candidates: Vec<(usize, Arc<LogEntry>)> = {
        let store = store_arc.lock().await;
        let cache = cache_arc.lock().await;
        if cache.stream_key != stream_key {
            return Ok(Vec::new());
        }
        let source = match cache.paused_snapshot.as_deref() {
            Some(s) => LogSource::Snapshot(s),
            None => LogSource::Live(&store),
        };
        cache
            .display_slots
            .iter()
            .enumerate()
            .filter_map(|(idx, slot)| {
                if slot.folded_label.is_some() || slot.level_flags & SLOT_FLAG_CRASH == 0 {
                    return None;
                }
                let entry = source.get_arc_by_id(slot.entry_id)?;
                if entry.entry_type == EntryType::Log && entry.is_crash {
                    Some((idx, entry))
                } else {
                    None
                }
            })
            .collect()
    };
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    tokio::task::spawn_blocking(move || build_crash_summaries(candidates))
        .await
        .map_err(|e| format!("Crash summary task failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_log(ts: i64, pid: u32, level: LogLevel, tag: &str, pkg: &str, msg: &str) -> LogEntry {
        let (is_crash, is_stacktrace) = crate::parser::detect_crash_and_stack(tag, level, msg);
        LogEntry {
            id: 0,
            entry_type: EntryType::Log,
            timestamp_sec: ts,
            timestamp_nanos: 0,
            pid,
            tid: pid,
            uid: None,
            level,
            tag: tag.to_string(),
            package_name: pkg.to_string(),
            process_name: pkg.to_string(),
            message: msg.to_string(),
            is_crash,
            is_stacktrace,
            line_count: msg.lines().count().max(1),
            buffer: String::new(),
        }
    }

    fn run_eval(cache: &mut PaneCache, store: &StreamStore) -> QueryEvalResult {
        evaluate_pane(
            cache,
            store,
            &PackageAliasMap::new(),
            0,
            1_700_001_000,
            "stream".to_string(),
            String::new(),
            false,
            0,
            None,
            None,
            None,
        )
    }

    /// 验证 `libc: Fatal signal 11` + `DEBUG: *** ***` + `DEBUG: Build fingerprint:` 在 1 秒内合并为 1 条 `native_crash`，
    /// 摘要保留 `Fatal signal 11`，且 `evaluate_pane` 返回的 `crash_count` 与抽屉数量严格一致。
    #[test]
    fn collect_pane_crashes_merges_native_crash_sequence() {
        let mut store = StreamStore::new("t".into(), false, 1024 * 1024);
        store.push_entry(make_log(
            1_700_000_100,
            2001,
            LogLevel::Assert,
            "libc",
            "com.demo.native",
            "Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0",
        ));
        store.push_entry(make_log(
            1_700_000_101,
            2050,
            LogLevel::Assert,
            "DEBUG",
            "",
            "*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***",
        ));
        store.push_entry(make_log(
            1_700_000_101,
            2050,
            LogLevel::Assert,
            "DEBUG",
            "",
            "Build fingerprint: 'google/panther/panther:14/AP2A/123:user/release-keys'",
        ));

        let mut cache = PaneCache::default();
        let res = run_eval(&mut cache, &store);
        let crashes = collect_pane_crashes(&cache, &store);

        assert_eq!(crashes.len(), 1);
        assert_eq!(res.crash_count, crashes.len());
        assert_eq!(crashes[0].kind, "native_crash");
        assert!(crashes[0].summary.contains("Fatal signal 11"));
        assert_eq!(crashes[0].package_name, "com.demo.native");
        assert!(crashes[0].message.contains("Build fingerprint:"));
    }

    /// 验证 `DEBUG: *** ***` 先到达、随后到达 `Abort message:` 且后者携带包名时，合并后能更新摘要与包名。
    #[test]
    fn collect_pane_crashes_merges_tombstone_first_and_upgrades_summary_and_package() {
        let mut store = StreamStore::new("t".into(), false, 1024 * 1024);
        store.push_entry(make_log(
            1_700_000_200,
            3001,
            LogLevel::Assert,
            "DEBUG",
            "",
            "*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***",
        ));
        store.push_entry(make_log(
            1_700_000_201,
            3001,
            LogLevel::Assert,
            "DEBUG",
            "",
            "Build fingerprint: 'google/panther/panther:14/AP2A/123:user/release-keys'",
        ));
        store.push_entry(make_log(
            1_700_000_201,
            3002,
            LogLevel::Error,
            "libc",
            "com.demo.app",
            "Abort message: 'Check failed: fd >= 0'",
        ));

        let mut cache = PaneCache::default();
        let res = run_eval(&mut cache, &store);
        let crashes = collect_pane_crashes(&cache, &store);

        assert_eq!(crashes.len(), 1);
        assert_eq!(res.crash_count, 1);
        assert_eq!(crashes[0].summary, "Abort message: 'Check failed: fd >= 0'");
        assert_eq!(crashes[0].package_name, "com.demo.app");
    }

    /// 验证 `InputDispatcher` 与 `ActivityManager: ANR in ...` 在 2 秒内合并为 1 条 `anr`，且工具栏计数与抽屉一致。
    #[test]
    fn collect_pane_crashes_merges_input_dispatcher_and_activity_manager_anr() {
        let mut store = StreamStore::new("t".into(), false, 1024 * 1024);
        store.push_entry(make_log(
            1_700_000_300,
            1000,
            LogLevel::Error,
            "InputDispatcher",
            "",
            "Application is not responding: Window{abc u0 com.demo/.MainActivity}. It has been 5005ms since event",
        ));
        store.push_entry(make_log(
            1_700_000_302,
            1001,
            LogLevel::Warn,
            "ActivityManager",
            "com.demo",
            "ANR in com.demo (com.demo/.MainActivity)\nPID: 4321\nReason: Input dispatching timed out",
        ));

        let mut cache = PaneCache::default();
        let res = run_eval(&mut cache, &store);
        let crashes = collect_pane_crashes(&cache, &store);

        assert_eq!(crashes.len(), 1);
        assert_eq!(res.crash_count, crashes.len());
        assert_eq!(crashes[0].kind, "anr");
        assert_eq!(crashes[0].package_name, "com.demo");
        assert!(crashes[0].summary.starts_with("ANR in com.demo"));
        assert!(
            crashes[0]
                .message
                .contains("Application is not responding:")
        );
        assert!(crashes[0].message.contains("ANR in com.demo"));
    }

    /// 验证超出时间窗口的同类 Native Crash / ANR 不会被错误合并，且 `summarize_crash_message` 遵循根因优先级。
    #[test]
    fn separate_crashes_outside_window_and_summary_priority() {
        let mut store = StreamStore::new("t".into(), false, 1024 * 1024);
        store.push_entry(make_log(
            1_700_000_400,
            5000,
            LogLevel::Assert,
            "libc",
            "com.demo",
            "Fatal signal 11 (SIGSEGV), code 1",
        ));
        store.push_entry(make_log(
            1_700_000_405,
            5000,
            LogLevel::Assert,
            "libc",
            "com.demo",
            "Fatal signal 6 (SIGABRT), code -1",
        ));

        let mut cache = PaneCache::default();
        let res = run_eval(&mut cache, &store);
        let crashes = collect_pane_crashes(&cache, &store);
        assert_eq!(crashes.len(), 2);
        assert_eq!(res.crash_count, 2);

        // `Caused by:` 优先级高于外层 Exception
        let java_msg = "FATAL EXCEPTION: main\nProcess: com.demo, PID: 100\njava.lang.RuntimeException: outer\n\tat com.demo.A.b(A.kt:1)\nCaused by: java.io.IOException: disk full";
        assert_eq!(
            summarize_crash_message(java_msg),
            "Caused by: java.io.IOException: disk full"
        );

        // 跳过 tombstone 样板头，提取非样板根因行
        let tombstone = "*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***\nBuild fingerprint: 'google/panther'\nRevision: 'MP1.0'\nABI: 'arm64'\nTimestamp: 2026-01-01\nProcess uptime: 10s\nCmdline: com.demo\npid: 100, tid: 101, name: main\nsignal 11 (SIGSEGV), code 1 (SEGV_MAPERR)";
        assert_eq!(
            summarize_crash_message(tombstone),
            "signal 11 (SIGSEGV), code 1 (SEGV_MAPERR)"
        );
    }
}
