//! 设备文件浏览器路径校验、`ls -la` 解析与 `run-as` 命令构造单元测试。

use super::*;

#[test]
fn validates_device_paths_and_protected_roots() {
    assert_eq!(
        normalize_and_validate_device_path("/sdcard//Download/").unwrap(),
        "/sdcard/Download"
    );
    assert_eq!(normalize_and_validate_device_path("/").unwrap(), "/");
    assert!(normalize_and_validate_device_path("sdcard/a").is_err());
    assert!(normalize_and_validate_device_path("/sdcard/../system").is_err());
    assert!(normalize_and_validate_device_path("/sdcard/a\nb").is_err());

    assert!(is_protected_device_path("/"));
    assert!(is_protected_device_path("/sdcard"));
    assert!(is_protected_device_path("/sdcard/Android"));
    assert!(is_protected_device_path("/sdcard/Android/data"));
    assert!(is_protected_device_path("/sdcard/Android/obb"));
    assert!(is_protected_device_path("/storage/emulated/0/Android/data"));
    assert!(is_protected_device_path("/storage/self/primary"));
    assert!(is_protected_device_path("/data/local/tmp"));
    assert!(is_protected_device_path("/data/data/com.demo.app"));
    assert!(is_protected_device_path("/data/user_de"));
    assert!(is_protected_device_path("/storage/self"));
    assert!(is_protected_device_path("/cache"));
    assert!(is_protected_device_path("/metadata"));
    assert!(is_protected_device_path("/persist"));
    assert!(is_protected_device_path("/system_ext"));
    assert!(is_protected_device_path("/odm"));
    assert!(is_protected_device_path("/oem"));
    assert!(is_protected_device_path("/efs"));
    assert!(is_protected_device_path("/mnt/user"));
    assert!(is_protected_device_path("/mnt/pass_through"));
    assert!(is_protected_device_path("/data/user/10"));
    assert!(is_protected_device_path("/data/user/10/com.demo.app"));
    assert!(is_protected_device_path("/data/user_de/0/com.demo.app"));
    assert!(!is_protected_device_path(
        "/data/data/com.demo.app/files/test.log"
    ));
    assert!(!is_protected_device_path(
        "/data/user/10/com.demo.app/files/test.log"
    ));
    assert!(!is_protected_device_path("/sdcard/Download/a.log"));

    assert!(parse_legacy_mutation_output(&format!("\n{LEGACY_OK_MARKER}\n")).is_ok());
    assert_eq!(
        parse_legacy_mutation_output(&format!("rm: Permission denied\n{LEGACY_ERR_MARKER}"))
            .unwrap_err(),
        "rm: Permission denied"
    );
    assert!(parse_legacy_mutation_output("").is_err());
}

#[test]
fn parses_ls_la_toybox_posix_symlinks_devices_and_spaces() {
    let raw = "\
total 24
drwxrwx--x  4 u0_a234 u0_a234     4096 2026-12-20 12:30 .
drwxrwx--x  5 u0_a234 u0_a234     4096 2026-12-20 12:30 ..
drwxrwx--x  2 u0_a234 u0_a234     4096 2026-12-20 12:30 shared_prefs
-rw-------  1 u0_a234 u0_a234     1284 2026-12-20 12:35  lead and trail.xml 
lrwxrwxrwx  1 root    root          21 2026-12-20 12:30 link_dir -> /storage/self/primary
-rw-rw----  1 root    everybody    512 Mar  1  2025 legacy.log
crw-rw-rw-  1 root    root      1,   3 2026-12-20 12:30 null
-rw-rw----  1 root    May         4096 2026-12-20 12:30 group_may.txt
";
    let entries = parse_ls_la_output(raw, "/data/data/com.demo.app");
    assert_eq!(entries.len(), 6);
    assert!(entries[0].is_dir);
    assert_eq!(entries[0].name, "shared_prefs");
    assert_eq!(entries[0].path, "/data/data/com.demo.app/shared_prefs");
    let spaced = entries
        .iter()
        .find(|e| e.name.contains("lead and trail"))
        .unwrap();
    assert_eq!(spaced.name, " lead and trail.xml ");
    assert_eq!(spaced.size, 1284);
    let legacy = entries.iter().find(|e| e.name == "legacy.log").unwrap();
    assert_eq!(legacy.size, 512);
    let link = entries.iter().find(|e| e.name == "link_dir").unwrap();
    assert!(link.is_symlink);
    assert_eq!(link.link_target.as_deref(), Some("/storage/self/primary"));
    let dev_null = entries.iter().find(|e| e.name == "null").unwrap();
    assert_eq!(dev_null.size, 0);
    let group_may = entries.iter().find(|e| e.name == "group_may.txt").unwrap();
    assert_eq!(group_may.size, 4096);
    assert_eq!(group_may.modified, "2026-12-20 12:30");
}

#[test]
fn detects_binary_trims_utf8_and_quotes_run_as_write_cmd() {
    assert!(!detect_binary_bytes(b"<?xml version=\"1.0\"?><map/>"));
    assert!(detect_binary_bytes(b"SQLite format 3\0\x01\x02"));

    let target = RunAsTarget {
        user_id: Some("10".to_string()),
        package: "com.demo.app".to_string(),
    };
    let cmd = build_run_as_write_cmd(&target, "/data/user/10/com.demo.app/files/a'b c.xml");
    assert!(cmd.starts_with("run-as --user 10 com.demo.app sh -c '"));
    assert!(cmd.contains("cat > "));
    assert!(cmd.contains("[ ! -d "));

    let rename_cmd = build_rename_cmd("/sdcard/a b.txt", "/sdcard/c'd.txt");
    assert_eq!(
        rename_cmd,
        "[ ! -e '/sdcard/c'\\''d.txt' ] && [ ! -L '/sdcard/c'\\''d.txt' ] && mv -- '/sdcard/a b.txt' '/sdcard/c'\\''d.txt'"
    );
    let case_rename_cmd = build_rename_cmd("/sdcard/Readme.md", "/sdcard/readme.md");
    assert!(case_rename_cmd.contains(" -ef "));
    assert!(case_rename_cmd.contains("[ ! -L "));
    let run_as_rename = build_run_as_rename_cmd(
        &target,
        "/data/user/10/com.demo.app/files/a.txt",
        "/data/user/10/com.demo.app/files/b.txt",
    );
    assert!(run_as_rename.starts_with("run-as --user 10 com.demo.app sh -c '"));
    assert!(run_as_rename.contains("mv -- "));

    // 截断的 3 字节中文 UTF-8 结尾应被安全修剪
    let mut s = "你好世界".as_bytes().to_vec();
    s.pop();
    trim_incomplete_utf8_tail(&mut s);
    assert_eq!(std::str::from_utf8(&s).unwrap(), "你好世");
}

#[test]
fn infers_run_as_target_including_multi_user_paths() {
    assert_eq!(
        infer_run_as_target("/data/data/com.demo.app"),
        Some(RunAsTarget {
            user_id: None,
            package: "com.demo.app".to_string(),
        })
    );
    assert_eq!(
        infer_run_as_target("/data/user/0/com.demo.app/files"),
        Some(RunAsTarget {
            user_id: None,
            package: "com.demo.app".to_string(),
        })
    );
    assert_eq!(
        infer_run_as_target("/data/user/10/com.demo.app/shared_prefs/a.xml"),
        Some(RunAsTarget {
            user_id: Some("10".to_string()),
            package: "com.demo.app".to_string(),
        })
    );
    assert_eq!(infer_run_as_target("/data/data"), None);
    assert_eq!(infer_run_as_target("/data/user/10"), None);
    assert_eq!(
        infer_run_as_target("/data/user_de/0/com.demo.app/databases"),
        Some(RunAsTarget {
            user_id: None,
            package: "com.demo.app".to_string(),
        })
    );
    assert_eq!(
        infer_run_as_target("/data/user_de/11/com.demo.app/files"),
        Some(RunAsTarget {
            user_id: Some("11".to_string()),
            package: "com.demo.app".to_string(),
        })
    );
    assert_eq!(
        normalize_and_validate_device_path("/data/data/com.demo.app/ lead and trail.xml ").unwrap(),
        "/data/data/com.demo.app/ lead and trail.xml "
    );
    assert!(normalize_and_validate_device_path("relative/path").is_err());
    assert!(normalize_and_validate_device_path("/data/a\nb").is_err());
    assert_eq!(infer_run_as_target("/sdcard/Download"), None);
    assert_eq!(infer_run_as_target("/data/data/123bad/files"), None);
}

#[test]
fn copy_dir_all_preserves_nested_tree() {
    let base = std::env::temp_dir().join(format!(
        "logcat_studio_copy_dir_test_{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let src = base.join("src");
    let dst = base.join("中文目标目录");
    std::fs::create_dir_all(src.join("nested")).unwrap();
    std::fs::write(src.join("a.txt"), b"hello").unwrap();
    std::fs::write(src.join("nested").join("b.log"), b"world").unwrap();

    copy_dir_all(&src, &dst).unwrap();
    assert_eq!(std::fs::read(dst.join("a.txt")).unwrap(), b"hello");
    assert_eq!(
        std::fs::read(dst.join("nested").join("b.log")).unwrap(),
        b"world"
    );
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn remove_file_cmd_works_under_run_as_without_shell_keywords() {
    let target = infer_run_as_target("/data/data/com.demo.app/shared_prefs/prefs.xml.bak").unwrap();
    let direct =
        build_remove_file_if_exists_cmd("/data/data/com.demo.app/shared_prefs/prefs.xml.bak");
    let wrapped = wrap_shell_cmd(direct.clone(), Some(&target));
    assert_eq!(
        wrapped,
        "run-as com.demo.app rm -f -- '/data/data/com.demo.app/shared_prefs/prefs.xml.bak'"
    );
    assert!(!wrapped.contains("if ["));
    assert!(!wrapped.contains(';'));
    assert!(!direct.contains(';'));
}
