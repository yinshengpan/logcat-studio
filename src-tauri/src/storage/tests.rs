//! 应用存储检查器（SQLite / SharedPreferences / DataStore）解析与安全边界单元测试。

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
        exec_readonly_sqlite_sql_with_interrupt(&db_path, false, "PRAGMA user_version", 10, |_| {})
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
    let (schema, ds_back) = parse_datastore_bytes(&ds_bytes, "settings.preferences_pb").unwrap();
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

#[test]
fn local_wal_db_readonly_open_does_not_create_shm() {
    let dir = std::env::temp_dir().join(format!(
        "logcat_studio_sqlite_wal_imm_{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("wal_test.db");
    let shm_path = dir.join("wal_test.db-shm");
    let wal_path = dir.join("wal_test.db-wal");

    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; CREATE TABLE items(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO items(val) VALUES ('ok'); PRAGMA wal_checkpoint(TRUNCATE);",
        )
        .unwrap();
    }
    let _ = std::fs::remove_file(&wal_path);
    let _ = std::fs::remove_file(&shm_path);

    let ro = open_sqlite_readonly_conn(&db_path, false).unwrap();
    let val: String = ro
        .query_row("SELECT val FROM items WHERE id = 1", [], |r| r.get(0))
        .unwrap();
    assert_eq!(val, "ok");
    assert!(
        !shm_path.exists(),
        "immutable readonly open must not create -shm"
    );
    drop(ro);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn build_immutable_sqlite_uri_handles_platform_and_reserved_chars() {
    assert_eq!(
        build_immutable_sqlite_uri(Path::new("/tmp/a%b?c#d.db")).unwrap(),
        "file:///tmp/a%25b%3Fc%23d.db?immutable=1"
    );
    assert_eq!(
        build_immutable_sqlite_uri(Path::new(r"C:\data\app.db")).unwrap(),
        "file:///C:/data/app.db?immutable=1"
    );
    assert_eq!(
        build_immutable_sqlite_uri(Path::new(r"\\?\C:\data\app.db")).unwrap(),
        "file:///C:/data/app.db?immutable=1"
    );
    assert_eq!(
        build_immutable_sqlite_uri(Path::new(r"\\?\UNC\server\share\app.db")).unwrap(),
        "file://server/share/app.db?immutable=1"
    );
    assert_eq!(
        build_immutable_sqlite_uri(Path::new(r"\\?\unc\server\share\app.db")).unwrap(),
        "file://server/share/app.db?immutable=1"
    );
    assert_eq!(
        build_immutable_sqlite_uri(Path::new(r"\\server\share\app.db")).unwrap(),
        "file://server/share/app.db?immutable=1"
    );
    let rel = build_immutable_sqlite_uri(Path::new("rel/test.db")).unwrap();
    assert!(
        rel.starts_with("file:///"),
        "expected file:/// URI, got: {rel}"
    );
    assert!(rel.ends_with("/rel/test.db?immutable=1"));

    // Windows 逐字前缀后接多字节 UTF-8 字符跨越索引 4 时不 panic
    let utf8_unc = build_immutable_sqlite_uri(Path::new(r"\\?\中文\test.db")).unwrap();
    assert!(utf8_unc.ends_with("/中文/test.db?immutable=1"));
}

#[test]
fn readonly_conn_supports_android_localized_and_unicode_collations() {
    let dir = std::env::temp_dir().join(format!(
        "logcat_studio_collation_test_{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("room.db");
    let rw = Connection::open(&db_path).unwrap();
    rw.execute_batch(
        "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
         INSERT INTO users (name) VALUES ('beta'), ('Alpha'), ('gamma');",
    )
    .unwrap();
    drop(rw);

    let ro = open_sqlite_readonly_conn(&db_path, false).unwrap();
    let loc: Vec<String> = ro
        .prepare("SELECT name FROM users ORDER BY name COLLATE LOCALIZED ASC")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(loc, vec!["Alpha", "beta", "gamma"]);

    let uni: Vec<String> = ro
        .prepare("SELECT name FROM users ORDER BY name COLLATE UNICODE ASC")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(uni, vec!["Alpha", "beta", "gamma"]);

    drop(ro);
    let _ = std::fs::remove_dir_all(&dir);
}
