use super::*;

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
