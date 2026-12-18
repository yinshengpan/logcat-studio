use super::*;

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
        (c.matched_ids.iter().copied().collect::<Vec<u64>>(), c.query_str.clone())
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

pub(super) async fn list_connected_devices_inner(state: &AppState) -> Vec<DeviceInfo> {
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
