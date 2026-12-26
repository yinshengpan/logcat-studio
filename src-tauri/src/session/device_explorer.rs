//! 设备文件浏览器（Device Explorer）模块。
//!
//! 同时支持两种访问模式：
//! - 公共存储模式：直接访问 `/sdcard`、`/data/local/tmp` 等目录（`adb shell` / `pull` / `push`）；
//! - 应用沙盒模式：通过 `run-as [--user <uid>] <debuggable-pkg>` 访问 `/data/data/<pkg>` 或
//!   `/data/user/<uid>/<pkg>` 下的私有目录；流式预览、拉取与上传均使用 `adb shell -T`（无 PTY
//!   的 shell_v2 协议），同时保留原始二进制 `stdout`、独立 `stderr` 与真实远端退出码。

use super::*;
use crate::adb::{read_stream_capped, run_adb_raw_timeout};
use crate::models::{DeviceFileEntry, DeviceFilePreview};
use std::path::Path;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 预览读取默认上限（1 MiB）。
const DEFAULT_PREVIEW_MAX_BYTES: usize = 1024 * 1024;
/// 预览读取硬上限（2 MiB）。
const HARD_PREVIEW_MAX_BYTES: usize = 2 * 1024 * 1024;
/// `ls -la` 标准输出采集上限（16 MiB），防止超大目录导致无界内存占用。
const MAX_LIST_STDOUT_BYTES: usize = 16 * 1024 * 1024;
/// 流式命令 `stderr` 留存上限（64 KiB），超出部分继续排空至 EOF 防死锁。
const MAX_STDERR_BYTES: usize = 64 * 1024;
/// `run-as` 流式拉取/上传单文件上限（512 MiB），防止误触设备节点或无限流打满磁盘。
const MAX_RUN_AS_TRANSFER_BYTES: u64 = 512 * 1024 * 1024;

/// 推导出的 `run-as` 执行目标（支持主用户与工作资料/多用户 `/data/user/<uid>/<pkg>`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct RunAsTarget {
    pub user_id: Option<String>,
    pub package: String,
}

/// 生成 `run-as [--user <uid>] <pkg>` 命令前缀。
fn run_as_prefix(target: &RunAsTarget) -> String {
    match target.user_id.as_deref() {
        Some(uid) => format!("run-as --user {uid} {}", target.package),
        None => format!("run-as {}", target.package),
    }
}

/// 判断错误信息是否属于可在 Root 设备 / `adb root` 模拟器上直连重试的 `run-as` 失败。
fn is_run_as_fallback_err(msg: &str) -> bool {
    msg.contains("not debuggable")
        || msg.contains("is unknown")
        || msg.contains("Permission denied")
        || msg.contains("Operation not permitted")
}

/// 并发排空子进程 `stderr`（最多留存 64 KiB，后续字节丢弃至 EOF 防止管道写满死锁）。
fn spawn_stderr_drain(
    stderr: Option<tokio::process::ChildStderr>,
) -> tokio::task::JoinHandle<Vec<u8>> {
    tokio::spawn(async move {
        match stderr {
            Some(se) => read_stream_capped(se, MAX_STDERR_BYTES).await.0,
            None => Vec::new(),
        }
    })
}

/// 在带超时的前提下回收 `stderr` 排空任务输出。
async fn finish_stderr_drain(handle: tokio::task::JoinHandle<Vec<u8>>) -> Vec<u8> {
    match tokio::time::timeout(Duration::from_secs(2), handle).await {
        Ok(Ok(bytes)) => bytes,
        _ => Vec::new(),
    }
}

/// 修剪截断字节切片末尾残缺的多字节 UTF-8 序列（最多 3 字节），避免预览结尾出现乱码替换符。
pub(super) fn trim_incomplete_utf8_tail(buf: &mut Vec<u8>) {
    if let Err(err) = std::str::from_utf8(buf)
        && err.error_len().is_none()
        && buf.len() - err.valid_up_to() <= 3
    {
        buf.truncate(err.valid_up_to());
    }
}

/// 规范化并校验设备端绝对路径：要求 `/` 开头、拒绝控制字符及 `..` 目录段（保留合法首尾空格）。
pub(super) fn normalize_and_validate_device_path(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("Device path cannot be empty".to_string());
    }
    if !raw.starts_with('/') {
        return Err("Device path must start with '/'".to_string());
    }
    if raw.chars().any(|c| c.is_control()) {
        return Err("Device path cannot contain control characters".to_string());
    }
    let mut segments = Vec::new();
    for seg in raw.split('/') {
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
pub(super) fn is_protected_device_path(normalized: &str) -> bool {
    const PROTECTED: &[&str] = &[
        "/",
        "/sdcard",
        "/sdcard/Android",
        "/sdcard/Android/data",
        "/sdcard/Android/obb",
        "/storage",
        "/storage/emulated",
        "/storage/emulated/0",
        "/storage/emulated/0/Android",
        "/storage/emulated/0/Android/data",
        "/storage/emulated/0/Android/obb",
        "/storage/self/primary",
        "/data",
        "/data/data",
        "/data/user",
        "/data/user/0",
        "/data/user_de",
        "/data/local",
        "/data/local/tmp",
        "/storage/self",
        "/cache",
        "/system",
        "/system_ext",
        "/vendor",
        "/product",
        "/odm",
        "/oem",
        "/metadata",
        "/efs",
        "/persist",
        "/apex",
        "/proc",
        "/sys",
        "/dev",
        "/etc",
        "/mnt",
        "/mnt/user",
        "/mnt/pass_through",
    ];
    if PROTECTED.contains(&normalized) {
        return true;
    }

    // 无论是否传入 run_as_pkg，均拒绝删除任意用户的沙盒根目录（含 DE 存储）与多用户根目录
    let segs: Vec<&str> = normalized.trim_start_matches('/').split('/').collect();
    if matches!(segs.as_slice(), ["data", "data", _]) {
        return true;
    }
    if let ["data", "user" | "user_de", uid] | ["data", "user" | "user_de", uid, _] =
        segs.as_slice()
        && !uid.is_empty()
        && uid.bytes().all(|b| b.is_ascii_digit())
    {
        return true;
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

/// 构造安全的原子上传 `run-as [--user <uid>] <pkg> sh -c '...'` 远端命令：
/// 先写入同级唯一 `.part` 文件并保留原文件权限，再 `mv -f` 原子覆盖，避免中途断开留下损坏文件或改变权限位。
pub(super) fn build_run_as_write_cmd(target: &RunAsTarget, remote_target: &str) -> String {
    let part = format!(
        "{remote_target}.lc_push_{}_{}.part",
        std::process::id(),
        super::next_temp_seq()
    );
    let q_part = shell_single_quote(&part);
    let q_dst = shell_single_quote(remote_target);
    let inner = format!(
        "cat > {q_part} && {{ if [ -e {q_dst} ]; then chmod --reference={q_dst} {q_part} 2>/dev/null || chmod 0660 {q_part} 2>/dev/null || true; fi; mv -f -- {q_part} {q_dst}; }} || {{ rm -f -- {q_part}; exit 1; }}"
    );
    format!("{} sh -c {}", run_as_prefix(target), shell_single_quote(&inner))
}

/// 判断 token 是否为 `HH:MM` 或 4 位年份（用于收紧 POSIX `ls -la` 月份格式识别）。
fn is_posix_time_or_year(tok: &str) -> bool {
    let b = tok.as_bytes();
    if b.len() == 4 && b.iter().all(|c| c.is_ascii_digit()) {
        return true;
    }
    b.len() == 5
        && b[2] == b':'
        && b[0].is_ascii_digit()
        && b[1].is_ascii_digit()
        && b[3].is_ascii_digit()
        && b[4].is_ascii_digit()
}

/// 解析 Android `ls -la` 输出（兼容 toybox ISO 日期、POSIX 月份日期、设备节点、软链及含前后空格文件名）。
pub(super) fn parse_ls_la_output(raw: &str, base_dir: &str) -> Vec<DeviceFileEntry> {
    let mut entries = Vec::new();
    for line in raw.lines() {
        // 仅去除 CR，禁止 trim 末尾空格以保留合法文件名尾随空白
        let raw_line = line.trim_end_matches('\r');
        let trimmed_start = raw_line.trim_start();
        if trimmed_start.is_empty() || trimmed_start.starts_with("total ") {
            continue;
        }
        // 权限字段首字符标识文件类型，至少 10 个字符（如 drwxrwx--x）
        let Some(first_ws) = trimmed_start.find(char::is_whitespace) else {
            continue;
        };
        let perms = &trimmed_start[..first_ws];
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
        let is_device_node = perms.starts_with('b') || perms.starts_with('c');
        let rest = trimmed_start[first_ws..].trim_start();

        // 按顺序提取 token 及其在 `rest` 中的 [start, end) 字节偏移，以便原样保留文件名内/前后空格
        let mut spans: Vec<(usize, usize, &str)> = Vec::new();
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
            spans.push((start, idx, &rest[start..idx]));
        }

        // 查找日期列起始位置：
        // - toybox 格式：`YYYY-MM-DD HH:MM <name>`
        // - POSIX 格式：`Mon DD HH:MM|YYYY <name>`
        let mut parsed_date_end: Option<(u64, String, usize)> = None;
        for i in 1..spans.len() {
            let tok = spans[i].2;
            let is_iso_date = tok.len() == 10
                && tok.as_bytes()[4] == b'-'
                && tok.as_bytes()[7] == b'-'
                && tok
                    .bytes()
                    .enumerate()
                    .all(|(p, b)| p == 4 || p == 7 || b.is_ascii_digit());
            if is_iso_date && i + 2 < spans.len() {
                let time_tok = spans[i + 1].2;
                let time_end = spans[i + 1].1;
                let size = if is_device_node {
                    0
                } else {
                    spans[i - 1].2.parse::<u64>().unwrap_or(0)
                };
                let modified = format!("{tok} {time_tok}");
                let name_start = if bytes.get(time_end) == Some(&b' ') {
                    time_end + 1
                } else {
                    spans[i + 2].0
                };
                parsed_date_end = Some((size, modified, name_start));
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
                && spans[i + 1]
                    .2
                    .parse::<u8>()
                    .is_ok_and(|day| (1..=31).contains(&day))
                && is_posix_time_or_year(spans[i + 2].2)
            {
                let time_end = spans[i + 2].1;
                let size = if is_device_node {
                    0
                } else {
                    spans[i - 1].2.parse::<u64>().unwrap_or(0)
                };
                let modified = format!("{} {} {}", tok, spans[i + 1].2, spans[i + 2].2);
                let name_start = if bytes.get(time_end) == Some(&b' ') {
                    time_end + 1
                } else {
                    spans[i + 3].0
                };
                parsed_date_end = Some((size, modified, name_start));
                break;
            }
        }

        let Some((size, modified, name_start)) = parsed_date_end else {
            continue;
        };
        if name_start >= rest.len() {
            continue;
        }
        let raw_name = &rest[name_start..];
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

/// 构造 `ls` / `rm` / `mkdir` / `cat` 等单条远端 shell 命令（可选前缀 `run-as [--user <uid>] <pkg>`）。
fn wrap_shell_cmd(base_cmd: String, run_as_target: Option<&RunAsTarget>) -> String {
    match run_as_target {
        Some(target) => format!("{} {base_cmd}", run_as_prefix(target)),
        None => base_cmd,
    }
}

/// 从设备绝对路径中自动推导可选的 `run-as` 目标（支持 `/data/data/<pkg>...`、`/data/user/<uid>/<pkg>...` 与 `/data/user_de/<uid>/<pkg>...`）。
pub(super) fn infer_run_as_target(normalized_path: &str) -> Option<RunAsTarget> {
    if let Some(rest) = normalized_path.strip_prefix("/data/data/") {
        let pkg = rest.split('/').next().unwrap_or("");
        return if is_valid_package_name(pkg) {
            Some(RunAsTarget {
                user_id: None,
                package: pkg.to_string(),
            })
        } else {
            None
        };
    }
    for prefix in ["/data/user/", "/data/user_de/"] {
        if let Some(rest) = normalized_path.strip_prefix(prefix) {
            let mut parts = rest.split('/');
            let uid = parts.next().unwrap_or("");
            let pkg = parts.next().unwrap_or("");
            if !uid.is_empty() && uid.bytes().all(|b| b.is_ascii_digit()) && is_valid_package_name(pkg)
            {
                return Some(RunAsTarget {
                    user_id: if uid == "0" {
                        None
                    } else {
                        Some(uid.to_string())
                    },
                    package: pkg.to_string(),
                });
            }
            return None;
        }
    }
    None
}

/// 将显式 `run_as_pkg` 与路径推导结果合并为最终的 [`RunAsTarget`]。
fn resolve_run_as_target(explicit_pkg: Option<String>, norm_path: &str) -> Option<RunAsTarget> {
    if let Some(pkg) = explicit_pkg {
        let inferred_user = infer_run_as_target(norm_path).and_then(|t| t.user_id);
        return Some(RunAsTarget {
            user_id: inferred_user,
            package: pkg,
        });
    }
    infer_run_as_target(norm_path)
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
    super::sanitize_local_filename(name, "device_file")
}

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
    if stdout_truncated
        && let Some(last_nl) = stdout_bytes.iter().rposition(|&b| b == b'\n')
    {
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
pub(super) async fn list_device_dir_internal(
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
                if is_run_as_fallback_err(&run_as_err)
                    && let Ok(direct_list) =
                        run_ls_once(&adb, serial, &direct_cmd, &norm_path, use_shell_t).await
                {
                    return Ok(direct_list);
                }
                return Err(format_run_as_error(run_as_err, Some(&target.package)));
            }
        }
    }
    run_ls_once(&adb, serial, &direct_cmd, &norm_path, use_shell_t).await
}

/// 直接拉取前先执行轻量远端 `stat -L -c %s`（跟随软链）检查体积上限，避免超大软链目标文件先完整落盘再被拒绝。
async fn check_remote_file_size_limit(
    adb: &Path,
    serial: &str,
    norm_remote: &str,
    max_bytes: u64,
) -> Result<(), String> {
    let q_path = shell_single_quote(norm_remote);
    let cmd = format!(
        "stat -L -c %s -- {q_path} 2>/dev/null || stat -c %s -- {q_path} 2>/dev/null"
    );
    if let Ok(out) = run_adb_capture_timeout(
        adb,
        &["-s", serial, "shell", &cmd],
        Duration::from_secs(5),
    )
    .await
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

/// 应用退出时清理当前进程专属的 Device Explorer 临时拉取目录 `<temp>/logcat-studio-explorer-<pid>/`。
/// 仅在进程运行期实际探测过 ASCII 临时目录时清理，避免退出主线程触发磁盘写探测。
pub fn cleanup_explorer_temp_dir_on_exit() {
    let Some(base) = super::cached_ascii_pull_temp_dir_if_initialized() else {
        return;
    };
    let dir = base.join(format!("logcat-studio-explorer-{}", std::process::id()));
    if dir.exists() {
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// 供 `storage_inspector` 复用的内部单文件拉取入口（复用 `run-as` / Root 透明回退与 `shell -T` 二进制无损传输，并强制流式上限）。
pub(super) async fn pull_device_file_to_path_internal(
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
        let remote_cmd = wrap_shell_cmd(
            format!("cat -- {}", shell_single_quote(&norm_remote)),
            Some(run_as_target),
        );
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
                    check_remote_file_size_limit(&adb, serial, &norm_remote, max_bytes).await?;
                    match direct_adb_pull(&adb, serial, &norm_remote, &target_str, false).await {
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

/// 列出设备指定目录的文件与子目录（支持透明多用户 `run-as` 沙盒回退与非 Root 受限目录引导）。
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
    let has_explicit = explicit_pkg.is_some();
    let norm_path = normalize_and_validate_device_path(&path)?;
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

    let use_shell_t = is_shell_t_binary_safe_cached(&state, &adb, &serial).await;
    if let Some(ref target) = effective_target {
        let run_as_cmd = wrap_shell_cmd(direct_cmd.clone(), Some(target));
        match run_ls_once(&adb, &serial, &run_as_cmd, &norm_path, use_shell_t).await {
            Ok(list) => return Ok(list),
            Err(run_as_err) => {
                // 仅在自动推断 `run-as` 且命中权限/未开启调试类错误时直连重试，避免超时双重等待或绕过显式包名
                if !has_explicit
                    && is_run_as_fallback_err(&run_as_err)
                    && let Ok(direct_list) =
                        run_ls_once(&adb, &serial, &direct_cmd, &norm_path, use_shell_t).await
                {
                    return Ok(direct_list);
                }
                return Err(format_run_as_error(run_as_err, Some(&target.package)));
            }
        }
    }

    let direct_res = run_ls_once(&adb, &serial, &direct_cmd, &norm_path, use_shell_t).await;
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
            return Ok(vec![synthetic_dir_entry("/data/local", "tmp", "drwxrwx--x")]);
        }
        "/data/user" => {
            return Ok(vec![synthetic_dir_entry("/data/user", "0", "drwxrwx--x")]);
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
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let explicit_pkg = validate_optional_run_as(run_as_pkg)?;
    let has_explicit = explicit_pkg.is_some();
    let norm_path = normalize_and_validate_device_path(&path)?;
    let target = resolve_run_as_target(explicit_pkg, &norm_path);
    let limit = max_bytes
        .unwrap_or(DEFAULT_PREVIEW_MAX_BYTES)
        .clamp(1024, HARD_PREVIEW_MAX_BYTES);
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let direct_cmd = format!("cat -- {}", shell_single_quote(&norm_path));
    let use_shell_t = is_shell_t_binary_safe_cached(&state, &adb, &serial).await;
    if let Some(ref run_as_target) = target {
        let run_as_cmd = wrap_shell_cmd(direct_cmd.clone(), Some(run_as_target));
        match stream_preview_once(
            &adb,
            &serial,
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
                if !has_explicit
                    && is_run_as_fallback_err(&err)
                    && let Ok(direct_preview) = stream_preview_once(
                        &adb,
                        &serial,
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
                Err(format_run_as_error(err, Some(&run_as_target.package)))
            }
        }
    } else {
        stream_preview_once(
            &adb,
            &serial,
            &direct_cmd,
            &norm_path,
            None,
            limit,
            use_shell_t,
        )
        .await
    }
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
pub(super) async fn is_shell_t_binary_safe_cached(state: &AppState, adb: &Path, serial: &str) -> bool {
    let key = (adb.to_path_buf(), serial.to_string());
    if let Some(cached) = state.shell_t_cache.lock().await.get(&key).copied() {
        return cached;
    }
    let probed = probe_shell_t_binary_safe(adb, serial).await;
    if let Some(val) = probed {
        let mut cache = state.shell_t_cache.lock().await;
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
async fn probe_readable_regular_file(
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
fn copy_dir_all(src: &Path, dst: &Path) -> Result<(), String> {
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
            let tmp_parent = super::select_ascii_pull_temp_dir_async().await.join(format!(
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
    let has_explicit = explicit_pkg.is_some();
    let norm_remote = normalize_and_validate_device_path(&remote_path)?;
    let target = resolve_run_as_target(explicit_pkg, &norm_remote);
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
            let base_name = norm_remote.rsplit('/').next().unwrap_or("device_file");
            let safe = sanitize_local_filename(base_name);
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
                && direct_adb_pull(&adb, &serial, &norm_remote, &target_str, true)
                    .await
                    .is_ok()
            {
                return Ok(target_str);
            }
            return Err(
                "应用沙盒 (run-as) 模式暂不支持直接拉取整个目录，请进入目录选择文件下载".to_string(),
            );
        }
        let remote_cmd = wrap_shell_cmd(
            format!("cat -- {}", shell_single_quote(&norm_remote)),
            Some(run_as_target),
        );
        let use_shell_t = is_shell_t_binary_safe_cached(&state, &adb, &serial).await;
        match stream_pull_once(
            &adb,
            &serial,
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
                if !has_explicit
                    && is_run_as_fallback_err(&err)
                    && direct_adb_pull(&adb, &serial, &norm_remote, &target_str, false)
                        .await
                        .is_ok()
                {
                    return Ok(target_str);
                }
                return Err(format_run_as_error(err, Some(&run_as_target.package)));
            }
        }
    }

    direct_adb_pull(&adb, &serial, &norm_remote, &target_str, is_dir).await?;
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

/// 将本地文件上传到设备目标目录（支持公共存储与多用户 `run-as` 应用沙盒流式写入）。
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
    let has_explicit = explicit_pkg.is_some();
    let norm_dir = normalize_and_validate_device_path(&remote_dir)?;
    let target = resolve_run_as_target(explicit_pkg, &norm_dir);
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
        if !is_shell_t_binary_safe_cached(&state, &adb, &serial).await {
            if !has_explicit
                && direct_adb_push(&adb, &serial, &src_path, &src_trimmed, &remote_target)
                    .await
                    .is_ok()
            {
                return Ok(remote_target);
            }
            return Err(
                "当前设备/ADB 不支持 shell -T 二进制通道，无法安全上传到应用沙盒 (run-as) 目录".to_string(),
            );
        }
        let remote_cmd = build_run_as_write_cmd(run_as_target, &remote_target);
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
        let stderr_task = spawn_stderr_drain(child.stderr.take());
        let mut file = match tokio::fs::File::open(&src_path).await {
            Ok(f) => f,
            Err(e) => {
                let _ = child.kill().await;
                let _ = finish_stderr_drain(stderr_task).await;
                return Err(format!("Failed to open local file: {e}"));
            }
        };

        let write_res = tokio::time::timeout(Duration::from_secs(120), async {
            // 改用堆缓冲，避免 async 状态机跨 .await 持有 32 KiB 栈数组导致 Windows 1 MB 默认线程栈溢出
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
        .await;

        drop(stdin);
        let status = match write_res {
            Ok(Ok(())) => match tokio::time::timeout(Duration::from_secs(10), child.wait()).await {
                Ok(Ok(st)) => st,
                Ok(Err(e)) => {
                    let _ = finish_stderr_drain(stderr_task).await;
                    return Err(format!("Failed to wait push process: {e}"));
                }
                Err(_) => {
                    let _ = child.kill().await;
                    let _ = finish_stderr_drain(stderr_task).await;
                    return Err("Push wait timed out".to_string());
                }
            },
            Ok(Err(write_err)) => {
                // 如遇 BrokenPipe，优先等待子进程自然退出以取回真实 run-as stderr
                let exited = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                if exited.is_err() {
                    let _ = child.kill().await;
                }
                let err_buf = finish_stderr_drain(stderr_task).await;
                let err_str = String::from_utf8_lossy(&err_buf).trim().to_string();
                let combined = if err_str.is_empty() {
                    write_err
                } else {
                    err_str
                };
                if !has_explicit
                    && is_run_as_fallback_err(&combined)
                    && direct_adb_push(&adb, &serial, &src_path, &src_trimmed, &remote_target)
                        .await
                        .is_ok()
                {
                    return Ok(remote_target);
                }
                return Err(format_run_as_error(combined, Some(&run_as_target.package)));
            }
            Err(_) => {
                let _ = child.kill().await;
                let _ = finish_stderr_drain(stderr_task).await;
                return Err("Push timed out (120s)".to_string());
            }
        };

        let err_buf = finish_stderr_drain(stderr_task).await;
        if !status.success() {
            let err_str = String::from_utf8_lossy(&err_buf).trim().to_string();
            let detail = if err_str.is_empty() {
                format!("Push failed ({status})")
            } else {
                err_str
            };
            if !has_explicit
                && is_run_as_fallback_err(&detail)
                && direct_adb_push(&adb, &serial, &src_path, &src_trimmed, &remote_target)
                    .await
                    .is_ok()
            {
                return Ok(remote_target);
            }
            return Err(format_run_as_error(detail, Some(&run_as_target.package)));
        }
        return Ok(remote_target);
    }

    direct_adb_push(&adb, &serial, &src_path, &src_trimmed, &remote_target).await?;
    Ok(remote_target)
}

/// 判断远端规范化路径是否位于应用沙盒目录（`/data/data/`、`/data/user/`、`/data/user_de/`）。
fn is_app_sandbox_path(norm_path: &str) -> bool {
    norm_path.starts_with("/data/data/")
        || norm_path.starts_with("/data/user/")
        || norm_path.starts_with("/data/user_de/")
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

    let remote_stage = format!("/data/local/tmp/.lc_push_{pid}_{seq}.part");
    let remote_part = format!("{norm_path}.lc_push_{pid}_{seq}.part");
    let tmp_str = tmp_file.to_string_lossy().into_owned();
    let push_res = direct_adb_push(adb, serial, &tmp_file, &tmp_str, &remote_stage).await;
    let _ = tokio::fs::remove_file(&tmp_file).await;
    push_res?;

    let q_stage = shell_single_quote(&remote_stage);
    let q_part = shell_single_quote(&remote_part);
    let q_dst = shell_single_quote(norm_path);
    let parent = norm_path
        .rsplit_once('/')
        .map(|(p, _)| if p.is_empty() { "/" } else { p })
        .unwrap_or("/");
    let q_parent = shell_single_quote(parent);
    let install_cmd = format!(
        "cp -- {q_stage} {q_part} \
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
         && mv -f -- {q_part} {q_dst} \
         && rm -f -- {q_stage} \
         || {{ rc=$?; rm -f -- {q_part} {q_stage}; exit $rc; }}"
    );
    let install_res = run_shell_mutation(state, adb, serial, &install_cmd, Duration::from_secs(15)).await;
    if install_res.is_err() {
        let cleanup_cmd = format!("rm -f -- {q_part} {q_stage}");
        let _ = run_adb_capture_timeout(
            adb,
            &["-s", serial, "shell", &cleanup_cmd],
            Duration::from_secs(5),
        )
        .await;
    }
    install_res
}

/// 将内存字节原子写入设备指定文件路径（沙盒路径优先通过 `run-as` + `shell -T` 写 `.part` 保留权限后 `mv -f`，
/// `run-as` 不可用时与读取接口对齐透明回退至 Root `/data/local/tmp` 中转并尽量保持属主/权限/SELinux）。
pub(super) async fn push_bytes_to_device_file_internal(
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
        let remote_cmd = build_run_as_write_cmd(run_as_target, &norm_path);
        let mut cmd = Command::new(&adb);
        cmd.args(["-s", serial, "shell", "-T", &remote_cmd])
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
        let stderr_task = spawn_stderr_drain(child.stderr.take());
        let write_res = tokio::time::timeout(Duration::from_secs(30), async {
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
        .await;
        drop(stdin);
        let status = match write_res {
            Ok(Ok(())) => match tokio::time::timeout(Duration::from_secs(10), child.wait()).await {
                Ok(Ok(st)) => st,
                Ok(Err(e)) => {
                    let _ = finish_stderr_drain(stderr_task).await;
                    return Err(format!("Failed to wait push process: {e}"));
                }
                Err(_) => {
                    let _ = child.kill().await;
                    let _ = finish_stderr_drain(stderr_task).await;
                    return Err("Push finish timed out".to_string());
                }
            },
            Ok(Err(write_err)) => {
                // 如遇 BrokenPipe，优先等待子进程自然退出以取回真实 run-as stderr
                let exited = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                if exited.is_err() {
                    let _ = child.kill().await;
                }
                let err_buf = finish_stderr_drain(stderr_task).await;
                let err_str = String::from_utf8_lossy(&err_buf).trim().to_string();
                let combined = if err_str.is_empty() { write_err } else { err_str };
                if is_run_as_fallback_err(&combined) {
                    return push_bytes_via_root_staging(state, &adb, serial, &norm_path, bytes)
                        .await
                        .map_err(|_| format_run_as_error(combined, Some(&run_as_target.package)));
                }
                return Err(format_run_as_error(combined, Some(&run_as_target.package)));
            }
            Err(_) => {
                let _ = child.kill().await;
                let _ = finish_stderr_drain(stderr_task).await;
                return Err("Push timed out (30s)".to_string());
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
        if !is_run_as_fallback_err(&detail) {
            return Err(format_run_as_error(detail, Some(&run_as_target.package)));
        }
        return push_bytes_via_root_staging(state, &adb, serial, &norm_path, bytes)
            .await
            .map_err(|_| format_run_as_error(detail, Some(&run_as_target.package)));
    }

    if is_sandbox {
        return push_bytes_via_root_staging(state, &adb, serial, &norm_path, bytes).await;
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

/// 删除设备端存在的可选辅助文件（如 `SharedPreferences` 的 `.xml.bak` 备份）；
/// 构造可同时兼容 `run-as` 与普通 `sh` 的幂等删除命令（`rm -f` 是单可执行文件且文件不存在时返回 0）。
fn build_remove_file_if_exists_cmd(norm_path: &str) -> String {
    format!("rm -f -- {}", shell_single_quote(norm_path))
}

/// 删除设备端指定路径文件（若存在则静默移除；不存在视为成功），
/// 支持与读写一致的 Root 回退链路，避免 `.bak` 残留导致 Android 启动时静默回滚旧配置。
pub(super) async fn remove_device_file_if_exists_internal(
    state: &AppState,
    serial: &str,
    remote_path: &str,
    run_as_pkg: Option<String>,
) -> Result<(), String> {
    if !is_valid_serial(serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let explicit_pkg = validate_optional_run_as(run_as_pkg)?;
    let norm_path = normalize_and_validate_device_path(remote_path)?;
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let direct_cmd = build_remove_file_if_exists_cmd(&norm_path);
    if let Some(ref run_as_target) = resolve_run_as_target(explicit_pkg, &norm_path) {
        let cmd = wrap_shell_cmd(direct_cmd.clone(), Some(run_as_target));
        match run_shell_mutation(state, &adb, serial, &cmd, Duration::from_secs(8)).await {
            Ok(()) => Ok(()),
            Err(err) => {
                if is_run_as_fallback_err(&err) {
                    run_shell_mutation(state, &adb, serial, &direct_cmd, Duration::from_secs(8))
                        .await
                        .map_err(|_| format_run_as_error(err, Some(&run_as_target.package)))
                } else {
                    Err(format_run_as_error(err, Some(&run_as_target.package)))
                }
            }
        }
    } else {
        run_shell_mutation(state, &adb, serial, &direct_cmd, Duration::from_secs(8)).await
    }
}

const LEGACY_OK_MARKER: &str = "__LC_OK__";
const LEGACY_ERR_MARKER: &str = "__LC_ERR__";

/// 解析旧版 legacy `adb shell` 附带退出哨兵的输出，避免非 `shell_v2` 环境吞掉失败退出码。
fn parse_legacy_mutation_output(output: &str) -> Result<(), String> {
    let trimmed = output.trim_end();
    if trimmed.ends_with(LEGACY_OK_MARKER) {
        return Ok(());
    }
    let clean = trimmed
        .strip_suffix(LEGACY_ERR_MARKER)
        .unwrap_or(trimmed)
        .trim();
    if clean.is_empty() {
        Err("Remote command failed".to_string())
    } else {
        Err(clean.to_string())
    }
}

/// 执行设备端变更命令（`mkdir`/`rm`）：支持 `shell -T` 时直接校验真实退出码，
/// 旧版 legacy shell 则附加哨兵标记准确识别失败，确保 `run-as` 回退链路可靠生效。
async fn run_shell_mutation(
    state: &AppState,
    adb: &Path,
    serial: &str,
    cmd: &str,
    timeout: Duration,
) -> Result<(), String> {
    let use_shell_t = is_shell_t_binary_safe_cached(state, adb, serial).await;
    if use_shell_t {
        run_adb_capture_timeout(adb, &["-s", serial, "shell", "-T", cmd], timeout).await?;
        Ok(())
    } else {
        let wrapped = format!(
            "({cmd}) && echo '{LEGACY_OK_MARKER}' || echo '{LEGACY_ERR_MARKER}'"
        );
        let out = run_adb_capture_timeout(adb, &["-s", serial, "shell", &wrapped], timeout).await?;
        parse_legacy_mutation_output(&out)
    }
}

/// 在设备端创建目录（`mkdir -p --`；自动推断 `run-as` 失败时支持直连回退）。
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
    let has_explicit = explicit_pkg.is_some();
    let norm_path = normalize_and_validate_device_path(&remote_path)?;
    let target = resolve_run_as_target(explicit_pkg, &norm_path);
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let direct_cmd = format!("mkdir -p -- {}", shell_single_quote(&norm_path));
    if let Some(ref run_as_target) = target {
        let cmd = wrap_shell_cmd(direct_cmd.clone(), Some(run_as_target));
        match run_shell_mutation(&state, &adb, &serial, &cmd, Duration::from_secs(10)).await {
            Ok(()) => Ok(()),
            Err(err) => {
                if !has_explicit
                    && is_run_as_fallback_err(&err)
                    && run_shell_mutation(&state, &adb, &serial, &direct_cmd, Duration::from_secs(10))
                        .await
                        .is_ok()
                {
                    return Ok(());
                }
                Err(format_run_as_error(err, Some(&run_as_target.package)))
            }
        }
    } else {
        run_shell_mutation(&state, &adb, &serial, &direct_cmd, Duration::from_secs(10)).await
    }
}

/// 删除设备端文件或目录（内置系统根目录与多用户沙盒根目录保护黑名单；支持直连回退）。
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
    let has_explicit = explicit_pkg.is_some();
    let norm_path = normalize_and_validate_device_path(&remote_path)?;
    let target = resolve_run_as_target(explicit_pkg, &norm_path);
    if is_protected_device_path(&norm_path) {
        return Err(format!("Refusing to delete protected path: {norm_path}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let rm_flag = if is_dir { "-rf" } else { "-f" };
    let direct_cmd = format!("rm {rm_flag} -- {}", shell_single_quote(&norm_path));
    if let Some(ref run_as_target) = target {
        let cmd = wrap_shell_cmd(direct_cmd.clone(), Some(run_as_target));
        match run_shell_mutation(&state, &adb, &serial, &cmd, Duration::from_secs(15)).await {
            Ok(()) => Ok(()),
            Err(err) => {
                if !has_explicit
                    && is_run_as_fallback_err(&err)
                    && run_shell_mutation(&state, &adb, &serial, &direct_cmd, Duration::from_secs(15))
                        .await
                        .is_ok()
                {
                    return Ok(());
                }
                Err(format_run_as_error(err, Some(&run_as_target.package)))
            }
        }
    } else {
        run_shell_mutation(&state, &adb, &serial, &direct_cmd, Duration::from_secs(15)).await
    }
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

        assert!(is_protected_device_path("/"));
        assert!(is_protected_device_path("/sdcard"));
        assert!(is_protected_device_path("/sdcard/Android"));
        assert!(is_protected_device_path("/sdcard/Android/data"));
        assert!(is_protected_device_path("/sdcard/Android/obb"));
        assert!(is_protected_device_path("/storage/emulated/0/Android/data"));
        assert!(is_protected_device_path("/storage/self/primary"));
        assert!(is_protected_device_path("/data/local/tmp"));
        assert!(is_protected_device_path("/data/data/com.demo.app"));
        assert!(is_protected_device_path("/data/user_de"));
        assert!(is_protected_device_path("/storage/self"));
        assert!(is_protected_device_path("/cache"));
        assert!(is_protected_device_path("/metadata"));
        assert!(is_protected_device_path("/persist"));
        assert!(is_protected_device_path("/system_ext"));
        assert!(is_protected_device_path("/odm"));
        assert!(is_protected_device_path("/oem"));
        assert!(is_protected_device_path("/efs"));
        assert!(is_protected_device_path("/mnt/user"));
        assert!(is_protected_device_path("/mnt/pass_through"));
        assert!(is_protected_device_path("/data/user/10"));
        assert!(is_protected_device_path("/data/user/10/com.demo.app"));
        assert!(is_protected_device_path("/data/user_de/0/com.demo.app"));
        assert!(!is_protected_device_path(
            "/data/data/com.demo.app/files/test.log"
        ));
        assert!(!is_protected_device_path(
            "/data/user/10/com.demo.app/files/test.log"
        ));
        assert!(!is_protected_device_path("/sdcard/Download/a.log"));

        assert!(parse_legacy_mutation_output(&format!("\n{LEGACY_OK_MARKER}\n")).is_ok());
        assert_eq!(
            parse_legacy_mutation_output(&format!("rm: Permission denied\n{LEGACY_ERR_MARKER}")).unwrap_err(),
            "rm: Permission denied"
        );
        assert!(parse_legacy_mutation_output("").is_err());
    }

    #[test]
    fn parses_ls_la_toybox_posix_symlinks_devices_and_spaces() {
        let raw = "\
total 24
drwxrwx--x  4 u0_a234 u0_a234     4096 2026-12-20 12:30 .
drwxrwx--x  5 u0_a234 u0_a234     4096 2026-12-20 12:30 ..
drwxrwx--x  2 u0_a234 u0_a234     4096 2026-12-20 12:30 shared_prefs
-rw-------  1 u0_a234 u0_a234     1284 2026-12-20 12:35  lead and trail.xml 
lrwxrwxrwx  1 root    root          21 2026-12-20 12:30 link_dir -> /storage/self/primary
-rw-rw----  1 root    everybody    512 Mar  1  2025 legacy.log
crw-rw-rw-  1 root    root      1,   3 2026-12-20 12:30 null
-rw-rw----  1 root    May         4096 2026-12-20 12:30 group_may.txt
";
        let entries = parse_ls_la_output(raw, "/data/data/com.demo.app");
        assert_eq!(entries.len(), 6);
        assert!(entries[0].is_dir);
        assert_eq!(entries[0].name, "shared_prefs");
        assert_eq!(entries[0].path, "/data/data/com.demo.app/shared_prefs");
        let spaced = entries
            .iter()
            .find(|e| e.name.contains("lead and trail"))
            .unwrap();
        assert_eq!(spaced.name, " lead and trail.xml ");
        assert_eq!(spaced.size, 1284);
        let legacy = entries.iter().find(|e| e.name == "legacy.log").unwrap();
        assert_eq!(legacy.size, 512);
        let link = entries.iter().find(|e| e.name == "link_dir").unwrap();
        assert!(link.is_symlink);
        assert_eq!(link.link_target.as_deref(), Some("/storage/self/primary"));
        let dev_null = entries.iter().find(|e| e.name == "null").unwrap();
        assert_eq!(dev_null.size, 0);
        let group_may = entries.iter().find(|e| e.name == "group_may.txt").unwrap();
        assert_eq!(group_may.size, 4096);
        assert_eq!(group_may.modified, "2026-12-20 12:30");
    }

    #[test]
    fn detects_binary_trims_utf8_and_quotes_run_as_write_cmd() {
        assert!(!detect_binary_bytes(b"<?xml version=\"1.0\"?><map/>"));
        assert!(detect_binary_bytes(b"SQLite format 3\0\x01\x02"));

        let target = RunAsTarget {
            user_id: Some("10".to_string()),
            package: "com.demo.app".to_string(),
        };
        let cmd = build_run_as_write_cmd(&target, "/data/user/10/com.demo.app/files/a'b c.xml");
        assert!(cmd.starts_with("run-as --user 10 com.demo.app sh -c '"));
        assert!(cmd.contains("cat > "));

        // 截断的 3 字节中文 UTF-8 结尾应被安全修剪
        let mut s = "你好世界".as_bytes().to_vec();
        s.pop();
        trim_incomplete_utf8_tail(&mut s);
        assert_eq!(std::str::from_utf8(&s).unwrap(), "你好世");
    }

    #[test]
    fn infers_run_as_target_including_multi_user_paths() {
        assert_eq!(
            infer_run_as_target("/data/data/com.demo.app"),
            Some(RunAsTarget {
                user_id: None,
                package: "com.demo.app".to_string(),
            })
        );
        assert_eq!(
            infer_run_as_target("/data/user/0/com.demo.app/files"),
            Some(RunAsTarget {
                user_id: None,
                package: "com.demo.app".to_string(),
            })
        );
        assert_eq!(
            infer_run_as_target("/data/user/10/com.demo.app/shared_prefs/a.xml"),
            Some(RunAsTarget {
                user_id: Some("10".to_string()),
                package: "com.demo.app".to_string(),
            })
        );
        assert_eq!(infer_run_as_target("/data/data"), None);
        assert_eq!(infer_run_as_target("/data/user/10"), None);
        assert_eq!(
            infer_run_as_target("/data/user_de/0/com.demo.app/databases"),
            Some(RunAsTarget {
                user_id: None,
                package: "com.demo.app".to_string(),
            })
        );
        assert_eq!(
            infer_run_as_target("/data/user_de/11/com.demo.app/files"),
            Some(RunAsTarget {
                user_id: Some("11".to_string()),
                package: "com.demo.app".to_string(),
            })
        );
        assert_eq!(
            normalize_and_validate_device_path("/data/data/com.demo.app/ lead and trail.xml ")
                .unwrap(),
            "/data/data/com.demo.app/ lead and trail.xml "
        );
        assert!(normalize_and_validate_device_path("relative/path").is_err());
        assert!(normalize_and_validate_device_path("/data/a\nb").is_err());
        assert_eq!(infer_run_as_target("/sdcard/Download"), None);
        assert_eq!(infer_run_as_target("/data/data/123bad/files"), None);
    }

    #[test]
    fn copy_dir_all_preserves_nested_tree() {
        let base = std::env::temp_dir().join(format!(
            "logcat_studio_copy_dir_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let src = base.join("src");
        let dst = base.join("中文目标目录");
        std::fs::create_dir_all(src.join("nested")).unwrap();
        std::fs::write(src.join("a.txt"), b"hello").unwrap();
        std::fs::write(src.join("nested").join("b.log"), b"world").unwrap();

        copy_dir_all(&src, &dst).unwrap();
        assert_eq!(std::fs::read(dst.join("a.txt")).unwrap(), b"hello");
        assert_eq!(
            std::fs::read(dst.join("nested").join("b.log")).unwrap(),
            b"world"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn remove_file_cmd_works_under_run_as_without_shell_keywords() {
        let target = infer_run_as_target("/data/data/com.demo.app/shared_prefs/prefs.xml.bak")
            .unwrap();
        let direct = build_remove_file_if_exists_cmd("/data/data/com.demo.app/shared_prefs/prefs.xml.bak");
        let wrapped = wrap_shell_cmd(direct.clone(), Some(&target));
        assert_eq!(
            wrapped,
            "run-as com.demo.app rm -f -- '/data/data/com.demo.app/shared_prefs/prefs.xml.bak'"
        );
        assert!(!wrapped.contains("if ["));
        assert!(!wrapped.contains(';'));
        assert!(!direct.contains(';'));
    }
}
