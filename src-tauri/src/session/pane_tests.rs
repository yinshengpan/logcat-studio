//! 窗格查询求值、增量缓存与崩溃汇总逻辑的单元测试模块。

use super::*;

/// 构造一条按索引轮换日志级别和 Tag 的测试用 `LogEntry`。
fn entry(i: usize) -> LogEntry {
    let level = match i % 5 {
        0 => LogLevel::Error,
        1 => LogLevel::Warn,
        2 => LogLevel::Info,
        3 => LogLevel::Debug,
        _ => LogLevel::Verbose,
    };
    let tag = ["Net", "Db", "Ui"][i % 3];
    LogEntry {
        id: 0,
        entry_type: EntryType::Log,
        timestamp_sec: 1_700_000_000 + i as i64,
        timestamp_nanos: 0,
        pid: 100,
        tid: 100,
        uid: None,
        level,
        tag: tag.to_string(),
        package_name: "com.demo".to_string(),
        process_name: "com.demo".to_string(),
        message: format!("message-{i:05}"),
        is_crash: false,
        is_stacktrace: false,
        line_count: 1,
        buffer: String::new(),
    }
}

/// 展示槽位的关键字段快照类型：`(entry_id, folded_count, folded_label)`。
type Snapshot = Vec<(u64, usize, Option<String>)>;

/// 提取 `PaneCache::display_slots` 的简化快照，用于与全量重建结果做精确对比。
fn snapshot(cache: &PaneCache) -> Snapshot {
    cache
        .display_slots
        .iter()
        .map(|s| (s.entry_id, s.folded_count, s.folded_label.clone()))
        .collect()
}

/// 使用固定时间戳和空别名字典触发一次 `evaluate_pane` 求值，简化测试调用。
fn eval(
    cache: &mut PaneCache,
    store: &StreamStore,
    query: &str,
    folds: &Option<Vec<FoldRuleInput>>,
) -> QueryEvalResult {
    evaluate_pane(
        cache,
        store,
        &PackageAliasMap::new(),
        0,
        1_700_001_000,
        "stream".to_string(),
        query.to_string(),
        false,
        0,
        None,
        folds.clone(),
        None,
    )
}

/// 测试意图：验证增量更新路径（尾部追加 + 头部淘汰）在多种查询、批量步长及折叠规则下，
/// 产出的展示槽位与统计结果必须与全新缓存全量重建的结果完全一致。
#[test]
fn incremental_display_slots_match_full_rebuild() {
    let fold_net = Some(vec![FoldRuleInput {
        id: "f1".into(),
        kind: "tag".into(),
        pattern: "Net".into(),
        enabled: true,
    }]);
    let cases: Vec<(&str, Option<Vec<FoldRuleInput>>)> = vec![
        ("", None),
        ("level:warn", None),
        ("tag:Net", None),
        ("-tag:Db message:message", None),
        ("level:info", fold_net),
    ];
    let entry_bytes = entry(0).approx_bytes();

    for (query, folds) in &cases {
        for batch in [1usize, 7, 33] {
            // 缓冲区容量设为约 40 条日志，确保在写入 250 条的过程中持续触发环形缓冲区头部淘汰
            let mut store = StreamStore::new("t".into(), false, entry_bytes * 40);
            let mut incremental = PaneCache::default();
            for i in 0..250 {
                store.push_entry(entry(i));
                if i % batch != 0 {
                    continue;
                }
                let inc = eval(&mut incremental, &store, query, folds);
                let mut fresh = PaneCache::default();
                let full = eval(&mut fresh, &store, query, folds);

                let ctx = format!("query={query:?} batch={batch} step={i}");
                assert_eq!(
                    snapshot(&incremental),
                    snapshot(&fresh),
                    "slots differ: {ctx}"
                );
                assert_eq!(inc.filtered_count, full.filtered_count, "{ctx}");
                assert_eq!(inc.error_count, full.error_count, "{ctx}");
                assert_eq!(inc.warn_count, full.warn_count, "{ctx}");
                assert_eq!(inc.first_entry_id, full.first_entry_id, "{ctx}");
                let ids = |r: &QueryEvalResult| {
                    r.tail_entries
                        .iter()
                        .map(|e| e.entry.id)
                        .collect::<Vec<_>>()
                };
                assert_eq!(ids(&inc), ids(&full), "tail differs: {ctx}");
            }
            assert!(
                store.entries.len() < 250,
                "ring buffer should have evicted entries"
            );
        }
    }
}

/// 测试意图：验证环形缓冲区发生头部淘汰后，`evaluate_pane` 能正确上报 `front_evicted` 数量，
/// 并清除缓存中已过期失效的旧槽位。
#[test]
fn eviction_reports_front_evicted_and_drops_stale_slots() {
    let entry_bytes = entry(0).approx_bytes();
    let mut store = StreamStore::new("t".into(), false, entry_bytes * 10);
    let mut cache = PaneCache::default();
    for i in 0..10 {
        store.push_entry(entry(i));
    }
    let first = eval(&mut cache, &store, "", &None);
    assert_eq!(first.filtered_count, store.entries.len());

    for i in 10..15 {
        store.push_entry(entry(i));
    }
    let second = eval(&mut cache, &store, "", &None);
    assert!(second.front_evicted > 0);
    let front_id = store.entries.front().unwrap().id;
    assert!(cache.display_slots.iter().all(|s| s.entry_id >= front_id));
    assert_eq!(second.filtered_count, store.entries.len());
}

/// 测试意图：验证 `is_process_death_hint` 能准确识别 `ActivityManager` 的进程死亡/强杀日志，
/// 且不会误判进程启动日志或其他 Tag 的日志。
#[test]
fn process_death_hint_detects_activity_manager_lines() {
    let mut e = entry(0);
    e.tag = "ActivityManager".into();
    e.message = "Process com.demo (pid 123) has died: fg  TOP".into();
    assert!(is_process_death_hint(&e));
    e.message = "Killing 123:com.demo/u0a1 (adj 0): crash".into();
    assert!(is_process_death_hint(&e));
    e.message = "Start proc 123:com.demo/u0a1".into();
    assert!(!is_process_death_hint(&e));
    e.tag = "Other".into();
    e.message = "has died".into();
    assert!(!is_process_death_hint(&e));
}

/// 测试意图：验证 `StreamStatusEvent` 序列化为 JSON 时字段名符合 camelCase 约定且 `None` 消息序列化为 `null`。
#[test]
fn stream_status_event_serializes_camel_case() {
    let ev = stream_status_event("dev-1", "reconnecting", Some("boom".into()), 3);
    let v = serde_json::to_value(&ev).unwrap();
    assert_eq!(v["streamKey"], "dev-1");
    assert_eq!(v["state"], "reconnecting");
    assert_eq!(v["message"], "boom");
    assert_eq!(v["attempt"], 3);

    let none = serde_json::to_value(stream_status_event("k", "streaming", None, 0)).unwrap();
    assert!(none["message"].is_null());
}

/// 测试意图：验证设备断线重连退避延迟按指数增长并在 10 秒处封顶。
#[test]
fn reconnect_delay_backs_off_and_caps() {
    let ms = |a| reconnect_delay(a).as_millis() as u64;
    assert_eq!(ms(1), 1200);
    assert_eq!(ms(2), 2400);
    assert_eq!(ms(3), 4800);
    assert_eq!(ms(4), 9600);
    assert_eq!(ms(5), 10_000);
    assert_eq!(ms(50), 10_000);
    assert!(ms(0) <= ms(1));
}

/// 测试意图：验证硬错误（未授权/无权限/多设备/启动失败）不会被静默重连吞掉，瞬态断连允许静默重连。
#[test]
fn android_hard_stream_error_detection() {
    assert!(!is_hard_android_stream_error(None));
    assert!(!is_hard_android_stream_error(Some("device offline")));
    assert!(!is_hard_android_stream_error(Some("closed")));
    assert!(is_hard_android_stream_error(Some("device unauthorized.")));
    assert!(is_hard_android_stream_error(Some(
        "insufficient permissions / no permissions"
    )));
    assert!(is_hard_android_stream_error(Some(
        "more than one device/emulator"
    )));
    assert!(is_hard_android_stream_error(Some(
        "Failed to start adb: not found"
    )));
}

/// 测试意图：验证崩溃分类、单行摘要提取及 `collect_pane_crashes` 对 Java 崩溃、ANR 和 Native 崩溃的处理结果。
#[test]
fn crash_summary_classifies_summarizes_and_collects() {
    let mut store = StreamStore::new("t".into(), false, 1024 * 1024);

    let mut java = entry(0);
    java.level = LogLevel::Error;
    java.tag = "AndroidRuntime".into();
    java.message = "FATAL EXCEPTION: main\nProcess: com.demo, PID: 100\njava.lang.NullPointerException: boom\n\tat com.demo.Main.run(Main.kt:12)".into();
    java.is_crash = true;
    java.is_stacktrace = true;
    store.push_entry(java);

    store.push_entry(entry(1));

    let mut anr = entry(2);
    anr.level = LogLevel::Error;
    anr.tag = "ActivityManager".into();
    anr.message =
        "ANR in com.demo (com.demo/.MainActivity)\nPID: 100\nReason: Input dispatching timed out"
            .into();
    anr.is_crash = true;
    anr.is_stacktrace = true;
    store.push_entry(anr);

    let mut native = entry(3);
    native.level = LogLevel::Assert;
    native.tag = "DEBUG".into();
    native.message = "*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***\nFatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR)".into();
    native.is_crash = true;
    native.is_stacktrace = true;
    store.push_entry(native);

    let mut cache = PaneCache::default();
    let res = eval(&mut cache, &store, "", &None);
    assert_eq!(res.crash_count, 3);

    let items = collect_pane_crashes(&cache, &store);
    assert_eq!(items.len(), 3);
    assert_eq!(items[0].kind, "java_crash");
    assert_eq!(items[0].filtered_index, 0);
    assert_eq!(items[0].summary, "java.lang.NullPointerException: boom");

    assert_eq!(items[1].kind, "anr");
    assert_eq!(items[1].filtered_index, 2);
    assert!(items[1].summary.starts_with("ANR in com.demo"));

    assert_eq!(items[2].kind, "native_crash");
    assert_eq!(items[2].filtered_index, 3);
    assert!(items[2].summary.starts_with("Fatal signal 11"));
}

/// 测试意图：验证折叠分组支持展开（生成 1 条合成标题行 + N 条原始日志行）并支持再次收起。
#[test]
fn expand_and_collapse_fold_group_slots() {
    let mut store = StreamStore::new("t".into(), false, 1024 * 1024);
    for i in 0..3 {
        let mut e = entry(i);
        e.tag = "Net".into();
        store.push_entry(e);
    }
    let fold_net = Some(vec![FoldRuleInput {
        id: "f1".into(),
        kind: "tag".into(),
        pattern: "Net".into(),
        enabled: true,
    }]);
    let mut cache = PaneCache::default();

    // 默认折叠为 1 个槽位
    let collapsed = evaluate_pane(
        &mut cache,
        &store,
        &PackageAliasMap::new(),
        0,
        1_700_001_000,
        "stream".to_string(),
        String::new(),
        false,
        0,
        None,
        fold_net.clone(),
        None,
    );
    assert_eq!(collapsed.filtered_count, 1);
    assert_eq!(cache.display_slots.len(), 1);
    assert_eq!(cache.display_slots[0].folded_count, 3);
    assert!(!cache.display_slots[0].folded_expanded);
    let first_id = cache.display_slots[0].entry_id;

    // 展开后应为 1 个合成标题行 + 3 条原始日志行
    let expanded = evaluate_pane(
        &mut cache,
        &store,
        &PackageAliasMap::new(),
        0,
        1_700_001_000,
        "stream".to_string(),
        String::new(),
        false,
        0,
        None,
        fold_net.clone(),
        Some(vec![first_id]),
    );
    assert_eq!(expanded.filtered_count, 4);
    assert_eq!(cache.display_slots.len(), 4);
    assert_eq!(cache.display_slots[0].folded_count, 3);
    assert!(cache.display_slots[0].folded_label.is_some());
    assert!(cache.display_slots[0].folded_expanded);
    for slot in cache.display_slots.iter().take(4).skip(1) {
        assert!(slot.folded_label.is_none());
        assert!(!slot.folded_expanded);
    }

    // 再次收起后应恢复为 1 个折叠槽位
    let recollapsed = evaluate_pane(
        &mut cache,
        &store,
        &PackageAliasMap::new(),
        0,
        1_700_001_000,
        "stream".to_string(),
        String::new(),
        false,
        0,
        None,
        fold_net,
        None,
    );
    assert_eq!(recollapsed.filtered_count, 1);
    assert_eq!(cache.display_slots[0].folded_count, 3);
    assert!(!cache.display_slots[0].folded_expanded);
}

#[test]
fn compile_fold_rules_deduplicates_matching_entries_and_preserves_regex_case() {
    let rules = vec![
        FoldRuleInput {
            id: "1".into(),
            kind: "tag".into(),
            pattern: " OkHttp ".into(),
            enabled: true,
        },
        FoldRuleInput {
            id: "2".into(),
            kind: "tag".into(),
            pattern: "okhttp".into(),
            enabled: true,
        },
        FoldRuleInput {
            id: "3".into(),
            kind: "message_contains".into(),
            pattern: "Ping".into(),
            enabled: true,
        },
        FoldRuleInput {
            id: "4".into(),
            kind: "message_contains".into(),
            pattern: "PING".into(),
            enabled: true,
        },
        FoldRuleInput {
            id: "5".into(),
            kind: "regex".into(),
            pattern: r"\d+".into(),
            enabled: true,
        },
        FoldRuleInput {
            id: "6".into(),
            kind: "regex".into(),
            pattern: r"\D+".into(),
            enabled: true,
        },
        FoldRuleInput {
            id: "7".into(),
            kind: "regex".into(),
            pattern: r"\d+".into(),
            enabled: true,
        },
    ];
    let compiled = compile_fold_rules(&rules);
    assert_eq!(compiled.len(), 4);
}

#[test]
fn age_filter_rebuilds_when_window_expires_and_timestamp_search_handles_disorder() {
    let mut store = StreamStore::new("s".into(), false, 1024 * 1024);
    let mut e1 = entry(1);
    e1.tag = "T1".into();
    e1.message = "old".into();
    e1.timestamp_sec = 1000;
    let mut e2 = entry(2);
    e2.tag = "T2".into();
    e2.message = "recent".into();
    e2.timestamp_sec = 1050;
    store.push_entry(e1);
    store.push_entry(e2);

    let mut cache = PaneCache::default();
    let r1 = evaluate_pane(
        &mut cache,
        &store,
        &PackageAliasMap::new(),
        0,
        1060,
        "s".into(),
        "age:30s".into(),
        false,
        0,
        None,
        None,
        None,
    );
    assert_eq!(r1.filtered_count, 1);
    // 推进当前时间至 1090s，原 recent 条目也过期，纯正向 `age:` 走前缀淘汰增量路径（front_evicted == 1）
    let r2 = evaluate_pane(
        &mut cache,
        &store,
        &PackageAliasMap::new(),
        0,
        1090,
        "s".into(),
        "age:30s".into(),
        false,
        0,
        None,
        None,
        None,
    );
    assert_eq!(r2.filtered_count, 0);
    assert_eq!(r2.front_evicted, 1);

    // 验证乱序时间戳（如混入旧 crash 缓冲区或 NTP 回拨）仍能精确定位最近邻
    let disordered = [500i128, 600, 100, 520, 700];
    assert_eq!(
        find_closest_slot_index(disordered.len(), 105, |i| disordered[i]),
        2
    );
}

#[test]
fn find_closest_valid_slot_index_skips_zero_timestamp_slots() {
    let with_leading_zero = [0i128, 1_000, 2_000, 3_000];
    assert_eq!(
        find_closest_valid_slot_index(with_leading_zero.len(), 500, |i| with_leading_zero[i]),
        Some(1)
    );
    let with_middle_zero = [1_000i128, 0, 2_000, 0, 3_000];
    assert_eq!(
        find_closest_valid_slot_index(with_middle_zero.len(), 1_900, |i| with_middle_zero[i]),
        Some(2)
    );
    let all_zero = [0i128, 0, -5];
    assert_eq!(
        find_closest_valid_slot_index(all_zero.len(), 1_000, |i| all_zero[i]),
        None
    );

    // 回归：首尾与均匀采样点均有效单调，但未被采样到的二分中点为 0 时仍不得穿透跳过左侧更近的有效行
    let mut unsampled_mid_zero: Vec<i128> = (0..33).map(|i| (i as i128 + 1) * 1_000).collect();
    unsampled_mid_zero[17] = 0; // step=4，采样点为 0,4,8,12,16,20,24,28,32，跳过 17
    assert_eq!(
        find_closest_valid_slot_index(unsampled_mid_zero.len(), 14_900, |i| unsampled_mid_zero[i]),
        Some(14)
    );
}

/// 验证暂停快照在实时环形缓冲发生全量淘汰后仍完整可读、支持重过滤与崩溃汇总，
/// 并在取消暂停时立即释放快照、返回全量失效哨兵以对齐前端缓存。
#[test]
fn pause_snapshot_survives_live_ring_eviction_and_resumes_cleanly() {
    let entry_bytes = entry(0).approx_bytes();
    let mut store = StreamStore::new("dev-1".into(), false, entry_bytes * 10);
    let mut cache = PaneCache::default();

    for i in 0..8 {
        let mut e = entry(i);
        if i == 2 {
            e.level = LogLevel::Assert;
            e.tag = "AndroidRuntime".into();
            e.message = "FATAL EXCEPTION: main\njava.lang.IllegalStateException: boom".into();
            e.is_crash = true;
        }
        store.push_entry(e);
    }

    let live_res = eval(&mut cache, &store, "", &None);
    assert_eq!(live_res.filtered_count, 8);
    assert!(cache.paused_snapshot.is_none());

    // 暂停在 id = 8（冻结前 8 条）
    let paused_res = evaluate_pane(
        &mut cache,
        &store,
        &PackageAliasMap::new(),
        0,
        1_700_001_000,
        "stream".into(),
        String::new(),
        false,
        0,
        Some(8),
        None,
        None,
    );
    assert_eq!(paused_res.filtered_count, 8);
    let snap = cache
        .paused_snapshot
        .clone()
        .expect("snapshot should be captured on pause");
    assert_eq!(snap.entries.len(), 8);

    // 实时流继续写入并彻底淘汰前 8 条日志
    for i in 8..30 {
        store.push_entry(entry(i));
    }
    assert!(store.entries.front().unwrap().id > 8);
    assert!(store.get_by_id(1).is_none());

    // 暂停窗格中所有旧槽位仍可从冻结快照读取，崩溃汇总同样完整
    for slot in &cache.display_slots {
        assert!(snap.get_by_id(slot.entry_id).is_some());
    }
    let crashes = collect_pane_crashes(&cache, &store);
    assert_eq!(crashes.len(), 1);
    assert_eq!(crashes[0].entry_id, 3);

    // 暂停态下修改查询词仍基于冻结快照重过滤，不会丢行或混入新日志
    let refiltered = evaluate_pane(
        &mut cache,
        &store,
        &PackageAliasMap::new(),
        0,
        1_700_001_000,
        "stream".into(),
        "tag:AndroidRuntime".into(),
        false,
        0,
        Some(8),
        None,
        None,
    );
    assert_eq!(refiltered.filtered_count, 1);
    assert_eq!(refiltered.first_entry_id, 3);
    assert_eq!(refiltered.crash_count, 1);

    // 取消暂停后立即释放冻结快照，返回全量失效哨兵通知前端清空切片缓存
    let resumed = evaluate_pane(
        &mut cache,
        &store,
        &PackageAliasMap::new(),
        0,
        1_700_001_000,
        "stream".into(),
        String::new(),
        false,
        0,
        None,
        None,
        None,
    );
    assert!(cache.paused_snapshot.is_none());
    assert_eq!(resumed.front_evicted, u32::MAX as usize);
    assert_eq!(resumed.filtered_count, store.entries.len());
    assert!(resumed.first_entry_id > 8);
}

/// 验证带 `age:` 过滤的窗格暂停很久后再修改查询条件时，仍锚定在快照抓取时刻而非当前墙钟，避免快照被误清零。
#[test]
fn pause_snapshot_anchors_age_filter_to_capture_time() {
    let mut store = StreamStore::new("dev-age".into(), false, 1024 * 1024);
    let mut cache = PaneCache::default();

    for i in 0..3 {
        let mut e = entry(i);
        e.timestamp_sec = 1_700_000_000 + i as i64;
        e.tag = if i == 1 { "Http".into() } else { "Ui".into() };
        store.push_entry(e);
    }

    let paused_at = 1_700_000_010;
    let r1 = evaluate_pane(
        &mut cache,
        &store,
        &PackageAliasMap::new(),
        0,
        paused_at,
        "stream".into(),
        "age:30s".into(),
        false,
        0,
        Some(3),
        None,
        None,
    );
    assert_eq!(r1.filtered_count, 3);
    assert_eq!(
        cache.paused_snapshot.as_ref().unwrap().captured_at_sec,
        paused_at
    );

    // 墙钟推进 990 秒（远超 30s），仍在暂停态修改筛选条件，必须保留匹配快照条目
    let r2 = evaluate_pane(
        &mut cache,
        &store,
        &PackageAliasMap::new(),
        0,
        paused_at + 990,
        "stream".into(),
        "age:30s tag:Http".into(),
        false,
        0,
        Some(3),
        None,
        None,
    );
    assert_eq!(r2.filtered_count, 1);
    assert_eq!(r2.first_entry_id, 2);
}

/// 验证启用折叠规则且持续头部淘汰（稳态满缓冲）时，增量路径结果与全量重建逐项一致。
#[test]
fn incremental_folded_eviction_matches_full_rebuild() {
    let mut store = StreamStore::new("dev-fold-evict".into(), false, 1024 * 1024);
    let mut inc_cache = PaneCache::default();
    let rules = vec![FoldRuleInput {
        id: "r1".into(),
        kind: "tag".into(),
        pattern: "Noise".into(),
        enabled: true,
    }];

    let mk = |tag: &str, level: LogLevel, msg: &str| LogEntry {
        id: 0,
        entry_type: EntryType::Log,
        timestamp_sec: 1_700_000_000,
        timestamp_nanos: 0,
        pid: 1,
        tid: 1,
        uid: None,
        level,
        tag: tag.into(),
        package_name: "com.demo".into(),
        process_name: "com.demo".into(),
        message: msg.into(),
        is_crash: false,
        is_stacktrace: false,
        line_count: 1,
        buffer: "main".into(),
    };

    for _ in 0..4 {
        store.push_entry(mk("Noise", LogLevel::Warn, "n"));
    }
    store.push_entry(mk("App", LogLevel::Error, "e1"));
    store.push_entry(mk("App", LogLevel::Warn, "w1"));

    let aliases = PackageAliasMap::new();
    let _ = evaluate_pane(
        &mut inc_cache,
        &store,
        &aliases,
        0,
        1_700_000_010,
        "s".into(),
        "".into(),
        false,
        0,
        None,
        Some(rules.clone()),
        None,
    );

    // 模拟头部淘汰 2 条 Noise（部分淘汰首折叠组）并在尾部追加 1 条 Error 与 2 条 Noise
    for _ in 0..2 {
        let popped = store.entries.pop_front().unwrap();
        store.total_bytes = store.total_bytes.saturating_sub(popped.approx_bytes());
    }
    store.push_entry(mk("App", LogLevel::Error, "e2"));
    store.push_entry(mk("Noise", LogLevel::Info, "n2"));
    store.push_entry(mk("Noise", LogLevel::Info, "n3"));

    let r_inc = evaluate_pane(
        &mut inc_cache,
        &store,
        &aliases,
        0,
        1_700_000_010,
        "s".into(),
        "".into(),
        false,
        0,
        None,
        Some(rules.clone()),
        None,
    );

    let mut fresh_cache = PaneCache::default();
    let r_full = evaluate_pane(
        &mut fresh_cache,
        &store,
        &aliases,
        0,
        1_700_000_010,
        "s".into(),
        "".into(),
        false,
        0,
        None,
        Some(rules),
        None,
    );

    assert_eq!(r_inc.filtered_count, r_full.filtered_count);
    assert_eq!(r_inc.error_count, r_full.error_count);
    assert_eq!(r_inc.warn_count, r_full.warn_count);
    assert_eq!(r_inc.first_entry_id, r_full.first_entry_id);
    assert_eq!(
        inc_cache.display_slots.len(),
        fresh_cache.display_slots.len()
    );
    for (a, b) in inc_cache
        .display_slots
        .iter()
        .zip(fresh_cache.display_slots.iter())
    {
        assert_eq!(a.entry_id, b.entry_id);
        assert_eq!(a.folded_count, b.folded_count);
        assert_eq!(a.folded_label, b.folded_label);
        assert_eq!(a.level_flags, b.level_flags);
    }
}

/// 回归测试（R1）：当后台写入短暂持有 `StreamStore` 锁时，孤儿流回收应等待短超时后可靠清理，
/// 且绝不误杀 `offline://` 离线流或仍被窗格引用的实时流。
#[tokio::test]
async fn test_prune_orphan_live_streams_waits_brief_lock_and_keeps_offline() {
    let state = AppState::new();
    let live_orphan = Arc::new(Mutex::new(StreamStore::new(
        "dev1".into(),
        false,
        1024 * 1024,
    )));
    let live_active = Arc::new(Mutex::new(StreamStore::new(
        "dev2".into(),
        false,
        1024 * 1024,
    )));
    let offline_store = Arc::new(Mutex::new(StreamStore::new(
        "offline://1".into(),
        true,
        1024 * 1024,
    )));
    {
        let mut s = live_orphan.lock().await;
        s.created_at = std::time::Instant::now() - Duration::from_secs(12);
    }
    {
        let mut s = live_active.lock().await;
        s.created_at = std::time::Instant::now() - Duration::from_secs(12);
    }
    {
        let mut streams = state.log_streams.streams.lock().await;
        streams.insert("live:dev1:main".into(), Arc::clone(&live_orphan));
        streams.insert("live:dev2:main".into(), Arc::clone(&live_active));
        streams.insert("offline://1".into(), Arc::clone(&offline_store));
    }
    let pane_arc = state.get_or_create_pane_cache("p1").await;
    pane_arc.lock().await.stream_key = "live:dev2:main".into();

    // 模拟后台 commit_batch 在回收开始时短暂持锁 15ms 后释放
    let holder = Arc::clone(&live_orphan);
    let hold_guard = holder.lock_owned().await;
    let release_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(15)).await;
        drop(hold_guard);
    });

    prune_orphan_live_streams_with_grace(&state, Duration::from_secs(8)).await;
    release_task.await.unwrap();

    let streams = state.log_streams.streams.lock().await;
    assert!(
        !streams.contains_key("live:dev1:main"),
        "孤儿实时流应被可靠回收"
    );
    assert!(
        streams.contains_key("live:dev2:main"),
        "被窗格引用的实时流应保留"
    );
    assert!(
        streams.contains_key("offline://1"),
        "离线流不应被按孤儿流回收"
    );
}

/// 回归测试（R1）：当窗格切向尚未就绪的目标流时，应清空旧 `stream_key` 与 `paused_snapshot`
/// 以便旧实时流可被回收，且不提前写入未就绪流名导致后续跳过全量重建。
#[tokio::test]
async fn test_detach_pane_cache_on_missing_stream_releases_old_ref() {
    let state = AppState::new();
    let mut store = StreamStore::new("dev1".into(), false, 1024 * 1024);
    store.push_entry(LogEntry {
        id: 0,
        entry_type: EntryType::Log,
        timestamp_sec: 1_700_000_000,
        timestamp_nanos: 0,
        pid: 1,
        tid: 1,
        uid: None,
        level: LogLevel::Info,
        tag: "T".into(),
        package_name: String::new(),
        process_name: String::new(),
        message: "m".into(),
        is_crash: false,
        is_stacktrace: false,
        line_count: 1,
        buffer: "main".into(),
    });
    let snap = Arc::new(store.snapshot_range("live:dev1:main", 0, 10, 1_700_000_001));
    let pane_arc = state.get_or_create_pane_cache("p1").await;
    {
        let mut cache = pane_arc.lock().await;
        cache.stream_key = "live:dev1:main".into();
        cache.paused_snapshot = Some(snap);
        cache.matched_ids.push_back(1);
        cache.last_scanned_id = 1;
    }

    let should_prune = detach_pane_cache_on_missing_stream(&state, "p1", "live:dev2:main").await;
    assert!(should_prune);
    let cache = pane_arc.lock().await;
    assert!(
        cache.stream_key.is_empty(),
        "stream_key 应归为空串以保证后续完整重建"
    );
    assert!(cache.paused_snapshot.is_none(), "旧暂停快照应被释放");
    assert!(cache.matched_ids.is_empty());
    assert_eq!(cache.last_scanned_id, 0);
}

/// 回归测试（R3）：硬清屏须同步重置同一 `stream_key` 下的所有兄弟窗格缓存（含暂停态快照），
/// 而软清屏/离线流清屏仅重置目标窗格且不影响兄弟分屏。
#[tokio::test]
async fn test_reset_caches_after_clear_hard_vs_soft() {
    let state = AppState::new();
    let mut store = StreamStore::new("dev1".into(), false, 1024 * 1024);
    store.push_entry(LogEntry {
        id: 0,
        entry_type: EntryType::Log,
        timestamp_sec: 1_700_000_000,
        timestamp_nanos: 0,
        pid: 1,
        tid: 1,
        uid: None,
        level: LogLevel::Info,
        tag: "T".into(),
        package_name: String::new(),
        process_name: String::new(),
        message: "m".into(),
        is_crash: false,
        is_stacktrace: false,
        line_count: 1,
        buffer: "main".into(),
    });
    let snap = Arc::new(store.snapshot_range("live:dev1:main", 0, 10, 1_700_000_001));

    let p1 = state.get_or_create_pane_cache("p1").await;
    let p2 = state.get_or_create_pane_cache("p2").await;
    let p_other = state.get_or_create_pane_cache("p_other").await;
    for p in [&p1, &p2] {
        let mut c = p.lock().await;
        c.stream_key = "live:dev1:main".into();
        c.paused_snapshot = Some(Arc::clone(&snap));
        c.matched_ids.push_back(1);
        c.min_entry_id = 0;
        c.max_entry_id = Some(1);
    }
    {
        let mut c = p_other.lock().await;
        c.stream_key = "live:dev2:main".into();
        c.matched_ids.push_back(1);
    }

    // 软清屏仅影响 p1，不波及 p2
    reset_caches_after_clear(&state, Some("p1"), "live:dev1:main", 5, false).await;
    assert_eq!(p1.lock().await.min_entry_id, 5);
    assert!(p1.lock().await.matched_ids.is_empty());
    assert_eq!(p2.lock().await.min_entry_id, 0);
    assert_eq!(p2.lock().await.matched_ids.len(), 1);
    assert!(p2.lock().await.paused_snapshot.is_some());

    // 硬清屏同时清空 p1 与暂停态兄弟 p2，且不影响其他流 p_other
    reset_caches_after_clear(&state, Some("p1"), "live:dev1:main", 10, true).await;
    for p in [&p1, &p2] {
        let c = p.lock().await;
        assert_eq!(c.min_entry_id, 10);
        assert!(c.max_entry_id.is_none());
        assert!(c.paused_snapshot.is_none());
        assert!(c.matched_ids.is_empty());
        assert_eq!(c.last_scanned_id, 9);
    }
    assert_eq!(p_other.lock().await.matched_ids.len(), 1);
}

/// 回归测试（R7）：展开首/中/尾折叠组并持续追加同类/异类日志及触发满缓冲头部淘汰（含触及展开组边界），
/// 增量折叠求值结果须与全量重建结果逐槽位、逐统计完全一致。
#[test]
fn test_incremental_fold_with_expanded_groups_matches_full_rebuild() {
    let mut store = StreamStore::new("dev1".into(), false, 1024 * 1024);
    let mut inc_cache = PaneCache::default();
    let rules = vec![FoldRuleInput {
        id: "r1".into(),
        kind: "tag".into(),
        pattern: "Noise".into(),
        enabled: true,
    }];
    let mk = |tag: &str, level: LogLevel, msg: &str| LogEntry {
        id: 0,
        entry_type: EntryType::Log,
        timestamp_sec: 1_700_000_000,
        timestamp_nanos: 0,
        pid: 1,
        tid: 1,
        uid: None,
        level,
        tag: tag.into(),
        package_name: "com.demo".into(),
        process_name: "com.demo".into(),
        message: msg.into(),
        is_crash: false,
        is_stacktrace: false,
        line_count: 1,
        buffer: "main".into(),
    };

    // 构造 3 个折叠组：首组(1..=2)、中组(4..=5)、尾组(7..=8)，全部展开
    store.push_entry(mk("Noise", LogLevel::Warn, "n1"));
    store.push_entry(mk("Noise", LogLevel::Info, "n2"));
    store.push_entry(mk("App", LogLevel::Error, "e1"));
    store.push_entry(mk("Noise", LogLevel::Warn, "n3"));
    store.push_entry(mk("Noise", LogLevel::Info, "n4"));
    store.push_entry(mk("App", LogLevel::Info, "a2"));
    store.push_entry(mk("Noise", LogLevel::Error, "n5"));
    store.push_entry(mk("Noise", LogLevel::Warn, "n6"));

    let expanded = vec![1u64, 4u64, 7u64];
    let aliases = PackageAliasMap::new();
    let assert_matches_full = |inc: &mut PaneCache, st: &StreamStore| {
        let r_inc = evaluate_pane(
            inc,
            st,
            &aliases,
            0,
            1_700_000_010,
            "s".into(),
            "".into(),
            false,
            0,
            None,
            Some(rules.clone()),
            Some(expanded.clone()),
        );
        let mut fresh = PaneCache::default();
        let r_full = evaluate_pane(
            &mut fresh,
            st,
            &aliases,
            0,
            1_700_000_010,
            "s".into(),
            "".into(),
            false,
            0,
            None,
            Some(rules.clone()),
            Some(expanded.clone()),
        );
        assert_eq!(r_inc.filtered_count, r_full.filtered_count);
        assert_eq!(r_inc.error_count, r_full.error_count);
        assert_eq!(r_inc.warn_count, r_full.warn_count);
        assert_eq!(r_inc.crash_count, r_full.crash_count);
        assert_eq!(inc.display_slots.len(), fresh.display_slots.len());
        for (a, b) in inc.display_slots.iter().zip(fresh.display_slots.iter()) {
            assert_eq!(a.entry_id, b.entry_id);
            assert_eq!(a.folded_count, b.folded_count);
            assert_eq!(a.folded_label, b.folded_label);
            assert_eq!(a.folded_expanded, b.folded_expanded);
            assert_eq!(a.level_flags, b.level_flags);
        }
        r_inc
    };

    // 首次全量求值
    assert_matches_full(&mut inc_cache, &store);

    // 阶段 1：向末尾已展开折叠组持续追加同类日志 + 异类日志 + 新收起组
    store.push_entry(mk("Noise", LogLevel::Error, "n7"));
    store.push_entry(mk("Noise", LogLevel::Warn, "n8"));
    assert_matches_full(&mut inc_cache, &store);

    store.push_entry(mk("App", LogLevel::Error, "e2"));
    store.push_entry(mk("Noise", LogLevel::Info, "n9"));
    store.push_entry(mk("Noise", LogLevel::Info, "n10"));
    assert_matches_full(&mut inc_cache, &store);

    // 阶段 2：头部淘汰触及首展开折叠组（id 1 被淘汰），验证安全回退全量重建且返回全量失效哨兵
    let popped = store.entries.pop_front().unwrap();
    store.total_bytes = store.total_bytes.saturating_sub(popped.approx_bytes());
    let res = assert_matches_full(&mut inc_cache, &store);
    assert_eq!(res.front_evicted, u32::MAX as usize);
}

/// 回归测试：孤儿实时流回收在面对同键 ABA 替换或存在在途 `begin_stream_bind` 守卫时不得误杀新流。
#[tokio::test]
async fn test_prune_orphan_streams_protects_aba_and_inflight_bind() {
    let state = AppState::new();
    let key = "live:dev-aba:main".to_string();
    let store_s1 = Arc::new(Mutex::new(StreamStore::new(
        "dev-aba".into(),
        false,
        1024 * 1024,
    )));
    state
        .log_streams
        .streams
        .lock()
        .await
        .insert(key.clone(), Arc::clone(&store_s1));

    // 1) 存在在途绑定守卫时，即便 pane_caches 尚未写入 stream_key，也不得回收该流
    {
        let _guard = state.begin_stream_bind(&key);
        tools::prune_orphan_live_streams_with_grace(&state, Duration::ZERO).await;
        assert!(
            state.log_streams.streams.lock().await.contains_key(&key),
            "in-flight binding must protect stream from premature pruning"
        );
    }

    // 2) 释放守卫且无窗格引用时，应正常回收 S1
    tools::prune_orphan_live_streams_with_grace(&state, Duration::ZERO).await;
    assert!(!state.log_streams.streams.lock().await.contains_key(&key));

    // 3) 模拟 ABA：将同键换为 S2 并绑定到窗格，验证回收不会误杀 S2
    let store_s2 = Arc::new(Mutex::new(StreamStore::new(
        "dev-aba".into(),
        false,
        1024 * 1024,
    )));
    state
        .log_streams
        .streams
        .lock()
        .await
        .insert(key.clone(), Arc::clone(&store_s2));
    let pane = state.get_or_create_pane_cache("p-aba").await;
    pane.lock().await.stream_key = key.clone();
    tools::prune_orphan_live_streams_with_grace(&state, Duration::ZERO).await;
    let remaining = state.log_streams.streams.lock().await.get(&key).cloned();
    assert!(remaining.is_some_and(|cur| Arc::ptr_eq(&cur, &store_s2)));
}

/// 回归测试：`from:HH:MM:SS` / `to:HH:MM:SS` 查询在流中出现次日日志导致本地锚定日期变化时，
/// 必须触发全量重建并与冷启动全量结果完全一致。
#[test]
fn test_time_of_day_anchor_date_change_triggers_rebuild() {
    let aliases = PackageAliasMap::new();
    let mut store = StreamStore::new("dev-tod".into(), false, 10 * 1024 * 1024);
    let mk_at = |ts: i64, msg: &str| LogEntry {
        id: 0,
        entry_type: EntryType::Log,
        timestamp_sec: ts,
        timestamp_nanos: 0,
        pid: 1,
        tid: 1,
        uid: None,
        level: LogLevel::Info,
        tag: "Clock".into(),
        package_name: "com.demo".into(),
        process_name: "com.demo".into(),
        message: msg.into(),
        is_crash: false,
        is_stacktrace: false,
        line_count: 1,
        buffer: "main".into(),
    };
    // 构造本地时间 Day 1 12:00:00 与 Day 2 12:00:00（严格跨 1 天）
    let day1 = chrono::NaiveDate::from_ymd_opt(2026, 6, 1)
        .unwrap()
        .and_hms_opt(12, 0, 0)
        .unwrap();
    let day2 = chrono::NaiveDate::from_ymd_opt(2026, 6, 2)
        .unwrap()
        .and_hms_opt(12, 0, 0)
        .unwrap();
    let ts1 = day1
        .and_local_timezone(chrono::Local)
        .earliest()
        .unwrap()
        .timestamp();
    let ts2 = day2
        .and_local_timezone(chrono::Local)
        .earliest()
        .unwrap()
        .timestamp();

    store.push_entry(mk_at(ts1, "day1 noon"));
    let mut inc_cache = PaneCache::default();
    let r1 = evaluate_pane(
        &mut inc_cache,
        &store,
        &aliases,
        1,
        ts1 + 10,
        "s-tod".into(),
        "from:11:00:00".into(),
        false,
        0,
        None,
        None,
        None,
    );
    assert_eq!(r1.filtered_count, 1);

    // 追加 Day 2 12:00:00 日志，锚定日期变为 Day 2，Day 1 条目应不再命中 `from:11:00:00`
    store.push_entry(mk_at(ts2, "day2 noon"));
    let r2 = evaluate_pane(
        &mut inc_cache,
        &store,
        &aliases,
        1,
        ts2 + 10,
        "s-tod".into(),
        "from:11:00:00".into(),
        false,
        0,
        None,
        None,
        None,
    );
    let mut fresh = PaneCache::default();
    let r_fresh = evaluate_pane(
        &mut fresh,
        &store,
        &aliases,
        1,
        ts2 + 10,
        "s-tod".into(),
        "from:11:00:00".into(),
        false,
        0,
        None,
        None,
        None,
    );
    assert_eq!(r2.filtered_count, r_fresh.filtered_count);
    assert_eq!(r2.filtered_count, 1);
    assert_eq!(r2.front_evicted, u32::MAX as usize);
}

/// 回归测试：
/// 1) 末尾已展开折叠组长度超过 100 行继续追加时，标题行位于 tail 窗口之前，须返回 `u32::MAX` 通知前端刷新标题计数；
/// 2) 进入暂停快照同帧若叠加 `backfill_version` 变化，不得被 `!entered_snapshot` 吞掉，须返回 `u32::MAX`。
#[test]
fn test_expanded_fold_header_before_tail_and_pause_with_backfill_invalidate() {
    let aliases = PackageAliasMap::new();
    let mut store = StreamStore::new("dev-edge".into(), false, 10 * 1024 * 1024);
    let mk = |tag: &str, msg: &str| LogEntry {
        id: 0,
        entry_type: EntryType::Log,
        timestamp_sec: 1_700_000_000,
        timestamp_nanos: 0,
        pid: 1,
        tid: 1,
        uid: None,
        level: LogLevel::Info,
        tag: tag.into(),
        package_name: "com.demo".into(),
        process_name: "com.demo".into(),
        message: msg.into(),
        is_crash: false,
        is_stacktrace: false,
        line_count: 1,
        buffer: "main".into(),
    };
    let rules = vec![FoldRuleInput {
        id: "f-noise".into(),
        kind: "tag".into(),
        pattern: "Noise".into(),
        enabled: true,
    }];

    for i in 0..105 {
        store.push_entry(mk("Noise", &format!("m{i}")));
    }
    let mut cache = PaneCache::default();
    let _ = evaluate_pane(
        &mut cache,
        &store,
        &aliases,
        1,
        1_700_000_010,
        "s-fold".into(),
        "".into(),
        false,
        0,
        None,
        Some(rules.clone()),
        Some(vec![1]),
    );
    // 再追加 1 条 Noise：已展开标题行位于 idx 0（< 107 - 100 = 7），超出 tail_entries 覆盖范围
    store.push_entry(mk("Noise", "m105"));
    let r_tail = evaluate_pane(
        &mut cache,
        &store,
        &aliases,
        1,
        1_700_000_011,
        "s-fold".into(),
        "".into(),
        false,
        0,
        None,
        Some(rules),
        Some(vec![1]),
    );
    assert_eq!(r_tail.front_evicted, u32::MAX as usize);
    assert_eq!(cache.display_slots[0].folded_count, 106);

    // 进入暂停快照的同时叠加 backfill_version 变化（条数与首行 ID 均不变），仍须返回全量失效哨兵
    let mut store2 = StreamStore::new("dev-pause".into(), false, 10 * 1024 * 1024);
    store2.push_entry(mk("App", "a1"));
    store2.push_entry(mk("App", "a2"));
    let mut cache2 = PaneCache::default();
    let _ = evaluate_pane(
        &mut cache2,
        &store2,
        &aliases,
        1,
        1_700_000_010,
        "s-pause".into(),
        "".into(),
        false,
        0,
        None,
        None,
        None,
    );
    store2.backfill_version += 1;
    let r_pause = evaluate_pane(
        &mut cache2,
        &store2,
        &aliases,
        1,
        1_700_000_011,
        "s-pause".into(),
        "".into(),
        false,
        0,
        Some(2),
        None,
        None,
    );
    assert_eq!(r_pause.front_evicted, u32::MAX as usize);
}
