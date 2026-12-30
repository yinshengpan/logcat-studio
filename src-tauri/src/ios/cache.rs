//! iOS 设备元数据/应用索引缓存、并发协调锁与营销机型名映射表。
//!
//! `poll_lock` 为最外层枚举单飞协调锁（严禁与 `streams` / `StreamStore` / `PaneCache` 嵌套）；
//! 其余 `std::sync::Mutex` 字段均为叶子锁，严禁跨 `.await` 持锁。

use crate::ios::is_ios_platform_allowed;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

/// `usbmuxd` / AMDS 不可用后的退避冷却时长，避免纯 Android Windows 用户轮询持续打满连接超时。
const USBMUXD_UNAVAILABLE_BACKOFF: Duration = Duration::from_secs(20);
/// 已信任设备元数据缓存有效期（USB 拔插仍由 `usbmuxd` 设备列表 1.5s 内感知，拉长 TTL 可避免流式期间反复 TLS 握手抖动）。
const META_TTL_READY: Duration = Duration::from_secs(180);
/// 在线设备偶发 Lockdown 超时后的短复检间隔。
const META_SHORT_RETRY_DELAY: Duration = Duration::from_secs(10);
/// 未信任或离线设备元数据缓存有效期（短 TTL 以便用户点「信任」后快速恢复）。
const META_TTL_RETRY: Duration = Duration::from_secs(3);
/// 已安装应用索引缓存有效期。
const APP_CACHE_TTL: Duration = Duration::from_secs(60);
/// 录屏/投屏启停期间的 USB 瞬态重连与设备快照宽限时长。
const CAPTURE_TRANSITION_GRACE: Duration = Duration::from_secs(6);

/// 缓存的单台 iOS 设备 Lockdown 元数据。
#[derive(Debug, Clone)]
pub(crate) struct CachedIosMeta {
    pub(crate) device_name: String,
    pub(crate) product_type: String,
    pub(crate) os_version: String,
    pub(crate) state: String,
    pub(crate) expires_at: Instant,
}

impl CachedIosMeta {
    /// 按设备状态（已信任在线 / 待重试）计算显式过期时间，避免冷开机时 `checked_sub` 倒推失效。
    pub(crate) fn new(
        device_name: String,
        product_type: String,
        os_version: String,
        state: String,
    ) -> Self {
        let ttl = if state == "device" {
            META_TTL_READY
        } else {
            META_TTL_RETRY
        };
        Self {
            device_name,
            product_type,
            os_version,
            state,
            expires_at: Instant::now() + ttl,
        }
    }
}

/// 规范化 iOS 应用容器路径（去 `/private` 前缀、转 ASCII 小写、去末尾 `/`）用于精确匹配多环境同名可执行文件。
pub(crate) fn normalize_ios_app_path(path: &str) -> String {
    let mut s = path.trim().trim_end_matches('/').to_ascii_lowercase();
    if let Some(stripped) = s.strip_prefix("/private/") {
        s = format!("/{stripped}");
    }
    s
}

/// 从任意可执行文件路径中提取 `.app` 结尾的规范化容器目录前缀。
pub(crate) fn extract_normalized_app_bundle_path(path: &str) -> Option<String> {
    let norm = normalize_ios_app_path(path);
    let idx = norm.find(".app")?;
    let end = idx + 4;
    if end == norm.len() || norm.as_bytes().get(end) == Some(&b'/') {
        Some(norm[..end].to_string())
    } else {
        None
    }
}

/// `installation_proxy` 返回的已安装应用索引（供日志容器路径/进程名 → Bundle ID 反查与别名弹窗列表复用）。
#[derive(Debug, Clone, Default)]
pub struct IosAppIndex {
    /// 精确容器路径（`.app` 前缀，小写去 `/private`）→ Bundle ID，避免同可执行名多环境 App 随机互相覆盖。
    pub path_to_bundle: HashMap<String, String>,
    pub exec_to_bundle: HashMap<String, String>,
    pub user_bundle_ids: Vec<String>,
}

#[derive(Debug, Clone)]
struct CachedIosApps {
    index: IosAppIndex,
    fetched_at: Instant,
}

/// `OpenStdioSocketClient` 实时 `stdout`/`stderr` 捕获泵的停止原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StdioStopReason {
    /// 会话运行中。
    Active,
    /// 静默停止（流关闭、设备离线、禁用 iOS 或应用重启替换旧会话），不向日志流写入提示横幅。
    Silent,
    /// 被其他 CoreDevice 控制动作（截屏、剪贴板、强停）抢占隧道而停止，需写入 `SystemNotice` 提示用户。
    PreemptedByTunnel,
}

type StdioCancelEntry = (
    u64,
    tokio::sync::watch::Sender<StdioStopReason>,
    tokio::sync::watch::Sender<bool>,
);

pub(crate) type StdioCancelHandle = (
    tokio::sync::watch::Sender<StdioStopReason>,
    tokio::sync::watch::Sender<bool>,
);

/// iOS 设备发现与应用索引进程内缓存。
///
/// `poll_lock` 为最外层枚举单飞协调锁（严禁与 `streams` / `StreamStore` / `PaneCache` 嵌套）；
/// 其余 `std::sync::Mutex` 字段均为叶子锁，严禁跨 `.await` 持锁。
#[derive(Debug)]
pub struct IosDeviceCache {
    /// 是否启用 iOS 设备发现与日志支持（受平台权限与用户开关共同约束）。
    enabled: std::sync::atomic::AtomicBool,
    pub(crate) poll_lock: tokio::sync::Mutex<()>,
    device_cache: std::sync::Mutex<HashMap<String, CachedIosMeta>>,
    consecutive_meta_failures: std::sync::Mutex<HashMap<String, u8>>,
    last_devices_snapshot: std::sync::Mutex<Vec<crate::models::DeviceInfo>>,
    app_cache: std::sync::Mutex<HashMap<String, CachedIosApps>>,
    unavailable_until: std::sync::Mutex<Option<Instant>>,
    /// 是否曾经成功连通过 `usbmuxd` / AMDS（用于 Windows 区分冷探测快速退避与已可用后的瞬态防抖）。
    usbmuxd_ever_connected: std::sync::atomic::AtomicBool,
    /// `usbmuxd` / AMDS 连续连接超时次数。
    consecutive_usbmuxd_timeouts: std::sync::atomic::AtomicU8,
    /// 每台设备因录屏/投屏启停进入瞬态宽限期的截止时间（抑制日志流中断横幅与短暂重枚举闪断）。
    capture_transition_until: std::sync::Mutex<HashMap<String, Instant>>,
    /// 单调递增的 stdio 捕获取消令牌生成器。
    next_stdio_token: std::sync::atomic::AtomicU64,
    /// 每台设备当前活跃的 `OpenStdioSocketClient`（`stdout`/`stderr`）捕获取消句柄与退出完成通知。
    stdio_cancels: std::sync::Mutex<HashMap<String, StdioCancelEntry>>,
    /// 每台设备粒度的 DDI 挂载单飞锁（避免并发截屏/剪贴板重复读取 512 MiB 镜像与竞态挂载）。
    ddi_mount_locks: std::sync::Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
    /// 每台设备完成 DDI 挂载的递增代际号（并发等待锁的任务据此识别同伴刚挂载完成并重开 RSD）。
    ddi_mount_epochs: std::sync::Mutex<HashMap<String, u64>>,
    /// 每台设备粒度的配对单飞锁（防重复点击并发发起多轮信任弹窗互相覆盖）。
    pair_locks: std::sync::Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
    /// 每台设备粒度的 CoreDevice / RSD 隧道互斥锁（防止截屏、剪贴板与 `stdio` 泵并发建立双隧道互顶）。
    tunnel_locks: std::sync::Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
    /// 用户在设置页手动指定的本地 iOS DDI 目录（仅本机生效，配置备份时剥离）。
    custom_ddi_dir: std::sync::Mutex<Option<String>>,
}

impl Default for IosDeviceCache {
    fn default() -> Self {
        Self::new()
    }
}

impl IosDeviceCache {
    /// 创建空的 iOS 设备缓存容器（平台允许时默认启用 iOS 设备支持）。
    pub fn new() -> Self {
        Self {
            enabled: std::sync::atomic::AtomicBool::new(is_ios_platform_allowed()),
            poll_lock: Default::default(),
            device_cache: Default::default(),
            consecutive_meta_failures: Default::default(),
            last_devices_snapshot: Default::default(),
            app_cache: Default::default(),
            unavailable_until: Default::default(),
            usbmuxd_ever_connected: std::sync::atomic::AtomicBool::new(false),
            consecutive_usbmuxd_timeouts: std::sync::atomic::AtomicU8::new(0),
            capture_transition_until: Default::default(),
            next_stdio_token: std::sync::atomic::AtomicU64::new(1),
            stdio_cancels: Default::default(),
            ddi_mount_locks: Default::default(),
            ddi_mount_epochs: Default::default(),
            pair_locks: Default::default(),
            tunnel_locks: Default::default(),
            custom_ddi_dir: Default::default(),
        }
    }

    /// 返回用户开关是否启用了 iOS 设备支持（不单独替代 [`Self::is_effective_enabled`]）。
    pub(crate) fn is_enabled(&self) -> bool {
        self.enabled.load(std::sync::atomic::Ordering::Acquire)
    }

    /// 返回平台权限与用户开关合并后的有效启用状态。
    pub(crate) fn is_effective_enabled(&self) -> bool {
        is_ios_platform_allowed() && self.is_enabled()
    }

    /// 权威门控校验：无管理员权限 Windows 或用户停用 iOS 支持时返回结构化错误码。
    pub(crate) fn ensure_allowed(&self) -> Result<(), String> {
        if !is_ios_platform_allowed() {
            return Err("ERR_CODE:IOS_WINDOWS_ADMIN_REQUIRED".to_string());
        }
        if !self.is_enabled() {
            return Err("ERR_CODE:IOS_DISABLED".to_string());
        }
        Ok(())
    }

    /// 停止全部设备的活跃 `stdout`/`stderr` 捕获会话（先取走句柄释放叶子锁再发送取消信号）。
    pub(crate) fn stop_all_stdio(&self) {
        let entries: Vec<StdioCancelEntry> = {
            let mut guard = self.stdio_cancels.lock().unwrap_or_else(|e| e.into_inner());
            guard.drain().map(|(_, v)| v).collect()
        };
        for (_, tx, _) in entries {
            let _ = tx.send(StdioStopReason::Silent);
        }
    }

    /// 切换 iOS 设备支持开关；无平台权限时强制保持停用，停用时清空缓存并终止活跃 stdio 捕获。
    pub(crate) fn set_enabled(&self, enabled: bool) {
        let effective = is_ios_platform_allowed() && enabled;
        self.enabled
            .store(effective, std::sync::atomic::Ordering::Release);
        if !effective {
            self.clear_all();
            self.stop_all_stdio();
        }
        self.clear_unavailable_backoff();
    }

    pub(crate) fn is_in_unavailable_backoff(&self) -> bool {
        let guard = self
            .unavailable_until
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.is_some_and(|until| Instant::now() < until)
    }

    pub(crate) fn mark_unavailable(&self) {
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

    /// 标记本机 `usbmuxd` / AMDS 已成功建立过连接，重置连续超时计数并解除退避。
    pub(crate) fn mark_usbmuxd_connected(&self) {
        self.usbmuxd_ever_connected
            .store(true, std::sync::atomic::Ordering::Release);
        self.consecutive_usbmuxd_timeouts
            .store(0, std::sync::atomic::Ordering::Release);
        self.clear_unavailable_backoff();
    }

    /// 查询本机 `usbmuxd` / AMDS 是否曾成功建立过连接。
    pub(crate) fn has_usbmuxd_ever_connected(&self) -> bool {
        self.usbmuxd_ever_connected
            .load(std::sync::atomic::Ordering::Acquire)
    }

    /// 饱和递增并返回 `usbmuxd` / AMDS 连续连接超时次数。
    pub(crate) fn record_usbmuxd_timeout(&self) -> u8 {
        let mut cur = self
            .consecutive_usbmuxd_timeouts
            .load(std::sync::atomic::Ordering::Acquire);
        loop {
            let next = cur.saturating_add(1);
            match self.consecutive_usbmuxd_timeouts.compare_exchange_weak(
                cur,
                next,
                std::sync::atomic::Ordering::AcqRel,
                std::sync::atomic::Ordering::Acquire,
            ) {
                Ok(_) => return next,
                Err(actual) => cur = actual,
            }
        }
    }

    /// 标记指定设备进入录屏/投屏启停宽限期，抑制 USB 短暂重枚举引发的设备闪断与日志中断提示。
    pub(crate) fn mark_capture_transition(&self, udid: &str) {
        let until = Instant::now() + CAPTURE_TRANSITION_GRACE;
        self.capture_transition_until
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(udid.to_string(), until);
    }

    /// 判断指定设备当前是否处于录屏/投屏启停宽限期内。
    pub(crate) fn is_in_capture_transition(&self, udid: &str) -> bool {
        let now = Instant::now();
        let mut guard = self
            .capture_transition_until
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match guard.get(udid).copied() {
            Some(until) if until > now => true,
            Some(_) => {
                guard.remove(udid);
                false
            }
            None => false,
        }
    }

    pub(crate) fn clear_all(&self) {
        self.device_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.consecutive_meta_failures
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.last_devices_snapshot
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.app_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.capture_transition_until
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        // 仅清理未被活跃任务持有的单飞锁，防止 DDI 挂载/配对进行期间误删锁项破坏互斥
        self.ddi_mount_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, lock| std::sync::Arc::strong_count(lock) > 1);
        self.pair_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, lock| std::sync::Arc::strong_count(lock) > 1);
        self.tunnel_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, lock| std::sync::Arc::strong_count(lock) > 1);
    }

    pub(crate) fn get_fresh_meta(&self, udid: &str) -> Option<CachedIosMeta> {
        let guard = self.device_cache.lock().unwrap_or_else(|e| e.into_inner());
        let cached = guard.get(udid)?;
        if Instant::now() < cached.expires_at {
            Some(cached.clone())
        } else {
            None
        }
    }

    pub(crate) fn insert_meta(&self, udid: String, meta: CachedIosMeta) {
        self.device_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(udid, meta);
    }

    /// 读取指定设备最近一次缓存的元数据（忽略 TTL，用于瞬态超时防抖判定）。
    pub(crate) fn get_cached_meta_any_age(&self, udid: &str) -> Option<CachedIosMeta> {
        self.device_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(udid)
            .cloned()
    }

    /// 记录一次在线设备的 Lockdown 瞬态失败并返回累计连续失败次数。
    pub(crate) fn record_meta_failure(&self, udid: &str) -> u8 {
        let mut guard = self
            .consecutive_meta_failures
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(udid.to_string()).or_insert(0);
        *entry = entry.saturating_add(1);
        *entry
    }

    /// 清除指定设备的连续 Lockdown 瞬态失败计数。
    pub(crate) fn clear_meta_failure(&self, udid: &str) {
        self.consecutive_meta_failures
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(udid);
    }

    /// 在瞬态失败宽限期内保留已在线元数据，并把过期时间设为约 10s 后重新探测。
    pub(crate) fn keep_ready_meta_for_short_retry(&self, udid: &str, mut prev: CachedIosMeta) {
        prev.expires_at = Instant::now() + META_SHORT_RETRY_DELAY;
        self.insert_meta(udid.to_string(), prev);
    }

    /// 获取最近一次成功枚举到的 iOS 设备快照（供主动拉取遇到瞬态超时时兜底）。
    pub(crate) fn get_last_devices_snapshot(&self) -> Vec<crate::models::DeviceInfo> {
        self.last_devices_snapshot
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 更新最近一次成功枚举到的 iOS 设备快照。
    pub(crate) fn set_last_devices_snapshot(&self, devs: &[crate::models::DeviceInfo]) {
        *self
            .last_devices_snapshot
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = devs.to_vec();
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

    /// 仅清除指定设备的已安装应用索引缓存（长流发现未知用户 App 路径时调用以穿透 60s 缓存）。
    pub(crate) fn invalidate_apps(&self, udid: &str) {
        self.app_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(udid);
    }

    /// 注册新的活跃 `stdout`/`stderr` 捕获取消句柄，返回代际 token 及需要等待退出的旧会话句柄。
    pub(crate) fn register_stdio_cancel(
        &self,
        udid: &str,
        tx: tokio::sync::watch::Sender<StdioStopReason>,
        done_tx: tokio::sync::watch::Sender<bool>,
    ) -> (u64, Option<StdioCancelHandle>) {
        let token = self
            .next_stdio_token
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let prev = self
            .stdio_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(udid.to_string(), (token, tx, done_tx));
        if let Some((_, old_tx, old_done)) = prev {
            let _ = old_tx.send(StdioStopReason::Silent);
            (token, Some((old_tx, old_done)))
        } else {
            (token, None)
        }
    }

    /// 任务自然退出或被取消结束时清理自身登记条目（仅当 token 匹配当前活跃会话时移除）。
    pub(crate) fn finish_stdio_cancel(&self, udid: &str, token: u64) {
        let mut guard = self.stdio_cancels.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((cur_token, _, _)) = guard.get(udid)
            && *cur_token == token
            && let Some((_, _, done_tx)) = guard.remove(udid)
        {
            let _ = done_tx.send(true);
        }
    }

    /// 瞬时检查指定设备是否存在活跃的 `stdout`/`stderr` 捕获会话（叶子锁，不跨 `.await`）。
    pub(crate) fn has_active_stdio(&self, udid: &str) -> bool {
        self.stdio_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(udid)
    }

    /// 移除并向指定设备的活跃 `stdio` 捕获会话发送指定停止原因。
    fn remove_and_stop_stdio(&self, udid: &str, reason: StdioStopReason) {
        let prev = self
            .stdio_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(udid);
        if let Some((_, old_tx, old_done)) = prev {
            let _ = old_tx.send(reason);
            let _ = old_done.send(true);
        }
    }

    /// 停止并清理指定设备的活跃 `stdout`/`stderr` 捕获会话（不等待异步退出，静默停止）。
    pub(crate) fn stop_stdio_for_device(&self, udid: &str) {
        self.remove_and_stop_stdio(udid, StdioStopReason::Silent);
    }

    /// 停止指定设备的活跃 `stdout`/`stderr` 捕获会话，并限时等待其完成 `session.close()` 避免双 `CoreDeviceProxy` 隧道冲突。
    pub(crate) async fn stop_stdio_for_device_and_wait(
        &self,
        udid: &str,
        wait_timeout: Duration,
        reason: StdioStopReason,
    ) {
        let entry = self
            .stdio_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(udid)
            .map(|(token, tx, done_tx)| (*token, tx.clone(), done_tx.subscribe()));
        if let Some((token, tx, mut done_rx)) = entry {
            let _ = tx.send(reason);
            // 锁存 watch 状态避免 Notify::notified() 首次 poll 前丢失唤醒
            let _ = tokio::time::timeout(wait_timeout, done_rx.wait_for(|&done| done)).await;
            let mut guard = self.stdio_cancels.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((cur_token, _, _)) = guard.get(udid)
                && *cur_token == token
                && let Some((_, old_tx, old_done)) = guard.remove(udid)
            {
                let _ = old_tx.send(reason);
                let _ = old_done.send(true);
            }
        }
    }

    /// 读取指定设备的当前 DDI 挂载完成代际号。
    pub(crate) fn get_ddi_mount_epoch(&self, udid: &str) -> u64 {
        *self
            .ddi_mount_epochs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(udid)
            .unwrap_or(&0)
    }

    /// 递增指定设备的 DDI 挂载完成代际号（持单飞锁完成挂载后调用）。
    pub(crate) fn bump_ddi_mount_epoch(&self, udid: &str) {
        let mut guard = self
            .ddi_mount_epochs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(udid.to_string()).or_insert(0);
        *entry = entry.saturating_add(1);
    }

    /// 获取指定设备的配对单飞锁句柄。
    pub(crate) fn pair_lock(&self, udid: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
        let mut guard = self.pair_locks.lock().unwrap_or_else(|e| e.into_inner());
        std::sync::Arc::clone(
            guard
                .entry(udid.to_string())
                .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(()))),
        )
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

    /// 获取指定设备的 CoreDevice / RSD 隧道互斥锁句柄（协调截屏、剪贴板与进程调试隧道）。
    pub(crate) fn tunnel_lock(&self, udid: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
        let mut guard = self.tunnel_locks.lock().unwrap_or_else(|e| e.into_inner());
        std::sync::Arc::clone(
            guard
                .entry(udid.to_string())
                .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    pub(crate) fn retain_devices(&self, active_udids: &HashSet<String>) {
        self.device_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k, _| active_udids.contains(k));
        self.consecutive_meta_failures
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k, _| active_udids.contains(k));
        self.app_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k, _| active_udids.contains(k));
        let now = Instant::now();
        self.capture_transition_until
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k, until| active_udids.contains(k) || *until > now);
        self.ddi_mount_epochs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k, _| active_udids.contains(k));
        self.ddi_mount_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k, lock| active_udids.contains(k) || std::sync::Arc::strong_count(lock) > 1);
        self.pair_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k, lock| active_udids.contains(k) || std::sync::Arc::strong_count(lock) > 1);
        self.tunnel_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k, lock| active_udids.contains(k) || std::sync::Arc::strong_count(lock) > 1);
        let stale_entries: Vec<StdioCancelEntry> = {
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
        for (_, tx, done_tx) in stale_entries {
            let _ = tx.send(StdioStopReason::Silent);
            let _ = done_tx.send(true);
        }
    }

    pub(crate) fn get_fresh_apps(&self, udid: &str) -> Option<IosAppIndex> {
        let guard = self.app_cache.lock().unwrap_or_else(|e| e.into_inner());
        let cached = guard.get(udid)?;
        if cached.fetched_at.elapsed() < APP_CACHE_TTL {
            Some(cached.index.clone())
        } else {
            None
        }
    }

    pub(crate) fn insert_apps(&self, udid: String, index: IosAppIndex) {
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

/// 清洗来自设备元数据或前端标签的展示片段：去首尾空白、过滤控制字符并按字符数截断。
fn sanitize_ios_segment(raw: &str, max_chars: usize) -> String {
    raw.trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}

/// 解析 iOS 设备的硬件/营销机型名（优先营销机型名，其次 `product_type` / `device_name` / 短 UDID）。
pub(crate) fn resolve_hardware_model(meta: &CachedIosMeta, udid: &str) -> String {
    if let Some(m) = friendly_model_name(&meta.product_type) {
        return m.to_string();
    }
    let pt = sanitize_ios_segment(&meta.product_type, 64);
    if !pt.is_empty() {
        return pt;
    }
    let name = sanitize_ios_segment(&meta.device_name, 80);
    if !name.is_empty() {
        return name;
    }
    let short: String = udid.chars().take(12).collect();
    format!("iOS {short}")
}

/// 解析 iOS 设备名称（优先用户自定义 `device_name`，其次前端回退标签，最后回退机型名）。
pub(crate) fn resolve_device_name(
    meta: &CachedIosMeta,
    fallback_label: Option<&str>,
    udid: &str,
) -> String {
    let name = sanitize_ios_segment(&meta.device_name, 80);
    if !name.is_empty() {
        return name;
    }
    if let Some(lbl) = fallback_label
        .map(|s| sanitize_ios_segment(s, 80))
        .filter(|s| !s.is_empty())
    {
        return lbl;
    }
    resolve_hardware_model(meta, udid)
}

/// 格式化 iOS 投屏预览窗口标题为 `设备型号 · 系统版本`（无版本号时仅展示型号或回退标签）。
pub(crate) fn format_mirror_window_title(
    meta: Option<&CachedIosMeta>,
    fallback_label: Option<&str>,
    udid: &str,
) -> String {
    let model = match meta {
        Some(m) => resolve_hardware_model(m, udid),
        None => fallback_label
            .map(|s| sanitize_ios_segment(s, 80))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("iOS ({udid})")),
    };
    let ver = meta
        .map(|m| sanitize_ios_segment(&m.os_version, 32))
        .unwrap_or_default();
    if ver.is_empty() {
        model
    } else {
        format!("{model} · {ver}")
    }
}

/// 生成供设备列表展示的友好名称。
pub(crate) fn resolve_display_model(meta: &CachedIosMeta, udid: &str) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试意图：iOS 投屏窗口标题输出 `型号 · 纯版本号`，缺失字段按序回退且设备名独立解析。
    #[test]
    fn formats_mirror_title_and_device_name() {
        let meta = CachedIosMeta::new(
            "测试机".to_string(),
            "iPhone14,2".to_string(),
            "27.3.1".to_string(),
            "device".to_string(),
        );
        assert_eq!(
            format_mirror_window_title(Some(&meta), Some("测试机 (iPhone 13 Pro)"), "00008110"),
            "iPhone 13 Pro · 27.3.1"
        );
        assert_eq!(
            resolve_device_name(&meta, Some("fallback"), "00008110"),
            "测试机"
        );

        let no_ver = CachedIosMeta::new(
            "测试机".to_string(),
            "iPhone14,2".to_string(),
            String::new(),
            "device".to_string(),
        );
        assert_eq!(
            format_mirror_window_title(Some(&no_ver), None, "00008110"),
            "iPhone 13 Pro"
        );

        let no_name = CachedIosMeta::new(
            String::new(),
            "iPhone14,2".to_string(),
            "27.3.1".to_string(),
            "device".to_string(),
        );
        assert_eq!(
            resolve_device_name(&no_name, Some("自定义标签"), "00008110"),
            "自定义标签"
        );
        assert_eq!(
            resolve_device_name(&no_name, None, "00008110"),
            "iPhone 13 Pro"
        );

        assert_eq!(
            format_mirror_window_title(None, Some("My iPhone"), "00008110"),
            "My iPhone"
        );
        assert_eq!(
            format_mirror_window_title(None, None, "00008110"),
            "iOS (00008110)"
        );
    }
}
