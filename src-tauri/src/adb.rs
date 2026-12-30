//! ADB 可执行文件路径探测、命令执行封装及设备/进程/应用包名查询模块。

use crate::models::DeviceInfo;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

/// `adb` 可执行文件的来源分类（用于设置页准确显示来源标签）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AdbSource {
    Custom,
    System,
    Bundled,
}

/// 解析得到的 `adb` 可执行文件路径及其来源分类。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedAdb {
    pub path: PathBuf,
    pub source: AdbSource,
}

/// 在 Windows 平台上启动后台 `adb` 子进程时隐藏控制台黑框窗口。
/// 参数 `cmd` 为待配置的 `tokio::process::Command` 实例。
pub fn configure_background_command(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = cmd;
}

/// 返回当前目标操作系统对应的 ADB 可执行文件名称。
fn adb_binary_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "adb.exe"
    } else {
        "adb"
    }
}

/// 在指定目录（通常为当前可执行文件所在目录）附近探测便携式内置 `adb`。
/// 探测顺序：`<base_dir>/<adb_bin>` -> `<base_dir>/platform-tools/<adb_bin>` -> `<base_dir>/adb/<adb_bin>`。
pub fn resolve_adb_near_dir(base_dir: &Path, adb_bin: &str) -> Option<PathBuf> {
    for rel in [
        PathBuf::from(adb_bin),
        PathBuf::from("platform-tools").join(adb_bin),
        PathBuf::from("adb").join(adb_bin),
    ] {
        let candidate = base_dir.join(rel);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// 去除 Windows 扩展长度路径字符串前缀 `\\?\`（大小写无关地保留 `\\?\UNC\`），供路径规范化与外部调用复用。
pub(crate) fn strip_windows_verbatim_prefix_str(raw: &str) -> &str {
    if let Some(rest) = raw.strip_prefix(r"\\?\")
        && !rest
            .as_bytes()
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(br"UNC\"))
    {
        return rest;
    }
    raw
}

/// 去除 Windows 扩展长度路径前缀 `\\?\`（保留 `\\?\UNC\`），避免部分子进程 DLL 搜索或界面展示异常。
pub(crate) fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
    let raw = path.to_string_lossy();
    let stripped = strip_windows_verbatim_prefix_str(&raw);
    if stripped.len() != raw.len() {
        return PathBuf::from(stripped);
    }
    path
}

/// Unix 只读目录（如 DMG / 只读 `/Applications`）下无法原地 `chmod` 时，
/// 将 `adb` 复制到用户私有缓存目录（`0o700`）并赋权，防止公共 `/tmp` 同长度二进制劫持。
#[cfg(unix)]
fn user_adb_fallback_dir() -> PathBuf {
    let ver = env!("CARGO_PKG_VERSION");
    #[cfg(target_os = "macos")]
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home)
            .join("Library")
            .join("Caches")
            .join("com.logcatstudio.desktop")
            .join("adb")
            .join(ver);
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_CACHE_HOME")
            && !xdg.trim().is_empty()
        {
            return PathBuf::from(xdg)
                .join("logcat-studio")
                .join("adb")
                .join(ver);
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join(".cache")
                .join("logcat-studio")
                .join("adb")
                .join(ver);
        }
    }
    // 极端无 HOME 环境时按当前用户目录隔离（避免所有人共享固定路径）
    std::env::temp_dir()
        .join(format!(
            "logcat-studio-adb-{}",
            std::env::var("USER").unwrap_or_else(|_| std::process::id().to_string())
        ))
        .join(ver)
}

#[cfg(unix)]
fn copy_executable_fallback(src: &Path, fallback_dir: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    let src_meta = std::fs::metadata(src).ok()?;
    // 拒绝已存在的符号链接目录，且强制 `chmod 0700` 成功（POSIX 下仅目录属主或 root 可改权限，防 `/tmp` 预建抢注）
    if let Ok(dir_meta) = std::fs::symlink_metadata(fallback_dir)
        && (dir_meta.file_type().is_symlink() || !dir_meta.file_type().is_dir())
    {
        return None;
    }
    std::fs::create_dir_all(fallback_dir).ok()?;
    let verified_meta = std::fs::symlink_metadata(fallback_dir).ok()?;
    if verified_meta.file_type().is_symlink() || !verified_meta.file_type().is_dir() {
        return None;
    }
    std::fs::set_permissions(fallback_dir, std::fs::Permissions::from_mode(0o700)).ok()?;
    let fallback = fallback_dir.join("adb");

    if let Ok(fb_meta) = std::fs::symlink_metadata(&fallback)
        && fb_meta.file_type().is_file()
        && fb_meta.len() == src_meta.len()
        && fb_meta.permissions().mode() & 0o111 != 0
    {
        return Some(fallback);
    }

    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_file = fallback_dir.join(format!("adb.tmp.{}.{seq}", std::process::id()));
    let copy_ok = std::fs::copy(src, &tmp_file).is_ok()
        && std::fs::set_permissions(&tmp_file, std::fs::Permissions::from_mode(0o755)).is_ok()
        && std::fs::rename(&tmp_file, &fallback).is_ok();

    if copy_ok {
        Some(fallback)
    } else {
        let _ = std::fs::remove_file(&tmp_file);
        None
    }
}

/// 校验内置/便携 `adb` 的可用性并自动修复 Unix 执行权限（只读目录时回退复制到用户私有缓存目录赋权）。
fn ensure_usable_bundled_adb(path: PathBuf) -> Option<PathBuf> {
    let clean = strip_windows_verbatim_prefix(path);
    if !clean.is_file() {
        return None;
    }

    #[cfg(target_os = "windows")]
    {
        let parent = clean.parent()?;
        // Windows adb.exe 必须与 AdbWinApi.dll / AdbWinUsbApi.dll 同目录放置，缺任一 DLL 会启动失败
        if !parent.join("AdbWinApi.dll").is_file() || !parent.join("AdbWinUsbApi.dll").is_file() {
            return None;
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&clean)
            && meta.permissions().mode() & 0o111 == 0
        {
            let mut perms = meta.permissions();
            perms.set_mode(0o755);
            if std::fs::set_permissions(&clean, perms).is_err() {
                // 只读挂载（如 DMG / 只读 /Applications）下无法原地 chmod，回退复制到用户私有缓存目录
                let fallback_dir = user_adb_fallback_dir();
                return copy_executable_fallback(&clean, &fallback_dir);
            }
        }
    }

    Some(clean)
}

/// 解析应用随包内置的 `adb` 可执行文件路径（优先查 Tauri `resource_dir`，开发模式下回退源码 `resources/`）。
pub fn resolve_bundled_adb(resource_dir: Option<&Path>) -> Option<PathBuf> {
    let adb_bin = adb_binary_name();
    if let Some(res_dir) = resource_dir {
        let clean_res = strip_windows_verbatim_prefix(res_dir.to_path_buf());
        if let Some(cand) = resolve_adb_near_dir(&clean_res, adb_bin)
            && let Some(usable) = ensure_usable_bundled_adb(cand)
        {
            return Some(usable);
        }
    }

    #[cfg(all(
        debug_assertions,
        any(
            target_os = "windows",
            target_os = "macos",
            all(target_os = "linux", target_arch = "x86_64")
        )
    ))]
    {
        let platform_subdir = if cfg!(target_os = "windows") {
            "windows"
        } else if cfg!(target_os = "macos") {
            "macos"
        } else {
            "linux"
        };
        let dev_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("platform-tools")
            .join(platform_subdir);
        if let Some(cand) = resolve_adb_near_dir(&dev_dir, adb_bin)
            && let Some(usable) = ensure_usable_bundled_adb(cand)
        {
            return Some(usable);
        }
    }

    None
}

/// 检查路径是否为普通可执行文件（Unix 下校验至少一个执行位，避免无执行权限的同名文件遮蔽有效 `adb`）。
fn is_executable_adb_file(p: &Path) -> bool {
    if !p.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        p.metadata()
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// 按内置六级优先级顺序探测本地可用的 `adb` 可执行文件路径及其来源分类：
/// 1. 用户设置页显式指定的自定义路径（`AdbSource::Custom`）
/// 2. `ANDROID_HOME` / `ANDROID_SDK_ROOT`（`AdbSource::System`）
/// 3. 平台默认 SDK 目录与常见包管理器路径（Homebrew / Scoop / Chocolatey，`AdbSource::System`）
/// 4. 系统 `PATH` 环境变量（`AdbSource::System`）
/// 5. 可执行文件同级便携目录（`AdbSource::Bundled`）
/// 6. 应用随包内置 `adb`（Tauri `resource_dir`，`AdbSource::Bundled`）
pub fn resolve_adb_info_with_resource(
    custom_path: Option<&str>,
    resource_dir: Option<&Path>,
) -> Option<ResolvedAdb> {
    let adb_bin = adb_binary_name();

    // 1. 优先尊重用户显式配置的自定义路径（兼容直接填可执行文件或目录两种写法）
    if let Some(custom) = custom_path {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if is_executable_adb_file(&p)
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.eq_ignore_ascii_case(adb_bin))
            {
                return Some(ResolvedAdb {
                    path: p,
                    source: AdbSource::Custom,
                });
            }
            let nested = p.join(adb_bin);
            if is_executable_adb_file(&nested) {
                return Some(ResolvedAdb {
                    path: nested,
                    source: AdbSource::Custom,
                });
            }
        }
    }

    // 2. 检查 Android SDK 标准环境变量（优先复用本机 Android Studio 同源 adb）
    for env_key in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
        if let Ok(val) = std::env::var(env_key) {
            let candidate = Path::new(&val).join("platform-tools").join(adb_bin);
            if is_executable_adb_file(&candidate) {
                return Some(ResolvedAdb {
                    path: candidate,
                    source: AdbSource::System,
                });
            }
        }
    }

    // 3. GUI 桌面应用在各平台往往不继承终端的完整环境变量，因此补充探测默认 SDK 安装目录
    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let win_sdk = Path::new(&local_app_data)
                .join("Android")
                .join("Sdk")
                .join("platform-tools")
                .join(adb_bin);
            if is_executable_adb_file(&win_sdk) {
                return Some(ResolvedAdb {
                    path: win_sdk,
                    source: AdbSource::System,
                });
            }
        }
        if let Ok(user_profile) = std::env::var("USERPROFILE") {
            let win_sdk = Path::new(&user_profile)
                .join("AppData")
                .join("Local")
                .join("Android")
                .join("Sdk")
                .join("platform-tools")
                .join(adb_bin);
            if is_executable_adb_file(&win_sdk) {
                return Some(ResolvedAdb {
                    path: win_sdk,
                    source: AdbSource::System,
                });
            }
            // 补充探测 Scoop 安装路径
            let scoop_adb = Path::new(&user_profile)
                .join("scoop")
                .join("shims")
                .join(adb_bin);
            if is_executable_adb_file(&scoop_adb) {
                return Some(ResolvedAdb {
                    path: scoop_adb,
                    source: AdbSource::System,
                });
            }
        }
        // 补充探测 Chocolatey 默认路径
        let choco_adb = PathBuf::from(r"C:\ProgramData\chocolatey\bin").join(adb_bin);
        if is_executable_adb_file(&choco_adb) {
            return Some(ResolvedAdb {
                path: choco_adb,
                source: AdbSource::System,
            });
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = std::env::var("HOME") {
            let mac_sdk = Path::new(&home)
                .join("Library")
                .join("Android")
                .join("sdk")
                .join("platform-tools")
                .join(adb_bin);
            if is_executable_adb_file(&mac_sdk) {
                return Some(ResolvedAdb {
                    path: mac_sdk,
                    source: AdbSource::System,
                });
            }
            let linux_sdk = Path::new(&home)
                .join("Android")
                .join("Sdk")
                .join("platform-tools")
                .join(adb_bin);
            if is_executable_adb_file(&linux_sdk) {
                return Some(ResolvedAdb {
                    path: linux_sdk,
                    source: AdbSource::System,
                });
            }
        }

        for known in [
            "/opt/homebrew/bin/adb",
            "/usr/local/bin/adb",
            "/usr/bin/adb",
        ] {
            let p = PathBuf::from(known);
            if is_executable_adb_file(&p) {
                return Some(ResolvedAdb {
                    path: p,
                    source: AdbSource::System,
                });
            }
        }
    }

    // 4. 扫描系统 PATH 环境变量中的可执行目录
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(adb_bin);
            if is_executable_adb_file(&candidate) {
                return Some(ResolvedAdb {
                    path: candidate,
                    source: AdbSource::System,
                });
            }
        }
    }

    // 5. 绿色便携版兜底：探测可执行文件（含 Linux AppImage 真实所在目录）同级或其 `platform-tools/`、`adb/` 子目录
    if let Some(exe_dir) = crate::resolve_app_base_dir()
        && let Some(portable) = resolve_adb_near_dir(&exe_dir, adb_bin)
        && let Some(usable) = ensure_usable_bundled_adb(portable)
    {
        return Some(ResolvedAdb {
            path: usable,
            source: AdbSource::Bundled,
        });
    }

    // 6. 最终零配置兜底：使用随包内置的官方精简 adb（共享 5037 端口）
    resolve_bundled_adb(resource_dir).map(|path| ResolvedAdb {
        path,
        source: AdbSource::Bundled,
    })
}

/// 仅返回生效的 `adb` 可执行文件路径（忽略来源分类）。
#[cfg(test)]
pub fn resolve_adb_path_with_resource(
    custom_path: Option<&str>,
    resource_dir: Option<&Path>,
) -> Option<PathBuf> {
    resolve_adb_info_with_resource(custom_path, resource_dir).map(|r| r.path)
}

/// 兼容旧签名的 ADB 路径探测入口（无 Tauri `resource_dir` 上下文）。
#[cfg(test)]
pub fn resolve_adb_path(custom_path: Option<&str>) -> Option<PathBuf> {
    resolve_adb_path_with_resource(custom_path, None)
}

/// 读取子进程管道并仅保留前 `cap` 字节，返回 `(bytes, truncated)`；
/// 超出上限后继续排空至 EOF 以防管道阻塞导致死锁。
pub async fn read_stream_capped<R: AsyncRead + Unpin>(
    mut reader: R,
    cap: usize,
) -> (Vec<u8>, bool) {
    let mut out = Vec::with_capacity(cap.min(64 * 1024));
    // 改用堆缓冲，避免 async 状态机跨 .await 持有 16 KiB 栈数组导致 Windows 1 MB 默认线程栈溢出
    let mut buf = vec![0u8; 16 * 1024];
    let mut truncated = false;
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if out.len() < cap {
                    let keep = (cap - out.len()).min(n);
                    out.extend_from_slice(&buf[..keep]);
                    if keep < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
        }
    }
    (out, truncated)
}

/// 异步执行带超时保护与输出上限的 `adb` 子命令，分离返回 `(status, stdout, stderr, stdout_truncated)`。
///
/// 并发排空 `stdout` 与 `stderr` 以防管道写满死锁；即使子进程返回非零退出码（例如
/// 非 Root 设备 `ls -la /` 跳过受保护条目但已输出有效列表），调用方仍可检查 `stdout`。
pub async fn run_adb_raw_timeout(
    adb_path: &Path,
    args: &[&str],
    timeout: Duration,
    max_stdout_bytes: usize,
) -> Result<(std::process::ExitStatus, Vec<u8>, Vec<u8>, bool), String> {
    let mut cmd = Command::new(adb_path);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("Failed to run adb: {e}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture adb stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to capture adb stderr".to_string())?;

    const MAX_STDERR_BYTES: usize = 64 * 1024;
    let res = tokio::time::timeout(timeout, async {
        let ((out_bytes, out_truncated), (err_bytes, _), wait_res) = tokio::join!(
            read_stream_capped(stdout, max_stdout_bytes),
            read_stream_capped(stderr, MAX_STDERR_BYTES),
            child.wait()
        );
        let status = wait_res.map_err(|e| format!("Failed to wait adb: {e}"))?;
        Ok::<_, String>((status, out_bytes, err_bytes, out_truncated))
    })
    .await;

    match res {
        Ok(inner) => inner,
        Err(_) => {
            let _ = child.kill().await;
            Err(format!("adb timed out after {}s", timeout.as_secs()))
        }
    }
}

/// 异步执行带超时与输出上限保护的 `adb` 子命令并捕获原始输出字节（超时自动终止子进程）。
pub async fn run_adb_bytes_timeout(
    adb_path: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    const MAX_STDOUT_BYTES: usize = 64 * 1024 * 1024;
    let (status, out_bytes, err_bytes, out_truncated) =
        run_adb_raw_timeout(adb_path, args, timeout, MAX_STDOUT_BYTES).await?;
    if out_truncated {
        return Err("adb output exceeded maximum limit (64 MB)".to_string());
    }
    if !status.success() {
        let stderr = String::from_utf8_lossy(&err_bytes).trim().to_string();
        let stdout = String::from_utf8_lossy(&out_bytes).trim().to_string();
        let detail = if stderr.is_empty() { stdout } else { stderr };
        return Err(if detail.is_empty() {
            format!("adb exited with status {}", status)
        } else {
            detail
        });
    }
    Ok(out_bytes)
}

/// 异步执行带超时保护的 `adb` 子命令并捕获标准输出文本。
pub async fn run_adb_capture_timeout(
    adb_path: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<String, String> {
    let bytes = run_adb_bytes_timeout(adb_path, args, timeout).await?;
    Ok(String::from_utf8_lossy(&bytes).to_string())
}

/// 异步执行 `adb` 子命令并捕获标准输出文本（默认 12s 超时保护，防 USB/Wi-Fi 卡死）。
pub async fn run_adb_capture(adb_path: &Path, args: &[&str]) -> Result<String, String> {
    run_adb_capture_timeout(adb_path, args, Duration::from_secs(12)).await
}

/// 异步执行 `adb` 子命令并捕获原始字节数组（默认 20s 超时保护，适用于 `screencap -p` 等二进制流）。
pub async fn run_adb_bytes(adb_path: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    run_adb_bytes_timeout(adb_path, args, Duration::from_secs(20)).await
}

/// 根据 ADB 设备序列号格式推断连接类型：
/// - `emulator-` 前缀 → 模拟器 (`"emulator"`)
/// - 含冒号（`IP:Port`）或 mDNS 无线调试服务名（`._adb-tls-connect.` / `._adb._tcp` / `._tcp`）→ 无线 (`"wifi"`)
/// - 其余 → USB (`"usb"`)
fn classify_connection_type(serial: &str) -> &'static str {
    if serial.starts_with("emulator-") {
        "emulator"
    } else if serial.contains(':')
        || serial.contains("._adb-tls-connect.")
        || serial.contains("._adb._tcp")
        || serial.ends_with("._tcp")
        || serial.ends_with("._tcp.")
    {
        "wifi"
    } else {
        "usb"
    }
}

/// 缓存的设备系统属性三元组：`(model, android_version, api_level)`。
pub type DevicePropTuple = (String, String, Option<u32>);

/// 解析 `adb devices -l` 输出为 `(serial, state, model, product)` 列表（严格校验合法状态白名单，跳过 daemon 启动提示与告警行）。
fn parse_adb_devices_output(stdout: &str) -> Vec<(String, String, String, String)> {
    const VALID_STATES: &[&str] = &[
        "device",
        "offline",
        "unauthorized",
        "authorizing",
        "recovery",
        "sideload",
        "bootloader",
        "rescue",
        "connecting",
    ];
    let mut out = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('*') || trimmed.starts_with("List of devices")
        {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(serial) = parts.next() else {
            continue;
        };
        if serial.is_empty() || serial.starts_with('-') || !crate::session::is_valid_serial(serial)
        {
            continue;
        }
        let Some(raw_state) = parts.next() else {
            continue;
        };
        let state = if raw_state == "no" {
            if parts.next() == Some("permissions") {
                "no permissions"
            } else {
                continue;
            }
        } else if VALID_STATES.contains(&raw_state) {
            raw_state
        } else {
            continue;
        };
        let mut model = String::new();
        let mut product = String::new();
        for kv in parts {
            if let Some(v) = kv.strip_prefix("model:") {
                model = v.replace('_', " ");
            } else if let Some(v) = kv.strip_prefix("product:") {
                product = v.to_string();
            }
        }
        out.push((serial.to_string(), state.to_string(), model, product));
    }
    out
}

/// 设备属性探测失败退避缓存（防止单台卡死设备每 1.5s 阻塞发现；切换 ADB 路径时须清空）。
static PROP_FAIL_BACKOFF: std::sync::LazyLock<
    std::sync::Mutex<HashMap<String, std::time::Instant>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// 清空设备属性探测失败退避缓存（供 `AppState::invalidate_adb_cache` 切换 ADB 路径时调用）。
pub(crate) fn clear_prop_fail_backoff() {
    PROP_FAIL_BACKOFF
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

/// 无锁持有状态下查询当前连接的所有 ADB 设备列表，并按需补全在线设备属性。
///
/// 全程不在 `prop_cache` 互斥锁内执行任何 `adb` 子进程 I/O，防止 Windows/USB 慢响应阻塞设备轮询与 IPC。
pub async fn list_devices_cached(
    adb_path: &Path,
    prop_cache: &tokio::sync::Mutex<HashMap<String, DevicePropTuple>>,
) -> Result<Vec<DeviceInfo>, String> {
    let mut stdout =
        run_adb_capture_timeout(adb_path, &["devices", "-l"], Duration::from_secs(6)).await?;
    let mut parsed_devices = parse_adb_devices_output(&stdout);
    // 冷启动 adb daemon 后首次枚举常早于 USB 设备就绪，短暂等待并重试一次避免首帧漏检
    if parsed_devices.is_empty() && stdout.contains("daemon started successfully") {
        tokio::time::sleep(Duration::from_millis(350)).await;
        if let Ok(retry_out) =
            run_adb_capture_timeout(adb_path, &["devices", "-l"], Duration::from_secs(6)).await
        {
            stdout = retry_out;
            parsed_devices = parse_adb_devices_output(&stdout);
        }
    }
    let snapshot: HashMap<String, DevicePropTuple> = {
        let guard = prop_cache.lock().await;
        guard.clone()
    };

    const FAIL_BACKOFF_TTL: Duration = Duration::from_secs(15);

    let to_fetch: Vec<String> = {
        let now = std::time::Instant::now();
        let online_serials: std::collections::HashSet<&str> = parsed_devices
            .iter()
            .filter(|(_, state, _, _)| state == "device")
            .map(|(serial, _, _, _)| serial.as_str())
            .collect();
        let mut backoff = PROP_FAIL_BACKOFF.lock().unwrap_or_else(|e| e.into_inner());
        backoff.retain(|serial, until| *until > now && online_serials.contains(serial.as_str()));
        parsed_devices
            .iter()
            .filter(|(serial, state, _, _)| {
                state == "device" && !snapshot.contains_key(serial) && !backoff.contains_key(serial)
            })
            .map(|(serial, _, _, _)| serial.clone())
            .collect()
    };

    let mut fetched_map: HashMap<String, DevicePropTuple> = HashMap::new();
    if !to_fetch.is_empty() {
        // 使用 JoinSet 确保外层 Future 被取消时自动 abort 所有在途子探测任务
        let mut join_set = tokio::task::JoinSet::new();
        for serial in to_fetch {
            let adb_owned = adb_path.to_path_buf();
            join_set.spawn(async move {
                let props = fetch_device_props(&adb_owned, &serial).await;
                (serial, props)
            });
        }
        while let Some(res) = join_set.join_next().await {
            if let Ok((serial, props)) = res {
                let mut backoff = PROP_FAIL_BACKOFF.lock().unwrap_or_else(|e| e.into_inner());
                if props.0.is_empty() && props.1.is_empty() && props.2.is_none() {
                    backoff.insert(serial, std::time::Instant::now() + FAIL_BACKOFF_TTL);
                } else {
                    backoff.remove(&serial);
                    fetched_map.insert(serial, props);
                }
            }
        }
    }

    let mut devices = Vec::new();
    for (serial, state, model, product) in parsed_devices {
        // 根据序列号格式推断连接类型
        let connection_type = classify_connection_type(&serial).to_string();

        // 仅当设备处于就绪状态（"device"）时才使用属性缓存/并发探测结果
        let (resolved_model, android_version, api_level) = if state == "device" {
            if let Some(cached) = snapshot.get(&serial) {
                cached.clone()
            } else if let Some(props) = fetched_map.get(&serial) {
                props.clone()
            } else {
                (
                    if model.is_empty() {
                        serial.clone()
                    } else {
                        model.clone()
                    },
                    String::new(),
                    None,
                )
            }
        } else {
            (
                if model.is_empty() {
                    serial.clone()
                } else {
                    model.clone()
                },
                String::new(),
                None,
            )
        };

        let final_model = if !resolved_model.is_empty() {
            resolved_model
        } else if !model.is_empty() {
            model
        } else {
            serial.clone()
        };

        devices.push(DeviceInfo {
            serial,
            state,
            model: final_model,
            product,
            android_version,
            api_level,
            connection_type,
            is_offline_file: false,
            offline_truncated_count: None,
            platform: crate::models::DevicePlatform::Android,
            capabilities: crate::models::DeviceCapabilities::android_online(),
        });
    }

    let active_serials: std::collections::HashSet<String> =
        devices.iter().map(|d| d.serial.clone()).collect();
    {
        let mut guard = prop_cache.lock().await;
        // 清理已断开设备的历史属性缓存，避免短期 Wi-Fi/mDNS 序列号长期堆积
        guard.retain(|k, _| active_serials.contains(k));
        for (serial, props) in fetched_map {
            guard.insert(serial, props);
        }
    }

    Ok(devices)
}

/// 解析带前缀的组合 `getprop` 输出（防 linker 警告或空属性导致行位错位）。
fn parse_prefixed_props(combined: &str) -> (String, String, Option<u32>) {
    let mut model = String::new();
    let mut release = String::new();
    let mut sdk = None;
    for line in combined.lines() {
        let t = line.trim();
        if let Some(v) = t.strip_prefix("M=") {
            model = v.trim().to_string();
        } else if let Some(v) = t.strip_prefix("R=") {
            release = v.trim().to_string();
        } else if let Some(v) = t.strip_prefix("S=") {
            sdk = v.trim().parse::<u32>().ok();
        }
    }
    (model, release, sdk)
}

/// 单次 `adb shell` 带前缀组合查询设备型号、系统版本号及 SDK API Level（4s 超时），失败时回退并发三条。
async fn fetch_device_props(adb_path: &Path, serial: &str) -> (String, String, Option<u32>) {
    let prop_timeout = Duration::from_secs(4);
    if let Ok(combined) = run_adb_capture_timeout(
        adb_path,
        &[
            "-s",
            serial,
            "shell",
            "echo \"M=$(getprop ro.product.model)\"; echo \"R=$(getprop ro.build.version.release)\"; echo \"S=$(getprop ro.build.version.sdk)\"",
        ],
        prop_timeout,
    )
    .await
    {
        let parsed = parse_prefixed_props(&combined);
        if !parsed.0.is_empty() || !parsed.1.is_empty() || parsed.2.is_some() {
            return parsed;
        }
    }
    let args_model = ["-s", serial, "shell", "getprop", "ro.product.model"];
    let args_rel = ["-s", serial, "shell", "getprop", "ro.build.version.release"];
    let args_sdk = ["-s", serial, "shell", "getprop", "ro.build.version.sdk"];
    let (model_res, release_res, sdk_res) = tokio::join!(
        run_adb_capture_timeout(adb_path, &args_model, prop_timeout),
        run_adb_capture_timeout(adb_path, &args_rel, prop_timeout),
        run_adb_capture_timeout(adb_path, &args_sdk, prop_timeout),
    );
    let model = model_res.map(|s| s.trim().to_string()).unwrap_or_default();
    let release = release_res
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let sdk = sdk_res.ok().and_then(|s| s.trim().parse::<u32>().ok());
    (model, release, sdk)
}

/// 解析 `ps -A -o PID,NAME` 或无参 `ps`（含 Android < API 26 的 8/9 列 `toolbox ps`）输出为 `PID -> 进程名` 映射。
fn parse_process_map_output(out: &str) -> HashMap<u32, String> {
    let mut map = HashMap::new();
    for line in out.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        // 精确识别 `ps -A -o PID,NAME` 的 2 列输出
        if cols.len() == 2
            && let Ok(pid) = cols[0].parse::<u32>()
        {
            let name = normalize_proc_name(cols[1]);
            if !name.is_empty() {
                map.insert(pid, name);
            }
            continue;
        }
        // 兼容 8/9+ 列经典 `ps`（`USER PID PPID VSIZE RSS WCHAN [PC] [S] NAME`）：
        // 校验 `cols[1]`（PID）与 `cols[2]`（PPID）均为无符号整数，避免将纯数字 UID（cols[0]）误判为 PID
        if cols.len() >= 7
            && let Ok(pid) = cols[1].parse::<u32>()
            && cols[2].parse::<u32>().is_ok()
        {
            let name = normalize_proc_name(cols.last().copied().unwrap_or(""));
            if !name.is_empty() {
                map.insert(pid, name);
            }
        }
    }
    map
}

/// 采集指定设备当前存活进程的 `PID -> 进程名` 映射表，用于在日志解析阶段将 PID 关联到应用包名。
/// 注意点：优先使用 `ps -A -o PID,NAME`；若失败或旧版 Android（< API 26）exit 0 报错导致解析为空，则回退无参 `ps`。
pub async fn fetch_process_map(adb_path: &Path, serial: &str) -> HashMap<u32, String> {
    if let Ok(out) = run_adb_capture(
        adb_path,
        &["-s", serial, "shell", "ps", "-A", "-o", "PID,NAME"],
    )
    .await
    {
        let map = parse_process_map_output(&out);
        if !map.is_empty() {
            return map;
        }
    }
    let fallback_out = run_adb_capture(adb_path, &["-s", serial, "shell", "ps"])
        .await
        .unwrap_or_default();
    parse_process_map_output(&fallback_out)
}

/// 规范化进程名称字符串（裁剪空白并保留 `[kernel]` 形式的内核线程名）。
fn normalize_proc_name(raw: &str) -> String {
    raw.trim().to_string()
}

/// 查询指定设备上已安装的所有应用包名，返回排序并去重后的包名列表。
pub async fn list_installed_packages(adb_path: &Path, serial: &str) -> Result<Vec<String>, String> {
    let out = run_adb_capture(adb_path, &["-s", serial, "shell", "pm", "list", "packages"]).await?;
    let mut pkgs: Vec<String> = out
        .lines()
        .filter_map(|l| l.trim().strip_prefix("package:"))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    pkgs.sort();
    pkgs.dedup();
    Ok(pkgs)
}

/// 从 `dumpsys window` 或 `dumpsys activity` 输出中提取当前前台焦点应用包名（按关键字优先级选择最佳匹配）。
pub fn parse_foreground_package(dump: &str) -> Option<String> {
    const KEYS: [(&str, usize); 6] = [
        ("topResumedActivity=", 0),
        ("ResumedActivity:", 1),
        ("mCurrentFocus=", 2),
        ("mResumedActivity:", 3),
        ("mFocusedActivity:", 4),
        ("mFocusedApp=", 5),
    ];
    let mut best: Option<(usize, String)> = None;
    for line in dump.lines() {
        let Some((marker, prio)) = KEYS.iter().find(|(k, _)| line.contains(k)) else {
            continue;
        };
        if let Some((best_prio, _)) = best
            && *prio >= best_prio
        {
            continue;
        }
        let Some((_, rest)) = line.split_once(marker) else {
            continue;
        };
        // 寻找类似 `com.example.app/.MainActivity` 或 `com.example.app/com.example.Main` 的组件名
        for tok in rest.split([' ', '{', '}']) {
            if let Some((pkg, act)) = tok.split_once('/') {
                let p = pkg.trim();
                if p.contains('.')
                    && !act.is_empty()
                    && p.chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
                {
                    best = Some((*prio, p.to_string()));
                    break;
                }
            }
        }
        if matches!(best, Some((0, _))) {
            break;
        }
    }
    best.map(|(_, pkg)| pkg)
}

/// 查询设备当前处于前台焦点状态的 Android 应用包名。
pub async fn get_foreground_package(adb_path: &Path, serial: &str) -> Result<String, String> {
    for args in [
        vec!["-s", serial, "shell", "dumpsys", "window", "displays"],
        vec!["-s", serial, "shell", "dumpsys", "window", "windows"],
        vec!["-s", serial, "shell", "dumpsys", "activity", "activities"],
    ] {
        if let Ok(out) = run_adb_capture(adb_path, &args).await
            && let Some(pkg) = parse_foreground_package(&out)
        {
            return Ok(pkg);
        }
    }
    Err("Could not detect foreground package".to_string())
}

/// `adb mdns services` 发现的局域网无线调试设备条目。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MdnsService {
    pub name: String,
    pub service_type: String,
    pub address: String,
}

/// 解析 `adb mdns services` 输出文本为结构化服务列表（优先按 `\t` 分隔以兼容含空格设备名）。
pub fn parse_mdns_services(out: &str) -> Vec<MdnsService> {
    let mut services = Vec::new();
    for line in out.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("List of discovered")
            || trimmed.starts_with('*')
        {
            continue;
        }
        let tab_cols: Vec<&str> = trimmed
            .split('\t')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        let (name, service_type, address) = if tab_cols.len() >= 3 {
            (tab_cols[0], tab_cols[1], tab_cols[2])
        } else {
            let cols: Vec<&str> = trimmed.split_whitespace().collect();
            if cols.len() < 3 {
                continue;
            }
            let addr = cols[cols.len() - 1];
            let stype = cols[cols.len() - 2];
            let search_end = trimmed.len().saturating_sub(addr.len());
            let idx = trimmed[..search_end].rfind(stype).unwrap_or(0);
            (trimmed[..idx].trim(), stype, addr)
        };
        if service_type.contains("_adb") {
            services.push(MdnsService {
                name: name.to_string(),
                service_type: service_type.to_string(),
                address: address.to_string(),
            });
        }
    }
    services
}

/// 校验是否为非回环、非链路本地的 IPv4 地址。
fn is_usable_lan_ipv4(ip: &str) -> bool {
    ip.split('.').count() == 4
        && !ip.starts_with("127.")
        && !ip.starts_with("169.254.")
        && ip.chars().all(|c| c.is_ascii_digit() || c == '.')
        && ip.split('.').all(|oct| oct.parse::<u8>().is_ok())
}

/// 判断 IPv4 地址是否属于 RFC1918 私有局域网网段。
fn is_private_ipv4(ip: &str) -> bool {
    let mut octs = ip.split('.').filter_map(|p| p.parse::<u8>().ok());
    let (Some(a), Some(b)) = (octs.next(), octs.next()) else {
        return false;
    };
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

/// 根据网络接口名称计算候选 IP 优先级（越小越优先；返回 `None` 表示应忽略回环/虚拟/蜂窝接口）。
fn classify_iface_priority(iface: &str, is_private: bool) -> Option<u8> {
    let name = iface.trim().trim_end_matches(':').to_ascii_lowercase();
    if name.is_empty() {
        return Some(if is_private { 3 } else { 4 });
    }
    if name == "lo"
        || name.starts_with("dummy")
        || name.starts_with("tun")
        || name.starts_with("tap")
        || name.starts_with("wg")
        || name.starts_with("ppp")
        || name.starts_with("rmnet")
        || name.starts_with("ccmni")
        || name.starts_with("pdp")
        || name.starts_with("seth_lte")
        || name.starts_with("v4-rmnet")
        || name.starts_with("clat")
    {
        return None;
    }
    if name.starts_with("wlan")
        || name.starts_with("swlan")
        || name.starts_with("wifi")
        || name.starts_with("ap")
    {
        return Some(0);
    }
    if name.starts_with("eth")
        || name.starts_with("en")
        || name.starts_with("usb")
        || name.starts_with("rndis")
    {
        return Some(1);
    }
    Some(if is_private { 2 } else { 4 })
}

/// 判断 token 是否为 `ip addr` / `ifconfig` 中不应作为网卡名的修饰词。
fn is_non_iface_token(tok: &str) -> bool {
    let lower = tok.to_ascii_lowercase();
    lower.starts_with("mask:")
        || lower.starts_with("bcast:")
        || lower.starts_with("p-t-p:")
        || matches!(
            lower.as_str(),
            "host"
                | "global"
                | "link"
                | "dynamic"
                | "permanent"
                | "noprefixroute"
                | "secondary"
                | "deprecated"
                | "tentative"
                | "mngtmpaddr"
                | "temporary"
                | "optimistic"
                | "dadfailed"
                | "home"
                | "nodad"
        )
}

/// 从 `cmd wifi status` 行中提取内联的 `IP: /x.x.x.x` 或 `IP: x.x.x.x` 地址。
fn extract_wifi_status_ip(line: &str) -> Option<&str> {
    let pos = line.find("IP:")?;
    let after = line[pos + 3..].trim_start();
    let token = after
        .split(|c: char| c.is_whitespace() || c == ',' || c == ';')
        .next()
        .unwrap_or("")
        .trim_start_matches('/')
        .split('/')
        .next()
        .unwrap_or("")
        .trim();
    if is_usable_lan_ipv4(token) {
        Some(token)
    } else {
        None
    }
}

/// 从 `ip addr` / `ip route` / `ifconfig` / `cmd wifi status` / `getprop` 组合输出中提取最佳局域网 IPv4 地址。
///
/// 优先级：Wi-Fi（`wlan*` / `swlan*` / `ap*` / `cmd wifi` / DHCP 属性）> 有线/模拟器（`eth*` / `usb*`）>
/// 其它非 VPN/非蜂窝私有 IPv4 > 其它可用 IPv4。
pub fn parse_wlan_ip(out: &str) -> Option<String> {
    let mut best: Option<(u8, String)> = None;
    let mut record = |prio: u8, ip: &str| {
        if is_usable_lan_ipv4(ip) && best.as_ref().is_none_or(|(bp, _)| prio < *bp) {
            best = Some((prio, ip.to_string()));
        }
    };

    let mut current_iface = String::new();
    for line in out.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        // 识别 `ip addr` 接口头：`24: wlan0: <BROADCAST,...>` 或 `24: wlan0@if2: <...>`
        if let Some((num_part, rest)) = trimmed.split_once(": ")
            && num_part.bytes().all(|b| b.is_ascii_digit())
            && !num_part.is_empty()
        {
            let raw_iface = rest.split([':', '@', ' ']).next().unwrap_or("");
            if !raw_iface.is_empty() {
                current_iface = raw_iface.to_string();
                continue;
            }
        }
        // 识别 `ifconfig` 接口头（传统 `wlan0  Link encap:...` 与 BSD/Toybox `wlan0: flags=4163<...>`）
        if !line.starts_with(' ')
            && !line.starts_with('\t')
            && (trimmed.contains("Link encap:") || trimmed.contains(": flags="))
        {
            if let Some(raw_iface) = trimmed.split_whitespace().next() {
                current_iface = raw_iface.trim_end_matches(':').to_string();
            }
            continue;
        }

        // 1) `cmd wifi status`（支持行首 `IP: /...` 与 AOSP 单行 `WifiInfo: ..., IP: /192.168.1.42, ...`）
        if let Some(ip) = extract_wifi_status_ip(trimmed) {
            record(0, ip);
            continue;
        }

        // 2) `getprop dhcp.wlan0.ipaddress`: 纯 IPv4 行
        if is_usable_lan_ipv4(trimmed) {
            record(0, trimmed);
            continue;
        }

        let cols: Vec<&str> = trimmed.split_whitespace().collect();

        // 3) `ip route`: "... dev wlan0 ... src 192.168.1.42 ..."
        if let Some(pos) = cols.iter().position(|&c| c == "src")
            && let Some(ip) = cols.get(pos + 1)
        {
            let dev = cols
                .iter()
                .position(|&c| c == "dev")
                .and_then(|p| cols.get(p + 1))
                .copied()
                .unwrap_or("");
            if let Some(prio) = classify_iface_priority(dev, is_private_ipv4(ip)) {
                record(prio, ip);
            }
        }

        // 4) `ip -f inet addr` / `ifconfig`: "inet [addr:]192.168.1.42[/24] ..."
        if let Some(pos) = cols.iter().position(|&c| c == "inet")
            && let Some(next_tok) = cols.get(pos + 1)
        {
            let raw_ip = next_tok
                .strip_prefix("addr:")
                .unwrap_or(next_tok)
                .split('/')
                .next()
                .unwrap_or("")
                .trim();
            // 优先使用已跟踪的接口头，防止 `Mask:...` / `secondary` / `deprecated` 等尾标记覆盖网卡名
            let iface = if !current_iface.is_empty() {
                current_iface.as_str()
            } else if let Some(&tail) = cols.last()
                && tail != raw_ip
                && !tail.contains('/')
                && !is_non_iface_token(tail)
            {
                tail
            } else {
                ""
            };
            if let Some(prio) = classify_iface_priority(iface, is_private_ipv4(raw_ip)) {
                record(prio, raw_ip);
            }
        }
    }
    best.map(|(_, ip)| ip)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试 `resolve_adb_path` 能正确识别显式传入的 `adb` 可执行文件路径及包含 `adb` 的目录路径。
    #[test]
    fn test_resolve_adb_path_custom_file_and_dir() {
        let tmp =
            std::env::temp_dir().join(format!("logcat_studio_adb_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let bin = tmp.join(adb_binary_name());
        std::fs::write(&bin, b"stub").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&bin).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&bin, perms).unwrap();
        }

        let from_file =
            resolve_adb_path(Some(&bin.to_string_lossy())).expect("should resolve file");
        assert_eq!(from_file, bin);

        let from_dir = resolve_adb_path(Some(&tmp.to_string_lossy())).expect("should resolve dir");
        assert_eq!(from_dir, bin);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_parse_foreground_package_and_mdns_and_ip() {
        let win = "  mCurrentFocus=Window{a1b2 u0 com.example.app/com.example.MainActivity}\n";
        assert_eq!(
            parse_foreground_package(win).as_deref(),
            Some("com.example.app")
        );

        let act = "    topResumedActivity=ActivityRecord{123 u0 com.demo.shop/.HomeActivity t9}\n";
        assert_eq!(
            parse_foreground_package(act).as_deref(),
            Some("com.demo.shop")
        );

        let mdns = "List of discovered mdns services\nadb-123\t_adb-tls-connect._tcp.\t192.168.1.25:38451\n";
        let list = parse_mdns_services(mdns);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].address, "192.168.1.25:38451");

        let ip_out = "    inet 192.168.1.88/24 brd 192.168.1.255 scope global wlan0\n";
        assert_eq!(parse_wlan_ip(ip_out).as_deref(), Some("192.168.1.88"));
    }

    #[test]
    fn test_classify_connection_type() {
        assert_eq!(classify_connection_type("emulator-5554"), "emulator");
        assert_eq!(classify_connection_type("192.168.0.118:40783"), "wifi");
        assert_eq!(
            classify_connection_type("adb-a60d01ef-hnoD2d._adb-tls-connect._tcp"),
            "wifi"
        );
        assert_eq!(
            classify_connection_type("adb-a60d01ef-hnoD2d._adb-tls-connect._tcp."),
            "wifi"
        );
        assert_eq!(classify_connection_type("adb-a60d01ef._adb._tcp"), "wifi");
        assert_eq!(classify_connection_type("a60d01ef"), "usb");
    }

    /// 测试 `resolve_adb_near_dir` 能按优先级探测同级、`platform-tools/` 与 `adb/` 目录中的便携 `adb`。
    #[test]
    fn test_resolve_adb_near_dir() {
        let tmp =
            std::env::temp_dir().join(format!("logcat_studio_portable_adb_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        // 传入 "adb.exe" 避免在 Unix 下与 `adb/` 子目录名冲突，同时覆盖 Windows 便携包路径优先级
        let bin = "adb.exe";

        let adb_sub = tmp.join("adb");
        std::fs::create_dir_all(&adb_sub).unwrap();
        let adb_sub_bin = adb_sub.join(bin);
        std::fs::write(&adb_sub_bin, b"stub").unwrap();
        assert_eq!(resolve_adb_near_dir(&tmp, bin), Some(adb_sub_bin));

        let pt_sub = tmp.join("platform-tools");
        std::fs::create_dir_all(&pt_sub).unwrap();
        let pt_bin = pt_sub.join(bin);
        std::fs::write(&pt_bin, b"stub").unwrap();
        assert_eq!(resolve_adb_near_dir(&tmp, bin), Some(pt_bin));

        let direct_bin = tmp.join(bin);
        std::fs::write(&direct_bin, b"stub").unwrap();
        assert_eq!(resolve_adb_near_dir(&tmp, bin), Some(direct_bin));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_parse_adb_devices_output_filters_non_device_warnings() {
        let sample = "\
List of devices attached
* daemon not running; starting now at tcp:5037
adb server version (41) doesn't match this client (40); killing...
WARNING: linker: unsupported flags
emulator-5554\tdevice product:sdk_gphone model:Pixel_8
192.168.1.20:5555\toffline
00123ABC\tno permissions (missing udev rules?)
bad-line-only-one-token
-flag\tdevice
";
        let parsed = parse_adb_devices_output(sample);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].0, "emulator-5554");
        assert_eq!(parsed[0].1, "device");
        assert_eq!(parsed[0].2, "Pixel 8");
        assert_eq!(parsed[1].0, "192.168.1.20:5555");
        assert_eq!(parsed[1].1, "offline");
        assert_eq!(parsed[2].0, "00123ABC");
        assert_eq!(parsed[2].1, "no permissions");
    }

    #[test]
    fn test_strip_windows_verbatim_prefix() {
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\C:\App\platform-tools\adb.exe")),
            PathBuf::from(r"C:\App\platform-tools\adb.exe")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\UNC\server\share\adb.exe")),
            PathBuf::from(r"\\?\UNC\server\share\adb.exe")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from("/Applications/Logcat Studio.app")),
            PathBuf::from("/Applications/Logcat Studio.app")
        );
    }

    #[cfg(unix)]
    #[test]
    fn test_resolve_bundled_adb_restores_exec_permission() {
        use std::os::unix::fs::PermissionsExt;
        let tmp =
            std::env::temp_dir().join(format!("logcat_studio_bundled_adb_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let pt_dir = tmp.join("platform-tools");
        std::fs::create_dir_all(&pt_dir).unwrap();
        let fake_adb = pt_dir.join("adb");
        std::fs::write(&fake_adb, b"#!/bin/sh\necho ok\n").unwrap();
        std::fs::set_permissions(&fake_adb, std::fs::Permissions::from_mode(0o644)).unwrap();

        let resolved = resolve_bundled_adb(Some(&tmp)).expect("bundled adb should resolve");
        let mode = std::fs::metadata(&resolved).unwrap().permissions().mode();
        assert_ne!(mode & 0o111, 0, "resolved bundled adb must be executable");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn test_copy_executable_fallback_reuses_and_atomically_replaces() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_adb_fallback_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let src = tmp.join("src_adb");
        let fallback_dir = tmp.join("fallback");
        let initial = b"#!/bin/sh\necho v1\n";
        std::fs::write(&src, initial).unwrap();
        std::fs::set_permissions(&src, std::fs::Permissions::from_mode(0o644)).unwrap();

        // 首次调用：原子复制并赋予可执行权限，且无临时文件残留
        let first = copy_executable_fallback(&src, &fallback_dir)
            .expect("first fallback copy should succeed");
        assert_eq!(first, fallback_dir.join("adb"));
        let first_meta = std::fs::metadata(&first).unwrap();
        assert_ne!(first_meta.permissions().mode() & 0o111, 0);
        assert_eq!(std::fs::read(&first).unwrap(), initial);
        let entries: Vec<_> = std::fs::read_dir(&fallback_dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(entries.len(), 1);

        // 二次调用：源文件字节长度一致，直接复用已有可执行副本（不触发重拷贝）
        let same_len = b"#!/bin/sh\necho v2\n";
        assert_eq!(same_len.len(), initial.len());
        std::fs::write(&src, same_len).unwrap();
        let second = copy_executable_fallback(&src, &fallback_dir)
            .expect("second fallback call should reuse existing binary");
        assert_eq!(second, first);
        let second_meta = std::fs::metadata(&second).unwrap();
        assert_eq!(second_meta.ino(), first_meta.ino());
        assert_ne!(second_meta.permissions().mode() & 0o111, 0);
        assert_eq!(std::fs::read(&second).unwrap(), initial);

        // 源文件长度变化：原子替换并保持可执行权限
        let updated = b"#!/bin/sh\necho version_three\n";
        std::fs::write(&src, updated).unwrap();
        let third = copy_executable_fallback(&src, &fallback_dir)
            .expect("updated fallback copy should succeed");
        assert_eq!(third, first);
        let third_meta = std::fs::metadata(&third).unwrap();
        assert_ne!(third_meta.permissions().mode() & 0o111, 0);
        assert_eq!(std::fs::read(&third).unwrap(), updated);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_resolve_adb_info_classifies_custom_and_bundled() {
        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_adb_source_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let pt_dir = tmp.join("platform-tools");
        std::fs::create_dir_all(&pt_dir).unwrap();
        let fake_adb = pt_dir.join(adb_binary_name());
        std::fs::write(&fake_adb, b"stub").unwrap();
        #[cfg(target_os = "windows")]
        {
            std::fs::write(pt_dir.join("AdbWinApi.dll"), b"stub").unwrap();
            std::fs::write(pt_dir.join("AdbWinUsbApi.dll"), b"stub").unwrap();
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&fake_adb, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let custom = resolve_adb_info_with_resource(Some(&fake_adb.to_string_lossy()), None)
            .expect("custom adb should resolve");
        assert_eq!(custom.source, AdbSource::Custom);
        assert_eq!(custom.path, fake_adb);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_adb_parsers_regression() {
        let devices_out = "\
* daemon not running; starting now at tcp:5037
* daemon started successfully
List of devices attached
R5CT12345AB            device usb:1-1 product:panther model:Pixel_8 device:panther
";
        let devs = parse_adb_devices_output(devices_out);
        assert_eq!(devs.len(), 1);
        assert_eq!(devs[0].0, "R5CT12345AB");
        assert_eq!(devs[0].2, "Pixel 8");

        let props_out = "WARNING: linker warning\nM=Pixel 8\nR=\nS=34\n";
        assert_eq!(
            parse_prefixed_props(props_out),
            ("Pixel 8".into(), "".into(), Some(34))
        );

        let mdns_out = "List of discovered mdns services\nPixel 8\t_adb-tls-connect._tcp.\t192.168.1.20:37099\n";
        let svcs = parse_mdns_services(mdns_out);
        assert_eq!(svcs.len(), 1);
        assert_eq!(svcs[0].name, "Pixel 8");
        assert_eq!(svcs[0].address, "192.168.1.20:37099");

        let route_out = "\
10.0.0.0/24 dev rmnet_data0 proto kernel scope link src 10.0.0.5
192.168.1.0/24 dev wlan0 proto kernel scope link src 192.168.1.42
";
        assert_eq!(parse_wlan_ip(route_out), Some("192.168.1.42".into()));

        // 多网卡（VPN tun0 + 蜂窝 rmnet_data0 + wlan0）必须优先选中 wlan0
        let multi_addr = "\
1: lo: <LOOPBACK,UP> mtu 65536
    inet 127.0.0.1/8 scope host lo
10: tun0: <POINTOPOINT,UP> mtu 1500
    inet 198.18.0.1/16 scope global tun0
12: rmnet_data0: <UP> mtu 1500
    inet 10.12.34.56/24 scope global rmnet_data0
24: wlan0: <BROADCAST,UP> mtu 1500
    inet 192.168.31.120/24 brd 192.168.31.255 scope global dynamic wlan0
";
        assert_eq!(parse_wlan_ip(multi_addr), Some("192.168.31.120".into()));

        // ifconfig `inet addr:` 格式
        let ifconfig_out = "\
wlan0     Link encap:Ethernet  HWaddr aa:bb:cc:dd:ee:ff
          inet addr:192.168.2.88  Bcast:192.168.2.255  Mask:255.255.255.0
";
        assert_eq!(parse_wlan_ip(ifconfig_out), Some("192.168.2.88".into()));

        // `cmd wifi status`（AOSP 单行 WifiInfo）与 `getprop dhcp.wlan0.ipaddress`
        let wifi_status = "Wifi is connected to \"Office\"\nWifiInfo: SSID: \"Office\", BSSID: aa:bb, IP: /10.20.30.40, Security type: 2\n";
        assert_eq!(parse_wlan_ip(wifi_status), Some("10.20.30.40".into()));
        assert_eq!(
            parse_wlan_ip("192.168.50.66\n"),
            Some("192.168.50.66".into())
        );

        // BSD/Toybox `ifconfig` 与 `eth0` 并存时仍优先选 `wlan0`
        let ifconfig_mix = "\
eth0: flags=4163<UP,BROADCAST,RUNNING> mtu 1500
    inet 10.0.2.15 netmask 255.255.255.0 broadcast 10.0.2.255
wlan0: flags=4163<UP,BROADCAST,RUNNING> mtu 1500
    inet addr:192.168.3.99  Bcast:192.168.3.255  Mask:255.255.255.0
";
        assert_eq!(parse_wlan_ip(ifconfig_mix), Some("192.168.3.99".into()));

        // 仅存在回环/蜂窝/VPN（含 secondary 尾标记）时返回 None
        let only_vpn = "\
10: tun0: <UP> mtu 1500
    inet 198.18.0.1/16 scope global secondary tun0
12: rmnet_data0: <UP> mtu 1500
    inet 10.12.34.56/24 scope global deprecated
";
        assert_eq!(parse_wlan_ip(only_vpn), None);
    }

    /// 确保关键 ADB 异步函数生成的 Future 保持小体积，防范 Windows 1 MB 主线程栈溢出。
    #[test]
    fn test_adb_async_futures_stay_small() {
        let adb = Path::new("adb");
        let args = ["devices"];
        let f_raw = run_adb_raw_timeout(adb, &args, Duration::from_secs(1), 1024);
        let f_bytes = run_adb_bytes_timeout(adb, &args, Duration::from_secs(1));
        let f_props = fetch_device_props(adb, "emulator-5554");
        assert!(
            std::mem::size_of_val(&f_raw) < 8 * 1024,
            "run_adb_raw_timeout future too large: {}",
            std::mem::size_of_val(&f_raw)
        );
        assert!(
            std::mem::size_of_val(&f_bytes) < 8 * 1024,
            "run_adb_bytes_timeout future too large: {}",
            std::mem::size_of_val(&f_bytes)
        );
        assert!(
            std::mem::size_of_val(&f_props) < 8 * 1024,
            "fetch_device_props future too large: {}",
            std::mem::size_of_val(&f_props)
        );
    }

    #[test]
    fn test_parse_process_map_handles_numeric_uid_in_legacy_ps() {
        let ps_out = "\
USER       PID  PPID  VSIZE  RSS   WCHAN    PC         NAME
10123     4567   890 123456 45678  0        0 S        com.demo.app
u0_a45    5678   890 123456 45678  0        0 S        com.other.app
";
        let map = parse_process_map_output(ps_out);
        assert_eq!(map.get(&4567).map(String::as_str), Some("com.demo.app"));
        assert!(!map.contains_key(&10123));
        assert_eq!(map.get(&5678).map(String::as_str), Some("com.other.app"));

        let modern = "  PID NAME\n 1234 com.modern.app\n";
        let map2 = parse_process_map_output(modern);
        assert_eq!(map2.get(&1234).map(String::as_str), Some("com.modern.app"));

        // Android < API 26 8 列 toolbox ps（无 PC 列），同时包含 u0_a45 与纯数字 UID
        let toolbox8 = "\
USER     PID   PPID  VSIZE  RSS     WCHAN    PC         NAME
u0_a45   3210  880   123456 45678   00000000 S          com.legacy.app
10123    3211  880   123456 45678   00000000 S          com.numeric.uid
";
        let map3 = parse_process_map_output(toolbox8);
        assert_eq!(map3.get(&3210).map(String::as_str), Some("com.legacy.app"));
        assert_eq!(map3.get(&3211).map(String::as_str), Some("com.numeric.uid"));
        assert!(!map3.contains_key(&10123));
    }
}
