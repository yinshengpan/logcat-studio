//! 独立「网络抓包」领域状态服务与全部 Tauri IPC 命令。
//!
//! 职责：
//! - 管理 [`ProxyInspectorState`]（窗口槽位、本机 CA 目录与懒加载实例、抓包缓冲与运行中代理服务）；
//! - 启停代理、热更新 SSL 策略/上游代理、设备 `adb reverse` 自动接入与关窗/退出自动还原；
//! - 节流推送 `proxy-flow-updated` 事件、导出标准 HAR 1.2、CA 一键安装与跳转主窗口 Logcat。

use super::*;
use crate::models::{
    ProxyAppTrustCheck, ProxyBreakpointHit, ProxyBreakpointResolution, ProxyDebugConfig,
    ProxyDeviceCaStatus, ProxyFlowDetail, ProxyFlowFilter, ProxyFlowListPage, ProxyFlowUpdateEvent,
    ProxyJumpLogcatEvent, ProxyReplayRequest, ProxySslPolicy, ProxyStartOptions,
    ProxyStatusSnapshot, ProxyUpstreamConfig, ProxyWindowLaunch,
};
use crate::proxy::android;
use crate::proxy::ca::{ProxyCaAuthority, ensure_or_load_ca, get_shared_upstream_tls_config};
use crate::proxy::har::write_flows_to_har_bounded;
use crate::proxy::rules::BreakpointHub;
use crate::proxy::server::{
    ProxyServerHandle, ProxySharedCtx, create_shared_ctx, detect_primary_lan_ip,
    execute_replay_request, start_proxy_server,
};
use crate::proxy::store::{
    MAX_DECOMPRESSED_BODY_BYTES, ProxyFlowStore, build_flow_detail_and_cache, decompress_body,
    header_value,
};
use chrono::{DateTime, Utc};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::{Mutex, Notify};

const PROXY_EVENT_THROTTLE_MS: u64 = 120;
const MAX_HAR_EXPORT_BYTES: usize = 256 * 1024 * 1024;
static HAR_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// 代理运行期活跃资源句柄。
struct ProxyRuntime {
    server: Option<ProxyServerHandle>,
    ctx: Option<Arc<ProxySharedCtx>>,
    emitter_handle: Option<tauri::async_runtime::JoinHandle<()>>,
    attached_serial: Option<String>,
    port: u16,
    bind_mode: String,
    ssl_policy: ProxySslPolicy,
    upstream: ProxyUpstreamConfig,
    debug_config: ProxyDebugConfig,
}

impl Default for ProxyRuntime {
    fn default() -> Self {
        Self {
            server: None,
            ctx: None,
            emitter_handle: None,
            attached_serial: None,
            port: 8888,
            bind_mode: "usb".to_string(),
            ssl_policy: ProxySslPolicy::default(),
            upstream: ProxyUpstreamConfig::default(),
            debug_config: ProxyDebugConfig::default(),
        }
    }
}

/// 独立「网络抓包」领域状态服务（全局 Tauri `.manage()` 单例）。
///
/// 锁层级：`lifecycle_lock`（启停/重置/清理串行化）→ `ca_init_lock` / `runtime` / `store` / `breakpoints`。
pub struct ProxyInspectorState {
    pub proxy_window: ToolWindowSlot<ProxyWindowLaunch>,
    ca_dir: PathBuf,
    /// Map Local 文件模式禁止读取的敏感目录列表（包含 `proxy-ca` 及应用数据/配置目录）。
    blocked_dirs: Vec<PathBuf>,
    ca_init_lock: Mutex<()>,
    ca_authority: Mutex<Option<Arc<ProxyCaAuthority>>>,
    store: Arc<Mutex<ProxyFlowStore>>,
    notify: Arc<Notify>,
    breakpoints: Arc<BreakpointHub>,
    lifecycle_lock: Mutex<()>,
    runtime: Mutex<ProxyRuntime>,
    /// 无锁运行态标记，供独立抓包窗口 `CloseRequested` 拦截校验使用。
    is_active: std::sync::atomic::AtomicBool,
}

impl ProxyInspectorState {
    /// 创建抓包领域状态服务，CA 证书与私钥仅保存在私有 `ca_dir` 中，`blocked_dirs` 用于限制 Map Local 读取。
    pub fn new(ca_dir: PathBuf, blocked_dirs: Vec<PathBuf>) -> Self {
        Self {
            proxy_window: ToolWindowSlot::default(),
            ca_dir,
            blocked_dirs,
            ca_init_lock: Mutex::new(()),
            ca_authority: Mutex::new(None),
            store: Arc::new(Mutex::new(ProxyFlowStore::new())),
            notify: Arc::new(Notify::new()),
            breakpoints: Arc::new(BreakpointHub::new()),
            lifecycle_lock: Mutex::new(()),
            runtime: Mutex::new(ProxyRuntime::default()),
            is_active: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// 无锁判断抓包代理是否正在运行（供主 UI 线程 `CloseRequested` 防误关拦截使用）。
    pub fn is_active_for_close_guard(&self) -> bool {
        self.is_active.load(Ordering::Acquire)
    }

    /// 懒加载或重新生成本机 Root CA 证书机构（由 `ca_init_lock` 串行化防止冷启动并发竞写）。
    async fn get_or_init_ca(
        &self,
        force_regenerate: bool,
    ) -> Result<Arc<ProxyCaAuthority>, String> {
        if !force_regenerate && let Some(cached) = self.ca_authority.lock().await.clone() {
            return Ok(cached);
        }
        let _init_guard = self.ca_init_lock.lock().await;
        if !force_regenerate && let Some(cached) = self.ca_authority.lock().await.clone() {
            return Ok(cached);
        }
        let dir = self.ca_dir.clone();
        let built = tokio::task::spawn_blocking(move || ensure_or_load_ca(&dir, force_regenerate))
            .await
            .map_err(|e| format!("CA init task failed: {e}"))??;
        let arc = Arc::new(built);
        *self.ca_authority.lock().await = Some(Arc::clone(&arc));
        Ok(arc)
    }

    /// 构建当前状态快照（无跨 `.await` 持锁）。
    async fn snapshot(&self) -> Result<ProxyStatusSnapshot, String> {
        let ca = self.get_or_init_ca(false).await?;
        let (flow_count, total_bytes, _) = self.store.lock().await.stats();
        let pending_breakpoints = self.breakpoints.count().await;
        let rt = self.runtime.lock().await;
        Ok(ProxyStatusSnapshot {
            running: rt.server.is_some(),
            port: rt.port,
            bind_mode: rt.bind_mode.clone(),
            attached_serial: rt.attached_serial.clone(),
            lan_ip: detect_primary_lan_ip(),
            ca_cert_path: ca.cert_path.to_string_lossy().to_string(),
            ca_subject_hash: ca.subject_hash_old.clone(),
            ca_fingerprint: ca.fingerprint.clone(),
            flow_count,
            total_bytes,
            ssl_policy: rt.ssl_policy.clone(),
            upstream: rt.upstream.clone(),
            debug_config: rt.debug_config.clone(),
            pending_breakpoints,
        })
    }
}

/// 调用方已持有 `lifecycle_lock` 时执行的实际清理：清空 `rt.ctx` 并并行关闭服务与还原设备代理。
async fn cleanup_proxy_locked(proxy_state: &ProxyInspectorState, adb: &AdbService) {
    proxy_state.is_active.store(false, Ordering::Release);
    // 先无条件放行全部挂起中的断点，防止停机期间连接任务阻塞
    proxy_state.breakpoints.release_all().await;
    let (server, emitter, attached_serial, port) = {
        let mut rt = proxy_state.runtime.lock().await;
        rt.ctx = None;
        (
            rt.server.take(),
            rt.emitter_handle.take(),
            rt.attached_serial.take(),
            rt.port,
        )
    };
    if let Some(em) = emitter {
        em.abort();
    }
    let srv_fut = async {
        if let Some(srv) = server {
            let _ = srv.shutdown_tx.send(true);
            // 关停信号发出后再次放行，覆盖 release_all 与停机之间新注册的在途断点
            proxy_state.breakpoints.release_all().await;
            let mut jh = srv.join_handle;
            let _ = tokio::time::timeout(Duration::from_millis(500), &mut jh).await;
            jh.abort();
        }
    };
    let adb_fut = async {
        if let Some(serial) = attached_serial
            && let Some(adb_bin) = adb.get_adb_path().await
        {
            let _ = android::disable_device_proxy(&adb_bin, &serial, port).await;
        }
    };
    let (_, _) = tokio::join!(srv_fut, adb_fut);
}

/// 停止抓包代理并尽力自动清理设备 `http_proxy` 与 `adb reverse`（供停止命令、关窗与退出钩子共用）。
pub async fn cleanup_proxy_async(proxy_state: &ProxyInspectorState, adb: &AdbService) {
    let _lifecycle = proxy_state.lifecycle_lock.lock().await;
    cleanup_proxy_locked(proxy_state, adb).await;
}

/// 获取当前抓包引擎运行状态与本机 CA 信息。
#[tauri::command]
pub async fn proxy_get_status(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
) -> Result<ProxyStatusSnapshot, String> {
    proxy_state.snapshot().await
}

/// 启动 HTTP / HTTPS MITM / WebSocket / SSE 抓包代理，并按需为目标设备一键配置 `adb reverse` 与代理。
#[tauri::command]
pub async fn proxy_start(
    app: AppHandle,
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    adb: tauri::State<'_, Arc<AdbService>>,
    options: ProxyStartOptions,
) -> Result<ProxyStatusSnapshot, String> {
    if options.port == 0 {
        return Err("Proxy port must be between 1 and 65535".to_string());
    }
    let bind_mode = if options.bind_mode == "lan" {
        "lan".to_string()
    } else {
        "usb".to_string()
    };

    let _lifecycle = proxy_state.lifecycle_lock.lock().await;
    // 先清理旧会话与设备代理
    cleanup_proxy_locked(&proxy_state, &adb).await;

    let ca = proxy_state.get_or_init_ca(false).await?;
    let upstream_tls = get_shared_upstream_tls_config().await?;
    let app_bp = app.clone();
    let bp_cb = Arc::new(move |hit: ProxyBreakpointHit| {
        let _ = app_bp.emit("proxy-breakpoint-hit", hit);
    });
    let ctx = create_shared_ctx(
        Arc::clone(&ca),
        proxy_state.blocked_dirs.clone(),
        upstream_tls,
        Arc::clone(&proxy_state.store),
        Arc::clone(&proxy_state.notify),
        options.ssl_policy.clone(),
        options.upstream.clone(),
        options.debug_config.clone(),
        Arc::clone(&proxy_state.breakpoints),
        Some(bp_cb),
    );

    if options.upstream.mode == "system" {
        let sys_px = super::adb_tools::detect_raw_host_proxy().await;
        if let Ok(mut g) = ctx.resolved_sys_proxy.write() {
            *g = sys_px;
        }
    }

    // 绑定监听前先校验并解析目标设备 ADB 路径，防止失败提前返回泄露监听任务
    let target_serial = options
        .serial
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with("offline://"))
        .map(str::to_string);
    let adb_bin_opt = if target_serial.is_some() {
        Some(
            adb.get_adb_path()
                .await
                .ok_or_else(|| "ADB not found".to_string())?,
        )
    } else {
        None
    };

    let server = start_proxy_server(options.port, &bind_mode, Arc::clone(&ctx)).await?;
    let actual_port = server.port;

    // 自动接入目标设备
    let mut attached_serial = None;
    if let (Some(serial), Some(adb_bin)) = (target_serial.as_deref(), adb_bin_opt.as_deref()) {
        let lan_ip = if bind_mode == "lan" {
            detect_primary_lan_ip()
        } else {
            None
        };
        if let Err(err) =
            android::enable_device_proxy(adb_bin, serial, actual_port, lan_ip.as_deref()).await
        {
            let _ = server.shutdown_tx.send(true);
            let mut jh = server.join_handle;
            let _ = tokio::time::timeout(Duration::from_millis(300), &mut jh).await;
            jh.abort();
            return Err(err);
        }
        attached_serial = Some(serial.to_string());
    }

    // 启动 120ms 节流前端推送任务
    let notify = Arc::clone(&proxy_state.notify);
    let store = Arc::clone(&proxy_state.store);
    let breakpoints = Arc::clone(&proxy_state.breakpoints);
    let app_c = app.clone();
    let emitter_handle = tauri::async_runtime::spawn(async move {
        loop {
            notify.notified().await;
            tokio::time::sleep(Duration::from_millis(PROXY_EVENT_THROTTLE_MS)).await;
            let (flow_count, total_bytes, latest_id) = store.lock().await.stats();
            let pending_breakpoints = breakpoints.count().await;
            let _ = app_c.emit(
                "proxy-flow-updated",
                ProxyFlowUpdateEvent {
                    flow_count,
                    total_bytes,
                    latest_id,
                    pending_breakpoints,
                },
            );
        }
    });

    {
        let mut rt = proxy_state.runtime.lock().await;
        rt.server = Some(server);
        rt.ctx = Some(ctx);
        rt.emitter_handle = Some(emitter_handle);
        rt.attached_serial = attached_serial;
        rt.port = actual_port;
        rt.bind_mode = bind_mode;
        rt.ssl_policy = options.ssl_policy;
        rt.upstream = options.upstream;
        rt.debug_config = options.debug_config;
    }
    proxy_state.is_active.store(true, Ordering::Release);

    proxy_state.snapshot().await
}

/// 停止抓包代理并自动还原已绑定设备的全局代理与 `adb reverse`。
#[tauri::command]
pub async fn proxy_stop(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    adb: tauri::State<'_, Arc<AdbService>>,
) -> Result<ProxyStatusSnapshot, String> {
    cleanup_proxy_async(&proxy_state, &adb).await;
    proxy_state.snapshot().await
}

/// 热更新运行中的 SSL 解密策略与上游二级代理配置。
#[tauri::command]
pub async fn proxy_update_policy(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    ssl_policy: ProxySslPolicy,
    upstream: ProxyUpstreamConfig,
) -> Result<ProxyStatusSnapshot, String> {
    let sys_px = if upstream.mode == "system" {
        super::adb_tools::detect_raw_host_proxy().await
    } else {
        None
    };
    let _lifecycle = proxy_state.lifecycle_lock.lock().await;
    {
        let mut rt = proxy_state.runtime.lock().await;
        rt.ssl_policy = ssl_policy.clone();
        rt.upstream = upstream.clone();
        if let Some(ref ctx) = rt.ctx {
            if let Ok(mut g) = ctx.ssl_policy.write() {
                *g = ssl_policy;
            }
            if let Ok(mut g) = ctx.upstream.write() {
                *g = upstream;
            }
            if let Ok(mut g) = ctx.resolved_sys_proxy.write() {
                *g = sys_px;
            }
        }
    }
    proxy_state.snapshot().await
}

/// 按条件筛选并返回当前内存抓包列表摘要（同步静态规则匹配、解密状态与已缓存明文搜索）。
#[tauri::command]
pub async fn proxy_list_flows(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    filter: ProxyFlowFilter,
) -> Result<ProxyFlowListPage, String> {
    let decrypt_rules = proxy_state
        .runtime
        .lock()
        .await
        .debug_config
        .decrypt_rules
        .clone();
    let store = proxy_state.store.lock().await;
    Ok(store.list_flows_with_rules(&filter, &decrypt_rules))
}

/// 获取单条抓包流的完整解压详情、WebSocket 帧列表与等价 cURL 命令（并回填内存解密缓存）。
#[tauri::command]
pub async fn proxy_get_flow_detail(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    flow_id: u64,
) -> Result<ProxyFlowDetail, String> {
    let flow = proxy_state
        .store
        .lock()
        .await
        .clone_flow(flow_id)
        .ok_or_else(|| format!("Flow #{flow_id} no longer exists in buffer"))?;
    let decrypt_rules = proxy_state
        .runtime
        .lock()
        .await
        .debug_config
        .decrypt_rules
        .clone();
    let (detail, new_cache) =
        tokio::task::spawn_blocking(move || build_flow_detail_and_cache(&flow, &decrypt_rules))
            .await
            .map_err(|e| format!("Failed to decode flow detail: {e}"))?;
    if let Some(cache) = new_cache {
        let mut store = proxy_state.store.lock().await;
        store.mutate_flow(flow_id, |f| {
            f.summary.decrypted = f.summary.decrypted || cache.decrypted;
            if cache.status.is_some() {
                f.summary.decrypt_status = cache.status.clone();
            }
            if cache.label.is_some() {
                f.summary.decrypt_label = cache.label.clone();
            }
            f.decrypted_cache = Some(cache);
        });
    }
    Ok(detail)
}

/// 清空全部抓包缓冲并通知前端。
#[tauri::command]
pub async fn proxy_clear_flows(
    app: AppHandle,
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
) -> Result<(), String> {
    proxy_state.store.lock().await.clear();
    let pending_breakpoints = proxy_state.breakpoints.count().await;
    let _ = app.emit(
        "proxy-flow-updated",
        ProxyFlowUpdateEvent {
            flow_count: 0,
            total_bytes: 0,
            latest_id: 0,
            pending_breakpoints,
        },
    );
    Ok(())
}

/// 将当前（或指定 ID 列表）抓包记录原子导出为标准 HAR 1.2 文件。
#[tauri::command]
pub async fn proxy_export_har(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    dest_path: String,
    flow_ids: Option<Vec<u64>>,
) -> Result<usize, String> {
    let clean = dest_path.trim();
    if clean.is_empty() || clean.starts_with('-') {
        return Err("Invalid HAR export path".to_string());
    }
    let out_path = PathBuf::from(crate::adb::strip_windows_verbatim_prefix_str(clean));
    if !out_path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("har") || e.eq_ignore_ascii_case("json"))
    {
        return Err("Export path must end with .har or .json".to_string());
    }

    let snapshot = proxy_state
        .store
        .lock()
        .await
        .snapshot_for_export(flow_ids.as_deref());
    let count = snapshot.len();
    let blocked_dirs = proxy_state.blocked_dirs.clone();

    tokio::task::spawn_blocking(move || {
        super::io::validate_user_file_path_not_in_blocked_dirs(&out_path, &blocked_dirs)?;
        let fname = out_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("export.har");
        let seq = HAR_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = out_path.with_file_name(format!("{fname}.{}.{seq}.tmp", std::process::id()));
        let file =
            std::fs::File::create(&tmp).map_err(|e| format!("Failed to create HAR file: {e}"))?;
        let writer = std::io::BufWriter::new(file);
        if let Err(err) = write_flows_to_har_bounded(&snapshot, writer, MAX_HAR_EXPORT_BYTES) {
            let _ = std::fs::remove_file(&tmp);
            return Err(err);
        }
        crate::atomic_rename_with_retry(&tmp, &out_path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("Failed to finalize HAR file: {e}")
        })?;
        Ok::<_, String>(count)
    })
    .await
    .map_err(|e| format!("HAR export task failed: {e}"))?
}

/// 将指定抓包流的请求体、响应体或 WebSocket 帧载荷原子保存至本地文件。
#[tauri::command]
pub async fn proxy_export_flow_body(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    flow_id: u64,
    side: String,
    ws_frame_id: Option<u64>,
    decoded: bool,
    dest_path: String,
) -> Result<usize, String> {
    let clean = dest_path.trim();
    if clean.is_empty() || clean.starts_with('-') {
        return Err("Invalid body export path".to_string());
    }
    let out_path = PathBuf::from(crate::adb::strip_windows_verbatim_prefix_str(clean));
    if out_path.file_name().is_none() {
        return Err("Export path must include a file name".to_string());
    }
    let side_key = side.trim().to_ascii_lowercase();
    if !matches!(side_key.as_str(), "request" | "response" | "ws") {
        return Err("Invalid body side; expected request, response, or ws".to_string());
    }

    let flow = proxy_state
        .store
        .lock()
        .await
        .clone_flow(flow_id)
        .ok_or_else(|| format!("Flow #{flow_id} no longer exists in buffer"))?;
    let blocked_dirs = proxy_state.blocked_dirs.clone();

    tokio::task::spawn_blocking(move || {
        super::io::validate_user_file_path_not_in_blocked_dirs(&out_path, &blocked_dirs)?;
        let bytes: Vec<u8> = match side_key.as_str() {
            "request" => {
                if decoded {
                    let enc = header_value(&flow.req_headers, "content-encoding");
                    decompress_body(&flow.req_body, enc).0
                } else {
                    flow.req_body
                }
            }
            "response" => {
                if decoded {
                    let enc = header_value(&flow.res_headers, "content-encoding");
                    decompress_body(&flow.res_body, enc).0
                } else {
                    flow.res_body
                }
            }
            "ws" => {
                let target_id = ws_frame_id.ok_or_else(|| "Missing wsFrameId".to_string())?;
                let frame = flow
                    .ws_frames
                    .iter()
                    .find(|f| f.id == target_id)
                    .ok_or_else(|| format!("WebSocket frame #{target_id} not found"))?;
                if frame.opcode == "binary" {
                    frame.raw_payload.clone().unwrap_or_default()
                } else {
                    frame
                        .payload_text
                        .as_deref()
                        .map(|s| s.as_bytes().to_vec())
                        .unwrap_or_default()
                }
            }
            _ => unreachable!(),
        };

        if bytes.is_empty() {
            return Err("Body is empty".to_string());
        }
        if bytes.len() > MAX_DECOMPRESSED_BODY_BYTES {
            return Err("Body export exceeds 4 MiB limit".to_string());
        }
        let fname = out_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("body.bin");
        let seq = HAR_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = out_path.with_file_name(format!("{fname}.{}.{seq}.tmp", std::process::id()));
        std::fs::write(&tmp, &bytes).map_err(|e| format!("Failed to write body file: {e}"))?;
        crate::atomic_rename_with_retry(&tmp, &out_path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("Failed to finalize body file: {e}")
        })?;
        Ok::<_, String>(bytes.len())
    })
    .await
    .map_err(|e| format!("Body export task failed: {e}"))?
}

/// 检测目标在线设备上当前本机 CA 证书的安装状态与 root 能力。
#[tauri::command]
pub async fn proxy_check_device_ca(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    adb: tauri::State<'_, Arc<AdbService>>,
    serial: String,
) -> Result<ProxyDeviceCaStatus, String> {
    let ca = proxy_state.get_or_init_ca(false).await?;
    let adb_bin = adb
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    android::check_device_ca_status(&adb_bin, &serial, &ca.subject_hash_old).await
}

/// 一键向目标设备安装 CA 证书（`mode`: `"user"` 推送并唤起安装器，`"system"` 临时 `tmpfs` overlay 注入）。
#[tauri::command]
pub async fn proxy_install_device_ca(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    adb: tauri::State<'_, Arc<AdbService>>,
    serial: String,
    mode: String,
) -> Result<String, String> {
    let ca = proxy_state.get_or_init_ca(false).await?;
    let adb_bin = adb
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    if mode == "system" {
        android::install_system_ca_on_device(&adb_bin, &serial, &ca.cert_path, &ca.subject_hash_old)
            .await
    } else {
        android::install_user_ca_on_device(&adb_bin, &serial, &ca.cert_path).await
    }
}

/// 将本机 Root CA 公钥证书（PEM）导出到用户选择的 `.crt` / `.pem` 文件（仅公钥，不含私钥）。
#[tauri::command]
pub async fn proxy_export_ca(
    app: tauri::AppHandle,
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    dest_path: String,
) -> Result<(), String> {
    let clean = crate::adb::strip_windows_verbatim_prefix_str(dest_path.trim()).to_string();
    if clean.is_empty() || clean.starts_with('-') {
        return Err("Invalid certificate export path".to_string());
    }
    let path = PathBuf::from(&clean);
    let allowed = path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("crt") || ext.eq_ignore_ascii_case("pem"));
    if !allowed {
        return Err("Only .crt or .pem certificate files are allowed".to_string());
    }
    let blocked_dirs = super::io::collect_app_blocked_dirs(&app);
    let ca = proxy_state.get_or_init_ca(false).await?;
    let pem = ca.cert_pem.clone();
    tokio::task::spawn_blocking(move || {
        super::io::validate_user_file_path_not_in_blocked_dirs(&path, &blocked_dirs)?;
        std::fs::write(&path, pem).map_err(|e| format!("Failed to write certificate: {e}"))
    })
    .await
    .map_err(|e| format!("Export CA task failed: {e}"))?
}

/// 重新生成本机 Root CA 证书（若代理正在运行会先停止代理并还原设备代理配置）。
#[tauri::command]
pub async fn proxy_reset_ca(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    adb: tauri::State<'_, Arc<AdbService>>,
) -> Result<ProxyStatusSnapshot, String> {
    let _lifecycle = proxy_state.lifecycle_lock.lock().await;
    cleanup_proxy_locked(&proxy_state, &adb).await;
    let _ = proxy_state.get_or_init_ca(true).await?;
    proxy_state.snapshot().await
}

/// 检查目标应用是否配置了 `debuggable` / `networkSecurityConfig` 以判断其是否信任用户 CA。
#[tauri::command]
pub async fn proxy_check_app_trust(
    adb: tauri::State<'_, Arc<AdbService>>,
    serial: String,
    package_name: String,
) -> Result<ProxyAppTrustCheck, String> {
    let adb_bin = adb
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    android::check_app_trust_config(&adb_bin, &serial, &package_name).await
}

/// 热更新运行中的主动调试配置（Map Local/Remote、断点规则与弱网限速）；关闭断点总开关时自动放行全部挂起请求。
#[tauri::command]
pub async fn proxy_update_debug_config(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    debug_config: ProxyDebugConfig,
) -> Result<ProxyStatusSnapshot, String> {
    let _lifecycle = proxy_state.lifecycle_lock.lock().await;
    let should_release = !debug_config.breakpoints_enabled;
    {
        let mut rt = proxy_state.runtime.lock().await;
        rt.debug_config = debug_config.clone();
        if let Some(ref ctx) = rt.ctx
            && let Ok(mut g) = ctx.debug_config.write()
        {
            *g = debug_config;
        }
    }
    if should_release {
        proxy_state.breakpoints.release_all().await;
    }
    proxy_state.snapshot().await
}

/// 获取当前挂起等待人工处理的全部断点列表。
#[tauri::command]
pub async fn proxy_list_breakpoints(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
) -> Result<Vec<ProxyBreakpointHit>, String> {
    Ok(proxy_state.breakpoints.list().await)
}

/// 提交对某条挂起断点的处理决策（继续/放行/中止）。
#[tauri::command]
pub async fn proxy_resolve_breakpoint(
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    breakpoint_id: String,
    resolution: ProxyBreakpointResolution,
) -> Result<(), String> {
    let _ = proxy_state
        .breakpoints
        .resolve(&breakpoint_id, resolution)
        .await;
    Ok(())
}

/// 主动重放或手工发送一次 HTTP/HTTPS 请求（即使代理未启动也可复用当前上游配置直接发送）。
#[tauri::command]
pub async fn proxy_replay_request(
    app: AppHandle,
    proxy_state: tauri::State<'_, Arc<ProxyInspectorState>>,
    request: ProxyReplayRequest,
) -> Result<u64, String> {
    let (existing_ctx, upstream_cfg) = {
        let rt = proxy_state.runtime.lock().await;
        (rt.ctx.clone(), rt.upstream.clone())
    };
    let is_running = existing_ctx.is_some();
    let ctx = if let Some(c) = existing_ctx {
        c
    } else {
        let ca = proxy_state.get_or_init_ca(false).await?;
        let upstream_tls = get_shared_upstream_tls_config().await?;
        let c = create_shared_ctx(
            ca,
            proxy_state.blocked_dirs.clone(),
            upstream_tls,
            Arc::clone(&proxy_state.store),
            Arc::clone(&proxy_state.notify),
            ProxySslPolicy::default(),
            upstream_cfg.clone(),
            ProxyDebugConfig::default(),
            Arc::clone(&proxy_state.breakpoints),
            None,
        );
        if upstream_cfg.mode == "system" {
            let sys_px = super::adb_tools::detect_raw_host_proxy().await;
            if let Ok(mut g) = c.resolved_sys_proxy.write() {
                *g = sys_px;
            }
        }
        c
    };

    let flow_id = execute_replay_request(ctx, request).await?;
    if !is_running {
        let (flow_count, total_bytes, latest_id) = proxy_state.store.lock().await.stats();
        let pending_breakpoints = proxy_state.breakpoints.count().await;
        let _ = app.emit(
            "proxy-flow-updated",
            ProxyFlowUpdateEvent {
                flow_count,
                total_bytes,
                latest_id,
                pending_breakpoints,
            },
        );
    }
    Ok(flow_id)
}

/// 唤起主窗口并派发按抓包时间段（前后各扩展 2 秒）筛选 Logcat 的跨窗口事件。
#[tauri::command]
pub async fn proxy_jump_to_logcat(
    app: AppHandle,
    serial: String,
    started_at_ms: i64,
    duration_ms: u64,
    host: String,
) -> Result<(), String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    let from_ms = started_at_ms.saturating_sub(2_000);
    let dur_i64 = i64::try_from(duration_ms).unwrap_or(i64::MAX);
    let to_ms = started_at_ms.saturating_add(dur_i64).saturating_add(2_000);
    let from_dt = DateTime::<Utc>::from_timestamp_millis(from_ms)
        .unwrap_or_else(Utc::now)
        .with_timezone(&chrono::Local);
    let to_dt = DateTime::<Utc>::from_timestamp_millis(to_ms)
        .unwrap_or_else(Utc::now)
        .with_timezone(&chrono::Local);
    let payload = ProxyJumpLogcatEvent {
        serial,
        from_time: from_dt.format("%H:%M:%S").to_string(),
        to_time: to_dt.format("%H:%M:%S").to_string(),
        host,
    };

    crate::tray::show_main_window_and_focus(&app);
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.emit("proxy-jump-logcat", payload);
    }
    Ok(())
}
