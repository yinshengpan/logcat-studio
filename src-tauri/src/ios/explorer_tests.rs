//! `ios::explorer` 单元测试模块。

use super::*;

#[test]
fn test_parse_ios_virtual_path_routes_and_rejects_traversal() {
    assert_eq!(parse_ios_virtual_path("/").unwrap(), IosVirtualTarget::Root);
    assert_eq!(
        parse_ios_virtual_path("/CrashReports").unwrap(),
        IosVirtualTarget::CrashReports("/".into())
    );
    assert_eq!(
        parse_ios_virtual_path("/CrashReports/MyApp-2026.ips").unwrap(),
        IosVirtualTarget::CrashReports("/MyApp-2026.ips".into())
    );
    assert_eq!(
        parse_ios_virtual_path("/Apps").unwrap(),
        IosVirtualTarget::AppsRoot
    );
    assert_eq!(
        parse_ios_virtual_path("/Apps/com.example.demo/Documents/app.db").unwrap(),
        IosVirtualTarget::AppSandbox {
            bundle_id: "com.example.demo".into(),
            rel: "/Documents/app.db".into()
        }
    );
    assert_eq!(
        parse_ios_virtual_path("/Media/DCIM").unwrap(),
        IosVirtualTarget::Media("/DCIM".into())
    );

    assert!(parse_ios_virtual_path("/Media/../etc/passwd").is_err());
    assert!(parse_ios_virtual_path("/Media\\foo").is_err());
    assert!(parse_ios_virtual_path("/Apps/-bad").is_err());
    assert!(parse_ios_virtual_path("/Unknown").is_err());
    assert!(parse_ios_virtual_path("/Media/bad\nname").is_err());
}

#[test]
fn test_protected_virtual_paths() {
    assert!(is_protected_virtual_path(&IosVirtualTarget::Root));
    assert!(is_protected_virtual_path(&IosVirtualTarget::AppsRoot));
    assert!(is_protected_virtual_path(&IosVirtualTarget::CrashReports(
        "/".into()
    )));
    assert!(is_protected_virtual_path(&IosVirtualTarget::AppSandbox {
        bundle_id: "com.example.demo".into(),
        rel: "/".into()
    }));
    assert!(is_protected_virtual_path(&IosVirtualTarget::Media(
        "/".into()
    )));
    assert!(!is_protected_virtual_path(&IosVirtualTarget::AppSandbox {
        bundle_id: "com.example.demo".into(),
        rel: "/Documents".into()
    }));
    assert!(!is_protected_virtual_path(&IosVirtualTarget::CrashReports(
        "/MyApp.ips".into()
    )));
}

#[test]
fn test_decode_bplist_if_plist_converts_binary_plist() {
    let mut dict = plist::Dictionary::new();
    dict.insert("apiEnv".into(), plist::Value::String("staging".into()));
    dict.insert("enabled".into(), plist::Value::Boolean(true));
    let mut bin = Vec::new();
    plist::to_writer_binary(&mut bin, &plist::Value::Dictionary(dict)).unwrap();
    assert!(bin.starts_with(b"bplist00"));

    let xml = decode_bplist_if_plist("/Apps/com.demo/Library/Preferences/a.plist", &bin)
        .expect("should decode bplist to XML");
    assert!(xml.contains("<key>apiEnv</key>"));
    assert!(xml.contains("<string>staging</string>"));
    assert!(decode_bplist_if_plist("/Apps/com.demo/notes.txt", &bin).is_none());
    assert!(decode_bplist_if_plist("/Apps/com.demo/a.plist", b"plain text").is_none());
}

#[test]
fn test_sanitize_and_dedup_ios_pull_name_windows_safe() {
    assert_eq!(
        sanitize_ios_pull_name("App-2026-12-28-21:30:00.ips"),
        "App-2026-12-28-21_30_00.ips"
    );
    assert_eq!(
        sanitize_ios_pull_name("a<b>c?d*e|f.txt. "),
        "a_b_c_d_e_f.txt"
    );
    assert_eq!(sanitize_ios_pull_name("CON.txt"), "_CON.txt");
    assert_eq!(sanitize_ios_pull_name("CON .txt"), "_CON .txt");
    assert_eq!(sanitize_ios_pull_name("nul"), "_nul");
    assert_eq!(sanitize_ios_pull_name("..."), "file");

    use std::io::Write;
    let mut lw = LimitedWriter {
        buf: Vec::new(),
        max_bytes: 5,
        exceeded: false,
    };
    assert!(lw.write(b"1234").is_ok());
    assert!(lw.write(b"56").is_err());
    assert!(lw.exceeded);

    let mut used = HashSet::new();
    assert_eq!(dedup_pull_filename(&mut used, "Log:1.ips"), "Log_1.ips");
    assert_eq!(dedup_pull_filename(&mut used, "log_1.ips"), "log_1_1.ips");
}

#[test]
fn test_canonical_virtual_path_and_utf8_tail_trim() {
    assert_eq!(
        parse_ios_virtual_path("Media//DCIM/.")
            .unwrap()
            .canonical_virtual_path(),
        "/Media/DCIM"
    );
    assert_eq!(
        parse_ios_virtual_path("Apps/com.demo//Documents/")
            .unwrap()
            .canonical_virtual_path(),
        "/Apps/com.demo/Documents"
    );
    assert_eq!(
        parse_ios_virtual_path("CrashReports/")
            .unwrap()
            .canonical_virtual_path(),
        "/CrashReports"
    );
    let mut bytes = "你好".as_bytes().to_vec();
    bytes.truncate(5); // 截断在第二个汉字中间
    trim_incomplete_utf8_tail(&mut bytes);
    assert_eq!(String::from_utf8(bytes).unwrap(), "你");
}
