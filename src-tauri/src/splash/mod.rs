//! 主窗口冷启动原生启动卡管理模块。
//!
//! - **macOS**：采用 IntelliJ IDEA 风格的双阶段启动体验：
//!   1. `setup()` 立即在屏幕正中弹出无边框圆角原生小屏启动卡（`600×375pt`，固定深色棱镜流光
//!      插画卡片，含应用图标、「Logcat Studio」名称、副标题与版本号），不启动第二个 WebView、0ms 出图；
//!   2. 同步将 `1360×860` 主窗口居中并置为透明不可点击态（背景色跟随系统暗/亮外观，
//!      `alphaValue = 0.0`、`hasShadow = false`、`ignoresMouseEvents = true`、`orderFront` 位于启动卡下方），
//!      避免 macOS 因隐藏或遮挡暂停 `WKWebView` GPU 合成，使 React 主界面在后台全速完成首帧渲染；
//!   3. 前端首帧合成完毕后触发 `dismiss_startup_splash`，在保证最短展示时长后于同一个
//!      `0.22s` `NSAnimationContext` 中交叉淡入主窗口、淡出并销毁小屏启动卡，全程 0 黑屏、0 闪烁。
//! - **Windows**：通过独立无边框 Tauri 启动窗口加载零脚本静态页 `splash.html`（`600×375` 固定深色插画卡），
//!   大屏主窗口在后台完成首帧合成后展示并置前，短等 DWM 换帧后销毁小屏启动卡。
//! - **Linux**：规避 Wayland 下无边框窗口自居中限制，继续由主窗口内 HTML `#app-splash` 负责启动画面。

#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::sync::Mutex;
#[cfg(target_os = "windows")]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicUsize, Ordering};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::time::{Duration, Instant};
use tauri::Manager;

/// 小屏启动卡最短展示时长（ms），确保启动卡片清晰可见且不拖慢冷启动体感。
#[cfg(any(target_os = "macos", target_os = "windows"))]
const MIN_NATIVE_SPLASH_MS: u64 = 900;
/// 小屏启动卡宽度（pt / 逻辑像素，16:10 宽屏比例）。
#[cfg(any(target_os = "macos", target_os = "windows"))]
const SPLASH_CARD_WIDTH: f64 = 600.0;
/// 小屏启动卡高度（pt / 逻辑像素，16:10 宽屏比例）。
#[cfg(any(target_os = "macos", target_os = "windows"))]
const SPLASH_CARD_HEIGHT: f64 = 375.0;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub use linux::{cleanup_splash_on_destroy, dismiss_main_window_splash};
#[cfg(target_os = "macos")]
pub use macos::{
    attach_main_window_splash, cleanup_splash_on_destroy, dismiss_main_window_splash,
    ensure_main_window_restored,
};
#[cfg(target_os = "windows")]
pub use windows::{
    attach_main_window_splash, cleanup_splash_on_destroy, dismiss_main_window_splash,
    ensure_main_window_restored,
};

/// 进程级启动卡状态（由 Tauri `.manage()` 托管）。
#[derive(Default)]
pub struct StartupSplashState {
    /// macOS：持有 `Retained::into_raw(splash_win)` 的原始指针地址（0 表示未挂载或已释放）。
    #[cfg(target_os = "macos")]
    pub(super) splash_window_ptr: AtomicUsize,
    /// Windows：标记独立 `splash` 窗口是否仍处于展示态。
    #[cfg(target_os = "windows")]
    pub(super) active: AtomicBool,
    /// 小屏启动卡首次展示的时间戳。
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    pub(super) shown_at: Mutex<Option<Instant>>,
}

impl StartupSplashState {
    /// 查询原生/独立小屏启动卡是否仍处于展示态。
    pub fn is_active(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            self.splash_window_ptr.load(Ordering::SeqCst) != 0
        }
        #[cfg(target_os = "windows")]
        {
            self.active.load(Ordering::SeqCst)
        }
        #[cfg(target_os = "linux")]
        {
            false
        }
    }
}

/// 供前端在主界面首帧合成完成后调用，淡出/销毁小屏启动卡并展示大屏主窗口。
#[tauri::command]
pub async fn dismiss_startup_splash(
    app: tauri::AppHandle,
    immediate: Option<bool>,
) -> Result<(), String> {
    // macOS / Windows 主窗口冷启动走本命令而非 show_main_window，同样触发 watcher 重发首帧设备快照
    if let Some(log_streams) = app.try_state::<std::sync::Arc<crate::session::LogStreamService>>() {
        log_streams
            .device_watcher_resync
            .store(true, std::sync::atomic::Ordering::Release);
    }
    dismiss_main_window_splash(app, immediate.unwrap_or(false)).await;
    Ok(())
}
