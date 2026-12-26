//! 窗格查询求值、增量缓存维护、日志折叠分组、滚动条标记降采样及崩溃汇总模块。
//!
//! 负责将前端的查询条件与折叠规则编译并应用到 `StreamStore` 的环形缓冲区，
//! 在保证与全量重建结果一致的前提下尽量走增量更新路径，并为虚拟列表提供按切片和按时间戳检索能力。

use super::*;

/// 在多线程 Tokio 运行时上将高耗时纯 CPU 扫描让出 async worker（`block_in_place`），
/// 在 `current_thread` 运行时或无运行时上下文下直接同步执行，避免测试环境 panic。
pub(super) fn run_cpu_bound<R, F: FnOnce() -> R>(f: F) -> R {
    if tokio::runtime::Handle::try_current()
        .is_ok_and(|h| h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
    {
        tokio::task::block_in_place(f)
    } else {
        f()
    }
}

/// 大缓冲区阈值：超过该槽位/条目数且触发全量重算或崩溃聚合时迁出 async worker。
pub(super) const HEAVY_SCAN_THRESHOLD: usize = 2_000;

mod fold;
pub(in crate::session) use fold::*;
mod source;
use source::*;
mod eval;
#[cfg(test)]
pub(in crate::session) use eval::*;
#[cfg(not(test))]
use eval::*;
mod crash;
pub(in crate::session) use crash::*;
mod commands;
pub use commands::*;

#[cfg(test)]
mod tests;
