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
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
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
    tokio::task::spawn_blocking(move || {
        let b64 = data_url
            .strip_prefix("data:image/png;base64,")
            .unwrap_or(&data_url);
        let bytes = BASE64
            .decode(b64)
            .map_err(|e| format!("Invalid PNG data: {e}"))?;
        std::fs::write(&file_path, bytes).map_err(|e| format!("Failed to save PNG: {e}"))
    })
    .await
    .map_err(|e| format!("Save PNG task failed: {e}"))?
}

/// 将纯文本写入系统剪贴板（基于 `arboard`，作为前端 WebView 剪贴板 API 失败时的跨平台可靠兜底）。
#[tauri::command]
pub async fn copy_text_to_clipboard(text: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let mut clipboard = arboard::Clipboard::new().map_err(|e| format!("Clipboard error: {e}"))?;
        clipboard
            .set_text(text)
            .map_err(|e| format!("Failed to copy text: {e}"))
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {e}"))?
}

/// 将 Base64 PNG 图像解码为 RGBA 像素并写入系统剪贴板。
#[tauri::command]
pub async fn copy_base64_png_to_clipboard(data_url: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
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
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {e}"))?
}

/// 向设备端 `screenrecord` 发送中断信号以保证 MP4 moov atom 正常封尾。
/// 兼容不同 Android ROM 的 toybox/busybox 差异：依次尝试 `pkill -INT`、`pkill -2`、`killall -2`。
async fn send_screenrecord_sigint(adb: &std::path::Path, serial: &str) {
    for args in [
        ["-s", serial, "shell", "pkill", "-INT", "screenrecord"],
        ["-s", serial, "shell", "pkill", "-2", "screenrecord"],
        ["-s", serial, "shell", "killall", "-2", "screenrecord"],
    ] {
        if run_adb_capture(adb, &args).await.is_ok() {
            return;
        }
    }
}

/// 在指定设备上启动后台 `screenrecord` 录屏进程，支持可选分辨率、码率与显示触摸点。
///
/// 注意：部分设备系统对单次 `screenrecord` 存在约 3 分钟的默认时长限制；调用 `stop_screen_record` 结束并拉取文件。
#[tauri::command]
pub async fn start_screen_record(
    state: tauri::State<'_, AppState>,
    serial: String,
    size: Option<String>,
    bit_rate: Option<u32>,
    show_touches: Option<bool>,
) -> Result<(), String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    // 若同一设备已有残留录屏会话，先终止并清理，避免设备端进程泄漏与覆盖句柄
    let prev = state.screen_records.lock().await.remove(&serial);
    if let Some(mut old) = prev {
        send_screenrecord_sigint(&adb, &serial).await;
        let _ = old.child.kill().await;
        if let Some(orig) = old.restore_show_touches {
            let _ = run_adb_capture(&adb, &["-s", &serial, "shell", "settings", "put", "system", "show_touches", &orig]).await;
        }
        let _ = run_adb_capture(&adb, &["-s", &serial, "shell", "rm", "-f", &old.remote_path]).await;
    }

    let mut restore_show_touches = None;
    if show_touches == Some(true) {
        let orig = run_adb_capture(&adb, &["-s", &serial, "shell", "settings", "get", "system", "show_touches"])
            .await
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| s == "0" || s == "1")
            .unwrap_or_else(|| "0".to_string());
        if run_adb_capture(&adb, &["-s", &serial, "shell", "settings", "put", "system", "show_touches", "1"]).await.is_ok() {
            restore_show_touches = Some(orig);
        }
    }

    let remote_path = "/sdcard/logcat_studio_recording.mp4".to_string();
    let mut cmd = Command::new(&adb);
    cmd.args(["-s", &serial, "shell", "screenrecord"]);
    if let Some(sz) = size.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if sz.chars().all(|c| c.is_ascii_digit() || c == 'x' || c == 'X') && sz.contains(['x', 'X']) {
            cmd.args(["--size", sz]);
        }
    }
    if let Some(br) = bit_rate.filter(|&b| b >= 100_000 && b <= 50_000_000) {
        cmd.args(["--bit-rate", &br.to_string()]);
    }
    cmd.arg(&remote_path)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);
    let child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start screenrecord: {e}"))?;

    state.screen_records.lock().await.insert(
        serial,
        ScreenRecordSession {
            remote_path,
            restore_show_touches,
            child,
        },
    );
    Ok(())
}

/// 停止指定设备的录屏进程；当传入 `save_path` 时拉取 MP4 到本地，传 `None` 时仅停止并清理临时文件。
#[tauri::command]
pub async fn stop_screen_record(
    state: tauri::State<'_, AppState>,
    serial: String,
    save_path: Option<String>,
) -> Result<(), String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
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

    // 向设备端 screenrecord 发送 SIGINT，确保 MP4 的 moov atom 正常写入封尾后再结束子进程
    send_screenrecord_sigint(&adb, &serial).await;
    // 等待设备端进程完成文件落盘与元数据收尾
    tokio::time::sleep(Duration::from_millis(900)).await;
    let _ = session.child.kill().await;

    // 若录屏期间临时开启了显示触摸点，恢复设备原始设置
    if let Some(orig) = session.restore_show_touches.as_deref() {
        let _ = run_adb_capture(&adb, &["-s", &serial, "shell", "settings", "put", "system", "show_touches", orig]).await;
    }

    let pull_res = if let Some(target) = save_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        match run_adb_capture(&adb, &["-s", &serial, "pull", &session.remote_path, target]).await {
            Ok(_) => Ok(()),
            Err(first_err) => {
                // Windows 部分 adb 版本对包含非 ASCII 字符的目标路径 pull 失败时，先拉到系统临时目录再复制兜底
                let tmp_file = std::env::temp_dir().join(format!(
                    "logcat_studio_rec_{}_{}.mp4",
                    std::process::id(),
                    chrono::Utc::now().timestamp_millis()
                ));
                let tmp_str = tmp_file.to_string_lossy().to_string();
                match run_adb_capture(&adb, &["-s", &serial, "pull", &session.remote_path, &tmp_str]).await {
                    Ok(_) => {
                        let copy_res = std::fs::copy(&tmp_file, target)
                            .map(|_| ())
                            .map_err(|e| format!("Failed to save recording: {e}"));
                        let _ = std::fs::remove_file(&tmp_file);
                        copy_res
                    }
                    Err(_) => Err(first_err),
                }
            }
        }
    } else {
        Ok(())
    };
    // 无论拉取是否成功或用户是否取消保存，均尝试删除设备端临时录屏文件，避免占用存储空间
    let _ = run_adb_capture(&adb, &["-s", &serial, "shell", "rm", "-f", &session.remote_path]).await;
    pull_res
}
