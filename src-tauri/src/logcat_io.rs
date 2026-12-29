//! 日志文件导入与导出模块，支持 Android Studio 兼容的 `.logcat` JSON 格式以及纯文本日志格式。

use crate::models::{DeviceInfo, EntryType, LogEntry, LogLevel};
use crate::parser::{
    LogcatStreamAssembler, detect_crash_and_stack, local_naive_to_timestamp, parse_epoch_header,
};
use chrono::{DateTime, Datelike, Local, NaiveDate, NaiveDateTime, NaiveTime};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::LazyLock;

/// `.logcat` JSON 文件的顶层文档结构，兼容 Android Studio 导出格式。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogcatFileDocument {
    /// 文件元信息（设备、过滤条件、工程包名列表等）
    #[serde(default)]
    pub metadata: Option<LogcatFileMetadata>,
    /// 日志消息数组
    pub logcat_messages: Vec<LogcatFileMessage>,
}

/// `.logcat` 文件元数据。
#[derive(Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LogcatFileMetadata {
    /// 录制日志时的设备信息
    #[serde(default)]
    pub device: Option<LogcatFileDevice>,
    /// 导出时生效的查询过滤表达式
    #[serde(default)]
    pub filter: Option<String>,
    /// 关联的 Android 工程包名列表
    #[serde(default)]
    pub project_application_ids: Vec<String>,
}

/// `.logcat` 元数据中记录的设备快照信息。
#[derive(Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LogcatFileDevice {
    /// 设备型号
    #[serde(default)]
    pub model: String,
    /// 设备序列号
    #[serde(default)]
    pub serial: String,
    /// Android 系统版本
    #[serde(default)]
    pub release: String,
    /// API Level
    #[serde(default)]
    pub sdk: Option<u32>,
}

/// `.logcat` 文件中的单条日志记录。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogcatFileMessage {
    /// 日志头信息（级别、PID/TID、包名、Tag、时间戳等）
    pub header: LogcatFileHeader,
    /// 日志正文内容
    pub message: String,
}

/// `.logcat` 单条日志的头信息结构。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogcatFileHeader {
    /// 日志级别大写字符串（如 `"ERROR"`）
    pub log_level: String,
    /// 进程 ID
    pub pid: u32,
    /// 线程 ID
    pub tid: u32,
    /// 可选的用户/应用 UID
    #[serde(default)]
    pub uid: Option<u32>,
    /// Android Studio 使用的应用 ID 字段
    #[serde(default)]
    pub application_id: Option<String>,
    /// 兼容部分工具导出的包名字段
    #[serde(default)]
    pub package_name: Option<String>,
    /// 进程名称
    #[serde(default)]
    pub process_name: Option<String>,
    /// 日志标签
    pub tag: String,
    /// 可选的源缓冲区标识（如 Android `main`/`crash` 或 iOS `app`/`system`/`syslog`）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub buffer: Option<String>,
    /// 时间戳结构
    pub timestamp: LogcatFileTimestamp,
}

/// `.logcat` 日志条目的精确时间戳。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogcatFileTimestamp {
    /// Unix 秒数
    pub seconds: i64,
    /// 纳秒偏移
    pub nanos: u32,
}

/// 借用版 `.logcat` 导出载荷，流式序列化至磁盘，避免 256 MB 级导出全量克隆 `message`/`tag`。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportLogcatDocument<'a> {
    metadata: Option<ExportLogcatMetadata<'a>>,
    logcat_messages: Vec<ExportLogcatMessage<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportLogcatMetadata<'a> {
    device: Option<ExportLogcatDevice<'a>>,
    filter: Option<&'a str>,
    project_application_ids: &'a [String],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportLogcatDevice<'a> {
    model: &'a str,
    serial: &'a str,
    release: &'a str,
    sdk: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportLogcatMessage<'a> {
    header: ExportLogcatHeader<'a>,
    message: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportLogcatHeader<'a> {
    log_level: &'a str,
    pid: u32,
    tid: u32,
    uid: Option<u32>,
    application_id: Option<&'a str>,
    package_name: Option<&'a str>,
    process_name: Option<&'a str>,
    tag: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    buffer: Option<&'a str>,
    timestamp: LogcatFileTimestamp,
}

/// 将日志条目切片流式导出为 Android Studio 兼容的 `.logcat` JSON 文件。
/// 参数 `path` 为目标文件路径，`device` 为可选设备元信息，`filter` 为当前查询表达式，`project_ids` 为工程包名，`entries` 为待导出日志引用列表。
/// 返回成功写入的日志条数；注意点：会自动过滤掉进程启停横幅和系统提示条目，仅保留真实 `EntryType::Log`。
pub fn export_logcat_json(
    path: &Path,
    device: Option<&DeviceInfo>,
    filter: &str,
    project_ids: Vec<String>,
    entries: &[&LogEntry],
) -> Result<usize, String> {
    use std::io::{BufWriter, Write};
    let messages: Vec<ExportLogcatMessage<'_>> = entries
        .iter()
        // 仅导出真实日志条目，避免将进程分隔横幅等 UI 辅助行写入标准 .logcat 文件
        .filter(|e| e.entry_type == EntryType::Log)
        .map(|e| ExportLogcatMessage {
            header: ExportLogcatHeader {
                log_level: e.level.as_logcat_json_str(),
                pid: e.pid,
                tid: e.tid,
                uid: e.uid,
                application_id: (!e.package_name.is_empty()).then_some(e.package_name.as_str()),
                package_name: (!e.package_name.is_empty()).then_some(e.package_name.as_str()),
                process_name: (!e.process_name.is_empty()).then_some(e.process_name.as_str()),
                tag: e.tag.as_str(),
                buffer: (!e.buffer.is_empty()).then_some(e.buffer.as_str()),
                timestamp: LogcatFileTimestamp {
                    seconds: e.timestamp_sec,
                    nanos: e.timestamp_nanos,
                },
            },
            message: e.message.as_str(),
        })
        .collect();
    let count = messages.len();
    let doc = ExportLogcatDocument {
        metadata: Some(ExportLogcatMetadata {
            device: device.map(|d| ExportLogcatDevice {
                model: d.model.as_str(),
                serial: d.serial.as_str(),
                release: d.android_version.as_str(),
                sdk: d.api_level,
            }),
            filter: Some(filter),
            project_application_ids: &project_ids,
        }),
        logcat_messages: messages,
    };
    let file = std::fs::File::create(path).map_err(|e| format!("Failed to create file: {e}"))?;
    let mut writer = BufWriter::with_capacity(64 * 1024, file);
    serde_json::to_writer_pretty(&mut writer, &doc)
        .map_err(|e| format!("Failed to serialize .logcat JSON: {e}"))?;
    writer
        .flush()
        .map_err(|e| format!("Failed to flush .logcat JSON: {e}"))?;
    Ok(count)
}

/// 最大允许导入的单个离线日志文件体积（256 MB），防止误选超大文件导致 OOM。
const MAX_IMPORT_FILE_BYTES: u64 = 256 * 1024 * 1024;

/// 将日志条目流式导出为人类可读的纯文本 `.txt` / `.log` 文件。
/// 参数 `path` 为输出路径，`entries` 为待导出条目切片；返回导出的总行数（含进程启停和系统提示行）。
pub fn export_plain_text(path: &Path, entries: &[&LogEntry]) -> Result<usize, String> {
    use std::io::{BufWriter, Write};
    let file =
        std::fs::File::create(path).map_err(|e| format!("Failed to create text file: {e}"))?;
    let mut writer = BufWriter::with_capacity(64 * 1024, file);
    for e in entries {
        let ts = format_epoch_local(e.timestamp_sec, e.timestamp_nanos);
        let write_res = match e.entry_type {
            EntryType::ProcessStarted | EntryType::ProcessEnded | EntryType::SystemNotice => {
                writeln!(writer, "{ts}  {}", e.message)
            }
            EntryType::Log => {
                let pkg = if e.package_name.is_empty() {
                    "?"
                } else {
                    &e.package_name
                };
                let tag = if e.tag.trim().is_empty() {
                    "-"
                } else {
                    e.tag.trim()
                };
                writeln!(
                    writer,
                    "{ts}  {}-{}  {}  {}  {}  {}",
                    e.pid,
                    e.tid,
                    tag,
                    pkg,
                    e.level.short_letter(),
                    e.message
                )
            }
        };
        write_res.map_err(|err| format!("Failed to write text file: {err}"))?;
    }
    writer
        .flush()
        .map_err(|e| format!("Failed to flush text file: {e}"))?;
    Ok(entries.len())
}

/// 以有界方式读取本地普通文件，校验 `is_file()` 并使用 `Read::take` 防止命名管道挂起或并发暴涨导致 OOM。
pub(crate) fn read_regular_file_bounded(
    path: &Path,
    max_bytes: u64,
    too_large_msg: &str,
) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let file = std::fs::File::open(path).map_err(|e| format!("Failed to open file: {e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed to stat file: {e}"))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".to_string());
    }
    if meta.len() > max_bytes {
        return Err(too_large_msg.to_string());
    }
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(4 * 1024 * 1024));
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read file: {e}"))?;
    if bytes.len() as u64 > max_bytes {
        return Err(too_large_msg.to_string());
    }
    Ok(bytes)
}

/// 离线纯文本日志单条消息正文的最大字节上限（4 MiB，与实时流 `MAX_PENDING_MESSAGE_BYTES` 对齐），
/// 防止畸形大文本无限续行拼接导致 IPC 内存尖峰与前端冻结。
const MAX_OFFLINE_ENTRY_MESSAGE_BYTES: usize = 4 * 1024 * 1024;
const OFFLINE_TRUNCATED_SUFFIX: &str = "\n... [truncated]";

/// 从磁盘读取并自动识别 `.logcat` JSON 或常见纯文本日志格式（`.txt`/`.log`）。
///
/// 非 JSON 纯文本采用 `BufReader` 逐行流式解析，避免 256 MB 大文件同时持有原始字节与完整字符串副本导致 3~4x 峰值内存。
pub fn import_logcat_auto(
    path: &Path,
) -> Result<(Option<LogcatFileMetadata>, Vec<LogEntry>), String> {
    use std::io::{BufReader, Read, Seek, SeekFrom};
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if ext == "logcat" || ext == "json" {
        return import_logcat_json(path);
    }

    let mut file = std::fs::File::open(path).map_err(|e| format!("Failed to open file: {e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed to stat file: {e}"))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".to_string());
    }
    if meta.len() > MAX_IMPORT_FILE_BYTES {
        return Err("Log file is too large (> 256 MB)".to_string());
    }

    // 窥视文件头前 256 字节（跳过 UTF-8 BOM 与空白），仅在以 `{` 开头时尝试按 `.logcat` JSON 解析
    let mut head = [0u8; 256];
    let n = file
        .read(&mut head)
        .map_err(|e| format!("Failed to read file header: {e}"))?;
    let head_slice = head[..n]
        .strip_prefix(&[0xEF, 0xBB, 0xBF])
        .unwrap_or(&head[..n]);
    let looks_like_json = head_slice
        .iter()
        .copied()
        .find(|b| !b.is_ascii_whitespace())
        == Some(b'{');
    if looks_like_json {
        let bytes = read_regular_file_bounded(
            path,
            MAX_IMPORT_FILE_BYTES,
            "Log file is too large (> 256 MB)",
        )?;
        let raw = String::from_utf8_lossy(&bytes);
        let trimmed = raw.trim_start_matches('\u{feff}').trim_start();
        if let Ok(parsed) = parse_logcat_json_str(trimmed) {
            return Ok(parsed);
        }
        return Ok((
            None,
            parse_plain_text_logcat(raw.trim_start_matches('\u{feff}')),
        ));
    }

    file.seek(SeekFrom::Start(0))
        .map_err(|e| format!("Failed to rewind file: {e}"))?;
    let reader = BufReader::with_capacity(
        64 * 1024,
        file.take(MAX_IMPORT_FILE_BYTES.saturating_add(1)),
    );
    let entries = parse_plain_text_logcat_reader(reader, MAX_IMPORT_FILE_BYTES)?;
    Ok((None, entries))
}

/// 解析 Logcat Studio 导出格式：`YYYY-MM-DD HH:MM:SS.mmm  PID-TID  Tag  Pkg  L  Message`（列间隔严格双空格，Tag 仅允许单词间单空格）
static STUDIO_TXT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([0-9]{4}-[0-9]{2}-[0-9]{2})\s+([0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?)\s{2,}([0-9]+)-([0-9]+)\s{2,}(\S+(?: \S+)*)\s{2,}(\S+)\s{2,}([VDIWEAF])(?:\s{2,}(.*))?$")
        .expect("valid studio txt regex")
});

/// 兼容单空格分隔的 Android Studio / 旧版 `.txt` 导出格式（以及列宽收缩至单空格的行）
static STUDIO_TXT_SINGLE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([0-9]{4}-[0-9]{2}-[0-9]{2})\s+([0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?)\s+([0-9]+)-([0-9]+)\s+(\S+)\s+(\S+)\s+([VDIWEAF])(?:\s+(.*))?$")
        .expect("valid studio single txt regex")
});

/// 解析 `adb logcat -v threadtime`（可选带年份）：`[YYYY-]MM-DD HH:MM:SS.mmm PID TID L Tag: Message`
static THREADTIME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:([0-9]{4})-)?([0-9]{2}-[0-9]{2})\s+([0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?)\s+([0-9]+)\s+([0-9]+)\s+([VDIWEAF])\s+([^:]+):\s?(.*)$")
        .expect("valid threadtime regex")
});

/// 解析 `adb logcat -v time`：`[YYYY-]MM-DD HH:MM:SS.mmm L/Tag(PID): Message`
static TIME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:([0-9]{4})-)?([0-9]{2}-[0-9]{2})\s+([0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?)\s+([VDIWEAF])/([^(]+)\(\s*([0-9]+)\):\s?(.*)$")
        .expect("valid time regex")
});

/// 解析 `adb logcat -v brief`：`L/Tag(PID): Message`
static BRIEF_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([VDIWEAF])/([^(]+)\(\s*([0-9]+)\):\s?(.*)$").expect("valid brief regex")
});

/// 解析 Tencent Mars Xlog 文本行：`[I][2026-12-19 +8.0 12:00:00.123][1234, 5678*][Tag][file, func, line][msg`
/// 捕获组索引：`[1]=level, [2]=date, [3]=tz_opt, [4]=time, [5]=pid, [6]=tid, [7]=tag, [8]=tail`。
/// 注意：不在正则中贪婪吞掉 `[Tag]` 后的首个 `[...]`，改由 [`strip_xlog_optional_loc_and_brackets`] 仅在紧跟 `[` 时剥离可选 `[file, func, line]`。
static MARS_XLOG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^\[([VDIWEAF])\]\[([0-9]{4}-[0-9]{2}-[0-9]{2})\s+(?:([+-][0-9]+(?:\.[0-9]+)?)\s+)?([0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?)\]\[([0-9]+),\s*([0-9]+)\*?\]\[([^\]]*)\](.*)$",
    )
    .expect("valid mars xlog regex")
});

/// 按 Mars Xlog 头部携带的时区偏移（如 `+8.0`、`-5.0`、`+5.5`）换算精确 UTC `(Unix 秒, 纳秒)`；
/// 若未携带时区偏移则回退 `parse_local_datetime`。
fn parse_xlog_datetime(
    year_str: &str,
    mm_dd: &str,
    tz_opt: Option<&str>,
    hms_frac: &str,
) -> Option<(i64, u32)> {
    let Some(tz_raw) = tz_opt else {
        return parse_local_datetime(Some(year_str), mm_dd, hms_frac);
    };
    let hours: f64 = tz_raw.parse().ok()?;
    let offset_secs = (hours * 3600.0).round() as i32;
    if !(-86_399..=86_399).contains(&offset_secs) {
        return parse_local_datetime(Some(year_str), mm_dd, hms_frac);
    }
    let offset = chrono::FixedOffset::east_opt(offset_secs)?;
    let (mm_s, dd_s) = mm_dd.split_once('-')?;
    let year: i32 = year_str.parse().ok()?;
    let month: u32 = mm_s.parse().ok()?;
    let day: u32 = dd_s.parse().ok()?;
    let (hms_s, frac_s) = match hms_frac.split_once('.') {
        Some((h, f)) => (h, f),
        None => (hms_frac, ""),
    };
    let mut it = hms_s.split(':');
    let hour: u32 = it.next()?.parse().ok()?;
    let min: u32 = it.next()?.parse().ok()?;
    let sec: u32 = it.next()?.parse().ok()?;
    let mut padded = String::with_capacity(9);
    for c in frac_s.chars().take(9) {
        if c.is_ascii_digit() {
            padded.push(c);
        }
    }
    while padded.len() < 9 {
        padded.push('0');
    }
    let nanos: u32 = padded.parse().unwrap_or(0);
    let date = NaiveDate::from_ymd_opt(year, month, day)?;
    let time = NaiveTime::from_hms_nano_opt(hour, min, sec, nanos)?;
    let ndt = NaiveDateTime::new(date, time);
    let dt = ndt.and_local_timezone(offset).single()?;
    Some((dt.timestamp(), nanos))
}

/// 先按需剥离 Mars Xlog 可选的 `[file, func, line]` 定位段（仅当其内部不含 `[` 且紧随下一个 `[` 时视为定位段），
/// 再调用 [`strip_xlog_message_brackets`] 剥离正文外框括号；避免无定位段的 `[Tag][hello world]` 被误吞为空串。
fn strip_xlog_optional_loc_and_brackets(raw: &str) -> &str {
    let trimmed = raw.trim_start();
    let msg_raw = if let Some(after_open) = trimmed.strip_prefix('[')
        && let Some(close_idx) = after_open.find(']')
        && !after_open[..close_idx].contains('[')
        && after_open[close_idx + 1..].starts_with('[')
    {
        &after_open[close_idx + 1..]
    } else {
        trimmed
    };
    strip_xlog_message_brackets(msg_raw)
}

/// 剥离 Mars Xlog 正文外框括号：
/// - 标准 Mars Xlog 正文仅有前导 `[` 无闭合 `]`（如 `[[{"id":1}]`、`[tags=[a,b]`），此时只剥离单个前导 `[` 保留正文末尾 `]`；
/// - 仅当同时满足以 `[` 开头、以 `]` 结尾，且内部剩余字符的 `[`/`]` 嵌套深度全程 `>= 0` 且结束为 `0`（确认为自定义外层成对包裹，如 `[hello world]`）时，才一并剥离尾 `]`。
fn strip_xlog_message_brackets(msg_raw: &str) -> &str {
    let Some(inner) = msg_raw.strip_prefix('[') else {
        return msg_raw;
    };
    if let Some(without_tail) = inner.strip_suffix(']') {
        let mut depth: i32 = 0;
        let mut balanced = true;
        for ch in without_tail.chars() {
            match ch {
                '[' => depth += 1,
                ']' => {
                    depth -= 1;
                    if depth < 0 {
                        balanced = false;
                        break;
                    }
                }
                _ => {}
            }
        }
        if balanced && depth == 0 {
            return without_tail;
        }
    }
    inner
}

/// 按 UTF-8 字符边界有界追加离线纯文本续行，超出 `MAX_OFFLINE_ENTRY_MESSAGE_BYTES` 后附一次截断标记并忽略后续续行。
fn append_bounded_continuation(msg: &mut String, line: &str) {
    if msg.len() >= MAX_OFFLINE_ENTRY_MESSAGE_BYTES {
        return;
    }
    let needed = 1 + line.len();
    if msg.len() + needed <= MAX_OFFLINE_ENTRY_MESSAGE_BYTES {
        msg.push('\n');
        msg.push_str(line);
        return;
    }
    let budget = MAX_OFFLINE_ENTRY_MESSAGE_BYTES
        .saturating_sub(msg.len())
        .saturating_sub(OFFLINE_TRUNCATED_SUFFIX.len());
    if budget > 1 {
        msg.push('\n');
        let mut take = budget - 1;
        while take > 0 && !line.is_char_boundary(take) {
            take -= 1;
        }
        if take > 0 {
            msg.push_str(&line[..take]);
        }
    }
    if !msg.ends_with(OFFLINE_TRUNCATED_SUFFIX) {
        msg.push_str(OFFLINE_TRUNCATED_SUFFIX);
    }
}

/// 将可选年份的日期和时间字符串解析为 `(Unix 秒, 纳秒)`。
fn parse_local_datetime(year_opt: Option<&str>, mm_dd: &str, hms_frac: &str) -> Option<(i64, u32)> {
    let (mm_s, dd_s) = mm_dd.split_once('-')?;
    let month: u32 = mm_s.parse().ok()?;
    let day: u32 = dd_s.parse().ok()?;
    let now = Local::now();
    let explicit_year = year_opt.is_some();
    let mut year: i32 = match year_opt {
        Some(y) => y.parse().ok()?,
        None => now.year(),
    };
    let (hms_s, frac_s) = match hms_frac.split_once('.') {
        Some((h, f)) => (h, f),
        None => (hms_frac, ""),
    };
    let mut it = hms_s.split(':');
    let hour: u32 = it.next()?.parse().ok()?;
    let min: u32 = it.next()?.parse().ok()?;
    let sec: u32 = it.next()?.parse().ok()?;
    let mut padded = String::with_capacity(9);
    for c in frac_s.chars().take(9) {
        if c.is_ascii_digit() {
            padded.push(c);
        }
    }
    while padded.len() < 9 {
        padded.push('0');
    }
    let nanos: u32 = padded.parse().unwrap_or(0);
    let mut date = match NaiveDate::from_ymd_opt(year, month, day) {
        Some(d) => d,
        // 非闰年导入上一年闰日 `02-29` 无年份日志时回退至 `year - 1`
        None if !explicit_year && month == 2 && day == 29 => {
            year -= 1;
            NaiveDate::from_ymd_opt(year, month, day)?
        }
        None => return None,
    };
    let time = NaiveTime::from_hms_nano_opt(hour, min, sec, nanos)?;
    // 未携带年份时做跨年回退：若组合时间超前当前时间 >1 天（常见于 1 月导入去年 12 月日志），回退一年
    if !explicit_year {
        let candidate = NaiveDateTime::new(date, time);
        let cand_ts = local_naive_to_timestamp(candidate);
        if cand_ts > now.timestamp() + 86_400
            && let Some(prev_year_date) = NaiveDate::from_ymd_opt(year - 1, month, day)
        {
            date = prev_year_date;
        }
    }
    let ndt = NaiveDateTime::new(date, time);
    let ts = local_naive_to_timestamp(ndt);
    Some((ts, nanos))
}

/// 解析多种常见纯文本 Android Logcat 日志（兼容 `long`、`threadtime`、`time`、`brief`、Mars Xlog 及本工具导出 `.txt`）。
/// 无法识别头行的连续文本会自动有界拼接为上一条日志的多行正文，保持异常堆栈完整性。
pub fn parse_plain_text_logcat(raw: &str) -> Vec<LogEntry> {
    parse_plain_text_logcat_reader(std::io::Cursor::new(raw.as_bytes()), u64::MAX)
        .unwrap_or_default()
}

/// 基于 `BufRead` 的流式纯文本日志解析实现，避免导入大文件时整文件驻留内存。
fn parse_plain_text_logcat_reader<R: std::io::BufRead>(
    mut reader: R,
    max_bytes: u64,
) -> Result<Vec<LogEntry>, String> {
    // 先预读最多 40 行用于探测 `-v long` 格式，其余直接流式消费
    let mut probe_lines: Vec<String> = Vec::with_capacity(40);
    let mut total_read: u64 = 0;
    let mut line_buf: Vec<u8> = Vec::with_capacity(1024);
    let mut is_first_line = true;

    let read_next_line = |reader: &mut R,
                          line_buf: &mut Vec<u8>,
                          total_read: &mut u64,
                          is_first_line: &mut bool|
     -> Result<Option<String>, String> {
        // 单行超限时及时回收过大缓冲区，避免某条巨型单行后长期占用高水位堆内存
        if line_buf.capacity() > 64 * 1024 {
            line_buf.clear();
            line_buf.shrink_to(4096);
        } else {
            line_buf.clear();
        }
        let mut saw_any = false;
        let mut truncated = false;
        let cap_limit =
            MAX_OFFLINE_ENTRY_MESSAGE_BYTES.saturating_sub(OFFLINE_TRUNCATED_SUFFIX.len());
        loop {
            let available = reader
                .fill_buf()
                .map_err(|e| format!("Failed to read log line: {e}"))?;
            if available.is_empty() {
                break;
            }
            saw_any = true;
            let (found_nl, consume_len, content_len) =
                match available.iter().position(|&b| b == b'\n') {
                    Some(pos) => (true, pos + 1, pos),
                    None => (false, available.len(), available.len()),
                };
            *total_read = total_read.saturating_add(consume_len as u64);
            if *total_read > max_bytes {
                return Err("Log file is too large (> 256 MB)".to_string());
            }
            if !truncated {
                let remaining = cap_limit.saturating_sub(line_buf.len());
                if content_len <= remaining {
                    line_buf.extend_from_slice(&available[..content_len]);
                } else {
                    if remaining > 0 {
                        line_buf.extend_from_slice(&available[..remaining]);
                    }
                    truncated = true;
                }
            }
            reader.consume(consume_len);
            if found_nl {
                break;
            }
        }
        if !saw_any {
            return Ok(None);
        }
        while !truncated && matches!(line_buf.last(), Some(b'\n' | b'\r')) {
            line_buf.pop();
        }
        if truncated {
            // 丢弃截断点末尾可能残缺的 UTF-8 多字节尾序列（最多 3 字节）
            if let Err(err) = std::str::from_utf8(line_buf)
                && err.error_len().is_none()
                && line_buf.len() - err.valid_up_to() <= 3
            {
                line_buf.truncate(err.valid_up_to());
            }
        }
        let mut s = String::from_utf8_lossy(line_buf).into_owned();
        if *is_first_line {
            *is_first_line = false;
            if let Some(stripped) = s.strip_prefix('\u{feff}') {
                s = stripped.to_string();
            }
        }
        if truncated {
            s.push_str(OFFLINE_TRUNCATED_SUFFIX);
        }
        Ok(Some(s))
    };

    while probe_lines.len() < 40 {
        match read_next_line(
            &mut reader,
            &mut line_buf,
            &mut total_read,
            &mut is_first_line,
        )? {
            Some(line) => probe_lines.push(line),
            None => break,
        }
    }

    // 若文本包含 `-v long` 特征头行，直接复用 `LogcatStreamAssembler` 状态机流式解析
    if probe_lines.iter().any(|l| parse_epoch_header(l).is_some()) {
        let mut asm = LogcatStreamAssembler::default();
        let mut entries = Vec::new();
        for line in probe_lines {
            if let Some(mut e) = asm.push_line(&line) {
                e.id = (entries.len() + 1) as u64;
                entries.push(e);
            }
        }
        while let Some(line) = read_next_line(
            &mut reader,
            &mut line_buf,
            &mut total_read,
            &mut is_first_line,
        )? {
            if let Some(mut e) = asm.push_line(&line) {
                e.id = (entries.len() + 1) as u64;
                entries.push(e);
            }
        }
        if let Some(mut last) = asm.flush() {
            last.id = (entries.len() + 1) as u64;
            entries.push(last);
        }
        return Ok(entries);
    }

    let mut entries: Vec<LogEntry> = Vec::new();
    let mut fallback_lines: Vec<String> = Vec::new();
    let finalize = |e: &mut LogEntry| {
        let (is_crash, is_stack) = detect_crash_and_stack(&e.tag, e.level, &e.message);
        e.is_crash = is_crash;
        e.is_stacktrace = is_stack;
        e.line_count = e.message.lines().count().max(1);
    };

    let push_parsed =
        |entries: &mut Vec<LogEntry>, fallback_lines: &mut Vec<String>, mut entry: LogEntry| {
            // 若文件开头存在未被头行规则匹配的备注/Banner 行，在首个正式头行到达前保留为 INFO 条目，避免静默丢弃
            if entries.is_empty() && !fallback_lines.is_empty() {
                for line in fallback_lines.drain(..) {
                    let mut fb = LogEntry {
                        id: (entries.len() + 1) as u64,
                        entry_type: EntryType::Log,
                        timestamp_sec: 0,
                        timestamp_nanos: 0,
                        pid: 0,
                        tid: 0,
                        uid: None,
                        level: LogLevel::Info,
                        tag: String::new(),
                        package_name: String::new(),
                        process_name: String::new(),
                        message: line,
                        is_crash: false,
                        is_stacktrace: false,
                        line_count: 1,
                        buffer: String::new(),
                    };
                    finalize(&mut fb);
                    entries.push(fb);
                }
            }
            if let Some(prev) = entries.last_mut() {
                finalize(prev);
            }
            entry.id = (entries.len() + 1) as u64;
            entries.push(entry);
        };

    let mut process_line = |line: &str| {
        if line.starts_with("--------- beginning of ") || line.starts_with("--------- switch to ") {
            return;
        }

        if let Some(c) = STUDIO_TXT_RE
            .captures(line)
            .or_else(|| STUDIO_TXT_SINGLE_RE.captures(line))
        {
            let date = &c[1];
            let (year, mm_dd) = date.split_once('-').unwrap_or((date, ""));
            let (ts, nanos) = parse_local_datetime(Some(year), mm_dd, &c[2]).unwrap_or((0, 0));
            let pkg = if &c[6] == "?" { "" } else { &c[6] };
            push_parsed(
                &mut entries,
                &mut fallback_lines,
                LogEntry {
                    id: 0,
                    entry_type: EntryType::Log,
                    timestamp_sec: ts,
                    timestamp_nanos: nanos,
                    pid: c[3].parse().unwrap_or(0),
                    tid: c[4].parse().unwrap_or(0),
                    uid: None,
                    level: LogLevel::from_char(c[7].chars().next().unwrap_or('I')),
                    tag: c[5].trim().to_string(),
                    package_name: pkg.to_string(),
                    process_name: pkg.to_string(),
                    message: c.get(8).map(|m| m.as_str()).unwrap_or("").to_string(),
                    is_crash: false,
                    is_stacktrace: false,
                    line_count: 1,
                    buffer: String::new(),
                },
            );
            return;
        }

        if let Some(c) = THREADTIME_RE.captures(line) {
            let (ts, nanos) =
                parse_local_datetime(c.get(1).map(|m| m.as_str()), &c[2], &c[3]).unwrap_or((0, 0));
            push_parsed(
                &mut entries,
                &mut fallback_lines,
                LogEntry {
                    id: 0,
                    entry_type: EntryType::Log,
                    timestamp_sec: ts,
                    timestamp_nanos: nanos,
                    pid: c[4].parse().unwrap_or(0),
                    tid: c[5].parse().unwrap_or(0),
                    uid: None,
                    level: LogLevel::from_char(c[6].chars().next().unwrap_or('I')),
                    tag: c[7].trim().to_string(),
                    package_name: String::new(),
                    process_name: String::new(),
                    message: c[8].to_string(),
                    is_crash: false,
                    is_stacktrace: false,
                    line_count: 1,
                    buffer: String::new(),
                },
            );
            return;
        }

        if let Some(c) = TIME_RE.captures(line) {
            let (ts, nanos) =
                parse_local_datetime(c.get(1).map(|m| m.as_str()), &c[2], &c[3]).unwrap_or((0, 0));
            let pid: u32 = c[6].parse().unwrap_or(0);
            push_parsed(
                &mut entries,
                &mut fallback_lines,
                LogEntry {
                    id: 0,
                    entry_type: EntryType::Log,
                    timestamp_sec: ts,
                    timestamp_nanos: nanos,
                    pid,
                    tid: pid,
                    uid: None,
                    level: LogLevel::from_char(c[4].chars().next().unwrap_or('I')),
                    tag: c[5].trim().to_string(),
                    package_name: String::new(),
                    process_name: String::new(),
                    message: c[7].to_string(),
                    is_crash: false,
                    is_stacktrace: false,
                    line_count: 1,
                    buffer: String::new(),
                },
            );
            return;
        }

        if let Some(c) = BRIEF_RE.captures(line) {
            let pid: u32 = c[3].parse().unwrap_or(0);
            push_parsed(
                &mut entries,
                &mut fallback_lines,
                LogEntry {
                    id: 0,
                    entry_type: EntryType::Log,
                    timestamp_sec: 0,
                    timestamp_nanos: 0,
                    pid,
                    tid: pid,
                    uid: None,
                    level: LogLevel::from_char(c[1].chars().next().unwrap_or('I')),
                    tag: c[2].trim().to_string(),
                    package_name: String::new(),
                    process_name: String::new(),
                    message: c[4].to_string(),
                    is_crash: false,
                    is_stacktrace: false,
                    line_count: 1,
                    buffer: String::new(),
                },
            );
            return;
        }

        if let Some(c) = MARS_XLOG_RE.captures(line) {
            let date = &c[2];
            let (year, mm_dd) = date.split_once('-').unwrap_or((date, ""));
            let tz_opt = c.get(3).map(|m| m.as_str());
            let (ts, nanos) = parse_xlog_datetime(year, mm_dd, tz_opt, &c[4]).unwrap_or((0, 0));
            let message = strip_xlog_optional_loc_and_brackets(&c[8]);
            push_parsed(
                &mut entries,
                &mut fallback_lines,
                LogEntry {
                    id: 0,
                    entry_type: EntryType::Log,
                    timestamp_sec: ts,
                    timestamp_nanos: nanos,
                    pid: c[5].parse().unwrap_or(0),
                    tid: c[6].parse().unwrap_or(0),
                    uid: None,
                    level: LogLevel::from_char(c[1].chars().next().unwrap_or('I')),
                    tag: c[7].trim().to_string(),
                    package_name: String::new(),
                    process_name: String::new(),
                    message: message.to_string(),
                    is_crash: false,
                    is_stacktrace: false,
                    line_count: 1,
                    buffer: String::new(),
                },
            );
            return;
        }

        // 未命中任何头行规则时作为上一条日志的有界续行（保留异常堆栈等多行结构）
        if let Some(prev) = entries.last_mut() {
            append_bounded_continuation(&mut prev.message, line);
        } else if !line.is_empty() {
            fallback_lines.push(line.to_string());
        }
    };

    for line in &probe_lines {
        process_line(line);
    }
    drop(probe_lines);
    while let Some(line) = read_next_line(
        &mut reader,
        &mut line_buf,
        &mut total_read,
        &mut is_first_line,
    )? {
        process_line(&line);
    }

    if let Some(last) = entries.last_mut() {
        finalize(last);
    }

    // 若文本未命中任何已知头行格式（如自定义纯文本 xlog），回退为逐行 INFO 条目避免打开后空白，并执行 finalize 以识别崩溃与堆栈
    if entries.is_empty() {
        for line in fallback_lines {
            let mut entry = LogEntry {
                id: (entries.len() + 1) as u64,
                entry_type: EntryType::Log,
                timestamp_sec: 0,
                timestamp_nanos: 0,
                pid: 0,
                tid: 0,
                uid: None,
                level: LogLevel::Info,
                tag: String::new(),
                package_name: String::new(),
                process_name: String::new(),
                message: line,
                is_crash: false,
                is_stacktrace: false,
                line_count: 1,
                buffer: String::new(),
            };
            finalize(&mut entry);
            entries.push(entry);
        }
    }

    Ok(entries)
}

/// 将 JSON 字符串解析为 `.logcat` 元数据与 `LogEntry` 列表（自动剥离 UTF-8 BOM）。
fn parse_logcat_json_str(raw: &str) -> Result<(Option<LogcatFileMetadata>, Vec<LogEntry>), String> {
    let clean = raw.trim_start_matches('\u{feff}');
    let doc: LogcatFileDocument =
        serde_json::from_str(clean).map_err(|e| format!("Invalid .logcat JSON file: {e}"))?;

    let mut entries = Vec::with_capacity(doc.logcat_messages.len());
    for (idx, item) in doc.logcat_messages.into_iter().enumerate() {
        let level = LogLevel::from_str_loose(&item.header.log_level).unwrap_or(LogLevel::Info);
        // 兼容不同来源导出：优先采用 applicationId，缺失时回退到 packageName
        let pkg = item
            .header
            .application_id
            .or(item.header.package_name)
            .unwrap_or_default();
        let proc_name = item.header.process_name.unwrap_or_else(|| pkg.clone());
        // 重新检测 Android 与 iOS 崩溃与堆栈特征，确保导入离线文件后崩溃抽屉和标记刻度同样可用
        let (is_crash, is_stacktrace) =
            crate::ios::parser::detect_ios_crash_and_stack(&item.header.tag, level, &item.message);
        let line_count = item.message.lines().count().max(1);
        entries.push(LogEntry {
            id: (idx + 1) as u64,
            entry_type: EntryType::Log,
            timestamp_sec: item.header.timestamp.seconds,
            timestamp_nanos: item.header.timestamp.nanos,
            pid: item.header.pid,
            tid: item.header.tid,
            uid: item.header.uid,
            level,
            tag: item.header.tag,
            package_name: pkg,
            process_name: proc_name,
            message: item.message,
            is_crash,
            is_stacktrace,
            line_count,
            buffer: item.header.buffer.unwrap_or_default(),
        });
    }
    Ok((doc.metadata, entries))
}

/// 从磁盘读取并解析 `.logcat` JSON 文件，还原可选的元数据与 `LogEntry` 列表。
/// 参数 `path` 为 `.logcat` 文件路径；返回 `(metadata, entries)` 元组。
/// 注意点：导入时会重新执行崩溃与堆栈识别，并优先读取 `application_id` 再回退到 `package_name`。
pub fn import_logcat_json(
    path: &Path,
) -> Result<(Option<LogcatFileMetadata>, Vec<LogEntry>), String> {
    let bytes = read_regular_file_bounded(
        path,
        MAX_IMPORT_FILE_BYTES,
        "Logcat file is too large (> 256 MB)",
    )?;
    let raw = String::from_utf8(bytes).map_err(|e| format!("Invalid UTF-8 logcat file: {e}"))?;
    parse_logcat_json_str(&raw)
}

/// 将 Unix 秒与纳秒时间戳格式化为本地时区日期时间字符串（精确到毫秒）。
/// 若时间戳超出 `chrono` 可表示范围则回退为原始 `sec.mmm` 格式。
fn format_epoch_local(sec: i64, nanos: u32) -> String {
    DateTime::from_timestamp(sec, nanos)
        .map(|dt| {
            dt.with_timezone(&Local)
                .format("%Y-%m-%d %H:%M:%S%.3f")
                .to_string()
        })
        .unwrap_or_else(|| format!("{sec}.{:03}", nanos / 1_000_000))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试 `.logcat` JSON 导出后再导入的往返一致性（元数据、包名、日志级别）。
    #[test]
    fn test_logcat_json_roundtrip() {
        let dir = std::env::temp_dir();
        let path = dir.join("test_roundtrip_logcat_studio.logcat");
        let entry = LogEntry {
            id: 1,
            entry_type: EntryType::Log,
            timestamp_sec: 1700000000,
            timestamp_nanos: 123_000_000,
            pid: 42,
            tid: 43,
            uid: Some(10100),
            level: LogLevel::Error,
            tag: "MainActivity".into(),
            package_name: "com.acme.eu".into(),
            process_name: "com.acme.eu".into(),
            message: "Boom\n\tat Main.kt:10".into(),
            is_crash: false,
            is_stacktrace: true,
            line_count: 2,
            buffer: String::new(),
        };
        let written = export_logcat_json(
            &path,
            None,
            "package:eu",
            vec!["com.acme.eu".into()],
            &[&entry],
        )
        .unwrap();
        assert_eq!(written, 1);
        let (meta, entries) = import_logcat_json(&path).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].package_name, "com.acme.eu");
        assert_eq!(entries[0].level, LogLevel::Error);
        assert_eq!(meta.unwrap().filter.as_deref(), Some("package:eu"));
        let _ = std::fs::remove_file(&path);
    }

    /// 回归测试：iOS `.logcat` 导出再导入应保留 `buffer`（`app`/`system`/`syslog`）及 Darwin 崩溃/堆栈标记。
    #[test]
    fn test_ios_logcat_json_roundtrip_preserves_buffer_and_crash() {
        let path = std::env::temp_dir().join(format!(
            "test_ios_roundtrip_logcat_studio_{}.logcat",
            std::process::id()
        ));
        let ios_dev = DeviceInfo {
            serial: "ios://00008110-001234567890001E".into(),
            state: "device".into(),
            model: "iPhone 15 Pro".into(),
            product: "iPhone16,1".into(),
            android_version: "18.2".into(),
            api_level: None,
            connection_type: "usb".into(),
            is_offline_file: false,
            offline_truncated_count: None,
            platform: crate::models::DevicePlatform::Ios,
            capabilities: crate::models::DeviceCapabilities::ios_online(),
        };
        let app_crash = LogEntry {
            id: 1,
            entry_type: EntryType::Log,
            timestamp_sec: 1_735_378_201,
            timestamp_nanos: 123_456_000,
            pid: 4242,
            tid: 1,
            uid: None,
            level: LogLevel::Error,
            tag: "com.example.app/crash".into(),
            package_name: "com.example.app".into(),
            process_name: "MyApp".into(),
            message: "*** Terminating app due to uncaught exception 'NSRangeException'\n0   CoreFoundation   0x000000018a123456 __exceptionPreprocess + 164".into(),
            is_crash: true,
            is_stacktrace: true,
            line_count: 2,
            buffer: "app".into(),
        };
        let sys_noise = LogEntry {
            id: 2,
            entry_type: EntryType::Log,
            timestamp_sec: 1_735_378_202,
            timestamp_nanos: 0,
            pid: 100,
            tid: 2,
            uid: None,
            level: LogLevel::Debug,
            tag: "com.apple.UIKit/Layout".into(),
            package_name: String::new(),
            process_name: "SpringBoard".into(),
            message: "layout pass".into(),
            is_crash: false,
            is_stacktrace: false,
            line_count: 1,
            buffer: "system".into(),
        };
        let written = export_logcat_json(
            &path,
            Some(&ios_dev),
            "-buffer:system",
            vec![],
            &[&app_crash, &sys_noise],
        )
        .unwrap();
        assert_eq!(written, 2);
        let (meta, entries) = import_logcat_json(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(
            meta.and_then(|m| m.device).map(|d| d.serial),
            Some("ios://00008110-001234567890001E".to_string())
        );
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].buffer, "app");
        assert!(entries[0].is_crash && entries[0].is_stacktrace);
        assert_eq!(entries[1].buffer, "system");
        assert!(!entries[1].is_crash && !entries[1].is_stacktrace);
    }

    /// 测试纯文本导入器能兼容 `threadtime`、`time`、`brief`、`long` 与本工具导出 `.txt` 五种格式。
    #[test]
    fn test_parse_plain_text_formats() {
        let tt = "12-18 14:20:05.128  1000  1001 E AndroidRuntime: FATAL EXCEPTION: main\n\tat com.demo.Main.onCreate(Main.kt:12)\n";
        let e1 = parse_plain_text_logcat(tt);
        assert_eq!(e1.len(), 1);
        assert_eq!(e1[0].pid, 1000);
        assert_eq!(e1[0].tid, 1001);
        assert_eq!(e1[0].level, LogLevel::Error);
        assert!(e1[0].is_crash && e1[0].is_stacktrace);
        assert_eq!(e1[0].line_count, 2);

        let tm = "12-18 14:20:05.500 I/MainActivity( 2345): hello world\n";
        let e2 = parse_plain_text_logcat(tm);
        assert_eq!(e2.len(), 1);
        assert_eq!(e2[0].pid, 2345);
        assert_eq!(e2[0].tag, "MainActivity");

        let br = "W/OkHttp(789): slow request\n";
        let e3 = parse_plain_text_logcat(br);
        assert_eq!(e3.len(), 1);
        assert_eq!(e3[0].level, LogLevel::Warn);
        assert_eq!(e3[0].pid, 789);

        let lg = "[ 1700000000.123  42: 43 D/DemoTag ]\nline one\n\n";
        let e4 = parse_plain_text_logcat(lg);
        assert_eq!(e4.len(), 1);
        assert_eq!(e4[0].timestamp_sec, 1700000000);
        assert_eq!(e4[0].tag, "DemoTag");

        let st = "2026-12-18 14:20:05.128  55-66  TagA  com.demo.app  I  ready\n";
        let e5 = parse_plain_text_logcat(st);
        assert_eq!(e5.len(), 1);
        assert_eq!(e5[0].package_name, "com.demo.app");
        assert_eq!(e5[0].pid, 55);
        assert_eq!(e5[0].tid, 66);

        let mx =
            "[I][2026-12-19 +8.0 12:00:00.123][1234, 5678*][NetTag][Net.cc, send, 42][request ok\n";
        let e6 = parse_plain_text_logcat(mx);
        assert_eq!(e6.len(), 1);
        assert_eq!(e6[0].level, LogLevel::Info);
        assert_eq!(e6[0].pid, 1234);
        assert_eq!(e6[0].tid, 5678);
        assert_eq!(e6[0].tag, "NetTag");
        assert_eq!(e6[0].message, "request ok");
        assert!(e6[0].timestamp_sec > 0);

        let mx_fallback = "custom plaintext line\n";
        let e7 = parse_plain_text_logcat(mx_fallback);
        assert_eq!(e7.len(), 1);
        assert_eq!(e7[0].level, LogLevel::Info);
        assert_eq!(e7[0].message, "custom plaintext line");
    }

    /// 回归测试：含空格 Tag 的纯文本日志经 `export_plain_text` 导出后再导入可正确还原。
    #[test]
    fn test_plain_text_export_reimport_with_spaced_tag() {
        let path = std::env::temp_dir().join(format!(
            "logcat_studio_spaced_tag_{}.txt",
            std::process::id()
        ));
        let entry = LogEntry {
            id: 1,
            entry_type: EntryType::Log,
            timestamp_sec: 1_700_000_000,
            timestamp_nanos: 123_000_000,
            pid: 55,
            tid: 66,
            uid: None,
            level: LogLevel::Error,
            tag: "Android Runtime".into(),
            package_name: "com.demo.app".into(),
            process_name: "com.demo.app".into(),
            message: "boom".into(),
            is_crash: false,
            is_stacktrace: false,
            line_count: 1,
            buffer: String::new(),
        };
        export_plain_text(&path, &[&entry]).unwrap();
        let (_, imported) = import_logcat_auto(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(imported.len(), 1);
        assert_eq!(imported[0].tag, "Android Runtime");
        assert_eq!(imported[0].package_name, "com.demo.app");
        assert_eq!(imported[0].pid, 55);
        assert_eq!(imported[0].tid, 66);
        assert_eq!(imported[0].message, "boom");
    }

    /// 回归测试（R9）：Mars Xlog 时区偏移（`+8.0`/`-5.0`/`+5.5`）应换算为精确 UTC 时间戳，
    /// 正文括号剥离应完整保留业务 JSON/数组末尾 `]`，且超长续行须在 4 MiB 处按 UTF-8 边界有界截断。
    #[test]
    fn test_xlog_timezone_brackets_and_bounded_continuation() {
        // 2026-12-19 12:00:00 +08:00 == 2026-12-19 04:00:00 UTC
        let utc_base = chrono::NaiveDate::from_ymd_opt(2026, 12, 19)
            .unwrap()
            .and_hms_opt(4, 0, 0)
            .unwrap()
            .and_utc()
            .timestamp();
        let line_p8 = "[I][2026-12-19 +8.0 12:00:00.123][1, 2][T][f,fn,1][[{\"id\":1}]\n";
        let line_m5 = "[I][2026-12-18 -5.0 23:00:00.000][1, 2][T][f,fn,1][tags=[a,b]\n";
        let line_p55 = "[I][2026-12-19 +5.5 09:30:00.000][1, 2][T][f,fn,1][hello world]\n";
        let line_nested = "[I][2026-12-19 +8.0 12:00:00.000][1, 2][T][f,fn,1][foo [bar] baz]\n";

        let parsed = parse_plain_text_logcat(&format!("{line_p8}{line_m5}{line_p55}{line_nested}"));
        assert_eq!(parsed.len(), 4);
        assert_eq!(parsed[0].timestamp_sec, utc_base);
        assert_eq!(parsed[0].message, r#"[{"id":1}]"#);
        assert_eq!(parsed[1].timestamp_sec, utc_base);
        assert_eq!(parsed[1].message, "tags=[a,b]");
        assert_eq!(parsed[2].timestamp_sec, utc_base);
        assert_eq!(parsed[2].message, "hello world");
        assert_eq!(parsed[3].timestamp_sec, utc_base);
        assert_eq!(parsed[3].message, "foo [bar] baz");

        // 超长续行在 4 MiB 处有界截断且保持合法 UTF-8
        let mut big = String::from("I/BigTag(10): start\n");
        let chunk = "中".repeat(32 * 1024);
        for _ in 0..60 {
            big.push_str(&chunk);
            big.push('\n');
        }
        let bounded = parse_plain_text_logcat(&big);
        assert_eq!(bounded.len(), 1);
        assert!(bounded[0].message.len() <= MAX_OFFLINE_ENTRY_MESSAGE_BYTES);
        assert!(bounded[0].message.ends_with(OFFLINE_TRUNCATED_SUFFIX));
    }

    /// 回归测试：兼容单空格分隔的 Android Studio / 旧版 `.txt`、空消息行，以及消息内含双空格与单字母时不跨列误吞。
    #[test]
    fn test_plain_text_single_space_and_empty_message() {
        let single = "2026-12-18 14:20:05.128 55-66 TagA com.demo.app I ready\n\
2026-12-18 14:20:06.000  55-66  TagB  com.demo.app  W\n\
2026-12-18 14:20:07.000 55-66 TagC com.demo.app I step  ok  E  done\n";
        let parsed = parse_plain_text_logcat(single);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].tag, "TagA");
        assert_eq!(parsed[0].message, "ready");
        assert_eq!(parsed[1].tag, "TagB");
        assert_eq!(parsed[1].message, "");
        assert_eq!(parsed[2].tag, "TagC");
        assert_eq!(parsed[2].package_name, "com.demo.app");
        assert_eq!(parsed[2].level, LogLevel::Info);
        assert_eq!(parsed[2].message, "step  ok  E  done");
    }

    #[test]
    fn test_plain_text_unicode_fullwidth_digits_do_not_panic() {
        let sample = "\
２０２６-１２-１８ １４:２０:０５.１２８  １-２  Tag  com.app  I  msg
[I][２０２６-１２-１９ 12:00:00][1, 2][Tag] msg
";
        let parsed = parse_plain_text_logcat(sample);
        assert_eq!(parsed.len(), 2);
    }

    #[test]
    fn test_import_logcat_json_strips_utf8_bom() {
        let bom_json = "\u{feff}{\"logcatMessages\":[{\"header\":{\"logLevel\":\"INFO\",\"pid\":1,\"tid\":2,\"tag\":\"T\",\"timestamp\":{\"seconds\":1,\"nanos\":0}},\"message\":\"hi\"}]}";
        let (_, entries) = parse_logcat_json_str(bom_json).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].message, "hi");
    }

    #[test]
    fn test_import_logcat_auto_plain_text_strips_utf8_bom() {
        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_bom_plain_{}.txt",
            std::process::id()
        ));
        let content = "\u{feff}2026-12-18 14:20:05.128  55-66  TagA  com.demo.app  I  first\n\
2026-12-18 14:20:06.000  55-66  TagB  com.demo.app  W  second\n";
        std::fs::write(&tmp, content.as_bytes()).unwrap();
        let (_, entries) = import_logcat_auto(&tmp).unwrap();
        let _ = std::fs::remove_file(&tmp);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].tag, "TagA");
        assert_eq!(entries[0].message, "first");
        assert_eq!(entries[1].tag, "TagB");
    }

    /// 回归测试：无换行符的超长单行按 4 MiB 有界截断、无定位段的 Mars Xlog 正文不被误吞、
    /// 且首个正式头行之前的非标准前导行得以保留而不静默丢失。
    #[test]
    fn test_plain_text_bounded_long_line_xlog_no_loc_and_leading_fallback() {
        // 1) 无换行符超长单行（含多字节 UTF-8），应按 4 MiB 截断且保持合法 UTF-8
        let huge_single_line = format!("I/HugeTag(7): {}", "中".repeat(1_600_000));
        let parsed_huge = parse_plain_text_logcat(&huge_single_line);
        assert_eq!(parsed_huge.len(), 1);
        assert!(parsed_huge[0].message.len() <= MAX_OFFLINE_ENTRY_MESSAGE_BYTES);
        assert!(parsed_huge[0].message.ends_with(OFFLINE_TRUNCATED_SUFFIX));

        // 2) 无 `[file, func, line]` 定位段的 Mars Xlog 正文不应被误吞为空串
        let xlog_no_loc = "[I][2026-12-19 +8.0 12:00:00.000][1, 2][Tag][hello world]\n\
[I][2026-12-19 +8.0 12:00:01.000][1, 2][Tag][{\"k\":1}]\n\
[I][2026-12-19 +8.0 12:00:02.000][1, 2][Tag][[{\"id\":1}]\n";
        let parsed_xlog = parse_plain_text_logcat(xlog_no_loc);
        assert_eq!(parsed_xlog.len(), 3);
        assert_eq!(parsed_xlog[0].message, "hello world");
        assert_eq!(parsed_xlog[1].message, r#"{"k":1}"#);
        assert_eq!(parsed_xlog[2].message, r#"[{"id":1}]"#);

        // 3) 首个正式头行之前的前导自由文本应保留在最前面而非静默丢弃
        let with_preamble = "Session header note\nI/App(10): ready\n";
        let parsed_pre = parse_plain_text_logcat(with_preamble);
        assert_eq!(parsed_pre.len(), 2);
        assert_eq!(parsed_pre[0].message, "Session header note");
        assert_eq!(parsed_pre[1].tag, "App");
        assert_eq!(parsed_pre[1].message, "ready");

        // 4) 无标准头行的纯文本回退分支也应识别崩溃与堆栈特征（INFO 级别下识别 tombstone 与栈帧）
        let headless_crash = "*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***\n    at com.demo.Main.run(Main.kt:12)\n";
        let parsed_headless = parse_plain_text_logcat(headless_crash);
        assert_eq!(parsed_headless.len(), 2);
        assert!(parsed_headless[0].is_crash);
        assert!(parsed_headless[1].is_stacktrace);
    }
}
