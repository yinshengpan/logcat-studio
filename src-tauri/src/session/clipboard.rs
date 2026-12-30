//! 设备与电脑双向剪贴板同步模块。
//!
//! 通过内嵌的极简 DEX 桥接器（`clip-bridge.dex`）借助 `adb shell app_process` 以 shell 身份
//! 反射调用系统 `IClipboard`，无需在手机端安装任何辅助 APK，不抢占前台 Activity 焦点，
//! 兼容 Android 6~17 及中文/多行/Emoji 文本；拉取时自动识别文本与图片（`PNG`/`JPEG`/`WebP`/
//! `GIF`/`BMP`/`TIFF` 原生解码 + EXIF 方向校正，`HEIC`/`HEIF`/`AVIF` 经设备端 `BitmapFactory`
//! 兜底转码 PNG），并在 Android 14+ 上显式 `chmod 444` 满足只读 DEX 约束。

use super::*;
use crate::adb::{read_stream_capped, run_adb_raw_timeout};
use crate::models::DeviceClipboardPullResult;
use crate::session::adb_tools::shell_single_quote;
use serde::Deserialize;
use std::path::Path;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

/// 内嵌的 `ClipBridge` DEX 字节码（由 `src-tauri/resources/clip-bridge/ClipBridge.java` 编译生成）。
const CLIP_BRIDGE_DEX: &[u8] = include_bytes!("../../resources/clip-bridge/clip-bridge.dex");
/// 设备端固定临时 DEX 路径（v2：新增图片元数据识别与 `to-png` 转码模式）。
const REMOTE_DEX_PATH: &str = "/data/local/tmp/logcat_studio_clip_v2.dex";
/// 单次双向同步允许的最大 UTF-16 Binder 载荷估算字节数（900 KiB，低于 Android 同步 Binder 事务池 1 MiB - 8 KiB 上限）。
const MAX_CLIPBOARD_UTF16_BYTES: usize = 900 * 1024;
/// 单次双向同步允许的最大 UTF-8 字节数（900 KiB，与 UTF-16 上限取交集防止纯中文/多字节溢出）。
const MAX_CLIPBOARD_RAW_UTF8_BYTES: usize = 900 * 1024;
/// `get` 模式读取 `stdout` 的字节上限（2 MiB，容纳 Base64 膨胀与前后警告）。
const MAX_CLIP_STDOUT_BYTES: usize = 2 * 1024 * 1024;
/// `set` 模式排空 `stdout`/`stderr` 的字节上限（64 KiB）。
const MAX_CLIP_CTRL_BYTES: usize = 64 * 1024;
/// 拉取剪贴板原始图片字节上限（20 MiB）。
pub(crate) const MAX_CLIPBOARD_IMAGE_BYTES: usize = 20 * 1024 * 1024;
/// 设备端 `to-png` 转码输出 PNG 字节上限（50 MiB）。
const MAX_TRANSCODED_PNG_BYTES: usize = 50 * 1024 * 1024;
/// 剪贴板图片单边最大像素尺寸（防解压炸弹与 OOM）。
pub(crate) const MAX_CLIPBOARD_IMAGE_DIMENSION: u32 = 16_384;
/// 剪贴板图片最大总像素数（6400 万像素）。
pub(crate) const MAX_CLIPBOARD_IMAGE_PIXELS: u64 = 64_000_000;
/// 剪贴板 URI 最大允许长度。
const MAX_CLIPBOARD_URI_LEN: usize = 4096;

/// 剪贴板 `get` 协议文本输出起始/结束哨兵。
const CLIP_B64_START: &str = "__CLIP_B64_START__";
const CLIP_B64_END: &str = "__CLIP_B64_END__";
/// 剪贴板 `get` 协议图片元数据 JSON 输出起始/结束哨兵。
const CLIP_IMG_START: &str = "__CLIP_IMG_START__";
const CLIP_IMG_END: &str = "__CLIP_IMG_END__";
/// 剪贴板 `set` 协议成功哨兵。
const CLIP_SET_OK: &str = "__CLIP_SET_OK__";
/// 剪贴板 `set` 模式 stdin 显式结束哨兵（避免 legacy PTY 忽略 EOF 导致阻塞超时）。
const CLIP_STDIN_END: &str = "__CLIP_STDIN_END__";
/// `set` 模式每行最大 Base64 字符数（低于 Linux PTY canonical 模式 4096 字节行缓冲限制）。
const CLIP_STDIN_CHUNK_LEN: usize = 2048;
/// 剪贴板桥接错误输出前缀。
const CLIP_ERR_PREFIX: &str = "__CLIP_ERR__:";

/// 远端 `app_process` 调用命令（读取、写入与图片兜底转码；写入前关闭 PTY 回显防止大文本回显挤掉成功哨兵）。
const REMOTE_CMD_GET: &str =
    "CLASSPATH=/data/local/tmp/logcat_studio_clip_v2.dex app_process / ClipBridge get";
const REMOTE_CMD_SET: &str = "stty -echo 2>/dev/null; CLASSPATH=/data/local/tmp/logcat_studio_clip_v2.dex app_process / ClipBridge set";
const REMOTE_CMD_TO_PNG: &str =
    "CLASSPATH=/data/local/tmp/logcat_studio_clip_v2.dex app_process / ClipBridge to-png";

/// 内部跨平台剪贴板拉取载荷（供 `DevicePlatformDriver` 与 IPC 命令层共享）。
#[derive(Debug)]
pub(crate) enum PulledClipboardContent {
    Empty,
    Text(String),
    Image {
        width: u32,
        height: u32,
        rgba: Vec<u8>,
        mime: Option<String>,
    },
}

/// `ClipBridge get` 返回的图片 URI 引用元数据。
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ClipImageRef {
    uri: String,
    #[serde(default)]
    mime: String,
    #[serde(default)]
    user_id: i32,
    #[serde(default)]
    explicit_image: bool,
}

/// `ClipBridge get` 协议解析结果。
#[derive(Debug, PartialEq, Eq)]
enum ClipGetParsed {
    Text(String),
    ImageRef(ClipImageRef),
}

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

/// 提取 `start..end` 哨兵之间的非空白 Base64 字符串并解码。
fn extract_b64_section(
    out: &str,
    start_tag: &str,
    end_tag: &str,
) -> Result<Option<Vec<u8>>, String> {
    let Some(start_pos) = out.find(start_tag) else {
        return Ok(None);
    };
    let after_start = &out[start_pos + start_tag.len()..];
    let Some(end_pos) = after_start.find(end_tag) else {
        return Ok(None);
    };
    let raw_b64: String = after_start[..end_pos]
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    if raw_b64.is_empty() {
        return Ok(Some(Vec::new()));
    }
    let bytes = BASE64
        .decode(raw_b64.as_bytes())
        .map_err(|e| format!("Invalid clipboard Base64 payload: {e}"))?;
    Ok(Some(bytes))
}

/// 解析 `ClipBridge get` 原始输出，识别纯文本载荷或图片 URI 引用元数据。
fn parse_clip_get_output(stdout: &[u8], stderr: &[u8]) -> Result<ClipGetParsed, String> {
    let out = String::from_utf8_lossy(stdout);
    let err = String::from_utf8_lossy(stderr);
    if let Some(bytes) = extract_b64_section(&out, CLIP_IMG_START, CLIP_IMG_END)? {
        let img_ref: ClipImageRef = serde_json::from_slice(&bytes)
            .map_err(|e| format!("Invalid clipboard image metadata: {e}"))?;
        return Ok(ClipGetParsed::ImageRef(img_ref));
    }
    if let Some(bytes) = extract_b64_section(&out, CLIP_B64_START, CLIP_B64_END)? {
        let text =
            String::from_utf8(bytes).map_err(|e| format!("Invalid clipboard UTF-8 text: {e}"))?;
        return Ok(ClipGetParsed::Text(text));
    }
    Err(format_clip_bridge_error(&out, &err))
}

/// 校验剪贴板 URI 基本安全性（防控制字符与异常长度）。
fn validate_clipboard_uri(uri: &str) -> Result<(), String> {
    if uri.is_empty() || uri.len() > MAX_CLIPBOARD_URI_LEN {
        return Err("Invalid clipboard URI length".to_string());
    }
    if uri.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n') {
        return Err("Invalid control character in clipboard URI".to_string());
    }
    Ok(())
}

/// 对 `file://` URI 的路径部分执行 UTF-8 百分号解码。
fn percent_decode_utf8(input: &str) -> Result<String, String> {
    let src = input.as_bytes();
    let mut out = Vec::with_capacity(src.len());
    let mut i = 0;
    while i < src.len() {
        if src[i] == b'%' && i + 2 < src.len() {
            let hi = (src[i + 1] as char).to_digit(16);
            let lo = (src[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(src[i]);
        i += 1;
    }
    String::from_utf8(out).map_err(|_| "Invalid UTF-8 path in file URI".to_string())
}

/// 校验设备端本地图片路径安全性（必须为绝对路径，禁止 `..` 与敏感虚拟文件系统）。
fn validate_safe_device_file_path(path: &str) -> Result<String, String> {
    if !path.starts_with('/') {
        return Err("Device image path must be absolute".to_string());
    }
    if path.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n') {
        return Err("Invalid control character in device image path".to_string());
    }
    if path.split('/').any(|seg| seg == "..") {
        return Err("Path traversal is not allowed in device image path".to_string());
    }
    for prefix in ["/dev", "/proc", "/sys"] {
        if path == prefix
            || path
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with('/'))
        {
            return Err("Access to virtual device path is not allowed".to_string());
        }
    }
    Ok(path.to_string())
}

/// 解析并校验 `file://` URI 为安全的设备端绝对路径。
fn parse_safe_file_uri(uri: &str) -> Result<String, String> {
    validate_clipboard_uri(uri)?;
    let rest = if uri.len() >= 7 && uri[..7].eq_ignore_ascii_case("file://") {
        &uri[7..]
    } else {
        return Err("Not a file:// URI".to_string());
    };
    let path_part = if let Some(stripped) = rest.strip_prefix("localhost") {
        if stripped.starts_with('/') {
            stripped
        } else {
            return Err("Invalid localhost file URI".to_string());
        }
    } else if rest.starts_with('/') {
        rest
    } else {
        return Err("Unsupported non-local file URI host".to_string());
    };
    let clean_part = path_part
        .split_once(['?', '#'])
        .map_or(path_part, |(p, _)| p);
    let decoded = percent_decode_utf8(clean_part)?;
    validate_safe_device_file_path(&decoded)
}

/// 判断 URI 路径后缀是否为常见图片扩展名（用于在 `explicit_image == false` 时跳过非图片文件）。
fn has_image_file_extension(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let Some((_, ext)) = name.rsplit_once('.') else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "tif" | "tiff" | "heic" | "heif" | "avif"
    )
}

/// 判断 `content://` URI 是否指向 MediaStore `media` provider。
fn is_media_provider_uri(uri: &str) -> bool {
    let lower = uri.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("content://") else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or(rest);
    authority == "media" || authority.ends_with("@media")
}

/// 解析 `content gettype` 输出中的 MIME 类型（例如 `Result: image/jpeg`）。
fn parse_content_gettype_output(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(val) = trimmed.strip_prefix("Result:") {
            let mime = val.trim();
            if mime.is_empty() || mime.eq_ignore_ascii_case("null") {
                return None;
            }
            return Some(mime.to_string());
        }
    }
    None
}

/// 解析 `content query --projection _data` 输出中的 `_data=<path>` 字段。
fn parse_media_query_data_path(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        if let Some(idx) = line.find("_data=") {
            let val = line[idx + "_data=".len()..].trim();
            if !val.is_empty() && !val.eq_ignore_ascii_case("null") {
                return Some(val.to_string());
            }
        }
    }
    None
}

/// 判断 `content read` 返回的字节是否为纯文本错误输出（而非二进制图片）。
fn looks_like_text_error_payload(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return true;
    }
    let sample_len = bytes.len().min(512);
    let sample = &bytes[..sample_len];
    if sample.contains(&0) {
        return false;
    }
    let Ok(text) = std::str::from_utf8(sample) else {
        return false;
    };
    let lower = text.to_ascii_lowercase();
    lower.contains("error while accessing provider")
        || lower.contains("securityexception")
        || lower.contains("permission denial")
        || lower.contains("unknown uri")
        || lower.contains("no result found")
        || lower.contains("filenotfoundexception")
        || lower.contains("illegalargumentexception")
        || lower.contains("remoteexception")
}

/// 判断错误详情是否表明跨进程读取权限被拒绝。
fn is_image_access_denied_text(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    lower.contains("securityexception")
        || lower.contains("permission denial")
        || lower.contains("permission denied")
        || lower.contains("requires read_")
        || lower.contains("not accessible")
}

/// 判断字节流是否呈 ISO BMFF 容器魔数（如 HEIC / HEIF / AVIF）。
pub(crate) fn is_iso_bmff_header(bytes: &[u8]) -> bool {
    bytes.len() >= 12 && &bytes[4..8] == b"ftyp"
}

/// 判断是否应触发设备端 `ClipBridge to-png` 转码兜底。
fn should_try_device_transcode(raw: &[u8], mime: &str, explicit_image: bool) -> bool {
    if raw.is_empty() || looks_like_text_error_payload(raw) {
        return false;
    }
    let lower_mime = mime.to_ascii_lowercase();
    explicit_image
        || is_iso_bmff_header(raw)
        || lower_mime.contains("heic")
        || lower_mime.contains("heif")
        || lower_mime.contains("avif")
}

/// 将 `image::ImageFormat` 映射为标准 MIME 类型字符串。
fn image_format_to_mime(fmt: image::ImageFormat) -> Option<String> {
    let s = match fmt {
        image::ImageFormat::Png => "image/png",
        image::ImageFormat::Jpeg => "image/jpeg",
        image::ImageFormat::WebP => "image/webp",
        image::ImageFormat::Gif => "image/gif",
        image::ImageFormat::Bmp => "image/bmp",
        image::ImageFormat::Tiff => "image/tiff",
        _ => return None,
    };
    Some(s.to_string())
}

/// 解码剪贴板图片为 RGBA 像素并自动应用 EXIF 方向变换（先校验尺寸防解压炸弹，借用切片避免大块拷贝）。
pub(crate) fn decode_clipboard_image_rgba(
    bytes: &[u8],
) -> Result<(u32, u32, Vec<u8>, Option<String>), String> {
    use image::ImageDecoder;
    if bytes.is_empty() {
        return Err("ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED".to_string());
    }
    let reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| "ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED".to_string())?;
    let detected_mime = reader.format().and_then(image_format_to_mime);
    let mut decoder = reader
        .into_decoder()
        .map_err(|_| "ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED".to_string())?;
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 {
        return Err("ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED".to_string());
    }
    if w > MAX_CLIPBOARD_IMAGE_DIMENSION
        || h > MAX_CLIPBOARD_IMAGE_DIMENSION
        || (w as u64) * (h as u64) > MAX_CLIPBOARD_IMAGE_PIXELS
    {
        return Err("ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE".to_string());
    }
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = image::DynamicImage::from_decoder(decoder)
        .map_err(|_| "ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED".to_string())?;
    img.apply_orientation(orientation);
    let rgba = img.into_rgba8();
    let (out_w, out_h) = (rgba.width(), rgba.height());
    Ok((out_w, out_h, rgba.into_raw(), detected_mime))
}

/// 构造在设备端执行 `content read` 的安全命令文本（已单引号转义）。
fn build_content_read_cmd(uri: &str, user_id: i32) -> String {
    let q_uri = shell_single_quote(uri);
    if user_id >= 0 {
        format!("content read --user {user_id} --uri {q_uri}")
    } else {
        format!("content read --uri {q_uri}")
    }
}

/// 构造在设备端读取常规文件的安全命令文本（已单引号转义）。
fn build_file_cat_cmd(path: &str) -> String {
    let q_path = shell_single_quote(path);
    format!("test -f {q_path} && cat {q_path}")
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

/// 将 RGBA 图片像素写入宿主机系统剪贴板（复用 Linux 长连接与 Windows 占用重试）。
async fn write_host_clipboard_image(width: u32, height: u32, rgba: Vec<u8>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        with_host_clipboard(|clipboard| {
            clipboard.set_image(arboard::ImageData {
                width: width as usize,
                height: height as usize,
                bytes: std::borrow::Cow::Borrowed(&rgba),
            })
        })
        .map_err(|e| format!("Failed to copy image: {e}"))
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {e}"))?
}

/// 使用 `shell -T`（优先）或 `exec-out`（老设备兜底）执行二进制读取命令。
async fn run_adb_binary_cmd(
    adb: &Path,
    serial: &str,
    shell_cmd: &str,
    use_shell_t: bool,
    timeout: Duration,
    max_bytes: usize,
) -> Result<(std::process::ExitStatus, Vec<u8>, Vec<u8>, bool), String> {
    if use_shell_t {
        run_adb_raw_timeout(
            adb,
            &["-s", serial, "shell", "-T", shell_cmd],
            timeout,
            max_bytes,
        )
        .await
    } else {
        run_adb_raw_timeout(
            adb,
            &["-s", serial, "exec-out", shell_cmd],
            timeout,
            max_bytes,
        )
        .await
    }
}

/// 标准 PNG 魔数头与前缀噪音扫描上限（兼容部分 ROM `app_process` 在 stdout 开头打印 Warning）。
const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const PNG_MAGIC_SCAN_CAP: usize = 8192;

/// 从可能包含前缀警告噪音的字节流前 8 KiB 内定位并返回纯净 PNG 切片。
fn extract_png_payload_slice(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.starts_with(PNG_MAGIC) {
        return Some(bytes);
    }
    let scan_end = bytes.len().min(PNG_MAGIC_SCAN_CAP);
    bytes[..scan_end]
        .windows(PNG_MAGIC.len())
        .position(|w| w == PNG_MAGIC)
        .map(|idx| &bytes[idx..])
}

/// 通过设备端 `ClipBridge to-png` 管道将 `source_cmd` 输出的图片转码为 PNG（兼容 HEIC/HEIF/AVIF）。
async fn transcode_device_image_to_png(
    adb: &Path,
    serial: &str,
    source_cmd: &str,
) -> Result<Vec<u8>, String> {
    let pipe_cmd = format!("{source_cmd} | {REMOTE_CMD_TO_PNG}");
    let (status, out, err, truncated) = run_adb_raw_timeout(
        adb,
        &["-s", serial, "shell", "-T", &pipe_cmd],
        Duration::from_secs(20),
        MAX_TRANSCODED_PNG_BYTES.saturating_add(1),
    )
    .await?;
    if truncated || out.len() > MAX_TRANSCODED_PNG_BYTES {
        return Err("ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE".to_string());
    }
    if !status.success() || out.is_empty() {
        let err_str = String::from_utf8_lossy(&err);
        let msg = format_clip_bridge_error("", &err_str);
        if msg.to_ascii_lowercase().contains("exceeds") {
            return Err("ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE".to_string());
        }
        return Err("ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED".to_string());
    }
    let Some(png_slice) = extract_png_payload_slice(&out) else {
        return Err("ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED".to_string());
    };
    if png_slice.len() == out.len() {
        Ok(out)
    } else {
        Ok(png_slice.to_vec())
    }
}

/// 从设备端读取剪贴板引用的图片内容、完成解码（必要时设备端转码）与 EXIF 方向校正。
async fn pull_android_clipboard_image(
    adb: &Path,
    serial: &str,
    img_ref: ClipImageRef,
    use_shell_t: bool,
) -> Result<PulledClipboardContent, String> {
    let uri = img_ref.uri.trim().to_string();
    let explicit_image = img_ref.explicit_image;
    let user_id = img_ref.user_id;
    let mut mime = img_ref.mime.trim().to_string();

    if let Err(e) = validate_clipboard_uri(&uri) {
        return if explicit_image {
            Err(format!("ERR_CODE:CLIPBOARD_IMAGE_READ_FAILED|{e}"))
        } else {
            Ok(PulledClipboardContent::Text(uri))
        };
    }

    let lower_uri = uri.to_ascii_lowercase();
    let (raw_bytes, source_cmd, err_detail) = if lower_uri.starts_with("file://") {
        let file_path = match parse_safe_file_uri(&uri) {
            Ok(p) => p,
            Err(e) => {
                return if explicit_image {
                    Err(format!("ERR_CODE:CLIPBOARD_IMAGE_READ_FAILED|{e}"))
                } else {
                    Ok(PulledClipboardContent::Text(uri))
                };
            }
        };
        if !explicit_image && !has_image_file_extension(&file_path) {
            return Ok(PulledClipboardContent::Text(uri));
        }
        let cmd = build_file_cat_cmd(&file_path);
        let (status, out, err, truncated) = run_adb_binary_cmd(
            adb,
            serial,
            &cmd,
            use_shell_t,
            Duration::from_secs(15),
            MAX_CLIPBOARD_IMAGE_BYTES.saturating_add(1),
        )
        .await?;
        if truncated || out.len() > MAX_CLIPBOARD_IMAGE_BYTES {
            return Err("ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE".to_string());
        }
        let err_str = String::from_utf8_lossy(&err).trim().to_string();
        if !status.success() || out.is_empty() {
            return if explicit_image {
                if is_image_access_denied_text(&err_str) {
                    Err("ERR_CODE:CLIPBOARD_IMAGE_ACCESS_DENIED".to_string())
                } else {
                    Err(format!("ERR_CODE:CLIPBOARD_IMAGE_READ_FAILED|{err_str}"))
                }
            } else {
                Ok(PulledClipboardContent::Text(uri))
            };
        }
        (out, cmd, err_str)
    } else if lower_uri.starts_with("content://") {
        if !explicit_image {
            let q_uri = shell_single_quote(&uri);
            let gettype_cmd = if user_id >= 0 {
                format!("content gettype --user {user_id} --uri {q_uri}")
            } else {
                format!("content gettype --uri {q_uri}")
            };
            if let Ok((_, gt_out, _, _)) = run_adb_raw_timeout(
                adb,
                &["-s", serial, "shell", &gettype_cmd],
                Duration::from_secs(5),
                16 * 1024,
            )
            .await
            {
                let gt_str = String::from_utf8_lossy(&gt_out);
                if let Some(detected) = parse_content_gettype_output(&gt_str) {
                    if !detected.to_ascii_lowercase().starts_with("image/") {
                        return Ok(PulledClipboardContent::Text(uri));
                    }
                    mime = detected;
                }
            }
        }

        let read_cmd = build_content_read_cmd(&uri, user_id);
        let (status, out, err, truncated) = run_adb_binary_cmd(
            adb,
            serial,
            &read_cmd,
            use_shell_t,
            Duration::from_secs(15),
            MAX_CLIPBOARD_IMAGE_BYTES.saturating_add(1),
        )
        .await?;
        if truncated || out.len() > MAX_CLIPBOARD_IMAGE_BYTES {
            return Err("ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE".to_string());
        }

        let mut combined_err = String::from_utf8_lossy(&err).trim().to_string();
        let read_failed =
            !status.success() || out.is_empty() || looks_like_text_error_payload(&out);
        if !read_failed {
            (out, read_cmd, combined_err)
        } else {
            if combined_err.is_empty() && !out.is_empty() && out.len() <= 1024 {
                combined_err = String::from_utf8_lossy(&out).trim().to_string();
            }
            // 对 MediaStore URI 做一次 `_data` 路径兜底读取
            let mut fallback: Option<(Vec<u8>, String)> = None;
            if is_media_provider_uri(&uri) {
                let q_uri = shell_single_quote(&uri);
                let query_cmd = if user_id >= 0 {
                    format!("content query --user {user_id} --uri {q_uri} --projection _data")
                } else {
                    format!("content query --uri {q_uri} --projection _data")
                };
                if let Ok((q_status, q_out, _, _)) = run_adb_raw_timeout(
                    adb,
                    &["-s", serial, "shell", &query_cmd],
                    Duration::from_secs(5),
                    32 * 1024,
                )
                .await
                    && q_status.success()
                {
                    let q_str = String::from_utf8_lossy(&q_out);
                    if let Some(raw_path) = parse_media_query_data_path(&q_str)
                        && let Ok(safe_path) = validate_safe_device_file_path(&raw_path)
                    {
                        let cat_cmd = build_file_cat_cmd(&safe_path);
                        let (c_status, c_out, c_err, c_trunc) = run_adb_binary_cmd(
                            adb,
                            serial,
                            &cat_cmd,
                            use_shell_t,
                            Duration::from_secs(15),
                            MAX_CLIPBOARD_IMAGE_BYTES.saturating_add(1),
                        )
                        .await?;
                        if c_trunc || c_out.len() > MAX_CLIPBOARD_IMAGE_BYTES {
                            return Err("ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE".to_string());
                        }
                        if c_status.success() && !c_out.is_empty() {
                            fallback = Some((c_out, cat_cmd));
                        } else {
                            let c_err_str = String::from_utf8_lossy(&c_err).trim().to_string();
                            if !c_err_str.is_empty() {
                                combined_err = c_err_str;
                            }
                        }
                    }
                }
            }

            if let Some((fb_bytes, fb_cmd)) = fallback {
                (fb_bytes, fb_cmd, combined_err)
            } else if explicit_image {
                if is_image_access_denied_text(&combined_err) {
                    return Err("ERR_CODE:CLIPBOARD_IMAGE_ACCESS_DENIED".to_string());
                }
                return Err(format!(
                    "ERR_CODE:CLIPBOARD_IMAGE_READ_FAILED|{combined_err}"
                ));
            } else {
                return Ok(PulledClipboardContent::Text(uri));
            }
        }
    } else {
        return Ok(PulledClipboardContent::Text(uri));
    };

    // 仅拷贝头部 512 字节用于失败后的错误文本/魔数探测，避免主路径克隆整张 20 MiB 图片
    let header_probe = raw_bytes[..raw_bytes.len().min(512)].to_vec();
    let decode_res = tokio::task::spawn_blocking(move || decode_clipboard_image_rgba(&raw_bytes))
        .await
        .map_err(|e| format!("Clipboard image decode task failed: {e}"))?;

    match decode_res {
        Ok((width, height, rgba, detected_mime)) => Ok(PulledClipboardContent::Image {
            width,
            height,
            rgba,
            mime: detected_mime.or_else(|| (!mime.is_empty()).then_some(mime)),
        }),
        Err(e) if e == "ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE" => Err(e),
        Err(_) => {
            if use_shell_t && should_try_device_transcode(&header_probe, &mime, explicit_image) {
                match transcode_device_image_to_png(adb, serial, &source_cmd).await {
                    Ok(png_bytes) => {
                        let png_decode = tokio::task::spawn_blocking(move || {
                            decode_clipboard_image_rgba(&png_bytes)
                        })
                        .await
                        .map_err(|e| format!("Clipboard image decode task failed: {e}"))?;
                        match png_decode {
                            Ok((width, height, rgba, _)) => {
                                return Ok(PulledClipboardContent::Image {
                                    width,
                                    height,
                                    rgba,
                                    mime: Some("image/png".to_string()),
                                });
                            }
                            Err(e) if e == "ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE" => {
                                return Err(e);
                            }
                            Err(_) => {}
                        }
                    }
                    Err(e) if e == "ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE" => return Err(e),
                    Err(_) => {}
                }
            }
            if !explicit_image {
                return Ok(PulledClipboardContent::Text(uri));
            }
            let text_probe = if looks_like_text_error_payload(&header_probe) {
                String::from_utf8_lossy(&header_probe).to_string()
            } else {
                err_detail
            };
            if is_image_access_denied_text(&text_probe) {
                Err("ERR_CODE:CLIPBOARD_IMAGE_ACCESS_DENIED".to_string())
            } else {
                Err("ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED".to_string())
            }
        }
    }
}

/// 通过 `ClipBridge` 读取 Android 设备剪贴板内容（自动识别文本与图片）。
pub(super) async fn pull_android_clipboard(
    state: &AppState,
    serial: &str,
) -> Result<PulledClipboardContent, String> {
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
    if !first_out.contains(CLIP_B64_START)
        && !first_out.contains(CLIP_IMG_START)
        && is_missing_dex_error(&first_out, &first_err)
    {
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

    match parse_clip_get_output(&out_bytes, &err_bytes)? {
        ClipGetParsed::Text(text) => {
            if text.is_empty() {
                return Ok(PulledClipboardContent::Empty);
            }
            check_clipboard_binder_limit(&text, "Device")?;
            Ok(PulledClipboardContent::Text(text))
        }
        ClipGetParsed::ImageRef(img_ref) => {
            pull_android_clipboard_image(&adb, serial, img_ref, use_shell_t).await
        }
    }
}

/// 读取设备剪贴板内容（自动识别文本或图片）并直接写入电脑系统剪贴板。
#[tauri::command]
pub async fn adb_pull_device_clipboard(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<DeviceClipboardPullResult, String> {
    use super::driver::DevicePlatformDriver;
    let (drv, id) = super::driver::PlatformDriver::resolve(&state, &serial)?;
    match drv.pull_clipboard(&state, &id).await? {
        PulledClipboardContent::Empty => Ok(DeviceClipboardPullResult {
            kind: "empty".to_string(),
            text: String::new(),
            image_width: None,
            image_height: None,
            image_mime: None,
        }),
        PulledClipboardContent::Text(text) => {
            write_host_clipboard_text(text.clone()).await?;
            Ok(DeviceClipboardPullResult {
                kind: "text".to_string(),
                text,
                image_width: None,
                image_height: None,
                image_mime: None,
            })
        }
        PulledClipboardContent::Image {
            width,
            height,
            rgba,
            mime,
        } => {
            write_host_clipboard_image(width, height, rgba).await?;
            Ok(DeviceClipboardPullResult {
                kind: "image".to_string(),
                text: String::new(),
                image_width: Some(width),
                image_height: Some(height),
                image_mime: mime,
            })
        }
    }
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
    drv.push_clipboard_text(&state, &id, &text).await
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
            ClipGetParsed::Text(sample_text.to_string())
        );

        let empty = format!("{CLIP_B64_START}{CLIP_B64_END}\n");
        assert_eq!(
            parse_clip_get_output(empty.as_bytes(), b"").unwrap(),
            ClipGetParsed::Text(String::new())
        );

        let img_json = r#"{"uri":"content://media/external/images/media/42","mime":"image/jpeg","userId":0,"explicitImage":true}"#;
        let img_b64 = BASE64.encode(img_json.as_bytes());
        let img_stdout = format!("noise\r\n{CLIP_IMG_START}{img_b64}\r\n{CLIP_IMG_END}\r\n");
        assert_eq!(
            parse_clip_get_output(img_stdout.as_bytes(), b"").unwrap(),
            ClipGetParsed::ImageRef(ClipImageRef {
                uri: "content://media/external/images/media/42".to_string(),
                mime: "image/jpeg".to_string(),
                user_id: 0,
                explicit_image: true,
            })
        );

        let denied = b"__CLIP_ERR__:SecurityException: READ_CLIPBOARD denied\n";
        let err = parse_clip_get_output(b"", denied).unwrap_err();
        assert_eq!(err, "ERR_CODE:CLIPBOARD_ACCESS_DENIED");
    }

    #[test]
    fn validates_clipboard_uris_and_file_paths() {
        assert!(validate_clipboard_uri("content://media/external/images/media/1").is_ok());
        assert!(validate_clipboard_uri("content://bad\nuri").is_err());
        assert!(validate_clipboard_uri("").is_err());

        assert_eq!(
            parse_safe_file_uri("file:///sdcard/DCIM/%E7%9B%B8%E7%89%87%201.jpg").unwrap(),
            "/sdcard/DCIM/相片 1.jpg"
        );
        assert_eq!(
            parse_safe_file_uri("file://localhost/sdcard/a.png?v=1").unwrap(),
            "/sdcard/a.png"
        );
        assert!(parse_safe_file_uri("file:///sdcard/../etc/passwd").is_err());
        assert!(parse_safe_file_uri("file:///dev/zero").is_err());
        assert!(parse_safe_file_uri("file:///proc/self/mem").is_err());
        assert!(parse_safe_file_uri("file:///sys/class/a").is_err());
        assert!(parse_safe_file_uri("file:///sdcard/bad%00.png").is_err());
    }

    #[test]
    fn parses_content_gettype_and_media_query_outputs() {
        assert_eq!(
            parse_content_gettype_output("Result: image/heic\r\n").as_deref(),
            Some("image/heic")
        );
        assert_eq!(parse_content_gettype_output("Result: null\n"), None);
        assert_eq!(
            parse_media_query_data_path(
                "Row: 0 _data=/storage/emulated/0/Pictures/Screenshots/shot.png\n"
            )
            .as_deref(),
            Some("/storage/emulated/0/Pictures/Screenshots/shot.png")
        );
        assert!(looks_like_text_error_payload(
            b"Error while accessing provider:media"
        ));
        assert!(!looks_like_text_error_payload(
            b"\x89PNG\r\n\x1a\n\x00\x00\x00"
        ));
        assert!(is_iso_bmff_header(
            b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00"
        ));
    }

    #[test]
    fn decodes_supported_clipboard_images_and_rejects_invalid_bytes() {
        let mut png_bytes = Vec::new();
        let img = image::RgbaImage::from_pixel(2, 3, image::Rgba([255, 0, 128, 255]));
        img.write_to(
            &mut std::io::Cursor::new(&mut png_bytes),
            image::ImageFormat::Png,
        )
        .unwrap();
        let (w, h, rgba, mime) = decode_clipboard_image_rgba(&png_bytes).unwrap();
        assert_eq!((w, h), (2, 3));
        assert_eq!(rgba.len(), 2 * 3 * 4);
        assert_eq!(mime.as_deref(), Some("image/png"));

        let mut webp_bytes = Vec::new();
        img.write_to(
            &mut std::io::Cursor::new(&mut webp_bytes),
            image::ImageFormat::WebP,
        )
        .unwrap();
        let (ww, wh, _, wmime) = decode_clipboard_image_rgba(&webp_bytes).unwrap();
        assert_eq!((ww, wh), (2, 3));
        assert_eq!(wmime.as_deref(), Some("image/webp"));

        assert_eq!(
            decode_clipboard_image_rgba(b"not an image").unwrap_err(),
            "ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED"
        );

        let mut noisy = b"WARNING: linker noise\r\n".to_vec();
        noisy.extend_from_slice(&png_bytes);
        assert_eq!(
            extract_png_payload_slice(&noisy),
            Some(png_bytes.as_slice())
        );
        assert_eq!(extract_png_payload_slice(b"WARNING: no png here"), None);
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
