//! Windows WebView2 独立无边框静态 `splash.html` 启动卡实现。

use super::*;

/// 在 Windows 上弹出独立无边框 Tauri 小屏启动窗口（加载零脚本 `splash.html`），并使主窗口同心居中等待首帧合成。
pub fn attach_main_window_splash(window: &tauri::WebviewWindow, state: &StartupSplashState) {
    // 主窗口已在 `lib.rs` 中按目标显示器可用工作区完成尺寸裁剪与居中，此处不再二次 `center()` 覆盖位置
    let mut builder = tauri::WebviewWindowBuilder::new(
        window.app_handle(),
        "splash",
        tauri::WebviewUrl::App("splash.html".into()),
    )
    .title("Logcat Studio")
    .inner_size(SPLASH_CARD_WIDTH, SPLASH_CARD_HEIGHT)
    .resizable(false)
    .decorations(false)
    .shadow(true)
    .center()
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(true)
    .background_color(tauri::window::Color(0x16, 0x18, 0x1d, 0xff));

    if let Some(data_dir) = crate::cached_portable_data_dir() {
        builder = builder.data_directory(data_dir);
    }

    if let Ok(splash_win) = builder.build() {
        state.active.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = state.shown_at.lock() {
            *guard = Some(Instant::now());
        }
        // 监听手动关闭/销毁（如用户按 Alt+F4）：若 active 仍为 true 说明属于外部关闭而非 dismiss 流程，
        // 在非退出态立即显窗并聚焦主窗口，防止主窗口保持 hidden 变成后台僵尸进程
        let app_for_destroy = window.app_handle().clone();
        splash_win.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                let was_active = app_for_destroy
                    .state::<StartupSplashState>()
                    .active
                    .swap(false, Ordering::SeqCst);
                if was_active
                    && !app_for_destroy
                        .state::<crate::tray::TrayState>()
                        .is_quitting()
                    && let Some(main_win) = app_for_destroy.get_webview_window("main")
                {
                    let _ = main_win.show();
                    let _ = main_win.set_focus();
                }
            }
        });
    }
}

/// 在 Windows 上展示大屏主窗口，短等 DWM 换帧后销毁小屏启动窗口（幂等，重复调用安全跳过）。
pub async fn dismiss_main_window_splash(app: tauri::AppHandle, immediate: bool) {
    let wait_dur = {
        let state = app.state::<StartupSplashState>();
        if !state.is_active() {
            return;
        }
        if immediate {
            Duration::ZERO
        } else {
            let shown_at = state.shown_at.lock().ok().and_then(|g| *g);
            if let Some(t0) = shown_at {
                Duration::from_millis(MIN_NATIVE_SPLASH_MS).saturating_sub(t0.elapsed())
            } else {
                Duration::ZERO
            }
        }
    };

    if !wait_dur.is_zero() {
        tokio::time::sleep(wait_dur).await;
    }

    if !app
        .state::<StartupSplashState>()
        .active
        .swap(false, Ordering::SeqCst)
    {
        return;
    }

    if let Some(main_win) = app.get_webview_window("main") {
        app.state::<crate::tray::TrayState>()
            .mark_main_window_revealed();
        let _ = main_win.unminimize();
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }

    if !immediate {
        // 短暂等待 DWM 完成大屏主窗口换帧，再销毁始终置顶的小屏启动窗口以减少闪白
        tokio::time::sleep(Duration::from_millis(60)).await;
    }
    if let Some(splash_win) = app.get_webview_window("splash") {
        let _ = splash_win.destroy();
    }
}

/// Windows 托盘唤起时立即置位并销毁仍存活的小屏启动窗口。
pub fn ensure_main_window_restored(app: &tauri::AppHandle) {
    let state = app.state::<StartupSplashState>();
    state.active.store(false, Ordering::SeqCst);
    if let Some(splash_win) = app.get_webview_window("splash") {
        let _ = splash_win.destroy();
    }
}

/// Windows 主窗口销毁时同步关闭可能残留的小屏启动窗口。
pub fn cleanup_splash_on_destroy(app: &tauri::AppHandle) {
    let state = app.state::<StartupSplashState>();
    state.active.store(false, Ordering::SeqCst);
    if let Some(splash_win) = app.get_webview_window("splash") {
        let _ = splash_win.destroy();
    }
}
