use crate::models::{EntryType, LogEntry, LogLevel};
use chrono::Local;
use regex::Regex;
use std::sync::LazyLock;

static STACKTRACE_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^\s*(at\s+[\w.$<>]+\([^)]*\)|Caused by:\s+|Suppressed:\s+|\.\.\.\s+\d+\s+more)")
        .expect("valid stacktrace regex")
});

/// Parses a single `adb logcat -v long -v epoch` header line.
/// Example: `[          1797574643.221  1178: 1333 D/VSC      ]`
pub fn parse_epoch_header(line: &str) -> Option<(i64, u32, u32, u32, LogLevel, String)> {
    let trimmed = line.trim();
    if !trimmed.starts_with('[') || !trimmed.ends_with(']') {
        return None;
    }
    let inner = trimmed[1..trimmed.len() - 1].trim();
    // Split at first whitespace for epoch seconds.millis
    let first_ws = inner.find(char::is_whitespace)?;
    let epoch_str = &inner[..first_ws];
    let rest = inner[first_ws..].trim_start();

    let (sec, nanos) = parse_epoch_seconds(epoch_str)?;

    // Next comes `pid: tid` (e.g. `1178: 1333` or `1178:1333`)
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

    Some((sec, nanos, pid, tid, level, tag))
}

fn parse_epoch_seconds(s: &str) -> Option<(i64, u32)> {
    if let Some((sec_s, frac_s)) = s.split_once('.') {
        let sec: i64 = sec_s.parse().ok()?;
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
        let nanos: u32 = padded.parse().ok()?;
        Some((sec, nanos))
    } else {
        let sec: i64 = s.parse().ok()?;
        Some((sec, 0))
    }
}

pub fn detect_crash_and_stack(tag: &str, level: LogLevel, message: &str) -> (bool, bool) {
    let is_stacktrace = STACKTRACE_LINE_RE.is_match(message);
    let is_crash = (level >= LogLevel::Error
        && (message.contains("FATAL EXCEPTION:")
            || message.contains("Fatal signal ")
            || message.contains("ANR in ")
            || tag.eq_ignore_ascii_case("AndroidRuntime") && message.contains("FATAL EXCEPTION")))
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
}

/// Incremental line-by-line assembler for `adb logcat -v long -v epoch`.
#[derive(Debug, Default)]
pub struct LogcatStreamAssembler {
    pending: Option<PendingHeader>,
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
            });
            return emitted;
        }

        if line.starts_with("--------- beginning of ") {
            let emitted = self.flush();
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
}
