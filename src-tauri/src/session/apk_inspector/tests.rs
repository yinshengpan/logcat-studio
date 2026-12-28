//! APK 检查器导出进度解析、目录边界校验与工作区路径映射单元测试。

use super::*;

#[test]
fn parses_jadx_export_progress_and_error_counts() {
    let p1 = parse_jadx_export_line("INFO  - progress: 42 of 100 (42%)");
    assert_eq!(p1.percent, Some(42));
    assert!(p1.stage.is_some());
    assert_eq!(p1.error_count, None);

    let p2 = parse_jadx_export_line("INFO  - progress: 100%");
    assert_eq!(p2.percent, Some(100));

    let p3 = parse_jadx_export_line("ERROR - finished with errors, count: 17");
    assert_eq!(p3.percent, None);
    assert_eq!(p3.error_count, Some(17));
    assert!(p3.stage.is_some());

    // 应完整剥离 ANSI CSI 序列，不能残留 [2K / [31m
    let p4 = parse_jadx_export_line("\x1b[2K\r\x1b[31mINFO  - loading ...\x1b[0m\n");
    assert_eq!(p4.percent, None);
    assert_eq!(p4.stage.as_deref(), Some("INFO  - loading ..."));

    // 非 progress 行中的 %20 / 99% 与 >100% 不得误触发进度条
    let p_url = parse_jadx_export_line("WARN  - failed to decode https://example.com/a%20b");
    assert_eq!(p_url.percent, None);
    let p_err_pct = parse_jadx_export_line("ERROR - 99% failed unexpectedly");
    assert_eq!(p_err_pct.percent, None);
    let p_over = parse_jadx_export_line("INFO  - progress: 150%");
    assert_eq!(p_over.percent, None);

    let p5 = parse_jadx_export_line("   ");
    assert_eq!(p5, JadxLineParse::default());
}

#[test]
fn validates_export_output_directory_boundaries() {
    let unique = std::env::temp_dir().join(format!(
        "logcat_studio_export_test_{}_{}",
        std::process::id(),
        next_temp_seq()
    ));
    let _ = std::fs::remove_dir_all(&unique);

    // 不存在的绝对目录允许创建
    assert!(validate_export_output_dir(&unique.to_string_lossy()).is_ok());

    // 空目录允许导出
    std::fs::create_dir_all(&unique).unwrap();
    assert!(validate_export_output_dir(&unique.to_string_lossy()).is_ok());

    // 仅含空 sources/ 子目录不得误判为已有导出产物
    std::fs::create_dir_all(unique.join("sources")).unwrap();
    assert!(!has_export_output_artifacts(&unique));
    let java_file = unique
        .join("sources")
        .join("com")
        .join("demo")
        .join("Foo.java");
    std::fs::create_dir_all(java_file.parent().unwrap()).unwrap();
    std::fs::write(&java_file, b"class Foo {}").unwrap();
    assert!(has_export_output_artifacts(&unique));

    // 验证工作区类名到文件路径解析（普通类、内部类、Mapping 还原名、defpackage）
    assert_eq!(
        resolve_workspace_java_file(&unique, "com.demo.Foo", None).map(|(_, c)| c),
        Some("com.demo.Foo".to_string())
    );
    assert_eq!(
        resolve_workspace_java_file(&unique, "com.demo.Foo$Bar", None).map(|(_, c)| c),
        Some("com.demo.Foo".to_string())
    );
    assert_eq!(
        resolve_workspace_java_file(&unique, "a.b", Some("com.demo.Foo")).map(|(_, c)| c),
        Some("com.demo.Foo".to_string())
    );
    let def_java = unique.join("sources").join("defpackage").join("Obf.java");
    std::fs::create_dir_all(def_java.parent().unwrap()).unwrap();
    std::fs::write(&def_java, b"class Obf {}").unwrap();
    assert_eq!(
        resolve_workspace_java_file(&unique, "Obf", None).map(|(_, c)| c),
        Some("Obf".to_string())
    );

    // 非空目录必须拒绝
    assert_eq!(
        validate_export_output_dir(&unique.to_string_lossy()).unwrap_err(),
        "ERR_CODE:APK_EXPORT_DIR_NOT_EMPTY"
    );

    // 已存在的文件必须拒绝
    assert!(validate_export_output_dir(&java_file.to_string_lossy()).is_err());

    // 选项注入、空路径、相对路径与 '..' 必须拒绝
    assert!(validate_export_output_dir("-d").is_err());
    assert!(validate_export_output_dir("   ").is_err());
    assert!(validate_export_output_dir("relative/out").is_err());
    assert!(validate_export_output_dir("/tmp/../etc/out").is_err());

    let _ = std::fs::remove_dir_all(&unique);
}

#[test]
fn scans_workspace_sources_with_case_and_limit() {
    let unique = std::env::temp_dir().join(format!(
        "logcat_studio_ws_search_test_{}_{}",
        std::process::id(),
        next_temp_seq()
    ));
    let _ = std::fs::remove_dir_all(&unique);
    let src_dir = unique.join("sources").join("com").join("demo");
    std::fs::create_dir_all(&src_dir).unwrap();
    std::fs::write(
        src_dir.join("ApiClient.java"),
        "package com.demo;\nclass ApiClient {\n  String url = \"https://api.example.com/v1\";\n  String TAG = \"ApiTag\";\n}\n",
    )
    .unwrap();
    std::fs::write(
        src_dir.join("Helper.kt"),
        "package com.demo\nclass Helper { val tag = \"apitag\" }\n",
    )
    .unwrap();
    // 非源码文件应被跳过
    std::fs::write(src_dir.join("notes.txt"), "apitag").unwrap();

    let sources_root = unique.join("sources");
    let insensitive = scan_workspace_sources(&sources_root, "ApiTag", false, 10);
    assert_eq!(insensitive.scanned_files, 2);
    assert_eq!(insensitive.hits.len(), 2);
    assert!(!insensitive.truncated);
    assert!(
        insensitive
            .hits
            .iter()
            .any(|h| h.class_name == "com.demo.ApiClient" && h.line_no == 4)
    );

    let sensitive = scan_workspace_sources(&sources_root, "ApiTag", true, 10);
    assert_eq!(sensitive.hits.len(), 1);
    assert_eq!(sensitive.hits[0].class_name, "com.demo.ApiClient");

    let limited = scan_workspace_sources(&sources_root, "tag", false, 1);
    assert_eq!(limited.hits.len(), 1);
    assert!(limited.truncated);

    let _ = std::fs::remove_dir_all(&unique);
}
