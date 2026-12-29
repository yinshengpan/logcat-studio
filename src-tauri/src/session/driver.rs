//! 跨平台设备驱动多态抽象与统一权威门控模块。
//!
//! 将 Android（ADB）与 iOS（`idevice`）的设备能力收敛到 [`DevicePlatformDriver`] trait
//! 与静态分派枚举 [`PlatformDriver`] 中：
//! - 所有在线设备 IPC 命令统一经 [`PlatformDriver::resolve`] 校验序列号与平台权限
//!   （`ios://` 必过 `state.ios.ensure_allowed()`，从根本上杜绝新增命令遗漏门控或绕过）；
//! - 统一聚合在线发现函数 [`discover_live_devices`] 供主动拉取、离线导入刷新与后台监听共享。

use super::*;
use crate::models::{DeviceFileEntry, DeviceFilePreview, DeviceInfo};
use std::path::PathBuf;

/// 已通过序列号与平台权限校验的在线设备驱动实例（静态多态分派）。
pub(crate) enum PlatformDriver {
    Android(AndroidDeviceDriver),
    Ios(IosDeviceDriver),
}

/// 跨平台在线设备能力契约（Android / iOS 各提供独立实现）。
pub(crate) trait DevicePlatformDriver {
    async fn take_screenshot(&self, state: &AppState, id: &str) -> Result<String, String>;
    async fn pull_clipboard_text(&self, state: &AppState, id: &str) -> Result<String, String>;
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
    ) -> Result<Vec<DeviceFileEntry>, String>;
    async fn fs_read_preview(
        &self,
        state: &AppState,
        id: &str,
        path: &str,
        limit: usize,
    ) -> Result<DeviceFilePreview, String>;
    async fn fs_mkdir(&self, state: &AppState, id: &str, remote_path: &str) -> Result<(), String>;
    async fn fs_rename(
        &self,
        state: &AppState,
        id: &str,
        from_path: &str,
        to_path: &str,
    ) -> Result<(), String>;
    async fn fs_delete(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        is_dir: bool,
    ) -> Result<(), String>;
    async fn fs_pull(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        local_path: Option<String>,
        is_dir: bool,
    ) -> Result<String, String>;
    async fn fs_push(
        &self,
        state: &AppState,
        id: &str,
        local_path: &str,
        remote_dir: &str,
    ) -> Result<String, String>;
}

/// Android（ADB）具体设备驱动。
pub(crate) struct AndroidDeviceDriver;

/// iOS（`idevice` 纯用户态）具体设备驱动。
pub(crate) struct IosDeviceDriver;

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
        if !is_valid_serial(serial) {
            return Err(format!("Invalid device serial: {serial}"));
        }
        Ok((Self::Android(AndroidDeviceDriver), serial.to_string()))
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

    async fn pull_clipboard_text(&self, state: &AppState, id: &str) -> Result<String, String> {
        clipboard::pull_android_clipboard_text(state, id).await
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
        _state: &AppState,
        _id: &str,
        _path: &str,
    ) -> Result<Vec<DeviceFileEntry>, String> {
        Err("Use Android filesystem command path with run_as_pkg".to_string())
    }

    async fn fs_read_preview(
        &self,
        _state: &AppState,
        _id: &str,
        _path: &str,
        _limit: usize,
    ) -> Result<DeviceFilePreview, String> {
        Err("Use Android filesystem command path with run_as_pkg".to_string())
    }

    async fn fs_mkdir(
        &self,
        _state: &AppState,
        _id: &str,
        _remote_path: &str,
    ) -> Result<(), String> {
        Err("Use Android filesystem command path with run_as_pkg".to_string())
    }

    async fn fs_rename(
        &self,
        _state: &AppState,
        _id: &str,
        _from_path: &str,
        _to_path: &str,
    ) -> Result<(), String> {
        Err("Use Android filesystem command path with run_as_pkg".to_string())
    }

    async fn fs_delete(
        &self,
        _state: &AppState,
        _id: &str,
        _remote_path: &str,
        _is_dir: bool,
    ) -> Result<(), String> {
        Err("Use Android filesystem command path with run_as_pkg".to_string())
    }

    async fn fs_pull(
        &self,
        _state: &AppState,
        _id: &str,
        _remote_path: &str,
        _local_path: Option<String>,
        _is_dir: bool,
    ) -> Result<String, String> {
        Err("Use Android filesystem command path with run_as_pkg".to_string())
    }

    async fn fs_push(
        &self,
        _state: &AppState,
        _id: &str,
        _local_path: &str,
        _remote_dir: &str,
    ) -> Result<String, String> {
        Err("Use Android filesystem command path with run_as_pkg".to_string())
    }
}

impl DevicePlatformDriver for IosDeviceDriver {
    async fn take_screenshot(&self, state: &AppState, id: &str) -> Result<String, String> {
        crate::ios::tunnel::take_ios_screenshot(&state.ios, id).await
    }

    async fn pull_clipboard_text(&self, state: &AppState, id: &str) -> Result<String, String> {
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
    ) -> Result<Vec<DeviceFileEntry>, String> {
        crate::ios::explorer::ios_fs_list(&state.ios, id, path).await
    }

    async fn fs_read_preview(
        &self,
        state: &AppState,
        id: &str,
        path: &str,
        limit: usize,
    ) -> Result<DeviceFilePreview, String> {
        crate::ios::explorer::ios_fs_read_preview(&state.ios, id, path, limit).await
    }

    async fn fs_mkdir(&self, state: &AppState, id: &str, remote_path: &str) -> Result<(), String> {
        crate::ios::explorer::ios_fs_mkdir(&state.ios, id, remote_path).await
    }

    async fn fs_rename(
        &self,
        state: &AppState,
        id: &str,
        from_path: &str,
        to_path: &str,
    ) -> Result<(), String> {
        crate::ios::explorer::ios_fs_rename(&state.ios, id, from_path, to_path).await
    }

    async fn fs_delete(
        &self,
        state: &AppState,
        id: &str,
        remote_path: &str,
        is_dir: bool,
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
    ) -> Result<String, String> {
        crate::ios::explorer::ios_fs_push(&state.ios, id, local_path, remote_dir).await
    }
}

/// 并行枚举在线 Android 与 iOS 设备（受 `state.ios.is_effective_enabled()` 统一硬门控）。
pub(crate) async fn discover_live_devices(
    state: &AppState,
) -> (
    Option<Result<Vec<DeviceInfo>, String>>,
    crate::ios::IosListResult,
) {
    let adb_opt = state.get_adb_path().await;
    let android_fut = async {
        match adb_opt.as_ref() {
            Some(adb) => Some(list_devices_cached(adb, &state.adb.prop_cache).await),
            None => None,
        }
    };
    let ios_fut = async {
        if state.ios.is_effective_enabled() {
            crate::ios::list_ios_devices_cached(&state.ios).await
        } else {
            crate::ios::IosListResult::Unavailable
        }
    };
    tokio::join!(android_fut, ios_fut)
}
