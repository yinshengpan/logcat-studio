//! 窗格崩溃/ANR 合并与摘要优先级单元测试。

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
