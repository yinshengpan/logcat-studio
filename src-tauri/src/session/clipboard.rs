//! 设备与电脑双向剪贴板同步模块。
//!
//! 通过内嵌的极简 DEX 桥接器（`clip-bridge.dex`）借助 `adb shell app_process` 以 shell 身份
//! 反射调用系统 `IClipboard`，无需在手机端安装任何辅助 APK，不抢占前台 Activity 焦点，
//! 兼容 Android 6~16 及中文/多行/Emoji 文本；并在 Android 14+ 上显式 `chmod 444` 满足只读 DEX 约束。

use super::*;
use crate::adb::{read_stream_capped, run_adb_raw_timeout};
use std::path::Path;
use tokio::io::AsyncWriteExt;

/// 内嵌的 `ClipBridge` DEX 字节码（由 `src-tauri/resources/clip-bridge/ClipBridge.java` 编译生成）。
const CLIP_BRIDGE_DEX: &[u8] = include_bytes!("../../resources/clip-bridge/clip-bridge.dex");
/// 设备端固定临时 DEX 路径。
const REMOTE_DEX_PATH: &str = "/data/local/tmp/logcat_studio_clip_v1.dex";
/// 单次双向同步允许的最大 UTF-8 剪贴板字节数（1 MiB）。
const MAX_CLIPBOARD_UTF8_BYTES: usize = 1024 * 1024;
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

/// 远端 `app_process` 调用命令（读取与写入）。
const REMOTE_CMD_GET: &str =
    "CLASSPATH=/data/local/tmp/logcat_studio_clip_v1.dex app_process / ClipBridge get";
const REMOTE_CMD_SET: &str =
    "CLASSPATH=/data/local/tmp/logcat_studio_clip_v1.dex app_process / ClipBridge set";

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
        state.clip_bridge_deployed.lock().await.remove(&key);
    } else if state.clip_bridge_deployed.lock().await.contains(&key) {
        return Ok(());
    }

    let seq = super::next_temp_seq();
    let tmp_dex = super::select_ascii_pull_temp_dir().join(format!(
        "logcat_studio_clip_{}_{}.dex",
        std::process::id(),
        seq
    ));
    let tmp_write = tmp_dex.clone();
    tokio::task::spawn_blocking(move || std::fs::write(&tmp_write, CLIP_BRIDGE_DEX))
        .await
        .map_err(|e| format!("Write temp clip bridge task failed: {e}"))?
        .map_err(|e| format!("Failed to write temp clip bridge: {e}"))?;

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

    let mut deployed = state.clip_bridge_deployed.lock().await;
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
    let extracted = err
        .lines()
        .chain(out.lines())
        .find_map(|line| {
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
    if lower.contains("securityexception")
        || lower.contains("read_clipboard")
        || lower.contains("write_clipboard")
        || lower.contains("permission denial")
    {
        return "设备拒绝访问剪贴板（小米/OPPO 等机型请在开发者选项开启「USB 调试（安全设置）」后重试）".to_string();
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

/// 包装宿主系统剪贴板读写，针对 Windows `OpenClipboard` 瞬时占用（`ClipboardOccupied`）做最多 3 次短退避重试。
fn with_host_clipboard_retry<T, F>(mut op: F) -> Result<T, arboard::Error>
where
    F: FnMut() -> Result<T, arboard::Error>,
{
    for attempt in 0..4 {
        match op() {
            Ok(v) => return Ok(v),
            Err(arboard::Error::ClipboardOccupied) if attempt < 3 => {
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(e) => return Err(e),
        }
    }
    unreachable!()
}

/// 执行一次 `ClipBridge set`，并发向 `stdin` 写入分块 Base64 载荷并排空 `stdout`/`stderr`。
async fn run_clip_set_once(
    adb: &Path,
    serial: &str,
    b64_payload: &str,
) -> Result<(Vec<u8>, Vec<u8>), String> {
    let mut cmd = Command::new(adb);
    cmd.args(["-s", serial, "shell", "-T", REMOTE_CMD_SET])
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
        let (_, (out_bytes, _), (err_bytes, _), wait_res) = tokio::join!(
            write_fut,
            read_stream_capped(stdout, MAX_CLIP_CTRL_BYTES),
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

/// 读取 Android 设备剪贴板文本并直接写入电脑系统剪贴板，返回同步到的文本（空串表示设备剪贴板为空或非文本）。
#[tauri::command]
pub async fn adb_pull_device_clipboard(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<String, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    ensure_clip_bridge_deployed(&state, &adb, &serial, false).await?;
    let (_, mut out_bytes, mut err_bytes, truncated) = run_adb_raw_timeout(
        &adb,
        &["-s", &serial, "shell", "-T", REMOTE_CMD_GET],
        Duration::from_secs(10),
        MAX_CLIP_STDOUT_BYTES,
    )
    .await?;

    if truncated {
        return Err("Device clipboard text exceeds 1 MB limit".to_string());
    }

    let first_out = String::from_utf8_lossy(&out_bytes).to_string();
    let first_err = String::from_utf8_lossy(&err_bytes).to_string();
    if !first_out.contains(CLIP_B64_START) && is_missing_dex_error(&first_out, &first_err) {
        // 设备重启可能清空 `/data/local/tmp`，强制重推 DEX 后重试一次
        ensure_clip_bridge_deployed(&state, &adb, &serial, true).await?;
        let (_, retry_out, retry_err, retry_trunc) = run_adb_raw_timeout(
            &adb,
            &["-s", &serial, "shell", "-T", REMOTE_CMD_GET],
            Duration::from_secs(10),
            MAX_CLIP_STDOUT_BYTES,
        )
        .await?;
        if retry_trunc {
            return Err("Device clipboard text exceeds 1 MB limit".to_string());
        }
        out_bytes = retry_out;
        err_bytes = retry_err;
    }

    let text = parse_clip_get_output(&out_bytes, &err_bytes)?;
    if text.is_empty() {
        return Ok(String::new());
    }
    if text.len() > MAX_CLIPBOARD_UTF8_BYTES {
        return Err("Device clipboard text exceeds 1 MB limit".to_string());
    }

    let text_for_host = text.clone();
    tokio::task::spawn_blocking(move || {
        with_host_clipboard_retry(|| {
            let mut clipboard = arboard::Clipboard::new()?;
            clipboard.set_text(text_for_host.clone())
        })
        .map_err(|e| format!("Failed to copy text: {e}"))
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {e}"))??;

    Ok(text)
}

/// 读取电脑系统剪贴板文本并写入 Android 设备剪贴板，返回同步的文本（空串表示电脑剪贴板为空或非文本）。
#[tauri::command]
pub async fn adb_push_device_clipboard(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<String, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let text = tokio::task::spawn_blocking(|| {
        let res = with_host_clipboard_retry(|| {
            let mut clipboard = arboard::Clipboard::new()?;
            clipboard.get_text()
        });
        match res {
            Ok(t) => Ok(t),
            Err(arboard::Error::ContentNotAvailable) => Ok(String::new()),
            Err(e) => Err(format!("Failed to read PC clipboard: {e}")),
        }
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {e}"))??;

    if text.is_empty() {
        return Ok(String::new());
    }
    // 规范化 Windows CRLF 为 LF，避免粘贴到 Android 输入框出现多余 `\r`
    let text = text.replace("\r\n", "\n");
    if text.len() > MAX_CLIPBOARD_UTF8_BYTES {
        return Err("PC clipboard text exceeds 1 MB limit".to_string());
    }

    let b64 = BASE64.encode(text.as_bytes());
    ensure_clip_bridge_deployed(&state, &adb, &serial, false).await?;
    let (mut out_bytes, mut err_bytes) = run_clip_set_once(&adb, &serial, &b64).await?;

    let first_out = String::from_utf8_lossy(&out_bytes).to_string();
    let first_err = String::from_utf8_lossy(&err_bytes).to_string();
    if !first_out.contains(CLIP_SET_OK) && is_missing_dex_error(&first_out, &first_err) {
        ensure_clip_bridge_deployed(&state, &adb, &serial, true).await?;
        let (retry_out, retry_err) = run_clip_set_once(&adb, &serial, &b64).await?;
        out_bytes = retry_out;
        err_bytes = retry_err;
    }

    parse_clip_set_output(&out_bytes, &err_bytes)?;
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_clip_get_output_with_unicode_warnings_and_crlf() {
        let sample_text = "你好 Logcat Studio 🚀\nline 2";
        let b64 = BASE64.encode(sample_text.as_bytes());
        let stdout = format!(
            "WARNING: linker noise\r\n{CLIP_B64_START}{b64}\r\n{CLIP_B64_END}\r\n"
        );
        assert_eq!(
            parse_clip_get_output(stdout.as_bytes(), b"").unwrap(),
            sample_text
        );

        let empty = format!("{CLIP_B64_START}{CLIP_B64_END}\n");
        assert_eq!(parse_clip_get_output(empty.as_bytes(), b"").unwrap(), "");

        let denied = b"__CLIP_ERR__:SecurityException: READ_CLIPBOARD denied\n";
        let err = parse_clip_get_output(b"", denied).unwrap_err();
        assert!(err.contains("USB 调试（安全设置）"));
    }

    #[test]
    fn parses_clip_set_output_and_missing_dex_detection() {
        assert!(parse_clip_set_output(b"noise\r\n__CLIP_SET_OK__\r\n", b"").is_ok());

        let denied = b"__CLIP_ERR__:SecurityException: WRITE_CLIPBOARD denied\n";
        assert!(
            parse_clip_set_output(b"", denied)
                .unwrap_err()
                .contains("USB 调试（安全设置）")
        );
        assert!(parse_clip_set_output(b"unexpected output", b"").is_err());

        assert!(is_missing_dex_error(
            "",
            "java.lang.ClassNotFoundException: Didn't find class \"ClipBridge\""
        ));
        assert!(is_missing_dex_error("", "Writable dex file is not allowed."));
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
}
