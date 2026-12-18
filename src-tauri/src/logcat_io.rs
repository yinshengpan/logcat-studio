use crate::models::{DeviceInfo, EntryType, LogEntry, LogLevel};
use crate::parser::detect_crash_and_stack;
use chrono::{DateTime, Local};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogcatFileDocument {
    #[serde(default)]
    pub metadata: Option<LogcatFileMetadata>,
    pub logcat_messages: Vec<LogcatFileMessage>,
}

#[derive(Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LogcatFileMetadata {
    #[serde(default)]
    pub device: Option<LogcatFileDevice>,
    #[serde(default)]
    pub filter: Option<String>,
    #[serde(default)]
    pub project_application_ids: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LogcatFileDevice {
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub serial: String,
    #[serde(default)]
    pub release: String,
    #[serde(default)]
    pub sdk: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogcatFileMessage {
    pub header: LogcatFileHeader,
    pub message: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogcatFileHeader {
    pub log_level: String,
    pub pid: u32,
    pub tid: u32,
    #[serde(default)]
    pub uid: Option<u32>,
    #[serde(default)]
    pub application_id: Option<String>,
    #[serde(default)]
    pub package_name: Option<String>,
    #[serde(default)]
    pub process_name: Option<String>,
    pub tag: String,
    pub timestamp: LogcatFileTimestamp,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogcatFileTimestamp {
    pub seconds: i64,
    pub nanos: u32,
}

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

pub fn import_logcat_json(path: &Path) -> Result<(Option<LogcatFileMetadata>, Vec<LogEntry>), String> {
    let raw = std::fs::read_to_string(path).map_err(|e| format!("Failed to read file: {e}"))?;
    let doc: LogcatFileDocument =
        serde_json::from_str(&raw).map_err(|e| format!("Invalid .logcat JSON file: {e}"))?;

    let mut entries = Vec::with_capacity(doc.logcat_messages.len());
    for (idx, item) in doc.logcat_messages.into_iter().enumerate() {
        let level = LogLevel::from_str_loose(&item.header.log_level).unwrap_or(LogLevel::Info);
        let pkg = item
            .header
            .application_id
            .or(item.header.package_name)
            .unwrap_or_default();
        let proc_name = item
            .header
            .process_name
            .unwrap_or_else(|| pkg.clone());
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
