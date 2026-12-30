//! 只读 SQLite 数据库校验、元信息读取、分页排序筛选与只读 SQL 执行子模块。

use super::*;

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
            "ERR_CODE:ENCRYPTED_OR_INVALID_SQLITE|File is encrypted (e.g. SQLCipher/WCDB) or not a standard SQLite database"
                .to_string(),
        );
    }
    Ok(len)
}

/// 对 SQLite 标识符（表名/列名）做双引号转义。
pub fn quote_sqlite_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// 判断字符串是否为 Windows 绝对路径（盘符 `C:\` / `C:/` 或 UNC `\\`）。
fn is_windows_abs_str(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    raw.starts_with(r"\\")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/'))
}

/// 构造带 `?immutable=1` 的 SQLite `file:` URI（用于直接只读打开用户本地原库，防止 WAL 模式下生成 `-shm`）。
/// 兼容 Windows `\\?\` / `\\?\UNC\` / `\\server\share` 路径、相对路径规范化以及 `%` / `?` / `#` 保留字符。
pub(super) fn build_immutable_sqlite_uri(path: &Path) -> Option<String> {
    let raw = path.to_str()?;
    let owned_abs;
    let effective = if is_windows_abs_str(raw) || raw.starts_with('/') {
        raw
    } else {
        owned_abs = std::env::current_dir().ok()?.join(path);
        owned_abs.to_str()?
    };
    let (is_unc, stripped) = if let Some(rest) = effective.strip_prefix(r"\\?\") {
        if rest
            .as_bytes()
            .get(..4)
            .is_some_and(|p| p.eq_ignore_ascii_case(br"UNC\"))
        {
            (true, &rest[4..])
        } else {
            (false, rest)
        }
    } else if let Some(rest) = effective.strip_prefix(r"\\") {
        (true, rest)
    } else {
        (false, effective)
    };
    let slashed = stripped.replace('\\', "/");
    let mut encoded = String::with_capacity(slashed.len() + 24);
    for ch in slashed.chars() {
        match ch {
            '%' => encoded.push_str("%25"),
            '?' => encoded.push_str("%3F"),
            '#' => encoded.push_str("%23"),
            _ => encoded.push(ch),
        }
    }
    if is_unc {
        Some(format!("file://{encoded}?immutable=1"))
    } else {
        let normalized = if encoded.starts_with('/') {
            encoded
        } else {
            format!("/{encoded}")
        };
        Some(format!("file://{normalized}?immutable=1"))
    }
}

/// 打开只读 SQLite 连接：
/// - `is_temp_snapshot == true`：以常规读写句柄打开本机临时副本以便 SQLite 正确重放同目录 `-wal`，随后立即启用 `PRAGMA query_only = ON`；
/// - `is_temp_snapshot == false`：优先使用 `file://...?immutable=1` + `SQLITE_OPEN_READ_ONLY` 打开用户原文件，确保 WAL 模式下绝不在原目录创建 `-shm`。
pub fn open_sqlite_readonly_conn(
    db_path: &Path,
    is_temp_snapshot: bool,
) -> Result<Connection, String> {
    let conn = if is_temp_snapshot {
        Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
    } else if let Some(uri) = build_immutable_sqlite_uri(db_path) {
        Connection::open_with_flags(
            &uri,
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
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
    // 注册 Android SQLiteDatabase 内置排序规则，避免打开 Room / MediaStore / Contacts 数据库时报 no such collation sequence
    let _ = conn.create_collation("LOCALIZED", |a, b| {
        a.to_lowercase()
            .cmp(&b.to_lowercase())
            .then_with(|| a.cmp(b))
    });
    let _ = conn.create_collation("UNICODE", |a, b| {
        a.to_lowercase()
            .cmp(&b.to_lowercase())
            .then_with(|| a.cmp(b))
    });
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
pub(super) fn convert_value_ref(val: ValueRef<'_>) -> SqliteCellValue {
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
pub(super) fn escape_like_pattern(input: &str) -> String {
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

    let effective_filter = if !where_clause.is_empty() {
        filter
    } else {
        None
    };
    let count_sql = format!("SELECT COUNT(*) FROM {quoted_table}{where_clause}");
    let count_res = if let Some(ft) = effective_filter {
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

    let mut rows_iter = if let Some(ft) = effective_filter {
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
