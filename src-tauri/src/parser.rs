use crate::models::{EntryType, LogEntry, LogLevel};
use chrono::{Datelike, Local, NaiveDate, NaiveDateTime, NaiveTime, TimeZone};
use regex::Regex;
use std::sync::LazyLock;

static STACKTRACE_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^\s*(at\s+[\w.$<>]+\([^)]*\)|Caused by:\s+|Suppressed:\s+|\.\.\.\s+\d+\s+more)")
        .expect("valid stacktrace regex")
});

/// Parses a single `adb logcat -v long -v epoch` header line, or falls back to
/// `adb logcat -v long` (`MM-DD HH:MM:SS.mmm`) for older Android devices.
/// Example (epoch): `[          1797574643.221  1178: 1333 D/VSC      ]`
/// Example (long):  `[ 12-18 22:15:01.221  1178: 1333 D/VSC      ]`
pub fn parse_epoch_header(line: &str) -> Option<(i64, u32, u32, u32, LogLevel, String)> {
    let trimmed = line.trim();
    if !trimmed.starts_with('[') || !trimmed.ends_with(']') {
        return None;
    }
    let inner = trimmed[1..trimmed.len() - 1].trim();
    let first_ws = inner.find(char::is_whitespace)?;
    let first_tok = &inner[..first_ws];
    let after_first = inner[first_ws..].trim_start();

    if let Some((sec, nanos)) = parse_epoch_seconds(first_tok) {
        let (pid, tid, level, tag) = parse_pid_tid_level_tag(after_first)?;
        return Some((sec, nanos, pid, tid, level, tag));
    }

    // Fallback: `MM-DD HH:MM:SS.mmm`
    let second_ws = after_first.find(char::is_whitespace)?;
    let time_tok = &after_first[..second_ws];
    let rest = after_first[second_ws..].trim_start();
    let (sec, nanos) = parse_mm_dd_time(first_tok, time_tok)?;
    let (pid, tid, level, tag) = parse_pid_tid_level_tag(rest)?;
    Some((sec, nanos, pid, tid, level, tag))
}

fn parse_pid_tid_level_tag(rest: &str) -> Option<(u32, u32, LogLevel, String)> {
    let colon_idx = rest.find(':')?;
    let pid_str = rest[..colon_idx].trim();
    let pid: u32 = pid_str.parse().ok()?;

    let after_colon = rest[colon_idx + 1..].trim_start();
    let tid_end = after_colon.find(char::is_whitespace)?;
    let tid_str = &after_colon[..tid_end];
    let tid: u32 = tid_str.parse().ok()?;

    let level_tag = after_colon[tid_end..].trim_start();
    let mut chars = level_tag.chars();
    let level_char = chars.next()?;
    let slash = chars.next()?;
    if slash != '/' {
        return None;
    }
    let level = LogLevel::from_char(level_char);
    let tag = chars.as_str().trim_end().to_string();
    Some((pid, tid, level, tag))
}

fn parse_mm_dd_time(date_str: &str, time_str: &str) -> Option<(i64, u32)> {
    let (mm_s, dd_s) = date_str.split_once('-')?;
    let month: u32 = mm_s.parse().ok()?;
    let day: u32 = dd_s.parse().ok()?;

    let (hms_s, frac_s) = match time_str.split_once('.') {
        Some((h, f)) => (h, f),
        None => (time_str, ""),
    };
    let mut hms = hms_s.split(':');
    let hour: u32 = hms.next()?.parse().ok()?;
    let min: u32 = hms.next()?.parse().ok()?;
    let sec: u32 = hms.next()?.parse().ok()?;
    if hms.next().is_some() {
        return None;
    }

    let nanos = if frac_s.is_empty() {
        0
    } else {
        parse_frac_nanos(frac_s)?
    };

    let year = Local::now().year();
    let date = NaiveDate::from_ymd_opt(year, month, day)?;
    let time = NaiveTime::from_hms_nano_opt(hour, min, sec, nanos)?;
    let ndt = NaiveDateTime::new(date, time);
    let ts = Local
        .from_local_datetime(&ndt)
        .earliest()
        .map(|dt| dt.timestamp())
        .unwrap_or_else(|| ndt.and_utc().timestamp());
    Some((ts, nanos))
}

fn parse_frac_nanos(frac_s: &str) -> Option<u32> {
    let mut padded = String::with_capacity(9);
    for c in frac_s.chars().take(9) {
        if c.is_ascii_digit() {
            padded.push(c);
        } else {
            return None;
        }
    }
    while padded.len() < 9 {
        padded.push('0');
    }
    padded.parse().ok()
}

fn parse_epoch_seconds(s: &str) -> Option<(i64, u32)> {
    if let Some((sec_s, frac_s)) = s.split_once('.') {
        let sec: i64 = sec_s.parse().ok()?;
        let nanos = parse_frac_nanos(frac_s)?;
        Some((sec, nanos))
    } else {
        let sec: i64 = s.parse().ok()?;
        Some((sec, 0))
    }
}

pub fn detect_crash_and_stack(tag: &str, level: LogLevel, message: &str) -> (bool, bool) {
    let is_stacktrace = STACKTRACE_LINE_RE.is_match(message);
    let is_anr = message.contains("ANR in ")
        && (level >= LogLevel::Error || tag.eq_ignore_ascii_case("ActivityManager"));
    let is_crash = (level >= LogLevel::Error
        && (message.contains("FATAL EXCEPTION:")
            || message.contains("Fatal signal ")
            || tag.eq_ignore_ascii_case("AndroidRuntime") && message.contains("FATAL EXCEPTION")))
        || is_anr
        || message.contains("*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***")
        || (tag.eq_ignore_ascii_case("DEBUG") && message.contains("Build fingerprint:"));

    (is_crash, is_stacktrace || is_crash)
}

#[derive(Debug)]
struct PendingHeader {
    timestamp_sec: i64,
    timestamp_nanos: u32,
    pid: u32,
    tid: u32,
    level: LogLevel,
    tag: String,
    lines: Vec<String>,
    trailing_empty_lines: usize,
    buffer: String,
}

/// Incremental line-by-line assembler for `adb logcat -v long -v epoch`.
#[derive(Debug, Default)]
pub struct LogcatStreamAssembler {
    pending: Option<PendingHeader>,
    current_buffer: String,
}

impl LogcatStreamAssembler {
    pub fn push_line(&mut self, raw_line: &str) -> Option<LogEntry> {
        let line = raw_line.trim_end_matches('\r');

        if let Some((sec, nanos, pid, tid, level, tag)) = parse_epoch_header(line) {
            let emitted = self.flush();
            self.pending = Some(PendingHeader {
                timestamp_sec: sec,
                timestamp_nanos: nanos,
                pid,
                tid,
                level,
                tag,
                lines: Vec::new(),
                trailing_empty_lines: 0,
                buffer: self.current_buffer.clone(),
            });
            return emitted;
        }

        if let Some(name) = line
            .strip_prefix("--------- beginning of ")
            .or_else(|| line.strip_prefix("--------- switch to "))
        {
            let emitted = self.flush();
            self.current_buffer = name.trim().to_string();
            return emitted;
        }

        if let Some(ref mut p) = self.pending {
            if line.is_empty() {
                p.trailing_empty_lines += 1;
            } else {
                for _ in 0..p.trailing_empty_lines {
                    p.lines.push(String::new());
                }
                p.trailing_empty_lines = 0;
                p.lines.push(line.to_string());
            }
        }
        None
    }

    /// Flushes the current pending entry if it has at least one trailing blank line
    /// (meaning `adb logcat -v long` has ended the record and is idle).
    pub fn flush_if_idle(&mut self) -> Option<LogEntry> {
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.trailing_empty_lines > 0)
        {
            self.flush()
        } else {
            None
        }
    }

    pub fn flush(&mut self) -> Option<LogEntry> {
        let p = self.pending.take()?;
        let message = if p.lines.is_empty() {
            String::new()
        } else {
            p.lines.join("\n")
        };
        let (is_crash, is_stacktrace) = detect_crash_and_stack(&p.tag, p.level, &message);
        let line_count = message.lines().count().max(1);
        Some(LogEntry {
            id: 0,
            entry_type: EntryType::Log,
            timestamp_sec: p.timestamp_sec,
            timestamp_nanos: p.timestamp_nanos,
            pid: p.pid,
            tid: p.tid,
            uid: None,
            level: p.level,
            tag: p.tag,
            package_name: String::new(),
            process_name: String::new(),
            message,
            is_crash,
            is_stacktrace,
            line_count,
            buffer: p.buffer,
        })
    }
}

pub fn now_epoch() -> (i64, u32) {
    let now = Local::now();
    (now.timestamp(), now.timestamp_subsec_nanos())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_epoch_header() {
        let line = "[          1797574643.221  1178: 1333 D/VSC      ]";
        let parsed = parse_epoch_header(line).expect("should parse");
        assert_eq!(parsed.0, 1797574643);
        assert_eq!(parsed.1, 221_000_000);
        assert_eq!(parsed.2, 1178);
        assert_eq!(parsed.3, 1333);
        assert_eq!(parsed.4, LogLevel::Debug);
        assert_eq!(parsed.5, "VSC");
    }

    #[test]
    fn test_parse_epoch_header_tag_with_spaces() {
        let line = "[ 1700000000.005  9435:9518 E/Android Runtime ]";
        let parsed = parse_epoch_header(line).expect("should parse");
        assert_eq!(parsed.4, LogLevel::Error);
        assert_eq!(parsed.5, "Android Runtime");
    }

    #[test]
    fn test_assembler_multiline_and_crash() {
        let mut asm = LogcatStreamAssembler::default();
        assert!(asm.push_line("[ 1700000000.123 100: 100 E/AndroidRuntime ]").is_none());
        assert!(asm.push_line("FATAL EXCEPTION: main").is_none());
        assert!(asm.push_line("\tat com.demo.MainActivity.onCreate(MainActivity.kt:42)").is_none());
        assert!(asm.push_line("").is_none());
        let entry = asm.flush_if_idle().expect("should flush when idle");
        assert!(entry.is_crash);
        assert!(entry.is_stacktrace);
        assert_eq!(entry.line_count, 2);
        assert!(entry.message.contains("MainActivity.kt:42"));
    }

    #[test]
    fn test_assembler_tracks_buffer() {
        let mut asm = LogcatStreamAssembler::default();
        assert!(asm.push_line("--------- beginning of crash").is_none());
        assert!(asm.push_line("[ 1700000000.123 100: 100 E/AndroidRuntime ]").is_none());
        assert!(asm.push_line("boom").is_none());
        assert!(asm.push_line("").is_none());
        let first = asm.push_line("--------- switch to main").expect("flushes pending");
        assert_eq!(first.buffer, "crash");
        assert!(asm.push_line("[ 1700000001.000 100: 100 I/Tag ]").is_none());
        assert!(asm.push_line("hello").is_none());
        let second = asm.flush().expect("entry");
        assert_eq!(second.buffer, "main");
    }

    #[test]
    fn test_parse_long_header_fallback() {
        let line = "[ 12-18 22:15:01.221  1178: 1333 W/ActivityManager ]";
        let parsed = parse_epoch_header(line).expect("should parse -v long fallback");
        assert!(parsed.0 > 0);
        assert_eq!(parsed.1, 221_000_000);
        assert_eq!(parsed.2, 1178);
        assert_eq!(parsed.3, 1333);
        assert_eq!(parsed.4, LogLevel::Warn);
        assert_eq!(parsed.5, "ActivityManager");
    }

    #[test]
    fn test_detect_crash_and_anr() {
        let (crash, stack) = detect_crash_and_stack(
            "ActivityManager",
            LogLevel::Warn,
            "ANR in com.demo (com.demo/.MainActivity)",
        );
        assert!(crash && stack);
        let (native_crash, _) = detect_crash_and_stack(
            "DEBUG",
            LogLevel::Assert,
            "Fatal signal 11 (SIGSEGV), code 1",
        );
        assert!(native_crash);
        let (normal, _) = detect_crash_and_stack("Net", LogLevel::Info, "GET /ok");
        assert!(!normal);
    }
}
