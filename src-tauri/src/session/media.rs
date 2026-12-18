//! 设备媒体采集与剪贴板辅助模块。
//!
//! 提供基于 ADB 的设备截屏、录屏启停以及 PNG Data URL 的保存和剪贴板写入功能。

use super::*;

/// 通过 `adb exec-out screencap -p` 截取设备当前屏幕，并返回 PNG Base64 Data URL。
///
/// 注意：使用 `exec-out` 而非 `shell` 可避免伪终端对换行符做 `\n` -> `\r\n` 转换而破坏 PNG 二进制头。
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

/// 将前端传入的 Base64 PNG（支持带或不带 `data:image/png;base64,` 前缀）写入指定文件路径。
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

/// 将 Base64 PNG 图像解码为 RGBA 像素并写入系统剪贴板。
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

/// 在指定设备上启动后台 `screenrecord` 录屏进程，并将远程路径与子进程句柄登记到状态表中。
///
/// 注意：部分设备系统对单次 `screenrecord` 存在约 3 分钟的默认时长限制；调用 `stop_screen_record` 结束并拉取文件。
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

/// 停止指定设备的录屏进程，将录制好的 MP4 拉取到本地 `save_path`，并清理设备端临时文件。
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

    // 向设备端 screenrecord 发送 SIGINT，确保 MP4 的 moov atom 正常写入封尾后再强杀子进程
    let _ = run_adb_capture(&adb, &["-s", &serial, "shell", "pkill", "-l", "INT", "screenrecord"]).await;
    // 等待设备端进程完成文件落盘与元数据收尾
    tokio::time::sleep(Duration::from_millis(900)).await;
    let _ = session.child.kill().await;

    let pull_res = run_adb_capture(&adb, &["-s", &serial, "pull", &session.remote_path, &save_path]).await;
    // 无论拉取是否成功均尝试删除设备端临时录屏文件，避免占用存储空间
    let _ = run_adb_capture(&adb, &["-s", &serial, "shell", "rm", "-f", &session.remote_path]).await;
    pull_res.map(|_| ())
}
