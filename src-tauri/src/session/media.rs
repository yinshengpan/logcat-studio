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

const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const MAX_PNG_BYTES: usize = 50 * 1024 * 1024;
const MAX_PNG_DIMENSION: u32 = 16_384;
const MAX_PNG_PIXELS: u64 = 64_000_000;

/// 解码 Base64 PNG 字符串并校验体积与 PNG 文件头魔数。
fn decode_and_validate_png(data_url: &str) -> Result<Vec<u8>, String> {
    let b64 = data_url
        .strip_prefix("data:image/png;base64,")
        .unwrap_or(data_url);
    // Base64 编码后体积约 4/3 倍，先做快速上界检查避免无效大内存分配
    if b64.len() > MAX_PNG_BYTES.saturating_mul(2) {
        return Err("PNG payload is too large (> 50 MB)".to_string());
    }
    let bytes = BASE64
        .decode(b64)
        .map_err(|e| format!("Invalid PNG data: {e}"))?;
    if bytes.len() > MAX_PNG_BYTES {
        return Err("PNG payload is too large (> 50 MB)".to_string());
    }
    if bytes.len() < PNG_MAGIC.len() || &bytes[..8] != PNG_MAGIC {
        return Err("Invalid PNG file header".to_string());
    }
    Ok(bytes)
}

/// 将前端传入的 Base64 PNG（支持带或不带 `data:image/png;base64,` 前缀）写入指定 `.png` 文件路径。
#[tauri::command]
pub async fn save_base64_png(data_url: String, file_path: String) -> Result<(), String> {
    let target = PathBuf::from(&file_path);
    let is_png = target
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("png"));
    if !is_png {
        return Err("Only .png files are allowed".to_string());
    }
    tokio::task::spawn_blocking(move || {
        let bytes = decode_and_validate_png(&data_url)?;
        std::fs::write(&target, bytes).map_err(|e| format!("Failed to save PNG: {e}"))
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

/// 将 Base64 PNG 图像解码为 RGBA 像素并写入系统剪贴板（预先校验尺寸以防 PNG 解压炸弹）。
#[tauri::command]
pub async fn copy_base64_png_to_clipboard(data_url: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let bytes = decode_and_validate_png(&data_url)?;
        let (w, h) = image::ImageReader::new(std::io::Cursor::new(&bytes))
            .with_guessed_format()
            .map_err(|e| format!("Failed to read PNG header: {e}"))?
            .into_dimensions()
            .map_err(|e| format!("Invalid PNG dimensions: {e}"))?;
        if w == 0 || h == 0 || w > MAX_PNG_DIMENSION || h > MAX_PNG_DIMENSION || (w as u64) * (h as u64) > MAX_PNG_PIXELS {
            return Err("PNG dimensions exceed safe clipboard limits".to_string());
        }
        let img = image::load_from_memory(&bytes)
            .map_err(|e| format!("Failed to decode PNG: {e}"))?
            .to_rgba8();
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

/// 终止设备端 `screenrecord` 子进程并还原录屏前临时修改的 `show_touches` 系统设置。
/// 该操作具备幂等性：重复调用时 `child` 与 `restore_show_touches` 已为 `None`，直接跳过。
async fn finalize_device_recording(
    adb: &std::path::Path,
    serial: &str,
    session: &mut ScreenRecordSession,
) {
    if let Some(mut child) = session.child.take() {
        // 向设备端 screenrecord 发送 SIGINT，确保 MP4 的 moov atom 正常写入封尾后再结束子进程
        send_screenrecord_sigint(adb, serial).await;
        match tokio::time::timeout(Duration::from_millis(1500), child.wait()).await {
            Ok(_) => tokio::time::sleep(Duration::from_millis(200)).await,
            Err(_) => {
                let _ = child.kill().await;
            }
        }
    }
    if let Some(orig) = session.restore_show_touches.take() {
        let _ = run_adb_capture(
            adb,
            &["-s", serial, "shell", "settings", "put", "system", "show_touches", &orig],
        )
        .await;
    }
}

const ADB_SYNC_TIMEOUT: Duration = Duration::from_millis(800);
const ADB_SYNC_POLL_INTERVAL: Duration = Duration::from_millis(25);

/// 同步执行无输出的 ADB 命令（仅用于应用退出清理阶段，避免依赖异步运行时），超时后强制终止子进程。
fn run_adb_sync(adb: &std::path::Path, args: &[&str]) -> bool {
    let mut cmd = std::process::Command::new(adb);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    let deadline = std::time::Instant::now() + ADB_SYNC_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                let now = std::time::Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                let remaining = deadline.saturating_duration_since(now);
                std::thread::sleep(remaining.min(ADB_SYNC_POLL_INTERVAL));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

fn is_ascii_path(path: &std::path::Path) -> bool {
    path.to_str().is_some_and(str::is_ascii)
}

fn is_writable_dir(dir: &std::path::Path) -> bool {
    static PROBE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    if !dir.is_dir() {
        return false;
    }
    let seq = PROBE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let probe = dir.join(format!(
        ".logcat_studio_probe_{}_{}",
        std::process::id(),
        seq
    ));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(file) => {
            drop(file);
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn select_ascii_pull_temp_dir_from(default_temp: PathBuf, candidates: &[PathBuf]) -> PathBuf {
    if is_ascii_path(&default_temp) {
        return default_temp;
    }
    for candidate in candidates {
        if is_ascii_path(candidate) && is_writable_dir(candidate) {
            return candidate.clone();
        }
    }
    default_temp
}

/// 选择用于 `adb pull` 兜底的纯 ASCII 临时目录。
///
/// 优先使用系统默认临时目录；当默认目录包含非 ASCII 字符（例如 Windows 中文用户名路径）时，
/// 依次探测纯 ASCII 且可写的候选目录，避免部分 Windows `adb` 版本因路径编码导致 `pull` 失败。
fn select_ascii_pull_temp_dir() -> PathBuf {
    let default_temp = std::env::temp_dir();
    #[cfg(target_os = "windows")]
    let candidates = {
        let mut list = vec![PathBuf::from(r"C:\Windows\Temp")];
        if let Some(public) = std::env::var_os("PUBLIC") {
            list.push(PathBuf::from(public));
        }
        list.push(PathBuf::from(r"C:\Temp"));
        list
    };
    #[cfg(not(target_os = "windows"))]
    let candidates = [PathBuf::from("/tmp")];
    select_ascii_pull_temp_dir_from(default_temp, &candidates)
}

/// 在应用退出时同步清理所有活跃录屏会话：发送 SIGINT、杀子进程、还原 `show_touches` 并删除临时 MP4。
pub fn cleanup_screen_records_on_exit(state: &AppState) {
    let sessions: Vec<(String, ScreenRecordSession)> = match state.screen_records.try_lock() {
        Ok(mut recs) => recs.drain().collect(),
        Err(_) => return,
    };
    if sessions.is_empty() {
        return;
    }
    let custom = state
        .custom_adb_path
        .try_read()
        .ok()
        .and_then(|g| g.clone());
    let resource_dir = state
        .resource_dir
        .try_read()
        .ok()
        .and_then(|g| g.clone());
    let adb = resolve_adb_path_with_resource(custom.as_deref(), resource_dir.as_deref());

    let mut had_active_child = false;
    let mut remote_cleanups: Vec<(String, String)> = Vec::new();
    for (serial, mut session) in sessions {
        if let Some(mut child) = session.child.take() {
            had_active_child = true;
            if let Some(ref adb_path) = adb {
                for args in [
                    ["-s", &serial, "shell", "pkill", "-INT", "screenrecord"],
                    ["-s", &serial, "shell", "pkill", "-2", "screenrecord"],
                    ["-s", &serial, "shell", "killall", "-2", "screenrecord"],
                ] {
                    if run_adb_sync(adb_path, &args) {
                        break;
                    }
                }
            }
            let _ = child.start_kill();
        }
        if let Some(orig) = session.restore_show_touches.take()
            && let Some(ref adb_path) = adb
        {
            let _ = run_adb_sync(
                adb_path,
                &["-s", &serial, "shell", "settings", "put", "system", "show_touches", &orig],
            );
        }
        remote_cleanups.push((serial, session.remote_path));
    }

    if let Some(ref adb_path) = adb {
        if had_active_child {
            std::thread::sleep(Duration::from_millis(300));
        }
        for (serial, remote_path) in remote_cleanups {
            let _ = run_adb_sync(adb_path, &["-s", &serial, "shell", "rm", "-f", &remote_path]);
        }
    }
}

/// 在指定设备上启动后台 `screenrecord` 录屏进程，支持可选分辨率、码率与显示触摸点。
///
/// 注意：部分设备系统对单次 `screenrecord` 存在约 3 分钟的默认时长限制；调用 `finish_screen_record` / `stop_screen_record` 结束并拉取文件。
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
        finalize_device_recording(&adb, &serial, &mut old).await;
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
    if let Some(sz) = size.as_deref().map(str::trim).filter(|s| !s.is_empty())
        && let Some((w_s, h_s)) = sz.split_once(['x', 'X'])
        && let (Ok(w), Ok(h)) = (w_s.parse::<u32>(), h_s.parse::<u32>())
        && (128..=8192).contains(&w)
        && (128..=8192).contains(&h)
    {
        cmd.args(["--size", &format!("{w}x{h}")]);
    }
    if let Some(br) = bit_rate.filter(|b| (100_000..=50_000_000).contains(b)) {
        cmd.args(["--bit-rate", &br.to_string()]);
    }
    cmd.arg(&remote_path)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start screenrecord: {e}"))?;

    // 短暂检查子进程是否立即退出（如设备不支持该分辨率/码率）
    tokio::time::sleep(Duration::from_millis(120)).await;
    if let Ok(Some(status)) = child.try_wait() {
        if let Some(orig) = restore_show_touches.take() {
            let _ = run_adb_capture(
                &adb,
                &["-s", &serial, "shell", "settings", "put", "system", "show_touches", &orig],
            )
            .await;
        }
        return Err(format!("screenrecord exited immediately ({status})"));
    }

    state.screen_records.lock().await.insert(
        serial,
        ScreenRecordSession {
            remote_path,
            restore_show_touches,
            child: Some(child),
        },
    );
    Ok(())
}

/// 立即终止设备端 `screenrecord` 并还原 `show_touches`，但保留设备端临时 MP4 以便在保存对话框确认后再拉取。
#[tauri::command]
pub async fn finish_screen_record(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<(), String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let session_opt = state.screen_records.lock().await.remove(&serial);
    let Some(mut session) = session_opt else {
        return Ok(());
    };
    finalize_device_recording(&adb, &serial, &mut session).await;

    let remote_to_remove = {
        let mut guard = state.screen_records.lock().await;
        if let std::collections::hash_map::Entry::Vacant(slot) = guard.entry(serial.clone()) {
            slot.insert(session);
            None
        } else {
            Some(session.remote_path)
        }
    };
    if let Some(remote_path) = remote_to_remove {
        let _ = run_adb_capture(&adb, &["-s", &serial, "shell", "rm", "-f", &remote_path]).await;
    }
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
    let session_opt = state.screen_records.lock().await.remove(&serial);
    let Some(mut session) = session_opt else {
        if save_path.as_deref().map(str::trim).is_none_or(str::is_empty) {
            return Ok(());
        }
        return Err("No active recording for device".to_string());
    };

    // 若尚未通过 finish_screen_record 停录，则在此执行 SIGINT 封尾与设置还原（已停录时为空操作）
    finalize_device_recording(&adb, &serial, &mut session).await;

    let pull_res = if let Some(target) = save_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        match run_adb_capture_timeout(
            &adb,
            &["-s", &serial, "pull", &session.remote_path, target],
            Duration::from_secs(60),
        )
        .await
        {
            Ok(_) => Ok(()),
            Err(first_err) => {
                // Windows 部分 adb 版本对包含非 ASCII 字符的目标路径 pull 失败时，先拉到纯 ASCII 临时目录再复制兜底
                let tmp_file = select_ascii_pull_temp_dir().join(format!(
                    "logcat_studio_rec_{}_{}.mp4",
                    std::process::id(),
                    chrono::Utc::now().timestamp_millis()
                ));
                let tmp_str = tmp_file.to_string_lossy().to_string();
                match run_adb_capture_timeout(
                    &adb,
                    &["-s", &serial, "pull", &session.remote_path, &tmp_str],
                    Duration::from_secs(60),
                )
                .await
                {
                    Ok(_) => {
                        let dst = target.to_string();
                        tokio::task::spawn_blocking(move || {
                            let copy_res = std::fs::copy(&tmp_file, &dst)
                                .map(|_| ())
                                .map_err(|e| format!("Failed to save recording: {e}"));
                            let _ = std::fs::remove_file(&tmp_file);
                            copy_res
                        })
                        .await
                        .map_err(|e| format!("Save recording task failed: {e}"))?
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn test_select_ascii_pull_temp_dir_prefers_ascii_default() {
        let default_dir = PathBuf::from("/tmp/logcat_studio_ascii_default");
        let chosen = select_ascii_pull_temp_dir_from(default_dir.clone(), &[]);
        assert_eq!(chosen, default_dir);
        assert!(select_ascii_pull_temp_dir().is_dir());
    }

    #[test]
    fn test_select_ascii_pull_temp_dir_falls_back_to_writable_ascii_candidate() {
        let writable = std::env::temp_dir().join(format!(
            "logcat_studio_ascii_pull_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&writable);
        std::fs::create_dir_all(&writable).unwrap();

        let non_ascii_default = PathBuf::from(r"C:\Users\张三\AppData\Local\Temp");
        let non_ascii_candidate = writable.join("中文目录");
        std::fs::create_dir_all(&non_ascii_candidate).unwrap();
        let nonexistent_ascii = writable.join("does_not_exist");

        let chosen = select_ascii_pull_temp_dir_from(
            non_ascii_default.clone(),
            &[non_ascii_candidate, nonexistent_ascii.clone(), writable.clone()],
        );
        assert_eq!(chosen, writable);

        let fallback = select_ascii_pull_temp_dir_from(
            non_ascii_default.clone(),
            &[nonexistent_ascii],
        );
        assert_eq!(fallback, non_ascii_default);

        let _ = std::fs::remove_dir_all(&writable);
    }

    #[test]
    fn test_run_adb_sync_status_and_timeout() {
        assert!(!run_adb_sync(Path::new("/nonexistent_logcat_studio_adb_bin"), &[]));

        #[cfg(unix)]
        {
            assert!(run_adb_sync(Path::new("/bin/sh"), &["-c", "exit 0"]));
            assert!(!run_adb_sync(Path::new("/bin/sh"), &["-c", "exit 1"]));

            let start = std::time::Instant::now();
            let ok = run_adb_sync(Path::new("/bin/sh"), &["-c", "exec sleep 5"]);
            let elapsed = start.elapsed();
            assert!(!ok);
            assert!(
                elapsed >= Duration::from_millis(750) && elapsed < Duration::from_secs(3),
                "expected ~800ms timeout, got {elapsed:?}"
            );
        }

        #[cfg(windows)]
        {
            assert!(run_adb_sync(Path::new("cmd"), &["/C", "exit", "0"]));
            assert!(!run_adb_sync(Path::new("cmd"), &["/C", "exit", "1"]));

            let start = std::time::Instant::now();
            let ok = run_adb_sync(Path::new("ping"), &["-n", "6", "127.0.0.1"]);
            let elapsed = start.elapsed();
            assert!(!ok);
            assert!(
                elapsed >= Duration::from_millis(750) && elapsed < Duration::from_secs(3),
                "expected ~800ms timeout, got {elapsed:?}"
            );
        }
    }
}
