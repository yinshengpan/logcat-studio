//! 应用存储检查器会话编排模块。
//!
//! 复用 `device_explorer` 既有的多用户 `run-as` / Root 透明回退 / `shell -T` 二进制无损流式拉取通道，
//! 提供只读快照管理、SQLite 分页/SQL 查询、SharedPreferences XML 与 Jetpack DataStore 解析命令。

use super::device_explorer::{
    is_shell_t_binary_safe_cached, list_device_dir_internal, pull_device_file_to_path_internal,
    push_bytes_to_device_file_internal, remove_device_file_if_exists_internal,
};
use super::*;
use crate::storage::{
    AppStorageCatalog, KvEntry, KvFileContent, MAX_KV_FILE_BYTES, MAX_SQLITE_FILE_BYTES,
    SqliteQueryResult, SqliteSnapshotInfo, StorageFileEntry, StorageKind,
    exec_readonly_sqlite_sql_with_interrupt, extract_datastore_raw_bytes,
    inspect_sqlite_db_with_interrupt, is_encrypted_shared_prefs, parse_datastore_bytes,
    parse_shared_prefs_xml, query_sqlite_table_with_interrupt, serialize_preferences_datastore,
    serialize_shared_prefs_xml, validate_sqlite_magic,
};
use serde::{Deserialize, Serialize};
use std::path::Path;

/// 允许驻留的最大 SQLite 临时快照数量（超出时自动回收最旧目录）。
const MAX_ACTIVE_SNAPSHOTS: usize = 12;

/// 跨窗口启动/聚焦「应用存储检查器」时传递的目标载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageWindowLaunch {
    pub serial: Option<String>,
    pub package_name: Option<String>,
    pub remote_path: Option<String>,
    pub local_path: Option<String>,
    /// 可选：批量拖入的多个本地存储文件路径（全部注册到侧边栏并自动打开首个文件）
    #[serde(default)]
    pub local_paths: Option<Vec<String>>,
    pub kind: Option<StorageKind>,
}

/// 打开 SQLite 或 KV 文件的来源描述（设备私有/公共路径或本地离线路径）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StorageOpenSource {
    Device {
        serial: String,
        #[serde(rename = "remotePath")]
        remote_path: String,
        #[serde(rename = "runAsPkg")]
        run_as_pkg: Option<String>,
    },
    Local {
        #[serde(rename = "localPath")]
        local_path: String,
    },
}

/// 临时 SQLite 快照目录租约守卫：最后一个持有的 `Arc` 释放时自动删除目录，防止并发查询期间被淘汰误删。
pub struct TempDirGuard(pub PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 内存中登记的 SQLite 只读快照句柄。
pub struct StorageSnapshotEntry {
    pub db_path: PathBuf,
    pub temp_guard: Option<Arc<TempDirGuard>>,
    pub is_temp_snapshot: bool,
    pub created_at: std::time::Instant,
}

/// 根据设备/文件名提取用于临时目录的 ASCII 安全文件名。
pub(super) fn sanitize_storage_filename(name: &str) -> String {
    super::sanitize_local_filename(name, "storage_file")
}

/// 从远端路径或本地路径提取展示文件名。
pub(super) fn extract_display_name(raw_path: &str) -> String {
    raw_path
        .rsplit(['/', '\\'])
        .find(|s| !s.is_empty())
        .unwrap_or(raw_path)
        .to_string()
}

/// 判断 SQLite 目录条目是否为附属日志文件（`-wal` / `-shm` / `-journal`）。
pub(super) fn is_sqlite_companion(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with("-wal") || lower.ends_with("-shm") || lower.ends_with("-journal")
}

/// 判断错误文案是否属于「目录不存在」，扫描可选子目录时应视为空列表而非致命失败。
pub(super) fn is_missing_dir_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("no such file or directory") || lower.contains("does not exist")
}

/// 登记新快照并在超出上限时移除最旧登记项（关联临时目录将在最后一个在途查询释放租约后自动删除）。
pub(super) async fn register_snapshot(
    state: &AppState,
    snapshot_id: String,
    entry: StorageSnapshotEntry,
) {
    let evicted = {
        let mut map = state.storage.storage_snapshots.lock().await;
        map.insert(snapshot_id, entry);
        let mut dropped = Vec::new();
        while map.len() > MAX_ACTIVE_SNAPSHOTS {
            let oldest_key = map
                .iter()
                .min_by_key(|(_, v)| v.created_at)
                .map(|(k, _)| k.clone());
            let Some(k) = oldest_key else { break };
            if let Some(removed) = map.remove(&k) {
                dropped.push(removed);
            }
        }
        dropped
    };
    if !evicted.is_empty() {
        // 在阻塞线程释放租约，避免最后一次 drop 触发的 remove_dir_all 阻塞 async worker
        let _ = tokio::task::spawn_blocking(move || drop(evicted)).await;
    }
}

mod catalog;
mod kv;
mod sqlite;
#[cfg(test)]
mod tests;

pub use catalog::storage_list_app_files;
pub use kv::{storage_read_kv_file, storage_write_kv_file};
pub use sqlite::{storage_exec_sqlite_sql, storage_open_sqlite, storage_query_sqlite_table};

/// 返回当前进程专属的应用存储检查器临时根目录（纯本地快照走系统私有临时目录，不落入 Windows 公共 ASCII 目录）。
pub(super) fn storage_local_temp_root() -> PathBuf {
    std::env::temp_dir().join(format!("logcat-studio-storage-{}", std::process::id()))
}

/// 存储检查器导出上限（20 MiB）。
const MAX_STORAGE_EXPORT_BYTES: usize = 20 * 1024 * 1024;

/// 导出存储检查器查询结果到 `.csv` 或 `.json` 文件（CSV 自动前置 UTF-8 BOM 方便 Excel 正确识别中文）。
#[tauri::command]
pub async fn storage_export_file(file_path: String, content: String) -> Result<(), String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err("Invalid export path".to_string());
    }
    if content.len() > MAX_STORAGE_EXPORT_BYTES {
        return Err("Export content exceeds 20 MiB limit".to_string());
    }
    let path = PathBuf::from(trimmed);
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if ext != "csv" && ext != "json" {
        return Err("Only .csv or .json export paths are allowed".to_string());
    }
    tokio::task::spawn_blocking(move || {
        if ext == "json" {
            let _: serde_json::Value = serde_json::from_str(&content)
                .map_err(|e| format!("Invalid JSON export content: {e}"))?;
            std::fs::write(&path, content).map_err(|e| format!("Failed to write file: {e}"))
        } else {
            let payload = if content.starts_with('\u{feff}') {
                content
            } else {
                format!("\u{feff}{content}")
            };
            std::fs::write(&path, payload).map_err(|e| format!("Failed to write file: {e}"))
        }
    })
    .await
    .map_err(|e| format!("Export file task failed: {e}"))?
}

/// 应用退出或存储窗口关闭时异步清理所有 SQLite 快照临时目录（持有租约的在途查询完成后自动删除）。
pub async fn cleanup_storage_snapshots_async(state: &AppState) {
    let drained: Vec<_> = {
        let mut map = state.storage.storage_snapshots.lock().await;
        map.drain().map(|(_, entry)| entry).collect()
    };
    if !drained.is_empty() {
        let _ = tokio::task::spawn_blocking(move || drop(drained)).await;
    }
}

/// 应用退出时清理当前进程专属的应用存储检查器临时根目录（覆盖本地与已初始化的 ADB ASCII 两个目录）。
pub fn cleanup_storage_temp_dir_on_exit() {
    let local = storage_local_temp_root();
    if local.exists() {
        let _ = std::fs::remove_dir_all(&local);
    }
    if let Some(base) = super::cached_ascii_pull_temp_dir_if_initialized() {
        let adb_dir = base.join(format!("logcat-studio-storage-{}", std::process::id()));
        if adb_dir.exists() {
            let _ = std::fs::remove_dir_all(&adb_dir);
        }
    }
}
