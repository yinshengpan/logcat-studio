use super::*;

pub(super) enum CompiledFoldKind {
    Tag(String),
    Contains(String),
    Regex(regex::Regex),
}

pub(super) struct CompiledFoldRule {
    label: String,
    kind: CompiledFoldKind,
}

pub(super) fn compile_fold_rules(rules: &[FoldRuleInput]) -> Vec<CompiledFoldRule> {
    let mut out = Vec::new();
    for r in rules {
        if !r.enabled || r.pattern.trim().is_empty() {
            continue;
        }
        let pat = r.pattern.trim();
        match r.kind.as_str() {
            "tag" => out.push(CompiledFoldRule {
                label: format!("Tag: {pat}"),
                kind: CompiledFoldKind::Tag(pat.to_ascii_lowercase()),
            }),
            "message_contains" => out.push(CompiledFoldRule {
                label: format!("Contains: {pat}"),
                kind: CompiledFoldKind::Contains(pat.to_ascii_lowercase()),
            }),
            "regex" => {
                if let Ok(re) = RegexBuilder::new(pat).case_insensitive(true).build() {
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

pub(super) fn match_fold_rule<'a>(entry: &LogEntry, compiled: &'a [CompiledFoldRule]) -> Option<&'a str> {
    if entry.entry_type != EntryType::Log {
        return None;
    }
    for r in compiled {
        let hit = match &r.kind {
            CompiledFoldKind::Tag(t) => entry.tag.to_ascii_lowercase() == *t,
            CompiledFoldKind::Contains(c) => entry.message.to_ascii_lowercase().contains(c),
            CompiledFoldKind::Regex(re) => re.is_match(&entry.message) || re.is_match(&entry.tag),
        };
        if hit {
            return Some(r.label.as_str());
        }
    }
    None
}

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
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    let Some(store_arc) = store_opt else {
        return Ok(QueryEvalResult {
            total_buffered: 0,
            filtered_count: 0,
            first_entry_id: 0,
            front_evicted: 0,
            tail_start_index: 0,
            tail_entries: Vec::new(),
            error_count: 0,
            warn_count: 0,
            crash_count: 0,
            buffer_bytes: 0,
            markers: Vec::new(),
            stacktrace_indices: Vec::new(),
            query_error: None,
            query_name: None,
        });
    };

    let aliases = state.aliases.read().await.clone();
    let aliases_ver = *state.aliases_version.read().await;
    let now_sec = now_epoch().0;

    let store = store_arc.lock().await;
    let mut caches = state.pane_caches.lock().await;
    let cache = caches.entry(pane_id).or_default();
    Ok(evaluate_pane(
        cache,
        &store,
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
    ))
}

/// Pure cache maintenance + evaluation for one pane (separated from the Tauri command for testability).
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
    let needs_full_rebuild = cache.stream_key != stream_key
        || cache.query_str != query
        || cache.case_sensitive != case_sensitive
        || cache.min_entry_id != min_entry_id
        || cache.max_entry_id != max_entry_id
        || cache.aliases_version != aliases_ver
        || cache.backfill_version != store.backfill_version;

    if needs_full_rebuild {
        cache.stream_key = stream_key;
        cache.query_str = query.clone();
        cache.case_sensitive = case_sensitive;
        cache.min_entry_id = min_entry_id;
        cache.max_entry_id = max_entry_id;
        cache.aliases_version = aliases_ver;
        cache.backfill_version = store.backfill_version;
        cache.last_age_eval_sec = now_sec;
        cache.matched_ids.clear();
        cache.display_slots.clear();
        cache.error_count = 0;
        cache.warn_count = 0;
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

    // Prune matched_ids evicted from ring buffer (ids are strictly increasing -> binary search)
    let mut front_evicted_raw = 0usize;
    let mut slots_dirty = needs_full_rebuild;
    if let Some(front) = store.entries.front() {
        let front_id = front.id;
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

    // Incremental `age:` maintenance once per second without recompiling query
    if !needs_full_rebuild && cache.last_age_eval_sec != now_sec {
        if let Some(ref compiled) = cache.compiled {
            if compiled.has_age_filter {
                cache.last_age_eval_sec = now_sec;
                slots_dirty = true;
                if compiled.has_negated_age {
                    cache.matched_ids.clear();
                    cache.display_slots.clear();
                    cache.last_scanned_id = 0;
                } else {
                    let before_len = cache.matched_ids.len();
                    cache.matched_ids.retain(|&id| {
                        store
                            .get_by_id(id)
                            .is_some_and(|e| compiled.matches(e, &aliases, now_sec))
                    });
                    front_evicted_raw += before_len.saturating_sub(cache.matched_ids.len());
                }
            }
        }
    }

    // O(1) slice offset into VecDeque instead of scanning from front
    let new_start = cache.matched_ids.len();
    if let Some(ref compiled) = cache.compiled {
        if let Some(front) = store.entries.front() {
            let start_scan_id = cache.last_scanned_id.max(min_entry_id.saturating_sub(1));
            let skip_count = start_scan_id
                .saturating_add(1)
                .saturating_sub(front.id) as usize;
            for entry in store.entries.iter().skip(skip_count) {
                if let Some(max_id) = max_entry_id {
                    if entry.id > max_id {
                        break;
                    }
                }
                if compiled.matches(entry, &aliases, now_sec) {
                    cache.matched_ids.push_back(entry.id);
                }
                cache.last_scanned_id = entry.id;
            }
        }
    }

    // Build display_slots with consecutive FoldRule grouping
    let fold_sig_parts: Vec<(String, String, String, bool)> = fold_rules
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|r| (r.id.clone(), r.kind.clone(), r.pattern.clone(), r.enabled))
        .collect();
    let compiled_folds = fold_rules
        .as_deref()
        .map(compile_fold_rules)
        .unwrap_or_default();
    let expanded_set: HashSet<u64> = expanded_fold_ids
        .unwrap_or_default()
        .into_iter()
        .collect();

    let prev_first_slot_id = cache.display_slots.front().map(|s| s.entry_id);
    let fold_sig = {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        for (id, kind, pattern, enabled) in fold_sig_parts {
            id.hash(&mut hasher);
            kind.hash(&mut hasher);
            pattern.hash(&mut hasher);
            enabled.hash(&mut hasher);
        }
        let mut expanded_sorted: Vec<u64> = expanded_set.iter().copied().collect();
        expanded_sorted.sort_unstable();
        expanded_sorted.hash(&mut hasher);
        hasher.finish()
    };
    let folds_changed = cache.fold_sig != fold_sig;
    cache.fold_sig = fold_sig;
    let mut slots_changed = true;

    if compiled_folds.is_empty() {
        // Without folding, display_slots maps 1:1 to matched_ids -> update incrementally.
        let can_incremental = !slots_dirty
            && !folds_changed
            && cache.display_slots.len() == new_start + front_evicted_raw;
        if can_incremental {
            if front_evicted_raw > 0 {
                cache.display_slots.drain(0..front_evicted_raw);
            }
            slots_changed = front_evicted_raw > 0 || cache.matched_ids.len() > new_start;
            cache.display_slots.reserve(cache.matched_ids.len() - new_start);
            for &eid in cache.matched_ids.range(new_start..) {
                cache.display_slots.push_back(DisplaySlot {
                    entry_id: eid,
                    folded_count: 1,
                    folded_label: None,
                });
            }
        } else {
            cache.display_slots.clear();
            cache.display_slots.reserve(cache.matched_ids.len());
            for &eid in &cache.matched_ids {
                cache.display_slots.push_back(DisplaySlot {
                    entry_id: eid,
                    folded_count: 1,
                    folded_label: None,
                });
            }
        }
    } else {
        cache.display_slots.clear();
        let mut i = 0;
        let len = cache.matched_ids.len();
        while i < len {
            let eid = cache.matched_ids[i];
            let Some(entry) = store.get_by_id(eid) else {
                i += 1;
                continue;
            };
            if let Some(label) = match_fold_rule(entry, &compiled_folds) {
                if expanded_set.contains(&eid) {
                    cache.display_slots.push_back(DisplaySlot {
                        entry_id: eid,
                        folded_count: 1,
                        folded_label: None,
                    });
                    i += 1;
                    continue;
                }
                let mut j = i + 1;
                while j < len {
                    let next_id = cache.matched_ids[j];
                    if expanded_set.contains(&next_id) {
                        break;
                    }
                    if let Some(next_entry) = store.get_by_id(next_id) {
                        if match_fold_rule(next_entry, &compiled_folds) == Some(label) {
                            j += 1;
                            continue;
                        }
                    }
                    break;
                }
                let run_len = j - i;
                cache.display_slots.push_back(DisplaySlot {
                    entry_id: eid,
                    folded_count: run_len,
                    folded_label: Some(label.to_string()),
                });
                i = j;
            } else {
                cache.display_slots.push_back(DisplaySlot {
                    entry_id: eid,
                    folded_count: 1,
                    folded_label: None,
                });
                i += 1;
            }
        }
    }

    let front_evicted = if compiled_folds.is_empty() {
        front_evicted_raw
    } else if prev_first_slot_id != cache.display_slots.front().map(|s| s.entry_id) && front_evicted_raw > 0 {
        // Signal cache shift conservatively on fold rebuild
        usize::MAX
    } else {
        0
    };

    // Build bucket-downsampled scrollbar markers (<= 480 ticks) & stacktrace jump indices.
    // Reuse the previous snapshot when display_slots did not change.
    let total_display = cache.display_slots.len();
    let cached_stats = if slots_changed { None } else { cache.stats.clone() };
    let (markers, stacktrace_indices, err_cnt, warn_cnt, crash_cnt) = if let Some(s) = cached_stats {
        (
            s.markers,
            s.stacktrace_indices,
            s.error_count,
            s.warn_count,
            s.crash_count,
        )
    } else {
    const MAX_MARKER_BUCKETS: usize = 480;
    let mut bucket_levels: Vec<Option<(usize, u8)>> = if total_display > 0 {
        vec![None; total_display.min(MAX_MARKER_BUCKETS)]
    } else {
        Vec::new()
    };
    let mut stacktrace_indices = Vec::new();
    let mut err_cnt = 0usize;
    let mut warn_cnt = 0usize;
    let mut crash_cnt = 0usize;

    for (idx, slot) in cache.display_slots.iter().enumerate() {
        if let Some(entry) = store.get_by_id(slot.entry_id) {
            if entry.entry_type == EntryType::Log && slot.folded_label.is_none() {
                let lvl_u8 = match entry.level {
                    LogLevel::Error | LogLevel::Assert => {
                        err_cnt += 1;
                        Some(entry.level as u8)
                    }
                    LogLevel::Warn => {
                        warn_cnt += 1;
                        Some(entry.level as u8)
                    }
                    _ => None,
                };
                if let Some(lv) = lvl_u8 {
                    let b_len = bucket_levels.len();
                    if b_len > 0 {
                        let b_idx = (idx * b_len) / total_display;
                        match bucket_levels[b_idx] {
                            Some((_, prev_lv)) if prev_lv >= lv => {}
                            _ => bucket_levels[b_idx] = Some((idx, lv)),
                        }
                    }
                }
                if entry.is_stacktrace || entry.is_crash {
                    stacktrace_indices.push(idx);
                }
                if entry.is_crash {
                    crash_cnt += 1;
                }
            }
        }
    }

    let markers: Vec<MarkerTick> = bucket_levels
        .into_iter()
        .flatten()
        .map(|(filtered_index, level)| MarkerTick {
            filtered_index,
            level,
        })
        .collect();

    cache.stats = Some(StatsSnapshot {
        markers: markers.clone(),
        stacktrace_indices: stacktrace_indices.clone(),
        error_count: err_cnt,
        warn_count: warn_cnt,
        crash_count: crash_cnt,
    });
    (markers, stacktrace_indices, err_cnt, warn_cnt, crash_cnt)
    };

    cache.error_count = err_cnt;
    cache.warn_count = warn_cnt;

    let tail_start_index = total_display.saturating_sub(100);
    let tail_entries: Vec<DisplayRow> = cache.display_slots.range(tail_start_index..)
        .filter_map(|slot| {
            store.get_by_id(slot.entry_id).cloned().map(|entry| DisplayRow {
                entry,
                folded_count: slot.folded_count,
                folded_label: slot.folded_label.clone(),
            })
        })
        .collect();

    QueryEvalResult {
        total_buffered: store.entries.len(),
        filtered_count: total_display,
        first_entry_id: cache.display_slots.front().map(|s| s.entry_id).unwrap_or(0),
        front_evicted,
        tail_start_index,
        tail_entries,
        error_count: err_cnt,
        warn_count: warn_cnt,
        crash_count: crash_cnt,
        buffer_bytes: store.total_bytes,
        markers,
        stacktrace_indices,
        query_error: cache.query_error.clone(),
        query_name: cache.compiled.as_ref().and_then(|c| c.name.clone()),
    }
}

#[tauri::command]
pub async fn get_pane_slice(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    offset: usize,
    limit: usize,
) -> Result<Vec<DisplayRow>, String> {
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    let Some(store_arc) = store_opt else {
        return Ok(Vec::new());
    };
    let caches = state.pane_caches.lock().await;
    let Some(cache) = caches.get(&pane_id) else {
        return Ok(Vec::new());
    };
    if offset >= cache.display_slots.len() {
        return Ok(Vec::new());
    }
    let end = (offset + limit).min(cache.display_slots.len());
    let slots = cache.display_slots.range(offset..end);

    let store = store_arc.lock().await;
    let mut out = Vec::with_capacity(slots.len());
    for slot in slots {
        if let Some(e) = store.get_by_id(slot.entry_id) {
            out.push(DisplayRow {
                entry: e.clone(),
                folded_count: slot.folded_count,
                folded_label: slot.folded_label.clone(),
            });
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn find_index_by_timestamp(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    target_sec: i64,
    target_nanos: u32,
) -> Result<Option<usize>, String> {
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    let Some(store_arc) = store_opt else {
        return Ok(None);
    };
    let store = store_arc.lock().await;
    let caches = state.pane_caches.lock().await;
    let Some(cache) = caches.get(&pane_id) else {
        return Ok(None);
    };
    let slots = &cache.display_slots;
    if slots.is_empty() {
        return Ok(None);
    }

    let target = (target_sec as i128) * 1_000_000_000 + (target_nanos as i128);
    let slot_ts = |idx: usize| -> i128 {
        store
            .get_by_id(slots[idx].entry_id)
            .map(|e| (e.timestamp_sec as i128) * 1_000_000_000 + (e.timestamp_nanos as i128))
            .unwrap_or(0)
    };

    let idx = slots.partition_point(|slot| {
        let ts = store
            .get_by_id(slot.entry_id)
            .map(|e| (e.timestamp_sec as i128) * 1_000_000_000 + (e.timestamp_nanos as i128))
            .unwrap_or(0);
        ts < target
    });

    if idx == 0 {
        return Ok(Some(0));
    }
    if idx >= slots.len() {
        return Ok(Some(slots.len() - 1));
    }
    let diff_prev = (target - slot_ts(idx - 1)).abs();
    let diff_curr = (slot_ts(idx) - target).abs();
    Ok(Some(if diff_prev <= diff_curr { idx - 1 } else { idx }))
}

#[tauri::command]
pub async fn get_latest_entry_id(
    state: tauri::State<'_, AppState>,
    stream_key: String,
) -> Result<u64, String> {
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    if let Some(store_arc) = store_opt {
        let store = store_arc.lock().await;
        return Ok(store.next_id.saturating_sub(1));
    }
    Ok(0)
}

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
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    let Some(store_arc) = store_opt else {
        return Ok(Vec::new());
    };
    let ids: Vec<u64> = {
        let caches = state.pane_caches.lock().await;
        caches
            .get(&pane_id)
            .map(|c| c.display_slots.iter().map(|s| s.entry_id).collect())
            .unwrap_or_default()
    };
    let re = if is_regex {
        Some(
            regex::RegexBuilder::new(&pattern)
                .case_insensitive(!case_sensitive)
                .build()
                .map_err(|e| format!("Invalid regex: {e}"))?,
        )
    } else {
        None
    };
    let pat_lower = pattern.to_ascii_lowercase();

    let store = store_arc.lock().await;
    let mut hits = Vec::new();
    for (idx, eid) in ids.iter().enumerate() {
        if let Some(entry) = store.get_by_id(*eid) {
            let matched = if let Some(ref r) = re {
                r.is_match(&entry.message) || r.is_match(&entry.tag) || r.is_match(&entry.package_name)
            } else if case_sensitive {
                entry.message.contains(&pattern)
                    || entry.tag.contains(&pattern)
                    || entry.package_name.contains(&pattern)
            } else {
                entry.message.to_ascii_lowercase().contains(&pat_lower)
                    || entry.tag.to_ascii_lowercase().contains(&pat_lower)
                    || entry.package_name.to_ascii_lowercase().contains(&pat_lower)
            };
            if matched {
                hits.push(idx);
            }
        }
    }
    Ok(hits)
}

#[tauri::command]
pub async fn get_autocomplete_suggestions(
    state: tauri::State<'_, AppState>,
    stream_key: String,
) -> Result<AutocompleteSuggestions, String> {
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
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

pub(super) fn classify_crash_kind(tag: &str, message: &str) -> &'static str {
    if message.contains("ANR in ") {
        "anr"
    } else if message.contains("Fatal signal ")
        || message.contains("*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***")
        || (tag.eq_ignore_ascii_case("DEBUG") && message.contains("Build fingerprint:"))
    {
        "native_crash"
    } else {
        "java_crash"
    }
}

pub(super) fn summarize_crash_message(message: &str) -> String {
    let lines: Vec<&str> = message
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let best = lines
        .iter()
        .find(|l| {
            l.starts_with("ANR in ")
                || l.starts_with("Fatal signal ")
                || l.starts_with("Caused by:")
                || l.starts_with("Reason:")
        })
        .or_else(|| {
            lines.iter().find(|l| {
                !l.starts_with("FATAL EXCEPTION:")
                    && !l.starts_with("Process:")
                    && !l.starts_with("PID:")
                    && !l.starts_with("at ")
                    && !l.starts_with("*** ***")
                    && (l.contains("Exception") || l.contains("Error"))
            })
        })
        .or_else(|| lines.first())
        .copied()
        .unwrap_or("");
    const MAX_CHARS: usize = 160;
    if best.chars().count() > MAX_CHARS {
        let mut s: String = best.chars().take(MAX_CHARS - 1).collect();
        s.push('…');
        s
    } else {
        best.to_string()
    }
}

pub(super) fn collect_pane_crashes(cache: &PaneCache, store: &StreamStore) -> Vec<CrashSummaryItem> {
    let mut out = Vec::new();
    for (idx, slot) in cache.display_slots.iter().enumerate() {
        if slot.folded_label.is_some() {
            continue;
        }
        if let Some(entry) = store.get_by_id(slot.entry_id) {
            if entry.entry_type == EntryType::Log && entry.is_crash {
                out.push(CrashSummaryItem {
                    filtered_index: idx,
                    entry_id: entry.id,
                    kind: classify_crash_kind(&entry.tag, &entry.message).to_string(),
                    timestamp_sec: entry.timestamp_sec,
                    timestamp_nanos: entry.timestamp_nanos,
                    pid: entry.pid,
                    tag: entry.tag.clone(),
                    package_name: entry.package_name.clone(),
                    summary: summarize_crash_message(&entry.message),
                    message: entry.message.clone(),
                });
            }
        }
    }
    out
}

#[tauri::command]
pub async fn get_pane_crashes(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
) -> Result<Vec<CrashSummaryItem>, String> {
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    let Some(store_arc) = store_opt else {
        return Ok(Vec::new());
    };
    let caches = state.pane_caches.lock().await;
    let Some(cache) = caches.get(&pane_id) else {
        return Ok(Vec::new());
    };
    let store = store_arc.lock().await;
    Ok(collect_pane_crashes(cache, &store))
}
