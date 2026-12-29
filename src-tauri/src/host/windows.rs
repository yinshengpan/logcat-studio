//! Windows 宿主机平台实现：精确管理员组核验、重解析点标签识别、`MAX_PATH` 防护与 DDI 路径。

use super::{common_home_ddi_roots, dedup_paths};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};

/// `FILE_ATTRIBUTE_REPARSE_POINT` 标志位。
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
/// 保守的 Windows `MAX_PATH` 预警阈值（为临时后缀与空终止符预留余量）。
const WINDOWS_SAFE_MAX_PATH_UTF16: usize = 248;

/// 精确判定当前 Windows 进程所属账户是否具备管理员身份：
/// 1. 已提权管理员（含关闭 UAC 的管理员）：`CheckTokenMembership` 直接为 TRUE；
/// 2. 开启 UAC 且普通双击启动的分裂令牌（`TokenElevationTypeLimited`）：
///    进一步检查 `TokenGroups` 中是否存在带 `SE_GROUP_USE_FOR_DENY_ONLY` 的 `BUILTIN\Administrators` SID，
///    避免将 `Power Users` / `Backup Operators` 等非管理员分裂令牌组误放行。
pub(super) fn detect_ios_platform_allowed() -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::Security::{
        AllocateAndInitializeSid, CheckTokenMembership, EqualSid, FreeSid, GetTokenInformation,
        PSID, SECURITY_NT_AUTHORITY, TOKEN_ELEVATION_TYPE, TOKEN_GROUPS, TOKEN_QUERY,
        TokenElevationType, TokenElevationTypeLimited, TokenGroups,
    };
    use windows_sys::Win32::System::SystemServices::{
        DOMAIN_ALIAS_RID_ADMINS, SE_GROUP_USE_FOR_DENY_ONLY, SECURITY_BUILTIN_DOMAIN_RID,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut admin_sid: PSID = std::ptr::null_mut();
        let sid_ok = AllocateAndInitializeSid(
            &SECURITY_NT_AUTHORITY,
            2,
            SECURITY_BUILTIN_DOMAIN_RID as u32,
            DOMAIN_ALIAS_RID_ADMINS as u32,
            0,
            0,
            0,
            0,
            0,
            0,
            &mut admin_sid,
        );
        if sid_ok == 0 || admin_sid.is_null() {
            return false;
        }

        let mut is_member: i32 = 0;
        let check_ok = CheckTokenMembership(std::ptr::null_mut(), admin_sid, &mut is_member);
        if check_ok != 0 && is_member != 0 {
            FreeSid(admin_sid);
            return true;
        }

        let mut token = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 || token.is_null() {
            FreeSid(admin_sid);
            return false;
        }

        let mut elev_type: TOKEN_ELEVATION_TYPE = 0;
        let mut ret_len: u32 = 0;
        let info_ok = GetTokenInformation(
            token,
            TokenElevationType,
            (&mut elev_type as *mut TOKEN_ELEVATION_TYPE).cast(),
            std::mem::size_of::<TOKEN_ELEVATION_TYPE>() as u32,
            &mut ret_len,
        );
        if info_ok == 0 || elev_type != TokenElevationTypeLimited {
            CloseHandle(token);
            FreeSid(admin_sid);
            return false;
        }

        // 先探测 TokenGroups 所需缓冲大小，再分配按 u64 对齐的缓冲读取并比对 deny-only 管理员 SID
        let mut needed: u32 = 0;
        let _ = GetTokenInformation(token, TokenGroups, std::ptr::null_mut(), 0, &mut needed);
        let allowed = if needed >= std::mem::size_of::<u32>() as u32 {
            let word_len = (needed as usize).div_ceil(std::mem::size_of::<u64>());
            let mut buf = vec![0u64; word_len];
            let ok = GetTokenInformation(
                token,
                TokenGroups,
                buf.as_mut_ptr().cast(),
                needed,
                &mut needed,
            );
            if ok != 0 {
                let tg = &*(buf.as_ptr().cast::<TOKEN_GROUPS>());
                let groups = std::slice::from_raw_parts(tg.Groups.as_ptr(), tg.GroupCount as usize);
                groups.iter().any(|entry| {
                    (entry.Attributes & (SE_GROUP_USE_FOR_DENY_ONLY as u32)) != 0
                        && !entry.Sid.is_null()
                        && EqualSid(entry.Sid, admin_sid) != 0
                })
            } else {
                false
            }
        } else {
            false
        };

        CloseHandle(token);
        FreeSid(admin_sid);
        allowed
    }
}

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
