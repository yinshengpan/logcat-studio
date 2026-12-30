//! 设备文件浏览器（Device Explorer）模块。
//!
//! 同时支持两种访问模式：
//! - 公共存储模式：直接访问 `/sdcard`、`/data/local/tmp` 等目录（`adb shell` / `pull` / `push`）；
//! - 应用沙盒模式：通过 `run-as [--user <uid>] <debuggable-pkg>` 访问 `/data/data/<pkg>` 或
//!   `/data/user/<uid>/<pkg>` 下的私有目录；流式预览、拉取与上传均使用 `adb shell -T`（无 PTY
//!   的 shell_v2 协议），同时保留原始二进制 `stdout`、独立 `stderr` 与真实远端退出码。

use super::*;
use crate::adb::{read_stream_capped, run_adb_raw_timeout};
use crate::models::{DeviceFileEntry, DeviceFilePreview};
use std::path::Path;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 预览读取默认上限（1 MiB）。
const DEFAULT_PREVIEW_MAX_BYTES: usize = 1024 * 1024;
/// 预览读取硬上限（2 MiB）。
const HARD_PREVIEW_MAX_BYTES: usize = 2 * 1024 * 1024;
/// `ls -la` 标准输出采集上限（16 MiB），防止超大目录导致无界内存占用。
const MAX_LIST_STDOUT_BYTES: usize = 16 * 1024 * 1024;
/// 流式命令 `stderr` 留存上限（64 KiB），超出部分继续排空至 EOF 防死锁。
const MAX_STDERR_BYTES: usize = 64 * 1024;
/// `run-as` 流式拉取/上传单文件上限（512 MiB），防止误触设备节点或无限流打满磁盘。
const MAX_RUN_AS_TRANSFER_BYTES: u64 = 512 * 1024 * 1024;

/// 推导出的 `run-as` 执行目标（支持主用户与工作资料/多用户 `/data/user/<uid>/<pkg>`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::session) struct RunAsTarget {
    pub user_id: Option<String>,
    pub package: String,
}

/// 生成 `run-as [--user <uid>] <pkg>` 命令前缀。
fn run_as_prefix(target: &RunAsTarget) -> String {
    match target.user_id.as_deref() {
        Some(uid) => format!("run-as --user {uid} {}", target.package),
        None => format!("run-as {}", target.package),
    }
}

/// 判断错误信息是否属于可在 Root 设备 / `adb root` 模拟器上直连或经 `su` 重试的 `run-as` 失败。
fn is_run_as_fallback_err(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    msg.contains("not debuggable")
        || msg.contains("is unknown")
        || msg.contains("Permission denied")
        || msg.contains("Operation not permitted")
        || lower.contains("usage:")
        || lower.contains("unknown option")
}

/// 并发排空子进程 `stderr`（最多留存 64 KiB，后续字节丢弃至 EOF 防止管道写满死锁）。
fn spawn_stderr_drain(
    stderr: Option<tokio::process::ChildStderr>,
) -> tokio::task::JoinHandle<Vec<u8>> {
    tokio::spawn(async move {
        match stderr {
            Some(se) => read_stream_capped(se, MAX_STDERR_BYTES).await.0,
            None => Vec::new(),
        }
    })
}

/// 在带超时的前提下回收 `stderr` 排空任务输出。
async fn finish_stderr_drain(handle: tokio::task::JoinHandle<Vec<u8>>) -> Vec<u8> {
    match tokio::time::timeout(Duration::from_secs(2), handle).await {
        Ok(Ok(bytes)) => bytes,
        _ => Vec::new(),
    }
}

/// 应用退出时清理当前进程专属的 Device Explorer 临时拉取目录 `<temp>/logcat-studio-explorer-<pid>/`。
/// 仅在进程运行期实际探测过 ASCII 临时目录时清理，避免退出主线程触发磁盘写探测。
pub fn cleanup_explorer_temp_dir_on_exit() {
    let Some(base) = super::cached_ascii_pull_temp_dir_if_initialized() else {
        return;
    };
    let dir = base.join(format!("logcat-studio-explorer-{}", std::process::id()));
    if dir.exists() {
        let _ = std::fs::remove_dir_all(&dir);
    }
}

mod path_parse;
pub(in crate::session) use path_parse::*;
mod list_preview;
pub use list_preview::*;
mod transfer;
pub use transfer::*;
mod mutation;
pub use mutation::*;

#[cfg(test)]
mod tests;
