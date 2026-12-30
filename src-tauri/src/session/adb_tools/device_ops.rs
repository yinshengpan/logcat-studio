//! ADB 工具箱设备概览、开发者开关、前台 Activity 与快捷调试操作命令。

use super::super::*;
use super::parsers::{
    DEVICE_OVERVIEW_SCRIPT, can_use_direct_adb_input, check_am_start_output, detect_host_lan_ip,
    encode_adb_input_text, is_valid_deeplink_uri, is_valid_http_proxy, parse_device_overview,
    parse_top_activity, shell_single_quote, validate_push_input_text,
};
use crate::models::{AdbDeviceOverview, AdbTopActivity};

/// 读取设备运行概览与常用开发者开关状态。
#[tauri::command]
pub async fn adb_get_device_overview(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<AdbDeviceOverview, String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let out = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", DEVICE_OVERVIEW_SCRIPT],
        Duration::from_secs(12),
    )
    .await?;
    let mut overview = parse_device_overview(&out);
    overview.host_lan_ip = detect_host_lan_ip(&overview.ip_address).unwrap_or_default();
    overview.host_proxy = detect_host_proxy(&overview.host_lan_ip).await;
    Ok(overview)
}

/// 设置设备上的高频开发者开关或全局 HTTP 代理（仅接受白名单键与值）。
#[tauri::command]
pub async fn adb_set_dev_toggle(
    state: tauri::State<'_, AppState>,
    serial: String,
    toggle: String,
    value: String,
) -> Result<(), String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    match toggle.as_str() {
        "layout_bounds" => {
            let v = if value == "true" || value == "1" {
                "true"
            } else {
                "false"
            };
            // 单次 shell 合并写入属性与 ActivityManager 刷新，减少往返耗时
            let cmd = format!(
                "setprop debug.layout {v} && (service call activity 1599295570 >/dev/null 2>&1 || true)"
            );
            run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "shell", &cmd],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "show_touches" => {
            let v = if value == "true" || value == "1" {
                "1"
            } else {
                "0"
            };
            run_adb_capture_timeout(
                &adb,
                &[
                    "-s",
                    &serial,
                    "shell",
                    "settings",
                    "put",
                    "system",
                    "show_touches",
                    v,
                ],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "pointer_location" => {
            let v = if value == "true" || value == "1" {
                "1"
            } else {
                "0"
            };
            run_adb_capture_timeout(
                &adb,
                &[
                    "-s",
                    &serial,
                    "shell",
                    "settings",
                    "put",
                    "system",
                    "pointer_location",
                    v,
                ],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "overdraw" => {
            let v = match value.as_str() {
                "show" | "show_deuteranomaly" => value.as_str(),
                "" | "false" | "off" => "false",
                _ => return Err(format!("Unsupported overdraw mode: {value}")),
            };
            let cmd = format!(
                "setprop debug.hwui.overdraw {v} && (service call activity 1599295570 >/dev/null 2>&1 || true)"
            );
            run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "shell", &cmd],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "stay_awake" => {
            // 7 = AC(1) | USB(2) | Wireless(4)
            let v = if value == "true" || value == "1" {
                "7"
            } else {
                "0"
            };
            run_adb_capture_timeout(
                &adb,
                &[
                    "-s",
                    &serial,
                    "shell",
                    "settings",
                    "put",
                    "global",
                    "stay_on_while_plugged_in",
                    v,
                ],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "animator_scale" => {
            let v = match value.as_str() {
                "0" | "0.5" | "1" | "1.5" | "2" => value.as_str(),
                _ => return Err(format!("Unsupported animation scale: {value}")),
            };
            let cmd = format!(
                "settings put global window_animation_scale {v} && settings put global transition_animation_scale {v} && settings put global animator_duration_scale {v}"
            );
            run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "shell", &cmd],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "http_proxy" => {
            if !is_valid_http_proxy(&value) {
                return Err(
                    "Invalid proxy format (expected host:port or empty to clear)".to_string(),
                );
            }
            let trimmed = value.trim();
            if trimmed.is_empty() || trimmed == ":0" {
                // 单次 shell 先写 :0 触发旧版 Android 的 PROXY_CHANGE_ACTION 广播，再清理残留全局代理键
                let cmd = "settings put global http_proxy :0 && (settings delete global http_proxy; settings delete global global_http_proxy_host; settings delete global global_http_proxy_port; settings delete global global_http_proxy_exclusion_list; settings delete global global_proxy_pac_url; true) >/dev/null 2>&1";
                run_adb_capture_timeout(
                    &adb,
                    &["-s", &serial, "shell", cmd],
                    Duration::from_secs(10),
                )
                .await?;
                Ok(())
            } else {
                let quoted_proxy = shell_single_quote(trimmed);
                let put_cmd = format!("settings put global http_proxy {quoted_proxy}");
                run_adb_capture_timeout(
                    &adb,
                    &["-s", &serial, "shell", &put_cmd],
                    Duration::from_secs(10),
                )
                .await?;
                Ok(())
            }
        }
        "night_mode" => {
            if state
                .get_android_sdk_level(&adb, &serial)
                .await
                .is_some_and(|sdk| sdk < 29)
            {
                return Err("Dark mode toggle requires Android 10 (API 29) or newer".to_string());
            }
            let v = match value.as_str() {
                "yes" | "no" | "auto" => value.as_str(),
                _ => return Err(format!("Unsupported night mode: {value}")),
            };
            run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "shell", "cmd", "uimode", "night", v],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "font_scale" => {
            let v = match value.as_str() {
                "0.85" | "1" | "1.0" | "1.15" | "1.3" => value.as_str(),
                _ => return Err(format!("Unsupported font scale: {value}")),
            };
            run_adb_capture_timeout(
                &adb,
                &[
                    "-s",
                    &serial,
                    "shell",
                    "settings",
                    "put",
                    "system",
                    "font_scale",
                    v,
                ],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        _ => Err(format!("Unsupported toggle: {toggle}")),
    }
}

/// 检查设备当前顶层前台 Activity（优先读取 `dumpsys activity activities`，失败时回退 `dumpsys window displays`）。
#[tauri::command]
pub async fn adb_get_top_activity(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<AdbTopActivity, String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let activities_res = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", "dumpsys", "activity", "activities"],
        Duration::from_secs(10),
    )
    .await;
    match activities_res {
        Ok(out) => {
            if let Some(top) = parse_top_activity(&out) {
                return Ok(top);
            }
        }
        Err(err) => {
            let lower = err.to_ascii_lowercase();
            if lower.contains("offline")
                || lower.contains("unauthorized")
                || lower.contains("not found")
                || lower.contains("no devices")
                || lower.contains("timed out")
            {
                return Err(err);
            }
        }
    }
    let window_out = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", "dumpsys", "window", "displays"],
        Duration::from_secs(10),
    )
    .await?;
    if let Some(top) = parse_top_activity(&window_out) {
        return Ok(top);
    }
    let legacy_win_out = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", "dumpsys", "window", "windows"],
        Duration::from_secs(10),
    )
    .await
    .unwrap_or_default();
    parse_top_activity(&legacy_win_out).ok_or_else(|| "No resumed activity found".to_string())
}

/// 执行白名单快捷 ADB 调试动作（DeepLink 跳转、文本输入、开发者选项、启动应用）。
#[tauri::command]
pub async fn adb_quick_action(
    state: tauri::State<'_, AppState>,
    serial: String,
    kind: String,
    value: Option<String>,
) -> Result<String, String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    match kind.as_str() {
        "deeplink" => {
            let uri = value.unwrap_or_default();
            if !is_valid_deeplink_uri(&uri) {
                return Err("Invalid DeepLink URI (expected scheme://...)".to_string());
            }
            let quoted = shell_single_quote(uri.trim());
            let cmd = format!("am start -a android.intent.action.VIEW -d {quoted}");
            let out = run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "shell", &cmd],
                Duration::from_secs(12),
            )
            .await?;
            check_am_start_output(&out)?;
            Ok(out.trim().to_string())
        }
        "input_text" | "input_text_enter" => {
            let text = value.unwrap_or_default();
            let press_enter = kind == "input_text_enter";
            let mode = if can_use_direct_adb_input(&text) {
                let encoded = encode_adb_input_text(&text)?;
                let cmd = format!("input text {encoded}");
                run_adb_capture_timeout(
                    &adb,
                    &["-s", &serial, "shell", &cmd],
                    Duration::from_secs(10),
                )
                .await?;
                "ascii".to_string()
            } else {
                validate_push_input_text(&text)?;
                crate::session::push_text_to_device_clipboard(&state, &adb, &serial, &text).await?;
                let sdk = state.get_android_sdk_level(&adb, &serial).await;
                if sdk.is_some_and(|v| v < 24) {
                    // KEYCODE_PASTE (279) 从 Android 7.0 (API 24) 起引入；旧版本已写入剪贴板，提示手动粘贴
                    "clipboard".to_string()
                } else {
                    run_adb_capture_timeout(
                        &adb,
                        &["-s", &serial, "shell", "input", "keyevent", "279"],
                        Duration::from_secs(10),
                    )
                    .await?;
                    "clipboard".to_string()
                }
            };
            if press_enter {
                run_adb_capture_timeout(
                    &adb,
                    &["-s", &serial, "shell", "input", "keyevent", "66"],
                    Duration::from_secs(10),
                )
                .await?;
            }
            Ok(mode)
        }
        "open_dev_settings" => {
            let out = run_adb_capture_timeout(
                &adb,
                &[
                    "-s",
                    &serial,
                    "shell",
                    "am",
                    "start",
                    "-a",
                    "android.settings.APPLICATION_DEVELOPMENT_SETTINGS",
                ],
                Duration::from_secs(10),
            )
            .await?;
            check_am_start_output(&out)?;
            Ok("OK".to_string())
        }
        "launch_app" => {
            let pkg = value.unwrap_or_default();
            let clean = pkg.trim();
            if !is_valid_package_name(clean) {
                return Err(format!("Invalid package name: {clean}"));
            }
            launch_app(&adb, &serial, clean).await?;
            Ok(clean.to_string())
        }
        _ => Err(format!("Unsupported quick action: {kind}")),
    }
}
