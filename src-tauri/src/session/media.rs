use super::*;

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
