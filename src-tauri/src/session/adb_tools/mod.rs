//! ADB 工具箱命令模块。
//!
//! 已按职责拆分为 [`parsers`]、[`host_proxy`]、[`packages`] 与 [`device_ops`]，
//! 并通过 `pub use` 保持 `session::adb_tools::*` 公共命令签名 100% 兼容。

mod device_ops;
mod host_proxy;
mod packages;
mod parsers;

pub use device_ops::{
    adb_get_device_overview, adb_get_top_activity, adb_quick_action, adb_set_dev_toggle,
};
pub use host_proxy::adb_detect_host_proxy;
pub(crate) use host_proxy::{detect_host_proxy, detect_raw_host_proxy, parse_host_port_value};
pub use packages::{
    adb_get_app_labels, adb_get_package_info, adb_get_package_timestamps, adb_install_apk,
    adb_list_packages, adb_open_app_settings, adb_pull_apk, adb_uninstall_package,
};
pub(crate) use parsers::{parse_pm_list_packages, pick_base_apk_path, shell_single_quote};

#[cfg(test)]
mod tests;
