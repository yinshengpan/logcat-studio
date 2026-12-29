//! Linux 平台托盘安全空实现（不启用 `tray-icon` 特性，零额外系统库依赖）。

use super::*;

/// 恢复、展示并聚焦主窗口（Linux 无托盘与启动小屏，直接对 `main` 窗口执行 `unminimize`/`show`/`set_focus`）。
pub fn show_main_window_and_focus(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        app.state::<TrayState>().mark_main_window_revealed();
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// Linux 平台无系统托盘实现：仅规范化并更新内存状态，保持无额外系统库依赖。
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
