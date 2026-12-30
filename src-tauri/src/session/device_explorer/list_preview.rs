//! 设备目录列举与受限文本预览流式读取子模块。

use super::*;

/// 执行单次 `ls -lan`（支持 `shell -T` / 旧版 `shell` 回退 + 截断裁行 + 瞬态超时自动重试一次）。
///
/// 改用 `-lan` 跳过逐条目 UID/GID 名称解析以显著降低高负载真机卡顿；首次超时 8s 后自动退避 150ms 重试一次（15s）。
async fn run_ls_once(
    adb: &Path,
    serial: &str,
    remote_cmd: &str,
    base_dir: &str,
    use_shell_t: bool,
) -> Result<Vec<DeviceFileEntry>, String> {
    let timeouts = [Duration::from_secs(8), Duration::from_secs(15)];
    let mut last_err = String::new();
    let args: Vec<&str> = if use_shell_t {
        vec!["-s", serial, "shell", "-T", remote_cmd]
    } else {
        vec!["-s", serial, "shell", remote_cmd]
    };
    let (status, mut stdout_bytes, stderr_bytes, stdout_truncated) = {
        let mut outcome = None;
        for (attempt, timeout) in timeouts.iter().enumerate() {
            match run_adb_raw_timeout(adb, &args, *timeout, MAX_LIST_STDOUT_BYTES).await {
                Ok(ok) => {
                    outcome = Some(ok);
                    break;
                }
                Err(err) => {
                    let is_timeout = err.contains("timed out");
                    last_err = err;
                    if !is_timeout || attempt + 1 >= timeouts.len() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
            }
        }
        match outcome {
            Some(v) => v,
            None => return Err(last_err),
        }
    };
    if stdout_truncated && let Some(last_nl) = stdout_bytes.iter().rposition(|&b| b == b'\n') {
        stdout_bytes.truncate(last_nl + 1);
    }
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    let stderr = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
    let entries = parse_ls_la_output(&stdout, base_dir);
    if !entries.is_empty() {
        return Ok(entries);
    }
    if status.success() && stderr.is_empty() {
        let out_trimmed = stdout.trim();
        let lower = out_trimmed.to_ascii_lowercase();
        if !out_trimmed.is_empty()
            && (lower.contains("not debuggable")
                || lower.contains("is unknown")
                || lower.contains("permission denied")
                || lower.contains("operation not permitted")
                || lower.contains("no such file")
                || lower.contains("not a directory")
                || lower.contains("unknown option")
                || lower.contains("invalid option")
                || lower.contains("exec failed")
                || lower.contains("error:")
                || lower.contains("cannot ")
                || lower.contains("not found"))
        {
            return Err(out_trimmed.to_string());
        }
        return Ok(entries);
    }
    let detail = if !stderr.is_empty() {
        stderr
    } else {
        stdout.trim().to_string()
    };
    Err(if detail.is_empty() {
        format!("ls failed ({status})")
    } else {
        detail
    })
}

/// 供 `storage_inspector` 复用的内部目录列举入口（复用完整 `run-as` / Root 回退 / `shell -T` 逻辑）。
pub(in crate::session) async fn list_device_dir_internal(
    state: &AppState,
    serial: &str,
    path: &str,
    run_as_pkg: Option<String>,
) -> Result<Vec<DeviceFileEntry>, String> {
    if !is_valid_serial(serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let explicit_pkg = validate_optional_run_as(run_as_pkg)?;
    let norm_path = normalize_and_validate_device_path(path)?;
    let effective_target = resolve_run_as_target(explicit_pkg, &norm_path);
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let list_target = if norm_path == "/" {
        "/".to_string()
    } else {
        format!("{norm_path}/")
    };
    let quoted = shell_single_quote(&list_target);
    let direct_cmd = format!("ls -lan {quoted}");
    let use_shell_t = is_shell_t_binary_safe_cached(state, &adb, serial).await;

    if let Some(ref target) = effective_target {
        let run_as_cmd = wrap_shell_cmd(direct_cmd.clone(), Some(target));
        match run_ls_once(&adb, serial, &run_as_cmd, &norm_path, use_shell_t).await {
            Ok(list) => return Ok(list),
            Err(run_as_err) => {
                if is_run_as_fallback_err(&run_as_err) {
                    if let Ok(direct_list) =
                        run_ls_once(&adb, serial, &direct_cmd, &norm_path, use_shell_t).await
                    {
                        return Ok(direct_list);
                    }
                    if let Some(su_mode) = state.get_android_su_mode(&adb, serial).await {
                        let su_cmd = wrap_su_command(&direct_cmd, su_mode);
                        if let Ok(su_list) =
                            run_ls_once(&adb, serial, &su_cmd, &norm_path, use_shell_t).await
                        {
                            return Ok(su_list);
                        }
                    }
                }
                return Err(format_run_as_error(run_as_err, Some(&target.package)));
            }
        }
    }
    run_ls_once(&adb, serial, &direct_cmd, &norm_path, use_shell_t).await
}

/// 直接拉取前先执行轻量远端 `stat -L -c %s`（跟随软链）检查体积上限，避免超大软链目标文件先完整落盘再被拒绝。
pub(super) async fn check_remote_file_size_limit(
    adb: &Path,
    serial: &str,
    norm_remote: &str,
    max_bytes: u64,
) -> Result<(), String> {
    let q_path = shell_single_quote(norm_remote);
    let cmd = format!("stat -L -c %s {q_path} 2>/dev/null || stat -c %s {q_path} 2>/dev/null");
    if let Ok(out) =
        run_adb_capture_timeout(adb, &["-s", serial, "shell", &cmd], Duration::from_secs(5)).await
        && let Ok(size) = out.trim().parse::<u64>()
        && size > max_bytes
    {
        return Err(format!(
            "File exceeds {:.0} MiB transfer limit ({:.1} MiB)",
            max_bytes as f64 / (1024.0 * 1024.0),
            size as f64 / (1024.0 * 1024.0)
        ));
    }
    Ok(())
}

/// 列出设备指定目录的文件与子目录（支持透明多用户 `run-as` 沙盒回退与非 Root 受限目录引导）。
#[tauri::command]
pub async fn adb_fs_list(
    state: tauri::State<'_, AppState>,
    serial: String,
    path: String,
    run_as_pkg: Option<String>,
) -> Result<Vec<DeviceFileEntry>, String> {
    use crate::session::driver::{DevicePlatformDriver, FsOptions, PlatformDriver};
    let (drv, id) = PlatformDriver::resolve(&state, &serial)?;
    drv.fs_list(
        &state,
        &id,
        &path,
        FsOptions {
            run_as_pkg: run_as_pkg.as_deref(),
        },
    )
    .await
}

/// Android（ADB）目录列表实现（供 `AndroidDeviceDriver::fs_list` 统一调用）。
pub(in crate::session) async fn android_fs_list(
    state: &AppState,
    serial: &str,
    path: &str,
    run_as_pkg: Option<&str>,
) -> Result<Vec<DeviceFileEntry>, String> {
    let explicit_pkg = validate_optional_run_as(run_as_pkg.map(str::to_string))?;
    let has_explicit = explicit_pkg.is_some();
    let norm_path = normalize_and_validate_device_path(path)?;
    let effective_target = resolve_run_as_target(explicit_pkg, &norm_path);
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    // 对非根目录追加尾斜杠，确保 `/sdcard` 等指向目录的软链展开其子项而非只返回自身一行
    let list_target = if norm_path == "/" {
        "/".to_string()
    } else {
        format!("{norm_path}/")
    };
    let quoted = shell_single_quote(&list_target);
    let direct_cmd = format!("ls -lan {quoted}");

    let use_shell_t = is_shell_t_binary_safe_cached(state, &adb, serial).await;
    if let Some(ref target) = effective_target {
        let run_as_cmd = wrap_shell_cmd(direct_cmd.clone(), Some(target));
        match run_ls_once(&adb, serial, &run_as_cmd, &norm_path, use_shell_t).await {
            Ok(list) => return Ok(list),
            Err(run_as_err) => {
                // 仅在自动推断 `run-as` 且命中权限/未开启调试类错误时直连或经 `su` 重试，避免超时双重等待或绕过显式包名
                if !has_explicit && is_run_as_fallback_err(&run_as_err) {
                    if let Ok(direct_list) =
                        run_ls_once(&adb, serial, &direct_cmd, &norm_path, use_shell_t).await
                    {
                        return Ok(direct_list);
                    }
                    if let Some(su_mode) = state.get_android_su_mode(&adb, serial).await {
                        let su_cmd = wrap_su_command(&direct_cmd, su_mode);
                        if let Ok(su_list) =
                            run_ls_once(&adb, serial, &su_cmd, &norm_path, use_shell_t).await
                        {
                            return Ok(su_list);
                        }
                    }
                }
                return Err(format_run_as_error(run_as_err, Some(&target.package)));
            }
        }
    }

    let direct_res = run_ls_once(&adb, serial, &direct_cmd, &norm_path, use_shell_t).await;
    if let Ok(ref list) = direct_res
        && !list.is_empty()
    {
        return Ok(list.clone());
    }

    // 非 Root 真机无权直接遍历 /data、/data/local、/data/user、/data/data 时，无缝合成常见入口目录与第三方包节点
    match norm_path.as_str() {
        "/data" => {
            return Ok(vec![
                synthetic_dir_entry("/data", "data", "drwxrwx--x"),
                synthetic_dir_entry("/data", "local", "drwxrwx--x"),
                synthetic_dir_entry("/data", "user", "drwxrwx--x"),
            ]);
        }
        "/data/local" => {
            return Ok(vec![synthetic_dir_entry(
                "/data/local",
                "tmp",
                "drwxrwx--x",
            )]);
        }
        "/data/user" => {
            let users_out = run_adb_capture_timeout(
                &adb,
                &["-s", serial, "shell", "pm", "list", "users"],
                Duration::from_secs(6),
            )
            .await
            .unwrap_or_default();
            let mut user_ids: Vec<String> = Vec::new();
            for line in users_out.lines() {
                if let Some(rest) = line.trim().strip_prefix("UserInfo{")
                    && let Some((uid, _)) = rest.split_once(':')
                    && !uid.is_empty()
                    && uid.bytes().all(|b| b.is_ascii_digit())
                    && !user_ids.iter().any(|u| u == uid)
                {
                    user_ids.push(uid.to_string());
                }
            }
            if user_ids.is_empty() {
                user_ids.push("0".to_string());
            }
            return Ok(user_ids
                .into_iter()
                .map(|uid| synthetic_dir_entry("/data/user", &uid, "drwxrwx--x"))
                .collect());
        }
        other
            if other == "/data/data"
                || other
                    .strip_prefix("/data/user/")
                    .is_some_and(|u| !u.is_empty() && u.bytes().all(|b| b.is_ascii_digit())) =>
        {
            let pm_args: Vec<&str> = if let Some(uid) = other.strip_prefix("/data/user/") {
                vec![
                    "-s", serial, "shell", "pm", "list", "packages", "--user", uid, "-3",
                ]
            } else {
                vec!["-s", serial, "shell", "pm", "list", "packages", "-3"]
            };
            let pm_out = run_adb_capture_timeout(&adb, &pm_args, Duration::from_secs(15))
                .await
                .unwrap_or_default();
            let pkgs = parse_pm_list_packages(&pm_out);
            if !pkgs.is_empty() {
                return Ok(pkgs
                    .into_iter()
                    .map(|p| synthetic_dir_entry(&norm_path, &p, "drwx------"))
                    .collect());
            }
        }
        _ => {}
    }

    direct_res
}

/// 通过无 PTY 的 `adb shell -T` 执行单次只读预览流，分离真实退出码与 `stderr`。
async fn stream_preview_once(
    adb: &Path,
    serial: &str,
    remote_cmd: &str,
    norm_path: &str,
    run_as_target: Option<&RunAsTarget>,
    limit: usize,
    use_shell_t: bool,
) -> Result<DeviceFilePreview, String> {
    if !use_shell_t {
        probe_readable_regular_file(adb, serial, norm_path, run_as_target).await?;
    }
    let mut cmd = Command::new(adb);
    if use_shell_t {
        cmd.args(["-s", serial, "shell", "-T", remote_cmd]);
    } else {
        cmd.args(["-s", serial, "exec-out", remote_cmd]);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to read device file: {e}"))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture device stdout".to_string())?;
    let stderr_task = spawn_stderr_drain(child.stderr.take());

    let read_res = tokio::time::timeout(Duration::from_secs(15), async {
        let mut buf = Vec::with_capacity(limit.min(64 * 1024));
        // 改用堆缓冲，避免 async 状态机跨 .await 持有 16 KiB 栈数组导致 Windows 1 MB 默认线程栈溢出
        let mut chunk = vec![0u8; 16 * 1024];
        while buf.len() <= limit {
            let need = (limit + 1 - buf.len()).min(chunk.len());
            let n = stdout
                .read(&mut chunk[..need])
                .await
                .map_err(|e| format!("Read stream failed: {e}"))?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        Ok::<Vec<u8>, String>(buf)
    })
    .await;

    let mut buf = match read_res {
        Ok(Ok(b)) => b,
        Ok(Err(e)) => {
            let _ = child.kill().await;
            let _ = finish_stderr_drain(stderr_task).await;
            return Err(e);
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = finish_stderr_drain(stderr_task).await;
            return Err("Preview timed out (15s)".to_string());
        }
    };

    let truncated = buf.len() > limit;
    if truncated {
        buf.truncate(limit);
        let _ = child.kill().await;
        let _ = finish_stderr_drain(stderr_task).await;
    } else {
        let status = tokio::time::timeout(Duration::from_secs(5), child.wait()).await;
        let err_buf = finish_stderr_drain(stderr_task).await;
        match status {
            Ok(Ok(st)) if !st.success() => {
                let err_str = String::from_utf8_lossy(&err_buf).trim().to_string();
                return Err(if err_str.is_empty() {
                    format!("Failed to read file ({st})")
                } else {
                    err_str
                });
            }
            Err(_) => {
                let _ = child.kill().await;
                return Err("Preview wait timed out".to_string());
            }
            _ => {}
        }
    }

    let is_binary = detect_binary_bytes(&buf);
    if !is_binary && truncated {
        trim_incomplete_utf8_tail(&mut buf);
    }
    let bytes_read = buf.len();
    let content = if is_binary {
        String::new()
    } else {
        String::from_utf8_lossy(&buf).into_owned()
    };

    Ok(DeviceFilePreview {
        path: norm_path.to_string(),
        content,
        truncated,
        is_binary,
        bytes_read,
    })
}

/// 只读流式读取设备文件前 N 字节用于快速预览（默认 1 MiB，硬上限 2 MiB，二进制自动拦截）。
#[tauri::command]
pub async fn adb_fs_read_preview(
    state: tauri::State<'_, AppState>,
    serial: String,
    path: String,
    run_as_pkg: Option<String>,
    max_bytes: Option<usize>,
) -> Result<DeviceFilePreview, String> {
    let limit = max_bytes
        .unwrap_or(DEFAULT_PREVIEW_MAX_BYTES)
        .clamp(1024, HARD_PREVIEW_MAX_BYTES);
    use crate::session::driver::{DevicePlatformDriver, FsOptions, PlatformDriver};
    let (drv, id) = PlatformDriver::resolve(&state, &serial)?;
    drv.fs_read_preview(
        &state,
        &id,
        &path,
        limit,
        FsOptions {
            run_as_pkg: run_as_pkg.as_deref(),
        },
    )
    .await
}

/// Android（ADB）文件流式预览实现（供 `AndroidDeviceDriver::fs_read_preview` 统一调用）。
pub(in crate::session) async fn android_fs_read_preview(
    state: &AppState,
    serial: &str,
    path: &str,
    limit: usize,
    run_as_pkg: Option<&str>,
) -> Result<DeviceFilePreview, String> {
    let explicit_pkg = validate_optional_run_as(run_as_pkg.map(str::to_string))?;
    let has_explicit = explicit_pkg.is_some();
    let norm_path = normalize_and_validate_device_path(path)?;
    let target = resolve_run_as_target(explicit_pkg, &norm_path);
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let direct_cmd = format!("cat {}", shell_single_quote(&norm_path));
    let use_shell_t = is_shell_t_binary_safe_cached(state, &adb, serial).await;
    if let Some(ref run_as_target) = target {
        let run_as_cmd = wrap_shell_cmd(direct_cmd.clone(), Some(run_as_target));
        match stream_preview_once(
            &adb,
            serial,
            &run_as_cmd,
            &norm_path,
            Some(run_as_target),
            limit,
            use_shell_t,
        )
        .await
        {
            Ok(preview) => Ok(preview),
            Err(err) => {
                if !has_explicit && is_run_as_fallback_err(&err) {
                    if let Ok(direct_preview) = stream_preview_once(
                        &adb,
                        serial,
                        &direct_cmd,
                        &norm_path,
                        None,
                        limit,
                        use_shell_t,
                    )
                    .await
                    {
                        return Ok(direct_preview);
                    }
                    if let Some(su_mode) = state.get_android_su_mode(&adb, serial).await {
                        let su_cmd = wrap_su_command(&direct_cmd, su_mode);
                        if let Ok(su_preview) = stream_preview_once(
                            &adb,
                            serial,
                            &su_cmd,
                            &norm_path,
                            None,
                            limit,
                            use_shell_t,
                        )
                        .await
                        {
                            return Ok(su_preview);
                        }
                    }
                }
                Err(format_run_as_error(err, Some(&run_as_target.package)))
            }
        }
    } else {
        stream_preview_once(
            &adb,
            serial,
            &direct_cmd,
            &norm_path,
            None,
            limit,
            use_shell_t,
        )
        .await
    }
}
