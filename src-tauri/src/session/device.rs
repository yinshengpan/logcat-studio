//! 设备连接与流控制 Tauri 命令模块。
//!
//! 暴露 ADB 路径管理、设备列表查询、无线 ADB 配对/连接、日志流启停与清理、
//! 包名别名配置、缓冲区容量设置及已安装应用包名查询等前端调用接口。

use super::*;

/// 返回给前端的 ADB 生效状态（路径 + 精确来源分类 + 是否实际重启了活跃实时流）。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbStatusPayload {
    pub path: Option<String>,
    pub source: Option<AdbSource>,
    pub streams_restarted: bool,
}

/// 从 `live:<serial>:<b1,b2,...>` 格式的实时流键解析出设备序列号与缓冲区列表。
///
/// 使用 `rsplit_once(':')` 分隔缓冲区后缀，以正确兼容含冒号的无线 ADB 序列号（如 `192.168.1.5:5555`）。
pub(super) fn parse_live_stream_key(stream_key: &str) -> Option<(String, Vec<String>)> {
    let rest = stream_key.strip_prefix("live:")?;
    let (serial, buf_str) = rest.rsplit_once(':')?;
    if serial.is_empty() {
        return None;
    }
    let buffers: Vec<String> = buf_str
        .split(',')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect();
    Some((serial.to_string(), buffers))
}

/// 设置或清除用户自定义的 ADB 路径（传入空或纯空白字符串时恢复自动探测），并返回最终生效路径。
///
/// 若最终解析出的 ADB 路径发生变化，会清空设备属性缓存、停止所有活跃的实时日志流并重置关联窗格游标；
/// 当新路径有效时自动重新拉起这些实时日志流以完成热切换。
#[tauri::command]
pub async fn set_adb_path(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    path: Option<String>,
) -> Result<AdbStatusPayload, String> {
    let _path_guard = state.adb.adb_path_lock.lock().await;
    let old_resolved = state.get_adb_path().await;
    {
        let mut guard = state.adb.custom_adb_path.write().await;
        *guard = path.filter(|s| !s.trim().is_empty());
    }
    state.invalidate_adb_cache().await;
    // 无条件清空 shell -T 与剪贴板 DEX 部署缓存，兼容同路径原地升级 adb 可执行文件
    state.adb.shell_t_cache.lock().await.clear();
    state.adb.clip_bridge_deployed.lock().await.clear();
    let new_info = state.get_adb_info().await;
    let new_resolved = new_info.as_ref().map(|r| r.path.clone());

    let mut streams_restarted = false;
    if old_resolved != new_resolved {
        state.adb.prop_cache.lock().await.clear();

        let mut to_stop = Vec::new();
        let mut live_specs: Vec<(String, String, Vec<String>)> = Vec::new();
        let mut affected_keys = HashSet::new();
        {
            let mut streams = state.log_streams.streams.lock().await;
            let live_keys: Vec<String> = streams
                .keys()
                .filter(|k| {
                    !k.starts_with("offline://")
                        && !k.starts_with("live:ios://")
                        && k.starts_with("live:")
                })
                .cloned()
                .collect();
            for key in live_keys {
                if let Some(store) = streams.remove(&key) {
                    to_stop.push(store);
                }
                affected_keys.insert(key.clone());
                if let Some((serial, buffers)) = parse_live_stream_key(&key) {
                    live_specs.push((key, serial, buffers));
                }
            }
        }
        streams_restarted = !affected_keys.is_empty();

        // 在释放 streams 锁后再触发取消并等待旧句柄退出，避免旧 reader/tracker 发射过期事件
        stream::stop_stream_stores(to_stop).await;

        if !affected_keys.is_empty() {
            let pane_caches = state.snapshot_all_pane_caches().await;
            for (_, cache_arc) in pane_caches {
                let mut cache = cache_arc.lock().await;
                if affected_keys.contains(&cache.stream_key) {
                    cache.min_entry_id = 0;
                    cache.max_entry_id = None;
                    cache.paused_snapshot = None;
                    cache.matched_ids.clear();
                    cache.display_slots.clear();
                    cache.last_scanned_id = 0;
                    cache.stats = None;
                    cache.pending_full_invalidate = true;
                }
            }
        }

        if new_resolved.is_some() {
            for (_key, serial, buffers) in live_specs {
                let _ = ensure_stream_started(&app, &state, &serial, buffers).await;
            }
        }
    }

    Ok(match new_info {
        Some(info) => AdbStatusPayload {
            path: Some(info.path.to_string_lossy().to_string()),
            source: Some(info.source),
            streams_restarted,
        },
        None => AdbStatusPayload {
            path: None,
            source: None,
            streams_restarted,
        },
    })
}

/// 清理已断开设备的各类进程内缓存（仅在 `adb devices` 成功返回在线快照时调用，分别独立加锁避免嵌套持锁）。
pub(super) async fn prune_disconnected_device_caches(state: &AppState, live: &[DeviceInfo]) {
    let active_serials: HashSet<String> = live.iter().map(|d| d.serial.clone()).collect();
    state
        .adb
        .shell_t_cache
        .lock()
        .await
        .retain(|(_, s), _| active_serials.contains(s));
    state
        .adb
        .clip_bridge_deployed
        .lock()
        .await
        .retain(|(_, s)| active_serials.contains(s));
    state
        .adb
        .pkg_apk_cache
        .lock()
        .await
        .retain(|(s, _), _| active_serials.contains(s));
    state
        .adb
        .app_label_cache
        .lock()
        .await
        .retain(|(s, _, _), _| active_serials.contains(s));
}

/// 获取当前全部可用设备列表（合并在线 Android / iOS 设备与已导入的离线日志会话设备）。
#[tauri::command]
pub async fn list_connected_devices(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<DeviceInfo>, String> {
    // 主动枚举（冷启动或用户点击重试）时仅在允许启用 iOS 的环境下清除退避窗口
    if state.ios.is_effective_enabled() {
        state.ios.clear_unavailable_backoff();
    }
    let (android_res, ios_res) = driver::discover_live_devices(&state).await;
    let mut devs = match android_res {
        Some(Ok(live)) => {
            prune_disconnected_device_caches(&state, &live).await;
            live
        }
        // 瞬态超时/失败或无 ADB 时保留既有能力缓存，避免误清空
        Some(Err(_)) | None => Vec::new(),
    };
    if let crate::ios::IosListResult::Ok(ios_devs) = ios_res {
        devs.extend(ios_devs);
    }
    let offline = state.log_streams.offline_devices.lock().await.clone();
    devs.extend(offline);
    if devs.is_empty() {
        // 若主动拉取暂时为空，要求 watcher 下一轮强制重发快照，避免错过首帧推送后必须拔插才恢复
        state
            .log_streams
            .device_watcher_resync
            .store(true, std::sync::atomic::Ordering::Release);
    }
    Ok(devs)
}

/// 返回当前宿主机操作系统与平台能力快照（供前端统一自适应渲染，免去硬编码推断）。
#[tauri::command]
pub fn get_host_capabilities() -> crate::models::HostCapabilities {
    crate::host::collect_host_capabilities()
}

/// 探测本机 iOS 连接服务（`usbmuxd` / AMDS）可用性（受平台管理员权限门控约束；服务恢复时立即解除退避）。
#[tauri::command]
pub async fn get_ios_backend_status(
    state: tauri::State<'_, AppState>,
) -> Result<crate::models::IosBackendStatus, String> {
    if !crate::ios::is_ios_platform_allowed() {
        return Ok(crate::models::IosBackendStatus {
            available: false,
            detail: None,
            supported: false,
            restricted_reason: Some("windows_admin_required".to_string()),
        });
    }
    if !state.ios.is_enabled() {
        return Ok(crate::models::IosBackendStatus {
            available: false,
            detail: Some("iOS device support is disabled in Settings".to_string()),
            supported: true,
            restricted_reason: None,
        });
    }
    let status = crate::ios::check_ios_backend_status().await;
    if status.available {
        state.ios.clear_unavailable_backoff();
    }
    Ok(status)
}

/// 主动向未信任的 iOS 设备发起「信任此电脑」配对请求（受平台权限与启用开关门控约束）。
#[tauri::command]
pub async fn pair_ios_device(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<(), String> {
    state.ios.ensure_allowed()?;
    let udid = crate::ios::strip_ios_udid(&serial)
        .ok_or_else(|| format!("Invalid iOS device serial: {serial}"))?;
    crate::ios::pair_ios_device(&state.ios, udid).await
}

/// 更新本机自定义的 iOS Developer Disk Image (DDI) 搜索目录（传空或空白恢复自动探测）。
#[tauri::command]
pub fn set_ios_ddi_dir(
    state: tauri::State<'_, AppState>,
    path: Option<String>,
) -> Result<(), String> {
    if !crate::ios::is_ios_platform_allowed() {
        return Err("ERR_CODE:IOS_WINDOWS_ADMIN_REQUIRED".to_string());
    }
    if let Some(p) = path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let path_obj = std::path::Path::new(p);
        let has_parent_dir = path_obj
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir));
        if p.starts_with('-')
            || !path_obj.is_absolute()
            || has_parent_dir
            || path_obj.parent().is_none()
        {
            return Err("Invalid iOS DDI directory path".to_string());
        }
    }
    state.ios.set_custom_ddi_dir(path);
    Ok(())
}

/// 启用或停用 iOS 设备支持（无平台权限时不可开启；停用时立即停止活跃 iOS 流、重置窗格缓存并跳过后台探测）。
#[tauri::command]
pub async fn set_ios_enabled(
    state: tauri::State<'_, AppState>,
    enabled: bool,
) -> Result<(), String> {
    let effective = crate::ios::is_ios_platform_allowed() && enabled;
    state.ios.set_enabled(effective);
    if !effective {
        let (to_stop, affected_keys) = {
            let mut streams = state.log_streams.streams.lock().await;
            let ios_keys: Vec<String> = streams
                .keys()
                .filter(|k| k.starts_with("live:ios://"))
                .cloned()
                .collect();
            let mut removed = Vec::with_capacity(ios_keys.len());
            let mut keys = HashSet::with_capacity(ios_keys.len());
            for key in ios_keys {
                if let Some(store) = streams.remove(&key) {
                    removed.push(store);
                }
                keys.insert(key);
            }
            (removed, keys)
        };
        stream::stop_stream_stores(to_stop).await;
        if !affected_keys.is_empty() {
            let pane_caches = state.snapshot_all_pane_caches().await;
            for (_, cache_arc) in pane_caches {
                let mut cache = cache_arc.lock().await;
                if affected_keys.contains(&cache.stream_key) {
                    cache.stream_key.clear();
                    cache.min_entry_id = 0;
                    cache.max_entry_id = None;
                    cache.paused_snapshot = None;
                    cache.matched_ids.clear();
                    cache.display_slots.clear();
                    cache.last_scanned_id = 0;
                    cache.stats = None;
                    cache.pending_full_invalidate = true;
                }
            }
        }
    }
    state
        .log_streams
        .device_watcher_resync
        .store(true, std::sync::atomic::Ordering::Release);
    Ok(())
}

/// 通过无线调试连接指定 `ip:port` 的设备，返回 `adb connect` 的原始输出。
#[tauri::command]
pub async fn wifi_adb_connect(
    state: tauri::State<'_, AppState>,
    address: String,
) -> Result<String, String> {
    let addr = address.trim();
    if !is_valid_wifi_addr(addr) {
        return Err(format!("Invalid Wi-Fi ADB address: {addr}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    run_adb_capture(&adb, &["connect", addr]).await
}

/// 使用配对码配对 Android 11+ 无线调试设备，返回 `adb pair` 的原始输出。
#[tauri::command]
pub async fn wifi_adb_pair(
    state: tauri::State<'_, AppState>,
    address: String,
    code: String,
) -> Result<String, String> {
    let addr = address.trim();
    let trimmed_code = code.trim();
    if !is_valid_wifi_addr(addr) {
        return Err(format!("Invalid Wi-Fi ADB pairing address: {addr}"));
    }
    if trimmed_code.is_empty()
        || trimmed_code.len() > 16
        || !trimmed_code.chars().all(|c| c.is_ascii_digit())
    {
        return Err("Invalid pairing code (digits expected)".to_string());
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    run_adb_capture(&adb, &["pair", addr, trimmed_code]).await
}

/// 启动（或复用已运行的）设备实时日志流，返回规范化后的 `stream_key`。
#[tauri::command]
pub async fn start_device_stream(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    serial: String,
    buffers: Vec<String>,
) -> Result<String, String> {
    ensure_stream_started(&app, &state, &serial, buffers).await
}

/// 重启指定设备与缓冲区组合的实时日志流。
///
/// 会先终止旧流的后台任务、重置对应面板缓存游标，再重新建立连接。
#[tauri::command]
pub async fn restart_device_stream(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    serial: String,
    buffers: Vec<String>,
) -> Result<String, String> {
    let (drv, _id) = driver::PlatformDriver::resolve(&state, &serial)?;
    let is_ios = matches!(drv, driver::PlatformDriver::Ios(_));
    let norm = if is_ios {
        Vec::new()
    } else {
        normalize_and_validate_buffers(buffers)?
    };
    let stream_key = if is_ios {
        crate::ios::ios_stream_key(&serial)
    } else {
        format!("live:{}:{}", serial, norm.join(","))
    };

    let old = state.log_streams.streams.lock().await.remove(&stream_key);
    if let Some(old) = old {
        stream::stop_stream_stores(vec![old]).await;
    }
    {
        let pane_caches = state.snapshot_all_pane_caches().await;
        for (_, cache_arc) in pane_caches {
            let mut cache = cache_arc.lock().await;
            if cache.stream_key == stream_key {
                cache.min_entry_id = 0;
                cache.max_entry_id = None;
                cache.paused_snapshot = None;
                cache.matched_ids.clear();
                cache.display_slots.clear();
                cache.last_scanned_id = 0;
                cache.stats = None;
                cache.pending_full_invalidate = true;
            }
        }
    }
    ensure_stream_started(&app, &state, &serial, norm).await
}

/// 清空日志显示或同时清理设备端环形缓冲区。
///
/// 清屏后按模式重置窗格缓存：
/// - `reset_all_stream_panes == true`（在线硬清屏）：重置所有绑定同一 `stream_key` 的窗格缓存（含暂停快照）；
/// - `reset_all_stream_panes == false`（软清屏或离线流局部清屏）：仅重置指定 `pane_id` 的缓存。
pub(super) async fn reset_caches_after_clear(
    state: &AppState,
    pane_id: Option<&str>,
    stream_key: &str,
    next_id: u64,
    reset_all_stream_panes: bool,
) {
    let reset_one = |cache: &mut PaneCache| {
        cache.min_entry_id = next_id;
        cache.max_entry_id = None;
        cache.paused_snapshot = None;
        cache.matched_ids.clear();
        cache.display_slots.clear();
        cache.stats = None;
        // 将增量扫描游标对齐到清屏水位前一条，避免下次增量过滤重复扫描旧日志。
        cache.last_scanned_id = next_id.saturating_sub(1);
        cache.pending_full_invalidate = true;
    };

    if reset_all_stream_panes {
        let caches = state.snapshot_all_pane_caches().await;
        for (_, cache_arc) in caches {
            let mut cache = cache_arc.lock().await;
            if cache.stream_key == stream_key {
                reset_one(&mut cache);
            }
        }
    } else if let Some(pid) = pane_id
        && let Some(cache_arc) = state.get_pane_cache(pid).await
    {
        let mut cache = cache_arc.lock().await;
        if cache.stream_key == stream_key {
            reset_one(&mut cache);
        }
    }
}

/// 清空指定日志流的内存缓冲（可选联动 `adb logcat -b <buffers> -c` 硬件清屏），或仅推进单窗格软清屏游标。
///
/// # 参数
/// - `pane_id`: 可选面板 ID；传入时将该面板的起始可见游标 `min_entry_id` 推进到当前 `next_id`
/// - `stream_key`: 目标流标识
/// - `clear_device`: 为 `true` 时同时清空内存 [`StreamStore`] 并在非离线设备上执行 `adb logcat -c`；
///   为 `false` 时仅推进面板起始游标，实现不影响其他分屏面板的局部清屏
///
/// # 返回值
/// 返回清屏时的流 `next_id` 水位线（若流不存在则返回 `0`）。
///
/// # 锁顺序
/// 先查询并释放 `streams` 锁，短读 `(serial, is_offline)` 后放锁执行 `adb logcat -c` 并等待管道排空，
/// 再加锁清空 [`StreamStore`] 并释放，最后重置相关 `pane_caches` 并广播 `stream-updated`。
#[tauri::command]
pub async fn clear_stream_buffer(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    pane_id: Option<String>,
    stream_key: String,
    clear_device: bool,
) -> Result<u64, String> {
    let store_opt = state
        .log_streams
        .streams
        .lock()
        .await
        .get(&stream_key)
        .cloned();
    let Some(store_arc) = store_opt else {
        return Ok(0);
    };
    let (serial, is_offline) = {
        let guard = store_arc.lock().await;
        (guard.serial.clone(), guard.is_offline)
    };
    // 仅针对非离线且非 iOS 的实时流执行 ADB 硬件清屏与跨分屏广播，避免误清离线文件或向 iOS 调用 adb
    let is_hard_live_clear = clear_device
        && !is_offline
        && !serial.starts_with("offline://")
        && !crate::ios::is_ios_serial(&serial);
    if is_hard_live_clear && let Some(adb) = state.get_adb_path().await {
        // 显式携带该流订阅的全部 `-b <buffer>`（如 radio / events），避免仅清默认缓冲遗漏扩展缓冲
        let buffers = parse_live_stream_key(&stream_key)
            .map(|(_, b)| b)
            .unwrap_or_default();
        let mut clear_args: Vec<&str> = Vec::with_capacity(4 + buffers.len() * 2);
        clear_args.extend_from_slice(&["-s", &serial, "logcat"]);
        for b in &buffers {
            clear_args.push("-b");
            clear_args.push(b.as_str());
        }
        clear_args.push("-c");
        let _ = run_adb_capture(&adb, &clear_args).await;
        // 短暂让步，待 `spawn_logcat_reader` 管道与 BufReader 中在途旧日志落库后再一次性清内存
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    let next_id = {
        let mut guard = store_arc.lock().await;
        if is_hard_live_clear && !guard.is_offline {
            guard.clear();
        }
        guard.next_id
    };
    reset_caches_after_clear(
        &state,
        pane_id.as_deref(),
        &stream_key,
        next_id,
        is_hard_live_clear,
    )
    .await;
    if is_hard_live_clear {
        // 回读最新缓冲状态再广播 `stream-updated`，避免并发 `commit_batch` 已写入新日志时被陈旧的 `0` 覆盖
        let (total_buffered, buffer_bytes, latest_entry_id, first_entry_id) = {
            let guard = store_arc.lock().await;
            (
                guard.entries.len(),
                guard.total_bytes,
                guard.next_id.saturating_sub(1),
                guard.entries.front().map(|e| e.id).unwrap_or(0),
            )
        };
        let _ = app.emit(
            "stream-updated",
            StreamUpdateEvent {
                stream_key: stream_key.clone(),
                total_buffered,
                buffer_bytes,
                latest_entry_id,
                first_entry_id,
            },
        );
    }
    Ok(next_id)
}

/// 更新包名别名映射（如 `mine`），并原子递增版本号使依赖别名的面板查询缓存失效。
#[tauri::command]
pub async fn set_package_aliases(
    state: tauri::State<'_, AppState>,
    aliases: PackageAliasMap,
) -> Result<(), String> {
    let mut guard = state.log_streams.aliases_state.write().await;
    guard.0 = Arc::new(aliases);
    guard.1 = guard.1.wrapping_add(1);
    Ok(())
}

/// 应用新的内存缓冲上限到单个 [`StreamStore`]；离线流保留既有上限避免永久截断导入文件，
/// 在线流若发生头部淘汰则返回待发射的 `stream-updated` 事件载荷。
fn apply_max_buffer_to_store(
    stream_key: &str,
    guard: &mut StreamStore,
    bytes: usize,
) -> Option<StreamUpdateEvent> {
    if guard.is_offline {
        guard.max_bytes = guard.max_bytes.max(bytes);
        return None;
    }
    guard.max_bytes = bytes;
    let mut evicted = false;
    while guard.total_bytes > guard.max_bytes && guard.entries.len() > 1 {
        if let Some(popped) = guard.entries.pop_front() {
            guard.total_bytes = guard.total_bytes.saturating_sub(popped.approx_bytes());
            evicted = true;
        }
    }
    if evicted {
        Some(StreamUpdateEvent {
            stream_key: stream_key.to_string(),
            total_buffered: guard.entries.len(),
            buffer_bytes: guard.total_bytes,
            latest_entry_id: guard.next_id.saturating_sub(1),
            first_entry_id: guard.entries.front().map(|e| e.id).unwrap_or(0),
        })
    } else {
        None
    }
}

/// 更新单设备环形缓冲区上限（MB）：离线流保持既有上限不被截断，实时流缩容时通知前端刷新视图。
///
/// # 锁顺序
/// 先短持 `streams` 锁克隆流句柄并立即释放，再逐个锁定 [`StreamStore`]，避免单路大扫描阻塞全局流映射。
#[tauri::command]
pub async fn set_max_buffer_mb(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    mb: usize,
) -> Result<(), String> {
    let bytes = mb.clamp(1, 256) * 1024 * 1024;
    *state.log_streams.max_buffer_bytes.write().await = bytes;
    let snapshot: Vec<(String, Arc<Mutex<StreamStore>>)> = {
        let streams = state.log_streams.streams.lock().await;
        streams
            .iter()
            .map(|(k, s)| (k.clone(), s.clone()))
            .collect()
    };
    let mut updates = Vec::new();
    for (stream_key, store_arc) in snapshot {
        let mut guard = store_arc.lock().await;
        if let Some(ev) = apply_max_buffer_to_store(&stream_key, &mut guard, bytes) {
            updates.push(ev);
        }
    }
    for ev in updates {
        let _ = app.emit("stream-updated", ev);
    }
    Ok(())
}

/// 查询在线设备上已安装的第三方与系统应用包名列表；离线虚拟设备直接返回空列表。
#[tauri::command]
pub async fn get_installed_packages(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<Vec<String>, String> {
    if serial.starts_with("offline://") {
        return Ok(Vec::new());
    }
    use driver::DevicePlatformDriver;
    let (drv, id) = driver::PlatformDriver::resolve(&state, &serial)?;
    match drv {
        driver::PlatformDriver::Android(d) => d.get_installed_packages(&state, &id).await,
        driver::PlatformDriver::Ios(d) => d.get_installed_packages(&state, &id).await,
    }
}

/// 查询指定在线设备当前处于前台焦点的应用包名。
#[tauri::command]
pub async fn get_foreground_package(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<String, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    adb_get_foreground_package(&adb, &serial).await
}

/// 通过 `adb mdns services` 自动发现局域网内开启无线调试的 Android 11+ 设备。
#[tauri::command]
pub async fn list_mdns_devices(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<MdnsService>, String> {
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let out = run_adb_capture(&adb, &["mdns", "services"]).await?;
    Ok(parse_mdns_services(&out))
}

/// 将已连接的 USB 设备一键切换到 Wi-Fi ADB（端口 5555）：探测局域网 IP -> `adb tcpip 5555` -> `adb connect <ip>:5555`。
#[tauri::command]
pub async fn switch_usb_to_wifi(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<String, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let wlan_out = run_adb_capture(
        &adb,
        &[
            "-s", &serial, "shell", "ip", "-f", "inet", "addr", "show", "wlan0",
        ],
    )
    .await
    .unwrap_or_default();
    let ip = match parse_wlan_ip(&wlan_out) {
        Some(v) => v,
        None => {
            let route_out = run_adb_capture(&adb, &["-s", &serial, "shell", "ip", "route"])
                .await
                .map_err(|e| format!("Failed to read device IP: {e}"))?;
            parse_wlan_ip(&route_out).ok_or_else(|| {
                "Device Wi-Fi IPv4 address not found (check Wi-Fi connection)".to_string()
            })?
        }
    };
    run_adb_capture(&adb, &["-s", &serial, "tcpip", "5555"]).await?;
    tokio::time::sleep(Duration::from_millis(800)).await;
    let addr = format!("{ip}:5555");
    let res = run_adb_capture(&adb, &["connect", &addr]).await?;
    Ok(res.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_live_stream_key_handles_usb_and_wifi_serials() {
        assert_eq!(
            parse_live_stream_key("live:emulator-5554:crash,main,system"),
            Some((
                "emulator-5554".to_string(),
                vec![
                    "crash".to_string(),
                    "main".to_string(),
                    "system".to_string()
                ]
            ))
        );
        assert_eq!(
            parse_live_stream_key("live:192.168.1.50:5555:main,system"),
            Some((
                "192.168.1.50:5555".to_string(),
                vec!["main".to_string(), "system".to_string()]
            ))
        );
        assert_eq!(
            parse_live_stream_key("live:[fe80::1]:5555:main"),
            Some(("[fe80::1]:5555".to_string(), vec!["main".to_string()]))
        );
        assert_eq!(parse_live_stream_key("offline://1"), None);
        assert_eq!(parse_live_stream_key("live::main"), None);
    }

    #[test]
    fn apply_max_buffer_preserves_offline_and_evicts_live() {
        let make_entry = |id: u64, msg_len: usize| LogEntry {
            id,
            entry_type: EntryType::Log,
            timestamp_sec: 100,
            timestamp_nanos: 0,
            pid: 1,
            tid: 1,
            uid: None,
            level: LogLevel::Info,
            tag: "T".to_string(),
            package_name: "com.demo".to_string(),
            process_name: "com.demo".to_string(),
            message: "x".repeat(msg_len),
            is_crash: false,
            is_stacktrace: false,
            line_count: 1,
            buffer: String::new(),
        };

        // 离线流：超过 64 MiB 的上限绝不被下调截断，且不发射淘汰事件
        let mut offline = StreamStore::new("offline://1".to_string(), true, 100 * 1024 * 1024);
        offline.push_entry(make_entry(0, 2048));
        offline.push_entry(make_entry(0, 2048));
        let ev_off = apply_max_buffer_to_store("offline://1", &mut offline, 1024);
        assert!(ev_off.is_none());
        assert_eq!(offline.max_bytes, 100 * 1024 * 1024);
        assert_eq!(offline.entries.len(), 2);

        // 在线流：缩容至低于总字节时从头部淘汰（保留至少 1 条）并返回更新事件
        let mut live = StreamStore::new("s1".to_string(), false, 100_000);
        live.push_entry(make_entry(0, 2048));
        live.push_entry(make_entry(0, 2048));
        live.push_entry(make_entry(0, 2048));
        let ev_live = apply_max_buffer_to_store("live:s1:main", &mut live, 2500).unwrap();
        assert_eq!(ev_live.stream_key, "live:s1:main");
        assert_eq!(ev_live.total_buffered, 1);
        assert_eq!(ev_live.first_entry_id, 3);
        assert_eq!(live.entries.len(), 1);
    }
}
