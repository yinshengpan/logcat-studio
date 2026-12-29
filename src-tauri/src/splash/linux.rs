//! Linux 平台启动卡空实现（由主窗口内 HTML `#app-splash` 负责）。

/// Linux 平台无独立启动卡，空实现。
pub async fn dismiss_main_window_splash(_app: tauri::AppHandle, _immediate: bool) {}

/// Linux 平台空实现。
pub fn cleanup_splash_on_destroy(_app: &tauri::AppHandle) {}
