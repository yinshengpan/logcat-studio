//! 窗格查询同步、虚拟切片、时间戳定位、页内检索、自动补全、书签索引与崩溃汇总 Tauri 命令子模块。

use super::*;

/// 当窗格切向尚未就绪的目标流时，解除该窗格缓存对旧流的引用并释放旧暂停快照；
/// 返回 `true` 表示旧流为实时流，调用方应在放锁后触发孤儿流回收。
///
/// 注意：将 `cache.stream_key` 清为空串而非写入未就绪的 `target_stream_key`，
/// 确保目标流就绪后下次 `sync_pane_query` 仍满足 `cache.stream_key != stream_key` 并触发完整初始化。
pub(in crate::session) async fn detach_pane_cache_on_missing_stream(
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
        cache.pending_full_invalidate = true;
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
        let has_fold_rules = match fold_rules.as_deref() {
            Some(rules) => !rules.is_empty(),
            None => !cache.compiled_folds.is_empty(),
        };
        let needs_full_eval = cache.stream_key != stream_key
            || cache.query_str != query
            || cache.case_sensitive != case_sensitive
            || cache.min_entry_id != min_entry_id
            || cache.max_entry_id != max_entry_id
            || cache.aliases_version != aliases_ver
            || (!can_reuse_paused && cache.backfill_version != store.backfill_version)
            || cache.compiled.is_none()
            || fold_rules_changed
            || age_reeval_due
            || time_anchor_changed
            || (has_fold_rules && eviction_pending)
            || (!has_fold_rules && cache.display_slots.len() != cache.matched_ids.len());
        let delta_skip = store.entries.front().map_or(0, |f| {
            cache
                .last_scanned_id
                .max(min_entry_id.saturating_sub(1))
                .saturating_add(1)
                .saturating_sub(f.id) as usize
        });
        let delta_has_crash =
            !can_reuse_paused && store.entries.iter().skip(delta_skip).any(|e| e.is_crash);
        let needs_incremental_offload = markers_rebuild_due || eviction_pending || delta_has_crash;
        let likely_heavy_eval =
            scan_len >= HEAVY_SCAN_THRESHOLD && (needs_full_eval || needs_incremental_offload);
        let res = if likely_heavy_eval {
            // 大缓冲重算脱离 `StreamStore` 锁：稳态增量仅克隆 delta/尾 100/按需崩溃条目，避免 30 Hz 百万级 `Arc` 克隆。
            let eval_snap = if can_reuse_paused {
                EvalStoreSnapshot::metadata_only(&store)
            } else if needs_full_eval {
                EvalStoreSnapshot::from_store(&store)
            } else {
                let include_crashes = delta_has_crash
                    || (eviction_pending
                        && cache.stats.as_ref().is_some_and(|s| s.has_crash_in_window));
                EvalStoreSnapshot::from_incremental(&store, cache, min_entry_id, include_crashes)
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

/// 根据目标时间戳（秒 + 纳秒）在当前窗格有序 `display_slots` 中二分查找最接近的行索引与偏差。
///
/// 用于跨分屏时间同步跳转；若目标时间位于两条相邻日志之间，则选取时间差绝对值更小的一侧。
#[tauri::command]
pub async fn find_index_by_timestamp(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    target_sec: i64,
    target_nanos: u32,
) -> Result<Option<TimestampMatchResult>, String> {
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
    let build_match = |index: usize, e: &LogEntry| -> Option<TimestampMatchResult> {
        // 无有效设备时间戳（如系统提示行 timestamp_sec <= 0）不参与跨窗格时间轴偏差计算
        if e.timestamp_sec <= 0 {
            return None;
        }
        let matched_ns = (e.timestamp_sec as i128) * 1_000_000_000 + (e.timestamp_nanos as i128);
        let delta_ms =
            ((matched_ns - target) / 1_000_000).clamp(i64::MIN as i128, i64::MAX as i128) as i64;
        Some(TimestampMatchResult {
            index,
            matched_sec: e.timestamp_sec,
            matched_nanos: e.timestamp_nanos,
            delta_ms,
        })
    };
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
            let res = run_cpu_bound(|| {
                let slot_ts = |i: usize| -> i128 {
                    snap.get_by_id(slot_ids[i])
                        .map(|e| {
                            (e.timestamp_sec as i128) * 1_000_000_000 + (e.timestamp_nanos as i128)
                        })
                        .unwrap_or(0)
                };
                let idx = find_closest_valid_slot_index(slot_ids.len(), target, slot_ts)?;
                snap.get_by_id(slot_ids[idx])
                    .and_then(|e| build_match(idx, e))
            });
            return Ok(res);
        }
        let eval_snap = EvalStoreSnapshot::from_store(&store);
        drop(cache);
        drop(store);
        let res = run_cpu_bound(|| {
            let slot_ts = |i: usize| -> i128 {
                eval_snap
                    .get_by_id(slot_ids[i])
                    .map(|e| {
                        (e.timestamp_sec as i128) * 1_000_000_000 + (e.timestamp_nanos as i128)
                    })
                    .unwrap_or(0)
            };
            let idx = find_closest_valid_slot_index(slot_ids.len(), target, slot_ts)?;
            eval_snap
                .get_by_id(slot_ids[idx])
                .and_then(|e| build_match(idx, e))
        });
        return Ok(res);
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
    let Some(idx) = find_closest_valid_slot_index(slots.len(), target, slot_ts) else {
        return Ok(None);
    };
    Ok(source
        .get_by_id(slots[idx].entry_id)
        .and_then(|e| build_match(idx, e)))
}

/// 在展示槽位中跳过无有效时间戳（`<= 0`，如系统提示行）的槽位并查找最接近 `target` 的索引。
/// 若全部槽位均无有效时间戳则返回 `None`；当首尾与采样点均为有效单调时间戳时复用 O(log N) 二分路径。
pub(in crate::session) fn find_closest_valid_slot_index<F>(
    len: usize,
    target: i128,
    slot_ts: F,
) -> Option<usize>
where
    F: Fn(usize) -> i128,
{
    if len == 0 {
        return None;
    }
    if len == 1 {
        return (slot_ts(0) > 0).then_some(0);
    }
    let first = slot_ts(0);
    let last = slot_ts(len - 1);
    let mut can_binary_search = first > 0 && last > 0 && first <= last;
    if can_binary_search && len > 4 {
        let step = (len - 1).div_ceil(8).max(1);
        let mut prev = first;
        let mut probe = step;
        while probe < len {
            let cur = slot_ts(probe);
            if cur <= 0 || cur < prev {
                can_binary_search = false;
                break;
            }
            prev = cur;
            probe = probe.saturating_add(step);
        }
    }
    if can_binary_search {
        // 内联二分查找：一旦中点或相邻候选遇到未采样的 `<= 0` 无效时间戳，立即回退线性扫描防止误跳左侧有效行
        let mut lo = 0usize;
        let mut hi = len;
        let mut fallback_linear = false;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let mid_ts = slot_ts(mid);
            if mid_ts <= 0 {
                fallback_linear = true;
                break;
            }
            if mid_ts < target {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        if !fallback_linear {
            if lo == 0 {
                return Some(0);
            }
            if lo >= len {
                return Some(len - 1);
            }
            let prev_ts = slot_ts(lo - 1);
            let curr_ts = slot_ts(lo);
            if prev_ts > 0 && curr_ts > 0 {
                let diff_prev = (target - prev_ts).abs();
                let diff_curr = (curr_ts - target).abs();
                return Some(if diff_prev <= diff_curr { lo - 1 } else { lo });
            }
        }
    }
    let mut best: Option<(usize, i128)> = None;
    for i in 0..len {
        let ts = slot_ts(i);
        if ts <= 0 {
            continue;
        }
        let diff = (target - ts).abs();
        if best.is_none_or(|(_, bd)| diff < bd) {
            best = Some((i, diff));
        }
    }
    best.map(|(i, _)| i)
}

/// 在展示槽位中查找最接近目标纳秒时间戳的索引：
/// 正常单调递增场景走 O(log N) 二分查找；若抽样检测到多缓冲区交错或 NTP 时钟回拨导致的乱序，退化为 O(N) 最近邻扫描。
#[cfg(test)]
pub(in crate::session) fn find_closest_slot_index<F>(len: usize, target: i128, slot_ts: F) -> usize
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
    let targets: Vec<u64> = entry_ids
        .into_iter()
        .collect::<HashSet<u64>>()
        .into_iter()
        .collect();
    let Some(cache_arc) = state.get_pane_cache(&pane_id).await else {
        return Ok(Vec::new());
    };
    let cache = cache_arc.lock().await;
    let mut out = Vec::with_capacity(targets.len());
    // `display_slots` 按 `entry_id` 严格非递减有序，使用二分查找将存在已淘汰 ID 时的开销降至 O(K log N)
    for target_id in targets {
        let mut idx = cache
            .display_slots
            .partition_point(|s| s.entry_id < target_id);
        while let Some(slot) = cache.display_slots.get(idx) {
            if slot.entry_id != target_id {
                break;
            }
            if !slot.folded_expanded {
                out.push((target_id, idx));
                break;
            }
            idx += 1;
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
