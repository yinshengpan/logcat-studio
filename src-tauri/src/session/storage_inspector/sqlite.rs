//! 应用存储检查器 SQLite 只读快照管理、中断超时保护与分页/SQL 查询模块。

use super::*;

/// 确保临时快照副本对当前所有者可写（防止 Windows NTFS 只读源文件拷贝后无法重放 `-wal` 或删除目录）。
pub(super) fn ensure_owner_writable(path: &Path) {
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
pub(super) fn copy_local_sqlite_to_temp(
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
    .ok();
    if let Some(ref s) = out
        && let Some(fp) = is_valid_fp(s)
    {
        return Some(fp);
    }
    if let Some(su_mode) = state.get_android_su_mode(&adb, serial).await {
        let su_cmd = wrap_su_command(&inner, su_mode);
        let su_out = run_adb_capture_timeout(
            &adb,
            &["-s", serial, "shell", &su_cmd],
            Duration::from_secs(4),
        )
        .await
        .ok()?;
        return is_valid_fp(&su_out);
    }
    None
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
pub(super) async fn run_sqlite_with_interrupt_timeout<T, F>(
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
            let serial = super::driver::PlatformDriver::require_android_serial(&serial)?;
            let display_name = extract_display_name(&remote_path);
            let safe_name = sanitize_storage_filename(&display_name);
            let temp_dir = storage_local_temp_root().join(&snapshot_id);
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
