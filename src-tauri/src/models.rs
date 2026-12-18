use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum LogLevel {
    Verbose = 0,
    Debug = 1,
    Info = 2,
    Warn = 3,
    Error = 4,
    Assert = 5,
}

impl LogLevel {
    pub fn from_char(c: char) -> Self {
        match c.to_ascii_uppercase() {
            'V' => LogLevel::Verbose,
            'D' => LogLevel::Debug,
            'I' => LogLevel::Info,
            'W' => LogLevel::Warn,
            'E' => LogLevel::Error,
            'A' | 'F' => LogLevel::Assert,
            _ => LogLevel::Info,
        }
    }

    pub fn from_str_loose(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "v" | "verbose" => Some(LogLevel::Verbose),
            "d" | "debug" => Some(LogLevel::Debug),
            "i" | "info" => Some(LogLevel::Info),
            "w" | "warn" | "warning" => Some(LogLevel::Warn),
            "e" | "error" => Some(LogLevel::Error),
            "a" | "assert" | "f" | "fatal" => Some(LogLevel::Assert),
            _ => None,
        }
    }

    pub fn short_letter(self) -> &'static str {
        match self {
            LogLevel::Verbose => "V",
            LogLevel::Debug => "D",
            LogLevel::Info => "I",
            LogLevel::Warn => "W",
            LogLevel::Error => "E",
            LogLevel::Assert => "A",
        }
    }

    pub fn as_logcat_json_str(self) -> &'static str {
        match self {
            LogLevel::Verbose => "VERBOSE",
            LogLevel::Debug => "DEBUG",
            LogLevel::Info => "INFO",
            LogLevel::Warn => "WARN",
            LogLevel::Error => "ERROR",
            LogLevel::Assert => "ASSERT",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryType {
    Log,
    ProcessStarted,
    ProcessEnded,
    SystemNotice,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub id: u64,
    pub entry_type: EntryType,
    pub timestamp_sec: i64,
    pub timestamp_nanos: u32,
    pub pid: u32,
    pub tid: u32,
    pub uid: Option<u32>,
    pub level: LogLevel,
    pub tag: String,
    pub package_name: String,
    pub process_name: String,
    pub message: String,
    pub is_crash: bool,
    pub is_stacktrace: bool,
    pub line_count: usize,
    #[serde(default)]
    pub buffer: String,
}

impl LogEntry {
    pub fn approx_bytes(&self) -> usize {
        96 + self.tag.len() + self.package_name.len() + self.process_name.len() + self.message.len()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub serial: String,
    pub state: String,
    pub model: String,
    pub product: String,
    pub android_version: String,
    pub api_level: Option<u32>,
    pub connection_type: String,
    pub is_offline_file: bool,
}

pub type PackageAliasMap = HashMap<String, Vec<String>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FoldRuleInput {
    pub id: String,
    pub kind: String,
    pub pattern: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayRow {
    pub entry: LogEntry,
    pub folded_count: usize,
    pub folded_label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkerTick {
    pub filtered_index: usize,
    pub level: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryEvalResult {
    pub total_buffered: usize,
    pub filtered_count: usize,
    pub first_entry_id: u64,
    pub front_evicted: usize,
    pub tail_start_index: usize,
    pub tail_entries: Vec<DisplayRow>,
    pub error_count: usize,
    pub warn_count: usize,
    pub crash_count: usize,
    pub buffer_bytes: usize,
    pub markers: Vec<MarkerTick>,
    pub stacktrace_indices: Vec<usize>,
    pub query_error: Option<String>,
    pub query_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashSummaryItem {
    pub filtered_index: usize,
    pub entry_id: u64,
    pub kind: String,
    pub timestamp_sec: i64,
    pub timestamp_nanos: u32,
    pub pid: u32,
    pub tag: String,
    pub package_name: String,
    pub summary: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutocompleteSuggestions {
    pub tags: Vec<String>,
    pub packages: Vec<String>,
    pub processes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamUpdateEvent {
    pub stream_key: String,
    pub total_buffered: usize,
    pub buffer_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamStatusEvent {
    pub stream_key: String,
    /// connecting | streaming | reconnecting | error
    pub state: String,
    pub message: Option<String>,
    pub attempt: u32,
}
