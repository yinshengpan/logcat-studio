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
const MAX_CELL_TEXT_BYTES: usize = 64 * 1024;
/// BLOB 单元格十六进制预览前缀长度（16 字节）。
const MAX_BLOB_PREVIEW_BYTES: usize = 16;
/// 通用 Protobuf Wire 解码最大递归深度。
const MAX_PROTO_DEPTH: usize = 8;
/// 通用 Protobuf Wire 解码最大字段总数。
const MAX_PROTO_FIELDS: usize = 2000;
/// SQLite 文件标准魔数头（16 字节）。
const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";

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

/// 校验文件大小与 SQLite 3 标准魔数头，拦截加密库（SQLCipher/WCDB）与非 SQLite 文件。
pub fn validate_sqlite_magic(path: &Path) -> Result<u64, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Failed to stat database file: {e}"))?;
    if !meta.is_file() {
        return Err("Database path is not a regular file".to_string());
    }
    let len = meta.len();
    if len > MAX_SQLITE_FILE_BYTES {
        return Err(format!(
            "Database file exceeds 128 MiB limit ({:.1} MiB)",
            len as f64 / (1024.0 * 1024.0)
        ));
    }
    if len == 0 {
        return Ok(0);
    }
    let mut f =
        std::fs::File::open(path).map_err(|e| format!("Failed to open database file: {e}"))?;
    let mut header = [0u8; 16];
    let n = f
        .read(&mut header)
        .map_err(|e| format!("Failed to read database header: {e}"))?;
    if n < 16 || &header != SQLITE_MAGIC {
        return Err(
            "ENCRYPTED_OR_INVALID_SQLITE: File is encrypted (e.g. SQLCipher/WCDB) or not a standard SQLite database"
                .to_string(),
        );
    }
    Ok(len)
}

/// 对 SQLite 标识符（表名/列名）做双引号转义。
pub fn quote_sqlite_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// 打开只读 SQLite 连接：
/// - `is_temp_snapshot == true`：以常规读写句柄打开本机临时副本以便 SQLite 正确重放同目录 `-wal`，随后立即启用 `PRAGMA query_only = ON`；
/// - `is_temp_snapshot == false`：直接以 `SQLITE_OPEN_READ_ONLY` 打开用户原文件，确保绝不修改原文件。
pub fn open_sqlite_readonly_conn(
    db_path: &Path,
    is_temp_snapshot: bool,
) -> Result<Connection, String> {
    let conn = if is_temp_snapshot {
        Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
    } else {
        Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
    }
    .map_err(|e| format!("Failed to open SQLite database: {e}"))?;

    conn.execute_batch(
        "PRAGMA busy_timeout = 2000; PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA cell_size_check = ON;",
    )
    .map_err(|e| format!("Failed to configure read-only SQLite session: {e}"))?;
    let _ = conn.set_db_config(rusqlite::config::DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true);
    // 限制单个值/字符串/BLOB 分配上限为 16 MiB，SQL 文本上限为 256 KiB
    let _ = conn.set_limit(
        rusqlite::limits::Limit::SQLITE_LIMIT_LENGTH,
        16 * 1024 * 1024,
    );
    let _ = conn.set_limit(rusqlite::limits::Limit::SQLITE_LIMIT_SQL_LENGTH, 256 * 1024);
    // 禁止 ATTACH 附加其他本地文件，并收敛表达式嵌套深度防范递归 DoS
    let _ = conn.set_limit(rusqlite::limits::Limit::SQLITE_LIMIT_ATTACHED, 0);
    let _ = conn.set_limit(rusqlite::limits::Limit::SQLITE_LIMIT_EXPR_DEPTH, 200);
    Ok(conn)
}

/// 判断 `rusqlite::Error` 是否为超时中断（`SQLITE_INTERRUPT`），防止聚合统计分支吞掉中断信号继续扫后续表。
fn is_sqlite_interrupted(err: &rusqlite::Error) -> bool {
    matches!(
        err,
        rusqlite::Error::SqliteFailure(ffi, _) if ffi.code == rusqlite::ErrorCode::OperationInterrupted
    )
}

/// 将 SQLite `ValueRef` 转换为带体积保护的 [`SqliteCellValue`]。
fn convert_value_ref(val: ValueRef<'_>) -> SqliteCellValue {
    match val {
        ValueRef::Null => SqliteCellValue::Null,
        ValueRef::Integer(i) => SqliteCellValue::Integer(i),
        ValueRef::Real(r) => SqliteCellValue::Real(r),
        ValueRef::Text(bytes) => {
            let full = String::from_utf8_lossy(bytes);
            if full.len() <= MAX_CELL_TEXT_BYTES {
                SqliteCellValue::Text {
                    text: full.into_owned(),
                    truncated: false,
                }
            } else {
                let mut end = MAX_CELL_TEXT_BYTES;
                while end > 0 && !full.is_char_boundary(end) {
                    end -= 1;
                }
                SqliteCellValue::Text {
                    text: full[..end].to_string(),
                    truncated: true,
                }
            }
        }
        ValueRef::Blob(bytes) => {
            let preview_len = bytes.len().min(MAX_BLOB_PREVIEW_BYTES);
            let mut hex = String::with_capacity(preview_len * 3);
            for (idx, b) in bytes[..preview_len].iter().enumerate() {
                if idx > 0 {
                    hex.push(' ');
                }
                use std::fmt::Write;
                let _ = write!(&mut hex, "{b:02X}");
            }
            if bytes.len() > MAX_BLOB_PREVIEW_BYTES {
                hex.push_str(" …");
            }
            SqliteCellValue::Blob {
                size: bytes.len(),
                hex_preview: hex,
            }
        }
    }
}

/// 读取 SQLite 数据库元信息（版本、表与视图、字段定义与行数统计），支持注入 `InterruptHandle` 供超时中断。
#[allow(clippy::too_many_arguments)]
pub fn inspect_sqlite_db_with_interrupt<F>(
    db_path: &Path,
    is_temp_snapshot: bool,
    snapshot_id: String,
    display_name: String,
    source_path: String,
    file_size: u64,
    has_wal: bool,
    wal_size: u64,
    on_interrupt: F,
) -> Result<SqliteSnapshotInfo, String>
where
    F: FnOnce(rusqlite::InterruptHandle),
{
    validate_sqlite_magic(db_path)?;
    let conn = open_sqlite_readonly_conn(db_path, is_temp_snapshot)?;
    on_interrupt(conn.get_interrupt_handle());

    let sqlite_version: String = conn
        .query_row("SELECT sqlite_version()", [], |r| r.get(0))
        .unwrap_or_else(|_| "unknown".to_string());

    let mut stmt = conn
        .prepare(
            "SELECT name, type, COALESCE(sql, '') FROM sqlite_master \
             WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' \
             ORDER BY type ASC, name ASC",
        )
        .map_err(|e| format!("Failed to read sqlite_master: {e}"))?;

    let raw_tables: Vec<(String, String, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .map_err(|e| format!("Failed to enumerate tables: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Failed to collect tables: {e}"))?;

    let mut tables = Vec::with_capacity(raw_tables.len());
    for (name, table_type, sql) in raw_tables {
        let quoted = quote_sqlite_ident(&name);
        let pragma_sql = format!("PRAGMA table_info({quoted})");
        let columns = match conn.prepare(&pragma_sql) {
            Ok(mut cstmt) => {
                let rows = cstmt.query_map([], |r| {
                    Ok(SqliteColumnInfo {
                        name: r.get(1)?,
                        col_type: r.get::<_, String>(2).unwrap_or_default(),
                        not_null: r.get::<_, i64>(3).unwrap_or(0) != 0,
                        default_value: r.get::<_, Option<String>>(4).unwrap_or(None),
                        primary_key: r.get::<_, i64>(5).unwrap_or(0) != 0,
                    })
                });
                match rows {
                    Ok(it) => {
                        let mut cols = Vec::new();
                        for row_res in it {
                            match row_res {
                                Ok(col) => cols.push(col),
                                Err(e) if is_sqlite_interrupted(&e) => {
                                    return Err("SQLite inspect interrupted".to_string());
                                }
                                Err(_) => {}
                            }
                        }
                        cols
                    }
                    Err(e) if is_sqlite_interrupted(&e) => {
                        return Err("SQLite inspect interrupted".to_string());
                    }
                    Err(_) => Vec::new(),
                }
            }
            Err(e) if is_sqlite_interrupted(&e) => {
                return Err("SQLite inspect interrupted".to_string());
            }
            Err(_) => Vec::new(),
        };

        // 跳过视图的自动 SELECT COUNT(*)，防止打开含递归 CTE 视图的第三方数据库卡死
        let row_count: u64 = if table_type == "view" {
            0
        } else {
            let count_sql = format!("SELECT COUNT(*) FROM {quoted}");
            match conn.query_row(&count_sql, [], |r| r.get::<_, i64>(0)) {
                Ok(c) => u64::try_from(c).unwrap_or(0),
                Err(e) if is_sqlite_interrupted(&e) => {
                    return Err("SQLite inspect interrupted".to_string());
                }
                Err(_) => 0,
            }
        };

        tables.push(SqliteTableMeta {
            name,
            table_type,
            row_count,
            sql,
            columns,
        });
    }

    Ok(SqliteSnapshotInfo {
        snapshot_id,
        display_name,
        source_path,
        file_size,
        has_wal,
        wal_size,
        sqlite_version,
        tables,
    })
}

/// 读取 SQLite 数据库元信息（无超时回调的便捷封装）。
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub fn inspect_sqlite_db(
    db_path: &Path,
    is_temp_snapshot: bool,
    snapshot_id: String,
    display_name: String,
    source_path: String,
    file_size: u64,
    has_wal: bool,
    wal_size: u64,
) -> Result<SqliteSnapshotInfo, String> {
    inspect_sqlite_db_with_interrupt(
        db_path,
        is_temp_snapshot,
        snapshot_id,
        display_name,
        source_path,
        file_size,
        has_wal,
        wal_size,
        |_| {},
    )
}

/// 获取指定表/视图的列名并验证其存在于 `sqlite_master`。
fn load_table_columns(conn: &Connection, table_name: &str) -> Result<Vec<String>, String> {
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?1",
            [table_name],
            |r| r.get(0),
        )
        .map_err(|e| format!("Failed to validate table name: {e}"))?;
    if exists == 0 {
        return Err(format!("Table or view not found: {table_name}"));
    }
    let quoted = quote_sqlite_ident(table_name);
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({quoted})"))
        .map_err(|e| format!("Failed to inspect columns: {e}"))?;
    let cols = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|e| format!("Failed to read columns: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Failed to collect columns: {e}"))?;
    Ok(cols)
}

/// 转义 `LIKE` 模式中的通配符与转义符本身。
fn escape_like_pattern(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('%');
    for ch in input.chars() {
        if matches!(ch, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('%');
    out
}

/// 分页查询指定 SQLite 表或视图（无超时回调的便捷封装，供单元测试调用）。
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub fn query_sqlite_table(
    db_path: &Path,
    is_temp_snapshot: bool,
    table_name: &str,
    limit: u32,
    offset: u64,
    order_by: Option<&str>,
    order_dir: Option<&str>,
    filter_text: Option<&str>,
) -> Result<SqliteQueryResult, String> {
    query_sqlite_table_with_interrupt(
        db_path,
        is_temp_snapshot,
        table_name,
        limit,
        offset,
        order_by,
        order_dir,
        filter_text,
        |_| {},
    )
}

/// 分页查询指定 SQLite 表或视图，并注入 `InterruptHandle` 供异步超时中断。
#[allow(clippy::too_many_arguments)]
pub fn query_sqlite_table_with_interrupt<F>(
    db_path: &Path,
    is_temp_snapshot: bool,
    table_name: &str,
    limit: u32,
    offset: u64,
    order_by: Option<&str>,
    order_dir: Option<&str>,
    filter_text: Option<&str>,
    on_interrupt: F,
) -> Result<SqliteQueryResult, String>
where
    F: FnOnce(rusqlite::InterruptHandle),
{
    let started = Instant::now();
    let conn = open_sqlite_readonly_conn(db_path, is_temp_snapshot)?;
    on_interrupt(conn.get_interrupt_handle());
    let columns = load_table_columns(&conn, table_name)?;
    let quoted_table = quote_sqlite_ident(table_name);
    let safe_limit = limit.clamp(1, 500) as i64;
    let safe_offset = i64::try_from(offset).unwrap_or(0).max(0);

    let filter = filter_text.map(str::trim).filter(|s| !s.is_empty());
    let where_clause = if filter.is_some() && !columns.is_empty() {
        let parts: Vec<String> = columns
            .iter()
            .map(|c| {
                format!(
                    "CAST({} AS TEXT) LIKE ?1 ESCAPE '\\'",
                    quote_sqlite_ident(c)
                )
            })
            .collect();
        format!(" WHERE {}", parts.join(" OR "))
    } else {
        String::new()
    };

    let order_clause = match order_by.map(str::trim).filter(|s| !s.is_empty()) {
        Some(col) if columns.iter().any(|c| c == col) => {
            let dir = if order_dir
                .map(|d| d.eq_ignore_ascii_case("DESC"))
                .unwrap_or(false)
            {
                "DESC"
            } else {
                "ASC"
            };
            format!(" ORDER BY {} {dir}", quote_sqlite_ident(col))
        }
        _ => String::new(),
    };

    let count_sql = format!("SELECT COUNT(*) FROM {quoted_table}{where_clause}");
    let count_res = if let Some(ft) = filter {
        let pat = escape_like_pattern(ft);
        conn.query_row(&count_sql, [pat], |r| r.get::<_, i64>(0))
    } else {
        conn.query_row(&count_sql, [], |r| r.get::<_, i64>(0))
    };
    let total_rows: u64 = match count_res {
        Ok(c) => u64::try_from(c).unwrap_or(0),
        Err(e) if is_sqlite_interrupted(&e) => {
            return Err("SQLite query interrupted".to_string());
        }
        Err(_) => 0,
    };

    let select_sql = format!(
        "SELECT * FROM {quoted_table}{where_clause}{order_clause} LIMIT {safe_limit} OFFSET {safe_offset}"
    );
    let mut stmt = conn
        .prepare(&select_sql)
        .map_err(|e| format!("Failed to prepare query: {e}"))?;
    let col_count = stmt.column_count();
    let result_cols: Vec<String> = (0..col_count)
        .map(|i| stmt.column_name(i).unwrap_or("").to_string())
        .collect();

    let mut rows_iter = if let Some(ft) = filter {
        let pat = escape_like_pattern(ft);
        stmt.query([pat])
    } else {
        stmt.query([])
    }
    .map_err(|e| format!("Failed to execute query: {e}"))?;

    let mut rows = Vec::new();
    while let Some(row) = rows_iter
        .next()
        .map_err(|e| format!("Failed to fetch row: {e}"))?
    {
        let mut cells = Vec::with_capacity(col_count);
        for i in 0..col_count {
            let vref = row
                .get_ref(i)
                .map_err(|e| format!("Failed to read cell value: {e}"))?;
            cells.push(convert_value_ref(vref));
        }
        rows.push(cells);
    }

    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(0);
    let truncated = safe_offset.saturating_add(rows.len() as i64)
        < i64::try_from(total_rows).unwrap_or(i64::MAX);

    Ok(SqliteQueryResult {
        columns: result_cols,
        rows,
        total_rows,
        elapsed_ms,
        truncated,
    })
}

/// 剥离 SQL 开头空白与注释，并拦截多语句分号与写操作/写 PRAGMA。
pub fn validate_readonly_sql(sql: &str) -> Result<String, String> {
    let mut trimmed = sql.trim();
    loop {
        trimmed = trimmed.trim_start();
        if let Some(rest) = trimmed.strip_prefix("--") {
            trimmed = rest.split_once('\n').map(|(_, tail)| tail).unwrap_or("");
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("/*") {
            let Some((_, tail)) = rest.split_once("*/") else {
                return Err("Unclosed SQL block comment".to_string());
            };
            trimmed = tail;
            continue;
        }
        break;
    }

    let trimmed = trimmed.trim_end();
    if trimmed.is_empty() {
        return Err("SQL statement cannot be empty".to_string());
    }
    if trimmed.len() > 256 * 1024 {
        return Err("SQL statement is too large (> 256 KB)".to_string());
    }

    // 扫描字符串/标识符引号（含 SQLite 方括号 `[...]` 与反引号 `` `...` ``）之外的分号：仅允许单个末尾分号
    let bytes = trimmed.as_bytes();
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;
    let mut in_bracket = false;
    let mut in_backtick = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut seen_semicolon = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_line_comment {
            if b == b'\n' {
                in_line_comment = false;
            }
            i += 1;
            continue;
        }
        if in_block_comment {
            if b == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                in_block_comment = false;
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if in_single {
            if b == b'\'' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                    i += 2;
                    continue;
                }
                in_single = false;
            }
            i += 1;
            continue;
        }
        if in_double {
            if b == b'"' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'"' {
                    i += 2;
                    continue;
                }
                in_double = false;
            }
            i += 1;
            continue;
        }
        if in_bracket {
            if b == b']' {
                in_bracket = false;
            }
            i += 1;
            continue;
        }
        if in_backtick {
            if b == b'`' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'`' {
                    i += 2;
                    continue;
                }
                in_backtick = false;
            }
            i += 1;
            continue;
        }
        if b == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
            in_line_comment = true;
            i += 2;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            in_block_comment = true;
            i += 2;
            continue;
        }
        if seen_semicolon {
            if b.is_ascii_whitespace() {
                i += 1;
                continue;
            }
            return Err("Only a single read-only SQL statement is allowed".to_string());
        }
        if b == b'\'' {
            in_single = true;
        } else if b == b'"' {
            in_double = true;
        } else if b == b'[' {
            in_bracket = true;
        } else if b == b'`' {
            in_backtick = true;
        } else if b == b';' {
            seen_semicolon = true;
        }
        i += 1;
    }

    let first_kw = trimmed
        .split(|c: char| c.is_ascii_whitespace() || c == '(')
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    if !matches!(first_kw.as_str(), "SELECT" | "WITH" | "PRAGMA" | "EXPLAIN") {
        return Err(format!(
            "Read-only mode only allows SELECT / WITH / PRAGMA / EXPLAIN (got {first_kw})"
        ));
    }
    if first_kw == "PRAGMA" {
        if trimmed.contains('=') {
            return Err("Modifying PRAGMA settings is disabled in read-only mode".to_string());
        }
        // 提取 PRAGMA 名称（去掉可选的 `main.` 等 schema 前缀）并严格匹配只读白名单，
        // 拦截无 `=` 的副作用 PRAGMA 与参数化写语法（如 `PRAGMA user_version(42)`、`PRAGMA wal_checkpoint(TRUNCATE)`）。
        let after_kw = trimmed[6..].trim_start();
        let raw_ident = after_kw
            .split(|c: char| c.is_ascii_whitespace() || matches!(c, '(' | ';'))
            .next()
            .unwrap_or("");
        let pragma_name = raw_ident
            .rsplit('.')
            .next()
            .unwrap_or(raw_ident)
            .trim_matches('"')
            .to_ascii_lowercase();
        const ZERO_ARG_READONLY_PRAGMAS: &[&str] = &[
            "database_list",
            "user_version",
            "schema_version",
            "encoding",
            "page_size",
            "page_count",
            "journal_mode",
            "compile_options",
            "collation_list",
        ];
        const ARG_READONLY_PRAGMAS: &[&str] = &[
            "table_info",
            "table_xinfo",
            "index_list",
            "index_info",
            "index_xinfo",
            "foreign_key_list",
            "integrity_check",
            "quick_check",
        ];
        if ZERO_ARG_READONLY_PRAGMAS.contains(&pragma_name.as_str()) {
            if after_kw.contains('(') {
                return Err(format!(
                    "PRAGMA '{pragma_name}' does not accept arguments in read-only mode"
                ));
            }
        } else if !ARG_READONLY_PRAGMAS.contains(&pragma_name.as_str()) {
            return Err(format!(
                "PRAGMA '{pragma_name}' is not in the read-only allowlist"
            ));
        }
    }

    Ok(trimmed.to_string())
}

/// 在只读 SQLite 会话上执行自定义查询 SQL（最多返回 `max_rows.clamp(1, 2000)` 行），支持通过中断句柄取消慢查询。
pub fn exec_readonly_sqlite_sql_with_interrupt<F>(
    db_path: &Path,
    is_temp_snapshot: bool,
    sql: &str,
    max_rows: usize,
    on_interrupt_handle: F,
) -> Result<SqliteQueryResult, String>
where
    F: FnOnce(rusqlite::InterruptHandle),
{
    let cleaned = validate_readonly_sql(sql)?;
    let started = Instant::now();
    let conn = open_sqlite_readonly_conn(db_path, is_temp_snapshot)?;
    on_interrupt_handle(conn.get_interrupt_handle());
    let cap = max_rows.clamp(1, 2000);

    let mut stmt = conn
        .prepare(&cleaned)
        .map_err(|e| format!("SQL error: {e}"))?;
    let col_count = stmt.column_count();
    let columns: Vec<String> = (0..col_count)
        .map(|i| stmt.column_name(i).unwrap_or("").to_string())
        .collect();

    let mut rows_iter = stmt.query([]).map_err(|e| format!("SQL error: {e}"))?;
    let mut rows = Vec::new();
    let mut truncated = false;
    while let Some(row) = rows_iter
        .next()
        .map_err(|e| format!("SQL fetch error: {e}"))?
    {
        if rows.len() >= cap {
            truncated = true;
            break;
        }
        let mut cells = Vec::with_capacity(col_count);
        for i in 0..col_count {
            let vref = row
                .get_ref(i)
                .map_err(|e| format!("Failed to read cell value: {e}"))?;
            cells.push(convert_value_ref(vref));
        }
        rows.push(cells);
    }

    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(0);
    let total_rows = rows.len() as u64;
    Ok(SqliteQueryResult {
        columns,
        rows,
        total_rows,
        elapsed_ms,
        truncated,
    })
}

/// 读取 `quick-xml` 属性值并按 XML 实体规则解码。
fn xml_attr_string(e: &quick_xml::events::BytesStart<'_>, attr_name: &[u8]) -> Option<String> {
    for attr in e.attributes().flatten() {
        if attr.key.as_ref() == attr_name {
            return attr.unescape_value().ok().map(|v| v.into_owned());
        }
    }
    None
}

/// 解析 Android `SharedPreferences` XML 文件字节流。
pub fn parse_shared_prefs_xml(bytes: &[u8]) -> Result<Vec<KvEntry>, String> {
    if bytes.len() as u64 > MAX_KV_FILE_BYTES {
        return Err("SharedPreferences XML exceeds 8 MiB limit".to_string());
    }
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(Vec::new());
    }

    let mut reader = Reader::from_reader(bytes);
    reader.config_mut().trim_text(false);
    let mut buf = Vec::new();
    let mut entries = Vec::new();

    let mut cur_string_key: Option<String> = None;
    let mut cur_string_val = String::new();
    let mut cur_set_key: Option<String> = None;
    let mut cur_set_items: Vec<String> = Vec::new();
    let mut in_set_item = false;
    let mut cur_set_item = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let tag = e.name();
                match tag.as_ref() {
                    b"string" => {
                        if cur_set_key.is_some() {
                            in_set_item = true;
                            cur_set_item.clear();
                        } else {
                            cur_string_key = xml_attr_string(e, b"name");
                            cur_string_val.clear();
                        }
                    }
                    b"set" => {
                        cur_set_key = xml_attr_string(e, b"name");
                        cur_set_items.clear();
                    }
                    b"int" | b"long" | b"float" | b"boolean" => {
                        if let Some(key) = xml_attr_string(e, b"name") {
                            let val = xml_attr_string(e, b"value").unwrap_or_default();
                            entries.push(KvEntry {
                                key,
                                value_type: String::from_utf8_lossy(tag.as_ref()).into_owned(),
                                value: val,
                            });
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let tag = e.name();
                match tag.as_ref() {
                    b"string" => {
                        if cur_set_key.is_some() {
                            cur_set_items.push(String::new());
                        } else if let Some(key) = xml_attr_string(e, b"name") {
                            entries.push(KvEntry {
                                key,
                                value_type: "string".to_string(),
                                value: String::new(),
                            });
                        }
                    }
                    b"set" => {
                        if let Some(key) = xml_attr_string(e, b"name") {
                            entries.push(KvEntry {
                                key,
                                value_type: "string_set".to_string(),
                                value: "[]".to_string(),
                            });
                        }
                    }
                    b"int" | b"long" | b"float" | b"boolean" => {
                        if let Some(key) = xml_attr_string(e, b"name") {
                            let val = xml_attr_string(e, b"value").unwrap_or_default();
                            entries.push(KvEntry {
                                key,
                                value_type: String::from_utf8_lossy(tag.as_ref()).into_owned(),
                                value: val,
                            });
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                let text = e
                    .unescape()
                    .map(|v| v.into_owned())
                    .unwrap_or_else(|_| String::from_utf8_lossy(e.as_ref()).into_owned());
                if in_set_item {
                    cur_set_item.push_str(&text);
                } else if cur_string_key.is_some() {
                    cur_string_val.push_str(&text);
                }
            }
            Ok(Event::CData(e)) => {
                let text = String::from_utf8_lossy(e.as_ref());
                if in_set_item {
                    cur_set_item.push_str(&text);
                } else if cur_string_key.is_some() {
                    cur_string_val.push_str(&text);
                }
            }
            Ok(Event::End(ref e)) => match e.name().as_ref() {
                b"string" => {
                    if in_set_item {
                        cur_set_items.push(std::mem::take(&mut cur_set_item));
                        in_set_item = false;
                    } else if let Some(key) = cur_string_key.take() {
                        entries.push(KvEntry {
                            key,
                            value_type: "string".to_string(),
                            value: std::mem::take(&mut cur_string_val),
                        });
                    }
                }
                b"set" => {
                    if let Some(key) = cur_set_key.take() {
                        let json = serde_json::to_string(&cur_set_items)
                            .unwrap_or_else(|_| "[]".to_string());
                        entries.push(KvEntry {
                            key,
                            value_type: "string_set".to_string(),
                            value: json,
                        });
                        cur_set_items.clear();
                    }
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("Failed to parse SharedPreferences XML: {e}")),
            _ => {}
        }
        buf.clear();
    }

    // 按 last-wins 语义对重复键去重，保留最后出现的项，避免原文件含重复键时后续编辑保存报 Duplicate key
    let mut dedup: std::collections::HashMap<String, KvEntry> =
        std::collections::HashMap::with_capacity(entries.len());
    for entry in entries {
        dedup.insert(entry.key.clone(), entry);
    }
    let mut entries: Vec<KvEntry> = dedup.into_values().collect();
    entries.sort_by_key(|a| a.key.to_ascii_lowercase());
    Ok(entries)
}

/// 判断 `SharedPreferences` 条目是否包含 AndroidX `EncryptedSharedPreferences` 加密元数据键。
pub fn is_encrypted_shared_prefs(entries: &[KvEntry]) -> bool {
    entries.iter().any(|e| {
        e.key
            .starts_with("__androidx_security_crypto_encrypted_prefs_")
    })
}

/// 校验字符串仅包含 XML 1.0 合法字符（拒绝会导致 Android `XmlPullParser` 解析崩溃的控制字符与非字符）。
fn validate_xml10_str(input: &str, label: &str) -> Result<(), String> {
    for ch in input.chars() {
        let code = ch as u32;
        let illegal = code <= 0x08
            || code == 0x0B
            || code == 0x0C
            || (0x0E..=0x1F).contains(&code)
            || code == 0xFFFE
            || code == 0xFFFF;
        if illegal {
            return Err(format!(
                "{label} contains illegal XML 1.0 character (U+{code:04X})"
            ));
        }
    }
    Ok(())
}

/// 按 Android `SharedPreferences` / Java 规范格式化 `f32`（支持有限值与 `NaN` / `Infinity` / `-Infinity`）。
fn format_java_float(v: f32) -> String {
    if v.is_nan() {
        "NaN".to_string()
    } else if v.is_infinite() {
        if v.is_sign_positive() {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        }
    } else {
        v.to_string()
    }
}

fn escape_xml_attr(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\n' => out.push_str("&#10;"),
            '\r' => out.push_str("&#13;"),
            '\t' => out.push_str("&#9;"),
            _ => out.push(ch),
        }
    }
    out
}

fn escape_xml_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\r' => out.push_str("&#13;"),
            _ => out.push(ch),
        }
    }
    out
}

/// 将 `KvEntry` 列表无损序列化为 Android `SharedPreferences` XML（校验键唯一、类型合法与加密锁定）。
pub fn serialize_shared_prefs_xml(entries: &[KvEntry]) -> Result<Vec<u8>, String> {
    if is_encrypted_shared_prefs(entries) {
        return Err("EncryptedSharedPreferences cannot be edited".to_string());
    }
    let mut seen = std::collections::HashSet::with_capacity(entries.len());
    let mut sorted: Vec<&KvEntry> = Vec::with_capacity(entries.len());
    for e in entries {
        if !seen.insert(e.key.as_str()) {
            return Err(format!("Duplicate key: {}", e.key));
        }
        sorted.push(e);
    }
    sorted.sort_by_key(|a| a.key.to_ascii_lowercase());

    let mut xml = String::from("<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n");
    if sorted.is_empty() {
        xml.push_str("<map />\n");
    } else {
        xml.push_str("<map>\n");
        for e in sorted {
            validate_xml10_str(&e.key, "Key")?;
            let name = escape_xml_attr(&e.key);
            match e.value_type.as_str() {
                "string" => {
                    validate_xml10_str(&e.value, &format!("Value for key '{}'", e.key))?;
                    xml.push_str(&format!(
                        "    <string name=\"{name}\">{}</string>\n",
                        escape_xml_text(&e.value)
                    ));
                }
                "int" => {
                    let v: i32 = e.value.trim().parse().map_err(|_| {
                        format!("Invalid int value for key '{}': {}", e.key, e.value)
                    })?;
                    xml.push_str(&format!("    <int name=\"{name}\" value=\"{v}\" />\n"));
                }
                "long" => {
                    let v: i64 = e.value.trim().parse().map_err(|_| {
                        format!("Invalid long value for key '{}': {}", e.key, e.value)
                    })?;
                    xml.push_str(&format!("    <long name=\"{name}\" value=\"{v}\" />\n"));
                }
                "float" => {
                    let raw = e.value.trim();
                    let v: f32 = match raw {
                        "NaN" => f32::NAN,
                        "Infinity" | "+Infinity" => f32::INFINITY,
                        "-Infinity" => f32::NEG_INFINITY,
                        _ => raw.parse().map_err(|_| {
                            format!("Invalid float value for key '{}': {}", e.key, e.value)
                        })?,
                    };
                    let formatted = format_java_float(v);
                    xml.push_str(&format!(
                        "    <float name=\"{name}\" value=\"{formatted}\" />\n"
                    ));
                }
                "boolean" => {
                    let v = match e.value.trim() {
                        "true" => "true",
                        "false" => "false",
                        _ => {
                            return Err(format!(
                                "Invalid boolean value for key '{}': {}",
                                e.key, e.value
                            ));
                        }
                    };
                    xml.push_str(&format!("    <boolean name=\"{name}\" value=\"{v}\" />\n"));
                }
                "string_set" => {
                    let items: Vec<String> = serde_json::from_str(&e.value).map_err(|_| {
                        format!(
                            "Invalid string_set JSON array for key '{}': {}",
                            e.key, e.value
                        )
                    })?;
                    if items.is_empty() {
                        xml.push_str(&format!("    <set name=\"{name}\" />\n"));
                    } else {
                        xml.push_str(&format!("    <set name=\"{name}\">\n"));
                        for item in items {
                            validate_xml10_str(
                                &item,
                                &format!("StringSet item for key '{}'", e.key),
                            )?;
                            xml.push_str(&format!(
                                "        <string>{}</string>\n",
                                escape_xml_text(&item)
                            ));
                        }
                        xml.push_str("    </set>\n");
                    }
                }
                other => {
                    return Err(format!(
                        "Unsupported SharedPreferences type '{other}' for key '{}'",
                        e.key
                    ));
                }
            }
        }
        xml.push_str("</map>\n");
    }

    let bytes = xml.into_bytes();
    if bytes.len() as u64 > MAX_KV_FILE_BYTES {
        return Err("Serialized SharedPreferences XML exceeds 8 MiB limit".to_string());
    }
    Ok(bytes)
}

fn encode_varint(mut v: u64, out: &mut Vec<u8>) {
    loop {
        let mut b = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            b |= 0x80;
        }
        out.push(b);
        if v == 0 {
            break;
        }
    }
}

fn encode_len_delimited(field_num: u32, payload: &[u8], out: &mut Vec<u8>) {
    encode_varint((u64::from(field_num) << 3) | 2, out);
    encode_varint(payload.len() as u64, out);
    out.extend_from_slice(payload);
}

/// 从原始 `PreferencesProto.PreferenceMap` 字节流提取 `bytes` 字段原值（field 8），保证未修改的二进制项写回零失真。
pub fn extract_datastore_raw_bytes(data: &[u8]) -> std::collections::HashMap<String, Vec<u8>> {
    let mut map = std::collections::HashMap::new();
    let mut pos = 0;
    while pos < data.len() {
        let Some((field_num, wire_type)) = read_tag(data, &mut pos) else {
            break;
        };
        if field_num != 1 || wire_type != 2 {
            if skip_proto_field(data, &mut pos, wire_type).is_none() {
                break;
            }
            continue;
        }
        let Some(entry_bytes) = read_len_delimited(data, &mut pos) else {
            break;
        };
        let mut epos = 0;
        let mut key: Option<String> = None;
        let mut raw_bytes: Option<Vec<u8>> = None;
        while epos < entry_bytes.len() {
            let Some((efield, ewire)) = read_tag(entry_bytes, &mut epos) else {
                break;
            };
            match (efield, ewire) {
                (1, 2) => {
                    if let Some(s) = read_len_delimited(entry_bytes, &mut epos)
                        && let Ok(k) = std::str::from_utf8(s)
                    {
                        key = Some(k.to_string());
                    }
                }
                (2, 2) => {
                    if let Some(vbytes) = read_len_delimited(entry_bytes, &mut epos) {
                        let mut vpos = 0;
                        while vpos < vbytes.len() {
                            let Some((vf, vw)) = read_tag(vbytes, &mut vpos) else {
                                break;
                            };
                            if vf == 8 && vw == 2 {
                                if let Some(b) = read_len_delimited(vbytes, &mut vpos) {
                                    raw_bytes = Some(b.to_vec());
                                }
                            } else if skip_proto_field(vbytes, &mut vpos, vw).is_none() {
                                break;
                            }
                        }
                    }
                }
                _ => {
                    if skip_proto_field(entry_bytes, &mut epos, ewire).is_none() {
                        break;
                    }
                }
            }
        }
        if let Some(b) = raw_bytes {
            map.insert(key.unwrap_or_default(), b);
        }
    }
    map
}

/// 将 `KvEntry` 列表无损编码为 AndroidX `PreferencesProto.PreferenceMap`（仅允许保留已提取的原始 `bytes` 字段）。
pub fn serialize_preferences_datastore(
    entries: &[KvEntry],
    preserved_bytes: &std::collections::HashMap<String, Vec<u8>>,
) -> Result<Vec<u8>, String> {
    let mut seen = std::collections::HashSet::with_capacity(entries.len());
    let mut sorted: Vec<&KvEntry> = Vec::with_capacity(entries.len());
    for e in entries {
        if !seen.insert(e.key.as_str()) {
            return Err(format!("Duplicate key: {}", e.key));
        }
        sorted.push(e);
    }
    sorted.sort_by_key(|a| a.key.to_ascii_lowercase());

    let mut out = Vec::new();
    for e in sorted {
        let mut val_buf = Vec::new();
        match e.value_type.as_str() {
            "boolean" => {
                let flag = match e.value.trim() {
                    "true" => 1u64,
                    "false" => 0u64,
                    _ => {
                        return Err(format!(
                            "Invalid boolean value for key '{}': {}",
                            e.key, e.value
                        ));
                    }
                };
                encode_varint(1 << 3, &mut val_buf);
                encode_varint(flag, &mut val_buf);
            }
            "float" => {
                let raw = e.value.trim();
                let v: f32 = match raw {
                    "NaN" => f32::NAN,
                    "Infinity" | "+Infinity" => f32::INFINITY,
                    "-Infinity" => f32::NEG_INFINITY,
                    _ => raw.parse().map_err(|_| {
                        format!("Invalid float value for key '{}': {}", e.key, e.value)
                    })?,
                };
                encode_varint((2 << 3) | 5, &mut val_buf);
                val_buf.extend_from_slice(&v.to_le_bytes());
            }
            "int" => {
                let v: i32 =
                    e.value.trim().parse().map_err(|_| {
                        format!("Invalid int value for key '{}': {}", e.key, e.value)
                    })?;
                encode_varint(3 << 3, &mut val_buf);
                // Protobuf int32 负数按 64 位补码 varint 编码，与 decode_pref_value 的 `as i32` 互逆
                encode_varint((v as i64) as u64, &mut val_buf);
            }
            "long" => {
                let v: i64 =
                    e.value.trim().parse().map_err(|_| {
                        format!("Invalid long value for key '{}': {}", e.key, e.value)
                    })?;
                encode_varint(4 << 3, &mut val_buf);
                encode_varint(v as u64, &mut val_buf);
            }
            "string" => {
                encode_len_delimited(5, e.value.as_bytes(), &mut val_buf);
            }
            "string_set" => {
                let items: Vec<String> = serde_json::from_str(&e.value).map_err(|_| {
                    format!(
                        "Invalid string_set JSON array for key '{}': {}",
                        e.key, e.value
                    )
                })?;
                let mut set_buf = Vec::new();
                for item in items {
                    encode_len_delimited(1, item.as_bytes(), &mut set_buf);
                }
                encode_len_delimited(6, &set_buf, &mut val_buf);
            }
            "double" => {
                let raw = e.value.trim();
                let v: f64 = match raw {
                    "NaN" => f64::NAN,
                    "Infinity" | "+Infinity" => f64::INFINITY,
                    "-Infinity" => f64::NEG_INFINITY,
                    _ => raw.parse().map_err(|_| {
                        format!("Invalid double value for key '{}': {}", e.key, e.value)
                    })?,
                };
                encode_varint((7 << 3) | 1, &mut val_buf);
                val_buf.extend_from_slice(&v.to_le_bytes());
            }
            "bytes" => {
                let raw = preserved_bytes.get(&e.key).ok_or_else(|| {
                    format!(
                        "Cannot write bytes key '{}': original raw bytes are unavailable",
                        e.key
                    )
                })?;
                encode_len_delimited(8, raw, &mut val_buf);
            }
            other => {
                return Err(format!(
                    "Unsupported DataStore type '{other}' for key '{}'",
                    e.key
                ));
            }
        }

        let mut entry_buf = Vec::new();
        if !e.key.is_empty() {
            encode_len_delimited(1, e.key.as_bytes(), &mut entry_buf);
        }
        encode_len_delimited(2, &val_buf, &mut entry_buf);
        encode_len_delimited(1, &entry_buf, &mut out);
    }

    if out.len() as u64 > MAX_KV_FILE_BYTES {
        return Err("Serialized DataStore exceeds 8 MiB limit".to_string());
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Protobuf Wire 读取原语与 Jetpack DataStore 解码
// ---------------------------------------------------------------------------

fn read_varint(data: &[u8], pos: &mut usize) -> Option<u64> {
    let mut result = 0u64;
    let mut shift = 0u32;
    loop {
        let b = *data.get(*pos)?;
        *pos += 1;
        if shift >= 64 {
            return None;
        }
        // 第 10 字节（shift == 63）仅允许最低位为 1（b <= 0x01），否则发生 u64 溢出
        if shift == 63 && b > 0x01 {
            return None;
        }
        result |= u64::from(b & 0x7f) << shift;
        if b & 0x80 == 0 {
            return Some(result);
        }
        shift += 7;
    }
}

fn read_tag(data: &[u8], pos: &mut usize) -> Option<(u32, u8)> {
    let key = read_varint(data, pos)?;
    let field_num = u32::try_from(key >> 3).ok()?;
    if field_num == 0 {
        return None;
    }
    Some((field_num, (key & 0x07) as u8))
}

fn read_len_delimited<'a>(data: &'a [u8], pos: &mut usize) -> Option<&'a [u8]> {
    let len = usize::try_from(read_varint(data, pos)?).ok()?;
    let end = pos.checked_add(len)?;
    let slice = data.get(*pos..end)?;
    *pos = end;
    Some(slice)
}

fn skip_proto_field(data: &[u8], pos: &mut usize, wire_type: u8) -> Option<()> {
    match wire_type {
        0 => {
            read_varint(data, pos)?;
        }
        1 => {
            *pos = pos.checked_add(8)?;
            if *pos > data.len() {
                return None;
            }
        }
        2 => {
            read_len_delimited(data, pos)?;
        }
        5 => {
            *pos = pos.checked_add(4)?;
            if *pos > data.len() {
                return None;
            }
        }
        _ => return None,
    }
    Some(())
}

/// 解析 AndroidX `PreferencesProto.StringSet`（repeated string strings = 1）。
fn decode_pref_string_set(data: &[u8]) -> Option<Vec<String>> {
    let mut pos = 0;
    let mut out = Vec::new();
    while pos < data.len() {
        let (field_num, wire_type) = read_tag(data, &mut pos)?;
        if field_num == 1 && wire_type == 2 {
            let slice = read_len_delimited(data, &mut pos)?;
            out.push(std::str::from_utf8(slice).ok()?.to_string());
        } else {
            skip_proto_field(data, &mut pos, wire_type)?;
        }
    }
    Some(out)
}

/// 解析 AndroidX `PreferencesProto.Value` oneof 消息。
fn decode_pref_value(data: &[u8]) -> Option<(String, String)> {
    let mut pos = 0;
    let mut result: Option<(String, String)> = None;
    while pos < data.len() {
        let (field_num, wire_type) = read_tag(data, &mut pos)?;
        match (field_num, wire_type) {
            (1, 0) => {
                let v = read_varint(data, &mut pos)?;
                result = Some(("boolean".to_string(), (v != 0).to_string()));
            }
            (2, 5) => {
                let end = pos.checked_add(4)?;
                let b: [u8; 4] = data.get(pos..end)?.try_into().ok()?;
                pos = end;
                result = Some(("float".to_string(), f32::from_le_bytes(b).to_string()));
            }
            (3, 0) => {
                let v = read_varint(data, &mut pos)? as i32;
                result = Some(("int".to_string(), v.to_string()));
            }
            (4, 0) => {
                let v = read_varint(data, &mut pos)? as i64;
                result = Some(("long".to_string(), v.to_string()));
            }
            (5, 2) => {
                let slice = read_len_delimited(data, &mut pos)?;
                let s = std::str::from_utf8(slice).ok()?.to_string();
                result = Some(("string".to_string(), s));
            }
            (6, 2) => {
                let slice = read_len_delimited(data, &mut pos)?;
                let set = decode_pref_string_set(slice)?;
                let json = serde_json::to_string(&set).unwrap_or_else(|_| "[]".to_string());
                result = Some(("string_set".to_string(), json));
            }
            (7, 1) => {
                let end = pos.checked_add(8)?;
                let b: [u8; 8] = data.get(pos..end)?.try_into().ok()?;
                pos = end;
                result = Some(("double".to_string(), f64::from_le_bytes(b).to_string()));
            }
            (8, 2) => {
                const MAX_DS_BYTES_PREVIEW: usize = 4096;
                let slice = read_len_delimited(data, &mut pos)?;
                let preview_len = slice.len().min(MAX_DS_BYTES_PREVIEW);
                let suffix = if slice.len() > preview_len {
                    " …"
                } else {
                    ""
                };
                result = Some((
                    "bytes".to_string(),
                    format!(
                        "<{} B> {}{}",
                        slice.len(),
                        BASE64.encode(&slice[..preview_len]),
                        suffix
                    ),
                ));
            }
            _ => {
                skip_proto_field(data, &mut pos, wire_type)?;
            }
        }
    }
    result
}

/// 尝试按 AndroidX `PreferencesProto.PreferenceMap` 严格解码。
fn try_decode_preferences_datastore(data: &[u8]) -> Option<Vec<KvEntry>> {
    let mut pos = 0;
    let mut entries = Vec::new();
    while pos < data.len() {
        let (field_num, wire_type) = read_tag(data, &mut pos)?;
        if field_num != 1 || wire_type != 2 {
            return None;
        }
        let entry_bytes = read_len_delimited(data, &mut pos)?;
        let mut epos = 0;
        let mut key: Option<String> = None;
        let mut val: Option<(String, String)> = None;
        while epos < entry_bytes.len() {
            let (efield, ewire) = read_tag(entry_bytes, &mut epos)?;
            match (efield, ewire) {
                (1, 2) => {
                    let s = read_len_delimited(entry_bytes, &mut epos)?;
                    key = Some(std::str::from_utf8(s).ok()?.to_string());
                }
                (2, 2) => {
                    let v = read_len_delimited(entry_bytes, &mut epos)?;
                    val = decode_pref_value(v);
                }
                _ => {
                    skip_proto_field(entry_bytes, &mut epos, ewire)?;
                }
            }
        }
        // Proto3 会省略默认值字段 1（空字符串键 `""`），存在有效值时允许回退为空键
        let (vtype, vstr) = val?;
        let k = key.unwrap_or_default();
        entries.push(KvEntry {
            key: k,
            value_type: vtype,
            value: vstr,
        });
    }
    if pos != data.len() {
        return None;
    }
    // 按 Protobuf map 规范采用 last-wins 去重，防止原文件重复键阻断编辑保存
    let mut dedup: std::collections::HashMap<String, KvEntry> =
        std::collections::HashMap::with_capacity(entries.len());
    for entry in entries {
        dedup.insert(entry.key.clone(), entry);
    }
    let mut entries: Vec<KvEntry> = dedup.into_values().collect();
    entries.sort_by_key(|a| a.key.to_ascii_lowercase());
    Some(entries)
}

/// 判断字节序列是否更像是可打印 UTF-8 文本而非二进制消息。
fn looks_like_printable_utf8(slice: &[u8]) -> Option<&str> {
    let s = std::str::from_utf8(slice).ok()?;
    if s.chars()
        .all(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'))
    {
        Some(s)
    } else {
        None
    }
}

/// 递归解码任意 Protobuf Wire Format 载荷为可读 JSON 值（带深度与字段数上限）。
fn decode_proto_wire_to_json(
    data: &[u8],
    depth: usize,
    fields_budget: &mut usize,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    if depth > MAX_PROTO_DEPTH {
        return None;
    }
    let mut pos = 0;
    let mut map = serde_json::Map::new();
    while pos < data.len() {
        if *fields_budget == 0 {
            break;
        }
        let (field_num, wire_type) = read_tag(data, &mut pos)?;
        *fields_budget -= 1;
        let key = format!("#{field_num}");
        let val = match wire_type {
            0 => serde_json::Value::from(read_varint(data, &mut pos)?),
            1 => {
                let end = pos.checked_add(8)?;
                let b: [u8; 8] = data.get(pos..end)?.try_into().ok()?;
                pos = end;
                serde_json::Value::String(format!("0x{:016x}", u64::from_le_bytes(b)))
            }
            5 => {
                let end = pos.checked_add(4)?;
                let b: [u8; 4] = data.get(pos..end)?.try_into().ok()?;
                pos = end;
                serde_json::Value::String(format!("0x{:08x}", u32::from_le_bytes(b)))
            }
            2 => {
                let slice = read_len_delimited(data, &mut pos)?;
                if slice.is_empty() {
                    serde_json::Value::String(String::new())
                } else if let Some(s) = looks_like_printable_utf8(slice) {
                    serde_json::Value::String(s.to_string())
                } else if depth < MAX_PROTO_DEPTH
                    && let Some(nested) = decode_proto_wire_to_json(slice, depth + 1, fields_budget)
                    && !nested.is_empty()
                {
                    serde_json::Value::Object(nested)
                } else {
                    serde_json::Value::String(format!(
                        "<{} B> {}",
                        slice.len(),
                        BASE64.encode(&slice[..slice.len().min(48)])
                    ))
                }
            }
            _ => return None,
        };
        if let Some(existing) = map.get_mut(&key) {
            match existing {
                serde_json::Value::Array(arr) => arr.push(val),
                _ => {
                    let prev = existing.take();
                    *existing = serde_json::Value::Array(vec![prev, val]);
                }
            }
        } else {
            map.insert(key, val);
        }
    }
    if pos != data.len() {
        return None;
    }
    Some(map)
}

/// 将任意 Protobuf Wire Format 载荷解码为扁平 `KvEntry` 列表。
fn decode_proto_wire_entries(data: &[u8]) -> Result<Vec<KvEntry>, String> {
    let mut pos = 0;
    let mut budget = MAX_PROTO_FIELDS;
    let mut entries = Vec::new();
    while pos < data.len() && budget > 0 {
        let (field_num, wire_type) =
            read_tag(data, &mut pos).ok_or_else(|| "Invalid Protobuf wire tag".to_string())?;
        budget -= 1;
        let key = format!("field #{field_num}");
        let (vtype, value) = match wire_type {
            0 => {
                let v = read_varint(data, &mut pos)
                    .ok_or_else(|| "Truncated Protobuf varint".to_string())?;
                ("varint".to_string(), v.to_string())
            }
            1 => {
                let end = pos
                    .checked_add(8)
                    .ok_or_else(|| "Truncated Protobuf fixed64".to_string())?;
                let b: [u8; 8] = data
                    .get(pos..end)
                    .ok_or_else(|| "Truncated Protobuf fixed64".to_string())?
                    .try_into()
                    .unwrap_or([0u8; 8]);
                pos = end;
                (
                    "fixed64".to_string(),
                    format!(
                        "{} (0x{:016x})",
                        u64::from_le_bytes(b),
                        u64::from_le_bytes(b)
                    ),
                )
            }
            5 => {
                let end = pos
                    .checked_add(4)
                    .ok_or_else(|| "Truncated Protobuf fixed32".to_string())?;
                let b: [u8; 4] = data
                    .get(pos..end)
                    .ok_or_else(|| "Truncated Protobuf fixed32".to_string())?
                    .try_into()
                    .unwrap_or([0u8; 4]);
                pos = end;
                (
                    "fixed32".to_string(),
                    format!(
                        "{} (0x{:08x})",
                        u32::from_le_bytes(b),
                        u32::from_le_bytes(b)
                    ),
                )
            }
            2 => {
                let slice = read_len_delimited(data, &mut pos)
                    .ok_or_else(|| "Truncated Protobuf length-delimited field".to_string())?;
                if slice.is_empty() {
                    ("bytes".to_string(), String::new())
                } else if let Some(s) = looks_like_printable_utf8(slice) {
                    ("string".to_string(), s.to_string())
                } else {
                    let mut sub_budget = budget;
                    let nested_opt = decode_proto_wire_to_json(slice, 1, &mut sub_budget);
                    // 无论嵌套探测成功或失败，都将已消耗预算同步扣回外层，防止畸形输入反复白嫖预算放大
                    budget = sub_budget;
                    if let Some(nested) = nested_opt
                        && !nested.is_empty()
                    {
                        (
                            "message".to_string(),
                            serde_json::to_string_pretty(&nested).unwrap_or_default(),
                        )
                    } else {
                        let preview_len = slice.len().min(4096);
                        let suffix = if slice.len() > preview_len {
                            " …"
                        } else {
                            ""
                        };
                        (
                            "bytes".to_string(),
                            format!(
                                "<{} B> {}{}",
                                slice.len(),
                                BASE64.encode(&slice[..preview_len]),
                                suffix
                            ),
                        )
                    }
                }
            }
            other => {
                return Err(format!("Unsupported Protobuf wire type: {other}"));
            }
        };
        entries.push(KvEntry {
            key,
            value_type: vtype,
            value,
        });
    }
    Ok(entries)
}

/// 解析 Jetpack DataStore 文件（`.preferences_pb` 精确解码 + 自定义 `.pb` 通用 Proto Wire 回退）。
/// 返回 `(detected_schema, entries)`，其中 `detected_schema` 为 `"preferences_datastore"` 或 `"proto_wire"`。
pub fn parse_datastore_bytes(
    bytes: &[u8],
    file_name: &str,
) -> Result<(String, Vec<KvEntry>), String> {
    if bytes.len() as u64 > MAX_KV_FILE_BYTES {
        return Err("DataStore file exceeds 8 MiB limit".to_string());
    }
    let is_prefs_ext = file_name.to_ascii_lowercase().ends_with(".preferences_pb");
    if bytes.is_empty() {
        return Ok((
            if is_prefs_ext {
                "preferences_datastore"
            } else {
                "proto_wire"
            }
            .to_string(),
            Vec::new(),
        ));
    }

    if let Some(entries) = try_decode_preferences_datastore(bytes)
        && (is_prefs_ext || !entries.is_empty())
    {
        return Ok(("preferences_datastore".to_string(), entries));
    }

    let entries = decode_proto_wire_entries(bytes)?;
    Ok(("proto_wire".to_string(), entries))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_field_len(field_num: u64, payload: &[u8], out: &mut Vec<u8>) {
        encode_varint((field_num << 3) | 2, out);
        encode_varint(payload.len() as u64, out);
        out.extend_from_slice(payload);
    }

    fn encode_pref_entry(key: &str, value_bytes: &[u8], out: &mut Vec<u8>) {
        let mut entry = Vec::new();
        encode_field_len(1, key.as_bytes(), &mut entry);
        encode_field_len(2, value_bytes, &mut entry);
        encode_field_len(1, &entry, out);
    }

    #[test]
    fn test_parse_shared_prefs_xml_all_types() {
        let xml = br#"<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
        <map>
            <boolean name="dark_mode" value="true" />
            <int name="launch_count" value="42" />
            <long name="last_sync" value="1797823346000" />
            <float name="ratio" value="1.5" />
            <string name="greeting">Hello &amp; &lt;World&gt;</string>
            <string name="empty_str" />
            <set name="tags">
                <string>alpha</string>
                <string>beta</string>
            </set>
            <set name="empty_set" />
        </map>"#;

        let entries = parse_shared_prefs_xml(xml).unwrap();
        let find = |k: &str| entries.iter().find(|e| e.key == k).unwrap();
        assert_eq!(find("dark_mode").value_type, "boolean");
        assert_eq!(find("dark_mode").value, "true");
        assert_eq!(find("launch_count").value, "42");
        assert_eq!(find("last_sync").value, "1797823346000");
        assert_eq!(find("ratio").value, "1.5");
        assert_eq!(find("greeting").value, "Hello & <World>");
        assert_eq!(find("empty_str").value, "");
        assert_eq!(find("tags").value_type, "string_set");
        assert_eq!(find("tags").value, r#"["alpha","beta"]"#);
        assert_eq!(find("empty_set").value, "[]");
    }

    #[test]
    fn test_parse_preferences_datastore_all_types() {
        let mut pb = Vec::new();
        // boolean (1)
        let mut v = Vec::new();
        encode_varint(1 << 3, &mut v);
        encode_varint(1, &mut v);
        encode_pref_entry("k_bool", &v, &mut pb);
        // float (2)
        v.clear();
        encode_varint((2 << 3) | 5, &mut v);
        v.extend_from_slice(&2.5f32.to_le_bytes());
        encode_pref_entry("k_float", &v, &mut pb);
        // int (3)
        v.clear();
        encode_varint(3 << 3, &mut v);
        encode_varint((-7i32) as u64, &mut v);
        encode_pref_entry("k_int", &v, &mut pb);
        // long (4)
        v.clear();
        encode_varint(4 << 3, &mut v);
        encode_varint(9_876_543_210u64, &mut v);
        encode_pref_entry("k_long", &v, &mut pb);
        // string (5)
        v.clear();
        encode_field_len(5, "你好".as_bytes(), &mut v);
        encode_pref_entry("k_str", &v, &mut pb);
        // string_set (6)
        v.clear();
        let mut set_msg = Vec::new();
        encode_field_len(1, b"a", &mut set_msg);
        encode_field_len(1, b"b", &mut set_msg);
        encode_field_len(6, &set_msg, &mut v);
        encode_pref_entry("k_set", &v, &mut pb);
        // double (7)
        v.clear();
        encode_varint((7 << 3) | 1, &mut v);
        v.extend_from_slice(&3.125f64.to_le_bytes());
        encode_pref_entry("k_double", &v, &mut pb);
        // bytes (8)
        v.clear();
        encode_field_len(8, &[1, 2, 3], &mut v);
        encode_pref_entry("k_bytes", &v, &mut pb);

        let (schema, entries) = parse_datastore_bytes(&pb, "settings.preferences_pb").unwrap();
        assert_eq!(schema, "preferences_datastore");
        assert_eq!(entries.len(), 8);
        let find = |k: &str| entries.iter().find(|e| e.key == k).unwrap();
        assert_eq!(find("k_bool").value, "true");
        assert_eq!(find("k_float").value, "2.5");
        assert_eq!(find("k_int").value, "-7");
        assert_eq!(find("k_long").value, "9876543210");
        assert_eq!(find("k_str").value, "你好");
        assert_eq!(find("k_set").value, r#"["a","b"]"#);
        assert_eq!(find("k_double").value, "3.125");
        assert!(find("k_bytes").value.contains("<3 B>"));

        // 超大 bytes 字段（> 4 KiB）应截断 Base64 预览并保留总字节数
        let mut big_pb = Vec::new();
        let mut big_v = Vec::new();
        let big_payload = vec![0xABu8; 5000];
        encode_field_len(8, &big_payload, &mut big_v);
        encode_pref_entry("k_big_bytes", &big_v, &mut big_pb);
        let (_, big_entries) = parse_datastore_bytes(&big_pb, "big.preferences_pb").unwrap();
        assert!(big_entries[0].value.starts_with("<5000 B> "));
        assert!(big_entries[0].value.ends_with(" …"));
    }

    #[test]
    fn test_parse_proto_wire_fallback() {
        let mut raw = Vec::new();
        encode_field_len(2, b"device-token-abc", &mut raw);
        encode_varint(3 << 3, &mut raw);
        encode_varint(2026, &mut raw);

        let (schema, entries) = parse_datastore_bytes(&raw, "session.pb").unwrap();
        assert_eq!(schema, "proto_wire");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].key, "field #2");
        assert_eq!(entries[0].value, "device-token-abc");
        assert_eq!(entries[1].key, "field #3");
        assert_eq!(entries[1].value, "2026");
    }

    #[test]
    fn test_sqlite_inspect_query_and_readonly_sql() {
        let tmp_dir =
            std::env::temp_dir().join(format!("logcat_studio_sqlite_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("demo.db");

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB);
                 INSERT INTO users VALUES (1, 'Alice', 9.5, X'DEADBEEF');
                 INSERT INTO users VALUES (2, 'Bob', NULL, NULL);
                 INSERT INTO users VALUES (3, 'Alice_2', 7.0, X'0102');",
            )
            .unwrap();
        }

        let info = inspect_sqlite_db(
            &db_path,
            false,
            "snap1".to_string(),
            "demo.db".to_string(),
            db_path.to_string_lossy().to_string(),
            std::fs::metadata(&db_path).unwrap().len(),
            false,
            0,
        )
        .unwrap();
        assert_eq!(info.tables.len(), 1);
        assert_eq!(info.tables[0].name, "users");
        assert_eq!(info.tables[0].row_count, 3);
        assert_eq!(info.tables[0].columns.len(), 4);

        let page = query_sqlite_table(
            &db_path,
            false,
            "users",
            2,
            0,
            Some("id"),
            Some("DESC"),
            Some("Alice"),
        )
        .unwrap();
        assert_eq!(page.total_rows, 2);
        assert_eq!(page.rows.len(), 2);
        assert!(matches!(page.rows[0][0], SqliteCellValue::Integer(3)));
        assert!(matches!(
            page.rows[1][3],
            SqliteCellValue::Blob { size: 4, .. }
        ));
        // 验证 BLOB 变体序列化键名为 camelCase 的 hexPreview
        let blob_json = serde_json::to_value(&page.rows[1][3]).unwrap();
        assert_eq!(blob_json["kind"], "blob");
        assert!(
            blob_json["value"].get("hexPreview").is_some(),
            "expected camelCase hexPreview field, got: {blob_json}"
        );
        assert!(blob_json["value"].get("hex_preview").is_none());

        // 只读 SQL 放行 SELECT / PRAGMA table_info / PRAGMA user_version，拒绝写语句与副作用 PRAGMA
        let ok_res = exec_readonly_sqlite_sql_with_interrupt(
            &db_path,
            false,
            "/* c */ SELECT name FROM users ORDER BY id;",
            10,
            |_| {},
        )
        .unwrap();
        assert_eq!(ok_res.rows.len(), 3);
        assert!(
            exec_readonly_sqlite_sql_with_interrupt(
                &db_path,
                false,
                "PRAGMA table_info(users)",
                10,
                |_| {}
            )
            .is_ok()
        );
        assert!(
            exec_readonly_sqlite_sql_with_interrupt(
                &db_path,
                false,
                "PRAGMA user_version",
                10,
                |_| {}
            )
            .is_ok()
        );
        assert!(validate_readonly_sql("DROP TABLE users").is_err());
        assert!(validate_readonly_sql("SELECT 1; DELETE FROM users").is_err());
        assert!(validate_readonly_sql("PRAGMA query_only = OFF").is_err());
        assert!(validate_readonly_sql("PRAGMA wal_checkpoint(TRUNCATE)").is_err());
        assert!(validate_readonly_sql("PRAGMA optimize").is_err());
        assert!(validate_readonly_sql("PRAGMA user_version(42)").is_err());
        assert!(validate_readonly_sql("PRAGMA page_size(4096)").is_err());
        assert!(validate_readonly_sql("PRAGMA journal_mode(DELETE)").is_err());

        // 加密/非标准魔数拦截
        let bad_path = tmp_dir.join("encrypted.db");
        std::fs::write(&bad_path, b"not a sqlite file at all!!!").unwrap();
        assert!(
            validate_sqlite_magic(&bad_path)
                .unwrap_err()
                .contains("ENCRYPTED_OR_INVALID_SQLITE")
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn sqlite_hardening_skips_view_count_and_blocks_attach() {
        let tmp_dir =
            std::env::temp_dir().join(format!("logcat_studio_storage_hard_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("h.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE t(id INTEGER); INSERT INTO t VALUES (1),(2); CREATE VIEW v AS SELECT id FROM t;",
            )
            .unwrap();
        }
        let info = inspect_sqlite_db(
            &db_path,
            false,
            "s".into(),
            "h.db".into(),
            "".into(),
            0,
            false,
            0,
        )
        .unwrap();
        let table_t = info.tables.iter().find(|t| t.name == "t").unwrap();
        let view_v = info.tables.iter().find(|t| t.name == "v").unwrap();
        assert_eq!(table_t.row_count, 2);
        assert_eq!(view_v.row_count, 0);

        let conn = open_sqlite_readonly_conn(&db_path, false).unwrap();
        let trusted: i64 = conn
            .query_row("PRAGMA trusted_schema", [], |r| r.get(0))
            .unwrap();
        assert_eq!(trusted, 0);
        assert!(
            conn.execute_batch("ATTACH DATABASE ':memory:' AS other;")
                .is_err()
        );

        let xml = b"<map><string name=\"bad\">a&unknown;b</string></map>";
        let parsed = parse_shared_prefs_xml(xml).unwrap();
        assert_eq!(parsed.len(), 1);
        assert!(parsed[0].value.contains("a&unknown;b"));

        assert!(validate_readonly_sql("SELECT 1; -- trailing comment").is_ok());
        assert!(validate_readonly_sql("SELECT 1; /* block */").is_ok());
        assert!(validate_readonly_sql("SELECT 1; /* ok */ SELECT 2").is_err());
        assert!(validate_readonly_sql("SELECT [a;b] FROM `t;1`;").is_ok());
        assert!(validate_readonly_sql(&format!("SELECT '{}'", "a".repeat(260 * 1024))).is_err());

        // escape_like_pattern 正确转义 LIKE 通配符与反斜杠
        assert_eq!(escape_like_pattern(r"a%b_c\d"), r"%a\%b\_c\\d%");

        // 多字节 UTF-8 截断必须落在合法字符边界
        let mut big_utf8 = String::new();
        while big_utf8.len() <= MAX_CELL_TEXT_BYTES + 10 {
            big_utf8.push('汉');
        }
        match convert_value_ref(ValueRef::Text(big_utf8.as_bytes())) {
            SqliteCellValue::Text { text, truncated } => {
                assert!(truncated);
                assert!(text.len() <= MAX_CELL_TEXT_BYTES);
            }
            _ => panic!("expected truncated text cell"),
        }

        // Proto3 空字符串键（省略 field 1）且 field 2 为 bool=true
        let pb = [0x0Au8, 0x04, 0x12, 0x02, 0x08, 0x01];
        let ds = try_decode_preferences_datastore(&pb).expect("empty key should decode");
        assert_eq!(ds.len(), 1);
        assert_eq!(ds[0].key, "");
        assert_eq!(ds[0].value, "true");

        // SharedPreferences XML 无损往返 + 加密锁定校验
        let sp_entries = vec![
            KvEntry {
                key: "k&<1>".into(),
                value_type: "string".into(),
                value: "a<b>&\"'c".into(),
            },
            KvEntry {
                key: "n".into(),
                value_type: "int".into(),
                value: "-7".into(),
            },
            KvEntry {
                key: "big".into(),
                value_type: "long".into(),
                value: "9000000000".into(),
            },
            KvEntry {
                key: "ratio".into(),
                value_type: "float".into(),
                value: "1.5".into(),
            },
            KvEntry {
                key: "flag".into(),
                value_type: "boolean".into(),
                value: "true".into(),
            },
            KvEntry {
                key: "tags".into(),
                value_type: "string_set".into(),
                value: r#"["x","y&z"]"#.into(),
            },
            KvEntry {
                key: "empty_set".into(),
                value_type: "string_set".into(),
                value: "[]".into(),
            },
        ];
        let sp_xml = serialize_shared_prefs_xml(&sp_entries).unwrap();
        let sp_back = parse_shared_prefs_xml(&sp_xml).unwrap();
        assert_eq!(sp_back.len(), sp_entries.len());
        assert_eq!(
            sp_back.iter().find(|e| e.key == "k&<1>").unwrap().value,
            "a<b>&\"'c"
        );
        assert_eq!(
            sp_back.iter().find(|e| e.key == "tags").unwrap().value,
            r#"["x","y&z"]"#
        );
        assert_eq!(
            sp_back.iter().find(|e| e.key == "empty_set").unwrap().value,
            "[]"
        );
        assert!(is_encrypted_shared_prefs(&[KvEntry {
            key: "__androidx_security_crypto_encrypted_prefs_key_keyset__".into(),
            value_type: "string".into(),
            value: "abc".into(),
        }]));
        assert!(
            serialize_shared_prefs_xml(&[KvEntry {
                key: "bad".into(),
                value_type: "double".into(),
                value: "1.0".into(),
            }])
            .is_err()
        );

        // Preferences DataStore 无损往返（含负数 int/long 与原始 bytes 保留）
        let mut preserved = std::collections::HashMap::new();
        preserved.insert("raw".to_string(), vec![0u8, 1, 255, 42]);
        let ds_entries = vec![
            KvEntry {
                key: "b".into(),
                value_type: "boolean".into(),
                value: "false".into(),
            },
            KvEntry {
                key: "i".into(),
                value_type: "int".into(),
                value: "-42".into(),
            },
            KvEntry {
                key: "l".into(),
                value_type: "long".into(),
                value: "-9000000000".into(),
            },
            KvEntry {
                key: "f".into(),
                value_type: "float".into(),
                value: "2.5".into(),
            },
            KvEntry {
                key: "d".into(),
                value_type: "double".into(),
                value: "3.125".into(),
            },
            KvEntry {
                key: "s".into(),
                value_type: "string".into(),
                value: "你好".into(),
            },
            KvEntry {
                key: "ss".into(),
                value_type: "string_set".into(),
                value: r#"["a","b"]"#.into(),
            },
            KvEntry {
                key: "raw".into(),
                value_type: "bytes".into(),
                value: "<4 B> ignored".into(),
            },
        ];
        let ds_bytes = serialize_preferences_datastore(&ds_entries, &preserved).unwrap();
        let extracted = extract_datastore_raw_bytes(&ds_bytes);
        assert_eq!(
            extracted.get("raw").map(Vec::as_slice),
            Some(&[0u8, 1, 255, 42][..])
        );
        let (schema, ds_back) =
            parse_datastore_bytes(&ds_bytes, "settings.preferences_pb").unwrap();
        assert_eq!(schema, "preferences_datastore");
        assert_eq!(ds_back.iter().find(|e| e.key == "i").unwrap().value, "-42");
        assert_eq!(
            ds_back.iter().find(|e| e.key == "l").unwrap().value,
            "-9000000000"
        );
        assert_eq!(ds_back.iter().find(|e| e.key == "s").unwrap().value, "你好");
        assert_eq!(
            ds_back.iter().find(|e| e.key == "ss").unwrap().value,
            r#"["a","b"]"#
        );

        // XML \r\n 往返、XML 1.0 非法控制字符拦截、重复键 last-wins 与非有限浮点兼容
        let crlf_entries = vec![
            KvEntry {
                key: "crlf".into(),
                value_type: "string".into(),
                value: "a\r\nb\rc".into(),
            },
            KvEntry {
                key: "nan".into(),
                value_type: "float".into(),
                value: "NaN".into(),
            },
            KvEntry {
                key: "inf".into(),
                value_type: "float".into(),
                value: "Infinity".into(),
            },
            KvEntry {
                key: "ninf".into(),
                value_type: "float".into(),
                value: "-Infinity".into(),
            },
        ];
        let crlf_xml = serialize_shared_prefs_xml(&crlf_entries).unwrap();
        let crlf_xml_str = std::str::from_utf8(&crlf_xml).unwrap();
        assert!(crlf_xml_str.contains("&#13;"));
        let crlf_back = parse_shared_prefs_xml(&crlf_xml).unwrap();
        assert_eq!(
            crlf_back.iter().find(|e| e.key == "crlf").unwrap().value,
            "a\r\nb\rc"
        );
        assert_eq!(
            crlf_back.iter().find(|e| e.key == "nan").unwrap().value,
            "NaN"
        );
        assert_eq!(
            crlf_back.iter().find(|e| e.key == "inf").unwrap().value,
            "Infinity"
        );
        assert_eq!(
            crlf_back.iter().find(|e| e.key == "ninf").unwrap().value,
            "-Infinity"
        );
        assert!(
            serialize_shared_prefs_xml(&[KvEntry {
                key: "ctrl".into(),
                value_type: "string".into(),
                value: "bad\u{0001}char".into(),
            }])
            .is_err()
        );
        let dup_xml = br#"<?xml version='1.0' encoding='utf-8'?><map><string name="k">first</string><string name="k">second</string></map>"#;
        let dup_parsed = parse_shared_prefs_xml(dup_xml).unwrap();
        assert_eq!(dup_parsed.len(), 1);
        assert_eq!(dup_parsed[0].value, "second");

        // varint 第 10 字节溢出校验（shift == 63 时 b > 0x01 必须返回 None）
        let mut overflow_varint = [0x80u8; 10];
        overflow_varint[9] = 0x02;
        let mut vpos = 0;
        assert!(read_varint(&overflow_varint, &mut vpos).is_none());

        // extract_datastore_raw_bytes 遇到未知顶层字段应跳过而非提前终止
        let mut with_unknown = Vec::new();
        encode_varint(2 << 3, &mut with_unknown);
        encode_varint(7, &mut with_unknown);
        with_unknown.extend_from_slice(&ds_bytes);
        let extracted_after_unknown = extract_datastore_raw_bytes(&with_unknown);
        assert_eq!(
            extracted_after_unknown.get("raw").map(Vec::as_slice),
            Some(&[0u8, 1, 255, 42][..])
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
