//! iOS 虚拟文件系统适配器（基于纯 Rust `idevice` 的 `afc`、`house_arrest` 与 `crashreportcopymobile`）。
//!
//! 将 iOS 设备常见的免提权文件访问面统一映射为 Device Explorer 兼容的虚拟目录树：
//! - `/CrashReports`：系统与用户应用崩溃报告（`.ips` / `.crash`，列举根目录时尽力触发 `flush_reports`）；
//! - `/Apps/<bundle_id>`：用户已安装应用沙盒（优先 `VendContainer`，回退 `VendDocuments`）；
//! - `/Media`：设备公共媒体目录（`com.apple.afc`）。
//!
//! # 资源与安全边界
//! - 所有路径严格校验并拒绝控制字符、反斜杠与 `..` 目录穿越段；
//! - `AfcClient::open` 返回的句柄在 drop 时不会发送 `FileClose`，每次读写完毕后无论成功或失败均显式 `close()`；
//! - 异步函数内绝不跨 `.await` 持有大栈数组，单次传输受 256 MiB / 500 文件上限保护。

use super::{
    IosDeviceCache, build_provider, fetch_ios_app_index, find_usbmuxd_device,
    is_device_locked_idevice_error, is_pairing_or_trust_idevice_error, is_valid_ios_udid,
};
use crate::models::{DeviceFileEntry, DeviceFilePreview};
use idevice::IdeviceService;
use idevice::provider::UsbmuxdProvider;
use idevice::services::afc::AfcClient;
use idevice::services::afc::opcode::AfcFopenMode;
use idevice::services::crashreportcopymobile::{CrashReportCopyMobileClient, flush_reports};
use idevice::services::house_arrest::HouseArrestClient;
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 常规 AFC 操作超时。
const AFC_OP_TIMEOUT: Duration = Duration::from_secs(12);
/// 文件传输超时。
const AFC_TRANSFER_TIMEOUT: Duration = Duration::from_secs(60);
/// 刷新崩溃报告超时（尽力而为，失败不阻断目录列举）。
const CRASH_FLUSH_TIMEOUT: Duration = Duration::from_millis(2500);
/// 单文件或整目录拉取/上传字节上限（256 MiB）。
const MAX_TRANSFER_BYTES: u64 = 256 * 1024 * 1024;
/// 目录递归拉取最大文件数上限。
const MAX_PULL_FILES: usize = 500;
/// `.plist` 自动二进制转 XML 预览的最大体积（2 MiB）。
const MAX_PLIST_PREVIEW_BYTES: usize = 2 * 1024 * 1024;
/// `bplist00` 转 XML 输出硬上限（4 MiB，防止 DAG 共享引用引发内存放大）。
const MAX_PLIST_XML_BYTES: usize = 4 * 1024 * 1024;
/// 目录列举最大返回条目数（防止数千文件 `/Media/DCIM` 长时间阻塞）。
const MAX_IOS_LIST_ENTRIES: usize = 2000;
/// 目录列举总超时。
const IOS_LIST_TOTAL_TIMEOUT: Duration = Duration::from_secs(15);
/// 目录递归拉取最大深度。
const MAX_PULL_DEPTH: usize = 32;
/// 分块读/写缓冲区大小（1 MiB 堆分配，兼容 Windows 1 MiB 栈上限）。
const IO_CHUNK_BYTES: usize = 1024 * 1024;
/// 递归拉取目录的最大子目录数上限。
const MAX_PULL_DIRS: usize = 500;
/// 操作未超时时关闭 AFC 文件句柄的保护超时。
const AFC_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

/// iOS 虚拟路径解析结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum IosVirtualTarget {
    /// 虚拟根目录 `/`，展示 `/CrashReports`、`/Apps`、`/Media`。
    Root,
    /// `/CrashReports` 挂载点下的相对路径（以 `/` 开头）。
    CrashReports(String),
    /// `/Apps` 虚拟目录，列出用户已安装应用的 Bundle ID。
    AppsRoot,
    /// `/Apps/<bundle_id>` 应用沙盒挂载点下的相对路径（以 `/` 开头）。
    AppSandbox { bundle_id: String, rel: String },
    /// `/Media` 公共媒体挂载点下的相对路径（以 `/` 开头）。
    Media(String),
}

impl IosVirtualTarget {
    /// 返回挂载点类别标识，用于拦截跨挂载点重命名。
    fn mount_key(&self) -> Option<String> {
        match self {
            Self::Root | Self::AppsRoot => None,
            Self::CrashReports(_) => Some("crash".to_string()),
            Self::AppSandbox { bundle_id, .. } => Some(format!("app:{bundle_id}")),
            Self::Media(_) => Some("media".to_string()),
        }
    }

    /// 返回该路径在 AFC 服务内部使用的相对路径（以 `/` 开头）。
    fn afc_rel_path(&self) -> Option<&str> {
        match self {
            Self::Root | Self::AppsRoot => None,
            Self::CrashReports(rel) | Self::Media(rel) | Self::AppSandbox { rel, .. } => {
                Some(rel.as_str())
            }
        }
    }

    /// 返回规范化后的 iOS 虚拟路径（统一前导 `/`、无重复 `/` 与 `.`），避免用户输入非规范路径破坏前端树。
    pub(crate) fn canonical_virtual_path(&self) -> String {
        let format_mount = |mount: &str, rel: &str| {
            if rel == "/" {
                mount.to_string()
            } else {
                format!("{mount}{rel}")
            }
        };
        match self {
            Self::Root => "/".to_string(),
            Self::AppsRoot => "/Apps".to_string(),
            Self::CrashReports(rel) => format_mount("/CrashReports", rel),
            Self::Media(rel) => format_mount("/Media", rel),
            Self::AppSandbox { bundle_id, rel } => format_mount(&format!("/Apps/{bundle_id}"), rel),
        }
    }
}

/// 裁去截断缓冲尾部残留的不完整 UTF-8 多字节序列，防止产生 `\u{FFFD}`。
fn trim_incomplete_utf8_tail(data: &mut Vec<u8>) {
    let len = data.len();
    let check_start = len.saturating_sub(4);
    for i in (check_start..len).rev() {
        let b = data[i];
        if (b & 0xC0) == 0x80 {
            continue;
        }
        let expected = if b < 0x80 {
            1
        } else if (b & 0xE0) == 0xC0 {
            2
        } else if (b & 0xF0) == 0xE0 {
            3
        } else if (b & 0xF8) == 0xF0 {
            4
        } else {
            return;
        };
        if len - i < expected {
            data.truncate(i);
        }
        return;
    }
}

/// 校验 iOS Bundle ID 白名单（非空、不以 `-` 开头、仅允许 ASCII 字母数字、`.`、`-`、`_`）。
fn is_valid_bundle_id(bundle_id: &str) -> bool {
    !bundle_id.is_empty()
        && bundle_id.len() <= 255
        && !bundle_id.starts_with('-')
        && bundle_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

/// 解析并校验 iOS 虚拟路径，拒绝控制字符、反斜杠与 `..` 目录穿越。
pub(crate) fn parse_ios_virtual_path(path: &str) -> Result<IosVirtualTarget, String> {
    if path.contains('\\') || path.chars().any(|c| c.is_control()) {
        return Err(format!("ERR_CODE:IOS_INVALID_PATH|{path}"));
    }
    let mut segments: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("ERR_CODE:IOS_PATH_TRAVERSAL|{path}"));
        }
        segments.push(seg);
    }

    if segments.is_empty() {
        return Ok(IosVirtualTarget::Root);
    }
    let join_rel = |rest: &[&str]| -> String {
        if rest.is_empty() {
            "/".to_string()
        } else {
            format!("/{}", rest.join("/"))
        }
    };

    match segments[0] {
        "CrashReports" => Ok(IosVirtualTarget::CrashReports(join_rel(&segments[1..]))),
        "Apps" => {
            if segments.len() == 1 {
                Ok(IosVirtualTarget::AppsRoot)
            } else {
                let bundle_id = segments[1];
                if !is_valid_bundle_id(bundle_id) {
                    return Err(format!("ERR_CODE:IOS_INVALID_BUNDLE_ID|{bundle_id}"));
                }
                Ok(IosVirtualTarget::AppSandbox {
                    bundle_id: bundle_id.to_string(),
                    rel: join_rel(&segments[2..]),
                })
            }
        }
        "Media" => Ok(IosVirtualTarget::Media(join_rel(&segments[1..]))),
        _ => Err(format!("Unsupported iOS virtual path: {path}")),
    }
}

/// 判断目标是否为禁止重命名或删除的虚拟根/挂载点根目录。
pub(crate) fn is_protected_virtual_path(target: &IosVirtualTarget) -> bool {
    match target {
        IosVirtualTarget::Root | IosVirtualTarget::AppsRoot => true,
        IosVirtualTarget::CrashReports(rel)
        | IosVirtualTarget::Media(rel)
        | IosVirtualTarget::AppSandbox { rel, .. } => rel == "/",
    }
}

/// 拼接虚拟父路径与子项名称。
fn join_virtual_path(parent: &str, name: &str) -> String {
    let trimmed = parent.trim_end_matches('/');
    if trimmed.is_empty() {
        format!("/{name}")
    } else {
        format!("{trimmed}/{name}")
    }
}

/// 构造虚拟目录条目。
fn virtual_dir_entry(parent: &str, name: &str) -> DeviceFileEntry {
    DeviceFileEntry {
        name: name.to_string(),
        path: join_virtual_path(parent, name),
        is_dir: true,
        is_symlink: false,
        link_target: None,
        permissions: "drwxr-xr-x".to_string(),
        size: 0,
        modified: String::new(),
    }
}

/// 将 AFC 的 `st_ifmt` 映射为简化 Unix 权限字符串。
fn format_afc_permissions(st_ifmt: &str) -> String {
    match st_ifmt {
        "S_IFDIR" => "drwxr-xr-x".to_string(),
        "S_IFLNK" => "lrwxr-xr-x".to_string(),
        _ => "-rw-r--r--".to_string(),
    }
}

/// 受字节上限保护的写入器，用于防止 `bplist00` 展开为 XML 时发生无界内存放大。
struct LimitedWriter {
    buf: Vec<u8>,
    max_bytes: usize,
    exceeded: bool,
}

impl std::io::Write for LimitedWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if self.buf.len().saturating_add(data.len()) > self.max_bytes {
            self.exceeded = true;
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "output exceeds size limit",
            ));
        }
        self.buf.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// 将 `.plist` 二进制数据（`bplist00`）解码为受 4 MiB 上限约束的可读 XML 文本。
pub(crate) fn decode_bplist_if_plist(path: &str, bytes: &[u8]) -> Option<String> {
    let is_plist = path
        .rsplit('.')
        .next()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("plist"));
    if !is_plist || !bytes.starts_with(b"bplist00") {
        return None;
    }
    let val = plist::Value::from_reader(std::io::Cursor::new(bytes)).ok()?;
    let mut writer = LimitedWriter {
        buf: Vec::with_capacity(bytes.len().min(64 * 1024)),
        max_bytes: MAX_PLIST_XML_BYTES,
        exceeded: false,
    };
    let res = plist::to_writer_xml(&mut writer, &val);
    if res.is_err() || writer.exceeded {
        return None;
    }
    String::from_utf8(writer.buf).ok()
}

/// 根据已校验的 UDID 查找设备并构造连接提供者（强制校验平台权限与开关）。
async fn provider_for_udid(cache: &IosDeviceCache, udid: &str) -> Result<UsbmuxdProvider, String> {
    cache.ensure_allowed()?;
    if !is_valid_ios_udid(udid) {
        return Err(format!("ERR_CODE:IOS_INVALID_UDID|{udid}"));
    }
    let dev = find_usbmuxd_device(cache, udid).await?;
    Ok(build_provider(&dev))
}

/// 建立指定虚拟挂载点对应的 [`AfcClient`] 连接。
async fn connect_afc_for_target(
    provider: &UsbmuxdProvider,
    target: &IosVirtualTarget,
) -> Result<AfcClient, String> {
    match target {
        IosVirtualTarget::Root | IosVirtualTarget::AppsRoot => {
            Err("Virtual root does not map to a single AFC service".to_string())
        }
        IosVirtualTarget::CrashReports(_) => tokio::time::timeout(
            AFC_OP_TIMEOUT,
            CrashReportCopyMobileClient::connect(provider),
        )
        .await
        .map_err(|_| "Timed out connecting to iOS crash reports service".to_string())?
        .map(|c| c.to_afc_client())
        .map_err(|e| {
            if is_device_locked_idevice_error(&e) {
                "ERR_CODE:IOS_LOCKED".to_string()
            } else if is_pairing_or_trust_idevice_error(&e) {
                "ERR_CODE:IOS_UNTRUSTED".to_string()
            } else {
                format!("Failed to open iOS crash reports: {e}")
            }
        }),
        IosVirtualTarget::Media(_) => {
            tokio::time::timeout(AFC_OP_TIMEOUT, AfcClient::connect(provider))
                .await
                .map_err(|_| "Timed out connecting to iOS AFC media service".to_string())?
                .map_err(|e| {
                    if is_device_locked_idevice_error(&e) {
                        "ERR_CODE:IOS_LOCKED".to_string()
                    } else if is_pairing_or_trust_idevice_error(&e) {
                        "ERR_CODE:IOS_UNTRUSTED".to_string()
                    } else {
                        format!("Failed to open iOS Media directory: {e}")
                    }
                })
        }
        IosVirtualTarget::AppSandbox { bundle_id, .. } => {
            // 优先挂载完整容器（Debuggable 开发包），仅非致命权限/沙盒错误时回退 Documents，避免锁屏/超时双倍等待
            let container_res = tokio::time::timeout(AFC_OP_TIMEOUT, async {
                let client = HouseArrestClient::connect(provider).await?;
                client.vend_container(bundle_id.as_str()).await
            })
            .await;
            match container_res {
                Ok(Ok(afc)) => return Ok(afc),
                Err(_) => return Err("ERR_CODE:IOS_OPERATION_TIMEOUT|sandbox".to_string()),
                Ok(Err(e)) if is_device_locked_idevice_error(&e) => {
                    return Err("ERR_CODE:IOS_LOCKED".to_string());
                }
                Ok(Err(e)) if is_pairing_or_trust_idevice_error(&e) => {
                    return Err("ERR_CODE:IOS_UNTRUSTED".to_string());
                }
                Ok(Err(idevice::IdeviceError::DeviceNotFound)) => {
                    return Err("ERR_CODE:IOS_DEVICE_NOT_CONNECTED".to_string());
                }
                Ok(Err(_)) => {}
            }
            let docs_res = tokio::time::timeout(AFC_OP_TIMEOUT, async {
                let client = HouseArrestClient::connect(provider).await?;
                client.vend_documents(bundle_id.as_str()).await
            })
            .await;
            match docs_res {
                Ok(Ok(afc)) => Ok(afc),
                Err(_) => Err("ERR_CODE:IOS_OPERATION_TIMEOUT|sandbox".to_string()),
                Ok(Err(e)) if is_device_locked_idevice_error(&e) => {
                    Err("ERR_CODE:IOS_LOCKED".to_string())
                }
                Ok(Err(e)) if is_pairing_or_trust_idevice_error(&e) => {
                    Err("ERR_CODE:IOS_UNTRUSTED".to_string())
                }
                _ => Err(format!("ERR_CODE:IOS_SANDBOX_UNAVAILABLE|{bundle_id}")),
            }
        }
    }
}

/// 列出 iOS 虚拟目录内容。
pub async fn ios_fs_list(
    cache: &IosDeviceCache,
    udid: &str,
    path: &str,
) -> Result<Vec<DeviceFileEntry>, String> {
    cache.ensure_allowed()?;
    let target = parse_ios_virtual_path(path)?;
    match &target {
        IosVirtualTarget::Root => Ok(vec![
            virtual_dir_entry("/", "CrashReports"),
            virtual_dir_entry("/", "Apps"),
            virtual_dir_entry("/", "Media"),
        ]),
        IosVirtualTarget::AppsRoot => {
            let idx = fetch_ios_app_index(cache, udid).await?;
            Ok(idx
                .user_bundle_ids
                .into_iter()
                .map(|bundle| virtual_dir_entry("/Apps", &bundle))
                .collect())
        }
        IosVirtualTarget::CrashReports(rel)
        | IosVirtualTarget::Media(rel)
        | IosVirtualTarget::AppSandbox { rel, .. } => {
            let provider = provider_for_udid(cache, udid).await?;
            let is_crash_mount = matches!(target, IosVirtualTarget::CrashReports(_));
            if is_crash_mount && rel == "/" {
                let _ = tokio::time::timeout(CRASH_FLUSH_TIMEOUT, flush_reports(&provider)).await;
            }
            let canonical_parent = target.canonical_virtual_path();
            let mut afc = connect_afc_for_target(&provider, &target).await?;
            let names = match tokio::time::timeout(AFC_OP_TIMEOUT, afc.list_dir(rel.as_str())).await
            {
                Ok(Ok(names)) => names,
                Ok(Err(e)) => {
                    // 对齐 Android 契约：若对文件/指向文件的软链调用 list_dir，明确返回 "Not a directory" 供前端回退预览
                    if rel != "/"
                        && let Ok(Ok(info)) =
                            tokio::time::timeout(Duration::from_secs(3), afc.get_file_info(rel))
                                .await
                        && info.st_ifmt != "S_IFDIR"
                    {
                        return Err(format!("ERR_CODE:IOS_NOT_A_DIRECTORY|{canonical_parent}"));
                    }
                    return Err(format!("Failed to list iOS directory: {e}"));
                }
                Err(_) => return Err("ERR_CODE:IOS_OPERATION_TIMEOUT|list".to_string()),
            };

            let mut entries = Vec::with_capacity(names.len().min(MAX_IOS_LIST_ENTRIES));
            let list_deadline = tokio::time::Instant::now() + IOS_LIST_TOTAL_TIMEOUT;
            for name in names {
                if name == "." || name == ".." || name.is_empty() {
                    continue;
                }
                if name.contains('/') || name.contains('\\') || name.chars().any(|c| c.is_control())
                {
                    continue;
                }
                if entries.len() >= MAX_IOS_LIST_ENTRIES {
                    break;
                }
                if tokio::time::Instant::now() >= list_deadline {
                    return Err("ERR_CODE:IOS_OPERATION_TIMEOUT|list".to_string());
                }
                let child_rel = join_virtual_path(rel, &name);
                let info = match tokio::time::timeout(
                    Duration::from_secs(3),
                    afc.get_file_info(&child_rel),
                )
                .await
                {
                    Ok(Ok(info)) => info,
                    Ok(Err(_)) => continue,
                    // 单条传输超时会导致同一 AfcClient 的顺序响应帧失步，必须立即中止，严禁复用
                    Err(_) => return Err("ERR_CODE:IOS_OPERATION_TIMEOUT|stat".to_string()),
                };
                let is_dir = info.st_ifmt == "S_IFDIR";
                let is_symlink = info.st_ifmt == "S_IFLNK";
                entries.push(DeviceFileEntry {
                    name: name.clone(),
                    path: join_virtual_path(&canonical_parent, &name),
                    is_dir,
                    is_symlink,
                    link_target: info.st_link_target,
                    permissions: format_afc_permissions(&info.st_ifmt),
                    size: info.size as u64,
                    modified: info.modified.format("%Y-%m-%d %H:%M").to_string(),
                });
            }

            if is_crash_mount {
                // 崩溃报告按修改时间倒序排列，最新崩溃置顶
                entries.sort_by(|a, b| {
                    b.is_dir
                        .cmp(&a.is_dir)
                        .then_with(|| b.modified.cmp(&a.modified))
                        .then_with(|| {
                            a.name
                                .to_ascii_lowercase()
                                .cmp(&b.name.to_ascii_lowercase())
                        })
                });
            } else {
                entries.sort_by(|a, b| {
                    b.is_dir.cmp(&a.is_dir).then_with(|| {
                        a.name
                            .to_ascii_lowercase()
                            .cmp(&b.name.to_ascii_lowercase())
                    })
                });
            }
            Ok(entries)
        }
    }
}

/// 读取 iOS 文件预览（支持二进制 `.plist` 自动转 XML）。
pub async fn ios_fs_read_preview(
    cache: &IosDeviceCache,
    udid: &str,
    path: &str,
    limit: usize,
) -> Result<DeviceFilePreview, String> {
    cache.ensure_allowed()?;
    let target = parse_ios_virtual_path(path)?;
    let rel = target
        .afc_rel_path()
        .ok_or_else(|| "Cannot preview a virtual directory".to_string())?;
    let provider = provider_for_udid(cache, udid).await?;
    let mut afc = connect_afc_for_target(&provider, &target).await?;

    let info = tokio::time::timeout(AFC_OP_TIMEOUT, afc.get_file_info(rel))
        .await
        .map_err(|_| "Timed out stating iOS file".to_string())?
        .map_err(|e| format!("Failed to stat iOS file: {e}"))?;
    if info.st_ifmt == "S_IFDIR" {
        return Err("ERR_CODE:IOS_IS_A_DIRECTORY".to_string());
    }

    let is_plist = path
        .rsplit('.')
        .next()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("plist"));
    let read_cap = if is_plist && info.size <= MAX_PLIST_PREVIEW_BYTES {
        MAX_PLIST_PREVIEW_BYTES
    } else {
        limit.saturating_add(1)
    };

    let mut fd = tokio::time::timeout(AFC_OP_TIMEOUT, afc.open(rel, AfcFopenMode::RdOnly))
        .await
        .map_err(|_| "Timed out opening iOS file".to_string())?
        .map_err(|e| format!("Failed to open iOS file: {e}"))?;

    let canonical_path = target.canonical_virtual_path();
    let read_res = tokio::time::timeout(AFC_TRANSFER_TIMEOUT, async {
        let mut buf: Vec<u8> = Vec::with_capacity(read_cap.min(256 * 1024));
        while buf.len() < read_cap {
            let want = (read_cap - buf.len()).min(IO_CHUNK_BYTES);
            let chunk = fd.read_n(want).await?;
            if chunk.is_empty() {
                break;
            }
            buf.extend_from_slice(&chunk);
        }
        Ok::<Vec<u8>, idevice::IdeviceError>(buf)
    })
    .await;
    if read_res.is_ok() {
        let _ = tokio::time::timeout(AFC_CLOSE_TIMEOUT, fd.close()).await;
    }

    let mut data = read_res
        .map_err(|_| "Timed out reading iOS file".to_string())?
        .map_err(|e| format!("Failed to read iOS file: {e}"))?;

    let plist_xml = if is_plist && data.starts_with(b"bplist00") {
        let p_clone = canonical_path.clone();
        let d_clone = data.clone();
        tokio::task::spawn_blocking(move || decode_bplist_if_plist(&p_clone, &d_clone))
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    if let Some(xml) = plist_xml {
        let bytes_read = data.len();
        let truncated = xml.len() > limit;
        let mut content = xml;
        if truncated {
            let mut end = limit;
            while end > 0 && !content.is_char_boundary(end) {
                end -= 1;
            }
            content.truncate(end);
        }
        return Ok(DeviceFilePreview {
            path: canonical_path,
            content,
            truncated,
            is_binary: false,
            bytes_read,
        });
    }

    let truncated = data.len() > limit;
    if truncated {
        data.truncate(limit);
    }
    let bytes_read = data.len();
    let is_binary = data.iter().take(8192).any(|&b| b == 0);
    let content = if is_binary {
        String::new()
    } else {
        if truncated {
            trim_incomplete_utf8_tail(&mut data);
        }
        String::from_utf8_lossy(&data).into_owned()
    };

    Ok(DeviceFilePreview {
        path: canonical_path,
        content,
        truncated,
        is_binary,
        bytes_read,
    })
}

/// 单调递增序号，避免同一纳秒内并发拉取生成相同的临时 `.part` 文件名。
static IOS_PULL_SEQ: AtomicU64 = AtomicU64::new(0);

/// 在目标文件同级目录生成简短临时 `.part` 文件路径，兼顾原子替换与 Windows `MAX_PATH` 空间。
fn build_ios_pull_part_path(target_path: &Path) -> PathBuf {
    let parent = target_path.parent().unwrap_or_else(|| Path::new("."));
    let seq = IOS_PULL_SEQ.fetch_add(1, Ordering::Relaxed);
    let tag = ((SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos() as u64)
        ^ seq) as u32;
    parent.join(format!(".ls{tag:08x}.part"))
}

/// 将临时 `.part` 文件原子替换到目标路径（针对 Windows 杀毒软件/索引器短暂占用做最多 3 次短退避重试）。
async fn commit_ios_pull_part(part_path: &Path, target_path: &Path) -> Result<(), String> {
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
    let _ = tokio::fs::remove_file(part_path).await;
    Err(format!("Failed to finalize local file: {last_err}"))
}

/// 通过 AFC 流式拉取单个文件到本地路径（先写 `.part` 临时文件再原子替换），确保无论成败均释放设备端句柄。
async fn pull_single_afc_file(
    afc: &mut AfcClient,
    rel: &str,
    local_path: &Path,
    remaining_budget: &mut u64,
) -> Result<u64, String> {
    let info = tokio::time::timeout(AFC_OP_TIMEOUT, afc.get_file_info(rel))
        .await
        .map_err(|_| "Timed out stating iOS file".to_string())?
        .map_err(|e| format!("Failed to stat iOS file: {e}"))?;
    if info.st_ifmt == "S_IFDIR" {
        return Err("ERR_CODE:IOS_IS_A_DIRECTORY".to_string());
    }
    let size = info.size as u64;
    if info.st_ifmt == "S_IFREG" && size > *remaining_budget {
        return Err("ERR_CODE:IOS_TRANSFER_TOO_LARGE".to_string());
    }
    if let Some(parent) = local_path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("Failed to create local directory: {e}"))?;
    }

    let mut fd = tokio::time::timeout(AFC_OP_TIMEOUT, afc.open(rel, AfcFopenMode::RdOnly))
        .await
        .map_err(|_| "Timed out opening iOS file".to_string())?
        .map_err(|e| format!("Failed to open iOS file: {e}"))?;

    let part_path = build_ios_pull_part_path(local_path);
    let mut timed_out = false;
    let copy_res = async {
        let mut out = tokio::fs::File::create(&part_path)
            .await
            .map_err(|e| format!("Failed to create local file: {e}"))?;
        let mut written: u64 = 0;
        loop {
            let chunk =
                match tokio::time::timeout(AFC_TRANSFER_TIMEOUT, fd.read_n(IO_CHUNK_BYTES)).await {
                    Ok(Ok(c)) => c,
                    Ok(Err(e)) => return Err(format!("Failed to read iOS file: {e}")),
                    Err(_) => {
                        timed_out = true;
                        return Err("ERR_CODE:IOS_OPERATION_TIMEOUT|read".to_string());
                    }
                };
            if chunk.is_empty() {
                break;
            }
            written = written.saturating_add(chunk.len() as u64);
            if written > *remaining_budget {
                return Err("ERR_CODE:IOS_TRANSFER_TOO_LARGE".to_string());
            }
            out.write_all(&chunk)
                .await
                .map_err(|e| format!("Failed to write local file: {e}"))?;
        }
        out.flush()
            .await
            .map_err(|e| format!("Failed to flush local file: {e}"))?;
        // Windows `rename` 前必须先显式释放写入文件句柄
        drop(out);
        Ok::<u64, String>(written)
    }
    .await;
    if !timed_out {
        let _ = tokio::time::timeout(AFC_CLOSE_TIMEOUT, fd.close()).await;
    }

    let written = match copy_res {
        Ok(w) => w,
        Err(err) => {
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(err);
        }
    };
    commit_ios_pull_part(&part_path, local_path).await?;
    *remaining_budget = remaining_budget.saturating_sub(written);
    Ok(written)
}

/// 将 iOS 目录中的条目名称清洗为兼容 Windows / macOS / Linux 的安全文件名。
pub(crate) fn sanitize_ios_pull_name(name: &str) -> String {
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
    while cleaned.ends_with([' ', '.']) {
        cleaned.pop();
    }
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return "file".to_string();
    }
    let stem = cleaned
        .split_once('.')
        .map(|(s, _)| s.trim_end())
        .unwrap_or(&cleaned)
        .to_ascii_uppercase();
    let is_reserved = matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if is_reserved {
        format!("_{cleaned}")
    } else {
        cleaned
    }
}

/// 在当前目录已用集合（按小写不敏感比较）内生成不冲突的本地文件名，保留扩展名。
pub(crate) fn dedup_pull_filename(used_lower: &mut HashSet<String>, raw_name: &str) -> String {
    let base = sanitize_ios_pull_name(raw_name);
    if used_lower.insert(base.to_ascii_lowercase()) {
        return base;
    }
    let (stem, ext) = match base.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s, format!(".{e}")),
        _ => (base.as_str(), String::new()),
    };
    let mut idx: usize = 1;
    loop {
        let candidate = format!("{stem}_{idx}{ext}");
        if used_lower.insert(candidate.to_ascii_lowercase()) {
            return candidate;
        }
        idx += 1;
    }
}

/// 从 iOS 设备拉取文件或目录到本地 `dest_path`（受 256 MiB / 500 文件 / 32 层深度上限保护）。
pub async fn ios_fs_pull(
    cache: &IosDeviceCache,
    udid: &str,
    remote_path: &str,
    dest_path: PathBuf,
    is_dir: bool,
) -> Result<String, String> {
    cache.ensure_allowed()?;
    let target = parse_ios_virtual_path(remote_path)?;
    let rel = target
        .afc_rel_path()
        .ok_or_else(|| "Cannot download a virtual root directory".to_string())?;
    let provider = provider_for_udid(cache, udid).await?;
    let mut afc = connect_afc_for_target(&provider, &target).await?;
    let mut budget = MAX_TRANSFER_BYTES;

    crate::host::check_local_path_length(&dest_path)?;
    if !is_dir {
        pull_single_afc_file(&mut afc, rel, &dest_path, &mut budget).await?;
        return Ok(dest_path.to_string_lossy().to_string());
    }

    tokio::fs::create_dir_all(&dest_path)
        .await
        .map_err(|e| format!("Failed to create local directory: {e}"))?;
    let mut queue: VecDeque<(String, PathBuf, usize)> = VecDeque::new();
    queue.push_back((rel.to_string(), dest_path.clone(), 0));
    let mut pulled_files: usize = 0;
    let mut pulled_dirs: usize = 1;

    while let Some((cur_rel, cur_local, depth)) = queue.pop_front() {
        let names = tokio::time::timeout(AFC_OP_TIMEOUT, afc.list_dir(&cur_rel))
            .await
            .map_err(|_| "Timed out listing iOS directory".to_string())?
            .map_err(|e| format!("Failed to list iOS directory: {e}"))?;
        let mut used_lower: HashSet<String> = HashSet::new();
        for name in names {
            if name == "." || name == ".." || name.is_empty() {
                continue;
            }
            if name.contains('/') || name.contains('\\') || name.chars().any(|c| c.is_control()) {
                continue;
            }
            let child_rel = join_virtual_path(&cur_rel, &name);
            let local_name = dedup_pull_filename(&mut used_lower, &name);
            let child_local = cur_local.join(local_name);
            let info =
                match tokio::time::timeout(Duration::from_secs(3), afc.get_file_info(&child_rel))
                    .await
                {
                    Ok(Ok(info)) => info,
                    Ok(Err(_)) => continue,
                    // 超时会导致 AFC 顺序帧失步，必须立即中止返回错误
                    Err(_) => return Err("ERR_CODE:IOS_OPERATION_TIMEOUT|stat".to_string()),
                };
            if info.st_ifmt == "S_IFDIR" {
                if depth + 1 > MAX_PULL_DEPTH {
                    return Err(format!(
                        "iOS directory download exceeds maximum depth ({MAX_PULL_DEPTH})"
                    ));
                }
                pulled_dirs += 1;
                if pulled_dirs > MAX_PULL_DIRS {
                    return Err(format!(
                        "iOS directory download exceeds {MAX_PULL_DIRS} directories limit"
                    ));
                }
                crate::host::check_local_path_length(&child_local)?;
                tokio::fs::create_dir_all(&child_local)
                    .await
                    .map_err(|e| format!("Failed to create local directory: {e}"))?;
                queue.push_back((child_rel, child_local, depth + 1));
            } else if info.st_ifmt == "S_IFREG" {
                pulled_files += 1;
                if pulled_files > MAX_PULL_FILES {
                    return Err(format!(
                        "iOS directory download exceeds {MAX_PULL_FILES} files limit"
                    ));
                }
                crate::host::check_local_path_length(&child_local)?;
                pull_single_afc_file(&mut afc, &child_rel, &child_local, &mut budget).await?;
            }
        }
    }

    Ok(dest_path.to_string_lossy().to_string())
}

/// 将本地文件流式上传到 iOS 目标目录（先写入同目录隐藏临时文件再原子 `rename`，防中断损毁原文件）。
pub async fn ios_fs_push(
    cache: &IosDeviceCache,
    udid: &str,
    local_path: &str,
    remote_dir: &str,
) -> Result<String, String> {
    cache.ensure_allowed()?;
    let target = parse_ios_virtual_path(remote_dir)?;
    let dir_rel = target
        .afc_rel_path()
        .ok_or_else(|| "Cannot upload directly into a virtual root".to_string())?;
    let src_trimmed = local_path.trim();
    if src_trimmed.is_empty() || src_trimmed.starts_with('-') {
        return Err("Invalid local file path".to_string());
    }
    let src_path = PathBuf::from(src_trimmed);
    let meta = tokio::fs::metadata(&src_path)
        .await
        .map_err(|e| format!("Failed to stat local file: {e}"))?;
    if !meta.is_file() {
        return Err("Local path must be a regular file".to_string());
    }
    if meta.len() > MAX_TRANSFER_BYTES {
        return Err("ERR_CODE:IOS_TRANSFER_TOO_LARGE".to_string());
    }
    let file_name = src_path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| {
            !n.is_empty()
                && !n.contains('/')
                && !n.contains('\\')
                && !n.chars().any(|c| c.is_control())
        })
        .ok_or_else(|| "Invalid local file name".to_string())?;

    let remote_file_rel = join_virtual_path(dir_rel, file_name);
    let seq = IOS_PULL_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".logcat_push_{seq:08x}.tmp");
    let tmp_remote_rel = join_virtual_path(dir_rel, &tmp_name);
    let remote_virtual_full = join_virtual_path(&target.canonical_virtual_path(), file_name);
    let provider = provider_for_udid(cache, udid).await?;
    let mut afc = connect_afc_for_target(&provider, &target).await?;

    let (push_res, timed_out) = {
        let mut fd = tokio::time::timeout(
            AFC_OP_TIMEOUT,
            afc.open(&tmp_remote_rel, AfcFopenMode::WrOnly),
        )
        .await
        .map_err(|_| "Timed out opening remote iOS file for writing".to_string())?
        .map_err(|e| format!("Failed to open remote iOS file: {e}"))?;

        let mut timed_out = false;
        let push_res = async {
            let mut src = tokio::fs::File::open(&src_path)
                .await
                .map_err(|e| format!("Failed to open local file: {e}"))?;
            let mut buf = vec![0u8; IO_CHUNK_BYTES];
            let mut written_bytes: u64 = 0;
            loop {
                let n = src
                    .read(&mut buf)
                    .await
                    .map_err(|e| format!("Failed to read local file: {e}"))?;
                if n == 0 {
                    break;
                }
                written_bytes = written_bytes.saturating_add(n as u64);
                if written_bytes > MAX_TRANSFER_BYTES {
                    return Err("ERR_CODE:IOS_TRANSFER_TOO_LARGE".to_string());
                }
                match tokio::time::timeout(AFC_TRANSFER_TIMEOUT, fd.write_entire(&buf[..n])).await {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => return Err(format!("Failed to write iOS file: {e}")),
                    Err(_) => {
                        timed_out = true;
                        return Err("ERR_CODE:IOS_OPERATION_TIMEOUT|write".to_string());
                    }
                }
            }
            Ok::<(), String>(())
        }
        .await;
        if !timed_out {
            let _ = tokio::time::timeout(AFC_CLOSE_TIMEOUT, fd.close()).await;
        }
        (push_res, timed_out)
    };
    if let Err(err) = push_res {
        if !timed_out {
            let _ = tokio::time::timeout(AFC_CLOSE_TIMEOUT, afc.remove(&tmp_remote_rel)).await;
        }
        return Err(err);
    }

    let rename_res = tokio::time::timeout(
        AFC_OP_TIMEOUT,
        afc.rename(&tmp_remote_rel, &remote_file_rel),
    )
    .await;
    match rename_res {
        Ok(Ok(())) => Ok(remote_virtual_full),
        Ok(Err(e)) => {
            let _ = tokio::time::timeout(AFC_CLOSE_TIMEOUT, afc.remove(&tmp_remote_rel)).await;
            Err(format!("Failed to finalize uploaded iOS file: {e}"))
        }
        Err(_) => Err("Timed out finalizing uploaded iOS file".to_string()),
    }
}

/// 在 iOS 可写挂载点内创建目录。
pub async fn ios_fs_mkdir(
    cache: &IosDeviceCache,
    udid: &str,
    remote_path: &str,
) -> Result<(), String> {
    cache.ensure_allowed()?;
    let target = parse_ios_virtual_path(remote_path)?;
    if is_protected_virtual_path(&target) {
        return Err("Cannot create directory at virtual root".to_string());
    }
    let rel = target
        .afc_rel_path()
        .ok_or_else(|| "Cannot create directory at virtual root".to_string())?;
    let provider = provider_for_udid(cache, udid).await?;
    let mut afc = connect_afc_for_target(&provider, &target).await?;
    tokio::time::timeout(AFC_OP_TIMEOUT, afc.mk_dir(rel))
        .await
        .map_err(|_| "Timed out creating iOS directory".to_string())?
        .map_err(|e| format!("Failed to create iOS directory: {e}"))
}

/// 重命名 iOS 同一挂载点内的文件或目录。
pub async fn ios_fs_rename(
    cache: &IosDeviceCache,
    udid: &str,
    from_path: &str,
    to_path: &str,
) -> Result<(), String> {
    cache.ensure_allowed()?;
    let from_target = parse_ios_virtual_path(from_path)?;
    let to_target = parse_ios_virtual_path(to_path)?;
    if is_protected_virtual_path(&from_target) || is_protected_virtual_path(&to_target) {
        return Err("Refusing to rename protected iOS path".to_string());
    }
    if from_target.mount_key() != to_target.mount_key() {
        return Err("Cannot rename across different iOS mount points".to_string());
    }
    let from_rel = from_target
        .afc_rel_path()
        .ok_or_else(|| "Invalid source path".to_string())?;
    let to_rel = to_target
        .afc_rel_path()
        .ok_or_else(|| "Invalid destination path".to_string())?;
    if from_rel == to_rel {
        return Err("Source and destination paths are identical".to_string());
    }
    if to_rel.starts_with(&format!("{from_rel}/")) {
        return Err("Cannot move a directory into itself".to_string());
    }
    let provider = provider_for_udid(cache, udid).await?;
    let mut afc = connect_afc_for_target(&provider, &from_target).await?;
    // 禁止静默覆盖已存在的目标文件/目录（对齐 Android adb_fs_rename 行为）
    match tokio::time::timeout(Duration::from_secs(3), afc.get_file_info(to_rel)).await {
        Ok(Ok(_)) => return Err("Destination path already exists".to_string()),
        Ok(Err(_)) => {}
        Err(_) => return Err("Timed out checking destination path".to_string()),
    }
    tokio::time::timeout(AFC_OP_TIMEOUT, afc.rename(from_rel, to_rel))
        .await
        .map_err(|_| "Timed out renaming iOS entry".to_string())?
        .map_err(|e| format!("Failed to rename iOS entry: {e}"))
}

/// 删除 iOS 可写挂载点内的文件或目录。
pub async fn ios_fs_delete(
    cache: &IosDeviceCache,
    udid: &str,
    remote_path: &str,
    is_dir: bool,
) -> Result<(), String> {
    cache.ensure_allowed()?;
    let target = parse_ios_virtual_path(remote_path)?;
    if is_protected_virtual_path(&target) {
        return Err("Refusing to delete protected iOS path".to_string());
    }
    let rel = target
        .afc_rel_path()
        .ok_or_else(|| "Refusing to delete protected iOS path".to_string())?;
    let provider = provider_for_udid(cache, udid).await?;
    let mut afc = connect_afc_for_target(&provider, &target).await?;
    let op = async {
        if is_dir {
            afc.remove_all(rel).await
        } else {
            afc.remove(rel).await
        }
    };
    tokio::time::timeout(AFC_OP_TIMEOUT, op)
        .await
        .map_err(|_| "Timed out deleting iOS entry".to_string())?
        .map_err(|e| format!("Failed to delete iOS entry: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_ios_virtual_path_routes_and_rejects_traversal() {
        assert_eq!(parse_ios_virtual_path("/").unwrap(), IosVirtualTarget::Root);
        assert_eq!(
            parse_ios_virtual_path("/CrashReports").unwrap(),
            IosVirtualTarget::CrashReports("/".into())
        );
        assert_eq!(
            parse_ios_virtual_path("/CrashReports/MyApp-2026.ips").unwrap(),
            IosVirtualTarget::CrashReports("/MyApp-2026.ips".into())
        );
        assert_eq!(
            parse_ios_virtual_path("/Apps").unwrap(),
            IosVirtualTarget::AppsRoot
        );
        assert_eq!(
            parse_ios_virtual_path("/Apps/com.example.demo/Documents/app.db").unwrap(),
            IosVirtualTarget::AppSandbox {
                bundle_id: "com.example.demo".into(),
                rel: "/Documents/app.db".into()
            }
        );
        assert_eq!(
            parse_ios_virtual_path("/Media/DCIM").unwrap(),
            IosVirtualTarget::Media("/DCIM".into())
        );

        assert!(parse_ios_virtual_path("/Media/../etc/passwd").is_err());
        assert!(parse_ios_virtual_path("/Media\\foo").is_err());
        assert!(parse_ios_virtual_path("/Apps/-bad").is_err());
        assert!(parse_ios_virtual_path("/Unknown").is_err());
        assert!(parse_ios_virtual_path("/Media/bad\nname").is_err());
    }

    #[test]
    fn test_protected_virtual_paths() {
        assert!(is_protected_virtual_path(&IosVirtualTarget::Root));
        assert!(is_protected_virtual_path(&IosVirtualTarget::AppsRoot));
        assert!(is_protected_virtual_path(&IosVirtualTarget::CrashReports(
            "/".into()
        )));
        assert!(is_protected_virtual_path(&IosVirtualTarget::AppSandbox {
            bundle_id: "com.example.demo".into(),
            rel: "/".into()
        }));
        assert!(is_protected_virtual_path(&IosVirtualTarget::Media(
            "/".into()
        )));
        assert!(!is_protected_virtual_path(&IosVirtualTarget::AppSandbox {
            bundle_id: "com.example.demo".into(),
            rel: "/Documents".into()
        }));
        assert!(!is_protected_virtual_path(&IosVirtualTarget::CrashReports(
            "/MyApp.ips".into()
        )));
    }

    #[test]
    fn test_decode_bplist_if_plist_converts_binary_plist() {
        let mut dict = plist::Dictionary::new();
        dict.insert("apiEnv".into(), plist::Value::String("staging".into()));
        dict.insert("enabled".into(), plist::Value::Boolean(true));
        let mut bin = Vec::new();
        plist::to_writer_binary(&mut bin, &plist::Value::Dictionary(dict)).unwrap();
        assert!(bin.starts_with(b"bplist00"));

        let xml = decode_bplist_if_plist("/Apps/com.demo/Library/Preferences/a.plist", &bin)
            .expect("should decode bplist to XML");
        assert!(xml.contains("<key>apiEnv</key>"));
        assert!(xml.contains("<string>staging</string>"));
        assert!(decode_bplist_if_plist("/Apps/com.demo/notes.txt", &bin).is_none());
        assert!(decode_bplist_if_plist("/Apps/com.demo/a.plist", b"plain text").is_none());
    }

    #[test]
    fn test_sanitize_and_dedup_ios_pull_name_windows_safe() {
        assert_eq!(
            sanitize_ios_pull_name("App-2026-12-28-21:30:00.ips"),
            "App-2026-12-28-21_30_00.ips"
        );
        assert_eq!(
            sanitize_ios_pull_name("a<b>c?d*e|f.txt. "),
            "a_b_c_d_e_f.txt"
        );
        assert_eq!(sanitize_ios_pull_name("CON.txt"), "_CON.txt");
        assert_eq!(sanitize_ios_pull_name("CON .txt"), "_CON .txt");
        assert_eq!(sanitize_ios_pull_name("nul"), "_nul");
        assert_eq!(sanitize_ios_pull_name("..."), "file");

        use std::io::Write;
        let mut lw = LimitedWriter {
            buf: Vec::new(),
            max_bytes: 5,
            exceeded: false,
        };
        assert!(lw.write(b"1234").is_ok());
        assert!(lw.write(b"56").is_err());
        assert!(lw.exceeded);

        let mut used = HashSet::new();
        assert_eq!(dedup_pull_filename(&mut used, "Log:1.ips"), "Log_1.ips");
        assert_eq!(dedup_pull_filename(&mut used, "log_1.ips"), "log_1_1.ips");
    }

    #[test]
    fn test_canonical_virtual_path_and_utf8_tail_trim() {
        assert_eq!(
            parse_ios_virtual_path("Media//DCIM/.")
                .unwrap()
                .canonical_virtual_path(),
            "/Media/DCIM"
        );
        assert_eq!(
            parse_ios_virtual_path("Apps/com.demo//Documents/")
                .unwrap()
                .canonical_virtual_path(),
            "/Apps/com.demo/Documents"
        );
        assert_eq!(
            parse_ios_virtual_path("CrashReports/")
                .unwrap()
                .canonical_virtual_path(),
            "/CrashReports"
        );
        let mut bytes = "你好".as_bytes().to_vec();
        bytes.truncate(5); // 截断在第二个汉字中间
        trim_incomplete_utf8_tail(&mut bytes);
        assert_eq!(String::from_utf8(bytes).unwrap(), "你");
    }
}
