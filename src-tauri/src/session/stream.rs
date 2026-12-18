use super::*;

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

pub(super) fn spawn_logcat_reader(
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
pub(super) fn reconnect_delay(attempt: u32) -> Duration {
    let exp = attempt.saturating_sub(1).min(4);
    Duration::from_millis(1200u64.saturating_mul(1u64 << exp).min(10_000))
}

pub(super) fn stream_status_event(
    stream_key: &str,
    state: &str,
    message: Option<String>,
    attempt: u32,
) -> StreamStatusEvent {
    StreamStatusEvent {
        stream_key: stream_key.to_string(),
        state: state.to_string(),
        message,
        attempt,
    }
}

pub(super) fn emit_stream_status(
    app: &AppHandle,
    stream_key: &str,
    state: &str,
    message: Option<String>,
    attempt: u32,
) {
    let _ = app.emit(
        "stream-status",
        stream_status_event(stream_key, state, message, attempt),
    );
}

pub(super) async fn commit_batch(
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
            if is_process_death_hint(&entry) {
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

pub(super) fn spawn_process_tracker(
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

/// `ActivityManager` announces process deaths (`Process x (pid N) has died`, `Killing N:x/...`);
/// use them to refresh the pid table right away instead of waiting for the 2s poll.
pub(super) fn is_process_death_hint(entry: &LogEntry) -> bool {
    entry.tag == "ActivityManager"
        && (entry.message.contains("has died") || entry.message.starts_with("Killing "))
}

pub(super) fn is_app_process(name: &str) -> bool {
    !name.starts_with('[') && name.contains('.')
}

// ---------------- Tauri Commands ----------------
