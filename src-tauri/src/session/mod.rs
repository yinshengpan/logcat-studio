use crate::adb::{
    configure_background_command, fetch_process_map, list_devices, list_installed_packages,
    resolve_adb_path, run_adb_bytes, run_adb_capture,
};
use crate::logcat_io::{export_logcat_json, export_plain_text, import_logcat_json};
use crate::models::{
    AutocompleteSuggestions, CrashSummaryItem, DeviceInfo, DisplayRow, EntryType, FoldRuleInput,
    LogEntry, LogLevel, MarkerTick, PackageAliasMap, QueryEvalResult, StreamStatusEvent,
    StreamUpdateEvent,
};
use crate::parser::{now_epoch, LogcatStreamAssembler};
use crate::retrace::{parse_mapping, Mapping};
use crate::query::{compile_query, CompiledQuery};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use regex::RegexBuilder;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{watch, Mutex, Notify, RwLock};

pub struct LruSet {
    max_len: usize,
    seq: u64,
    items: HashMap<String, u64>,
    order: VecDeque<(String, u64)>,
}

impl LruSet {
    pub fn new(max_len: usize) -> Self {
        Self {
            max_len,
            seq: 0,
            items: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    pub fn insert(&mut self, value: String) {
        self.seq += 1;
        let stamp = self.seq;
        self.items.insert(value.clone(), stamp);
        self.order.push_back((value, stamp));
        while self.items.len() > self.max_len {
            let Some((old_val, old_stamp)) = self.order.pop_front() else {
                break;
            };
            if self.items.get(&old_val).copied() == Some(old_stamp) {
                self.items.remove(&old_val);
            }
        }
    }

    pub fn to_sorted_vec(&self) -> Vec<String> {
        let mut out: Vec<String> = self.items.keys().cloned().collect();
        out.sort();
        out
    }
}

pub struct StreamStore {
    pub serial: String,
    pub is_offline: bool,
    pub entries: VecDeque<LogEntry>,
    pub total_bytes: usize,
    pub max_bytes: usize,
    pub next_id: u64,
    pub pid_map: HashMap<u32, String>,
    pub backfill_version: u64,
    pub known_tags: LruSet,
    pub known_packages: LruSet,
    pub known_processes: LruSet,
    pub cancel_tx: Option<watch::Sender<bool>>,
    pub refresh_pids: Arc<Notify>,
}

impl StreamStore {
    pub fn new(serial: String, is_offline: bool, max_bytes: usize) -> Self {
        Self {
            serial,
            is_offline,
            entries: VecDeque::with_capacity(4096),
            total_bytes: 0,
            max_bytes,
            next_id: 1,
            pid_map: HashMap::new(),
            backfill_version: 0,
            known_tags: LruSet::new(4000),
            known_packages: LruSet::new(4000),
            known_processes: LruSet::new(2000),
            cancel_tx: None,
            refresh_pids: Arc::new(Notify::new()),
        }
    }

    pub fn push_entry(&mut self, mut entry: LogEntry) {
        entry.id = self.next_id;
        self.next_id += 1;

        if entry.package_name.is_empty() && entry.pid > 0 {
            if let Some(proc_name) = self.pid_map.get(&entry.pid) {
                entry.process_name = proc_name.clone();
                entry.package_name = extract_package_from_process(proc_name);
            }
        }

        if !entry.tag.is_empty() {
            self.known_tags.insert(entry.tag.clone());
        }
        if !entry.package_name.is_empty() {
            self.known_packages.insert(entry.package_name.clone());
        }
        if !entry.process_name.is_empty() {
            self.known_processes.insert(entry.process_name.clone());
        }

        self.total_bytes += entry.approx_bytes();
        self.entries.push_back(entry);

        while self.total_bytes > self.max_bytes && self.entries.len() > 1 {
            if let Some(popped) = self.entries.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(popped.approx_bytes());
            }
        }
    }

    pub fn get_by_id(&self, id: u64) -> Option<&LogEntry> {
        let first_id = self.entries.front()?.id;
        if id < first_id {
            return None;
        }
        self.entries.get((id - first_id) as usize)
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
    }
}

fn extract_package_from_process(proc_name: &str) -> String {
    if proc_name.starts_with('[') {
        return String::new();
    }
    proc_name.to_string()
}

#[derive(Debug, Clone)]
pub struct DisplaySlot {
    pub entry_id: u64,
    pub folded_count: usize,
    pub folded_label: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StatsSnapshot {
    pub markers: Vec<MarkerTick>,
    pub stacktrace_indices: Vec<usize>,
    pub error_count: usize,
    pub warn_count: usize,
    pub crash_count: usize,
}

pub struct PaneCache {
    pub stream_key: String,
    pub query_str: String,
    pub case_sensitive: bool,
    pub min_entry_id: u64,
    pub max_entry_id: Option<u64>,
    pub aliases_version: u64,
    pub backfill_version: u64,
    pub last_scanned_id: u64,
    pub compiled: Option<CompiledQuery>,
    pub query_error: Option<String>,
    pub last_age_eval_sec: i64,
    pub matched_ids: VecDeque<u64>,
    pub display_slots: VecDeque<DisplaySlot>,
    pub fold_sig: u64,
    pub stats: Option<StatsSnapshot>,
    pub error_count: usize,
    pub warn_count: usize,
}

impl Default for PaneCache {
    fn default() -> Self {
        Self {
            stream_key: String::new(),
            query_str: String::new(),
            case_sensitive: false,
            min_entry_id: 0,
            max_entry_id: None,
            aliases_version: u64::MAX,
            backfill_version: u64::MAX,
            last_scanned_id: 0,
            compiled: None,
            query_error: None,
            last_age_eval_sec: 0,
            matched_ids: VecDeque::new(),
            display_slots: VecDeque::new(),
            fold_sig: 0,
            stats: None,
            error_count: 0,
            warn_count: 0,
        }
    }
}

pub struct ScreenRecordSession {
    pub remote_path: String,
    pub child: tokio::process::Child,
}

pub struct AppState {
    pub custom_adb_path: RwLock<Option<String>>,
    pub max_buffer_bytes: RwLock<usize>,
    pub aliases: RwLock<PackageAliasMap>,
    pub aliases_version: RwLock<u64>,
    pub prop_cache: Mutex<HashMap<String, (String, String, Option<u32>)>>,
    pub streams: Mutex<HashMap<String, Arc<Mutex<StreamStore>>>>,
    pub offline_devices: Mutex<Vec<DeviceInfo>>,
    pub offline_counter: Mutex<u64>,
    pub pane_caches: Mutex<HashMap<String, PaneCache>>,
    pub screen_records: Mutex<HashMap<String, ScreenRecordSession>>,
    pub mapping: RwLock<Option<Arc<Mapping>>>,
}

impl AppState {
    pub fn new() -> Self {
        let mut default_aliases = HashMap::new();
        default_aliases.insert("mine".to_string(), Vec::new());
        Self {
            custom_adb_path: RwLock::new(None),
            max_buffer_bytes: RwLock::new(10 * 1024 * 1024), // 10 MB default
            aliases: RwLock::new(default_aliases),
            aliases_version: RwLock::new(1),
            prop_cache: Mutex::new(HashMap::new()),
            streams: Mutex::new(HashMap::new()),
            offline_devices: Mutex::new(Vec::new()),
            offline_counter: Mutex::new(1),
            pane_caches: Mutex::new(HashMap::new()),
            screen_records: Mutex::new(HashMap::new()),
            mapping: RwLock::new(None),
        }
    }

    pub async fn get_adb_path(&self) -> Option<PathBuf> {
        let custom = self.custom_adb_path.read().await.clone();
        resolve_adb_path(custom.as_deref())
    }
}

mod stream;
pub use stream::*;
mod device;
pub use device::*;
mod pane;
pub use pane::*;
mod io;
pub use io::*;
mod media;
pub use media::*;
mod actions;
pub use actions::*;
mod tools;
pub use tools::*;

#[cfg(test)]
mod pane_tests;

#[cfg(test)]
mod tests {
    use super::*;

    fn make_entry(msg: &str) -> LogEntry {
        LogEntry {
            id: 0,
            entry_type: EntryType::Log,
            timestamp_sec: 1_700_000_000,
            timestamp_nanos: 0,
            pid: 100,
            tid: 100,
            uid: None,
            level: LogLevel::Info,
            tag: "Test".to_string(),
            package_name: "com.demo".to_string(),
            process_name: "com.demo".to_string(),
            message: msg.to_string(),
            is_crash: false,
            is_stacktrace: false,
            line_count: 1,
            buffer: String::new(),
        }
    }

    #[test]
    fn test_stream_store_ring_eviction_and_lookup() {
        let one = make_entry(&"a".repeat(120)).approx_bytes();
        let mut store = StreamStore::new("test".to_string(), false, one * 2 + one / 2);
        store.push_entry(make_entry(&"a".repeat(120)));
        store.push_entry(make_entry(&"b".repeat(120)));
        store.push_entry(make_entry(&"c".repeat(120)));
        // ids are assigned sequentially from 1; oldest entry must be evicted
        assert!(store.get_by_id(1).is_none());
        assert!(store.get_by_id(2).is_some());
        assert!(store.get_by_id(3).is_some());
        assert_eq!(store.entries.len(), 2);
    }

    #[test]
    fn test_find_file_under_root_prefers_package_hint() {
        let root = std::env::temp_dir().join(format!("logcat_studio_find_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let p1 = root.join("app/src/main/java/com/other/MainActivity.kt");
        let p2 = root.join("app/src/main/java/com/demo/ui/MainActivity.kt");
        std::fs::create_dir_all(p1.parent().unwrap()).unwrap();
        std::fs::create_dir_all(p2.parent().unwrap()).unwrap();
        std::fs::write(&p1, b"class MainActivity").unwrap();
        std::fs::write(&p2, b"class MainActivity").unwrap();

        let found = find_file_under_root(root.clone(), "MainActivity.kt", Some("com.demo.ui"))
            .expect("should find matching file");
        assert_eq!(found, p2);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_parse_runtime_permissions() {
        let dump = "    runtime permissions:\n      android.permission.CAMERA: granted=true, flags=[ USER_SET]\n      android.permission.RECORD_AUDIO: granted=false, flags=[ ]\n    User 10: ceDataInode=1\n";
        assert_eq!(parse_runtime_permissions(dump, true), vec!["android.permission.CAMERA"]);
        assert_eq!(parse_runtime_permissions(dump, false), vec!["android.permission.RECORD_AUDIO"]);
    }

    #[test]
    fn test_input_validation_rejects_shell_metacharacters() {
        assert!(is_valid_package_name("com.example.app"));
        assert!(is_valid_package_name("android.permission.POST_NOTIFICATIONS"));
        for bad in ["", "a;rm -rf /", "com.x$(id)", "com x", "a|b", "a&b", "`id`", ".a", "a.", "1abc", "a\nb"] {
            assert!(!is_valid_package_name(bad), "{bad:?} should be rejected");
        }
        assert!(is_valid_serial("emulator-5554"));
        assert!(is_valid_serial("192.168.1.5:5555"));
        for bad in ["", "-s", "a b", "a;b", "x$(id)"] {
            assert!(!is_valid_serial(bad), "{bad:?} should be rejected");
        }
    }

    #[test]
    fn test_age_filter_inspection() {
        let q1 = compile_query("age:5m tag:Net", false).unwrap();
        assert!(q1.has_age_filter);
        assert!(!q1.has_negated_age);

        let q2 = compile_query("-age:5m", false).unwrap();
        assert!(q2.has_age_filter);
        assert!(q2.has_negated_age);
    }
}
