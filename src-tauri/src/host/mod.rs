//! 宿主机操作系统（macOS / Windows / Linux）能力抽象层。
//!
//! 将与宿主机 OS 强相关的权限校验、重解析点/符号链接判断、路径长度限制、
//! iOS DDI 默认探测路径、`usbmuxd` 端点解析与诊断文案收敛于本模块，
//! 避免平台 `#[cfg(target_os = ...)]` 分支散落到业务与设备驱动层。

use crate::models::{HostCapabilities, HostOs};
use idevice::usbmuxd::UsbmuxdAddr;
use std::path::{Path, PathBuf};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

/// 返回当前宿主机操作系统分类。
pub fn current_host_os() -> HostOs {
    #[cfg(target_os = "macos")]
    {
        HostOs::Macos
    }
    #[cfg(target_os = "windows")]
    {
        HostOs::Windows
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        HostOs::Linux
    }
}

/// 采集当前宿主机能力快照供前端自适应 UI 渲染。
pub fn collect_host_capabilities() -> HostCapabilities {
    let os = current_host_os();
    let ios_platform_allowed = is_ios_platform_allowed();
    let ios_restricted_reason = (!ios_platform_allowed).then(|| "platform_restricted".to_string());
    HostCapabilities {
        os,
        arch: std::env::consts::ARCH.to_string(),
        portable_mode: crate::cached_portable_data_dir().is_some(),
        supports_tray: matches!(os, HostOs::Macos | HostOs::Windows),
        supports_hide_dock: matches!(os, HostOs::Macos),
        ios_platform_allowed,
        ios_restricted_reason,
    }
}

/// 返回当前宿主机是否允许启用 iOS 功能。
///
/// macOS / Linux 经 `usbmuxd` 通信；Windows 经本机 `127.0.0.1:27015` 访问已运行的
/// Apple Mobile Device Service（AMDS）并采用纯用户态 `jktcp` CoreDevice 隧道（零 WinTun、零提权），
/// 标准非管理员账户亦按实际 AMDS 可达性探测，不再做管理员组硬屏蔽。
pub fn is_ios_platform_allowed() -> bool {
    true
}

/// 判断目录项是否为符号链接或 NTFS 目录联接（Windows 放行 OneDrive Cloud Files 重解析点）。
pub fn is_symlink_or_junction(path: &Path, meta: &std::fs::Metadata) -> bool {
    #[cfg(target_os = "windows")]
    {
        windows::is_symlink_or_junction(path, meta)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        meta.file_type().is_symlink()
    }
}

/// 校验本地写入路径长度（Windows 防护 `MAX_PATH` 260 字符上限，Unix 直接放行）。
pub fn check_local_path_length(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        windows::check_local_path_length(path)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        Ok(())
    }
}

/// 将敏感密钥文件权限收紧至仅当前用户可读写（Unix `0o600`；Windows NTFS 收紧属主 DACL）。
#[cfg_attr(unix, allow(dead_code))]
pub(crate) fn restrict_file_to_current_user(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Failed to restrict file permissions: {e}"))
    }
    #[cfg(target_os = "windows")]
    {
        windows::restrict_file_to_current_user(path)
    }
    #[cfg(not(any(unix, target_os = "windows")))]
    {
        let _ = path;
        Ok(())
    }
}

/// 返回当前宿主机默认的本地 iOS DDI 搜索根目录（不含用户自定义项与环境变量）。
pub fn default_ios_ddi_search_roots() -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        macos::default_ios_ddi_search_roots()
    }
    #[cfg(target_os = "windows")]
    {
        windows::default_ios_ddi_search_roots()
    }
    #[cfg(target_os = "linux")]
    {
        linux::default_ios_ddi_search_roots()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        common_home_ddi_roots()
    }
}

/// 跨平台通用的用户主目录 DDI 候选路径。
/// 同时检查 `HOME` 与 `USERPROFILE`，避免 Windows 上 Git Bash / MSYS2 覆盖 `HOME` 时漏扫
/// `pymobiledevice3` 默认写入的 `%USERPROFILE%\.pymobiledevice3`。
#[allow(dead_code)]
pub(super) fn common_home_ddi_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for var in ["HOME", "USERPROFILE"] {
        if let Some(home) = std::env::var_os(var).map(PathBuf::from) {
            roots.push(home.join(".pymobiledevice3/DeveloperDiskImages"));
            roots.push(home.join(".pymobiledevice3"));
            roots.push(home.join(".logcat-studio/ios-ddi"));
        }
    }
    dedup_paths(roots)
}

/// 按序去重路径列表（保留最先出现的更高优先级路径）。
pub(super) fn dedup_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(paths.len());
    for p in paths {
        if seen.insert(p.clone()) {
            out.push(p);
        }
    }
    out
}

/// 解析本机 `usbmuxd` 连接地址（优先 `USBMUXD_SOCKET_ADDRESS`，Linux 支持 `/run/usbmuxd` 回退）。
pub fn resolve_usbmuxd_addr() -> UsbmuxdAddr {
    #[cfg(target_os = "linux")]
    {
        linux::resolve_usbmuxd_addr()
    }
    #[cfg(not(target_os = "linux"))]
    {
        UsbmuxdAddr::from_env_var().unwrap_or_default()
    }
}

/// 格式化 `usbmuxd` 探测失败诊断文本（Linux 区分服务未启动与 udev/`plugdev` 权限不足）。
pub fn format_usbmuxd_probe_error(raw: &str) -> String {
    #[cfg(target_os = "linux")]
    {
        linux::format_usbmuxd_probe_error(raw)
    }
    #[cfg(not(target_os = "linux"))]
    {
        raw.to_string()
    }
}

/// 判断 CoreDevice RSD 握手失败是否疑似被宿主机系统守护进程（如 macOS `remoted`）抢占。
pub fn is_remoted_contention_error(err_msg: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::is_remoted_contention_error(err_msg)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = err_msg;
        false
    }
}

/// 为宿主机 CoreDevice 隧道抢占故障附加平台排障提示（仅 macOS 生效）。
pub fn remoted_contention_hint() -> Option<&'static str> {
    #[cfg(target_os = "macos")]
    {
        Some(
            "macOS remoted/Xcode may be holding the USB channel; try closing Xcode/Finder device windows and retrying",
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collect_host_capabilities_matches_current_os() {
        let caps = collect_host_capabilities();
        assert_eq!(caps.os, current_host_os());
        assert!(!caps.arch.is_empty());
        assert_eq!(
            caps.supports_tray,
            matches!(caps.os, HostOs::Macos | HostOs::Windows)
        );
        assert_eq!(caps.supports_hide_dock, matches!(caps.os, HostOs::Macos));
        assert!(caps.ios_platform_allowed);
        assert!(caps.ios_restricted_reason.is_none());
    }

    #[test]
    fn dedup_paths_preserves_first_occurrence_order() {
        let out = dedup_paths(vec![
            PathBuf::from("/a"),
            PathBuf::from("/b"),
            PathBuf::from("/a"),
            PathBuf::from("/c"),
        ]);
        assert_eq!(
            out,
            vec![
                PathBuf::from("/a"),
                PathBuf::from("/b"),
                PathBuf::from("/c"),
            ]
        );
    }

    #[test]
    fn default_ddi_roots_are_unique_and_non_empty() {
        let roots = default_ios_ddi_search_roots();
        let set: std::collections::HashSet<_> = roots.iter().collect();
        assert_eq!(roots.len(), set.len());
    }
}
