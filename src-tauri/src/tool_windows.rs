//! 主窗口/独立工具窗口几何适配、单飞槽位状态机及跨窗口启动载荷调度模块。

use crate::models::{
    AdbToolsWindowLaunch, ApkInspectorWindowLaunch, ProxyWindowLaunch, XlogWindowLaunch,
};
#[cfg(not(target_os = "linux"))]
use crate::portable::cached_portable_data_dir;
use crate::session::{
    self, AdbService, ApkInspectorState, AppState, DeviceToolsState, ProxyInspectorState,
    StorageInspectorState, StorageWindowLaunch, cleanup_apk_inspector_async, cleanup_proxy_async,
    cleanup_storage_snapshots_async,
};
use crate::{tray, xlog};
use std::sync::Arc;

/// 根据窗口标签与有效主题解析原生窗口背景色（用于冷启动防黑屏闪烁与标题栏/底色同步）。
///
/// - 亮色主题：统一返回 `--bg-window` 对应的 `#f2f3f5`（与 `macos_capture.m` 对齐）；
/// - 暗色或暂无法判定：`ios-mirror-*` 窗口返回 `--bg-editor` 对应的 `#1e1f22`，其余窗口返回 `#2b2d30`。
pub(crate) fn resolve_window_bg_color(
    label: &str,
    theme: Option<tauri::Theme>,
) -> tauri::window::Color {
    if theme == Some(tauri::Theme::Light) {
        tauri::window::Color(0xf2, 0xf3, 0xf5, 0xff)
    } else if label.starts_with("ios-mirror-") {
        tauri::window::Color(0x1e, 0x1f, 0x22, 0xff)
    } else {
        tauri::window::Color(0x2b, 0x2d, 0x30, 0xff)
    }
}

/// 同步原生窗口主题（覆盖全部已打开 Webview 窗口及 macOS 原生 iOS 投屏预览窗口，并缓存供新建副窗口冷启复用）。
#[tauri::command]
pub(crate) fn set_window_theme(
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
    for (label, win) in window.app_handle().webview_windows() {
        let _ = win.set_theme(target);
        let effective = target.or_else(|| win.theme().ok());
        let _ = win.set_background_color(Some(resolve_window_bg_color(&label, effective)));
    }
    crate::ios::macos_capture::set_ios_mirror_theme(target);
    Ok(())
}

/// 主窗口默认初始尺寸（逻辑像素）。
pub(crate) const MAIN_WINDOW_INIT_SIZE: (f64, f64) = (1360.0, 860.0);
/// 主窗口默认最小尺寸（逻辑像素）。
pub(crate) const MAIN_WINDOW_MIN_SIZE: (f64, f64) = (900.0, 560.0);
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
pub(crate) fn fit_window_to_work_area(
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
    let should_cleanup = {
        let _guard = slot.lock.lock().await;
        if app.get_webview_window(label).is_none() {
            let mut s = slot.state.lock().await;
            *s = (false, None);
            true
        } else {
            false
        }
    };
    // 释放 slot.lock 后再执行耗时清理（如 ADB 还原代理），避免阻塞用户立即重开窗口
    if should_cleanup {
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
    let effective_theme =
        saved_theme.or_else(|| app.get_webview_window("main").and_then(|w| w.theme().ok()));
    let bg_color = resolve_window_bg_color(spec.label, effective_theme);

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
    // 跟随系统主题时建窗前可能尚未拿到主窗有效外观，建窗后按实际解析主题补齐原生背景色
    if saved_theme.is_none()
        && let Ok(actual) = win.theme()
    {
        let _ = win.set_background_color(Some(resolve_window_bg_color(spec.label, Some(actual))));
    }

    // 显窗前按主窗口所在显示器工作区裁剪尺寸并居中，防止 Windows 小屏/高缩放下超出屏幕或级联偏移
    let main_anchor = app.get_webview_window("main");
    fit_window_to_work_area(&win, main_anchor.as_ref(), spec.init_size, spec.min_size);

    let app_for_close = app.clone();
    let label = spec.label;
    let window_kind = spec.kind;
    win.on_window_event(move |ev| {
        if let tauri::WindowEvent::ThemeChanged(new_theme) = ev {
            let app_c = app_for_close.clone();
            let theme = *new_theme;
            tauri::async_runtime::spawn(async move {
                if let Some(w) = app_c.get_webview_window(label) {
                    let _ =
                        w.set_background_color(Some(resolve_window_bg_color(label, Some(theme))));
                }
            });
            return;
        }
        if let tauri::WindowEvent::CloseRequested { api, .. } = ev {
            let quitting = app_for_close.state::<tray::TrayState>().is_quitting();
            let has_main = app_for_close.get_webview_window("main").is_some();
            if !quitting && has_main {
                match window_kind {
                    ToolWindowKind::Storage => {
                        let storage_st = app_for_close.state::<Arc<StorageInspectorState>>();
                        let dirty = storage_st
                            .storage_kv_dirty
                            .load(std::sync::atomic::Ordering::SeqCst);
                        if dirty {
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
                    ToolWindowKind::NetworkProxy => {
                        if app_for_close
                            .state::<Arc<ProxyInspectorState>>()
                            .is_active_for_close_guard()
                        {
                            api.prevent_close();
                            if let Some(w) = app_for_close.get_webview_window(label) {
                                let _ = w.emit("tool-window-close-requested", ());
                                let _ = w.unminimize();
                                let _ = w.set_focus();
                            }
                            return;
                        }
                    }
                    ToolWindowKind::Xlog => {
                        if app_for_close
                            .state::<xlog::XlogJobRegistry>()
                            .has_active_jobs()
                        {
                            api.prevent_close();
                            if let Some(w) = app_for_close.get_webview_window(label) {
                                let _ = w.emit("tool-window-close-requested", ());
                                let _ = w.unminimize();
                                let _ = w.set_focus();
                            }
                            return;
                        }
                    }
                    ToolWindowKind::ApkInspector => {
                        if app_for_close
                            .state::<Arc<ApkInspectorState>>()
                            .has_active_jobs()
                        {
                            api.prevent_close();
                            if let Some(w) = app_for_close.get_webview_window(label) {
                                let _ = w.emit("tool-window-close-requested", ());
                                let _ = w.unminimize();
                                let _ = w.set_focus();
                            }
                            return;
                        }
                    }
                    ToolWindowKind::AdbTools => {
                        if app_for_close
                            .state::<Arc<DeviceToolsState>>()
                            .has_active_bugreports()
                        {
                            api.prevent_close();
                            if let Some(w) = app_for_close.get_webview_window(label) {
                                let _ = w.emit("tool-window-close-requested", ());
                                let _ = w.unminimize();
                                let _ = w.set_focus();
                            }
                            return;
                        }
                    }
                }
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
pub(crate) fn set_storage_window_dirty(
    storage: tauri::State<'_, Arc<StorageInspectorState>>,
    dirty: bool,
) {
    storage
        .storage_kv_dirty
        .store(dirty, std::sync::atomic::Ordering::SeqCst);
}

/// 关闭独立「应用存储检查器」窗口（仅允许关闭 `storage` 标签窗口）。
#[tauri::command]
pub(crate) fn close_storage_window(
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
pub(crate) async fn take_pending_storage_launch(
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
pub(crate) async fn open_storage_window(
    app: tauri::AppHandle,
    launch: Option<StorageWindowLaunch>,
) -> Result<(), String> {
    open_storage_window_impl(app, launch).await
}

/// 关闭独立「ADB 工具箱」窗口（仅允许关闭 `adb-tools` 标签窗口）。
#[tauri::command]
pub(crate) fn close_adb_tools_window(window: tauri::Window) -> Result<(), String> {
    if window.label() == ADB_TOOLS_WINDOW_SPEC.label {
        window.destroy().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 原子消费独立「ADB 工具箱」窗口创建时暂存的初始目标载荷。
#[tauri::command]
pub(crate) async fn take_pending_adb_tools_launch(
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
pub(crate) async fn open_adb_tools_window(
    app: tauri::AppHandle,
    launch: Option<AdbToolsWindowLaunch>,
) -> Result<(), String> {
    open_adb_tools_window_impl(app, launch).await
}

/// 将指定应用包名投递至主窗口并聚焦，在当前活跃窗格中应用 `package:` 筛选。
#[tauri::command]
pub(crate) fn filter_package_in_main(
    app: tauri::AppHandle,
    package_name: String,
) -> Result<(), String> {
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
pub(crate) fn close_xlog_window(window: tauri::Window) -> Result<(), String> {
    if window.label() == XLOG_WINDOW_SPEC.label {
        window.destroy().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 原子消费独立「Xlog 解密」窗口创建时暂存的初始目标载荷。
#[tauri::command]
pub(crate) async fn take_pending_xlog_launch(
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
pub(crate) async fn open_xlog_window(
    app: tauri::AppHandle,
    launch: Option<XlogWindowLaunch>,
) -> Result<(), String> {
    open_xlog_window_impl(app, launch).await
}

/// 关闭独立「APK 检查器」窗口（仅允许关闭 `apk-inspector` 标签窗口）。
#[tauri::command]
pub(crate) fn close_apk_inspector_window(window: tauri::Window) -> Result<(), String> {
    if window.label() == APK_INSPECTOR_WINDOW_SPEC.label {
        window.destroy().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 原子消费独立「APK 检查器」窗口创建时暂存的初始目标载荷。
#[tauri::command]
pub(crate) async fn take_pending_apk_inspector_launch(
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

/// 关闭独立「网络抓包」窗口（仅允许关闭 `network-proxy` 标签窗口）。
#[tauri::command]
pub(crate) fn close_network_proxy_window(window: tauri::Window) -> Result<(), String> {
    if window.label() == NETWORK_PROXY_WINDOW_SPEC.label {
        window.destroy().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 原子消费独立「网络抓包」窗口挂载时的初始启动目标。
#[tauri::command]
pub(crate) async fn take_pending_proxy_launch(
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
pub(crate) async fn open_network_proxy_window(
    app: tauri::AppHandle,
    launch: Option<ProxyWindowLaunch>,
) -> Result<(), String> {
    open_network_proxy_window_impl(app, launch).await
}

/// 打开或聚焦独立的「APK 检查器 / 反编译」操作系统窗口，并可选投递目标设备/包名/类名载荷。
#[tauri::command]
pub(crate) async fn open_apk_inspector_window(
    app: tauri::AppHandle,
    launch: Option<ApkInspectorWindowLaunch>,
) -> Result<(), String> {
    open_apk_inspector_window_impl(app, launch).await
}

/// 将已解密日志文件路径投递给主窗口并聚焦，在主窗口打开为离线标签页。
#[tauri::command]
pub(crate) async fn open_log_file_in_main(
    app: tauri::AppHandle,
    file_path: String,
) -> Result<(), String> {
    use tauri::{Emitter, Manager};
    let clean = crate::adb::strip_windows_verbatim_prefix_str(file_path.trim()).to_string();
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

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn resolves_window_bg_color_for_themes_and_mirror_windows() {
        assert_eq!(
            resolve_window_bg_color("main", Some(tauri::Theme::Light)),
            tauri::window::Color(0xf2, 0xf3, 0xf5, 0xff)
        );
        assert_eq!(
            resolve_window_bg_color("ios-mirror-abc", Some(tauri::Theme::Light)),
            tauri::window::Color(0xf2, 0xf3, 0xf5, 0xff)
        );
        assert_eq!(
            resolve_window_bg_color("main", Some(tauri::Theme::Dark)),
            tauri::window::Color(0x2b, 0x2d, 0x30, 0xff)
        );
        assert_eq!(
            resolve_window_bg_color("ios-mirror-abc", Some(tauri::Theme::Dark)),
            tauri::window::Color(0x1e, 0x1f, 0x22, 0xff)
        );
        assert_eq!(
            resolve_window_bg_color("storage", None),
            tauri::window::Color(0x2b, 0x2d, 0x30, 0xff)
        );
        assert_eq!(
            resolve_window_bg_color("ios-mirror-abc", None),
            tauri::window::Color(0x1e, 0x1f, 0x22, 0xff)
        );
    }
}
