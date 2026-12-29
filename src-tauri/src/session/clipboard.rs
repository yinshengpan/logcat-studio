//! 设备与电脑双向剪贴板同步模块。
//!
//! 通过内嵌的极简 DEX 桥接器（`clip-bridge.dex`）借助 `adb shell app_process` 以 shell 身份
//! 反射调用系统 `IClipboard`，无需在手机端安装任何辅助 APK，不抢占前台 Activity 焦点，
//! 兼容 Android 6~17 及中文/多行/Emoji 文本；并在 Android 14+ 上显式 `chmod 444` 满足只读 DEX 约束。

use super::*;
use crate::adb::{read_stream_capped, run_adb_raw_timeout};
use std::path::Path;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

/// 内嵌的 `ClipBridge` DEX 字节码（由 `src-tauri/resources/clip-bridge/ClipBridge.java` 编译生成）。
const CLIP_BRIDGE_DEX: &[u8] = include_bytes!("../../resources/clip-bridge/clip-bridge.dex");
/// 设备端固定临时 DEX 路径。
const REMOTE_DEX_PATH: &str = "/data/local/tmp/logcat_studio_clip_v1.dex";
/// 单次双向同步允许的最大 UTF-16 Binder 载荷估算字节数（900 KiB，低于 Android 同步 Binder 事务池 1 MiB - 8 KiB 上限）。
const MAX_CLIPBOARD_UTF16_BYTES: usize = 900 * 1024;
/// 单次双向同步允许的最大 UTF-8 字节数（900 KiB，与 UTF-16 上限取交集防止纯中文/多字节溢出）。
const MAX_CLIPBOARD_RAW_UTF8_BYTES: usize = 900 * 1024;
/// `get` 模式读取 `stdout` 的字节上限（2 MiB，容纳 Base64 膨胀与前后警告）。
const MAX_CLIP_STDOUT_BYTES: usize = 2 * 1024 * 1024;
/// `set` 模式排空 `stdout`/`stderr` 的字节上限（64 KiB）。
const MAX_CLIP_CTRL_BYTES: usize = 64 * 1024;

/// 剪贴板 `get` 协议输出起始/结束哨兵。
const CLIP_B64_START: &str = "__CLIP_B64_START__";
const CLIP_B64_END: &str = "__CLIP_B64_END__";
/// 剪贴板 `set` 协议成功哨兵。
const CLIP_SET_OK: &str = "__CLIP_SET_OK__";
/// 剪贴板 `set` 模式 stdin 显式结束哨兵（避免 legacy PTY 忽略 EOF 导致阻塞超时）。
const CLIP_STDIN_END: &str = "__CLIP_STDIN_END__";
/// `set` 模式每行最大 Base64 字符数（低于 Linux PTY canonical 模式 4096 字节行缓冲限制）。
const CLIP_STDIN_CHUNK_LEN: usize = 2048;
/// 剪贴板桥接错误输出前缀。
const CLIP_ERR_PREFIX: &str = "__CLIP_ERR__:";

/// 远端 `app_process` 调用命令（读取与写入；写入前关闭 PTY 回显防止大文本回显挤掉成功哨兵）。
const REMOTE_CMD_GET: &str =
    "CLASSPATH=/data/local/tmp/logcat_studio_clip_v1.dex app_process / ClipBridge get";
const REMOTE_CMD_SET: &str = "stty -echo 2>/dev/null; CLASSPATH=/data/local/tmp/logcat_studio_clip_v1.dex app_process / ClipBridge set";

/// 校验剪贴板文本是否处于 Android Binder 事务与 UTF-8 安全上限内。
fn check_clipboard_binder_limit(text: &str, side: &str) -> Result<(), String> {
    if text.len() > MAX_CLIPBOARD_RAW_UTF8_BYTES {
        return Err(format!("{side} clipboard text exceeds 900 KB limit"));
    }
    let utf16_bytes = text.encode_utf16().count().saturating_mul(2);
    if utf16_bytes > MAX_CLIPBOARD_UTF16_BYTES {
        return Err(format!(
            "{side} clipboard text exceeds Android Binder safe limit (~900 KB UTF-16)"
        ));
    }
    Ok(())
}

/// 读取子进程管道并保留**末尾**最多 `cap` 字节（滑动窗口），避免 legacy PTY 回显占满头部缓冲挤掉尾部协议哨兵。
async fn read_stream_tail_capped<R: AsyncRead + Unpin>(mut reader: R, cap: usize) -> Vec<u8> {
    let mut tail = Vec::with_capacity(cap.min(64 * 1024));
    // 改用堆缓冲，避免 async 状态机跨 .await 持有 16 KiB 栈数组导致 Windows 1 MB 默认线程栈溢出
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if cap == 0 {
                    continue;
                }
                if n >= cap {
                    tail.clear();
                    tail.extend_from_slice(&buf[n - cap..n]);
                } else {
                    let overflow = (tail.len() + n).saturating_sub(cap);
                    if overflow > 0 {
                        tail.drain(..overflow);
                    }
                    tail.extend_from_slice(&buf[..n]);
                }
            }
        }
    }
    tail
}

/// 将内嵌 DEX 桥接器推送到设备 `/data/local/tmp/` 并设置为只读（`chmod 444`）。
///
/// 使用 ASCII 临时目录中转以兼容 Windows 中文用户名路径；`force = false` 时命中内存部署缓存直接跳过。
async fn ensure_clip_bridge_deployed(
    state: &AppState,
    adb: &Path,
    serial: &str,
    force: bool,
) -> Result<(), String> {
    let key = (adb.to_path_buf(), serial.to_string());
    if force {
        // 强制重推前先移除旧缓存，防止重推中途失败后下次仍误命中
        state.adb.clip_bridge_deployed.lock().await.remove(&key);
    } else if state.adb.clip_bridge_deployed.lock().await.contains(&key) {
        return Ok(());
    }

    let seq = super::next_temp_seq();
    let write_res = tokio::task::spawn_blocking(move || {
        use std::io::Write;
        let base_dir = super::select_ascii_pull_temp_dir();
        for retry in 0..4u32 {
            let candidate = base_dir.join(format!(
                "logcat_studio_clip_{}_{}_{}.dex",
                std::process::id(),
                seq,
                retry
            ));
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&candidate)
            {
                Ok(mut f) => {
                    f.write_all(CLIP_BRIDGE_DEX)
                        .map_err(|e| format!("Failed to write temp clip bridge: {e}"))?;
                    return Ok(candidate);
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(format!("Failed to write temp clip bridge: {e}")),
            }
        }
        Err("Failed to allocate unique temp clip bridge file".to_string())
    })
    .await
    .map_err(|e| format!("Write temp clip bridge task failed: {e}"))??;
    let tmp_dex = write_res;

    // 推送至唯一临时路径后再原子 `chmod 444 && mv -f`，消除同设备并发同步删改竞态
    let remote_tmp = format!("{REMOTE_DEX_PATH}.{}.{}.tmp", std::process::id(), seq);
    let tmp_str = tmp_dex.to_string_lossy().to_string();
    let push_res = run_adb_capture_timeout(
        adb,
        &["-s", serial, "push", &tmp_str, &remote_tmp],
        Duration::from_secs(15),
    )
    .await;
    let _ = tokio::fs::remove_file(&tmp_dex).await;
    push_res.map_err(|e| format!("Failed to deploy clip bridge: {e}"))?;

    // Android 14+ 强制 DCL（动态代码加载）文件为只读，未执行 chmod 444 会抛 Writable dex file is not allowed
    let finalize_cmd = format!("chmod 444 {remote_tmp} && mv -f {remote_tmp} {REMOTE_DEX_PATH}");
    if let Err(e) = run_adb_capture_timeout(
        adb,
        &["-s", serial, "shell", &finalize_cmd],
        Duration::from_secs(6),
    )
    .await
    {
        let _ = run_adb_capture_timeout(
            adb,
            &["-s", serial, "shell", "rm", "-f", &remote_tmp],
            Duration::from_secs(4),
        )
        .await;
        return Err(format!("Failed to finalize clip bridge: {e}"));
    }

    let mut deployed = state.adb.clip_bridge_deployed.lock().await;
    if deployed.len() > 128 {
        deployed.clear();
    }
    deployed.insert(key);
    Ok(())
}

/// 判断输出是否表明设备端 DEX 文件缺失、被清空或权限可写（用于自动重推一次）。
fn is_missing_dex_error(out: &str, err: &str) -> bool {
    let combined = format!("{out}\n{err}").to_ascii_lowercase();
    combined.contains("classnotfoundexception")
        || combined.contains("unable to locate class")
        || combined.contains("clipbridge") && combined.contains("not found")
        || combined.contains("no such file")
        || combined.contains("writable dex")
        || combined.contains("dex file is writable")
}

/// 将 `ClipBridge` 原始输出格式化为用户友好的错误文案（对国产 ROM 权限拦截给出操作提示）。
fn format_clip_bridge_error(out: &str, err: &str) -> String {
    let extracted = err.lines().chain(out.lines()).find_map(|line| {
        let trimmed = line.trim();
        trimmed
            .find(CLIP_ERR_PREFIX)
            .map(|idx| trimmed[idx + CLIP_ERR_PREFIX.len()..].trim().to_string())
    });
    let detail = extracted.unwrap_or_else(|| {
        let e = err.trim();
        let o = out.trim();
        if !e.is_empty() {
            e.to_string()
        } else if !o.is_empty() {
            o.to_string()
        } else {
            "Unknown clipboard bridge error".to_string()
        }
    });
    let lower = detail.to_ascii_lowercase();
    if lower.contains("transactiontoolargeexception") {
        return "ERR_CODE:CLIPBOARD_TOO_LARGE".to_string();
    }
    if lower.contains("securityexception")
        || lower.contains("read_clipboard")
        || lower.contains("write_clipboard")
        || lower.contains("permission denial")
    {
        return "ERR_CODE:CLIPBOARD_ACCESS_DENIED".to_string();
    }
    detail
}

/// 解析 `ClipBridge get` 原始输出，提取 Base64 载荷并解码为 UTF-8 文本。
fn parse_clip_get_output(stdout: &[u8], stderr: &[u8]) -> Result<String, String> {
    let out = String::from_utf8_lossy(stdout);
    let err = String::from_utf8_lossy(stderr);
    if let Some(start_pos) = out.find(CLIP_B64_START) {
        let after_start = &out[start_pos + CLIP_B64_START.len()..];
        if let Some(end_pos) = after_start.find(CLIP_B64_END) {
            let raw_b64: String = after_start[..end_pos]
                .chars()
                .filter(|c| !c.is_whitespace())
                .collect();
            if raw_b64.is_empty() {
                return Ok(String::new());
            }
            let bytes = BASE64
                .decode(raw_b64.as_bytes())
                .map_err(|e| format!("Invalid clipboard Base64 payload: {e}"))?;
            return String::from_utf8(bytes)
                .map_err(|e| format!("Invalid clipboard UTF-8 text: {e}"));
        }
    }
    Err(format_clip_bridge_error(&out, &err))
}

/// 校验 `ClipBridge set` 原始输出是否包含成功哨兵。
fn parse_clip_set_output(stdout: &[u8], stderr: &[u8]) -> Result<(), String> {
    let out = String::from_utf8_lossy(stdout);
    let err = String::from_utf8_lossy(stderr);
    if out.contains(CLIP_SET_OK) {
        return Ok(());
    }
    Err(format_clip_bridge_error(&out, &err))
}

/// 将 Base64 载荷按每行 2048 字节切分并追加显式结束哨兵，避免 legacy PTY 4 KB 行截断与 EOF 阻塞。
fn format_chunked_clip_stdin(b64: &str) -> Vec<u8> {
    let bytes = b64.as_bytes();
    let lines = bytes.len().div_ceil(CLIP_STDIN_CHUNK_LEN);
    let mut out = Vec::with_capacity(bytes.len() + lines + CLIP_STDIN_END.len() + 1);
    for chunk in bytes.chunks(CLIP_STDIN_CHUNK_LEN) {
        out.extend_from_slice(chunk);
        out.push(b'\n');
    }
    out.extend_from_slice(CLIP_STDIN_END.as_bytes());
    out.push(b'\n');
    out
}

/// 在宿主系统剪贴板上执行读写操作：
/// - Linux（X11 / Wayland）复用进程级 `arboard::Clipboard` 实例，避免每次写入后立即 `Drop`
///   导致 selection owner 断开、刚复制的文本或截图瞬间被清空；遇到非内容缺失错误时自动重建连接重试一次。
/// - Windows / macOS 按次创建并在 Windows `OpenClipboard` 瞬时占用（`ClipboardOccupied`）时做最多 3 次短退避重试。
pub(super) fn with_host_clipboard<T, F>(mut op: F) -> Result<T, arboard::Error>
where
    F: FnMut(&mut arboard::Clipboard) -> Result<T, arboard::Error>,
{
    #[cfg(target_os = "linux")]
    {
        static LINUX_CLIPBOARD: std::sync::LazyLock<std::sync::Mutex<Option<arboard::Clipboard>>> =
            std::sync::LazyLock::new(|| std::sync::Mutex::new(None));

        let mut guard = LINUX_CLIPBOARD
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let cb = match guard.as_mut() {
            Some(cb) => cb,
            None => guard.insert(arboard::Clipboard::new()?),
        };
        match op(cb) {
            Ok(v) => Ok(v),
            Err(e) => {
                if !matches!(
                    e,
                    arboard::Error::ContentNotAvailable | arboard::Error::ClipboardOccupied
                ) {
                    // 显示服务重启或连接异常时丢弃旧实例，并立即尝试重建一次
                    *guard = None;
                    if let Ok(mut fresh) = arboard::Clipboard::new() {
                        let retry = op(&mut fresh);
                        if retry.is_ok()
                            || matches!(retry, Err(arboard::Error::ContentNotAvailable))
                        {
                            *guard = Some(fresh);
                        }
                        return retry;
                    }
                }
                Err(e)
            }
        }
    }

    #[cfg(not(target_os = "linux"))]
    {
        let mut attempt = 0;
        loop {
            let res = arboard::Clipboard::new().and_then(|mut cb| op(&mut cb));
            match res {
                Ok(v) => return Ok(v),
                Err(arboard::Error::ClipboardOccupied) if attempt < 3 => {
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(40));
                }
                Err(e) => return Err(e),
            }
        }
    }
}

/// 执行一次 `ClipBridge set`，并发向 `stdin` 写入分块 Base64 载荷并排空 `stdout`/`stderr`。
async fn run_clip_set_once(
    adb: &Path,
    serial: &str,
    b64_payload: &str,
    use_shell_t: bool,
) -> Result<(Vec<u8>, Vec<u8>), String> {
    let mut cmd = Command::new(adb);
    let args: Vec<&str> = if use_shell_t {
        vec!["-s", serial, "shell", "-T", REMOTE_CMD_SET]
    } else {
        vec!["-s", serial, "shell", REMOTE_CMD_SET]
    };
    cmd.args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start clip bridge: {e}"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed to open clip bridge stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture clip bridge stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to capture clip bridge stderr".to_string())?;

    let payload_bytes = format_chunked_clip_stdin(b64_payload);
    let res = tokio::time::timeout(Duration::from_secs(10), async {
        let write_fut = async {
            let _ = stdin.write_all(&payload_bytes).await;
            let _ = stdin.shutdown().await;
            drop(stdin);
        };
        let (_, out_bytes, (err_bytes, _), wait_res) = tokio::join!(
            write_fut,
            read_stream_tail_capped(stdout, MAX_CLIP_CTRL_BYTES),
            read_stream_capped(stderr, MAX_CLIP_CTRL_BYTES),
            child.wait()
        );
        let _ = wait_res.map_err(|e| format!("Failed to wait clip bridge: {e}"))?;
        Ok::<_, String>((out_bytes, err_bytes))
    })
    .await;

    match res {
        Ok(inner) => inner,
        Err(_) => {
            let _ = child.kill().await;
            Err("Clipboard sync timed out (10s)".to_string())
        }
    }
}

/// 读取宿主机系统剪贴板文本（空串表示剪贴板为空或非文本）。
async fn read_host_clipboard_text() -> Result<String, String> {
    tokio::task::spawn_blocking(|| {
        let res = with_host_clipboard(|clipboard| clipboard.get_text());
        match res {
            Ok(t) => Ok(t),
            Err(arboard::Error::ContentNotAvailable) => Ok(String::new()),
            Err(e) => Err(format!("Failed to read PC clipboard: {e}")),
        }
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {e}"))?
}

/// 将指定文本写入宿主机系统剪贴板。
async fn write_host_clipboard_text(text: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        with_host_clipboard(|clipboard| clipboard.set_text(text.clone()))
            .map_err(|e| format!("Failed to copy text: {e}"))
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {e}"))?
}

/// 通过 `ClipBridge` 读取 Android 设备剪贴板中的 UTF-8 文本。
pub(super) async fn pull_android_clipboard_text(
    state: &AppState,
    serial: &str,
) -> Result<String, String> {
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let use_shell_t = super::is_shell_t_binary_safe_cached(state, &adb, serial).await;
    let get_args: Vec<&str> = if use_shell_t {
        vec!["-s", serial, "shell", "-T", REMOTE_CMD_GET]
    } else {
        vec!["-s", serial, "shell", REMOTE_CMD_GET]
    };

    ensure_clip_bridge_deployed(state, &adb, serial, false).await?;
    let (_, mut out_bytes, mut err_bytes, truncated) = run_adb_raw_timeout(
        &adb,
        &get_args,
        Duration::from_secs(10),
        MAX_CLIP_STDOUT_BYTES,
    )
    .await?;

    if truncated {
        return Err("Device clipboard text exceeds 900 KB limit".to_string());
    }

    let first_out = String::from_utf8_lossy(&out_bytes).to_string();
    let first_err = String::from_utf8_lossy(&err_bytes).to_string();
    if !first_out.contains(CLIP_B64_START) && is_missing_dex_error(&first_out, &first_err) {
        // 设备重启可能清空 `/data/local/tmp`，强制重推 DEX 后重试一次
        ensure_clip_bridge_deployed(state, &adb, serial, true).await?;
        let (_, retry_out, retry_err, retry_trunc) = run_adb_raw_timeout(
            &adb,
            &get_args,
            Duration::from_secs(10),
            MAX_CLIP_STDOUT_BYTES,
        )
        .await?;
        if retry_trunc {
            return Err("Device clipboard text exceeds 900 KB limit".to_string());
        }
        out_bytes = retry_out;
        err_bytes = retry_err;
    }

    let text = parse_clip_get_output(&out_bytes, &err_bytes)?;
    if text.is_empty() {
        return Ok(String::new());
    }
    check_clipboard_binder_limit(&text, "Device")?;
    Ok(text)
}

/// 读取设备剪贴板文本并直接写入电脑系统剪贴板，返回同步到的文本（空串表示设备剪贴板为空或非文本）。
#[tauri::command]
pub async fn adb_pull_device_clipboard(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<String, String> {
    use super::driver::DevicePlatformDriver;
    let (drv, id) = super::driver::PlatformDriver::resolve(&state, &serial)?;
    let text = match drv {
        super::driver::PlatformDriver::Android(d) => d.pull_clipboard_text(&state, &id).await?,
        super::driver::PlatformDriver::Ios(d) => d.pull_clipboard_text(&state, &id).await?,
    };
    if !text.is_empty() {
        write_host_clipboard_text(text.clone()).await?;
    }
    Ok(text)
}

/// 将指定 UTF-8 文本直接写入 Android 设备剪贴板（复用 `ClipBridge`，兼容中文/多行/Emoji）。
///
/// 供双向剪贴板同步与页面文本输入推送共同复用；返回规范化换行后的文本内容。
pub(super) async fn push_text_to_device_clipboard(
    state: &AppState,
    adb: &Path,
    serial: &str,
    raw_text: &str,
) -> Result<String, String> {
    if raw_text.is_empty() {
        return Ok(String::new());
    }
    // 粗略前置拦截超大文本，避免 replace("\r\n", "\n") 先分配数十 MB 副本
    if raw_text.len() > MAX_CLIPBOARD_RAW_UTF8_BYTES * 2 {
        return Err("Clipboard text exceeds 900 KB limit".to_string());
    }
    // 规范化 Windows CRLF 为 LF，避免粘贴到 Android 输入框出现多余 `\r`
    let text = raw_text.replace("\r\n", "\n");
    check_clipboard_binder_limit(&text, "PC")?;

    let use_shell_t = super::is_shell_t_binary_safe_cached(state, adb, serial).await;
    let b64 = BASE64.encode(text.as_bytes());
    ensure_clip_bridge_deployed(state, adb, serial, false).await?;
    let (mut out_bytes, mut err_bytes) = run_clip_set_once(adb, serial, &b64, use_shell_t).await?;

    let first_out = String::from_utf8_lossy(&out_bytes).to_string();
    let first_err = String::from_utf8_lossy(&err_bytes).to_string();
    if !first_out.contains(CLIP_SET_OK) && is_missing_dex_error(&first_out, &first_err) {
        ensure_clip_bridge_deployed(state, adb, serial, true).await?;
        let (retry_out, retry_err) = run_clip_set_once(adb, serial, &b64, use_shell_t).await?;
        out_bytes = retry_out;
        err_bytes = retry_err;
    }

    parse_clip_set_output(&out_bytes, &err_bytes)?;
    Ok(text)
}

/// 读取电脑系统剪贴板文本并写入设备剪贴板，返回同步的文本（空串表示电脑剪贴板为空或非文本）。
#[tauri::command]
pub async fn adb_push_device_clipboard(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<String, String> {
    use super::driver::DevicePlatformDriver;
    let (drv, id) = super::driver::PlatformDriver::resolve(&state, &serial)?;
    let text = read_host_clipboard_text().await?;
    match drv {
        super::driver::PlatformDriver::Android(d) => {
            d.push_clipboard_text(&state, &id, &text).await
        }
        super::driver::PlatformDriver::Ios(d) => d.push_clipboard_text(&state, &id, &text).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_clip_get_output_with_unicode_warnings_and_crlf() {
        let sample_text = "你好 Logcat Studio 🚀\nline 2";
        let b64 = BASE64.encode(sample_text.as_bytes());
        let stdout =
            format!("WARNING: linker noise\r\n{CLIP_B64_START}{b64}\r\n{CLIP_B64_END}\r\n");
        assert_eq!(
            parse_clip_get_output(stdout.as_bytes(), b"").unwrap(),
            sample_text
        );

        let empty = format!("{CLIP_B64_START}{CLIP_B64_END}\n");
        assert_eq!(parse_clip_get_output(empty.as_bytes(), b"").unwrap(), "");

        let denied = b"__CLIP_ERR__:SecurityException: READ_CLIPBOARD denied\n";
        let err = parse_clip_get_output(b"", denied).unwrap_err();
        assert_eq!(err, "ERR_CODE:CLIPBOARD_ACCESS_DENIED");
    }

    #[test]
    fn parses_clip_set_output_and_missing_dex_detection() {
        assert!(parse_clip_set_output(b"noise\r\n__CLIP_SET_OK__\r\n", b"").is_ok());

        let denied = b"__CLIP_ERR__:SecurityException: WRITE_CLIPBOARD denied\n";
        assert_eq!(
            parse_clip_set_output(b"", denied).unwrap_err(),
            "ERR_CODE:CLIPBOARD_ACCESS_DENIED"
        );
        assert!(parse_clip_set_output(b"unexpected output", b"").is_err());

        assert!(is_missing_dex_error(
            "",
            "java.lang.ClassNotFoundException: Didn't find class \"ClipBridge\""
        ));
        assert!(is_missing_dex_error(
            "",
            "Writable dex file is not allowed."
        ));
        assert!(!is_missing_dex_error("", "SecurityException: denied"));
    }

    #[test]
    fn formats_chunked_stdin_with_end_marker() {
        for raw in ["YWJj".to_string(), "A".repeat(5000)] {
            let formatted = String::from_utf8(format_chunked_clip_stdin(&raw)).unwrap();
            assert!(formatted.ends_with(&format!("{CLIP_STDIN_END}\n")));
            let body = formatted
                .strip_suffix(&format!("{CLIP_STDIN_END}\n"))
                .unwrap();
            assert!(body.lines().all(|l| l.len() <= CLIP_STDIN_CHUNK_LEN));
            let joined: String = body.chars().filter(|c| !c.is_whitespace()).collect();
            assert_eq!(joined, raw);
        }
    }

    #[test]
    fn enforces_binder_utf16_limit_and_friendly_error() {
        let ascii_500k = "a".repeat(500 * 1024);
        assert!(check_clipboard_binder_limit(&ascii_500k, "PC").is_err());
        let ascii_400k = "a".repeat(400 * 1024);
        assert!(check_clipboard_binder_limit(&ascii_400k, "PC").is_ok());
        assert_eq!(
            format_clip_bridge_error(
                "",
                "__CLIP_ERR__:TransactionTooLargeException: data parcel size"
            ),
            "ERR_CODE:CLIPBOARD_TOO_LARGE"
        );
    }

    #[tokio::test]
    async fn read_stream_tail_capped_keeps_end_marker_after_large_echo() {
        let mut payload = vec![b'A'; 100 * 1024];
        payload.extend_from_slice(format!("\n{CLIP_SET_OK}\n").as_bytes());
        let tail =
            read_stream_tail_capped(std::io::Cursor::new(payload), MAX_CLIP_CTRL_BYTES).await;
        assert_eq!(tail.len(), MAX_CLIP_CTRL_BYTES);
        assert!(parse_clip_set_output(&tail, b"").is_ok());
    }
}
