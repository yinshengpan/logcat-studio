//! 窗格增量查询求值、折叠槽位更新与滚动条标记降采样桶子模块。

use super::*;

/// 针对单个窗格执行纯内存的缓存维护与查询求值（与 Tauri 命令解耦以便单元测试）。
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(in crate::session) fn evaluate_pane(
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

    // 对含 `age:` 的查询每秒最多执行一次增量重算；纯前部过期仅走增量裁剪，0 条过期时不置脏避免全量重建
    let mut age_full_invalidate = false;
    if !needs_full_rebuild
        && cache.last_age_eval_sec != eval_now_sec
        && let Some(ref compiled) = cache.compiled
        && compiled.has_age_filter
    {
        cache.last_age_eval_sec = eval_now_sec;
        if compiled.has_negated_age {
            // 否定形式的 `-age:` 会随时间推移让原本不匹配的旧日志重新变成匹配，重置游标并通知前端全量清缓存
            slots_dirty = true;
            cache.matched_ids.clear();
            cache.display_slots.clear();
            cache.last_scanned_id = 0;
            age_full_invalidate = true;
        } else {
            let bound = compiled.bind_time_anchor(time_anchor_date);
            let prev_ids: Vec<u64> = cache.matched_ids.iter().copied().collect();
            cache.matched_ids.retain(|&id| {
                source.get_by_id(id).is_some_and(|e| {
                    bound.matches_with_anchor(e, aliases, eval_now_sec, time_anchor_date)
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
                slots_dirty = true;
                age_full_invalidate = true;
            }
        }
    }

    // 利用连续自增的 entry id 直接计算跳过偏移量，实现 O(1) 定位到未扫描起点
    let new_start = cache.matched_ids.len();
    if let Some(ref compiled) = cache.compiled
        && let Some(front_id) = source.front_id()
    {
        let bound = compiled.bind_time_anchor(time_anchor_date);
        let start_scan_id = cache.last_scanned_id.max(min_entry_id.saturating_sub(1));
        let skip_count = start_scan_id.saturating_add(1).saturating_sub(front_id) as usize;
        source.for_each_from_skip(skip_count, |entry| {
            if let Some(max_id) = max_entry_id
                && entry.id > max_id
            {
                return false;
            }
            if bound.matches_with_anchor(entry, aliases, eval_now_sec, time_anchor_date) {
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
    let mut mutated_fold_header_idx: Option<usize> = None;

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
                        mutated_fold_header_idx =
                            Some(mutated_fold_header_idx.map_or(hdr_idx, |prev| prev.min(hdr_idx)));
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
                        let last_idx = cache.display_slots.len() - 1;
                        mutated_fold_header_idx = Some(
                            mutated_fold_header_idx.map_or(last_idx, |prev| prev.min(last_idx)),
                        );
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
                                    mutated_fold_header_idx = Some(
                                        mutated_fold_header_idx.map_or(idx, |prev| prev.min(idx)),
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
    // 若增量路径修改了位于末尾 100 行随路窗口之前的折叠组标题计数（展开态或收起态），前端无法靠 tail_entries 自动覆盖，须全量失效
    let mutated_header_before_tail = mutated_fold_header_idx
        .is_some_and(|hdr_idx| hdr_idx < cache.display_slots.len().saturating_sub(100));
    let forced_full_invalidate = std::mem::take(&mut cache.pending_full_invalidate);
    let front_evicted = if forced_full_invalidate
        || prep.age_full_invalidate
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
pub(super) fn evaluate_pane_with_source(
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
pub(super) fn build_marker_ticks(
    slots: &VecDeque<DisplaySlot>,
    max_buckets: usize,
) -> Vec<MarkerTick> {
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
