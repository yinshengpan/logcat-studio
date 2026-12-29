//! Logcat Studio 后端核心库，负责组织子模块、初始化 Tauri 应用上下文与系统菜单，并注册前端 IPC 命令。

mod adb;
mod apk_analyzer;
mod apk_label;
mod dex_index;
mod host;
mod ios;
mod logcat_io;
mod models;
mod net_utils;
mod parser;
mod project;
mod proxy;
mod query;
mod retrace;
mod session;
mod splash;
mod storage;
mod tray;
mod update;
mod xlog;
mod xlog_vault;

use models::{AdbToolsWindowLaunch, ApkInspectorWindowLaunch, ProxyWindowLaunch, XlogWindowLaunch};
use session::{
    AdbService, ApkInspectorState, AppState, DeviceToolsState, LogStreamService,
    ProxyInspectorState, StorageInspectorState, StorageWindowLaunch, adb_cancel_bugreport,
    adb_detect_host_proxy, adb_fs_delete, adb_fs_list, adb_fs_mkdir, adb_fs_pull, adb_fs_push,
    adb_fs_read_preview, adb_fs_rename, adb_get_active_bugreports, adb_get_app_labels,
    adb_get_device_overview, adb_get_package_info, adb_get_package_timestamps,
    adb_get_top_activity, adb_install_apk, adb_list_packages, adb_open_app_settings, adb_pull_apk,
    adb_pull_device_clipboard, adb_push_device_clipboard, adb_quick_action, adb_set_dev_toggle,
    adb_start_bugreport, adb_uninstall_package, apk_analyze_package, apk_cancel_full_export,
    apk_cancel_workspace_decompile, apk_close_session, apk_compare_with_file, apk_decompile_class,
    apk_diagnose_symbol, apk_get_class_detail, apk_get_full_export_status, apk_get_mapping_status,
    apk_get_workspace_decompile_status, apk_inspect_arsc_entries, apk_inspect_native_origin,
    apk_open_in_jadx_gui, apk_open_local, apk_preview_archive_entry, apk_pull_from_device,
    apk_save_apk, apk_search_classes, apk_search_workspace, apk_start_full_export,
    apk_start_workspace_decompile, cleanup_apk_inspector_async,
    cleanup_apk_inspector_temp_dir_on_exit, cleanup_bugreport_jobs_async,
    cleanup_bugreport_temp_dir_on_exit, cleanup_explorer_temp_dir_on_exit, cleanup_proxy_async,
    cleanup_scrcpy_sessions_async, cleanup_screen_records_async, cleanup_storage_snapshots_async,
    cleanup_storage_temp_dir_on_exit, clear_stream_buffer, collect_diagnostics_info,
    copy_base64_png_to_clipboard, copy_text_to_clipboard, detect_jadx, detect_project_packages,
    detect_scrcpy, dispose_panes, export_pane_logs, find_in_pane, find_index_by_timestamp,
    finish_screen_record, get_autocomplete_suggestions, get_foreground_package,
    get_host_capabilities, get_installed_packages, get_ios_backend_status, get_latest_entry_id,
    get_pane_crashes, get_pane_slice, import_logcat_file, launch_scrcpy, list_connected_devices,
    list_mdns_devices, load_mapping_file, open_in_external_editor, pair_ios_device,
    process_debug_action, proxy_check_app_trust, proxy_check_device_ca, proxy_clear_flows,
    proxy_export_ca, proxy_export_flow_body, proxy_export_har, proxy_get_flow_detail,
    proxy_get_status, proxy_install_device_ca, proxy_jump_to_logcat, proxy_list_breakpoints,
    proxy_list_flows, proxy_replay_request, proxy_reset_ca, proxy_resolve_breakpoint, proxy_start,
    proxy_stop, proxy_update_debug_config, proxy_update_policy, read_text_file,
    remove_offline_device, resolve_chunked_json, resolve_entry_indices, restart_device_stream,
    retrace_text, reveal_in_file_manager, save_base64_png, set_adb_path, set_ios_ddi_dir,
    set_ios_enabled, set_jadx_path, set_max_buffer_mb, set_package_aliases, start_device_stream,
    start_device_watcher, start_screen_record, stop_screen_record, storage_exec_sqlite_sql,
    storage_export_file, storage_list_app_files, storage_open_sqlite, storage_query_sqlite_table,
    storage_read_kv_file, storage_write_kv_file, switch_usb_to_wifi, sync_pane_query,
    take_device_screenshot, wifi_adb_connect, wifi_adb_pair, write_export_text_file,
    write_text_file,
};
use std::sync::Arc;
#[cfg(target_os = "macos")]
use tauri::menu::{MenuBuilder, SubmenuBuilder};

/// 解析当前应用可执行文件所在基目录（用于探测绿色便携目录、托盘配置与便携内置 ADB）。
///
/// Linux AppImage 运行时 `/proc/self/exe` 指向只读 FUSE 挂载点 `/tmp/.mount_...`，
/// 优先读取 `APPIMAGE` 环境变量指向的真实 `.AppImage` 所在父目录，再回退 `current_exe().parent()`。
pub(crate) fn resolve_app_base_dir() -> Option<std::path::PathBuf> {
    #[cfg(target_os = "linux")]
    if let Some(appimage) = std::env::var_os("APPIMAGE")
        && !appimage.is_empty()
    {
        let raw = std::path::PathBuf::from(appimage);
        // 规范化为绝对路径，避免相对 `APPIMAGE` 路径导致后续 `XDG_*_HOME` 变成相对路径被 freedesktop 忽略
        let abs = std::fs::canonicalize(&raw).unwrap_or_else(|_| {
            if raw.is_relative() {
                std::env::current_dir()
                    .map(|cwd| cwd.join(&raw))
                    .unwrap_or(raw)
            } else {
                raw
            }
        });
        if abs.exists()
            && let Some(parent) = abs.parent()
            && !parent.as_os_str().is_empty()
        {
            return Some(parent.to_path_buf());
        }
    }
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(std::path::Path::to_path_buf))
}

/// 判断可执行文件所在目录是否启用了绿色便携模式（Portable Mode）。
/// 当同级目录存在 `portable` / `portable.flag` / `portable.txt` 文件或已存在 `data/` 目录时，
/// 返回 `Some(<exe_dir>/data)` 作为 WebView 数据目录，使配置与工作区随绿色目录迁移。
pub(crate) fn resolve_portable_data_dir(exe_dir: &std::path::Path) -> Option<std::path::PathBuf> {
    let has_marker = ["portable", "portable.flag", "portable.txt"]
        .iter()
        .any(|name| exe_dir.join(name).is_file());
    let data_dir = exe_dir.join("data");
    if has_marker || data_dir.is_dir() {
        Some(data_dir)
    } else {
        None
    }
}

/// Linux 便携模式启用前保存的原始 `XDG_*` 环境变量快照，供启动外部编辑器 / `scrcpy` 等子进程前还原。
#[cfg(target_os = "linux")]
static ORIGINAL_LINUX_XDG_ENV: std::sync::OnceLock<
    [(&'static str, Option<std::ffi::OsString>); 3],
> = std::sync::OnceLock::new();

/// 返回当前是否处于 Linux 便携模式且已接管 `XDG_*` 环境变量。
#[allow(dead_code)]
pub(crate) fn is_linux_portable_xdg_active() -> bool {
    #[cfg(target_os = "linux")]
    {
        ORIGINAL_LINUX_XDG_ENV.get().is_some()
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Linux 下检测当前进程是否仍为单线程（读取 `/proc/self/task` 条目数 == 1），
/// 防止动态库 `.init_array` 构造器已拉起后台线程时调用 `std::env::set_var` 触发未定义行为。
#[cfg(target_os = "linux")]
fn is_linux_single_threaded() -> bool {
    std::fs::read_dir("/proc/self/task")
        .ok()
        .map(|rd| rd.take(2).count() == 1)
        .unwrap_or(false)
}

/// Linux 便携模式环境初始化：Tauri v2 / WebKitGTK 会忽略 `WebviewWindowBuilder::data_directory`，
/// 因此必须在 `run()` 入口、任何 Tauri/Tokio/GTK 线程启动前的单线程阶段重定向 XDG 数据、配置与缓存目录。
#[cfg(target_os = "linux")]
fn init_linux_portable_xdg_dirs() {
    let Some(data_dir) = resolve_app_base_dir().and_then(|dir| resolve_portable_data_dir(&dir))
    else {
        return;
    };
    if !is_linux_single_threaded() {
        return;
    }
    let share_dir = data_dir.join("share");
    let config_dir = data_dir.join("config");
    let cache_dir = data_dir.join("cache");
    if std::fs::create_dir_all(&share_dir).is_ok()
        && std::fs::create_dir_all(&config_dir).is_ok()
        && std::fs::create_dir_all(&cache_dir).is_ok()
    {
        let _ = ORIGINAL_LINUX_XDG_ENV.set([
            ("XDG_DATA_HOME", std::env::var_os("XDG_DATA_HOME")),
            ("XDG_CONFIG_HOME", std::env::var_os("XDG_CONFIG_HOME")),
            ("XDG_CACHE_HOME", std::env::var_os("XDG_CACHE_HOME")),
        ]);
        // SAFETY: 已通过 `/proc/self/task` 确认当前进程处于单线程阶段。
        unsafe {
            std::env::set_var("XDG_DATA_HOME", &share_dir);
            std::env::set_var("XDG_CONFIG_HOME", &config_dir);
            std::env::set_var("XDG_CACHE_HOME", &cache_dir);
        }
    }
}

/// 校验外部跳转 URL 是否命中官方 GitHub 仓库或官方网站白名单。
pub(crate) fn is_allowed_external_url(raw: &str) -> bool {
    const REPO_URL: &str = "https://github.com/yinshengpan/logcat-studio";
    const REPO_PREFIX: &str = "https://github.com/yinshengpan/logcat-studio/";
    const WEBSITE_URL: &str = "https://logcat.pc.ci";
    const WEBSITE_PREFIX: &str = "https://logcat.pc.ci/";
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains("..")
        || trimmed.contains('\\')
        || trimmed.contains('@')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return false;
    }
    trimmed == REPO_URL
        || trimmed.starts_with(REPO_PREFIX)
        || trimmed == WEBSITE_URL
        || trimmed.starts_with(WEBSITE_PREFIX)
}

/// 校验日志内可点击外链是否为结构合法的 `http` / `https` URL（支持 `#fragment`、端口与 IPv6），
/// 拒绝危险协议、空 host、userinfo（`user@host` 钓鱼欺骗）、反斜杠、空白与控制字符。
pub(crate) fn is_allowed_http_url(raw: &str) -> bool {
    const MAX_LOG_URL_LEN: usize = 4096;
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_LOG_URL_LEN
        || trimmed.starts_with('-')
        || trimmed.contains('\\')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return false;
    }
    let rest = if trimmed
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
    {
        &trimmed[8..]
    } else if trimmed
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
    {
        &trimmed[7..]
    } else {
        return false;
    };
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    if let Some(after_open) = authority.strip_prefix('[') {
        let Some((ipv6, tail)) = after_open.split_once(']') else {
            return false;
        };
        if ipv6.is_empty()
            || !ipv6
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
        {
            return false;
        }
        if let Some(port_str) = tail.strip_prefix(':') {
            return !port_str.is_empty()
                && port_str.len() <= 5
                && port_str.bytes().all(|b| b.is_ascii_digit())
                && port_str.parse::<u16>().is_ok_and(|p| p > 0);
        }
        return tail.is_empty();
    }
    let (host, port_opt) = match authority.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if host.is_empty()
        || host.contains('[')
        || host.contains(']')
        || host.starts_with('.')
        || host.ends_with('.')
    {
        return false;
    }
    if let Some(port_str) = port_opt
        && (port_str.is_empty()
            || port_str.len() > 5
            || !port_str.bytes().all(|b| b.is_ascii_digit())
            || !port_str.parse::<u16>().is_ok_and(|p| p > 0))
    {
        return false;
    }
    true
}

/// Linux 便携模式下使用还原宿主 `XDG_*` 环境的 `xdg-open` 启动外部目标（URL 或目录），
/// 并在后台回收子进程，避免污染用户宿主配置或留下僵尸进程。
#[cfg(target_os = "linux")]
pub(crate) fn spawn_linux_xdg_open(target: &std::ffi::OsStr) -> Result<(), String> {
    let mut cmd = tokio::process::Command::new("xdg-open");
    cmd.arg(target)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    restore_host_xdg_env(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to launch xdg-open: {e}"))?;
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(())
}

/// 使用系统默认浏览器打开受白名单约束的外部链接（仅限 `main` 窗口调用）；
/// 在 Linux 便携模式下使用还原宿主 `XDG_*` 环境的 `xdg-open` 拉起，避免污染用户浏览器 Profile 与缓存。
#[tauri::command]
async fn open_external_url(
    window: tauri::Window,
    app: tauri::AppHandle,
    url: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("External links can only be opened from the main window".to_string());
    }
    let trimmed = url.trim().to_string();
    if !is_allowed_external_url(&trimmed) {
        return Err("URL is not in allowed external link whitelist".to_string());
    }
    #[cfg(target_os = "linux")]
    if is_linux_portable_xdg_active() {
        return spawn_linux_xdg_open(std::ffi::OsStr::new(&trimmed));
    }
    tokio::task::spawn_blocking(move || {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(&trimmed, None::<&str>)
            .map_err(|e| format!("Failed to open URL: {e}"))
    })
    .await
    .map_err(|e| format!("Open URL task failed: {e}"))?
}

/// 使用系统默认浏览器打开日志正文中的 `http` / `https` 链接（仅限 `main` 窗口调用）；
/// 与官方固定链接白名单 `open_external_url` 隔离，兼容 Linux 便携模式 `XDG_*` 还原。
#[tauri::command]
async fn open_log_url(
    window: tauri::Window,
    app: tauri::AppHandle,
    url: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Log links can only be opened from the main window".to_string());
    }
    let trimmed = url.trim().to_string();
    if !is_allowed_http_url(&trimmed) {
        return Err("URL must be a valid http or https link".to_string());
    }
    #[cfg(target_os = "linux")]
    if is_linux_portable_xdg_active() {
        return spawn_linux_xdg_open(std::ffi::OsStr::new(&trimmed));
    }
    tokio::task::spawn_blocking(move || {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(&trimmed, None::<&str>)
            .map_err(|e| format!("Failed to open URL: {e}"))
    })
    .await
    .map_err(|e| format!("Open URL task failed: {e}"))?
}

/// 在启动外部用户进程（如外部编辑器、`scrcpy`）前还原 Linux 便携模式改写的 `XDG_*` 环境变量。
/// 非 Linux 或非便携模式下为空操作。
pub(crate) fn restore_host_xdg_env(cmd: &mut tokio::process::Command) {
    #[cfg(target_os = "linux")]
    if let Some(orig) = ORIGINAL_LINUX_XDG_ENV.get() {
        for (key, val) in orig {
            match val {
                Some(v) => {
                    cmd.env(key, v);
                }
                None => {
                    cmd.env_remove(key);
                }
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = cmd;
}

/// 同步原生窗口主题（对所有已打开窗口生效，并缓存供新建副窗口冷启复用）。
#[tauri::command]
fn set_window_theme(
    window: tauri::Window,
    tools: tauri::State<'_, Arc<DeviceToolsState>>,
    theme: String,
) -> Result<(), String> {
    use tauri::Manager;
    let target = match theme.to_ascii_lowercase().as_str() {
        "dark" => Some(tauri::Theme::Dark),
        "light" => Some(tauri::Theme::Light),
        _ => None,
    };
    if let Ok(mut saved) = tools.current_window_theme.write() {
        *saved = target;
    }
    for win in window.app_handle().webview_windows().values() {
        let _ = win.set_theme(target);
    }
    Ok(())
}

/// 进程内缓存的绿色便携数据目录探测结果（仅在首次调用时访问磁盘，避免在 Tokio worker / UI 线程重复 stat）。
/// 跨全平台可用：macOS/Windows 用于隔离 WebView 数据目录，全平台（含 Linux）用于定位便携 Xlog 凭据库目录。
pub(crate) fn cached_portable_data_dir() -> Option<std::path::PathBuf> {
    static CACHED: std::sync::OnceLock<Option<std::path::PathBuf>> = std::sync::OnceLock::new();
    CACHED
        .get_or_init(|| {
            let dir =
                resolve_app_base_dir().and_then(|exe_dir| resolve_portable_data_dir(&exe_dir))?;
            if std::fs::create_dir_all(&dir).is_ok() {
                Some(dir)
            } else {
                None
            }
        })
        .clone()
}

/// 主窗口默认初始尺寸（逻辑像素）。
const MAIN_WINDOW_INIT_SIZE: (f64, f64) = (1360.0, 860.0);
/// 主窗口默认最小尺寸（逻辑像素）。
const MAIN_WINDOW_MIN_SIZE: (f64, f64) = (900.0, 560.0);
/// 窗口外框（边框与标题栏）回退预留（逻辑像素），仅在 `outer_size - inner_size` 无法测量时使用。
#[cfg(not(target_os = "macos"))]
const FALLBACK_CHROME_WIDTH: f64 = 16.0;
/// 窗口标题栏与上下边框回退预留（逻辑像素），覆盖 Windows 10/11 标准装饰高度。
#[cfg(not(target_os = "macos"))]
const FALLBACK_CHROME_HEIGHT: f64 = 40.0;
/// 窗口适配工作区时的额外总留白（逻辑像素，两侧均分），避免贴死屏幕边缘或任务栏。
const WORK_AREA_MARGIN: f64 = 16.0;
/// 极端小屏下最小尺寸仍允许收缩到的兜底下限（逻辑像素），不会超过工作区可用空间。
const MIN_CLAMPED_WIDTH: f64 = 320.0;
const MIN_CLAMPED_HEIGHT: f64 = 240.0;

/// 窗口适配目标显示器工作区后的物理像素几何结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FittedWindowBounds {
    /// 裁剪后的客户区尺寸（物理像素）。
    inner_size: (u32, u32),
    /// 裁剪后的最小客户区尺寸（物理像素）。
    min_inner_size: (u32, u32),
    /// 居于目标工作区内的窗口左上角外框坐标（物理像素）。
    outer_position: (i32, i32),
    /// 是否需要下调最小尺寸约束。
    clamp_min_size: bool,
    /// 是否需要调整客户区尺寸。
    clamp_inner_size: bool,
}

/// 根据目标显示器可用工作区（不含任务栏/Dock）、DPI 缩放与外框开销，
/// 计算不会超出屏幕的窗口最小尺寸、初始尺寸及居中位置。
///
/// 返回 `None` 表示工作区尺寸无效（如 `0×0`），调用方应保持默认行为。
fn compute_fitted_window_bounds(
    desired_inner: (f64, f64),
    min_inner: (f64, f64),
    work_area_pos: (i32, i32),
    work_area_size: (u32, u32),
    scale_factor: f64,
    chrome_physical: (u32, u32),
) -> Option<FittedWindowBounds> {
    let (work_w, work_h) = work_area_size;
    if work_w == 0 || work_h == 0 {
        return None;
    }
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let margin_px = (WORK_AREA_MARGIN * scale).round() as u32;
    // 仅当工作区宽裕时扣除留白，避免超小屏将可用空间扣减过度
    let max_outer_w = if work_w > margin_px.saturating_mul(2) {
        work_w - margin_px
    } else {
        work_w
    };
    let max_outer_h = if work_h > margin_px.saturating_mul(2) {
        work_h - margin_px
    } else {
        work_h
    };
    let max_inner_w = max_outer_w.saturating_sub(chrome_physical.0).max(1);
    let max_inner_h = max_outer_h.saturating_sub(chrome_physical.1).max(1);

    let desired_w = (desired_inner.0 * scale).round().max(1.0) as u32;
    let desired_h = (desired_inner.1 * scale).round().max(1.0) as u32;
    let orig_min_w = (min_inner.0 * scale).round().max(1.0) as u32;
    let orig_min_h = (min_inner.1 * scale).round().max(1.0) as u32;

    let floor_w = ((MIN_CLAMPED_WIDTH * scale).round() as u32).min(max_inner_w);
    let floor_h = ((MIN_CLAMPED_HEIGHT * scale).round() as u32).min(max_inner_h);
    let min_w = orig_min_w.min(max_inner_w).max(floor_w);
    let min_h = orig_min_h.min(max_inner_h).max(floor_h);

    let inner_w = desired_w.min(max_inner_w).max(min_w);
    let inner_h = desired_h.min(max_inner_h).max(min_h);

    let final_outer_w = inner_w.saturating_add(chrome_physical.0);
    let final_outer_h = inner_h.saturating_add(chrome_physical.1);
    let offset_x = ((i64::from(work_w) - i64::from(final_outer_w)) / 2).max(0);
    let offset_y = ((i64::from(work_h) - i64::from(final_outer_h)) / 2).max(0);

    Some(FittedWindowBounds {
        inner_size: (inner_w, inner_h),
        min_inner_size: (min_w, min_h),
        outer_position: (
            work_area_pos.0.saturating_add(offset_x as i32),
            work_area_pos.1.saturating_add(offset_y as i32),
        ),
        clamp_min_size: min_w < orig_min_w || min_h < orig_min_h,
        clamp_inner_size: inner_w < desired_w || inner_h < desired_h,
    })
}

/// 估算窗口在目标 DPI 下的非客户区外框尺寸（物理像素）。
///
/// 优先使用真实 `outer_size - inner_size` 按 DPI 比例折算；若系统在窗口首次显示前尚未给出有效值
/// （如部分 Linux 桌面或异常窗口度量），非 macOS 平台回退至保守的默认标题栏与边框预留。
fn measure_window_chrome_physical(window: &tauri::WebviewWindow, target_scale: f64) -> (u32, u32) {
    let win_scale = window.scale_factor().unwrap_or(target_scale);
    let ratio = if win_scale.is_finite() && win_scale > 0.0 {
        target_scale / win_scale
    } else {
        1.0
    };
    let max_reasonable = (120.0 * target_scale).round() as u32;
    let (raw_w, raw_h) = match (window.outer_size(), window.inner_size()) {
        (Ok(outer), Ok(inner)) => (
            (f64::from(outer.width.saturating_sub(inner.width)) * ratio).round() as u32,
            (f64::from(outer.height.saturating_sub(inner.height)) * ratio).round() as u32,
        ),
        _ => (0, 0),
    };

    #[cfg(target_os = "macos")]
    {
        // macOS 使用 Overlay 一体化标题栏，outer_size == inner_size 属正常现象
        (raw_w.min(max_reasonable), raw_h.min(max_reasonable))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let chrome_w = if raw_w > 0 && raw_w <= max_reasonable {
            raw_w
        } else {
            (FALLBACK_CHROME_WIDTH * target_scale).round() as u32
        };
        let chrome_h = if raw_h > 0 && raw_h <= max_reasonable {
            raw_h
        } else {
            (FALLBACK_CHROME_HEIGHT * target_scale).round() as u32
        };
        (chrome_w, chrome_h)
    }
}

/// 将新建窗口适配到目标显示器工作区内：
/// - 优先以 `anchor`（通常为主窗口）所在显示器为目标，回退至当前显示器及主显示器；
/// - 先下调 `min_size`（防止 Win32 阻止缩至工作区内），再收缩 `inner_size`；
/// - 非 Linux 平台同步居于目标工作区，避免 Windows 级联偏移或标题栏/底边被任务栏遮挡。
fn fit_window_to_work_area(
    window: &tauri::WebviewWindow,
    anchor: Option<&tauri::WebviewWindow>,
    desired_inner: (f64, f64),
    min_inner: (f64, f64),
) {
    let Some(monitor) = anchor
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten())
    else {
        return;
    };

    let work_area = monitor.work_area();
    let scale = monitor.scale_factor();
    let chrome = measure_window_chrome_physical(window, scale);
    let Some(bounds) = compute_fitted_window_bounds(
        desired_inner,
        min_inner,
        (work_area.position.x, work_area.position.y),
        (work_area.size.width, work_area.size.height),
        scale,
        chrome,
    ) else {
        return;
    };

    if bounds.clamp_min_size {
        let min_logical = tauri::LogicalSize::new(
            f64::from(bounds.min_inner_size.0) / scale,
            f64::from(bounds.min_inner_size.1) / scale,
        );
        let _ = window.set_min_size(Some(min_logical));
    }
    if bounds.clamp_inner_size {
        let _ = window.set_size(tauri::PhysicalSize::new(
            bounds.inner_size.0,
            bounds.inner_size.1,
        ));
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window.set_position(tauri::PhysicalPosition::new(
            bounds.outer_position.0,
            bounds.outer_position.1,
        ));
    }
}

/// 独立工具窗口类型枚举，用于表驱动分派槽位清理与关闭拦截。
#[derive(Clone, Copy)]
enum ToolWindowKind {
    Storage,
    AdbTools,
    Xlog,
    ApkInspector,
    NetworkProxy,
}

/// 独立工具窗口静态配置描述符，供泛型 `open_tool_window_impl` 与主窗口联动关闭统一复用。
#[derive(Clone, Copy)]
struct ToolWindowSpec {
    kind: ToolWindowKind,
    label: &'static str,
    url: &'static str,
    title: &'static str,
    event_name: &'static str,
    init_size: (f64, f64),
    min_size: (f64, f64),
    create_err_label: &'static str,
}

/// 应用存储检查器窗口描述符。
const STORAGE_WINDOW_SPEC: ToolWindowSpec = ToolWindowSpec {
    kind: ToolWindowKind::Storage,
    label: "storage",
    url: "index.html?window=storage",
    title: "App Storage Inspector — Logcat Studio",
    event_name: "storage-open-target",
    init_size: (1160.0, 740.0),
    min_size: (820.0, 520.0),
    create_err_label: "storage inspector",
};

/// ADB 工具箱窗口描述符。
const ADB_TOOLS_WINDOW_SPEC: ToolWindowSpec = ToolWindowSpec {
    kind: ToolWindowKind::AdbTools,
    label: "adb-tools",
    url: "index.html?window=adb-tools",
    title: "ADB Tools — Logcat Studio",
    event_name: "adb-tools-open-target",
    init_size: (980.0, 680.0),
    min_size: (760.0, 500.0),
    create_err_label: "ADB Tools",
};

/// Xlog 解密窗口描述符。
const XLOG_WINDOW_SPEC: ToolWindowSpec = ToolWindowSpec {
    kind: ToolWindowKind::Xlog,
    label: "xlog",
    url: "index.html?window=xlog",
    title: "Decrypt Xlog — Logcat Studio",
    event_name: "xlog-open-target",
    init_size: (680.0, 620.0),
    min_size: (560.0, 480.0),
    create_err_label: "Xlog decrypt",
};

/// APK 检查器 / 反编译窗口描述符。
const APK_INSPECTOR_WINDOW_SPEC: ToolWindowSpec = ToolWindowSpec {
    kind: ToolWindowKind::ApkInspector,
    label: "apk-inspector",
    url: "index.html?window=apk-inspector",
    title: "APK Inspector — Logcat Studio",
    event_name: "apk-inspector-open-target",
    init_size: (1160.0, 760.0),
    min_size: (820.0, 520.0),
    create_err_label: "APK inspector",
};

/// 网络抓包窗口描述符。
const NETWORK_PROXY_WINDOW_SPEC: ToolWindowSpec = ToolWindowSpec {
    kind: ToolWindowKind::NetworkProxy,
    label: "network-proxy",
    url: "index.html?window=network-proxy",
    title: "Network Proxy — Logcat Studio",
    event_name: "proxy-open-target",
    init_size: (1220.0, 780.0),
    min_size: (880.0, 540.0),
    create_err_label: "network proxy",
};

/// 所有受托管独立工具窗口的静态标签列表（用于主窗口销毁时联动关闭）。
pub(crate) const TOOL_WINDOW_LABELS: &[&str] = &[
    STORAGE_WINDOW_SPEC.label,
    ADB_TOOLS_WINDOW_SPEC.label,
    XLOG_WINDOW_SPEC.label,
    APK_INSPECTOR_WINDOW_SPEC.label,
    NETWORK_PROXY_WINDOW_SPEC.label,
];

/// 在窗口销毁后若确认已无同名活跃窗口，则原子重置对应槽位并执行清理钩子。
async fn reset_slot_on_destroy<T, F>(
    app: &tauri::AppHandle,
    label: &str,
    slot: &session::ToolWindowSlot<T>,
    extra_fut: F,
) where
    F: std::future::Future<Output = ()>,
{
    use tauri::Manager;
    let _guard = slot.lock.lock().await;
    if app.get_webview_window(label).is_none() {
        let mut s = slot.state.lock().await;
        *s = (false, None);
        drop(s);
        extra_fut.await;
    }
}

/// 原子消费指定独立工具窗口槽位的初始启动载荷，并同步将 `ready` 置为 `true`。
async fn take_pending_tool_launch<T>(slot: &session::ToolWindowSlot<T>) -> Option<T> {
    let mut guard = slot.state.lock().await;
    guard.0 = true;
    guard.1.take()
}

/// 向已存在工具窗口投递载荷：若前端已就绪（`ready == true`）则返回 `Some(payload)` 供立即热发射；
/// 否则写入 `pending` 槽位并返回 `None`，等待前端挂载后由 `take_pending_tool_launch` 原子消费。
async fn dispatch_existing_window_launch<T>(
    slot: &session::ToolWindowSlot<T>,
    payload: T,
) -> Option<T> {
    let mut st = slot.state.lock().await;
    if st.0 {
        Some(payload)
    } else {
        st.1 = Some(payload);
        None
    }
}

/// 打开或聚焦指定独立工具窗口，并原子处理启动载荷：
/// - 窗口已存在且前端已就绪（`ready == true`）：直接发射热投递事件；
/// - 窗口已存在但前端尚未拉取冷启动载荷（`ready == false`）：仅写入 `pending` 槽位，避免重复或丢消息；
/// - 窗口不存在：写入 `pending`、创建新窗口、挂载 `Destroyed` 清理回调并启动短兜底显窗定时器。
async fn open_tool_window_impl<T, F, C>(
    app: tauri::AppHandle,
    slot: &session::ToolWindowSlot<T>,
    spec: ToolWindowSpec,
    launch: Option<T>,
    on_destroyed_extra: C,
) -> Result<(), String>
where
    T: Clone + serde::Serialize + Send + 'static,
    F: std::future::Future<Output = ()> + Send + 'static,
    C: Fn(tauri::AppHandle) -> F + Send + Sync + 'static,
{
    use tauri::{Emitter, Manager};
    let tools = app.state::<Arc<DeviceToolsState>>();
    // 串行化创建/聚焦流程，避免双击入口并发构建同名窗口报错
    let _guard = slot.lock.lock().await;
    if let Some(existing) = app.get_webview_window(spec.label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        if let Some(payload) = launch
            && let Some(payload) = dispatch_existing_window_launch(slot, payload).await
        {
            let _ = existing.emit(spec.event_name, payload);
        }
        return Ok(());
    }

    {
        let mut st = slot.state.lock().await;
        st.0 = false;
        st.1 = launch;
    }

    let saved_theme = tools.current_window_theme.read().ok().and_then(|g| *g);
    let bg_color = if saved_theme == Some(tauri::Theme::Light) {
        tauri::window::Color(0xf2, 0xf3, 0xf5, 0xff)
    } else {
        tauri::window::Color(0x2b, 0x2d, 0x30, 0xff)
    };

    let mut win_builder =
        tauri::WebviewWindowBuilder::new(&app, spec.label, tauri::WebviewUrl::App(spec.url.into()))
            .title(spec.title)
            .inner_size(spec.init_size.0, spec.init_size.1)
            .min_inner_size(spec.min_size.0, spec.min_size.1)
            .visible(false)
            .background_color(bg_color);

    if let Some(t) = saved_theme {
        win_builder = win_builder.theme(Some(t));
    }

    #[cfg(target_os = "macos")]
    {
        win_builder = win_builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }

    #[cfg(not(target_os = "linux"))]
    if let Some(data_dir) = cached_portable_data_dir() {
        win_builder = win_builder.data_directory(data_dir);
    }

    let win = match win_builder.build() {
        Ok(w) => w,
        Err(e) => {
            let mut st = slot.state.lock().await;
            *st = (false, None);
            return Err(format!(
                "Failed to create {} window: {e}",
                spec.create_err_label
            ));
        }
    };

    // 显窗前按主窗口所在显示器工作区裁剪尺寸并居中，防止 Windows 小屏/高缩放下超出屏幕或级联偏移
    let main_anchor = app.get_webview_window("main");
    fit_window_to_work_area(&win, main_anchor.as_ref(), spec.init_size, spec.min_size);

    let app_for_close = app.clone();
    let label = spec.label;
    let window_kind = spec.kind;
    win.on_window_event(move |ev| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = ev
            && matches!(window_kind, ToolWindowKind::Storage)
        {
            let storage_st = app_for_close.state::<Arc<StorageInspectorState>>();
            let dirty = storage_st
                .storage_kv_dirty
                .load(std::sync::atomic::Ordering::SeqCst);
            let quitting = app_for_close.state::<tray::TrayState>().is_quitting();
            let has_main = app_for_close.get_webview_window("main").is_some();
            if dirty && !quitting && has_main {
                api.prevent_close();
                if let Some(storage_win) =
                    app_for_close.get_webview_window(STORAGE_WINDOW_SPEC.label)
                {
                    let _ = storage_win.emit("storage-close-requested", ());
                    let _ = storage_win.unminimize();
                    let _ = storage_win.set_focus();
                }
                return;
            }
        }
        if matches!(ev, tauri::WindowEvent::Destroyed) {
            let app_c = app_for_close.clone();
            let extra_fut = on_destroyed_extra(app_for_close.clone());
            tauri::async_runtime::spawn(async move {
                match window_kind {
                    ToolWindowKind::Storage => {
                        let storage_st = app_c.state::<Arc<StorageInspectorState>>();
                        reset_slot_on_destroy(&app_c, label, &storage_st.storage_window, extra_fut)
                            .await;
                    }
                    ToolWindowKind::AdbTools => {
                        let tools_st = app_c.state::<Arc<DeviceToolsState>>();
                        reset_slot_on_destroy(&app_c, label, &tools_st.adb_tools_window, extra_fut)
                            .await;
                    }
                    ToolWindowKind::Xlog => {
                        let tools_st = app_c.state::<Arc<DeviceToolsState>>();
                        reset_slot_on_destroy(&app_c, label, &tools_st.xlog_window, extra_fut)
                            .await;
                    }
                    ToolWindowKind::ApkInspector => {
                        let apk_st = app_c.state::<Arc<ApkInspectorState>>();
                        reset_slot_on_destroy(
                            &app_c,
                            label,
                            &apk_st.apk_inspector_window,
                            extra_fut,
                        )
                        .await;
                    }
                    ToolWindowKind::NetworkProxy => {
                        let proxy_st = app_c.state::<Arc<ProxyInspectorState>>();
                        reset_slot_on_destroy(&app_c, label, &proxy_st.proxy_window, extra_fut)
                            .await;
                    }
                }
            });
        }
    });

    // 短兜底显示窗口，避免隐藏 WebView 节流导致入口卡顿数秒才出现
    let fallback_win = win.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(450)).await;
        if !fallback_win.is_visible().unwrap_or(true) {
            let _ = fallback_win.show();
        }
    });
    Ok(())
}

/// 同步独立「应用存储检查器」窗口是否存在未保存的 KV 草稿，用于拦截系统关窗按钮。
#[tauri::command]
fn set_storage_window_dirty(storage: tauri::State<'_, Arc<StorageInspectorState>>, dirty: bool) {
    storage
        .storage_kv_dirty
        .store(dirty, std::sync::atomic::Ordering::SeqCst);
}

/// 关闭独立「应用存储检查器」窗口（仅允许关闭 `storage` 标签窗口）。
#[tauri::command]
fn close_storage_window(
    window: tauri::Window,
    storage: tauri::State<'_, Arc<StorageInspectorState>>,
) -> Result<(), String> {
    if window.label() == STORAGE_WINDOW_SPEC.label {
        storage
            .storage_kv_dirty
            .store(false, std::sync::atomic::Ordering::SeqCst);
        window.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 原子消费独立「应用存储检查器」窗口创建时暂存的初始目标载荷。
#[tauri::command]
async fn take_pending_storage_launch(
    storage: tauri::State<'_, Arc<StorageInspectorState>>,
) -> Result<Option<StorageWindowLaunch>, String> {
    Ok(take_pending_tool_launch(&storage.storage_window).await)
}

/// 打开或聚焦独立的「应用存储检查器」操作系统窗口，并可选投递目标设备/文件载荷（供 IPC 命令与托盘菜单复用）。
pub(crate) async fn open_storage_window_impl(
    app: tauri::AppHandle,
    launch: Option<StorageWindowLaunch>,
) -> Result<(), String> {
    use tauri::Manager;
    let storage = app.state::<Arc<StorageInspectorState>>();
    open_tool_window_impl(
        app.clone(),
        &storage.storage_window,
        STORAGE_WINDOW_SPEC,
        launch,
        |app_c| async move {
            // 在 `reset_slot_on_destroy` 确认无同名重开窗口后，再复位脏标记与清理临时快照
            let storage_st = app_c.state::<Arc<StorageInspectorState>>();
            storage_st
                .storage_kv_dirty
                .store(false, std::sync::atomic::Ordering::SeqCst);
            let st = app_c.state::<AppState>();
            cleanup_storage_snapshots_async(&st).await;
        },
    )
    .await
}

/// 打开或聚焦独立的「应用存储检查器」操作系统窗口，并可选投递目标设备/文件载荷。
#[tauri::command]
async fn open_storage_window(
    app: tauri::AppHandle,
    launch: Option<StorageWindowLaunch>,
) -> Result<(), String> {
    open_storage_window_impl(app, launch).await
}

/// 关闭独立「ADB 工具箱」窗口（仅允许关闭 `adb-tools` 标签窗口）。
#[tauri::command]
fn close_adb_tools_window(window: tauri::Window) -> Result<(), String> {
    if window.label() == ADB_TOOLS_WINDOW_SPEC.label {
        window.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 原子消费独立「ADB 工具箱」窗口创建时暂存的初始目标载荷。
#[tauri::command]
async fn take_pending_adb_tools_launch(
    tools: tauri::State<'_, Arc<DeviceToolsState>>,
) -> Result<Option<AdbToolsWindowLaunch>, String> {
    Ok(take_pending_tool_launch(&tools.adb_tools_window).await)
}

/// 打开或聚焦独立的「ADB 工具箱」操作系统窗口，并可选投递目标设备/APK/分区载荷（供 IPC 命令与托盘菜单复用）。
pub(crate) async fn open_adb_tools_window_impl(
    app: tauri::AppHandle,
    launch: Option<AdbToolsWindowLaunch>,
) -> Result<(), String> {
    use tauri::Manager;
    let tools = app.state::<Arc<DeviceToolsState>>();
    open_tool_window_impl(
        app.clone(),
        &tools.adb_tools_window,
        ADB_TOOLS_WINDOW_SPEC,
        launch,
        |_| async {},
    )
    .await
}

/// 打开或聚焦独立的「ADB 工具箱」操作系统窗口，并可选投递目标设备/APK/分区载荷。
#[tauri::command]
async fn open_adb_tools_window(
    app: tauri::AppHandle,
    launch: Option<AdbToolsWindowLaunch>,
) -> Result<(), String> {
    open_adb_tools_window_impl(app, launch).await
}

/// 将指定应用包名投递至主窗口并聚焦，在当前活跃窗格中应用 `package:` 筛选。
#[tauri::command]
fn filter_package_in_main(app: tauri::AppHandle, package_name: String) -> Result<(), String> {
    use tauri::{Emitter, Manager};
    let clean = package_name.trim();
    if !session::is_valid_package_name(clean) {
        return Err(format!("Invalid package name: {clean}"));
    }
    if let Some(main_win) = app.get_webview_window("main") {
        app.state::<tray::TrayState>().mark_main_window_revealed();
        let _ = main_win.emit("adb-tools-filter-package", clean.to_string());
        let _ = main_win.unminimize();
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
    Ok(())
}

/// 关闭独立「Xlog 解密」窗口（仅允许关闭 `xlog` 标签窗口）。
#[tauri::command]
fn close_xlog_window(window: tauri::Window) -> Result<(), String> {
    if window.label() == XLOG_WINDOW_SPEC.label {
        window.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 原子消费独立「Xlog 解密」窗口创建时暂存的初始目标载荷。
#[tauri::command]
async fn take_pending_xlog_launch(
    tools: tauri::State<'_, Arc<DeviceToolsState>>,
) -> Result<Option<XlogWindowLaunch>, String> {
    Ok(take_pending_tool_launch(&tools.xlog_window).await)
}

/// 打开或聚焦独立的「Xlog 解密」操作系统窗口，并可选投递目标 `.xlog` 文件或目录路径（供 IPC 命令与托盘菜单复用）。
pub(crate) async fn open_xlog_window_impl(
    app: tauri::AppHandle,
    launch: Option<XlogWindowLaunch>,
) -> Result<(), String> {
    use tauri::Manager;
    let tools = app.state::<Arc<DeviceToolsState>>();
    open_tool_window_impl(
        app.clone(),
        &tools.xlog_window,
        XLOG_WINDOW_SPEC,
        launch,
        |app_c| async move {
            app_c.state::<xlog::XlogJobRegistry>().cancel_all();
        },
    )
    .await
}

/// 打开或聚焦独立的「Xlog 解密」操作系统窗口，并可选投递目标路径。
#[tauri::command]
async fn open_xlog_window(
    app: tauri::AppHandle,
    launch: Option<XlogWindowLaunch>,
) -> Result<(), String> {
    open_xlog_window_impl(app, launch).await
}

/// 关闭独立「APK 检查器」窗口（仅允许关闭 `apk-inspector` 标签窗口）。
#[tauri::command]
fn close_apk_inspector_window(window: tauri::Window) -> Result<(), String> {
    if window.label() == APK_INSPECTOR_WINDOW_SPEC.label {
        window.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 原子消费独立「APK 检查器」窗口创建时暂存的初始目标载荷。
#[tauri::command]
async fn take_pending_apk_inspector_launch(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
) -> Result<Option<ApkInspectorWindowLaunch>, String> {
    Ok(take_pending_tool_launch(&apk_state.apk_inspector_window).await)
}

/// 打开或聚焦独立的「APK 检查器 / 反编译」操作系统窗口，并可选投递目标设备/包名/类名载荷（供 IPC 命令与托盘菜单复用）。
pub(crate) async fn open_apk_inspector_window_impl(
    app: tauri::AppHandle,
    launch: Option<ApkInspectorWindowLaunch>,
) -> Result<(), String> {
    use tauri::Manager;
    let apk_state = app.state::<Arc<ApkInspectorState>>();
    open_tool_window_impl(
        app.clone(),
        &apk_state.apk_inspector_window,
        APK_INSPECTOR_WINDOW_SPEC,
        launch,
        |app_c| async move {
            let apk_st = app_c.state::<Arc<ApkInspectorState>>();
            cleanup_apk_inspector_async(&apk_st).await;
        },
    )
    .await
}

/// 关闭独立「网络抓包」窗口。
#[tauri::command]
async fn close_network_proxy_window(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if let Some(win) = app.get_webview_window(NETWORK_PROXY_WINDOW_SPEC.label) {
        let _ = win.close();
    }
    Ok(())
}

/// 原子消费独立「网络抓包」窗口挂载时的初始启动目标。
#[tauri::command]
async fn take_pending_proxy_launch(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
) -> Result<Option<ProxyWindowLaunch>, String> {
    Ok(take_pending_tool_launch(&proxy_state.proxy_window).await)
}

/// 打开或聚焦独立的「网络抓包」操作系统窗口，并可选投递目标设备/包名载荷（供 IPC 命令与托盘菜单复用）。
pub(crate) async fn open_network_proxy_window_impl(
    app: tauri::AppHandle,
    launch: Option<ProxyWindowLaunch>,
) -> Result<(), String> {
    use tauri::Manager;
    let proxy_state = app.state::<Arc<ProxyInspectorState>>();
    open_tool_window_impl(
        app.clone(),
        &proxy_state.proxy_window,
        NETWORK_PROXY_WINDOW_SPEC,
        launch,
        |app_c| async move {
            let p_st = app_c.state::<Arc<ProxyInspectorState>>();
            let adb_st = app_c.state::<Arc<AdbService>>();
            cleanup_proxy_async(&p_st, &adb_st).await;
        },
    )
    .await
}

/// 打开或聚焦独立的「网络抓包」操作系统窗口。
#[tauri::command]
async fn open_network_proxy_window(
    app: tauri::AppHandle,
    launch: Option<ProxyWindowLaunch>,
) -> Result<(), String> {
    open_network_proxy_window_impl(app, launch).await
}

/// 打开或聚焦独立的「APK 检查器 / 反编译」操作系统窗口，并可选投递目标设备/包名/类名载荷。
#[tauri::command]
async fn open_apk_inspector_window(
    app: tauri::AppHandle,
    launch: Option<ApkInspectorWindowLaunch>,
) -> Result<(), String> {
    open_apk_inspector_window_impl(app, launch).await
}

/// 将已解密日志文件路径投递给主窗口并聚焦，在主窗口打开为离线标签页。
#[tauri::command]
async fn open_log_file_in_main(app: tauri::AppHandle, file_path: String) -> Result<(), String> {
    use tauri::{Emitter, Manager};
    let clean = file_path.trim().to_string();
    if clean.is_empty() || clean.starts_with('-') {
        return Err("Invalid log file path".to_string());
    }
    let check_path = clean.clone();
    let exists = tokio::task::spawn_blocking(move || std::path::Path::new(&check_path).is_file())
        .await
        .map_err(|e| format!("Failed to check log file: {e}"))?;
    if !exists {
        return Err("Decoded log file does not exist".to_string());
    }
    if let Some(main_win) = app.get_webview_window("main") {
        app.state::<tray::TrayState>().mark_main_window_revealed();
        let _ = main_win.emit("xlog-open-decoded-file", clean);
        let _ = main_win.unminimize();
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
    Ok(())
}

/// 唤起主窗口并通知前端打开全局设置弹窗（供 macOS 菜单栏 / Windows 系统托盘右键菜单调用）。
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(crate) fn open_settings_in_main(app: &tauri::AppHandle) {
    use tauri::{Emitter, Manager};
    tray::show_main_window_and_focus(app);
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.emit("tray-open-settings", ());
    }
}

/// 首帧渲染完成后显式展示窗口（仅主窗口触发 `mark_main_window_revealed`，避免副窗口先行显窗影响主窗口兜底）。
/// macOS / Windows 小屏启动卡展示期间跳过对 `main` 的强显与抢焦，由 `dismiss_startup_splash` 统一切换。
#[tauri::command]
fn show_main_window(
    window: tauri::Window,
    tray_state: tauri::State<'_, tray::TrayState>,
    splash_state: tauri::State<'_, splash::StartupSplashState>,
) -> Result<(), String> {
    if window.label() == "main" {
        if splash_state.is_active() {
            return Ok(());
        }
        tray_state.mark_main_window_revealed();
    }
    window.show().map_err(|e| e.to_string())?;
    let _ = window.set_focus();
    Ok(())
}

/// 接收前端上报的运行时错误信息并输出到标准错误流，便于本地调试定位。
/// 参数 `message` 为前端传入的错误详情文本。
#[tauri::command]
fn report_frontend_error(message: String) {
    // 仅输出标准错误流；前端自身已写入 clientErrors 有界缓冲，避免导出诊断包时出现双条重复
    eprintln!("[FRONTEND_ERROR] {message}");
}

/// 初始化并启动 Tauri 应用运行时。
/// 负责挂载系统插件、注册全局会话状态 `AppState`、配置 macOS 原生菜单、启动设备连接监听，并暴露所有 Tauri IPC 命令。
pub fn run() {
    #[cfg(target_os = "linux")]
    init_linux_portable_xdg_dirs();

    let adb_service = Arc::new(AdbService::new());
    let log_stream_service = Arc::new(LogStreamService::new());
    let device_tools_state = Arc::new(DeviceToolsState::new());
    let storage_inspector_state = Arc::new(StorageInspectorState::new());
    let apk_inspector_state = Arc::new(ApkInspectorState::new());
    let app_state = AppState::from_services(
        Arc::clone(&adb_service),
        Arc::clone(&log_stream_service),
        Arc::clone(&device_tools_state),
        Arc::clone(&storage_inspector_state),
    );

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(adb_service)
        .manage(log_stream_service)
        .manage(device_tools_state)
        .manage(storage_inspector_state)
        .manage(apk_inspector_state)
        .manage(app_state)
        .manage(xlog::XlogJobRegistry::default())
        .manage(tray::TrayState::default())
        .manage(splash::StartupSplashState::default())
        .setup(|app| {
            // 在主窗口创建前读取并应用托盘/Dock 激活策略，避免开启「隐藏 Dock」时冷启动闪现 Dock 图标
            let initial_tray = tray::load_persisted_tray_config(app.handle());
            if let Err(e) = tray::apply_tray_mode(app.handle(), initial_tray, false) {
                eprintln!("[TRAY_INIT_WARN] {e}");
            }

            // 在主窗口创建前注入 Tauri resource_dir，避免前端首帧 IPC（如 set_adb_path）早于 resource_dir 就绪
            {
                use tauri::Manager;
                let adb = app.state::<Arc<AdbService>>();
                if let Ok(res_dir) = app.path().resource_dir()
                    && let Ok(mut guard) = adb.resource_dir.try_write()
                {
                    *guard = Some(res_dir);
                }
                let data_dir =
                    cached_portable_data_dir().or_else(|| app.path().app_data_dir().ok());
                let ca_base = data_dir
                    .clone()
                    .unwrap_or_else(|| {
                        std::env::temp_dir()
                            .join(format!("logcat-studio-proxy-ca-{}", std::process::id()))
                    })
                    .join("proxy-ca");
                // Map Local 黑名单覆盖 proxy-ca 及应用数据/配置目录（含 xlog-profiles.vault.*）
                let mut blocked_dirs = vec![ca_base.clone()];
                for dir in [data_dir, app.path().app_config_dir().ok()]
                    .into_iter()
                    .flatten()
                {
                    if !blocked_dirs.contains(&dir) {
                        blocked_dirs.push(dir);
                    }
                }
                app.manage(Arc::new(ProxyInspectorState::new(ca_base, blocked_dirs)));
            }

            // 显式创建主窗口，以便在绿色便携模式下于 WebView 初始化前注入同级 `data/` 数据目录，
            // 预设与默认暗色主题一致的背景色以降低 Windows WebView2 冷启动白闪，
            // 且仅在 macOS 上启用 Overlay 一体化标题栏（避免 Windows 出现顶栏行为差异）。
            #[cfg_attr(target_os = "linux", allow(unused_mut))]
            let mut win_builder = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("Logcat Studio")
            .inner_size(MAIN_WINDOW_INIT_SIZE.0, MAIN_WINDOW_INIT_SIZE.1)
            .min_inner_size(MAIN_WINDOW_MIN_SIZE.0, MAIN_WINDOW_MIN_SIZE.1)
            .visible(false)
            .background_color(tauri::window::Color(0x2b, 0x2d, 0x30, 0xff));

            #[cfg(target_os = "macos")]
            {
                win_builder = win_builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true);
            }

            #[cfg(not(target_os = "linux"))]
            if let Some(data_dir) = cached_portable_data_dir() {
                win_builder = win_builder.data_directory(data_dir);
            }

            let main_window = win_builder.build()?;
            // 显窗及挂载启动卡前按主显示器可用工作区裁剪尺寸并居中，规避 Windows 小屏/高缩放超出屏幕
            fit_window_to_work_area(
                &main_window,
                None,
                MAIN_WINDOW_INIT_SIZE,
                MAIN_WINDOW_MIN_SIZE,
            );

            // 主窗口关闭请求按托盘模式决定隐藏驻留或真正退出；真正销毁时联动关闭全部五个独立工具窗口（storage / adb-tools / xlog / apk-inspector / network-proxy）
            {
                use tauri::Manager;
                let app_handle_for_close = app.handle().clone();
                main_window.on_window_event(move |ev| match ev {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        let tray_state = app_handle_for_close.state::<tray::TrayState>();
                        if tray_state.should_hide_on_close() {
                            tray_state.mark_main_window_revealed();
                            api.prevent_close();
                            if let Some(w) = app_handle_for_close.get_webview_window("main") {
                                let _ = w.hide();
                            }
                        }
                    }
                    tauri::WindowEvent::Destroyed => {
                        splash::cleanup_splash_on_destroy(&app_handle_for_close);
                        app_handle_for_close
                            .state::<Arc<StorageInspectorState>>()
                            .storage_kv_dirty
                            .store(false, std::sync::atomic::Ordering::SeqCst);
                        for &label in TOOL_WINDOW_LABELS {
                            if let Some(sub_win) = app_handle_for_close.get_webview_window(label) {
                                let _ = sub_win.close();
                            }
                        }
                    }
                    _ => {}
                });
            }

            // macOS / Windows：先弹出 IDEA 风格小屏启动卡，待前端首帧合成完成后由 `dismiss_startup_splash` 切大屏主窗口（4000ms 兜底防永久遮挡）。
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            {
                use tauri::Manager;
                let splash_state = app.state::<splash::StartupSplashState>();
                splash::attach_main_window_splash(&main_window, &splash_state);
                app.state::<tray::TrayState>().mark_main_window_revealed();
                if splash_state.is_active() {
                    let app_for_splash = app.handle().clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(4000)).await;
                        splash::dismiss_main_window_splash(app_for_splash, true).await;
                    });
                } else {
                    // 小屏启动卡异常创建失败时立即回退展示主窗口，避免用户干等兜底定时器
                    let _ = main_window.show();
                    let _ = main_window.set_focus();
                }
            }

            // Linux：规避 Wayland 下无边框窗口自居中限制，继续走主窗口内 HTML `#app-splash` + 1800ms 兜底显窗策略
            #[cfg(target_os = "linux")]
            {
                let fallback_win = main_window.clone();
                let app_for_fallback = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    use tauri::Manager;
                    tokio::time::sleep(std::time::Duration::from_millis(1800)).await;
                    let tray_state = app_for_fallback.state::<tray::TrayState>();
                    if !tray_state.is_main_window_revealed()
                        && !fallback_win.is_visible().unwrap_or(true)
                    {
                        tray_state.mark_main_window_revealed();
                        let _ = fallback_win.show();
                    }
                });
            }

            // macOS 需要显式注册包含 Edit/Window 的原生菜单，否则复制/粘贴等系统快捷键无法正常工作
            #[cfg(target_os = "macos")]
            {
                let app_menu = SubmenuBuilder::new(app, "Logcat Studio")
                    .about(None)
                    .separator()
                    .services()
                    .separator()
                    .hide()
                    .hide_others()
                    .show_all()
                    .separator()
                    .quit()
                    .build()?;

                let edit_menu = SubmenuBuilder::new(app, "Edit")
                    .undo()
                    .redo()
                    .separator()
                    .cut()
                    .copy()
                    .paste()
                    .select_all()
                    .build()?;

                // 注意：刻意不注册 `.close_window()`，避免 macOS 原生菜单在进入 WebView 前劫持 Cmd+W，
                // 让 Cmd+W 透传给前端 `useGlobalShortcuts`（仅关闭当前分屏/标签页，不关闭主窗口）。
                let window_menu = SubmenuBuilder::new(app, "Window")
                    .minimize()
                    .maximize()
                    .build()?;

                let menu = MenuBuilder::new(app)
                    .items(&[&app_menu, &edit_menu, &window_menu])
                    .build()?;
                app.set_menu(menu)?;
            }

            // 启动后台设备轮询任务，及时向前端推送设备插拔与状态变更
            let shutdown_rx = {
                use tauri::Manager;
                app.state::<Arc<LogStreamService>>().shutdown_tx.subscribe()
            };
            start_device_watcher(app.handle().clone(), shutdown_rx);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            report_frontend_error,
            set_window_theme,
            open_external_url,
            open_log_url,
            tray::set_app_tray_mode,
            show_main_window,
            splash::dismiss_startup_splash,
            open_storage_window,
            close_storage_window,
            set_storage_window_dirty,
            take_pending_storage_launch,
            open_adb_tools_window,
            close_adb_tools_window,
            take_pending_adb_tools_launch,
            filter_package_in_main,
            open_xlog_window,
            close_xlog_window,
            take_pending_xlog_launch,
            open_apk_inspector_window,
            close_apk_inspector_window,
            take_pending_apk_inspector_launch,
            detect_jadx,
            set_jadx_path,
            apk_get_mapping_status,
            apk_open_local,
            apk_pull_from_device,
            apk_close_session,
            apk_search_classes,
            apk_search_workspace,
            apk_get_class_detail,
            apk_diagnose_symbol,
            apk_decompile_class,
            apk_open_in_jadx_gui,
            apk_save_apk,
            apk_start_full_export,
            apk_cancel_full_export,
            apk_get_full_export_status,
            apk_start_workspace_decompile,
            apk_cancel_workspace_decompile,
            apk_get_workspace_decompile_status,
            apk_analyze_package,
            apk_preview_archive_entry,
            apk_inspect_arsc_entries,
            apk_inspect_native_origin,
            apk_compare_with_file,
            open_network_proxy_window,
            close_network_proxy_window,
            take_pending_proxy_launch,
            proxy_get_status,
            proxy_start,
            proxy_stop,
            proxy_update_policy,
            proxy_update_debug_config,
            proxy_list_breakpoints,
            proxy_resolve_breakpoint,
            proxy_replay_request,
            proxy_list_flows,
            proxy_get_flow_detail,
            proxy_clear_flows,
            proxy_export_har,
            proxy_export_flow_body,
            proxy_export_ca,
            proxy_check_device_ca,
            proxy_install_device_ca,
            proxy_reset_ca,
            proxy_check_app_trust,
            proxy_jump_to_logcat,
            open_log_file_in_main,
            storage_list_app_files,
            storage_open_sqlite,
            storage_query_sqlite_table,
            storage_exec_sqlite_sql,
            storage_export_file,
            storage_read_kv_file,
            storage_write_kv_file,
            set_adb_path,
            detect_scrcpy,
            launch_scrcpy,
            list_connected_devices,
            get_host_capabilities,
            get_ios_backend_status,
            pair_ios_device,
            set_ios_ddi_dir,
            set_ios_enabled,
            list_mdns_devices,
            switch_usb_to_wifi,
            get_foreground_package,
            wifi_adb_connect,
            wifi_adb_pair,
            start_device_stream,
            restart_device_stream,
            clear_stream_buffer,
            dispose_panes,
            set_package_aliases,
            set_max_buffer_mb,
            get_installed_packages,
            sync_pane_query,
            get_pane_slice,
            get_pane_crashes,
            resolve_chunked_json,
            resolve_entry_indices,
            get_latest_entry_id,
            find_in_pane,
            find_index_by_timestamp,
            load_mapping_file,
            retrace_text,
            detect_project_packages,
            get_autocomplete_suggestions,
            export_pane_logs,
            import_logcat_file,
            remove_offline_device,
            write_export_text_file,
            write_text_file,
            read_text_file,
            open_in_external_editor,
            process_debug_action,
            adb_list_packages,
            adb_get_app_labels,
            adb_get_package_info,
            adb_get_package_timestamps,
            adb_detect_host_proxy,
            adb_install_apk,
            adb_uninstall_package,
            adb_pull_apk,
            adb_open_app_settings,
            adb_get_device_overview,
            adb_set_dev_toggle,
            adb_get_top_activity,
            adb_quick_action,
            adb_start_bugreport,
            adb_cancel_bugreport,
            adb_get_active_bugreports,
            adb_fs_list,
            adb_fs_read_preview,
            adb_fs_pull,
            adb_fs_push,
            adb_fs_mkdir,
            adb_fs_rename,
            adb_fs_delete,
            adb_pull_device_clipboard,
            adb_push_device_clipboard,
            take_device_screenshot,
            save_base64_png,
            copy_base64_png_to_clipboard,
            copy_text_to_clipboard,
            start_screen_record,
            finish_screen_record,
            stop_screen_record,
            xlog::scan_xlog_target,
            xlog::decode_xlog_files,
            xlog::cancel_xlog_decode,
            xlog_vault::xlog_list_profiles,
            xlog_vault::xlog_save_profile,
            xlog_vault::xlog_delete_profile,
            xlog_vault::xlog_migrate_legacy_profiles,
            reveal_in_file_manager,
            collect_diagnostics_info,
            update::fetch_latest_release_tag,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // 真正退出请求到达时标记退出态，放行后续 CloseRequested 事件
            if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
                use tauri::Manager;
                app_handle.state::<tray::TrayState>().mark_quitting();
            }
            // macOS 点击 Dock/重新激活应用时若所有窗口已隐藏，自动恢复主窗口
            #[cfg(target_os = "macos")]
            if matches!(
                event,
                tauri::RunEvent::Reopen {
                    has_visible_windows: false,
                    ..
                }
            ) {
                tray::show_main_window_and_focus(app_handle);
            }
            // 应用退出时有界等待并清理所有实时日志流与录屏子进程，防止 Windows 平台残留孤儿 adb.exe
            if matches!(event, tauri::RunEvent::Exit) {
                use tauri::Manager;
                app_handle.state::<xlog::XlogJobRegistry>().cancel_all();
                let state = app_handle.state::<AppState>();
                // 注意：`tokio::time::timeout` 在构造时即需要处于 Tokio 运行时上下文，
                // 必须放进 `block_on` 的 async 块内创建，否则在主线程调用会 panic（panic=abort 导致“意外退出”）
                tauri::async_runtime::block_on(async {
                    let _ = state.log_streams.shutdown_tx.send(true);
                    let deadline =
                        tokio::time::Instant::now() + std::time::Duration::from_millis(450);
                    let drained: Vec<_> = tokio::time::timeout_at(deadline, async {
                        let mut streams = state.log_streams.streams.lock().await;
                        streams.drain().map(|(_, s)| s).collect::<Vec<_>>()
                    })
                    .await
                    .unwrap_or_default();
                    let mut handles = Vec::new();
                    let mut pending_stores = Vec::new();
                    // 先对全部流做非阻塞 try_lock，避免单条卡住的流饿死后续流的 cancel_tx 与 abort
                    for store_arc in drained {
                        if let Ok(mut guard) = store_arc.try_lock() {
                            if let Some(tx) = guard.cancel_tx.take() {
                                let _ = tx.send(true);
                            }
                            if let Some(h) = guard.reader_handle.take() {
                                handles.push(h);
                            }
                            if let Some(h) = guard.tracker_handle.take() {
                                handles.push(h);
                            }
                        } else {
                            pending_stores.push(store_arc);
                        }
                    }
                    let _ = tokio::time::timeout_at(deadline, async {
                        for store_arc in pending_stores {
                            let mut guard = store_arc.lock().await;
                            if let Some(tx) = guard.cancel_tx.take() {
                                let _ = tx.send(true);
                            }
                            if let Some(h) = guard.reader_handle.take() {
                                handles.push(h);
                            }
                            if let Some(h) = guard.tracker_handle.take() {
                                handles.push(h);
                            }
                        }
                    })
                    .await;
                    let mut aborted = Vec::new();
                    for mut h in handles {
                        let remaining =
                            deadline.saturating_duration_since(tokio::time::Instant::now());
                        if remaining.is_zero()
                            || tokio::time::timeout(remaining, &mut h).await.is_err()
                        {
                            // 超时后显式终止仍在运行的 reader/tracker 任务，减少 Windows 退出残留孤儿 adb.exe 概率
                            h.abort();
                            aborted.push(h);
                        }
                    }
                    // 对已 abort 的任务给予极短收尾窗口（总计 50ms），让 kill_on_drop 尽量在进程退出前完成
                    if !aborted.is_empty() {
                        let abort_deadline =
                            tokio::time::Instant::now() + std::time::Duration::from_millis(50);
                        for mut h in aborted {
                            let rem = abort_deadline
                                .saturating_duration_since(tokio::time::Instant::now());
                            if rem.is_zero() {
                                break;
                            }
                            let _ = tokio::time::timeout(rem, &mut h).await;
                        }
                    }
                    let apk_state = app_handle.state::<Arc<ApkInspectorState>>();
                    let proxy_state = app_handle.state::<Arc<ProxyInspectorState>>();
                    let adb_state = app_handle.state::<Arc<AdbService>>();
                    let _ = tokio::time::timeout(std::time::Duration::from_millis(1200), async {
                        tokio::join!(
                            cleanup_screen_records_async(&state),
                            cleanup_scrcpy_sessions_async(&state),
                            cleanup_storage_snapshots_async(&state),
                            cleanup_bugreport_jobs_async(&state),
                            cleanup_apk_inspector_async(&apk_state),
                            cleanup_proxy_async(&proxy_state, &adb_state),
                        );
                    })
                    .await;
                });
                cleanup_explorer_temp_dir_on_exit();
                cleanup_storage_temp_dir_on_exit();
                cleanup_bugreport_temp_dir_on_exit();
                cleanup_apk_inspector_temp_dir_on_exit();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试 `resolve_portable_data_dir` 在无标记、有标记文件及存在 `data/` 目录三种情况下的行为。
    #[test]
    fn test_resolve_portable_data_dir() {
        let tmp =
            std::env::temp_dir().join(format!("logcat_studio_portable_dir_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        assert_eq!(resolve_portable_data_dir(&tmp), None);

        let flag = tmp.join("portable.flag");
        std::fs::write(&flag, b"").unwrap();
        assert_eq!(resolve_portable_data_dir(&tmp), Some(tmp.join("data")));

        std::fs::remove_file(&flag).unwrap();
        let data_dir = tmp.join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        assert_eq!(resolve_portable_data_dir(&tmp), Some(data_dir));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 测试外部链接白名单校验（仅放行官方 GitHub 仓库、官方网站及对应子路径，拒绝其他域名或控制字符/参数注入）。
    #[test]
    fn test_is_allowed_external_url() {
        assert!(is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio"
        ));
        assert!(is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio/releases/tag/v0.7.0"
        ));
        assert!(is_allowed_external_url("https://logcat.pc.ci"));
        assert!(is_allowed_external_url("https://logcat.pc.ci/#download"));
        assert!(!is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio-evil"
        ));
        assert!(!is_allowed_external_url("https://logcat.pc.ci.evil.com"));
        assert!(!is_allowed_external_url("https://logcat.pc.ci@evil.com"));
        assert!(!is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio/../../other"
        ));
        assert!(!is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio\\foo"
        ));
        assert!(!is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio/@evil"
        ));
        assert!(!is_allowed_external_url("http://logcat.pc.ci"));
        assert!(!is_allowed_external_url("https://example.com"));
        assert!(!is_allowed_external_url("file:///etc/passwd"));
        assert!(!is_allowed_external_url("--help"));
        assert!(!is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio\nfoo"
        ));
    }

    /// 测试日志内 `http` / `https` 链接安全校验（支持 fragment/端口/IPv6/path 中 `@`，拒绝危险协议/userinfo 钓鱼/控制字符）。
    #[test]
    fn test_is_allowed_http_url() {
        assert!(is_allowed_http_url(
            "https://images.tuyaeu.com/smart/icon/bay17289578568037AkA/6038022cf613f34bda3a388ff90c8b8b.png"
        ));
        assert!(is_allowed_http_url("http://localhost:8080/api/v1?a=1#top"));
        assert!(is_allowed_http_url("http://[::1]:3000/health"));
        assert!(is_allowed_http_url(
            "https://cdn.jsdelivr.net/npm/@scope/pkg@1.0.0/index.js"
        ));
        assert!(is_allowed_http_url("HTTPS://EXAMPLE.COM/path"));
        assert!(!is_allowed_http_url(""));
        assert!(!is_allowed_http_url("https://"));
        assert!(!is_allowed_http_url("https:///path"));
        assert!(!is_allowed_http_url("https://trusted.com@evil.com/path"));
        assert!(!is_allowed_http_url("https://example.com:99999/"));
        assert!(!is_allowed_http_url("https://example.com:0/"));
        assert!(!is_allowed_http_url("https://example.com:abc/"));
        assert!(!is_allowed_http_url("https://[::1/bad"));
        assert!(!is_allowed_http_url("file:///etc/passwd"));
        assert!(!is_allowed_http_url("javascript:alert(1)"));
        assert!(!is_allowed_http_url("data:text/html,hi"));
        assert!(!is_allowed_http_url("--help"));
        assert!(!is_allowed_http_url("https://example.com\\bad"));
        assert!(!is_allowed_http_url("https://example.com/a b"));
        assert!(!is_allowed_http_url("https://example.com/\nfoo"));
        // 多字节 UTF-8 前缀边界不得 panic（例如总字节数 >= 8 但第 7/8 字节落在字符内部）
        assert!(!is_allowed_http_url("你好世界"));
        assert!(is_allowed_http_url("https://example.com/路径?k=值"));
        let too_long = format!("https://example.com/{}", "a".repeat(4096));
        assert!(!is_allowed_http_url(&too_long));
    }

    /// 测试独立工具窗口单飞槽位状态机：冷启动暂存、未就绪期覆盖、原子消费翻转为就绪态、以及就绪后走热发射分支。
    #[tokio::test]
    async fn test_tool_window_slot_single_flight_and_hot_launch_race() {
        let slot: session::ToolWindowSlot<String> = session::ToolWindowSlot::default();

        // 1. 窗口创建中（ready == false）：写入首个冷启动载荷
        {
            let mut st = slot.state.lock().await;
            st.0 = false;
            st.1 = Some("first-target".to_string());
        }

        // 2. 前端尚未调用 takePending 前又点击了新入口：应覆盖 pending 而非提前热发射丢失消息
        let hot_before_ready =
            dispatch_existing_window_launch(&slot, "second-target".to_string()).await;
        assert_eq!(hot_before_ready, None);

        // 3. 前端首次挂载消费：原子取回最新载荷并翻转 ready = true；第二次（StrictMode 重调）返回 None
        assert_eq!(
            take_pending_tool_launch(&slot).await,
            Some("second-target".to_string())
        );
        assert_eq!(take_pending_tool_launch(&slot).await, None);

        // 4. 前端已就绪后再次投递：直接返回 Some 走热事件发射，不再残留 pending
        let hot_after_ready =
            dispatch_existing_window_launch(&slot, "third-target".to_string()).await;
        assert_eq!(hot_after_ready, Some("third-target".to_string()));
        assert_eq!(slot.state.lock().await.1, None);
    }

    /// 测试窗口工作区适配：常规大屏保持原尺寸、Windows 小屏/高缩放裁剪高度不超任务栏、
    /// 超小屏同步收缩 min_size、副屏负坐标居中及无效工作区直接返回 None。
    #[test]
    fn test_compute_fitted_window_bounds() {
        // 无效工作区
        assert_eq!(
            compute_fitted_window_bounds(
                (1360.0, 860.0),
                (900.0, 560.0),
                (0, 0),
                (0, 0),
                1.0,
                (0, 0)
            ),
            None
        );

        // 1920x1080 @ 100%（工作区 1920x1040）：主窗口无需裁剪，仅居中
        let fhd = compute_fitted_window_bounds(
            (1360.0, 860.0),
            (900.0, 560.0),
            (0, 0),
            (1920, 1040),
            1.0,
            (16, 39),
        )
        .unwrap();
        assert!(!fhd.clamp_min_size);
        assert!(!fhd.clamp_inner_size);
        assert_eq!(fhd.inner_size, (1360, 860));
        assert_eq!(fhd.outer_position, (272, 70));

        // 1920x1080 @ 125%（工作区 1920x1020，任务栏 60px）：高度必须收缩避免底部被任务栏遮挡
        let scaled = compute_fitted_window_bounds(
            (1360.0, 860.0),
            (900.0, 560.0),
            (0, 0),
            (1920, 1020),
            1.25,
            (20, 49),
        )
        .unwrap();
        assert!(!scaled.clamp_min_size);
        assert!(scaled.clamp_inner_size);
        assert_eq!(scaled.inner_size, (1700, 951));
        assert!(scaled.outer_position.1 >= 0);
        assert!(scaled.outer_position.1 + scaled.inner_size.1 as i32 + 49 <= 1020);

        // 1366x768 @ 100%（工作区 1366x728）：宽高均须裁剪并留出安全边距
        let laptop = compute_fitted_window_bounds(
            (1360.0, 860.0),
            (900.0, 560.0),
            (0, 0),
            (1366, 728),
            1.0,
            (16, 39),
        )
        .unwrap();
        assert!(laptop.clamp_inner_size);
        assert_eq!(laptop.inner_size, (1334, 673));
        assert_eq!(laptop.outer_position, (8, 8));

        // 1280x720 @ 150%（副屏负坐标，工作区 1280x648）：min_size 与 inner_size 同步收缩
        let tiny = compute_fitted_window_bounds(
            (1360.0, 860.0),
            (900.0, 560.0),
            (-1280, 0),
            (1280, 648),
            1.5,
            (24, 59),
        )
        .unwrap();
        assert!(tiny.clamp_min_size);
        assert!(tiny.clamp_inner_size);
        assert_eq!(tiny.min_inner_size, (1232, 565));
        assert_eq!(tiny.inner_size, (1232, 565));
        assert_eq!(tiny.outer_position, (-1268, 12));
    }
}
