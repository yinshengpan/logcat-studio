//! 设备路径校验、受保护根目录判定、`run-as` 目标推导与 `ls -la` 解析子模块。

use super::*;

/// 修剪截断字节切片末尾残缺的多字节 UTF-8 序列（最多 3 字节），避免预览结尾出现乱码替换符。
pub(in crate::session) fn trim_incomplete_utf8_tail(buf: &mut Vec<u8>) {
    if let Err(err) = std::str::from_utf8(buf)
        && err.error_len().is_none()
        && buf.len() - err.valid_up_to() <= 3
    {
        buf.truncate(err.valid_up_to());
    }
}

/// 规范化并校验设备端绝对路径：要求 `/` 开头、拒绝控制字符及 `..` 目录段（保留合法首尾空格）。
pub(in crate::session) fn normalize_and_validate_device_path(raw: &str) -> Result<String, String> {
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
pub(super) fn join_device_path(base_dir: &str, name: &str) -> String {
    if base_dir == "/" {
        format!("/{name}")
    } else {
        format!("{base_dir}/{name}")
    }
}

/// 校验并清理可选的 `run-as` 包名。
pub(super) fn validate_optional_run_as(
    run_as_pkg: Option<String>,
) -> Result<Option<String>, String> {
    match run_as_pkg
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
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
pub(in crate::session) fn is_protected_device_path(normalized: &str) -> bool {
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
pub(in crate::session) fn detect_binary_bytes(buf: &[u8]) -> bool {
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
pub(in crate::session) fn build_run_as_write_cmd(
    target: &RunAsTarget,
    remote_target: &str,
) -> String {
    let part = format!(
        "{remote_target}.lc_push_{}_{}.part",
        std::process::id(),
        super::next_temp_seq()
    );
    let q_part = shell_single_quote(&part);
    let q_dst = shell_single_quote(remote_target);
    let inner = format!(
        "cat > {q_part} && {{ if [ -e {q_dst} ]; then md=$(stat -c '%a' {q_dst} 2>/dev/null || true); [ -n \"$md\" ] && chmod \"$md\" {q_part} 2>/dev/null || chmod 0660 {q_part} 2>/dev/null || true; fi; [ ! -d {q_dst} ] && mv -f {q_part} {q_dst}; }} || {{ rm -f {q_part}; exit 1; }}"
    );
    format!(
        "{} sh -c {}",
        run_as_prefix(target),
        shell_single_quote(&inner)
    )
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
pub(in crate::session) fn parse_ls_la_output(raw: &str, base_dir: &str) -> Vec<DeviceFileEntry> {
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
        let (name, link_target) =
            if is_symlink && let Some((n, target)) = raw_name.split_once(" -> ") {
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
        b.is_dir.cmp(&a.is_dir).then_with(|| {
            a.name
                .to_ascii_lowercase()
                .cmp(&b.name.to_ascii_lowercase())
        })
    });
    entries
}

/// 构造 `ls` / `rm` / `mkdir` / `cat` 等单条远端 shell 命令（可选前缀 `run-as [--user <uid>] <pkg>`）。
pub(super) fn wrap_shell_cmd(base_cmd: String, run_as_target: Option<&RunAsTarget>) -> String {
    match run_as_target {
        Some(target) => format!("{} {base_cmd}", run_as_prefix(target)),
        None => base_cmd,
    }
}

/// 从设备绝对路径中自动推导可选的 `run-as` 目标（支持 `/data/data/<pkg>...`、`/data/user/<uid>/<pkg>...` 与 `/data/user_de/<uid>/<pkg>...`）。
pub(in crate::session) fn infer_run_as_target(normalized_path: &str) -> Option<RunAsTarget> {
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
            if !uid.is_empty()
                && uid.bytes().all(|b| b.is_ascii_digit())
                && is_valid_package_name(pkg)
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
pub(super) fn resolve_run_as_target(
    explicit_pkg: Option<String>,
    norm_path: &str,
) -> Option<RunAsTarget> {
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
pub(super) fn synthetic_dir_entry(parent: &str, name: &str, permissions: &str) -> DeviceFileEntry {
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

/// 将 `run-as` 常见权限/不可调试错误转为结构化错误码，交由前端按当前界面语言本地化展示。
pub(super) fn format_run_as_error(err: String, run_as_pkg: Option<&str>) -> String {
    if let Some(pkg) = run_as_pkg {
        if err.contains("not debuggable") {
            return format!("ERR_CODE:RUN_AS_NOT_DEBUGGABLE|{pkg}");
        }
        if err.contains("is unknown") {
            return format!("ERR_CODE:RUN_AS_PACKAGE_UNKNOWN|{pkg}");
        }
    }
    err
}

/// 清理从设备拉取到临时目录的文件名，避免特殊字符造成本地路径异常。
pub(in crate::session) fn sanitize_explorer_filename(name: &str) -> String {
    super::sanitize_local_filename(name, "device_file")
}

/// 判断远端规范化路径是否位于应用沙盒目录（`/data/data/`、`/data/user/`、`/data/user_de/`）。
pub(super) fn is_app_sandbox_path(norm_path: &str) -> bool {
    norm_path.starts_with("/data/data/")
        || norm_path.starts_with("/data/user/")
        || norm_path.starts_with("/data/user_de/")
}
