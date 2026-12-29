//! macOS 宿主机平台实现：扩展 DDI 探测路径（含 `xcode-select -p`）与 `remoted` 抢占识别。

use super::{common_home_ddi_roots, dedup_paths};
use std::path::PathBuf;
use std::process::Command;
use std::sync::OnceLock;

/// 探测 `xcode-select -p` 指向的活动 Developer 目录（进程内缓存一次）。
fn active_developer_dir() -> Option<PathBuf> {
    static DEV_DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
    DEV_DIR
        .get_or_init(|| {
            let output = Command::new("xcode-select").arg("-p").output().ok()?;
            if !output.status.success() {
                return None;
            }
            let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if text.is_empty() {
                return None;
            }
            let path = PathBuf::from(text);
            path.is_dir().then_some(path)
        })
        .clone()
}

/// 收集 macOS 默认的本地 iOS DDI 搜索根目录（含 Xcode 活动目录与 `CoreDeviceDDI`）。
pub(super) fn default_ios_ddi_search_roots() -> Vec<PathBuf> {
    let mut roots = vec![PathBuf::from("/Library/Developer/DeveloperDiskImages")];
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        roots.push(home.join("Library/Developer/DeveloperDiskImages"));
    }

    if let Some(dev_dir) = active_developer_dir() {
        roots.push(dev_dir.join("Platforms/iPhoneOS.platform/DeviceSupport"));
        if let Some(contents_dir) = dev_dir.parent() {
            roots.push(contents_dir.join("Resources/CoreDeviceDDI"));
        }
    }

    roots.push(PathBuf::from(
        "/Applications/Xcode.app/Contents/Developer/Platforms/iPhoneOS.platform/DeviceSupport",
    ));
    roots.push(PathBuf::from(
        "/Applications/Xcode.app/Contents/Resources/CoreDeviceDDI",
    ));
    roots.push(PathBuf::from(
        "/Applications/Xcode-beta.app/Contents/Developer/Platforms/iPhoneOS.platform/DeviceSupport",
    ));
    roots.push(PathBuf::from(
        "/Applications/Xcode-beta.app/Contents/Resources/CoreDeviceDDI",
    ));

    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        roots.push(home.join("Library/Developer/Xcode/iOS DeviceSupport"));
    }
    roots.extend(common_home_ddi_roots());
    dedup_paths(roots)
}

/// 判断 CoreDevice RSD 握手错误是否符合 macOS `remoted` 抢占 USB 通道的特征。
pub(super) fn is_remoted_contention_error(err_msg: &str) -> bool {
    let lower = err_msg.to_ascii_lowercase();
    lower.contains("broken pipe")
        || lower.contains("connection reset")
        || lower.contains("unexpected eof")
        || lower.contains("timed out")
        || lower == "eof"
}
