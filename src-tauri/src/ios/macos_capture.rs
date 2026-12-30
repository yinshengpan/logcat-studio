//! macOS 原生 `CoreMediaIO` + `AVFoundation` iOS 真机录屏（MP4）与只读投屏预览 Rust 封装。
//!
//! 免越狱、免开发者模式、免 DDI、不抢占 CoreDevice 隧道；非 macOS 平台提供零警告桩函数。

#[cfg(target_os = "macos")]
use std::collections::{HashMap, HashSet};
#[cfg(target_os = "macos")]
use std::ffi::{CStr, CString, c_char, c_int};
#[cfg(target_os = "macos")]
use std::path::PathBuf;
#[cfg(target_os = "macos")]
use std::sync::{LazyLock, Mutex, OnceLock};
#[cfg(target_os = "macos")]
use tauri::{Emitter, Manager};

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn lcs_ios_capture_set_mirror_callback(cb: Option<extern "C" fn(*const c_char, c_int)>);
    fn lcs_ios_capture_set_theme(theme_mode: c_int);
    fn lcs_ios_mirror_open(
        udid: *const c_char,
        window_title: *const c_char,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> c_int;
    fn lcs_ios_mirror_close(udid: *const c_char);
    fn lcs_ios_record_start(
        udid: *const c_char,
        output_mp4_path: *const c_char,
        max_width: c_int,
        max_height: c_int,
        bit_rate: c_int,
        capture_audio: c_int,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> c_int;
    fn lcs_ios_record_finish(
        udid: *const c_char,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> c_int;
    fn lcs_ios_record_abort(udid: *const c_char);
    fn lcs_ios_capture_cleanup_all(clear_callback: c_int);
    fn lcs_ios_capture_prewarm();
    fn lcs_ios_is_camera_authorized() -> c_int;
    fn lcs_ios_capture_screenshot_png(
        udid: *const c_char,
        only_if_authorized: c_int,
        out_buf: *mut *mut u8,
        out_len: *mut usize,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> c_int;
    fn lcs_ios_free_buffer(buf: *mut u8);
    fn lcs_decode_image_to_png(
        in_buf: *const u8,
        in_len: usize,
        max_dim: u32,
        max_pixels: u64,
        out_buf: *mut *mut u8,
        out_len: *mut usize,
    ) -> c_int;
}

#[cfg(target_os = "macos")]
struct IosRecordingEntry {
    temp_path: PathBuf,
    finalized: bool,
}

#[cfg(target_os = "macos")]
static MIRROR_APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
#[cfg(target_os = "macos")]
static ACTIVE_IOS_MIRRORS: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));
#[cfg(target_os = "macos")]
static IOS_RECORDINGS: LazyLock<Mutex<HashMap<String, IosRecordingEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
#[cfg(target_os = "macos")]
static IOS_MACOS_REC_LOCKS: LazyLock<
    Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
> = LazyLock::new(|| Mutex::new(HashMap::new()));
#[cfg(target_os = "macos")]
fn get_ios_macos_rec_lock(udid: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    let mut map = IOS_MACOS_REC_LOCKS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    std::sync::Arc::clone(
        map.entry(udid.to_string())
            .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(()))),
    )
}
#[cfg(target_os = "macos")]
static CALLBACK_INIT: OnceLock<()> = OnceLock::new();
#[cfg(target_os = "macos")]
static IOS_REC_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[cfg(target_os = "macos")]
fn snapshot_active_mirror_serials() -> Vec<String> {
    let mut list: Vec<String> = ACTIVE_IOS_MIRRORS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .cloned()
        .collect();
    list.sort();
    list
}

#[cfg(target_os = "macos")]
extern "C" fn on_mirror_state_changed(udid_ptr: *const c_char, is_open: c_int) {
    if udid_ptr.is_null() {
        return;
    }
    let udid = unsafe { CStr::from_ptr(udid_ptr) }
        .to_string_lossy()
        .into_owned();
    if udid.is_empty() {
        return;
    }
    let serial = format!("{}{udid}", crate::ios::IOS_SERIAL_PREFIX);
    {
        let mut set = ACTIVE_IOS_MIRRORS.lock().unwrap_or_else(|e| e.into_inner());
        if is_open != 0 {
            set.insert(serial);
        } else {
            set.remove(&serial);
        }
    }
    if let Some(app) = MIRROR_APP_HANDLE.get() {
        use tauri::Manager;
        if let Some(state) = app.try_state::<crate::session::AppState>() {
            state.ios.mark_capture_transition(&udid);
        }
        let _ = app.emit(
            "ios-mirror-sessions",
            crate::session::media::list_device_screen_mirrors(),
        );
    }
}

#[cfg(target_os = "macos")]
fn ensure_callback_registered(app: &tauri::AppHandle) {
    let _ = MIRROR_APP_HANDLE.set(app.clone());
    CALLBACK_INIT.get_or_init(|| unsafe {
        lcs_ios_capture_set_mirror_callback(Some(on_mirror_state_changed));
    });
}

#[cfg(target_os = "macos")]
fn err_buf_to_string(buf: &[u8]) -> String {
    let nul = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    String::from_utf8_lossy(&buf[..nul]).trim().to_string()
}

#[cfg(target_os = "macos")]
fn parse_max_size(size: Option<&str>) -> (c_int, c_int) {
    let Some(s) = size.map(str::trim).filter(|s| !s.is_empty()) else {
        return (0, 0);
    };
    if let Some((w_s, h_s)) = s.split_once(['x', 'X'])
        && let (Ok(w), Ok(h)) = (w_s.parse::<i32>(), h_s.parse::<i32>())
        && (128..=8192).contains(&w)
        && (128..=8192).contains(&h)
    {
        return (w, h);
    }
    (0, 0)
}

#[cfg(target_os = "macos")]
fn ios_rec_temp_dir_path() -> PathBuf {
    std::env::temp_dir().join(format!("logcat-studio-ios-rec-{}", std::process::id()))
}

#[cfg(target_os = "macos")]
fn ios_rec_temp_dir() -> Result<PathBuf, String> {
    use std::os::unix::fs::PermissionsExt;
    let dir = ios_rec_temp_dir_path();
    if let Ok(meta) = std::fs::symlink_metadata(&dir)
        && (meta.file_type().is_symlink() || !meta.file_type().is_dir())
    {
        return Err("Unsafe iOS recording temp directory".to_string());
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("Failed to create temp dir: {e}"))?;
    let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    Ok(dir)
}

#[cfg(target_os = "macos")]
fn theme_to_c_int(theme: Option<tauri::Theme>) -> c_int {
    match theme {
        Some(tauri::Theme::Light) => 1,
        Some(tauri::Theme::Dark) => 2,
        _ => 0,
    }
}

/// 同步 macOS 原生 iOS 投屏预览窗口的主题外观与背景色（含已打开窗口及后续新建窗口）。
pub(crate) fn set_ios_mirror_theme(theme: Option<tauri::Theme>) {
    #[cfg(target_os = "macos")]
    {
        unsafe { lcs_ios_capture_set_theme(theme_to_c_int(theme)) };
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = theme;
    }
}

/// 打开或前置聚焦指定 iOS 真机的原生只读投屏预览窗口。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) async fn open_ios_screen_mirror(
    app: &tauri::AppHandle,
    udid: &str,
    device_label: Option<&str>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        ensure_callback_registered(app);
        let saved_theme = app
            .try_state::<std::sync::Arc<crate::session::DeviceToolsState>>()
            .and_then(|tools| tools.current_window_theme.read().ok().and_then(|g| *g));
        set_ios_mirror_theme(saved_theme);
        let cached_meta = app
            .try_state::<crate::session::AppState>()
            .and_then(|state| state.ios.get_cached_meta_any_age(udid));
        let udid_owned = udid.to_string();
        let title_owned =
            crate::ios::cache::format_mirror_window_title(cached_meta.as_ref(), device_label, udid);
        tokio::task::spawn_blocking(move || {
            let c_udid = CString::new(udid_owned).map_err(|_| "Invalid iOS UDID".to_string())?;
            let c_title =
                CString::new(title_owned).map_err(|_| "Invalid mirror window title".to_string())?;
            let mut err_buf = vec![0u8; 512];
            let rc = unsafe {
                lcs_ios_mirror_open(
                    c_udid.as_ptr(),
                    c_title.as_ptr(),
                    err_buf.as_mut_ptr().cast(),
                    err_buf.len(),
                )
            };
            if rc != 0 {
                let msg = err_buf_to_string(&err_buf);
                return Err(if msg.is_empty() {
                    format!("Failed to open iOS mirror window (code {rc})")
                } else {
                    msg
                });
            }
            Ok(())
        })
        .await
        .map_err(|e| format!("iOS mirror task failed: {e}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, udid, device_label);
        Err("ERR_CODE:PLATFORM_ACTION_UNSUPPORTED|screen_mirror".to_string())
    }
}

/// 关闭指定 iOS 真机的原生只读投屏预览窗口。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) async fn close_ios_screen_mirror(udid: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let udid_owned = udid.to_string();
        tokio::task::spawn_blocking(move || {
            if let Ok(c_udid) = CString::new(udid_owned) {
                unsafe { lcs_ios_mirror_close(c_udid.as_ptr()) };
            }
            Ok(())
        })
        .await
        .map_err(|e| format!("Close iOS mirror task failed: {e}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = udid;
        Err("ERR_CODE:PLATFORM_ACTION_UNSUPPORTED|screen_mirror".to_string())
    }
}

/// 返回当前处于打开状态的 iOS 原生预览窗口设备序列号列表（带 `ios://` 前缀）。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn list_active_ios_mirrors() -> Vec<String> {
    #[cfg(target_os = "macos")]
    {
        snapshot_active_mirror_serials()
    }
    #[cfg(not(target_os = "macos"))]
    {
        Vec::new()
    }
}

/// 在应用启动阶段预热 macOS CoreMediaIO 屏幕采集插件（不触发相机权限弹窗）。
pub(crate) fn prewarm_macos_capture() {
    #[cfg(target_os = "macos")]
    {
        unsafe { lcs_ios_capture_prewarm() };
    }
}

/// 无弹窗检查当前进程是否已获 macOS 相机（CoreMediaIO）权限。
pub(crate) fn is_macos_camera_authorized() -> bool {
    #[cfg(target_os = "macos")]
    {
        unsafe { lcs_ios_is_camera_authorized() != 0 }
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// 通过 macOS 原生 `CoreMediaIO` 捕获单帧 PNG 截图（免开发者模式、免 DDI、不抢占 CoreDevice 隧道）。
pub(crate) async fn capture_ios_screenshot_png(
    udid: &str,
    only_if_authorized: bool,
) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "macos")]
    {
        let udid_owned = udid.to_string();
        tokio::task::spawn_blocking(move || {
            let c_udid = CString::new(udid_owned).map_err(|_| "Invalid iOS UDID".to_string())?;
            let mut out_ptr: *mut u8 = std::ptr::null_mut();
            let mut out_len: usize = 0;
            let mut err_buf = vec![0u8; 512];
            let rc = unsafe {
                lcs_ios_capture_screenshot_png(
                    c_udid.as_ptr(),
                    if only_if_authorized { 1 } else { 0 },
                    &mut out_ptr,
                    &mut out_len,
                    err_buf.as_mut_ptr().cast(),
                    err_buf.len(),
                )
            };
            if rc != 0 {
                if !out_ptr.is_null() {
                    unsafe { lcs_ios_free_buffer(out_ptr) };
                }
                let msg = err_buf_to_string(&err_buf);
                return Err(if msg.is_empty() {
                    format!("Failed to capture iOS screenshot (code {rc})")
                } else {
                    msg
                });
            }
            if out_ptr.is_null() || out_len == 0 {
                if !out_ptr.is_null() {
                    unsafe { lcs_ios_free_buffer(out_ptr) };
                }
                return Err("ERR_CODE:IOS_SCREENSHOT_INVALID".to_string());
            }
            let bytes = unsafe { std::slice::from_raw_parts(out_ptr, out_len).to_vec() };
            unsafe { lcs_ios_free_buffer(out_ptr) };
            Ok(bytes)
        })
        .await
        .map_err(|e| format!("iOS screenshot capture task failed: {e}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (udid, only_if_authorized);
        Err("ERR_CODE:PLATFORM_ACTION_UNSUPPORTED|screenshot".to_string())
    }
}

/// 开始录制指定 iOS 真机屏幕到临时 `.mp4` 文件。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) async fn start_ios_screen_record(
    udid: &str,
    size: Option<&str>,
    bit_rate: Option<u32>,
    capture_audio: bool,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let udid_owned = udid.to_string();
        let (max_w, max_h) = parse_max_size(size);
        let br = bit_rate
            .filter(|b| (100_000..=50_000_000).contains(b))
            .unwrap_or(6_000_000) as c_int;
        let audio_flag: c_int = if capture_audio { 1 } else { 0 };

        let rec_lock = get_ios_macos_rec_lock(&udid_owned);
        let _rec_guard = rec_lock.lock().await;
        let seq = IOS_REC_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let temp_path = tokio::task::spawn_blocking(move || {
            let dir = ios_rec_temp_dir()?;
            Ok::<PathBuf, String>(dir.join(format!(
                "ios_rec_{}_{}_{seq}.mp4",
                std::process::id(),
                chrono::Utc::now().timestamp_millis()
            )))
        })
        .await
        .map_err(|e| format!("Prepare iOS recording dir task failed: {e}"))??;
        {
            let mut recs = IOS_RECORDINGS.lock().unwrap_or_else(|e| e.into_inner());
            if recs.contains_key(&udid_owned) {
                return Err("A recording is already active for this device".to_string());
            }
            recs.insert(
                udid_owned.clone(),
                IosRecordingEntry {
                    temp_path: temp_path.clone(),
                    finalized: false,
                },
            );
        }

        let temp_str = temp_path.to_string_lossy().to_string();
        let udid_call = udid_owned.clone();
        let res = tokio::task::spawn_blocking(move || {
            let c_udid = CString::new(udid_call).map_err(|_| "Invalid iOS UDID".to_string())?;
            let c_path = CString::new(temp_str).map_err(|_| "Invalid temp path".to_string())?;
            let mut err_buf = vec![0u8; 512];
            let rc = unsafe {
                lcs_ios_record_start(
                    c_udid.as_ptr(),
                    c_path.as_ptr(),
                    max_w,
                    max_h,
                    br,
                    audio_flag,
                    err_buf.as_mut_ptr().cast(),
                    err_buf.len(),
                )
            };
            if rc != 0 {
                let msg = err_buf_to_string(&err_buf);
                return Err(if msg.is_empty() {
                    format!("Failed to start iOS recording (code {rc})")
                } else {
                    msg
                });
            }
            Ok(())
        })
        .await
        .map_err(|e| format!("Start iOS recording task failed: {e}"))?;

        if res.is_err() {
            IOS_RECORDINGS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&udid_owned);
            let _ = std::fs::remove_file(&temp_path);
        }
        res
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (udid, size, bit_rate, capture_audio);
        Err("ERR_CODE:PLATFORM_ACTION_UNSUPPORTED|screen_record".to_string())
    }
}

/// 停止指定 iOS 真机录屏并封尾写入 `moov`，随后校验 MP4 完整性。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) async fn finish_ios_screen_record(udid: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let rec_lock = get_ios_macos_rec_lock(udid);
        let _rec_guard = rec_lock.lock().await;
        finish_ios_screen_record_locked(udid).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = udid;
        Err("ERR_CODE:PLATFORM_ACTION_UNSUPPORTED|screen_record".to_string())
    }
}

#[cfg(target_os = "macos")]
async fn finish_ios_screen_record_locked(udid: &str) -> Result<(), String> {
    {
        let entry_opt = IOS_RECORDINGS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(udid)
            .map(|e| (e.temp_path.clone(), e.finalized));
        let Some((temp_path, already_finalized)) = entry_opt else {
            return Ok(());
        };
        if already_finalized {
            return Ok(());
        }
        let udid_owned = udid.to_string();
        let finish_res = tokio::task::spawn_blocking(move || {
            let c_udid = CString::new(udid_owned).map_err(|_| "Invalid iOS UDID".to_string())?;
            let mut err_buf = vec![0u8; 512];
            let rc = unsafe {
                lcs_ios_record_finish(c_udid.as_ptr(), err_buf.as_mut_ptr().cast(), err_buf.len())
            };
            if rc != 0 {
                let msg = err_buf_to_string(&err_buf);
                return Err(if msg.is_empty() {
                    "ERR_CODE:SCREEN_RECORD_ABNORMAL".to_string()
                } else {
                    msg
                });
            }
            Ok(())
        })
        .await
        .map_err(|e| format!("Finish iOS recording task failed: {e}"))?;

        if let Err(err) = finish_res {
            IOS_RECORDINGS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(udid);
            let _ = tokio::fs::remove_file(&temp_path).await;
            return Err(err);
        }

        let check_path = temp_path.clone();
        let inspect = tokio::task::spawn_blocking(move || {
            crate::session::media::inspect_mp4_integrity(&check_path)
        })
        .await
        .map_err(|e| format!("Inspect MP4 task failed: {e}"))?;
        match inspect {
            Ok(crate::session::media::Mp4Integrity::Valid { .. }) => {
                if let Some(entry) = IOS_RECORDINGS
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get_mut(udid)
                {
                    entry.finalized = true;
                }
                Ok(())
            }
            Ok(invalid) => {
                IOS_RECORDINGS
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(udid);
                let _ = tokio::fs::remove_file(&temp_path).await;
                Err(crate::session::media::format_invalid_recording_error(
                    &invalid, "", false, false,
                ))
            }
            Err(e) => {
                IOS_RECORDINGS
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(udid);
                let _ = tokio::fs::remove_file(&temp_path).await;
                Err(e)
            }
        }
    }
}

/// 保存（`save_path = Some`）或放弃并清理（`save_path = None`）指定 iOS 真机的临时 `.mp4` 录像。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) async fn stop_ios_screen_record(
    udid: &str,
    save_path: Option<&str>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let rec_lock = get_ios_macos_rec_lock(udid);
        let _rec_guard = rec_lock.lock().await;
        let target_opt = save_path.map(str::trim).filter(|s| !s.is_empty());
        if let Some(target) = target_opt {
            crate::session::media::validate_recording_save_path(target)?;
            // 幂等兜底：若调用方跳过了 finish 直接传 save_path 保存，先自动封尾并校验 MP4 完整性
            let needs_finalize = IOS_RECORDINGS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(udid)
                .is_some_and(|e| !e.finalized);
            if needs_finalize {
                finish_ios_screen_record_locked(udid).await?;
            }
        }
        let temp_path_opt = IOS_RECORDINGS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(udid)
            .map(|e| e.temp_path);
        let Some(temp_path) = temp_path_opt else {
            let udid_owned = udid.to_string();
            let _ = tokio::task::spawn_blocking(move || {
                if let Ok(c_udid) = CString::new(udid_owned) {
                    unsafe { lcs_ios_record_abort(c_udid.as_ptr()) };
                }
            })
            .await;
            if target_opt.is_none() {
                return Ok(());
            }
            return Err("No active recording for device".to_string());
        };

        if let Some(target) = target_opt {
            let src = temp_path.clone();
            let dst = PathBuf::from(target);
            tokio::task::spawn_blocking(move || {
                if std::fs::rename(&src, &dst).is_err() {
                    std::fs::copy(&src, &dst).map_err(|e| format!("Failed to save MP4: {e}"))?;
                    let _ = std::fs::remove_file(&src);
                }
                Ok::<(), String>(())
            })
            .await
            .map_err(|e| format!("Save MP4 task failed: {e}"))??;
            Ok(())
        } else {
            let udid_owned = udid.to_string();
            let _ = tokio::task::spawn_blocking(move || {
                if let Ok(c_udid) = CString::new(udid_owned) {
                    unsafe { lcs_ios_record_abort(c_udid.as_ptr()) };
                }
                let _ = std::fs::remove_file(&temp_path);
            })
            .await;
            Ok(())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (udid, save_path);
        Err("ERR_CODE:PLATFORM_ACTION_UNSUPPORTED|screen_record".to_string())
    }
}

/// 运行期停用 iOS 设备支持时异步关闭全部预览窗口、中止活跃录屏并清空前端状态。
pub(crate) async fn stop_all_ios_captures() {
    #[cfg(target_os = "macos")]
    {
        let _ = tokio::task::spawn_blocking(|| unsafe { lcs_ios_capture_cleanup_all(0) }).await;
        let drained: Vec<PathBuf> = IOS_RECORDINGS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, e)| e.temp_path)
            .collect();
        for p in drained {
            let _ = tokio::fs::remove_file(p).await;
        }
        ACTIVE_IOS_MIRRORS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        if let Some(app) = MIRROR_APP_HANDLE.get() {
            let _ = app.emit("ios-mirror-sessions", Vec::<String>::new());
        }
    }
}

/// 应用退出时同步清理全部 iOS 预览窗口、活跃录屏会话与按 PID 隔离的临时目录。
pub(crate) fn cleanup_ios_captures_on_exit() {
    #[cfg(target_os = "macos")]
    {
        unsafe { lcs_ios_capture_cleanup_all(1) };
        let drained: Vec<PathBuf> = IOS_RECORDINGS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, e)| e.temp_path)
            .collect();
        for p in drained {
            let _ = std::fs::remove_file(p);
        }
        let _ = std::fs::remove_dir_all(ios_rec_temp_dir_path());
    }
}

/// 使用 macOS CoreImage 解码原始图片字节（兼容 HEIC/HEIF/AVIF）并按 EXIF 方向校正后输出 PNG。
///
/// 非 macOS 平台直接返回 `ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED`。
pub(crate) fn decode_image_to_png_macos(
    raw: &[u8],
    max_dim: u32,
    max_pixels: u64,
) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "macos")]
    {
        if raw.is_empty() {
            return Err("ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED".to_string());
        }
        let mut out_ptr: *mut u8 = std::ptr::null_mut();
        let mut out_len: usize = 0;
        let rc = unsafe {
            lcs_decode_image_to_png(
                raw.as_ptr(),
                raw.len(),
                max_dim,
                max_pixels,
                &mut out_ptr,
                &mut out_len,
            )
        };
        if rc == -2 {
            return Err("ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE".to_string());
        }
        if rc != 0 || out_ptr.is_null() || out_len == 0 {
            if !out_ptr.is_null() {
                unsafe { lcs_ios_free_buffer(out_ptr) };
            }
            return Err("ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED".to_string());
        }
        let slice = unsafe { std::slice::from_raw_parts(out_ptr, out_len) };
        let png = slice.to_vec();
        unsafe { lcs_ios_free_buffer(out_ptr) };
        Ok(png)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (raw, max_dim, max_pixels);
        Err("ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED".to_string())
    }
}
