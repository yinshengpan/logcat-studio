//! Logcat 文本流解析器：负责解析 `adb logcat -v long -v epoch`（及旧设备 `-v long` 回退格式）头行、
//! 维护多行日志组装状态机，并识别 Java/Native 崩溃、ANR 与堆栈特征。

use crate::models::{EntryType, LogEntry, LogLevel};
use chrono::{Datelike, Local, NaiveDate, NaiveDateTime, NaiveTime, TimeZone};
use regex::Regex;
use std::sync::LazyLock;

/// 匹配标准 Java/Kotlin 异常堆栈行（`at ...`、`Caused by:`、`Suppressed:`、`... N more`）的正则表达式。
static STACKTRACE_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?m)^\s*(at\s+[\w.$<>]+\([^)]*\)|Caused by:\s+|Suppressed:\s+|\.\.\.\s+\d+\s+more)",
    )
    .expect("valid stacktrace regex")
});

/// 匹配 Native 信号崩溃行（如 `Fatal signal 11 (SIGSEGV)`）的正则表达式。
static FATAL_SIGNAL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"Fatal signal \d+").expect("valid fatal signal regex"));

/// 崩溃与 ANR 事件分类枚举（全项目崩溃判定的单一数据源）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CrashKind {
    JavaCrash,
    NativeCrash,
    Anr,
}

impl CrashKind {
    /// 返回与前端抽屉及统计协议约定一致的分类字符串。
    pub fn as_str(self) -> &'static str {
        match self {
            CrashKind::JavaCrash => "java_crash",
            CrashKind::NativeCrash => "native_crash",
            CrashKind::Anr => "anr",
        }
    }
}

/// 解析单条 `adb logcat -v long -v epoch` 头行；若为不支持 `-v epoch` 的旧设备，
/// 则自动回退解析 `adb logcat -v long`（`MM-DD HH:MM:SS.mmm`）格式。
/// 参数 `line` 为单行日志文本。
/// 返回 `Some((timestamp_sec, timestamp_nanos, pid, tid, level, tag))`，非头行返回 `None`。
/// 示例（epoch）：`[          1797574643.221  1178: 1333 D/VSC      ]`
/// 示例（long）： `[ 12-18 22:15:01.221  1178: 1333 D/VSC      ]`
pub fn parse_epoch_header(line: &str) -> Option<(i64, u32, u32, u32, LogLevel, String)> {
    let trimmed = line.trim();
    if !trimmed.starts_with('[') || !trimmed.ends_with(']') {
        return None;
    }
    let inner = trimmed[1..trimmed.len() - 1].trim();
    let first_ws = inner.find(char::is_whitespace)?;
    let first_tok = &inner[..first_ws];
    let after_first = inner[first_ws..].trim_start();

    // 优先尝试 epoch 秒数格式（高精度且无跨年歧义）
    if let Some((sec, nanos)) = parse_epoch_seconds(first_tok) {
        let (pid, tid, level, tag) = parse_pid_tid_level_tag(after_first)?;
        return Some((sec, nanos, pid, tid, level, tag));
    }

    // 回退格式：`MM-DD HH:MM:SS.mmm`
    let second_ws = after_first.find(char::is_whitespace)?;
    let time_tok = &after_first[..second_ws];
    let rest = after_first[second_ws..].trim_start();
    let (sec, nanos) = parse_mm_dd_time(first_tok, time_tok)?;
    let (pid, tid, level, tag) = parse_pid_tid_level_tag(rest)?;
    Some((sec, nanos, pid, tid, level, tag))
}

/// 从头行时间戳之后的片段解析 `PID:TID L/Tag`。
/// 注意点：Tag 内部可能合法包含空格（如 `Android Runtime`），因此仅对末尾对齐填充空白做 `trim_end()`。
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

/// 解析 `MM-DD` 与 `HH:MM:SS[.frac]` 格式的本地时间，转换为 `(Unix 秒, 纳秒)`。
/// 注意点：`-v long` 不含年份信息，默认采用参考时间年份；若解析结果比参考时间未来超过 24 小时
/// （典型场景：1 月初读取 12 月底的设备环形缓冲日志），自动回退一年。
fn parse_mm_dd_time(date_str: &str, time_str: &str) -> Option<(i64, u32)> {
    parse_mm_dd_time_with_now(date_str, time_str, Local::now())
}

/// 使用显式参考时间 `now` 解析 `MM-DD HH:MM:SS[.frac]`，便于跨年边界单元测试。
fn parse_mm_dd_time_with_now(
    date_str: &str,
    time_str: &str,
    now: chrono::DateTime<Local>,
) -> Option<(i64, u32)> {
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
    resolve_mm_dd_time_with_now(month, day, hour, min, sec, nanos, now)
}

/// 将本地 `NaiveDateTime` 安全转换为 Unix 秒时间戳。
/// 若命中夏令时（DST）春季跳变不存在的时刻，先以跳变后 1 小时的本地偏移回推，避免静默按 UTC 解释产生数小时偏差。
pub(crate) fn local_naive_to_timestamp(ndt: NaiveDateTime) -> i64 {
    if let Some(dt) = Local.from_local_datetime(&ndt).earliest() {
        return dt.timestamp();
    }
    let shifted = ndt + chrono::Duration::hours(1);
    if let Some(dt) = Local.from_local_datetime(&shifted).earliest() {
        return dt.timestamp() - 3600;
    }
    ndt.and_utc().timestamp()
}

/// 解析 `MM-DD HH:MM:SS(.frac)` 无年份时间字符串（按本地时区处理跨年及闰日 `02-29` 回退）。
fn resolve_mm_dd_time_with_now(
    month: u32,
    day: u32,
    hour: u32,
    min: u32,
    sec: u32,
    nanos: u32,
    now: chrono::DateTime<Local>,
) -> Option<(i64, u32)> {
    let mut year = now.year();
    let resolve_ts = |y: i32| -> Option<i64> {
        let date = NaiveDate::from_ymd_opt(y, month, day)?;
        let time = NaiveTime::from_hms_nano_opt(hour, min, sec, nanos)?;
        let ndt = NaiveDateTime::new(date, time);
        Some(local_naive_to_timestamp(ndt))
    };
    let mut ts = match resolve_ts(year) {
        Some(t) => t,
        // 非闰年解析上一年闰日 `02-29` 时直接回退至 `year - 1`
        None if month == 2 && day == 29 => {
            year -= 1;
            resolve_ts(year)?
        }
        None => return None,
    };
    // 若无年份日志被解析成比当前晚 24 小时以上（跨年），则回退至上一年
    if ts > now.timestamp() + 86_400 {
        year -= 1;
        if let Some(prev_ts) = resolve_ts(year) {
            ts = prev_ts;
        }
    }
    Some((ts, nanos))
}

/// 将小数秒数字字符串（最多取前 9 位）右侧补零对齐到纳秒精度（纯整数运算，零堆分配）。
fn parse_frac_nanos(frac_s: &str) -> Option<u32> {
    let mut val = 0u32;
    let mut digits = 0usize;
    for b in frac_s.bytes().take(9) {
        if !b.is_ascii_digit() {
            return None;
        }
        val = val * 10 + (b - b'0') as u32;
        digits += 1;
    }
    for _ in digits..9 {
        val *= 10;
    }
    Some(val)
}

/// 解析 Unix Epoch 秒数字符串（支持 `sec` 或 `sec.frac` 两种形式）为 `(秒, 纳秒)`。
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

/// 判断消息体中是否包含 `ANR in <非空白目标>`（避免匹配空目标如 `"ANR in "`）。
fn contains_anr_in_target(message: &str) -> bool {
    const PREFIX: &str = "ANR in ";
    message.match_indices(PREFIX).any(|(idx, _)| {
        message[idx + PREFIX.len()..]
            .chars()
            .next()
            .is_some_and(|c| !c.is_whitespace())
    })
}

/// 判断 Tag 是否为常见的系统 ANR 上报来源。
fn is_anr_tag(tag: &str) -> bool {
    tag.eq_ignore_ascii_case("ActivityManager")
        || tag.eq_ignore_ascii_case("AnrHelper")
        || tag.eq_ignore_ascii_case("ActivityManagerService")
        || tag.eq_ignore_ascii_case("ProcessErrorStateRecord")
}

/// 判断 Tag 是否为常见的 Native / Runtime 崩溃输出源（用于收敛 `Abort message:` 判定，降低误报）。
fn is_native_runtime_tag(tag: &str) -> bool {
    tag.eq_ignore_ascii_case("libc")
        || tag.eq_ignore_ascii_case("DEBUG")
        || tag.eq_ignore_ascii_case("art")
        || tag.eq_ignore_ascii_case("crash_dump64")
        || tag.eq_ignore_ascii_case("crash_dump32")
        || tag.eq_ignore_ascii_case("scudo")
}

/// 统一的崩溃/ANR 分类入口：按 ANR -> NativeCrash -> JavaCrash 顺序判定日志所属异常类型。
pub fn detect_crash_kind(tag: &str, level: LogLevel, message: &str) -> Option<CrashKind> {
    // 1. ANR（优先判定，避免 ANR 日志正文偶然含异常关键词被误归类）
    if (contains_anr_in_target(message) && (level >= LogLevel::Error || is_anr_tag(tag)))
        || (tag.eq_ignore_ascii_case("InputDispatcher")
            && level >= LogLevel::Warn
            && message.contains("Application is not responding:"))
    {
        return Some(CrashKind::Anr);
    }

    // 2. Native Crash（tombstone 分隔线、debuggerd 指纹头、信号崩溃、Scudo/JNI/FORTIFY/Abort 以及 iOS/Darwin 崩溃）
    let is_debugger_tag = tag.eq_ignore_ascii_case("DEBUG")
        || tag.eq_ignore_ascii_case("crash_dump64")
        || tag.eq_ignore_ascii_case("crash_dump32");
    if message.contains("*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***")
        || (is_debugger_tag && message.contains("Build fingerprint:"))
        || message.contains("*** Terminating app due to uncaught exception")
        || message.contains("EXC_BAD_ACCESS")
        || message.contains("EXC_CRASH")
        || message.contains("EXC_BREAKPOINT")
        || message.contains("Termination Reason:")
        || message.contains("BUG IN CLIENT OF")
        || (level >= LogLevel::Error
            && (FATAL_SIGNAL_RE.is_match(message)
                || message.contains("Scudo ERROR:")
                || message.contains("JNI DETECTED ERROR IN APPLICATION")
                || message.contains("FORTIFY:")
                || message.contains("Fatal error:")
                || message.contains("Precondition failed:")
                || message.contains("Assertion failed:")
                || (is_native_runtime_tag(tag) && message.contains("Abort message:"))))
    {
        return Some(CrashKind::NativeCrash);
    }

    // 3. Java Crash（未捕获异常）
    if level >= LogLevel::Error
        && (message.contains("FATAL EXCEPTION:")
            || (tag.eq_ignore_ascii_case("AndroidRuntime") && message.contains("FATAL EXCEPTION")))
    {
        return Some(CrashKind::JavaCrash);
    }

    None
}

/// 根据日志 Tag、级别与正文内容启发式判定该条日志是否属于崩溃/ANR 以及是否包含堆栈。
/// 返回 `(is_crash, is_stacktrace)`；注意一旦判定为崩溃，也会同步置位 `is_stacktrace`，
/// 以便前端的异常筛选与堆栈跳转导航行为保持一致。
pub fn detect_crash_and_stack(tag: &str, level: LogLevel, message: &str) -> (bool, bool) {
    let is_stacktrace = STACKTRACE_LINE_RE.is_match(message);
    let is_crash = detect_crash_kind(tag, level, message).is_some();
    (is_crash, is_stacktrace || is_crash)
}

/// 组装状态机中尚未提交的挂起日志头部及其累积的正文行缓冲。
#[derive(Debug)]
struct PendingHeader {
    timestamp_sec: i64,
    timestamp_nanos: u32,
    pid: u32,
    tid: u32,
    level: LogLevel,
    tag: String,
    message: String,
    has_lines: bool,
    /// 暂存的连续空行计数：由于 `-v long` 用空行分隔条目但正文内部也可能自带空行，
    /// 需延迟到后续遇到非空行时再补回 `message`，或在空闲超时/下个头行到来时作为结束分隔符丢弃。
    trailing_empty_lines: usize,
    buffer: String,
}

/// 面向 `adb logcat -v long -v epoch` 的增量逐行组装器（状态机）。
/// 负责将跨越多行的日志正文、空行与环形缓冲区切换标记归并成完整的 `LogEntry`。
#[derive(Debug, Default)]
pub struct LogcatStreamAssembler {
    /// 当前正在接收正文的日志记录
    pending: Option<PendingHeader>,
    /// 当前激活的 logcat 环形缓冲区名称（如 `main`、`crash`）
    current_buffer: String,
}

impl LogcatStreamAssembler {
    /// 向状态机喂入一行原始 logcat 输出。
    /// 若该行标志着上一条挂起日志结束（例如遇到了新的头行或缓冲区切换行），则返回组装完成的上一条 `LogEntry`；否则返回 `None`。
    pub fn push_line(&mut self, raw_line: &str) -> Option<LogEntry> {
        // 统一剥离 Windows/ADB 可能带来的 `\r` 回车符
        let line = raw_line.trim_end_matches('\r');

        // 1. 识别到新日志头行：先提交上一条挂起记录，再开启新的 PendingHeader
        if let Some((sec, nanos, pid, tid, level, tag)) = parse_epoch_header(line) {
            let emitted = self.flush();
            self.pending = Some(PendingHeader {
                timestamp_sec: sec,
                timestamp_nanos: nanos,
                pid,
                tid,
                level,
                tag,
                message: String::new(),
                has_lines: false,
                trailing_empty_lines: 0,
                buffer: self.current_buffer.clone(),
            });
            return emitted;
        }

        // 2. 识别缓冲区切换标记行：先提交旧缓冲区的挂起记录，再更新当前所属缓冲区名称
        if let Some(name) = line
            .strip_prefix("--------- beginning of ")
            .or_else(|| line.strip_prefix("--------- switch to "))
        {
            let emitted = self.flush();
            self.current_buffer = name.trim().to_string();
            return emitted;
        }

        // 3. 普通正文行处理：空行先计数暂存，遇到后续非空行时再补回，确保消息内部的空行不丢失而末尾分隔空行被自然剔除；
        // 对单条待提交消息体与连续空行施加 4 MiB 硬上限，防止异常输出击穿环形缓冲上限。
        const MAX_PENDING_MESSAGE_BYTES: usize = 4 * 1024 * 1024;
        if let Some(ref mut p) = self.pending {
            if line.is_empty() {
                if p.message.len().saturating_add(p.trailing_empty_lines)
                    < MAX_PENDING_MESSAGE_BYTES
                {
                    p.trailing_empty_lines += 1;
                }
            } else {
                let remaining = MAX_PENDING_MESSAGE_BYTES.saturating_sub(p.message.len());
                let emit_newlines = p.trailing_empty_lines.min(remaining);
                for _ in 0..emit_newlines {
                    if p.has_lines {
                        p.message.push('\n');
                    }
                    p.has_lines = true;
                }
                p.trailing_empty_lines = 0;
                if p.message.len() < MAX_PENDING_MESSAGE_BYTES {
                    if p.has_lines {
                        p.message.push('\n');
                    }
                    let budget = MAX_PENDING_MESSAGE_BYTES.saturating_sub(p.message.len());
                    if line.len() <= budget {
                        p.message.push_str(line);
                    } else {
                        let mut end = budget;
                        while end > 0 && !line.is_char_boundary(end) {
                            end -= 1;
                        }
                        p.message.push_str(&line[..end]);
                    }
                    p.has_lines = true;
                }
            }
        }
        None
    }

    /// 当当前挂起条目末尾至少出现一个空行（说明 `adb logcat -v long` 已结束该条输出并进入流空闲等待）时，
    /// 立即将其提交产出，避免最后一条日志滞留在状态机中无法实时显示。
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

    /// 强制提交当前挂起的日志条目（即使尚未遇到下一个头行或尾部空行），常用于流结束或重连清理阶段。
    pub fn flush(&mut self) -> Option<LogEntry> {
        let p = self.pending.take()?;
        let message = p.message;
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

/// 获取当前本地系统时间对应的 `(Unix 秒, 纳秒)` 时间戳，用于生成系统提示或进程生命周期条目。
pub fn now_epoch() -> (i64, u32) {
    let now = Local::now();
    (now.timestamp(), now.timestamp_subsec_nanos())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试标准 `-v long -v epoch` 头行的时间戳、PID/TID、级别与 Tag 解析。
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

    /// 测试包含空格的 Tag（如 `Android Runtime`）在解析时不会在第一个空格处被截断。
    #[test]
    fn test_parse_epoch_header_tag_with_spaces() {
        let line = "[ 1700000000.005  9435:9518 E/Android Runtime ]";
        let parsed = parse_epoch_header(line).expect("should parse");
        assert_eq!(parsed.4, LogLevel::Error);
        assert_eq!(parsed.5, "Android Runtime");
    }

    /// 测试多行堆栈日志的组装、空闲刷新提交及 Java 崩溃/堆栈标记识别。
    #[test]
    fn test_assembler_multiline_and_crash() {
        let mut asm = LogcatStreamAssembler::default();
        assert!(
            asm.push_line("[ 1700000000.123 100: 100 E/AndroidRuntime ]")
                .is_none()
        );
        assert!(asm.push_line("FATAL EXCEPTION: main").is_none());
        assert!(
            asm.push_line("\tat com.demo.MainActivity.onCreate(MainActivity.kt:42)")
                .is_none()
        );
        assert!(asm.push_line("").is_none());
        let entry = asm.flush_if_idle().expect("should flush when idle");
        assert!(entry.is_crash);
        assert!(entry.is_stacktrace);
        assert_eq!(entry.line_count, 2);
        assert!(entry.message.contains("MainActivity.kt:42"));
    }

    /// 测试状态机在遇到 `beginning of` / `switch to` 标记时能正确追踪并切换日志所属缓冲区名称。
    #[test]
    fn test_assembler_tracks_buffer() {
        let mut asm = LogcatStreamAssembler::default();
        assert!(asm.push_line("--------- beginning of crash").is_none());
        assert!(
            asm.push_line("[ 1700000000.123 100: 100 E/AndroidRuntime ]")
                .is_none()
        );
        assert!(asm.push_line("boom").is_none());
        assert!(asm.push_line("").is_none());
        let first = asm
            .push_line("--------- switch to main")
            .expect("flushes pending");
        assert_eq!(first.buffer, "crash");
        assert!(asm.push_line("[ 1700000001.000 100: 100 I/Tag ]").is_none());
        assert!(asm.push_line("hello").is_none());
        let second = asm.flush().expect("entry");
        assert_eq!(second.buffer, "main");
    }

    /// 测试旧设备 `adb logcat -v long`（`MM-DD HH:MM:SS.mmm`）回退头行格式的解析。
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

    /// 测试 1 月初解析 12 月底 `-v long` 日志时会正确回退到上一年。
    #[test]
    fn test_parse_mm_dd_time_year_rollover() {
        let now_ndt = NaiveDate::from_ymd_opt(2026, 1, 1)
            .unwrap()
            .and_hms_opt(0, 5, 0)
            .unwrap();
        let now = Local.from_local_datetime(&now_ndt).earliest().unwrap();
        let (ts, nanos) = parse_mm_dd_time_with_now("12-31", "23:59:50.123", now).unwrap();
        let expected_ndt = NaiveDate::from_ymd_opt(2025, 12, 31)
            .unwrap()
            .and_hms_nano_opt(23, 59, 50, 123_000_000)
            .unwrap();
        let expected = Local.from_local_datetime(&expected_ndt).earliest().unwrap();
        assert_eq!(ts, expected.timestamp());
        assert_eq!(nanos, 123_000_000);
    }

    /// 测试 ANR（Warn 级别 ActivityManager）、Native Fatal signal 崩溃与普通信息日志的区分识别。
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

    /// 测试 `detect_crash_kind` 对 Java Crash、各类 Native Crash、ANR 及误报过滤的精确判定。
    #[test]
    fn test_detect_crash_kind_variants_and_false_positives() {
        // CrashKind 字符串协议检查
        assert_eq!(CrashKind::JavaCrash.as_str(), "java_crash");
        assert_eq!(CrashKind::NativeCrash.as_str(), "native_crash");
        assert_eq!(CrashKind::Anr.as_str(), "anr");

        // Java Crash
        assert_eq!(
            detect_crash_kind(
                "AndroidRuntime",
                LogLevel::Error,
                "FATAL EXCEPTION: main\njava.lang.IllegalStateException: bad"
            ),
            Some(CrashKind::JavaCrash)
        );
        assert_eq!(
            detect_crash_kind(
                "AndroidRuntime",
                LogLevel::Error,
                "FATAL EXCEPTION in worker thread"
            ),
            Some(CrashKind::JavaCrash)
        );

        // Native Crash
        assert_eq!(
            detect_crash_kind(
                "libc",
                LogLevel::Assert,
                "Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR)"
            ),
            Some(CrashKind::NativeCrash)
        );
        assert_eq!(
            detect_crash_kind(
                "scudo",
                LogLevel::Error,
                "Scudo ERROR: corrupted chunk header at address 0x1234"
            ),
            Some(CrashKind::NativeCrash)
        );
        assert_eq!(
            detect_crash_kind(
                "art",
                LogLevel::Assert,
                "JNI DETECTED ERROR IN APPLICATION: jclass is invalid"
            ),
            Some(CrashKind::NativeCrash)
        );
        assert_eq!(
            detect_crash_kind(
                "libc",
                LogLevel::Assert,
                "FORTIFY: pthread_mutex_lock called on a destroyed mutex"
            ),
            Some(CrashKind::NativeCrash)
        );
        assert_eq!(
            detect_crash_kind(
                "DEBUG",
                LogLevel::Info,
                "Build fingerprint: 'google/panther/panther:14/AP2A/123:user/release-keys'"
            ),
            Some(CrashKind::NativeCrash)
        );
        assert_eq!(
            detect_crash_kind(
                "crash_dump64",
                LogLevel::Info,
                "Build fingerprint: 'google/panther/panther:14/AP2A/123:user/release-keys'"
            ),
            Some(CrashKind::NativeCrash)
        );
        assert_eq!(
            detect_crash_kind(
                "libc",
                LogLevel::Error,
                "Abort message: 'Check failed: ptr != nullptr'"
            ),
            Some(CrashKind::NativeCrash)
        );
        // iOS / Darwin 崩溃应归类为 NativeCrash 而非误落回 JavaCrash
        assert_eq!(
            detect_crash_kind(
                "MyApp",
                LogLevel::Error,
                "*** Terminating app due to uncaught exception 'NSRangeException'"
            ),
            Some(CrashKind::NativeCrash)
        );
        assert_eq!(
            detect_crash_kind("ReportCrash", LogLevel::Error, "EXC_BAD_ACCESS (SIGSEGV)"),
            Some(CrashKind::NativeCrash)
        );
        assert_eq!(
            detect_crash_kind(
                "MyApp",
                LogLevel::Error,
                "Fatal error: Unexpectedly found nil while unwrapping"
            ),
            Some(CrashKind::NativeCrash)
        );
        assert_eq!(
            detect_crash_kind("MyApp", LogLevel::Info, "Fatal error: user typed text"),
            None
        );

        // ANR
        assert_eq!(
            detect_crash_kind(
                "AnrHelper",
                LogLevel::Warn,
                "ANR in com.foo (com.foo/.MainActivity)"
            ),
            Some(CrashKind::Anr)
        );
        assert_eq!(
            detect_crash_kind(
                "InputDispatcher",
                LogLevel::Error,
                "Application is not responding: Window{abc u0 com.foo/.MainActivity}"
            ),
            Some(CrashKind::Anr)
        );
        assert_eq!(
            detect_crash_kind(
                "InputDispatcher",
                LogLevel::Warn,
                "Application is not responding: AppWindowToken{def}"
            ),
            Some(CrashKind::Anr)
        );

        // 非崩溃误报过滤
        assert_eq!(
            detect_crash_kind("MyTag", LogLevel::Error, "Fatal signal test"),
            None
        );
        assert_eq!(detect_crash_kind("MyTag", LogLevel::Info, "ANR in "), None);
        assert_eq!(detect_crash_kind("MyTag", LogLevel::Error, "ANR in "), None);
        assert_eq!(
            detect_crash_kind(
                "InputDispatcher",
                LogLevel::Info,
                "Application is not responding: ignored info"
            ),
            None
        );
        assert_eq!(
            detect_crash_kind("MyApp", LogLevel::Error, "Abort message: non-native tag"),
            None
        );
        assert_eq!(
            detect_crash_kind("libc", LogLevel::Info, "Abort message: info level"),
            None
        );
    }

    #[test]
    fn test_mm_dd_time_handles_previous_leap_day() {
        let now = Local
            .from_local_datetime(
                &NaiveDate::from_ymd_opt(2025, 1, 2)
                    .unwrap()
                    .and_hms_opt(12, 0, 0)
                    .unwrap(),
            )
            .earliest()
            .unwrap();
        let (ts, nanos) = resolve_mm_dd_time_with_now(2, 29, 8, 30, 0, 500, now)
            .expect("2024-02-29 should resolve from 2025-01-02");
        assert_eq!(nanos, 500);
        let expected = local_naive_to_timestamp(
            NaiveDate::from_ymd_opt(2024, 2, 29)
                .unwrap()
                .and_hms_opt(8, 30, 0)
                .unwrap(),
        );
        assert_eq!(ts, expected);
    }
}
