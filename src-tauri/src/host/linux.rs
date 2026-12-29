//! Linux 宿主机平台实现：`usbmuxd` socket 回退、错误诊断区分与 XDG DDI 路径。

use super::{common_home_ddi_roots, dedup_paths};
use idevice::usbmuxd::UsbmuxdAddr;
use std::path::{Path, PathBuf};

/// 解析 Linux `usbmuxd` Unix socket 地址（优先环境变量，支持 `/var/run/usbmuxd` → `/run/usbmuxd` 回退）。
pub(super) fn resolve_usbmuxd_addr() -> UsbmuxdAddr {
    if let Ok(addr) = UsbmuxdAddr::from_env_var() {
        return addr;
    }
    if Path::new(UsbmuxdAddr::SOCKET_FILE).exists() {
        return UsbmuxdAddr::UnixSocket(UsbmuxdAddr::SOCKET_FILE.to_string());
    }
    if Path::new("/run/usbmuxd").exists() {
        return UsbmuxdAddr::UnixSocket("/run/usbmuxd".to_string());
    }
    UsbmuxdAddr::default()
}

/// 区分 Linux 下 `usbmuxd` 服务未安装/未启动与 `udev` / `plugdev` 权限不足。
pub(super) fn format_usbmuxd_probe_error(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("permission denied") || lower.contains("eacces") || lower.contains("eperm") {
        return format!(
            "Permission denied accessing usbmuxd socket (check udev rules or add user to plugdev group): {raw}"
        );
    }
    if lower.contains("no such file")
        || lower.contains("connection refused")
        || lower.contains("not found")
    {
        return format!(
            "usbmuxd service is not running or not installed (install & start usbmuxd via systemd): {raw}"
        );
    }
    raw.to_string()
}

/// 收集 Linux 默认的本地 iOS DDI 搜索根目录（兼容便携模式 XDG_DATA_HOME 重定向）。
pub(super) fn default_ios_ddi_search_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(xdg_data) = std::env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
    {
        roots.push(xdg_data.join("logcat-studio/ios-ddi"));
        roots.push(xdg_data.join("pymobiledevice3/DeveloperDiskImages"));
        roots.push(xdg_data.join("pymobiledevice3"));
    }
    roots.extend(common_home_ddi_roots());
    dedup_paths(roots)
}
