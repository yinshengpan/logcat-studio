//! macOS 顶部菜单栏与 Windows 系统托盘具体实现（图标、右键菜单、显隐与激活策略切换）。

use super::*;

const MAIN_TRAY_ID: &str = "logcat-studio-main-tray";
const MENU_TOGGLE_MAIN: &str = "tray-toggle-main";
const MENU_OPEN_ADB_TOOLS: &str = "tray-open-adb-tools";
const MENU_OPEN_STORAGE: &str = "tray-open-storage";
const MENU_OPEN_XLOG: &str = "tray-open-xlog";
const MENU_OPEN_APK_INSPECTOR: &str = "tray-open-apk-inspector";
const MENU_OPEN_NETWORK_PROXY: &str = "tray-open-network-proxy";
const MENU_OPEN_SETTINGS: &str = "tray-open-settings";
const MENU_QUIT: &str = "tray-quit";

/// 将规范化后的托盘模式配置原子写入本地 `window-mode.json` 供下次冷启动无闪现读取。
/// 回到默认普通模式时清理已有文件，避免默认用户目录平白生成配置文件。
pub(super) fn save_persisted_tray_config(app: &tauri::AppHandle, fallback_cfg: &TrayModeConfig) {
    let Some(path) = tray_config_path(app) else {
        return;
    };
    let _guard = tray_persist_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    // 在文件锁内读取最新内存快照，确保并发切换乱序到达 `spawn_blocking` 时永远落盘最新状态
    let cfg = app
        .state::<TrayState>()
        .config
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| fallback_cfg.clone());
    if !cfg.show_tray_icon && !cfg.hide_dock_icon && !cfg.close_to_tray {
        if path.exists()
            && std::fs::remove_file(&path).is_err()
            && let Ok(json) = serde_json::to_vec_pretty(&cfg)
        {
            atomic_write_tray_json(&path, &json);
        }
        return;
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_vec_pretty(&cfg) {
        atomic_write_tray_json(&path, &json);
    }
}

/// 恢复、展示并聚焦主窗口。
pub fn show_main_window_and_focus(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if app.state::<crate::splash::StartupSplashState>().is_active() {
            crate::splash::ensure_main_window_restored(app);
        }
        app.state::<TrayState>().mark_main_window_revealed();
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// 左键点击托盘/菜单栏图标时切换主窗口显示或隐藏。
fn toggle_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let splash_active = app.state::<crate::splash::StartupSplashState>().is_active();
        let visible = win.is_visible().unwrap_or(false);
        let minimized = win.is_minimized().unwrap_or(false);
        if !splash_active && visible && !minimized {
            app.state::<TrayState>().mark_main_window_revealed();
            let _ = win.hide();
        } else {
            show_main_window_and_focus(app);
        }
    }
}

/// 根据当前界面语言构造托盘右键菜单。
fn build_tray_menu(
    app: &tauri::AppHandle,
    lang: &str,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    let (
        toggle_label,
        adb_tools_label,
        storage_label,
        xlog_label,
        apk_inspector_label,
        proxy_label,
        settings_label,
        quit_label,
    ) = if lang == "zh" {
        (
            "显示 / 隐藏 Logcat Studio",
            "打开 ADB 工具箱",
            "打开应用存储检查器",
            "打开 Xlog 解密",
            "打开 APK 检查器",
            "打开网络抓包",
            "设置...",
            "退出 Logcat Studio",
        )
    } else {
        (
            "Show / Hide Logcat Studio",
            "Open ADB Tools",
            "Open App Storage Inspector",
            "Decrypt Xlog",
            "Open APK Inspector",
            "Open Network Proxy",
            "Settings...",
            "Quit Logcat Studio",
        )
    };
    let toggle_item = MenuItemBuilder::with_id(MENU_TOGGLE_MAIN, toggle_label).build(app)?;
    let adb_tools_item =
        MenuItemBuilder::with_id(MENU_OPEN_ADB_TOOLS, adb_tools_label).build(app)?;
    let storage_item = MenuItemBuilder::with_id(MENU_OPEN_STORAGE, storage_label).build(app)?;
    let xlog_item = MenuItemBuilder::with_id(MENU_OPEN_XLOG, xlog_label).build(app)?;
    let apk_inspector_item =
        MenuItemBuilder::with_id(MENU_OPEN_APK_INSPECTOR, apk_inspector_label).build(app)?;
    let proxy_item = MenuItemBuilder::with_id(MENU_OPEN_NETWORK_PROXY, proxy_label).build(app)?;
    let settings_item = MenuItemBuilder::with_id(MENU_OPEN_SETTINGS, settings_label).build(app)?;
    let quit_item = MenuItemBuilder::with_id(MENU_QUIT, quit_label).build(app)?;
    MenuBuilder::new(app)
        .item(&toggle_item)
        .separator()
        .item(&adb_tools_item)
        .item(&storage_item)
        .item(&xlog_item)
        .item(&apk_inspector_item)
        .item(&proxy_item)
        .separator()
        .item(&settings_item)
        .separator()
        .item(&quit_item)
        .build()
}

/// 加载当前平台对应的内置托盘图标（macOS 使用单色模板图标，Windows 使用彩色 32x32 图标）。
fn load_tray_icon() -> tauri::Result<tauri::image::Image<'static>> {
    #[cfg(target_os = "macos")]
    {
        tauri::image::Image::from_bytes(include_bytes!("../../icons/tray-template.png"))
    }
    #[cfg(target_os = "windows")]
    {
        tauri::image::Image::from_bytes(include_bytes!("../../icons/32x32.png"))
    }
}

/// 应用托盘/菜单栏图标、右键菜单及 macOS Dock 激活策略，并按需持久化供下次冷启动复用。
pub fn apply_tray_mode(
    app: &tauri::AppHandle,
    cfg: TrayModeConfig,
    persist: bool,
) -> Result<(), String> {
    let norm = normalize_tray_config(cfg);
    let state = app.state::<TrayState>();
    let was_initialized = state.initialized.load(Ordering::SeqCst);
    let prev = state.config.lock().map(|g| g.clone()).unwrap_or_default();
    let tray_exists = app.tray_by_id(MAIN_TRAY_ID).is_some();

    if was_initialized && prev == norm && tray_exists == norm.show_tray_icon {
        return Ok(());
    }

    if norm.show_tray_icon {
        if let Some(existing) = app.tray_by_id(MAIN_TRAY_ID) {
            if !was_initialized || prev.lang != norm.lang {
                let menu = build_tray_menu(app, &norm.lang)
                    .map_err(|e| format!("Failed to build tray menu: {e}"))?;
                existing
                    .set_menu(Some(menu))
                    .map_err(|e| format!("Failed to update tray menu: {e}"))?;
            }
        } else {
            let menu = build_tray_menu(app, &norm.lang)
                .map_err(|e| format!("Failed to build tray menu: {e}"))?;
            let icon = load_tray_icon().map_err(|e| format!("Failed to load tray icon: {e}"))?;
            let builder = tauri::tray::TrayIconBuilder::with_id(MAIN_TRAY_ID);
            #[cfg(target_os = "macos")]
            let builder = builder.icon_templated(icon);
            #[cfg(target_os = "windows")]
            let builder = builder.icon(icon);
            let builder = builder
                .tooltip("Logcat Studio")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main_window(tray.app_handle());
                    }
                })
                .on_menu_event(|app_handle, event| match event.id().as_ref() {
                    MENU_TOGGLE_MAIN => toggle_main_window(app_handle),
                    MENU_OPEN_ADB_TOOLS => {
                        let app_c = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = crate::open_adb_tools_window_impl(app_c, None).await;
                        });
                    }
                    MENU_OPEN_STORAGE => {
                        let app_c = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = crate::open_storage_window_impl(app_c, None).await;
                        });
                    }
                    MENU_OPEN_XLOG => {
                        let app_c = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = crate::open_xlog_window_impl(app_c, None).await;
                        });
                    }
                    MENU_OPEN_APK_INSPECTOR => {
                        let app_c = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = crate::open_apk_inspector_window_impl(app_c, None).await;
                        });
                    }
                    MENU_OPEN_NETWORK_PROXY => {
                        let app_c = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = crate::open_network_proxy_window_impl(app_c, None).await;
                        });
                    }
                    MENU_OPEN_SETTINGS => {
                        crate::open_settings_in_main(app_handle);
                    }
                    MENU_QUIT => {
                        app_handle.state::<TrayState>().mark_quitting();
                        app_handle.exit(0);
                    }
                    _ => {}
                });

            builder
                .build(app)
                .map_err(|e| format!("Failed to create tray icon: {e}"))?;
        }
    } else {
        let removed = app.remove_tray_by_id(MAIN_TRAY_ID).is_some();
        // 安全兜底：仅在确实移除了已有托盘图标且主窗口仍处于隐藏态时恢复显示，
        // 避免默认普通模式冷启动在首帧双 rAF 完成前被提前强显
        if removed
            && let Some(win) = app.get_webview_window("main")
            && !win.is_visible().unwrap_or(true)
        {
            show_main_window_and_focus(app);
        }
    }

    if let Ok(mut guard) = state.config.lock() {
        *guard = norm.clone();
    }
    state.initialized.store(true, Ordering::SeqCst);
    if persist {
        save_persisted_tray_config(app, &norm);
    }

    #[cfg(target_os = "macos")]
    {
        let should_apply_policy = if !was_initialized {
            norm.hide_dock_icon
        } else {
            prev.hide_dock_icon != norm.hide_dock_icon
        };
        if should_apply_policy {
            let splash_active = app.state::<crate::splash::StartupSplashState>().is_active();
            let main_was_visible = !splash_active
                && app
                    .get_webview_window("main")
                    .and_then(|w| w.is_visible().ok())
                    .unwrap_or(false);
            let policy = if norm.hide_dock_icon {
                tauri::ActivationPolicy::Accessory
            } else {
                tauri::ActivationPolicy::Regular
            };
            let _ = app.set_activation_policy(policy);
            // AppKit 在 Regular <-> Accessory 切换时可能导致可见窗口失焦或隐退，切换后补一次聚焦恢复
            if main_was_visible {
                show_main_window_and_focus(app);
            }
        }
    }

    Ok(())
}
