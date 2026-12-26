//! 窗格求值与切片读取的统一日志数据源抽象（实时快照 / 暂停快照 / 实时借用）。

use super::*;

/// 供高耗时全量求值脱离 `StreamStore` 互斥锁使用的轻量化只读快照（仅克隆 `Arc<LogEntry>` 指针；
/// 暂停态复用既有 `PauseSnapshot` 时仅采集轻量元信息，避免无谓克隆整段条目队列）。
pub(super) struct EvalStoreSnapshot {
    entries: Vec<Arc<LogEntry>>,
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
            total_buffered_meta,
            first_id_meta,
            total_bytes: store.total_bytes,
            backfill_version: store.backfill_version,
        }
    }

    /// 仅复制缓冲统计元数据（供已处于暂停快照且可复用的重算路径，零条目克隆）。
    pub(super) fn metadata_only(store: &StreamStore) -> Self {
        Self {
            entries: Vec::new(),
            total_buffered_meta: store.entries.len(),
            first_id_meta: store.entries.front().map(|e| e.id),
            total_bytes: store.total_bytes,
            backfill_version: store.backfill_version,
        }
    }

    pub(super) fn front_id(&self) -> Option<u64> {
        self.entries.first().map(|e| e.id).or(self.first_id_meta)
    }

    pub(super) fn get_by_id(&self, id: u64) -> Option<&LogEntry> {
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

    pub(super) fn get_arc_by_id(&self, id: u64) -> Option<Arc<LogEntry>> {
        let first_id = self.entries.first()?.id;
        if id < first_id {
            return None;
        }
        let idx = (id - first_id) as usize;
        self.entries.get(idx).filter(|e| e.id == id).cloned()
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
            Self::EvalSnapshot(s) => s
                .entries
                .iter()
                .rev()
                .find_map(|e| rev_find(e.timestamp_sec)),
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
                for entry in s.entries.iter().skip(skip) {
                    if !f(entry.as_ref()) {
                        break;
                    }
                }
            }
        }
    }
}
