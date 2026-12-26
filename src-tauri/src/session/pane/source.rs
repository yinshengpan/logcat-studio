//! 窗格求值与切片读取的统一日志数据源抽象（实时快照 / 暂停快照 / 实时借用）。

use super::*;

/// 供高耗时求值脱离 `StreamStore` 互斥锁使用的轻量化只读快照：
/// - 全量快照仅克隆 `Arc<LogEntry>` 指针；
/// - 增量快照仅克隆 `last_scanned_id` 后的 delta、末尾 100 槽位与按需崩溃条目，避免稳态 30 Hz 百万级克隆；
/// - 暂停态复用既有 `PauseSnapshot` 时仅采集轻量元信息（零条目克隆）。
pub(super) struct EvalStoreSnapshot {
    entries: Vec<Arc<LogEntry>>,
    entries_skip_offset: usize,
    extra_by_id: HashMap<u64, Arc<LogEntry>>,
    cached_latest_local_date: Option<Option<chrono::NaiveDate>>,
    total_buffered_meta: usize,
    first_id_meta: Option<u64>,
    total_bytes: usize,
    backfill_version: u64,
}

impl EvalStoreSnapshot {
    pub(super) fn from_store(store: &StreamStore) -> Self {
        let entries: Vec<Arc<LogEntry>> = store.entries.iter().map(Arc::clone).collect();
        let total_buffered_meta = entries.len();
        let first_id_meta = entries.first().map(|e| e.id);
        Self {
            entries,
            entries_skip_offset: 0,
            extra_by_id: HashMap::new(),
            cached_latest_local_date: None,
            total_buffered_meta,
            first_id_meta,
            total_bytes: store.total_bytes,
            backfill_version: store.backfill_version,
        }
    }

    /// 构造稳态增量脱锁快照：仅复制 delta 条目、末尾 100 槽位与可选崩溃条目，大幅削减高吞吐锁内开销。
    pub(super) fn from_incremental(
        store: &StreamStore,
        cache: &PaneCache,
        min_entry_id: u64,
        include_crashes: bool,
    ) -> Self {
        let first_id_meta = store.entries.front().map(|e| e.id);
        let start_scan_id = cache.last_scanned_id.max(min_entry_id.saturating_sub(1));
        let entries_skip_offset = first_id_meta.map_or(0, |f| {
            start_scan_id.saturating_add(1).saturating_sub(f) as usize
        });
        let entries: Vec<Arc<LogEntry>> = store
            .entries
            .iter()
            .skip(entries_skip_offset)
            .map(Arc::clone)
            .collect();
        let mut extra_by_id = HashMap::new();
        for slot in cache.display_slots.iter().rev().take(100) {
            if let Some(arc) = store.get_arc_by_id(slot.entry_id) {
                extra_by_id.insert(slot.entry_id, arc);
            }
        }
        if include_crashes {
            for slot in &cache.display_slots {
                if slot.folded_label.is_none()
                    && slot.level_flags & SLOT_FLAG_CRASH != 0
                    && !extra_by_id.contains_key(&slot.entry_id)
                    && let Some(arc) = store.get_arc_by_id(slot.entry_id)
                {
                    extra_by_id.insert(slot.entry_id, arc);
                }
            }
        }
        let cached_latest_local_date = cache
            .compiled
            .as_ref()
            .is_some_and(|c| c.has_time_of_day_filter)
            .then(|| LogSource::Live(store).latest_valid_local_date());
        Self {
            entries,
            entries_skip_offset,
            extra_by_id,
            cached_latest_local_date,
            total_buffered_meta: store.entries.len(),
            first_id_meta,
            total_bytes: store.total_bytes,
            backfill_version: store.backfill_version,
        }
    }

    /// 仅复制缓冲统计元数据（供已处于暂停快照且可复用的重算路径，零条目克隆）。
    pub(super) fn metadata_only(store: &StreamStore) -> Self {
        Self {
            entries: Vec::new(),
            entries_skip_offset: 0,
            extra_by_id: HashMap::new(),
            cached_latest_local_date: None,
            total_buffered_meta: store.entries.len(),
            first_id_meta: store.entries.front().map(|e| e.id),
            total_bytes: store.total_bytes,
            backfill_version: store.backfill_version,
        }
    }

    pub(super) fn front_id(&self) -> Option<u64> {
        self.first_id_meta
    }

    pub(super) fn get_by_id(&self, id: u64) -> Option<&LogEntry> {
        if let Some(first_id) = self.entries.first().map(|e| e.id)
            && id >= first_id
        {
            let idx = (id - first_id) as usize;
            if let Some(e) = self.entries.get(idx).filter(|e| e.id == id) {
                return Some(e.as_ref());
            }
        }
        self.extra_by_id.get(&id).map(Arc::as_ref)
    }

    pub(super) fn get_arc_by_id(&self, id: u64) -> Option<Arc<LogEntry>> {
        if let Some(first_id) = self.entries.first().map(|e| e.id)
            && id >= first_id
        {
            let idx = (id - first_id) as usize;
            if let Some(e) = self.entries.get(idx).filter(|e| e.id == id) {
                return Some(Arc::clone(e));
            }
        }
        self.extra_by_id.get(&id).cloned()
    }

    pub(super) fn snapshot_range(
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
pub(super) enum LogSource<'a> {
    Live(&'a StreamStore),
    Snapshot(&'a PauseSnapshot),
    EvalSnapshot(&'a EvalStoreSnapshot),
}

impl<'a> LogSource<'a> {
    pub(super) fn front_id(&self) -> Option<u64> {
        match self {
            Self::Live(s) => s.entries.front().map(|e| e.id),
            Self::Snapshot(s) => s.front_id(),
            Self::EvalSnapshot(s) => s.front_id(),
        }
    }

    pub(super) fn get_by_id(&self, id: u64) -> Option<&'a LogEntry> {
        match self {
            Self::Live(s) => s.get_by_id(id),
            Self::Snapshot(s) => s.get_by_id(id),
            Self::EvalSnapshot(s) => s.get_by_id(id),
        }
    }

    pub(super) fn get_arc_by_id(&self, id: u64) -> Option<Arc<LogEntry>> {
        match self {
            Self::Live(s) => s.get_arc_by_id(id),
            Self::Snapshot(s) => s.get_arc_by_id(id),
            Self::EvalSnapshot(s) => s.get_arc_by_id(id),
        }
    }

    pub(super) fn total_buffered(&self) -> usize {
        match self {
            Self::Live(s) => s.entries.len(),
            Self::Snapshot(s) => s.entries.len(),
            Self::EvalSnapshot(s) => s.total_buffered_meta,
        }
    }

    pub(super) fn total_bytes(&self) -> usize {
        match self {
            Self::Live(s) => s.total_bytes,
            Self::Snapshot(_) => 0,
            Self::EvalSnapshot(s) => s.total_bytes,
        }
    }

    pub(super) fn backfill_version(&self) -> u64 {
        match self {
            Self::Live(s) => s.backfill_version,
            Self::Snapshot(_) => 0,
            Self::EvalSnapshot(s) => s.backfill_version,
        }
    }

    pub(super) fn snapshot_range(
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

    pub(super) fn latest_valid_local_date(&self) -> Option<chrono::NaiveDate> {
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
            Self::EvalSnapshot(s) => {
                if let Some(cached) = s.cached_latest_local_date {
                    return cached;
                }
                s.entries
                    .iter()
                    .rev()
                    .find_map(|e| rev_find(e.timestamp_sec))
            }
        }
    }

    pub(super) fn for_each_from_skip(&self, skip: usize, mut f: impl FnMut(&'a LogEntry) -> bool) {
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
                let adj_skip = skip.saturating_sub(s.entries_skip_offset);
                for entry in s.entries.iter().skip(adj_skip) {
                    if !f(entry.as_ref()) {
                        break;
                    }
                }
            }
        }
    }
}
