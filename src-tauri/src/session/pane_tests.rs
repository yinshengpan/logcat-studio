use super::*;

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

type Snapshot = Vec<(u64, usize, Option<String>)>;

fn snapshot(cache: &PaneCache) -> Snapshot {
    cache
        .display_slots
        .iter()
        .map(|s| (s.entry_id, s.folded_count, s.folded_label.clone()))
        .collect()
}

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

/// The incremental update path (append + front eviction) must always produce exactly what a
/// from-scratch rebuild over the same store produces.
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
            // Capacity of ~40 entries => the ring evicts from the front during the run.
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
                assert_eq!(snapshot(&incremental), snapshot(&fresh), "slots differ: {ctx}");
                assert_eq!(inc.filtered_count, full.filtered_count, "{ctx}");
                assert_eq!(inc.error_count, full.error_count, "{ctx}");
                assert_eq!(inc.warn_count, full.warn_count, "{ctx}");
                assert_eq!(inc.first_entry_id, full.first_entry_id, "{ctx}");
                assert_eq!(inc.stacktrace_indices, full.stacktrace_indices, "{ctx}");
                let ids = |r: &QueryEvalResult| r.tail_entries.iter().map(|e| e.entry.id).collect::<Vec<_>>();
                assert_eq!(ids(&inc), ids(&full), "tail differs: {ctx}");
            }
            assert!(store.entries.len() < 250, "ring buffer should have evicted entries");
        }
    }
}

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
    anr.message = "ANR in com.demo (com.demo/.MainActivity)\nPID: 100\nReason: Input dispatching timed out".into();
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
