//! 日志会话的文件导入导出与设备列表聚合模块。
//!
//! 负责将当前窗格过滤后的日志导出为纯文本或带元数据的 `.logcat` JSON 文件，
//! 以及导入离线日志文件并注册为虚拟离线设备流。

use super::*;
use std::path::Path;

/// 将指定窗格当前匹配到的日志条目导出到磁盘文件。
///
/// - `pane_id`: 目标窗格 ID，用于读取已缓存的 `matched_ids` 与查询表达式。
/// - `stream_key`: 日志流标识（设备序列号或 `offline://` 虚拟标识）。
/// - `file_path`: 导出目标文件路径。
/// - `format`: 导出格式，`"txt"` 导出纯文本，其余值导出 `.logcat` JSON。
/// - `device`: 可选设备信息，仅在 JSON 导出时写入文件元数据。
///
/// 返回成功导出的日志条数；若流未激活或窗格缓存尚未就绪则返回错误。
#[tauri::command]
pub async fn export_pane_logs(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    pane_id: String,
    stream_key: String,
    file_path: String,
    format: String,
    device: Option<DeviceInfo>,
) -> Result<usize, String> {
    let store_opt = state
        .log_streams
        .streams
        .lock()
        .await
        .get(&stream_key)
        .cloned();
    let Some(store_arc) = store_opt else {
        return Err("Stream not active".to_string());
    };
    // 先从窗格独立缓存拷贝 ID 列表、查询字符串与可选暂停快照后立即释放锁，避免与 stream 锁形成嵌套锁定
    let (ids, query_str, snapshot) = {
        let Some(cache_arc) = state.get_pane_cache(&pane_id).await else {
            return Err("Pane cache not ready".to_string());
        };
        let c = cache_arc.lock().await;
        if c.stream_key != stream_key {
            return Err("Pane stream mismatch".to_string());
        }
        (
            c.matched_ids.iter().copied().collect::<Vec<u64>>(),
            c.query_str.clone(),
            c.paused_snapshot.clone(),
        )
    };
    let project_ids = {
        let aliases = state.log_streams.aliases_state.read().await;
        // 读取 `mine` 别名绑定的项目包名列表，写入离线文件的元数据中以便后续还原过滤上下文
        aliases.0.get("mine").cloned().unwrap_or_default()
    };

    // 持锁期间仅收集零拷贝 `Arc<LogEntry>` 引用并立即放锁，避免大缓冲导出时阻塞日志写入
    let entries: Vec<Arc<LogEntry>> = if let Some(snap) = snapshot {
        ids.iter()
            .filter_map(|id| snap.get_arc_by_id(*id))
            .collect()
    } else {
        let store = store_arc.lock().await;
        ids.iter()
            .filter_map(|id| store.get_arc_by_id(*id))
            .collect()
    };
    let clean_path = crate::adb::strip_windows_verbatim_prefix_str(file_path.trim());
    if clean_path.is_empty() || clean_path.starts_with('-') {
        return Err("Invalid export file path".to_string());
    }
    let path = PathBuf::from(clean_path);
    let ext_ok = path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "logcat" | "json" | "txt" | "log"
            )
        });
    if !ext_ok {
        return Err("Only .logcat, .json, .txt, or .log export paths are allowed".to_string());
    }
    let blocked_dirs = collect_app_blocked_dirs(&app);

    tokio::task::spawn_blocking(move || {
        validate_user_file_path_not_in_blocked_dirs(&path, &blocked_dirs)?;
        let refs: Vec<&LogEntry> = entries.iter().map(Arc::as_ref).collect();
        if format == "txt" {
            export_plain_text(&path, &refs)
        } else {
            export_logcat_json(&path, device.as_ref(), &query_str, project_ids, &refs)
        }
    })
    .await
    .map_err(|e| format!("Export task failed: {e}"))?
}

/// 从本地 `.logcat`（JSON）文件导入离线日志，并创建一个虚拟离线设备流。
///
/// 导入后会自增 `offline_counter` 生成唯一的 `offline://{id}` 序列号，
/// 并将新设备信息通过 `devices-changed` 事件推送给前端。
///
/// 返回 `(虚拟设备信息, stream_key, 文件元数据中保存的过滤条件提示)`。
#[tauri::command]
pub async fn import_logcat_file(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    file_path: String,
) -> Result<(DeviceInfo, String, Option<String>), String> {
    let clean_path = file_path.trim();
    if clean_path.is_empty() || clean_path.starts_with('-') {
        return Err("Invalid import file path".to_string());
    }
    let path = PathBuf::from(clean_path);
    let path_for_read = path.clone();
    let (meta, entries) = tokio::task::spawn_blocking(move || import_logcat_auto(&path_for_read))
        .await
        .map_err(|e| format!("Import task failed: {e}"))??;

    // 为每个离线导入文件分配全局递增 ID，避免多次导入同名文件时发生 stream_key 冲突
    let mut counter = state.log_streams.offline_counter.lock().await;
    let id = *counter;
    *counter += 1;
    drop(counter);

    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "imported.logcat".to_string());
    let serial = format!("offline://{id}");

    let mut dev = DeviceInfo {
        serial: serial.clone(),
        state: "offline_file".to_string(),
        model: format!("📄 {file_name}"),
        product: file_name,
        android_version: String::new(),
        api_level: None,
        connection_type: "file".to_string(),
        is_offline_file: true,
        offline_truncated_count: None,
        platform: crate::models::DevicePlatform::Android,
        capabilities: crate::models::DeviceCapabilities::offline(),
    };
    let mut filter_hint = None;
    if let Some(m) = meta {
        if let Some(d) = m.device {
            if !d.model.is_empty() {
                dev.model = format!("📄 {} ({})", dev.product, d.model);
            }
            if crate::ios::is_ios_serial(&d.serial) {
                dev.platform = crate::models::DevicePlatform::Ios;
                dev.capabilities = crate::models::DeviceCapabilities::offline_ios();
            }
            dev.android_version = d.release;
            dev.api_level = d.sdk;
        }
        filter_hint = m.filter;
    }

    // 离线文件流累计配额检查：防止连续导入多个大文件导致 RSS 无界膨胀
    const MAX_OFFLINE_STREAMS: usize = 8;
    const MAX_TOTAL_OFFLINE_BYTES: usize = 1024 * 1024 * 1024;
    let (existing_offline_count, existing_offline_bytes) = {
        let offline_stores: Vec<Arc<Mutex<StreamStore>>> = {
            let streams = state.log_streams.streams.lock().await;
            streams
                .iter()
                .filter(|(k, _)| k.starts_with("offline://"))
                .map(|(_, v)| Arc::clone(v))
                .collect()
        };
        let mut total_bytes = 0usize;
        for s in &offline_stores {
            total_bytes = total_bytes.saturating_add(s.lock().await.total_bytes);
        }
        (offline_stores.len(), total_bytes)
    };
    check_offline_quota(
        existing_offline_count,
        existing_offline_bytes,
        0,
        MAX_OFFLINE_STREAMS,
        MAX_TOTAL_OFFLINE_BYTES,
    )?;

    // 离线文件为一次性静态加载，按导入数据估算体积动态扩容（下限 64 MB、上限 512 MB），防止 >45 MB 日志前半段被静默淘汰
    let base_max_bytes = (*state.log_streams.max_buffer_bytes.read().await).max(64 * 1024 * 1024);
    let serial_for_store = serial.clone();
    let (store, dropped_count) = tokio::task::spawn_blocking(move || {
        let total_parsed = entries.len();
        let est_bytes: usize = entries
            .iter()
            .fold(0usize, |acc, e| acc.saturating_add(e.approx_bytes()));
        let max_bytes = est_bytes.max(base_max_bytes).min(512 * 1024 * 1024);
        let mut s = StreamStore::new(serial_for_store, true, max_bytes);
        for e in entries {
            s.push_entry(e);
        }
        let dropped = total_parsed.saturating_sub(s.entries.len());
        (s, dropped)
    })
    .await
    .map_err(|e| format!("Import buffer task failed: {e}"))?;

    if dropped_count > 0 {
        dev.offline_truncated_count = Some(dropped_count as u64);
    }

    // 最终插入前在同一把 `streams` 锁内二次核算离线流配额，防止并发 `import_logcat_file` 绕过数量与 1 GiB 上限
    {
        let mut streams = state.log_streams.streams.lock().await;
        let mut cur_count = 0usize;
        let mut cur_bytes = 0usize;
        for (k, s) in streams.iter() {
            if k.starts_with("offline://") {
                cur_count += 1;
                cur_bytes = cur_bytes.saturating_add(s.lock().await.total_bytes);
            }
        }
        check_offline_quota(
            cur_count,
            cur_bytes,
            store.total_bytes,
            MAX_OFFLINE_STREAMS,
            MAX_TOTAL_OFFLINE_BYTES,
        )?;
        streams.insert(serial.clone(), Arc::new(Mutex::new(store)));
    }
    state
        .log_streams
        .offline_devices
        .lock()
        .await
        .push(dev.clone());

    let devs = list_connected_devices_inner(&state).await;
    let _ = app.emit("devices-changed", &devs);

    Ok((dev, serial, filter_hint))
}

/// 合并实时连接的 Android / iOS 设备列表与已导入的离线文件虚拟设备列表。
///
/// 复用 [`driver::discover_live_devices`] 避免导入/删除离线日志时丢弃在线 iOS 设备造成闪断。
pub(super) async fn list_connected_devices_inner(state: &AppState) -> Vec<DeviceInfo> {
    let snapshot = driver::discover_live_devices(state).await;
    let mut devs = snapshot.flatten_with_ios_fallback(&state.ios);
    let offline = state.log_streams.offline_devices.lock().await.clone();
    devs.extend(offline);
    devs
}

/// 校验配置备份文件路径必须为 `.json` 扩展名且非空/非选项前缀，收紧通用文件读写 IPC 的攻击面。
fn ensure_json_path(file_path: &str) -> Result<PathBuf, String> {
    let clean = file_path.trim();
    if clean.is_empty() || clean.starts_with('-') {
        return Err("Invalid JSON config file path".to_string());
    }
    let path = PathBuf::from(clean);
    let is_json = path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"));
    if !is_json {
        return Err("Only .json config files are allowed".to_string());
    }
    Ok(path)
}

/// 校验导出文本文件路径必须为 `.md`、`.txt` 或 `.java` 扩展名且非空/非选项前缀。
fn ensure_export_text_path(file_path: &str) -> Result<PathBuf, String> {
    let clean = file_path.trim();
    if clean.is_empty() || clean.starts_with('-') {
        return Err("Invalid export file path".to_string());
    }
    let path = PathBuf::from(clean);
    let is_allowed = path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("md")
                || ext.eq_ignore_ascii_case("txt")
                || ext.eq_ignore_ascii_case("java")
        });
    if !is_allowed {
        return Err("Only .md, .txt, or .java export files are allowed".to_string());
    }
    Ok(path)
}

/// 编译期嵌入的 Windows 免管理员 iOS 一键安装与环境体检脚本单一真相源。
const WINDOWS_IOS_SETUP_SCRIPT: &str = include_str!("../../../scripts/windows-ios-setup.cmd");

/// 将文本换行归一化为标准 Windows CRLF，确保非 Windows 宿主导出的 `.cmd` 亦可正常执行。
fn normalize_crlf(content: &str) -> String {
    content.replace("\r\n", "\n").replace('\n', "\r\n")
}

/// 校验导出脚本文件路径必须为 `.cmd` 扩展名且非空/非选项前缀。
fn ensure_cmd_script_path(file_path: &str) -> Result<PathBuf, String> {
    let clean = file_path.trim();
    if clean.is_empty() || clean.starts_with('-') {
        return Err("Invalid export script path".to_string());
    }
    let path = PathBuf::from(clean);
    let is_cmd = path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd"));
    if !is_cmd {
        return Err("Only .cmd setup script export files are allowed".to_string());
    }
    Ok(path)
}

/// 将内置的 Windows 免管理员 iOS 一键安装与体检脚本写入指定 `.cmd` 文件。
#[tauri::command]
pub async fn export_windows_ios_setup_script(
    app: tauri::AppHandle,
    file_path: String,
) -> Result<(), String> {
    let path = ensure_cmd_script_path(&file_path)?;
    crate::host::check_local_path_length(&path)?;
    let blocked_dirs = collect_app_blocked_dirs(&app);
    tokio::task::spawn_blocking(move || {
        validate_user_file_path_not_in_blocked_dirs(&path, &blocked_dirs)?;
        let content = normalize_crlf(WINDOWS_IOS_SETUP_SCRIPT);
        std::fs::write(&path, content).map_err(|e| format!("Failed to write setup script: {e}"))
    })
    .await
    .map_err(|e| format!("Write setup script task failed: {e}"))?
}

/// 将书签排障时间线或反编译源码等纯文本内容写入指定 `.md`、`.txt` 或 `.java` 文件（上限 10 MB）。
#[tauri::command]
pub async fn write_export_text_file(
    app: tauri::AppHandle,
    file_path: String,
    content: String,
) -> Result<(), String> {
    let clean = crate::adb::strip_windows_verbatim_prefix_str(file_path.trim()).to_string();
    let path = ensure_export_text_path(&clean)?;
    if content.len() > 10 * 1024 * 1024 {
        return Err("Export file is too large (> 10 MB)".to_string());
    }
    let blocked_dirs = collect_app_blocked_dirs(&app);
    tokio::task::spawn_blocking(move || {
        validate_user_file_path_not_in_blocked_dirs(&path, &blocked_dirs)?;
        std::fs::write(&path, content).map_err(|e| format!("Failed to write export file: {e}"))
    })
    .await
    .map_err(|e| format!("Write export file task failed: {e}"))?
}

/// 通过最近已存在的祖先目录对路径执行 `canonicalize` 并拼回尾部未创建段，
/// 消除 `\\?\` / `/var`→`/private/var` 前缀不一致以及目标目录尚未创建时的校验绕过。
fn canonicalize_via_existing_ancestor(path: &Path) -> PathBuf {
    let mut tail_parts: Vec<&std::ffi::OsStr> = Vec::new();
    let mut probe = Some(path);
    while let Some(cur) = probe {
        if let Ok(canon) = std::fs::canonicalize(cur) {
            let mut out = canon;
            for part in tail_parts.into_iter().rev() {
                out.push(part);
            }
            return out;
        }
        if let Some(name) = cur.file_name() {
            tail_parts.push(name);
        }
        probe = cur.parent();
    }
    path.to_path_buf()
}

/// 判断目标路径规范化后是否落入任一应用敏感目录（支持尚未创建的目录）。
pub(crate) fn is_path_in_blocked_dirs(path: &Path, blocked_dirs: &[PathBuf]) -> bool {
    let target_canon = canonicalize_via_existing_ancestor(path);
    blocked_dirs.iter().any(|dir| {
        let dir_canon = canonicalize_via_existing_ancestor(dir);
        target_canon.starts_with(&dir_canon)
    })
}

/// 校验用户选择的目标文件路径为绝对路径、无 `..` 穿越，且规范化后不落入应用私密目录（如 `proxy-ca` / `xlog-profiles.vault.*`）。
pub(crate) fn validate_user_file_path_not_in_blocked_dirs(
    path: &Path,
    blocked_dirs: &[PathBuf],
) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("Export path must be absolute".to_string());
    }
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("Path traversal ('..') is not allowed".to_string());
    }
    if is_path_in_blocked_dirs(path, blocked_dirs) {
        return Err("Access to application internal directory is blocked".to_string());
    }
    Ok(())
}

/// 收集当前应用的私有数据/配置目录（含便携版 `data/` 与 `proxy-ca`），供文件读写命令隔离使用。
pub(crate) fn collect_app_blocked_dirs(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut push_unique = |dir: PathBuf| {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    };
    if let Some(portable) = crate::cached_portable_data_dir() {
        push_unique(portable.join("proxy-ca"));
        push_unique(portable);
    }
    if let Ok(data_dir) = app.path().app_data_dir() {
        push_unique(data_dir.join("proxy-ca"));
        push_unique(data_dir);
    }
    if let Ok(config_dir) = app.path().app_config_dir() {
        push_unique(config_dir);
    }
    dirs
}

/// 将 JSON 文本内容写入指定本地 `.json` 文件（用于导出配置备份，上限 10 MB 与读取对称）。
#[tauri::command]
pub async fn write_text_file(
    app: tauri::AppHandle,
    file_path: String,
    content: String,
) -> Result<(), String> {
    let path = ensure_json_path(&file_path)?;
    if content.len() > 10 * 1024 * 1024 {
        return Err("Config file is too large (> 10 MB)".to_string());
    }
    let blocked_dirs = collect_app_blocked_dirs(&app);
    tokio::task::spawn_blocking(move || {
        validate_user_file_path_not_in_blocked_dirs(&path, &blocked_dirs)?;
        let _: serde_json::Value = serde_json::from_str(&content)
            .map_err(|e| format!("Invalid JSON config content: {e}"))?;
        std::fs::write(&path, content).map_err(|e| format!("Failed to write file: {e}"))
    })
    .await
    .map_err(|e| format!("Write file task failed: {e}"))?
}

/// 读取指定本地 `.json` 配置文件（上限 10 MB 防止误选超大文件）。
#[tauri::command]
pub async fn read_text_file(app: tauri::AppHandle, file_path: String) -> Result<String, String> {
    let path = ensure_json_path(&file_path)?;
    let blocked_dirs = collect_app_blocked_dirs(&app);
    tokio::task::spawn_blocking(move || {
        validate_user_file_path_not_in_blocked_dirs(&path, &blocked_dirs)?;
        let bytes = crate::logcat_io::read_regular_file_bounded(
            &path,
            10 * 1024 * 1024,
            "Config file is too large (> 10 MB)",
        )?;
        let content =
            String::from_utf8(bytes).map_err(|e| format!("Invalid UTF-8 config file: {e}"))?;
        let clean = content.trim_start_matches('\u{feff}');
        let _: serde_json::Value =
            serde_json::from_str(clean).map_err(|e| format!("Invalid JSON config file: {e}"))?;
        Ok(clean.to_string())
    })
    .await
    .map_err(|e| format!("Read file task failed: {e}"))?
}

/// 校验离线导入流数量与累计内存配额，防止多文件连续导入导致进程 RSS 无界增长。
fn check_offline_quota(
    existing_count: usize,
    existing_bytes: usize,
    incoming_bytes: usize,
    max_streams: usize,
    max_total_bytes: usize,
) -> Result<(), String> {
    if existing_count >= max_streams {
        return Err(format!(
            "Too many open offline log files (limit {max_streams}). Please remove an existing offline file first."
        ));
    }
    if existing_bytes.saturating_add(incoming_bytes) > max_total_bytes {
        let limit_mb = max_total_bytes / (1024 * 1024);
        return Err(format!(
            "Total offline log memory exceeds {limit_mb} MB limit. Please remove an existing offline file first."
        ));
    }
    Ok(())
}

/// 原地清空仍绑定指定离线流的窗格缓存并释放暂停快照引用（不误删并发切向实时流的窗格）。
async fn detach_offline_pane_caches(state: &AppState, serial: &str) {
    let snapshot = state.snapshot_all_pane_caches().await;
    for (_pid, cache_arc) in snapshot {
        let mut cache = cache_arc.lock().await;
        if cache.stream_key == serial {
            cache.stream_key.clear();
            cache.paused_snapshot = None;
            cache.matched_ids.clear();
            cache.display_slots.clear();
            cache.stats = None;
            cache.last_scanned_id = 0;
            cache.pending_full_invalidate = true;
        }
    }
}

/// 移除指定的离线导入文件虚拟设备及其内存日志流与窗格缓存，释放大文件占用的内存。
#[tauri::command]
pub async fn remove_offline_device(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<(), String> {
    if !serial.starts_with("offline://") {
        return Err("Only offline file devices can be removed".to_string());
    }
    state.log_streams.streams.lock().await.remove(&serial);
    state
        .log_streams
        .offline_devices
        .lock()
        .await
        .retain(|d| d.serial != serial);
    detach_offline_pane_caches(&state, &serial).await;
    let devs = list_connected_devices_inner(&state).await;
    let _ = app.emit("devices-changed", &devs);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_check_offline_quota_enforces_count_and_memory_limits() {
        let limit = 1024 * 1024 * 1024;
        assert!(check_offline_quota(0, 0, 100 * 1024 * 1024, 8, limit).is_ok());
        assert!(check_offline_quota(8, 0, 0, 8, limit).is_err());
        assert!(check_offline_quota(2, 900 * 1024 * 1024, 200 * 1024 * 1024, 8, limit).is_err());
    }

    #[tokio::test]
    async fn test_detach_offline_pane_caches_preserves_switched_live_pane() {
        let state = AppState::new();
        let offline_pane = state.get_or_create_pane_cache("pane-offline").await;
        {
            let mut c = offline_pane.lock().await;
            c.stream_key = "offline://1".to_string();
            c.matched_ids.push_back(42);
            c.last_scanned_id = 42;
            c.paused_snapshot = Some(Arc::new(PauseSnapshot {
                stream_key: "offline://1".to_string(),
                min_entry_id: 0,
                max_entry_id: 42,
                captured_at_sec: 1000,
                entries: Vec::new(),
            }));
        }

        let live_pane = state.get_or_create_pane_cache("pane-live").await;
        {
            let mut c = live_pane.lock().await;
            c.stream_key = "live:dev-1:main".to_string();
            c.matched_ids.push_back(99);
            c.last_scanned_id = 99;
        }

        detach_offline_pane_caches(&state, "offline://1").await;

        let off_after = offline_pane.lock().await;
        assert!(off_after.stream_key.is_empty());
        assert!(off_after.matched_ids.is_empty());
        assert!(off_after.paused_snapshot.is_none());
        assert_eq!(off_after.last_scanned_id, 0);

        let live_after = live_pane.lock().await;
        assert_eq!(live_after.stream_key, "live:dev-1:main");
        assert_eq!(live_after.matched_ids.len(), 1);
        assert_eq!(live_after.last_scanned_id, 99);
    }

    #[test]
    fn test_validate_user_file_path_blocks_traversal_and_internal_dirs() {
        let base =
            std::env::temp_dir().join(format!("logcat_studio_io_guard_{}", std::process::id()));
        let blocked = base.join("internal");
        let _ = std::fs::create_dir_all(&blocked);
        let outside = base.join("export.json");

        assert!(validate_user_file_path_not_in_blocked_dirs(Path::new("rel.json"), &[]).is_err());
        assert!(
            validate_user_file_path_not_in_blocked_dirs(&base.join("../escape.json"), &[]).is_err()
        );
        assert!(
            validate_user_file_path_not_in_blocked_dirs(
                &blocked.join("xlog-profiles.vault.json"),
                std::slice::from_ref(&blocked),
            )
            .is_err()
        );
        // 即使敏感目录本身尚未创建（如首次启动前的 proxy-ca），仍必须拦截落入其中的路径
        let not_created_yet = base.join("not_created_yet");
        assert!(
            validate_user_file_path_not_in_blocked_dirs(
                &not_created_yet.join("sub").join("ca.key"),
                std::slice::from_ref(&not_created_yet),
            )
            .is_err()
        );
        assert!(validate_user_file_path_not_in_blocked_dirs(&outside, &[blocked]).is_ok());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn validates_export_text_file_extensions() {
        assert!(ensure_export_text_path("/tmp/timeline.md").is_ok());
        assert!(ensure_export_text_path("/tmp/timeline.txt").is_ok());
        assert!(ensure_export_text_path("/tmp/REPORT.MD").is_ok());
        assert!(ensure_export_text_path("/tmp/config.json").is_err());
        assert!(ensure_export_text_path("/tmp/script.sh").is_err());
        assert!(ensure_export_text_path("-bad.md").is_err());
        assert!(ensure_export_text_path("   ").is_err());
    }

    #[test]
    fn validates_cmd_script_export_paths() {
        assert!(ensure_cmd_script_path("/tmp/logcat-studio-windows-ios-setup.cmd").is_ok());
        assert!(ensure_cmd_script_path("/tmp/SETUP.CMD").is_ok());
        assert!(ensure_cmd_script_path("/tmp/setup.ps1").is_err());
        assert!(ensure_cmd_script_path("/tmp/setup.bat").is_err());
        assert!(ensure_cmd_script_path("/tmp/setup.exe").is_err());
        assert!(ensure_cmd_script_path("/tmp/setup.md").is_err());
        assert!(ensure_cmd_script_path("-bad.cmd").is_err());
        assert!(ensure_cmd_script_path("   ").is_err());
    }

    #[test]
    fn windows_ios_setup_script_invariants() {
        assert!(!WINDOWS_IOS_SETUP_SCRIPT.is_empty());
        assert!(WINDOWS_IOS_SETUP_SCRIPT.contains("###_LOGCAT_STUDIO_PS_BEGIN###"));
        assert!(!WINDOWS_IOS_SETUP_SCRIPT.contains("-EncodedCommand"));
        assert!(!WINDOWS_IOS_SETUP_SCRIPT.contains("-Verb RunAs"));
        assert!(
            !WINDOWS_IOS_SETUP_SCRIPT.contains("set _LS_ARGS=%*"),
            "unquoted set _LS_ARGS=%* enables cmd.exe metacharacter injection"
        );
        for anchor in [
            "DisableDelayedExpansion",
            "_LS_ARG_",
            "9NP83LWLPZ9K",
            "27015",
            "VID_05AC",
            "gs.apple.com",
            "HEVCVideoExtension",
            "pymobiledevice3",
            "Get-AuthenticodeSignature",
            "Get-FileHash",
            "LOGCAT_STUDIO_IOS_DDI_DIR",
            "try{",
            r"LogcatStudio\ios-ddi",
        ] {
            assert!(
                WINDOWS_IOS_SETUP_SCRIPT.contains(anchor),
                "missing expected anchor: {anchor}"
            );
        }
        let normalized = normalize_crlf(WINDOWS_IOS_SETUP_SCRIPT);
        let stripped = normalized.replace("\r\n", "");
        assert!(
            !stripped.contains('\n'),
            "normalized script must not contain bare LF"
        );
        let (head, _) = normalized
            .split_once("\r\n###_LOGCAT_STUDIO_PS_BEGIN###\r\n")
            .expect("marker line must separate CMD header and PS body");
        assert!(head.is_ascii(), "CMD header must be pure ASCII");
        let ps_line = head
            .lines()
            .find(|l| l.starts_with("powershell.exe "))
            .expect("CMD header must invoke powershell.exe");
        assert_eq!(
            ps_line.matches('"').count(),
            2,
            "powershell.exe CMD line must have only the outer pair of double quotes"
        );
        assert!(
            !ps_line.contains(r#"\""#),
            "escaped double quotes break cmd.exe parsing"
        );
    }
}
