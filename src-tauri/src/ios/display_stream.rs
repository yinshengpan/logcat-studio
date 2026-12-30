//! CoreDevice `com.apple.coredevice.displayservice` 屏幕流共享枢纽。
//!
//! 为 Windows / Linux 提供免管理员、零 WinTun、零外部依赖的 iOS 原生 **MP4 录屏（HEVC）**
//! 与 **实时只读投屏预览（WebCodecs）**，同一台设备并发开启预览与录屏时复用同一条 RSD/UDP 隧道。

use crate::ios::cache::StdioStopReason;
use crate::ios::hevc_mp4::{HevcAccessUnit, HevcAuAssembler, HevcMp4Writer, HevcParamSets};
use crate::ios::rsd::{RSD_DISPLAY_SERVICE, connect_rsd_stream, open_rsd_for_service};
use crate::ios::{IOS_SERIAL_PREFIX, IosDeviceCache, build_provider, find_usbmuxd_device};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use idevice::services::core_device::display_stream::{
    CallInfoBlob, DisplayServiceClient, RtpPacket, build_screen_audio_offer,
    build_screen_video_offer, build_start_audio_parameters, build_start_video_parameters, rtcp,
};
use idevice::usbmuxd::Connection;
use idevice::{ReadWrite, RsdService};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::{Notify, mpsc, oneshot, watch};

/// Device Hub 在 `startmediastream` 协商中上报的控制器特性掩码。
const CLIENT_SUPPORTED_FEATURES: u64 = 140;
/// 音频流占位端口（设备侧发送端）。
const AUDIO_SENDER_PORT: u16 = 50_000;
/// 视频流占位端口（设备侧发送端）。
const VIDEO_SENDER_PORT: u16 = 50_001;
/// 预览帧推流有界通道容量（背压丢弃非关键帧防内存膨胀）。
const MIRROR_FRAME_QUEUE_CAP: usize = 4;
/// 录屏等待首帧关键帧超时。
const RECORD_FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(4);
/// 单次 `start_media_stream` 协商超时。
const START_STREAM_TIMEOUT: Duration = Duration::from_secs(10);
/// 预览窗口默认竖屏/横屏内容宽度、顶部状态栏高度、初始尺寸与最小尺寸（与 `scrcpy` 及 macOS 保持一致）。
const MIRROR_PORTRAIT_WIDTH: f64 = 360.0;
const MIRROR_LANDSCAPE_WIDTH: f64 = 680.0;
const MIRROR_TOPBAR_HEIGHT: f64 = 32.0;
const MIRROR_WIN_INIT_SIZE: (f64, f64) = (MIRROR_PORTRAIT_WIDTH, 780.0 + MIRROR_TOPBAR_HEIGHT);
const MIRROR_WIN_MIN_SIZE: (f64, f64) = (240.0, 240.0);

/// 推送给只读预览窗口的单帧 HEVC 载荷事件。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IosMirrorFrameEvent {
    pub serial: String,
    pub hub_gen: u64,
    pub frame_seq: u64,
    pub param_gen: u64,
    pub codec: String,
    /// `HEVCDecoderConfigurationRecord` (`hvcC`) Base64（参数集变化或关键帧时附带）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description_b64: Option<String>,
    pub width: u32,
    pub height: u32,
    pub coded_width: u32,
    pub coded_height: u32,
    pub crop_left: u32,
    pub crop_top: u32,
    pub is_keyframe: bool,
    pub timestamp_us: u64,
    /// HVCC 4 字节大端长度前缀编码的单帧数据 Base64。
    pub data_b64: String,
}

/// 推送给只读预览窗口的连接/断线状态事件。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IosMirrorStatusEvent {
    pub serial: String,
    /// `"streaming"` | `"disconnected"` | `"error"`
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

struct CachedKeyframe {
    event: IosMirrorFrameEvent,
}

struct RecorderSink {
    frame_tx: mpsc::Sender<(HevcAccessUnit, Arc<HevcParamSets>)>,
    has_frames: Arc<AtomicBool>,
    write_error: Arc<Mutex<Option<String>>>,
    writer_handle: tokio::task::JoinHandle<Result<HevcMp4Writer, String>>,
    temp_path: PathBuf,
}

#[derive(Clone)]
struct SharedDisplayRsd {
    handle: idevice::tcp::handle::AdapterHandle,
    service_ports: HashMap<String, u16>,
}

struct HubSharedState {
    mirror_active: bool,
    recorder: Option<RecorderSink>,
    rsd_shared: Option<SharedDisplayRsd>,
    last_keyframe: Option<CachedKeyframe>,
    last_error: Option<String>,
    stream_started_at: Instant,
    closed: bool,
}

struct DeviceDisplayHub {
    hub_gen: u64,
    serial: String,
    state: Mutex<HubSharedState>,
    stop_tx: watch::Sender<bool>,
    keyframe_notify: Arc<Notify>,
    /// 锁存退出信号，避免 `Notify::notified()` 未首次 poll 时丢失唤醒。
    done_tx: watch::Sender<bool>,
    /// 记录建链就绪结果（供并发启动的第二个消费方复用）。
    ready_rx: watch::Receiver<Option<Result<(), String>>>,
}

struct DisplayRecordingEntry {
    temp_path: PathBuf,
    finalized: bool,
}

static DISPLAY_HUBS: LazyLock<tokio::sync::Mutex<HashMap<String, Arc<DeviceDisplayHub>>>> =
    LazyLock::new(|| tokio::sync::Mutex::new(HashMap::new()));
static DISPLAY_REC_LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static MIRROR_WINDOW_LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static IOS_DISPLAY_RECORDINGS: LazyLock<Mutex<HashMap<String, DisplayRecordingEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static ACTIVE_DISPLAY_MIRRORS: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));
static ACTIVE_MIRROR_GENS: LazyLock<Mutex<HashMap<String, u64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static MIRROR_GEN_SEQ: AtomicU64 = AtomicU64::new(1);
static HUB_GEN_SEQ: AtomicU64 = AtomicU64::new(1);
static DISPLAY_REC_SEQ: AtomicU64 = AtomicU64::new(1);
static DISPLAY_EXITING: AtomicBool = AtomicBool::new(false);

/// 仅当当前登记的预览窗口世代号匹配 `expected_gen` 时原子移除，避免旧窗口回调误清新窗口状态。
fn claim_mirror_gen(map: &mut HashMap<String, u64>, udid: &str, expected_gen: u64) -> bool {
    if map.get(udid).copied() == Some(expected_gen) {
        map.remove(udid);
        true
    } else {
        false
    }
}

fn get_display_rec_lock(udid: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut map = DISPLAY_REC_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(
        map.entry(udid.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}

fn get_mirror_window_lock(udid: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut map = MIRROR_WINDOW_LOCKS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    Arc::clone(
        map.entry(udid.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}

fn sanitize_window_label_part(udid: &str) -> String {
    udid.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

pub(crate) fn mirror_window_label(udid: &str) -> String {
    format!("ios-mirror-{}", sanitize_window_label_part(udid))
}

fn display_rec_temp_dir_path() -> PathBuf {
    std::env::temp_dir().join(format!(
        "logcat-studio-ios-display-rec-{}",
        std::process::id()
    ))
}

fn ensure_display_rec_temp_dir() -> Result<PathBuf, String> {
    let dir = display_rec_temp_dir_path();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::symlink_metadata(&dir)
            && (meta.file_type().is_symlink() || !meta.file_type().is_dir())
        {
            return Err("Unsafe iOS recording temp directory".to_string());
        }
        std::fs::create_dir_all(&dir).map_err(|e| format!("Failed to create temp dir: {e}"))?;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    {
        if let Ok(meta) = std::fs::symlink_metadata(&dir)
            && (!meta.file_type().is_dir() || crate::host::is_symlink_or_junction(&dir, &meta))
        {
            return Err("Unsafe iOS recording temp directory".to_string());
        }
        std::fs::create_dir_all(&dir).map_err(|e| format!("Failed to create temp dir: {e}"))?;
    }
    Ok(dir)
}

fn snapshot_active_mirrors() -> Vec<String> {
    let mut out: Vec<String> = ACTIVE_DISPLAY_MIRRORS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .cloned()
        .collect();
    out.sort();
    out
}

fn emit_mirror_sessions(app: &AppHandle) {
    let _ = app.emit(
        "ios-mirror-sessions",
        crate::session::media::list_device_screen_mirrors(),
    );
}

fn emit_mirror_status(
    app: &AppHandle,
    udid: &str,
    serial: &str,
    state: &str,
    message: Option<String>,
) {
    let label = mirror_window_label(udid);
    let _ = app.emit_to(
        &label,
        "ios-mirror-status",
        IosMirrorStatusEvent {
            serial: serial.to_string(),
            state: state.to_string(),
            message,
        },
    );
}

/// 按真实视频宽高比自动调整预览窗口大小（竖屏宽 360、横屏宽 680，含顶部 32px 状态栏补偿）。
/// 根据视频宽高、可用工作区与垂直非画面占用（顶部工具栏 + macOS `FullSizeContentView` 标题栏）
/// 计算投屏窗口应设置的精确逻辑尺寸 `(final_w, final_h, final_outer_w, final_outer_h)`。
fn compute_mirror_window_logical_size(
    vid_w: u32,
    vid_h: u32,
    work_w: f64,
    work_h: f64,
    chrome_w: f64,
    extra_outer_h: f64,
    vertical_overhead: f64,
) -> (f64, f64, f64, f64) {
    let max_w = (work_w * 0.82)
        .min((work_w - chrome_w - 16.0).max(MIRROR_WIN_MIN_SIZE.0))
        .max(MIRROR_WIN_MIN_SIZE.0);
    let min_stage_h = (MIRROR_WIN_MIN_SIZE.1 - vertical_overhead).max(1.0);
    let max_h = (work_h * 0.82 - extra_outer_h - vertical_overhead)
        .min((work_h - extra_outer_h - vertical_overhead - 16.0).max(min_stage_h))
        .max(min_stage_h);
    let ratio = vid_h as f64 / vid_w as f64;
    let base_w = if vid_w > vid_h {
        MIRROR_LANDSCAPE_WIDTH
    } else {
        MIRROR_PORTRAIT_WIDTH
    };
    let mut target_w = base_w.min(max_w);
    let mut target_h = target_w * ratio;
    if target_h > max_h {
        target_h = max_h;
        target_w = target_h / ratio;
    }
    if target_w < MIRROR_WIN_MIN_SIZE.0 {
        target_w = MIRROR_WIN_MIN_SIZE.0;
        target_h = (target_w * ratio).min(max_h);
    }
    if target_h < min_stage_h {
        target_h = min_stage_h;
        target_w = (target_h / ratio).min(max_w);
    }

    let mut final_stage_w = target_w.round();
    let mut final_stage_h = (final_stage_w * ratio).round();
    if final_stage_h > max_h {
        final_stage_h = max_h.floor().max(min_stage_h);
        final_stage_w = (final_stage_h / ratio)
            .round()
            .clamp(MIRROR_WIN_MIN_SIZE.0, max_w);
    }

    let final_w = final_stage_w;
    let final_h = (final_stage_h + vertical_overhead).round();
    let final_outer_w = final_w + chrome_w;
    let final_outer_h = final_h + extra_outer_h;
    (final_w, final_h, final_outer_w, final_outer_h)
}

/// 返回 `true` 表示窗口已存在并已发起尺寸调整。
fn resize_mirror_window_for_aspect(
    app: &AppHandle,
    label: &str,
    vid_w: u32,
    vid_h: u32,
    stage_height: Option<f64>,
) -> bool {
    if vid_w == 0 || vid_h == 0 {
        return false;
    }
    let Some(win) = app.get_webview_window(label) else {
        return false;
    };
    let (work_x, work_y, work_w, work_h, safe_scale) = win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| win.primary_monitor().ok().flatten())
        .map(|m| {
            let scale = m.scale_factor();
            let safe_scale = if scale.is_finite() && scale > 0.0 {
                scale
            } else {
                1.0
            };
            let area = m.work_area();
            (
                f64::from(area.position.x) / safe_scale,
                f64::from(area.position.y) / safe_scale,
                f64::from(area.size.width) / safe_scale,
                f64::from(area.size.height) / safe_scale,
                safe_scale,
            )
        })
        .unwrap_or((0.0, 0.0, 1440.0, 900.0, 1.0));

    let inner_size_opt = win.inner_size().ok();
    let (raw_chrome_w, raw_chrome_h) = match (win.outer_size(), inner_size_opt) {
        (Ok(outer), Some(inner)) => (
            (f64::from(outer.width.saturating_sub(inner.width)) / safe_scale).min(80.0),
            (f64::from(outer.height.saturating_sub(inner.height)) / safe_scale).min(80.0),
        ),
        _ => (0.0, 0.0),
    };
    let (chrome_w, chrome_h) = if raw_chrome_h > 0.0 {
        (raw_chrome_w, raw_chrome_h)
    } else if cfg!(target_os = "macos") {
        (0.0, 0.0)
    } else {
        (16.0, 40.0)
    };

    // macOS 上 Tauri v2 对 TitleBarStyle::Visible 默认启用 FullSizeContentView：
    // inner_size/set_size 包含系统标题栏高度（~28–32pt），因此优先用前端实测 stage_height 自校准，
    // 并收紧上界避免窗口异步 resize 瞬间因 inner_size 与旧 stage_height 错配算出异常偏移。
    let measured_overhead = stage_height
        .filter(|h| h.is_finite() && *h > 0.0)
        .zip(inner_size_opt)
        .map(|(sh, inner)| f64::from(inner.height) / safe_scale - sh)
        .filter(|ov| *ov >= MIRROR_TOPBAR_HEIGHT - 2.0 && *ov <= MIRROR_TOPBAR_HEIGHT + 44.0);

    let (vertical_overhead, extra_outer_h) = if let Some(ov) = measured_overhead {
        (ov, raw_chrome_h)
    } else if cfg!(target_os = "macos") && raw_chrome_h == 0.0 {
        (MIRROR_TOPBAR_HEIGHT + 32.0, 0.0)
    } else {
        (MIRROR_TOPBAR_HEIGHT, chrome_h)
    };

    let (final_w, final_h, final_outer_w, final_outer_h) = compute_mirror_window_logical_size(
        vid_w,
        vid_h,
        work_w,
        work_h,
        chrome_w,
        extra_outer_h,
        vertical_overhead,
    );

    let desired_pos = match (win.outer_position(), win.outer_size()) {
        (Ok(pos), Ok(cur_outer)) => {
            let final_outer_w_px = (final_outer_w * safe_scale).round() as i64;
            let final_outer_h_px = (final_outer_h * safe_scale).round() as i64;
            let (wx, wy, ww, wh) = win
                .current_monitor()
                .ok()
                .flatten()
                .or_else(|| win.primary_monitor().ok().flatten())
                .map(|m| {
                    let a = m.work_area();
                    (
                        i64::from(a.position.x),
                        i64::from(a.position.y),
                        i64::from(a.size.width),
                        i64::from(a.size.height),
                    )
                })
                .unwrap_or((
                    (work_x * safe_scale).round() as i64,
                    (work_y * safe_scale).round() as i64,
                    (work_w * safe_scale).round() as i64,
                    (work_h * safe_scale).round() as i64,
                ));
            let center_x = i64::from(pos.x) + i64::from(cur_outer.width) / 2;
            let center_y = i64::from(pos.y) + i64::from(cur_outer.height) / 2;
            let max_pos_x = wx + (ww - final_outer_w_px).max(0);
            let max_pos_y = wy + (wh - final_outer_h_px).max(0);
            Some((
                (center_x - final_outer_w_px / 2).clamp(wx, max_pos_x) as i32,
                (center_y - final_outer_h_px / 2).clamp(wy, max_pos_y) as i32,
            ))
        }
        _ => None,
    };

    // 先将窗口外框预定位到可容纳新尺寸的工作区范围内（物理像素坐标，兼容混合 DPI），
    // Linux Wayland 不支持客户端 set_position，仅非 Linux 平台调用。
    #[cfg(not(target_os = "linux"))]
    if let Some((px, py)) = desired_pos {
        let _ = win.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
            px, py,
        )));
    }
    let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
        final_w, final_h,
    )));
    #[cfg(not(target_os = "linux"))]
    if let Some((px, py)) = desired_pos {
        let _ = win.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
            px, py,
        )));
    }
    #[cfg(target_os = "linux")]
    let _ = desired_pos;
    true
}

/// 返回指定设备当前是否存在活跃的 CoreDevice `displayservice` 共享枢纽。
pub(crate) async fn is_display_hub_active(udid: &str) -> bool {
    let hub_opt = { DISPLAY_HUBS.lock().await.get(udid).cloned() };
    hub_opt.is_some_and(|h| !h.state.lock().unwrap_or_else(|e| e.into_inner()).closed)
}

/// 返回当前处于打开状态的 CoreDevice 投屏预览窗口设备序列号列表（带 `ios://` 前缀）。
pub(crate) fn list_active_display_mirrors() -> Vec<String> {
    snapshot_active_mirrors()
}

/// 瞬时检查指定设备当前是否存在活跃的 CoreDevice `displayservice` 录屏会话。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn has_active_display_recording(udid: &str) -> bool {
    IOS_DISPLAY_RECORDINGS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains_key(udid)
}

/// 若目标设备存在活跃的 CoreDevice 屏幕流共享枢纽，则在其 `jktcp` 隧道上并发复用一条指定 RSD 服务流。
///
/// 返回 `Ok(None)` 表示当前无活跃屏幕流，调用方应走独立隧道流程；
/// 切勿对复用所得的 `AdapterHandle` 调用 `close()`，只需 drop 返回的 `StreamHandle` 即可仅释放该子连接。
pub(crate) async fn try_connect_rsd_service_on_active_hub(
    udid: &str,
    service_name: &str,
    short_label: &str,
) -> Result<Option<Box<dyn ReadWrite>>, String> {
    let Some(hub) = DISPLAY_HUBS.lock().await.get(udid).cloned() else {
        return Ok(None);
    };
    let mut rx = hub.ready_rx.clone();
    let ready_res = tokio::time::timeout(crate::ios::rsd::TUNNEL_CONNECT_TIMEOUT, async {
        loop {
            if let Some(status) = rx.borrow().clone() {
                return status;
            }
            if rx.changed().await.is_err() {
                return Err("display stream closed".to_string());
            }
        }
    })
    .await;
    if !matches!(ready_res, Ok(Ok(()))) {
        return Ok(None);
    }

    let shared_opt = {
        let st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.closed {
            None
        } else {
            st.rsd_shared.clone()
        }
    };
    let Some(shared) = shared_opt else {
        return Ok(None);
    };
    let Some(port) = shared.service_ports.get(service_name).copied() else {
        return Err(format!("ERR_CODE:IOS_SERVICE_UNSUPPORTED|{short_label}"));
    };

    use idevice::provider::RsdProvider;
    let mut handle = shared.handle;
    let stream = tokio::time::timeout(
        crate::ios::rsd::TUNNEL_CONNECT_TIMEOUT,
        handle.connect_to_service_port(port),
    )
    .await
    .map_err(|_| {
        crate::ios::rsd::format_tunnel_unavailable("Timed out opening shared RSD service")
    })?
    .map_err(|e| {
        crate::ios::rsd::map_ios_idevice_error(&e, "Failed to open shared CoreDevice service")
    })?;
    Ok(Some(stream))
}

/// 确保目标设备的共享 CoreDevice `displayservice` 会话已建立并就绪。
async fn ensure_display_hub(
    app: &AppHandle,
    cache: &Arc<IosDeviceCache>,
    udid: &str,
) -> Result<Arc<DeviceDisplayHub>, String> {
    cache.ensure_allowed()?;
    let existing = { DISPLAY_HUBS.lock().await.get(udid).cloned() };
    if let Some(hub) = existing {
        let mut rx = hub.ready_rx.clone();
        let wait_res = loop {
            if let Some(status) = rx.borrow().clone() {
                break status;
            }
            if rx.changed().await.is_err() {
                break Err("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|display stream closed".to_string());
            }
        };
        if wait_res.is_ok() {
            let alive = !hub.state.lock().unwrap_or_else(|e| e.into_inner()).closed;
            if alive {
                return Ok(hub);
            }
        }
        // 旧会话已失效，清理后重建
        let mut hubs = DISPLAY_HUBS.lock().await;
        if hubs.get(udid).is_some_and(|h| Arc::ptr_eq(h, &hub)) {
            hubs.remove(udid);
        }
    }

    let dev = find_usbmuxd_device(cache, udid).await?;
    if matches!(dev.connection_type, Connection::Network(_)) {
        return Err("ERR_CODE:IOS_REQUIRES_USB".to_string());
    }

    let (stop_tx, stop_rx) = watch::channel(false);
    let (ready_tx, ready_rx) = watch::channel::<Option<Result<(), String>>>(None);
    let serial = format!("{IOS_SERIAL_PREFIX}{udid}");
    let hub = Arc::new(DeviceDisplayHub {
        hub_gen: HUB_GEN_SEQ.fetch_add(1, Ordering::Relaxed),
        serial: serial.clone(),
        state: Mutex::new(HubSharedState {
            mirror_active: false,
            recorder: None,
            rsd_shared: None,
            last_keyframe: None,
            last_error: None,
            stream_started_at: Instant::now(),
            closed: false,
        }),
        stop_tx,
        keyframe_notify: Arc::new(Notify::new()),
        done_tx: watch::channel(false).0,
        ready_rx,
    });

    // 入表前短暂持锁防止同设备并发建双会话
    {
        let mut hubs = DISPLAY_HUBS.lock().await;
        if let Some(race_hub) = hubs.get(udid).cloned() {
            drop(hubs);
            let mut rx = race_hub.ready_rx.clone();
            loop {
                if let Some(status) = rx.borrow().clone() {
                    status?;
                    return Ok(race_hub);
                }
                if rx.changed().await.is_err() {
                    return Err("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|display stream closed".to_string());
                }
            }
        }
        hubs.insert(udid.to_string(), Arc::clone(&hub));
    }

    let hub_task = Arc::clone(&hub);
    let cache_task = Arc::clone(cache);
    let app_task = app.clone();
    let udid_task = udid.to_string();
    tauri::async_runtime::spawn(async move {
        run_display_hub_task(app_task, cache_task, udid_task, hub_task, stop_rx, ready_tx).await;
    });

    let mut rx = hub.ready_rx.clone();
    let init_res = loop {
        if let Some(status) = rx.borrow().clone() {
            break status;
        }
        if rx.changed().await.is_err() {
            break Err("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|display stream closed".to_string());
        }
    };
    if let Err(err) = init_res {
        let mut hubs = DISPLAY_HUBS.lock().await;
        if hubs.get(udid).is_some_and(|h| Arc::ptr_eq(h, &hub)) {
            hubs.remove(udid);
        }
        return Err(err);
    }
    Ok(hub)
}

/// 若该设备既无活跃预览也无活跃录屏，通知共享枢纽优雅停止并等待回收。
async fn stop_hub_if_idle(udid: &str) {
    let hub_opt = {
        let mut hubs = DISPLAY_HUBS.lock().await;
        let should_stop = hubs.get(udid).is_some_and(|h| {
            let st = h.state.lock().unwrap_or_else(|e| e.into_inner());
            !st.mirror_active && st.recorder.is_none()
        });
        if should_stop { hubs.remove(udid) } else { None }
    };
    if let Some(hub) = hub_opt {
        let mut done_rx = hub.done_tx.subscribe();
        let _ = hub.stop_tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(3), done_rx.wait_for(|&d| d)).await;
    }
}

/// CoreDevice `displayservice` 后台收发循环：建立 RSD 隧道、协商 AVConference 会话、解包 HEVC 并分发。
async fn run_display_hub_task(
    app: AppHandle,
    cache: Arc<IosDeviceCache>,
    udid: String,
    hub: Arc<DeviceDisplayHub>,
    mut stop_rx: watch::Receiver<bool>,
    ready_tx: watch::Sender<Option<Result<(), String>>>,
) {
    // 通过 per-device tunnel_lock 协调并等待 stdio 泵关闭，避免双 CoreDeviceProxy 互顶
    let tunnel_lock = cache.tunnel_lock(&udid);
    let _tunnel_guard = tunnel_lock.lock().await;
    cache
        .stop_stdio_for_device_and_wait(
            &udid,
            Duration::from_millis(1500),
            StdioStopReason::PreemptedByTunnel,
        )
        .await;

    let dev = match find_usbmuxd_device(&cache, &udid).await {
        Ok(d) => d,
        Err(e) => {
            finish_hub_with_error(&app, &hub, &udid, Some(&ready_tx), e).await;
            return;
        }
    };
    if matches!(dev.connection_type, Connection::Network(_)) {
        finish_hub_with_error(
            &app,
            &hub,
            &udid,
            Some(&ready_tx),
            "ERR_CODE:IOS_REQUIRES_USB".to_string(),
        )
        .await;
        return;
    }
    let provider = build_provider(&dev);

    let mut session = match open_rsd_for_service(
        &cache,
        &provider,
        RSD_DISPLAY_SERVICE,
        "displayservice",
    )
    .await
    {
        Ok(s) => s,
        Err(e) => {
            finish_hub_with_error(&app, &hub, &udid, Some(&ready_tx), e).await;
            return;
        }
    };

    {
        let service_ports: HashMap<String, u16> = session
            .handshake
            .services
            .iter()
            .map(|(k, v)| (k.clone(), v.port))
            .collect();
        let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
        st.rsd_shared = Some(SharedDisplayRsd {
            handle: session.handle.clone(),
            service_ports,
        });
    }

    let stream = match connect_rsd_stream(&mut session, RSD_DISPLAY_SERVICE).await {
        Ok(s) => s,
        Err(e) => {
            session.close().await;
            finish_hub_with_error(
                &app,
                &hub,
                &udid,
                Some(&ready_tx),
                format!("ERR_CODE:IOS_SERVICE_UNSUPPORTED|displayservice ({e})"),
            )
            .await;
            return;
        }
    };

    let mut client =
        match <DisplayServiceClient<Box<dyn ReadWrite>> as RsdService>::from_stream(stream).await {
            Ok(c) => c,
            Err(e) => {
                session.close().await;
                finish_hub_with_error(
                    &app,
                    &hub,
                    &udid,
                    Some(&ready_tx),
                    format!("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|displayservice init failed: {e}"),
                )
                .await;
                return;
            }
        };

    let audio_udp = match session.handle.bind_udp(0).await {
        Ok(u) => u,
        Err(e) => {
            session.close().await;
            finish_hub_with_error(
                &app,
                &hub,
                &udid,
                Some(&ready_tx),
                format!("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|bind_udp(audio) failed: {e}"),
            )
            .await;
            return;
        }
    };
    let video_udp = match session.handle.bind_udp(0).await {
        Ok(u) => u,
        Err(e) => {
            session.close().await;
            finish_hub_with_error(
                &app,
                &hub,
                &udid,
                Some(&ready_tx),
                format!("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|bind_udp(video) failed: {e}"),
            )
            .await;
            return;
        }
    };

    let receiver_ip = session.handle.host_ip().to_string();
    let sender_ip = session.handle.peer_ip().to_string();
    let audio_receiver_port = audio_udp.local_port();
    let video_receiver_port = video_udp.local_port();

    let call_info = CallInfoBlob {
        call_id: 0,
        client_version: 1,
        device_type: "Mac17,7".into(),
        framework_version: "2205.3.1".into(),
        os_version: "25F71".into(),
        device_name: None,
        audio_device_uid: None,
    };
    let client_session_id = uuid::Uuid::new_v4();
    let audio_call_id = uuid::Uuid::new_v4().to_string().to_uppercase();
    let audio_offer = match build_screen_audio_offer(&audio_call_id, &call_info) {
        Ok(o) => o,
        Err(e) => {
            session.close().await;
            finish_hub_with_error(
                &app,
                &hub,
                &udid,
                Some(&ready_tx),
                format!("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|audio offer failed: {e}"),
            )
            .await;
            return;
        }
    };
    let audio_params = build_start_audio_parameters(
        &receiver_ip,
        audio_receiver_port,
        &sender_ip,
        AUDIO_SENDER_PORT,
        audio_offer,
        CLIENT_SUPPORTED_FEATURES,
        client_session_id,
    );
    if let Err(e) = tokio::time::timeout(
        START_STREAM_TIMEOUT,
        client.start_media_stream(audio_params),
    )
    .await
    .map_err(|_| "timeout".to_string())
    .and_then(|r| r.map_err(|err| err.to_string()))
    {
        session.close().await;
        finish_hub_with_error(
            &app,
            &hub,
            &udid,
            Some(&ready_tx),
            format!("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|audio startMediaStream failed: {e}"),
        )
        .await;
        return;
    }

    let video_call_id = uuid::Uuid::new_v4().to_string().to_uppercase();
    let our_ssrc = uuid::Uuid::new_v4().as_u128() as u32;
    let video_offer = match build_screen_video_offer(&video_call_id, &call_info, our_ssrc) {
        Ok(o) => o,
        Err(e) => {
            let _ = client.stop_media_stream().await;
            session.close().await;
            finish_hub_with_error(
                &app,
                &hub,
                &udid,
                Some(&ready_tx),
                format!("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|video offer failed: {e}"),
            )
            .await;
            return;
        }
    };
    let video_params = build_start_video_parameters(
        &receiver_ip,
        video_receiver_port,
        &sender_ip,
        VIDEO_SENDER_PORT,
        video_offer,
        CLIENT_SUPPORTED_FEATURES,
        1,
        client_session_id,
    );
    let video_answer = match tokio::time::timeout(
        START_STREAM_TIMEOUT,
        client.start_media_stream(video_params),
    )
    .await
    .map_err(|_| "timeout".to_string())
    .and_then(|r| r.map_err(|err| err.to_string()))
    {
        Ok(resp) => resp,
        Err(e) => {
            let _ = client.stop_media_stream().await;
            session.close().await;
            finish_hub_with_error(
                &app,
                &hub,
                &udid,
                Some(&ready_tx),
                format!("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|video startMediaStream failed: {e}"),
            )
            .await;
            return;
        }
    };
    // 解析 negotiatorAnswer 确认协商出的 HEVC RTP Payload Type（默认 100），避免非 HEVC 包破坏序列号追踪
    let mut negotiated_hevc_pt: u8 = 100;
    if let Some(raw_ans) = video_answer
        .as_dictionary()
        .and_then(|d| d.get("negotiatorAnswer"))
        .and_then(|v| v.as_data())
        && let Ok(blob) =
            idevice::services::core_device::display_stream::parse_answer_media_blob(raw_ans)
    {
        let mut found_hevc = None;
        let mut saw_any_payload = false;
        for sg in &blob.stream_groups {
            for p in &sg.payloads {
                saw_any_payload = true;
                if (p.codec_type == 1 || p.rtp_payload == 100) && p.rtp_payload <= 127 {
                    found_hevc = Some(p.rtp_payload as u8);
                    break;
                }
            }
            if found_hevc.is_some() {
                break;
            }
        }
        if let Some(pt) = found_hevc {
            negotiated_hevc_pt = pt;
        } else if saw_any_payload {
            let _ = client.stop_media_stream().await;
            session.close().await;
            finish_hub_with_error(
                &app,
                &hub,
                &udid,
                Some(&ready_tx),
                "ERR_CODE:IOS_SERVICE_UNSUPPORTED|displayservice_non_hevc".to_string(),
            )
            .await;
            return;
        }
    }

    let _ = ready_tx.send(Some(Ok(())));
    emit_mirror_status(&app, &udid, &hub.serial, "streaming", None);

    // 独立异步定向发送通道：仅推送给对应预览窗口，防止无关 WebView 序列化与洪泛
    let (mirror_tx, mut mirror_rx) = mpsc::channel::<IosMirrorFrameEvent>(MIRROR_FRAME_QUEUE_CAP);
    let app_emit = app.clone();
    let target_label = mirror_window_label(&udid);
    let target_label_emit = target_label.clone();
    let emit_task = tauri::async_runtime::spawn(async move {
        let mut last_resized_dims: Option<(u32, u32)> = None;
        while let Some(ev) = mirror_rx.recv().await {
            if ev.width > 0
                && ev.height > 0
                && last_resized_dims != Some((ev.width, ev.height))
                && resize_mirror_window_for_aspect(
                    &app_emit,
                    &target_label_emit,
                    ev.width,
                    ev.height,
                    None,
                )
            {
                last_resized_dims = Some((ev.width, ev.height));
            }
            let _ = app_emit.emit_to(&target_label_emit, "ios-mirror-frame", ev);
        }
    });

    let cname = format!("logcat-studio@{receiver_ip}");
    let mut assembler = HevcAuAssembler::new();
    let mut media_ssrc: u32 = 0;
    let mut sent_ssrc_kf = false;
    let mut last_lsr: u32 = 0;
    let mut base_seq: Option<u16> = None;
    let mut highest_seq: u16 = 0;
    let mut seq_cycles: u32 = 0;
    let mut audio_open = true;
    let mut frame_counter: u16 = 0;
    let mut mirror_frame_seq: u64 = 0;
    let mut last_drop_kf_req: Option<Instant> = None;
    let mut fir_seq: u8 = 0;
    let mut last_sent_param_gen: u64 = 0;
    let mut rtcp_peer_port: u16 = VIDEO_SENDER_PORT;
    let start_instant = Instant::now();
    let mut last_rx_at = Instant::now();

    let mut rctl_tick = tokio::time::interval(Duration::from_millis(50));
    rctl_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut liveness_tick = tokio::time::interval(Duration::from_secs(1));
    liveness_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut keyframe_tick = tokio::time::interval(Duration::from_millis(1200));
    keyframe_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let mut disconnect_err: Option<String> = None;

    // 建链后立即发一次 PLI/FIR 请求关键帧，加快首帧出画面与 MP4 起录
    let init_kf = rtcp::build_keyframe_request(our_ssrc, &cname, media_ssrc, &[], fir_seq);
    fir_seq = fir_seq.wrapping_add(1);
    let _ = video_udp.send_to(rtcp_peer_port, init_kf).await;

    loop {
        if *stop_rx.borrow()
            || !cache.is_effective_enabled()
            || DISPLAY_EXITING.load(Ordering::Acquire)
        {
            break;
        }
        tokio::select! {
            _ = stop_rx.changed() => {
                if *stop_rx.borrow() {
                    break;
                }
            }
            _ = hub.keyframe_notify.notified() => {
                let blocks = build_report_blocks(media_ssrc, last_lsr, seq_cycles | u32::from(highest_seq));
                let kf = rtcp::build_keyframe_request(our_ssrc, &cname, media_ssrc, &blocks, fir_seq);
                fir_seq = fir_seq.wrapping_add(1);
                let _ = video_udp.send_to(rtcp_peer_port, kf).await;
            }
            _ = rctl_tick.tick() => {
                let clock_ms = (start_instant.elapsed().as_millis() & 0xFFFF) as u16;
                let rel_seq = base_seq.map(|b| highest_seq.wrapping_sub(b)).unwrap_or(0);
                let rctl = rtcp::build_rctl(our_ssrc, clock_ms, frame_counter, rel_seq);
                let _ = video_udp.send_to(rtcp_peer_port, rctl).await;
            }
            _ = liveness_tick.tick() => {
                // 自愈兜底：若仅剩投屏引用但对应预览窗口已不存在，主动释放 Hub 防止长期占用隧道
                if !DISPLAY_EXITING.load(Ordering::Acquire) {
                    let orphan_mirror = {
                        let st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                        st.mirror_active
                            && st.recorder.is_none()
                            && st.stream_started_at.elapsed() >= Duration::from_secs(2)
                    };
                    if orphan_mirror && app.get_webview_window(&target_label).is_none() {
                        {
                            let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                            st.mirror_active = false;
                        }
                        ACTIVE_MIRROR_GENS
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&udid);
                        ACTIVE_DISPLAY_MIRRORS
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&hub.serial);
                        emit_mirror_sessions(&app);
                        break;
                    }
                }
                let blocks = build_report_blocks(media_ssrc, last_lsr, seq_cycles | u32::from(highest_seq));
                let live = rtcp::build_liveness(our_ssrc, &cname, &blocks);
                let _ = video_udp.send_to(rtcp_peer_port, live).await;
                if last_rx_at.elapsed() >= Duration::from_secs(6)
                    && find_usbmuxd_device(&cache, &udid).await.is_err()
                {
                    disconnect_err = Some("ERR_CODE:IOS_DEVICE_NOT_CONNECTED".to_string());
                    break;
                }
            }
            _ = keyframe_tick.tick() => {
                let needs_kf = {
                    let st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.last_keyframe.is_none()
                        || st
                            .recorder
                            .as_ref()
                            .is_some_and(|r| !r.has_frames.load(Ordering::Acquire))
                };
                if needs_kf {
                    let blocks = build_report_blocks(media_ssrc, last_lsr, seq_cycles | u32::from(highest_seq));
                    let kf = rtcp::build_keyframe_request(our_ssrc, &cname, media_ssrc, &blocks, fir_seq);
                    fir_seq = fir_seq.wrapping_add(1);
                    let _ = video_udp.send_to(rtcp_peer_port, kf).await;
                }
            }
            audio_res = audio_udp.recv(), if audio_open => {
                match audio_res {
                    Ok(_dg) => last_rx_at = Instant::now(),
                    Err(_) => audio_open = false,
                }
            }
            video_res = video_udp.recv() => {
                match video_res {
                    Ok(dg) => {
                        last_rx_at = Instant::now();
                        if dg.source_port != 0 {
                            rtcp_peer_port = dg.source_port;
                        }
                        if rtcp::is_rtcp(&dg.data) {
                            if let Some(sr) = rtcp::SenderReport::parse_first(&dg.data) {
                                let learned_ssrc = media_ssrc == 0 && sr.ssrc != 0;
                                media_ssrc = sr.ssrc;
                                last_lsr = sr.ntp_middle;
                                if learned_ssrc && !sent_ssrc_kf {
                                    sent_ssrc_kf = true;
                                    let needs_kf = hub
                                        .state
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .last_keyframe
                                        .is_none();
                                    if needs_kf {
                                        let blocks = build_report_blocks(
                                            media_ssrc,
                                            last_lsr,
                                            seq_cycles | u32::from(highest_seq),
                                        );
                                        let kf = rtcp::build_keyframe_request(
                                            our_ssrc, &cname, media_ssrc, &blocks, fir_seq,
                                        );
                                        fir_seq = fir_seq.wrapping_add(1);
                                        let _ = video_udp.send_to(rtcp_peer_port, kf).await;
                                    }
                                }
                            }
                            continue;
                        }
                        let Some(pkt) = RtpPacket::parse(&dg.data) else {
                            continue;
                        };
                        if pkt.payload_type != negotiated_hevc_pt {
                            continue;
                        }
                        if media_ssrc == 0 && pkt.ssrc != 0 {
                            media_ssrc = pkt.ssrc;
                            if !sent_ssrc_kf {
                                sent_ssrc_kf = true;
                                let needs_kf = hub
                                    .state
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .last_keyframe
                                    .is_none();
                                if needs_kf {
                                    let blocks = build_report_blocks(
                                        media_ssrc,
                                        last_lsr,
                                        seq_cycles | u32::from(highest_seq),
                                    );
                                    let kf = rtcp::build_keyframe_request(
                                        our_ssrc, &cname, media_ssrc, &blocks, fir_seq,
                                    );
                                    fir_seq = fir_seq.wrapping_add(1);
                                    let _ = video_udp.send_to(rtcp_peer_port, kf).await;
                                }
                            }
                        }
                        if base_seq.is_none() {
                            base_seq = Some(pkt.sequence_number);
                            highest_seq = pkt.sequence_number;
                        } else if pkt.sequence_number.wrapping_sub(highest_seq) < 0x8000 {
                            if pkt.sequence_number < highest_seq {
                                seq_cycles = seq_cycles.wrapping_add(1 << 16);
                            }
                            highest_seq = pkt.sequence_number;
                        }
                        let aus = assembler.push(
                            pkt.sequence_number,
                            pkt.timestamp,
                            pkt.marker,
                            pkt.payload,
                        );
                        if aus.is_empty() {
                            continue;
                        }

                        for au in aus {
                            let Some(params) = au.params.clone() else {
                                continue;
                            };
                            let ack = rtcp::build_frame_ack(our_ssrc, au.rtp_ts);
                            let _ = video_udp.send_to(rtcp_peer_port, ack).await;
                            frame_counter = frame_counter.wrapping_add(1);
                            let mut emit_ev: Option<IosMirrorFrameEvent> = None;
                            {
                                let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                                if let Some(ref rec) = st.recorder
                                    && rec
                                        .write_error
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .is_none()
                                {
                                    // 仅做非阻塞入队，避免在 hub.state 锁内执行同步磁盘 I/O
                                    let _ = rec.frame_tx.try_send((au.clone(), Arc::clone(&params)));
                                }
                                let attach_desc = au.is_sync || au.param_gen != last_sent_param_gen;
                                if au.is_sync || st.mirror_active {
                                    let desc_b64 = attach_desc.then(|| BASE64.encode(&params.hvcc));
                                    let frame_seq = if st.mirror_active {
                                        mirror_frame_seq = mirror_frame_seq.wrapping_add(1);
                                        mirror_frame_seq
                                    } else {
                                        0
                                    };
                                    let ev = IosMirrorFrameEvent {
                                        serial: hub.serial.clone(),
                                        hub_gen: hub.hub_gen,
                                        frame_seq,
                                        param_gen: params.param_gen,
                                        codec: params.codec_string.clone(),
                                        description_b64: desc_b64,
                                        width: params.sps_info.width,
                                        height: params.sps_info.height,
                                        coded_width: params.sps_info.coded_width,
                                        coded_height: params.sps_info.coded_height,
                                        crop_left: params.sps_info.crop_left,
                                        crop_top: params.sps_info.crop_top,
                                        is_keyframe: au.is_sync,
                                        timestamp_us: start_instant.elapsed().as_micros() as u64,
                                        data_b64: BASE64.encode(&au.hvcc_data),
                                    };
                                    if au.is_sync {
                                        // 缓存事件总是自带 description，供刚打开的预览窗立即初始化解码器
                                        let mut cached_ev = ev.clone();
                                        cached_ev.frame_seq = 0;
                                        if cached_ev.description_b64.is_none() {
                                            cached_ev.description_b64 =
                                                Some(BASE64.encode(&params.hvcc));
                                        }
                                        st.last_keyframe = Some(CachedKeyframe { event: cached_ev });
                                    }
                                    if st.mirror_active {
                                        emit_ev = Some(ev);
                                    }
                                }
                            }
                            if let Some(ev) = emit_ev {
                                let sent = if ev.is_keyframe || mirror_tx.capacity() > 1 {
                                    mirror_tx.try_send(ev).is_ok()
                                } else {
                                    false
                                };
                                if sent {
                                    last_sent_param_gen = params.param_gen;
                                } else if last_drop_kf_req
                                    .is_none_or(|t| t.elapsed() >= Duration::from_millis(400))
                                {
                                    last_drop_kf_req = Some(Instant::now());
                                    hub.keyframe_notify.notify_one();
                                }
                            }
                        }
                    }
                    Err(e) => {
                        disconnect_err = Some(format!("ERR_CODE:IOS_DEVICE_NOT_CONNECTED|{e}"));
                        break;
                    }
                }
            }
        }
    }

    {
        let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
        st.rsd_shared = None;
    }
    drop(mirror_tx);
    let _ = emit_task.await;
    let _ = tokio::time::timeout(Duration::from_millis(800), client.stop_media_stream()).await;
    let _ = tokio::time::timeout(Duration::from_millis(800), session.close()).await;

    let err_msg = disconnect_err.clone();
    let dropped_rec = {
        let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
        st.closed = true;
        if let Some(ref e) = err_msg {
            st.last_error = Some(e.clone());
        }
        st.recorder.take()
    };
    if let Some(rec) = dropped_rec {
        // 断开通道并等待写盘线程自然退出，释放 MP4 文件句柄
        drop(rec.frame_tx);
        if let Ok(Ok(writer)) =
            tokio::time::timeout(Duration::from_millis(500), rec.writer_handle).await
        {
            drop(writer);
        }
        let stale_path = {
            let mut recs = IOS_DISPLAY_RECORDINGS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if recs.get(&udid).is_some_and(|e| !e.finalized) {
                recs.remove(&udid).map(|e| e.temp_path)
            } else {
                None
            }
        };
        let _ = tokio::fs::remove_file(stale_path.unwrap_or(rec.temp_path)).await;
    }
    let was_active_hub = {
        let mut hubs = DISPLAY_HUBS.lock().await;
        if hubs.get(&udid).is_some_and(|h| Arc::ptr_eq(h, &hub)) {
            hubs.remove(&udid);
            true
        } else {
            false
        }
    };
    let intentional_stop = *stop_rx.borrow();
    // 仅当前活跃且非主动停止的枢纽才广播断流状态，避免旧枢纽收尾覆盖新窗口
    if was_active_hub && !intentional_stop {
        if let Some(err) = err_msg {
            emit_mirror_status(&app, &udid, &hub.serial, "error", Some(err));
        } else {
            emit_mirror_status(&app, &udid, &hub.serial, "disconnected", None);
        }
    }
    let _ = hub.done_tx.send(true);
}

fn build_report_blocks(
    media_ssrc: u32,
    last_lsr: u32,
    ext_highest_seq: u32,
) -> Vec<rtcp::ReportBlock> {
    if media_ssrc == 0 {
        return Vec::new();
    }
    vec![rtcp::ReportBlock {
        source_ssrc: media_ssrc,
        highest_seq: ext_highest_seq,
        lsr: last_lsr,
        ..Default::default()
    }]
}

async fn finish_hub_with_error(
    app: &AppHandle,
    hub: &Arc<DeviceDisplayHub>,
    udid: &str,
    ready_tx: Option<&watch::Sender<Option<Result<(), String>>>>,
    err: String,
) {
    {
        let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
        st.closed = true;
        st.last_error = Some(err.clone());
    }
    if let Some(tx) = ready_tx {
        let _ = tx.send(Some(Err(err.clone())));
    }
    let was_active_hub = {
        let mut hubs = DISPLAY_HUBS.lock().await;
        if hubs.get(udid).is_some_and(|h| Arc::ptr_eq(h, hub)) {
            hubs.remove(udid);
            true
        } else {
            false
        }
    };
    if was_active_hub {
        emit_mirror_status(app, udid, &hub.serial, "error", Some(err));
    }
    let _ = hub.done_tx.send(true);
}

/// 开始经 CoreDevice `displayservice` 录制指定 iOS 真机屏幕到临时 `.mp4` 文件。
pub(crate) async fn start_display_screen_record(
    app: &AppHandle,
    cache: &Arc<IosDeviceCache>,
    udid: &str,
) -> Result<(), String> {
    let rec_lock = get_display_rec_lock(udid);
    let _rec_guard = rec_lock.lock().await;
    {
        let recs = IOS_DISPLAY_RECORDINGS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if recs.contains_key(udid) {
            return Err("A recording is already active for this device".to_string());
        }
    }
    let seq = DISPLAY_REC_SEQ.fetch_add(1, Ordering::Relaxed);
    // 在建链前于 blocking 线程准备临时目录与 MP4 写入器，避免建链后失败泄漏 Hub 与 tunnel_lock
    let (temp_path, writer) = tokio::task::spawn_blocking(move || {
        let dir = ensure_display_rec_temp_dir()?;
        let path = dir.join(format!(
            "ios_display_rec_{}_{}_{seq}.mp4",
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        ));
        let writer = HevcMp4Writer::create(&path)?;
        Ok::<(PathBuf, HevcMp4Writer), String>((path, writer))
    })
    .await
    .map_err(|e| format!("Prepare MP4 writer task failed: {e}"))??;

    let hub = match ensure_display_hub(app, cache, udid).await {
        Ok(h) => h,
        Err(e) => {
            drop(writer);
            let _ = tokio::fs::remove_file(&temp_path).await;
            return Err(e);
        }
    };

    let (first_tx, first_rx) = oneshot::channel::<Result<(), String>>();
    let (frame_tx, mut frame_rx) = mpsc::channel::<(HevcAccessUnit, Arc<HevcParamSets>)>(64);
    let has_frames = Arc::new(AtomicBool::new(false));
    let write_error = Arc::new(Mutex::new(None::<String>));
    let has_frames_bg = Arc::clone(&has_frames);
    let write_error_bg = Arc::clone(&write_error);
    let hub_for_writer = Arc::clone(&hub);
    let writer_handle = tokio::task::spawn_blocking(move || {
        let mut w = writer;
        let mut first_tx = Some(first_tx);
        while let Some((au, params)) = frame_rx.blocking_recv() {
            match w.write_access_unit(&au, &params) {
                Ok(true) => {
                    has_frames_bg.store(true, Ordering::Release);
                    if let Some(tx) = first_tx.take() {
                        let _ = tx.send(Ok(()));
                    }
                }
                Ok(false) => {}
                Err(e) => {
                    *write_error_bg.lock().unwrap_or_else(|err| err.into_inner()) = Some(e.clone());
                    {
                        let mut st = hub_for_writer
                            .state
                            .lock()
                            .unwrap_or_else(|err| err.into_inner());
                        st.last_error = Some(e.clone());
                    }
                    if let Some(tx) = first_tx.take() {
                        let _ = tx.send(Err(e.clone()));
                    }
                    return Err(e);
                }
            }
        }
        Ok(w)
    });

    let attach_err = {
        let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.closed {
            Some((
                st.last_error
                    .clone()
                    .unwrap_or_else(|| "ERR_CODE:SCREEN_RECORD_INTERRUPTED".to_string()),
                frame_tx,
                writer_handle,
            ))
        } else if st.recorder.is_some() {
            Some((
                "A recording is already active for this device".to_string(),
                frame_tx,
                writer_handle,
            ))
        } else {
            st.recorder = Some(RecorderSink {
                frame_tx,
                has_frames,
                write_error,
                writer_handle,
                temp_path: temp_path.clone(),
            });
            st.stream_started_at = Instant::now();
            st.last_error = None;
            None
        }
    };
    if let Some((err, frame_tx, writer_handle)) = attach_err {
        // 先关闭帧通道并等待写盘线程释放 MP4 句柄，避免 Windows 删除时出现 ERROR_SHARING_VIOLATION
        drop(frame_tx);
        let _ = tokio::time::timeout(Duration::from_millis(800), writer_handle).await;
        let _ = tokio::fs::remove_file(&temp_path).await;
        stop_hub_if_idle(udid).await;
        return Err(err);
    }
    {
        IOS_DISPLAY_RECORDINGS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                udid.to_string(),
                DisplayRecordingEntry {
                    temp_path: temp_path.clone(),
                    finalized: false,
                },
            );
    }
    // 主动请求一次关键帧加快起录
    hub.keyframe_notify.notify_one();

    match tokio::time::timeout(RECORD_FIRST_FRAME_TIMEOUT, first_rx).await {
        Ok(Ok(Ok(()))) => Ok(()),
        Ok(Ok(Err(e))) => {
            abort_display_recording(udid).await;
            Err(e)
        }
        Ok(Err(_)) => {
            let (closed, err_opt) = {
                let st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                (st.closed, st.last_error.clone())
            };
            if closed || err_opt.is_some() {
                abort_display_recording(udid).await;
                Err(err_opt.unwrap_or_else(|| "ERR_CODE:SCREEN_RECORD_INTERRUPTED".to_string()))
            } else {
                Ok(())
            }
        }
        Err(_) => {
            // 超时但流未出错时允许继续等待，避免静态屏幕下误报启动失败
            let (closed, err_opt) = {
                let st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                (st.closed, st.last_error.clone())
            };
            if closed || err_opt.is_some() {
                abort_display_recording(udid).await;
                Err(err_opt.unwrap_or_else(|| "ERR_CODE:SCREEN_RECORD_INTERRUPTED".to_string()))
            } else {
                Ok(())
            }
        }
    }
}

async fn abort_display_recording(udid: &str) {
    let hub_opt = { DISPLAY_HUBS.lock().await.get(udid).cloned() };
    let mut removed_paths = Vec::new();
    let rec_opt = hub_opt.and_then(|hub| {
        let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
        st.recorder.take()
    });
    if let Some(rec) = rec_opt {
        removed_paths.push(rec.temp_path);
        drop(rec.frame_tx);
        let _ = tokio::time::timeout(Duration::from_millis(800), rec.writer_handle).await;
    }
    if let Some(entry) = IOS_DISPLAY_RECORDINGS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(udid)
    {
        removed_paths.push(entry.temp_path);
    }
    for p in removed_paths {
        let _ = tokio::fs::remove_file(p).await;
    }
    stop_hub_if_idle(udid).await;
}

/// 停止指定 iOS 真机的 `displayservice` 录屏并封尾写入 `moov`，随后校验 MP4 完整性。
pub(crate) async fn finish_display_screen_record(udid: &str) -> Result<(), String> {
    let rec_lock = get_display_rec_lock(udid);
    let _rec_guard = rec_lock.lock().await;
    finish_display_screen_record_locked(udid).await
}

async fn finish_display_screen_record_locked(udid: &str) -> Result<(), String> {
    let (temp_path, already_finalized) = {
        let recs = IOS_DISPLAY_RECORDINGS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(entry) = recs.get(udid) else {
            return Ok(());
        };
        (entry.temp_path.clone(), entry.finalized)
    };
    if already_finalized {
        return Ok(());
    }

    let hub_opt = { DISPLAY_HUBS.lock().await.get(udid).cloned() };
    let rec_opt = hub_opt.and_then(|hub| {
        let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
        st.recorder.take().map(|r| (r, st.last_error.clone()))
    });
    let Some((rec, last_err)) = rec_opt else {
        IOS_DISPLAY_RECORDINGS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(udid);
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err("ERR_CODE:SCREEN_RECORD_INTERRUPTED".to_string());
    };
    // 关闭帧通道等待独立写盘线程排空缓冲并交回 writer
    drop(rec.frame_tx);
    let writer_res = rec
        .writer_handle
        .await
        .map_err(|e| format!("iOS display writer task failed: {e}"))?;
    let recorded_err = rec
        .write_error
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let writer = match (recorded_err, writer_res) {
        (Some(err), _) | (None, Err(err)) => {
            IOS_DISPLAY_RECORDINGS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(udid);
            let _ = tokio::fs::remove_file(&temp_path).await;
            stop_hub_if_idle(udid).await;
            return Err(err);
        }
        (None, Ok(w)) => w,
    };

    let finish_res = tokio::task::spawn_blocking(move || writer.finish())
        .await
        .map_err(|e| format!("Finish iOS display MP4 task failed: {e}"))?;
    if let Err(err) = finish_res {
        IOS_DISPLAY_RECORDINGS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(udid);
        let _ = tokio::fs::remove_file(&temp_path).await;
        stop_hub_if_idle(udid).await;
        return Err(last_err.unwrap_or(err));
    }

    let check_path = temp_path.clone();
    let inspect = tokio::task::spawn_blocking(move || {
        crate::session::media::inspect_mp4_integrity(&check_path)
    })
    .await
    .map_err(|e| format!("Inspect MP4 task failed: {e}"))?;

    stop_hub_if_idle(udid).await;

    match inspect {
        Ok(crate::session::media::Mp4Integrity::Valid { .. }) => {
            if let Some(entry) = IOS_DISPLAY_RECORDINGS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get_mut(udid)
            {
                entry.finalized = true;
            }
            Ok(())
        }
        Ok(invalid) => {
            IOS_DISPLAY_RECORDINGS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(udid);
            let _ = tokio::fs::remove_file(&temp_path).await;
            Err(crate::session::media::format_invalid_recording_error(
                &invalid, "", false, false,
            ))
        }
        Err(e) => {
            IOS_DISPLAY_RECORDINGS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(udid);
            let _ = tokio::fs::remove_file(&temp_path).await;
            Err(e)
        }
    }
}

/// 保存（`save_path = Some`）或放弃清理（`save_path = None`）临时 `.mp4` 录像。
pub(crate) async fn stop_display_screen_record(
    udid: &str,
    save_path: Option<&str>,
) -> Result<(), String> {
    let rec_lock = get_display_rec_lock(udid);
    let _rec_guard = rec_lock.lock().await;
    let target_opt = save_path.map(str::trim).filter(|s| !s.is_empty());
    if let Some(target) = target_opt {
        crate::session::media::validate_recording_save_path(target)?;
        let needs_finalize = IOS_DISPLAY_RECORDINGS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(udid)
            .is_some_and(|e| !e.finalized);
        if needs_finalize {
            finish_display_screen_record_locked(udid).await?;
        }
    }
    let temp_path_opt = IOS_DISPLAY_RECORDINGS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(udid)
        .map(|e| e.temp_path);
    let Some(temp_path) = temp_path_opt else {
        if target_opt.is_none() {
            abort_display_recording(udid).await;
            return Ok(());
        }
        return Err("No active recording for device".to_string());
    };

    if let Some(target) = target_opt {
        let src = temp_path.clone();
        let dst = PathBuf::from(target);
        tokio::task::spawn_blocking(move || {
            if std::fs::rename(&src, &dst).is_err() {
                std::fs::copy(&src, &dst).map_err(|e| format!("Failed to save MP4: {e}"))?;
                let _ = std::fs::remove_file(&src);
            }
            Ok::<(), String>(())
        })
        .await
        .map_err(|e| format!("Save MP4 task failed: {e}"))??;
        Ok(())
    } else {
        abort_display_recording(udid).await;
        let _ = tokio::fs::remove_file(&temp_path).await;
        Ok(())
    }
}

/// 打开或前置聚焦指定 iOS 真机的 WebCodecs 只读投屏预览独立窗口。
pub(crate) async fn open_display_screen_mirror(
    app: &AppHandle,
    cache: &Arc<IosDeviceCache>,
    udid: &str,
    device_label: Option<&str>,
) -> Result<(), String> {
    let win_lock = get_mirror_window_lock(udid);
    let _win_guard = win_lock.lock().await;
    let label = mirror_window_label(udid);
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        let active_hub = {
            DISPLAY_HUBS
                .lock()
                .await
                .get(udid)
                .cloned()
                .filter(|h| !h.state.lock().unwrap_or_else(|e| e.into_inner()).closed)
        };
        if let Some(hub) = active_hub {
            {
                let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                st.mirror_active = true;
            }
            hub.keyframe_notify.notify_one();
            return Ok(());
        }
        // 断线后预览窗口仍在打开状态时自动重建屏幕流会话并恢复推送
        let hub = ensure_display_hub(app, cache, udid).await?;
        let closed = {
            let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.closed {
                true
            } else {
                st.mirror_active = true;
                false
            }
        };
        if closed {
            return Err("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|display stream closed".to_string());
        }
        emit_mirror_status(app, udid, &hub.serial, "streaming", None);
        hub.keyframe_notify.notify_one();
        return Ok(());
    }

    let hub = ensure_display_hub(app, cache, udid).await?;
    {
        let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.closed {
            return Err(st.last_error.clone().unwrap_or_else(|| {
                "ERR_CODE:IOS_TUNNEL_UNAVAILABLE|display stream closed".to_string()
            }));
        }
        st.mirror_active = true;
    }
    let my_mirror_gen = MIRROR_GEN_SEQ.fetch_add(1, Ordering::Relaxed);
    {
        ACTIVE_MIRROR_GENS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(udid.to_string(), my_mirror_gen);
    }

    let serial = format!("{IOS_SERIAL_PREFIX}{udid}");
    let cached_meta = cache.get_cached_meta_any_age(udid);
    let win_title =
        crate::ios::cache::format_mirror_window_title(cached_meta.as_ref(), device_label, udid);
    let display_name = cached_meta
        .as_ref()
        .map(|m| crate::ios::cache::resolve_device_name(m, device_label, udid))
        .or_else(|| {
            device_label
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().filter(|c| !c.is_control()).take(80).collect())
        })
        .unwrap_or_else(|| win_title.clone());
    let query_url = format!(
        "index.html?window=ios-mirror&serial={}&title={}&name={}",
        urlencoding_encode(&serial),
        urlencoding_encode(&win_title),
        urlencoding_encode(&display_name)
    );

    let saved_theme = app
        .try_state::<Arc<crate::session::DeviceToolsState>>()
        .and_then(|tools| tools.current_window_theme.read().ok().and_then(|g| *g));
    let effective_theme =
        saved_theme.or_else(|| app.get_webview_window("main").and_then(|w| w.theme().ok()));
    let bg_color = crate::tool_windows::resolve_window_bg_color(&label, effective_theme);

    #[cfg_attr(target_os = "linux", allow(unused_mut))]
    let mut win_builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(query_url.into()))
        .title(win_title)
        .inner_size(MIRROR_WIN_INIT_SIZE.0, MIRROR_WIN_INIT_SIZE.1)
        .min_inner_size(MIRROR_WIN_MIN_SIZE.0, MIRROR_WIN_MIN_SIZE.1)
        .resizable(true)
        .visible(false)
        .background_color(bg_color);
    if let Some(t) = saved_theme {
        win_builder = win_builder.theme(Some(t));
    }
    #[cfg(not(target_os = "linux"))]
    if let Some(data_dir) = crate::cached_portable_data_dir() {
        win_builder = win_builder.data_directory(data_dir);
    }

    let win = match win_builder.build() {
        Ok(w) => w,
        Err(e) => {
            let cleared = {
                let mut gens = ACTIVE_MIRROR_GENS
                    .lock()
                    .unwrap_or_else(|err| err.into_inner());
                claim_mirror_gen(&mut gens, udid, my_mirror_gen)
            };
            if cleared {
                let mut st = hub.state.lock().unwrap_or_else(|err| err.into_inner());
                st.mirror_active = false;
            }
            stop_hub_if_idle(udid).await;
            return Err(format!("Failed to create iOS mirror window: {e}"));
        }
    };
    // 跟随系统主题时建窗后按实际解析外观补齐原生标题栏与底色，避免浅色模式下标题栏发黑
    if saved_theme.is_none()
        && let Ok(actual) = win.theme()
    {
        let _ = win.set_background_color(Some(crate::tool_windows::resolve_window_bg_color(
            &label,
            Some(actual),
        )));
    }

    let anchor = app.get_webview_window("main");
    crate::tool_windows::fit_window_to_work_area(
        &win,
        anchor.as_ref(),
        MIRROR_WIN_INIT_SIZE,
        MIRROR_WIN_MIN_SIZE,
    );
    // 若枢纽已缓存关键帧尺寸，建窗后立即按真实视频比例等比缩放，覆盖 fit_window_to_work_area 可能的单边裁剪
    let cached_dims = {
        let st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
        st.last_keyframe
            .as_ref()
            .filter(|k| k.event.width > 0 && k.event.height > 0)
            .map(|k| (k.event.width, k.event.height))
    };
    if let Some((w, h)) = cached_dims {
        resize_mirror_window_for_aspect(app, &label, w, h, None);
    }

    {
        ACTIVE_DISPLAY_MIRRORS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(serial.clone());
    }
    emit_mirror_sessions(app);

    let app_destroy = app.clone();
    let udid_destroy = udid.to_string();
    let serial_destroy = serial.clone();
    let label_event = label.clone();
    win.on_window_event(move |ev| {
        if let tauri::WindowEvent::ThemeChanged(new_theme) = ev {
            let app_bg = app_destroy.clone();
            let label_bg = label_event.clone();
            let theme = *new_theme;
            tauri::async_runtime::spawn(async move {
                if let Some(w) = app_bg.get_webview_window(&label_bg) {
                    let _ = w.set_background_color(Some(
                        crate::tool_windows::resolve_window_bg_color(&label_bg, Some(theme)),
                    ));
                }
            });
            return;
        }
        if matches!(
            ev,
            tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
        ) {
            let udid_bg = udid_destroy.clone();
            let serial_bg = serial_destroy.clone();
            let app_bg = app_destroy.clone();
            tauri::async_runtime::spawn(async move {
                let win_lock = get_mirror_window_lock(&udid_bg);
                let _guard = win_lock.lock().await;
                let claimed = {
                    let mut gens = ACTIVE_MIRROR_GENS.lock().unwrap_or_else(|e| e.into_inner());
                    claim_mirror_gen(&mut gens, &udid_bg, my_mirror_gen)
                };
                if claimed {
                    ACTIVE_DISPLAY_MIRRORS
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&serial_bg);
                    emit_mirror_sessions(&app_bg);
                    if let Some(hub) = DISPLAY_HUBS.lock().await.get(&udid_bg).cloned() {
                        let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                        st.mirror_active = false;
                    }
                    stop_hub_if_idle(&udid_bg).await;
                }
            });
        }
    });

    // 与其余独立工具窗口保持一致：450ms 兜底显窗，防止前端首帧异常导致窗口永久隐藏
    let fallback_win = win.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(450)).await;
        if !fallback_win.is_visible().unwrap_or(true) {
            let _ = fallback_win.show();
            let _ = fallback_win.set_focus();
        }
    });

    hub.keyframe_notify.notify_one();
    Ok(())
}

/// 预览窗口完成事件监听挂载后通知后端：立即回放最近关键帧并触发一次 RTCP PLI/FIR；
/// - `request_keyframe_only` 为 `true` 时仅触发关键帧请求，不重复回放旧缓存帧；
/// - `reconnect` 为 `true` 时在窗口仍存活的前提下静默重建断线的屏幕流枢纽（不抢夺焦点、不触发 macOS 采集）；
/// - `aspect_width` / `aspect_height` 同时有效时仅按裁剪后的真实画面比例重算窗口尺寸并立即返回；
/// - `release_stream` 为 `true` 时释放后台屏幕流枢纽（保留错误卡片窗体以便用户查看提示）。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn notify_mirror_window_ready(
    app: &AppHandle,
    cache: &Arc<IosDeviceCache>,
    udid: &str,
    request_keyframe_only: bool,
    reconnect: bool,
    aspect_width: Option<u32>,
    aspect_height: Option<u32>,
    release_stream: bool,
    stage_height: Option<f64>,
) -> Result<(), String> {
    if release_stream {
        let serial = format!("{IOS_SERIAL_PREFIX}{udid}");
        ACTIVE_DISPLAY_MIRRORS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&serial);
        emit_mirror_sessions(app);
        if let Some(hub) = DISPLAY_HUBS.lock().await.get(udid).cloned() {
            let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
            st.mirror_active = false;
        }
        stop_hub_if_idle(udid).await;
        return Ok(());
    }
    if let (Some(w), Some(h)) = (aspect_width, aspect_height)
        && w > 0
        && h > 0
    {
        let label = mirror_window_label(udid);
        if app.get_webview_window(&label).is_some() {
            resize_mirror_window_for_aspect(app, &label, w, h, stage_height);
        }
        return Ok(());
    }
    let hub = if reconnect {
        let win_lock = get_mirror_window_lock(udid);
        let _win_guard = win_lock.lock().await;
        let has_live_session = {
            app.get_webview_window(&mirror_window_label(udid)).is_some()
                && ACTIVE_MIRROR_GENS
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains_key(udid)
        };
        if !has_live_session {
            return Ok(());
        }
        let existing_alive = DISPLAY_HUBS
            .lock()
            .await
            .get(udid)
            .cloned()
            .filter(|h| !h.state.lock().unwrap_or_else(|e| e.into_inner()).closed);
        let hub = if let Some(h) = existing_alive {
            h
        } else {
            cache.mark_capture_transition(udid);
            let new_hub = ensure_display_hub(app, cache, udid).await?;
            // 建连期间若用户已触发关窗并释放会话代数，立即回收新建枢纽避免短暂占用隧道
            let still_live = app.get_webview_window(&mirror_window_label(udid)).is_some()
                && ACTIVE_MIRROR_GENS
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains_key(udid);
            if !still_live {
                stop_hub_if_idle(udid).await;
                return Ok(());
            }
            new_hub
        };
        let closed = {
            let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.closed {
                true
            } else {
                st.mirror_active = true;
                false
            }
        };
        if closed {
            return Err("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|display stream closed".to_string());
        }
        let serial = format!("{IOS_SERIAL_PREFIX}{udid}");
        let inserted = ACTIVE_DISPLAY_MIRRORS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(serial);
        if inserted {
            emit_mirror_sessions(app);
        }
        hub
    } else {
        let Some(hub) = DISPLAY_HUBS.lock().await.get(udid).cloned() else {
            return Ok(());
        };
        hub
    };
    if request_keyframe_only {
        hub.keyframe_notify.notify_one();
        return Ok(());
    }
    let cached = {
        let st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
        st.last_keyframe.as_ref().map(|k| k.event.clone())
    };
    emit_mirror_status(app, udid, &hub.serial, "streaming", None);
    if let Some(ev) = cached {
        let label = mirror_window_label(udid);
        resize_mirror_window_for_aspect(app, &label, ev.width, ev.height, None);
        let _ = app.emit_to(&label, "ios-mirror-frame", ev);
    }
    hub.keyframe_notify.notify_one();
    Ok(())
}

/// 关闭指定 iOS 真机的 WebCodecs 只读投屏预览窗口。
pub(crate) async fn close_display_screen_mirror(app: &AppHandle, udid: &str) -> Result<(), String> {
    let win_lock = get_mirror_window_lock(udid);
    let _win_guard = win_lock.lock().await;
    let label = mirror_window_label(udid);
    let serial = format!("{IOS_SERIAL_PREFIX}{udid}");
    {
        ACTIVE_MIRROR_GENS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(udid);
        ACTIVE_DISPLAY_MIRRORS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&serial);
    }
    emit_mirror_sessions(app);
    if let Some(hub) = DISPLAY_HUBS.lock().await.get(udid).cloned() {
        let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
        st.mirror_active = false;
    }
    stop_hub_if_idle(udid).await;
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.close();
    }
    Ok(())
}

/// 运行期停用 iOS 支持时异步关闭全部 CoreDevice 屏幕流会话、预览窗口与临时录像。
pub(crate) async fn stop_all_display_sessions(app: &AppHandle) {
    let udids: Vec<String> = {
        let mut set = std::collections::HashSet::new();
        for s in ACTIVE_DISPLAY_MIRRORS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
        {
            if let Some(u) = crate::ios::strip_ios_udid(s) {
                set.insert(u.to_string());
            }
        }
        for u in DISPLAY_HUBS.lock().await.keys() {
            set.insert(u.clone());
        }
        for u in IOS_DISPLAY_RECORDINGS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
        {
            set.insert(u.clone());
        }
        set.into_iter().collect()
    };
    for udid in &udids {
        let label = mirror_window_label(udid);
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.close();
        }
        abort_display_recording(udid).await;
    }
    let hubs: Vec<Arc<DeviceDisplayHub>> =
        DISPLAY_HUBS.lock().await.drain().map(|(_, h)| h).collect();
    for hub in hubs {
        let mut done_rx = hub.done_tx.subscribe();
        let _ = hub.stop_tx.send(true);
        let _ = tokio::time::timeout(Duration::from_millis(800), done_rx.wait_for(|&d| d)).await;
    }
    ACTIVE_MIRROR_GENS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    ACTIVE_DISPLAY_MIRRORS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    emit_mirror_sessions(app);
}

/// 应用退出前异步通知全部 CoreDevice 屏幕流停止并释放打开的 MP4 写盘句柄，
/// 防止 Windows 上同步删文件因 `ERROR_SHARING_VIOLATION` 泄漏临时录像。
pub(crate) async fn cleanup_display_sessions_async() {
    DISPLAY_EXITING.store(true, Ordering::Release);
    let hubs: Vec<Arc<DeviceDisplayHub>> =
        DISPLAY_HUBS.lock().await.drain().map(|(_, h)| h).collect();
    for hub in hubs {
        let rec_opt = {
            let mut st = hub.state.lock().unwrap_or_else(|e| e.into_inner());
            st.closed = true;
            st.recorder.take()
        };
        if let Some(rec) = rec_opt {
            drop(rec.frame_tx);
            let _ = tokio::time::timeout(Duration::from_millis(500), rec.writer_handle).await;
        }
        let mut done_rx = hub.done_tx.subscribe();
        let _ = hub.stop_tx.send(true);
        let _ = tokio::time::timeout(Duration::from_millis(700), done_rx.wait_for(|&d| d)).await;
    }
    ACTIVE_MIRROR_GENS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    ACTIVE_DISPLAY_MIRRORS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

/// 应用退出时同步中止全部 CoreDevice 屏幕流会话并清理临时录像目录。
pub(crate) fn cleanup_display_sessions_on_exit() {
    DISPLAY_EXITING.store(true, Ordering::Release);
    let drained_paths: Vec<PathBuf> = IOS_DISPLAY_RECORDINGS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .drain()
        .map(|(_, e)| e.temp_path)
        .collect();
    for p in drained_paths {
        let _ = std::fs::remove_file(p);
    }
    let _ = std::fs::remove_dir_all(display_rec_temp_dir_path());
}

/// 最小化 URL query 百分号编码（避免引入额外 crate）。
fn urlencoding_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claim_mirror_gen_guards_against_stale_and_duplicate_close_events() {
        let mut gens = HashMap::new();
        gens.insert("udid-1".to_string(), 2);
        // 旧世代窗口销毁事件不得清除新窗口世代号
        assert!(!claim_mirror_gen(&mut gens, "udid-1", 1));
        assert_eq!(gens.get("udid-1").copied(), Some(2));
        // 首次匹配成功移除
        assert!(claim_mirror_gen(&mut gens, "udid-1", 2));
        assert!(!gens.contains_key("udid-1"));
        // 重复的 CloseRequested/Destroyed 事件为空操作
        assert!(!claim_mirror_gen(&mut gens, "udid-1", 2));
    }

    #[test]
    fn computes_mirror_window_size_accounting_for_vertical_overhead() {
        // macOS FullSizeContentView：vertical_overhead = 32 topbar + 32 titlebar = 64
        let (mac_w, mac_h, mac_ow, mac_oh) =
            compute_mirror_window_logical_size(1170, 2532, 1728.0, 1117.0, 0.0, 0.0, 64.0);
        assert_eq!((mac_w, mac_ow, mac_oh), (360.0, 360.0, mac_h));
        let mac_stage_h = mac_h - 64.0;
        let expected_h = 360.0 * (2532.0 / 1170.0);
        assert!((mac_stage_h - expected_h).abs() <= 1.0);

        // Windows：vertical_overhead = 32 topbar，extra_outer_h = 40
        let (win_w, win_h, win_ow, win_oh) =
            compute_mirror_window_logical_size(1170, 2532, 1920.0, 1080.0, 16.0, 40.0, 32.0);
        assert_eq!((win_w, win_ow, win_oh), (360.0, 376.0, win_h + 40.0));
        let win_stage_h = win_h - 32.0;
        assert!((win_stage_h - expected_h).abs() <= 1.0);
    }
}
