//! Android 设备代理配置、`adb reverse`、CA 证书自动检测/一键安装与 App `networkSecurityConfig` 探测。
//!
//! 严格校验 `serial`、`package_name`、`ca_hash` 与端口，杜绝命令注入；
//! 停抓、关闭窗口及退出应用时通过 [`disable_device_proxy`] 自动清理代理，防止测试机断网。

use crate::adb::{run_adb_capture_timeout, run_adb_raw_timeout, strip_windows_verbatim_prefix_str};
use crate::models::{ProxyAppTrustCheck, ProxyDeviceCaStatus};
use crate::session::{
    adb_transfer_local_file_with_ascii_fallback, is_valid_package_name, is_valid_serial,
};
use std::path::Path;
use std::time::Duration;

const ADB_FAST_TIMEOUT: Duration = Duration::from_secs(10);
const ADB_INSTALL_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_REMOTE_MANIFEST_BYTES: usize = 4 * 1024 * 1024;
const ATTR_ID_NETWORK_SECURITY_CONFIG: u32 = 0x0101_0527;

/// 判断 `ca_hash` 是否为合法的 8 位小写十六进制字符串。
fn is_valid_ca_hash(hash: &str) -> bool {
    hash.len() == 8 && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

/// 在目标设备上启用 HTTP 代理（USB 模式优先配置 `adb reverse tcp:<port> tcp:<port>` + `127.0.0.1:<port>`）。
pub async fn enable_device_proxy(
    adb_path: &Path,
    serial: &str,
    port: u16,
    lan_host: Option<&str>,
) -> Result<(), String> {
    if !is_valid_serial(serial) {
        return Err("Invalid device serial".to_string());
    }
    if port == 0 {
        return Err("Invalid proxy port".to_string());
    }
    let mut reverse_spec: Option<String> = None;
    let target_addr = match lan_host {
        Some(ip) if !ip.trim().is_empty() => {
            let clean = ip.trim();
            if !clean
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
            {
                return Err("Invalid LAN host address".to_string());
            }
            format!("{clean}:{port}")
        }
        _ => {
            let spec = format!("tcp:{port}");
            run_adb_capture_timeout(
                adb_path,
                &["-s", serial, "reverse", &spec, &spec],
                ADB_FAST_TIMEOUT,
            )
            .await
            .map_err(|e| format!("Failed to set adb reverse: {e}"))?;
            reverse_spec = Some(spec);
            format!("127.0.0.1:{port}")
        }
    };

    let put_cmd = format!("settings put global http_proxy {target_addr}");
    if let Err(e) = run_adb_capture_timeout(
        adb_path,
        &["-s", serial, "shell", &put_cmd],
        ADB_FAST_TIMEOUT,
    )
    .await
    {
        if let Some(spec) = reverse_spec {
            let _ = run_adb_capture_timeout(
                adb_path,
                &["-s", serial, "reverse", "--remove", &spec],
                Duration::from_secs(4),
            )
            .await;
        }
        return Err(format!("Failed to set device http_proxy: {e}"));
    }
    Ok(())
}

/// 清理目标设备全局 `http_proxy` 并并行移除 `adb reverse` 映射（失败不中断退出流程）。
pub async fn disable_device_proxy(adb_path: &Path, serial: &str, port: u16) -> Result<(), String> {
    if !is_valid_serial(serial) {
        return Err("Invalid device serial".to_string());
    }
    let clear_cmd = "settings put global http_proxy :0; settings delete global http_proxy; settings delete global global_http_proxy_host; settings delete global global_http_proxy_port; settings delete global global_http_proxy_exclusion_list";
    let clear_args = ["-s", serial, "shell", clear_cmd];
    let clear_fut = run_adb_capture_timeout(adb_path, &clear_args, Duration::from_secs(6));
    if port > 0 {
        let spec = format!("tcp:{port}");
        let rev_args = ["-s", serial, "reverse", "--remove", &spec];
        let rev_fut = run_adb_capture_timeout(adb_path, &rev_args, Duration::from_secs(4));
        let (_, _) = tokio::join!(clear_fut, rev_fut);
    } else {
        let _ = clear_fut.await;
    }
    Ok(())
}

/// 单次批量 shell 探测设备上 CA 证书安装状态与 root 能力。
pub async fn check_device_ca_status(
    adb_path: &Path,
    serial: &str,
    ca_hash: &str,
) -> Result<ProxyDeviceCaStatus, String> {
    if !is_valid_serial(serial) {
        return Err("Invalid device serial".to_string());
    }
    if !is_valid_ca_hash(ca_hash) {
        return Err("Invalid CA hash".to_string());
    }
    let cert_file = format!("{ca_hash}.0");
    let script = format!(
        "echo __SDK__=$(getprop ro.build.version.sdk);\
echo __QEMU__=$(getprop ro.kernel.qemu);\
echo __HW__=$(getprop ro.hardware);\
echo __UID__=$(id -u);\
(test -f /data/misc/user/0/cacerts-added/{cert_file} && echo __USER__=1 || echo __USER__=0);\
((test -f /system/etc/security/cacerts/{cert_file} || test -f /apex/com.android.conscrypt/cacerts/{cert_file}) && echo __SYS__=1 || echo __SYS__=0);\
(which su >/dev/null 2>&1 && echo __SU__=1 || echo __SU__=0);\
(echo __BUILD__=$(getprop ro.build.type))"
    );
    let out = run_adb_capture_timeout(
        adb_path,
        &["-s", serial, "shell", &script],
        ADB_FAST_TIMEOUT,
    )
    .await
    .map_err(|e| format!("Failed to probe device CA status: {e}"))?;

    let mut sdk_int = 0u32;
    let mut qemu = String::new();
    let mut hw = String::new();
    let mut uid = String::new();
    let mut user_installed = false;
    let mut system_installed = false;
    let mut has_su_root = false;
    let mut build_type = String::new();

    for line in out.lines() {
        let l = line.trim();
        if let Some(v) = l.strip_prefix("__SDK__=") {
            sdk_int = v.trim().parse().unwrap_or(0);
        } else if let Some(v) = l.strip_prefix("__QEMU__=") {
            qemu = v.trim().to_string();
        } else if let Some(v) = l.strip_prefix("__HW__=") {
            hw = v.trim().to_string();
        } else if let Some(v) = l.strip_prefix("__UID__=") {
            uid = v.trim().to_string();
        } else if let Some(v) = l.strip_prefix("__USER__=") {
            user_installed = v.trim() == "1";
        } else if let Some(v) = l.strip_prefix("__SYS__=") {
            system_installed = v.trim() == "1";
        } else if let Some(v) = l.strip_prefix("__SU__=") {
            has_su_root = v.trim() == "1";
        } else if let Some(v) = l.strip_prefix("__BUILD__=") {
            build_type = v.trim().to_string();
        }
    }

    let is_emulator = qemu == "1"
        || hw.contains("ranchu")
        || hw.contains("goldfish")
        || serial.starts_with("emulator-");
    let is_userdebug = build_type == "userdebug" || build_type == "eng";
    let can_install_system = uid == "0" || has_su_root || (is_emulator && is_userdebug);

    let detail = if system_installed {
        "System CA installed (all apps trust HTTPS)".to_string()
    } else if user_installed {
        "User CA installed (apps with debuggable/networkSecurityConfig trust HTTPS)".to_string()
    } else if can_install_system {
        "Not installed; root/emulator detected — 1-click System CA available".to_string()
    } else {
        "Not installed; use 1-click Push & Install User CA (confirm on device screen)".to_string()
    };

    Ok(ProxyDeviceCaStatus {
        serial: serial.to_string(),
        sdk_int,
        ca_hash: ca_hash.to_string(),
        user_installed,
        system_installed,
        can_install_system,
        is_emulator,
        detail,
    })
}

/// 一键推送 CA 证书到设备 `/sdcard/Download/LogcatStudioCA.crt` 并唤起系统证书安装界面。
pub async fn install_user_ca_on_device(
    adb_path: &Path,
    serial: &str,
    ca_crt_path: &Path,
) -> Result<String, String> {
    if !is_valid_serial(serial) {
        return Err("Invalid device serial".to_string());
    }
    let local_raw = ca_crt_path.to_string_lossy().to_string();
    let local_str = strip_windows_verbatim_prefix_str(&local_raw).to_string();
    let remote = "/sdcard/Download/LogcatStudioCA.crt";
    adb_transfer_local_file_with_ascii_fallback(
        adb_path,
        &["-s", serial, "push", &local_str, remote],
        3,
        ca_crt_path,
        ADB_INSTALL_TIMEOUT,
        "proxy_ca",
        ".crt",
    )
    .await
    .map_err(|e| format!("Failed to push CA certificate: {e}"))?;

    // 先尝试直接打开系统证书安装 Intent，失败回退安全设置页
    let intent_res = run_adb_capture_timeout(
        adb_path,
        &[
            "-s",
            serial,
            "shell",
            "am start -a android.credentials.INSTALL",
        ],
        ADB_FAST_TIMEOUT,
    )
    .await;
    if intent_res.is_err() {
        let _ = run_adb_capture_timeout(
            adb_path,
            &[
                "-s",
                serial,
                "shell",
                "am start -a android.settings.SECURITY_SETTINGS",
            ],
            ADB_FAST_TIMEOUT,
        )
        .await;
    }

    Ok(format!(
        "Pushed to {remote} and opened device certificate installer."
    ))
}

/// 在 Root 真机或可 `adb root` 模拟器上通过无损 `tmpfs` overlay 一键安装为系统 CA（重启自动复原，不破坏只读分区）。
pub async fn install_system_ca_on_device(
    adb_path: &Path,
    serial: &str,
    ca_crt_path: &Path,
    ca_hash: &str,
) -> Result<String, String> {
    if !is_valid_serial(serial) {
        return Err("Invalid device serial".to_string());
    }
    if !is_valid_ca_hash(ca_hash) {
        return Err("Invalid CA hash".to_string());
    }

    let sdk_out = run_adb_capture_timeout(
        adb_path,
        &["-s", serial, "shell", "getprop ro.build.version.sdk"],
        ADB_FAST_TIMEOUT,
    )
    .await
    .unwrap_or_default();
    let sdk_int: u32 = sdk_out.trim().parse().unwrap_or(0);

    let uid_out = run_adb_capture_timeout(
        adb_path,
        &["-s", serial, "shell", "id -u"],
        ADB_FAST_TIMEOUT,
    )
    .await
    .unwrap_or_default();
    let mut use_su = false;
    if uid_out.trim() != "0" {
        let _ = run_adb_capture_timeout(adb_path, &["-s", serial, "root"], ADB_FAST_TIMEOUT).await;
        let _ = run_adb_capture_timeout(
            adb_path,
            &["-s", serial, "wait-for-device"],
            Duration::from_secs(5),
        )
        .await;
        let uid2 = run_adb_capture_timeout(
            adb_path,
            &["-s", serial, "shell", "id -u"],
            ADB_FAST_TIMEOUT,
        )
        .await
        .unwrap_or_default();
        if uid2.trim() != "0" {
            let su_check = run_adb_capture_timeout(
                adb_path,
                &["-s", serial, "shell", "su -c 'id -u'"],
                ADB_FAST_TIMEOUT,
            )
            .await
            .unwrap_or_default();
            if su_check.trim() == "0" {
                use_su = true;
            } else {
                return Err(
                    "Device does not have root access (use User CA installer instead)".to_string(),
                );
            }
        }
    }

    let cert_name = format!("{ca_hash}.0");
    let local_raw = ca_crt_path.to_string_lossy().to_string();
    let local_str = strip_windows_verbatim_prefix_str(&local_raw).to_string();
    let tmp_remote = format!("/data/local/tmp/{cert_name}");
    adb_transfer_local_file_with_ascii_fallback(
        adb_path,
        &["-s", serial, "push", &local_str, &tmp_remote],
        3,
        ca_crt_path,
        ADB_INSTALL_TIMEOUT,
        "proxy_sysca",
        ".0",
    )
    .await
    .map_err(|e| format!("Failed to push system CA: {e}"))?;

    let target_dir = if sdk_int >= 34 {
        "/apex/com.android.conscrypt/cacerts"
    } else {
        "/system/etc/security/cacerts"
    };

    let inner_script = format!(
        "set -e; \
SRC={target_dir}; \
TMP=/data/local/tmp/ls_cacerts; \
rm -rf \"$TMP\"; mkdir -p \"$TMP\"; \
if [ -d \"$SRC\" ]; then cp -p \"$SRC\"/* \"$TMP\"/ 2>/dev/null || true; fi; \
cp \"{tmp_remote}\" \"$TMP/{cert_name}\"; \
chmod 644 \"$TMP/{cert_name}\"; \
if [ -d \"$SRC\" ]; then \
  if ! grep -q \" $SRC tmpfs \" /proc/mounts 2>/dev/null; then mount -t tmpfs tmpfs \"$SRC\"; fi; \
  cp -a \"$TMP\"/. \"$SRC\"/; \
  chmod 755 \"$SRC\"; \
  chmod 644 \"$SRC\"/*; \
  chcon -R u:object_r:system_security_cacerts_file:s0 \"$SRC\" 2>/dev/null || chcon -R u:object_r:system_file:s0 \"$SRC\" 2>/dev/null || true; \
fi; \
rm -rf \"$TMP\" \"{tmp_remote}\"; \
test -f \"$SRC/{cert_name}\" && echo __OK__"
    );

    let cmd = if use_su {
        format!("su -c '{}'", inner_script.replace('\'', "'\\''"))
    } else {
        inner_script
    };

    let out = run_adb_capture_timeout(
        adb_path,
        &["-s", serial, "shell", &cmd],
        ADB_INSTALL_TIMEOUT,
    )
    .await
    .map_err(|e| format!("Failed to mount system CA overlay: {e}"))?;
    if !out.contains("__OK__") {
        return Err(format!("System CA verification failed: {}", out.trim()));
    }
    Ok(format!(
        "Installed as temporary System CA at {target_dir}/{cert_name} (resets on reboot)."
    ))
}

/// 探测目标应用 `AndroidManifest.xml` 是否为 `debuggable` 或配置了 `networkSecurityConfig`。
pub async fn check_app_trust_config(
    adb_path: &Path,
    serial: &str,
    package_name: &str,
) -> Result<ProxyAppTrustCheck, String> {
    if !is_valid_serial(serial) {
        return Err("Invalid device serial".to_string());
    }
    if !is_valid_package_name(package_name) {
        return Err("Invalid package name".to_string());
    }

    let pm_out = run_adb_capture_timeout(
        adb_path,
        &["-s", serial, "shell", "pm", "path", package_name],
        ADB_FAST_TIMEOUT,
    )
    .await
    .map_err(|e| format!("Failed to locate APK: {e}"))?;

    let Some(apk_path) = crate::session::adb_tools::pick_base_apk_path(&pm_out) else {
        return Err(format!("Base APK not found for package {package_name}"));
    };

    let quoted_apk = crate::session::adb_tools::shell_single_quote(&apk_path);
    let unzip_cmd = format!("unzip -p {quoted_apk} AndroidManifest.xml");
    let (status, manifest_bytes, err_bytes, truncated) = run_adb_raw_timeout(
        adb_path,
        &["-s", serial, "exec-out", "sh", "-c", &unzip_cmd],
        ADB_INSTALL_TIMEOUT,
        MAX_REMOTE_MANIFEST_BYTES,
    )
    .await
    .map_err(|e| format!("Failed to read AndroidManifest.xml: {e}"))?;
    if truncated {
        return Err("AndroidManifest.xml exceeds 4 MiB limit".to_string());
    }
    if !status.success() {
        let err_msg = String::from_utf8_lossy(&err_bytes).trim().to_string();
        return Err(if err_msg.is_empty() {
            "Failed to read AndroidManifest.xml (device unzip may be unavailable)".to_string()
        } else {
            format!("Failed to read AndroidManifest.xml: {err_msg}")
        });
    }

    let (debuggable, has_nsc) =
        tokio::task::spawn_blocking(move || inspect_manifest_trust_flags(&manifest_bytes))
            .await
            .map_err(|e| format!("Manifest parse failed: {e}"))?;

    let (status, detail) = match (debuggable, has_nsc) {
        (Some(true), true) => (
            "debuggable_has_nsc",
            "App is debuggable and defines networkSecurityConfig — likely trusts User CA.",
        ),
        (Some(true), false) => (
            "debuggable_no_nsc",
            "App is debuggable (Android Studio debug builds still need <debug-overrides> for User CA on Android 7+).",
        ),
        (_, true) => (
            "release_has_nsc",
            "App defines networkSecurityConfig (may trust User CA or pin certs depending on XML).",
        ),
        (Some(false), false) => (
            "release_restricted",
            "Release build without networkSecurityConfig — Android 7+ blocks User CA by default (requires System CA on root/emulator or debug build).",
        ),
        (None, false) => (
            "unknown",
            "Could not confirm debuggable/networkSecurityConfig flags from manifest.",
        ),
    };

    Ok(ProxyAppTrustCheck {
        package_name: package_name.to_string(),
        debuggable,
        has_network_security_config: has_nsc,
        status: status.to_string(),
        detail: detail.to_string(),
    })
}

/// 轻量扫描二进制 AXML 中 `<application>` 的 `debuggable` 与 `networkSecurityConfig` 属性。
fn inspect_manifest_trust_flags(axml: &[u8]) -> (Option<bool>, bool) {
    let Some(summary) = crate::apk_analyzer::axml::parse_manifest_summary(axml, None) else {
        return (None, false);
    };
    let mut has_nsc = false;
    if let Some((xml, _)) = crate::apk_analyzer::axml::decode_axml_to_xml_checked(axml) {
        let lower = xml.to_ascii_lowercase();
        if lower.contains("networksecurityconfig")
            || lower.contains(&format!("attr_0x{ATTR_ID_NETWORK_SECURITY_CONFIG:08x}"))
        {
            has_nsc = true;
        }
    }
    (summary.debuggable, has_nsc)
}
