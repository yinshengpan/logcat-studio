//! Logcat Studio 桌面端可执行入口模块。

// 在 Windows Release 构建中阻止弹出额外的控制台窗口，请勿移除！
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// 应用程序主入口，调用共享库 `logcat_studio_lib::run` 启动 Tauri 应用。
fn main() {
    logcat_studio_lib::run()
}
