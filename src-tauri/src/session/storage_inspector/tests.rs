//! `storage_inspector` 单元测试模块。

use super::kv::*;
use super::sqlite::*;
use super::*;

/// 确保存储检查器列目录 Future 保持小体积，防范 Windows 1 MB 默认线程栈溢出。
#[test]
fn test_storage_list_future_stays_small() {
    let state = AppState::new();
    let fut = list_device_dir_internal(
        &state,
        "emulator-5554",
        "/data/data/com.example.app/databases",
        Some("com.example.app".to_string()),
    );
    assert!(
        std::mem::size_of_val(&fut) < 8 * 1024,
        "list_device_dir_internal future too large: {}",
        std::mem::size_of_val(&fut)
    );
}

/// 验证只读源 `.db` 与 `-wal` 拷贝到临时快照目录后会清除只读属性且可正常删除。
#[test]
fn test_copy_local_sqlite_clears_readonly() {
    let root = std::env::temp_dir().join(format!(
        "logcat_studio_ro_copy_{}_{}",
        std::process::id(),
        super::next_temp_seq()
    ));
    let src_dir = root.join("src");
    let dst_dir = root.join("dst");
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&src_dir).unwrap();

    let src_db = src_dir.join("test.db");
    let src_wal = src_dir.join("test.db-wal");
    let src_journal = src_dir.join("test.db-journal");
    std::fs::write(&src_db, b"SQLite format 3\0").unwrap();
    std::fs::write(&src_wal, b"wal-bytes").unwrap();
    std::fs::write(&src_journal, b"journal-bytes").unwrap();

    for p in [&src_db, &src_wal, &src_journal] {
        let mut perms = std::fs::metadata(p).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(p, perms).unwrap();
    }

    let (dst_db, _, has_wal, _) = copy_local_sqlite_to_temp(&src_db, &dst_dir).unwrap();
    let dst_wal = PathBuf::from(format!("{}-wal", dst_db.to_string_lossy()));
    let dst_journal = PathBuf::from(format!("{}-journal", dst_db.to_string_lossy()));
    assert!(has_wal);
    assert!(dst_journal.is_file());
    assert!(!std::fs::metadata(&dst_db).unwrap().permissions().readonly());
    assert!(
        !std::fs::metadata(&dst_wal)
            .unwrap()
            .permissions()
            .readonly()
    );
    assert!(
        !std::fs::metadata(&dst_journal)
            .unwrap()
            .permissions()
            .readonly()
    );

    // 清理临时目录（Unix/Windows 均先恢复源文件可写位以便完整回收测试目录）
    ensure_owner_writable(&src_db);
    ensure_owner_writable(&src_wal);
    ensure_owner_writable(&src_journal);
    std::fs::remove_dir_all(&dst_dir).unwrap();
    std::fs::remove_dir_all(&root).unwrap();
}

/// 验证 SQLite 中断超时机制可及时终止无限递归 CTE 查询，不阻塞线程池。
#[tokio::test]
async fn test_run_sqlite_with_interrupt_aborts_runaway_recursive_cte() {
    let dir = std::env::temp_dir().join(format!(
        "logcat_studio_sqlite_timeout_{}_{}",
        std::process::id(),
        super::next_temp_seq()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("cte.db");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY);", [])
            .unwrap();
    }
    let db_for_task = db_path.clone();
    let res = run_sqlite_with_interrupt_timeout(
        "SQL query",
        Duration::from_millis(80),
        move |on_ih| {
            exec_readonly_sqlite_sql_with_interrupt(
                &db_for_task,
                true,
                "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT count(*) FROM cnt;",
                100,
                on_ih,
            )
        },
    )
    .await;
    let err = res.expect_err("runaway recursive CTE should be interrupted on timeout");
    assert!(err.contains("timed out"), "unexpected error: {err}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// 验证 KV 两阶段写回预校验：阻止编辑 EncryptedSharedPreferences 与非法数值，放行合法 XML 序列化。
#[test]
fn test_kv_two_phase_precheck_blocks_encrypted_prefs_and_invalid_values() {
    let encrypted_xml = br#"<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
<map>
    <string name="__androidx_security_crypto_encrypted_prefs_key_keyset__">abc</string>
</map>"#;
    let err = validate_and_serialize_kv_bytes(
        StorageKind::SharedPrefs,
        encrypted_xml,
        "secret.xml",
        &[KvEntry {
            key: "k".into(),
            value_type: "string".into(),
            value: "v".into(),
        }],
    )
    .unwrap_err();
    assert!(err.contains("EncryptedSharedPreferences"));

    let normal_xml = br#"<?xml version='1.0' encoding='utf-8' standalone='yes' ?><map><int name="n" value="1" /></map>"#;
    assert!(
        validate_and_serialize_kv_bytes(
            StorageKind::SharedPrefs,
            normal_xml,
            "prefs.xml",
            &[KvEntry {
                key: "n".into(),
                value_type: "int".into(),
                value: "not-an-int".into(),
            }],
        )
        .is_err()
    );

    let bytes = validate_and_serialize_kv_bytes(
        StorageKind::SharedPrefs,
        normal_xml,
        "prefs.xml",
        &[KvEntry {
            key: "n".into(),
            value_type: "int".into(),
            value: "42".into(),
        }],
    )
    .unwrap();
    let reparsed = parse_shared_prefs_xml(&bytes).unwrap();
    assert_eq!(reparsed.len(), 1);
    assert_eq!(reparsed[0].value, "42");
}

#[test]
fn test_merge_kv_entries_preserves_concurrent_changes() {
    let kv = |k: &str, t: &str, v: &str| KvEntry {
        key: k.to_string(),
        value_type: t.to_string(),
        value: v.to_string(),
    };
    let base = vec![
        kv("keep", "string", "old"),
        kv("edit", "int", "1"),
        kv("del", "boolean", "true"),
    ];
    let draft = vec![
        kv("keep", "string", "old"),
        kv("edit", "int", "2"),
        kv("added", "string", "hi"),
    ];
    let current = vec![
        kv("keep", "string", "updated_by_app"),
        kv("edit", "int", "1"),
        kv("del", "boolean", "true"),
        kv("new_by_app", "long", "99"),
    ];
    let merged = merge_kv_entries(&base, &draft, &current);
    assert_eq!(merged.len(), 4);
    assert_eq!(merged[0].value, "updated_by_app");
    assert_eq!(merged[1].value, "2");
    assert_eq!(merged[2].key, "new_by_app");
    assert_eq!(merged[3].key, "added");
}
