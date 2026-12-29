//! iOS 日志条目转换与崩溃特征识别模块。
//!
//! 将 `idevice` 的 [`OsTraceLog`] 结构化统一日志及 `syslog_relay` 文本行映射为
//! 本项目通用的 [`LogEntry`]，并补充 iOS/Darwin 常见崩溃与堆栈帧判定规则。

use super::{IosAppIndex, extract_normalized_app_bundle_path};
use crate::models::{EntryType, LogEntry, LogLevel};
use crate::parser::{detect_crash_and_stack, now_epoch};
use idevice::services::os_trace_relay::{LogLevel as OsLogLevel, OsTraceLog};
use regex::Regex;
use std::sync::LazyLock;

/// 单条 iOS 日志正文最大保留字节数（1 MiB），防止畸形巨包引发内存放大。
const MAX_MESSAGE_BYTES: usize = 1024 * 1024;

/// Darwin/iOS 堆栈帧正则，例如：`0   CoreFoundation   0x000000018a123456 __exceptionPreprocess + 164`。
static DARWIN_STACK_FRAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^\s*\d+\s+\S+\s+0x[0-9a-fA-F]+").expect("valid darwin stack regex")
});

/// `syslog_relay` 文本行头解析正则，兼容单字及含空格主机名（如 `iPhone 15 Pro`）：
/// `Dec 28 17:30:01 iPhone 15 Pro MyApp(Foundation)[123] <Notice>: hello`
static SYSLOG_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^([A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})\s+.+?\s+([^\[\(\s]+)(?:\(([^)]*)\))?\[(\d+)\](?:\s+<([A-Za-z]+)>)?:\s?(.*)$",
    )
    .expect("valid syslog line regex")
});

/// 将 `syslog_relay` 行首本地时间（如 `"Dec 28 17:30:01"`）结合当前本地时间解析为 Unix 秒时间戳，
/// 并自动处理跨年边界（12 月日志在 1 月收到时回拨一年，1 月日志在 12 月末收到时进一年）。
pub(crate) fn parse_syslog_local_timestamp(
    ts_str: &str,
    now_local: chrono::DateTime<chrono::Local>,
) -> Option<i64> {
    use chrono::{Datelike, TimeZone};
    let mut parts = ts_str.split_whitespace();
    let mon = match parts.next()? {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let day: u32 = parts.next()?.parse().ok()?;
    let mut hms = parts.next()?.split(':');
    let hour: u32 = hms.next()?.parse().ok()?;
    let min: u32 = hms.next()?.parse().ok()?;
    let sec: u32 = hms.next()?.parse().ok()?;
    if parts.next().is_some() || hms.next().is_some() {
        return None;
    }

    let build_ts = |year: i32| {
        chrono::Local
            .with_ymd_and_hms(year, mon, day, hour, min, sec)
            .earliest()
            .map(|dt| dt.timestamp())
    };
    let year = now_local.year();
    let now_ts = now_local.timestamp();
    // 若当年非法（如 2 月 29 日），回退至相邻闰年尝试或直接返回 None 交给 now_epoch()
    let mut ts = build_ts(year)?;
    if ts - now_ts > 86_400 {
        if let Some(prev) = build_ts(year - 1) {
            ts = prev;
        }
    } else if now_ts - ts > 300 * 86_400
        && let Some(next) = build_ts(year + 1)
    {
        ts = next;
    }
    Some(ts)
}

/// 按 UTF-8 字符边界安全截断过长的日志消息。
fn truncate_utf8(input: String, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input;
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = input[..end].to_string();
    out.push_str("... [truncated]");
    out
}

/// 取 Unix 路径的末尾文件名。
fn path_basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path).trim()
}

/// 若路径形如 `/.../Demo.app/Demo`，提取 `.app` 目录名（如 `Demo`）用于二级 Bundle ID 反查。
fn extract_app_bundle_stem(path: &str) -> Option<&str> {
    path.rsplit('/')
        .find(|seg| seg.ends_with(".app"))
        .and_then(|seg| seg.strip_suffix(".app"))
        .filter(|s| !s.is_empty())
}

/// 按字节安全判定字符串是否以 ASCII `com.apple.`（忽略大小写）开头，避免非 ASCII 字符边界切片 panic。
fn starts_with_com_apple(value: &str) -> bool {
    value
        .as_bytes()
        .get(..10)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"com.apple."))
}

/// 综合复用通用崩溃检测并补充 iOS/Swift/ObjC 崩溃与 Darwin 堆栈帧特征。
pub fn detect_ios_crash_and_stack(tag: &str, level: LogLevel, message: &str) -> (bool, bool) {
    let (base_crash, base_stack) = detect_crash_and_stack(tag, level, message);
    let has_darwin_stack =
        message.contains("Last Exception Backtrace:") || DARWIN_STACK_FRAME_RE.is_match(message);
    let is_swift_fatal = message.contains("Fatal error:")
        || message.contains("Precondition failed:")
        || message.contains("Assertion failed:");
    let is_ios_crash = message.contains("*** Terminating app due to uncaught exception")
        || message.contains("EXC_BAD_ACCESS")
        || message.contains("EXC_CRASH")
        || message.contains("EXC_BREAKPOINT")
        || message.contains("Termination Reason:")
        || message.contains("BUG IN CLIENT OF")
        || ((matches!(level, LogLevel::Error | LogLevel::Assert)
            || tag == "stdout"
            || tag == "stderr")
            && is_swift_fatal);
    let is_crash = base_crash || is_ios_crash;
    (is_crash, base_stack || has_darwin_stack || is_crash)
}

/// 优先按规范化 `.app` 容器路径精确匹配 Bundle ID，未命中时再回退可执行文件名与 `.app` 目录名。
pub(crate) fn lookup_bundle_id(
    app_index: &IosAppIndex,
    process_name: &str,
    filename: &str,
) -> String {
    if !filename.is_empty()
        && let Some(norm_bundle) = extract_normalized_app_bundle_path(filename)
        && let Some(bundle) = app_index.path_to_bundle.get(&norm_bundle)
    {
        return bundle.clone();
    }
    if !process_name.is_empty()
        && let Some(bundle) = app_index.exec_to_bundle.get(process_name)
    {
        return bundle.clone();
    }
    if let Some(stem) = extract_app_bundle_stem(filename)
        && let Some(bundle) = app_index.exec_to_bundle.get(stem)
    {
        return bundle.clone();
    }
    String::new()
}

/// 常见 Apple 系统框架/底层动态库裸名（当 `os_trace_relay` 仅给出框架短名或 Cryptex 路径且无 `subsystem` 时识别）。
const APPLE_SYSTEM_IMAGES: &[&str] = &[
    "Security",
    "CoreFoundation",
    "CFNetwork",
    "Network",
    "UIKitCore",
    "Foundation",
    "QuartzCore",
    "CoreGraphics",
    "Metal",
    "CoreData",
    "CloudKit",
    "StoreKit",
    "WebKit",
    "JavaScriptCore",
    "RunningBoardServices",
    "FrontBoardServices",
    "BoardServices",
    "BackBoardServices",
    "AppIntents",
    "UserNotifications",
];

fn is_apple_system_image(image_name: &str) -> bool {
    if image_name.starts_with("/System/Library/")
        || image_name.starts_with("/usr/lib/")
        || image_name.starts_with("/System/Developer/")
        || image_name.contains("/System/Library/")
        || image_name.contains("/System/Cryptexes/")
    {
        return true;
    }
    let base = path_basename(image_name);
    if APPLE_SYSTEM_IMAGES.contains(&base) {
        return true;
    }
    base.starts_with("libsystem_")
        || base.starts_with("libxpc")
        || base.starts_with("libnetwork")
        || base.starts_with("libboringssl")
        || base.starts_with("libquic")
        || base.starts_with("libsqlite3")
}

/// 判定一条 `os_trace_relay` 日志是否属于 Apple 系统框架/守护进程噪音，供 `buffer = "system"` 分类。
///
/// 对挂在用户 App 进程内的系统框架（如 `UIKitCore` / `CFNetwork` / `Security`）刻意保留无 `subsystem` 的
/// `Notice` / `Error` / `Fault` 日志，避免误过滤通过 `Foundation` 打印的 `NSLog` 等用户业务输出。
fn is_apple_system_framework_log(
    raw_level: OsLogLevel,
    subsystem: Option<&str>,
    image_name: &str,
    filename: &str,
    package_name: &str,
) -> bool {
    if let Some(sub) = subsystem
        && starts_with_com_apple(sub)
    {
        return true;
    }
    let has_subsystem = subsystem.is_some_and(|s| !s.is_empty());
    if !has_subsystem
        && matches!(raw_level, OsLogLevel::Debug | OsLogLevel::Info)
        && is_apple_system_image(image_name)
    {
        return true;
    }
    let is_system_binary = filename.starts_with("/System/")
        || filename.starts_with("/usr/")
        || filename.starts_with("/sbin/")
        || filename.starts_with("/bin/")
        || filename == "kernel";
    is_system_binary && (package_name.is_empty() || starts_with_com_apple(package_name))
}

/// 将 `os_trace_relay` 的 [`OsTraceLog`] 转换为 [`LogEntry`]。
///
/// # 关键兼容性说明
/// `idevice 0.1.69` 的 `os_trace_relay.rs` 将报文里的**微秒值**直接传给了
/// `DateTime::from_timestamp(seconds, microseconds)` 的纳秒参数；此处显式识别
/// `< 1_000_000` 并乘以 `1_000` 恢复为真实纳秒精度，避免时间差 `+Δt` 与排序失真。
pub fn os_trace_to_log_entry(log: OsTraceLog, app_index: &IosAppIndex) -> LogEntry {
    let dt = log.timestamp.and_utc();
    let timestamp_sec = dt.timestamp();
    let raw_sub = dt.timestamp_subsec_nanos();
    let timestamp_nanos = if raw_sub < 1_000_000 {
        raw_sub * 1_000
    } else {
        raw_sub.min(999_999_999)
    };

    let raw_level = log.level;
    // 对齐 Apple os_log 语义：Notice(0) 对应常规 Info，Info(1) 降为 Debug，Debug(2) 降为 Verbose
    let level = match raw_level {
        OsLogLevel::Debug => LogLevel::Verbose,
        OsLogLevel::Info => LogLevel::Debug,
        OsLogLevel::Notice => LogLevel::Info,
        OsLogLevel::Error => LogLevel::Error,
        OsLogLevel::Fault => LogLevel::Assert,
    };

    let image_base = path_basename(&log.image_name);
    let file_base = path_basename(&log.filename);
    let process_name = if !file_base.is_empty() {
        file_base.to_string()
    } else {
        image_base.to_string()
    };
    let package_name = lookup_bundle_id(app_index, &process_name, &log.filename);

    let buffer = if is_apple_system_framework_log(
        raw_level,
        log.label.as_ref().map(|l| l.subsystem.as_str()),
        &log.image_name,
        &log.filename,
        &package_name,
    ) {
        "system"
    } else {
        "app"
    };

    let tag = match log.label {
        Some(lbl) if !lbl.subsystem.is_empty() && !lbl.category.is_empty() => {
            format!("{}/{}", lbl.subsystem, lbl.category)
        }
        Some(lbl) if !lbl.subsystem.is_empty() => lbl.subsystem,
        Some(lbl) if !lbl.category.is_empty() => lbl.category,
        _ if !image_base.is_empty() => image_base.to_string(),
        _ => process_name.clone(),
    };

    let tid = u32::try_from(log.thread_id).unwrap_or((log.thread_id & 0xFFFF_FFFF) as u32);
    let message = truncate_utf8(log.message, MAX_MESSAGE_BYTES);
    let (is_crash, is_stacktrace) = detect_ios_crash_and_stack(&tag, level, &message);
    let line_count = message.lines().count().max(1);

    LogEntry {
        id: 0,
        entry_type: EntryType::Log,
        timestamp_sec,
        timestamp_nanos,
        pid: log.pid,
        tid,
        uid: None,
        level,
        tag,
        package_name,
        process_name,
        message,
        is_crash,
        is_stacktrace,
        line_count,
        buffer: buffer.to_string(),
    }
}

/// 将 `syslog_relay` 返回的单行文本尽力解析为 [`LogEntry`]（作为 `os_trace_relay` 不可用时的兜底）。
pub fn syslog_line_to_log_entry(raw: &str, app_index: &IosAppIndex) -> Option<LogEntry> {
    let trimmed = raw.trim_end_matches(['\r', '\n', '\0']);
    if trimmed.is_empty() {
        return None;
    }
    let (timestamp_sec, timestamp_nanos) = now_epoch();

    if let Some(caps) = SYSLOG_LINE_RE.captures(trimmed) {
        let (timestamp_sec, timestamp_nanos) = caps
            .get(1)
            .and_then(|m| parse_syslog_local_timestamp(m.as_str(), chrono::Local::now()))
            .map(|sec| (sec, 0u32))
            .unwrap_or((timestamp_sec, timestamp_nanos));
        let proc_name = caps.get(2).map(|m| m.as_str()).unwrap_or("").to_string();
        let sub_tag = caps.get(3).map(|m| m.as_str()).unwrap_or("");
        let pid = caps
            .get(4)
            .and_then(|m| m.as_str().parse::<u32>().ok())
            .unwrap_or(0);
        let level_str = caps
            .get(5)
            .map(|m| m.as_str())
            .unwrap_or("Notice")
            .to_ascii_lowercase();
        // 与 os_trace_to_log_entry 保持级别语义一致：Notice -> Info、Info -> Debug、Debug -> Verbose
        let level = match level_str.as_str() {
            "debug" => LogLevel::Verbose,
            "info" => LogLevel::Debug,
            "notice" => LogLevel::Info,
            "warning" | "warn" => LogLevel::Warn,
            "error" => LogLevel::Error,
            "fault" | "critical" | "alert" | "emergency" => LogLevel::Assert,
            _ => LogLevel::Info,
        };
        let body = caps.get(6).map(|m| m.as_str()).unwrap_or("").to_string();
        let message = truncate_utf8(body, MAX_MESSAGE_BYTES);
        let tag = if !sub_tag.is_empty() {
            sub_tag.to_string()
        } else {
            proc_name.clone()
        };
        let package_name = lookup_bundle_id(app_index, &proc_name, "");
        let buffer = if !package_name.is_empty() && !starts_with_com_apple(&package_name) {
            "app"
        } else if starts_with_com_apple(sub_tag) || starts_with_com_apple(&package_name) {
            "system"
        } else {
            "syslog"
        };
        let (is_crash, is_stacktrace) = detect_ios_crash_and_stack(&tag, level, &message);
        let line_count = message.lines().count().max(1);
        return Some(LogEntry {
            id: 0,
            entry_type: EntryType::Log,
            timestamp_sec,
            timestamp_nanos,
            pid,
            tid: 0,
            uid: None,
            level,
            tag,
            package_name,
            process_name: proc_name,
            message,
            is_crash,
            is_stacktrace,
            line_count,
            buffer: buffer.to_string(),
        });
    }

    let message = truncate_utf8(trimmed.to_string(), MAX_MESSAGE_BYTES);
    let (is_crash, is_stacktrace) = detect_ios_crash_and_stack("syslog", LogLevel::Info, &message);
    let line_count = message.lines().count().max(1);
    Some(LogEntry {
        id: 0,
        entry_type: EntryType::Log,
        timestamp_sec,
        timestamp_nanos,
        pid: 0,
        tid: 0,
        uid: None,
        level: LogLevel::Info,
        tag: "syslog".to_string(),
        package_name: String::new(),
        process_name: String::new(),
        message,
        is_crash,
        is_stacktrace,
        line_count,
        buffer: "syslog".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::DateTime;
    use idevice::services::os_trace_relay::SyslogLabel;
    use std::collections::HashMap;

    fn idx_from_exec(map: HashMap<String, String>) -> IosAppIndex {
        IosAppIndex {
            path_to_bundle: HashMap::new(),
            exec_to_bundle: map,
            user_bundle_ids: Vec::new(),
        }
    }

    fn make_trace(
        level: OsLogLevel,
        micros_in_nsec_slot: u32,
        image_name: &str,
        filename: &str,
        message: &str,
        label: Option<SyslogLabel>,
        thread_id: u64,
    ) -> OsTraceLog {
        let dt = DateTime::from_timestamp(1_735_378_201, micros_in_nsec_slot).unwrap();
        let label_json = match label {
            Some(l) => serde_json::json!({ "subsystem": l.subsystem, "category": l.category }),
            None => serde_json::Value::Null,
        };
        let level_json = serde_json::to_value(level).unwrap();
        serde_json::from_value(serde_json::json!({
            "pid": 4242,
            "timestamp": dt.naive_utc(),
            "level": level_json,
            "image_name": image_name,
            "filename": filename,
            "message": message,
            "label": label_json,
            "procid": 4242,
            "thread_id": thread_id,
            "image_offset": 0,
            "image_uuid": "00000000-0000-0000-0000-000000000000",
            "process_image_uuid": "00000000-0000-0000-0000-000000000000",
            "mach_timestamp": 0,
        }))
        .unwrap()
    }

    #[test]
    fn test_os_trace_timestamp_micros_scaled_to_nanos() {
        let mut map = HashMap::new();
        map.insert("MyAppExec".to_string(), "com.example.myapp".to_string());
        let trace = make_trace(
            OsLogLevel::Error,
            123_456,
            "/System/Library/Frameworks/CFNetwork.framework/CFNetwork",
            "/var/containers/Bundle/Application/ABC/MyApp.app/MyAppExec",
            "request failed",
            Some(SyslogLabel {
                subsystem: "com.example.net".into(),
                category: "http".into(),
            }),
            0x01_0000_0042,
        );
        let entry = os_trace_to_log_entry(trace, &idx_from_exec(map));
        assert_eq!(entry.timestamp_sec, 1_735_378_201);
        assert_eq!(entry.timestamp_nanos, 123_456_000);
        assert_eq!(entry.level, LogLevel::Error);
        assert_eq!(entry.tag, "com.example.net/http");
        assert_eq!(entry.process_name, "MyAppExec");
        assert_eq!(entry.package_name, "com.example.myapp");
        assert_eq!(entry.tid, 0x42);
        assert_eq!(entry.buffer, "app");
    }

    #[test]
    fn test_os_trace_levels_and_app_stem_fallback() {
        let mut map = HashMap::new();
        map.insert("Demo".to_string(), "com.example.demo".to_string());
        let app_idx = idx_from_exec(map);
        for (raw_lv, expect) in [
            (OsLogLevel::Debug, LogLevel::Verbose),
            (OsLogLevel::Info, LogLevel::Debug),
            (OsLogLevel::Notice, LogLevel::Info),
            (OsLogLevel::Error, LogLevel::Error),
            (OsLogLevel::Fault, LogLevel::Assert),
        ] {
            let trace = make_trace(
                raw_lv,
                0,
                "/usr/lib/libSystem.B.dylib",
                "/var/containers/Bundle/Application/1/Demo.app/OtherBin",
                "hello",
                None,
                7,
            );
            let entry = os_trace_to_log_entry(trace, &app_idx);
            assert_eq!(entry.level, expect);
            assert_eq!(entry.tag, "libSystem.B.dylib");
            assert_eq!(entry.package_name, "com.example.demo");
        }
    }

    #[test]
    fn test_ios_system_framework_buffer_classification() {
        let mut map = HashMap::new();
        map.insert("MyApp".to_string(), "com.example.myapp".to_string());

        let idx = idx_from_exec(map);
        // com.apple.* subsystem -> system
        let uikit = os_trace_to_log_entry(
            make_trace(
                OsLogLevel::Notice,
                0,
                "/System/Library/PrivateFrameworks/UIKitCore.framework/UIKitCore",
                "/var/containers/Bundle/Application/1/MyApp.app/MyApp",
                "layout pass",
                Some(SyslogLabel {
                    subsystem: "com.apple.UIKit".into(),
                    category: "Layout".into(),
                }),
                1,
            ),
            &idx,
        );
        assert_eq!(uikit.buffer, "system");

        // 无 subsystem 的 Foundation Notice（典型 NSLog）-> 保留为 app
        let nslog = os_trace_to_log_entry(
            make_trace(
                OsLogLevel::Notice,
                0,
                "/System/Library/Frameworks/Foundation.framework/Foundation",
                "/var/containers/Bundle/Application/1/MyApp.app/MyApp",
                "user logged in",
                None,
                1,
            ),
            &idx,
        );
        assert_eq!(nslog.buffer, "app");

        // 无 subsystem 的 CFNetwork Info -> system
        let cfnet_info = os_trace_to_log_entry(
            make_trace(
                OsLogLevel::Info,
                0,
                "/System/Library/Frameworks/CFNetwork.framework/CFNetwork",
                "/var/containers/Bundle/Application/1/MyApp.app/MyApp",
                "connection trace",
                None,
                1,
            ),
            &idx,
        );
        assert_eq!(cfnet_info.buffer, "system");

        // 自定义 App subsystem -> app
        let custom = os_trace_to_log_entry(
            make_trace(
                OsLogLevel::Info,
                0,
                "/var/containers/Bundle/Application/1/MyApp.app/MyApp",
                "/var/containers/Bundle/Application/1/MyApp.app/MyApp",
                "sync done",
                Some(SyslogLabel {
                    subsystem: "com.example.net".into(),
                    category: "sync".into(),
                }),
                1,
            ),
            &idx,
        );
        assert_eq!(custom.buffer, "app");

        // Cryptex 路径或裸名系统框架（如 Security）的 Info/Debug -> system
        let sec_bare_info = os_trace_to_log_entry(
            make_trace(
                OsLogLevel::Info,
                0,
                "Security",
                "/var/containers/Bundle/Application/1/MyApp.app/MyApp",
                "SecKeyCopyPublicBytes",
                None,
                1,
            ),
            &idx,
        );
        assert_eq!(sec_bare_info.buffer, "system");

        let cryptex_dbg = os_trace_to_log_entry(
            make_trace(
                OsLogLevel::Debug,
                0,
                "/private/preboot/Cryptexes/OS/System/Library/Frameworks/WebKit.framework/WebKit",
                "/var/containers/Bundle/Application/1/MyApp.app/MyApp",
                "trace",
                None,
                1,
            ),
            &idx,
        );
        assert_eq!(cryptex_dbg.buffer, "system");

        // Security 的 Error 仍保留为 app，避免吞掉真实 TLS/钥匙串错误
        let sec_err = os_trace_to_log_entry(
            make_trace(
                OsLogLevel::Error,
                0,
                "Security",
                "/var/containers/Bundle/Application/1/MyApp.app/MyApp",
                "errSecAuthFailed",
                None,
                1,
            ),
            &idx,
        );
        assert_eq!(sec_err.buffer, "app");
    }

    #[test]
    fn test_non_ascii_subsystem_and_package_do_not_panic() {
        let mut map = HashMap::new();
        map.insert("中文App".to_string(), "中文包名测试".to_string());
        let entry = os_trace_to_log_entry(
            make_trace(
                OsLogLevel::Notice,
                0,
                "/System/Library/Frameworks/Foundation.framework/Foundation",
                "/usr/libexec/中文App",
                "hello",
                Some(SyslogLabel {
                    subsystem: "中文日志系统".into(),
                    category: "分类".into(),
                }),
                1,
            ),
            &idx_from_exec(map),
        );
        assert_eq!(entry.buffer, "app");
        assert_eq!(entry.package_name, "中文包名测试");
        assert_eq!(entry.tag, "中文日志系统/分类");
    }

    #[test]
    fn test_same_executable_different_containers_resolve_by_path() {
        let mut path_to_bundle = HashMap::new();
        path_to_bundle.insert(
            "/var/containers/bundle/application/uuid-dev/runner.app".to_string(),
            "com.example.dev".to_string(),
        );
        path_to_bundle.insert(
            "/var/containers/bundle/application/uuid-prod/runner.app".to_string(),
            "com.example.prod".to_string(),
        );
        let mut exec_to_bundle = HashMap::new();
        exec_to_bundle.insert("Runner".to_string(), "com.example.prod".to_string());
        let idx = IosAppIndex {
            path_to_bundle,
            exec_to_bundle,
            user_bundle_ids: vec!["com.example.dev".into(), "com.example.prod".into()],
        };
        let dev_entry = os_trace_to_log_entry(
            make_trace(
                OsLogLevel::Notice,
                0,
                "/private/var/containers/Bundle/Application/UUID-DEV/Runner.app/Runner",
                "/private/var/containers/Bundle/Application/UUID-DEV/Runner.app/Runner",
                "hello dev",
                None,
                1,
            ),
            &idx,
        );
        assert_eq!(dev_entry.package_name, "com.example.dev");
    }

    #[test]
    fn test_ios_crash_and_stack_detection() {
        let (crash, stack) = detect_ios_crash_and_stack(
            "",
            LogLevel::Error,
            "*** Terminating app due to uncaught exception 'NSRangeException'",
        );
        assert!(crash && stack);

        let (crash2, stack2) =
            detect_ios_crash_and_stack("", LogLevel::Error, "Fatal error: Unexpectedly found nil");
        assert!(crash2 && stack2);

        let (crash3, stack3) =
            detect_ios_crash_and_stack("", LogLevel::Info, "Fatal error: user typed text");
        assert!(!crash3 && !stack3);

        let (crash_stdio, stack_stdio) =
            detect_ios_crash_and_stack("stdout", LogLevel::Info, "Fatal error: Unexpectedly nil");
        assert!(crash_stdio && stack_stdio);

        let (crash4, stack4) = detect_ios_crash_and_stack(
            "",
            LogLevel::Info,
            "0   CoreFoundation   0x000000018a123456 __exceptionPreprocess + 164",
        );
        assert!(!crash4 && stack4);
    }

    #[test]
    fn test_syslog_line_parsing_and_fallback() {
        let mut map = HashMap::new();
        map.insert("MyApp".to_string(), "com.example.myapp".to_string());
        map.insert(
            "SpringBoard".to_string(),
            "com.apple.springboard".to_string(),
        );
        let idx = idx_from_exec(map);

        let parsed = syslog_line_to_log_entry(
            "Dec 28 17:30:01 iPhone MyApp(Foundation)[512] <Error>: connection reset\n\0",
            &idx,
        )
        .unwrap();
        assert_eq!(parsed.process_name, "MyApp");
        assert_eq!(parsed.package_name, "com.example.myapp");
        assert_eq!(parsed.tag, "Foundation");
        assert_eq!(parsed.pid, 512);
        assert_eq!(parsed.level, LogLevel::Error);
        assert_eq!(parsed.message, "connection reset");
        assert_eq!(parsed.buffer, "app");

        let spaced_host = syslog_line_to_log_entry(
            "Dec 28 17:30:01 Jason's iPhone 15 Pro MyApp(Net)[777] <Notice>: ok\n\0",
            &idx,
        )
        .unwrap();
        assert_eq!(spaced_host.process_name, "MyApp");
        assert_eq!(spaced_host.package_name, "com.example.myapp");
        assert_eq!(spaced_host.pid, 777);
        assert_eq!(spaced_host.message, "ok");

        let debug_entry = syslog_line_to_log_entry(
            "Dec 28 17:30:01 iPhone MyApp(Net)[512] <Debug>: verbose trace\n\0",
            &idx,
        )
        .unwrap();
        assert_eq!(debug_entry.level, LogLevel::Verbose);
        assert_eq!(debug_entry.buffer, "app");

        let info_entry = syslog_line_to_log_entry(
            "Dec 28 17:30:01 iPhone MyApp(Net)[512] <Info>: debug detail\n\0",
            &idx,
        )
        .unwrap();
        assert_eq!(info_entry.level, LogLevel::Debug);

        let notice_entry = syslog_line_to_log_entry(
            "Dec 28 17:30:01 iPhone MyApp(Net)[512] <Notice>: regular info\n\0",
            &idx,
        )
        .unwrap();
        assert_eq!(notice_entry.level, LogLevel::Info);

        let sys_entry = syslog_line_to_log_entry(
            "Dec 28 17:30:01 iPhone SpringBoard(com.apple.FrontBoard)[100] <Notice>: tick\n\0",
            &idx,
        )
        .unwrap();
        assert_eq!(sys_entry.buffer, "system");

        let fallback = syslog_line_to_log_entry("unstructured line", &idx).unwrap();
        assert_eq!(fallback.level, LogLevel::Info);
        assert_eq!(fallback.tag, "syslog");
        assert_eq!(fallback.message, "unstructured line");
        assert_eq!(fallback.buffer, "syslog");
        assert!(syslog_line_to_log_entry("\r\n\0", &idx).is_none());
    }

    #[test]
    fn test_parse_syslog_local_timestamp_and_year_wrap() {
        use chrono::TimeZone;
        let now_jan = chrono::Local
            .with_ymd_and_hms(2026, 1, 2, 10, 0, 0)
            .earliest()
            .unwrap();
        let dec_ts = parse_syslog_local_timestamp("Dec 31 23:59:58", now_jan).unwrap();
        let expect_dec = chrono::Local
            .with_ymd_and_hms(2025, 12, 31, 23, 59, 58)
            .earliest()
            .unwrap()
            .timestamp();
        assert_eq!(dec_ts, expect_dec);

        let same_day = parse_syslog_local_timestamp("Jan  2 09:30:00", now_jan).unwrap();
        let expect_same = chrono::Local
            .with_ymd_and_hms(2026, 1, 2, 9, 30, 0)
            .earliest()
            .unwrap()
            .timestamp();
        assert_eq!(same_day, expect_same);

        let now_dec = chrono::Local
            .with_ymd_and_hms(2026, 12, 31, 23, 59, 50)
            .earliest()
            .unwrap();
        let jan_ts = parse_syslog_local_timestamp("Jan  1 00:00:05", now_dec).unwrap();
        let expect_jan = chrono::Local
            .with_ymd_and_hms(2027, 1, 1, 0, 0, 5)
            .earliest()
            .unwrap()
            .timestamp();
        assert_eq!(jan_ts, expect_jan);

        assert!(parse_syslog_local_timestamp("Foo 12 00:00:00", now_jan).is_none());
        assert!(parse_syslog_local_timestamp("Dec 32 00:00:00", now_jan).is_none());
    }
}
