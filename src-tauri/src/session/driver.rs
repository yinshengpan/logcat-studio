//! 跨平台设备驱动多态抽象、流生命周期契约与统一权威门控模块。
//!
//! 将 Android（ADB）与 iOS（`idevice`）的设备能力收敛到 [`DevicePlatformDriver`]、
//! [`StreamDriver`] trait 与静态分派枚举 [`PlatformDriver`] 中：
//! - 所有在线设备 IPC 命令统一经 [`PlatformDriver::resolve`] 校验序列号与平台权限
//!   （`ios://` 必过 `state.ios.ensure_allowed()`，从根本上杜绝新增命令遗漏门控或绕过）；
//! - Android 专属命令统一经 [`PlatformDriver::require_android_serial`] 显式拦截非 Android 前缀；
//! - [`discover_live_devices`] 返回可扩展的 [`DeviceDiscoverySnapshot`]，供主动拉取、离线刷新与后台监听共享。

use super::*;
use crate::models::{DeviceFileEntry, DeviceFilePreview, DeviceInfo, DevicePlatform};
use std::collections::HashMap;
use std::path::PathBuf;

/// 统一文件系统调用选项（消除 Android `run_as_pkg` 旁路与伪多态）。
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct FsOptions<'a> {
    pub run_as_pkg: Option<&'a str>,
}

/// 统一录屏启动参数选项（避免多平台扩展参数导致签名过长）。
#[derive(Debug, Clone, Default)]
pub(crate) struct ScreenRecordOptions {
    pub size: Option<String>,
    pub bit_rate: Option<u32>,
    pub show_touches: Option<bool>,
    pub record_audio: Option<bool>,
}

/// 已通过序列号与平台权限校验的在线设备驱动实例（静态多态分派）。
pub(crate) enum PlatformDriver {
    Android(AndroidDeviceDriver),
    Ios(IosDeviceDriver),
}

/// 跨平台在线设备能力契约（Android / iOS 各提供真实实现，零死桩）。
pub(crate) trait DevicePlatformDriver {
    async fn take_screenshot(&self, state: &AppState, id: &str) -> Result<String, String>;
    async fn start_screen_record(
        &self,
        app: &AppHandle,
        state: &AppState,
        id: &str,
        opts: ScreenRecordOptions,
    ) -> Result<(), String>;
    async fn finish_screen_record(&self, state: &AppState, id: &str) -> Result<(), String>;
    async fn stop_screen_record(
        &self,
        state: &AppState,
        id: &str,
        save_path: Option<String>,
    ) -> Result<(), String>;
    async fn open_screen_mirror(
        &self,
        app: &AppHandle,
        state: &AppState,
        id: &str,
        device_label: Option<&str>,
    ) -> Result<(), String>;
    async fn close_screen_mirror(
        &self,
        app: &AppHandle,
        state: &AppState,
        id: &str,
    ) -> Result<(), String>;
    async fn pull_clipboard(
        &self,
        state: &AppState,
        id: &str,
    ) -> Result<clipboard::PulledClipboardContent, String>;
    async fn push_clipboard_text(
        &self,
        state: &AppState,
        id: &str,
        raw_text: &str,
    ) -> Result<String, String>;
    async fn process_debug_action(
        &self,
        app: AppHandle,
        state: &AppState,
        serial: &str,
        id: &str,
        action: &str,
        package_name: Option<&str>,
    ) -> Result<String, String>;
    async fn get_installed_packages(
        &self,
        state: &AppState,
        id: &str,
    ) -> Result<Vec<String>, String>;
    async fn fs_list(
        &self,
        state: &AppState,
        id: &str,
        path: &str,
        opts: FsOptions<'_>,
    ) -> Result<Vec<DeviceFileEntry>, String>;
    async fn fs_read_preview(
        &self,
        state: &AppState,
        id: &str,
        path: &str,
        limit: usize,
        opts: FsOptions<'_>,
    ) -> Result<DeviceFilePreview, String>;
    async fn fs_mkdir(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        opts: FsOptions<'_>,
    ) -> Result<(), String>;
    async fn fs_rename(
        &self,
        state: &AppState,
        id: &str,
        from_path: &str,
        to_path: &str,
        opts: FsOptions<'_>,
    ) -> Result<(), String>;
    async fn fs_delete(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        is_dir: bool,
        opts: FsOptions<'_>,
    ) -> Result<(), String>;
    async fn fs_pull(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        local_path: Option<String>,
        is_dir: bool,
        opts: FsOptions<'_>,
    ) -> Result<String, String>;
    async fn fs_push(
        &self,
        state: &AppState,
        id: &str,
        local_path: &str,
        remote_dir: &str,
        opts: FsOptions<'_>,
    ) -> Result<String, String>;
}

/// 跨平台实时日志流生命周期契约。
pub(crate) trait StreamDriver {
    /// 规范化并返回 `(stream_key, normalized_buffers)`。
    fn normalize_stream_spec(
        &self,
        serial: &str,
        buffers: Vec<String>,
    ) -> Result<(String, Vec<String>), String>;
    /// 是否支持清空设备端硬件日志缓冲区。
    fn supports_device_buffer_clear(&self) -> bool;
    /// 执行设备端日志缓冲区清理（不支持的平台为空操作）。
    async fn clear_device_buffer(
        &self,
        state: &AppState,
        id: &str,
        stream_key: &str,
    ) -> Result<(), String>;
    /// 启动或复用指定设备的实时日志流（严格遵循 `streams -> StreamStore` 锁序与 TOCTOU 二次校验）。
    async fn start_live_stream(
        &self,
        app: &AppHandle,
        state: &AppState,
        serial: &str,
        id: &str,
        stream_key: &str,
        norm_buffers: Vec<String>,
    ) -> Result<String, String>;
}

/// Android（ADB）具体设备驱动。
pub(crate) struct AndroidDeviceDriver;

/// iOS（`idevice` 纯用户态）具体设备驱动。
pub(crate) struct IosDeviceDriver;

/// 识别 `stream_key` 所属的在线设备平台（`offline://` 返回 `None`）。
pub(crate) fn stream_key_platform(stream_key: &str) -> Option<DevicePlatform> {
    if stream_key.starts_with("offline://") {
        return None;
    }
    if stream_key.starts_with("live:ios://") {
        return Some(DevicePlatform::Ios);
    }
    if stream_key.starts_with("live:") {
        return Some(DevicePlatform::Android);
    }
    None
}

impl PlatformDriver {
    /// 解析序列号并完成白名单与平台权限校验，返回对应的具体驱动与标准化设备标识（Android 序列号 / iOS UDID）。
    pub(crate) fn resolve(state: &AppState, serial: &str) -> Result<(Self, String), String> {
        if let Some(udid) = crate::ios::strip_ios_udid(serial) {
            state.ios.ensure_allowed()?;
            if !crate::ios::is_valid_ios_udid(udid) {
                return Err(format!("Invalid iOS UDID: {udid}"));
            }
            return Ok((Self::Ios(IosDeviceDriver), udid.to_string()));
        }
        if serial.starts_with("offline://") {
            return Err("Offline log session does not support live device commands".to_string());
        }
        if !is_valid_serial(serial) {
            return Err(format!("Invalid device serial: {serial}"));
        }
        Ok((Self::Android(AndroidDeviceDriver), serial.to_string()))
    }

    /// 显式要求序列号属于在线 Android（ADB）设备，拒绝 `ios://`、`offline://` 及其他未知平台前缀。
    pub(crate) fn require_android_serial(serial: &str) -> Result<String, String> {
        if crate::ios::is_ios_serial(serial) {
            return Err("ERR_CODE:PLATFORM_ACTION_UNSUPPORTED|android_only".to_string());
        }
        if serial.starts_with("offline://") {
            return Err("Offline log session does not support live Android commands".to_string());
        }
        if serial.contains("://") {
            return Err(format!("Unsupported non-Android device serial: {serial}"));
        }
        if !is_valid_serial(serial) {
            return Err(format!("Invalid device serial: {serial}"));
        }
        Ok(serial.to_string())
    }
}

impl DevicePlatformDriver for PlatformDriver {
    async fn take_screenshot(&self, state: &AppState, id: &str) -> Result<String, String> {
        match self {
            Self::Android(d) => d.take_screenshot(state, id).await,
            Self::Ios(d) => d.take_screenshot(state, id).await,
        }
    }

    async fn start_screen_record(
        &self,
        app: &AppHandle,
        state: &AppState,
        id: &str,
        opts: ScreenRecordOptions,
    ) -> Result<(), String> {
        match self {
            Self::Android(d) => d.start_screen_record(app, state, id, opts).await,
            Self::Ios(d) => d.start_screen_record(app, state, id, opts).await,
        }
    }

    async fn finish_screen_record(&self, state: &AppState, id: &str) -> Result<(), String> {
        match self {
            Self::Android(d) => d.finish_screen_record(state, id).await,
            Self::Ios(d) => d.finish_screen_record(state, id).await,
        }
    }

    async fn stop_screen_record(
        &self,
        state: &AppState,
        id: &str,
        save_path: Option<String>,
    ) -> Result<(), String> {
        match self {
            Self::Android(d) => d.stop_screen_record(state, id, save_path).await,
            Self::Ios(d) => d.stop_screen_record(state, id, save_path).await,
        }
    }

    async fn open_screen_mirror(
        &self,
        app: &AppHandle,
        state: &AppState,
        id: &str,
        device_label: Option<&str>,
    ) -> Result<(), String> {
        match self {
            Self::Android(d) => d.open_screen_mirror(app, state, id, device_label).await,
            Self::Ios(d) => d.open_screen_mirror(app, state, id, device_label).await,
        }
    }

    async fn close_screen_mirror(
        &self,
        app: &AppHandle,
        state: &AppState,
        id: &str,
    ) -> Result<(), String> {
        match self {
            Self::Android(d) => d.close_screen_mirror(app, state, id).await,
            Self::Ios(d) => d.close_screen_mirror(app, state, id).await,
        }
    }

    async fn pull_clipboard(
        &self,
        state: &AppState,
        id: &str,
    ) -> Result<clipboard::PulledClipboardContent, String> {
        match self {
            Self::Android(d) => d.pull_clipboard(state, id).await,
            Self::Ios(d) => d.pull_clipboard(state, id).await,
        }
    }

    async fn push_clipboard_text(
        &self,
        state: &AppState,
        id: &str,
        raw_text: &str,
    ) -> Result<String, String> {
        match self {
            Self::Android(d) => d.push_clipboard_text(state, id, raw_text).await,
            Self::Ios(d) => d.push_clipboard_text(state, id, raw_text).await,
        }
    }

    async fn process_debug_action(
        &self,
        app: AppHandle,
        state: &AppState,
        serial: &str,
        id: &str,
        action: &str,
        package_name: Option<&str>,
    ) -> Result<String, String> {
        match self {
            Self::Android(d) => {
                d.process_debug_action(app, state, serial, id, action, package_name)
                    .await
            }
            Self::Ios(d) => {
                d.process_debug_action(app, state, serial, id, action, package_name)
                    .await
            }
        }
    }

    async fn get_installed_packages(
        &self,
        state: &AppState,
        id: &str,
    ) -> Result<Vec<String>, String> {
        match self {
            Self::Android(d) => d.get_installed_packages(state, id).await,
            Self::Ios(d) => d.get_installed_packages(state, id).await,
        }
    }

    async fn fs_list(
        &self,
        state: &AppState,
        id: &str,
        path: &str,
        opts: FsOptions<'_>,
    ) -> Result<Vec<DeviceFileEntry>, String> {
        match self {
            Self::Android(d) => d.fs_list(state, id, path, opts).await,
            Self::Ios(d) => d.fs_list(state, id, path, opts).await,
        }
    }

    async fn fs_read_preview(
        &self,
        state: &AppState,
        id: &str,
        path: &str,
        limit: usize,
        opts: FsOptions<'_>,
    ) -> Result<DeviceFilePreview, String> {
        match self {
            Self::Android(d) => d.fs_read_preview(state, id, path, limit, opts).await,
            Self::Ios(d) => d.fs_read_preview(state, id, path, limit, opts).await,
        }
    }

    async fn fs_mkdir(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        opts: FsOptions<'_>,
    ) -> Result<(), String> {
        match self {
            Self::Android(d) => d.fs_mkdir(state, id, remote_path, opts).await,
            Self::Ios(d) => d.fs_mkdir(state, id, remote_path, opts).await,
        }
    }

    async fn fs_rename(
        &self,
        state: &AppState,
        id: &str,
        from_path: &str,
        to_path: &str,
        opts: FsOptions<'_>,
    ) -> Result<(), String> {
        match self {
            Self::Android(d) => d.fs_rename(state, id, from_path, to_path, opts).await,
            Self::Ios(d) => d.fs_rename(state, id, from_path, to_path, opts).await,
        }
    }

    async fn fs_delete(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        is_dir: bool,
        opts: FsOptions<'_>,
    ) -> Result<(), String> {
        match self {
            Self::Android(d) => d.fs_delete(state, id, remote_path, is_dir, opts).await,
            Self::Ios(d) => d.fs_delete(state, id, remote_path, is_dir, opts).await,
        }
    }

    async fn fs_pull(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        local_path: Option<String>,
        is_dir: bool,
        opts: FsOptions<'_>,
    ) -> Result<String, String> {
        match self {
            Self::Android(d) => {
                d.fs_pull(state, id, remote_path, local_path, is_dir, opts)
                    .await
            }
            Self::Ios(d) => {
                d.fs_pull(state, id, remote_path, local_path, is_dir, opts)
                    .await
            }
        }
    }

    async fn fs_push(
        &self,
        state: &AppState,
        id: &str,
        local_path: &str,
        remote_dir: &str,
        opts: FsOptions<'_>,
    ) -> Result<String, String> {
        match self {
            Self::Android(d) => d.fs_push(state, id, local_path, remote_dir, opts).await,
            Self::Ios(d) => d.fs_push(state, id, local_path, remote_dir, opts).await,
        }
    }
}

impl StreamDriver for PlatformDriver {
    fn normalize_stream_spec(
        &self,
        serial: &str,
        buffers: Vec<String>,
    ) -> Result<(String, Vec<String>), String> {
        match self {
            Self::Android(d) => d.normalize_stream_spec(serial, buffers),
            Self::Ios(d) => d.normalize_stream_spec(serial, buffers),
        }
    }

    fn supports_device_buffer_clear(&self) -> bool {
        match self {
            Self::Android(d) => d.supports_device_buffer_clear(),
            Self::Ios(d) => d.supports_device_buffer_clear(),
        }
    }

    async fn clear_device_buffer(
        &self,
        state: &AppState,
        id: &str,
        stream_key: &str,
    ) -> Result<(), String> {
        match self {
            Self::Android(d) => d.clear_device_buffer(state, id, stream_key).await,
            Self::Ios(d) => d.clear_device_buffer(state, id, stream_key).await,
        }
    }

    async fn start_live_stream(
        &self,
        app: &AppHandle,
        state: &AppState,
        serial: &str,
        id: &str,
        stream_key: &str,
        norm_buffers: Vec<String>,
    ) -> Result<String, String> {
        match self {
            Self::Android(d) => {
                d.start_live_stream(app, state, serial, id, stream_key, norm_buffers)
                    .await
            }
            Self::Ios(d) => {
                d.start_live_stream(app, state, serial, id, stream_key, norm_buffers)
                    .await
            }
        }
    }
}

/// 统一解析 iOS 拉取目标本地路径（未指定时创建受保护的 ASCII 临时文件）。
async fn resolve_ios_pull_target_path(
    remote_path: &str,
    local_path: Option<String>,
) -> Result<PathBuf, String> {
    match local_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(p) => {
            if p.starts_with('-') {
                return Err("Invalid local save path".to_string());
            }
            Ok(PathBuf::from(p))
        }
        None => {
            let base_name = remote_path.rsplit('/').next().unwrap_or("device_file");
            let safe = device_explorer::sanitize_explorer_filename(base_name);
            let dir = super::select_ascii_pull_temp_dir_async()
                .await
                .join(format!("logcat-studio-explorer-{}", std::process::id()));
            let dir_mk = dir.clone();
            tokio::task::spawn_blocking(move || super::create_private_dir_sync(&dir_mk))
                .await
                .map_err(|e| format!("Failed to create temp dir: {e}"))??;
            Ok(dir.join(format!(
                "{}_{}_{safe}",
                chrono::Utc::now().timestamp_millis(),
                super::next_temp_seq()
            )))
        }
    }
}

impl DevicePlatformDriver for AndroidDeviceDriver {
    async fn take_screenshot(&self, state: &AppState, id: &str) -> Result<String, String> {
        media::take_android_screenshot(state, id).await
    }

    async fn start_screen_record(
        &self,
        _app: &AppHandle,
        state: &AppState,
        id: &str,
        opts: ScreenRecordOptions,
    ) -> Result<(), String> {
        media::start_android_screen_record(state, id, opts.size, opts.bit_rate, opts.show_touches)
            .await
    }

    async fn finish_screen_record(&self, state: &AppState, id: &str) -> Result<(), String> {
        media::finish_android_screen_record(state, id).await
    }

    async fn stop_screen_record(
        &self,
        state: &AppState,
        id: &str,
        save_path: Option<String>,
    ) -> Result<(), String> {
        media::stop_android_screen_record(state, id, save_path).await
    }

    async fn open_screen_mirror(
        &self,
        _app: &AppHandle,
        _state: &AppState,
        _id: &str,
        _device_label: Option<&str>,
    ) -> Result<(), String> {
        Err("ERR_CODE:PLATFORM_ACTION_UNSUPPORTED|screen_mirror".to_string())
    }

    async fn close_screen_mirror(
        &self,
        _app: &AppHandle,
        _state: &AppState,
        _id: &str,
    ) -> Result<(), String> {
        Err("ERR_CODE:PLATFORM_ACTION_UNSUPPORTED|screen_mirror".to_string())
    }

    async fn pull_clipboard(
        &self,
        state: &AppState,
        id: &str,
    ) -> Result<clipboard::PulledClipboardContent, String> {
        clipboard::pull_android_clipboard(state, id).await
    }

    async fn push_clipboard_text(
        &self,
        state: &AppState,
        id: &str,
        raw_text: &str,
    ) -> Result<String, String> {
        let adb = state
            .get_adb_path()
            .await
            .ok_or_else(|| "ADB not found".to_string())?;
        clipboard::push_text_to_device_clipboard(state, &adb, id, raw_text).await
    }

    async fn process_debug_action(
        &self,
        _app: AppHandle,
        state: &AppState,
        _serial: &str,
        id: &str,
        action: &str,
        package_name: Option<&str>,
    ) -> Result<String, String> {
        actions::android_process_debug_action(state, id, action, package_name).await
    }

    async fn get_installed_packages(
        &self,
        state: &AppState,
        id: &str,
    ) -> Result<Vec<String>, String> {
        let adb = state
            .get_adb_path()
            .await
            .ok_or_else(|| "ADB not found".to_string())?;
        list_installed_packages(&adb, id).await
    }

    async fn fs_list(
        &self,
        state: &AppState,
        id: &str,
        path: &str,
        opts: FsOptions<'_>,
    ) -> Result<Vec<DeviceFileEntry>, String> {
        device_explorer::android_fs_list(state, id, path, opts.run_as_pkg).await
    }

    async fn fs_read_preview(
        &self,
        state: &AppState,
        id: &str,
        path: &str,
        limit: usize,
        opts: FsOptions<'_>,
    ) -> Result<DeviceFilePreview, String> {
        device_explorer::android_fs_read_preview(state, id, path, limit, opts.run_as_pkg).await
    }

    async fn fs_mkdir(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        opts: FsOptions<'_>,
    ) -> Result<(), String> {
        device_explorer::android_fs_mkdir(state, id, remote_path, opts.run_as_pkg).await
    }

    async fn fs_rename(
        &self,
        state: &AppState,
        id: &str,
        from_path: &str,
        to_path: &str,
        opts: FsOptions<'_>,
    ) -> Result<(), String> {
        device_explorer::android_fs_rename(state, id, from_path, to_path, opts.run_as_pkg).await
    }

    async fn fs_delete(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        is_dir: bool,
        opts: FsOptions<'_>,
    ) -> Result<(), String> {
        device_explorer::android_fs_delete(state, id, remote_path, is_dir, opts.run_as_pkg).await
    }

    async fn fs_pull(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        local_path: Option<String>,
        is_dir: bool,
        opts: FsOptions<'_>,
    ) -> Result<String, String> {
        device_explorer::android_fs_pull(
            state,
            id,
            remote_path,
            local_path,
            is_dir,
            opts.run_as_pkg,
        )
        .await
    }

    async fn fs_push(
        &self,
        state: &AppState,
        id: &str,
        local_path: &str,
        remote_dir: &str,
        opts: FsOptions<'_>,
    ) -> Result<String, String> {
        device_explorer::android_fs_push(state, id, local_path, remote_dir, opts.run_as_pkg).await
    }
}

impl StreamDriver for AndroidDeviceDriver {
    fn normalize_stream_spec(
        &self,
        serial: &str,
        buffers: Vec<String>,
    ) -> Result<(String, Vec<String>), String> {
        let norm = normalize_and_validate_buffers(buffers)?;
        Ok((format!("live:{}:{}", serial, norm.join(",")), norm))
    }

    fn supports_device_buffer_clear(&self) -> bool {
        true
    }

    async fn clear_device_buffer(
        &self,
        state: &AppState,
        id: &str,
        stream_key: &str,
    ) -> Result<(), String> {
        if let Some(adb) = state.get_adb_path().await {
            let buffers = device::parse_live_stream_key(stream_key)
                .map(|(_, b)| b)
                .unwrap_or_default();
            let mut clear_args: Vec<&str> = Vec::with_capacity(4 + buffers.len() * 2);
            clear_args.extend_from_slice(&["-s", id, "logcat"]);
            for b in &buffers {
                clear_args.push("-b");
                clear_args.push(b.as_str());
            }
            clear_args.push("-c");
            let _ = run_adb_capture(&adb, &clear_args).await;
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
        Ok(())
    }

    async fn start_live_stream(
        &self,
        app: &AppHandle,
        state: &AppState,
        serial: &str,
        _id: &str,
        stream_key: &str,
        norm_buffers: Vec<String>,
    ) -> Result<String, String> {
        {
            let streams = state.log_streams.streams.lock().await;
            if streams.contains_key(stream_key) {
                return Ok(stream_key.to_string());
            }
        }

        // 读取 ADB 路径前记录世代号，二次加锁入表前复核 `adb_cache_gen`，防止并发 `set_adb_path` 混跑新旧 adb
        for attempt in 0..2 {
            let adb_gen = state
                .adb
                .adb_cache_gen
                .load(std::sync::atomic::Ordering::SeqCst);
            let adb_path = state.get_adb_path().await.ok_or_else(|| {
                "ADB executable not found. Configure ADB path in Settings.".to_string()
            })?;

            let max_bytes = *state.log_streams.max_buffer_bytes.read().await;
            let mut store = super::StreamStore::new(serial.to_string(), false, max_bytes);
            let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
            store.cancel_tx = Some(cancel_tx);
            let refresh_pids = store.refresh_pids.clone();
            let store_arc = std::sync::Arc::new(tokio::sync::Mutex::new(store));

            // 严格保持 `streams -> StreamStore` 锁序且不在持有 `streams` 锁期间执行 `.await`
            let mut streams = state.log_streams.streams.lock().await;
            if streams.contains_key(stream_key) {
                return Ok(stream_key.to_string());
            }
            if state
                .adb
                .adb_cache_gen
                .load(std::sync::atomic::Ordering::SeqCst)
                != adb_gen
            {
                drop(streams);
                if attempt == 0 {
                    continue;
                }
                return Err("ADB path changed while starting stream; please retry".to_string());
            }
            let mut guard = store_arc.try_lock().map_err(|_| {
                "Internal error: fresh stream store unexpectedly locked".to_string()
            })?;
            let reader_handle = super::stream::spawn_logcat_reader(
                app.clone(),
                adb_path.clone(),
                serial.to_string(),
                norm_buffers.clone(),
                stream_key.to_string(),
                store_arc.clone(),
                cancel_rx.clone(),
            );
            let tracker_handle = super::stream::spawn_process_tracker(
                app.clone(),
                adb_path,
                serial.to_string(),
                stream_key.to_string(),
                store_arc.clone(),
                refresh_pids,
                cancel_rx,
            );
            guard.reader_handle = Some(reader_handle);
            guard.tracker_handle = Some(tracker_handle);
            drop(guard);
            streams.insert(stream_key.to_string(), store_arc);
            return Ok(stream_key.to_string());
        }

        Err("ADB path changed while starting stream; please retry".to_string())
    }
}

/// 判断 macOS `CoreMediaIO` 采集错误是否适合自动回退至同源 CoreDevice `displayservice` 通道。
#[cfg(target_os = "macos")]
fn should_fallback_macos_capture_to_display_stream(err: &str) -> bool {
    err.contains("ERR_CODE:IOS_CAPTURE_DEVICE_NOT_FOUND")
        || err.contains("ERR_CODE:IOS_MACOS_CAMERA_PERMISSION")
}

/// 合并 macOS `CoreMediaIO` 原始错误与 `displayservice` 回退错误，避免原始权限/未找到设备错误被掩盖。
#[cfg(target_os = "macos")]
fn select_macos_fallback_error(orig_err: String, fb_err: String) -> String {
    if orig_err.contains("ERR_CODE:IOS_MACOS_CAMERA_PERMISSION")
        && !matches!(
            fb_err.as_str(),
            "ERR_CODE:IOS_LOCKED" | "ERR_CODE:IOS_UNTRUSTED" | "ERR_CODE:IOS_REQUIRES_USB"
        )
    {
        return orig_err;
    }
    if orig_err.contains("ERR_CODE:IOS_CAPTURE_DEVICE_NOT_FOUND")
        && (fb_err == "ERR_CODE:IOS_REQUIRES_IOS17"
            || fb_err.starts_with("ERR_CODE:IOS_SERVICE_UNSUPPORTED|displayservice"))
    {
        return orig_err;
    }
    if fb_err.starts_with("ERR_CODE:") {
        fb_err
    } else {
        orig_err
    }
}

/// 仅在已知系统版本 ≥ iOS 26（或版本尚未知）时允许 macOS 回退至 CoreDevice `displayservice`。
#[cfg(target_os = "macos")]
fn can_macos_fallback_to_display_stream(cache: &crate::ios::IosDeviceCache, udid: &str) -> bool {
    let Some(meta) = cache.get_cached_meta_any_age(udid) else {
        return true;
    };
    let Some((major, _)) = crate::ios::ddi::parse_ios_major_minor(&meta.os_version) else {
        return true;
    };
    major >= 26
}

impl DevicePlatformDriver for IosDeviceDriver {
    async fn take_screenshot(&self, state: &AppState, id: &str) -> Result<String, String> {
        crate::ios::tunnel::take_ios_screenshot(&state.ios, id).await
    }

    async fn start_screen_record(
        &self,
        app: &AppHandle,
        state: &AppState,
        id: &str,
        opts: ScreenRecordOptions,
    ) -> Result<(), String> {
        let dev = crate::ios::find_usbmuxd_device(&state.ios, id).await?;
        if matches!(
            dev.connection_type,
            idevice::usbmuxd::Connection::Network(_)
        ) {
            return Err("ERR_CODE:IOS_REQUIRES_USB".to_string());
        }
        state.ios.mark_capture_transition(id);
        #[cfg(target_os = "macos")]
        {
            if crate::ios::display_stream::has_active_display_recording(id) {
                return Err("A recording is already active for this device".to_string());
            }
            match crate::ios::macos_capture::start_ios_screen_record(
                id,
                opts.size.as_deref(),
                opts.bit_rate,
                opts.record_audio.unwrap_or(false),
            )
            .await
            {
                Ok(()) => Ok(()),
                Err(orig_err)
                    if should_fallback_macos_capture_to_display_stream(&orig_err)
                        && can_macos_fallback_to_display_stream(&state.ios, id) =>
                {
                    match crate::ios::display_stream::start_display_screen_record(
                        app, &state.ios, id,
                    )
                    .await
                    {
                        Ok(()) => Ok(()),
                        Err(fb_err) => Err(select_macos_fallback_error(orig_err, fb_err)),
                    }
                }
                Err(e) => Err(e),
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = opts;
            crate::ios::display_stream::start_display_screen_record(app, &state.ios, id).await
        }
    }

    async fn finish_screen_record(&self, state: &AppState, id: &str) -> Result<(), String> {
        state.ios.mark_capture_transition(id);
        #[cfg(target_os = "macos")]
        {
            if crate::ios::display_stream::has_active_display_recording(id) {
                crate::ios::display_stream::finish_display_screen_record(id).await
            } else {
                crate::ios::macos_capture::finish_ios_screen_record(id).await
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            crate::ios::display_stream::finish_display_screen_record(id).await
        }
    }

    async fn stop_screen_record(
        &self,
        state: &AppState,
        id: &str,
        save_path: Option<String>,
    ) -> Result<(), String> {
        state.ios.mark_capture_transition(id);
        #[cfg(target_os = "macos")]
        {
            if crate::ios::display_stream::has_active_display_recording(id) {
                crate::ios::display_stream::stop_display_screen_record(id, save_path.as_deref())
                    .await
            } else {
                let res =
                    crate::ios::macos_capture::stop_ios_screen_record(id, save_path.as_deref())
                        .await;
                if save_path.is_none() {
                    let _ = crate::ios::display_stream::stop_display_screen_record(id, None).await;
                }
                res
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            crate::ios::display_stream::stop_display_screen_record(id, save_path.as_deref()).await
        }
    }

    async fn open_screen_mirror(
        &self,
        app: &AppHandle,
        state: &AppState,
        id: &str,
        device_label: Option<&str>,
    ) -> Result<(), String> {
        let dev = crate::ios::find_usbmuxd_device(&state.ios, id).await?;
        if matches!(
            dev.connection_type,
            idevice::usbmuxd::Connection::Network(_)
        ) {
            return Err("ERR_CODE:IOS_REQUIRES_USB".to_string());
        }
        state.ios.mark_capture_transition(id);
        #[cfg(target_os = "macos")]
        {
            match crate::ios::macos_capture::open_ios_screen_mirror(app, id, device_label).await {
                Ok(()) => Ok(()),
                Err(orig_err)
                    if should_fallback_macos_capture_to_display_stream(&orig_err)
                        && can_macos_fallback_to_display_stream(&state.ios, id) =>
                {
                    match crate::ios::display_stream::open_display_screen_mirror(
                        app,
                        &state.ios,
                        id,
                        device_label,
                    )
                    .await
                    {
                        Ok(()) => Ok(()),
                        Err(fb_err) => Err(select_macos_fallback_error(orig_err, fb_err)),
                    }
                }
                Err(e) => Err(e),
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            crate::ios::display_stream::open_display_screen_mirror(
                app,
                &state.ios,
                id,
                device_label,
            )
            .await
        }
    }

    async fn close_screen_mirror(
        &self,
        app: &AppHandle,
        state: &AppState,
        id: &str,
    ) -> Result<(), String> {
        state.ios.mark_capture_transition(id);
        #[cfg(target_os = "macos")]
        {
            let _ = crate::ios::macos_capture::close_ios_screen_mirror(id).await;
            let _ = crate::ios::display_stream::close_display_screen_mirror(app, id).await;
            Ok(())
        }
        #[cfg(not(target_os = "macos"))]
        {
            crate::ios::display_stream::close_display_screen_mirror(app, id).await
        }
    }

    async fn pull_clipboard(
        &self,
        state: &AppState,
        id: &str,
    ) -> Result<clipboard::PulledClipboardContent, String> {
        crate::ios::tunnel::pull_ios_clipboard(&state.ios, id).await
    }

    async fn push_clipboard_text(
        &self,
        state: &AppState,
        id: &str,
        raw_text: &str,
    ) -> Result<String, String> {
        crate::ios::tunnel::push_ios_clipboard(&state.ios, id, raw_text).await
    }

    async fn process_debug_action(
        &self,
        app: AppHandle,
        state: &AppState,
        serial: &str,
        id: &str,
        action: &str,
        package_name: Option<&str>,
    ) -> Result<String, String> {
        let stdio_target = if action == "restart" {
            let stream_key = crate::ios::ios_stream_key(serial);
            let store_opt = state
                .log_streams
                .streams
                .lock()
                .await
                .get(&stream_key)
                .cloned();
            let shutdown_rx = state.log_streams.shutdown_tx.subscribe();
            if let Some(store) = store_opt {
                let stream_cancel_rx = {
                    let guard = store.lock().await;
                    guard.cancel_tx.as_ref().map(|tx| tx.subscribe())
                };
                match stream_cancel_rx {
                    Some(rx) if !*rx.borrow() => Some((app, stream_key, store, shutdown_rx, rx)),
                    _ => None,
                }
            } else {
                None
            }
        } else {
            None
        };
        crate::ios::tunnel::ios_process_debug_action(
            Arc::clone(&state.ios),
            id,
            action,
            package_name,
            stdio_target,
        )
        .await
    }

    async fn get_installed_packages(
        &self,
        state: &AppState,
        id: &str,
    ) -> Result<Vec<String>, String> {
        let index = crate::ios::fetch_ios_app_index(&state.ios, id).await?;
        Ok(index.user_bundle_ids)
    }

    async fn fs_list(
        &self,
        state: &AppState,
        id: &str,
        path: &str,
        _opts: FsOptions<'_>,
    ) -> Result<Vec<DeviceFileEntry>, String> {
        crate::ios::explorer::ios_fs_list(&state.ios, id, path).await
    }

    async fn fs_read_preview(
        &self,
        state: &AppState,
        id: &str,
        path: &str,
        limit: usize,
        _opts: FsOptions<'_>,
    ) -> Result<DeviceFilePreview, String> {
        crate::ios::explorer::ios_fs_read_preview(&state.ios, id, path, limit).await
    }

    async fn fs_mkdir(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        _opts: FsOptions<'_>,
    ) -> Result<(), String> {
        crate::ios::explorer::ios_fs_mkdir(&state.ios, id, remote_path).await
    }

    async fn fs_rename(
        &self,
        state: &AppState,
        id: &str,
        from_path: &str,
        to_path: &str,
        _opts: FsOptions<'_>,
    ) -> Result<(), String> {
        crate::ios::explorer::ios_fs_rename(&state.ios, id, from_path, to_path).await
    }

    async fn fs_delete(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        is_dir: bool,
        _opts: FsOptions<'_>,
    ) -> Result<(), String> {
        crate::ios::explorer::ios_fs_delete(&state.ios, id, remote_path, is_dir).await
    }

    async fn fs_pull(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        local_path: Option<String>,
        is_dir: bool,
        _opts: FsOptions<'_>,
    ) -> Result<String, String> {
        let target_path = resolve_ios_pull_target_path(remote_path, local_path).await?;
        crate::ios::explorer::ios_fs_pull(&state.ios, id, remote_path, target_path, is_dir).await
    }

    async fn fs_push(
        &self,
        state: &AppState,
        id: &str,
        local_path: &str,
        remote_dir: &str,
        _opts: FsOptions<'_>,
    ) -> Result<String, String> {
        crate::ios::explorer::ios_fs_push(&state.ios, id, local_path, remote_dir).await
    }
}

impl StreamDriver for IosDeviceDriver {
    fn normalize_stream_spec(
        &self,
        serial: &str,
        _buffers: Vec<String>,
    ) -> Result<(String, Vec<String>), String> {
        Ok((crate::ios::ios_stream_key(serial), Vec::new()))
    }

    fn supports_device_buffer_clear(&self) -> bool {
        false
    }

    async fn clear_device_buffer(
        &self,
        _state: &AppState,
        _id: &str,
        _stream_key: &str,
    ) -> Result<(), String> {
        Ok(())
    }

    async fn start_live_stream(
        &self,
        app: &AppHandle,
        state: &AppState,
        serial: &str,
        id: &str,
        stream_key: &str,
        _norm_buffers: Vec<String>,
    ) -> Result<String, String> {
        {
            let streams = state.log_streams.streams.lock().await;
            if streams.contains_key(stream_key) {
                return Ok(stream_key.to_string());
            }
        }
        let max_bytes = *state.log_streams.max_buffer_bytes.read().await;
        let mut store = super::StreamStore::new(serial.to_string(), false, max_bytes);
        let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
        store.cancel_tx = Some(cancel_tx);
        let store_arc = std::sync::Arc::new(tokio::sync::Mutex::new(store));

        // 严格遵循 `streams -> StreamStore` 锁序且不在持锁期间 `.await`；
        // 入表前二次复核权限与启用状态，杜绝 `set_ios_enabled(false)` 穿插引发的建流 TOCTOU。
        let mut streams = state.log_streams.streams.lock().await;
        state.ios.ensure_allowed()?;
        if streams.contains_key(stream_key) {
            return Ok(stream_key.to_string());
        }
        let mut guard = store_arc
            .try_lock()
            .map_err(|_| "Internal error: fresh stream store unexpectedly locked".to_string())?;
        let reader_handle = crate::ios::stream::spawn_ios_log_reader(
            app.clone(),
            id.to_string(),
            stream_key.to_string(),
            store_arc.clone(),
            std::sync::Arc::clone(&state.ios),
            cancel_rx,
        );
        guard.reader_handle = Some(reader_handle);
        drop(guard);
        streams.insert(stream_key.to_string(), store_arc);
        Ok(stream_key.to_string())
    }
}

/// 单平台在线设备发现结果（区分成功、服务不可用/停用与瞬态故障）。
#[derive(Debug, Clone)]
pub(crate) enum PlatformDiscoveryResult {
    Ok(Vec<DeviceInfo>),
    Unavailable,
    TransientError,
}

/// 可扩展的多平台在线设备发现快照（新增设备平台只需在 `platform_order` 与 `discover_live_devices` 注册）。
#[derive(Debug, Clone, Default)]
pub(crate) struct DeviceDiscoverySnapshot {
    pub by_platform: HashMap<DevicePlatform, PlatformDiscoveryResult>,
}

impl DeviceDiscoverySnapshot {
    /// 固定的多平台展示顺序。
    pub(crate) fn platform_order() -> &'static [DevicePlatform] {
        &[DevicePlatform::Android, DevicePlatform::Ios]
    }

    /// 获取指定平台的本次发现结果。
    pub(crate) fn get(&self, platform: DevicePlatform) -> Option<&PlatformDiscoveryResult> {
        self.by_platform.get(&platform)
    }

    /// 按固定平台顺序展平本次成功枚举到的所有在线设备。
    #[cfg(test)]
    pub(crate) fn flatten_ok(&self) -> Vec<DeviceInfo> {
        let mut out = Vec::new();
        for platform in Self::platform_order() {
            if let Some(PlatformDiscoveryResult::Ok(devs)) = self.by_platform.get(platform) {
                out.extend(devs.iter().cloned());
            }
        }
        out
    }

    /// 按固定平台顺序展平在线设备；当 iOS 枚举发生瞬态超时且平台仍启用时，回退复用最近一次快照防闪断。
    pub(crate) fn flatten_with_ios_fallback(
        &self,
        ios: &crate::ios::IosDeviceCache,
    ) -> Vec<DeviceInfo> {
        let mut out = Vec::new();
        for &platform in Self::platform_order() {
            match self.get(platform) {
                Some(PlatformDiscoveryResult::Ok(devs)) => {
                    out.extend(devs.iter().cloned());
                }
                Some(PlatformDiscoveryResult::TransientError)
                    if platform == DevicePlatform::Ios && ios.is_effective_enabled() =>
                {
                    out.extend(ios.get_last_devices_snapshot());
                }
                _ => {}
            }
        }
        out
    }
}

/// 并行枚举全部已注册平台的在线设备（受各平台权威开关硬门控）。
pub(crate) async fn discover_live_devices(state: &AppState) -> DeviceDiscoverySnapshot {
    let adb_opt = state.get_adb_path().await;
    let android_fut = async {
        match adb_opt.as_ref() {
            Some(adb) => match list_devices_cached(adb, &state.adb.prop_cache).await {
                Ok(devs) => PlatformDiscoveryResult::Ok(devs),
                Err(_) => PlatformDiscoveryResult::TransientError,
            },
            None => PlatformDiscoveryResult::Unavailable,
        }
    };
    let ios_fut = async {
        if state.ios.is_effective_enabled() {
            match crate::ios::list_ios_devices_cached(&state.ios).await {
                crate::ios::IosListResult::Ok(devs) => PlatformDiscoveryResult::Ok(devs),
                crate::ios::IosListResult::Unavailable => PlatformDiscoveryResult::Unavailable,
                crate::ios::IosListResult::TransientError => {
                    PlatformDiscoveryResult::TransientError
                }
            }
        } else {
            PlatformDiscoveryResult::Unavailable
        }
    };
    let (android_res, ios_res) = tokio::join!(android_fut, ios_fut);
    let mut by_platform = HashMap::with_capacity(2);
    by_platform.insert(DevicePlatform::Android, android_res);
    by_platform.insert(DevicePlatform::Ios, ios_res);
    DeviceDiscoverySnapshot { by_platform }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::DeviceCapabilities;

    fn make_dev(serial: &str, platform: DevicePlatform) -> DeviceInfo {
        DeviceInfo {
            serial: serial.to_string(),
            state: "device".to_string(),
            model: "Mock".to_string(),
            product: "mock".to_string(),
            android_version: "14".to_string(),
            api_level: None,
            connection_type: "usb".to_string(),
            is_offline_file: false,
            offline_truncated_count: None,
            platform,
            capabilities: DeviceCapabilities::android_online(),
        }
    }

    #[test]
    fn require_android_serial_rejects_non_android_prefixes() {
        assert_eq!(
            PlatformDriver::require_android_serial("R5CT9988ABC").unwrap(),
            "R5CT9988ABC"
        );
        assert_eq!(
            PlatformDriver::require_android_serial("192.168.1.5:5555").unwrap(),
            "192.168.1.5:5555"
        );
        assert!(PlatformDriver::require_android_serial("ios://00008110-001234567890001E").is_err());
        assert!(PlatformDriver::require_android_serial("offline://1").is_err());
        assert!(PlatformDriver::require_android_serial("hdc://abc123").is_err());
        assert!(PlatformDriver::require_android_serial("-bad").is_err());
    }

    #[test]
    fn stream_key_platform_classifies_all_namespaces() {
        assert_eq!(stream_key_platform("offline://1"), None);
        assert_eq!(
            stream_key_platform("live:ios://00008110-001234567890001E:os_log"),
            Some(DevicePlatform::Ios)
        );
        assert_eq!(
            stream_key_platform("live:R5CT9988ABC:main,system"),
            Some(DevicePlatform::Android)
        );
        assert_eq!(
            stream_key_platform("live:192.168.1.5:5555:main,crash"),
            Some(DevicePlatform::Android)
        );
    }

    #[test]
    fn discovery_snapshot_flattens_in_stable_order() {
        let mut by_platform = HashMap::new();
        by_platform.insert(
            DevicePlatform::Ios,
            PlatformDiscoveryResult::Ok(vec![make_dev("ios://1", DevicePlatform::Ios)]),
        );
        by_platform.insert(
            DevicePlatform::Android,
            PlatformDiscoveryResult::Ok(vec![make_dev("emu-5554", DevicePlatform::Android)]),
        );
        let snap = DeviceDiscoverySnapshot { by_platform };
        let serials: Vec<String> = snap.flatten_ok().into_iter().map(|d| d.serial).collect();
        assert_eq!(serials, vec!["emu-5554", "ios://1"]);

        let mut transient = HashMap::new();
        transient.insert(
            DevicePlatform::Android,
            PlatformDiscoveryResult::TransientError,
        );
        transient.insert(DevicePlatform::Ios, PlatformDiscoveryResult::Unavailable);
        let empty = DeviceDiscoverySnapshot {
            by_platform: transient,
        };
        assert!(empty.flatten_ok().is_empty());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_fallback_error_preserves_camera_permission_over_ddi_errors() {
        assert_eq!(
            select_macos_fallback_error(
                "ERR_CODE:IOS_MACOS_CAMERA_PERMISSION".to_string(),
                "ERR_CODE:IOS_DDI_REQUIRED".to_string(),
            ),
            "ERR_CODE:IOS_MACOS_CAMERA_PERMISSION"
        );
        assert_eq!(
            select_macos_fallback_error(
                "ERR_CODE:IOS_MACOS_CAMERA_PERMISSION".to_string(),
                "ERR_CODE:IOS_LOCKED".to_string(),
            ),
            "ERR_CODE:IOS_LOCKED"
        );
        assert_eq!(
            select_macos_fallback_error(
                "ERR_CODE:IOS_CAPTURE_DEVICE_NOT_FOUND".to_string(),
                "ERR_CODE:IOS_DEV_MODE_OFF".to_string(),
            ),
            "ERR_CODE:IOS_DEV_MODE_OFF"
        );
        assert_eq!(
            select_macos_fallback_error(
                "ERR_CODE:IOS_CAPTURE_DEVICE_NOT_FOUND".to_string(),
                "plain error".to_string(),
            ),
            "ERR_CODE:IOS_CAPTURE_DEVICE_NOT_FOUND"
        );
    }
}
