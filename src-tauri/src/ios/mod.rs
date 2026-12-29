//! iOS 设备适配层（基于纯 Rust `idevice` crate）。
//!
//! 统一封装 `usbmuxd` / AMDS 连接探测、设备发现与元数据缓存、配对信任状态判定，
//! 以及 `installation_proxy` 进程名到 Bundle ID 的索引查询。
//!
//! # 跨平台与免提权约束
//! - Windows 下默认经 `127.0.0.1:27015` 访问已运行的 Apple Mobile Device Service（AMDS），
//!   并通过 `ReadPairRecord` RPC 读取配对记录，绝不直接读写系统目录、启停服务或加载驱动。
//! - 所有缓存锁均为叶子锁（严禁与 `log_streams.streams` / `StreamStore` / `PaneCache` 嵌套，
//!   且绝不在持锁期间执行网络或 `.await` 调用）。

pub mod explorer;
pub mod parser;
pub mod stream;
pub mod tunnel;

use crate::models::{DeviceCapabilities, DeviceInfo, DevicePlatform, IosBackendStatus};
use idevice::IdeviceService;
use idevice::provider::{IdeviceProvider, UsbmuxdProvider};
use idevice::services::installation_proxy::InstallationProxyClient;
use idevice::services::lockdown::LockdownClient;
use idevice::usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdDevice};
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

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
/// 枚举阶段建立 `usbmuxd` 连接超时（Unix 给足 1200ms 防冷启动抖动，Windows 收紧至 500ms 减少未装服务时的 SYN 等待）。
#[cfg(not(target_os = "windows"))]
const USBMUXD_CONNECT_TIMEOUT: Duration = Duration::from_millis(1200);
#[cfg(target_os = "windows")]
const USBMUXD_CONNECT_TIMEOUT: Duration = Duration::from_millis(500);
/// `usbmuxd` / AMDS 不可用后的退避冷却时长，避免纯 Android Windows 用户轮询持续打满连接超时。
const USBMUXD_UNAVAILABLE_BACKOFF: Duration = Duration::from_secs(20);
/// 枚举设备列表超时。
const USBMUXD_LIST_TIMEOUT: Duration = Duration::from_millis(1500);
/// 查询单个设备 Lockdown 元数据超时（放宽至 3.5s 兼容刚唤醒的 USB 设备）。
const LOCKDOWN_META_TIMEOUT: Duration = Duration::from_millis(3500);
/// 查询已安装用户应用列表超时。
const INSTALL_PROXY_TIMEOUT: Duration = Duration::from_secs(8);
/// 已信任设备元数据缓存有效期。
const META_TTL_READY: Duration = Duration::from_secs(60);
/// 未信任或离线设备元数据缓存有效期（短 TTL 以便用户点「信任」后快速恢复）。
const META_TTL_RETRY: Duration = Duration::from_secs(3);
/// 已安装应用索引缓存有效期。
const APP_CACHE_TTL: Duration = Duration::from_secs(60);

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

/// 解析本机 `usbmuxd` 连接地址（优先读取 `USBMUXD_SOCKET_ADDRESS`，否则回退平台默认地址）。
pub fn resolve_usbmuxd_addr() -> UsbmuxdAddr {
    UsbmuxdAddr::from_env_var().unwrap_or_default()
}

/// 判断错误文本是否表示设备尚未信任/未配对或处于锁屏状态。
pub(crate) fn is_pairing_or_trust_error(err_msg: &str) -> bool {
    let lower = err_msg.to_ascii_lowercase();
    lower.contains("pairrecord")
        || lower.contains("invalidhostid")
        || lower.contains("pairingdialogresponsepending")
        || lower.contains("passwordprotected")
        || lower.contains("unpaired")
        || lower.contains("pair record")
        || lower.contains("pairing file")
        || lower.contains("pairing trust")
        || lower.contains("userdeniedpairing")
        || lower.contains("sessioninactive")
        || lower.contains("no ssl session")
        || lower.contains("device locked")
        || lower.contains("device is locked")
        || lower.contains("not paired")
}

/// 基于 `idevice::IdeviceError` 枚举变体精准判定配对/信任/锁屏错误，避免仅靠 `Display` 文案漏判。
pub(crate) fn is_pairing_or_trust_idevice_error(err: &idevice::IdeviceError) -> bool {
    match err {
        idevice::IdeviceError::InvalidHostID
        | idevice::IdeviceError::SessionInactive
        | idevice::IdeviceError::DeviceLocked
        | idevice::IdeviceError::PairingDialogResponsePending
        | idevice::IdeviceError::UserDeniedPairing
        | idevice::IdeviceError::PasswordProtected => true,
        idevice::IdeviceError::UnknownErrorType(msg)
        | idevice::IdeviceError::UnexpectedResponse(msg) => is_pairing_or_trust_error(msg),
        _ => is_pairing_or_trust_error(&err.to_string()),
    }
}

/// 缓存的单台 iOS 设备 Lockdown 元数据。
#[derive(Debug, Clone)]
struct CachedIosMeta {
    device_name: String,
    product_type: String,
    os_version: String,
    state: String,
    fetched_at: Instant,
}

/// `installation_proxy` 返回的已安装应用索引（供日志进程名 → Bundle ID 反查与别名弹窗列表复用）。
#[derive(Debug, Clone, Default)]
pub struct IosAppIndex {
    pub exec_to_bundle: HashMap<String, String>,
    pub user_bundle_ids: Vec<String>,
}

#[derive(Debug, Clone)]
struct CachedIosApps {
    index: IosAppIndex,
    fetched_at: Instant,
}

/// iOS 设备发现与应用索引进程内缓存。
///
/// `poll_lock` 为最外层枚举单飞协调锁（严禁与 `streams` / `StreamStore` / `PaneCache` 嵌套）；
/// 其余 `std::sync::Mutex` 字段均为叶子锁，严禁跨 `.await` 持锁。
#[derive(Debug)]
pub struct IosDeviceCache {
    /// 是否启用 iOS 设备发现与日志支持（默认启用，关闭后跳过全部 `usbmuxd` 探测）。
    enabled: std::sync::atomic::AtomicBool,
    poll_lock: tokio::sync::Mutex<()>,
    device_cache: std::sync::Mutex<HashMap<String, CachedIosMeta>>,
    app_cache: std::sync::Mutex<HashMap<String, CachedIosApps>>,
    unavailable_until: std::sync::Mutex<Option<Instant>>,
    /// 每台设备当前活跃的 `OpenStdioSocketClient`（`stdout`/`stderr`）捕获取消句柄。
    stdio_cancels: std::sync::Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>,
    /// 每台设备粒度的 DDI 挂载单飞锁（避免并发截屏/剪贴板重复读取 512 MiB 镜像与竞态挂载）。
    ddi_mount_locks: std::sync::Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
    /// 用户在设置页手动指定的本地 iOS DDI 目录（仅本机生效，配置备份时剥离）。
    custom_ddi_dir: std::sync::Mutex<Option<String>>,
}

impl Default for IosDeviceCache {
    fn default() -> Self {
        Self::new()
    }
}

impl IosDeviceCache {
    /// 创建空的 iOS 设备缓存容器（默认启用 iOS 设备支持）。
    pub fn new() -> Self {
        Self {
            enabled: std::sync::atomic::AtomicBool::new(true),
            poll_lock: Default::default(),
            device_cache: Default::default(),
            app_cache: Default::default(),
            unavailable_until: Default::default(),
            stdio_cancels: Default::default(),
            ddi_mount_locks: Default::default(),
            custom_ddi_dir: Default::default(),
        }
    }

    /// 返回当前是否启用了 iOS 设备支持。
    pub(crate) fn is_enabled(&self) -> bool {
        self.enabled.load(std::sync::atomic::Ordering::Acquire)
    }

    /// 停止全部设备的活跃 `stdout`/`stderr` 捕获会话（先取走句柄释放叶子锁再发送取消信号）。
    pub(crate) fn stop_all_stdio(&self) {
        let txs: Vec<tokio::sync::watch::Sender<bool>> = {
            let mut guard = self.stdio_cancels.lock().unwrap_or_else(|e| e.into_inner());
            guard.drain().map(|(_, tx)| tx).collect()
        };
        for tx in txs {
            let _ = tx.send(true);
        }
    }

    /// 切换 iOS 设备支持开关；停用时清空缓存并终止活跃 stdio 捕获，重新启用时立即解除旧退避。
    pub(crate) fn set_enabled(&self, enabled: bool) {
        self.enabled
            .store(enabled, std::sync::atomic::Ordering::Release);
        if !enabled {
            self.clear_all();
            self.stop_all_stdio();
        }
        self.clear_unavailable_backoff();
    }

    fn is_in_unavailable_backoff(&self) -> bool {
        let guard = self
            .unavailable_until
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.is_some_and(|until| Instant::now() < until)
    }

    fn mark_unavailable(&self) {
        *self
            .unavailable_until
            .lock()
            .unwrap_or_else(|e| e.into_inner()) =
            Some(Instant::now() + USBMUXD_UNAVAILABLE_BACKOFF);
    }

    /// 清除 `usbmuxd` 不可用退避状态（例如后端探测确认服务已恢复就绪时调用）。
    pub(crate) fn clear_unavailable_backoff(&self) {
        *self
            .unavailable_until
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }

    fn clear_all(&self) {
        self.device_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.app_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.ddi_mount_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }

    fn get_fresh_meta(&self, udid: &str) -> Option<CachedIosMeta> {
        let guard = self.device_cache.lock().unwrap_or_else(|e| e.into_inner());
        let cached = guard.get(udid)?;
        let ttl = if cached.state == "device" {
            META_TTL_READY
        } else {
            META_TTL_RETRY
        };
        if cached.fetched_at.elapsed() < ttl {
            Some(cached.clone())
        } else {
            None
        }
    }

    fn insert_meta(&self, udid: String, meta: CachedIosMeta) {
        self.device_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(udid, meta);
    }

    /// 清除指定设备的元数据与应用索引缓存（配对成功后调用以立即刷新设备状态）。
    pub(crate) fn invalidate_device(&self, udid: &str) {
        self.device_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(udid);
        self.app_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(udid);
    }

    /// 替换指定设备的活跃 `stdout`/`stderr` 捕获取消句柄，并通知旧会话立即退出释放 RSD 隧道。
    pub(crate) fn replace_stdio_cancel(&self, udid: &str, tx: tokio::sync::watch::Sender<bool>) {
        let prev = self
            .stdio_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(udid.to_string(), tx);
        if let Some(old_tx) = prev {
            let _ = old_tx.send(true);
        }
    }

    /// 停止并清理指定设备的活跃 `stdout`/`stderr` 捕获会话。
    pub(crate) fn stop_stdio_for_device(&self, udid: &str) {
        let prev = self
            .stdio_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(udid);
        if let Some(old_tx) = prev {
            let _ = old_tx.send(true);
        }
    }

    /// 设置用户在设置页指定的本地 iOS DDI 搜索目录（自动 trim 并忽略空串）。
    pub(crate) fn set_custom_ddi_dir(&self, dir: Option<String>) {
        let cleaned = dir.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        *self
            .custom_ddi_dir
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = cleaned;
    }

    /// 读取当前手动配置的本地 iOS DDI 目录快照（瞬时释放叶子锁）。
    pub(crate) fn get_custom_ddi_dir(&self) -> Option<String> {
        self.custom_ddi_dir
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 获取指定设备的 DDI 挂载单飞锁句柄（瞬时释放外层叶子锁，绝不跨 `.await` 持外层锁）。
    pub(crate) fn ddi_mount_lock(&self, udid: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
        let mut guard = self
            .ddi_mount_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        std::sync::Arc::clone(
            guard
                .entry(udid.to_string())
                .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    fn retain_devices(&self, active_udids: &HashSet<String>) {
        self.device_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k, _| active_udids.contains(k));
        self.app_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k, _| active_udids.contains(k));
        self.ddi_mount_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k, _| active_udids.contains(k));
        let stale_txs: Vec<tokio::sync::watch::Sender<bool>> = {
            let mut guard = self.stdio_cancels.lock().unwrap_or_else(|e| e.into_inner());
            let stale_keys: Vec<String> = guard
                .keys()
                .filter(|k| !active_udids.contains(k.as_str()))
                .cloned()
                .collect();
            stale_keys
                .into_iter()
                .filter_map(|k| guard.remove(&k))
                .collect()
        };
        for tx in stale_txs {
            let _ = tx.send(true);
        }
    }

    fn get_fresh_apps(&self, udid: &str) -> Option<IosAppIndex> {
        let guard = self.app_cache.lock().unwrap_or_else(|e| e.into_inner());
        let cached = guard.get(udid)?;
        if cached.fetched_at.elapsed() < APP_CACHE_TTL {
            Some(cached.index.clone())
        } else {
            None
        }
    }

    fn insert_apps(&self, udid: String, index: IosAppIndex) {
        self.app_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                udid,
                CachedIosApps {
                    index,
                    fetched_at: Instant::now(),
                },
            );
    }
}

/// 探测本机 `usbmuxd` / AMDS 服务是否可达（不启动/不修改任何系统服务）。
pub async fn check_ios_backend_status() -> IosBackendStatus {
    let addr = resolve_usbmuxd_addr();
    match tokio::time::timeout(USBMUXD_PROBE_TIMEOUT, addr.to_socket()).await {
        Ok(Ok(_stream)) => IosBackendStatus {
            available: true,
            detail: None,
        },
        Ok(Err(e)) => IosBackendStatus {
            available: false,
            detail: Some(e.to_string()),
        },
        Err(_) => IosBackendStatus {
            available: false,
            detail: Some("Connection timed out".to_string()),
        },
    }
}

/// 对同一 UDID 同时存在 USB 与 Wi-Fi 记录时优先保留 USB 连接。
fn dedupe_usbmuxd_devices(devices: Vec<UsbmuxdDevice>) -> Vec<UsbmuxdDevice> {
    let mut by_udid: HashMap<String, UsbmuxdDevice> = HashMap::new();
    for dev in devices {
        if !is_valid_ios_udid(&dev.udid) {
            continue;
        }
        match by_udid.get(&dev.udid) {
            Some(existing) if existing.connection_type == Connection::Usb => continue,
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

/// 通过 `usbmuxd` 查找指定 UDID 的在线设备（USB 优先）。
pub(crate) async fn find_usbmuxd_device(udid: &str) -> Result<UsbmuxdDevice, String> {
    let addr = resolve_usbmuxd_addr();
    let mut conn = tokio::time::timeout(USBMUXD_LIST_TIMEOUT, addr.connect(USBMUXD_TAG))
        .await
        .map_err(|_| "Timed out connecting to usbmuxd".to_string())?
        .map_err(|e| format!("usbmuxd unavailable: {e}"))?;
    let devs = tokio::time::timeout(USBMUXD_LIST_TIMEOUT, conn.get_devices())
        .await
        .map_err(|_| "Timed out listing iOS devices".to_string())?
        .map_err(|e| format!("Failed to list iOS devices: {e}"))?;
    dedupe_usbmuxd_devices(devs)
        .into_iter()
        .find(|d| d.udid == udid)
        .ok_or_else(|| "iOS device not connected".to_string())
}

/// 枚举 iOS 设备的结果分类：区分正常快照、服务不可用与瞬态超时/失败（供 watcher 保留旧快照防闪断）。
#[derive(Debug, Clone)]
pub enum IosListResult {
    Ok(Vec<DeviceInfo>),
    Unavailable,
    TransientError,
}

/// 通过 Lockdown 采集设备名称、型号标识、系统版本及信任/锁屏状态。
async fn fetch_ios_meta(dev: &UsbmuxdDevice) -> CachedIosMeta {
    let provider = build_provider(dev);
    let mut device_name = String::new();
    let mut product_type = String::new();
    let mut os_version = String::new();
    let mut has_pair_record = false;

    let state = match tokio::time::timeout(LOCKDOWN_META_TIMEOUT, async {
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
        Ok(Ok(())) => "device".to_string(),
        Ok(Err(e)) => {
            if has_pair_record
                && matches!(
                    e,
                    idevice::IdeviceError::DeviceLocked | idevice::IdeviceError::PasswordProtected
                )
            {
                "locked".to_string()
            } else if is_pairing_or_trust_idevice_error(&e) {
                "unauthorized".to_string()
            } else {
                "offline".to_string()
            }
        }
        Err(_) => "offline".to_string(),
    };

    CachedIosMeta {
        device_name,
        product_type,
        os_version,
        state,
        fetched_at: Instant::now(),
    }
}

/// 常见 iOS `ProductType` → 营销机型名映射表（未命中时回退至设备名称或原始 `ProductType`）。
fn friendly_model_name(product_type: &str) -> Option<&'static str> {
    Some(match product_type {
        "iPhone12,1" => "iPhone 11",
        "iPhone12,3" => "iPhone 11 Pro",
        "iPhone12,5" => "iPhone 11 Pro Max",
        "iPhone12,8" => "iPhone SE (2nd gen)",
        "iPhone13,1" => "iPhone 12 mini",
        "iPhone13,2" => "iPhone 12",
        "iPhone13,3" => "iPhone 12 Pro",
        "iPhone13,4" => "iPhone 12 Pro Max",
        "iPhone14,2" => "iPhone 13 Pro",
        "iPhone14,3" => "iPhone 13 Pro Max",
        "iPhone14,4" => "iPhone 13 mini",
        "iPhone14,5" => "iPhone 13",
        "iPhone14,6" => "iPhone SE (3rd gen)",
        "iPhone14,7" => "iPhone 14",
        "iPhone14,8" => "iPhone 14 Plus",
        "iPhone15,2" => "iPhone 14 Pro",
        "iPhone15,3" => "iPhone 14 Pro Max",
        "iPhone15,4" => "iPhone 15",
        "iPhone15,5" => "iPhone 15 Plus",
        "iPhone16,1" => "iPhone 15 Pro",
        "iPhone16,2" => "iPhone 15 Pro Max",
        "iPhone17,1" => "iPhone 16 Pro",
        "iPhone17,2" => "iPhone 16 Pro Max",
        "iPhone17,3" => "iPhone 16",
        "iPhone17,4" => "iPhone 16 Plus",
        "iPhone17,5" => "iPhone 16e",
        "iPhone18,1" => "iPhone 17 Pro",
        "iPhone18,2" => "iPhone 17 Pro Max",
        "iPhone18,3" => "iPhone 17",
        "iPhone18,4" => "iPhone Air",
        "iPad13,18" | "iPad13,19" => "iPad (10th gen)",
        "iPad14,1" | "iPad14,2" => "iPad mini (6th gen)",
        "iPad14,3" | "iPad14,4" => "iPad Pro 11-inch (4th gen)",
        "iPad14,5" | "iPad14,6" => "iPad Pro 12.9-inch (6th gen)",
        "iPad14,8" | "iPad14,9" => "iPad Air 11-inch (M2)",
        "iPad14,10" | "iPad14,11" => "iPad Air 13-inch (M2)",
        "iPad15,3" | "iPad15,4" => "iPad Air 11-inch (M3)",
        "iPad15,5" | "iPad15,6" => "iPad Air 13-inch (M3)",
        "iPad16,1" | "iPad16,2" => "iPad mini (A17 Pro)",
        "iPad16,3" | "iPad16,4" => "iPad Pro 11-inch (M4)",
        "iPad16,5" | "iPad16,6" => "iPad Pro 13-inch (M4)",
        _ => return None,
    })
}

/// 生成供设备列表展示的友好名称。
fn resolve_display_model(meta: &CachedIosMeta, udid: &str) -> String {
    let marketing = friendly_model_name(&meta.product_type);
    if let Some(m) = marketing {
        if !meta.device_name.is_empty() && meta.device_name != m {
            return format!("{} ({m})", meta.device_name);
        }
        return m.to_string();
    }
    if !meta.device_name.is_empty() {
        return meta.device_name.clone();
    }
    if !meta.product_type.is_empty() {
        return meta.product_type.clone();
    }
    let short: String = udid.chars().take(12).collect();
    format!("iOS {short}")
}

/// 枚举当前经 `usbmuxd` 连接的所有 iOS 设备，区分正常快照、服务不可用与瞬态超时/失败。
///
/// 当本机未安装或未运行 `usbmuxd` / AMDS 时静默返回 [`IosListResult::Unavailable`] 并进入退避窗口，
/// 不影响 Android 功能；偶发超时返回 [`IosListResult::TransientError`] 以便调用方保留旧快照避免 UI 闪断。
pub async fn list_ios_devices_cached(cache: &IosDeviceCache) -> IosListResult {
    if !cache.is_enabled() {
        return IosListResult::Unavailable;
    }
    // 串行化枚举避免冷启动多路并发轰炸同一台 iPhone 的 lockdownd；后续并发调用直接复用刚写入的新鲜缓存
    let _poll_guard = cache.poll_lock.lock().await;
    if cache.is_in_unavailable_backoff() {
        return IosListResult::Unavailable;
    }
    let addr = resolve_usbmuxd_addr();
    let mut conn =
        match tokio::time::timeout(USBMUXD_CONNECT_TIMEOUT, addr.connect(USBMUXD_TAG)).await {
            Ok(Ok(c)) => {
                cache.clear_unavailable_backoff();
                c
            }
            Ok(Err(_)) => {
                cache.clear_all();
                cache.mark_unavailable();
                return IosListResult::Unavailable;
            }
            Err(_) => {
                // Unix 下偶发连接超时不清空缓存也不进入长退避；Windows 下保留退避避免持续卡顿
                if cfg!(target_os = "windows") {
                    cache.clear_all();
                    cache.mark_unavailable();
                    return IosListResult::Unavailable;
                }
                return IosListResult::TransientError;
            }
        };
    let raw_devices = match tokio::time::timeout(USBMUXD_LIST_TIMEOUT, conn.get_devices()).await {
        Ok(Ok(devs)) => devs,
        _ => return IosListResult::TransientError,
    };

    let deduped = dedupe_usbmuxd_devices(raw_devices);
    let active_udids: HashSet<String> = deduped.iter().map(|d| d.udid.clone()).collect();
    cache.retain_devices(&active_udids);

    let mut metas: HashMap<String, CachedIosMeta> = HashMap::with_capacity(deduped.len());
    let mut to_fetch = tokio::task::JoinSet::new();
    for dev in &deduped {
        if let Some(cached) = cache.get_fresh_meta(&dev.udid) {
            metas.insert(dev.udid.clone(), cached);
        } else {
            let dev_clone = dev.clone();
            to_fetch.spawn(async move {
                let udid = dev_clone.udid.clone();
                let fetched = fetch_ios_meta(&dev_clone).await;
                (udid, fetched)
            });
        }
    }
    while let Some(res) = to_fetch.join_next().await {
        if let Ok((udid, fetched)) = res {
            cache.insert_meta(udid.clone(), fetched.clone());
            metas.insert(udid, fetched);
        }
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
            capabilities: DeviceCapabilities::ios_phase1(),
        });
    }
    IosListResult::Ok(out)
}

/// 从 `installation_proxy` 的应用 plist 字典构建可执行文件名 → Bundle ID 索引。
fn build_app_index(apps: HashMap<String, plist::Value>) -> IosAppIndex {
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
            exec_to_bundle.insert(exec_name.to_string(), bundle_id.clone());
        }
        if let Some(path) = dict.get("Path").and_then(|v| v.as_string())
            && let Some(app_dir) = path.rsplit('/').find(|seg| seg.ends_with(".app"))
            && let Some(stem) = app_dir.strip_suffix(".app")
            && !stem.is_empty()
        {
            exec_to_bundle
                .entry(stem.to_string())
                .or_insert_with(|| bundle_id.clone());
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
        exec_to_bundle,
        user_bundle_ids,
    }
}

/// 主动向未信任的 iOS 设备发起「信任此电脑」配对请求并将配对记录保存至 `usbmuxd` / AMDS。
///
/// 全程纯用户态 RPC（免管理员权限），在 45s 内等待用户在设备上解锁并点击「信任」。
pub async fn pair_ios_device(cache: &IosDeviceCache, udid: &str) -> Result<(), String> {
    if !is_valid_ios_udid(udid) {
        return Err(format!("Invalid iOS UDID: {udid}"));
    }
    let dev = find_usbmuxd_device(udid).await?;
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
    .map_err(|e| match e {
        idevice::IdeviceError::PasswordProtected | idevice::IdeviceError::DeviceLocked => {
            "ERR_CODE:IOS_PAIR_LOCKED".to_string()
        }
        idevice::IdeviceError::UserDeniedPairing => "ERR_CODE:IOS_PAIR_DENIED".to_string(),
        other => format!("Failed to pair iOS device: {other}"),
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
    if !is_valid_ios_udid(udid) {
        return Err(format!("Invalid iOS UDID: {udid}"));
    }
    if let Some(cached) = cache.get_fresh_apps(udid) {
        return Ok(cached);
    }
    let dev = find_usbmuxd_device(udid).await?;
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
        assert!(is_pairing_or_trust_idevice_error(
            &idevice::IdeviceError::DeviceLocked
        ));
        assert!(is_pairing_or_trust_idevice_error(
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
}
