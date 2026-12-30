//! iOS CoreDevice / RSD 隧道门面模块。
//!
//! 原先的大文件已按职责拆分为 [`super::rsd`]、[`super::ddi`]、[`super::stdio`] 与 [`super::control`]；
//! 本模块保留公共重导出以维持 `crate::ios::tunnel::*` 调用路径兼容。

pub(crate) use super::control::pull_ios_clipboard;
pub use super::control::{ios_process_debug_action, push_ios_clipboard, take_ios_screenshot};
