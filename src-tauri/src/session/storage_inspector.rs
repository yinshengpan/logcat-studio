//! 应用存储检查器会话编排模块。
//!
//! 复用 `device_explorer` 既有的多用户 `run-as` / Root 透明回退 / `shell -T` 二进制无损流式拉取通道，
//! 提供只读快照管理、SQLite 分页/SQL 查询、SharedPreferences XML 与 Jetpack DataStore 解析命令。

use super::device_explorer::{
    is_shell_t_binary_safe_cached, list_device_dir_internal, pull_device_file_to_path_internal,
    push_bytes_to_device_file_internal, remove_device_file_if_exists_internal,
};
use super::*;
use crate::storage::{
    AppStorageCatalog, KvEntry, KvFileContent, MAX_KV_FILE_BYTES, MAX_SQLITE_FILE_BYTES,
    SqliteQueryResult, SqliteSnapshotInfo, StorageFileEntry, StorageKind,
    exec_readonly_sqlite_sql_with_interrupt, extract_datastore_raw_bytes,
    inspect_sqlite_db_with_interrupt, is_encrypted_shared_prefs, parse_datastore_bytes,
    parse_shared_prefs_xml, query_sqlite_table_with_interrupt, serialize_preferences_datastore,
    serialize_shared_prefs_xml, validate_sqlite_magic,
};
use serde::{Deserialize, Serialize};
use std::path::Path;

/// 允许驻留的最大 SQLite 临时快照数量（超出时自动回收最旧目录）。
const MAX_ACTIVE_SNAPSHOTS: usize = 12;

/// 跨窗口启动/聚焦「应用存储检查器」时传递的目标载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageWindowLaunch {
    pub serial: Option<String>,
    pub package_name: Option<String>,
    pub remote_path: Option<String>,
    pub local_path: Option<String>,
    /// 可选：批量拖入的多个本地存储文件路径（全部注册到侧边栏并自动打开首个文件）
    #[serde(default)]
    pub local_paths: Option<Vec<String>>,
    pub kind: Option<StorageKind>,
}

/// 打开 SQLite 或 KV 文件的来源描述（设备私有/公共路径或本地离线路径）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StorageOpenSource {
    Device {
        serial: String,
        #[serde(rename = "remotePath")]
        remote_path: String,
        #[serde(rename = "runAsPkg")]
        run_as_pkg: Option<String>,
    },
    Local {
        #[serde(rename = "localPath")]
        local_path: String,
    },
}

/// 临时 SQLite 快照目录租约守卫：最后一个持有的 `Arc` 释放时自动删除目录，防止并发查询期间被淘汰误删。
pub struct TempDirGuard(pub PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 内存中登记的 SQLite 只读快照句柄。
pub struct StorageSnapshotEntry {
    pub db_path: PathBuf,
    pub temp_guard: Option<Arc<TempDirGuard>>,
    pub is_temp_snapshot: bool,
    pub created_at: std::time::Instant,
}

/// 根据设备/文件名提取用于临时目录的 ASCII 安全文件名。
fn sanitize_storage_filename(name: &str) -> String {
    super::sanitize_local_filename(name, "storage_file")
}

/// 从远端路径或本地路径提取展示文件名。
fn extract_display_name(raw_path: &str) -> String {
    raw_path
        .rsplit(['/', '\\'])
        .find(|s| !s.is_empty())
        .unwrap_or(raw_path)
        .to_string()
}

/// 判断 SQLite 目录条目是否为附属日志文件（`-wal` / `-shm` / `-journal`）。
fn is_sqlite_companion(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with("-wal") || lower.ends_with("-shm") || lower.ends_with("-journal")
}

/// 判断错误文案是否属于「目录不存在」，扫描可选子目录时应视为空列表而非致命失败。
fn is_missing_dir_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("no such file or directory") || lower.contains("does not exist")
}

/// 登记新快照并在超出上限时移除最旧登记项（关联临时目录将在最后一个在途查询释放租约后自动删除）。
async fn register_snapshot(state: &AppState, snapshot_id: String, entry: StorageSnapshotEntry) {
    let evicted = {
        let mut map = state.storage.storage_snapshots.lock().await;
        map.insert(snapshot_id, entry);
        let mut dropped = Vec::new();
        while map.len() > MAX_ACTIVE_SNAPSHOTS {
            let oldest_key = map
                .iter()
                .min_by_key(|(_, v)| v.created_at)
                .map(|(k, _)| k.clone());
            let Some(k) = oldest_key else { break };
            if let Some(removed) = map.remove(&k) {
                dropped.push(removed);
            }
        }
        dropped
    };
    if !evicted.is_empty() {
        // 在阻塞线程释放租约，避免最后一次 drop 触发的 remove_dir_all 阻塞 async worker
        let _ = tokio::task::spawn_blocking(move || drop(evicted)).await;
    }
}

/// 扫描指定应用包名在设备上的 SQLite 数据库、`SharedPreferences` 与 `DataStore` 文件清单。
#[tauri::command]
pub async fn storage_list_app_files(
    state: tauri::State<'_, AppState>,
    serial: String,
    package_name: String,
    user_id: Option<String>,
) -> Result<AppStorageCatalog, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let pkg = package_name.trim().to_string();
    if !is_valid_package_name(&pkg) {
        return Err(format!("Invalid package name: {pkg}"));
    }
    let clean_uid = user_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "0" && s.bytes().all(|b| b.is_ascii_digit()))
        .map(str::to_string);

    let ce_base = match clean_uid.as_deref() {
        Some(uid) => format!("/data/user/{uid}/{pkg}"),
        None => format!("/data/data/{pkg}"),
    };
    let de_base = match clean_uid.as_deref() {
        Some(uid) => format!("/data/user_de/{uid}/{pkg}"),
        None => format!("/data/user_de/0/{pkg}"),
    };

    let mut databases = Vec::new();
    let mut shared_prefs = Vec::new();
    let mut data_stores = Vec::new();
    let mut fatal_err: Option<String> = None;
    let mut any_ok = false;

    // 并发扫描前先预热一次 shell -T 安全探测缓存，并用信号量限流并发度为 3，避免无线 ADB 拉起探测风暴
    let app_state: &AppState = &state;
    if let Some(adb) = app_state.get_adb_path().await {
        let _ = is_shell_t_binary_safe_cached(app_state, &adb, &serial).await;
    }
    let sem = Arc::new(tokio::sync::Semaphore::new(3));
    let scan_one = |dir: String| {
        let sem_c = Arc::clone(&sem);
        let serial_c = serial.clone();
        let pkg_c = pkg.clone();
        // 装箱子 Future，避免 8 路 tokio::join! 将子状态机内联叠加到主命令 Future 栈帧
        Box::pin(async move {
            let _permit = sem_c.acquire().await.ok();
            list_device_dir_internal(app_state, &serial_c, &dir, Some(pkg_c)).await
        })
    };

    let ce_db_dir = format!("{ce_base}/databases");
    let de_db_dir = format!("{de_base}/databases");
    let ce_prefs_dir = format!("{ce_base}/shared_prefs");
    let de_prefs_dir = format!("{de_base}/shared_prefs");
    let ce_ds_dir = format!("{ce_base}/files/datastore");
    let de_ds_dir = format!("{de_base}/files/datastore");
    let ce_files_dir = format!("{ce_base}/files");
    let de_files_dir = format!("{de_base}/files");

    let (ce_db, de_db, ce_prefs, de_prefs, ce_ds, de_ds, ce_files, de_files) = tokio::join!(
        scan_one(ce_db_dir),
        scan_one(de_db_dir),
        scan_one(ce_prefs_dir),
        scan_one(de_prefs_dir),
        scan_one(ce_ds_dir),
        scan_one(de_ds_dir),
        scan_one(ce_files_dir),
        scan_one(de_files_dir),
    );

    // 1. 聚合 databases/（自动关联 -wal 大小与标记）
    for res in [ce_db, de_db] {
        match res {
            Ok(list) => {
                any_ok = true;
                let wal_sizes: HashMap<String, u64> = list
                    .iter()
                    .filter(|e| !e.is_dir && e.name.to_ascii_lowercase().ends_with("-wal"))
                    .map(|e| (e.name.clone(), e.size))
                    .collect();
                for e in list {
                    if e.is_dir || is_sqlite_companion(&e.name) {
                        continue;
                    }
                    let wal_name = format!("{}-wal", e.name);
                    let wal_size = wal_sizes.get(&wal_name).copied().unwrap_or(0);
                    let has_wal = wal_sizes.contains_key(&wal_name);
                    if !databases
                        .iter()
                        .any(|d: &StorageFileEntry| d.remote_path == e.path)
                    {
                        databases.push(StorageFileEntry {
                            name: e.name,
                            remote_path: e.path,
                            size: e.size,
                            modified: e.modified,
                            kind: StorageKind::Sqlite,
                            has_wal,
                            wal_size,
                        });
                    }
                }
            }
            Err(err) => {
                if !is_missing_dir_error(&err) && fatal_err.is_none() {
                    fatal_err = Some(err);
                }
            }
        }
    }

    // 2. 聚合 shared_prefs/*.xml
    for res in [ce_prefs, de_prefs] {
        match res {
            Ok(list) => {
                any_ok = true;
                for e in list {
                    if e.is_dir || !e.name.to_ascii_lowercase().ends_with(".xml") {
                        continue;
                    }
                    if !shared_prefs
                        .iter()
                        .any(|d: &StorageFileEntry| d.remote_path == e.path)
                    {
                        shared_prefs.push(StorageFileEntry {
                            name: e.name,
                            remote_path: e.path,
                            size: e.size,
                            modified: e.modified,
                            kind: StorageKind::SharedPrefs,
                            has_wal: false,
                            wal_size: 0,
                        });
                    }
                }
            }
            Err(err) => {
                if !is_missing_dir_error(&err) && fatal_err.is_none() {
                    fatal_err = Some(err);
                }
            }
        }
    }

    // 3. 聚合 files/datastore/* 与 files/*.preferences_pb
    for res in [ce_ds, de_ds] {
        match res {
            Ok(list) => {
                any_ok = true;
                for e in list {
                    if e.is_dir {
                        continue;
                    }
                    let lower = e.name.to_ascii_lowercase();
                    if (lower.ends_with(".preferences_pb") || lower.ends_with(".pb"))
                        && !data_stores
                            .iter()
                            .any(|d: &StorageFileEntry| d.remote_path == e.path)
                    {
                        data_stores.push(StorageFileEntry {
                            name: e.name,
                            remote_path: e.path,
                            size: e.size,
                            modified: e.modified,
                            kind: StorageKind::Datastore,
                            has_wal: false,
                            wal_size: 0,
                        });
                    }
                }
            }
            Err(err) => {
                if !is_missing_dir_error(&err) && fatal_err.is_none() {
                    fatal_err = Some(err);
                }
            }
        }
    }
    for list in [ce_files, de_files].into_iter().flatten() {
        any_ok = true;
        for e in list {
            if e.is_dir {
                continue;
            }
            if e.name.to_ascii_lowercase().ends_with(".preferences_pb")
                && !data_stores
                    .iter()
                    .any(|d: &StorageFileEntry| d.remote_path == e.path)
            {
                data_stores.push(StorageFileEntry {
                    name: e.name,
                    remote_path: e.path,
                    size: e.size,
                    modified: e.modified,
                    kind: StorageKind::Datastore,
                    has_wal: false,
                    wal_size: 0,
                });
            }
        }
    }

    if !any_ok && let Some(err) = fatal_err {
        return Err(err);
    }

    databases.sort_by_key(|a| a.name.to_ascii_lowercase());
    shared_prefs.sort_by_key(|a| a.name.to_ascii_lowercase());
    data_stores.sort_by_key(|a| a.name.to_ascii_lowercase());

    Ok(AppStorageCatalog {
        package_name: pkg,
        user_id: clean_uid,
        databases,
        shared_prefs,
        data_stores,
    })
}

/// 确保临时快照副本对当前所有者可写（防止 Windows NTFS 只读源文件拷贝后无法重放 `-wal` 或删除目录）。
fn ensure_owner_writable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(path) {
            let mode = meta.permissions().mode();
            if mode & 0o200 == 0 {
                let _ =
                    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode | 0o200));
            }
        }
    }
    #[cfg(not(unix))]
    {
        if let Ok(meta) = std::fs::metadata(path) {
            let mut perms = meta.permissions();
            if perms.readonly() {
                perms.set_readonly(false);
                let _ = std::fs::set_permissions(path, perms);
            }
        }
    }
}

/// 将指定本地 SQLite 文件（含同目录 `-wal`/`-shm`）复制到独立临时目录作为只读重放快照。
fn copy_local_sqlite_to_temp(
    src_db: &Path,
    temp_dir: &Path,
) -> Result<(PathBuf, u64, bool, u64), String> {
    std::fs::create_dir_all(temp_dir).map_err(|e| format!("Failed to create temp dir: {e}"))?;
    let file_name = src_db
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("database.db");
    let dst_db = temp_dir.join(sanitize_storage_filename(file_name));
    std::fs::copy(src_db, &dst_db).map_err(|e| format!("Failed to copy database: {e}"))?;
    ensure_owner_writable(&dst_db);
    let file_size = std::fs::metadata(&dst_db).map(|m| m.len()).unwrap_or(0);

    let mut has_wal = false;
    let mut wal_size = 0u64;
    let base_os = src_db.as_os_str().to_string_lossy();
    let src_wal = PathBuf::from(format!("{base_os}-wal"));
    if let Ok(wal_meta) = std::fs::metadata(&src_wal)
        && wal_meta.is_file()
    {
        if wal_meta.len() > MAX_SQLITE_FILE_BYTES {
            let _ = std::fs::remove_dir_all(temp_dir);
            return Err(format!(
                "WAL file exceeds 128 MiB limit ({:.1} MiB)",
                wal_meta.len() as f64 / (1024.0 * 1024.0)
            ));
        }
        let dst_wal = PathBuf::from(format!("{}-wal", dst_db.to_string_lossy()));
        if let Err(err) = std::fs::copy(&src_wal, &dst_wal) {
            let _ = std::fs::remove_dir_all(temp_dir);
            return Err(format!("Failed to copy companion WAL file: {err}"));
        }
        ensure_owner_writable(&dst_wal);
        has_wal = true;
        wal_size = std::fs::metadata(&dst_wal).map(|m| m.len()).unwrap_or(0);
    }
    let src_journal = PathBuf::from(format!("{base_os}-journal"));
    if let Ok(j_meta) = std::fs::metadata(&src_journal)
        && j_meta.is_file()
    {
        if j_meta.len() > MAX_SQLITE_FILE_BYTES {
            let _ = std::fs::remove_dir_all(temp_dir);
            return Err(format!(
                "Journal file exceeds 128 MiB limit ({:.1} MiB)",
                j_meta.len() as f64 / (1024.0 * 1024.0)
            ));
        }
        let dst_journal = PathBuf::from(format!("{}-journal", dst_db.to_string_lossy()));
        if let Err(err) = std::fs::copy(&src_journal, &dst_journal) {
            let _ = std::fs::remove_dir_all(temp_dir);
            return Err(format!("Failed to copy companion journal file: {err}"));
        }
        ensure_owner_writable(&dst_journal);
    }
    // 不复制原目录 -shm，让本机 SQLite 依据 -wal/-journal 安全重建一致共享内存索引
    Ok((dst_db, file_size, has_wal, wal_size))
}

/// 轻量探测远端 `.db`、`-wal` 与 `-journal` 的 `(size, mtime)` 指纹，用于检测高频写入/checkpoint 引起的跨命令撕裂拉取；
/// 支持多用户 `run-as --user <uid> <pkg>`，且当 `run-as` 在 Root 设备或非 debuggable 包上失败时自动回退直接 `stat`；
/// 若设备端 `stat` 不可用或执行超时，静默返回 `None` 不阻断主流程。
async fn probe_remote_sqlite_fingerprint(
    state: &AppState,
    serial: &str,
    remote_db: &str,
    remote_wal: &str,
    remote_journal: &str,
    run_as_pkg: Option<&str>,
) -> Option<String> {
    let adb = state.get_adb_path().await?;
    let q_db = shell_single_quote(remote_db);
    let q_wal = shell_single_quote(remote_wal);
    let q_journal = shell_single_quote(remote_journal);
    let inner = format!(
        "stat -c '%s:%Y' {q_db} 2>/dev/null || echo -; stat -c '%s:%Y' {q_wal} 2>/dev/null || echo -; stat -c '%s:%Y' {q_journal} 2>/dev/null || echo -"
    );
    let inferred = super::device_explorer::infer_run_as_target(remote_db);
    let run_as_prefix = match run_as_pkg.filter(|p| is_valid_package_name(p)) {
        Some(pkg) => {
            let uid = inferred
                .as_ref()
                .filter(|t| t.package == pkg)
                .and_then(|t| t.user_id.as_deref());
            Some(match uid {
                Some(u) => format!("run-as --user {u} {pkg}"),
                None => format!("run-as {pkg}"),
            })
        }
        None => inferred.map(|t| match t.user_id.as_deref() {
            Some(u) => format!("run-as --user {u} {}", t.package),
            None => format!("run-as {}", t.package),
        }),
    };
    let is_valid_fp = |out: &str| -> Option<String> {
        let trimmed = out.trim();
        if trimmed.is_empty()
            || trimmed.contains("stat: not found")
            || trimmed.contains("inaccessible")
            || trimmed.contains("not debuggable")
            || trimmed.contains("is unknown")
            || trimmed.contains("Permission denied")
        {
            return None;
        }
        let lines: Vec<&str> = trimmed.lines().map(str::trim).collect();
        // 至少主库首行须给出有效 `<size>:<mtime>`，否则说明 stat 不可用或无权限
        if lines
            .first()
            .copied()
            .is_none_or(|l| l.is_empty() || l == "-" || !l.contains(':'))
        {
            return None;
        }
        Some(trimmed.to_string())
    };
    if let Some(prefix) = run_as_prefix {
        let shell_cmd = format!("{prefix} sh -c {}", shell_single_quote(&inner));
        if let Ok(out) = run_adb_capture_timeout(
            &adb,
            &["-s", serial, "shell", &shell_cmd],
            Duration::from_secs(3),
        )
        .await
            && let Some(fp) = is_valid_fp(&out)
        {
            return Some(fp);
        }
    }
    let out = run_adb_capture_timeout(
        &adb,
        &["-s", serial, "shell", &inner],
        Duration::from_secs(3),
    )
    .await
    .ok()?;
    is_valid_fp(&out)
}

/// 返回当前进程专属的应用存储检查器临时根目录（纯本地快照走系统私有临时目录，不落入 Windows 公共 ASCII 目录）。
fn storage_local_temp_root() -> PathBuf {
    std::env::temp_dir().join(format!("logcat-studio-storage-{}", std::process::id()))
}

/// 异步返回面向 `adb pull` 的 ASCII 临时根目录。
async fn storage_adb_temp_root_async() -> PathBuf {
    super::select_ascii_pull_temp_dir_async()
        .await
        .join(format!("logcat-studio-storage-{}", std::process::id()))
}

/// 判断远端错误文案是否明确表示目标文件不存在（用于区分缺失 `-wal` 与真实传输/超限故障）。
fn is_remote_missing_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("no such file")
        || lower.contains("does not exist")
        || lower.contains("not found")
        || lower.contains("cannot stat")
}

/// 在阻塞线程池执行带 `InterruptHandle` 的 SQLite 操作，并在超时后通过中断句柄与前置取消标志可靠中止。
async fn run_sqlite_with_interrupt_timeout<T, F>(
    timeout_label: &'static str,
    timeout: Duration,
    task: F,
) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(Box<dyn FnOnce(rusqlite::InterruptHandle) + Send>) -> Result<T, String>
        + Send
        + 'static,
{
    let (tx, mut rx) = tokio::sync::oneshot::channel::<rusqlite::InterruptHandle>();
    let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cancelled_bg = Arc::clone(&cancelled);
    let mut handle = tokio::task::spawn_blocking(move || {
        if cancelled_bg.load(std::sync::atomic::Ordering::Acquire) {
            return Err(format!("{timeout_label} cancelled before execution"));
        }
        task(Box::new(move |ih| {
            // 利用 oneshot 通道内部状态机确保关闭与发送严格线性化，杜绝超时 TOCTOU 漏中断
            if cancelled_bg.load(std::sync::atomic::Ordering::Acquire) {
                ih.interrupt();
                return;
            }
            if let Err(ih) = tx.send(ih) {
                ih.interrupt();
            }
        }))
    });
    match tokio::time::timeout(timeout, &mut handle).await {
        Ok(join_res) => join_res.map_err(|e| format!("SQLite task failed: {e}"))?,
        Err(_) => {
            cancelled.store(true, std::sync::atomic::Ordering::Release);
            rx.close();
            if let Ok(ih) = rx.try_recv() {
                ih.interrupt();
            }
            let _ = tokio::time::timeout(Duration::from_millis(500), handle).await;
            Err(format!(
                "{timeout_label} timed out after {}s and was interrupted",
                timeout.as_secs()
            ))
        }
    }
}

/// 在阻塞线程池执行带 `InterruptHandle` 的 SQLite 操作，默认 12 秒超时自动中断。
async fn run_sqlite_with_interrupt<T, F>(timeout_label: &'static str, task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(Box<dyn FnOnce(rusqlite::InterruptHandle) + Send>) -> Result<T, String>
        + Send
        + 'static,
{
    run_sqlite_with_interrupt_timeout(timeout_label, Duration::from_secs(12), task).await
}

/// 打开本地或设备端 SQLite 数据库并创建隔离只读快照（伴随拉取 `-wal`/`-journal` 并做写入撕裂重试），返回表结构与元数据。
#[tauri::command]
pub async fn storage_open_sqlite(
    state: tauri::State<'_, AppState>,
    source: StorageOpenSource,
) -> Result<SqliteSnapshotInfo, String> {
    let snapshot_id = format!(
        "snap_{}_{}",
        chrono::Utc::now().timestamp_millis(),
        super::next_temp_seq()
    );

    match source {
        StorageOpenSource::Device {
            serial,
            remote_path,
            run_as_pkg,
        } => {
            if !is_valid_serial(&serial) {
                return Err(format!("Invalid device serial: {serial}"));
            }
            let display_name = extract_display_name(&remote_path);
            let safe_name = sanitize_storage_filename(&display_name);
            let temp_dir = storage_adb_temp_root_async().await.join(&snapshot_id);
            let td_mk = temp_dir.clone();
            tokio::task::spawn_blocking(move || create_private_dir_sync(&td_mk))
                .await
                .map_err(|e| format!("Failed to create snapshot dir: {e}"))??;
            let local_db = temp_dir.join(&safe_name);
            let local_wal = PathBuf::from(format!("{}-wal", local_db.to_string_lossy()));
            let local_shm = PathBuf::from(format!("{}-shm", local_db.to_string_lossy()));
            let local_journal = PathBuf::from(format!("{}-journal", local_db.to_string_lossy()));
            let remote_wal = format!("{remote_path}-wal");
            let remote_journal = format!("{remote_path}-journal");

            // 最多尝试 2 次：若初次拉取期间 App 正在高频写入导致 WAL/journal 瞬间不一致，退避 120ms 自动重试
            let mut last_err = String::new();
            for attempt in 0..2 {
                if attempt > 0 {
                    tokio::time::sleep(Duration::from_millis(120)).await;
                }
                let _ = tokio::fs::remove_file(&local_db).await;
                let _ = tokio::fs::remove_file(&local_wal).await;
                let _ = tokio::fs::remove_file(&local_shm).await;
                let _ = tokio::fs::remove_file(&local_journal).await;

                let before_fp = if attempt == 0 {
                    probe_remote_sqlite_fingerprint(
                        &state,
                        &serial,
                        &remote_path,
                        &remote_wal,
                        &remote_journal,
                        run_as_pkg.as_deref(),
                    )
                    .await
                } else {
                    None
                };

                if let Err(err) = pull_device_file_to_path_internal(
                    &state,
                    &serial,
                    &remote_path,
                    &local_db,
                    run_as_pkg.clone(),
                    MAX_SQLITE_FILE_BYTES,
                )
                .await
                {
                    let _ = tokio::fs::remove_dir_all(&temp_dir).await;
                    return Err(err);
                }

                // 伴随拉取 WAL（省略 -shm，避免与先拉取的 -wal 不一致，让本机 SQLite 自动重建）
                // 仅在远端确实不存在 -wal 时视为无 WAL；超时/超限/权限拒绝等真实错误直接上报以免展示陈旧数据
                let has_wal = match pull_device_file_to_path_internal(
                    &state,
                    &serial,
                    &remote_wal,
                    &local_wal,
                    run_as_pkg.clone(),
                    MAX_SQLITE_FILE_BYTES,
                )
                .await
                {
                    Ok(()) => true,
                    Err(wal_err) if is_remote_missing_error(&wal_err) => {
                        let _ = tokio::fs::remove_file(&local_wal).await;
                        false
                    }
                    Err(wal_err) => {
                        let _ = tokio::fs::remove_dir_all(&temp_dir).await;
                        return Err(format!(
                            "Failed to pull companion WAL file ({remote_wal}): {wal_err}"
                        ));
                    }
                };
                // 伴随拉取传统回滚日志 `-journal`（兼容 DELETE / PERSIST 日志模式，防止热回滚事务损坏）
                let has_journal = match pull_device_file_to_path_internal(
                    &state,
                    &serial,
                    &remote_journal,
                    &local_journal,
                    run_as_pkg.clone(),
                    MAX_SQLITE_FILE_BYTES,
                )
                .await
                {
                    Ok(()) => true,
                    Err(j_err) if is_remote_missing_error(&j_err) => {
                        let _ = tokio::fs::remove_file(&local_journal).await;
                        false
                    }
                    Err(j_err) => {
                        let _ = tokio::fs::remove_dir_all(&temp_dir).await;
                        return Err(format!(
                            "Failed to pull companion journal file ({remote_journal}): {j_err}"
                        ));
                    }
                };
                // 活跃写入检测：若拉取前后 `.db` / `-wal` / `-journal` 大小或修改时间发生变化，主动重试一次防范撕裂读
                if attempt == 0
                    && let Some(ref fp_before) = before_fp
                    && let Some(fp_after) = probe_remote_sqlite_fingerprint(
                        &state,
                        &serial,
                        &remote_path,
                        &remote_wal,
                        &remote_journal,
                        run_as_pkg.as_deref(),
                    )
                    .await
                    && &fp_after != fp_before
                {
                    continue;
                }
                let wal_size = if has_wal {
                    tokio::fs::metadata(&local_wal)
                        .await
                        .map(|m| m.len())
                        .unwrap_or(0)
                } else {
                    0
                };
                let file_size = tokio::fs::metadata(&local_db)
                    .await
                    .map(|m| m.len())
                    .unwrap_or(0);

                let db_clone = local_db.clone();
                let sid = snapshot_id.clone();
                let dname = display_name.clone();
                let spath = remote_path.clone();
                let inspect_res = run_sqlite_with_interrupt("SQLite inspect", move |on_ih| {
                    inspect_sqlite_db_with_interrupt(
                        &db_clone, true, sid, dname, spath, file_size, has_wal, wal_size, on_ih,
                    )
                })
                .await;

                match inspect_res {
                    Ok(info) => {
                        register_snapshot(
                            &state,
                            snapshot_id,
                            StorageSnapshotEntry {
                                db_path: local_db,
                                temp_guard: Some(Arc::new(TempDirGuard(temp_dir))),
                                is_temp_snapshot: true,
                                created_at: std::time::Instant::now(),
                            },
                        )
                        .await;
                        return Ok(info);
                    }
                    Err(err) => {
                        let lower = err.to_ascii_lowercase();
                        let retryable = attempt == 0
                            && (has_wal || has_journal)
                            && (lower.contains("malformed") || lower.contains("corrupt"));
                        last_err = err;
                        if !retryable {
                            let _ = tokio::fs::remove_dir_all(&temp_dir).await;
                            return Err(last_err);
                        }
                    }
                }
            }
            let _ = tokio::fs::remove_dir_all(&temp_dir).await;
            Err(last_err)
        }
        StorageOpenSource::Local { local_path } => {
            let trimmed = local_path.trim();
            if trimmed.is_empty() || trimmed.starts_with('-') {
                return Err("Invalid local database path".to_string());
            }
            let path = PathBuf::from(trimmed);
            let display_name = extract_display_name(trimmed);
            let file_size = tokio::task::spawn_blocking({
                let p = path.clone();
                move || validate_sqlite_magic(&p)
            })
            .await
            .map_err(|e| format!("SQLite check task failed: {e}"))??;

            let wal_sibling = PathBuf::from(format!("{trimmed}-wal"));
            let (has_wal, _wal_size) = match tokio::fs::metadata(&wal_sibling).await {
                Ok(meta) if meta.is_file() => (true, meta.len()),
                _ => (false, 0),
            };
            let journal_sibling = PathBuf::from(format!("{trimmed}-journal"));
            let has_journal = tokio::fs::metadata(&journal_sibling)
                .await
                .is_ok_and(|meta| meta.is_file());

            // 若本地数据库存在 -wal 或 -journal，直接拷贝至临时快照目录重放，杜绝 SQLite 在用户原目录产生写副作用
            let direct_res = if has_wal || has_journal {
                Err("LOCAL_COMPANION_NEEDS_TEMP_COPY".to_string())
            } else {
                run_sqlite_with_interrupt("SQLite inspect", {
                    let p = path.clone();
                    let sid = snapshot_id.clone();
                    let dname = display_name.clone();
                    let spath = trimmed.to_string();
                    move |on_ih| {
                        inspect_sqlite_db_with_interrupt(
                            &p, false, sid, dname, spath, file_size, false, 0, on_ih,
                        )
                    }
                })
                .await
            };

            match direct_res {
                Ok(info) => {
                    register_snapshot(
                        &state,
                        snapshot_id,
                        StorageSnapshotEntry {
                            db_path: path,
                            temp_guard: None,
                            is_temp_snapshot: false,
                            created_at: std::time::Instant::now(),
                        },
                    )
                    .await;
                    Ok(info)
                }
                Err(first_err) => {
                    let lower = first_err.to_ascii_lowercase();
                    let needs_temp_copy = has_wal
                        || has_journal
                        || lower.contains("readonly")
                        || lower.contains("unable to open database file");
                    if !needs_temp_copy {
                        return Err(first_err);
                    }
                    let temp_dir = storage_local_temp_root().join(&snapshot_id);
                    let src_clone = path.clone();
                    let td_clone = temp_dir.clone();
                    let (copy_db, copy_size, copy_has_wal, copy_wal_size) =
                        tokio::task::spawn_blocking(move || {
                            super::create_private_dir_sync(&td_clone)?;
                            copy_local_sqlite_to_temp(&src_clone, &td_clone)
                        })
                        .await
                        .map_err(|e| format!("Copy local database failed: {e}"))??;

                    let retry_res = run_sqlite_with_interrupt("SQLite inspect", {
                        let p = copy_db.clone();
                        let sid = snapshot_id.clone();
                        let dname = display_name.clone();
                        let spath = trimmed.to_string();
                        move |on_ih| {
                            inspect_sqlite_db_with_interrupt(
                                &p,
                                true,
                                sid,
                                dname,
                                spath,
                                copy_size,
                                copy_has_wal,
                                copy_wal_size,
                                on_ih,
                            )
                        }
                    })
                    .await;

                    match retry_res {
                        Ok(info) => {
                            register_snapshot(
                                &state,
                                snapshot_id,
                                StorageSnapshotEntry {
                                    db_path: copy_db,
                                    temp_guard: Some(Arc::new(TempDirGuard(temp_dir))),
                                    is_temp_snapshot: true,
                                    created_at: std::time::Instant::now(),
                                },
                            )
                            .await;
                            Ok(info)
                        }
                        Err(err) => {
                            let _ = tokio::fs::remove_dir_all(&temp_dir).await;
                            Err(err)
                        }
                    }
                }
            }
        }
    }
}

/// 分页查询指定快照中的表/视图数据（释放全局锁后再进入 `spawn_blocking`）。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn storage_query_sqlite_table(
    state: tauri::State<'_, AppState>,
    snapshot_id: String,
    table_name: String,
    limit: u32,
    offset: u64,
    order_by: Option<String>,
    order_dir: Option<String>,
    filter_text: Option<String>,
) -> Result<SqliteQueryResult, String> {
    let (db_path, is_temp, _lease) = {
        let map = state.storage.storage_snapshots.lock().await;
        let entry = map
            .get(&snapshot_id)
            .ok_or_else(|| "SQLite snapshot expired or not found, please refresh".to_string())?;
        (
            entry.db_path.clone(),
            entry.is_temp_snapshot,
            entry.temp_guard.clone(),
        )
    };
    run_sqlite_with_interrupt("SQLite table query", move |on_ih| {
        let _keep_alive = _lease;
        query_sqlite_table_with_interrupt(
            &db_path,
            is_temp,
            &table_name,
            limit,
            offset,
            order_by.as_deref(),
            order_dir.as_deref(),
            filter_text.as_deref(),
            on_ih,
        )
    })
    .await
}

/// 在指定 SQLite 快照上执行自定义只读 SQL 语句（`SELECT`/`WITH`/`PRAGMA`/`EXPLAIN`），12s 超时自动中断防无限递归 CTE 卡死。
#[tauri::command]
pub async fn storage_exec_sqlite_sql(
    state: tauri::State<'_, AppState>,
    snapshot_id: String,
    sql: String,
    max_rows: Option<u32>,
) -> Result<SqliteQueryResult, String> {
    let (db_path, is_temp, _lease) = {
        let map = state.storage.storage_snapshots.lock().await;
        let entry = map
            .get(&snapshot_id)
            .ok_or_else(|| "SQLite snapshot expired or not found, please refresh".to_string())?;
        (
            entry.db_path.clone(),
            entry.is_temp_snapshot,
            entry.temp_guard.clone(),
        )
    };
    let cap = max_rows.unwrap_or(500) as usize;
    run_sqlite_with_interrupt("SQL query", move |on_ih| {
        let _keep_alive = _lease;
        exec_readonly_sqlite_sql_with_interrupt(&db_path, is_temp, &sql, cap, on_ih)
    })
    .await
}

/// 读取并解析设备端或本地的 `SharedPreferences` XML / Jetpack DataStore 文件。
#[tauri::command]
pub async fn storage_read_kv_file(
    state: tauri::State<'_, AppState>,
    source: StorageOpenSource,
    format: StorageKind,
) -> Result<KvFileContent, String> {
    let (display_name, source_path, bytes) = match source {
        StorageOpenSource::Device {
            serial,
            remote_path,
            run_as_pkg,
        } => {
            if !is_valid_serial(&serial) {
                return Err(format!("Invalid device serial: {serial}"));
            }
            let display_name = extract_display_name(&remote_path);
            let tmp_dir = storage_adb_temp_root_async().await;
            let td_mk = tmp_dir.clone();
            tokio::task::spawn_blocking(move || create_private_dir_sync(&td_mk))
                .await
                .map_err(|e| format!("Failed to create temp dir: {e}"))??;
            let tmp_file = tmp_dir.join(format!(
                "kv_{}_{}_{}",
                chrono::Utc::now().timestamp_millis(),
                super::next_temp_seq(),
                sanitize_storage_filename(&display_name)
            ));
            if let Err(err) = pull_device_file_to_path_internal(
                &state,
                &serial,
                &remote_path,
                &tmp_file,
                run_as_pkg,
                MAX_KV_FILE_BYTES,
            )
            .await
            {
                let _ = tokio::fs::remove_file(&tmp_file).await;
                return Err(err);
            }
            let len = tokio::fs::metadata(&tmp_file)
                .await
                .map(|m| m.len())
                .unwrap_or(0);
            if len > MAX_KV_FILE_BYTES {
                let _ = tokio::fs::remove_file(&tmp_file).await;
                return Err(format!(
                    "File exceeds 8 MiB limit ({:.1} MiB)",
                    len as f64 / (1024.0 * 1024.0)
                ));
            }
            let data = tokio::fs::read(&tmp_file).await;
            let _ = tokio::fs::remove_file(&tmp_file).await;
            let bytes = data.map_err(|e| format!("Failed to read temp file: {e}"))?;
            (display_name, remote_path, bytes)
        }
        StorageOpenSource::Local { local_path } => {
            let trimmed = local_path.trim();
            if trimmed.is_empty() || trimmed.starts_with('-') {
                return Err("Invalid local file path".to_string());
            }
            let path = PathBuf::from(trimmed);
            let display_name = extract_display_name(trimmed);
            let bytes = tokio::task::spawn_blocking(move || {
                crate::logcat_io::read_regular_file_bounded(
                    &path,
                    MAX_KV_FILE_BYTES,
                    "File exceeds 8 MiB limit",
                )
            })
            .await
            .map_err(|e| format!("Read file task failed: {e}"))??;
            (display_name, trimmed.to_string(), bytes)
        }
    };

    let file_size = bytes.len() as u64;
    let dname_for_parse = display_name.clone();
    let (format_str, detected_schema, entries, editable, read_only_reason) =
        tokio::task::spawn_blocking(move || match format {
            StorageKind::SharedPrefs => {
                let items = parse_shared_prefs_xml(&bytes)?;
                let encrypted = is_encrypted_shared_prefs(&items);
                Ok::<_, String>((
                    "shared_prefs".to_string(),
                    "shared_prefs_xml".to_string(),
                    items,
                    !encrypted,
                    if encrypted {
                        Some("encrypted_shared_prefs".to_string())
                    } else {
                        None
                    },
                ))
            }
            StorageKind::Datastore => {
                let (schema, items) = parse_datastore_bytes(&bytes, &dname_for_parse)?;
                let can_edit = schema == "preferences_datastore"
                    && dname_for_parse
                        .to_ascii_lowercase()
                        .ends_with(".preferences_pb");
                Ok((
                    "datastore".to_string(),
                    schema,
                    items,
                    can_edit,
                    if can_edit {
                        None
                    } else {
                        Some("proto_wire_readonly".to_string())
                    },
                ))
            }
            StorageKind::Sqlite => Err("Use storage_open_sqlite for SQLite files".to_string()),
        })
        .await
        .map_err(|e| format!("KV parse task failed: {e}"))??;

    Ok(KvFileContent {
        display_name,
        source_path,
        file_size,
        format: format_str,
        detected_schema,
        entries,
        editable,
        read_only_reason,
    })
}

/// 从设备端拉取 KV 文件原始字节，失败或本地读取失败时显式返回错误（绝不回退空字节绕过加密保护）。
async fn pull_kv_bytes_checked(
    state: &AppState,
    serial: &str,
    norm_remote: &str,
    display_name: &str,
    run_as_pkg: Option<String>,
) -> Result<Vec<u8>, String> {
    let tmp_dir = storage_adb_temp_root_async().await;
    let td_mk = tmp_dir.clone();
    tokio::task::spawn_blocking(move || create_private_dir_sync(&td_mk))
        .await
        .map_err(|e| format!("Failed to create temp dir: {e}"))??;
    let tmp_file = tmp_dir.join(format!(
        "kv_cur_{}_{}_{}",
        chrono::Utc::now().timestamp_millis(),
        super::next_temp_seq(),
        sanitize_storage_filename(display_name)
    ));
    let pull_res = pull_device_file_to_path_internal(
        state,
        serial,
        norm_remote,
        &tmp_file,
        run_as_pkg,
        MAX_KV_FILE_BYTES,
    )
    .await;
    match pull_res {
        Ok(()) => {
            let read_res = tokio::fs::read(&tmp_file).await;
            let _ = tokio::fs::remove_file(&tmp_file).await;
            read_res.map_err(|e| format!("Failed to read pulled KV file: {e}"))
        }
        Err(err) => {
            let _ = tokio::fs::remove_file(&tmp_file).await;
            Err(err)
        }
    }
}

/// KV 两阶段写回的预校验与序列化核心：拒绝加密 SharedPreferences、只读自定义 Proto 与非法值类型。
fn validate_and_serialize_kv_bytes(
    format: StorageKind,
    existing_bytes: &[u8],
    display_name: &str,
    entries: &[KvEntry],
) -> Result<Vec<u8>, String> {
    match format {
        StorageKind::SharedPrefs => {
            let existing = parse_shared_prefs_xml(existing_bytes)?;
            if is_encrypted_shared_prefs(&existing) {
                return Err("EncryptedSharedPreferences cannot be edited".to_string());
            }
            serialize_shared_prefs_xml(entries)
        }
        StorageKind::Datastore => {
            let (schema, _) = parse_datastore_bytes(existing_bytes, display_name)?;
            if schema != "preferences_datastore" {
                return Err("Custom Proto DataStore (.pb) is read-only".to_string());
            }
            let preserved = extract_datastore_raw_bytes(existing_bytes);
            serialize_preferences_datastore(entries, &preserved)
        }
        StorageKind::Sqlite => Err("SQLite databases are read-only".to_string()),
    }
}

/// 按三方 diff 将用户草稿（`draft` 相对 `base` 的增删改）合并到最新底层条目（`current`）上，
/// 防止编辑期间目标应用写入的新键或未修改键在保存时被旧全量快照静默覆写。
fn merge_kv_entries(base: &[KvEntry], draft: &[KvEntry], current: &[KvEntry]) -> Vec<KvEntry> {
    let base_map: HashMap<&str, (&str, &str)> = base
        .iter()
        .map(|e| (e.key.as_str(), (e.value_type.as_str(), e.value.as_str())))
        .collect();
    let draft_map: HashMap<&str, &KvEntry> = draft.iter().map(|e| (e.key.as_str(), e)).collect();

    let mut deleted: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for key in base_map.keys() {
        if !draft_map.contains_key(key) {
            deleted.insert(*key);
        }
    }

    let mut upserted: HashMap<&str, &KvEntry> = HashMap::new();
    for entry in draft {
        let key = entry.key.as_str();
        let changed = match base_map.get(key) {
            Some(&(bt, bv)) => bt != entry.value_type.as_str() || bv != entry.value.as_str(),
            None => true,
        };
        if changed {
            upserted.insert(key, entry);
        }
    }

    let mut merged: Vec<KvEntry> = Vec::with_capacity(current.len() + upserted.len());
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for cur in current {
        let key = cur.key.as_str();
        if deleted.contains(key) {
            continue;
        }
        seen.insert(key);
        if let Some(updated) = upserted.get(key) {
            merged.push((*updated).clone());
        } else {
            merged.push(cur.clone());
        }
    }
    for entry in draft {
        let key = entry.key.as_str();
        if upserted.contains_key(key) && !seen.contains(key) {
            merged.push(entry.clone());
        }
    }
    merged
}

/// 将编辑后的 `SharedPreferences` XML 或 `Preferences DataStore`（`.preferences_pb`）原子写回目标文件。
/// 设备端沙盒文件会先预校验加密锁定与用户输入，再执行 `am force-stop <pkg>` 并重新拉取最终状态做 diff 合并后写回，
/// 写入 `SharedPreferences` 后强制清理 `.bak` 防止重启回滚。
#[tauri::command]
pub async fn storage_write_kv_file(
    state: tauri::State<'_, AppState>,
    source: StorageOpenSource,
    format: StorageKind,
    entries: Vec<KvEntry>,
    restart_app: bool,
    base_entries: Option<Vec<KvEntry>>,
) -> Result<KvFileContent, String> {
    if matches!(format, StorageKind::Sqlite) {
        return Err("SQLite databases are read-only".to_string());
    }

    match source {
        StorageOpenSource::Device {
            serial,
            remote_path,
            run_as_pkg,
        } => {
            if !is_valid_serial(&serial) {
                return Err(format!("Invalid device serial: {serial}"));
            }
            let norm_remote =
                super::device_explorer::normalize_and_validate_device_path(&remote_path)?;
            let lower = norm_remote.to_ascii_lowercase();
            match format {
                StorageKind::SharedPrefs if !lower.ends_with(".xml") => {
                    return Err("SharedPreferences file must end with .xml".to_string());
                }
                StorageKind::Datastore if !lower.ends_with(".preferences_pb") => {
                    return Err("Only .preferences_pb DataStore files are editable".to_string());
                }
                _ => {}
            }
            let adb = state
                .get_adb_path()
                .await
                .ok_or_else(|| "ADB not found".to_string())?;
            let display_name = extract_display_name(&norm_remote);
            let clean_run_as = run_as_pkg
                .as_deref()
                .map(str::trim)
                .filter(|p| is_valid_package_name(p))
                .map(str::to_string);
            let inferred = super::device_explorer::infer_run_as_target(&norm_remote);
            let non_default_user = inferred.as_ref().and_then(|t| t.user_id.clone());
            let pkg = clean_run_as.clone().or_else(|| inferred.map(|t| t.package));

            // 1. 强停前先做只读预校验，避免用户输入非法值或编辑加密文件时无端强杀应用
            let precheck_bytes = pull_kv_bytes_checked(
                &state,
                &serial,
                &norm_remote,
                &display_name,
                clean_run_as.clone(),
            )
            .await?;
            let dname_pre = display_name.clone();
            let entries_pre = entries.clone();
            tokio::task::spawn_blocking(move || {
                let _ = validate_and_serialize_kv_bytes(
                    format,
                    &precheck_bytes,
                    &dname_pre,
                    &entries_pre,
                )?;
                Ok::<_, String>(())
            })
            .await
            .map_err(|e| format!("KV precheck task failed: {e}"))??;

            // 2. 写入前强停目标应用（失败必须阻断写入，防止内存缓存立刻刷盘覆盖结果；多用户/工作资料精确携带 `--user`）
            if let Some(ref p) = pkg {
                let stop_res = if let Some(ref uid) = non_default_user {
                    run_adb_capture_timeout(
                        &adb,
                        &["-s", &serial, "shell", "am", "force-stop", "--user", uid, p],
                        Duration::from_secs(10),
                    )
                    .await
                } else {
                    run_adb_capture_timeout(
                        &adb,
                        &["-s", &serial, "shell", "am", "force-stop", p],
                        Duration::from_secs(10),
                    )
                    .await
                };
                stop_res.map_err(|e| format!("Failed to force-stop {p} before saving: {e}"))?;
            }

            // 3. 强停后再次拉取最新原文件，确保拿取退出刷盘后的最终加密态与 DataStore 原始 `bytes`
            let current_bytes = pull_kv_bytes_checked(
                &state,
                &serial,
                &norm_remote,
                &display_name,
                clean_run_as.clone(),
            )
            .await?;

            let dname_for_ser = display_name.clone();
            let serialized = tokio::task::spawn_blocking(move || match format {
                StorageKind::SharedPrefs => {
                    let existing = parse_shared_prefs_xml(&current_bytes)?;
                    if is_encrypted_shared_prefs(&existing) {
                        return Err("EncryptedSharedPreferences cannot be edited".to_string());
                    }
                    let effective = match base_entries.as_deref() {
                        Some(base) => merge_kv_entries(base, &entries, &existing),
                        None => entries,
                    };
                    serialize_shared_prefs_xml(&effective)
                }
                StorageKind::Datastore => {
                    let (schema, existing) = parse_datastore_bytes(&current_bytes, &dname_for_ser)?;
                    if schema != "preferences_datastore" {
                        return Err("Custom Proto DataStore (.pb) is read-only".to_string());
                    }
                    let effective = match base_entries.as_deref() {
                        Some(base) => merge_kv_entries(base, &entries, &existing),
                        None => entries,
                    };
                    let preserved = extract_datastore_raw_bytes(&current_bytes);
                    serialize_preferences_datastore(&effective, &preserved)
                }
                StorageKind::Sqlite => Err("SQLite databases are read-only".to_string()),
            })
            .await
            .map_err(|e| format!("KV serialize task failed: {e}"))??;

            // 4. 原子写回设备文件
            push_bytes_to_device_file_internal(
                &state,
                &serial,
                &norm_remote,
                clean_run_as.clone(),
                &serialized,
            )
            .await?;

            // 5. 清理 SharedPreferences `.bak` 备份文件，失败时显式报错以免重启静默回滚
            if matches!(format, StorageKind::SharedPrefs) {
                remove_device_file_if_exists_internal(
                    &state,
                    &serial,
                    &format!("{norm_remote}.bak"),
                    clean_run_as,
                )
                .await
                .map_err(|e| format!("Saved file, but failed to remove .bak backup: {e}"))?;
            }

            // 6. 仅在默认用户（user 0）下按选项尝试重启应用，避免在工作资料路径下误启 user 0
            if restart_app
                && non_default_user.is_none()
                && let Some(ref p) = pkg
            {
                let _ = super::actions::launch_app(&adb, &serial, p).await;
            }

            let file_size = serialized.len() as u64;
            let dname_parse = display_name.clone();
            let (format_str, detected_schema, final_entries) =
                tokio::task::spawn_blocking(move || match format {
                    StorageKind::SharedPrefs => {
                        let items = parse_shared_prefs_xml(&serialized)?;
                        Ok::<_, String>((
                            "shared_prefs".to_string(),
                            "shared_prefs_xml".to_string(),
                            items,
                        ))
                    }
                    StorageKind::Datastore => {
                        let (schema, items) = parse_datastore_bytes(&serialized, &dname_parse)?;
                        Ok(("datastore".to_string(), schema, items))
                    }
                    StorageKind::Sqlite => Err("SQLite databases are read-only".to_string()),
                })
                .await
                .map_err(|e| format!("KV re-parse task failed: {e}"))??;

            Ok(KvFileContent {
                display_name,
                source_path: norm_remote,
                file_size,
                format: format_str,
                detected_schema,
                entries: final_entries,
                editable: true,
                read_only_reason: None,
            })
        }
        StorageOpenSource::Local { local_path } => {
            let trimmed = local_path.trim();
            if trimmed.is_empty() || trimmed.starts_with('-') {
                return Err("Invalid local file path".to_string());
            }
            let path = PathBuf::from(trimmed);
            let lower = trimmed.to_ascii_lowercase();
            match format {
                StorageKind::SharedPrefs if !lower.ends_with(".xml") => {
                    return Err("SharedPreferences file must end with .xml".to_string());
                }
                StorageKind::Datastore if !lower.ends_with(".preferences_pb") => {
                    return Err("Only .preferences_pb DataStore files are editable".to_string());
                }
                _ => {}
            }
            let display_name = extract_display_name(trimmed);
            let dname_ser = display_name.clone();
            let source_path = trimmed.to_string();
            let (file_size, format_str, detected_schema, final_entries) =
                tokio::task::spawn_blocking(
                    move || -> Result<(u64, String, String, Vec<KvEntry>), String> {
                        let current_bytes = crate::logcat_io::read_regular_file_bounded(
                            &path,
                            MAX_KV_FILE_BYTES,
                            "File exceeds 8 MiB limit",
                        )?;
                        let serialized = match format {
                            StorageKind::SharedPrefs => {
                                let existing = parse_shared_prefs_xml(&current_bytes)?;
                                if is_encrypted_shared_prefs(&existing) {
                                    return Err(
                                        "EncryptedSharedPreferences cannot be edited".to_string()
                                    );
                                }
                                let effective = match base_entries.as_deref() {
                                    Some(base) => merge_kv_entries(base, &entries, &existing),
                                    None => entries,
                                };
                                serialize_shared_prefs_xml(&effective)?
                            }
                            StorageKind::Datastore => {
                                let (schema, existing) =
                                    parse_datastore_bytes(&current_bytes, &dname_ser)?;
                                if schema != "preferences_datastore" {
                                    return Err(
                                        "Custom Proto DataStore (.pb) is read-only".to_string()
                                    );
                                }
                                let effective = match base_entries.as_deref() {
                                    Some(base) => merge_kv_entries(base, &entries, &existing),
                                    None => entries,
                                };
                                let preserved = extract_datastore_raw_bytes(&current_bytes);
                                serialize_preferences_datastore(&effective, &preserved)?
                            }
                            StorageKind::Sqlite => {
                                return Err("SQLite databases are read-only".to_string());
                            }
                        };
                        // 同目录保留原文件名加唯一后缀，避免同名不同扩展名 KV 并发写入冲突
                        let file_name = path
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_else(|| "kv".to_string());
                        let tmp_path = path.with_file_name(format!(
                            ".{file_name}.lc_tmp.{}.{}",
                            std::process::id(),
                            super::next_temp_seq()
                        ));
                        if let Err(e) = std::fs::write(&tmp_path, &serialized) {
                            let _ = std::fs::remove_file(&tmp_path);
                            return Err(format!("Failed to write temp file: {e}"));
                        }
                        // 针对 Windows 杀软或索引器短暂占用文件做最多 3 次短退避重试
                        let mut rename_err = None;
                        for attempt in 0..3 {
                            match std::fs::rename(&tmp_path, &path) {
                                Ok(()) => {
                                    rename_err = None;
                                    break;
                                }
                                Err(e) => {
                                    rename_err = Some(e);
                                    if attempt < 2 {
                                        std::thread::sleep(Duration::from_millis(
                                            50 * (attempt as u64 + 1),
                                        ));
                                    }
                                }
                            }
                        }
                        if let Some(e) = rename_err {
                            let _ = std::fs::remove_file(&tmp_path);
                            return Err(format!("Failed to replace file: {e}"));
                        }
                        let size = serialized.len() as u64;
                        match format {
                            StorageKind::SharedPrefs => Ok((
                                size,
                                "shared_prefs".to_string(),
                                "shared_prefs_xml".to_string(),
                                parse_shared_prefs_xml(&serialized)?,
                            )),
                            StorageKind::Datastore => {
                                let (schema, items) =
                                    parse_datastore_bytes(&serialized, &dname_ser)?;
                                Ok((size, "datastore".to_string(), schema, items))
                            }
                            StorageKind::Sqlite => {
                                Err("SQLite databases are read-only".to_string())
                            }
                        }
                    },
                )
                .await
                .map_err(|e| format!("KV write task failed: {e}"))??;

            Ok(KvFileContent {
                display_name,
                source_path,
                file_size,
                format: format_str,
                detected_schema,
                entries: final_entries,
                editable: true,
                read_only_reason: None,
            })
        }
    }
}

/// 存储检查器导出上限（20 MiB）。
const MAX_STORAGE_EXPORT_BYTES: usize = 20 * 1024 * 1024;

/// 导出存储检查器查询结果到 `.csv` 或 `.json` 文件（CSV 自动前置 UTF-8 BOM 方便 Excel 正确识别中文）。
#[tauri::command]
pub async fn storage_export_file(file_path: String, content: String) -> Result<(), String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err("Invalid export path".to_string());
    }
    if content.len() > MAX_STORAGE_EXPORT_BYTES {
        return Err("Export content exceeds 20 MiB limit".to_string());
    }
    let path = PathBuf::from(trimmed);
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if ext != "csv" && ext != "json" {
        return Err("Only .csv or .json export paths are allowed".to_string());
    }
    tokio::task::spawn_blocking(move || {
        if ext == "json" {
            let _: serde_json::Value = serde_json::from_str(&content)
                .map_err(|e| format!("Invalid JSON export content: {e}"))?;
            std::fs::write(&path, content).map_err(|e| format!("Failed to write file: {e}"))
        } else {
            let payload = if content.starts_with('\u{feff}') {
                content
            } else {
                format!("\u{feff}{content}")
            };
            std::fs::write(&path, payload).map_err(|e| format!("Failed to write file: {e}"))
        }
    })
    .await
    .map_err(|e| format!("Export file task failed: {e}"))?
}

/// 应用退出或存储窗口关闭时异步清理所有 SQLite 快照临时目录（持有租约的在途查询完成后自动删除）。
pub async fn cleanup_storage_snapshots_async(state: &AppState) {
    let drained: Vec<_> = {
        let mut map = state.storage.storage_snapshots.lock().await;
        map.drain().map(|(_, entry)| entry).collect()
    };
    if !drained.is_empty() {
        let _ = tokio::task::spawn_blocking(move || drop(drained)).await;
    }
}

/// 应用退出时清理当前进程专属的应用存储检查器临时根目录（覆盖本地与已初始化的 ADB ASCII 两个目录）。
pub fn cleanup_storage_temp_dir_on_exit() {
    let local = storage_local_temp_root();
    if local.exists() {
        let _ = std::fs::remove_dir_all(&local);
    }
    if let Some(base) = super::cached_ascii_pull_temp_dir_if_initialized() {
        let adb_dir = base.join(format!("logcat-studio-storage-{}", std::process::id()));
        if adb_dir.exists() {
            let _ = std::fs::remove_dir_all(&adb_dir);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 确保存储检查器列目录 Future 保持小体积，防范 Windows 1 MB 默认线程栈溢出。
    #[test]
    fn test_storage_list_future_stays_small() {
        let state = AppState::new();
        let fut = list_device_dir_internal(
            &state,
            "emulator-5554",
            "/data/data/com.example.app/databases",
            Some("com.example.app".to_string()),
        );
        assert!(
            std::mem::size_of_val(&fut) < 8 * 1024,
            "list_device_dir_internal future too large: {}",
            std::mem::size_of_val(&fut)
        );
    }

    /// 验证只读源 `.db` 与 `-wal` 拷贝到临时快照目录后会清除只读属性且可正常删除。
    #[test]
    fn test_copy_local_sqlite_clears_readonly() {
        let root = std::env::temp_dir().join(format!(
            "logcat_studio_ro_copy_{}_{}",
            std::process::id(),
            super::next_temp_seq()
        ));
        let src_dir = root.join("src");
        let dst_dir = root.join("dst");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&src_dir).unwrap();

        let src_db = src_dir.join("test.db");
        let src_wal = src_dir.join("test.db-wal");
        let src_journal = src_dir.join("test.db-journal");
        std::fs::write(&src_db, b"SQLite format 3\0").unwrap();
        std::fs::write(&src_wal, b"wal-bytes").unwrap();
        std::fs::write(&src_journal, b"journal-bytes").unwrap();

        for p in [&src_db, &src_wal, &src_journal] {
            let mut perms = std::fs::metadata(p).unwrap().permissions();
            perms.set_readonly(true);
            std::fs::set_permissions(p, perms).unwrap();
        }

        let (dst_db, _, has_wal, _) = copy_local_sqlite_to_temp(&src_db, &dst_dir).unwrap();
        let dst_wal = PathBuf::from(format!("{}-wal", dst_db.to_string_lossy()));
        let dst_journal = PathBuf::from(format!("{}-journal", dst_db.to_string_lossy()));
        assert!(has_wal);
        assert!(dst_journal.is_file());
        assert!(!std::fs::metadata(&dst_db).unwrap().permissions().readonly());
        assert!(
            !std::fs::metadata(&dst_wal)
                .unwrap()
                .permissions()
                .readonly()
        );
        assert!(
            !std::fs::metadata(&dst_journal)
                .unwrap()
                .permissions()
                .readonly()
        );

        // 清理临时目录（Unix/Windows 均先恢复源文件可写位以便完整回收测试目录）
        ensure_owner_writable(&src_db);
        ensure_owner_writable(&src_wal);
        ensure_owner_writable(&src_journal);
        std::fs::remove_dir_all(&dst_dir).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// 验证 SQLite 中断超时机制可及时终止无限递归 CTE 查询，不阻塞线程池。
    #[tokio::test]
    async fn test_run_sqlite_with_interrupt_aborts_runaway_recursive_cte() {
        let dir = std::env::temp_dir().join(format!(
            "logcat_studio_sqlite_timeout_{}_{}",
            std::process::id(),
            super::next_temp_seq()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("cte.db");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY);", [])
                .unwrap();
        }
        let db_for_task = db_path.clone();
        let res = run_sqlite_with_interrupt_timeout(
            "SQL query",
            Duration::from_millis(80),
            move |on_ih| {
                exec_readonly_sqlite_sql_with_interrupt(
                    &db_for_task,
                    true,
                    "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT count(*) FROM cnt;",
                    100,
                    on_ih,
                )
            },
        )
        .await;
        let err = res.expect_err("runaway recursive CTE should be interrupted on timeout");
        assert!(err.contains("timed out"), "unexpected error: {err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 验证 KV 两阶段写回预校验：阻止编辑 EncryptedSharedPreferences 与非法数值，放行合法 XML 序列化。
    #[test]
    fn test_kv_two_phase_precheck_blocks_encrypted_prefs_and_invalid_values() {
        let encrypted_xml = br#"<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
<map>
    <string name="__androidx_security_crypto_encrypted_prefs_key_keyset__">abc</string>
</map>"#;
        let err = validate_and_serialize_kv_bytes(
            StorageKind::SharedPrefs,
            encrypted_xml,
            "secret.xml",
            &[KvEntry {
                key: "k".into(),
                value_type: "string".into(),
                value: "v".into(),
            }],
        )
        .unwrap_err();
        assert!(err.contains("EncryptedSharedPreferences"));

        let normal_xml = br#"<?xml version='1.0' encoding='utf-8' standalone='yes' ?><map><int name="n" value="1" /></map>"#;
        assert!(
            validate_and_serialize_kv_bytes(
                StorageKind::SharedPrefs,
                normal_xml,
                "prefs.xml",
                &[KvEntry {
                    key: "n".into(),
                    value_type: "int".into(),
                    value: "not-an-int".into(),
                }],
            )
            .is_err()
        );

        let bytes = validate_and_serialize_kv_bytes(
            StorageKind::SharedPrefs,
            normal_xml,
            "prefs.xml",
            &[KvEntry {
                key: "n".into(),
                value_type: "int".into(),
                value: "42".into(),
            }],
        )
        .unwrap();
        let reparsed = parse_shared_prefs_xml(&bytes).unwrap();
        assert_eq!(reparsed.len(), 1);
        assert_eq!(reparsed[0].value, "42");
    }

    #[test]
    fn test_merge_kv_entries_preserves_concurrent_changes() {
        let kv = |k: &str, t: &str, v: &str| KvEntry {
            key: k.to_string(),
            value_type: t.to_string(),
            value: v.to_string(),
        };
        let base = vec![
            kv("keep", "string", "old"),
            kv("edit", "int", "1"),
            kv("del", "boolean", "true"),
        ];
        let draft = vec![
            kv("keep", "string", "old"),
            kv("edit", "int", "2"),
            kv("added", "string", "hi"),
        ];
        let current = vec![
            kv("keep", "string", "updated_by_app"),
            kv("edit", "int", "1"),
            kv("del", "boolean", "true"),
            kv("new_by_app", "long", "99"),
        ];
        let merged = merge_kv_entries(&base, &draft, &current);
        assert_eq!(merged.len(), 4);
        assert_eq!(merged[0].value, "updated_by_app");
        assert_eq!(merged[1].value, "2");
        assert_eq!(merged[2].key, "new_by_app");
        assert_eq!(merged[3].key, "added");
    }
}
