//! iOS CoreDevice / RSD 纯用户态隧道及 Phase 2B 设备控制模块。
//!
//! 基于 MIT 许可的 `idevice`（`core_device_proxy` + `jktcp` 用户态协议栈 + `rsd`），
//! 在 macOS / Windows / Linux 上无需 WinTun 驱动或管理员/Root 权限即可建立按需 CoreDevice 隧道，
//! 统一提供设备截屏、双向剪贴板同步与应用强停/重启能力。
//!
//! # 开发者模式与 DDI 挂载策略
//! - 仅当目标 CoreDevice / DVT / `screenshotr` 服务未在 RSD 或 Lockdown 中出现时才检查开发者模式与 DDI，
//!   已挂载 DDI（例如本机 Xcode 已连接过）的设备零额外开销。
//! - 不随包内置任何 Apple 专有 DDI 镜像；优先扫描 `LOGCAT_STUDIO_IOS_DDI_DIR`、macOS Xcode 标准目录、
//!   以及跨平台用户缓存目录（`~/.pymobiledevice3`、`~/.logcat-studio/ios-ddi` 等）。
//!
//! # 异步与资源安全
//! - 每次操作结束或失败时显式调用 `AdapterHandle::close().await` 停止 `jktcp` 后台泵任务。
//! - 图像解码/转码与本地目录扫描均放入 `spawn_blocking`；不在 `async fn` 中跨 `.await` 持有大栈数组。

use crate::ios::parser::detect_ios_crash_and_stack;
use crate::ios::{
    IosDeviceCache, build_provider, fetch_ios_app_index, find_usbmuxd_device,
    is_pairing_or_trust_idevice_error, is_valid_ios_udid,
};
use crate::models::{EntryType, LogEntry, LogLevel};
use crate::parser::now_epoch;
use crate::session::{StreamStore, commit_batch, flush_unemitted_if_due};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use idevice::IdeviceService;
use idevice::provider::{IdeviceProvider, RsdProvider, UsbmuxdProvider};
use idevice::services::amfi::AmfiClient;
use idevice::services::core_device::{
    AppServiceClient, GENERAL_PASTEBOARD, ImageFormat as CoreDeviceImageFormat,
    OpenStdioSocketClient, PasteboardServiceClient, ProcessToken, ScreenCaptureServiceClient,
};
use idevice::services::core_device_proxy::CoreDeviceProxy;
use idevice::services::cryptexd::{
    Cryptex1Assets, CryptexInstallRequest, CryptexdClient, CryptexdError,
};
use idevice::services::dvt::remote_server::RemoteServerClient;
use idevice::services::dvt::screenshot::ScreenshotClient;
use idevice::services::lockdown::LockdownClient;
use idevice::services::mobile_image_mounter::ImageMounter;
use idevice::services::rsd::RsdHandshake;
use idevice::services::screenshotr::ScreenshotService;
use idevice::tcp::handle::AdapterHandle;
use idevice::tss::TSSRequest;
use idevice::usbmuxd::Connection;
use idevice::{IdeviceError, ReadWrite, RsdService};
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{Mutex, watch};

/// CoreDeviceProxy + RSD 握手超时。
const TUNNEL_CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
/// 截屏 RPC 超时。
const SCREENSHOT_TIMEOUT: Duration = Duration::from_secs(15);
/// 剪贴板读写 RPC 超时。
const CLIPBOARD_TIMEOUT: Duration = Duration::from_secs(10);
/// 应用强停/重启 RPC 超时。
const APP_ACTION_TIMEOUT: Duration = Duration::from_secs(15);
/// AMFI 开发者模式查询超时。
const AMFI_TIMEOUT: Duration = Duration::from_secs(3);
/// 本地 DDI 挂载（含 TSS 签名与上传）超时。
const DDI_MOUNT_TIMEOUT: Duration = Duration::from_secs(45);
/// Lockdown 元数据查询超时。
const LOCKDOWN_QUERY_TIMEOUT: Duration = Duration::from_secs(4);
/// DDI 目录扫描最大递归深度（兼容 GitHub 压缩包多出一层顶层目录的嵌套解压结构）。
const DDI_SCAN_MAX_DEPTH: usize = 6;
/// DDI 镜像单文件体积上限（512 MiB，防止误读异常超大文件）。
const MAX_DDI_FILE_BYTES: u64 = 512 * 1024 * 1024;
/// DDI 清单文件（BuildManifest.plist）体积上限（16 MiB）。
const MAX_DDI_MANIFEST_BYTES: u64 = 16 * 1024 * 1024;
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

/// RSD 服务名常量。
const RSD_SCREEN_CAPTURE: &str = "com.apple.coredevice.screencaptureservice";
const RSD_DVT_SERVICE_HUB: &str = "com.apple.instruments.dtservicehub";
const RSD_PASTEBOARD: &str = "com.apple.coredevice.pasteboardservice";
const RSD_APP_SERVICE: &str = "com.apple.coredevice.appservice";
const RSD_OPEN_STDIO_SOCKET: &str = "com.apple.coredevice.openstdiosocket";
const RSD_CRYPTEXD: &str = "com.apple.security.cryptexd.remote";
/// 单行 `stdout`/`stderr` 最大保留字节数（64 KiB），防止无换行符输出导致内存放大。
const MAX_STDIO_LINE_BYTES: usize = 64 * 1024;
/// `stdout`/`stderr` 批量刷盘上限。
const STDIO_BATCH_MAX: usize = 128;

/// `SIGKILL` 信号编号。
const SIGNAL_KILL: u32 = 9;

/// 已建立的纯用户态 CoreDevice / RSD 会话封装。
struct IosRsdSession {
    handle: AdapterHandle,
    handshake: RsdHandshake,
}

impl IosRsdSession {
    /// 主动通知 `jktcp` 后台泵任务终止，确保单次操作后不遗留后台连接。
    async fn close(&mut self) {
        let _ = self.handle.close().await;
    }
}

/// 按服务名查找 RSD 端口并经 `AdapterHandle` 直接建立流连接，避开 `RsdHandshake::connect`
/// 与 `RsdService::connect_rsd`（缺少 `+ Send` 约束）导致的异步命令 `Send` 推导失败。
async fn connect_rsd_stream(
    session: &mut IosRsdSession,
    service_name: &str,
) -> Result<Box<dyn ReadWrite>, IdeviceError> {
    let port = session
        .handshake
        .services
        .get(service_name)
        .ok_or(IdeviceError::ServiceNotFound)?
        .port;
    session.handle.connect_to_service_port(port).await
}

/// 检测 iOS 27+ 设备是否已安装 `com.apple.MobileAsset.DDI` Cryptex1 镜像。
async fn is_cryptex_ddi_installed(session: &mut IosRsdSession) -> Result<bool, IdeviceError> {
    let stream = connect_rsd_stream(session, RSD_CRYPTEXD).await?;
    let client = CryptexdClient::new(stream).await?;
    Ok(client
        .copy_installed()
        .await?
        .into_iter()
        .any(|c| c.identifier == "com.apple.MobileAsset.DDI"))
}

/// 在已建立的 RSD 会话上完成 Cryptex1 DDI 个性化签名与安装（每步独立建连满足 daemon 协议约束）。
async fn install_cryptex_ddi(
    session: &mut IosRsdSession,
    assets: &Cryptex1Assets,
) -> Result<(), IdeviceError> {
    let chip_instance = {
        let stream = connect_rsd_stream(session, RSD_CRYPTEXD).await?;
        CryptexdClient::new(stream)
            .await?
            .read_personalization_identifiers()
            .await?
    };
    let nonce = {
        let stream = connect_rsd_stream(session, RSD_CRYPTEXD).await?;
        CryptexdClient::new(stream)
            .await?
            .cryptex_nonce(assets.nonce_domain()?)
            .await?
    };

    let mut request = TSSRequest::new();
    request.add_cryptex1_tags(&assets.build_identity, &chip_instance, &nonce)?;
    let response = request
        .send()
        .await?
        .into_dictionary()
        .ok_or(CryptexdError::MissingField("(TSS response)"))?;
    let im4m = response
        .get("Cryptex1,Ticket")
        .or_else(|| response.get("ApImg4Ticket"))
        .and_then(|v| v.as_data())
        .ok_or(CryptexdError::MissingField("Cryptex1,Ticket"))?
        .to_vec();

    let stream = connect_rsd_stream(session, RSD_CRYPTEXD).await?;
    CryptexdClient::new(stream)
        .await?
        .install(CryptexInstallRequest::new(
            assets.image.clone(),
            assets.trustcache.clone(),
            im4m,
            assets.info.clone(),
            assets.volumehash.clone(),
            assets.cryptex1_properties()?,
        ))
        .await?;

    if is_cryptex_ddi_installed(session).await? {
        Ok(())
    } else {
        Err(IdeviceError::ImageNotMounted)
    }
}

/// 个性化开发者磁盘镜像（iOS 17–26 Personalized DDI）文件路径集合。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PersonalizedDdiPaths {
    pub image: PathBuf,
    pub trustcache: PathBuf,
    pub build_manifest: PathBuf,
}

/// 解析 iOS 版本号字符串（如 `"17.4.1"`、`"18.0"`、`"16"`）的主/次版本号。
pub(crate) fn parse_ios_major_minor(version: &str) -> Option<(u32, u32)> {
    let trimmed = version.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = trimmed.split('.');
    let major: u32 = parts.next()?.trim().parse().ok()?;
    let minor: u32 = match parts.next() {
        Some(m) => {
            let digits: String = m
                .trim()
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if digits.is_empty() {
                0
            } else {
                digits.parse().ok()?
            }
        }
        None => 0,
    };
    Some((major, minor))
}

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
        return Err("Screenshot capture returned empty image data".to_string());
    }
    if bytes.len() > MAX_IOS_SCREENSHOT_BYTES {
        return Err("Screenshot image exceeds 50 MB limit".to_string());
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
        return Err("Screenshot dimensions exceed safe limits".to_string());
    }

    let img = image::load_from_memory(&bytes)
        .map_err(|e| format!("Failed to decode screenshot image: {e}"))?;
    let mut out = Vec::new();
    img.write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
        .map_err(|e| format!("Failed to encode screenshot as PNG: {e}"))?;
    if out.len() > MAX_IOS_SCREENSHOT_BYTES {
        return Err("Encoded PNG screenshot exceeds 50 MB limit".to_string());
    }
    Ok(out)
}

/// 将 `idevice::IdeviceError` 映射为前端可本地化的结构化错误文案。
pub(crate) fn map_ios_idevice_error(err: &IdeviceError, context: &str) -> String {
    if is_pairing_or_trust_idevice_error(err) {
        return "ERR_CODE:IOS_UNTRUSTED".to_string();
    }
    format!("{context}: {err}")
}

/// 判定错误是否属于服务缺失/未就绪（用于触发旧版回退或 DDI 挂载检查）。
fn is_service_unavailable_error(err: &IdeviceError) -> bool {
    match err {
        IdeviceError::ServiceNotFound | IdeviceError::ImageNotMounted => true,
        IdeviceError::UnknownErrorType(msg) => {
            let lower = msg.to_ascii_lowercase();
            lower.contains("invalidservice") || lower.contains("service not found")
        }
        _ => false,
    }
}

/// 格式化 DDI 挂载失败错误；若命中 TSS/网络错误特征，补充直连 `gs.apple.com` 与代理限制说明。
fn format_ddi_mount_error(err: &impl std::fmt::Display) -> String {
    let msg = err.to_string();
    let lower = msg.to_ascii_lowercase();
    let is_net_or_tss = lower.contains("gs.apple.com")
        || lower.contains("tss")
        || lower.contains("http")
        || lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("connection refused")
        || lower.contains("connection reset")
        || lower.contains("dns")
        || lower.contains("resolve");
    if is_net_or_tss {
        format!(
            "ERR_CODE:IOS_DDI_MOUNT_FAILED|{msg} (Note: initial DDI personalization requires direct access to http://gs.apple.com; idevice TSS does not use system HTTP proxies)"
        )
    } else {
        format!("ERR_CODE:IOS_DDI_MOUNT_FAILED|{msg}")
    }
}

/// 收集跨平台候选本地 DDI 搜索根目录（不写入任何系统目录，也不内置 Apple 专有镜像）。
fn collect_local_ddi_roots(custom_dir: Option<&str>) -> Vec<PathBuf> {
    let mut roots = Vec::new();

    if let Some(dir) = custom_dir.map(str::trim).filter(|s| !s.is_empty()) {
        roots.push(PathBuf::from(dir));
    }

    if let Ok(env_dir) = std::env::var("LOGCAT_STUDIO_IOS_DDI_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            roots.push(PathBuf::from(trimmed));
        }
    }

    if cfg!(target_os = "macos") {
        roots.push(PathBuf::from("/Library/Developer/DeveloperDiskImages"));
        roots.push(PathBuf::from(
            "/Applications/Xcode.app/Contents/Developer/Platforms/iPhoneOS.platform/DeviceSupport",
        ));
        roots.push(PathBuf::from(
            "/Applications/Xcode-beta.app/Contents/Developer/Platforms/iPhoneOS.platform/DeviceSupport",
        ));
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            roots.push(home.join("Library/Developer/Xcode/iOS DeviceSupport"));
        }
    }

    if let Some(home) = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
    {
        roots.push(home.join(".pymobiledevice3/DeveloperDiskImages"));
        roots.push(home.join(".pymobiledevice3"));
        roots.push(home.join(".logcat-studio/ios-ddi"));
    }

    if cfg!(target_os = "windows")
        && let Some(local_app_data) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    {
        roots.push(local_app_data.join("LogcatStudio/ios-ddi"));
        roots.push(local_app_data.join("pymobiledevice3/DeveloperDiskImages"));
        roots.push(local_app_data.join("pymobiledevice3"));
    }

    roots
}

/// 受限深度扫描目录列表（跳过符号链接，防循环引用与全盘遍历）。
fn walk_dirs_bounded(roots: &[PathBuf], max_depth: usize) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = roots
        .iter()
        .filter(|p| p.is_dir())
        .rev()
        .map(|p| (p.clone(), 0))
        .collect();

    while let Some((dir, depth)) = stack.pop() {
        dirs.push(dir.clone());
        if depth >= max_depth {
            continue;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<PathBuf> = read_dir
            .flatten()
            .filter_map(|entry| {
                let ft = entry.file_type().ok()?;
                if ft.is_dir() && !ft.is_symlink() {
                    Some(entry.path())
                } else {
                    None
                }
            })
            .collect();
        children.sort();
        for child in children.into_iter().rev() {
            stack.push((child, depth + 1));
        }
    }
    dirs
}

/// 安全解析 `BuildManifest.plist` 中声明的相对资产路径（拒绝绝对路径、盘符前缀、`.`/`..` 与控制字符）。
pub(crate) fn resolve_manifest_rel_path(base: &Path, rel: &str) -> Option<PathBuf> {
    let trimmed = rel.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.chars().any(|c| c.is_control())
    {
        return None;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return None;
    }
    let mut out = base.to_path_buf();
    let mut has_part = false;
    for part in trimmed.split(['/', '\\']) {
        if part.is_empty() {
            continue;
        }
        if part == "." || part == ".." {
            return None;
        }
        has_part = true;
        out.push(part);
    }
    if has_part && out.is_file() {
        Some(out)
    } else {
        None
    }
}

/// 判断目录路径是否明确属于非 iOS 平台镜像目录（防止误选 `macOS_DDI` / `tvOS_DDI` / `watchOS_DDI` / `xrOS_DDI`）。
fn is_non_ios_ddi_dir_path(dir: &Path) -> bool {
    dir.components().any(|comp| {
        let lower = comp.as_os_str().to_string_lossy().to_ascii_lowercase();
        matches!(
            lower.as_str(),
            "macos_ddi"
                | "tvos_ddi"
                | "watchos_ddi"
                | "xros_ddi"
                | "appletvos"
                | "watchos"
                | "xros"
        ) || lower.contains("macos_ddi")
            || lower.contains("tvos_ddi")
            || lower.contains("watchos_ddi")
            || lower.contains("xros_ddi")
            || lower.contains("appletvos")
            || lower.contains("watchos")
            || lower.contains("xros")
    })
}

/// 校验已解析的 `BuildManifest.plist` 字典是否适用于 iOS/iPadOS/iPod 设备。
///
/// 实际 Xcode 中 `macOS_DDI` / `tvOS_DDI` / `watchOS_DDI` / `xrOS_DDI` 与 `iOS_DDI`
/// 均同时包含 `PersonalizedDMG` 与 `Cryptex1,GenericDmg`，必须依据 `SupportedProductTypes` 区分。
fn is_ios_build_manifest_dict(dict: &plist::Dictionary, dir: &Path) -> bool {
    if let Some(types) = dict.get("SupportedProductTypes").and_then(|v| v.as_array())
        && !types.is_empty()
    {
        return types.iter().any(|v| {
            v.as_string().is_some_and(|s| {
                s.starts_with("iPhone") || s.starts_with("iPad") || s.starts_with("iPod")
            })
        });
    }
    !is_non_ios_ddi_dir_path(dir)
}

/// 从已解析的 `BuildManifest.plist` 字典提取真实的 `PersonalizedDMG` 与 `LoadableTrustCache` 路径
/// （兼容新版 Xcode `/Library/Developer/DeveloperDiskImages/iOS_DDI/Restore/` 的编号文件名布局）。
fn parse_personalized_paths_from_dict(
    dir: &Path,
    manifest_path: &Path,
    dict: &plist::Dictionary,
) -> Option<PersonalizedDdiPaths> {
    let identities = dict.get("BuildIdentities").and_then(|v| v.as_array())?;
    for id in identities {
        let Some(manifest) = id
            .as_dictionary()
            .and_then(|d| d.get("Manifest"))
            .and_then(|v| v.as_dictionary())
        else {
            continue;
        };
        let dmg_rel = manifest
            .get("PersonalizedDMG")
            .and_then(|d| d.as_dictionary())
            .and_then(|d| d.get("Info"))
            .and_then(|d| d.as_dictionary())
            .and_then(|d| d.get("Path"))
            .and_then(|v| v.as_string());
        let tc_rel = manifest
            .get("LoadableTrustCache")
            .and_then(|d| d.as_dictionary())
            .and_then(|d| d.get("Info"))
            .and_then(|d| d.as_dictionary())
            .and_then(|d| d.get("Path"))
            .and_then(|v| v.as_string());
        if let (Some(dmg_rel), Some(tc_rel)) = (dmg_rel, tc_rel)
            && let (Some(image), Some(trustcache)) = (
                resolve_manifest_rel_path(dir, dmg_rel),
                resolve_manifest_rel_path(dir, tc_rel),
            )
        {
            return Some(PersonalizedDdiPaths {
                image,
                trustcache,
                build_manifest: manifest_path.to_path_buf(),
            });
        }
    }
    None
}

/// 检查给定目录是否包含完整的 iOS 17–26 Personalized DDI 三件套
/// （优先解析 `BuildManifest.plist` 中的编号文件名，并过滤非 iOS 平台镜像；回退兼容 `Image.dmg` 布局）。
fn personalized_ddi_in_dir(dir: &Path) -> Option<PersonalizedDdiPaths> {
    if is_non_ios_ddi_dir_path(dir) {
        return None;
    }
    let build_manifest = dir.join("BuildManifest.plist");
    if !build_manifest.is_file() {
        return None;
    }
    let meta = std::fs::metadata(&build_manifest).ok()?;
    if meta.len() > MAX_DDI_MANIFEST_BYTES {
        return None;
    }
    let raw = std::fs::read(&build_manifest).ok()?;
    if let Ok(val) = plist::Value::from_reader(Cursor::new(&raw))
        && let Some(dict) = val.as_dictionary()
    {
        if !is_ios_build_manifest_dict(dict, dir) {
            return None;
        }
        if let Some(found) = parse_personalized_paths_from_dict(dir, &build_manifest, dict) {
            return Some(found);
        }
    }
    let image = dir.join("Image.dmg");
    let trustcache = dir.join("Image.dmg.trustcache");
    if image.is_file() && trustcache.is_file() {
        Some(PersonalizedDdiPaths {
            image,
            trustcache,
            build_manifest,
        })
    } else {
        None
    }
}

/// 在给定根目录列表中查找 iOS 17–26 Personalized DDI。
pub(crate) fn discover_local_personalized_ddi_in(
    roots: &[PathBuf],
) -> Option<PersonalizedDdiPaths> {
    for root in roots {
        if !root.is_dir() {
            continue;
        }
        // 优先命中常见固定布局，减少目录遍历
        for rel in [
            "",
            "Restore",
            "PersonalizedImages/Xcode_iOS_DDI_Personalized/Restore",
            "iOS_DDI/Restore",
        ] {
            let candidate = if rel.is_empty() {
                root.clone()
            } else {
                root.join(rel)
            };
            if let Some(found) = personalized_ddi_in_dir(&candidate) {
                return Some(found);
            }
        }
    }

    for dir in walk_dirs_bounded(roots, DDI_SCAN_MAX_DEPTH) {
        if let Some(found) = personalized_ddi_in_dir(&dir) {
            return Some(found);
        }
    }
    None
}

/// 判断目录是否为 iOS 27+ Cryptex1 DDI `Restore` 目录（含引用 `Cryptex1,GenericDmg` 的 `BuildManifest.plist`，并过滤非 iOS 平台）。
fn is_cryptex_ddi_dir(dir: &Path) -> bool {
    if is_non_ios_ddi_dir_path(dir) {
        return false;
    }
    let manifest = dir.join("BuildManifest.plist");
    if !manifest.is_file() {
        return false;
    }
    let Ok(meta) = std::fs::metadata(&manifest) else {
        return false;
    };
    if meta.len() > MAX_DDI_MANIFEST_BYTES {
        return false;
    }
    let Ok(raw) = std::fs::read(&manifest) else {
        return false;
    };
    if !raw
        .windows(b"Cryptex1,GenericDmg".len())
        .any(|w| w == b"Cryptex1,GenericDmg")
    {
        return false;
    }
    if let Ok(val) = plist::Value::from_reader(Cursor::new(&raw))
        && let Some(dict) = val.as_dictionary()
    {
        return is_ios_build_manifest_dict(dict, dir);
    }
    true
}

/// 在给定根目录列表中查找 iOS 27+ Cryptex1 DDI 目录。
pub(crate) fn discover_local_cryptex_ddi_in(roots: &[PathBuf]) -> Option<PathBuf> {
    for root in roots {
        if !root.is_dir() {
            continue;
        }
        for rel in [
            "",
            "Restore",
            "iOS_DDI/Restore",
            "PersonalizedImages/Xcode_iOS_DDI_Personalized/Restore",
        ] {
            let candidate = if rel.is_empty() {
                root.clone()
            } else {
                root.join(rel)
            };
            if is_cryptex_ddi_dir(&candidate) {
                return Some(candidate);
            }
        }
    }
    walk_dirs_bounded(roots, DDI_SCAN_MAX_DEPTH)
        .into_iter()
        .find(|dir| is_cryptex_ddi_dir(dir))
}

/// 在给定根目录列表中查找匹配指定 iOS `major.minor` 的旧版 Developer Disk Image（iOS ≤16）。
pub(crate) fn discover_local_legacy_ddi_in(
    roots: &[PathBuf],
    major: u32,
    minor: u32,
) -> Option<(PathBuf, PathBuf)> {
    let prefix = format!("{major}.{minor}");
    let prefix_space = format!("{prefix} ");
    let prefix_dot = format!("{prefix}.");
    for dir in walk_dirs_bounded(roots, DDI_SCAN_MAX_DEPTH) {
        let Some(name) = dir.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name == prefix || name.starts_with(&prefix_space) || name.starts_with(&prefix_dot) {
            let img = dir.join("DeveloperDiskImage.dmg");
            let sig = dir.join("DeveloperDiskImage.dmg.signature");
            if img.is_file() && sig.is_file() {
                return Some((img, sig));
            }
        }
    }
    None
}

/// 读取受体积上限约束的本地 DDI 文件内容（防超大文件 OOM）。
async fn read_bounded_ddi_file(
    path: &Path,
    max_bytes: u64,
    label: &str,
) -> Result<Vec<u8>, String> {
    let meta = tokio::fs::metadata(path)
        .await
        .map_err(|e| format!("Failed to stat {label} ({}): {e}", path.display()))?;
    if meta.len() > max_bytes {
        return Err(format!("{label} exceeds safe size limit"));
    }
    tokio::fs::read(path)
        .await
        .map_err(|e| format!("Failed to read {label} ({}): {e}", path.display()))
}

/// 建立纯用户态 `CoreDeviceProxy` + `jktcp` + `RsdHandshake` 会话。
async fn open_rsd_session(provider: &UsbmuxdProvider) -> Result<IosRsdSession, IdeviceError> {
    let proxy = CoreDeviceProxy::connect(provider).await?;
    let rsd_port = proxy.tunnel_info().server_rsd_port;
    let adapter = proxy.create_software_tunnel()?;
    let mut handle = adapter.to_async_handle();
    let rsd_stream = match handle.connect_to_service_port(rsd_port).await {
        Ok(s) => s,
        Err(e) => {
            let _ = handle.close().await;
            return Err(e);
        }
    };
    let handshake = match RsdHandshake::new(rsd_stream).await {
        Ok(h) => h,
        Err(e) => {
            let _ = handle.close().await;
            return Err(e);
        }
    };
    Ok(IosRsdSession { handle, handshake })
}

/// 查询 Lockdown 基础值（`UniqueChipID` 与 `ProductVersion`）。
async fn query_lockdown_ecid_and_version(
    provider: &UsbmuxdProvider,
) -> Result<(Option<u64>, Option<String>), String> {
    tokio::time::timeout(LOCKDOWN_QUERY_TIMEOUT, async {
        let mut lockdown = LockdownClient::connect(provider)
            .await
            .map_err(|e| map_ios_idevice_error(&e, "Failed to connect Lockdown"))?;
        let pairing = provider
            .get_pairing_file()
            .await
            .map_err(|e| map_ios_idevice_error(&e, "Failed to read pairing record"))?;
        lockdown
            .start_session(&pairing)
            .await
            .map_err(|e| map_ios_idevice_error(&e, "Failed to start Lockdown session"))?;
        let ecid = lockdown
            .get_value(Some("UniqueChipID"), None)
            .await
            .ok()
            .and_then(|v| v.as_unsigned_integer());
        let version = lockdown
            .get_value(Some("ProductVersion"), None)
            .await
            .ok()
            .and_then(|v| v.as_string().map(str::to_string));
        Ok((ecid, version))
    })
    .await
    .map_err(|_| "Timed out querying iOS device metadata".to_string())?
}

/// 检查开发者模式与 DDI 挂载状态，并在本机存在 DDI 时按需自动挂载。
///
/// 返回 `Ok(true)` 表示刚刚新挂载了 DDI（调用方应重开 RSD 会话并重试一次）；
/// 返回 `Ok(false)` 表示 DDI 本已挂载（若服务仍缺失，应提示该机型/系统不支持）。
async fn ensure_ios_developer_ready(
    cache: &IosDeviceCache,
    provider: &UsbmuxdProvider,
    rsd_session: Option<&mut IosRsdSession>,
) -> Result<bool, String> {
    let custom_ddi_dir = cache.get_custom_ddi_dir();
    // 第一步：通过 AMFI 检查开发者模式；若关闭则尝试在设备设置中显示开关并提示用户开启
    let dev_mode_check = tokio::time::timeout(AMFI_TIMEOUT, async {
        let mut amfi = AmfiClient::connect(provider).await?;
        let enabled = amfi.get_developer_mode_status().await?;
        if !enabled {
            let _ = amfi.reveal_developer_mode_option_in_ui().await;
        }
        Ok::<bool, IdeviceError>(enabled)
    })
    .await;

    if let Ok(Ok(false)) = dev_mode_check {
        return Err("ERR_CODE:IOS_DEV_MODE_OFF".to_string());
    }
    if let Ok(Err(ref e)) = dev_mode_check
        && is_pairing_or_trust_idevice_error(e)
    {
        return Err("ERR_CODE:IOS_UNTRUSTED".to_string());
    }

    // 第二步：iOS 27+ Cryptex1 DDI 通道
    if let Some(sess) = rsd_session
        && sess.handshake.services.contains_key(RSD_CRYPTEXD)
    {
        if let Ok(true) = tokio::time::timeout(AMFI_TIMEOUT, is_cryptex_ddi_installed(sess))
            .await
            .unwrap_or(Ok(false))
        {
            return Ok(false);
        }
        let custom_dir_scan = custom_ddi_dir.clone();
        let ddi_dir = tokio::task::spawn_blocking(move || {
            let roots = collect_local_ddi_roots(custom_dir_scan.as_deref());
            discover_local_cryptex_ddi_in(&roots)
        })
        .await
        .map_err(|e| format!("DDI scan task failed: {e}"))?
        .ok_or_else(|| "ERR_CODE:IOS_DDI_REQUIRED".to_string())?;

        tokio::time::timeout(DDI_MOUNT_TIMEOUT, async {
            let assets = Cryptex1Assets::load(&ddi_dir)
                .await
                .map_err(|e| format_ddi_mount_error(&e))?;
            install_cryptex_ddi(sess, &assets)
                .await
                .map_err(|e| format_ddi_mount_error(&e))?;
            Ok::<(), String>(())
        })
        .await
        .map_err(|_| format_ddi_mount_error(&"Timed out installing Cryptex1 DDI"))??;
        return Ok(true);
    }

    // 第三步：iOS 17–26 Personalized DDI 或 iOS ≤16 Legacy Developer DDI
    let (ecid_opt, version_opt) = query_lockdown_ecid_and_version(provider).await?;
    let (major, minor) = version_opt
        .as_deref()
        .and_then(parse_ios_major_minor)
        .unwrap_or((17, 0));

    let mounted = tokio::time::timeout(AMFI_TIMEOUT, async {
        let mut mounter = ImageMounter::connect(provider).await?;
        let devices = mounter.copy_devices().await?;
        Ok::<bool, IdeviceError>(!devices.is_empty())
    })
    .await;
    if let Ok(Ok(true)) = mounted {
        return Ok(false);
    }
    if let Ok(Err(ref e)) = mounted
        && is_pairing_or_trust_idevice_error(e)
    {
        return Err("ERR_CODE:IOS_UNTRUSTED".to_string());
    }

    if major >= 17 {
        let custom_dir_scan = custom_ddi_dir.clone();
        let paths = tokio::task::spawn_blocking(move || {
            let roots = collect_local_ddi_roots(custom_dir_scan.as_deref());
            discover_local_personalized_ddi_in(&roots)
        })
        .await
        .map_err(|e| format!("DDI scan task failed: {e}"))?
        .ok_or_else(|| "ERR_CODE:IOS_DDI_REQUIRED".to_string())?;

        let ecid = ecid_opt.ok_or_else(|| {
            "ERR_CODE:IOS_DDI_MOUNT_FAILED|Missing device UniqueChipID".to_string()
        })?;

        let image = read_bounded_ddi_file(&paths.image, MAX_DDI_FILE_BYTES, "PersonalizedDMG")
            .await
            .map_err(|e| format_ddi_mount_error(&e))?;
        let trustcache = read_bounded_ddi_file(
            &paths.trustcache,
            MAX_DDI_MANIFEST_BYTES,
            "LoadableTrustCache",
        )
        .await
        .map_err(|e| format_ddi_mount_error(&e))?;
        let manifest = read_bounded_ddi_file(
            &paths.build_manifest,
            MAX_DDI_MANIFEST_BYTES,
            "BuildManifest.plist",
        )
        .await
        .map_err(|e| format_ddi_mount_error(&e))?;

        tokio::time::timeout(DDI_MOUNT_TIMEOUT, async {
            let mut mounter = ImageMounter::connect(provider)
                .await
                .map_err(|e| format_ddi_mount_error(&e))?;
            mounter
                .mount_personalized(provider, image, trustcache, &manifest, None, ecid)
                .await
                .map_err(|e| format_ddi_mount_error(&e))?;
            Ok::<(), String>(())
        })
        .await
        .map_err(|_| format_ddi_mount_error(&"Timed out mounting personalized DDI"))??;
        Ok(true)
    } else {
        let custom_dir_scan = custom_ddi_dir;
        let (img_path, sig_path) = tokio::task::spawn_blocking(move || {
            let roots = collect_local_ddi_roots(custom_dir_scan.as_deref());
            discover_local_legacy_ddi_in(&roots, major, minor)
        })
        .await
        .map_err(|e| format!("DDI scan task failed: {e}"))?
        .ok_or_else(|| "ERR_CODE:IOS_DDI_REQUIRED".to_string())?;

        let image = read_bounded_ddi_file(&img_path, MAX_DDI_FILE_BYTES, "DeveloperDiskImage.dmg")
            .await
            .map_err(|e| format_ddi_mount_error(&e))?;
        let signature = read_bounded_ddi_file(
            &sig_path,
            MAX_DDI_MANIFEST_BYTES,
            "DeveloperDiskImage.dmg.signature",
        )
        .await
        .map_err(|e| format_ddi_mount_error(&e))?;

        tokio::time::timeout(DDI_MOUNT_TIMEOUT, async {
            let mut mounter = ImageMounter::connect(provider)
                .await
                .map_err(|e| format_ddi_mount_error(&e))?;
            mounter
                .mount_developer(&image, signature)
                .await
                .map_err(|e| format_ddi_mount_error(&e))?;
            Ok::<(), String>(())
        })
        .await
        .map_err(|_| format_ddi_mount_error(&"Timed out mounting developer DDI"))??;
        Ok(true)
    }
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
        return Some(res);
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

/// 通过 `CoreDevice` / DVT（iOS 17+）或 `screenshotr`（iOS ≤16）截取设备屏幕并返回 PNG Data URL。
pub async fn take_ios_screenshot(cache: &IosDeviceCache, udid: &str) -> Result<String, String> {
    if !is_valid_ios_udid(udid) {
        return Err(format!("Invalid iOS UDID: {udid}"));
    }
    let dev = find_usbmuxd_device(udid).await?;
    let provider = build_provider(&dev);

    // Wi-Fi 同步连接无法建立 CoreDeviceProxy 隧道；iOS ≤16 仍可直走 Lockdown `screenshotr`
    if matches!(dev.connection_type, Connection::Network(_)) {
        let first = tokio::time::timeout(SCREENSHOT_TIMEOUT, async {
            let mut svc = ScreenshotService::connect(&provider).await?;
            svc.take_screenshot().await
        })
        .await
        .map_err(|_| "iOS screenshot timed out (15s)".to_string())?;

        return match first {
            Ok(bytes) => encode_screenshot_data_url(bytes).await,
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
                .map_err(|_| "iOS screenshot timed out (15s)".to_string())?
                .map_err(|err| map_ios_idevice_error(&err, "iOS screenshot failed"))?;
                encode_screenshot_data_url(retry).await
            }
            Err(e) => Err(map_ios_idevice_error(&e, "iOS screenshot failed")),
        };
    }

    match tokio::time::timeout(TUNNEL_CONNECT_TIMEOUT, open_rsd_session(&provider)).await {
        Ok(Ok(mut session)) => {
            let first =
                tokio::time::timeout(SCREENSHOT_TIMEOUT, capture_screenshot_via_rsd(&mut session))
                    .await
                    .map_err(|_| "iOS screenshot timed out (15s)".to_string())?;

            if let Some(res) = first {
                session.close().await;
                let bytes = res.map_err(|e| map_ios_idevice_error(&e, "iOS screenshot failed"))?;
                return encode_screenshot_data_url(bytes).await;
            }

            let mounted = ensure_ios_developer_ready(cache, &provider, Some(&mut session)).await;
            session.close().await;
            if !mounted? {
                return Err("ERR_CODE:IOS_SERVICE_UNSUPPORTED|screencaptureservice".to_string());
            }

            let mut retry_session =
                tokio::time::timeout(TUNNEL_CONNECT_TIMEOUT, open_rsd_session(&provider))
                    .await
                    .map_err(|_| {
                        "ERR_CODE:IOS_TUNNEL_UNAVAILABLE|Timed out opening RSD tunnel".to_string()
                    })?
                    .map_err(|e| map_ios_idevice_error(&e, "ERR_CODE:IOS_TUNNEL_UNAVAILABLE"))?;
            let retry_res = tokio::time::timeout(
                SCREENSHOT_TIMEOUT,
                capture_screenshot_via_rsd(&mut retry_session),
            )
            .await
            .map_err(|_| "iOS screenshot timed out (15s)".to_string())?;
            retry_session.close().await;

            match retry_res {
                Some(Ok(bytes)) => encode_screenshot_data_url(bytes).await,
                Some(Err(e)) => Err(map_ios_idevice_error(&e, "iOS screenshot failed")),
                None => Err("ERR_CODE:IOS_SERVICE_UNSUPPORTED|screencaptureservice".to_string()),
            }
        }
        Ok(Err(err)) if is_pairing_or_trust_idevice_error(&err) => {
            Err("ERR_CODE:IOS_UNTRUSTED".to_string())
        }
        Ok(Err(_)) | Err(_) => {
            // iOS ≤16 不支持 CoreDeviceProxy，回退至 Lockdown `com.apple.mobile.screenshotr`
            let first = tokio::time::timeout(SCREENSHOT_TIMEOUT, async {
                let mut svc = ScreenshotService::connect(&provider).await?;
                svc.take_screenshot().await
            })
            .await
            .map_err(|_| "iOS screenshot timed out (15s)".to_string())?;

            match first {
                Ok(bytes) => encode_screenshot_data_url(bytes).await,
                Err(e) if is_pairing_or_trust_idevice_error(&e) => {
                    Err("ERR_CODE:IOS_UNTRUSTED".to_string())
                }
                Err(e) if is_service_unavailable_error(&e) => {
                    if !ensure_ios_developer_ready(cache, &provider, None).await? {
                        return Err("ERR_CODE:IOS_SERVICE_UNSUPPORTED|screenshotr".to_string());
                    }
                    let retry = tokio::time::timeout(SCREENSHOT_TIMEOUT, async {
                        let mut svc = ScreenshotService::connect(&provider).await?;
                        svc.take_screenshot().await
                    })
                    .await
                    .map_err(|_| "iOS screenshot timed out (15s)".to_string())?
                    .map_err(|err| map_ios_idevice_error(&err, "iOS screenshot failed"))?;
                    encode_screenshot_data_url(retry).await
                }
                Err(e) => Err(map_ios_idevice_error(&e, "iOS screenshot failed")),
            }
        }
    }
}

/// 打开并确保目标 RSD 服务已就绪（按需触发开发者模式检查与本地 DDI 自动挂载重试一次）。
async fn open_rsd_for_service(
    cache: &IosDeviceCache,
    provider: &UsbmuxdProvider,
    service_name: &'static str,
    short_label: &'static str,
) -> Result<IosRsdSession, String> {
    let mut session = tokio::time::timeout(TUNNEL_CONNECT_TIMEOUT, open_rsd_session(provider))
        .await
        .map_err(|_| {
            "ERR_CODE:IOS_TUNNEL_UNAVAILABLE|Timed out opening CoreDevice RSD tunnel".to_string()
        })?
        .map_err(|e| {
            if is_pairing_or_trust_idevice_error(&e) {
                "ERR_CODE:IOS_UNTRUSTED".to_string()
            } else if is_service_unavailable_error(&e) {
                "ERR_CODE:IOS_REQUIRES_IOS17".to_string()
            } else {
                format!("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|{e}")
            }
        })?;

    if session.handshake.services.contains_key(service_name) {
        return Ok(session);
    }

    let mounted = ensure_ios_developer_ready(cache, provider, Some(&mut session)).await;
    session.close().await;
    if !mounted? {
        return Err(format!("ERR_CODE:IOS_SERVICE_UNSUPPORTED|{short_label}"));
    }

    let mut retry_session =
        tokio::time::timeout(TUNNEL_CONNECT_TIMEOUT, open_rsd_session(provider))
            .await
            .map_err(|_| {
                "ERR_CODE:IOS_TUNNEL_UNAVAILABLE|Timed out reopening CoreDevice RSD tunnel"
                    .to_string()
            })?
            .map_err(|e| {
                if is_pairing_or_trust_idevice_error(&e) {
                    "ERR_CODE:IOS_UNTRUSTED".to_string()
                } else {
                    format!("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|{e}")
                }
            })?;

    if !retry_session.handshake.services.contains_key(service_name) {
        retry_session.close().await;
        return Err(format!("ERR_CODE:IOS_SERVICE_UNSUPPORTED|{short_label}"));
    }
    Ok(retry_session)
}

/// 读取 iOS 设备通用剪贴板中的 UTF-8 文本（需 iOS 17+ CoreDevice `pasteboardservice`）。
pub async fn pull_ios_clipboard(cache: &IosDeviceCache, udid: &str) -> Result<String, String> {
    if !is_valid_ios_udid(udid) {
        return Err(format!("Invalid iOS UDID: {udid}"));
    }
    let dev = find_usbmuxd_device(udid).await?;
    if matches!(dev.connection_type, Connection::Network(_)) {
        return Err("ERR_CODE:IOS_REQUIRES_USB".to_string());
    }
    let provider = build_provider(&dev);
    let mut session =
        open_rsd_for_service(cache, &provider, RSD_PASTEBOARD, "pasteboardservice").await?;

    let res = tokio::time::timeout(CLIPBOARD_TIMEOUT, async {
        let stream = connect_rsd_stream(&mut session, RSD_PASTEBOARD).await?;
        let mut client =
            <PasteboardServiceClient<Box<dyn ReadWrite>> as RsdService>::from_stream(stream)
                .await?;
        let snapshot = client.get(GENERAL_PASTEBOARD).await?;
        Ok::<String, IdeviceError>(snapshot.text().unwrap_or_default())
    })
    .await;
    session.close().await;

    let text = res
        .map_err(|_| "iOS clipboard pull timed out (10s)".to_string())?
        .map_err(|e| map_ios_idevice_error(&e, "Failed to read iOS clipboard"))?;
    if text.len() > MAX_IOS_CLIPBOARD_BYTES {
        return Err("ERR_CODE:CLIPBOARD_TOO_LARGE".to_string());
    }
    Ok(text)
}

/// 将 UTF-8 文本写入 iOS 设备通用剪贴板（需 iOS 17+ CoreDevice `pasteboardservice`）。
pub async fn push_ios_clipboard(
    cache: &IosDeviceCache,
    udid: &str,
    raw_text: &str,
) -> Result<String, String> {
    if !is_valid_ios_udid(udid) {
        return Err(format!("Invalid iOS UDID: {udid}"));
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

    let dev = find_usbmuxd_device(udid).await?;
    if matches!(dev.connection_type, Connection::Network(_)) {
        return Err("ERR_CODE:IOS_REQUIRES_USB".to_string());
    }
    let provider = build_provider(&dev);
    let mut session =
        open_rsd_for_service(cache, &provider, RSD_PASTEBOARD, "pasteboardservice").await?;

    let res = tokio::time::timeout(CLIPBOARD_TIMEOUT, async {
        let stream = connect_rsd_stream(&mut session, RSD_PASTEBOARD).await?;
        let mut client =
            <PasteboardServiceClient<Box<dyn ReadWrite>> as RsdService>::from_stream(stream)
                .await?;
        client.set_text(&normalized, GENERAL_PASTEBOARD).await
    })
    .await;
    session.close().await;

    res.map_err(|_| "iOS clipboard push timed out (10s)".to_string())?
        .map_err(|e| map_ios_idevice_error(&e, "Failed to write iOS clipboard"))?;
    Ok(normalized)
}

/// 重启应用时用于实时回传 `stdout`/`stderr`（`print()` / `NSLog`）的目标日志流上下文。
pub type IosStdioTarget = (
    tauri::AppHandle,
    String,
    Arc<Mutex<StreamStore>>,
    watch::Receiver<bool>,
);

/// 将 `OpenStdioSocketClient` 读取到的单行明文转换为 `LogEntry`（归入 `buffer = "app"`、`tag = "stdout"`）。
pub(crate) fn stdio_line_to_log_entry(line: &str, pid: u32, bundle_id: &str) -> Option<LogEntry> {
    let trimmed = line.trim_end_matches(['\r', '\n', '\0']);
    if trimmed.trim().is_empty() {
        return None;
    }
    let (timestamp_sec, timestamp_nanos) = now_epoch();
    let short_name = bundle_id
        .rsplit('.')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(bundle_id);
    let message = if trimmed.len() > MAX_STDIO_LINE_BYTES {
        let mut end = MAX_STDIO_LINE_BYTES;
        while end > 0 && !trimmed.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}... [truncated]", &trimmed[..end])
    } else {
        trimmed.to_string()
    };
    let (is_crash, is_stacktrace) = detect_ios_crash_and_stack("stdout", LogLevel::Info, &message);
    let level = if is_crash {
        LogLevel::Error
    } else {
        LogLevel::Info
    };
    Some(LogEntry {
        id: 0,
        entry_type: EntryType::Log,
        timestamp_sec,
        timestamp_nanos,
        pid,
        tid: 0,
        uid: None,
        level,
        tag: "stdout".to_string(),
        package_name: bundle_id.to_string(),
        process_name: short_name.to_string(),
        message,
        is_crash,
        is_stacktrace,
        line_count: 1,
        buffer: "app".to_string(),
    })
}

/// 在后台持续消费 `OpenStdioSocketClient` 的 `stdout`/`stderr` 行并节流刷入目标 `StreamStore`。
///
/// 使用堆 `Vec<u8>` 行缓冲（不跨 `.await` 持有大栈数组）；退出或取消时主动关闭 `IosRsdSession`。
fn spawn_ios_stdio_pump(
    mut session: IosRsdSession,
    stdio: OpenStdioSocketClient,
    pid: u32,
    bundle_id: String,
    target: IosStdioTarget,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let (app, stream_key, store, mut shutdown_rx) = target;
    tauri::async_runtime::spawn(async move {
        let mut reader = BufReader::new(stdio.inner);
        let mut line_buf: Vec<u8> = Vec::with_capacity(512);
        let mut batch: Vec<LogEntry> = Vec::with_capacity(STDIO_BATCH_MAX);
        let mut flush_tick = tokio::time::interval(Duration::from_millis(100));
        flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                _ = cancel_rx.changed() => {
                    if *cancel_rx.borrow() {
                        break;
                    }
                }
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = flush_tick.tick() => {
                    if !batch.is_empty() {
                        commit_batch(&app, &stream_key, &store, &mut batch, false).await;
                    } else {
                        flush_unemitted_if_due(&app, &stream_key, &store, false).await;
                    }
                }
                eof_or_bytes = async {
                    line_buf.clear();
                    let mut saw_any = false;
                    loop {
                        let available = match reader.fill_buf().await {
                            Ok(buf) => buf,
                            Err(_) => return None,
                        };
                        if available.is_empty() {
                            return if saw_any { Some(()) } else { None };
                        }
                        saw_any = true;
                        let (done, used) = match available.iter().position(|&b| b == b'\n') {
                            Some(pos) => (true, pos + 1),
                            None => (false, available.len()),
                        };
                        let remain = MAX_STDIO_LINE_BYTES.saturating_sub(line_buf.len());
                        if remain > 0 {
                            let take = used.min(remain);
                            line_buf.extend_from_slice(&available[..take]);
                        }
                        reader.consume(used);
                        if done {
                            return Some(());
                        }
                    }
                } => {
                    match eof_or_bytes {
                        Some(()) => {
                            let decoded = String::from_utf8_lossy(&line_buf);
                            if let Some(entry) = stdio_line_to_log_entry(&decoded, pid, &bundle_id) {
                                batch.push(entry);
                                if batch.len() >= STDIO_BATCH_MAX {
                                    commit_batch(&app, &stream_key, &store, &mut batch, false).await;
                                }
                            }
                        }
                        None => break,
                    }
                }
            }
        }

        if !batch.is_empty() {
            commit_batch(&app, &stream_key, &store, &mut batch, true).await;
        } else {
            flush_unemitted_if_due(&app, &stream_key, &store, true).await;
        }
        session.close().await;
    });
}

/// 在 iOS 设备上执行应用进程控制动作（支持 `"force_stop"` 与 `"restart"`）。
///
/// 当 `action == "restart"` 且传入 `stdio_target` 时，会尽力通过 CoreDevice `openstdiosocket`
/// 挂载应用的 `stdout`/`stderr` 管道，以明文捕获 Swift `print()` / `NSLog` 等控制台输出。
pub async fn ios_process_debug_action(
    cache: &IosDeviceCache,
    udid: &str,
    action: &str,
    package_name: Option<&str>,
    stdio_target: Option<IosStdioTarget>,
) -> Result<String, String> {
    if !is_valid_ios_udid(udid) {
        return Err(format!("Invalid iOS UDID: {udid}"));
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
        return Err(format!("Invalid iOS bundle ID: {bundle_id}"));
    }

    let dev = find_usbmuxd_device(udid).await?;
    if matches!(dev.connection_type, Connection::Network(_)) {
        return Err("ERR_CODE:IOS_REQUIRES_USB".to_string());
    }
    let provider = build_provider(&dev);
    let mut session = open_rsd_for_service(cache, &provider, RSD_APP_SERVICE, "appservice").await?;

    let exec_names_fallback: Vec<String> = if action == "force_stop" {
        fetch_ios_app_index(cache, udid)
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
                if let (Some((stdio_client, _)), Some(target)) = (stdio_pair, stdio_target) {
                    let (cancel_tx, cancel_rx) = watch::channel(false);
                    cache.replace_stdio_cancel(udid, cancel_tx);
                    spawn_ios_stdio_pump(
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
                return Err("iOS app action timed out (15s)".to_string());
            }
        }
    }

    let res = tokio::time::timeout(APP_ACTION_TIMEOUT, async {
        let stream = connect_rsd_stream(&mut session, RSD_APP_SERVICE).await?;
        let mut client = AppServiceClient::new(stream).await?;
        // 优先通过 list_apps 获取真实 .app 安装路径进行精确前缀匹配，避免误杀同名进程
        let bundle_path = client
            .list_apps(true, true, true, true, false)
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

    res.map_err(|_| "iOS app action timed out (15s)".to_string())?
        .map_err(|e| map_ios_idevice_error(&e, "iOS app action failed"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use idevice::services::core_device::ExecutableUrl;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "logcat_ios_ddi_{tag}_{}_{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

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
    fn discovers_personalized_cryptex_and_legacy_ddi_layouts() {
        let root = make_temp_dir("layouts");

        // Personalized DDI
        let p_dir = root.join("personalized/PersonalizedImages/Xcode_iOS_DDI_Personalized/Restore");
        std::fs::create_dir_all(&p_dir).unwrap();
        std::fs::write(p_dir.join("Image.dmg"), b"dmg").unwrap();
        std::fs::write(p_dir.join("Image.dmg.trustcache"), b"tc").unwrap();
        std::fs::write(p_dir.join("BuildManifest.plist"), b"plist").unwrap();
        assert_eq!(
            discover_local_personalized_ddi_in(&[root.join("personalized")]),
            Some(PersonalizedDdiPaths {
                image: p_dir.join("Image.dmg"),
                trustcache: p_dir.join("Image.dmg.trustcache"),
                build_manifest: p_dir.join("BuildManifest.plist"),
            })
        );

        // Cryptex1 DDI
        let c_dir = root.join("cryptex/Restore");
        std::fs::create_dir_all(&c_dir).unwrap();
        std::fs::write(
            c_dir.join("BuildManifest.plist"),
            b"<key>Cryptex1,GenericDmg</key>",
        )
        .unwrap();
        assert_eq!(
            discover_local_cryptex_ddi_in(&[root.join("cryptex")]),
            Some(c_dir)
        );

        // Legacy DDI
        let l_dir = root.join("legacy/16.4 (20E247)");
        std::fs::create_dir_all(&l_dir).unwrap();
        std::fs::write(l_dir.join("DeveloperDiskImage.dmg"), b"dmg").unwrap();
        std::fs::write(l_dir.join("DeveloperDiskImage.dmg.signature"), b"sig").unwrap();
        assert_eq!(
            discover_local_legacy_ddi_in(&[root.join("legacy")], 16, 4),
            Some((
                l_dir.join("DeveloperDiskImage.dmg"),
                l_dir.join("DeveloperDiskImage.dmg.signature"),
            ))
        );
        assert_eq!(
            discover_local_legacy_ddi_in(&[root.join("legacy")], 15, 7),
            None
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn converts_stdio_lines_with_app_buffer_and_crash_detection() {
        assert!(stdio_line_to_log_entry("   \r\n", 123, "com.example.demo").is_none());
        assert!(stdio_line_to_log_entry("", 123, "com.example.demo").is_none());

        let normal =
            stdio_line_to_log_entry("hello from Swift print()\r\n", 456, "com.example.demo")
                .unwrap();
        assert_eq!(normal.buffer, "app");
        assert_eq!(normal.tag, "stdout");
        assert_eq!(normal.pid, 456);
        assert_eq!(normal.package_name, "com.example.demo");
        assert_eq!(normal.process_name, "demo");
        assert_eq!(normal.level, LogLevel::Info);
        assert_eq!(normal.message, "hello from Swift print()");
        assert!(!normal.is_crash);

        let crash = stdio_line_to_log_entry(
            "*** Terminating app due to uncaught exception 'NSRangeException'",
            456,
            "com.example.demo",
        )
        .unwrap();
        assert!(crash.is_crash);
        assert_eq!(crash.level, LogLevel::Error);
    }

    #[test]
    fn discovers_numbered_xcode_personalized_ddi_and_blocks_traversal() {
        let root = make_temp_dir("numbered_pdi");
        let r_dir = root.join("iOS_DDI/Restore");
        let fw_dir = r_dir.join("Firmware");
        std::fs::create_dir_all(&fw_dir).unwrap();
        let dmg = r_dir.join("022-22798-052.dmg");
        let tc = fw_dir.join("022-22798-052.dmg.trustcache");
        std::fs::write(&dmg, b"dmg").unwrap();
        std::fs::write(&tc, b"tc").unwrap();
        let manifest_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>BuildIdentities</key><array><dict>
    <key>Manifest</key><dict>
      <key>PersonalizedDMG</key><dict><key>Info</key><dict><key>Path</key><string>022-22798-052.dmg</string></dict></dict>
      <key>LoadableTrustCache</key><dict><key>Info</key><dict><key>Path</key><string>Firmware/022-22798-052.dmg.trustcache</string></dict></dict>
    </dict>
  </dict></array>
</dict></plist>"#;
        let mf = r_dir.join("BuildManifest.plist");
        std::fs::write(&mf, manifest_xml.as_bytes()).unwrap();

        assert_eq!(
            discover_local_personalized_ddi_in(std::slice::from_ref(&root)),
            Some(PersonalizedDdiPaths {
                image: dmg,
                trustcache: tc,
                build_manifest: mf,
            })
        );
        assert!(resolve_manifest_rel_path(&r_dir, "../escape.dmg").is_none());
        assert!(resolve_manifest_rel_path(&r_dir, "/etc/passwd").is_none());
        assert!(resolve_manifest_rel_path(&r_dir, "C:\\Windows\\system32").is_none());
        assert!(format_ddi_mount_error(&"failed connecting to gs.apple.com").contains("proxies"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn filters_non_ios_ddi_manifests_and_scans_depth_five() {
        let root = make_temp_dir("platform_filter");
        let make_ddi = |rel_dir: &str,
                        product_type: &str|
         -> (PathBuf, PathBuf, PathBuf, PathBuf) {
            let r_dir = root.join(rel_dir);
            let fw_dir = r_dir.join("Firmware");
            std::fs::create_dir_all(&fw_dir).unwrap();
            let dmg = r_dir.join("022-00001.dmg");
            let tc = fw_dir.join("022-00001.dmg.trustcache");
            std::fs::write(&dmg, b"dmg").unwrap();
            std::fs::write(&tc, b"tc").unwrap();
            let manifest_xml = format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>SupportedProductTypes</key><array><string>{product_type}</string></array>
  <key>BuildIdentities</key><array><dict>
    <key>Manifest</key><dict>
      <key>PersonalizedDMG</key><dict><key>Info</key><dict><key>Path</key><string>022-00001.dmg</string></dict></dict>
      <key>LoadableTrustCache</key><dict><key>Info</key><dict><key>Path</key><string>Firmware/022-00001.dmg.trustcache</string></dict></dict>
      <key>Cryptex1,GenericDmg</key><dict><key>Info</key><dict><key>Path</key><string>022-00001.dmg</string></dict></dict>
    </dict>
  </dict></array>
</dict></plist>"#
            );
            let mf = r_dir.join("BuildManifest.plist");
            std::fs::write(&mf, manifest_xml.as_bytes()).unwrap();
            (r_dir, dmg, tc, mf)
        };

        // 仅含 macOS / watchOS 镜像时均不得误匹配
        make_ddi("macOS_DDI/Restore", "Mac14,10");
        make_ddi("watchOS_DDI/Restore", "Watch6,1");
        assert_eq!(
            discover_local_personalized_ddi_in(std::slice::from_ref(&root)),
            None
        );
        assert_eq!(
            discover_local_cryptex_ddi_in(std::slice::from_ref(&root)),
            None
        );

        // 同时存在 iOS 镜像时均应精准命中 iOS_DDI/Restore
        let (ios_dir, ios_dmg, ios_tc, ios_mf) = make_ddi("iOS_DDI/Restore", "iPhone16,1");
        assert_eq!(
            discover_local_personalized_ddi_in(std::slice::from_ref(&root)),
            Some(PersonalizedDdiPaths {
                image: ios_dmg,
                trustcache: ios_tc,
                build_manifest: ios_mf,
            })
        );
        assert_eq!(
            discover_local_cryptex_ddi_in(std::slice::from_ref(&root)),
            Some(ios_dir)
        );

        // 深度 5 嵌套解压目录仍应被扫描发现
        let deep_root = make_temp_dir("deep_five");
        let deep_dir = deep_root.join(
            "repo-main/DeveloperDiskImages/PersonalizedImages/Xcode_iOS_DDI_Personalized/Restore",
        );
        std::fs::create_dir_all(&deep_dir).unwrap();
        std::fs::write(deep_dir.join("Image.dmg"), b"dmg").unwrap();
        std::fs::write(deep_dir.join("Image.dmg.trustcache"), b"tc").unwrap();
        std::fs::write(deep_dir.join("BuildManifest.plist"), b"plist").unwrap();
        assert_eq!(
            discover_local_personalized_ddi_in(std::slice::from_ref(&deep_root)),
            Some(PersonalizedDdiPaths {
                image: deep_dir.join("Image.dmg"),
                trustcache: deep_dir.join("Image.dmg.trustcache"),
                build_manifest: deep_dir.join("BuildManifest.plist"),
            })
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&deep_root);
    }
}
