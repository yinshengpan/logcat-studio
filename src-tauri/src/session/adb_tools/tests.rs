//! `session::adb_tools` 单元测试模块。

use super::host_proxy::*;
use super::packages::is_framework_android_res_id;
use super::parsers::*;
use crate::models::*;

#[test]
fn validates_http_proxy_and_deeplink_uri() {
    assert!(is_valid_http_proxy(""));
    assert!(is_valid_http_proxy(":0"));
    assert!(is_valid_http_proxy("192.168.1.5:8888"));
    assert!(is_valid_http_proxy("proxy.local:9090"));
    assert!(!is_valid_http_proxy("-bad:8080"));
    assert!(!is_valid_http_proxy("192.168.1.5"));
    assert!(!is_valid_http_proxy("192.168.1.5:0"));
    assert!(!is_valid_http_proxy("192.168.1.5:99999"));
    assert!(!is_valid_http_proxy("192.168.1.5:8888;id"));

    assert!(is_valid_deeplink_uri(
        "myapp://order/detail?id=42&from=push"
    ));
    assert!(is_valid_deeplink_uri("https://example.com/a/b"));
    assert!(!is_valid_deeplink_uri(""));
    assert!(!is_valid_deeplink_uri("javascript:alert(1)"));
    assert!(!is_valid_deeplink_uri("myapp://a b"));
    assert!(!is_valid_deeplink_uri("1bad://host"));
}

#[test]
fn encodes_adb_input_text_safely() {
    assert_eq!(
        encode_adb_input_text("hello world").unwrap(),
        "hello%sworld"
    );
    assert_eq!(encode_adb_input_text("a&b;c").unwrap(), r"a\&b\;c");
    assert!(encode_adb_input_text("").is_err());
    assert!(encode_adb_input_text("-flag").is_err());
    assert!(encode_adb_input_text("中文").is_err());
    assert!(encode_adb_input_text("a\nb").is_err());

    assert!(can_use_direct_adb_input("hello world 123"));
    assert!(!can_use_direct_adb_input("printf %s"));
    assert!(!can_use_direct_adb_input(""));
    assert!(!can_use_direct_adb_input("-flag"));
    assert!(!can_use_direct_adb_input("line1\nline2"));
    assert!(!can_use_direct_adb_input("你好"));
    assert!(!can_use_direct_adb_input(&"a".repeat(513)));

    assert!(validate_push_input_text("你好 Logcat 🚀\n第二行").is_ok());
    assert!(validate_push_input_text("").is_err());
    assert!(validate_push_input_text("bad\0nul").is_err());
    assert!(validate_push_input_text(&"x".repeat(64 * 1024 + 1)).is_err());
}

#[test]
fn parses_package_info_and_top_activity() {
    let dump = "\
Packages:
  Package [com.demo.app] (abc123):
versionCode=120 minSdk=26 targetSdk=34
versionName=2.4.1
installerPackageName=com.android.vending
flags=[SYSTEM DEBUGGABLE]
lastUpdateTime=2026-12-20 10:15:30
User 10: ceDataInode=100
  firstInstallTime=2026-12-01 08:00:00
User 0: ceDataInode=200
  firstInstallTime=2025-06-15 12:30:45
";
    let pm_path = "\
package:/data/app/~~xyz/com.demo.app/split_config.arm64_v8a.apk
package:/data/app/~~xyz/com.demo.app/base.apk
";
    let info = parse_package_info("com.demo.app", dump, "Demo App");
    assert_eq!(info.version_name, "2.4.1");
    assert_eq!(info.version_code, "120");
    assert_eq!(info.min_sdk, "26");
    assert_eq!(info.target_sdk, "34");
    assert_eq!(info.app_name, "Demo App");
    assert!(info.is_system);
    assert!(info.is_debuggable);
    assert_eq!(info.installer, "com.android.vending");
    assert_eq!(info.first_install_time, "2025-06-15 12:30:45");
    assert_eq!(info.last_update_time, "2026-12-20 10:15:30");
    assert_eq!(
        pick_base_apk_path(pm_path).as_deref(),
        Some("/data/app/~~xyz/com.demo.app/base.apk")
    );

    // 前导 null、无包名 StatusBar、含 `/` 窗口标题不能中断或劫持有效 Activity
    let top_out = "\
  mResumedActivity: null
  mCurrentFocus=Window{1234 u0 Volume/Ring}
  mCurrentFocus=Window{1234 u0 1/2 StatusBar}
  mResumedActivity: ActivityRecord{999 u0 com.android.launcher/.Launcher t1}
  topResumedActivity=ActivityRecord{12345 u0 com.demo.app/.MainActivity t99}
";
    let top = parse_top_activity(top_out).unwrap();
    assert_eq!(top.package_name, "com.demo.app");
    assert_eq!(top.activity_name, "com.demo.app.MainActivity");
    assert!(
        check_am_start_output("Error: Activity not started, unable to resolve Intent").is_err()
    );
    assert!(check_am_start_output("Starting: Intent { dat=myapp://home }").is_ok());

    // `pm list packages -f` 解析（含 APK 路径中可能出现的 `=`）
    let pm_list = "package:/data/app/~~abc==/com.demo.app-1/base.apk=com.demo.app\n";
    let parsed = parse_pm_list_packages_with_paths(pm_list);
    assert_eq!(
        parsed,
        vec![(
            "com.demo.app".to_string(),
            "/data/app/~~abc==/com.demo.app-1/base.apk".to_string()
        )]
    );
}

#[test]
fn parses_device_overview_snapshot() {
    let sample = "\
__MODEL__=Pixel 8
__MFR__=Google
__REL__=14
__SDK__=34
__ABI__=arm64-v8a
__LAYOUT__=true
__OVERDRAW__=show
__TOUCHES__=1
__POINTER__=0
__STAY__=7
__ANIM__=0.5
__PROXY__=192.168.1.10:8888
__FONTSCALE__=1.15
__NIGHT__=Night mode: yes
__WMSIZE__
Physical size: 1080x2400
Override size: 720x1600
__WMDENS__
Physical density: 420
__BATT__
  AC powered: false
  USB powered: true
  level: 82
  temperature: 315
__DF__
Filesystem      Size  Used Avail Use% Mounted on
/dev/block/platform/soc/by-name/userdata
            110G  42G   68G  39% /data
__IP__
inet 192.168.1.25/24 brd 192.168.1.255 scope global wlan0
";
    let ov = parse_device_overview(sample);
    assert_eq!(ov.model, "Pixel 8");
    assert_eq!(ov.resolution, "720x1600");
    assert_eq!(ov.density, "420");
    assert_eq!(ov.ip_address, "192.168.1.25");
    assert_eq!(ov.battery_level, Some(82));
    assert_eq!(ov.battery_temp_c, Some(31.5));
    assert!(ov.is_charging);
    assert!(ov.show_layout_bounds);
    assert!(ov.show_touches);
    assert!(!ov.pointer_location);
    assert_eq!(ov.overdraw_mode, "show");
    assert!(ov.stay_awake);
    assert_eq!(ov.animator_scale, "0.5");
    assert_eq!(ov.http_proxy, "192.168.1.10:8888");
    assert_eq!(ov.font_scale, "1.15");
    assert_eq!(ov.night_mode, "yes");
    assert_eq!(parse_night_mode("Night mode: auto"), "auto");
    assert_eq!(parse_night_mode("Night mode: no"), "no");
    assert_eq!(parse_night_mode("Night mode: unknown"), "");
    assert_eq!(parse_night_mode("No shell command implementation"), "");
    assert_eq!(parse_night_mode("not supported"), "");
    assert_eq!(parse_night_mode(""), "");
    assert_eq!(ov.storage_summary, "42 GB / 110 GB (68 GB free)");

    // Android toybox `df -kP`（1024-blocks）与 `df -hP`（512-blocks）均应正确换算为 MB/GB
    let df_kp = "\
__DF__
Filesystem       1024-blocks    Used Available Capacity Mounted on
/dev/block/dm-45   241506284 8763860 232611352       4% /data/user/0
";
    assert_eq!(
        parse_device_overview(df_kp).storage_summary,
        "8.4 GB / 230.3 GB (221.8 GB free)"
    );
    let df_512 = "\
__DF__
Filesystem       512-blocks     Used Available Capacity Mounted on
/dev/block/dm-45    2097152  1048576   1048576      50% /data
";
    assert_eq!(
        parse_device_overview(df_512).storage_summary,
        "512.0 MB / 1.0 GB (512.0 MB free)"
    );
}

#[test]
fn test_format_storage_bytes_and_df_tokens() {
    assert_eq!(format_storage_bytes(1048575 * 1024), "1.0 GB");
    assert_eq!(format_storage_bytes(1024 * 1024 - 1), "1.0 MB");
    assert_eq!(format_df_token("12Gi", 1024), "12 GB");
    assert_eq!(format_df_token("512MiB", 1024), "512 MB");
    assert_eq!(format_df_token("2048Ki", 1024), "2048 KB");
    assert_eq!(format_df_token("2Ti", 1024), "2 TB");
    assert_eq!(format_df_token("2048B", 1024), "2 KB");
    assert_eq!(format_df_token(".G", 1024), ".G");
    assert_eq!(format_df_token("1.2.3M", 1024), "1.2.3M");
}

#[test]
fn detects_android_framework_resource_ids() {
    assert!(is_framework_android_res_id(0x0104_000a));
    assert!(!is_framework_android_res_id(0x7f11_0001));
    assert!(!is_framework_android_res_id(0x0000_0000));
}

#[test]
fn parses_package_timestamps_batch() {
    let raw = "\
  Package [com.demo.multi] (abc1):
lastUpdateTime=2026-12-25 14:20:00
User 10: ceDataInode=10
  firstInstallTime=2026-11-01 09:00:00
User 0: ceDataInode=20
  firstInstallTime=2024-03-08 18:30:10
  Package [com.demo.legacy] (def2):
firstInstallTime=2023-01-02 03:04:05
lastUpdateTime=2025-05-06 07:08:09
  Package [com.demo.empty] (ghi3):
firstInstallTime=null
lastUpdateTime=
  Package [not-a-valid/pkg] (jkl4):
lastUpdateTime=2026-01-01 00:00:00
";
    let map = parse_package_timestamps(raw);
    assert_eq!(map.len(), 2);
    assert_eq!(
        map.get("com.demo.multi"),
        Some(&AdbPackageTimestamps {
            first_install_time: "2024-03-08 18:30:10".to_string(),
            last_update_time: "2026-12-25 14:20:00".to_string(),
        })
    );
    assert_eq!(
        map.get("com.demo.legacy"),
        Some(&AdbPackageTimestamps {
            first_install_time: "2023-01-02 03:04:05".to_string(),
            last_update_time: "2025-05-06 07:08:09".to_string(),
        })
    );
    assert!(!map.contains_key("com.demo.empty"));
}

#[test]
fn parses_wifi_ssid_variants() {
    assert_eq!(
        parse_wifi_ssid("Wifi is connected to \"502\"\n"),
        Some("502".to_string())
    );
    assert_eq!(
        parse_wifi_ssid(
            "WifiInfo: SSID: \"Cafe, Guest\", BSSID: aa:bb:cc:dd:ee:ff, Supplicant state: COMPLETED, RSSI: -50"
        ),
        Some("Cafe, Guest".to_string())
    );
    assert_eq!(
        parse_wifi_ssid(
            "mWifiInfo SSID: \"Office 5G\", BSSID: 74:05:a5:c8:aa:95, Supplicant state: COMPLETED"
        ),
        Some("Office 5G".to_string())
    );
    assert_eq!(
        parse_wifi_ssid(
            "mWifiInfo SSID: \"Old\", BSSID: 00:00:00:00:00:00, Supplicant state: DISCONNECTED"
        ),
        None
    );
    assert_eq!(
        parse_wifi_ssid("mWifiInfo SSID: <unknown ssid>, BSSID: 00:00:00:00:00:00"),
        None
    );
    assert_eq!(
        parse_wifi_ssid("WifiInfo: SSID: 0x, Supplicant state: COMPLETED"),
        None
    );
    assert_eq!(
        parse_wifi_ssid("* ID: 0 SSID: \"HomeNet\" PROVIDER-NAME: null Currently Connected: true"),
        Some("HomeNet".to_string())
    );

    let ov = parse_device_overview(
        "\
__IP__
inet 192.168.0.101/24 brd 192.168.0.255 scope global wlan0
__WIFI__
mWifiInfo SSID: \"502\", BSSID: 74:05:a5:c8:aa:95, Supplicant state: COMPLETED
",
    );
    assert_eq!(ov.ip_address, "192.168.0.101");
    assert_eq!(ov.wifi_ssid, "502");
}

#[test]
fn parses_host_proxy_across_platforms() {
    let scutil = "\
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 1080
  HTTPProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 1081
  SOCKSProxy : 127.0.0.1
}
";
    assert_eq!(
        parse_scutil_proxy(scutil),
        Some(("127.0.0.1".to_string(), 1080))
    );
    let scutil_socks_only = "\
<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : 127.0.0.1
}
";
    assert_eq!(parse_scutil_proxy(scutil_socks_only), None);

    let win_single = "\
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
ProxyEnable    REG_DWORD    0x1
ProxyServer    REG_SZ    127.0.0.1:8888
";
    assert_eq!(
        parse_windows_reg_proxy(win_single),
        Some(("127.0.0.1".to_string(), 8888))
    );
    let win_multi = "\
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
ProxyEnable    REG_DWORD    0x1
ProxyServer    REG_SZ    socks=127.0.0.1:1080;https=10.0.0.5:9090;http=10.0.0.5:8080
";
    assert_eq!(
        parse_windows_reg_proxy(win_multi),
        Some(("10.0.0.5".to_string(), 8080))
    );
    let win_disabled = "\
ProxyEnable    REG_DWORD    0x0
ProxyServer    REG_SZ    127.0.0.1:8888
";
    assert_eq!(parse_windows_reg_proxy(win_disabled), None);

    assert_eq!(
        parse_env_proxy_url("http://user:secret@127.0.0.1:7890/path"),
        Some(("127.0.0.1".to_string(), 7890))
    );
    assert_eq!(parse_env_proxy_url("socks5://127.0.0.1:1080"), None);

    assert_eq!(
        normalize_host_proxy_target("127.0.0.1", 1080, "192.168.0.50", "macos"),
        Some(HostProxyInfo {
            raw_proxy: "127.0.0.1:1080".to_string(),
            device_proxy: "192.168.0.50:1080".to_string(),
            rewritten_loopback: true,
            source: "macos".to_string(),
        })
    );
    assert_eq!(
        normalize_host_proxy_target("localhost", 8888, "", "env"),
        Some(HostProxyInfo {
            raw_proxy: "localhost:8888".to_string(),
            device_proxy: String::new(),
            rewritten_loopback: true,
            source: "env".to_string(),
        })
    );
    assert_eq!(
        normalize_host_proxy_target("10.0.0.8", 9090, "192.168.0.50", "windows"),
        Some(HostProxyInfo {
            raw_proxy: "10.0.0.8:9090".to_string(),
            device_proxy: "10.0.0.8:9090".to_string(),
            rewritten_loopback: false,
            source: "windows".to_string(),
        })
    );
}

#[test]
fn test_hidden_system_packages_do_not_overwrite_timestamps_or_info() {
    let dump = "\
Packages:
  Package [com.android.chrome] (abc):
versionName=130.0.1
firstInstallTime=2024-01-10 08:00:00
lastUpdateTime=2026-12-01 12:30:00
User 0: ceDataInode=1
  firstInstallTime=2024-01-10 08:00:00
  lastUpdateTime=2026-12-01 12:30:00

Hidden system packages:
  Package [com.android.chrome] (def):
versionName=80.0.0
firstInstallTime=1970-01-01 08:00:00
lastUpdateTime=1970-01-01 08:00:00
User 0: ceDataInode=2
  firstInstallTime=1970-01-01 08:00:00
";
    let ts_map = parse_package_timestamps(dump);
    let chrome = ts_map.get("com.android.chrome").expect("chrome timestamps");
    assert_eq!(chrome.first_install_time, "2024-01-10 08:00:00");
    assert_eq!(chrome.last_update_time, "2026-12-01 12:30:00");

    let info = parse_package_info("com.android.chrome", dump, "Chrome");
    assert_eq!(info.version_name, "130.0.1");
    assert_eq!(info.first_install_time, "2024-01-10 08:00:00");
    assert_eq!(info.last_update_time, "2026-12-01 12:30:00");
}
