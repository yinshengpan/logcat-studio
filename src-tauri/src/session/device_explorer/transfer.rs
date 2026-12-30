//! 设备文件流式拉取、上传、原子落盘与 `shell -T` 二进制通道探测子模块。

use super::*;

/// 供 `storage_inspector` 复用的内部单文件拉取入口（复用 `run-as` / Root 透明回退与 `shell -T` 二进制无损传输，并强制流式上限）。
pub(in crate::session) async fn pull_device_file_to_path_internal(
    state: &AppState,
    serial: &str,
    remote_path: &str,
    local_path: &Path,
    run_as_pkg: Option<String>,
    max_bytes: u64,
) -> Result<(), String> {
    if !is_valid_serial(serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let explicit_pkg = validate_optional_run_as(run_as_pkg)?;
    let norm_remote = normalize_and_validate_device_path(remote_path)?;
    let target = resolve_run_as_target(explicit_pkg, &norm_remote);
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let target_str = local_path.to_string_lossy().to_string();

    if let Some(ref run_as_target) = target {
        let direct_cat = format!("cat {}", shell_single_quote(&norm_remote));
        let remote_cmd = wrap_shell_cmd(direct_cat.clone(), Some(run_as_target));
        let use_shell_t = is_shell_t_binary_safe_cached(state, &adb, serial).await;
        match stream_pull_once(
            &adb,
            serial,
            &norm_remote,
            Some(run_as_target),
            &remote_cmd,
            local_path,
            use_shell_t,
            max_bytes,
        )
        .await
        {
            Ok(()) => return Ok(()),
            Err(err) => {
                if is_run_as_fallback_err(&err) {
                    if check_remote_file_size_limit(&adb, serial, &norm_remote, max_bytes)
                        .await
                        .is_ok()
                    {
                        match direct_adb_pull(&adb, serial, &norm_remote, &target_str, false).await
                        {
                            Ok(()) => {
                                let pulled_len = tokio::fs::metadata(local_path)
                                    .await
                                    .map(|m| m.len())
                                    .unwrap_or(0);
                                if pulled_len > max_bytes {
                                    let _ = tokio::fs::remove_file(local_path).await;
                                    return Err(format!(
                                        "File exceeds {:.0} MiB transfer limit",
                                        max_bytes as f64 / (1024.0 * 1024.0)
                                    ));
                                }
                                return Ok(());
                            }
                            Err(pull_err) => {
                                let lower = pull_err.to_ascii_lowercase();
                                if lower.contains("no such file")
                                    || lower.contains("does not exist")
                                    || lower.contains("not found")
                                    || lower.contains("cannot stat")
                                {
                                    return Err(pull_err);
                                }
                            }
                        }
                    }
                    if let Some(su_mode) = state.get_android_su_mode(&adb, serial).await {
                        let su_cmd = wrap_su_command(&direct_cat, su_mode);
                        if stream_pull_once(
                            &adb,
                            serial,
                            &norm_remote,
                            None,
                            &su_cmd,
                            local_path,
                            use_shell_t,
                            max_bytes,
                        )
                        .await
                        .is_ok()
                        {
                            return Ok(());
                        }
                    }
                }
                return Err(format_run_as_error(err, Some(&run_as_target.package)));
            }
        }
    }

    check_remote_file_size_limit(&adb, serial, &norm_remote, max_bytes).await?;
    direct_adb_pull(&adb, serial, &norm_remote, &target_str, false).await?;
    let pulled_len = tokio::fs::metadata(local_path)
        .await
        .map(|m| m.len())
        .unwrap_or(0);
    if pulled_len > max_bytes {
        let _ = tokio::fs::remove_file(local_path).await;
        return Err(format!(
            "File exceeds {:.0} MiB transfer limit",
            max_bytes as f64 / (1024.0 * 1024.0)
        ));
    }
    Ok(())
}

/// 在目标文件同级目录生成临时下载文件路径，成功后原子重命名，避免失败时误删用户已有本地文件。
fn build_atomic_part_path(target_path: &Path) -> PathBuf {
    let parent = target_path.parent().unwrap_or_else(|| Path::new("."));
    parent.join(format!(
        ".logcat_studio_pull_{}_{}_{}.part",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default(),
        super::next_temp_seq()
    ))
}

/// 将临时 `.part` 文件原子替换到目标路径（Rust `rename` 在 Windows 上已启用 `MOVEFILE_REPLACE_EXISTING`）。
/// 绝不主动删除已有目标文件；针对杀毒软件/索引器短暂占用 `.part` 的情况做最多 3 次短退避重试。
async fn commit_atomic_part_file(part_path: &Path, target_path: &Path) -> Result<(), String> {
    let mut last_err = String::new();
    for attempt in 0..3 {
        match tokio::fs::rename(part_path, target_path).await {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = e.to_string();
                if attempt < 2 {
                    tokio::time::sleep(Duration::from_millis(50 * (attempt as u64 + 1))).await;
                }
            }
        }
    }
    Err(format!("Failed to finalize file: {last_err}"))
}

/// 探测当前设备与 `adb` 的 `shell -T` 是否保持二进制无损（不将 `\n` 改写为 `\r\n`）。
///
/// 返回 `Some(true)` 表示支持 `shell_v2` 无损通道，`Some(false)` 表示确认回退 legacy PTY，
/// `None` 表示瞬态超时/拉起失败（不应写入缓存，避免污染后续请求）。
async fn probe_shell_t_binary_safe(adb: &Path, serial: &str) -> Option<bool> {
    match run_adb_raw_timeout(
        adb,
        &["-s", serial, "shell", "-T", "printf 'A\\nB'"],
        Duration::from_secs(4),
        256,
    )
    .await
    {
        Ok((status, out, err, _)) => {
            if status.success() && out == b"A\nB" {
                return Some(true);
            }
            if out == b"A\r\nB" {
                return Some(false);
            }
            let combined = format!(
                "{} {}",
                String::from_utf8_lossy(&out),
                String::from_utf8_lossy(&err)
            )
            .to_ascii_lowercase();
            // 仅在确认是 `-T` 不受支持或 legacy PTY 输出时缓存 `false`，避免离线/未授权等瞬态错误永久污染缓存
            if combined.contains("device offline")
                || combined.contains("device not found")
                || combined.contains("no devices")
                || combined.contains("unauthorized")
                || combined.contains("still authorizing")
                || combined.contains("closed")
            {
                return None;
            }
            if combined.contains("unknown option")
                || combined.contains("invalid option")
                || combined.contains("usage:")
                || out.contains(&b'\r')
            {
                return Some(false);
            }
            None
        }
        Err(_) => None,
    }
}

/// 读取或探测并按 `(adb_path, serial)` 缓存 `shell -T` 二进制通道支持能力。
pub(in crate::session) async fn is_shell_t_binary_safe_cached(
    state: &AppState,
    adb: &Path,
    serial: &str,
) -> bool {
    let key = (adb.to_path_buf(), serial.to_string());
    if let Some(cached) = state.adb.shell_t_cache.lock().await.get(&key).copied() {
        return cached;
    }
    let probed = probe_shell_t_binary_safe(adb, serial).await;
    if let Some(val) = probed {
        let mut cache = state.adb.shell_t_cache.lock().await;
        if cache.len() > 128 {
            cache.clear();
        }
        cache.insert(key, val);
        return val;
    }
    false
}

/// 在旧版 `adb shell` / legacy PTY 路径上执行 O(1) 可读普通文件探测，
/// 避免 `cat >/dev/null` 全量读盘超时或把合并到 `stdout` 的 `run-as` 错误文本当作文件内容。
pub(super) async fn probe_readable_regular_file(
    adb: &Path,
    serial: &str,
    norm_remote: &str,
    run_as_target: Option<&RunAsTarget>,
) -> Result<(), String> {
    let quoted_path = shell_single_quote(norm_remote);
    // 严格要求普通文件（`test -f`）且可读（`test -r`），拒绝 FIFO/socket/设备节点；
    // `run-as` 下必须包裹 `sh -c '...'`，防止 `if` 作为可执行文件失败或被外层 shell 拆解。
    let probe_inner = format!(
        "if ! test -e {quoted_path}; then echo __LOGCAT_PULL_MISSING__; elif test -f {quoted_path} && test -r {quoted_path}; then echo __LOGCAT_PULL_OK__; else echo __LOGCAT_PULL_ERR__; fi"
    );
    let probe_cmd = match run_as_target {
        Some(target) => format!(
            "{} sh -c {}",
            run_as_prefix(target),
            shell_single_quote(&probe_inner)
        ),
        None => probe_inner,
    };
    let (st, out_bytes, err_bytes, _) = run_adb_raw_timeout(
        adb,
        &["-s", serial, "shell", &probe_cmd],
        Duration::from_secs(10),
        8 * 1024,
    )
    .await?;
    let out_str = String::from_utf8_lossy(&out_bytes);
    let err_str = String::from_utf8_lossy(&err_bytes);
    if out_str.contains("__LOGCAT_PULL_MISSING__") {
        return Err("No such file or directory".to_string());
    }
    if !st.success() || !out_str.contains("__LOGCAT_PULL_OK__") {
        let combined = format!(
            "{}\n{}",
            err_str.trim(),
            out_str
                .replace("__LOGCAT_PULL_ERR__", "")
                .replace("__LOGCAT_PULL_MISSING__", "")
                .trim()
        )
        .trim()
        .to_string();
        return Err(if combined.is_empty() {
            format!("File access failed ({st})")
        } else {
            combined
        });
    }
    Ok(())
}

/// 生成保留 Unicode 名称的 Windows 目录名清洗结果（仅替换 NTFS 非法字符、控制字符与尾部点/空格）。
fn sanitize_windows_dirname(name: &str) -> String {
    let mut cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    cleaned = cleaned.trim_end_matches(['.', ' ']).to_string();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "item".to_string()
    } else {
        cleaned
    }
}

/// 递归复制目录树到目标位置（用于 Windows 中文路径下 `adb pull` 目录的 ASCII 临时目录兜底）。
pub(super) fn copy_dir_all(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| format!("Failed to create target dir: {e}"))?;
    let entries = std::fs::read_dir(src).map_err(|e| format!("Failed to read temp dir: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("Failed to read temp dir entry: {e}"))?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let file_type = entry
            .file_type()
            .map_err(|e| format!("Failed to inspect temp entry: {e}"))?;
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            copy_dir_all(&from, &to)?;
        } else {
            std::fs::copy(&from, &to).map_err(|e| format!("Failed to copy pulled file: {e}"))?;
        }
    }
    Ok(())
}

/// 通过 `adb shell -T`（或 legacy PTY 设备自动回退 `adb exec-out`）流式拉取单个文件到临时 `.part`，
/// 确认远端退出码 `0` 后再原子替换目标文件。
#[allow(clippy::too_many_arguments)]
async fn stream_pull_once(
    adb: &Path,
    serial: &str,
    norm_remote: &str,
    run_as_target: Option<&RunAsTarget>,
    remote_cmd: &str,
    target_path: &Path,
    use_shell_t: bool,
    max_bytes: u64,
) -> Result<(), String> {
    let use_exec_out = !use_shell_t;
    if use_exec_out {
        probe_readable_regular_file(adb, serial, norm_remote, run_as_target).await?;
    }

    let part_path = build_atomic_part_path(target_path);
    let mut cmd = Command::new(adb);
    if use_exec_out {
        cmd.args(["-s", serial, "exec-out", remote_cmd]);
    } else {
        cmd.args(["-s", serial, "shell", "-T", remote_cmd]);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start pull stream: {e}"))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture device stdout".to_string())?;
    let stderr_task = spawn_stderr_drain(child.stderr.take());

    let mut file = match tokio::fs::File::create(&part_path).await {
        Ok(f) => f,
        Err(e) => {
            let _ = child.kill().await;
            let _ = finish_stderr_drain(stderr_task).await;
            return Err(format!("Failed to create temp file: {e}"));
        }
    };

    let copy_res = tokio::time::timeout(Duration::from_secs(120), async {
        let mut total = 0u64;
        // 改用堆缓冲，避免 async 状态机跨 .await 持有 32 KiB 栈数组导致 Windows 1 MB 默认线程栈溢出
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = stdout
                .read(&mut buf)
                .await
                .map_err(|e| format!("Pull stream read error: {e}"))?;
            if n == 0 {
                break;
            }
            total = total.saturating_add(n as u64);
            if total > max_bytes {
                return Err(format!(
                    "File exceeds {:.0} MiB transfer limit",
                    max_bytes as f64 / (1024.0 * 1024.0)
                ));
            }
            file.write_all(&buf[..n])
                .await
                .map_err(|e| format!("Failed to write local file: {e}"))?;
        }
        file.flush()
            .await
            .map_err(|e| format!("Failed to flush local file: {e}"))?;
        Ok::<(), String>(())
    })
    .await;

    drop(file);
    match copy_res {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            let _ = child.kill().await;
            let _ = finish_stderr_drain(stderr_task).await;
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(e);
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = finish_stderr_drain(stderr_task).await;
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err("Pull timed out (120s)".to_string());
        }
    }

    let status = match tokio::time::timeout(Duration::from_secs(10), child.wait()).await {
        Ok(Ok(st)) => st,
        Ok(Err(e)) => {
            let _ = finish_stderr_drain(stderr_task).await;
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(format!("Failed to wait pull process: {e}"));
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = finish_stderr_drain(stderr_task).await;
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err("Pull wait timed out".to_string());
        }
    };
    let err_buf = finish_stderr_drain(stderr_task).await;
    if !status.success() {
        let _ = tokio::fs::remove_file(&part_path).await;
        let err_str = String::from_utf8_lossy(&err_buf).trim().to_string();
        return Err(if err_str.is_empty() {
            format!("Pull failed ({status})")
        } else {
            err_str
        });
    }

    if let Err(e) = commit_atomic_part_file(&part_path, target_path).await {
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(e);
    }
    Ok(())
}

/// 直接执行 `adb pull`，在 Windows 非 ASCII 本地目标路径（单文件或目录）下自动启用 ASCII 临时目录兜底。
async fn direct_adb_pull(
    adb: &Path,
    serial: &str,
    norm_remote: &str,
    target_str: &str,
    is_dir: bool,
) -> Result<(), String> {
    if !is_dir {
        return super::adb_pull_file_with_ascii_fallback(
            adb,
            serial,
            norm_remote,
            target_str,
            Duration::from_secs(120),
            "logcat_studio_fs",
            ".tmp",
        )
        .await;
    }
    // 必须在首次 `adb pull` 前记录目标目录是否已存在，避免失败创建的空目录误改变兜底落盘层级
    let dst_existed_as_dir = tokio::fs::metadata(target_str)
        .await
        .is_ok_and(|m| m.is_dir());
    match run_adb_capture_timeout(
        adb,
        &["-s", serial, "pull", norm_remote, target_str],
        Duration::from_secs(120),
    )
    .await
    {
        Ok(_) => Ok(()),
        Err(first_err) => {
            if !cfg!(target_os = "windows")
                || target_str.is_ascii()
                || !super::should_retry_ascii_temp_path(&first_err)
            {
                return Err(first_err);
            }
            let seq = super::next_temp_seq();
            let tmp_parent = super::select_ascii_pull_temp_dir_async()
                .await
                .join(format!(
                    "logcat_studio_fs_dir_{}_{}_{}",
                    std::process::id(),
                    chrono::Utc::now().timestamp_millis(),
                    seq
                ));
            if tokio::fs::create_dir_all(&tmp_parent).await.is_err() {
                return Err(first_err);
            }
            let tmp_item = tmp_parent.join("item");
            let tmp_str = tmp_item.to_string_lossy().to_string();
            if let Err(retry_err) = run_adb_capture_timeout(
                adb,
                &["-s", serial, "pull", norm_remote, &tmp_str],
                Duration::from_secs(120),
            )
            .await
            {
                let _ = tokio::fs::remove_dir_all(&tmp_parent).await;
                return Err(format!("{first_err} (ASCII fallback failed: {retry_err})"));
            }
            let dst = PathBuf::from(target_str);
            let remote_base = norm_remote
                .rsplit('/')
                .find(|s| !s.is_empty())
                .unwrap_or("item")
                .to_string();
            tokio::task::spawn_blocking(move || {
                // 对齐 `adb pull` 语义：目标目录已存在时拉入其子目录（保留 Unicode 名称），否则写入目标目录本身
                let effective_dst = if dst_existed_as_dir {
                    dst.join(sanitize_windows_dirname(&remote_base))
                } else {
                    dst
                };
                let res = copy_dir_all(&tmp_item, &effective_dst);
                let _ = std::fs::remove_dir_all(&tmp_parent);
                res
            })
            .await
            .map_err(|e| format!("Save dir task failed: {e}"))??;
            Ok(())
        }
    }
}

/// 将设备文件拉取到本地路径（`local_path` 为 `None` 时自动保存到临时目录供 Logcat/Xlog 快速打开）。
#[tauri::command]
pub async fn adb_fs_pull(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    serial: String,
    remote_path: String,
    local_path: Option<String>,
    is_dir: bool,
    run_as_pkg: Option<String>,
) -> Result<String, String> {
    use crate::session::driver::{DevicePlatformDriver, FsOptions, PlatformDriver};
    let clean_local_path = match local_path
        .as_deref()
        .map(|s| crate::adb::strip_windows_verbatim_prefix_str(s.trim()))
        .filter(|s| !s.is_empty())
    {
        Some(p) => {
            if p.starts_with('-') {
                return Err("Invalid local save path".to_string());
            }
            let target = PathBuf::from(p);
            let blocked_dirs = crate::session::io::collect_app_blocked_dirs(&app);
            let check_target = target.clone();
            tokio::task::spawn_blocking(move || {
                crate::session::io::validate_user_file_path_not_in_blocked_dirs(
                    &check_target,
                    &blocked_dirs,
                )
            })
            .await
            .map_err(|e| format!("Failed to validate save path: {e}"))??;
            Some(p.to_string())
        }
        None => None,
    };
    let (drv, id) = PlatformDriver::resolve(&state, &serial)?;
    drv.fs_pull(
        &state,
        &id,
        &remote_path,
        clean_local_path,
        is_dir,
        FsOptions {
            run_as_pkg: run_as_pkg.as_deref(),
        },
    )
    .await
}

/// Android（ADB）拉取文件或目录实现（供 `AndroidDeviceDriver::fs_pull` 统一调用）。
pub(in crate::session) async fn android_fs_pull(
    state: &AppState,
    serial: &str,
    remote_path: &str,
    local_path: Option<String>,
    is_dir: bool,
    run_as_pkg: Option<&str>,
) -> Result<String, String> {
    let explicit_pkg = validate_optional_run_as(run_as_pkg.map(str::to_string))?;
    let has_explicit = explicit_pkg.is_some();
    let norm_remote = normalize_and_validate_device_path(remote_path)?;
    let target = resolve_run_as_target(explicit_pkg, &norm_remote);
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let target_path = match local_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(p) => {
            if p.starts_with('-') {
                return Err("Invalid local save path".to_string());
            }
            PathBuf::from(p)
        }
        None => {
            let base_name = norm_remote.rsplit('/').next().unwrap_or("device_file");
            let safe = sanitize_explorer_filename(base_name);
            let dir = super::select_ascii_pull_temp_dir_async()
                .await
                .join(format!("logcat-studio-explorer-{}", std::process::id()));
            let dir_mk = dir.clone();
            tokio::task::spawn_blocking(move || super::create_private_dir_sync(&dir_mk))
                .await
                .map_err(|e| format!("Failed to create temp dir: {e}"))??;
            dir.join(format!(
                "{}_{}_{safe}",
                chrono::Utc::now().timestamp_millis(),
                super::next_temp_seq()
            ))
        }
    };
    let target_str = target_path.to_string_lossy().to_string();

    if let Some(ref run_as_target) = target {
        if is_dir {
            if !has_explicit
                && direct_adb_pull(&adb, serial, &norm_remote, &target_str, true)
                    .await
                    .is_ok()
            {
                return Ok(target_str);
            }
            return Err("ERR_CODE:RUN_AS_DIR_PULL_UNSUPPORTED".to_string());
        }
        let direct_cat = format!("cat {}", shell_single_quote(&norm_remote));
        let remote_cmd = wrap_shell_cmd(direct_cat.clone(), Some(run_as_target));
        let use_shell_t = is_shell_t_binary_safe_cached(state, &adb, serial).await;
        match stream_pull_once(
            &adb,
            serial,
            &norm_remote,
            Some(run_as_target),
            &remote_cmd,
            &target_path,
            use_shell_t,
            MAX_RUN_AS_TRANSFER_BYTES,
        )
        .await
        {
            Ok(()) => return Ok(target_str),
            Err(err) => {
                if !has_explicit && is_run_as_fallback_err(&err) {
                    if direct_adb_pull(&adb, serial, &norm_remote, &target_str, false)
                        .await
                        .is_ok()
                    {
                        return Ok(target_str);
                    }
                    if let Some(su_mode) = state.get_android_su_mode(&adb, serial).await {
                        let su_cmd = wrap_su_command(&direct_cat, su_mode);
                        if stream_pull_once(
                            &adb,
                            serial,
                            &norm_remote,
                            None,
                            &su_cmd,
                            &target_path,
                            use_shell_t,
                            MAX_RUN_AS_TRANSFER_BYTES,
                        )
                        .await
                        .is_ok()
                        {
                            return Ok(target_str);
                        }
                    }
                }
                return Err(format_run_as_error(err, Some(&run_as_target.package)));
            }
        }
    }

    direct_adb_pull(&adb, serial, &norm_remote, &target_str, is_dir).await?;
    Ok(target_str)
}

/// 通过 `adb push` 上传本地文件，Windows 非 ASCII 源路径失败时自动经 ASCII 临时文件回退。
async fn direct_adb_push(
    adb: &Path,
    serial: &str,
    src_path: &Path,
    src_trimmed: &str,
    remote_target: &str,
) -> Result<(), String> {
    let args = ["-s", serial, "push", src_trimmed, remote_target];
    super::adb_transfer_local_file_with_ascii_fallback(
        adb,
        &args,
        3,
        src_path,
        Duration::from_secs(120),
        "logcat_studio_push",
        ".tmp",
    )
    .await
    .map(|_| ())
}

/// `run-as` 流式上传数据源：本地文件路径或内存字节切片。
enum RunAsPushSource<'a> {
    File(&'a Path),
    Bytes(&'a [u8]),
}

/// `run-as` 流式上传失败类型：区分可回退至 `adb push` / Root 中转的错误与不可回退的致命错误。
enum RunAsPushError {
    FallbackEligible(String),
    Fatal(String),
}

/// 通过 `adb shell -T <run-as 写入命令>` 流式写入本地文件或内存字节，
/// 统一处理写入超时、`BrokenPipe` 下优先收集子进程真实 `stderr` 以及可回退判定。
async fn push_via_run_as_stream(
    adb: &Path,
    serial: &str,
    run_as_target: &RunAsTarget,
    remote_target: &str,
    source: RunAsPushSource<'_>,
    timeout: Duration,
) -> Result<(), RunAsPushError> {
    let remote_cmd = build_run_as_write_cmd(run_as_target, remote_target);
    let mut cmd = Command::new(adb);
    cmd.args(["-s", serial, "shell", "-T", &remote_cmd])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| RunAsPushError::Fatal(format!("Failed to start push stream: {e}")))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| RunAsPushError::Fatal("Failed to open device stdin".to_string()))?;
    let stderr_task = spawn_stderr_drain(child.stderr.take());

    let write_res = match source {
        RunAsPushSource::File(src_path) => {
            let mut file = match tokio::fs::File::open(src_path).await {
                Ok(f) => f,
                Err(e) => {
                    let _ = child.kill().await;
                    let _ = finish_stderr_drain(stderr_task).await;
                    return Err(RunAsPushError::Fatal(format!(
                        "Failed to open local file: {e}"
                    )));
                }
            };
            tokio::time::timeout(timeout, async {
                // 使用堆缓冲，避免 async 状态机跨 .await 持有 32 KiB 栈数组导致 Windows 1 MB 默认线程栈溢出
                let mut buf = vec![0u8; 32 * 1024];
                loop {
                    let n = file
                        .read(&mut buf)
                        .await
                        .map_err(|e| format!("Failed to read local file: {e}"))?;
                    if n == 0 {
                        break;
                    }
                    stdin
                        .write_all(&buf[..n])
                        .await
                        .map_err(|e| format!("Push stream write error: {e}"))?;
                }
                stdin
                    .shutdown()
                    .await
                    .map_err(|e| format!("Failed to finish push stream: {e}"))?;
                Ok::<(), String>(())
            })
            .await
        }
        RunAsPushSource::Bytes(bytes) => {
            tokio::time::timeout(timeout, async {
                stdin
                    .write_all(bytes)
                    .await
                    .map_err(|e| format!("Push stream write error: {e}"))?;
                stdin
                    .shutdown()
                    .await
                    .map_err(|e| format!("Failed to finish push stream: {e}"))?;
                Ok::<(), String>(())
            })
            .await
        }
    };

    drop(stdin);
    let status = match write_res {
        Ok(Ok(())) => match tokio::time::timeout(Duration::from_secs(10), child.wait()).await {
            Ok(Ok(st)) => st,
            Ok(Err(e)) => {
                let _ = finish_stderr_drain(stderr_task).await;
                return Err(RunAsPushError::Fatal(format!(
                    "Failed to wait push process: {e}"
                )));
            }
            Err(_) => {
                let _ = child.kill().await;
                let _ = finish_stderr_drain(stderr_task).await;
                return Err(RunAsPushError::Fatal("Push finish timed out".to_string()));
            }
        },
        Ok(Err(write_err)) => {
            // 如遇 BrokenPipe，优先等待子进程自然退出以取回真实 run-as stderr
            if tokio::time::timeout(Duration::from_secs(2), child.wait())
                .await
                .is_err()
            {
                let _ = child.kill().await;
            }
            let err_buf = finish_stderr_drain(stderr_task).await;
            let err_str = String::from_utf8_lossy(&err_buf).trim().to_string();
            let combined = if err_str.is_empty() {
                write_err
            } else {
                err_str
            };
            return if is_run_as_fallback_err(&combined) {
                Err(RunAsPushError::FallbackEligible(combined))
            } else {
                Err(RunAsPushError::Fatal(format_run_as_error(
                    combined,
                    Some(&run_as_target.package),
                )))
            };
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = finish_stderr_drain(stderr_task).await;
            return Err(RunAsPushError::Fatal(format!(
                "Push timed out ({}s)",
                timeout.as_secs()
            )));
        }
    };

    let err_buf = finish_stderr_drain(stderr_task).await;
    if status.success() {
        return Ok(());
    }
    let err_str = String::from_utf8_lossy(&err_buf).trim().to_string();
    let detail = if err_str.is_empty() {
        format!("Push failed ({status})")
    } else {
        err_str
    };
    if is_run_as_fallback_err(&detail) {
        Err(RunAsPushError::FallbackEligible(detail))
    } else {
        Err(RunAsPushError::Fatal(format_run_as_error(
            detail,
            Some(&run_as_target.package),
        )))
    }
}

/// 将本地文件上传到设备目标目录（支持公共存储与多用户 `run-as` 应用沙盒流式写入）。
#[tauri::command]
pub async fn adb_fs_push(
    state: tauri::State<'_, AppState>,
    serial: String,
    local_path: String,
    remote_dir: String,
    run_as_pkg: Option<String>,
) -> Result<String, String> {
    use crate::session::driver::{DevicePlatformDriver, FsOptions, PlatformDriver};
    let (drv, id) = PlatformDriver::resolve(&state, &serial)?;
    drv.fs_push(
        &state,
        &id,
        &local_path,
        &remote_dir,
        FsOptions {
            run_as_pkg: run_as_pkg.as_deref(),
        },
    )
    .await
}

/// Android（ADB）上传文件实现（供 `AndroidDeviceDriver::fs_push` 统一调用）。
pub(in crate::session) async fn android_fs_push(
    state: &AppState,
    serial: &str,
    local_path: &str,
    remote_dir: &str,
    run_as_pkg: Option<&str>,
) -> Result<String, String> {
    let explicit_pkg = validate_optional_run_as(run_as_pkg.map(str::to_string))?;
    let has_explicit = explicit_pkg.is_some();
    let norm_dir = normalize_and_validate_device_path(remote_dir)?;
    let target = resolve_run_as_target(explicit_pkg, &norm_dir);
    let src_trimmed = crate::adb::strip_windows_verbatim_prefix_str(local_path.trim()).to_string();
    if src_trimmed.is_empty() || src_trimmed.starts_with('-') {
        return Err("Invalid local file path".to_string());
    }
    let src_path = PathBuf::from(&src_trimmed);
    let meta = tokio::fs::metadata(&src_path)
        .await
        .map_err(|e| format!("Failed to stat local file: {e}"))?;
    if !meta.is_file() {
        return Err("Local path must be a regular file".to_string());
    }
    let file_name = src_path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty() && !n.contains('/') && !n.chars().any(|c| c.is_control()))
        .ok_or_else(|| "Invalid local file name".to_string())?;
    let remote_target = join_device_path(&norm_dir, file_name);

    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    if let Some(ref run_as_target) = target {
        if meta.len() > MAX_RUN_AS_TRANSFER_BYTES {
            return Err("File exceeds 512 MB transfer limit".to_string());
        }
        if !is_shell_t_binary_safe_cached(state, &adb, serial).await {
            if !has_explicit
                && stage_and_install_root_file(
                    state,
                    &adb,
                    serial,
                    &src_path,
                    &src_trimmed,
                    &remote_target,
                )
                .await
                .is_ok()
            {
                return Ok(remote_target);
            }
            return Err("ERR_CODE:RUN_AS_SHELL_T_UNSUPPORTED".to_string());
        }
        match push_via_run_as_stream(
            &adb,
            serial,
            run_as_target,
            &remote_target,
            RunAsPushSource::File(&src_path),
            Duration::from_secs(120),
        )
        .await
        {
            Ok(()) => return Ok(remote_target),
            Err(RunAsPushError::FallbackEligible(detail)) => {
                if !has_explicit
                    && stage_and_install_root_file(
                        state,
                        &adb,
                        serial,
                        &src_path,
                        &src_trimmed,
                        &remote_target,
                    )
                    .await
                    .is_ok()
                {
                    return Ok(remote_target);
                }
                return Err(format_run_as_error(detail, Some(&run_as_target.package)));
            }
            Err(RunAsPushError::Fatal(err)) => return Err(err),
        }
    }

    // 公共存储直传前先探测目标是否为同名目录，阻断 `adb push` 静默把文件塞入目录内
    let probe_cmd = format!(
        "[ -d {} ] && echo __LC_IS_DIR__ || true",
        shell_single_quote(&remote_target)
    );
    if let Ok(out) = run_adb_capture_timeout(
        &adb,
        &["-s", serial, "shell", &probe_cmd],
        Duration::from_secs(8),
    )
    .await
        && out.lines().any(|line| line.trim() == "__LC_IS_DIR__")
    {
        return Err(format!(
            "Cannot overwrite existing directory: {remote_target}"
        ));
    }

    direct_adb_push(&adb, serial, &src_path, &src_trimmed, &remote_target).await?;
    Ok(remote_target)
}

/// 将本地文件经 `/data/local/tmp` 中转并尽量保留目标（或父目录）属主、权限与 SELinux 上下文后原子替换。
/// 同时守卫 `[ ! -d {q_dst} ]` 防止目标与同名目录冲突时把 `.part` 移入目录内。
async fn stage_and_install_root_file(
    state: &AppState,
    adb: &Path,
    serial: &str,
    src_path: &Path,
    src_trimmed: &str,
    norm_path: &str,
) -> Result<(), String> {
    let seq = super::next_temp_seq();
    let pid = std::process::id();
    let remote_stage = format!("/data/local/tmp/.lc_push_{pid}_{seq}.part");
    let remote_part = format!("{norm_path}.lc_push_{pid}_{seq}.part");
    direct_adb_push(adb, serial, src_path, src_trimmed, &remote_stage).await?;

    let q_stage = shell_single_quote(&remote_stage);
    let q_part = shell_single_quote(&remote_part);
    let q_dst = shell_single_quote(norm_path);
    let parent = norm_path
        .rsplit_once('/')
        .map(|(p, _)| if p.is_empty() { "/" } else { p })
        .unwrap_or("/");
    let q_parent = shell_single_quote(parent);
    let install_cmd = format!(
        "[ ! -d {q_dst} ] && cp {q_stage} {q_part} \
         && {{ ref={q_dst}; [ -e \"$ref\" ] || ref={q_parent}; \
         ug=$(stat -c '%u:%g' \"$ref\" 2>/dev/null || true); \
         [ -n \"$ug\" ] && chown \"$ug\" {q_part} 2>/dev/null || true; \
         if [ -e {q_dst} ]; then \
           md=$(stat -c '%a' {q_dst} 2>/dev/null || true); \
           [ -n \"$md\" ] && chmod \"$md\" {q_part} 2>/dev/null || chmod 0660 {q_part} 2>/dev/null || true; \
           chcon --reference={q_dst} {q_part} 2>/dev/null || restorecon {q_part} 2>/dev/null || true; \
         else \
           chmod 0660 {q_part} 2>/dev/null || true; \
           restorecon {q_part} 2>/dev/null || true; \
         fi; }} \
         && [ ! -d {q_dst} ] && mv -f {q_part} {q_dst} \
         && rm -f {q_stage} \
         || {{ rc=$?; rm -f {q_part} {q_stage}; exit $rc; }}"
    );
    let mut install_res =
        run_shell_mutation(state, adb, serial, &install_cmd, Duration::from_secs(15)).await;
    if install_res.is_err()
        && let Some(su_mode) = state.get_android_su_mode(adb, serial).await
    {
        let su_cmd = wrap_su_command(&install_cmd, su_mode);
        install_res =
            run_shell_mutation(state, adb, serial, &su_cmd, Duration::from_secs(15)).await;
    }
    if install_res.is_err() {
        let cleanup_cmd = format!("rm -f {q_part} {q_stage}");
        let _ = run_adb_capture_timeout(
            adb,
            &["-s", serial, "shell", &cleanup_cmd],
            Duration::from_secs(5),
        )
        .await;
    }
    install_res
}

/// 经 `/data/local/tmp` 中转并尽量保留目标（或父目录）属主、权限与 SELinux 上下文后原子 `mv -f` 替换。
/// 专用于 Root 设备非 debuggable 应用或不支持 `shell -T` 的沙盒写入，避免直接 `adb push` 破坏应用沙盒权限。
async fn push_bytes_via_root_staging(
    state: &AppState,
    adb: &Path,
    serial: &str,
    norm_path: &str,
    bytes: &[u8],
) -> Result<(), String> {
    let seq = super::next_temp_seq();
    let pid = std::process::id();
    let tmp_dir = super::select_ascii_pull_temp_dir_async()
        .await
        .join(format!("logcat-studio-explorer-{pid}"));
    let tmp_file = tmp_dir.join(format!("kv_push_{seq}.tmp"));
    let td_mk = tmp_dir.clone();
    let tf_w = tmp_file.clone();
    let data = bytes.to_vec();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        super::create_private_dir_sync(&td_mk)?;
        std::fs::write(&tf_w, &data).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;

    let tmp_str = tmp_file.to_string_lossy().into_owned();
    let res = stage_and_install_root_file(state, adb, serial, &tmp_file, &tmp_str, norm_path).await;
    let _ = tokio::fs::remove_file(&tmp_file).await;
    res
}

/// 将内存字节原子写入设备指定文件路径（沙盒路径优先通过 `run-as` + `shell -T` 写 `.part` 保留权限后 `mv -f`，
/// `run-as` 不可用时与读取接口对齐透明回退至 Root `/data/local/tmp` 中转并尽量保持属主/权限/SELinux）。
pub(in crate::session) async fn push_bytes_to_device_file_internal(
    state: &AppState,
    serial: &str,
    remote_path: &str,
    run_as_pkg: Option<String>,
    bytes: &[u8],
) -> Result<(), String> {
    if !is_valid_serial(serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let explicit_pkg = validate_optional_run_as(run_as_pkg)?;
    let norm_path = normalize_and_validate_device_path(remote_path)?;
    let target = resolve_run_as_target(explicit_pkg, &norm_path);
    let is_sandbox = target.is_some() || is_app_sandbox_path(&norm_path);
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    if let Some(ref run_as_target) = target
        && is_shell_t_binary_safe_cached(state, &adb, serial).await
    {
        return match push_via_run_as_stream(
            &adb,
            serial,
            run_as_target,
            &norm_path,
            RunAsPushSource::Bytes(bytes),
            Duration::from_secs(30),
        )
        .await
        {
            Ok(()) => Ok(()),
            Err(RunAsPushError::FallbackEligible(detail)) => {
                push_bytes_via_root_staging(state, &adb, serial, &norm_path, bytes)
                    .await
                    .map_err(|_| format_run_as_error(detail, Some(&run_as_target.package)))
            }
            Err(RunAsPushError::Fatal(err)) => Err(err),
        };
    }

    if is_sandbox {
        let res = push_bytes_via_root_staging(state, &adb, serial, &norm_path, bytes).await;
        if let Err(ref err) = res
            && target.is_some()
        {
            let lower = err.to_ascii_lowercase();
            if lower.contains("permission denied")
                || lower.contains("operation not permitted")
                || lower.contains("access denied")
            {
                return Err("ERR_CODE:RUN_AS_SHELL_T_UNSUPPORTED".to_string());
            }
        }
        return res;
    }

    let tmp_dir = super::select_ascii_pull_temp_dir_async()
        .await
        .join(format!("logcat-studio-explorer-{}", std::process::id()));
    let tmp_file = tmp_dir.join(format!("kv_push_{}.tmp", super::next_temp_seq()));
    let td_mk = tmp_dir.clone();
    let tf_w = tmp_file.clone();
    let data = bytes.to_vec();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        super::create_private_dir_sync(&td_mk)?;
        std::fs::write(&tf_w, &data).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    let tmp_str = tmp_file.to_string_lossy().into_owned();
    let res = direct_adb_push(&adb, serial, &tmp_file, &tmp_str, &norm_path).await;
    let _ = tokio::fs::remove_file(&tmp_file).await;
    res
}
