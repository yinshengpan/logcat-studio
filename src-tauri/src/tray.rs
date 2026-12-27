//! 顶部菜单栏（macOS）/ 系统托盘（Windows）与隐藏 Dock 模式管理模块。
//!
//! - **macOS**：支持顶部菜单栏单色模板图标（`tray-template.png`）、左键显隐主窗口、右键原生菜单、
//!   隐藏底部 Dock（`ActivationPolicy::Accessory`）以及关闭红点时最小化到菜单栏；
//!   通过本地轻量标记 `window-mode.json` 在 `setup()` 创建窗口前应用激活策略，消除冷启动 Dock 闪现。
//! - **Windows**：复用同一套托盘逻辑（彩色 `32x32.png` 图标），支持左键显隐、右键菜单与关闭最小化到托盘。
//! - **Linux**：AppIndicator 协议不区分左/右键且原生 GNOME 默认无托盘区，本模块在 Linux 上编译为安全空操作，
//!   不启用 `tray-icon` 特性亦不引入额外系统库依赖。

use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Manager;

/// 本地窗口/托盘模式持久化配置文件名（用于冷启动早期无闪现读取）。
const WINDOW_MODE_FILE: &str = "window-mode.json";
/// 读取 `window-mode.json` 前的文件体积上限（16 KiB）。
const MAX_WINDOW_MODE_BYTES: u64 = 16 * 1024;

#[cfg(any(target_os = "macos", target_os = "windows"))]
const MAIN_TRAY_ID: &str = "logcat-studio-main-tray";
#[cfg(any(target_os = "macos", target_os = "windows"))]
const MENU_TOGGLE_MAIN: &str = "tray-toggle-main";
#[cfg(any(target_os = "macos", target_os = "windows"))]
const MENU_OPEN_ADB_TOOLS: &str = "tray-open-adb-tools";
#[cfg(any(target_os = "macos", target_os = "windows"))]
const MENU_OPEN_STORAGE: &str = "tray-open-storage";
#[cfg(any(target_os = "macos", target_os = "windows"))]
const MENU_OPEN_XLOG: &str = "tray-open-xlog";
#[cfg(any(target_os = "macos", target_os = "windows"))]
const MENU_OPEN_APK_INSPECTOR: &str = "tray-open-apk-inspector";
#[cfg(any(target_os = "macos", target_os = "windows"))]
const MENU_OPEN_NETWORK_PROXY: &str = "tray-open-network-proxy";
#[cfg(any(target_os = "macos", target_os = "windows"))]
const MENU_OPEN_SETTINGS: &str = "tray-open-settings";
#[cfg(any(target_os = "macos", target_os = "windows"))]
const MENU_QUIT: &str = "tray-quit";

/// 托盘 / 菜单栏与 Dock 显示模式配置（与前端设置同步并落盘供冷启动复用）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayModeConfig {
    /// 是否显示顶部菜单栏图标（macOS）或系统托盘图标（Windows）。
    #[serde(default)]
    pub show_tray_icon: bool,
    /// 是否隐藏底部 Dock 图标（仅 macOS 生效；强制依赖 `show_tray_icon == true`）。
    #[serde(default)]
    pub hide_dock_icon: bool,
    /// 点击主窗口关闭按钮时是否改为隐藏到菜单栏/托盘而不是退出应用。
    #[serde(default)]
    pub close_to_tray: bool,
    /// 托盘右键菜单语言（`"zh"` 或 `"en"`）。
    #[serde(default = "default_lang")]
    pub lang: String,
}

fn default_lang() -> String {
    "en".to_string()
}

impl Default for TrayModeConfig {
    fn default() -> Self {
        Self {
            show_tray_icon: false,
            hide_dock_icon: false,
            close_to_tray: false,
            lang: default_lang(),
        }
    }
}

/// 进程级托盘模式状态与退出标记（由 Tauri `.manage()` 托管）。
#[derive(Default)]
pub struct TrayState {
    config: Mutex<TrayModeConfig>,
    is_quitting: AtomicBool,
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    initialized: AtomicBool,
    #[cfg(target_os = "linux")]
    main_window_revealed: AtomicBool,
}

impl TrayState {
    /// 判断主窗口收到 `CloseRequested` 时是否应阻止关闭并改为隐藏驻留。
    pub fn should_hide_on_close(&self) -> bool {
        if self.is_quitting.load(Ordering::SeqCst) {
            return false;
        }
        let Ok(cfg) = self.config.lock() else {
            return false;
        };
        cfg.show_tray_icon && (cfg.close_to_tray || cfg.hide_dock_icon)
    }

    /// 标记当前应用正在执行真正退出流程，放行后续窗口关闭事件。
    pub fn mark_quitting(&self) {
        self.is_quitting.store(true, Ordering::SeqCst);
    }

    /// 查询当前应用是否正处于退出流程中。
    pub fn is_quitting(&self) -> bool {
        self.is_quitting.load(Ordering::SeqCst)
    }

    /// 标记主窗口已完成首次显窗（或已被用户主动隐藏到托盘），避免启动兜底定时器误弹窗。
    pub fn mark_main_window_revealed(&self) {
        #[cfg(target_os = "linux")]
        self.main_window_revealed.store(true, Ordering::SeqCst);
    }

    /// 查询主窗口是否已完成首次显窗或交由用户/托盘管理。
    #[cfg(target_os = "linux")]
    pub fn is_main_window_revealed(&self) -> bool {
        self.main_window_revealed.load(Ordering::SeqCst)
    }
}

/// 规范化托盘模式配置，守住“无入口绝不隐身”与平台约束不变量。
fn normalize_tray_config(mut cfg: TrayModeConfig) -> TrayModeConfig {
    cfg.lang = if cfg.lang.eq_ignore_ascii_case("zh") {
        "zh".to_string()
    } else {
        "en".to_string()
    };

    #[cfg(target_os = "linux")]
    {
        cfg.show_tray_icon = false;
        cfg.hide_dock_icon = false;
        cfg.close_to_tray = false;
    }

    #[cfg(not(target_os = "macos"))]
    {
        cfg.hide_dock_icon = false;
    }

    if !cfg.show_tray_icon {
        cfg.hide_dock_icon = false;
        cfg.close_to_tray = false;
    } else if cfg.hide_dock_icon {
        // 隐藏 Dock 后红点关闭必须改为隐藏到菜单栏，避免窗口关闭后进程在无入口态退出或丢失交互
        cfg.close_to_tray = true;
    }

    cfg
}

/// 计算本地 `window-mode.json` 路径（绿色便携模式优先落在 `<exe_dir>/data/`）。
fn tray_config_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    if let Some(portable_dir) =
        crate::resolve_app_base_dir().and_then(|dir| crate::resolve_portable_data_dir(&dir))
    {
        return Some(portable_dir.join(WINDOW_MODE_FILE));
    }
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join(WINDOW_MODE_FILE))
}

/// 在冷启动阶段读取本地持久化的托盘/Dock 模式配置；缺失或畸形时安全回退默认普通模式。
pub fn load_persisted_tray_config(app: &tauri::AppHandle) -> TrayModeConfig {
    let Some(path) = tray_config_path(app) else {
        return TrayModeConfig::default();
    };
    let Ok(meta) = std::fs::metadata(&path) else {
        return TrayModeConfig::default();
    };
    if meta.len() > MAX_WINDOW_MODE_BYTES {
        return TrayModeConfig::default();
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return TrayModeConfig::default();
    };
    serde_json::from_slice::<TrayModeConfig>(&bytes)
        .map(normalize_tray_config)
        .unwrap_or_default()
}

/// 串行化 `window-mode.json` 落盘写入，避免并发切换托盘开关/语言时共享临时文件竞态或乱序覆盖。
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn tray_persist_lock() -> &'static Mutex<()> {
    static LOCK: std::sync::OnceLock<Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// 原子写入 `window-mode.json`（递增序号临时文件 + `create_new(true)` + Windows 瞬态占用重试）。
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn atomic_write_tray_json(path: &std::path::Path, json: &[u8]) {
    use std::io::Write;
    use std::sync::atomic::AtomicU64;
    static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("json.tmp.{}.{seq}", std::process::id()));
    let write_ok = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&tmp)
        .and_then(|mut f| f.write_all(json).and_then(|_| f.sync_all()))
        .is_ok();
    if !write_ok {
        let _ = std::fs::remove_file(&tmp);
        return;
    }
    for attempt in 0..3u64 {
        if std::fs::rename(&tmp, path).is_ok() {
            return;
        }
        if attempt < 2 {
            std::thread::sleep(std::time::Duration::from_millis(50 * (attempt + 1)));
        }
    }
    let _ = std::fs::remove_file(&tmp);
}

/// 将规范化后的托盘模式配置原子写入本地 `window-mode.json` 供下次冷启动无闪现读取。
/// 回到默认普通模式时清理已有文件，避免默认用户目录平白生成配置文件。
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn save_persisted_tray_config(app: &tauri::AppHandle, fallback_cfg: &TrayModeConfig) {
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
#[cfg(any(target_os = "macos", target_os = "windows"))]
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

/// 恢复、展示并聚焦主窗口（Linux 无托盘与启动小屏，直接对 `main` 窗口执行 `unminimize`/`show`/`set_focus`）。
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn show_main_window_and_focus(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        app.state::<TrayState>().mark_main_window_revealed();
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// 左键点击托盘/菜单栏图标时切换主窗口显示或隐藏。
#[cfg(any(target_os = "macos", target_os = "windows"))]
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
#[cfg(any(target_os = "macos", target_os = "windows"))]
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
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn load_tray_icon() -> tauri::Result<tauri::image::Image<'static>> {
    #[cfg(target_os = "macos")]
    {
        tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))
    }
    #[cfg(target_os = "windows")]
    {
        tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
    }
}

/// 应用托盘/菜单栏图标、右键菜单及 macOS Dock 激活策略，并按需持久化供下次冷启动复用。
#[cfg(any(target_os = "macos", target_os = "windows"))]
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

/// Linux 平台无系统托盘实现：仅规范化并更新内存状态，保持无额外系统库依赖。
#[cfg(target_os = "linux")]
pub fn apply_tray_mode(
    app: &tauri::AppHandle,
    cfg: TrayModeConfig,
    _persist: bool,
) -> Result<(), String> {
    let norm = normalize_tray_config(cfg);
    if let Ok(mut guard) = app.state::<TrayState>().config.lock() {
        *guard = norm;
    }
    Ok(())
}

/// 前端设置变更时动态切换菜单栏/托盘图标、关闭最小化与 macOS Dock 隐藏模式。
///
/// 托盘/AppKit UI 变更调度到主线程执行，配置文件持久化移入 `spawn_blocking`，避免在 UI 主线程执行同步磁盘 I/O。
#[tauri::command]
pub async fn set_app_tray_mode(
    app: tauri::AppHandle,
    show_tray_icon: bool,
    hide_dock_icon: bool,
    close_to_tray: bool,
    lang: String,
) -> Result<(), String> {
    let norm = normalize_tray_config(TrayModeConfig {
        show_tray_icon,
        hide_dock_icon,
        close_to_tray,
        lang,
    });
    let app_for_ui = app.clone();
    let cfg_for_ui = norm.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let res = apply_tray_mode(&app_for_ui, cfg_for_ui, false);
        let _ = tx.send(res);
    })
    .map_err(|e| format!("Failed to schedule tray update on main thread: {e}"))?;
    rx.await
        .map_err(|_| "Tray update task cancelled".to_string())??;

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let app_for_save = app.clone();
        let _ = tokio::task::spawn_blocking(move || {
            save_persisted_tray_config(&app_for_save, &norm);
        })
        .await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_tray_config_enforces_safe_invariants() {
        // 无托盘图标时绝不允许隐藏 Dock 或关闭最小化到托盘
        let no_tray = normalize_tray_config(TrayModeConfig {
            show_tray_icon: false,
            hide_dock_icon: true,
            close_to_tray: true,
            lang: "ZH".to_string(),
        });
        assert!(!no_tray.show_tray_icon);
        assert!(!no_tray.hide_dock_icon);
        assert!(!no_tray.close_to_tray);
        assert_eq!(no_tray.lang, "zh");

        // 非中文统一归一为 en
        let en = normalize_tray_config(TrayModeConfig {
            show_tray_icon: true,
            hide_dock_icon: true,
            close_to_tray: false,
            lang: "fr".to_string(),
        });
        assert_eq!(en.lang, "en");
        #[cfg(target_os = "macos")]
        {
            assert!(en.show_tray_icon);
            assert!(en.hide_dock_icon);
            assert!(en.close_to_tray);
        }
        #[cfg(target_os = "windows")]
        {
            assert!(en.show_tray_icon);
            assert!(!en.hide_dock_icon);
            assert!(!en.close_to_tray);
        }
        #[cfg(target_os = "linux")]
        {
            assert!(!en.show_tray_icon);
            assert!(!en.hide_dock_icon);
            assert!(!en.close_to_tray);
        }
    }

    #[test]
    fn tray_state_should_hide_on_close_respects_quitting_flag() {
        let state = TrayState::default();
        assert!(!state.should_hide_on_close());
        {
            let mut cfg = state.config.lock().unwrap();
            cfg.show_tray_icon = true;
            cfg.close_to_tray = true;
        }
        assert!(state.should_hide_on_close());
        state.mark_quitting();
        assert!(!state.should_hide_on_close());
    }
}
