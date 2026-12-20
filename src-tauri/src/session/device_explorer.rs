//! 设备文件浏览器（Device Explorer）模块。
//!
//! 同时支持两种访问模式：
//! - 公共存储模式：直接访问 `/sdcard`、`/data/local/tmp` 等目录（`adb ls`/`pull`/`push`）；
//! - 应用沙盒模式：通过 `run-as <debuggable-pkg>` 访问 `/data/data/<pkg>` 下的
//!   `files/`、`shared_prefs/`、`databases/`、`cache/`（使用 `adb exec-out` 原始字节流传输，
//!   避免 PTY 换行符转换破坏二进制/SQLite 文件）。

use super::*;
use crate::models::{DeviceFileEntry, DeviceFilePreview};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 预览读取默认上限（1 MiB）。
const DEFAULT_PREVIEW_MAX_BYTES: usize = 1024 * 1024;
/// 预览读取硬上限（2 MiB）。
const HARD_PREVIEW_MAX_BYTES: usize = 2 * 1024 * 1024;
/// `run-as` 流式拉取/上传单文件上限（512 MiB），防止误触设备节点或无限流打满磁盘。
const MAX_RUN_AS_TRANSFER_BYTES: u64 = 512 * 1024 * 1024;

/// 规范化并校验设备端绝对路径：要求 `/` 开头、拒绝控制字符及 `..` 目录段。
pub(super) fn normalize_and_validate_device_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Device path cannot be empty".to_string());
    }
    if !trimmed.starts_with('/') {
        return Err("Device path must start with '/'".to_string());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("Device path cannot contain control characters".to_string());
    }
    let mut segments = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err("Device path cannot contain '..' segments".to_string());
        }
        segments.push(seg);
    }
    if segments.is_empty() {
        Ok("/".to_string())
    } else {
        Ok(format!("/{}", segments.join("/")))
    }
}

/// 在已规范化的父目录下拼接单个文件名。
fn join_device_path(base_dir: &str, name: &str) -> String {
    if base_dir == "/" {
        format!("/{name}")
    } else {
        format!("{base_dir}/{name}")
    }
}

/// 校验并清理可选的 `run-as` 包名。
fn validate_optional_run_as(run_as_pkg: Option<String>) -> Result<Option<String>, String> {
    match run_as_pkg.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(None),
        Some(pkg) => {
            if !is_valid_package_name(pkg) {
                return Err(format!("Invalid package name: {pkg}"));
            }
            Ok(Some(pkg.to_string()))
        }
    }
}

/// 判断目标路径是否属于禁止删除的系统根目录或应用沙盒根目录。
pub(super) fn is_protected_device_path(normalized: &str, run_as_pkg: Option<&str>) -> bool {
    const PROTECTED: &[&str] = &[
        "/",
        "/sdcard",
        "/storage",
        "/storage/emulated",
        "/storage/emulated/0",
        "/data",
        "/data/data",
        "/data/user",
        "/data/user/0",
        "/data/local",
        "/data/local/tmp",
        "/system",
        "/vendor",
        "/product",
        "/apex",
        "/proc",
        "/sys",
        "/dev",
        "/etc",
        "/mnt",
    ];
    if PROTECTED.contains(&normalized) {
        return true;
    }
    if let Some(pkg) = run_as_pkg {
        let data_root = format!("/data/data/{pkg}");
        let user_root = format!("/data/user/0/{pkg}");
        if normalized == data_root || normalized == user_root {
            return true;
        }
    }
    false
}

/// 判断字节切片是否为二进制内容（包含 NUL 字节，或控制字节占比过高）。
pub(super) fn detect_binary_bytes(buf: &[u8]) -> bool {
    if buf.is_empty() {
        return false;
    }
    let sample = &buf[..buf.len().min(8192)];
    if sample.contains(&0) {
        return true;
    }
    let bad = sample
        .iter()
        .filter(|&&b| b < 0x09 || (b > 0x0D && b < 0x20))
        .count();
    bad * 10 > sample.len()
}

/// 构造安全的 `run-as <pkg> sh -c 'cat > ...'` 远端命令字符串。
pub(super) fn build_run_as_write_cmd(pkg: &str, remote_target: &str) -> String {
    let inner = format!("cat > {}", shell_single_quote(remote_target));
    format!("run-as {pkg} sh -c {}", shell_single_quote(&inner))
}

/// 解析 Android `ls -la` 输出（兼容 toybox ISO 日期、POSIX 月份日期、软链及含空格文件名）。
pub(super) fn parse_ls_la_output(raw: &str, base_dir: &str) -> Vec<DeviceFileEntry> {
    let mut entries = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim_end_matches('\r').trim();
        if trimmed.is_empty() || trimmed.starts_with("total ") {
            continue;
        }
        // 权限字段首字符标识文件类型，至少 10 个字符（如 drwxrwx--x）
        let Some(first_ws) = trimmed.find(char::is_whitespace) else {
            continue;
        };
        let perms = &trimmed[..first_ws];
        if perms.len() < 10
            || !matches!(
                perms.as_bytes()[0],
                b'd' | b'-' | b'l' | b'c' | b'b' | b'p' | b's'
            )
        {
            continue;
        }
        let is_dir = perms.starts_with('d');
        let is_symlink = perms.starts_with('l');
        let rest = trimmed[first_ws..].trim_start();

        // 从剩余文本按顺序提取 token 及在 `rest` 中的起始字节偏移，以便原样保留文件名内连续空格
        let mut spans: Vec<(usize, &str)> = Vec::new();
        let mut idx = 0usize;
        let bytes = rest.as_bytes();
        while idx < bytes.len() {
            while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
                idx += 1;
            }
            if idx >= bytes.len() {
                break;
            }
            let start = idx;
            while idx < bytes.len() && !bytes[idx].is_ascii_whitespace() {
                idx += 1;
            }
            spans.push((start, &rest[start..idx]));
        }

        // 查找日期列起始位置：
        // - toybox 格式：`YYYY-MM-DD HH:MM <name>`
        // - POSIX 格式：`Mon DD HH:MM|YYYY <name>`
        let mut parsed_date_end: Option<(u64, String, usize)> = None;
        for i in 1..spans.len() {
            let tok = spans[i].1;
            let is_iso_date = tok.len() == 10
                && tok.as_bytes()[4] == b'-'
                && tok.as_bytes()[7] == b'-'
                && tok.bytes().enumerate().all(|(p, b)| p == 4 || p == 7 || b.is_ascii_digit());
            if is_iso_date && i + 2 < spans.len() {
                let time_tok = spans[i + 1].1;
                let size = spans[i - 1].1.parse::<u64>().unwrap_or(0);
                let modified = format!("{tok} {time_tok}");
                parsed_date_end = Some((size, modified, spans[i + 2].0));
                break;
            }
            let is_posix_month = matches!(
                tok,
                "Jan"
                    | "Feb"
                    | "Mar"
                    | "Apr"
                    | "May"
                    | "Jun"
                    | "Jul"
                    | "Aug"
                    | "Sep"
                    | "Oct"
                    | "Nov"
                    | "Dec"
            );
            if is_posix_month
                && i + 3 < spans.len()
                && spans[i + 1].1.bytes().all(|b| b.is_ascii_digit())
            {
                let size = spans[i - 1].1.parse::<u64>().unwrap_or(0);
                let modified = format!("{} {} {}", tok, spans[i + 1].1, spans[i + 2].1);
                parsed_date_end = Some((size, modified, spans[i + 3].0));
                break;
            }
        }

        let Some((size, modified, name_start)) = parsed_date_end else {
            continue;
        };
        let raw_name = rest[name_start..].trim();
        let (name, link_target) = if is_symlink
            && let Some((n, target)) = raw_name.split_once(" -> ")
        {
            (n.to_string(), Some(target.to_string()))
        } else {
            (raw_name.to_string(), None)
        };
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        entries.push(DeviceFileEntry {
            path: join_device_path(base_dir, &name),
            name,
            is_dir,
            is_symlink,
            link_target,
            permissions: perms.to_string(),
            size,
            modified,
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });
    entries
}

/// 构造 `ls` / `rm` / `mkdir` 等单条远端 shell 命令（可选前缀 `run-as <pkg>`）。
fn wrap_shell_cmd(base_cmd: String, run_as_pkg: Option<&str>) -> String {
    match run_as_pkg {
        Some(pkg) => format!("run-as {pkg} {base_cmd}"),
        None => base_cmd,
    }
}

/// 从设备绝对路径中自动推导可选的 `run-as` 应用包名（支持 `/data/data/<pkg>...` 与 `/data/user/0/<pkg>...`）。
pub(super) fn infer_run_as_package(normalized_path: &str) -> Option<String> {
    let rest = normalized_path
        .strip_prefix("/data/data/")
        .or_else(|| normalized_path.strip_prefix("/data/user/0/"))?;
    let pkg = rest.split('/').next().unwrap_or("");
    if is_valid_package_name(pkg) {
        Some(pkg.to_string())
    } else {
        None
    }
}

/// 生成非 Root 设备下受限系统父目录的合成子目录节点（对齐 Android Studio Device Explorer 体验）。
fn synthetic_dir_entry(parent: &str, name: &str, permissions: &str) -> DeviceFileEntry {
    DeviceFileEntry {
        path: join_device_path(parent, name),
        name: name.to_string(),
        is_dir: true,
        is_symlink: false,
        link_target: None,
        permissions: permissions.to_string(),
        size: 0,
        modified: String::new(),
    }
}

/// 将 `run-as` 常见权限/不可调试错误转为更清晰的提示。
fn format_run_as_error(err: String, run_as_pkg: Option<&str>) -> String {
    if let Some(pkg) = run_as_pkg {
        if err.contains("not debuggable") {
            return format!("应用「{pkg}」未开启 debuggable，系统禁止非 Root 访问其私有目录");
        }
        if err.contains("is unknown") {
            return format!("设备上未找到包名「{pkg}」");
        }
    }
    err
}

/// 清理从设备拉取到临时目录的文件名，避免特殊字符造成本地路径异常。
fn sanitize_local_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.').trim();
    if trimmed.is_empty() {
        "device_file".to_string()
    } else {
        trimmed.to_string()
    }
}

/// 列出设备指定目录的文件与子目录（支持透明 `run-as` 沙盒回退与非 Root 受限目录引导）。
#[tauri::command]
pub async fn adb_fs_list(
    state: tauri::State<'_, AppState>,
    serial: String,
    path: String,
    run_as_pkg: Option<String>,
) -> Result<Vec<DeviceFileEntry>, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let explicit_pkg = validate_optional_run_as(run_as_pkg)?;
    let norm_path = normalize_and_validate_device_path(&path)?;
    let effective_pkg = explicit_pkg.or_else(|| infer_run_as_package(&norm_path));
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

    if let Some(ref pkg) = effective_pkg {
        let run_as_cmd = format!("run-as {pkg} ls -la {quoted}");
        match run_adb_capture_timeout(
            &adb,
            &["-s", &serial, "shell", &run_as_cmd],
            Duration::from_secs(12),
        )
        .await
        {
            Ok(out)
                if !out.contains("not debuggable")
                    && !out.contains("is unknown")
                    && !out.contains("Permission denied") =>
            {
                return Ok(parse_ls_la_output(&out, &norm_path));
            }
            Ok(out) => {
                // Root 设备或模拟器可直接列出非 debuggable 包私有目录
                let direct_cmd = format!("ls -la {quoted}");
                if let Ok(direct_out) = run_adb_capture_timeout(
                    &adb,
                    &["-s", &serial, "shell", &direct_cmd],
                    Duration::from_secs(12),
                )
                .await
                    && !direct_out.contains("Permission denied")
                {
                    return Ok(parse_ls_la_output(&direct_out, &norm_path));
                }
                return Err(format_run_as_error(out.trim().to_string(), Some(pkg)));
            }
            Err(err) => {
                let direct_cmd = format!("ls -la {quoted}");
                if let Ok(direct_out) = run_adb_capture_timeout(
                    &adb,
                    &["-s", &serial, "shell", &direct_cmd],
                    Duration::from_secs(12),
                )
                .await
                    && !direct_out.contains("Permission denied")
                {
                    return Ok(parse_ls_la_output(&direct_out, &norm_path));
                }
                return Err(format_run_as_error(err, Some(pkg)));
            }
        }
    }

    let direct_cmd = format!("ls -la {quoted}");
    let direct_res = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", &direct_cmd],
        Duration::from_secs(12),
    )
    .await;

    let parsed = match &direct_res {
        Ok(out) if !out.contains("Permission denied") => {
            let list = parse_ls_la_output(out, &norm_path);
            if !list.is_empty() {
                return Ok(list);
            }
            Some(list)
        }
        _ => None,
    };

    // 非 Root 真机无权直接遍历 /data、/data/local、/data/data 时，无缝合成常见入口目录与第三方包节点
    match norm_path.as_str() {
        "/data" => {
            return Ok(vec![
                synthetic_dir_entry("/data", "data", "drwxrwx--x"),
                synthetic_dir_entry("/data", "local", "drwxrwx--x"),
            ]);
        }
        "/data/local" => {
            return Ok(vec![synthetic_dir_entry("/data/local", "tmp", "drwxrwx--x")]);
        }
        "/data/data" | "/data/user/0" => {
            let pm_out = run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "shell", "pm", "list", "packages", "-3"],
                Duration::from_secs(15),
            )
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

    if let Some(empty_list) = parsed {
        return Ok(empty_list);
    }
    match direct_res {
        Ok(out) => Err(out.trim().to_string()),
        Err(err) => Err(err),
    }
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
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let explicit_pkg = validate_optional_run_as(run_as_pkg)?;
    let norm_path = normalize_and_validate_device_path(&path)?;
    let clean_pkg = explicit_pkg.or_else(|| infer_run_as_package(&norm_path));
    let limit = max_bytes
        .unwrap_or(DEFAULT_PREVIEW_MAX_BYTES)
        .clamp(1024, HARD_PREVIEW_MAX_BYTES);
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let mut cmd = Command::new(&adb);
    cmd.args(["-s", &serial, "exec-out"]);
    if let Some(ref pkg) = clean_pkg {
        cmd.args(["run-as", pkg, "cat", &norm_path]);
    } else {
        cmd.args(["cat", &norm_path]);
    }
    cmd.stdout(Stdio::piped())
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

    let read_res = tokio::time::timeout(Duration::from_secs(15), async {
        let mut buf = Vec::with_capacity(limit.min(64 * 1024));
        let mut chunk = [0u8; 16 * 1024];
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
            return Err(e);
        }
        Err(_) => {
            let _ = child.kill().await;
            return Err("Preview timed out (15s)".to_string());
        }
    };

    let truncated = buf.len() > limit;
    if truncated {
        buf.truncate(limit);
        let _ = child.kill().await;
    } else {
        let status = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
        if let Ok(Ok(st)) = status
            && !st.success()
            && buf.is_empty()
        {
            let mut err_buf = Vec::new();
            if let Some(mut se) = child.stderr.take() {
                let _ = se.read_to_end(&mut err_buf).await;
            }
            let err_str = String::from_utf8_lossy(&err_buf).trim().to_string();
            return Err(format_run_as_error(
                if err_str.is_empty() {
                    format!("Failed to read file ({st})")
                } else {
                    err_str
                },
                clean_pkg.as_deref(),
            ));
        }
    }

    let bytes_read = buf.len();
    let is_binary = detect_binary_bytes(&buf);
    let content = if is_binary {
        String::new()
    } else {
        String::from_utf8_lossy(&buf).into_owned()
    };

    Ok(DeviceFilePreview {
        path: norm_path,
        content,
        truncated,
        is_binary,
        bytes_read,
    })
}

/// 将设备文件拉取到本地路径（`local_path` 为 `None` 时自动保存到临时目录供 Logcat/Xlog 快速打开）。
#[tauri::command]
pub async fn adb_fs_pull(
    state: tauri::State<'_, AppState>,
    serial: String,
    remote_path: String,
    local_path: Option<String>,
    is_dir: bool,
    run_as_pkg: Option<String>,
) -> Result<String, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let explicit_pkg = validate_optional_run_as(run_as_pkg)?;
    let norm_remote = normalize_and_validate_device_path(&remote_path)?;
    let clean_pkg = explicit_pkg.or_else(|| infer_run_as_package(&norm_remote));
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let target_path = match local_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => {
            if p.starts_with('-') {
                return Err("Invalid local save path".to_string());
            }
            PathBuf::from(p)
        }
        None => {
            let base_name = norm_remote
                .rsplit('/')
                .next()
                .unwrap_or("device_file");
            let safe = sanitize_local_filename(base_name);
            let dir = std::env::temp_dir().join("logcat-studio-explorer");
            tokio::fs::create_dir_all(&dir)
                .await
                .map_err(|e| format!("Failed to create temp dir: {e}"))?;
            dir.join(format!("{}_{safe}", chrono::Utc::now().timestamp_millis()))
        }
    };
    let target_str = target_path.to_string_lossy().to_string();

    if let Some(ref pkg) = clean_pkg {
        if is_dir {
            return Err("应用沙盒 (run-as) 模式暂不支持直接拉取整个目录，请进入目录选择文件下载".to_string());
        }
        let mut cmd = Command::new(&adb);
        cmd.args(["-s", &serial, "exec-out", "run-as", pkg, "cat", &norm_remote])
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
        let mut file = tokio::fs::File::create(&target_path)
            .await
            .map_err(|e| format!("Failed to create local file: {e}"))?;

        let copy_res = tokio::time::timeout(Duration::from_secs(120), async {
            let mut total = 0u64;
            let mut buf = [0u8; 32 * 1024];
            loop {
                let n = stdout
                    .read(&mut buf)
                    .await
                    .map_err(|e| format!("Pull stream read error: {e}"))?;
                if n == 0 {
                    break;
                }
                total = total.saturating_add(n as u64);
                if total > MAX_RUN_AS_TRANSFER_BYTES {
                    return Err("File exceeds 512 MB transfer limit".to_string());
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

        match copy_res {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                let _ = child.kill().await;
                let _ = tokio::fs::remove_file(&target_path).await;
                return Err(e);
            }
            Err(_) => {
                let _ = child.kill().await;
                let _ = tokio::fs::remove_file(&target_path).await;
                return Err("Pull timed out (120s)".to_string());
            }
        }
        let status = child
            .wait()
            .await
            .map_err(|e| format!("Failed to wait pull process: {e}"))?;
        if !status.success() {
            let mut err_buf = Vec::new();
            if let Some(mut se) = child.stderr.take() {
                let _ = se.read_to_end(&mut err_buf).await;
            }
            let _ = tokio::fs::remove_file(&target_path).await;
            let err_str = String::from_utf8_lossy(&err_buf).trim().to_string();
            return Err(format_run_as_error(
                if err_str.is_empty() {
                    format!("Pull failed ({status})")
                } else {
                    err_str
                },
                clean_pkg.as_deref(),
            ));
        }
        return Ok(target_str);
    }

    match run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "pull", &norm_remote, &target_str],
        Duration::from_secs(120),
    )
    .await
    {
        Ok(_) => Ok(target_str),
        Err(first_err) => {
            if is_dir {
                return Err(first_err);
            }
            let tmp_file = super::select_ascii_pull_temp_dir().join(format!(
                "logcat_studio_fs_{}_{}.tmp",
                std::process::id(),
                chrono::Utc::now().timestamp_millis()
            ));
            let tmp_str = tmp_file.to_string_lossy().to_string();
            run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "pull", &norm_remote, &tmp_str],
                Duration::from_secs(120),
            )
            .await
            .map_err(|_| first_err)?;
            let dst = target_str.clone();
            tokio::task::spawn_blocking(move || {
                let res = std::fs::copy(&tmp_file, &dst)
                    .map(|_| ())
                    .map_err(|e| format!("Failed to save file: {e}"));
                let _ = std::fs::remove_file(&tmp_file);
                res
            })
            .await
            .map_err(|e| format!("Save file task failed: {e}"))??;
            Ok(target_str)
        }
    }
}

/// 将本地文件上传到设备目标目录（支持公共存储与 `run-as` 应用沙盒流式写入）。
#[tauri::command]
pub async fn adb_fs_push(
    state: tauri::State<'_, AppState>,
    serial: String,
    local_path: String,
    remote_dir: String,
    run_as_pkg: Option<String>,
) -> Result<String, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let explicit_pkg = validate_optional_run_as(run_as_pkg)?;
    let norm_dir = normalize_and_validate_device_path(&remote_dir)?;
    let clean_pkg = explicit_pkg.or_else(|| infer_run_as_package(&norm_dir));
    let src_trimmed = local_path.trim().to_string();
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
        .filter(|n| !n.is_empty() && !n.contains('/') && !n.contains('\0'))
        .ok_or_else(|| "Invalid local file name".to_string())?;
    let remote_target = join_device_path(&norm_dir, file_name);

    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    if let Some(ref pkg) = clean_pkg {
        if meta.len() > MAX_RUN_AS_TRANSFER_BYTES {
            return Err("File exceeds 512 MB transfer limit".to_string());
        }
        let remote_cmd = build_run_as_write_cmd(pkg, &remote_target);
        let mut cmd = Command::new(&adb);
        cmd.args(["-s", &serial, "shell", "-T", &remote_cmd])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        configure_background_command(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start push stream: {e}"))?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Failed to open device stdin".to_string())?;
        let mut file = tokio::fs::File::open(&src_path)
            .await
            .map_err(|e| format!("Failed to open local file: {e}"))?;

        let write_res = tokio::time::timeout(Duration::from_secs(120), async {
            let mut buf = [0u8; 32 * 1024];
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
        .await;

        drop(stdin);
        match write_res {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                let _ = child.kill().await;
                return Err(e);
            }
            Err(_) => {
                let _ = child.kill().await;
                return Err("Push timed out (120s)".to_string());
            }
        }
        let status = child
            .wait()
            .await
            .map_err(|e| format!("Failed to wait push process: {e}"))?;
        if !status.success() {
            let mut err_buf = Vec::new();
            if let Some(mut se) = child.stderr.take() {
                let _ = se.read_to_end(&mut err_buf).await;
            }
            let err_str = String::from_utf8_lossy(&err_buf).trim().to_string();
            return Err(format_run_as_error(
                if err_str.is_empty() {
                    format!("Push failed ({status})")
                } else {
                    err_str
                },
                clean_pkg.as_deref(),
            ));
        }
        return Ok(remote_target);
    }

    run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "push", &src_trimmed, &remote_target],
        Duration::from_secs(120),
    )
    .await?;
    Ok(remote_target)
}

/// 在设备端创建目录（`mkdir -p`）。
#[tauri::command]
pub async fn adb_fs_mkdir(
    state: tauri::State<'_, AppState>,
    serial: String,
    remote_path: String,
    run_as_pkg: Option<String>,
) -> Result<(), String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let explicit_pkg = validate_optional_run_as(run_as_pkg)?;
    let norm_path = normalize_and_validate_device_path(&remote_path)?;
    let clean_pkg = explicit_pkg.or_else(|| infer_run_as_package(&norm_path));
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let quoted = shell_single_quote(&norm_path);
    let cmd = wrap_shell_cmd(format!("mkdir -p {quoted}"), clean_pkg.as_deref());
    run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", &cmd],
        Duration::from_secs(10),
    )
    .await
    .map_err(|e| format_run_as_error(e, clean_pkg.as_deref()))?;
    Ok(())
}

/// 删除设备端文件或目录（内置系统根目录与沙盒根目录保护黑名单）。
#[tauri::command]
pub async fn adb_fs_delete(
    state: tauri::State<'_, AppState>,
    serial: String,
    remote_path: String,
    is_dir: bool,
    run_as_pkg: Option<String>,
) -> Result<(), String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let explicit_pkg = validate_optional_run_as(run_as_pkg)?;
    let norm_path = normalize_and_validate_device_path(&remote_path)?;
    let clean_pkg = explicit_pkg.or_else(|| infer_run_as_package(&norm_path));
    if is_protected_device_path(&norm_path, clean_pkg.as_deref()) {
        return Err(format!("Refusing to delete protected path: {norm_path}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let quoted = shell_single_quote(&norm_path);
    let rm_flag = if is_dir { "-rf" } else { "-f" };
    let cmd = wrap_shell_cmd(format!("rm {rm_flag} {quoted}"), clean_pkg.as_deref());
    run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", &cmd],
        Duration::from_secs(15),
    )
    .await
    .map_err(|e| format_run_as_error(e, clean_pkg.as_deref()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_device_paths_and_protected_roots() {
        assert_eq!(
            normalize_and_validate_device_path("/sdcard//Download/").unwrap(),
            "/sdcard/Download"
        );
        assert_eq!(normalize_and_validate_device_path("/").unwrap(), "/");
        assert!(normalize_and_validate_device_path("sdcard/a").is_err());
        assert!(normalize_and_validate_device_path("/sdcard/../system").is_err());
        assert!(normalize_and_validate_device_path("/sdcard/a\nb").is_err());

        assert!(is_protected_device_path("/", None));
        assert!(is_protected_device_path("/sdcard", None));
        assert!(is_protected_device_path("/data/local/tmp", None));
        assert!(is_protected_device_path("/data/data/com.demo.app", Some("com.demo.app")));
        assert!(!is_protected_device_path(
            "/data/data/com.demo.app/files/test.log",
            Some("com.demo.app")
        ));
        assert!(!is_protected_device_path("/sdcard/Download/a.log", None));
    }

    #[test]
    fn parses_ls_la_toybox_posix_symlinks_and_spaces() {
        let raw = "\
total 24
drwxrwx--x  4 u0_a234 u0_a234     4096 2026-12-20 12:30 .
drwxrwx--x  5 u0_a234 u0_a234     4096 2026-12-20 12:30 ..
drwxrwx--x  2 u0_a234 u0_a234     4096 2026-12-20 12:30 shared_prefs
-rw-------  1 u0_a234 u0_a234     1284 2026-12-20 12:35 my prefs file.xml
lrwxrwxrwx  1 root    root          21 2026-12-20 12:30 link_dir -> /storage/self/primary
-rw-rw----  1 root    everybody    512 Mar  1  2025 legacy.log
";
        let entries = parse_ls_la_output(raw, "/data/data/com.demo.app");
        assert_eq!(entries.len(), 4);
        assert!(entries[0].is_dir);
        assert_eq!(entries[0].name, "shared_prefs");
        assert_eq!(entries[0].path, "/data/data/com.demo.app/shared_prefs");
        assert_eq!(entries[1].name, "legacy.log");
        assert_eq!(entries[1].size, 512);
        assert_eq!(entries[2].name, "link_dir");
        assert!(entries[2].is_symlink);
        assert_eq!(entries[2].link_target.as_deref(), Some("/storage/self/primary"));
        assert_eq!(entries[3].name, "my prefs file.xml");
        assert_eq!(entries[3].size, 1284);
    }

    #[test]
    fn detects_binary_and_quotes_run_as_write_cmd() {
        assert!(!detect_binary_bytes(b"<?xml version=\"1.0\"?><map/>"));
        assert!(detect_binary_bytes(b"SQLite format 3\0\x01\x02"));
        let cmd = build_run_as_write_cmd("com.demo.app", "/data/data/com.demo.app/files/a'b c.xml");
        assert!(cmd.starts_with("run-as com.demo.app sh -c '"));
        assert!(cmd.contains("cat > "));
    }

    #[test]
    fn infers_run_as_package_from_sandbox_paths() {
        assert_eq!(
            infer_run_as_package("/data/data/com.demo.app").as_deref(),
            Some("com.demo.app")
        );
        assert_eq!(
            infer_run_as_package("/data/data/com.demo.app/shared_prefs/a.xml").as_deref(),
            Some("com.demo.app")
        );
        assert_eq!(
            infer_run_as_package("/data/user/0/com.demo.app/files").as_deref(),
            Some("com.demo.app")
        );
        assert_eq!(infer_run_as_package("/data/data"), None);
        assert_eq!(infer_run_as_package("/sdcard/Download"), None);
        assert_eq!(infer_run_as_package("/data/data/123bad/files"), None);
    }
}
