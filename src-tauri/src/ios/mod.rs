//! iOS 设备适配层（基于纯 Rust `idevice` crate）。
//!
//! 统一封装 `usbmuxd` / AMDS 连接探测、设备发现与元数据缓存、配对信任状态判定，
//! 以及 `installation_proxy` 进程名到 Bundle ID 的索引查询；底层隧道与缓存已拆分为
//! [`cache`]、[`rsd`]、[`ddi`]、[`stdio`]、[`control`] 与 [`explorer`]。
//!
//! # 跨平台与权限约束
//! - macOS / Linux 下免提权经 `usbmuxd` 通信；Windows 全账户免提权经 `127.0.0.1:27015` 访问已运行的
//!   Apple Mobile Device Service（AMDS），不再对标准非管理员账户硬屏蔽（按实际服务可达性探测）。
//! - 所有缓存锁均为叶子锁（严禁与 `log_streams.streams` / `StreamStore` / `PaneCache` 嵌套，
//!   且绝不在持锁期间执行网络或 `.await` 调用）。

pub mod cache;
pub(crate) mod control;
pub(crate) mod ddi;
pub(crate) mod display_stream;
pub mod explorer;
pub(crate) mod hevc_mp4;
pub(crate) mod macos_capture;
pub mod parser;
pub(crate) mod rsd;
pub(crate) mod stdio;
pub mod stream;
pub mod tunnel;

use crate::models::{DeviceCapabilities, DeviceInfo, DevicePlatform, IosBackendStatus};
pub(crate) use cache::extract_normalized_app_bundle_path;
use cache::{CachedIosMeta, resolve_display_model};
pub use cache::{IosAppIndex, IosDeviceCache};
use idevice::IdeviceService;
use idevice::provider::{IdeviceProvider, UsbmuxdProvider};
use idevice::services::installation_proxy::InstallationProxyClient;
use idevice::services::lockdown::LockdownClient;
use idevice::usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdDevice};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

/// iOS 设备在 `DeviceInfo.serial` 与前端状态中使用的虚拟命名空间前缀。
///
/// 通过显式 `ios://` 前缀与裸 Android 序列号、`offline://` 离线文件形成三元隔离，
/// 从根本上杜绝将 iOS UDID 误传给任何 ADB 命令或被 `set_adb_path` 热切换误杀。
pub const IOS_SERIAL_PREFIX: &str = "ios://";
/// `usbmuxd` 客户端标签。
const USBMUXD_LABEL: &str = "logcat-studio";
/// `usbmuxd` 默认连接标签号。
const USBMUXD_TAG: u32 = 1;
/// 探测 `usbmuxd` 连通性超时。
const USBMUXD_PROBE_TIMEOUT: Duration = Duration::from_millis(800);
/// 枚举阶段建立 `usbmuxd` 连接的常规超时（Unix 默认与 Windows 已确认 AMDS 可用后均放宽至 2000ms）。
const USBMUXD_CONNECT_TIMEOUT_WARM: Duration = Duration::from_millis(2000);
/// Windows 从未连通过 AMDS 时的冷探测快速超时（500ms），减少未装服务的纯 Android 用户 SYN 等待。
#[cfg(target_os = "windows")]
const USBMUXD_CONNECT_TIMEOUT_COLD_WINDOWS: Duration = Duration::from_millis(500);
/// 枚举设备列表超时。
const USBMUXD_LIST_TIMEOUT: Duration = Duration::from_millis(2500);
/// 查询单个设备 Lockdown 元数据超时（放宽至 5s 兼容启动前久插待机唤醒的 USB 设备）。
const LOCKDOWN_META_TIMEOUT: Duration = Duration::from_millis(5000);
/// 查询已安装用户应用列表超时。
const INSTALL_PROXY_TIMEOUT: Duration = Duration::from_secs(8);

/// 根据平台与历史连通状态选择 `usbmuxd` / AMDS 建连超时。
fn usbmuxd_connect_timeout(cache: &IosDeviceCache) -> Duration {
    #[cfg(target_os = "windows")]
    {
        if cache.has_usbmuxd_ever_connected() {
            USBMUXD_CONNECT_TIMEOUT_WARM
        } else {
            USBMUXD_CONNECT_TIMEOUT_COLD_WINDOWS
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cache;
        USBMUXD_CONNECT_TIMEOUT_WARM
    }
}

/// 判断序列号是否属于 iOS 虚拟命名空间（`ios://...`）。
pub fn is_ios_serial(serial: &str) -> bool {
    serial.starts_with(IOS_SERIAL_PREFIX)
}

/// 若序列号以 `ios://` 开头则返回剥离前缀后的 UDID，否则返回 `None`。
pub fn strip_ios_udid(serial: &str) -> Option<&str> {
    serial.strip_prefix(IOS_SERIAL_PREFIX)
}

/// 校验 iOS UDID 白名单（16..=64 位、不以 `-` 开头、仅允许 ASCII 字母数字与连字符）。
pub fn is_valid_ios_udid(udid: &str) -> bool {
    (16..=64).contains(&udid.len())
        && !udid.starts_with('-')
        && udid.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// 生成 iOS 设备统一日志流的 `stream_key`（格式：`live:ios://<udid>:os_log`）。
pub fn ios_stream_key(serial: &str) -> String {
    format!("live:{serial}:os_log")
}

/// 解析本机 `usbmuxd` 连接地址（委托宿主机 OS 抽象层：Linux 支持 `/run/usbmuxd` 回退）。
pub fn resolve_usbmuxd_addr() -> UsbmuxdAddr {
    crate::host::resolve_usbmuxd_addr()
}

/// 探测当前宿主机是否允许启用 iOS 功能（委托宿主机 OS 抽象层缓存判定）。
pub fn is_ios_platform_allowed() -> bool {
    crate::host::is_ios_platform_allowed()
}

/// 判定错误文本是否表示设备仅处于锁屏状态（已有配对记录，需解锁屏幕）。
pub(crate) fn is_device_locked_error(err_msg: &str) -> bool {
    let lower = err_msg.to_ascii_lowercase();
    lower.contains("passwordprotected")
        || lower.contains("device locked")
        || lower.contains("device is locked")
        || lower.contains("devicelocked")
}

/// 基于 `idevice::IdeviceError` 精准判定纯锁屏错误（与未信任/未配对区分）。
pub(crate) fn is_device_locked_idevice_error(err: &idevice::IdeviceError) -> bool {
    match err {
        idevice::IdeviceError::DeviceLocked | idevice::IdeviceError::PasswordProtected => true,
        idevice::IdeviceError::UnknownErrorType(msg)
        | idevice::IdeviceError::UnexpectedResponse(msg) => is_device_locked_error(msg),
        _ => is_device_locked_error(&err.to_string()),
    }
}

/// 判断错误文本是否表示设备尚未信任/未配对（排除纯锁屏错误）。
pub(crate) fn is_pairing_or_trust_error(err_msg: &str) -> bool {
    if is_device_locked_error(err_msg) {
        return false;
    }
    let lower = err_msg.to_ascii_lowercase();
    lower.contains("pairrecord")
        || lower.contains("invalidhostid")
        || lower.contains("pairingdialogresponsepending")
        || lower.contains("unpaired")
        || lower.contains("pair record")
        || lower.contains("pairing file")
        || lower.contains("pairing trust")
        || lower.contains("userdeniedpairing")
        || lower.contains("sessioninactive")
        || lower.contains("no ssl session")
        || lower.contains("not paired")
}

/// 基于 `idevice::IdeviceError` 枚举变体精准判定配对/信任错误，避免仅靠 `Display` 文案漏判或将锁屏误报为未信任。
pub(crate) fn is_pairing_or_trust_idevice_error(err: &idevice::IdeviceError) -> bool {
    if is_device_locked_idevice_error(err) {
        return false;
    }
    match err {
        idevice::IdeviceError::InvalidHostID
        | idevice::IdeviceError::SessionInactive
        | idevice::IdeviceError::PairingDialogResponsePending
        | idevice::IdeviceError::UserDeniedPairing => true,
        idevice::IdeviceError::UnknownErrorType(msg)
        | idevice::IdeviceError::UnexpectedResponse(msg) => is_pairing_or_trust_error(msg),
        _ => is_pairing_or_trust_error(&err.to_string()),
    }
}

/// 探测本机 `usbmuxd` / AMDS 服务是否可达（不启动/不修改任何系统服务；执行 `get_buid` 协议握手防端口误判）。
pub async fn check_ios_backend_status() -> IosBackendStatus {
    if !is_ios_platform_allowed() {
        return IosBackendStatus {
            available: false,
            detail: None,
            supported: false,
            restricted_reason: Some("windows_admin_required".to_string()),
        };
    }
    let addr = resolve_usbmuxd_addr();
    let probe_timeout = USBMUXD_PROBE_TIMEOUT.max(Duration::from_millis(1200));
    let res = tokio::time::timeout(probe_timeout, async {
        let mut conn = addr.connect(USBMUXD_TAG).await?;
        let _ = conn.get_buid().await?;
        Ok::<(), idevice::IdeviceError>(())
    })
    .await;
    match res {
        Ok(Ok(())) => IosBackendStatus {
            available: true,
            detail: None,
            supported: true,
            restricted_reason: None,
        },
        Ok(Err(e)) => IosBackendStatus {
            available: false,
            detail: Some(crate::host::format_usbmuxd_probe_error(&e.to_string())),
            supported: true,
            restricted_reason: None,
        },
        Err(_) => IosBackendStatus {
            available: false,
            detail: Some("Connection timed out".to_string()),
            supported: true,
            restricted_reason: None,
        },
    }
}

/// 对同一 UDID 同时存在 USB 与 Wi-Fi 记录时优先保留 USB 连接；同为 USB 时保留较新的 `device_id`。
fn dedupe_usbmuxd_devices(devices: Vec<UsbmuxdDevice>) -> Vec<UsbmuxdDevice> {
    let mut by_udid: HashMap<String, UsbmuxdDevice> = HashMap::new();
    for dev in devices {
        if !is_valid_ios_udid(&dev.udid) {
            continue;
        }
        match by_udid.get(&dev.udid) {
            Some(existing) if existing.connection_type == Connection::Usb => {
                if dev.connection_type == Connection::Usb && dev.device_id > existing.device_id {
                    by_udid.insert(dev.udid.clone(), dev);
                }
            }
            _ => {
                by_udid.insert(dev.udid.clone(), dev);
            }
        }
    }
    let mut out: Vec<UsbmuxdDevice> = by_udid.into_values().collect();
    out.sort_by(|a, b| a.udid.cmp(&b.udid));
    out
}

/// 构造指向指定 `usbmuxd` 设备的连接提供者。
pub(crate) fn build_provider(dev: &UsbmuxdDevice) -> UsbmuxdProvider {
    UsbmuxdProvider {
        addr: resolve_usbmuxd_addr(),
        tag: USBMUXD_TAG,
        udid: dev.udid.clone(),
        device_id: dev.device_id,
        label: USBMUXD_LABEL.to_string(),
    }
}

/// 通过 `usbmuxd` 查找指定 UDID 的在线设备（USB 优先，强制校验平台权限与开关，复用 Windows 500ms 超时与退避）。
pub(crate) async fn find_usbmuxd_device(
    cache: &IosDeviceCache,
    udid: &str,
) -> Result<UsbmuxdDevice, String> {
    cache.ensure_allowed()?;
    if cache.is_in_unavailable_backoff() {
        return Err("ERR_CODE:IOS_USBMUXD_UNAVAILABLE|backoff".to_string());
    }
    let addr = resolve_usbmuxd_addr();
    let mut conn =
        match tokio::time::timeout(usbmuxd_connect_timeout(cache), addr.connect(USBMUXD_TAG)).await
        {
            Ok(Ok(c)) => {
                cache.mark_usbmuxd_connected();
                c
            }
            Ok(Err(e)) => {
                if !cache.has_usbmuxd_ever_connected() || cache.record_usbmuxd_timeout() >= 3 {
                    cache.mark_unavailable();
                }
                return Err(format!("ERR_CODE:IOS_USBMUXD_UNAVAILABLE|{e}"));
            }
            Err(_) => {
                #[cfg(target_os = "windows")]
                if !cache.has_usbmuxd_ever_connected() || cache.record_usbmuxd_timeout() >= 3 {
                    cache.mark_unavailable();
                }
                return Err("ERR_CODE:IOS_OPERATION_TIMEOUT|usbmuxd".to_string());
            }
        };
    let devs = tokio::time::timeout(USBMUXD_LIST_TIMEOUT, conn.get_devices())
        .await
        .map_err(|_| "ERR_CODE:IOS_OPERATION_TIMEOUT|list_devices".to_string())?
        .map_err(|e| format!("Failed to list iOS devices: {e}"))?;
    dedupe_usbmuxd_devices(devs)
        .into_iter()
        .find(|d| d.udid == udid)
        .ok_or_else(|| "ERR_CODE:IOS_DEVICE_NOT_CONNECTED".to_string())
}

/// 枚举 iOS 设备的结果分类：区分正常快照、服务不可用与瞬态超时/失败（供 watcher 保留旧快照防闪断）。
#[derive(Debug, Clone)]
pub enum IosListResult {
    Ok(Vec<DeviceInfo>),
    Unavailable,
    TransientError,
}

/// 单次通过 Lockdown 采集设备名称、型号标识、系统版本及信任/锁屏状态。
/// 返回 `(元数据, 是否为可容忍的瞬态超时/握手失败)`。
async fn fetch_ios_meta_once(dev: &UsbmuxdDevice) -> (CachedIosMeta, bool) {
    let provider = build_provider(dev);
    let mut device_name = String::new();
    let mut product_type = String::new();
    let mut os_version = String::new();
    let mut has_pair_record = false;

    let (state, is_transient) = match tokio::time::timeout(LOCKDOWN_META_TIMEOUT, async {
        let mut lockdown = LockdownClient::connect(&provider).await?;
        if let Ok(v) = lockdown.get_value(Some("DeviceName"), None).await
            && let Some(s) = v.as_string()
        {
            device_name = s.trim().to_string();
        }
        if let Ok(v) = lockdown.get_value(Some("ProductType"), None).await
            && let Some(s) = v.as_string()
        {
            product_type = s.trim().to_string();
        }
        if let Ok(v) = lockdown.get_value(Some("ProductVersion"), None).await
            && let Some(s) = v.as_string()
        {
            os_version = s.trim().to_string();
        }
        let pairing = provider.get_pairing_file().await?;
        has_pair_record = true;
        lockdown.start_session(&pairing).await?;
        let _ = lockdown.stop_session().await;
        Ok::<(), idevice::IdeviceError>(())
    })
    .await
    {
        Ok(Ok(())) => ("device".to_string(), false),
        Ok(Err(e)) => {
            if has_pair_record && is_device_locked_idevice_error(&e) {
                ("locked".to_string(), false)
            } else if is_pairing_or_trust_idevice_error(&e) {
                ("unauthorized".to_string(), false)
            } else {
                ("offline".to_string(), true)
            }
        }
        Err(_) => ("offline".to_string(), true),
    };

    (
        CachedIosMeta::new(device_name, product_type, os_version, state),
        is_transient,
    )
}

/// 采集设备元数据；冷启动或非在线态遇到瞬态超时时轻重试一次以唤醒待机 USB `lockdownd`。
async fn fetch_ios_meta(dev: &UsbmuxdDevice, retry_on_transient: bool) -> (CachedIosMeta, bool) {
    let first = fetch_ios_meta_once(dev).await;
    if first.1 && retry_on_transient {
        tokio::time::sleep(Duration::from_millis(250)).await;
        return fetch_ios_meta_once(dev).await;
    }
    first
}

/// 枚举当前经 `usbmuxd` 连接的所有 iOS 设备，区分正常快照、服务不可用与瞬态超时/失败。
///
/// 当本机未安装或未运行 `usbmuxd` / AMDS 时静默返回 [`IosListResult::Unavailable`] 并进入退避窗口，
/// 不影响 Android 功能；偶发超时返回 [`IosListResult::TransientError`] 以便调用方保留旧快照避免 UI 闪断。
pub async fn list_ios_devices_cached(cache: &IosDeviceCache) -> IosListResult {
    if !cache.is_effective_enabled() {
        return IosListResult::Unavailable;
    }
    // 串行化枚举避免冷启动多路并发轰炸同一台 iPhone 的 lockdownd；后续并发调用直接复用刚写入的新鲜缓存
    let _poll_guard = cache.poll_lock.lock().await;
    if !cache.is_effective_enabled() || cache.is_in_unavailable_backoff() {
        return IosListResult::Unavailable;
    }
    let addr = resolve_usbmuxd_addr();
    let mut conn =
        match tokio::time::timeout(usbmuxd_connect_timeout(cache), addr.connect(USBMUXD_TAG)).await
        {
            Ok(Ok(c)) => {
                cache.mark_usbmuxd_connected();
                c
            }
            Ok(Err(_)) => {
                if !cache.has_usbmuxd_ever_connected() || cache.record_usbmuxd_timeout() >= 3 {
                    cache.clear_all();
                    cache.mark_unavailable();
                    return IosListResult::Unavailable;
                }
                return IosListResult::TransientError;
            }
            Err(_) => {
                #[cfg(target_os = "windows")]
                if !cache.has_usbmuxd_ever_connected() || cache.record_usbmuxd_timeout() >= 3 {
                    cache.clear_all();
                    cache.mark_unavailable();
                    return IosListResult::Unavailable;
                }
                // Unix 下或 Windows 已确认 AMDS 可用时的偶发连接超时不清空缓存，按瞬态错误保留旧快照
                return IosListResult::TransientError;
            }
        };
    let raw_devices = match tokio::time::timeout(USBMUXD_LIST_TIMEOUT, conn.get_devices()).await {
        Ok(Ok(devs)) => devs,
        _ => return IosListResult::TransientError,
    };

    if !cache.is_effective_enabled() {
        return IosListResult::Unavailable;
    }

    let deduped = dedupe_usbmuxd_devices(raw_devices);
    let active_udids: HashSet<String> = deduped.iter().map(|d| d.udid.clone()).collect();
    let mut retain_udids = active_udids.clone();
    let preserved_transition_devs: Vec<DeviceInfo> = cache
        .get_last_devices_snapshot()
        .into_iter()
        .filter(|d| {
            strip_ios_udid(&d.serial).is_some_and(|udid| {
                !active_udids.contains(udid) && cache.is_in_capture_transition(udid)
            })
        })
        .collect();
    for dev in &preserved_transition_devs {
        if let Some(udid) = strip_ios_udid(&dev.serial) {
            retain_udids.insert(udid.to_string());
        }
    }
    cache.retain_devices(&retain_udids);

    let mut metas: HashMap<String, CachedIosMeta> = HashMap::with_capacity(deduped.len());
    let mut to_fetch = tokio::task::JoinSet::new();
    for dev in &deduped {
        if let Some(cached) = cache.get_fresh_meta(&dev.udid) {
            metas.insert(dev.udid.clone(), cached);
        } else {
            let prev_ready = cache
                .get_cached_meta_any_age(&dev.udid)
                .filter(|m| m.state == "device");
            let retry_on_transient = prev_ready.is_none();
            let dev_clone = dev.clone();
            to_fetch.spawn(async move {
                let udid = dev_clone.udid.clone();
                let (fetched, is_transient) = fetch_ios_meta(&dev_clone, retry_on_transient).await;
                (udid, fetched, is_transient, prev_ready)
            });
        }
    }
    while let Some(res) = to_fetch.join_next().await {
        if let Ok((udid, fetched, is_transient, prev_ready)) = res {
            if !cache.is_effective_enabled() {
                return IosListResult::Unavailable;
            }
            if is_transient && let Some(prev) = prev_ready {
                let fails = cache.record_meta_failure(&udid);
                if fails < 3 {
                    cache.keep_ready_meta_for_short_retry(&udid, prev.clone());
                    metas.insert(udid, prev);
                    continue;
                }
            }
            cache.clear_meta_failure(&udid);
            cache.insert_meta(udid.clone(), fetched.clone());
            metas.insert(udid, fetched);
        }
    }
    if !cache.is_effective_enabled() {
        return IosListResult::Unavailable;
    }

    let mut out = Vec::with_capacity(deduped.len());
    for dev in deduped {
        let Some(meta) = metas.remove(&dev.udid) else {
            continue;
        };
        let connection_type = match dev.connection_type {
            Connection::Network(_) => "wifi".to_string(),
            _ => "usb".to_string(),
        };
        let capabilities = DeviceCapabilities::ios_online_for(&connection_type, &meta.os_version);
        out.push(DeviceInfo {
            serial: format!("{IOS_SERIAL_PREFIX}{}", dev.udid),
            state: meta.state.clone(),
            model: resolve_display_model(&meta, &dev.udid),
            product: meta.product_type,
            android_version: meta.os_version,
            api_level: None,
            connection_type,
            is_offline_file: false,
            offline_truncated_count: None,
            platform: DevicePlatform::Ios,
            capabilities,
        });
    }
    out.extend(preserved_transition_devs);
    out.sort_by(|a, b| a.serial.cmp(&b.serial));
    cache.set_last_devices_snapshot(&out);
    IosListResult::Ok(out)
}

/// 从 `installation_proxy` 的应用 plist 字典构建容器路径 / 可执行文件名 → Bundle ID 索引。
fn build_app_index(apps: HashMap<String, plist::Value>) -> IosAppIndex {
    let mut path_to_bundle = HashMap::with_capacity(apps.len());
    let mut exec_to_bundle = HashMap::with_capacity(apps.len() * 2);
    let mut user_bundles: HashSet<String> = HashSet::new();
    let mut all_bundles: HashSet<String> = HashSet::new();

    for (bundle_key, value) in apps {
        let Some(dict) = value.as_dictionary() else {
            continue;
        };
        let bundle_id = dict
            .get("CFBundleIdentifier")
            .and_then(|v| v.as_string())
            .filter(|s| !s.is_empty())
            .unwrap_or(&bundle_key)
            .to_string();
        if bundle_id.is_empty() {
            continue;
        }
        all_bundles.insert(bundle_id.clone());
        let app_type = dict
            .get("ApplicationType")
            .and_then(|v| v.as_string())
            .unwrap_or("");
        if app_type.eq_ignore_ascii_case("User") {
            user_bundles.insert(bundle_id.clone());
        }
        if let Some(exec_name) = dict
            .get("CFBundleExecutable")
            .and_then(|v| v.as_string())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            exec_to_bundle
                .entry(exec_name.to_string())
                .or_insert_with(|| bundle_id.clone());
        }
        if let Some(path) = dict.get("Path").and_then(|v| v.as_string()) {
            if let Some(norm_bundle_path) = extract_normalized_app_bundle_path(path) {
                path_to_bundle.insert(norm_bundle_path, bundle_id.clone());
            }
            if let Some(app_dir) = path.rsplit('/').find(|seg| seg.ends_with(".app"))
                && let Some(stem) = app_dir.strip_suffix(".app")
                && !stem.is_empty()
            {
                exec_to_bundle
                    .entry(stem.to_string())
                    .or_insert_with(|| bundle_id.clone());
            }
        }
    }

    let mut user_bundle_ids: Vec<String> = if user_bundles.is_empty() {
        all_bundles.into_iter().collect()
    } else {
        user_bundles.into_iter().collect()
    };
    user_bundle_ids.sort();
    user_bundle_ids.dedup();

    IosAppIndex {
        path_to_bundle,
        exec_to_bundle,
        user_bundle_ids,
    }
}

/// 主动向未信任的 iOS 设备发起「信任此电脑」配对请求并将配对记录保存至 `usbmuxd` / AMDS。
///
/// 全程纯用户态 RPC（免管理员权限），在 45s 内等待用户在设备上解锁并点击「信任」（按 UDID 单飞）。
pub async fn pair_ios_device(cache: &IosDeviceCache, udid: &str) -> Result<(), String> {
    cache.ensure_allowed()?;
    if !is_valid_ios_udid(udid) {
        return Err(format!("ERR_CODE:IOS_INVALID_UDID|{udid}"));
    }
    let pair_lock = cache.pair_lock(udid);
    let _pair_guard = pair_lock.lock().await;
    cache.ensure_allowed()?;
    let dev = find_usbmuxd_device(cache, udid).await?;
    if matches!(
        dev.connection_type,
        idevice::usbmuxd::Connection::Network(_)
    ) {
        return Err("ERR_CODE:IOS_REQUIRES_USB".to_string());
    }
    let provider = build_provider(&dev);
    let addr = resolve_usbmuxd_addr();

    let system_buid = {
        let mut conn = tokio::time::timeout(USBMUXD_LIST_TIMEOUT, addr.connect(USBMUXD_TAG))
            .await
            .map_err(|_| "Timed out connecting to usbmuxd".to_string())?
            .map_err(|e| format!("usbmuxd unavailable: {e}"))?;
        tokio::time::timeout(USBMUXD_LIST_TIMEOUT, conn.get_buid())
            .await
            .map_err(|_| "Timed out reading SystemBUID".to_string())?
            .map_err(|e| format!("Failed to read SystemBUID: {e}"))?
    };

    let host_id = uuid::Uuid::new_v4().to_string().to_uppercase();
    let pairing_file = tokio::time::timeout(Duration::from_secs(45), async {
        let mut lockdown = LockdownClient::connect(&provider).await?;
        lockdown
            .pair(&host_id, &system_buid, Some("Logcat Studio"))
            .await
    })
    .await
    .map_err(|_| "ERR_CODE:IOS_PAIR_TIMEOUT".to_string())?
    .map_err(|e| {
        if is_device_locked_idevice_error(&e) {
            "ERR_CODE:IOS_PAIR_LOCKED".to_string()
        } else if matches!(e, idevice::IdeviceError::UserDeniedPairing) {
            "ERR_CODE:IOS_PAIR_DENIED".to_string()
        } else {
            format!("Failed to pair iOS device: {e}")
        }
    })?;

    let serialized = pairing_file
        .serialize()
        .map_err(|e| format!("Failed to serialize pairing record: {e}"))?;

    let mut conn = tokio::time::timeout(USBMUXD_LIST_TIMEOUT, addr.connect(USBMUXD_TAG))
        .await
        .map_err(|_| "Timed out connecting to usbmuxd".to_string())?
        .map_err(|e| format!("usbmuxd unavailable: {e}"))?;
    tokio::time::timeout(
        USBMUXD_LIST_TIMEOUT,
        conn.save_pair_record(udid, serialized),
    )
    .await
    .map_err(|_| "Timed out saving pairing record".to_string())?
    .map_err(|e| format!("Failed to save pairing record: {e}"))?;

    cache.clear_unavailable_backoff();
    cache.invalidate_device(udid);
    Ok(())
}

/// 通过 `installation_proxy` 获取指定 iOS 设备的已安装应用索引（带 60s 缓存）。
pub async fn fetch_ios_app_index(
    cache: &IosDeviceCache,
    udid: &str,
) -> Result<IosAppIndex, String> {
    cache.ensure_allowed()?;
    if !is_valid_ios_udid(udid) {
        return Err(format!("ERR_CODE:IOS_INVALID_UDID|{udid}"));
    }
    if let Some(cached) = cache.get_fresh_apps(udid) {
        return Ok(cached);
    }
    let dev = find_usbmuxd_device(cache, udid).await?;
    let provider = build_provider(&dev);
    let raw_apps = tokio::time::timeout(INSTALL_PROXY_TIMEOUT, async {
        let mut client = InstallationProxyClient::connect(&provider).await?;
        // 仅查询用户安装应用以大幅缩减 plist 载荷体积，避免 USB 2.0 / Wi-Fi 传输超时
        let apps = client.get_apps(Some("User"), None).await?;
        let _ = client.shutdown().await;
        Ok::<_, idevice::IdeviceError>(apps)
    })
    .await
    .map_err(|_| "Timed out querying installed iOS apps".to_string())?
    .map_err(|e| format!("Failed to query installed iOS apps: {e}"))?;

    let index = build_app_index(raw_apps);
    cache.insert_apps(udid.to_string(), index.clone());
    Ok(index)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_ios_serial_and_udid_validation() {
        assert!(is_ios_serial("ios://00008110-001234567890001E"));
        assert!(!is_ios_serial("offline://1"));
        assert!(!is_ios_serial("emulator-5554"));

        assert_eq!(
            strip_ios_udid("ios://00008110-001234567890001E"),
            Some("00008110-001234567890001E")
        );
        assert_eq!(strip_ios_udid("00008110-001234567890001E"), None);

        assert!(is_valid_ios_udid("00008110-001234567890001E"));
        assert!(is_valid_ios_udid(
            "0123456789abcdef0123456789abcdef01234567"
        ));
        assert!(!is_valid_ios_udid(""));
        assert!(!is_valid_ios_udid("short"));
        assert!(!is_valid_ios_udid("-00008110-00123456"));
        assert!(!is_valid_ios_udid("00008110-0012/../../etc"));
        assert!(!is_valid_ios_udid(&"a".repeat(65)));
    }

    #[test]
    fn test_build_app_index_prefers_user_apps_and_maps_exec() {
        let mut raw = HashMap::new();
        let mut user_dict = plist::Dictionary::new();
        user_dict.insert(
            "CFBundleIdentifier".into(),
            plist::Value::String("com.example.demo".into()),
        );
        user_dict.insert(
            "CFBundleExecutable".into(),
            plist::Value::String("DemoApp".into()),
        );
        user_dict.insert(
            "Path".into(),
            plist::Value::String("/var/containers/Bundle/Application/UUID/Demo.app".into()),
        );
        user_dict.insert(
            "ApplicationType".into(),
            plist::Value::String("User".into()),
        );
        raw.insert(
            "com.example.demo".into(),
            plist::Value::Dictionary(user_dict),
        );

        let mut sys_dict = plist::Dictionary::new();
        sys_dict.insert(
            "CFBundleIdentifier".into(),
            plist::Value::String("com.apple.mobilesafari".into()),
        );
        sys_dict.insert(
            "CFBundleExecutable".into(),
            plist::Value::String("MobileSafari".into()),
        );
        sys_dict.insert(
            "ApplicationType".into(),
            plist::Value::String("System".into()),
        );
        raw.insert(
            "com.apple.mobilesafari".into(),
            plist::Value::Dictionary(sys_dict),
        );

        let idx = build_app_index(raw);
        assert_eq!(idx.user_bundle_ids, vec!["com.example.demo".to_string()]);
        assert_eq!(
            idx.exec_to_bundle.get("DemoApp").map(String::as_str),
            Some("com.example.demo")
        );
        assert_eq!(
            idx.exec_to_bundle.get("Demo").map(String::as_str),
            Some("com.example.demo")
        );
        assert_eq!(
            idx.exec_to_bundle.get("MobileSafari").map(String::as_str),
            Some("com.apple.mobilesafari")
        );
    }

    #[test]
    fn test_pairing_or_trust_idevice_error_variants() {
        assert!(is_pairing_or_trust_idevice_error(
            &idevice::IdeviceError::InvalidHostID
        ));
        assert!(is_pairing_or_trust_idevice_error(
            &idevice::IdeviceError::SessionInactive
        ));
        assert!(!is_pairing_or_trust_idevice_error(
            &idevice::IdeviceError::DeviceLocked
        ));
        assert!(is_device_locked_idevice_error(
            &idevice::IdeviceError::DeviceLocked
        ));
        assert!(is_device_locked_idevice_error(
            &idevice::IdeviceError::UnknownErrorType("PasswordProtected".into())
        ));
        assert!(!is_pairing_or_trust_idevice_error(
            &idevice::IdeviceError::UnknownErrorType("PasswordProtected".into())
        ));
        assert!(is_pairing_or_trust_idevice_error(
            &idevice::IdeviceError::UnexpectedResponse("missing PairRecordData".into())
        ));
        assert!(!is_pairing_or_trust_idevice_error(
            &idevice::IdeviceError::DeviceNotFound
        ));
    }

    #[test]
    fn test_unavailable_backoff_lifecycle() {
        let cache = IosDeviceCache::new();
        assert!(!cache.is_in_unavailable_backoff());
        cache.mark_unavailable();
        assert!(cache.is_in_unavailable_backoff());
        cache.clear_unavailable_backoff();
        assert!(!cache.is_in_unavailable_backoff());
    }

    #[tokio::test]
    async fn test_ios_enabled_toggle_skips_probe_and_clears_backoff() {
        let cache = IosDeviceCache::default();
        assert!(cache.is_enabled());
        cache.mark_unavailable();
        cache.set_enabled(false);
        assert!(!cache.is_enabled());
        assert!(!cache.is_in_unavailable_backoff());
        let res = list_ios_devices_cached(&cache).await;
        assert!(matches!(res, IosListResult::Unavailable));
        assert!(!cache.is_in_unavailable_backoff());
        cache.mark_unavailable();
        cache.set_enabled(true);
        assert!(cache.is_enabled());
        assert!(!cache.is_in_unavailable_backoff());
    }

    #[test]
    fn test_meta_failure_debounce_and_snapshot_lifecycle() {
        let cache = IosDeviceCache::new();
        let udid = "00008110-001234567890001E";
        assert_eq!(cache.record_meta_failure(udid), 1);
        assert_eq!(cache.record_meta_failure(udid), 2);
        cache.clear_meta_failure(udid);
        assert_eq!(cache.record_meta_failure(udid), 1);

        let ready = CachedIosMeta::new(
            "iPhone".to_string(),
            "iPhone14,2".to_string(),
            "18.0".to_string(),
            "device".to_string(),
        );
        cache.keep_ready_meta_for_short_retry(udid, ready);
        assert!(cache.get_fresh_meta(udid).is_some());
        assert_eq!(
            cache.get_cached_meta_any_age(udid).map(|m| m.state),
            Some("device".to_string())
        );

        assert!(!cache.has_usbmuxd_ever_connected());
        assert_eq!(cache.record_usbmuxd_timeout(), 1);
        assert_eq!(cache.record_usbmuxd_timeout(), 2);
        cache.mark_usbmuxd_connected();
        assert!(cache.has_usbmuxd_ever_connected());
        assert_eq!(cache.record_usbmuxd_timeout(), 1);

        let dev = DeviceInfo {
            serial: format!("{IOS_SERIAL_PREFIX}{udid}"),
            state: "device".to_string(),
            model: "iPhone 13 Pro".to_string(),
            product: "iPhone14,2".to_string(),
            android_version: "18.0".to_string(),
            api_level: None,
            connection_type: "usb".to_string(),
            is_offline_file: false,
            offline_truncated_count: None,
            platform: DevicePlatform::Ios,
            capabilities: DeviceCapabilities::ios_online_for("usb", "18.0"),
        };
        cache.set_last_devices_snapshot(&[dev]);
        assert_eq!(cache.get_last_devices_snapshot().len(), 1);

        cache.mark_capture_transition(udid);
        assert!(cache.is_in_capture_transition(udid));
        cache.retain_devices(&HashSet::new());
        assert!(cache.is_in_capture_transition(udid));
        assert!(cache.get_cached_meta_any_age(udid).is_none());
        assert_eq!(cache.record_meta_failure(udid), 1);
        cache.clear_all();
        assert!(!cache.is_in_capture_transition(udid));
        assert!(cache.get_last_devices_snapshot().is_empty());
    }
}
