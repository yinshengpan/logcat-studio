//! Windows 宿主机平台实现：重解析点标签识别、`MAX_PATH` 防护与 DDI 路径。

use super::{common_home_ddi_roots, dedup_paths};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};

/// `FILE_ATTRIBUTE_REPARSE_POINT` 标志位。
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
/// 保守的 Windows `MAX_PATH` 预警阈值（为临时后缀与空终止符预留余量）。
const WINDOWS_SAFE_MAX_PATH_UTF16: usize = 248;

/// 区分 NTFS Junction / Symlink 与 OneDrive Files On-Demand 同步目录：
/// 仅拦截 `IO_REPARSE_TAG_MOUNT_POINT` 与 `IO_REPARSE_TAG_SYMLINK`，放行云文件占位目录。
pub(super) fn is_symlink_or_junction(path: &Path, meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
        return false;
    }
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{FindClose, FindFirstFileW, WIN32_FIND_DATAW};
    use windows_sys::Win32::System::SystemServices::{
        IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK,
    };

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let mut data: WIN32_FIND_DATAW = std::mem::zeroed();
        let handle = FindFirstFileW(wide.as_ptr(), &mut data);
        if handle == INVALID_HANDLE_VALUE {
            // 读取 reparse tag 失败时保守跳过以防目录循环
            return true;
        }
        FindClose(handle);
        data.dwReserved0 == IO_REPARSE_TAG_MOUNT_POINT || data.dwReserved0 == IO_REPARSE_TAG_SYMLINK
    }
}

/// 校验 Windows 非逐字路径（非 `\\?\`）是否接近 `MAX_PATH` 限制。
pub(super) fn check_local_path_length(path: &Path) -> Result<(), String> {
    let raw = path.to_string_lossy();
    if raw.starts_with(r"\\?\") {
        return Ok(());
    }
    let utf16_len = path.as_os_str().encode_wide().count();
    if utf16_len >= WINDOWS_SAFE_MAX_PATH_UTF16 {
        return Err(
            "Target path exceeds Windows MAX_PATH (260 chars); choose a shorter save directory"
                .to_string(),
        );
    }
    Ok(())
}

/// 解析并缓存当前 Windows 用户 SID（`S-1-...`），避免每次落盘重复拉起 `whoami`。
fn current_windows_user_sid() -> Option<&'static str> {
    static SID: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    SID.get_or_init(|| {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let out = std::process::Command::new("whoami")
            .args(["/user", "/fo", "csv", "/nh"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        text.split(',')
            .map(|s| s.trim().trim_matches('"'))
            .find(|s| s.starts_with("S-1-"))
            .map(ToOwned::to_owned)
    })
    .as_deref()
}

/// 尽力将 Windows NTFS 上的敏感密钥文件收紧为仅当前用户完全控制（FAT32/exFAT 等不支持 ACL 时静默跳过）。
pub(super) fn restrict_file_to_current_user(path: &Path) -> Result<(), String> {
    if let Some(sid) = current_windows_user_sid() {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let grant_arg = format!("*{sid}:(F)");
        let _ = std::process::Command::new("icacls")
            .arg(path)
            .args(["/inheritance:r", "/grant:r", &grant_arg])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    }
    Ok(())
}

/// 收集 Windows 默认的本地 iOS DDI 搜索根目录。
pub(super) fn default_ios_ddi_search_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        roots.push(local_app_data.join("LogcatStudio/ios-ddi"));
        roots.push(local_app_data.join("pymobiledevice3/DeveloperDiskImages"));
        roots.push(local_app_data.join("pymobiledevice3"));
    }
    roots.extend(common_home_ddi_roots());
    dedup_paths(roots)
}
