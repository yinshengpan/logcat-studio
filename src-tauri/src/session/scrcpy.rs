//! scrcpy 投屏探测与启动模块。
//!
//! 与 ADB 一致采用「系统探测、不随包捆绑」策略：依次扫描 `PATH` 与各平台常见包管理器安装目录，
//! 命中后由前端在左侧工具栏展示入口；启动时复用应用生效的 `adb`（通过 `ADB` 环境变量），避免与 Android Studio
//! 的 adb 守护进程版本冲突，默认保留双向剪贴板文本复制粘贴（`Cmd/Ctrl+C`、`Cmd/Ctrl+V`），
//! 支持多设备并发投屏、单设备防重、UHID 静默失效检测、音视频编码定向降级，以及随主应用退出自动关闭。

use super::*;
use crate::adb::strip_windows_verbatim_prefix;
use crate::models::{ScrcpyErrorEvent, ScrcpyStatus};
use tokio::io::AsyncReadExt;
use tokio::sync::{oneshot, watch};

/// 启动后观察子进程的时长：覆盖 Wi-Fi ADB 与老旧设备常见冷启动耗时，期间同时检测 UHID 静默失效。
const LAUNCH_PROBE: Duration = Duration::from_millis(2200);
/// 探针通过后仍监控异常退出的窗口期：若在此期间非零退出，推送 `scrcpy-error` 避免静默失败。
const LATE_CRASH_WINDOW: Duration = Duration::from_secs(6);
/// `scrcpy --version` 探测超时。
const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// 设备 Android SDK 级别探测超时（仅在前端未传入已知 `api_level` 时使用）。
const SDK_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
/// 子进程异常退出后等待并发 stdout/stderr 读取任务收尾的上限。
const OUTPUT_JOIN_TIMEOUT: Duration = Duration::from_millis(500);
/// 单个输出流（stdout 或 stderr）在内存中保留的诊断上限，超出后继续排空管道至 EOF 防止死锁。
const MAX_CAPTURE_BYTES: usize = 16 * 1024;
/// UHID 键盘要求的最低 scrcpy 版本（`--keyboard=uhid` 自 2.4 引入）。
const UHID_MIN_SCRCPY: (u32, u32) = (2, 4);
/// UHID 键盘要求的最低 Android API 级别（Android 9）。
const UHID_MIN_SDK: u32 = 28;
/// 高分屏/编码器失败时回退的最大分辨率长边限制（scrcpy 全版本通用）。
const FALLBACK_MAX_SIZE: u32 = 1920;
/// 默认初始投屏窗口宽度（逻辑像素，对齐常见手机 360dp 视觉尺寸；高度按屏幕比例自动适配且窗口仍可自由缩放）。
const DEFAULT_WINDOW_WIDTH: u32 = 360;

/// 单个设备的 scrcpy 投屏会话记录（存储在 `AppState.active_scrcpy` 叶子同步锁内）。
pub struct ScrcpySessionEntry {
    /// 是否已通过启动探针进入稳定运行态（仅 `running == true` 的序列号会广播给前端高亮）
    pub running: bool,
    /// 应用退出时用于主动通知后台回收任务杀掉投屏子进程的信号端
    pub stop_tx: Option<oneshot::Sender<()>>,
    /// 后台等待子进程退出的任务句柄，供退出清理阶段等待子进程收尾
    pub task: Option<tauri::async_runtime::JoinHandle<()>>,
    /// 启动探测阶段（最多 2.2s）用于通知退出清理等待探测子进程安全终止（使用 `watch` 避免 `Notify::notify_waiters` 丢失唤醒）
    pub probe_done_rx: Option<watch::Receiver<bool>>,
    /// 配对的发送端，在 `ScrcpySessionGuard::drop` 时发送 `true`
    pub probe_done_tx: Option<watch::Sender<bool>>,
}

/// scrcpy 单次启动的可降级参数组合。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct ScrcpyLaunchOptions {
    /// 是否启用 `--keyboard=uhid`
    pub use_uhid: bool,
    /// 是否追加 `--no-audio`
    pub no_audio: bool,
    /// 是否限制最大分辨率 `-m <size>`
    pub max_size: Option<u32>,
    /// 是否追加 `--always-on-top` 使投屏窗口始终置顶
    pub always_on_top: bool,
}

fn scrcpy_binary_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "scrcpy.exe"
    } else {
        "scrcpy"
    }
}

/// 枚举各平台常见的 scrcpy 安装目录（GUI 应用往往不继承终端 `PATH`）。
/// Windows 上优先真实安装目录（如 `scoop\apps\scrcpy\current`）而非 `shims`，确保直接拉起本体与 `scrcpy-server`。
fn known_scrcpy_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let p = PathBuf::from(profile);
            dirs.push(p.join("scoop").join("apps").join("scrcpy").join("current"));
            dirs.push(p.join("scoop").join("shims"));
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            dirs.push(
                PathBuf::from(local)
                    .join("Microsoft")
                    .join("WinGet")
                    .join("Links"),
            );
        }
        if let Ok(pf) = std::env::var("ProgramFiles") {
            let p = PathBuf::from(pf);
            dirs.push(p.join("WinGet").join("Links"));
            dirs.push(p.join("scrcpy"));
        }
        dirs.push(PathBuf::from(r"C:\ProgramData\chocolatey\bin"));
        dirs.push(PathBuf::from(r"C:\scrcpy"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        for known in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/opt/local/bin",
            "/usr/bin",
            "/snap/bin",
        ] {
            dirs.push(PathBuf::from(known));
        }
        if let Ok(home) = std::env::var("HOME") {
            let h = PathBuf::from(home);
            dirs.push(h.join(".local").join("bin"));
            dirs.push(h.join("bin"));
            dirs.push(h.join(".nix-profile").join("bin"));
        }
    }
    dirs
}

/// 判断路径是否为可执行文件（Unix 额外检查执行位，避免命中无权限的普通文件）。
fn is_executable_file(path: &std::path::Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// 探测本机可用的 scrcpy 可执行文件。
/// Windows 上优先扫描真实安装目录（如 `scoop\apps\scrcpy\current`）再扫描 `PATH` 与 `shims`，
/// 避免 Scoop shim 间接转发导致 `scrcpy-server` 工作目录解析偏差。
pub(super) fn resolve_scrcpy_path() -> Option<PathBuf> {
    let bin = scrcpy_binary_name();
    let path_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|v| std::env::split_paths(&v).collect())
        .unwrap_or_default();
    let known = known_scrcpy_dirs();
    #[cfg(target_os = "windows")]
    let iter = known.into_iter().chain(path_dirs);
    #[cfg(not(target_os = "windows"))]
    let iter = path_dirs.into_iter().chain(known);
    let found = iter.map(|d| d.join(bin)).find(|c| is_executable_file(c));
    #[cfg(target_os = "windows")]
    let found = found.map(|candidate| {
        std::fs::canonicalize(&candidate)
            .map(strip_windows_verbatim_prefix)
            .unwrap_or(candidate)
    });
    found
}

/// 解析 Windows 符号链接/便携版的实际工作目录（剥离 `\\?\` 前缀），确保能找到同级 `scrcpy-server` 与 DLL。
#[cfg(target_os = "windows")]
fn resolve_windows_working_dir(scrcpy: &std::path::Path) -> Option<PathBuf> {
    let real = std::fs::canonicalize(scrcpy)
        .map(strip_windows_verbatim_prefix)
        .unwrap_or_else(|_| scrcpy.to_path_buf());
    real.parent().map(PathBuf::from)
}

/// 从 `scrcpy --version` 输出（前 5 行非空行，兼容 wrapper 前导警告）解析版本号文本，如 `3.1`。
pub(super) fn parse_scrcpy_version(out: &str) -> Option<String> {
    for line in out.lines().map(str::trim).filter(|l| !l.is_empty()).take(5) {
        let Some(rest) = line.strip_prefix("scrcpy") else {
            continue;
        };
        let Some(token) = rest
            .split_whitespace()
            .next()
            .map(|t| t.trim_start_matches('v'))
        else {
            continue;
        };
        if token.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            return Some(token.to_string());
        }
    }
    None
}

/// 判断版本文本（如 `3.1.2`）是否不低于 `(major, minor)`；无法解析时保守返回 `false`。
pub(super) fn version_at_least(version: &str, min: (u32, u32)) -> bool {
    let mut parts = version.split('.');
    let Some(major) = parts.next().and_then(|s| s.parse::<u32>().ok()) else {
        return false;
    };
    let minor = parts
        .next()
        .and_then(|s| {
            s.chars()
                .take_while(char::is_ascii_digit)
                .collect::<String>()
                .parse::<u32>()
                .ok()
        })
        .unwrap_or(0);
    (major, minor) >= min
}

/// 是否启用 `--keyboard=uhid`：模拟器（`emulator-*`）普遍缺少 `/dev/uhid` 权限默认禁用；
/// 真机需 scrcpy ≥ 2.4 且 Android 9+（API 28），任一信息缺失时保守禁用。
pub(super) fn should_use_uhid(version: Option<&str>, sdk: Option<u32>, serial: &str) -> bool {
    if serial.starts_with("emulator-") {
        return false;
    }
    version.is_some_and(|v| version_at_least(v, UHID_MIN_SCRCPY))
        && sdk.is_some_and(|s| s >= UHID_MIN_SDK)
}

/// 清洗并格式化 scrcpy 窗口标题（去除控制字符并限制长度，标签为空时回退序列号）。
pub(super) fn format_window_title(serial: &str, device_label: Option<&str>) -> String {
    let cleaned: String = device_label
        .map(str::trim)
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect();
    let label = cleaned.trim();
    if label.is_empty() {
        format!("Logcat Studio · {serial}")
    } else {
        format!("Logcat Studio · {label}")
    }
}

/// 构造 scrcpy 启动参数（不经 shell，参数逐项传递；序列号已由调用方白名单校验且不以 `-` 开头）。
///
/// 不传入 `--no-clipboard-autosync`、`--no-control`、`--legacy-paste` 或覆盖 `--shortcut-mod`，
/// 以保持 macOS（`Cmd+C`/`Cmd+V`）与 Windows（`Ctrl+C`/`Ctrl+V`）双向剪贴板文本复制粘贴默认生效。
pub(super) fn build_scrcpy_args(
    serial: &str,
    window_title: &str,
    opts: ScrcpyLaunchOptions,
) -> Vec<String> {
    let mut args = vec![
        "-s".to_string(),
        serial.to_string(),
        "--window-title".to_string(),
        window_title.to_string(),
        "--window-width".to_string(),
        DEFAULT_WINDOW_WIDTH.to_string(),
    ];
    if opts.use_uhid {
        args.push("--keyboard=uhid".to_string());
    }
    if opts.no_audio {
        args.push("--no-audio".to_string());
    }
    if let Some(max_size) = opts.max_size {
        args.push("-m".to_string());
        args.push(max_size.to_string());
    }
    if opts.always_on_top {
        args.push("--always-on-top".to_string());
    }
    args
}

/// 运行 `scrcpy --version` 并返回版本号文本；超时或失败返回 `None`。
async fn probe_scrcpy_version(path: &std::path::Path) -> Option<String> {
    let mut cmd = Command::new(path);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    if let Some(dir) = resolve_windows_working_dir(path) {
        cmd.current_dir(dir);
    }
    configure_background_command(&mut cmd);
    crate::restore_host_xdg_env(&mut cmd);
    let output = tokio::time::timeout(VERSION_PROBE_TIMEOUT, cmd.output())
        .await
        .ok()?
        .ok()?;
    parse_scrcpy_version(&String::from_utf8_lossy(&output.stdout))
}

/// 提取输出文本中最有价值的几行错误摘要（优先 `ERROR` 行，否则取末尾几行）。
fn summarize_scrcpy_output(raw: &str) -> String {
    let lines: Vec<&str> = raw
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let errors: Vec<&str> = lines
        .iter()
        .copied()
        .filter(|l| l.to_ascii_uppercase().contains("ERROR"))
        .collect();
    let picked: Vec<&str> = if errors.is_empty() {
        lines.iter().rev().take(5).rev().copied().collect()
    } else {
        errors.into_iter().take(5).collect()
    };
    picked.join("\n")
}

/// 检测输出中是否出现 `/dev/uhid` 或 UHID 键盘运行期静默失效特征（此类情况下 scrcpy 往往不退出但键盘彻底失灵）。
pub(super) fn has_uhid_runtime_failure(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    if lower.contains("/dev/uhid") {
        return true;
    }
    lower.contains("uhid")
        && [
            "failed",
            "disabled",
            "permission denied",
            "could not",
            "cannot",
            "error",
        ]
        .iter()
        .any(|kw| lower.contains(kw))
}

/// 判断错误是否与设备连接/可执行文件缺失/退出取消等参数无关；这类错误直接返回，不做无意义降级重试。
pub(super) fn is_non_retryable_scrcpy_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    [
        "device offline",
        "unauthorized",
        "device not found",
        "scrcpy not found",
        "adb not found",
        "no devices",
        "could not find any adb device",
        "more than one device",
        "failed to launch scrcpy",
        "cancelled",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
}

/// 根据当前启动参数与合并输出决定下一次精准降级参数：
/// 1. 连接/授权/缺失类错误直接放弃；
/// 2. 音频错误优先保留 UHID 与分辨率，仅追加 `--no-audio`；
/// 3. 视频编码器 / MediaCodec 错误优先保留 UHID 与音频，追加 `-m 1920` 降低分辨率；
/// 4. 其余可重试错误（含 UHID 静默失效）才回退关闭 `--keyboard=uhid`。
pub(super) fn next_fallback_attempt(
    opts: ScrcpyLaunchOptions,
    can_no_audio: bool,
    err: &str,
) -> Option<ScrcpyLaunchOptions> {
    if is_non_retryable_scrcpy_error(err) {
        return None;
    }
    let lower = err.to_ascii_lowercase();
    if can_no_audio && !opts.no_audio && lower.contains("audio") {
        return Some(ScrcpyLaunchOptions {
            no_audio: true,
            ..opts
        });
    }
    if opts.max_size.is_none()
        && [
            "mediacodec",
            "encoder",
            "codecexception",
            "could not configure",
        ]
        .iter()
        .any(|kw| lower.contains(kw))
    {
        return Some(ScrcpyLaunchOptions {
            max_size: Some(FALLBACK_MAX_SIZE),
            ..opts
        });
    }
    if opts.use_uhid {
        return Some(ScrcpyLaunchOptions {
            use_uhid: false,
            ..opts
        });
    }
    None
}

/// 并发读取并持续排空子进程输出管道：前 [`MAX_CAPTURE_BYTES`] 字节写入共享缓冲，超出后继续丢弃至 EOF 防管道写满死锁。
fn spawn_pipe_collector<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    mut reader: R,
    buf: Arc<std::sync::Mutex<Vec<u8>>>,
) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        let mut tmp = vec![0u8; 4096];
        loop {
            match reader.read(&mut tmp).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if let Ok(mut g) = buf.lock()
                        && g.len() < MAX_CAPTURE_BYTES
                    {
                        let keep = (MAX_CAPTURE_BYTES - g.len()).min(n);
                        g.extend_from_slice(&tmp[..keep]);
                    }
                }
            }
        }
    })
}

fn read_captured_output(
    stderr_buf: &Arc<std::sync::Mutex<Vec<u8>>>,
    stdout_buf: &Arc<std::sync::Mutex<Vec<u8>>>,
) -> String {
    let err_str = stderr_buf
        .lock()
        .map(|g| String::from_utf8_lossy(&g).to_string())
        .unwrap_or_default();
    let out_str = stdout_buf
        .lock()
        .map(|g| String::from_utf8_lossy(&g).to_string())
        .unwrap_or_default();
    match (err_str.trim().is_empty(), out_str.trim().is_empty()) {
        (false, false) => format!("{err_str}\n{out_str}"),
        (false, true) => err_str,
        (true, false) => out_str,
        (true, true) => String::new(),
    }
}

/// 收集当前所有已稳定运行（`running == true`）的投屏设备序列号并排序。
fn snapshot_running_serials(
    active: &Arc<std::sync::Mutex<HashMap<String, ScrcpySessionEntry>>>,
) -> Vec<String> {
    let mut list: Vec<String> = active
        .lock()
        .map(|g| {
            g.iter()
                .filter(|(_, entry)| entry.running)
                .map(|(serial, _)| serial.clone())
                .collect()
        })
        .unwrap_or_default();
    list.sort();
    list
}

fn emit_running_sessions(
    active: &Arc<std::sync::Mutex<HashMap<String, ScrcpySessionEntry>>>,
    app: &AppHandle,
) {
    let list = snapshot_running_serials(active);
    let _ = app.emit("scrcpy-sessions", list);
}

/// scrcpy 活跃会话守卫：无论启动失败、提前返回、panic 还是进程退出，
/// `Drop` 时都会清理对应条目；若曾进入运行态，则同步广播最新的活跃设备列表。
struct ScrcpySessionGuard {
    active: Arc<std::sync::Mutex<HashMap<String, ScrcpySessionEntry>>>,
    serial: String,
    app: AppHandle,
}

impl Drop for ScrcpySessionGuard {
    fn drop(&mut self) {
        let (should_emit, probe_done_tx) = {
            let Ok(mut g) = self.active.lock() else {
                return;
            };
            match g.remove(&self.serial) {
                Some(e) => (e.running, e.probe_done_tx),
                None => (false, None),
            }
        };
        if let Some(tx) = probe_done_tx {
            let _ = tx.send(true);
        }
        if should_emit {
            emit_running_sessions(&self.active, &self.app);
        }
    }
}

struct ProbedChild {
    child: tokio::process::Child,
    stderr_buf: Arc<std::sync::Mutex<Vec<u8>>>,
    stdout_buf: Arc<std::sync::Mutex<Vec<u8>>>,
    stderr_task: Option<tauri::async_runtime::JoinHandle<()>>,
    stdout_task: Option<tauri::async_runtime::JoinHandle<()>>,
    started_at: std::time::Instant,
}

/// 启动 scrcpy 并观察 [`LAUNCH_PROBE`] 时长（并发采集 `stdout` + `stderr`、响应应用退出信号、检测 UHID 静默失效）。
async fn spawn_and_probe(
    scrcpy: &std::path::Path,
    adb: &std::path::Path,
    args: &[String],
    opts: ScrcpyLaunchOptions,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Result<Option<ProbedChild>, String> {
    if *shutdown_rx.borrow() {
        return Err("scrcpy launch cancelled".to_string());
    }
    let mut cmd = Command::new(scrcpy);
    let adb_clean = strip_windows_verbatim_prefix(adb.to_path_buf());
    // scrcpy 通过 `ADB` 环境变量定位 adb：复用应用生效的 adb，避免与本机其他版本互相踢掉守护进程
    cmd.args(args)
        .env("ADB", adb_clean)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    if let Some(dir) = resolve_windows_working_dir(scrcpy) {
        cmd.current_dir(dir);
    }
    configure_background_command(&mut cmd);
    crate::restore_host_xdg_env(&mut cmd);
    let started_at = std::time::Instant::now();
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to launch scrcpy: {e}"))?;

    let stderr_buf = Arc::new(std::sync::Mutex::new(Vec::new()));
    let stdout_buf = Arc::new(std::sync::Mutex::new(Vec::new()));
    let stderr_task = child
        .stderr
        .take()
        .map(|s| spawn_pipe_collector(s, Arc::clone(&stderr_buf)));
    let stdout_task = child
        .stdout
        .take()
        .map(|s| spawn_pipe_collector(s, Arc::clone(&stdout_buf)));

    let wait_res = tokio::select! {
        res = child.wait() => Some(res),
        _ = tokio::time::sleep(LAUNCH_PROBE) => None,
        _ = shutdown_rx.changed() => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err("scrcpy launch cancelled".to_string());
        }
    };

    if let Some(res) = wait_res {
        return match res {
            Ok(status) if status.success() => Ok(None),
            Ok(status) => {
                if let Some(t) = stderr_task {
                    let _ = tokio::time::timeout(OUTPUT_JOIN_TIMEOUT, t).await;
                }
                if let Some(t) = stdout_task {
                    let _ = tokio::time::timeout(OUTPUT_JOIN_TIMEOUT, t).await;
                }
                let raw = read_captured_output(&stderr_buf, &stdout_buf);
                let summary = summarize_scrcpy_output(&raw);
                Err(if summary.is_empty() {
                    format!("scrcpy exited with {status}")
                } else {
                    summary
                })
            }
            Err(e) => Err(format!("Failed to wait for scrcpy: {e}")),
        };
    }

    // 仍在运行但输出已报 /dev/uhid 失效：主动中止并触发去掉 --keyboard=uhid 重启
    let snapshot = read_captured_output(&stderr_buf, &stdout_buf);
    if opts.use_uhid && has_uhid_runtime_failure(&snapshot) {
        let _ = child.kill().await;
        let _ = child.wait().await;
        return Err("UHID keyboard unavailable on this device".to_string());
    }

    Ok(Some(ProbedChild {
        child,
        stderr_buf,
        stdout_buf,
        stderr_task,
        stdout_task,
        started_at,
    }))
}

/// 应用退出时异步关闭所有正在运行的 scrcpy 投屏窗口，并等待仍在 2.2s 启动探测窗口内的会话完成收尾。
pub async fn cleanup_scrcpy_sessions_async(state: &AppState) {
    let mut stop_txs = Vec::new();
    let mut tasks = Vec::new();
    let mut probe_waits = Vec::new();
    if let Ok(mut map) = state.device_tools.active_scrcpy.lock() {
        for entry in map.values_mut() {
            if let Some(tx) = entry.stop_tx.take() {
                stop_txs.push(tx);
            }
            if let Some(task) = entry.task.take() {
                tasks.push(task);
            } else if let Some(rx) = entry.probe_done_rx.clone() {
                probe_waits.push(rx);
            }
        }
    }
    for tx in stop_txs {
        let _ = tx.send(());
    }
    for task in tasks {
        let _ = task.await;
    }
    for mut rx in probe_waits {
        let _ = rx.wait_for(|&done| done).await;
    }
}

/// 探测本机是否已安装 scrcpy，返回其路径、版本号与当前活跃投屏设备列表。
#[tauri::command]
pub async fn detect_scrcpy(state: tauri::State<'_, AppState>) -> Result<ScrcpyStatus, String> {
    let active_serials = snapshot_running_serials(&state.device_tools.active_scrcpy);
    let Some(path) = tokio::task::spawn_blocking(resolve_scrcpy_path)
        .await
        .ok()
        .flatten()
    else {
        return Ok(ScrcpyStatus {
            path: None,
            version: None,
            active_serials,
        });
    };
    let version = probe_scrcpy_version(&path).await;
    Ok(ScrcpyStatus {
        path: Some(path.to_string_lossy().to_string()),
        version,
        active_serials,
    })
}

/// 对指定设备启动 scrcpy 投屏（支持多设备并发，同一设备防重，主应用退出时自动关闭投屏窗口）。
///
/// - `serial`: 目标在线设备序列号（白名单校验，禁止以 `-` 开头）。
/// - `device_label`: 可选设备显示名称（用于窗口标题，内部会清洗控制字符并截断）。
/// - `api_level`: 可选的已知 Android API Level（传入时省去一次 `adb getprop` 往返）。
/// - `always_on_top`: 是否追加 `--always-on-top` 使投屏窗口保持置顶。
///
/// 兼容策略：
/// 1. 并发探测 `scrcpy --version` 与（按需）设备 SDK 级别；
/// 2. 真机且 scrcpy ≥ 2.4 / Android 9+ 默认启用 `--keyboard=uhid`（模拟器默认关闭避免键盘哑火）；
/// 3. 默认保留双向剪贴板文本复制粘贴（`Cmd/Ctrl+C`、`Cmd/Ctrl+V`）；
/// 4. 并发监控 `stdout` + `stderr`：检测 `/dev/uhid` 静默失效并定向降级（`--no-audio`、`-m 1920`、关闭 UHID）。
#[tauri::command]
pub async fn launch_scrcpy(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    serial: String,
    device_label: Option<String>,
    api_level: Option<u32>,
    always_on_top: Option<bool>,
) -> Result<(), String> {
    let serial = super::driver::PlatformDriver::require_android_serial(&serial)?;
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let scrcpy = tokio::task::spawn_blocking(resolve_scrcpy_path)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "scrcpy not found".to_string())?;

    // 按设备原子抢占启动名额（此时 running=false，不提前广播高亮，避免启动失败时按钮闪蓝）
    {
        let mut active = state
            .device_tools
            .active_scrcpy
            .lock()
            .map_err(|_| "scrcpy session lock poisoned".to_string())?;
        if active.contains_key(&serial) {
            return Err("scrcpy is already running for this device".to_string());
        }
        let (probe_done_tx, probe_done_rx) = watch::channel(false);
        active.insert(
            serial.clone(),
            ScrcpySessionEntry {
                running: false,
                stop_tx: None,
                task: None,
                probe_done_rx: Some(probe_done_rx),
                probe_done_tx: Some(probe_done_tx),
            },
        );
    }
    let guard = ScrcpySessionGuard {
        active: Arc::clone(&state.device_tools.active_scrcpy),
        serial: serial.clone(),
        app: app.clone(),
    };
    let mut shutdown_rx = state.log_streams.shutdown_tx.subscribe();

    let (version, sdk) = tokio::join!(probe_scrcpy_version(&scrcpy), async {
        if api_level.is_some() {
            return api_level;
        }
        run_adb_capture_timeout(
            &adb,
            &["-s", &serial, "shell", "getprop", "ro.build.version.sdk"],
            SDK_PROBE_TIMEOUT,
        )
        .await
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
    });

    let title = format_window_title(&serial, device_label.as_deref());
    let can_no_audio = version
        .as_deref()
        .is_some_and(|v| version_at_least(v, (2, 0)));
    let mut opts = ScrcpyLaunchOptions {
        use_uhid: should_use_uhid(version.as_deref(), sdk, &serial),
        no_audio: false,
        max_size: None,
        always_on_top: always_on_top.unwrap_or(false),
    };

    for _ in 0..4 {
        let args = build_scrcpy_args(&serial, &title, opts);
        match spawn_and_probe(&scrcpy, &adb, &args, opts, &mut shutdown_rx).await {
            Ok(Some(probed)) => {
                let active_ref = Arc::clone(&state.device_tools.active_scrcpy);
                // 在单次锁内复核退出态并原子写入 running/stop_tx/task，消除退出清理错过 task 的竞态窗口
                let cancelled_probed = {
                    let mut map = active_ref
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if *shutdown_rx.borrow() {
                        Some(probed)
                    } else {
                        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
                        let mut task_shutdown_rx = state.log_streams.shutdown_tx.subscribe();
                        let serial_for_task = serial.clone();
                        let app_for_task = app.clone();
                        let task = tauri::async_runtime::spawn(async move {
                            let _guard = guard;
                            let ProbedChild {
                                mut child,
                                stderr_buf,
                                stdout_buf,
                                stderr_task,
                                stdout_task,
                                started_at,
                            } = probed;
                            let exit_status = tokio::select! {
                                res = child.wait() => res.ok(),
                                _ = &mut stop_rx => {
                                    let _ = child.kill().await;
                                    let _ = child.wait().await;
                                    None
                                }
                                _ = async {
                                    loop {
                                        if *task_shutdown_rx.borrow() {
                                            return;
                                        }
                                        if task_shutdown_rx.changed().await.is_err() {
                                            std::future::pending::<()>().await;
                                        }
                                    }
                                } => {
                                    let _ = child.kill().await;
                                    let _ = child.wait().await;
                                    None
                                }
                            };
                            if let Some(status) = exit_status
                                && !status.success()
                                && started_at.elapsed() < LATE_CRASH_WINDOW
                            {
                                if let Some(t) = stderr_task {
                                    let _ = tokio::time::timeout(OUTPUT_JOIN_TIMEOUT, t).await;
                                }
                                if let Some(t) = stdout_task {
                                    let _ = tokio::time::timeout(OUTPUT_JOIN_TIMEOUT, t).await;
                                }
                                let raw = read_captured_output(&stderr_buf, &stdout_buf);
                                let summary = summarize_scrcpy_output(&raw);
                                let message = if summary.is_empty() {
                                    format!("scrcpy exited with {status}")
                                } else {
                                    summary
                                };
                                if let Some(tools) =
                                    app_for_task.try_state::<Arc<DeviceToolsState>>()
                                {
                                    tools.record_diagnostic_error(&format!("scrcpy: {message}"));
                                }
                                let _ = app_for_task.emit(
                                    "scrcpy-error",
                                    ScrcpyErrorEvent {
                                        serial: serial_for_task,
                                        message,
                                    },
                                );
                            }
                        });
                        if let Some(entry) = map.get_mut(&serial) {
                            entry.running = true;
                            entry.stop_tx = Some(stop_tx);
                            entry.task = Some(task);
                            entry.probe_done_rx = None;
                            if let Some(tx) = entry.probe_done_tx.take() {
                                let _ = tx.send(true);
                            }
                        }
                        None
                    }
                };
                if let Some(mut probed) = cancelled_probed {
                    let _ = probed.child.kill().await;
                    let _ = probed.child.wait().await;
                    return Err("scrcpy launch cancelled".to_string());
                }
                emit_running_sessions(&active_ref, &app);
                return Ok(());
            }
            Ok(None) => return Ok(()),
            Err(err) => {
                if let Some(next_opts) = next_fallback_attempt(opts, can_no_audio, &err) {
                    opts = next_opts;
                    continue;
                }
                if let Some(tools) = app.try_state::<Arc<DeviceToolsState>>() {
                    tools.record_diagnostic_error(&format!("scrcpy: {err}"));
                }
                return Err(err);
            }
        }
    }

    Err("Failed to launch scrcpy".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试意图：能跳过前导空行/警告行解析版本号，非 scrcpy 输出返回 `None`。
    #[test]
    fn parses_version_with_leading_noise() {
        assert_eq!(
            parse_scrcpy_version(
                "scrcpy 3.1 <https://github.com/Genymobile/scrcpy>\n\nDependencies:"
            ),
            Some("3.1".to_string())
        );
        assert_eq!(
            parse_scrcpy_version("\nWARN: wrapper notice\nscrcpy v2.7.1 <url>"),
            Some("2.7.1".to_string())
        );
        assert_eq!(parse_scrcpy_version("command not found"), None);
        assert_eq!(parse_scrcpy_version(""), None);
    }

    /// 测试意图：真机 UHID 需 scrcpy ≥ 2.4 且 Android ≥ 9；模拟器默认关闭 UHID。
    #[test]
    fn uhid_requires_real_device_version_and_sdk() {
        assert!(should_use_uhid(Some("2.4"), Some(28), "ABCDEF123"));
        assert!(should_use_uhid(Some("3.1.2"), Some(34), "192.168.1.5:5555"));
        assert!(!should_use_uhid(Some("3.1.2"), Some(34), "emulator-5554"));
        assert!(!should_use_uhid(Some("2.3"), Some(34), "ABCDEF123"));
        assert!(!should_use_uhid(Some("3.1"), Some(27), "ABCDEF123"));
        assert!(!should_use_uhid(None, Some(34), "ABCDEF123"));
        assert!(!should_use_uhid(Some("3.1"), None, "ABCDEF123"));
    }

    /// 测试意图：参数逐项传递且不含禁用剪贴板复制粘贴的开关。
    #[test]
    fn builds_args_preserving_clipboard_and_flags() {
        let base = build_scrcpy_args(
            "emulator-5554",
            "Logcat Studio · emulator-5554",
            ScrcpyLaunchOptions {
                use_uhid: false,
                no_audio: false,
                max_size: None,
                always_on_top: false,
            },
        );
        assert_eq!(
            base,
            vec![
                "-s",
                "emulator-5554",
                "--window-title",
                "Logcat Studio · emulator-5554",
                "--window-width",
                "360",
            ]
        );
        assert!(!base.contains(&"--always-on-top".to_string()));
        let full = build_scrcpy_args(
            "ABCDEF123",
            "t",
            ScrcpyLaunchOptions {
                use_uhid: true,
                no_audio: true,
                max_size: Some(1920),
                always_on_top: true,
            },
        );
        assert!(full.contains(&"--keyboard=uhid".to_string()));
        assert!(full.contains(&"--no-audio".to_string()));
        assert!(full.contains(&"--always-on-top".to_string()));
        assert!(full.windows(2).any(|w| w == ["-m", "1920"]));
        assert!(
            !full
                .iter()
                .any(|a| a.contains("clipboard") || a == "--no-control")
        );
    }

    /// 测试意图：能识别 `/dev/uhid` 与 UHID 运行期静默失效文案，同时不误判普通日志。
    #[test]
    fn detects_uhid_runtime_failure() {
        assert!(has_uhid_runtime_failure(
            "ERROR: Could not open /dev/uhid: Permission denied"
        ));
        assert!(has_uhid_runtime_failure("WARN: UHID keyboard disabled"));
        assert!(!has_uhid_runtime_failure("INFO: UHID keyboard initialized"));
        assert!(!has_uhid_runtime_failure("INFO: Texture: 1080x2400"));
    }

    /// 测试意图：定向降级按音频 → MediaCodec 分辨率 → 关闭 UHID 顺序处理，离线/未授权等错误直接放弃。
    #[test]
    fn fallback_decision_is_targeted() {
        let base = ScrcpyLaunchOptions {
            use_uhid: true,
            no_audio: false,
            max_size: None,
            always_on_top: true,
        };
        assert!(is_non_retryable_scrcpy_error(
            "ERROR: Could not find any ADB device"
        ));
        assert!(is_non_retryable_scrcpy_error("adb: device not found"));
        assert!(is_non_retryable_scrcpy_error("scrcpy launch cancelled"));
        assert_eq!(
            next_fallback_attempt(base, true, "adb: device offline"),
            None
        );
        assert_eq!(
            next_fallback_attempt(base, true, "scrcpy launch cancelled"),
            None
        );
        // 含 "not found" 但属于设备端 UHID/编码器缺失的错误，仍应触发降级而非被误杀
        assert_eq!(
            next_fallback_attempt(base, true, "ERROR: /dev/uhid: File not found"),
            Some(ScrcpyLaunchOptions {
                use_uhid: false,
                no_audio: false,
                max_size: None,
                always_on_top: true,
            })
        );
        assert_eq!(
            next_fallback_attempt(base, true, "ERROR: Video encoder not found"),
            Some(ScrcpyLaunchOptions {
                use_uhid: true,
                no_audio: false,
                max_size: Some(1920),
                always_on_top: true,
            })
        );
        // 音频错误：保留 UHID、置顶与分辨率，仅禁用音频
        let after_audio = next_fallback_attempt(base, true, "ERROR: Audio capture failed").unwrap();
        assert_eq!(
            after_audio,
            ScrcpyLaunchOptions {
                use_uhid: true,
                no_audio: true,
                max_size: None,
                always_on_top: true,
            }
        );
        // MediaCodec 错误：保留 UHID、置顶与音频开关，降分辨率至 1920
        let after_codec =
            next_fallback_attempt(after_audio, true, "ERROR: MediaCodec configure failed").unwrap();
        assert_eq!(
            after_codec,
            ScrcpyLaunchOptions {
                use_uhid: true,
                no_audio: true,
                max_size: Some(1920),
                always_on_top: true,
            }
        );
        // 其余错误：关闭 UHID，保留置顶
        let after_uhid =
            next_fallback_attempt(after_codec, true, "UHID keyboard unavailable").unwrap();
        assert_eq!(
            after_uhid,
            ScrcpyLaunchOptions {
                use_uhid: false,
                no_audio: true,
                max_size: Some(1920),
                always_on_top: true,
            }
        );
        // 全部兜底已用尽
        assert_eq!(
            next_fallback_attempt(after_uhid, true, "ERROR: unknown"),
            None
        );
    }

    /// 测试意图：窗口标题会清洗控制字符、限制长度，标签为空时回退至序列号。
    #[test]
    fn formats_window_title_safely() {
        assert_eq!(
            format_window_title("abc-123", Some("Pixel 9")),
            "Logcat Studio · Pixel 9"
        );
        assert_eq!(
            format_window_title("abc-123", Some("  \n\t  ")),
            "Logcat Studio · abc-123"
        );
        assert_eq!(
            format_window_title("abc-123", None),
            "Logcat Studio · abc-123"
        );
        assert_eq!(
            format_window_title("abc-123", Some("Pix\x00el\n9")),
            "Logcat Studio · Pixel9"
        );
        let long = "a".repeat(100);
        let formatted = format_window_title("abc-123", Some(&long));
        assert_eq!(
            formatted.chars().count(),
            "Logcat Studio · ".chars().count() + 64
        );
    }

    /// 测试意图：错误摘要优先保留 `ERROR` 行，缺失时回退末尾几行。
    #[test]
    fn summarizes_output_prefers_error_lines() {
        let raw = "INFO: a\nERROR: Server connection failed\nINFO: b\nerror: Audio failed";
        assert_eq!(
            summarize_scrcpy_output(raw),
            "ERROR: Server connection failed\nerror: Audio failed"
        );
        assert_eq!(summarize_scrcpy_output("x\n\ny"), "x\ny");
    }
}
