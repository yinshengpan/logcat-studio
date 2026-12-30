//! iOS 设备控制能力：截屏、双向剪贴板同步与应用强停/重启。
//!
//! 所有操作均经 per-device `tunnel_lock` 协调并先停止既有 `stdio` 泵，
//! 防止并发建立双 `CoreDeviceProxy` 隧道互顶冲突。

use crate::ios::cache::StdioStopReason;
use crate::ios::ddi::{
    ensure_ios_developer_ready, parse_ios_major_minor, query_lockdown_ecid_and_version,
};
use crate::ios::rsd::{
    IosRsdSession, RSD_APP_SERVICE, RSD_DVT_SERVICE_HUB, RSD_OPEN_STDIO_SOCKET, RSD_PASTEBOARD,
    RSD_SCREEN_CAPTURE, TUNNEL_CONNECT_TIMEOUT, connect_rsd_stream, format_tunnel_unavailable,
    is_service_unavailable_error, map_ios_idevice_error, map_rsd_open_error, open_rsd_for_service,
    open_rsd_session,
};
use crate::ios::stdio::{IosStdioTarget, spawn_ios_stdio_pump};
use crate::ios::{
    IosDeviceCache, build_provider, fetch_ios_app_index, find_usbmuxd_device,
    is_device_locked_idevice_error, is_pairing_or_trust_idevice_error, is_valid_ios_udid,
};
use crate::session::clipboard::{
    MAX_CLIPBOARD_IMAGE_BYTES, MAX_CLIPBOARD_IMAGE_DIMENSION, MAX_CLIPBOARD_IMAGE_PIXELS,
    PulledClipboardContent, decode_clipboard_image_rgba, is_iso_bmff_header,
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use idevice::services::core_device::{
    AppServiceClient, DataInclusionPolicy, GENERAL_PASTEBOARD,
    ImageFormat as CoreDeviceImageFormat, OpenStdioSocketClient, PasteboardItem, PasteboardPayload,
    PasteboardServiceClient, ProcessToken, ScreenCaptureServiceClient,
};
use idevice::services::dvt::remote_server::RemoteServerClient;
use idevice::services::dvt::screenshot::ScreenshotClient;
use idevice::services::screenshotr::ScreenshotService;
use idevice::usbmuxd::Connection;
use idevice::{IdeviceError, IdeviceService, ReadWrite, RsdService};
use std::io::Cursor;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;

/// 截屏 RPC 超时。
const SCREENSHOT_TIMEOUT: Duration = Duration::from_secs(15);
/// 剪贴板写入 RPC 超时。
const CLIPBOARD_TIMEOUT: Duration = Duration::from_secs(10);
/// 剪贴板拉取 RPC 超时（兼容大图 resolve 与转码）。
const CLIPBOARD_PULL_TIMEOUT: Duration = Duration::from_secs(20);
/// 应用强停/重启 RPC 超时。
const APP_ACTION_TIMEOUT: Duration = Duration::from_secs(15);
/// 截屏原始/编码体积上限（50 MiB）。
const MAX_IOS_SCREENSHOT_BYTES: usize = 50 * 1024 * 1024;
/// 截屏单边尺寸上限（防解压炸弹）。
const MAX_IOS_SCREENSHOT_DIM: u32 = 16_384;
/// 截屏总像素上限（防解压炸弹）。
const MAX_IOS_SCREENSHOT_PIXELS: u64 = 64_000_000;
/// 剪贴板双向同步最大 UTF-8 字节数（与 Android 侧 900 KiB 保持一致）。
const MAX_IOS_CLIPBOARD_BYTES: usize = 900 * 1024;
/// 标准 PNG 魔数头。
const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
/// `SIGKILL` 信号编号。
const SIGNAL_KILL: u32 = 9;

/// 校验 iOS Bundle ID 白名单（允许 ASCII 字母、数字、`.`、`_`、`-`，禁止以 `.` 或 `-` 开头或以 `.` 结尾）。
pub(crate) fn is_valid_ios_bundle_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.contains('.')
        && !s.starts_with('.')
        && !s.ends_with('.')
        && !s.starts_with('-')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// 规范化 iOS 可执行文件路径以便稳定匹配（剥离 `file://` 前缀、归一化 `/private/var/` 与尾部 `/`）。
pub(crate) fn normalize_ios_path_for_match(raw: &str) -> String {
    let trimmed = raw.trim();
    let without_scheme = trimmed.strip_prefix("file://").unwrap_or(trimmed);
    let normalized = without_scheme
        .strip_prefix("/private")
        .filter(|rest| rest.starts_with("/var/"))
        .unwrap_or(without_scheme);
    normalized.trim_end_matches('/').to_string()
}

/// 从 CoreDevice `list_processes` 结果中匹配目标应用的所有进程 PID（去重并升序排列）。
///
/// 优先使用安装目录 `bundle_path` 进行路径前缀匹配，避免不同应用拥有同名可执行文件导致误杀；
/// 仅当 `bundle_path` 缺失时才回退至精确文件名匹配。
pub(crate) fn match_process_pids(
    processes: &[ProcessToken],
    bundle_path: Option<&str>,
    exec_names: &[String],
) -> Vec<u32> {
    let norm_bundle = bundle_path
        .map(normalize_ios_path_for_match)
        .filter(|p| !p.is_empty());

    let mut pids: Vec<u32> = Vec::new();
    for proc_tok in processes {
        if proc_tok.pid == 0 {
            continue;
        }
        let Some(exe) = proc_tok
            .executable_url
            .as_ref()
            .map(|u| u.relative.as_str())
        else {
            continue;
        };
        let norm_exe = normalize_ios_path_for_match(exe);
        if norm_exe.is_empty() {
            continue;
        }

        let matched = if let Some(ref bp) = norm_bundle {
            norm_exe == *bp
                || norm_exe
                    .strip_prefix(bp.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
        } else if !exec_names.is_empty() {
            Path::new(&norm_exe)
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|name| exec_names.iter().any(|target| target == name))
        } else {
            false
        };

        if matched {
            pids.push(proc_tok.pid);
        }
    }

    pids.sort_unstable();
    pids.dedup();
    pids
}

/// 将设备返回的截屏字节流规范化为 PNG（PNG 魔数直接零拷贝透传；TIFF/JPEG 安全校验尺寸后转码）。
pub(crate) fn normalize_screenshot_to_png(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    if bytes.is_empty() {
        return Err("ERR_CODE:IOS_SCREENSHOT_INVALID".to_string());
    }
    if bytes.len() > MAX_IOS_SCREENSHOT_BYTES {
        return Err("ERR_CODE:IOS_SCREENSHOT_INVALID".to_string());
    }
    if bytes.len() >= PNG_MAGIC.len() && &bytes[..PNG_MAGIC.len()] == PNG_MAGIC {
        return Ok(bytes);
    }

    let (w, h) = image::ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|e| format!("Failed to read screenshot header: {e}"))?
        .into_dimensions()
        .map_err(|e| format!("Invalid screenshot dimensions: {e}"))?;
    if w == 0
        || h == 0
        || w > MAX_IOS_SCREENSHOT_DIM
        || h > MAX_IOS_SCREENSHOT_DIM
        || (w as u64) * (h as u64) > MAX_IOS_SCREENSHOT_PIXELS
    {
        return Err("ERR_CODE:IOS_SCREENSHOT_INVALID".to_string());
    }

    let img = image::load_from_memory(&bytes)
        .map_err(|e| format!("Failed to decode screenshot image: {e}"))?;
    let mut out = Vec::new();
    img.write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
        .map_err(|e| format!("Failed to encode screenshot as PNG: {e}"))?;
    if out.len() > MAX_IOS_SCREENSHOT_BYTES {
        return Err("ERR_CODE:IOS_SCREENSHOT_INVALID".to_string());
    }
    Ok(out)
}

/// 在 RSD 会话上采集一次截屏（优先 `screencaptureservice`，其次 DVT `dtservicehub`）。
///
/// 若当前 RSD 握手未广播任何可用的截屏服务，返回 `None` 以便调用方触发开发者模式/DDI 检查。
async fn capture_screenshot_via_rsd(
    session: &mut IosRsdSession,
) -> Option<Result<Vec<u8>, IdeviceError>> {
    if session.handshake.services.contains_key(RSD_SCREEN_CAPTURE) {
        let res = async {
            let stream = connect_rsd_stream(session, RSD_SCREEN_CAPTURE).await?;
            let mut client =
                <ScreenCaptureServiceClient<Box<dyn ReadWrite>> as RsdService>::from_stream(stream)
                    .await?;
            client
                .take_screenshot(None, CoreDeviceImageFormat::Png)
                .await
        }
        .await;
        match res {
            Ok(bytes) => return Some(Ok(bytes)),
            Err(e)
                if !is_pairing_or_trust_idevice_error(&e)
                    && session.handshake.services.contains_key(RSD_DVT_SERVICE_HUB) =>
            {
                // 若 screencaptureservice 异常且同时存在 DVT 服务，继续回退尝试 dtservicehub
            }
            Err(e) => return Some(Err(e)),
        }
    }

    if session.handshake.services.contains_key(RSD_DVT_SERVICE_HUB) {
        let res = async {
            let stream = connect_rsd_stream(session, RSD_DVT_SERVICE_HUB).await?;
            let mut remote = RemoteServerClient::new(stream);
            // DVT RemoteServerClient 建立后必须先读取首条能力消息，否则打开通道可能失步或挂起
            let _ = remote.read_message(0).await?;
            let mut screenshot = ScreenshotClient::new(&mut remote).await?;
            screenshot.take_screenshot().await
        }
        .await;
        return Some(res);
    }

    None
}

/// 将原始截屏字节转换为 `data:image/png;base64,...` Data URL（解码/转码在阻塞线程池完成）。
async fn encode_screenshot_data_url(bytes: Vec<u8>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let png = normalize_screenshot_to_png(bytes)?;
        Ok(format!("data:image/png;base64,{}", BASE64.encode(&png)))
    })
    .await
    .map_err(|e| format!("Screenshot encode task failed: {e}"))?
}

/// 判断 CoreDevice/DVT 截屏错误是否适合回退至 macOS 原生 `CoreMediaIO` 截屏兜底。
///
/// 锁屏、未信任与设备断连等状态错误不回退，避免无意义的权限弹窗或掩盖真实状态。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn should_fallback_to_macos_capture(err: &str) -> bool {
    matches!(
        err,
        "ERR_CODE:IOS_DEV_MODE_OFF" | "ERR_CODE:IOS_DDI_REQUIRED"
    ) || err.starts_with("ERR_CODE:IOS_DDI_MOUNT_FAILED|")
        || err.starts_with("ERR_CODE:IOS_SERVICE_UNSUPPORTED|")
        || err.starts_with("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|")
}

/// 通过 `CoreDevice` / DVT（iOS 17+）或 `screenshotr`（iOS ≤16）截取设备屏幕并返回 PNG Data URL。
///
/// 在 macOS + USB 场景下，若 `stdio` 捕获正在运行且已授相机权限，优先经 `CoreMediaIO` 保活抓帧；
/// 若 CoreDevice 因未开开发者模式 / 缺少 DDI / 服务不可用失败，再尝试 `CoreMediaIO` 免 DDI 兜底。
pub async fn take_ios_screenshot(cache: &IosDeviceCache, udid: &str) -> Result<String, String> {
    cache.ensure_allowed()?;
    if !is_valid_ios_udid(udid) {
        return Err(format!("ERR_CODE:IOS_INVALID_UDID|{udid}"));
    }
    let dev = find_usbmuxd_device(cache, udid).await?;
    let provider = build_provider(&dev);

    // Wi-Fi 同步连接无法建立 CoreDeviceProxy 隧道；iOS ≤16 仍可直走 Lockdown `screenshotr`
    if matches!(dev.connection_type, Connection::Network(_)) {
        let first = tokio::time::timeout(SCREENSHOT_TIMEOUT, async {
            let mut svc = ScreenshotService::connect(&provider).await?;
            svc.take_screenshot().await
        })
        .await
        .map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|screenshot".to_string())?;

        return match first {
            Ok(bytes) => encode_screenshot_data_url(bytes).await,
            Err(e) if is_device_locked_idevice_error(&e) => Err("ERR_CODE:IOS_LOCKED".to_string()),
            Err(e) if is_pairing_or_trust_idevice_error(&e) => {
                Err("ERR_CODE:IOS_UNTRUSTED".to_string())
            }
            Err(e) if is_service_unavailable_error(&e) => {
                let (_, version_opt) = query_lockdown_ecid_and_version(&provider)
                    .await
                    .unwrap_or((None, None));
                let major = version_opt
                    .as_deref()
                    .and_then(parse_ios_major_minor)
                    .map(|(m, _)| m);
                if major.is_none_or(|m| m >= 17) {
                    return Err("ERR_CODE:IOS_REQUIRES_USB".to_string());
                }
                if !ensure_ios_developer_ready(cache, &provider, None).await? {
                    return Err("ERR_CODE:IOS_SERVICE_UNSUPPORTED|screenshotr".to_string());
                }
                let retry = tokio::time::timeout(SCREENSHOT_TIMEOUT, async {
                    let mut svc = ScreenshotService::connect(&provider).await?;
                    svc.take_screenshot().await
                })
                .await
                .map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|screenshot".to_string())?
                .map_err(|err| map_ios_idevice_error(&err, "iOS screenshot failed"))?;
                encode_screenshot_data_url(retry).await
            }
            Err(e) => Err(map_ios_idevice_error(&e, "iOS screenshot failed")),
        };
    }

    // macOS USB 保活通道：有活跃 stdio 捕获且已授予相机权限时，不抢占 CoreDevice 隧道
    #[cfg(target_os = "macos")]
    if cache.has_active_stdio(udid)
        && crate::ios::macos_capture::is_macos_camera_authorized()
        && let Ok(bytes) = crate::ios::macos_capture::capture_ios_screenshot_png(udid, true).await
    {
        return encode_screenshot_data_url(bytes).await;
    }

    let core_res = take_ios_screenshot_via_core_device(cache, udid, &provider).await;
    #[cfg(target_os = "macos")]
    if let Err(orig_err) = core_res {
        if should_fallback_to_macos_capture(&orig_err) {
            match crate::ios::macos_capture::capture_ios_screenshot_png(udid, false).await {
                Ok(bytes) => return encode_screenshot_data_url(bytes).await,
                Err(cap_err) if cap_err.contains("ERR_CODE:IOS_MACOS_CAMERA_PERMISSION") => {
                    return Err("ERR_CODE:IOS_MACOS_CAMERA_PERMISSION".to_string());
                }
                Err(_) => return Err(orig_err),
            }
        }
        return Err(orig_err);
    }
    core_res
}

/// 抢占式获取控制类 CoreDevice / RSD 隧道互斥锁：
/// 若 `display_stream` 屏幕流正在占用该设备隧道，立即快速失败而非无限阻塞 UI。
async fn acquire_control_tunnel_guard(
    cache: &IosDeviceCache,
    udid: &str,
) -> Result<tokio::sync::OwnedMutexGuard<()>, String> {
    if crate::ios::display_stream::is_display_hub_active(udid).await {
        return Err("ERR_CODE:IOS_DISPLAY_STREAM_BUSY".to_string());
    }
    let tunnel_lock = cache.tunnel_lock(udid);
    match tokio::time::timeout(Duration::from_secs(6), tunnel_lock.lock_owned()).await {
        Ok(guard) => Ok(guard),
        Err(_) => {
            if crate::ios::display_stream::is_display_hub_active(udid).await {
                Err("ERR_CODE:IOS_DISPLAY_STREAM_BUSY".to_string())
            } else {
                Err(format_tunnel_unavailable("CoreDevice tunnel is busy"))
            }
        }
    }
}

/// 经 USB `CoreDeviceProxy` / DVT 或旧版 Lockdown `screenshotr` 执行一次截屏。
///
/// 若当前设备存在活跃的 `displayservice` 屏幕流，直接在其 `jktcp` 隧道上并发复用截屏服务流。
async fn take_ios_screenshot_via_core_device(
    cache: &IosDeviceCache,
    udid: &str,
    provider: &idevice::provider::UsbmuxdProvider,
) -> Result<String, String> {
    match crate::ios::display_stream::try_connect_rsd_service_on_active_hub(
        udid,
        RSD_SCREEN_CAPTURE,
        "screencaptureservice",
    )
    .await
    {
        Ok(Some(stream)) => {
            let bytes = tokio::time::timeout(SCREENSHOT_TIMEOUT, async {
                let mut client =
                    <ScreenCaptureServiceClient<Box<dyn ReadWrite>> as RsdService>::from_stream(
                        stream,
                    )
                    .await?;
                client
                    .take_screenshot(None, CoreDeviceImageFormat::Png)
                    .await
            })
            .await
            .map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|screenshot".to_string())?
            .map_err(|e| map_ios_idevice_error(&e, "iOS screenshot failed"))?;
            return encode_screenshot_data_url(bytes).await;
        }
        Ok(None) => {}
        Err(e) if e.starts_with("ERR_CODE:IOS_SERVICE_UNSUPPORTED|") => {
            if let Ok(Some(dvt_stream)) =
                crate::ios::display_stream::try_connect_rsd_service_on_active_hub(
                    udid,
                    RSD_DVT_SERVICE_HUB,
                    "dtservicehub",
                )
                .await
            {
                let bytes = tokio::time::timeout(SCREENSHOT_TIMEOUT, async {
                    let mut remote = RemoteServerClient::new(dvt_stream);
                    let _ = remote.read_message(0).await?;
                    let mut screenshot = ScreenshotClient::new(&mut remote).await?;
                    screenshot.take_screenshot().await
                })
                .await
                .map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|screenshot".to_string())?
                .map_err(|err| map_ios_idevice_error(&err, "iOS screenshot failed"))?;
                return encode_screenshot_data_url(bytes).await;
            }
            return Err(e);
        }
        Err(e) => return Err(e),
    }

    // 经 per-device tunnel_lock 协调并等待既有 stdio 隧道退出，防止双 CoreDeviceProxy 并发冲突
    let _tunnel_guard = acquire_control_tunnel_guard(cache, udid).await?;
    cache
        .stop_stdio_for_device_and_wait(
            udid,
            Duration::from_millis(1500),
            StdioStopReason::PreemptedByTunnel,
        )
        .await;

    match tokio::time::timeout(TUNNEL_CONNECT_TIMEOUT, Box::pin(open_rsd_session(provider))).await {
        Ok(Ok(mut session)) => {
            let first_res =
                tokio::time::timeout(SCREENSHOT_TIMEOUT, capture_screenshot_via_rsd(&mut session))
                    .await;
            let first = match first_res {
                Ok(v) => v,
                Err(_) => {
                    session.close().await;
                    return Err("ERR_CODE:IOS_OPERATION_TIMEOUT|screenshot".to_string());
                }
            };

            if let Some(res) = first {
                session.close().await;
                let bytes = res.map_err(|e| map_ios_idevice_error(&e, "iOS screenshot failed"))?;
                return encode_screenshot_data_url(bytes).await;
            }

            let mounted = Box::pin(ensure_ios_developer_ready(
                cache,
                provider,
                Some(&mut session),
            ))
            .await;
            session.close().await;
            if !mounted? {
                return Err("ERR_CODE:IOS_SERVICE_UNSUPPORTED|screencaptureservice".to_string());
            }

            let mut retry_session =
                tokio::time::timeout(TUNNEL_CONNECT_TIMEOUT, Box::pin(open_rsd_session(provider)))
                    .await
                    .map_err(|_| {
                        format_tunnel_unavailable("Timed out opening CoreDevice RSD tunnel")
                    })?
                    .map_err(|e| map_rsd_open_error(&e, false))?;
            let retry_timeout = tokio::time::timeout(
                SCREENSHOT_TIMEOUT,
                capture_screenshot_via_rsd(&mut retry_session),
            )
            .await;
            retry_session.close().await;
            let retry_res = retry_timeout
                .map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|screenshot".to_string())?;

            match retry_res {
                Some(Ok(bytes)) => encode_screenshot_data_url(bytes).await,
                Some(Err(e)) => Err(map_ios_idevice_error(&e, "iOS screenshot failed")),
                None => Err("ERR_CODE:IOS_SERVICE_UNSUPPORTED|screencaptureservice".to_string()),
            }
        }
        Ok(Err(err)) if is_device_locked_idevice_error(&err) => {
            Err("ERR_CODE:IOS_LOCKED".to_string())
        }
        Ok(Err(err)) if is_pairing_or_trust_idevice_error(&err) => {
            Err("ERR_CODE:IOS_UNTRUSTED".to_string())
        }
        tunnel_err => {
            // 仅在 iOS ≤16 时回退至 Lockdown `screenshotr`（iOS 17+ 已移除该服务，17.0–17.3 应直接提示需要 17.4+）
            let (_, version_opt) = query_lockdown_ecid_and_version(provider)
                .await
                .unwrap_or((None, None));
            let parsed_ver = version_opt.as_deref().and_then(parse_ios_major_minor);
            let is_legacy_ios16 = matches!(parsed_ver, Some((m, _)) if m < 17);
            let is_ios17_pre_17_4 = matches!(parsed_ver, Some((17, n)) if n < 4);
            if !is_legacy_ios16 {
                if is_ios17_pre_17_4 {
                    return Err("ERR_CODE:IOS_REQUIRES_IOS17".to_string());
                }
                return match tunnel_err {
                    Ok(Err(err)) => Err(format_tunnel_unavailable(err.to_string())),
                    _ => Err(format_tunnel_unavailable(
                        "Timed out opening CoreDevice RSD tunnel",
                    )),
                };
            }

            let first = tokio::time::timeout(SCREENSHOT_TIMEOUT, async {
                let mut svc = ScreenshotService::connect(provider).await?;
                svc.take_screenshot().await
            })
            .await
            .map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|screenshot".to_string())?;

            match first {
                Ok(bytes) => encode_screenshot_data_url(bytes).await,
                Err(e) if is_pairing_or_trust_idevice_error(&e) => {
                    Err("ERR_CODE:IOS_UNTRUSTED".to_string())
                }
                Err(e) if is_service_unavailable_error(&e) => {
                    if !Box::pin(ensure_ios_developer_ready(cache, provider, None)).await? {
                        return Err("ERR_CODE:IOS_SERVICE_UNSUPPORTED|screenshotr".to_string());
                    }
                    let retry = tokio::time::timeout(SCREENSHOT_TIMEOUT, async {
                        let mut svc = ScreenshotService::connect(provider).await?;
                        svc.take_screenshot().await
                    })
                    .await
                    .map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|screenshot".to_string())?
                    .map_err(|err| map_ios_idevice_error(&err, "iOS screenshot failed"))?;
                    encode_screenshot_data_url(retry).await
                }
                Err(e) => Err(map_ios_idevice_error(&e, "iOS screenshot failed")),
            }
        }
    }
}

/// iOS 剪贴板图片 UTI 读取优先级（Rust 原生格式优先，HEIC/HEIF/AVIF 作为兜底）。
const PREFERRED_IMAGE_UTIS: [&str; 9] = [
    "public.png",
    "public.jpeg",
    "org.webmproject.webp",
    "com.compuserve.gif",
    "public.tiff",
    "com.microsoft.bmp",
    "public.heic",
    "public.heif",
    "public.avif",
];

/// 将 iOS 图片 UTI 映射为标准 MIME 类型。
fn uti_to_image_mime(uti: &str) -> Option<&'static str> {
    match uti {
        "public.png" => Some("image/png"),
        "public.jpeg" => Some("image/jpeg"),
        "org.webmproject.webp" => Some("image/webp"),
        "com.compuserve.gif" => Some("image/gif"),
        "public.tiff" => Some("image/tiff"),
        "com.microsoft.bmp" => Some("image/bmp"),
        "public.heic" => Some("image/heic"),
        "public.heif" => Some("image/heif"),
        "public.avif" => Some("image/avif"),
        _ => None,
    }
}

/// 判断 UTI 是否属于 HEIF / AVIF 容器族。
fn is_heif_or_avif_uti(uti: &str) -> bool {
    matches!(uti, "public.heic" | "public.heif" | "public.avif")
}

/// 按 [`PREFERRED_IMAGE_UTIS`] 优先级收集所有非 Error 的剪贴板图片候选表示。
/// 返回元组第 4 项表示该 item 是否本身已声明 `public.jpeg`（避免对已跳过/失败的 JPEG 重复请求按需转码）。
fn collect_ios_image_candidates(
    items: &[PasteboardItem],
) -> Vec<(usize, String, PasteboardPayload, bool)> {
    let mut out = Vec::new();
    for uti in PREFERRED_IMAGE_UTIS {
        for item in items {
            if let Some(entry) = item.data.iter().find(|e| e.uti == uti)
                && !matches!(entry.payload, PasteboardPayload::Error(_))
            {
                let item_has_jpeg = item.data.iter().any(|e| {
                    e.uti == "public.jpeg" && !matches!(e.payload, PasteboardPayload::Error(_))
                });
                out.push((
                    item.index,
                    uti.to_string(),
                    entry.payload.clone(),
                    item_has_jpeg,
                ));
            }
        }
    }
    out
}

/// 解码单份 iOS 剪贴板图片字节（借用切片零克隆），必要时在 macOS 上经 CoreImage 转码 HEIC/HEIF/AVIF。
fn decode_ios_image_bytes(
    bytes: Vec<u8>,
    uti: &str,
) -> Result<(u32, u32, Vec<u8>, Option<String>), String> {
    match decode_clipboard_image_rgba(&bytes) {
        Ok((w, h, rgba, mime)) => Ok((
            w,
            h,
            rgba,
            mime.or_else(|| uti_to_image_mime(uti).map(str::to_string)),
        )),
        Err(e) if e == "ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE" => Err(e),
        Err(e) => {
            if is_heif_or_avif_uti(uti) || is_iso_bmff_header(&bytes) {
                let png = crate::ios::macos_capture::decode_image_to_png_macos(
                    &bytes,
                    MAX_CLIPBOARD_IMAGE_DIMENSION,
                    MAX_CLIPBOARD_IMAGE_PIXELS,
                )?;
                let (w, h, rgba, _) = decode_clipboard_image_rgba(&png)?;
                return Ok((w, h, rgba, Some("image/png".to_string())));
            }
            Err(e)
        }
    }
}

/// 在已建立的 `pasteboardservice` RSD 流上读取通用剪贴板内容（自动识别文本或图片）。
async fn pull_ios_clipboard_from_stream(
    stream: Box<dyn ReadWrite>,
) -> Result<PulledClipboardContent, String> {
    let mut client =
        <PasteboardServiceClient<Box<dyn ReadWrite>> as RsdService>::from_stream(stream)
            .await
            .map_err(|e| map_ios_idevice_error(&e, "Failed to read iOS clipboard"))?;
    // 仅拉取 promised 元数据与大小，避免设备剪贴板为大图/视频时内联回传数十 MB 导致内存尖峰或超时
    let snapshot = client
        .get_with_policy(GENERAL_PASTEBOARD, DataInclusionPolicy::AllPromised)
        .await
        .map_err(|e| map_ios_idevice_error(&e, "Failed to read iOS clipboard"))?;

    // 优先检查文本（避免 Numbers/Notes 富文本或表格同时带缩略图时误粘贴为图片）
    const PREFERRED_TEXT_UTIS: [&str; 3] =
        ["public.utf8-plain-text", "public.plain-text", "public.text"];
    let mut text_candidate: Option<(usize, String, PasteboardPayload)> = None;
    'outer: for uti in PREFERRED_TEXT_UTIS {
        for item in &snapshot.items {
            if let Some(entry) = item.data.iter().find(|e| e.uti == uti) {
                text_candidate = Some((item.index, uti.to_string(), entry.payload.clone()));
                break 'outer;
            }
        }
    }
    if let Some((item_idx, uti, payload)) = text_candidate {
        let bytes = match payload {
            PasteboardPayload::Inline(b) => b,
            PasteboardPayload::Promised { size } => {
                if let Some(sz) = size
                    && sz > 0
                    && (sz as u64) > MAX_IOS_CLIPBOARD_BYTES as u64
                {
                    return Err("ERR_CODE:CLIPBOARD_TOO_LARGE".to_string());
                }
                client
                    .resolve(GENERAL_PASTEBOARD, item_idx as i64, &uti)
                    .await
                    .map_err(|e| map_ios_idevice_error(&e, "Failed to read iOS clipboard"))?
                    .unwrap_or_default()
            }
            PasteboardPayload::Error(_) => Vec::new(),
        };
        if bytes.len() > MAX_IOS_CLIPBOARD_BYTES {
            return Err("ERR_CODE:CLIPBOARD_TOO_LARGE".to_string());
        }
        let text = String::from_utf8_lossy(&bytes).into_owned();
        if !text.is_empty() {
            return Ok(PulledClipboardContent::Text(text));
        }
    }

    let image_candidates = collect_ios_image_candidates(&snapshot.items);
    let mut saw_oversized = false;
    let mut saw_unsupported = false;
    let mut last_resolve_err: Option<String> = None;

    for (item_idx, uti, payload, item_has_jpeg) in image_candidates {
        let bytes = match payload {
            PasteboardPayload::Inline(b) => b,
            PasteboardPayload::Promised { size } => {
                if let Some(sz) = size
                    && sz > 0
                    && (sz as u64) > MAX_CLIPBOARD_IMAGE_BYTES as u64
                {
                    saw_oversized = true;
                    continue;
                }
                // 若 item 未显式提供 public.jpeg 且当前为 HEIC/HEIF/AVIF，先尝试按需转码为 JPEG；
                // 若按需 JPEG 超限/无法解码，无缝回落继续解析原 UTI（不误跳过可解码的 public.heic）
                if is_heif_or_avif_uti(&uti)
                    && !item_has_jpeg
                    && let Ok(Some(jpeg_bytes)) = client
                        .resolve(GENERAL_PASTEBOARD, item_idx as i64, "public.jpeg")
                        .await
                    && !jpeg_bytes.is_empty()
                    && jpeg_bytes.len() <= MAX_CLIPBOARD_IMAGE_BYTES
                {
                    let jpeg_decode = tokio::task::spawn_blocking(move || {
                        decode_ios_image_bytes(jpeg_bytes, "public.jpeg")
                    })
                    .await
                    .map_err(|e| format!("iOS clipboard image decode task failed: {e}"))?;
                    if let Ok((width, height, rgba, mime)) = jpeg_decode {
                        return Ok(PulledClipboardContent::Image {
                            width,
                            height,
                            rgba,
                            mime,
                        });
                    }
                }
                match client
                    .resolve(GENERAL_PASTEBOARD, item_idx as i64, &uti)
                    .await
                {
                    Ok(Some(b)) if !b.is_empty() => b,
                    Ok(_) => continue,
                    Err(e) => {
                        last_resolve_err =
                            Some(map_ios_idevice_error(&e, "Failed to read iOS clipboard"));
                        continue;
                    }
                }
            }
            PasteboardPayload::Error(_) => continue,
        };
        if bytes.is_empty() {
            continue;
        }
        if bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
            saw_oversized = true;
            continue;
        }
        let uti_owned = uti.clone();
        let decode_res =
            tokio::task::spawn_blocking(move || decode_ios_image_bytes(bytes, &uti_owned))
                .await
                .map_err(|e| format!("iOS clipboard image decode task failed: {e}"))?;
        match decode_res {
            Ok((width, height, rgba, mime)) => {
                return Ok(PulledClipboardContent::Image {
                    width,
                    height,
                    rgba,
                    mime,
                });
            }
            Err(e) if e == "ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE" => {
                saw_oversized = true;
            }
            Err(_) => {
                saw_unsupported = true;
            }
        }
    }

    if saw_oversized {
        Err("ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE".to_string())
    } else if saw_unsupported {
        Err("ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED".to_string())
    } else if let Some(err) = last_resolve_err {
        Err(err)
    } else {
        Ok(PulledClipboardContent::Empty)
    }
}

/// 在已建立的 `pasteboardservice` RSD 流上写入通用剪贴板文本。
async fn push_ios_clipboard_to_stream(
    stream: Box<dyn ReadWrite>,
    normalized: &str,
) -> Result<(), String> {
    let mut client =
        <PasteboardServiceClient<Box<dyn ReadWrite>> as RsdService>::from_stream(stream)
            .await
            .map_err(|e| map_ios_idevice_error(&e, "Failed to write iOS clipboard"))?;
    client
        .set_text(normalized, GENERAL_PASTEBOARD)
        .await
        .map_err(|e| map_ios_idevice_error(&e, "Failed to write iOS clipboard"))
}

/// 读取 iOS 设备通用剪贴板内容（自动识别文本或图片，需 iOS 17+ CoreDevice `pasteboardservice`）。
///
/// 若当前设备存在活跃的 `displayservice` 屏幕流，直接在其 `jktcp` 隧道上并发复用，支持投屏/录屏期间无中断读取。
pub(crate) async fn pull_ios_clipboard(
    cache: &IosDeviceCache,
    udid: &str,
) -> Result<PulledClipboardContent, String> {
    cache.ensure_allowed()?;
    if !is_valid_ios_udid(udid) {
        return Err(format!("ERR_CODE:IOS_INVALID_UDID|{udid}"));
    }
    let dev = find_usbmuxd_device(cache, udid).await?;
    if matches!(dev.connection_type, Connection::Network(_)) {
        return Err("ERR_CODE:IOS_REQUIRES_USB".to_string());
    }
    if let Some(stream) = crate::ios::display_stream::try_connect_rsd_service_on_active_hub(
        udid,
        RSD_PASTEBOARD,
        "pasteboardservice",
    )
    .await?
    {
        return tokio::time::timeout(
            CLIPBOARD_PULL_TIMEOUT,
            pull_ios_clipboard_from_stream(stream),
        )
        .await
        .map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|clipboard_pull".to_string())?;
    }

    let provider = build_provider(&dev);
    let _tunnel_guard = acquire_control_tunnel_guard(cache, udid).await?;
    cache
        .stop_stdio_for_device_and_wait(
            udid,
            Duration::from_millis(1500),
            StdioStopReason::PreemptedByTunnel,
        )
        .await;
    let mut session =
        open_rsd_for_service(cache, &provider, RSD_PASTEBOARD, "pasteboardservice").await?;

    let res = tokio::time::timeout(CLIPBOARD_PULL_TIMEOUT, async {
        let stream = connect_rsd_stream(&mut session, RSD_PASTEBOARD)
            .await
            .map_err(|e| map_ios_idevice_error(&e, "Failed to read iOS clipboard"))?;
        pull_ios_clipboard_from_stream(stream).await
    })
    .await;
    session.close().await;

    res.map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|clipboard_pull".to_string())?
}

/// 将 UTF-8 文本写入 iOS 设备通用剪贴板（需 iOS 17+ CoreDevice `pasteboardservice`）。
///
/// 若当前设备存在活跃的 `displayservice` 屏幕流，直接在其 `jktcp` 隧道上并发复用，支持投屏/录屏期间无中断写入。
pub async fn push_ios_clipboard(
    cache: &IosDeviceCache,
    udid: &str,
    raw_text: &str,
) -> Result<String, String> {
    cache.ensure_allowed()?;
    if !is_valid_ios_udid(udid) {
        return Err(format!("ERR_CODE:IOS_INVALID_UDID|{udid}"));
    }
    if raw_text.is_empty() {
        return Ok(String::new());
    }
    if raw_text.len() > MAX_IOS_CLIPBOARD_BYTES * 2 {
        return Err("ERR_CODE:CLIPBOARD_TOO_LARGE".to_string());
    }
    let normalized = raw_text.replace("\r\n", "\n");
    if normalized.len() > MAX_IOS_CLIPBOARD_BYTES {
        return Err("ERR_CODE:CLIPBOARD_TOO_LARGE".to_string());
    }

    let dev = find_usbmuxd_device(cache, udid).await?;
    if matches!(dev.connection_type, Connection::Network(_)) {
        return Err("ERR_CODE:IOS_REQUIRES_USB".to_string());
    }
    if let Some(stream) = crate::ios::display_stream::try_connect_rsd_service_on_active_hub(
        udid,
        RSD_PASTEBOARD,
        "pasteboardservice",
    )
    .await?
    {
        tokio::time::timeout(
            CLIPBOARD_TIMEOUT,
            push_ios_clipboard_to_stream(stream, &normalized),
        )
        .await
        .map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|clipboard_push".to_string())??;
        return Ok(normalized);
    }

    let provider = build_provider(&dev);
    let _tunnel_guard = acquire_control_tunnel_guard(cache, udid).await?;
    cache
        .stop_stdio_for_device_and_wait(
            udid,
            Duration::from_millis(1500),
            StdioStopReason::PreemptedByTunnel,
        )
        .await;
    let mut session =
        open_rsd_for_service(cache, &provider, RSD_PASTEBOARD, "pasteboardservice").await?;

    let res = tokio::time::timeout(CLIPBOARD_TIMEOUT, async {
        let stream = connect_rsd_stream(&mut session, RSD_PASTEBOARD)
            .await
            .map_err(|e| map_ios_idevice_error(&e, "Failed to write iOS clipboard"))?;
        push_ios_clipboard_to_stream(stream, &normalized).await
    })
    .await;
    session.close().await;

    res.map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|clipboard_push".to_string())??;
    Ok(normalized)
}

/// 在 iOS 设备上执行应用进程控制动作（支持 `"force_stop"` 与 `"restart"`）。
///
/// 当 `action == "restart"` 且传入 `stdio_target` 时，会尽力通过 CoreDevice `openstdiosocket`
/// 挂载应用的 `stdout`/`stderr` 管道，以明文捕获 Swift `print()` / `NSLog` 等控制台输出。
pub async fn ios_process_debug_action(
    cache: Arc<IosDeviceCache>,
    udid: &str,
    action: &str,
    package_name: Option<&str>,
    stdio_target: Option<IosStdioTarget>,
) -> Result<String, String> {
    cache.ensure_allowed()?;
    if !is_valid_ios_udid(udid) {
        return Err(format!("ERR_CODE:IOS_INVALID_UDID|{udid}"));
    }
    if action != "force_stop" && action != "restart" {
        return Err(format!("ERR_CODE:IOS_ACTION_UNSUPPORTED|{action}"));
    }

    let bundle_id = package_name
        .map(str::trim)
        .map(|p| p.split(':').next().unwrap_or(p))
        .filter(|p| !p.is_empty())
        .ok_or_else(|| "Bundle ID is required".to_string())?;
    if !is_valid_ios_bundle_id(bundle_id) {
        return Err(format!("ERR_CODE:IOS_INVALID_BUNDLE_ID|{bundle_id}"));
    }

    // 先校验 USB 连接再动用隧道锁，避免 Wi-Fi 同步设备误中断正在运行的 stdio 日志流
    let dev = find_usbmuxd_device(&cache, udid).await?;
    if matches!(dev.connection_type, Connection::Network(_)) {
        return Err("ERR_CODE:IOS_REQUIRES_USB".to_string());
    }

    let exec_names_fallback: Vec<String> = if action == "force_stop" {
        fetch_ios_app_index(&cache, udid)
            .await
            .ok()
            .map(|idx| {
                idx.exec_to_bundle
                    .into_iter()
                    .filter_map(|(exec, bid)| (bid == bundle_id).then_some(exec))
                    .collect()
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    // 若屏幕流共享枢纽活跃，优先复用其 jktcp 隧道并发打开 appservice，避免投屏/录屏期间报 IOS_DISPLAY_STREAM_BUSY
    if let Some(shared_stream) = crate::ios::display_stream::try_connect_rsd_service_on_active_hub(
        udid,
        RSD_APP_SERVICE,
        "appservice",
    )
    .await?
    {
        let shared_res = tokio::time::timeout(APP_ACTION_TIMEOUT, async {
            let mut client = AppServiceClient::new(shared_stream).await?;
            if action == "restart" {
                let _ = client
                    .launch_application(bundle_id, &[], true, false, None, None, None)
                    .await?;
            } else {
                let bundle_path = client
                    .list_apps(true, true, true, true, true)
                    .await
                    .ok()
                    .and_then(|apps| {
                        apps.into_iter()
                            .find(|entry| entry.bundle_identifier == bundle_id)
                            .map(|entry| entry.path)
                    });
                let processes = client.list_processes().await?;
                let pids =
                    match_process_pids(&processes, bundle_path.as_deref(), &exec_names_fallback);
                for pid in pids {
                    if let Err(err) = client.send_signal(pid, SIGNAL_KILL).await {
                        let lower = err.to_string().to_ascii_lowercase();
                        if !lower.contains("no such process") && !lower.contains("esrch") {
                            return Err(err);
                        }
                    }
                }
            }
            Ok::<String, IdeviceError>(bundle_id.to_string())
        })
        .await;
        return shared_res
            .map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|app_action".to_string())?
            .map_err(|e| map_ios_idevice_error(&e, "iOS app action failed"));
    }

    // 经 per-device tunnel_lock 协调并先等待既有 stdio 隧道完成关闭，防止双 CoreDeviceProxy 并发冲突
    let _tunnel_guard = acquire_control_tunnel_guard(&cache, udid).await?;
    let stop_reason = if action == "restart" {
        StdioStopReason::Silent
    } else {
        StdioStopReason::PreemptedByTunnel
    };
    cache
        .stop_stdio_for_device_and_wait(udid, Duration::from_millis(1500), stop_reason)
        .await;
    let provider = build_provider(&dev);
    let mut session =
        open_rsd_for_service(&cache, &provider, RSD_APP_SERVICE, "appservice").await?;

    if action == "restart" {
        let stdio_pair = if stdio_target.is_some()
            && session
                .handshake
                .services
                .contains_key(RSD_OPEN_STDIO_SOCKET)
        {
            match tokio::time::timeout(Duration::from_secs(4), async {
                let stream = connect_rsd_stream(&mut session, RSD_OPEN_STDIO_SOCKET).await?;
                let mut client = OpenStdioSocketClient { inner: stream };
                let uuid = client.read_uuid().await?;
                Ok::<_, IdeviceError>((client, uuid))
            })
            .await
            {
                Ok(Ok(pair)) => Some(pair),
                _ => None,
            }
        } else {
            None
        };

        let stdio_uuid = stdio_pair.as_ref().map(|(_, u)| *u);
        let launch_res = tokio::time::timeout(APP_ACTION_TIMEOUT, async {
            let stream = connect_rsd_stream(&mut session, RSD_APP_SERVICE).await?;
            let mut client = AppServiceClient::new(stream).await?;
            client
                .launch_application(bundle_id, &[], true, false, None, None, stdio_uuid)
                .await
        })
        .await;

        match launch_res {
            Ok(Ok(resp)) => {
                if let (Some((stdio_client, _)), Some(target)) = (stdio_pair, stdio_target)
                    && !*target.3.borrow()
                    && !*target.4.borrow()
                {
                    let (cancel_tx, cancel_rx) = watch::channel(StdioStopReason::Active);
                    let (done_tx, _) = watch::channel(false);
                    let (token, _) = cache.register_stdio_cancel(udid, cancel_tx, done_tx);
                    spawn_ios_stdio_pump(
                        Arc::clone(&cache),
                        udid.to_string(),
                        token,
                        session,
                        stdio_client,
                        resp.pid,
                        bundle_id.to_string(),
                        target,
                        cancel_rx,
                    );
                } else {
                    session.close().await;
                }
                return Ok(bundle_id.to_string());
            }
            Ok(Err(e)) => {
                session.close().await;
                return Err(map_ios_idevice_error(&e, "iOS app action failed"));
            }
            Err(_) => {
                session.close().await;
                return Err("ERR_CODE:IOS_OPERATION_TIMEOUT|app_action".to_string());
            }
        }
    }

    let res = tokio::time::timeout(APP_ACTION_TIMEOUT, async {
        let stream = connect_rsd_stream(&mut session, RSD_APP_SERVICE).await?;
        let mut client = AppServiceClient::new(stream).await?;
        // 优先通过 list_apps（含默认系统内置应用如 Safari）获取真实 .app 安装路径进行精确前缀匹配
        let bundle_path = client
            .list_apps(true, true, true, true, true)
            .await
            .ok()
            .and_then(|apps| {
                apps.into_iter()
                    .find(|entry| entry.bundle_identifier == bundle_id)
                    .map(|entry| entry.path)
            });
        let processes = client.list_processes().await?;
        let pids = match_process_pids(&processes, bundle_path.as_deref(), &exec_names_fallback);
        for pid in pids {
            if let Err(err) = client.send_signal(pid, SIGNAL_KILL).await {
                let lower = err.to_string().to_ascii_lowercase();
                // 并发退出竞态下忽略 ESRCH / 不存在进程错误
                if !lower.contains("no such process") && !lower.contains("esrch") {
                    return Err(err);
                }
            }
        }
        Ok::<String, IdeviceError>(bundle_id.to_string())
    })
    .await;
    session.close().await;

    res.map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|app_action".to_string())?
        .map_err(|e| map_ios_idevice_error(&e, "iOS app action failed"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ios::ddi::parse_ios_major_minor;
    use idevice::services::core_device::ExecutableUrl;

    #[test]
    fn parses_ios_versions_and_validates_bundle_ids() {
        assert_eq!(parse_ios_major_minor("17.4.1"), Some((17, 4)));
        assert_eq!(parse_ios_major_minor("18.0"), Some((18, 0)));
        assert_eq!(parse_ios_major_minor("16"), Some((16, 0)));
        assert_eq!(parse_ios_major_minor("27.1 beta"), Some((27, 1)));
        assert_eq!(parse_ios_major_minor(""), None);
        assert_eq!(parse_ios_major_minor("abc"), None);

        assert!(is_valid_ios_bundle_id("com.example.my-app_1"));
        assert!(!is_valid_ios_bundle_id(""));
        assert!(!is_valid_ios_bundle_id("nodot"));
        assert!(!is_valid_ios_bundle_id(".com.example"));
        assert!(!is_valid_ios_bundle_id("com.example."));
        assert!(!is_valid_ios_bundle_id("-com.example"));
        assert!(!is_valid_ios_bundle_id("com.example.app;rm"));
    }

    #[test]
    fn matches_process_pids_by_bundle_path_and_exec_fallback() {
        let processes = vec![
            ProcessToken {
                pid: 101,
                executable_url: Some(ExecutableUrl {
                    relative: "file:///private/var/containers/Bundle/Application/UUID-1/Demo.app/Demo".into(),
                }),
            },
            ProcessToken {
                pid: 102,
                executable_url: Some(ExecutableUrl {
                    relative: "/var/containers/Bundle/Application/UUID-1/Demo.app/PlugIns/Widget.appex/Widget".into(),
                }),
            },
            ProcessToken {
                pid: 202,
                executable_url: Some(ExecutableUrl {
                    relative: "/var/containers/Bundle/Application/UUID-2/Demo.app/Demo".into(),
                }),
            },
            ProcessToken {
                pid: 0,
                executable_url: Some(ExecutableUrl {
                    relative: "/var/containers/Bundle/Application/UUID-1/Demo.app/Demo".into(),
                }),
            },
        ];

        assert_eq!(
            match_process_pids(
                &processes,
                Some("/var/containers/Bundle/Application/UUID-1/Demo.app/"),
                &["Demo".to_string()],
            ),
            vec![101, 102]
        );
        assert_eq!(
            match_process_pids(&processes, None, &["Demo".to_string()]),
            vec![101, 202]
        );
        assert_eq!(match_process_pids(&processes, None, &[]), Vec::<u32>::new());
    }

    #[test]
    fn normalizes_png_passthrough_and_converts_jpeg_to_png() {
        let img = image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            2,
            2,
            image::Rgba([10, 20, 30, 255]),
        ));
        let mut png_bytes = Vec::new();
        img.write_to(&mut Cursor::new(&mut png_bytes), image::ImageFormat::Png)
            .unwrap();
        assert_eq!(
            normalize_screenshot_to_png(png_bytes.clone()).unwrap(),
            png_bytes
        );

        let mut jpg_bytes = Vec::new();
        image::DynamicImage::ImageRgb8(img.to_rgb8())
            .write_to(&mut Cursor::new(&mut jpg_bytes), image::ImageFormat::Jpeg)
            .unwrap();
        let converted = normalize_screenshot_to_png(jpg_bytes).unwrap();
        assert!(converted.starts_with(PNG_MAGIC));

        assert!(normalize_screenshot_to_png(Vec::new()).is_err());
    }

    #[test]
    fn falls_back_to_macos_capture_only_for_dev_mode_ddi_service_or_tunnel_errors() {
        assert!(should_fallback_to_macos_capture(
            "ERR_CODE:IOS_DEV_MODE_OFF"
        ));
        assert!(should_fallback_to_macos_capture(
            "ERR_CODE:IOS_DDI_REQUIRED"
        ));
        assert!(should_fallback_to_macos_capture(
            "ERR_CODE:IOS_DDI_MOUNT_FAILED|timeout"
        ));
        assert!(should_fallback_to_macos_capture(
            "ERR_CODE:IOS_SERVICE_UNSUPPORTED|screencaptureservice"
        ));
        assert!(should_fallback_to_macos_capture(
            "ERR_CODE:IOS_TUNNEL_UNAVAILABLE|eof"
        ));
        assert!(!should_fallback_to_macos_capture("ERR_CODE:IOS_LOCKED"));
        assert!(!should_fallback_to_macos_capture("ERR_CODE:IOS_UNTRUSTED"));
        assert!(!should_fallback_to_macos_capture(
            "ERR_CODE:IOS_DEVICE_NOT_CONNECTED"
        ));
    }

    #[test]
    fn collects_ios_image_candidates_in_priority_order_and_skips_errors() {
        use idevice::services::core_device::PasteboardEntry;
        let items = vec![PasteboardItem {
            index: 0,
            types: vec![
                "public.heic".to_string(),
                "public.png".to_string(),
                "public.jpeg".to_string(),
                "public.tiff".to_string(),
            ],
            data: vec![
                PasteboardEntry {
                    uti: "public.heic".to_string(),
                    payload: PasteboardPayload::Promised { size: Some(1024) },
                },
                PasteboardEntry {
                    uti: "public.png".to_string(),
                    payload: PasteboardPayload::Error("denied".to_string()),
                },
                PasteboardEntry {
                    uti: "public.jpeg".to_string(),
                    payload: PasteboardPayload::Promised { size: Some(2048) },
                },
                PasteboardEntry {
                    uti: "public.tiff".to_string(),
                    payload: PasteboardPayload::Promised { size: Some(4096) },
                },
            ],
        }];

        let picked: Vec<(String, bool)> = collect_ios_image_candidates(&items)
            .into_iter()
            .map(|(_, uti, _, has_jpeg)| (uti, has_jpeg))
            .collect();
        assert_eq!(
            picked,
            vec![
                ("public.jpeg".to_string(), true),
                ("public.tiff".to_string(), true),
                ("public.heic".to_string(), true),
            ]
        );
        let heic_only = vec![PasteboardItem {
            index: 0,
            types: vec!["public.heic".to_string()],
            data: vec![PasteboardEntry {
                uti: "public.heic".to_string(),
                payload: PasteboardPayload::Promised { size: Some(1024) },
            }],
        }];
        assert_eq!(
            collect_ios_image_candidates(&heic_only)
                .into_iter()
                .map(|(_, uti, _, has_jpeg)| (uti, has_jpeg))
                .collect::<Vec<_>>(),
            vec![("public.heic".to_string(), false)]
        );
        assert_eq!(uti_to_image_mime("public.jpeg"), Some("image/jpeg"));
        assert_eq!(uti_to_image_mime("public.heic"), Some("image/heic"));
        assert_eq!(uti_to_image_mime("public.utf8-plain-text"), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_core_image_decodes_valid_image_to_png_and_rejects_invalid_bytes() {
        let img = image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            3,
            2,
            image::Rgba([40, 120, 200, 255]),
        ));
        let mut jpg = Vec::new();
        image::DynamicImage::ImageRgb8(img.to_rgb8())
            .write_to(&mut Cursor::new(&mut jpg), image::ImageFormat::Jpeg)
            .unwrap();
        let png = crate::ios::macos_capture::decode_image_to_png_macos(
            &jpg,
            MAX_CLIPBOARD_IMAGE_DIMENSION,
            MAX_CLIPBOARD_IMAGE_PIXELS,
        )
        .unwrap();
        assert!(png.starts_with(PNG_MAGIC));
        assert_eq!(
            crate::ios::macos_capture::decode_image_to_png_macos(
                b"not an image",
                MAX_CLIPBOARD_IMAGE_DIMENSION,
                MAX_CLIPBOARD_IMAGE_PIXELS,
            )
            .unwrap_err(),
            "ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED"
        );
    }
}
