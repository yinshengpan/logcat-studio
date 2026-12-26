//! 应用存储检查器纯解析与只读 SQLite 查询引擎模块。
//!
//! 职责包括：
//! 1. 只读 SQLite 数据库校验、元信息/Schema 读取、分页排序筛选与只读 SQL 执行（`rusqlite` bundled SQLite3）；
//! 2. Android `SharedPreferences` XML 文件解析（`quick-xml`）；
//! 3. Jetpack DataStore 文件解析：优先按 `PreferencesProto.PreferenceMap` 精确解码，否则回退有界通用 Protobuf Wire 解码。
//!
//! 所有函数均为纯同步函数，由 `session::storage_inspector` 在 `tokio::task::spawn_blocking` 中调用。

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use quick_xml::Reader;
use quick_xml::events::Event;
use rusqlite::{Connection, OpenFlags, types::ValueRef};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::Path;
use std::time::Instant;

/// SQLite 文件大小硬上限（128 MiB），防止误打开超大文件阻塞磁盘与内存。
pub const MAX_SQLITE_FILE_BYTES: u64 = 128 * 1024 * 1024;
/// KV 文件（SharedPreferences XML / DataStore Protobuf）大小硬上限（8 MiB）。
pub const MAX_KV_FILE_BYTES: u64 = 8 * 1024 * 1024;
/// 单个文本单元格返回给前端的最大字节数（64 KiB）。
pub(super) const MAX_CELL_TEXT_BYTES: usize = 64 * 1024;
/// BLOB 单元格十六进制预览前缀长度（16 字节）。
pub(super) const MAX_BLOB_PREVIEW_BYTES: usize = 16;
/// 通用 Protobuf Wire 解码最大递归深度。
pub(super) const MAX_PROTO_DEPTH: usize = 8;
/// 通用 Protobuf Wire 解码最大字段总数。
pub(super) const MAX_PROTO_FIELDS: usize = 2000;
/// SQLite 文件标准魔数头（16 字节）。
pub(super) const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";

/// 存储文件分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageKind {
    Sqlite,
    SharedPrefs,
    Datastore,
}

/// 应用私有目录下扫描出的单个存储文件条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageFileEntry {
    pub name: String,
    pub remote_path: String,
    pub size: u64,
    pub modified: String,
    pub kind: StorageKind,
    pub has_wal: bool,
    pub wal_size: u64,
}

/// 应用存储文件分类清单。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStorageCatalog {
    pub package_name: String,
    pub user_id: Option<String>,
    pub databases: Vec<StorageFileEntry>,
    pub shared_prefs: Vec<StorageFileEntry>,
    pub data_stores: Vec<StorageFileEntry>,
}

/// SQLite 表列元信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqliteColumnInfo {
    pub name: String,
    pub col_type: String,
    pub not_null: bool,
    pub default_value: Option<String>,
    pub primary_key: bool,
}

/// SQLite 表或视图元信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqliteTableMeta {
    pub name: String,
    pub table_type: String,
    pub row_count: u64,
    pub sql: String,
    pub columns: Vec<SqliteColumnInfo>,
}

/// SQLite 数据库快照概览。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqliteSnapshotInfo {
    pub snapshot_id: String,
    pub display_name: String,
    pub source_path: String,
    pub file_size: u64,
    pub has_wal: bool,
    pub wal_size: u64,
    pub sqlite_version: String,
    pub tables: Vec<SqliteTableMeta>,
}

/// SQLite 单元格跨 IPC 传输结构。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum SqliteCellValue {
    Null,
    Integer(i64),
    Real(f64),
    Text {
        text: String,
        truncated: bool,
    },
    #[serde(rename_all = "camelCase")]
    Blob {
        size: usize,
        hex_preview: String,
    },
}

/// SQLite 分页表查询或自定义只读 SQL 的返回结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqliteQueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<SqliteCellValue>>,
    pub total_rows: u64,
    pub elapsed_ms: u64,
    pub truncated: bool,
}

/// SharedPreferences / DataStore 解析后的单条键值记录。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KvEntry {
    pub key: String,
    pub value_type: String,
    pub value: String,
}

/// KV 文件解析结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KvFileContent {
    pub display_name: String,
    pub source_path: String,
    pub file_size: u64,
    pub format: String,
    pub detected_schema: String,
    pub entries: Vec<KvEntry>,
    pub editable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only_reason: Option<String>,
}

mod sqlite;
pub use sqlite::*;
mod shared_prefs;
pub use shared_prefs::*;
mod datastore;
pub use datastore::*;

#[cfg(test)]
mod tests;
