//! 日志文件导入与导出模块，支持 Android Studio 兼容的 `.logcat` JSON 格式以及纯文本日志格式。

use crate::models::{DeviceInfo, EntryType, LogEntry, LogLevel};
use crate::parser::detect_crash_and_stack;
use chrono::{DateTime, Local};
use serde::{Deserialize, Serialize};
use std::path::Path;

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

/// 将日志条目切片导出为 Android Studio 兼容的 `.logcat` JSON 文件。
/// 参数 `path` 为目标文件路径，`device` 为可选设备元信息，`filter` 为当前查询表达式，`project_ids` 为工程包名，`entries` 为待导出日志引用列表。
/// 返回成功写入的日志条数；注意点：会自动过滤掉进程启停横幅和系统提示条目，仅保留真实 `EntryType::Log`。
pub fn export_logcat_json(
    path: &Path,
    device: Option<&DeviceInfo>,
    filter: &str,
    project_ids: Vec<String>,
    entries: &[&LogEntry],
) -> Result<usize, String> {
    let doc = LogcatFileDocument {
        metadata: Some(LogcatFileMetadata {
            device: device.map(|d| LogcatFileDevice {
                model: d.model.clone(),
                serial: d.serial.clone(),
                release: d.android_version.clone(),
                sdk: d.api_level,
            }),
            filter: Some(filter.to_string()),
            project_application_ids: project_ids,
        }),
        logcat_messages: entries
            .iter()
            // 仅导出真实日志条目，避免将进程分隔横幅等 UI 辅助行写入标准 .logcat 文件
            .filter(|e| e.entry_type == EntryType::Log)
            .map(|e| LogcatFileMessage {
                header: LogcatFileHeader {
                    log_level: e.level.as_logcat_json_str().to_string(),
                    pid: e.pid,
                    tid: e.tid,
                    uid: e.uid,
                    application_id: if e.package_name.is_empty() {
                        None
                    } else {
                        Some(e.package_name.clone())
                    },
                    package_name: if e.package_name.is_empty() {
                        None
                    } else {
                        Some(e.package_name.clone())
                    },
                    process_name: if e.process_name.is_empty() {
                        None
                    } else {
                        Some(e.process_name.clone())
                    },
                    tag: e.tag.clone(),
                    timestamp: LogcatFileTimestamp {
                        seconds: e.timestamp_sec,
                        nanos: e.timestamp_nanos,
                    },
                },
                message: e.message.clone(),
            })
            .collect(),
    };
    let count = doc.logcat_messages.len();
    let json = serde_json::to_string_pretty(&doc)
        .map_err(|e| format!("Failed to serialize .logcat JSON: {e}"))?;
    std::fs::write(path, json).map_err(|e| format!("Failed to write file: {e}"))?;
    Ok(count)
}

/// 将日志条目导出为人类可读的纯文本 `.txt` / `.log` 文件。
/// 参数 `path` 为输出路径，`entries` 为待导出条目切片；返回导出的总行数（含进程启停和系统提示行）。
pub fn export_plain_text(path: &Path, entries: &[&LogEntry]) -> Result<usize, String> {
    let mut out = String::with_capacity(entries.len() * 120);
    for e in entries {
        let ts = format_epoch_local(e.timestamp_sec, e.timestamp_nanos);
        match e.entry_type {
            EntryType::ProcessStarted | EntryType::ProcessEnded | EntryType::SystemNotice => {
                out.push_str(&format!("{ts}  {}\n", e.message));
            }
            EntryType::Log => {
                let pkg = if e.package_name.is_empty() {
                    "?"
                } else {
                    &e.package_name
                };
                out.push_str(&format!(
                    "{ts}  {}-{}  {}  {}  {}  {}\n",
                    e.pid,
                    e.tid,
                    e.tag,
                    pkg,
                    e.level.short_letter(),
                    e.message
                ));
            }
        }
    }
    std::fs::write(path, out).map_err(|e| format!("Failed to write text file: {e}"))?;
    Ok(entries.len())
}

/// 从磁盘读取并解析 `.logcat` JSON 文件，还原可选的元数据与 `LogEntry` 列表。
/// 参数 `path` 为 `.logcat` 文件路径；返回 `(metadata, entries)` 元组。
/// 注意点：导入时会重新执行崩溃与堆栈识别，并优先读取 `application_id` 再回退到 `package_name`。
pub fn import_logcat_json(path: &Path) -> Result<(Option<LogcatFileMetadata>, Vec<LogEntry>), String> {
    let raw = std::fs::read_to_string(path).map_err(|e| format!("Failed to read file: {e}"))?;
    let doc: LogcatFileDocument =
        serde_json::from_str(&raw).map_err(|e| format!("Invalid .logcat JSON file: {e}"))?;

    let mut entries = Vec::with_capacity(doc.logcat_messages.len());
    for (idx, item) in doc.logcat_messages.into_iter().enumerate() {
        let level = LogLevel::from_str_loose(&item.header.log_level).unwrap_or(LogLevel::Info);
        // 兼容不同来源导出：优先采用 applicationId，缺失时回退到 packageName
        let pkg = item
            .header
            .application_id
            .or(item.header.package_name)
            .unwrap_or_default();
        let proc_name = item
            .header
            .process_name
            .unwrap_or_else(|| pkg.clone());
        // 重新检测崩溃与堆栈特征，确保导入离线文件后崩溃抽屉和标记刻度同样可用
        let (is_crash, is_stacktrace) =
            detect_crash_and_stack(&item.header.tag, level, &item.message);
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
            buffer: String::new(),
        });
    }
    Ok((doc.metadata, entries))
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
        let written = export_logcat_json(&path, None, "package:eu", vec!["com.acme.eu".into()], &[&entry]).unwrap();
        assert_eq!(written, 1);
        let (meta, entries) = import_logcat_json(&path).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].package_name, "com.acme.eu");
        assert_eq!(entries[0].level, LogLevel::Error);
        assert_eq!(meta.unwrap().filter.as_deref(), Some("package:eu"));
        let _ = std::fs::remove_file(&path);
    }
}
