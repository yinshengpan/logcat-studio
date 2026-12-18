use crate::adb::{
    fetch_process_map, list_devices, list_installed_packages, resolve_adb_path, run_adb_bytes,
    run_adb_capture,
};
use crate::logcat_io::{export_logcat_json, export_plain_text, import_logcat_json};
use crate::models::{
    AutocompleteSuggestions, DeviceInfo, EntryType, LogEntry, LogLevel, MarkerTick,
    PackageAliasMap, QueryEvalResult, StreamUpdateEvent,
};
use crate::parser::{now_epoch, LogcatStreamAssembler};
use crate::query::{compile_query, CompiledQuery};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{watch, Mutex, Notify, RwLock};

pub struct StreamStore {
    pub serial: String,
    pub is_offline: bool,
    pub entries: VecDeque<LogEntry>,
    pub total_bytes: usize,
    pub max_bytes: usize,
    pub next_id: u64,
    pub pid_map: HashMap<u32, String>,
    pub backfill_version: u64,
    pub known_tags: BTreeSet<String>,
    pub known_packages: BTreeSet<String>,
    pub known_processes: BTreeSet<String>,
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
            known_tags: BTreeSet::new(),
            known_packages: BTreeSet::new(),
            known_processes: BTreeSet::new(),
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

        if !entry.tag.is_empty() && self.known_tags.len() < 4000 {
            self.known_tags.insert(entry.tag.clone());
        }
        if !entry.package_name.is_empty() && self.known_packages.len() < 2000 {
            self.known_packages.insert(entry.package_name.clone());
        }
        if !entry.process_name.is_empty() && self.known_processes.len() < 2000 {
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
    pub matched_ids: Vec<u64>,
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
            matched_ids: Vec::new(),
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
        loop {
            if *cancel_rx.borrow() {
                break;
            }

            let mut cmd = Command::new(&adb_path);
            cmd.arg("-s").arg(&serial).arg("logcat");
            for b in &buffers {
                cmd.arg("-b").arg(b);
            }
            cmd.arg("-v").arg("long").arg("-v").arg("epoch");
            cmd.stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);

            let Ok(mut child) = cmd.spawn() else {
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            };

            let Some(stdout) = child.stdout.take() else {
                let _ = child.kill().await;
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            };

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
                            pending_batch.push(idle_entry);
                        }
                        if !pending_batch.is_empty() {
                            commit_batch(&app, &stream_key, &store, &mut pending_batch).await;
                        }
                    }
                    line_res = reader.read_until(b'\n', &mut raw_buf) => {
                        match line_res {
                            Ok(0) | Err(_) => {
                                if let Some(last) = assembler.flush() {
                                    pending_batch.push(last);
                                }
                                if !pending_batch.is_empty() {
                                    commit_batch(&app, &stream_key, &store, &mut pending_batch).await;
                                }
                                break;
                            }
                            Ok(_) => {
                                if raw_buf.ends_with(b"\n") {
                                    raw_buf.pop();
                                }
                                let line = String::from_utf8_lossy(&raw_buf);
                                if let Some(entry) = assembler.push_line(&line) {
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
            tokio::time::sleep(Duration::from_millis(1200)).await;
        }
    });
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

#[tauri::command]
pub async fn sync_pane_query(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    query: String,
    case_sensitive: bool,
    min_entry_id: u64,
    max_entry_id: Option<u64>,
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
        || cache.backfill_version != store.backfill_version
        || query.contains("age:");

    if needs_full_rebuild {
        cache.stream_key = stream_key;
        cache.query_str = query.clone();
        cache.case_sensitive = case_sensitive;
        cache.min_entry_id = min_entry_id;
        cache.max_entry_id = max_entry_id;
        cache.aliases_version = aliases_ver;
        cache.backfill_version = store.backfill_version;
        cache.matched_ids.clear();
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

    // Prune matched_ids evicted from ring buffer
    let mut front_evicted = 0usize;
    if let Some(front) = store.entries.front() {
        let front_id = front.id;
        if let Some(first_keep) = cache.matched_ids.iter().position(|&id| id >= front_id) {
            if first_keep > 0 {
                front_evicted = first_keep;
                cache.matched_ids.drain(0..first_keep);
            }
        } else if !cache.matched_ids.is_empty() {
            front_evicted = cache.matched_ids.len();
            cache.matched_ids.clear();
        }
    } else if !cache.matched_ids.is_empty() {
        front_evicted = cache.matched_ids.len();
        cache.matched_ids.clear();
    }

    if let Some(ref compiled) = cache.compiled {
        let start_scan_id = cache.last_scanned_id.max(min_entry_id.saturating_sub(1));
        for entry in &store.entries {
            if entry.id <= start_scan_id {
                continue;
            }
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

    // Build scrollbar markers & stacktrace jump indices
    let mut markers = Vec::new();
    let mut stacktrace_indices = Vec::new();
    let mut err_cnt = 0usize;
    let mut warn_cnt = 0usize;

    for (idx, &eid) in cache.matched_ids.iter().enumerate() {
        if let Some(entry) = store.get_by_id(eid) {
            if entry.entry_type == EntryType::Log {
                match entry.level {
                    LogLevel::Error | LogLevel::Assert => {
                        err_cnt += 1;
                        markers.push(MarkerTick {
                            filtered_index: idx,
                            level: entry.level as u8,
                        });
                    }
                    LogLevel::Warn => {
                        warn_cnt += 1;
                        markers.push(MarkerTick {
                            filtered_index: idx,
                            level: entry.level as u8,
                        });
                    }
                    _ => {}
                }
                if entry.is_stacktrace || entry.is_crash {
                    stacktrace_indices.push(idx);
                }
            }
        }
    }
    cache.error_count = err_cnt;
    cache.warn_count = warn_cnt;

    let total_matched = cache.matched_ids.len();
    let tail_start_index = total_matched.saturating_sub(100);
    let tail_entries: Vec<LogEntry> = cache.matched_ids[tail_start_index..]
        .iter()
        .filter_map(|&id| store.get_by_id(id).cloned())
        .collect();

    Ok(QueryEvalResult {
        total_buffered: store.entries.len(),
        filtered_count: total_matched,
        first_entry_id: cache.matched_ids.first().copied().unwrap_or(0),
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
) -> Result<Vec<LogEntry>, String> {
    let store_opt = state.streams.lock().await.get(&stream_key).cloned();
    let Some(store_arc) = store_opt else {
        return Ok(Vec::new());
    };
    let caches = state.pane_caches.lock().await;
    let Some(cache) = caches.get(&pane_id) else {
        return Ok(Vec::new());
    };
    if offset >= cache.matched_ids.len() {
        return Ok(Vec::new());
    }
    let end = (offset + limit).min(cache.matched_ids.len());
    let ids = &cache.matched_ids[offset..end];

    let store = store_arc.lock().await;
    let mut out = Vec::with_capacity(ids.len());
    for &id in ids {
        if let Some(e) = store.get_by_id(id) {
            out.push(e.clone());
        }
    }
    Ok(out)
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
    let ids = {
        let caches = state.pane_caches.lock().await;
        caches
            .get(&pane_id)
            .map(|c| c.matched_ids.clone())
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
        tags: store.known_tags.iter().cloned().collect(),
        packages: store.known_packages.iter().cloned().collect(),
        processes: store.known_processes.iter().cloned().collect(),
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
    let child = Command::new(&adb)
        .args(["-s", &serial, "shell", "screenrecord", &remote_path])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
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
