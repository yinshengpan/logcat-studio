use crate::adb::{
    configure_background_command, fetch_process_map, list_devices, list_installed_packages,
    resolve_adb_path, run_adb_bytes, run_adb_capture,
};
use crate::logcat_io::{export_logcat_json, export_plain_text, import_logcat_json};
use crate::models::{
    AutocompleteSuggestions, DeviceInfo, DisplayRow, EntryType, FoldRuleInput, LogEntry, LogLevel,
    MarkerTick, PackageAliasMap, QueryEvalResult, StreamStatusEvent, StreamUpdateEvent,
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
    pub matched_ids: Vec<u64>,
    pub display_slots: Vec<DisplaySlot>,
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
            matched_ids: Vec::new(),
            display_slots: Vec::new(),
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

pub fn start_device_watcher(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut last_snapshot = String::new();
        loop {
            let state = app.state::<AppState>();
            if let Some(adb) = state.get_adb_path().await {
                let mut cache = state.prop_cache.lock().await;
                if let Ok(mut devs) = list_devices(&adb, &mut cache).await {
                    drop(cache);
                    let offline = state.offline_devices.lock().await.clone();
                    devs.extend(offline);
                    if let Ok(json) = serde_json::to_string(&devs) {
                        if json != last_snapshot {
                            last_snapshot = json;
                            let _ = app.emit("devices-changed", &devs);
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(1500)).await;
        }
    });
}

pub async fn ensure_stream_started(
    app: &AppHandle,
    state: &AppState,
    serial: &str,
    buffers: Vec<String>,
) -> Result<String, String> {
    let mut norm_buffers = if buffers.is_empty() {
        vec![
            "main".to_string(),
            "system".to_string(),
            "crash".to_string(),
        ]
    } else {
        buffers
    };
    norm_buffers.sort();
    norm_buffers.dedup();
    let stream_key = if serial.starts_with("offline://") {
        serial.to_string()
    } else {
        format!("live:{}:{}", serial, norm_buffers.join(","))
    };

    {
        let streams = state.streams.lock().await;
        if streams.contains_key(&stream_key) {
            return Ok(stream_key);
        }
    }

    if serial.starts_with("offline://") {
        return Err("Offline stream not found".to_string());
    }

    let adb_path = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB executable not found. Configure ADB path in Settings.".to_string())?;

    let max_bytes = *state.max_buffer_bytes.read().await;
    let mut store = StreamStore::new(
        serial.to_string(),
        false,
        max_bytes,
    );
    let (cancel_tx, cancel_rx) = watch::channel(false);
    store.cancel_tx = Some(cancel_tx);
    let refresh_pids = store.refresh_pids.clone();
    let store_arc = Arc::new(Mutex::new(store));

    {
        let mut streams = state.streams.lock().await;
        if streams.contains_key(&stream_key) {
            return Ok(stream_key);
        }
        streams.insert(stream_key.clone(), store_arc.clone());
    }

    spawn_logcat_reader(
        app.clone(),
        adb_path.clone(),
        serial.to_string(),
        norm_buffers,
        stream_key.clone(),
        store_arc.clone(),
        cancel_rx.clone(),
    );

    spawn_process_tracker(
        app.clone(),
        adb_path,
        serial.to_string(),
        stream_key.clone(),
        store_arc,
        refresh_pids,
        cancel_rx,
    );

    Ok(stream_key)
}

fn spawn_logcat_reader(
    app: AppHandle,
    adb_path: PathBuf,
    serial: String,
    buffers: Vec<String>,
    stream_key: String,
    store: Arc<Mutex<StreamStore>>,
    mut cancel_rx: watch::Receiver<bool>,
) {
    tauri::async_runtime::spawn(async move {
        let mut first_connect = true;
        let mut use_epoch = true;
        let mut last_seen_epoch: Option<(i64, u32)> = None;
        let mut epoch_probed = false;
        let mut attempt: u32 = 0;
        loop {
            if *cancel_rx.borrow() {
                break;
            }

            if attempt == 0 {
                emit_stream_status(&app, &stream_key, "connecting", None, 0);
            }

            if !epoch_probed {
                // Probe once: older Android builds reject `-v epoch`; only then fall back to `-v long`.
                match run_adb_capture(
                    &adb_path,
                    &["-s", &serial, "logcat", "-d", "-t", "1", "-v", "long", "-v", "epoch"],
                )
                .await
                {
                    Ok(_) => epoch_probed = true,
                    Err(err) => {
                        let lower = err.to_ascii_lowercase();
                        if lower.contains("unrecognized")
                            || lower.contains("unknown")
                            || lower.contains("invalid")
                        {
                            use_epoch = false;
                            epoch_probed = true;
                        }
                        // Otherwise (device offline etc.) retry the probe on next reconnect.
                    }
                }
            }

            let mut cmd = Command::new(&adb_path);
            cmd.arg("-s").arg(&serial).arg("logcat");
            for b in &buffers {
                cmd.arg("-b").arg(b);
            }
            cmd.arg("-v").arg("long");
            if use_epoch {
                cmd.arg("-v").arg("epoch");
            }
            configure_background_command(&mut cmd);
            cmd.stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);

            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(e) => {
                    attempt = attempt.saturating_add(1);
                    emit_stream_status(
                        &app,
                        &stream_key,
                        "error",
                        Some(format!("Failed to start adb: {e}")),
                        attempt,
                    );
                    tokio::time::sleep(reconnect_delay(attempt)).await;
                    continue;
                }
            };

            let Some(stdout) = child.stdout.take() else {
                let _ = child.kill().await;
                attempt = attempt.saturating_add(1);
                emit_stream_status(
                    &app,
                    &stream_key,
                    "error",
                    Some("Failed to capture adb output".to_string()),
                    attempt,
                );
                tokio::time::sleep(reconnect_delay(attempt)).await;
                continue;
            };

            // Drain stderr so adb errors (device offline, unauthorized, ...) can be surfaced.
            let stderr_last: Arc<std::sync::Mutex<String>> =
                Arc::new(std::sync::Mutex::new(String::new()));
            if let Some(stderr) = child.stderr.take() {
                let buf = stderr_last.clone();
                tauri::async_runtime::spawn(async move {
                    let mut lines = BufReader::new(stderr).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let t = line.trim();
                        if !t.is_empty() {
                            if let Ok(mut g) = buf.lock() {
                                *g = t.chars().take(300).collect();
                            }
                        }
                    }
                });
            }

            let mut skipping_dups = !first_connect && last_seen_epoch.is_some();
            if first_connect {
                first_connect = false;
                // Seed initial pid map before emitting initial burst
                let initial_map = fetch_process_map(&adb_path, &serial).await;
                let mut guard = store.lock().await;
                guard.pid_map = initial_map;
            }

            let mut reader = BufReader::with_capacity(64 * 1024, stdout);
            let mut raw_buf: Vec<u8> = Vec::with_capacity(4096);
            let mut assembler = LogcatStreamAssembler::default();
            let mut pending_batch: Vec<LogEntry> = Vec::with_capacity(64);
            let mut announced = false;
            let mut flush_tick = tokio::time::interval(Duration::from_millis(25));
            flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            loop {
                raw_buf.clear();
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            let _ = child.kill().await;
                            return;
                        }
                    }
                    _ = flush_tick.tick() => {
                        if let Some(idle_entry) = assembler.flush_if_idle() {
                            
                            let ts = (idle_entry.timestamp_sec, idle_entry.timestamp_nanos);
                            if skipping_dups {
                                if last_seen_epoch.is_some_and(|last| ts <= last) {
                                    // skip duplicate from device buffer on reconnect
                                } else {
                                    skipping_dups = false;
                                    last_seen_epoch = Some(ts);
                                    pending_batch.push(idle_entry);
                                }
                            } else {
                                last_seen_epoch = Some(ts);
                                pending_batch.push(idle_entry);
                            }
                        }
                        if !pending_batch.is_empty() {
                            commit_batch(&app, &stream_key, &store, &mut pending_batch).await;
                        }
                    }
                    line_res = reader.read_until(b'\n', &mut raw_buf) => {
                        match line_res {
                            Ok(0) | Err(_) => {
                                if let Some(last) = assembler.flush() {
                                    
                                    let ts = (last.timestamp_sec, last.timestamp_nanos);
                                    if !skipping_dups || last_seen_epoch.is_none_or(|l| ts > l) {
                                        last_seen_epoch = Some(ts);
                                        pending_batch.push(last);
                                    }
                                }
                                if !pending_batch.is_empty() {
                                    commit_batch(&app, &stream_key, &store, &mut pending_batch).await;
                                }
                                break;
                            }
                            Ok(_) => {
                                if !announced {
                                    announced = true;
                                    attempt = 0;
                                    emit_stream_status(&app, &stream_key, "streaming", None, 0);
                                }
                                if raw_buf.ends_with(b"\n") {
                                    raw_buf.pop();
                                }
                                let line = String::from_utf8_lossy(&raw_buf);
                                if let Some(entry) = assembler.push_line(&line) {
                                    
                                    let ts = (entry.timestamp_sec, entry.timestamp_nanos);
                                    if skipping_dups {
                                        if last_seen_epoch.is_some_and(|last| ts <= last) {
                                            continue;
                                        }
                                        skipping_dups = false;
                                    }
                                    last_seen_epoch = Some(ts);
                                    pending_batch.push(entry);
                                    if pending_batch.len() >= 128 {
                                        commit_batch(&app, &stream_key, &store, &mut pending_batch).await;
                                    }
                                }
                            }
                        }
                    }
                }
            }

            let _ = child.kill().await;
            if *cancel_rx.borrow() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(60)).await;
            let err_msg = stderr_last
                .lock()
                .ok()
                .map(|g| g.clone())
                .filter(|s| !s.is_empty());
            attempt = if announced { 1 } else { attempt.saturating_add(1) };
            let state = if err_msg.is_some() { "error" } else { "reconnecting" };
            emit_stream_status(&app, &stream_key, state, err_msg, attempt);
            tokio::time::sleep(reconnect_delay(attempt)).await;
        }
    });
}

/// Exponential backoff: 1.2s, 2.4s, 4.8s, 9.6s, then capped at 10s.
fn reconnect_delay(attempt: u32) -> Duration {
    let exp = attempt.saturating_sub(1).min(4);
    Duration::from_millis(1200u64.saturating_mul(1u64 << exp).min(10_000))
}

fn emit_stream_status(
    app: &AppHandle,
    stream_key: &str,
    state: &str,
    message: Option<String>,
    attempt: u32,
) {
    let _ = app.emit(
        "stream-status",
        StreamStatusEvent {
            stream_key: stream_key.to_string(),
            state: state.to_string(),
            message,
            attempt,
        },
    );
}

async fn commit_batch(
    app: &AppHandle,
    stream_key: &str,
    store: &Arc<Mutex<StreamStore>>,
    batch: &mut Vec<LogEntry>,
) {
    let (total, bytes, need_pid_refresh) = {
        let mut guard = store.lock().await;
        let mut unseen_pid = false;
        for entry in batch.drain(..) {
            if entry.pid > 0 && !guard.pid_map.contains_key(&entry.pid) {
                unseen_pid = true;
            }
            guard.push_entry(entry);
        }
        (guard.entries.len(), guard.total_bytes, unseen_pid)
    };

    if need_pid_refresh {
        let guard = store.lock().await;
        guard.refresh_pids.notify_one();
    }

    let _ = app.emit(
        "stream-updated",
        StreamUpdateEvent {
            stream_key: stream_key.to_string(),
            total_buffered: total,
            buffer_bytes: bytes,
        },
    );
}

fn spawn_process_tracker(
    app: AppHandle,
    adb_path: PathBuf,
    serial: String,
    stream_key: String,
    store: Arc<Mutex<StreamStore>>,
    refresh_pids: Arc<Notify>,
    mut cancel_rx: watch::Receiver<bool>,
) {
    tauri::async_runtime::spawn(async move {
        let mut initialized = false;
        let mut prev_map: HashMap<u32, String> = HashMap::new();
        loop {
            tokio::select! {
                _ = cancel_rx.changed() => {
                    if *cancel_rx.borrow() {
                        break;
                    }
                }
                _ = refresh_pids.notified() => {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                _ = tokio::time::sleep(Duration::from_millis(2000)) => {}
            }

            if *cancel_rx.borrow() {
                break;
            }

            let new_map = fetch_process_map(&adb_path, &serial).await;
            if new_map.is_empty() {
                continue;
            }

            let mut lifecycle_events = Vec::new();
            if initialized {
                for (&pid, name) in &new_map {
                    if !prev_map.contains_key(&pid) && is_app_process(name) {
                        let (sec, nanos) = now_epoch();
                        let pkg = extract_package_from_process(name);
                        lifecycle_events.push(LogEntry {
                            id: 0,
                            entry_type: EntryType::ProcessStarted,
                            timestamp_sec: sec,
                            timestamp_nanos: nanos,
                            pid,
                            tid: pid,
                            uid: None,
                            level: LogLevel::Info,
                            tag: String::new(),
                            package_name: pkg.clone(),
                            process_name: name.clone(),
                            message: format!("PROCESS STARTED ({pid}) for package {pkg}"),
                            is_crash: false,
                            is_stacktrace: false,
                            line_count: 1,
                            buffer: String::new(),
                        });
                    }
                }
                for (&pid, name) in &prev_map {
                    if !new_map.contains_key(&pid) && is_app_process(name) {
                        let (sec, nanos) = now_epoch();
                        let pkg = extract_package_from_process(name);
                        lifecycle_events.push(LogEntry {
                            id: 0,
                            entry_type: EntryType::ProcessEnded,
                            timestamp_sec: sec,
                            timestamp_nanos: nanos,
                            pid,
                            tid: pid,
                            uid: None,
                            level: LogLevel::Info,
                            tag: String::new(),
                            package_name: pkg.clone(),
                            process_name: name.clone(),
                            message: format!("PROCESS ENDED ({pid}) for package {pkg}"),
                            is_crash: false,
                            is_stacktrace: false,
                            line_count: 1,
                            buffer: String::new(),
                        });
                    }
                }
            }

            {
                let mut guard = store.lock().await;
                // Backfill recent entries that were missing package_name
                let mut did_backfill = false;
                for entry in guard.entries.iter_mut().rev().take(2000) {
                    if entry.package_name.is_empty() {
                        if let Some(name) = new_map.get(&entry.pid) {
                            entry.process_name = name.clone();
                            entry.package_name = extract_package_from_process(name);
                            did_backfill = true;
                        }
                    }
                }
                if did_backfill {
                    guard.backfill_version += 1;
                }
                for (pid, name) in &new_map {
                    guard.pid_map.insert(*pid, name.clone());
                }
                for ev in lifecycle_events.drain(..) {
                    guard.push_entry(ev);
                }
                if !guard.entries.is_empty() {
                    let _ = app.emit(
                        "stream-updated",
                        StreamUpdateEvent {
                            stream_key: stream_key.clone(),
                            total_buffered: guard.entries.len(),
                            buffer_bytes: guard.total_bytes,
                        },
                    );
                }
            }

            prev_map = new_map;
            initialized = true;
        }
    });
}

fn is_app_process(name: &str) -> bool {
    !name.starts_with('[') && name.contains('.')
}

// ---------------- Tauri Commands ----------------

#[tauri::command]
pub async fn get_adb_status(state: tauri::State<'_, AppState>) -> Result<Option<String>, String> {
    Ok(state
        .get_adb_path()
        .await
        .map(|p| p.to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn set_adb_path(
    state: tauri::State<'_, AppState>,
    path: Option<String>,
) -> Result<Option<String>, String> {
    {
        let mut guard = state.custom_adb_path.write().await;
        *guard = path.filter(|s| !s.trim().is_empty());
    }
    Ok(state
        .get_adb_path()
        .await
        .map(|p| p.to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn list_connected_devices(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<DeviceInfo>, String> {
    let mut devs = if let Some(adb) = state.get_adb_path().await {
        let mut cache = state.prop_cache.lock().await;
        list_devices(&adb, &mut cache).await.unwrap_or_default()
    } else {
        Vec::new()
    };
    let offline = state.offline_devices.lock().await.clone();
    devs.extend(offline);
    Ok(devs)
}

#[tauri::command]
pub async fn wifi_adb_connect(
    state: tauri::State<'_, AppState>,
    address: String,
) -> Result<String, String> {
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    run_adb_capture(&adb, &["connect", address.trim()]).await
}

#[tauri::command]
pub async fn wifi_adb_pair(
    state: tauri::State<'_, AppState>,
    address: String,
    code: String,
) -> Result<String, String> {
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    run_adb_capture(&adb, &["pair", address.trim(), code.trim()]).await
}

#[tauri::command]
pub async fn start_device_stream(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    serial: String,
    buffers: Vec<String>,
) -> Result<String, String> {
    ensure_stream_started(&app, &state, &serial, buffers).await
}

#[tauri::command]
pub async fn restart_device_stream(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    serial: String,
    buffers: Vec<String>,
) -> Result<String, String> {
    let mut norm = if buffers.is_empty() {
        vec!["main".into(), "system".into(), "crash".into()]
    } else {
        buffers.clone()
    };
    norm.sort();
    norm.dedup();
    let stream_key = format!("live:{}:{}", serial, norm.join(","));

    if let Some(old) = state.streams.lock().await.remove(&stream_key) {
        let mut guard = old.lock().await;
        if let Some(tx) = guard.cancel_tx.take() {
            let _ = tx.send(true);
        }
    }
    {
        let mut caches = state.pane_caches.lock().await;
        for cache in caches.values_mut() {
            if cache.stream_key == stream_key {
                cache.min_entry_id = 0;
                cache.max_entry_id = None;
                cache.matched_ids.clear();
                cache.display_slots.clear();
                cache.last_scanned_id = 0;
            }
        }
    }
    ensure_stream_started(&app, &state, &serial, buffers).await
}

#[tauri::command]
pub async fn clear_stream_buffer(
    state: tauri::State<'_, AppState>,
    pane_id: Option<String>,
    stream_key: String,
    clear_device: bool,
) -> Result<u64, String> {
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    let Some(store_arc) = store_opt else {
        return Ok(0);
    };
    let (serial, next_id) = {
        let mut guard = store_arc.lock().await;
        if clear_device && !guard.is_offline {
            guard.clear();
        }
        (guard.serial.clone(), guard.next_id)
    };
    if let Some(pid) = pane_id {
        let mut caches = state.pane_caches.lock().await;
        if let Some(cache) = caches.get_mut(&pid) {
            cache.min_entry_id = next_id;
            cache.max_entry_id = None;
            cache.matched_ids.clear();
            cache.display_slots.clear();
            cache.error_count = 0;
            cache.warn_count = 0;
            cache.last_scanned_id = next_id.saturating_sub(1);
        }
    }
    if clear_device && !serial.starts_with("offline://") {
        if let Some(adb) = state.get_adb_path().await {
            let _ = run_adb_capture(&adb, &["-s", &serial, "logcat", "-c"]).await;
        }
    }
    Ok(next_id)
}

#[tauri::command]
pub async fn set_package_aliases(
    state: tauri::State<'_, AppState>,
    aliases: PackageAliasMap,
) -> Result<(), String> {
    {
        let mut guard = state.aliases.write().await;
        *guard = aliases;
    }
    let mut ver = state.aliases_version.write().await;
    *ver += 1;
    Ok(())
}

#[tauri::command]
pub async fn set_max_buffer_mb(
    state: tauri::State<'_, AppState>,
    mb: usize,
) -> Result<(), String> {
    let bytes = mb.clamp(1, 256) * 1024 * 1024;
    *state.max_buffer_bytes.write().await = bytes;
    let streams = state.streams.lock().await;
    for s in streams.values() {
        let mut guard = s.lock().await;
        guard.max_bytes = bytes;
    }
    Ok(())
}

#[tauri::command]
pub async fn get_installed_packages(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<Vec<String>, String> {
    if serial.starts_with("offline://") {
        return Ok(Vec::new());
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    list_installed_packages(&adb, &serial).await
}

enum CompiledFoldKind {
    Tag(String),
    Contains(String),
    Regex(regex::Regex),
}

struct CompiledFoldRule {
    label: String,
    kind: CompiledFoldKind,
}

fn compile_fold_rules(rules: &[FoldRuleInput]) -> Vec<CompiledFoldRule> {
    let mut out = Vec::new();
    for r in rules {
        if !r.enabled || r.pattern.trim().is_empty() {
            continue;
        }
        let pat = r.pattern.trim();
        match r.kind.as_str() {
            "tag" => out.push(CompiledFoldRule {
                label: format!("Tag: {pat}"),
                kind: CompiledFoldKind::Tag(pat.to_ascii_lowercase()),
            }),
            "message_contains" => out.push(CompiledFoldRule {
                label: format!("Contains: {pat}"),
                kind: CompiledFoldKind::Contains(pat.to_ascii_lowercase()),
            }),
            "regex" => {
                if let Ok(re) = RegexBuilder::new(pat).case_insensitive(true).build() {
                    out.push(CompiledFoldRule {
                        label: format!("Regex: {pat}"),
                        kind: CompiledFoldKind::Regex(re),
                    });
                }
            }
            _ => {}
        }
    }
    out
}

fn match_fold_rule<'a>(entry: &LogEntry, compiled: &'a [CompiledFoldRule]) -> Option<&'a str> {
    if entry.entry_type != EntryType::Log {
        return None;
    }
    for r in compiled {
        let hit = match &r.kind {
            CompiledFoldKind::Tag(t) => entry.tag.to_ascii_lowercase() == *t,
            CompiledFoldKind::Contains(c) => entry.message.to_ascii_lowercase().contains(c),
            CompiledFoldKind::Regex(re) => re.is_match(&entry.message) || re.is_match(&entry.tag),
        };
        if hit {
            return Some(r.label.as_str());
        }
    }
    None
}

#[tauri::command]
pub async fn sync_pane_query(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    query: String,
    case_sensitive: bool,
    min_entry_id: u64,
    max_entry_id: Option<u64>,
    fold_rules: Option<Vec<FoldRuleInput>>,
    expanded_fold_ids: Option<Vec<u64>>,
) -> Result<QueryEvalResult, String> {
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    let Some(store_arc) = store_opt else {
        return Ok(QueryEvalResult {
            total_buffered: 0,
            filtered_count: 0,
            first_entry_id: 0,
            front_evicted: 0,
            tail_start_index: 0,
            tail_entries: Vec::new(),
            error_count: 0,
            warn_count: 0,
            buffer_bytes: 0,
            markers: Vec::new(),
            stacktrace_indices: Vec::new(),
            query_error: None,
            query_name: None,
        });
    };

    let aliases = state.aliases.read().await.clone();
    let aliases_ver = *state.aliases_version.read().await;
    let now_sec = now_epoch().0;

    let store = store_arc.lock().await;
    let mut caches = state.pane_caches.lock().await;
    let cache = caches.entry(pane_id).or_default();

    let needs_full_rebuild = cache.stream_key != stream_key
        || cache.query_str != query
        || cache.case_sensitive != case_sensitive
        || cache.min_entry_id != min_entry_id
        || cache.max_entry_id != max_entry_id
        || cache.aliases_version != aliases_ver
        || cache.backfill_version != store.backfill_version;

    if needs_full_rebuild {
        cache.stream_key = stream_key;
        cache.query_str = query.clone();
        cache.case_sensitive = case_sensitive;
        cache.min_entry_id = min_entry_id;
        cache.max_entry_id = max_entry_id;
        cache.aliases_version = aliases_ver;
        cache.backfill_version = store.backfill_version;
        cache.last_age_eval_sec = now_sec;
        cache.matched_ids.clear();
        cache.display_slots.clear();
        cache.error_count = 0;
        cache.warn_count = 0;
        cache.last_scanned_id = 0;

        match compile_query(&query, case_sensitive) {
            Ok(compiled) => {
                cache.compiled = Some(compiled);
                cache.query_error = None;
            }
            Err(err) => {
                cache.compiled = None;
                cache.query_error = Some(err);
            }
        }
    }

    // Prune matched_ids evicted from ring buffer (ids are strictly increasing -> binary search)
    let mut front_evicted_raw = 0usize;
    let mut slots_dirty = needs_full_rebuild;
    if let Some(front) = store.entries.front() {
        let front_id = front.id;
        let first_keep = cache.matched_ids.partition_point(|&id| id < front_id);
        if first_keep >= cache.matched_ids.len() {
            if !cache.matched_ids.is_empty() {
                front_evicted_raw = cache.matched_ids.len();
                cache.matched_ids.clear();
            }
        } else if first_keep > 0 {
            front_evicted_raw = first_keep;
            cache.matched_ids.drain(0..first_keep);
        }
    } else if !cache.matched_ids.is_empty() {
        front_evicted_raw = cache.matched_ids.len();
        cache.matched_ids.clear();
    }

    // Incremental `age:` maintenance once per second without recompiling query
    if !needs_full_rebuild && cache.last_age_eval_sec != now_sec {
        if let Some(ref compiled) = cache.compiled {
            if compiled.has_age_filter {
                cache.last_age_eval_sec = now_sec;
                slots_dirty = true;
                if compiled.has_negated_age {
                    cache.matched_ids.clear();
                    cache.display_slots.clear();
                    cache.last_scanned_id = 0;
                } else {
                    let before_len = cache.matched_ids.len();
                    cache.matched_ids.retain(|&id| {
                        store
                            .get_by_id(id)
                            .is_some_and(|e| compiled.matches(e, &aliases, now_sec))
                    });
                    front_evicted_raw += before_len.saturating_sub(cache.matched_ids.len());
                }
            }
        }
    }

    // O(1) slice offset into VecDeque instead of scanning from front
    let new_start = cache.matched_ids.len();
    if let Some(ref compiled) = cache.compiled {
        if let Some(front) = store.entries.front() {
            let start_scan_id = cache.last_scanned_id.max(min_entry_id.saturating_sub(1));
            let skip_count = start_scan_id
                .saturating_add(1)
                .saturating_sub(front.id) as usize;
            for entry in store.entries.iter().skip(skip_count) {
                if let Some(max_id) = max_entry_id {
                    if entry.id > max_id {
                        break;
                    }
                }
                if compiled.matches(entry, &aliases, now_sec) {
                    cache.matched_ids.push(entry.id);
                }
                cache.last_scanned_id = entry.id;
            }
        }
    }

    // Build display_slots with consecutive FoldRule grouping
    let fold_sig_parts: Vec<(String, String, String, bool)> = fold_rules
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|r| (r.id.clone(), r.kind.clone(), r.pattern.clone(), r.enabled))
        .collect();
    let compiled_folds = fold_rules
        .as_deref()
        .map(compile_fold_rules)
        .unwrap_or_default();
    let expanded_set: HashSet<u64> = expanded_fold_ids
        .unwrap_or_default()
        .into_iter()
        .collect();

    let prev_first_slot_id = cache.display_slots.first().map(|s| s.entry_id);
    let fold_sig = {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        for (id, kind, pattern, enabled) in fold_sig_parts {
            id.hash(&mut hasher);
            kind.hash(&mut hasher);
            pattern.hash(&mut hasher);
            enabled.hash(&mut hasher);
        }
        let mut expanded_sorted: Vec<u64> = expanded_set.iter().copied().collect();
        expanded_sorted.sort_unstable();
        expanded_sorted.hash(&mut hasher);
        hasher.finish()
    };
    let folds_changed = cache.fold_sig != fold_sig;
    cache.fold_sig = fold_sig;
    let mut slots_changed = true;

    if compiled_folds.is_empty() {
        // Without folding, display_slots maps 1:1 to matched_ids -> update incrementally.
        let can_incremental = !slots_dirty
            && !folds_changed
            && cache.display_slots.len() == new_start + front_evicted_raw;
        if can_incremental {
            if front_evicted_raw > 0 {
                cache.display_slots.drain(0..front_evicted_raw);
            }
            slots_changed = front_evicted_raw > 0 || cache.matched_ids.len() > new_start;
            cache.display_slots.reserve(cache.matched_ids.len() - new_start);
            for &eid in &cache.matched_ids[new_start..] {
                cache.display_slots.push(DisplaySlot {
                    entry_id: eid,
                    folded_count: 1,
                    folded_label: None,
                });
            }
        } else {
            cache.display_slots.clear();
            cache.display_slots.reserve(cache.matched_ids.len());
            for &eid in &cache.matched_ids {
                cache.display_slots.push(DisplaySlot {
                    entry_id: eid,
                    folded_count: 1,
                    folded_label: None,
                });
            }
        }
    } else {
        cache.display_slots.clear();
        let mut i = 0;
        let len = cache.matched_ids.len();
        while i < len {
            let eid = cache.matched_ids[i];
            let Some(entry) = store.get_by_id(eid) else {
                i += 1;
                continue;
            };
            if let Some(label) = match_fold_rule(entry, &compiled_folds) {
                if expanded_set.contains(&eid) {
                    cache.display_slots.push(DisplaySlot {
                        entry_id: eid,
                        folded_count: 1,
                        folded_label: None,
                    });
                    i += 1;
                    continue;
                }
                let mut j = i + 1;
                while j < len {
                    let next_id = cache.matched_ids[j];
                    if expanded_set.contains(&next_id) {
                        break;
                    }
                    if let Some(next_entry) = store.get_by_id(next_id) {
                        if match_fold_rule(next_entry, &compiled_folds) == Some(label) {
                            j += 1;
                            continue;
                        }
                    }
                    break;
                }
                let run_len = j - i;
                cache.display_slots.push(DisplaySlot {
                    entry_id: eid,
                    folded_count: run_len,
                    folded_label: Some(label.to_string()),
                });
                i = j;
            } else {
                cache.display_slots.push(DisplaySlot {
                    entry_id: eid,
                    folded_count: 1,
                    folded_label: None,
                });
                i += 1;
            }
        }
    }

    let front_evicted = if compiled_folds.is_empty() {
        front_evicted_raw
    } else if prev_first_slot_id != cache.display_slots.first().map(|s| s.entry_id) && front_evicted_raw > 0 {
        // Signal cache shift conservatively on fold rebuild
        usize::MAX
    } else {
        0
    };

    // Build bucket-downsampled scrollbar markers (<= 480 ticks) & stacktrace jump indices.
    // Reuse the previous snapshot when display_slots did not change.
    let total_display = cache.display_slots.len();
    let cached_stats = if slots_changed { None } else { cache.stats.clone() };
    let (markers, stacktrace_indices, err_cnt, warn_cnt) = if let Some(s) = cached_stats {
        (s.markers, s.stacktrace_indices, s.error_count, s.warn_count)
    } else {
    const MAX_MARKER_BUCKETS: usize = 480;
    let mut bucket_levels: Vec<Option<(usize, u8)>> = if total_display > 0 {
        vec![None; total_display.min(MAX_MARKER_BUCKETS)]
    } else {
        Vec::new()
    };
    let mut stacktrace_indices = Vec::new();
    let mut err_cnt = 0usize;
    let mut warn_cnt = 0usize;

    for (idx, slot) in cache.display_slots.iter().enumerate() {
        if let Some(entry) = store.get_by_id(slot.entry_id) {
            if entry.entry_type == EntryType::Log && slot.folded_label.is_none() {
                let lvl_u8 = match entry.level {
                    LogLevel::Error | LogLevel::Assert => {
                        err_cnt += 1;
                        Some(entry.level as u8)
                    }
                    LogLevel::Warn => {
                        warn_cnt += 1;
                        Some(entry.level as u8)
                    }
                    _ => None,
                };
                if let Some(lv) = lvl_u8 {
                    let b_len = bucket_levels.len();
                    if b_len > 0 {
                        let b_idx = (idx * b_len) / total_display;
                        match bucket_levels[b_idx] {
                            Some((_, prev_lv)) if prev_lv >= lv => {}
                            _ => bucket_levels[b_idx] = Some((idx, lv)),
                        }
                    }
                }
                if entry.is_stacktrace || entry.is_crash {
                    stacktrace_indices.push(idx);
                }
            }
        }
    }

    let markers: Vec<MarkerTick> = bucket_levels
        .into_iter()
        .flatten()
        .map(|(filtered_index, level)| MarkerTick {
            filtered_index,
            level,
        })
        .collect();

    cache.stats = Some(StatsSnapshot {
        markers: markers.clone(),
        stacktrace_indices: stacktrace_indices.clone(),
        error_count: err_cnt,
        warn_count: warn_cnt,
    });
    (markers, stacktrace_indices, err_cnt, warn_cnt)
    };

    cache.error_count = err_cnt;
    cache.warn_count = warn_cnt;

    let tail_start_index = total_display.saturating_sub(100);
    let tail_entries: Vec<DisplayRow> = cache.display_slots[tail_start_index..]
        .iter()
        .filter_map(|slot| {
            store.get_by_id(slot.entry_id).cloned().map(|entry| DisplayRow {
                entry,
                folded_count: slot.folded_count,
                folded_label: slot.folded_label.clone(),
            })
        })
        .collect();

    Ok(QueryEvalResult {
        total_buffered: store.entries.len(),
        filtered_count: total_display,
        first_entry_id: cache.display_slots.first().map(|s| s.entry_id).unwrap_or(0),
        front_evicted,
        tail_start_index,
        tail_entries,
        error_count: err_cnt,
        warn_count: warn_cnt,
        buffer_bytes: store.total_bytes,
        markers,
        stacktrace_indices,
        query_error: cache.query_error.clone(),
        query_name: cache.compiled.as_ref().and_then(|c| c.name.clone()),
    })
}

#[tauri::command]
pub async fn get_pane_slice(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    offset: usize,
    limit: usize,
) -> Result<Vec<DisplayRow>, String> {
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    let Some(store_arc) = store_opt else {
        return Ok(Vec::new());
    };
    let caches = state.pane_caches.lock().await;
    let Some(cache) = caches.get(&pane_id) else {
        return Ok(Vec::new());
    };
    if offset >= cache.display_slots.len() {
        return Ok(Vec::new());
    }
    let end = (offset + limit).min(cache.display_slots.len());
    let slots = &cache.display_slots[offset..end];

    let store = store_arc.lock().await;
    let mut out = Vec::with_capacity(slots.len());
    for slot in slots {
        if let Some(e) = store.get_by_id(slot.entry_id) {
            out.push(DisplayRow {
                entry: e.clone(),
                folded_count: slot.folded_count,
                folded_label: slot.folded_label.clone(),
            });
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn find_index_by_timestamp(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    target_sec: i64,
    target_nanos: u32,
) -> Result<Option<usize>, String> {
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    let Some(store_arc) = store_opt else {
        return Ok(None);
    };
    let store = store_arc.lock().await;
    let caches = state.pane_caches.lock().await;
    let Some(cache) = caches.get(&pane_id) else {
        return Ok(None);
    };
    let slots = &cache.display_slots;
    if slots.is_empty() {
        return Ok(None);
    }

    let target = (target_sec as i128) * 1_000_000_000 + (target_nanos as i128);
    let slot_ts = |idx: usize| -> i128 {
        store
            .get_by_id(slots[idx].entry_id)
            .map(|e| (e.timestamp_sec as i128) * 1_000_000_000 + (e.timestamp_nanos as i128))
            .unwrap_or(0)
    };

    let idx = slots.partition_point(|slot| {
        let ts = store
            .get_by_id(slot.entry_id)
            .map(|e| (e.timestamp_sec as i128) * 1_000_000_000 + (e.timestamp_nanos as i128))
            .unwrap_or(0);
        ts < target
    });

    if idx == 0 {
        return Ok(Some(0));
    }
    if idx >= slots.len() {
        return Ok(Some(slots.len() - 1));
    }
    let diff_prev = (target - slot_ts(idx - 1)).abs();
    let diff_curr = (slot_ts(idx) - target).abs();
    Ok(Some(if diff_prev <= diff_curr { idx - 1 } else { idx }))
}

#[tauri::command]
pub async fn get_latest_entry_id(
    state: tauri::State<'_, AppState>,
    stream_key: String,
) -> Result<u64, String> {
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    if let Some(store_arc) = store_opt {
        let store = store_arc.lock().await;
        return Ok(store.next_id.saturating_sub(1));
    }
    Ok(0)
}

#[tauri::command]
pub async fn find_in_pane(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    pattern: String,
    is_regex: bool,
    case_sensitive: bool,
) -> Result<Vec<usize>, String> {
    if pattern.is_empty() {
        return Ok(Vec::new());
    }
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    let Some(store_arc) = store_opt else {
        return Ok(Vec::new());
    };
    let ids: Vec<u64> = {
        let caches = state.pane_caches.lock().await;
        caches
            .get(&pane_id)
            .map(|c| c.display_slots.iter().map(|s| s.entry_id).collect())
            .unwrap_or_default()
    };
    let re = if is_regex {
        Some(
            regex::RegexBuilder::new(&pattern)
                .case_insensitive(!case_sensitive)
                .build()
                .map_err(|e| format!("Invalid regex: {e}"))?,
        )
    } else {
        None
    };
    let pat_lower = pattern.to_ascii_lowercase();

    let store = store_arc.lock().await;
    let mut hits = Vec::new();
    for (idx, eid) in ids.iter().enumerate() {
        if let Some(entry) = store.get_by_id(*eid) {
            let matched = if let Some(ref r) = re {
                r.is_match(&entry.message) || r.is_match(&entry.tag) || r.is_match(&entry.package_name)
            } else if case_sensitive {
                entry.message.contains(&pattern)
                    || entry.tag.contains(&pattern)
                    || entry.package_name.contains(&pattern)
            } else {
                entry.message.to_ascii_lowercase().contains(&pat_lower)
                    || entry.tag.to_ascii_lowercase().contains(&pat_lower)
                    || entry.package_name.to_ascii_lowercase().contains(&pat_lower)
            };
            if matched {
                hits.push(idx);
            }
        }
    }
    Ok(hits)
}

#[tauri::command]
pub async fn get_autocomplete_suggestions(
    state: tauri::State<'_, AppState>,
    stream_key: String,
) -> Result<AutocompleteSuggestions, String> {
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    let Some(store_arc) = store_opt else {
        return Ok(AutocompleteSuggestions {
            tags: Vec::new(),
            packages: Vec::new(),
            processes: Vec::new(),
        });
    };
    let store = store_arc.lock().await;
    Ok(AutocompleteSuggestions {
        tags: store.known_tags.to_sorted_vec(),
        packages: store.known_packages.to_sorted_vec(),
        processes: store.known_processes.to_sorted_vec(),
    })
}

#[tauri::command]
pub async fn export_pane_logs(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    file_path: String,
    format: String,
    device: Option<DeviceInfo>,
) -> Result<usize, String> {
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    let Some(store_arc) = store_opt else {
        return Err("Stream not active".to_string());
    };
    let (ids, query_str) = {
        let caches = state.pane_caches.lock().await;
        let Some(c) = caches.get(&pane_id) else {
            return Err("Pane cache not ready".to_string());
        };
        (c.matched_ids.clone(), c.query_str.clone())
    };
    let aliases = state.aliases.read().await;
    let project_ids = aliases.get("mine").cloned().unwrap_or_default();

    let store = store_arc.lock().await;
    let entries: Vec<&LogEntry> = ids.iter().filter_map(|id| store.get_by_id(*id)).collect();
    let path = PathBuf::from(&file_path);

    if format == "txt" {
        export_plain_text(&path, &entries)
    } else {
        export_logcat_json(&path, device.as_ref(), &query_str, project_ids, &entries)
    }
}

#[tauri::command]
pub async fn import_logcat_file(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    file_path: String,
) -> Result<(DeviceInfo, String, Option<String>), String> {
    let path = PathBuf::from(&file_path);
    let (meta, entries) = import_logcat_json(&path)?;

    let mut counter = state.offline_counter.lock().await;
    let id = *counter;
    *counter += 1;
    drop(counter);

    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "imported.logcat".to_string());
    let serial = format!("offline://{id}");

    let mut dev = DeviceInfo {
        serial: serial.clone(),
        state: "offline_file".to_string(),
        model: format!("📄 {file_name}"),
        product: file_name,
        android_version: String::new(),
        api_level: None,
        connection_type: "file".to_string(),
        is_offline_file: true,
    };
    let mut filter_hint = None;
    if let Some(m) = meta {
        if let Some(d) = m.device {
            if !d.model.is_empty() {
                dev.model = format!("📄 {} ({})", dev.product, d.model);
            }
            dev.android_version = d.release;
            dev.api_level = d.sdk;
        }
        filter_hint = m.filter;
    }

    let max_bytes = (*state.max_buffer_bytes.read().await).max(64 * 1024 * 1024);
    let mut store = StreamStore::new(serial.clone(), true, max_bytes);
    for e in entries {
        store.push_entry(e);
    }

    state
        .streams
        .lock()
        .await
        .insert(serial.clone(), Arc::new(Mutex::new(store)));
    state.offline_devices.lock().await.push(dev.clone());

    let devs = list_connected_devices_inner(&state).await;
    let _ = app.emit("devices-changed", &devs);

    Ok((dev, serial, filter_hint))
}

async fn list_connected_devices_inner(state: &AppState) -> Vec<DeviceInfo> {
    let mut devs = if let Some(adb) = state.get_adb_path().await {
        let mut cache = state.prop_cache.lock().await;
        list_devices(&adb, &mut cache).await.unwrap_or_default()
    } else {
        Vec::new()
    };
    let offline = state.offline_devices.lock().await.clone();
    devs.extend(offline);
    devs
}

#[tauri::command]
pub async fn take_device_screenshot(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<String, String> {
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let bytes = run_adb_bytes(&adb, &["-s", &serial, "exec-out", "screencap", "-p"]).await?;
    Ok(format!("data:image/png;base64,{}", BASE64.encode(&bytes)))
}

#[tauri::command]
pub async fn save_base64_png(data_url: String, file_path: String) -> Result<(), String> {
    let b64 = data_url
        .strip_prefix("data:image/png;base64,")
        .unwrap_or(&data_url);
    let bytes = BASE64
        .decode(b64)
        .map_err(|e| format!("Invalid PNG data: {e}"))?;
    std::fs::write(&file_path, bytes).map_err(|e| format!("Failed to save PNG: {e}"))
}

#[tauri::command]
pub async fn copy_base64_png_to_clipboard(data_url: String) -> Result<(), String> {
    let b64 = data_url
        .strip_prefix("data:image/png;base64,")
        .unwrap_or(&data_url);
    let bytes = BASE64
        .decode(b64)
        .map_err(|e| format!("Invalid PNG data: {e}"))?;
    let img = image::load_from_memory(&bytes)
        .map_err(|e| format!("Failed to decode PNG: {e}"))?
        .to_rgba8();
    let (w, h) = img.dimensions();
    let mut clipboard = arboard::Clipboard::new().map_err(|e| format!("Clipboard error: {e}"))?;
    clipboard
        .set_image(arboard::ImageData {
            width: w as usize,
            height: h as usize,
            bytes: img.into_raw().into(),
        })
        .map_err(|e| format!("Failed to copy image: {e}"))
}

#[tauri::command]
pub async fn start_screen_record(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<(), String> {
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let remote_path = "/sdcard/logcat_studio_recording.mp4".to_string();
    let mut cmd = Command::new(&adb);
    cmd.args(["-s", &serial, "shell", "screenrecord", &remote_path])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    configure_background_command(&mut cmd);
    let child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start screenrecord: {e}"))?;

    state.screen_records.lock().await.insert(
        serial,
        ScreenRecordSession {
            remote_path,
            child,
        },
    );
    Ok(())
}

#[tauri::command]
pub async fn stop_screen_record(
    state: tauri::State<'_, AppState>,
    serial: String,
    save_path: String,
) -> Result<(), String> {
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let mut session = state
        .screen_records
        .lock()
        .await
        .remove(&serial)
        .ok_or_else(|| "No active recording for device".to_string())?;

    // Send SIGINT to screenrecord on device so MP4 moov atom is finalized properly
    let _ = run_adb_capture(&adb, &["-s", &serial, "shell", "pkill", "-l", "INT", "screenrecord"]).await;
    tokio::time::sleep(Duration::from_millis(900)).await;
    let _ = session.child.kill().await;

    let pull_res = run_adb_capture(&adb, &["-s", &serial, "pull", &session.remote_path, &save_path]).await;
    let _ = run_adb_capture(&adb, &["-s", &serial, "shell", "rm", "-f", &session.remote_path]).await;
    pull_res.map(|_| ())
}

/// Android package / permission identifiers: dot-separated segments of `[A-Za-z0-9_]`.
fn is_valid_package_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && !s.starts_with('.')
        && !s.ends_with('.')
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
        && !s.chars().next().is_some_and(|c| c.is_ascii_digit())
}

/// adb serials (`emulator-5554`, `192.168.1.5:5555`, `R58M...`, `[fe80::1]:5555`) must not look like options.
fn is_valid_serial(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && !s.starts_with('-')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-' | '[' | ']' | '%'))
}

async fn launch_app(adb: &std::path::Path, serial: &str, pkg: &str) -> Result<(), String> {
    let out = run_adb_capture(
        adb,
        &["-s", serial, "shell", "monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1"],
    )
    .await?;
    if out.contains("No activities found") {
        return Err(format!("No launcher activity found for {pkg}"));
    }
    Ok(())
}

/// Parses `dumpsys package` runtime permission entries (`perm: granted=true|false`).
/// Returns permissions currently granted (`granted == true`) or currently denied.
fn parse_runtime_permissions(dump: &str, granted: bool) -> Vec<String> {
    let mut in_runtime = false;
    let mut out: Vec<String> = Vec::new();
    for line in dump.lines() {
        let trimmed = line.trim();
        if trimmed.ends_with("runtime permissions:") {
            in_runtime = true;
            continue;
        }
        if !in_runtime {
            continue;
        }
        if let Some((name, rest)) = trimmed.split_once(": granted=") {
            if name.contains('.') && !name.contains(' ') {
                let is_granted = rest.starts_with("true");
                if is_granted == granted && !out.iter().any(|p| p == name) {
                    out.push(name.to_string());
                }
                continue;
            }
        }
        if !line.starts_with(' ') || (!trimmed.is_empty() && !trimmed.contains("granted=") && !trimmed.contains("runtime permissions")) {
            in_runtime = false;
        }
    }
    out
}

#[tauri::command]
pub async fn process_debug_action(
    state: tauri::State<'_, AppState>,
    serial: String,
    action: String,
    package_name: Option<String>,
) -> Result<String, String> {
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }

    let clean_pkg = package_name
        .as_deref()
        .map(str::trim)
        .map(|p| p.split(':').next().unwrap_or(p))
        .filter(|p| !p.is_empty());
    // `adb shell` re-parses its arguments on the device, so reject anything that
    // is not a plain Android package name before it reaches the shell.
    if let Some(p) = clean_pkg {
        if !is_valid_package_name(p) {
            return Err(format!("Invalid package name: {p}"));
        }
    }

    match action.as_str() {
        "force_stop" => {
            let pkg = clean_pkg.ok_or_else(|| "Package name is required".to_string())?;
            run_adb_capture(&adb, &["-s", &serial, "shell", "am", "force-stop", pkg]).await?;
            Ok(pkg.to_string())
        }
        "restart" => {
            let pkg = clean_pkg.ok_or_else(|| "Package name is required".to_string())?;
            run_adb_capture(&adb, &["-s", &serial, "shell", "am", "force-stop", pkg]).await?;
            launch_app(&adb, &serial, pkg).await?;
            Ok(pkg.to_string())
        }
        "clear_data" | "clear_data_restart" => {
            let pkg = clean_pkg.ok_or_else(|| "Package name is required".to_string())?;
            let out = run_adb_capture(&adb, &["-s", &serial, "shell", "pm", "clear", pkg]).await?;
            if out.to_ascii_lowercase().contains("failed") {
                return Err(out.trim().to_string());
            }
            if action == "clear_data_restart" {
                launch_app(&adb, &serial, pkg).await?;
            }
            Ok(pkg.to_string())
        }
        "grant_permissions" | "revoke_permissions" | "revoke_permissions_restart" => {
            let pkg = clean_pkg.ok_or_else(|| "Package name is required".to_string())?;
            let dump = run_adb_capture(&adb, &["-s", &serial, "shell", "dumpsys", "package", pkg]).await?;
            let grant = action == "grant_permissions";
            let perms: Vec<String> = parse_runtime_permissions(&dump, !grant)
                .into_iter()
                .filter(|p| is_valid_package_name(p))
                .collect();
            let verb = if grant { "grant" } else { "revoke" };
            let mut changed = 0usize;
            for perm in &perms {
                if run_adb_capture(&adb, &["-s", &serial, "shell", "pm", verb, pkg, perm]).await.is_ok() {
                    changed += 1;
                }
            }
            if action == "revoke_permissions_restart" {
                run_adb_capture(&adb, &["-s", &serial, "shell", "am", "force-stop", pkg]).await?;
                launch_app(&adb, &serial, pkg).await?;
            }
            Ok(changed.to_string())
        }
        _ => Err(format!("Unsupported process action: {action}")),
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MappingStats {
    pub classes: usize,
    pub methods: usize,
}

/// Loads (or clears, when `path` is empty) an R8/ProGuard `mapping.txt` used for retracing.
#[tauri::command]
pub async fn load_mapping_file(
    state: tauri::State<'_, AppState>,
    path: String,
) -> Result<MappingStats, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        *state.mapping.write().await = None;
        return Ok(MappingStats { classes: 0, methods: 0 });
    }
    let mapping = tokio::task::spawn_blocking(move || -> Result<Mapping, String> {
        let bytes = std::fs::read(&trimmed).map_err(|e| format!("Failed to read mapping file: {e}"))?;
        Ok(parse_mapping(&String::from_utf8_lossy(&bytes)))
    })
    .await
    .map_err(|e| e.to_string())??;
    if mapping.class_count() == 0 {
        return Err("No class mappings found in file".to_string());
    }
    let stats = MappingStats {
        classes: mapping.class_count(),
        methods: mapping.method_count(),
    };
    *state.mapping.write().await = Some(Arc::new(mapping));
    Ok(stats)
}

/// Retraces obfuscated stack traces with the currently loaded mapping.
#[tauri::command]
pub async fn retrace_text(state: tauri::State<'_, AppState>, text: String) -> Result<String, String> {
    let mapping = state
        .mapping
        .read()
        .await
        .clone()
        .ok_or_else(|| "NO_MAPPING".to_string())?;
    tokio::task::spawn_blocking(move || mapping.retrace(&text))
        .await
        .map_err(|e| e.to_string())
}

/// Detects `applicationId`s declared in the project's Gradle scripts (for the `mine` alias).
#[tauri::command]
pub async fn detect_project_packages(project_root: String) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || crate::project::detect_application_ids(&project_root))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn dispose_panes(
    state: tauri::State<'_, AppState>,
    pane_ids: Vec<String>,
) -> Result<(), String> {
    let referenced_keys: HashSet<String> = {
        let mut caches = state.pane_caches.lock().await;
        for pid in &pane_ids {
            caches.remove(pid);
        }
        caches.values().map(|c| c.stream_key.clone()).collect()
    };

    let mut to_stop = Vec::new();
    {
        let mut streams = state.streams.lock().await;
        let orphan_keys: Vec<String> = streams
            .keys()
            .filter(|k| !k.starts_with("offline://") && !referenced_keys.contains(*k))
            .cloned()
            .collect();
        for k in orphan_keys {
            if let Some(s) = streams.remove(&k) {
                to_stop.push(s);
            }
        }
    }

    for s in to_stop {
        let mut guard = s.lock().await;
        if let Some(tx) = guard.cancel_tx.take() {
            let _ = tx.send(true);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn open_in_external_editor(
    command_template: String,
    project_root: Option<String>,
    file_name: String,
    line: u32,
    package_hint: Option<String>,
) -> Result<bool, String> {
    let template = command_template.trim();
    if template.is_empty() {
        return Ok(false);
    }

    let resolved_path = if let Some(root) = project_root.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        find_file_under_root(PathBuf::from(root), &file_name, package_hint.as_deref())
    } else {
        None
    };

    let Some(target_file) = resolved_path else {
        return Ok(false);
    };

    let file_str = target_file.to_string_lossy().to_string();
    let tokens = parse_command_args(template);
    if tokens.is_empty() {
        return Ok(false);
    }

    let mut args: Vec<String> = tokens
        .into_iter()
        .map(|tok| {
            tok.replace("{file}", &file_str)
                .replace("{line}", &line.to_string())
        })
        .collect();
    let program = args.remove(0);

    std::process::Command::new(&program)
        .args(&args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to launch {program}: {e}"))?;

    Ok(true)
}

fn find_file_under_root(
    root: PathBuf,
    target_name: &str,
    package_hint: Option<&str>,
) -> Option<PathBuf> {
    if !root.is_dir() {
        return None;
    }
    let hint_segments: Vec<String> = package_hint
        .map(|h| {
            h.trim()
                .split(['.', '/', '\\'])
                .filter(|s| !s.is_empty())
                .map(|s| s.to_ascii_lowercase())
                .collect()
        })
        .unwrap_or_default();

    let mut stack = vec![(root, 0usize)];
    let mut visited = 0usize;
    let mut best_match: Option<(usize, PathBuf)> = None;

    while let Some((dir, depth)) = stack.pop() {
        if depth > 12 || visited > 15_000 {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            let path = entry.path();
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            if path.is_dir() {
                if matches!(
                    name_s.as_ref(),
                    ".git" | "node_modules" | "build" | "target" | ".gradle" | ".idea" | "dist"
                ) {
                    continue;
                }
                stack.push((path, depth + 1));
            } else if name_s == target_name {
                if hint_segments.is_empty() {
                    return Some(path);
                }
                let score = score_path_against_hint(&path, &hint_segments);
                if score == hint_segments.len() {
                    return Some(path);
                }
                if best_match.as_ref().is_none_or(|(best_s, _)| score > *best_s) {
                    best_match = Some((score, path));
                }
            }
        }
    }
    best_match.map(|(_, p)| p)
}

fn score_path_against_hint(path: &std::path::Path, hint_segments: &[String]) -> usize {
    let parent_parts: Vec<String> = path
        .parent()
        .map(|p| {
            p.components()
                .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
                .collect()
        })
        .unwrap_or_default();
    if parent_parts.len() < hint_segments.len() {
        return hint_segments
            .iter()
            .filter(|seg| parent_parts.contains(seg))
            .count();
    }
    // Check trailing suffix match first, then fallback to segment overlap
    let tail = &parent_parts[parent_parts.len() - hint_segments.len()..];
    if tail == hint_segments {
        return hint_segments.len();
    }
    hint_segments
        .iter()
        .filter(|seg| parent_parts.contains(seg))
        .count()
}

fn parse_command_args(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for ch in input.chars() {
        match quote {
            Some(q) if ch == q => quote = None,
            Some(_) => cur.push(ch),
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            None => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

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
