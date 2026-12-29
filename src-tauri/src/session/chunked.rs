//! 分片日志（Android `ChunkedDebugTree`：`[#<seq> <index>/<total>] <body?>`）按需归组收集模块。
//!
//! 保持底层 `StreamStore` 原始条目完全无损，仅在用户点击分片芯片、右键菜单或详情抽屉查看时，
//! 围绕锚点条目做有界双向扫描，按 `(pid, tid, seq, level, tag, buffer, total)` 复合键隔离并发交错、
//! 多进程同 `#seq` 及热重 `plant` 复号场景。

use super::*;
use crate::models::ChunkedJsonResult;

/// 单个分片组允许的最大分片数（覆盖 ~5 MB 的 3.5 KB 分片，防畸形头触发异常分配）。
const MAX_CHUNKS: usize = 1_500;
/// 拼装正文总字节安全上限（2 MiB），防止超大 JSON 缩进排版阻塞 WebView。
const MAX_ASSEMBLED_BYTES: usize = 2 * 1024 * 1024;
/// 相邻同组分片允许的最大时间戳间隔（秒）；使用无符号差值以容忍 NTP 微幅时钟回拨。
const MAX_ADJACENT_GAP_SECS: u64 = 5;
/// 单侧扫描最少条目数（高并发交错下提供充足容错窗口）。
const MIN_SCAN_PER_SIDE: usize = 4_000;
/// 单侧扫描最多条目数（防止极端片数下持锁过久）。
const MAX_SCAN_PER_SIDE: usize = 32_000;

/// 零分配手写解析 `ChunkedDebugTree` 分片头 `[#<seq> <index>/<total>]`（后接单个空格或行尾）。
///
/// 返回 `Some((seq, index, total, body))`；严格要求 `2 <= total <= MAX_CHUNKS` 且 `1 <= index <= total`。
/// 兼容空正文分片 `"[#1 1/2] "` 与尾空格被裁剪的 `"[#1 1/2]"`。
pub(crate) fn parse_chunk_prefix(msg: &str) -> Option<(u64, usize, usize, &str)> {
    let bytes = msg.as_bytes();
    if bytes.len() < 8 || bytes[0] != b'[' || bytes[1] != b'#' {
        return None;
    }

    let mut pos = 2usize;
    let seq_start = pos;
    let mut seq: u64 = 0;
    while pos < bytes.len() && bytes[pos].is_ascii_digit() {
        seq = seq
            .checked_mul(10)?
            .checked_add((bytes[pos] - b'0') as u64)?;
        pos += 1;
    }
    if pos == seq_start || pos >= bytes.len() || bytes[pos] != b' ' {
        return None;
    }
    pos += 1;

    let idx_start = pos;
    let mut index: usize = 0;
    while pos < bytes.len() && bytes[pos].is_ascii_digit() {
        index = index
            .checked_mul(10)?
            .checked_add((bytes[pos] - b'0') as usize)?;
        pos += 1;
    }
    if pos == idx_start || pos >= bytes.len() || bytes[pos] != b'/' {
        return None;
    }
    pos += 1;

    let tot_start = pos;
    let mut total: usize = 0;
    while pos < bytes.len() && bytes[pos].is_ascii_digit() {
        total = total
            .checked_mul(10)?
            .checked_add((bytes[pos] - b'0') as usize)?;
        pos += 1;
    }
    if pos == tot_start || pos >= bytes.len() || bytes[pos] != b']' {
        return None;
    }
    if !(2..=MAX_CHUNKS).contains(&total) || index < 1 || index > total {
        return None;
    }
    pos += 1;

    let body = if pos == bytes.len() {
        ""
    } else if bytes[pos] == b' ' {
        &msg[pos + 1..]
    } else {
        return None;
    };

    Some((seq, index, total, body))
}

/// 快速判断候选日志条目是否与锚点来自同一线程、同一 Tag/级别/缓冲区（不触碰 `message` 文本）。
#[inline]
fn same_source(candidate: &LogEntry, anchor: &LogEntry) -> bool {
    candidate.entry_type == EntryType::Log
        && candidate.pid == anchor.pid
        && candidate.tid == anchor.tid
        && candidate.level == anchor.level
        && candidate.tag == anchor.tag
        && candidate.buffer == anchor.buffer
}

/// 统一封装分片 JSON 读取数据源（实时流环形缓冲或暂停窗格冻结快照）。
enum ChunkedSource<'a> {
    Live(&'a StreamStore),
    Snapshot(&'a PauseSnapshot),
}

impl<'a> ChunkedSource<'a> {
    fn front_id(&self) -> Option<u64> {
        match self {
            Self::Live(s) => s.entries.front().map(|e| e.id),
            Self::Snapshot(s) => s.front_id(),
        }
    }

    fn len(&self) -> usize {
        match self {
            Self::Live(s) => s.entries.len(),
            Self::Snapshot(s) => s.entries.len(),
        }
    }

    fn get_by_id(&self, id: u64) -> Option<&'a LogEntry> {
        match self {
            Self::Live(s) => s.get_by_id(id),
            Self::Snapshot(s) => s.get_by_id(id),
        }
    }

    fn get_at(&self, pos: usize) -> &'a LogEntry {
        match self {
            Self::Live(s) => s.entries[pos].as_ref(),
            Self::Snapshot(s) => s.entries[pos].as_ref(),
        }
    }
}

/// 在 `StreamStore` 中以 `entry_id` 为锚点双向有界收集同源分片。
///
/// 不变量：调用方依赖 `StreamStore` 中条目 ID 严格连续，直接通过 `entry_id - front.id` 计算下标。
pub(crate) fn collect_chunked_entries(
    store: &StreamStore,
    entry_id: u64,
) -> Result<ChunkedJsonResult, String> {
    collect_chunked_from_source(ChunkedSource::Live(store), entry_id)
}

/// 在暂停窗格冻结快照中以 `entry_id` 为锚点双向有界收集同源分片。
fn collect_chunked_from_snapshot(
    snapshot: &PauseSnapshot,
    entry_id: u64,
) -> Result<ChunkedJsonResult, String> {
    collect_chunked_from_source(ChunkedSource::Snapshot(snapshot), entry_id)
}

/// 在统一数据源中以 `entry_id` 为锚点双向有界收集同源分片。
fn collect_chunked_from_source(
    source: ChunkedSource<'_>,
    entry_id: u64,
) -> Result<ChunkedJsonResult, String> {
    let front_id = source
        .front_id()
        .ok_or_else(|| "ERR_CODE:ENTRY_EVICTED|Log entry is no longer in buffer".to_string())?;
    let anchor = source
        .get_by_id(entry_id)
        .ok_or_else(|| "ERR_CODE:ENTRY_EVICTED|Log entry is no longer in buffer".to_string())?;

    if anchor.entry_type != EntryType::Log {
        return Err("ERR_CODE:NOT_CHUNKED|Log entry is not a chunked log".to_string());
    }
    let Some((seq, anchor_index, total, anchor_body)) = parse_chunk_prefix(&anchor.message) else {
        return Err("ERR_CODE:NOT_CHUNKED|Log entry is not a chunked log".to_string());
    };

    let anchor_pos = (entry_id - front_id) as usize;
    let max_scan = total
        .saturating_mul(8)
        .clamp(MIN_SCAN_PER_SIDE, MAX_SCAN_PER_SIDE);

    let mut slots: Vec<Option<String>> = vec![None; total];
    let mut total_bytes = anchor_body.len();
    let mut too_large = total_bytes > MAX_ASSEMBLED_BYTES;
    if !too_large {
        slots[anchor_index - 1] = Some(anchor_body.to_string());
    }

    // 向前扫描寻找 `anchor_index - 1 ..= 1`；遇超时间窗、序号回升（热重 plant 复号）或超体积立即截断。
    if !too_large && anchor_index > 1 {
        let mut expected_max = anchor_index;
        let mut prev_ts = anchor.timestamp_sec;
        let mut pos = anchor_pos;
        let mut scanned = 0usize;
        while pos > 0 && scanned < max_scan {
            pos -= 1;
            scanned += 1;
            let cand = source.get_at(pos);
            if !same_source(cand, anchor) {
                continue;
            }
            let Some((c_seq, c_idx, c_total, c_body)) = parse_chunk_prefix(&cand.message) else {
                continue;
            };
            if c_seq != seq || c_total != total {
                continue;
            }
            if prev_ts.abs_diff(cand.timestamp_sec) > MAX_ADJACENT_GAP_SECS {
                break;
            }
            if c_idx >= expected_max {
                break;
            }
            let next_bytes = total_bytes.saturating_add(c_body.len());
            if next_bytes > MAX_ASSEMBLED_BYTES {
                total_bytes = next_bytes;
                too_large = true;
                break;
            }
            total_bytes = next_bytes;
            slots[c_idx - 1] = Some(c_body.to_string());
            expected_max = c_idx;
            prev_ts = cand.timestamp_sec;
            if expected_max == 1 {
                break;
            }
        }
    }

    // 向后扫描寻找 `anchor_index + 1 ..= total`；对称处理时间窗、复号截断与字节上限。
    if !too_large && anchor_index < total {
        let mut expected_min = anchor_index;
        let mut prev_ts = anchor.timestamp_sec;
        let len = source.len();
        let mut pos = anchor_pos + 1;
        let mut scanned = 0usize;
        while pos < len && scanned < max_scan {
            scanned += 1;
            let cand = source.get_at(pos);
            pos += 1;
            if !same_source(cand, anchor) {
                continue;
            }
            let Some((c_seq, c_idx, c_total, c_body)) = parse_chunk_prefix(&cand.message) else {
                continue;
            };
            if c_seq != seq || c_total != total {
                continue;
            }
            if prev_ts.abs_diff(cand.timestamp_sec) > MAX_ADJACENT_GAP_SECS {
                break;
            }
            if c_idx <= expected_min {
                break;
            }
            let next_bytes = total_bytes.saturating_add(c_body.len());
            if next_bytes > MAX_ASSEMBLED_BYTES {
                total_bytes = next_bytes;
                too_large = true;
                break;
            }
            total_bytes = next_bytes;
            slots[c_idx - 1] = Some(c_body.to_string());
            expected_min = c_idx;
            prev_ts = cand.timestamp_sec;
            if expected_min == total {
                break;
            }
        }
    }

    let found_indices: Vec<usize> = slots
        .iter()
        .enumerate()
        .filter_map(|(i, s)| s.as_ref().map(|_| i + 1))
        .collect();
    let complete = !too_large && found_indices.len() == total;
    let chunks = if complete {
        slots.into_iter().flatten().collect()
    } else {
        Vec::new()
    };

    Ok(ChunkedJsonResult {
        seq,
        total,
        found_indices,
        complete,
        too_large,
        total_bytes,
        chunks,
    })
}

/// 按需拼装指定 `stream_key` 与 `entry_id` 所属的 `ChunkedDebugTree` 分片日志。
///
/// 锁顺序严格遵循 `streams -> StreamStore`，释放后再按需回退检索各暂停窗格的冻结快照。
#[tauri::command]
pub async fn resolve_chunked_json(
    state: tauri::State<'_, AppState>,
    stream_key: String,
    entry_id: u64,
) -> Result<ChunkedJsonResult, String> {
    let store_opt = state
        .log_streams
        .streams
        .lock()
        .await
        .get(&stream_key)
        .cloned();
    let Some(store_arc) = store_opt else {
        return Err("Stream not active".to_string());
    };
    let live_res = {
        let store = store_arc.lock().await;
        collect_chunked_entries(&store, entry_id)
    };
    match live_res {
        Err(err) if err.contains("ENTRY_EVICTED") => {
            // 锚点条目可能已被实时流环形淘汰，但仍保活在某个暂停窗格的冻结快照中
            let caches = state.snapshot_all_pane_caches().await;
            for (_, cache_arc) in caches {
                let snap_opt = cache_arc.lock().await.paused_snapshot.clone();
                if let Some(snap) = snap_opt
                    && snap.stream_key == stream_key
                    && snap.get_by_id(entry_id).is_some()
                {
                    return collect_chunked_from_snapshot(&snap, entry_id);
                }
            }
            Err(err)
        }
        Ok(res) if !res.complete => {
            // 实时流虽仍保有锚点，但前序分片可能已被环形淘汰，优先回退至更完整的暂停快照
            let mut best = res;
            let caches = state.snapshot_all_pane_caches().await;
            for (_, cache_arc) in caches {
                let snap_opt = cache_arc.lock().await.paused_snapshot.clone();
                if let Some(snap) = snap_opt
                    && snap.stream_key == stream_key
                    && snap.get_by_id(entry_id).is_some()
                    && let Ok(snap_res) = collect_chunked_from_snapshot(&snap, entry_id)
                    && (snap_res.complete
                        || snap_res.found_indices.len() > best.found_indices.len())
                {
                    best = snap_res;
                    if best.complete {
                        break;
                    }
                }
            }
            Ok(best)
        }
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_entry(
        ts: i64,
        pid: u32,
        tid: u32,
        level: LogLevel,
        tag: &str,
        buffer: &str,
        msg: &str,
    ) -> LogEntry {
        LogEntry {
            id: 0,
            entry_type: EntryType::Log,
            timestamp_sec: ts,
            timestamp_nanos: 0,
            pid,
            tid,
            uid: None,
            level,
            tag: tag.to_string(),
            package_name: String::new(),
            process_name: String::new(),
            message: msg.to_string(),
            is_crash: false,
            is_stacktrace: false,
            line_count: 1,
            buffer: buffer.to_string(),
        }
    }

    fn new_store() -> StreamStore {
        StreamStore::new("test-serial".to_string(), true, 64 * 1024 * 1024)
    }

    #[test]
    fn test_parse_chunk_prefix_valid_and_invalid() {
        assert_eq!(
            parse_chunk_prefix("[#1 1/2] {\"a\":1"),
            Some((1, 1, 2, "{\"a\":1"))
        );
        assert_eq!(
            parse_chunk_prefix("[#42 12/1500] "),
            Some((42, 12, 1500, ""))
        );
        assert_eq!(parse_chunk_prefix("[#7 2/2]"), Some((7, 2, 2, "")));
        assert_eq!(parse_chunk_prefix("[#0 1/2] ok"), Some((0, 1, 2, "ok")));

        // 非法格式或越界值
        assert_eq!(parse_chunk_prefix("[1/2] missing seq"), None);
        assert_eq!(parse_chunk_prefix("[#1 1/1] single chunk"), None);
        assert_eq!(parse_chunk_prefix("[#1 3/2] index > total"), None);
        assert_eq!(parse_chunk_prefix("[#1 0/2] zero index"), None);
        assert_eq!(parse_chunk_prefix("[#1 1/1501] over max"), None);
        assert_eq!(parse_chunk_prefix("[#1 1/2]no-space"), None);
        assert_eq!(parse_chunk_prefix("[#abc 1/2] bad seq"), None);
        assert_eq!(parse_chunk_prefix("prefix [#1 1/2] not start"), None);
    }

    #[test]
    fn test_concurrent_interleaved_threads_resolve_from_middle() {
        let mut store = new_store();
        // 高序号 #13 的首片先于 #12 的首片到达，且同 pid/tag/level/buffer/total
        store.push_entry(make_entry(
            100,
            500,
            2,
            LogLevel::Debug,
            "Http",
            "main",
            "[#13 1/3] B1",
        ));
        store.push_entry(make_entry(
            100,
            500,
            1,
            LogLevel::Debug,
            "Http",
            "main",
            "[#12 1/3] A1",
        ));
        store.push_entry(make_entry(
            100,
            500,
            2,
            LogLevel::Debug,
            "Http",
            "main",
            "[#13 2/3] B2",
        ));
        store.push_entry(make_entry(
            100,
            500,
            1,
            LogLevel::Debug,
            "Http",
            "main",
            "[#12 2/3] A2",
        )); // id=4
        store.push_entry(make_entry(
            100,
            500,
            2,
            LogLevel::Debug,
            "Http",
            "main",
            "[#13 3/3] B3",
        ));
        store.push_entry(make_entry(
            100,
            500,
            1,
            LogLevel::Debug,
            "Http",
            "main",
            "[#12 3/3] A3",
        ));

        let res_a = collect_chunked_entries(&store, 4).expect("should collect #12");
        assert!(res_a.complete);
        assert!(!res_a.too_large);
        assert_eq!(res_a.seq, 12);
        assert_eq!(res_a.total, 3);
        assert_eq!(res_a.found_indices, vec![1, 2, 3]);
        assert_eq!(res_a.chunks, vec!["A1", "A2", "A3"]);

        let res_b = collect_chunked_entries(&store, 3).expect("should collect #13");
        assert!(res_b.complete);
        assert_eq!(res_b.chunks, vec!["B1", "B2", "B3"]);
    }

    #[test]
    fn test_multi_process_same_seq_isolated() {
        let mut store = new_store();
        store.push_entry(make_entry(
            100,
            1001,
            10,
            LogLevel::Info,
            "Api",
            "main",
            "[#1 1/2] P1-a",
        ));
        store.push_entry(make_entry(
            100,
            2002,
            10,
            LogLevel::Info,
            "Api",
            "main",
            "[#1 1/2] P2-a",
        ));
        store.push_entry(make_entry(
            100,
            1001,
            10,
            LogLevel::Info,
            "Api",
            "main",
            "[#1 2/2] P1-b",
        ));
        store.push_entry(make_entry(
            100,
            2002,
            10,
            LogLevel::Info,
            "Api",
            "main",
            "[#1 2/2] P2-b",
        ));

        let r1 = collect_chunked_entries(&store, 1).unwrap();
        let r2 = collect_chunked_entries(&store, 2).unwrap();
        assert_eq!(r1.chunks, vec!["P1-a", "P1-b"]);
        assert_eq!(r2.chunks, vec!["P2-a", "P2-b"]);
    }

    #[test]
    fn test_missing_chunk_returns_incomplete_without_chunks_payload() {
        let mut store = new_store();
        store.push_entry(make_entry(
            100,
            1,
            1,
            LogLevel::Debug,
            "T",
            "main",
            "[#5 1/4] c1",
        ));
        store.push_entry(make_entry(
            100,
            1,
            1,
            LogLevel::Debug,
            "T",
            "main",
            "[#5 2/4] c2",
        ));
        store.push_entry(make_entry(
            100,
            1,
            1,
            LogLevel::Debug,
            "T",
            "main",
            "[#5 4/4] c4",
        ));

        let res = collect_chunked_entries(&store, 2).unwrap();
        assert!(!res.complete);
        assert!(!res.too_large);
        assert_eq!(res.found_indices, vec![1, 2, 4]);
        assert!(res.chunks.is_empty());
    }

    #[test]
    fn test_replant_reused_seq_does_not_bleed() {
        let mut store = new_store();
        store.push_entry(make_entry(
            100,
            1,
            1,
            LogLevel::Debug,
            "T",
            "main",
            "[#1 1/2] old1",
        ));
        store.push_entry(make_entry(
            100,
            1,
            1,
            LogLevel::Debug,
            "T",
            "main",
            "[#1 2/2] old2",
        ));
        // 同进程同线程热重 plant，seq 重新从 1 开始
        store.push_entry(make_entry(
            101,
            1,
            1,
            LogLevel::Debug,
            "T",
            "main",
            "[#1 1/2] new1",
        ));
        store.push_entry(make_entry(
            101,
            1,
            1,
            LogLevel::Debug,
            "T",
            "main",
            "[#1 2/2] new2",
        ));

        let old_res = collect_chunked_entries(&store, 1).unwrap();
        assert_eq!(old_res.chunks, vec!["old1", "old2"]);
        let new_res = collect_chunked_entries(&store, 4).unwrap();
        assert_eq!(new_res.chunks, vec!["new1", "new2"]);
    }

    #[test]
    fn test_time_gap_and_clock_rollback() {
        let mut store = new_store();
        // 允许 1s NTP 时钟微幅回拨
        store.push_entry(make_entry(
            100,
            1,
            1,
            LogLevel::Debug,
            "T",
            "main",
            "[#2 1/2] a",
        ));
        store.push_entry(make_entry(
            99,
            1,
            1,
            LogLevel::Debug,
            "T",
            "main",
            "[#2 2/2] b",
        ));
        let ok = collect_chunked_entries(&store, 1).unwrap();
        assert!(ok.complete);
        assert_eq!(ok.chunks, vec!["a", "b"]);

        // 相邻片间隔 > 5s 必须截断
        store.push_entry(make_entry(
            200,
            1,
            1,
            LogLevel::Debug,
            "T",
            "main",
            "[#3 1/2] x",
        ));
        store.push_entry(make_entry(
            206,
            1,
            1,
            LogLevel::Debug,
            "T",
            "main",
            "[#3 2/2] y",
        ));
        let split = collect_chunked_entries(&store, 3).unwrap();
        assert!(!split.complete);
        assert_eq!(split.found_indices, vec![1]);
        assert!(split.chunks.is_empty());
    }

    #[test]
    fn test_too_large_triggers_flag_and_clears_chunks() {
        let mut store = new_store();
        let big = "a".repeat(1_100_000);
        store.push_entry(make_entry(
            100,
            1,
            1,
            LogLevel::Debug,
            "Big",
            "main",
            &format!("[#9 1/2] {big}"),
        ));
        store.push_entry(make_entry(
            100,
            1,
            1,
            LogLevel::Debug,
            "Big",
            "main",
            &format!("[#9 2/2] {big}"),
        ));

        let res = collect_chunked_entries(&store, 1).unwrap();
        assert!(res.too_large);
        assert!(!res.complete);
        assert!(res.chunks.is_empty());
    }

    #[test]
    fn test_evicted_entry_returns_error() {
        let store = new_store();
        let err = collect_chunked_entries(&store, 999).unwrap_err();
        assert!(err.contains("ENTRY_EVICTED"));
    }
}
