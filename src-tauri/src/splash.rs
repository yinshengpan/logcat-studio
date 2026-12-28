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
#[cfg(any(target_os = "macos", target_os = "windows"))]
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
/// 小屏启动卡淡出与主窗口淡入动画时长（秒，仅 macOS 原生动画使用）。
#[cfg(target_os = "macos")]
const SPLASH_FADE_DURATION_SEC: f64 = 0.22;
/// 启动页内嵌应用图标（单一数据源，与打包图标一致，仅 macOS 原生视图使用）。
#[cfg(target_os = "macos")]
const APP_ICON_PNG: &[u8] = include_bytes!("../icons/128x128@2x.png");
/// 启动页内嵌深色棱镜流光插画底图（1200×750 @2x Retina，仅 macOS 原生视图使用）。
#[cfg(target_os = "macos")]
const SPLASH_ART_JPG: &[u8] = include_bytes!("../icons/splash-art.jpg");
/// 启动页展示的应用版本号标签（仅 macOS 原生视图使用）。
#[cfg(target_os = "macos")]
const APP_VERSION_LABEL: &str = concat!("Version ", env!("CARGO_PKG_VERSION"));

/// 进程级启动卡状态（由 Tauri `.manage()` 托管）。
#[derive(Default)]
pub struct StartupSplashState {
    /// macOS：持有 `Retained::into_raw(splash_win)` 的原始指针地址（0 表示未挂载或已释放）。
    #[cfg(target_os = "macos")]
    splash_window_ptr: AtomicUsize,
    /// Windows：标记独立 `splash` 窗口是否仍处于展示态。
    #[cfg(target_os = "windows")]
    active: AtomicBool,
    /// 小屏启动卡首次展示的时间戳。
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    shown_at: Mutex<Option<Instant>>,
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

/// 在 macOS 主线程恢复主窗口的正常阴影、鼠标事件响应与（可选）不透明前置状态。
#[cfg(target_os = "macos")]
fn restore_main_window_presentation(app: &tauri::AppHandle, immediate_alpha: bool) {
    use objc2_app_kit::NSWindow;

    let Some(main_win) = app.get_webview_window("main") else {
        return;
    };
    let Ok(ptr) = main_win.ns_window() else {
        return;
    };
    if ptr.is_null() {
        return;
    }
    // SAFETY: 仅在 macOS 主线程调用，且 `main_win` 在当前作用域内保持存活。
    let main_ns: &NSWindow = unsafe { &*(ptr as *const NSWindow) };
    main_ns.setHasShadow(true);
    main_ns.setIgnoresMouseEvents(false);
    if immediate_alpha {
        main_ns.setAlphaValue(1.0);
        main_ns.makeKeyAndOrderFront(None);
        let _ = main_win.set_focus();
    }
}

/// 在 macOS 上居中弹出 IDEA 风格无边框圆角小屏启动卡，并将主窗口透明预热在其下方（必须在主线程 `setup()` 内调用）。
#[cfg(target_os = "macos")]
pub fn attach_main_window_splash(window: &tauri::WebviewWindow, state: &StartupSplashState) {
    use objc2::rc::Retained;
    use objc2::{AnyThread, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{
        NSAppearanceCustomization, NSAppearanceNameAqua, NSAppearanceNameDarkAqua,
        NSBackingStoreType, NSColor, NSFloatingWindowLevel, NSFont, NSFontWeightBold,
        NSFontWeightMedium, NSImage, NSImageScaling, NSImageView, NSTextAlignment, NSTextField,
        NSView, NSWindow, NSWindowCollectionBehavior, NSWindowStyleMask,
    };
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_foundation::{NSArray, NSData, NSNumber, NSString};
    use objc2_quartz_core::CAGradientLayer;

    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let Ok(main_ptr) = window.ns_window() else {
        return;
    };
    if main_ptr.is_null() {
        return;
    }

    // SAFETY: `setup()` 在 macOS 主线程运行，且 `ns_window()` 返回当前存活窗口的 `NSWindow*`。
    let main_ns: &NSWindow = unsafe { &*(main_ptr as *const NSWindow) };

    // 按当前窗口外观匹配亮/暗色（若匹配失败默认回退至暗色，与全局默认主题一致）。
    let appearances = NSArray::from_slice(&[unsafe { NSAppearanceNameAqua }, unsafe {
        NSAppearanceNameDarkAqua
    }]);
    let matched = main_ns
        .effectiveAppearance()
        .bestMatchFromAppearancesWithNames(&appearances);
    let is_dark = matched
        .as_deref()
        .map(|name| name == unsafe { NSAppearanceNameDarkAqua })
        .unwrap_or(true);

    let main_bg_color = if is_dark {
        NSColor::colorWithSRGBRed_green_blue_alpha(43.0 / 255.0, 45.0 / 255.0, 48.0 / 255.0, 1.0)
    } else {
        NSColor::colorWithSRGBRed_green_blue_alpha(242.0 / 255.0, 243.0 / 255.0, 245.0 / 255.0, 1.0)
    };
    let card_bg_color =
        NSColor::colorWithSRGBRed_green_blue_alpha(22.0 / 255.0, 24.0 / 255.0, 29.0 / 255.0, 1.0);
    let border_color = NSColor::colorWithSRGBRed_green_blue_alpha(1.0, 1.0, 1.0, 0.14);
    let title_color = NSColor::colorWithSRGBRed_green_blue_alpha(
        245.0 / 255.0,
        247.0 / 255.0,
        250.0 / 255.0,
        1.0,
    );
    let subtitle_color = NSColor::colorWithSRGBRed_green_blue_alpha(
        180.0 / 255.0,
        186.0 / 255.0,
        198.0 / 255.0,
        1.0,
    );
    let version_color = NSColor::colorWithSRGBRed_green_blue_alpha(
        139.0 / 255.0,
        146.0 / 255.0,
        160.0 / 255.0,
        1.0,
    );
    let accent_color =
        NSColor::colorWithSRGBRed_green_blue_alpha(53.0 / 255.0, 116.0 / 255.0, 240.0 / 255.0, 1.0);
    let shadow_color = NSColor::colorWithSRGBRed_green_blue_alpha(0.0, 0.0, 0.0, 1.0);

    // 预热大屏主窗口：完全透明且忽略鼠标事件，但置于非遮挡前置层级使 WKWebView 全速完成首帧合成
    main_ns.setBackgroundColor(Some(&main_bg_color));
    main_ns.center();
    main_ns.setHasShadow(false);
    main_ns.setIgnoresMouseEvents(true);
    main_ns.setAlphaValue(0.0);
    main_ns.orderFront(None);

    // 构造 600×375pt 无边框圆角小屏插画启动卡窗口（IDEA / Android Studio 风格）
    let card_rect = CGRect::new(
        CGPoint::new(0.0, 0.0),
        CGSize::new(SPLASH_CARD_WIDTH, SPLASH_CARD_HEIGHT),
    );
    // SAFETY: 在 macOS 主线程以合法的 Borderless + Buffered 参数初始化独立启动卡窗口，
    // 并关闭 `releasedWhenClosed`，由 `Retained<NSWindow>` 精确管理其生命周期。
    let splash_win = unsafe {
        let win = NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(mtm),
            card_rect,
            NSWindowStyleMask::Borderless,
            NSBackingStoreType::Buffered,
            false,
        );
        win.setReleasedWhenClosed(false);
        win
    };
    splash_win.setOpaque(false);
    splash_win.setBackgroundColor(Some(&NSColor::clearColor()));
    splash_win.setHasShadow(true);
    splash_win.setLevel(NSFloatingWindowLevel);
    splash_win.setCollectionBehavior(
        NSWindowCollectionBehavior::MoveToActiveSpace
            | NSWindowCollectionBehavior::Transient
            | NSWindowCollectionBehavior::IgnoresCycle,
    );

    // 圆角卡片内容视图（16pt 圆角 + 1px 细边框，底色与深色插画无缝融合）
    let card = NSView::initWithFrame(NSView::alloc(mtm), card_rect);
    card.setWantsLayer(true);
    if let Some(layer) = card.layer() {
        layer.setBackgroundColor(Some(&card_bg_color.CGColor()));
        layer.setCornerRadius(16.0);
        layer.setMasksToBounds(true);
        layer.setBorderWidth(1.0);
        layer.setBorderColor(Some(&border_color.CGColor()));
    }

    // 底层满幅插画（1200×750 精确 2x Retina 比例，无拉伸变形）
    let art_data = NSData::with_bytes(SPLASH_ART_JPG);
    if let Some(art_image) = NSImage::initWithData(NSImage::alloc(), &art_data) {
        let art_view = NSImageView::initWithFrame(NSImageView::alloc(mtm), card_rect);
        art_view.setImage(Some(&art_image));
        art_view.setImageScaling(NSImageScaling::ScaleAxesIndependently);
        card.addSubview(&art_view);
    }

    // 左侧深色渐变底衬（与 Windows splash.html .splash-scrim 1:1 对齐，保证文字对比度）
    // AppKit 规定 layer-hosting view 必须先 setLayer 再 setWantsLayer(true)，避免重绘时覆写自定义图层
    let scrim_view = NSView::initWithFrame(NSView::alloc(mtm), card_rect);
    let scrim_layer = CAGradientLayer::layer();
    scrim_layer.setFrame(card_rect);
    scrim_layer.setStartPoint(CGPoint::new(0.0, 0.5));
    scrim_layer.setEndPoint(CGPoint::new(1.0, 0.5));
    let scrim_c0 =
        NSColor::colorWithSRGBRed_green_blue_alpha(19.0 / 255.0, 22.0 / 255.0, 27.0 / 255.0, 0.55)
            .CGColor();
    let scrim_c1 =
        NSColor::colorWithSRGBRed_green_blue_alpha(19.0 / 255.0, 22.0 / 255.0, 27.0 / 255.0, 0.18)
            .CGColor();
    let scrim_c2 =
        NSColor::colorWithSRGBRed_green_blue_alpha(19.0 / 255.0, 22.0 / 255.0, 27.0 / 255.0, 0.0)
            .CGColor();
    let scrim_colors: Retained<NSArray<objc2::runtime::AnyObject>> = unsafe {
        NSArray::from_slice(&[
            &*(&*scrim_c0 as *const _ as *const objc2::runtime::AnyObject),
            &*(&*scrim_c1 as *const _ as *const objc2::runtime::AnyObject),
            &*(&*scrim_c2 as *const _ as *const objc2::runtime::AnyObject),
        ])
    };
    let loc0 = NSNumber::new_f64(0.0);
    let loc1 = NSNumber::new_f64(0.42);
    let loc2 = NSNumber::new_f64(0.64);
    let scrim_locations = NSArray::from_slice(&[&*loc0, &*loc1, &*loc2]);
    // SAFETY: `scrim_colors` 的元素均为有效的 `CGColor` 引用，`scrim_locations` 为升序 `NSNumber`。
    unsafe {
        scrim_layer.setColors(Some(&scrim_colors));
    }
    scrim_layer.setLocations(Some(&scrim_locations));
    scrim_view.setLayer(Some(&scrim_layer));
    scrim_view.setWantsLayer(true);
    card.addSubview(&scrim_view);

    // 左上真实应用图标（64×64pt，距左/顶 38pt）
    let icon_data = NSData::with_bytes(APP_ICON_PNG);
    if let Some(ns_image) = NSImage::initWithData(NSImage::alloc(), &icon_data) {
        let icon_view = NSImageView::initWithFrame(
            NSImageView::alloc(mtm),
            CGRect::new(CGPoint::new(38.0, 273.0), CGSize::new(64.0, 64.0)),
        );
        icon_view.setImage(Some(&ns_image));
        icon_view.setImageScaling(NSImageScaling::ScaleProportionallyUpOrDown);
        icon_view.setWantsLayer(true);
        if let Some(icon_layer) = icon_view.layer() {
            icon_layer.setShadowColor(Some(&shadow_color.CGColor()));
            icon_layer.setShadowOpacity(0.45);
            icon_layer.setShadowRadius(12.0);
            icon_layer.setShadowOffset(CGSize::new(0.0, -5.0));
        }
        card.addSubview(&icon_view);
    }

    // 左侧产品主标题（30pt Bold）
    let title_label = NSTextField::labelWithString(&NSString::from_str("Logcat Studio"), mtm);
    title_label.setFrame(CGRect::new(
        CGPoint::new(38.0, 212.0),
        CGSize::new(310.0, 42.0),
    ));
    let title_font = NSFont::systemFontOfSize_weight(30.0, unsafe { NSFontWeightBold });
    title_label.setFont(Some(&title_font));
    title_label.setTextColor(Some(&title_color));
    title_label.setAlignment(NSTextAlignment::Left);
    card.addSubview(&title_label);

    // 左侧副标题（13pt Medium）
    let subtitle_label =
        NSTextField::labelWithString(&NSString::from_str("Android Logcat & Mars Xlog"), mtm);
    subtitle_label.setFrame(CGRect::new(
        CGPoint::new(38.0, 186.0),
        CGSize::new(310.0, 22.0),
    ));
    let subtitle_font = NSFont::systemFontOfSize_weight(13.0, unsafe { NSFontWeightMedium });
    subtitle_label.setFont(Some(&subtitle_font));
    subtitle_label.setTextColor(Some(&subtitle_color));
    subtitle_label.setAlignment(NSTextAlignment::Left);
    card.addSubview(&subtitle_label);

    // JetBrains 风格蓝色点缀短条（42×3pt，圆角 1.5pt）
    let accent_bar = NSView::initWithFrame(
        NSView::alloc(mtm),
        CGRect::new(CGPoint::new(38.0, 66.0), CGSize::new(42.0, 3.0)),
    );
    accent_bar.setWantsLayer(true);
    if let Some(bar_layer) = accent_bar.layer() {
        bar_layer.setBackgroundColor(Some(&accent_color.CGColor()));
        bar_layer.setCornerRadius(1.5);
    }
    card.addSubview(&accent_bar);

    // 左下版本号信息（12pt Regular）
    let version_label = NSTextField::labelWithString(&NSString::from_str(APP_VERSION_LABEL), mtm);
    version_label.setFrame(CGRect::new(
        CGPoint::new(38.0, 36.0),
        CGSize::new(240.0, 20.0),
    ));
    let version_font = NSFont::systemFontOfSize(12.0);
    version_label.setFont(Some(&version_font));
    version_label.setTextColor(Some(&version_color));
    version_label.setAlignment(NSTextAlignment::Left);
    card.addSubview(&version_label);

    splash_win.setContentView(Some(&card));
    splash_win.center();
    splash_win.orderFrontRegardless();

    let raw_ptr = Retained::into_raw(splash_win) as usize;
    let prev_ptr = state.splash_window_ptr.swap(raw_ptr, Ordering::SeqCst);
    if prev_ptr != 0
        && let Some(prev_win) = unsafe {
            // SAFETY: `prev_ptr` 来自本模块主线程的 `Retained::into_raw`。
            Retained::from_raw(prev_ptr as *mut NSWindow)
        }
    {
        prev_win.orderOut(None);
    }
    if let Ok(mut guard) = state.shown_at.lock() {
        *guard = Some(Instant::now());
    }
}

/// 在 Windows 上弹出独立无边框 Tauri 小屏启动窗口（加载零脚本 `splash.html`），并使主窗口同心居中等待首帧合成。
#[cfg(target_os = "windows")]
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

/// 交叉淡入大屏主窗口并淡出移除 macOS 原生小屏启动卡（幂等，重复调用安全跳过）。
#[cfg(target_os = "macos")]
pub async fn dismiss_main_window_splash(app: tauri::AppHandle, immediate: bool) {
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2_app_kit::{NSAnimatablePropertyContainer, NSAnimationContext, NSWindow};
    use std::ptr::NonNull;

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

    let app_for_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        let state = app_for_main.state::<StartupSplashState>();
        let ptr = state.splash_window_ptr.swap(0, Ordering::SeqCst);
        if ptr == 0 {
            return;
        }
        // SAFETY: `ptr` 仅在主线程由 `Retained::into_raw` 写入，且通过原子 `swap(0)` 唯一接管所有权。
        let Some(splash_win) = (unsafe { Retained::from_raw(ptr as *mut NSWindow) }) else {
            return;
        };

        if immediate {
            restore_main_window_presentation(&app_for_main, true);
            splash_win.orderOut(None);
            return;
        }

        let Some(main_win) = app_for_main.get_webview_window("main") else {
            splash_win.orderOut(None);
            return;
        };
        let Ok(main_ptr) = main_win.ns_window() else {
            splash_win.orderOut(None);
            return;
        };
        if main_ptr.is_null() {
            splash_win.orderOut(None);
            return;
        }

        // 先恢复主窗口阴影/鼠标响应并前置（此时仍 alpha=0.0，浮动层级的小屏卡仍覆盖在其上方）
        restore_main_window_presentation(&app_for_main, false);
        {
            // SAFETY: 位于 macOS 主线程且 `main_win` 存活。
            let main_ns: &NSWindow = unsafe { &*(main_ptr as *const NSWindow) };
            main_ns.makeKeyAndOrderFront(None);
        }
        let _ = main_win.set_focus();

        let main_win_for_anim = main_win.clone();
        let main_win_for_done = main_win;
        let splash_for_anim = splash_win.clone();
        let splash_for_done = splash_win;

        let changes = RcBlock::new(move |ctx: NonNull<NSAnimationContext>| {
            // SAFETY: AppKit 在动画组回调内传入当前有效的 `NSAnimationContext`。
            unsafe {
                ctx.as_ref().setDuration(SPLASH_FADE_DURATION_SEC);
            }
            if let Ok(p) = main_win_for_anim.ns_window()
                && !p.is_null()
            {
                // SAFETY: 位于 macOS 主线程且 `main_win_for_anim` 存活。
                let main_ns: &NSWindow = unsafe { &*(p as *const NSWindow) };
                main_ns.animator().setAlphaValue(1.0);
            }
            splash_for_anim.animator().setAlphaValue(0.0);
        });
        let completion = RcBlock::new(move || {
            splash_for_done.orderOut(None);
            if let Ok(p) = main_win_for_done.ns_window()
                && !p.is_null()
            {
                // SAFETY: 动画完成回调位于 macOS 主线程，兜底确保主窗口完全不透明。
                let main_ns: &NSWindow = unsafe { &*(p as *const NSWindow) };
                main_ns.setAlphaValue(1.0);
            }
        });
        NSAnimationContext::runAnimationGroup_completionHandler(&changes, Some(&completion));
    });
}

/// 在 Windows 上展示大屏主窗口，短等 DWM 换帧后销毁小屏启动窗口（幂等，重复调用安全跳过）。
#[cfg(target_os = "windows")]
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

/// Linux 平台无独立启动卡，空实现。
#[cfg(target_os = "linux")]
pub async fn dismiss_main_window_splash(_app: tauri::AppHandle, _immediate: bool) {}

/// 在启动切换尚未完成就被托盘/Dock 唤起时，立即收起小屏卡并恢复主窗口可见不透明态。
#[cfg(target_os = "macos")]
pub fn ensure_main_window_restored(app: &tauri::AppHandle) {
    use objc2::rc::Retained;
    use objc2_app_kit::NSWindow;

    let app_for_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        let state = app_for_main.state::<StartupSplashState>();
        let ptr = state.splash_window_ptr.swap(0, Ordering::SeqCst);
        if ptr != 0
            && let Some(splash_win) = unsafe {
                // SAFETY: `ptr` 由本模块在主线程通过 `Retained::into_raw` 创建，且原子置零保证仅释放一次。
                Retained::from_raw(ptr as *mut NSWindow)
            }
        {
            splash_win.orderOut(None);
        }
        restore_main_window_presentation(&app_for_main, true);
    });
}

/// Windows 托盘唤起时立即置位并销毁仍存活的小屏启动窗口。
#[cfg(target_os = "windows")]
pub fn ensure_main_window_restored(app: &tauri::AppHandle) {
    let state = app.state::<StartupSplashState>();
    state.active.store(false, Ordering::SeqCst);
    if let Some(splash_win) = app.get_webview_window("splash") {
        let _ = splash_win.destroy();
    }
}

/// 主窗口销毁时回收尚未关闭的小屏启动卡，避免快速退出造成引用泄漏。
#[cfg(target_os = "macos")]
pub fn cleanup_splash_on_destroy(app: &tauri::AppHandle) {
    use objc2::rc::Retained;
    use objc2_app_kit::NSWindow;

    let app_for_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        let state = app_for_main.state::<StartupSplashState>();
        let ptr = state.splash_window_ptr.swap(0, Ordering::SeqCst);
        if ptr != 0
            && let Some(splash_win) = unsafe {
                // SAFETY: `ptr` 由本模块在主线程通过 `Retained::into_raw` 创建，且原子置零保证仅释放一次。
                Retained::from_raw(ptr as *mut NSWindow)
            }
        {
            splash_win.orderOut(None);
        }
    });
}

/// Windows 主窗口销毁时同步关闭可能残留的小屏启动窗口。
#[cfg(target_os = "windows")]
pub fn cleanup_splash_on_destroy(app: &tauri::AppHandle) {
    let state = app.state::<StartupSplashState>();
    state.active.store(false, Ordering::SeqCst);
    if let Some(splash_win) = app.get_webview_window("splash") {
        let _ = splash_win.destroy();
    }
}

/// Linux 平台空实现。
#[cfg(target_os = "linux")]
pub fn cleanup_splash_on_destroy(_app: &tauri::AppHandle) {}

/// 供前端在主界面首帧合成完成后调用，淡出/销毁小屏启动卡并展示大屏主窗口。
#[tauri::command]
pub async fn dismiss_startup_splash(
    app: tauri::AppHandle,
    immediate: Option<bool>,
) -> Result<(), String> {
    dismiss_main_window_splash(app, immediate.unwrap_or(false)).await;
    Ok(())
}
