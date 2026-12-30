//! 设备媒体采集与剪贴板辅助模块。
//!
//! 提供基于 ADB 的设备截屏、录屏启停以及 PNG Data URL 的保存和剪贴板写入功能。

use super::*;
use crate::adb::run_adb_raw_timeout;

/// 通过 `adb exec-out screencap -p` 截取 Android 设备当前屏幕，并返回 PNG Base64 Data URL。
///
/// 注意：使用 `exec-out` 而非 `shell` 可避免伪终端对换行符做 `\n` -> `\r\n` 转换而破坏 PNG 二进制头。
pub(super) async fn take_android_screenshot(
    state: &AppState,
    serial: &str,
) -> Result<String, String> {
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    // 折叠屏/多屏/scrcpy 虚拟屏下 `screencap -p` 会向 stderr 输出 Warning：
    // 优先走 shell_v2 (`shell -T`) 分离 stderr，旧设备兜底在头部 8 KiB 内检索 PNG 魔数
    let bytes = if is_shell_t_binary_safe_cached(state, &adb, serial).await {
        let (status, out, err, _) = run_adb_raw_timeout(
            &adb,
            &["-s", serial, "shell", "-T", "screencap -p"],
            Duration::from_secs(15),
            64 * 1024 * 1024,
        )
        .await?;
        if !status.success() && !out.starts_with(PNG_MAGIC) {
            let detail = String::from_utf8_lossy(&err).trim().to_string();
            return Err(if detail.is_empty() {
                "Screenshot capture failed (device returned non-PNG output, screen may be locked or protected)".to_string()
            } else {
                format!("Screenshot capture failed: {detail}")
            });
        }
        out
    } else {
        run_adb_bytes(&adb, &["-s", serial, "exec-out", "screencap", "-p"]).await?
    };
    let png_slice = if bytes.starts_with(PNG_MAGIC) {
        Some(bytes.as_slice())
    } else {
        let scan_end = bytes.len().min(8192);
        bytes[..scan_end]
            .windows(PNG_MAGIC.len())
            .position(|w| w == PNG_MAGIC)
            .map(|idx| &bytes[idx..])
    };
    let Some(png_bytes) = png_slice else {
        return Err("Screenshot capture failed (device returned non-PNG output, screen may be locked or protected)".to_string());
    };
    Ok(format!(
        "data:image/png;base64,{}",
        BASE64.encode(png_bytes)
    ))
}

/// 截取在线 Android 或 iOS 设备当前屏幕，并返回 PNG Base64 Data URL（经多态设备驱动统一校验权限）。
#[tauri::command]
pub async fn take_device_screenshot(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<String, String> {
    use super::driver::DevicePlatformDriver;
    let (drv, id) = super::driver::PlatformDriver::resolve(&state, &serial)?;
    drv.take_screenshot(&state, &id).await
}

const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const MAX_PNG_BYTES: usize = 50 * 1024 * 1024;
const MAX_PNG_DIMENSION: u32 = 16_384;
const MAX_PNG_PIXELS: u64 = 64_000_000;

/// 解码 Base64 PNG 字符串并校验体积与 PNG 文件头魔数。
fn decode_and_validate_png(data_url: &str) -> Result<Vec<u8>, String> {
    let b64 = data_url
        .strip_prefix("data:image/png;base64,")
        .unwrap_or(data_url);
    // Base64 编码后体积约 4/3 倍，先做快速上界检查避免无效大内存分配
    if b64.len() > MAX_PNG_BYTES.saturating_mul(2) {
        return Err("PNG payload is too large (> 50 MB)".to_string());
    }
    let bytes = BASE64
        .decode(b64)
        .map_err(|e| format!("Invalid PNG data: {e}"))?;
    if bytes.len() > MAX_PNG_BYTES {
        return Err("PNG payload is too large (> 50 MB)".to_string());
    }
    if bytes.len() < PNG_MAGIC.len() || &bytes[..8] != PNG_MAGIC {
        return Err("Invalid PNG file header".to_string());
    }
    Ok(bytes)
}

/// 将前端传入的 Base64 PNG（支持带或不带 `data:image/png;base64,` 前缀）写入指定 `.png` 文件路径。
#[tauri::command]
pub async fn save_base64_png(data_url: String, file_path: String) -> Result<(), String> {
    let trimmed = file_path.trim().to_string();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err("Invalid PNG save path".to_string());
    }
    let target = PathBuf::from(&trimmed);
    let is_png = target
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("png"));
    if !is_png {
        return Err("Only .png files are allowed".to_string());
    }
    tokio::task::spawn_blocking(move || {
        let bytes = decode_and_validate_png(&data_url)?;
        std::fs::write(&target, bytes).map_err(|e| format!("Failed to save PNG: {e}"))
    })
    .await
    .map_err(|e| format!("Save PNG task failed: {e}"))?
}

/// 将纯文本写入系统剪贴板（基于 `arboard`，Linux 复用长生命周期连接，Windows 支持 `ClipboardOccupied` 短退避重试）。
#[tauri::command]
pub async fn copy_text_to_clipboard(text: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        super::with_host_clipboard(|clipboard| clipboard.set_text(text.clone()))
            .map_err(|e| format!("Failed to copy text: {e}"))
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {e}"))?
}

/// 将 Base64 PNG 图像解码为 RGBA 像素并写入系统剪贴板（预先校验尺寸以防 PNG 解压炸弹，并复用 Windows 重试）。
#[tauri::command]
pub async fn copy_base64_png_to_clipboard(data_url: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let bytes = decode_and_validate_png(&data_url)?;
        let (w, h) = image::ImageReader::new(std::io::Cursor::new(&bytes))
            .with_guessed_format()
            .map_err(|e| format!("Failed to read PNG header: {e}"))?
            .into_dimensions()
            .map_err(|e| format!("Invalid PNG dimensions: {e}"))?;
        if w == 0
            || h == 0
            || w > MAX_PNG_DIMENSION
            || h > MAX_PNG_DIMENSION
            || (w as u64) * (h as u64) > MAX_PNG_PIXELS
        {
            return Err("PNG dimensions exceed safe clipboard limits".to_string());
        }
        let img = image::load_from_memory(&bytes)
            .map_err(|e| format!("Failed to decode PNG: {e}"))?
            .to_rgba8();
        let raw_bytes = img.into_raw();
        super::with_host_clipboard(|clipboard| {
            clipboard.set_image(arboard::ImageData {
                width: w as usize,
                height: h as usize,
                bytes: std::borrow::Cow::Borrowed(&raw_bytes),
            })
        })
        .map_err(|e| format!("Failed to copy image: {e}"))
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {e}"))?
}

/// 远端 `screenrecord` PID 回传前缀与诊断输出缓冲上限。
const REC_PID_PREFIX: &str = "__REC_PID__:";
const MAX_REC_OUTPUT_BYTES: usize = 8 * 1024;
/// 录屏启动健康检查窗口与轮询间隔（覆盖 MediaCodec 初始化典型耗时 200~350ms）。
const REC_STARTUP_CHECK_MS: u64 = 350;
const REC_STARTUP_POLL_MS: u64 = 25;
/// 录屏停止封尾等待窗口（先 4s，未退再补发 SIGINT 等 4s，累计 8s）。
const REC_FINALIZE_WAIT_STAGE: Duration = Duration::from_secs(4);
/// MP4 顶层/子级 box 遍历步数上限，防止畸形文件导致死循环。
const MAX_MP4_BOX_STEPS: usize = 2048;

/// 解析 `echo __REC_PID__:$$` 输出行中的精确远端进程 PID。
fn parse_rec_pid_line(line: &str) -> Option<u32> {
    let rest = line.trim().strip_prefix(REC_PID_PREFIX)?;
    let pid = rest.trim().parse::<u32>().ok()?;
    (pid > 0).then_some(pid)
}

/// 将 `screenrecord` 输出行有界追加到内存诊断缓冲（仅保留末尾 `MAX_REC_OUTPUT_BYTES` 字节）。
fn append_output_tail(buf: &Arc<std::sync::Mutex<String>>, text: &str) {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }
    if let Ok(mut g) = buf.lock() {
        if !g.is_empty() {
            g.push('\n');
        }
        g.push_str(trimmed);
        if g.len() > MAX_REC_OUTPUT_BYTES {
            let mut cut = g.len() - MAX_REC_OUTPUT_BYTES;
            while !g.is_char_boundary(cut) {
                cut += 1;
            }
            g.drain(..cut);
        }
    }
}

/// 读取当前捕获到的诊断输出文本（去除首尾空白）。
fn read_output_tail(buf: &Arc<std::sync::Mutex<String>>) -> String {
    buf.lock().map(|g| g.trim().to_string()).unwrap_or_default()
}

/// 异步排空录屏子进程的 `stdout`/`stderr` 管道：提取首个 `__REC_PID__:` 写入 `pid_slot`，其余诊断行写入 `tail`。
fn spawn_record_output_drain<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    reader: R,
    pid_slot: Option<Arc<std::sync::atomic::AtomicU32>>,
    tail: Arc<std::sync::Mutex<String>>,
) {
    tauri::async_runtime::spawn(async move {
        let mut br = BufReader::new(reader);
        let mut line_buf: Vec<u8> = Vec::with_capacity(256);
        let mut pid_captured = false;
        loop {
            line_buf.clear();
            let mut eof = false;
            loop {
                let Ok(available) = br.fill_buf().await else {
                    eof = true;
                    break;
                };
                if available.is_empty() {
                    eof = true;
                    break;
                }
                let (done, used) = match available.iter().position(|&b| b == b'\n') {
                    Some(pos) => (true, pos + 1),
                    None => (false, available.len()),
                };
                let remain = 1024usize.saturating_sub(line_buf.len());
                if remain > 0 {
                    let take = used.min(remain);
                    line_buf.extend_from_slice(&available[..take]);
                }
                br.consume(used);
                if done {
                    break;
                }
            }
            if !line_buf.is_empty() {
                let decoded = String::from_utf8_lossy(&line_buf);
                if !pid_captured
                    && let Some(slot) = pid_slot.as_ref()
                    && let Some(pid) = parse_rec_pid_line(&decoded)
                {
                    slot.store(pid, std::sync::atomic::Ordering::Release);
                    pid_captured = true;
                } else {
                    append_output_tail(&tail, &decoded);
                }
            }
            if eof {
                break;
            }
        }
    });
}

/// 构造设备端 `screenrecord` 启动命令：先回传精确 shell PID 再 `exec` 原地替换，确保信号精准送达；
/// 自动将分辨率向下对齐为偶数（AVC 编码器要求），Android 14+ 支持 `--time-limit 0` 解除 180s 上限。
fn build_screenrecord_remote_cmd(
    remote_path: &str,
    size: Option<&str>,
    bit_rate: Option<u32>,
    unlimited_time: bool,
) -> String {
    let mut parts = vec![format!("echo {REC_PID_PREFIX}$$ && exec screenrecord")];
    if let Some(sz) = size.map(str::trim).filter(|s| !s.is_empty())
        && let Some((w_s, h_s)) = sz.split_once(['x', 'X'])
        && let (Ok(w), Ok(h)) = (w_s.parse::<u32>(), h_s.parse::<u32>())
        && (128..=8192).contains(&w)
        && (128..=8192).contains(&h)
    {
        let ew = (w & !1).max(128);
        let eh = (h & !1).max(128);
        parts.push(format!("--size {ew}x{eh}"));
    }
    if let Some(br) = bit_rate.filter(|b| (100_000..=50_000_000).contains(b)) {
        parts.push(format!("--bit-rate {br}"));
    }
    if unlimited_time {
        parts.push("--time-limit 0".to_string());
    }
    parts.push(remote_path.to_string());
    parts.join(" ")
}

/// 根据设备 `wm size` 推导不超过 1920 长边的偶数降采样分辨率（供 QHD+/折叠屏编码器失败重试）。
fn compute_fallback_record_size(wm_size_out: &str) -> String {
    let parsed = wm_size_out.lines().rev().find_map(|line| {
        let (_, dims) = line.split_once(':')?;
        let (ws, hs) = dims.trim().split_once(['x', 'X'])?;
        let w = ws.trim().parse::<u32>().ok()?;
        let h = hs.trim().parse::<u32>().ok()?;
        (w >= 128 && h >= 128).then_some((w, h))
    });
    let Some((w, h)) = parsed else {
        return "1080x1920".to_string();
    };
    let long = w.max(h);
    if long <= 1920 {
        return format!("{}x{}", (w & !1).max(128), (h & !1).max(128));
    }
    let scale = 1920.0 / long as f64;
    let rw = ((w as f64 * scale).round() as u32 & !1).max(128);
    let rh = ((h as f64 * scale).round() as u32 & !1).max(128);
    format!("{rw}x{rh}")
}

/// 判断录屏启动失败日志是否属于硬件编码器/分辨率不兼容问题（可自动降分辨率重试）。
fn is_likely_encoder_size_error(tail: &str) -> bool {
    let lower = tail.to_ascii_lowercase();
    lower.contains("configure failed")
        || lower.contains("codec")
        || lower.contains("invalid size")
        || lower.contains("unsupported")
        || lower.contains("unable to get output buffers")
        || lower.contains("failed to initialize")
}

/// 构造向设备端 `screenrecord` 发送 `SIGINT`（信号 2）的命令：优先精确 `kill -2 <pid>`，缺失时回退按进程名匹配。
fn build_sigint_shell_cmd(remote_pid: u32) -> String {
    if remote_pid > 0 {
        format!(
            "kill -2 {remote_pid} 2>/dev/null || pkill -2 screenrecord 2>/dev/null || pkill -INT screenrecord 2>/dev/null || killall -2 screenrecord 2>/dev/null || true"
        )
    } else {
        "pkill -2 screenrecord 2>/dev/null || pkill -INT screenrecord 2>/dev/null || killall -2 screenrecord 2>/dev/null || true".to_string()
    }
}

/// 判断 `/data/local/tmp/` 启动失败是否可能是路径权限/不可写所致（明确的参数或编解码错误不回退 `/sdcard/`）。
fn is_likely_tmp_path_error(err_tail: &str) -> bool {
    let lower = err_tail.to_ascii_lowercase();
    if lower.contains("invalid")
        || lower.contains("must be even")
        || lower.contains("out of range")
        || lower.contains("bitrate")
        || lower.contains("bit-rate")
        || lower.contains("resolution")
        || lower.contains("codec")
        || lower.contains("configure failed")
    {
        return false;
    }
    lower.is_empty()
        || lower.contains("permission denied")
        || lower.contains("read-only")
        || lower.contains("unable to open")
        || lower.contains("cannot create")
        || lower.contains("failed to open")
        || lower.contains("no such file")
}

/// MP4 容器完整性与时长检查结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Mp4Integrity {
    Empty,
    MissingMoov,
    ZeroDuration,
    Valid { duration_ms: u64 },
}

/// 读取 MP4 box 头部：返回 `(box_type, header_size, payload_size)`。
fn read_mp4_box_header<R: std::io::Read + std::io::Seek>(
    reader: &mut R,
    container_end: u64,
) -> std::io::Result<Option<([u8; 4], u64, u64)>> {
    use std::io::SeekFrom;
    let pos = reader.stream_position()?;
    if pos + 8 > container_end {
        return Ok(None);
    }
    let mut hdr = [0u8; 8];
    reader.read_exact(&mut hdr)?;
    let size32 = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
    let box_type = [hdr[4], hdr[5], hdr[6], hdr[7]];
    let (header_size, total_size) = if size32 == 0 {
        (8, container_end - pos)
    } else if size32 == 1 {
        if pos + 16 > container_end {
            return Ok(None);
        }
        let mut ext = [0u8; 8];
        reader.read_exact(&mut ext)?;
        let size64 = u64::from_be_bytes(ext);
        if size64 < 16 {
            return Ok(None);
        }
        (16, size64)
    } else if size32 < 8 {
        return Ok(None);
    } else {
        (8, size32)
    };
    if pos.saturating_add(total_size) > container_end {
        return Ok(None);
    }
    reader.seek(SeekFrom::Start(pos + header_size))?;
    Ok(Some((box_type, header_size, total_size - header_size)))
}

/// 解析 `mvhd` FullBox payload 并返回毫秒时长；`timescale == 0` 或 `duration == 0` 返回 `Some(0)`。
fn parse_mvhd_duration_ms(payload: &[u8]) -> Option<u64> {
    let version = *payload.first()?;
    if version == 0 {
        if payload.len() < 20 {
            return None;
        }
        let timescale =
            u32::from_be_bytes([payload[12], payload[13], payload[14], payload[15]]) as u64;
        let duration =
            u32::from_be_bytes([payload[16], payload[17], payload[18], payload[19]]) as u64;
        if timescale == 0 || duration == 0 {
            return Some(0);
        }
        Some(
            (duration.saturating_mul(1000))
                .saturating_div(timescale)
                .max(1),
        )
    } else if version == 1 {
        if payload.len() < 32 {
            return None;
        }
        let timescale =
            u32::from_be_bytes([payload[20], payload[21], payload[22], payload[23]]) as u64;
        let duration = u64::from_be_bytes([
            payload[24],
            payload[25],
            payload[26],
            payload[27],
            payload[28],
            payload[29],
            payload[30],
            payload[31],
        ]);
        if timescale == 0 || duration == 0 {
            return Some(0);
        }
        Some(
            ((duration as u128).saturating_mul(1000) / (timescale as u128))
                .min(u64::MAX as u128)
                .max(1) as u64,
        )
    } else {
        None
    }
}

/// 纯 Rust 检查本地 MP4 文件完整性与时长（基于 `Seek` 跳过 `mdat`，不把大视频读入内存）。
pub(crate) fn inspect_mp4_integrity(path: &std::path::Path) -> Result<Mp4Integrity, String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file =
        std::fs::File::open(path).map_err(|e| format!("Failed to open recorded MP4: {e}"))?;
    let file_len = file
        .metadata()
        .map_err(|e| format!("Failed to stat recorded MP4: {e}"))?
        .len();
    if file_len == 0 {
        return Ok(Mp4Integrity::Empty);
    }

    let mut has_moov = false;
    let mut has_moof = false;
    let mut duration_ms: Option<u64> = None;
    let mut pos = 0u64;
    let mut steps = 0usize;

    while pos < file_len && steps < MAX_MP4_BOX_STEPS {
        steps += 1;
        file.seek(SeekFrom::Start(pos))
            .map_err(|e| format!("Failed to seek MP4: {e}"))?;
        let Some((box_type, header_size, payload_size)) = read_mp4_box_header(&mut file, file_len)
            .map_err(|e| format!("Failed to read MP4 header: {e}"))?
        else {
            break;
        };
        let payload_start = pos + header_size;
        let box_end = payload_start + payload_size;
        if &box_type == b"moof" {
            has_moof = true;
        } else if &box_type == b"moov" {
            has_moov = true;
            let mut inner_pos = payload_start;
            let mut inner_steps = 0usize;
            while inner_pos < box_end && inner_steps < MAX_MP4_BOX_STEPS {
                inner_steps += 1;
                file.seek(SeekFrom::Start(inner_pos))
                    .map_err(|e| format!("Failed to seek MP4 moov: {e}"))?;
                let Some((inner_type, inner_hdr, inner_payload_size)) =
                    read_mp4_box_header(&mut file, box_end)
                        .map_err(|e| format!("Failed to read MP4 moov box: {e}"))?
                else {
                    break;
                };
                if &inner_type == b"mvhd" {
                    let read_len = inner_payload_size.min(128) as usize;
                    let mut mvhd_buf = vec![0u8; read_len];
                    file.read_exact(&mut mvhd_buf)
                        .map_err(|e| format!("Failed to read MP4 mvhd: {e}"))?;
                    duration_ms = parse_mvhd_duration_ms(&mvhd_buf);
                    break;
                }
                inner_pos = inner_pos + inner_hdr + inner_payload_size;
            }
        }
        pos = box_end;
    }

    if has_moof {
        return Ok(Mp4Integrity::Valid {
            duration_ms: duration_ms.unwrap_or(0),
        });
    }
    if !has_moov {
        return Ok(Mp4Integrity::MissingMoov);
    }
    match duration_ms {
        Some(0) => Ok(Mp4Integrity::ZeroDuration),
        Some(ms) => Ok(Mp4Integrity::Valid { duration_ms: ms }),
        None => Ok(Mp4Integrity::Valid { duration_ms: 0 }),
    }
}

/// 将 MP4 校验失败结果结合诊断输出格式化为结构化错误码，交由前端按当前界面语言翻译展示。
pub(crate) fn format_invalid_recording_error(
    integrity: &Mp4Integrity,
    output_tail: &str,
    exited_early: bool,
    timed_out_finalize: bool,
) -> String {
    let code = match integrity {
        Mp4Integrity::Empty => "ERR_CODE:SCREEN_RECORD_EMPTY",
        Mp4Integrity::MissingMoov => {
            if timed_out_finalize {
                "ERR_CODE:SCREEN_RECORD_FINALIZE_TIMEOUT"
            } else if exited_early {
                "ERR_CODE:SCREEN_RECORD_INTERRUPTED"
            } else {
                "ERR_CODE:SCREEN_RECORD_MISSING_MOOV"
            }
        }
        Mp4Integrity::ZeroDuration => "ERR_CODE:SCREEN_RECORD_ZERO_DURATION",
        Mp4Integrity::Valid { .. } => "ERR_CODE:SCREEN_RECORD_ABNORMAL",
    };
    if !output_tail.is_empty() {
        let short: String = output_tail.chars().take(240).collect();
        format!("{code}|{short}")
    } else {
        code.to_string()
    }
}

/// 向设备端 `screenrecord` 发送精确中断信号（`SIGINT`）以保证 MP4 `moov atom` 正常封尾。
async fn send_screenrecord_sigint(adb: &std::path::Path, serial: &str, remote_pid: u32) {
    let cmd = build_sigint_shell_cmd(remote_pid);
    let _ =
        run_adb_capture_timeout(adb, &["-s", serial, "shell", &cmd], Duration::from_secs(4)).await;
}

/// 终止设备端 `screenrecord` 子进程并还原录屏前临时修改的 `show_touches` 系统设置。
/// 该操作具备幂等性：重复调用时 `child` 与 `restore_show_touches` 已为 `None`，直接跳过。
async fn finalize_device_recording(
    adb: &std::path::Path,
    serial: &str,
    session: &mut ScreenRecordSession,
) {
    if let Some(mut child) = session.child.take() {
        if matches!(child.try_wait(), Ok(Some(_))) {
            session.exited_early = true;
        } else {
            let remote_pid = session
                .remote_pid
                .load(std::sync::atomic::Ordering::Acquire);
            send_screenrecord_sigint(adb, serial, remote_pid).await;
            match tokio::time::timeout(REC_FINALIZE_WAIT_STAGE, child.wait()).await {
                Ok(_) => {
                    let settle_ms = if session.remote_path.starts_with("/data/local/tmp/") {
                        100
                    } else {
                        300
                    };
                    tokio::time::sleep(Duration::from_millis(settle_ms)).await;
                }
                Err(_) => {
                    // 部分高分辨率/高负载 ROM 封尾较慢，补发一次 SIGINT 再等待 4s（累计 8s）
                    send_screenrecord_sigint(adb, serial, remote_pid).await;
                    match tokio::time::timeout(REC_FINALIZE_WAIT_STAGE, child.wait()).await {
                        Ok(_) => {
                            tokio::time::sleep(Duration::from_millis(200)).await;
                        }
                        Err(_) => {
                            session.timed_out_finalize = true;
                            let _ = child.kill().await;
                        }
                    }
                }
            }
        }
    }
    if let Some(orig) = session.restore_show_touches.take() {
        let _ = run_adb_capture(
            adb,
            &[
                "-s",
                serial,
                "shell",
                "settings",
                "put",
                "system",
                "show_touches",
                &orig,
            ],
        )
        .await;
    }
}

#[cfg(test)]
const ADB_SYNC_TIMEOUT: Duration = Duration::from_millis(400);
const ADB_EXIT_CLEANUP_TIMEOUT: Duration = Duration::from_millis(750);
const ADB_SYNC_POLL_INTERVAL: Duration = Duration::from_millis(25);

/// 同步执行无输出的 ADB 命令（带可配置超时，仅用于应用退出清理阶段），超时后强制终止子进程。
fn run_adb_sync_timeout(adb: &std::path::Path, args: &[&str], timeout: Duration) -> bool {
    let mut cmd = std::process::Command::new(adb);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                let now = std::time::Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                let remaining = deadline.saturating_duration_since(now);
                std::thread::sleep(remaining.min(ADB_SYNC_POLL_INTERVAL));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// 同步执行无输出的 ADB 命令（使用默认 400ms 超时）。
#[cfg(test)]
fn run_adb_sync(adb: &std::path::Path, args: &[&str]) -> bool {
    run_adb_sync_timeout(adb, args, ADB_SYNC_TIMEOUT)
}

fn is_ascii_path(path: &std::path::Path) -> bool {
    path.to_str().is_some_and(str::is_ascii)
}

fn is_writable_dir(dir: &std::path::Path) -> bool {
    static PROBE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    if !dir.is_dir() {
        return false;
    }
    let seq = PROBE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let probe = dir.join(format!(
        ".logcat_studio_probe_{}_{}",
        std::process::id(),
        seq
    ));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(file) => {
            drop(file);
            // 仅创建成功但无法删除的目录不视为可用，避免残留探针文件
            std::fs::remove_file(&probe).is_ok()
        }
        Err(_) => false,
    }
}

fn select_ascii_pull_temp_dir_from(default_temp: PathBuf, candidates: &[PathBuf]) -> PathBuf {
    if is_ascii_path(&default_temp) {
        return default_temp;
    }
    for candidate in candidates {
        if is_ascii_path(candidate) && is_writable_dir(candidate) {
            return candidate.clone();
        }
    }
    default_temp
}

/// 进程级缓存的 ASCII `adb pull` 临时目录（首次按需探测，退出清理阶段仅读缓存不触发新探测）。
static ASCII_PULL_TEMP_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// 选择用于 `adb pull` 兜底的纯 ASCII 临时目录。
///
/// 优先使用系统默认临时目录；当默认目录包含非 ASCII 字符（例如 Windows 中文用户名路径）时，
/// 依次探测纯 ASCII 且可写的候选目录并进程内缓存首次探测结果，避免异步路径重复做同步盘 IO。
pub(super) fn select_ascii_pull_temp_dir() -> PathBuf {
    ASCII_PULL_TEMP_DIR
        .get_or_init(|| {
            let default_temp = std::env::temp_dir();
            #[cfg(target_os = "windows")]
            let candidates = {
                let mut list = vec![PathBuf::from(r"C:\Windows\Temp")];
                if let Some(public) = std::env::var_os("PUBLIC") {
                    let public_dir = PathBuf::from(public);
                    // Windows 10/11 标准用户通常仅对 `%PUBLIC%\Documents` 可写，`%PUBLIC%` 根目录可能为只读
                    list.push(public_dir.join("Documents"));
                    list.push(public_dir);
                }
                list.push(PathBuf::from(r"C:\Temp"));
                list
            };
            #[cfg(not(target_os = "windows"))]
            let candidates = [PathBuf::from("/tmp")];
            select_ascii_pull_temp_dir_from(default_temp, &candidates)
        })
        .clone()
}

/// 仅返回进程内已初始化过的 ASCII 临时根目录（供 `RunEvent::Exit` 主线程清理调用，严禁在退出时触发首次磁盘写探测）。
pub(super) fn cached_ascii_pull_temp_dir_if_initialized() -> Option<PathBuf> {
    ASCII_PULL_TEMP_DIR.get().cloned()
}

/// 异步版 `select_ascii_pull_temp_dir`：将首次磁盘探测移入阻塞线程池，避免占用 Tokio async worker。
pub(super) async fn select_ascii_pull_temp_dir_async() -> PathBuf {
    tokio::task::spawn_blocking(select_ascii_pull_temp_dir)
        .await
        .unwrap_or_else(|_| std::env::temp_dir())
}

/// 在应用退出时异步清理所有活跃录屏会话：发送 SIGINT、杀子进程、还原 `show_touches` 并删除临时 MP4。
pub async fn cleanup_screen_records_async(state: &AppState) {
    let sessions: Vec<(String, Arc<Mutex<ScreenRecordSession>>)> = {
        let mut recs = state.device_tools.screen_records.lock().await;
        recs.drain().collect()
    };
    if sessions.is_empty() {
        return;
    }
    let adb = state
        .adb
        .resolved_adb_cache
        .read()
        .await
        .as_ref()
        .map(|r| r.path.clone());
    let mut locked = Vec::new();
    let mut busy = Vec::new();
    // 先对全部录屏会话做非阻塞 try_lock，避免单台设备阻塞饿死其他设备的收尾与 show_touches 还原
    for (serial, session_arc) in sessions {
        if let Ok(mut session) = session_arc.try_lock() {
            let child = session.child.take();
            let pid = session
                .remote_pid
                .load(std::sync::atomic::Ordering::Acquire);
            let orig = session.restore_show_touches.take();
            let remote_path = session.remote_path.clone();
            locked.push((serial, child, pid, orig, remote_path));
        } else {
            busy.push((serial, session_arc));
        }
    }
    for (serial, session_arc) in busy {
        if let Ok(mut session) =
            tokio::time::timeout(Duration::from_millis(300), session_arc.lock()).await
        {
            let child = session.child.take();
            let pid = session
                .remote_pid
                .load(std::sync::atomic::Ordering::Acquire);
            let orig = session.restore_show_touches.take();
            let remote_path = session.remote_path.clone();
            locked.push((serial, child, pid, orig, remote_path));
        }
    }
    // 多台设备并发执行单次合并 `adb shell` 清理（SIGINT + 还原 show_touches + 短暂等待 + rm -f），
    // 将单台设备最坏耗时控制在 750ms 内，稳定匹配 RunEvent::Exit 的 1200ms 退出预算。
    let mut join_set = tokio::task::JoinSet::new();
    for (serial, child_opt, pid, orig_opt, remote_path) in locked {
        let adb_clone = adb.clone();
        join_set.spawn_blocking(move || {
            let mut had_active_child = false;
            if let Some(mut child) = child_opt {
                had_active_child = true;
                let _ = child.start_kill();
            }
            if let Some(ref adb_path) = adb_clone {
                let mut cmds: Vec<String> = Vec::with_capacity(4);
                if had_active_child {
                    cmds.push(format!("({})", build_sigint_shell_cmd(pid)));
                }
                if let Some(orig) = orig_opt {
                    let q_orig = shell_single_quote(&orig);
                    cmds.push(format!(
                        "settings put system show_touches {q_orig} 2>/dev/null || true"
                    ));
                }
                if had_active_child {
                    cmds.push(
                        "(sleep 0.2 2>/dev/null || usleep 200000 2>/dev/null || true)".to_string(),
                    );
                }
                let q_path = shell_single_quote(&remote_path);
                cmds.push(format!("rm -f {q_path} 2>/dev/null || true"));
                let combined = cmds.join("; ");
                let _ = run_adb_sync_timeout(
                    adb_path,
                    &["-s", &serial, "shell", &combined],
                    ADB_EXIT_CLEANUP_TIMEOUT,
                );
            }
        });
    }
    while join_set.join_next().await.is_some() {}
}

/// 单调递增的录屏文件名序号，防止同一毫秒内重复启动撞名。
static RECORD_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// 启动单次 `adb shell [-T] "echo __REC_PID__:$$ && exec screenrecord ..."` 并在 350ms 内轮询健康状态。
/// 探针等待期间监听 `shutdown_rx`，确保应用退出时立刻终止远端 `screenrecord` 并触发清理回滚。
#[allow(clippy::too_many_arguments)]
async fn spawn_and_check_screenrecord(
    adb: &std::path::Path,
    serial: &str,
    remote_path: &str,
    size: Option<&str>,
    bit_rate: Option<u32>,
    unlimited_time: bool,
    use_shell_t: bool,
    shutdown_rx: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<
    (
        tokio::process::Child,
        Arc<std::sync::atomic::AtomicU32>,
        Arc<std::sync::Mutex<String>>,
    ),
    (String, String),
> {
    let remote_cmd = build_screenrecord_remote_cmd(remote_path, size, bit_rate, unlimited_time);
    let mut cmd = Command::new(adb);
    if use_shell_t {
        cmd.args(["-s", serial, "shell", "-T", &remote_cmd]);
    } else {
        cmd.args(["-s", serial, "shell", &remote_cmd]);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| (format!("Failed to start screenrecord: {e}"), String::new()))?;

    let remote_pid = Arc::new(std::sync::atomic::AtomicU32::new(0));
    let output_tail = Arc::new(std::sync::Mutex::new(String::new()));
    if let Some(stdout) = child.stdout.take() {
        spawn_record_output_drain(stdout, Some(remote_pid.clone()), output_tail.clone());
    }
    if let Some(stderr) = child.stderr.take() {
        spawn_record_output_drain(stderr, None, output_tail.clone());
    }

    // 350ms 分段健康检查：覆盖常见硬件编码器 MediaCodec 初始化失败，同时响应退出信号
    let mut elapsed_ms = 0u64;
    while elapsed_ms < REC_STARTUP_CHECK_MS {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    let rpid = remote_pid.load(std::sync::atomic::Ordering::Acquire);
                    send_screenrecord_sigint(adb, serial, rpid).await;
                    let _ = child.kill().await;
                    return Err(("Application shutting down".to_string(), String::new()));
                }
            }
            _ = tokio::time::sleep(Duration::from_millis(REC_STARTUP_POLL_MS)) => {}
        }
        elapsed_ms += REC_STARTUP_POLL_MS;
        if let Ok(Some(status)) = child.try_wait() {
            // 留短暂窗口让排空任务收齐最后一行 stderr 报错
            tokio::time::sleep(Duration::from_millis(40)).await;
            let tail = read_output_tail(&output_tail);
            let msg = if tail.is_empty() {
                format!("screenrecord exited immediately ({status})")
            } else {
                let short: String = tail.chars().take(240).collect();
                format!("screenrecord exited immediately ({status}): {short}")
            };
            return Err((msg, tail));
        }
    }

    Ok((child, remote_pid, output_tail))
}

/// 启动指定设备的屏幕录制（经多态设备驱动分发：Android 走 `screenrecord`，macOS USB iOS 走 `CoreMediaIO` + `AVAssetWriter`）。
#[tauri::command]
pub async fn start_screen_record(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    serial: String,
    size: Option<String>,
    bit_rate: Option<u32>,
    show_touches: Option<bool>,
    record_audio: Option<bool>,
) -> Result<(), String> {
    use super::driver::{DevicePlatformDriver, ScreenRecordOptions};
    let (drv, id) = super::driver::PlatformDriver::resolve(&state, &serial)?;
    drv.start_screen_record(
        &app,
        &state,
        &id,
        ScreenRecordOptions {
            size,
            bit_rate,
            show_touches,
            record_audio,
        },
    )
    .await
}

/// 在指定 Android 设备上启动后台 `screenrecord` 录屏进程，支持可选分辨率、码率与显示触摸点。
///
/// 优先写入 `/data/local/tmp/` 绕过 Android 11+ `/sdcard/` FUSE 刷盘延迟（不可写时自动回退 `/sdcard/`）；
/// 通过 `echo __REC_PID__:$$ && exec screenrecord` 精准记录远端 PID 并有界捕获 `stderr` 报错。
pub(super) async fn start_android_screen_record(
    state: &AppState,
    serial: &str,
    size: Option<String>,
    bit_rate: Option<u32>,
    show_touches: Option<bool>,
) -> Result<(), String> {
    let serial = serial.to_string();
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let use_shell_t = super::is_shell_t_binary_safe_cached(state, &adb, &serial).await;

    // 每场录屏分配唯一设备端文件名，避免同毫秒启停撞名或误删新会话文件
    let seq = RECORD_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let file_name = format!(
        "logcat_studio_rec_{}_{}_{}.mp4",
        std::process::id(),
        chrono::Utc::now().timestamp_millis(),
        seq
    );
    let primary_path = format!("/data/local/tmp/{file_name}");
    let fallback_path = format!("/sdcard/{file_name}");

    let session_arc = Arc::new(Mutex::new(ScreenRecordSession {
        remote_path: primary_path.clone(),
        restore_show_touches: None,
        child: None,
        remote_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
        output_tail: Arc::new(std::sync::Mutex::new(String::new())),
        exited_early: false,
        timed_out_finalize: false,
    }));
    // 先取得单设备会话锁再占位写入 map，确保并发 finish/stop 会等待初始化完成后再执行
    let mut session_guard = session_arc.clone().lock_owned().await;
    {
        let mut recs = state.device_tools.screen_records.lock().await;
        if recs.contains_key(&serial) {
            return Err("A recording is already active for this device".to_string());
        }
        recs.insert(serial.clone(), session_arc.clone());
    }

    let mut shutdown_rx = state.log_streams.shutdown_tx.subscribe();
    let mut restore_show_touches = None;
    if show_touches == Some(true) {
        let orig = run_adb_capture(
            &adb,
            &[
                "-s",
                &serial,
                "shell",
                "settings",
                "get",
                "system",
                "show_touches",
            ],
        )
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| s == "0" || s == "1")
        .unwrap_or_else(|| "0".to_string());
        if run_adb_capture(
            &adb,
            &[
                "-s",
                &serial,
                "shell",
                "settings",
                "put",
                "system",
                "show_touches",
                "1",
            ],
        )
        .await
        .is_ok()
        {
            restore_show_touches = Some(orig.clone());
            // 立即写入会话守卫，确保退出并发取消时也能感知需恢复的原始触摸点开关
            session_guard.restore_show_touches = Some(orig);
        }
    }

    let unlimited_time = state
        .get_android_sdk_level(&adb, &serial)
        .await
        .is_some_and(|sdk| sdk >= 34);
    let start_res = if *shutdown_rx.borrow() {
        Err("Application shutting down".to_string())
    } else {
        match spawn_and_check_screenrecord(
            &adb,
            &serial,
            &primary_path,
            size.as_deref(),
            bit_rate,
            unlimited_time,
            use_shell_t,
            &mut shutdown_rx,
        )
        .await
        {
            Ok(ok) => Ok((primary_path.clone(), ok)),
            Err((first_msg, first_tail))
                if !*shutdown_rx.borrow() && is_likely_tmp_path_error(&first_tail) =>
            {
                let _ = run_adb_capture(&adb, &["-s", &serial, "shell", "rm", "-f", &primary_path])
                    .await;
                match spawn_and_check_screenrecord(
                    &adb,
                    &serial,
                    &fallback_path,
                    size.as_deref(),
                    bit_rate,
                    unlimited_time,
                    use_shell_t,
                    &mut shutdown_rx,
                )
                .await
                {
                    Ok(ok) => Ok((fallback_path.clone(), ok)),
                    Err((fb_msg, _)) => {
                        let _ = run_adb_capture(
                            &adb,
                            &["-s", &serial, "shell", "rm", "-f", &fallback_path],
                        )
                        .await;
                        Err(format!("{fb_msg} (tmp attempt: {first_msg})"))
                    }
                }
            }
            Err((first_msg, first_tail))
                if !*shutdown_rx.borrow()
                    && size.is_none()
                    && is_likely_encoder_size_error(&first_tail) =>
            {
                let wm_out = run_adb_capture_timeout(
                    &adb,
                    &["-s", &serial, "shell", "wm", "size"],
                    Duration::from_secs(4),
                )
                .await
                .unwrap_or_default();
                let retry_size = compute_fallback_record_size(&wm_out);
                match spawn_and_check_screenrecord(
                    &adb,
                    &serial,
                    &primary_path,
                    Some(&retry_size),
                    bit_rate,
                    unlimited_time,
                    use_shell_t,
                    &mut shutdown_rx,
                )
                .await
                {
                    Ok(ok) => Ok((primary_path.clone(), ok)),
                    Err((fb_msg, _)) => {
                        let _ = run_adb_capture(
                            &adb,
                            &["-s", &serial, "shell", "rm", "-f", &primary_path],
                        )
                        .await;
                        Err(format!("{fb_msg} (native attempt: {first_msg})"))
                    }
                }
            }
            Err((first_msg, _)) => {
                let _ = run_adb_capture(&adb, &["-s", &serial, "shell", "rm", "-f", &primary_path])
                    .await;
                Err(first_msg)
            }
        }
    };

    let (chosen_path, (child, remote_pid, output_tail)) = match start_res {
        Ok(v) => v,
        Err(err) => {
            if let Some(orig) = restore_show_touches.take() {
                let _ = run_adb_capture(
                    &adb,
                    &[
                        "-s",
                        &serial,
                        "shell",
                        "settings",
                        "put",
                        "system",
                        "show_touches",
                        &orig,
                    ],
                )
                .await;
            }
            drop(session_guard);
            let mut recs = state.device_tools.screen_records.lock().await;
            if recs
                .get(&serial)
                .is_some_and(|cur| Arc::ptr_eq(cur, &session_arc))
            {
                recs.remove(&serial);
            }
            return Err(err);
        }
    };

    session_guard.remote_path = chosen_path;
    session_guard.restore_show_touches = restore_show_touches;
    session_guard.child = Some(child);
    session_guard.remote_pid = remote_pid;
    session_guard.output_tail = output_tail;
    drop(session_guard);
    Ok(())
}

/// 校验录屏本地保存路径：拒绝 `-` 开头的选项注入并强制 `.mp4` 扩展名。
pub(crate) fn validate_recording_save_path(target: &str) -> Result<(), String> {
    if target.starts_with('-') {
        return Err("Invalid recording save path: cannot start with '-'".to_string());
    }
    let has_mp4_ext = std::path::Path::new(target)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("mp4"));
    if !has_mp4_ext {
        return Err("Recording save path must end with .mp4".to_string());
    }
    Ok(())
}

/// 结束设备录屏并封尾 MP4（经多态设备驱动分发）。
#[tauri::command]
pub async fn finish_screen_record(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<(), String> {
    use super::driver::DevicePlatformDriver;
    let (drv, id) = super::driver::PlatformDriver::resolve(&state, &serial)?;
    drv.finish_screen_record(&state, &id).await
}

/// 立即终止设备端 `screenrecord` 并还原 `show_touches`，但保留设备端临时 MP4 以便在保存对话框确认后再拉取。
///
/// 保持会话句柄留在 `screen_records` 映射中并仅锁定单设备 `Arc`，确保并发 `stop_screen_record`
/// 可顺序等待封尾完成，而不会误报“无活跃录屏”或误删新启动的录屏文件。
pub(super) async fn finish_android_screen_record(
    state: &AppState,
    serial: &str,
) -> Result<(), String> {
    let serial = serial.to_string();
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let session_arc = state
        .device_tools
        .screen_records
        .lock()
        .await
        .get(&serial)
        .cloned();
    let Some(session_arc) = session_arc else {
        return Ok(());
    };
    let mut session = session_arc.lock().await;
    finalize_device_recording(&adb, &serial, &mut session).await;

    // 在弹出本地保存对话框前校验远端 MP4 非空，提前拦截 0 字节或启动后异常中断的空录屏；
    // 仅在收到明确 `__REC_EMPTY__` 标记时才判定空文件并删除，避免 device offline / 通信异常误删有效录屏。
    let check_cmd = format!(
        "if test -s {}; then echo __REC_OK__; else echo __REC_EMPTY__; fi",
        session.remote_path
    );
    let check_res = crate::adb::run_adb_raw_timeout(
        &adb,
        &["-s", &serial, "shell", &check_cmd],
        Duration::from_secs(4),
        1024,
    )
    .await;
    let is_confirmed_empty = match check_res {
        Ok((_, out, err, _)) => {
            let stdout = String::from_utf8_lossy(&out);
            if stdout.contains("__REC_OK__") {
                false
            } else if stdout.contains("__REC_EMPTY__") {
                true
            } else {
                let stderr = String::from_utf8_lossy(&err);
                let detail = stderr.trim();
                let msg = if detail.is_empty() {
                    "unexpected empty response from adb".to_string()
                } else {
                    detail.to_string()
                };
                return Err(format!(
                    "Unable to verify recorded file on device (remote file preserved): {msg}"
                ));
            }
        }
        Err(err) => {
            return Err(format!(
                "Unable to verify recorded file on device (remote file preserved): {err}"
            ));
        }
    };
    if is_confirmed_empty {
        let remote_path = session.remote_path.clone();
        let output_tail = read_output_tail(&session.output_tail);
        let exited_early = session.exited_early;
        let timed_out = session.timed_out_finalize;
        drop(session);
        let mut recs = state.device_tools.screen_records.lock().await;
        if recs
            .get(&serial)
            .is_some_and(|cur| Arc::ptr_eq(cur, &session_arc))
        {
            recs.remove(&serial);
        }
        drop(recs);
        let _ = run_adb_capture(&adb, &["-s", &serial, "shell", "rm", "-f", &remote_path]).await;
        return Err(format_invalid_recording_error(
            &Mp4Integrity::Empty,
            &output_tail,
            exited_early,
            timed_out,
        ));
    }
    Ok(())
}

/// 停止指定设备录屏并按需保存到本地或清理临时文件（经多态设备驱动分发）。
#[tauri::command]
pub async fn stop_screen_record(
    state: tauri::State<'_, AppState>,
    serial: String,
    save_path: Option<String>,
) -> Result<(), String> {
    use super::driver::DevicePlatformDriver;
    let (drv, id) = super::driver::PlatformDriver::resolve(&state, &serial)?;
    drv.stop_screen_record(&state, &id, save_path).await
}

/// 打开或前置聚焦指定设备的只读投屏预览窗口（macOS 走原生 CoreMediaIO，Windows/Linux 走 CoreDevice + WebCodecs）。
#[tauri::command]
pub async fn open_device_screen_mirror(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    serial: String,
    device_label: Option<String>,
) -> Result<(), String> {
    use super::driver::DevicePlatformDriver;
    let (drv, id) = super::driver::PlatformDriver::resolve(&state, &serial)?;
    drv.open_screen_mirror(&app, &state, &id, device_label.as_deref())
        .await
}

/// 关闭指定设备的原生只读投屏预览窗口。
#[tauri::command]
pub async fn close_device_screen_mirror(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<(), String> {
    use super::driver::DevicePlatformDriver;
    let (drv, id) = super::driver::PlatformDriver::resolve(&state, &serial)?;
    drv.close_screen_mirror(&app, &state, &id).await
}

/// 通知后端指定设备的 WebCodecs 只读投屏预览窗口已完成挂载并准备接收关键帧。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ios_mirror_window_ready(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    serial: String,
    request_keyframe_only: Option<bool>,
    reconnect: Option<bool>,
    aspect_width: Option<u32>,
    aspect_height: Option<u32>,
    release_stream: Option<bool>,
    stage_height: Option<f64>,
) -> Result<(), String> {
    let (drv, id) = super::driver::PlatformDriver::resolve(&state, &serial)?;
    match drv {
        super::driver::PlatformDriver::Ios(_) => {
            crate::ios::display_stream::notify_mirror_window_ready(
                &app,
                &state.ios,
                &id,
                request_keyframe_only.unwrap_or(false),
                reconnect.unwrap_or(false),
                aspect_width,
                aspect_height,
                release_stream.unwrap_or(false),
                stage_height,
            )
            .await
        }
        super::driver::PlatformDriver::Android(_) => Ok(()),
    }
}

/// 返回当前处于打开状态的原生只读投屏预览设备序列号列表。
#[tauri::command]
pub fn list_device_screen_mirrors() -> Vec<String> {
    #[cfg(target_os = "macos")]
    {
        let mut set: HashSet<String> = crate::ios::macos_capture::list_active_ios_mirrors()
            .into_iter()
            .collect();
        set.extend(crate::ios::display_stream::list_active_display_mirrors());
        let mut out: Vec<String> = set.into_iter().collect();
        out.sort();
        out
    }
    #[cfg(not(target_os = "macos"))]
    {
        crate::ios::display_stream::list_active_display_mirrors()
    }
}

/// 停止指定 Android 设备的录屏进程；当传入 `save_path` 时拉取 MP4 到本地，传 `None` 时仅停止并清理临时文件。
pub(super) async fn stop_android_screen_record(
    state: &AppState,
    serial: &str,
    save_path: Option<String>,
) -> Result<(), String> {
    let serial = serial.to_string();
    let target_opt = save_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(target) = target_opt {
        validate_recording_save_path(target)?;
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let session_arc_opt = state
        .device_tools
        .screen_records
        .lock()
        .await
        .remove(&serial);
    let Some(session_arc) = session_arc_opt else {
        if target_opt.is_none() {
            return Ok(());
        }
        return Err("No active recording for device".to_string());
    };

    // 若 finish_screen_record 正在封尾，此处等待其释放锁后再读取 remote_path 并拉取
    let mut session = session_arc.lock().await;
    finalize_device_recording(&adb, &serial, &mut session).await;

    let mut pull_res = if let Some(target) = target_opt {
        super::adb_pull_file_with_ascii_fallback(
            &adb,
            &serial,
            &session.remote_path,
            target,
            Duration::from_secs(60),
            "logcat_studio_rec",
            ".mp4",
        )
        .await
    } else {
        Ok(())
    };
    if pull_res.is_ok()
        && let Some(target) = target_opt
    {
        let target_path = PathBuf::from(target);
        let inspect_res = tokio::task::spawn_blocking(move || inspect_mp4_integrity(&target_path))
            .await
            .map_err(|e| format!("Inspect MP4 task failed: {e}"))?;
        match inspect_res {
            Ok(Mp4Integrity::Valid { .. }) => {}
            Ok(invalid) => {
                let _ = tokio::fs::remove_file(target).await;
                let output_tail = read_output_tail(&session.output_tail);
                pull_res = Err(format_invalid_recording_error(
                    &invalid,
                    &output_tail,
                    session.exited_early,
                    session.timed_out_finalize,
                ));
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(target).await;
                pull_res = Err(e);
            }
        }
    }
    // 无论拉取是否成功或用户是否取消保存，均尝试删除设备端临时录屏文件，避免占用存储空间
    let _ = run_adb_capture(
        &adb,
        &["-s", &serial, "shell", "rm", "-f", &session.remote_path],
    )
    .await;
    pull_res
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn test_validate_recording_save_path() {
        assert!(validate_recording_save_path("/tmp/demo.mp4").is_ok());
        assert!(validate_recording_save_path(r"C:\out\DEMO.MP4").is_ok());
        assert!(validate_recording_save_path("-x.mp4").is_err());
        assert!(validate_recording_save_path("/tmp/demo.txt").is_err());
        assert!(validate_recording_save_path("/tmp/demo").is_err());
    }

    #[test]
    fn test_select_ascii_pull_temp_dir_prefers_ascii_default() {
        let default_dir = PathBuf::from("/tmp/logcat_studio_ascii_default");
        let chosen = select_ascii_pull_temp_dir_from(default_dir.clone(), &[]);
        assert_eq!(chosen, default_dir);
        assert!(select_ascii_pull_temp_dir().is_dir());
    }

    #[test]
    fn test_select_ascii_pull_temp_dir_falls_back_to_writable_ascii_candidate() {
        let writable = std::env::temp_dir().join(format!(
            "logcat_studio_ascii_pull_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&writable);
        std::fs::create_dir_all(&writable).unwrap();

        let non_ascii_default = PathBuf::from(r"C:\Users\张三\AppData\Local\Temp");
        let non_ascii_candidate = writable.join("中文目录");
        std::fs::create_dir_all(&non_ascii_candidate).unwrap();
        let nonexistent_ascii = writable.join("does_not_exist");

        let chosen = select_ascii_pull_temp_dir_from(
            non_ascii_default.clone(),
            &[
                non_ascii_candidate,
                nonexistent_ascii.clone(),
                writable.clone(),
            ],
        );
        assert_eq!(chosen, writable);

        let fallback =
            select_ascii_pull_temp_dir_from(non_ascii_default.clone(), &[nonexistent_ascii]);
        assert_eq!(fallback, non_ascii_default);

        let _ = std::fs::remove_dir_all(&writable);
    }

    #[test]
    fn test_parse_rec_pid_and_commands() {
        assert_eq!(parse_rec_pid_line("__REC_PID__:12345\r\n"), Some(12345));
        assert_eq!(parse_rec_pid_line("  __REC_PID__:0  "), None);
        assert_eq!(parse_rec_pid_line("WARNING: linker noise"), None);
        let cmd = build_screenrecord_remote_cmd(
            "/data/local/tmp/a.mp4",
            Some("720x1280"),
            Some(4_000_000),
            false,
        );
        assert!(cmd.starts_with("echo __REC_PID__:$$ && exec screenrecord"));
        assert!(cmd.contains("--size 720x1280"));
        assert!(cmd.contains("--bit-rate 4000000"));
        assert!(cmd.ends_with("/data/local/tmp/a.mp4"));
        assert!(build_sigint_shell_cmd(9876).starts_with("kill -2 9876"));
        assert!(build_sigint_shell_cmd(0).starts_with("pkill -2 screenrecord"));
        assert!(!is_likely_tmp_path_error("Invalid size: must be even"));
        assert!(is_likely_tmp_path_error("Permission denied"));
    }

    #[test]
    fn test_inspect_mp4_integrity() {
        fn make_box(tag: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let mut out = Vec::with_capacity(8 + payload.len());
            out.extend_from_slice(&((8 + payload.len()) as u32).to_be_bytes());
            out.extend_from_slice(tag);
            out.extend_from_slice(payload);
            out
        }

        fn make_mvhd_v0(timescale: u32, duration: u32) -> Vec<u8> {
            let mut p = vec![0u8; 20];
            p[12..16].copy_from_slice(&timescale.to_be_bytes());
            p[16..20].copy_from_slice(&duration.to_be_bytes());
            make_box(b"mvhd", &p)
        }

        fn make_mvhd_v1(timescale: u32, duration: u64) -> Vec<u8> {
            let mut p = vec![0u8; 32];
            p[0] = 1;
            p[20..24].copy_from_slice(&timescale.to_be_bytes());
            p[24..32].copy_from_slice(&duration.to_be_bytes());
            make_box(b"mvhd", &p)
        }

        let dir =
            std::env::temp_dir().join(format!("logcat_studio_mp4_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let p_empty = dir.join("empty.mp4");
        std::fs::write(&p_empty, b"").unwrap();
        assert_eq!(
            inspect_mp4_integrity(&p_empty).unwrap(),
            Mp4Integrity::Empty
        );

        let p_no_moov = dir.join("no_moov.mp4");
        let mut no_moov = make_box(b"ftyp", b"isom");
        no_moov.extend_from_slice(&make_box(b"mdat", &[0u8; 32]));
        std::fs::write(&p_no_moov, &no_moov).unwrap();
        assert_eq!(
            inspect_mp4_integrity(&p_no_moov).unwrap(),
            Mp4Integrity::MissingMoov
        );

        let p_zero = dir.join("zero.mp4");
        let mut zero = make_box(b"ftyp", b"isom");
        zero.extend_from_slice(&make_box(b"moov", &make_mvhd_v0(90_000, 0)));
        std::fs::write(&p_zero, &zero).unwrap();
        assert_eq!(
            inspect_mp4_integrity(&p_zero).unwrap(),
            Mp4Integrity::ZeroDuration
        );

        let p_v0 = dir.join("valid_v0.mp4");
        let mut v0 = make_box(b"ftyp", b"isom");
        v0.extend_from_slice(&make_box(b"mdat", &[1u8; 64]));
        v0.extend_from_slice(&make_box(b"moov", &make_mvhd_v0(1000, 12_345)));
        std::fs::write(&p_v0, &v0).unwrap();
        assert_eq!(
            inspect_mp4_integrity(&p_v0).unwrap(),
            Mp4Integrity::Valid {
                duration_ms: 12_345
            }
        );

        let p_v1 = dir.join("valid_v1.mp4");
        let mut v1 = make_box(b"ftyp", b"isom");
        v1.extend_from_slice(&make_box(b"moov", &make_mvhd_v1(90_000, 900_000)));
        std::fs::write(&p_v1, &v1).unwrap();
        assert_eq!(
            inspect_mp4_integrity(&p_v1).unwrap(),
            Mp4Integrity::Valid {
                duration_ms: 10_000
            }
        );

        // 极短有效 v1 MP4（duration > 0 且 duration * 1000 < timescale）必须返回 >= 1ms 而不误判为 ZeroDuration
        let p_v1_short = dir.join("valid_v1_short.mp4");
        let mut v1_short = make_box(b"ftyp", b"isom");
        v1_short.extend_from_slice(&make_box(b"moov", &make_mvhd_v1(90_000, 50)));
        std::fs::write(&p_v1_short, &v1_short).unwrap();
        assert_eq!(
            inspect_mp4_integrity(&p_v1_short).unwrap(),
            Mp4Integrity::Valid { duration_ms: 1 }
        );

        let p_frag = dir.join("frag.mp4");
        let mut frag = make_box(b"ftyp", b"isom");
        frag.extend_from_slice(&make_box(b"moof", &[0u8; 8]));
        std::fs::write(&p_frag, &frag).unwrap();
        assert_eq!(
            inspect_mp4_integrity(&p_frag).unwrap(),
            Mp4Integrity::Valid { duration_ms: 0 }
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_run_adb_sync_status_and_timeout() {
        assert!(!run_adb_sync(
            Path::new("/nonexistent_logcat_studio_adb_bin"),
            &[]
        ));

        #[cfg(unix)]
        {
            assert!(run_adb_sync(Path::new("/bin/sh"), &["-c", "exit 0"]));
            assert!(!run_adb_sync(Path::new("/bin/sh"), &["-c", "exit 1"]));

            let start = std::time::Instant::now();
            let ok = run_adb_sync(Path::new("/bin/sh"), &["-c", "exec sleep 5"]);
            let elapsed = start.elapsed();
            assert!(!ok);
            assert!(
                elapsed >= Duration::from_millis(350) && elapsed < Duration::from_secs(3),
                "expected ~400ms timeout, got {elapsed:?}"
            );
        }

        #[cfg(windows)]
        {
            assert!(run_adb_sync(Path::new("cmd"), &["/C", "exit", "0"]));
            assert!(!run_adb_sync(Path::new("cmd"), &["/C", "exit", "1"]));

            let start = std::time::Instant::now();
            let ok = run_adb_sync(Path::new("ping"), &["-n", "6", "127.0.0.1"]);
            let elapsed = start.elapsed();
            assert!(!ok);
            assert!(
                elapsed >= Duration::from_millis(350) && elapsed < Duration::from_secs(3),
                "expected ~400ms timeout, got {elapsed:?}"
            );
        }
    }
}
