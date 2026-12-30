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

/// 构造写入设备全局 `http_proxy` 的 shell 命令。
///
/// 先清除可能残留的 `global_proxy_pac_url` / `global_http_proxy_exclusion_list`
/// （AOSP `ProxyTracker.loadGlobalProxy()` 中遗留 PAC 会覆盖 `http_proxy`）；
/// 若当前 `http_proxy` 已等于 `target_addr`（如异常退出残留），先置 `:0` 触发一次值变更，
/// 确保 `SettingsProvider` 发出新的 `PROXY_CHANGE` 广播；末尾命令保留 `settings put` 的退出码。
fn build_enable_http_proxy_shell_cmd(target_addr: &str) -> String {
    format!(
        "settings delete global global_proxy_pac_url >/dev/null 2>&1; \
settings delete global global_http_proxy_exclusion_list >/dev/null 2>&1; \
if [ \"$(settings get global http_proxy 2>/dev/null)\" = \"{target_addr}\" ]; then settings put global http_proxy :0 >/dev/null 2>&1; fi; \
settings put global http_proxy {target_addr}"
    )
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

    let put_cmd = build_enable_http_proxy_shell_cmd(&target_addr);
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
(if test -f /data/misc/user/0/cacerts-added/{cert_file}; then echo __USER__=1; elif [ -d /data/misc/user/0 ] && [ ! -x /data/misc/user/0 ]; then echo __USER__=restricted; elif [ -d /data/misc/user/0/cacerts-added ] && [ ! -r /data/misc/user/0/cacerts-added ]; then echo __USER__=restricted; else echo __USER__=0; fi);\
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

    Ok(parse_device_ca_probe_output(serial, ca_hash, &out))
}

/// 解析 [`check_device_ca_status`] 的批量探测输出（抽出为纯函数便于单测）。
///
/// `__USER__=restricted` 表示 ADB（`uid=2000`）无权遍历 `/data/misc/user/0`，
/// 此时无法判定用户 CA 是否已安装，不得误报为「未安装」。
fn parse_device_ca_probe_output(serial: &str, ca_hash: &str, out: &str) -> ProxyDeviceCaStatus {
    let mut sdk_int = 0u32;
    let mut qemu = String::new();
    let mut hw = String::new();
    let mut uid = String::new();
    let mut user_installed = false;
    let mut user_check_restricted = false;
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
            user_check_restricted = v.trim() == "restricted";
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
    } else if user_check_restricted && can_install_system {
        "User CA state unverifiable (restricted); root/emulator detected — 1-click System CA available"
            .to_string()
    } else if user_check_restricted {
        "Non-root Android blocks ADB from reading the User CA directory, so installation cannot be auto-detected. If already installed in Settings, Chrome and debuggable apps with networkSecurityConfig trust it."
            .to_string()
    } else if can_install_system {
        "Not installed; root/emulator detected — 1-click System CA available".to_string()
    } else {
        "Not installed; use 1-click Push & Install User CA (confirm on device screen)".to_string()
    };

    ProxyDeviceCaStatus {
        serial: serial.to_string(),
        sdk_int,
        ca_hash: ca_hash.to_string(),
        user_installed,
        system_installed,
        user_check_restricted,
        can_install_system,
        is_emulator,
        detail,
    }
}

/// 根据设备 API 级别返回安装用户 CA 时应依次尝试的 Intent Action 列表。
///
/// - Android 10 及以下（API 1..=29）：优先使用 `android.credentials.INSTALL`。
/// - Android 11–13（API 30..=33）：直接跳转 `SECURITY_ADVANCED_SETTINGS`（更多安全设置），
///   避免 `android.credentials.INSTALL` 把 `DocumentsUI` 过滤成仅显示 `.p12`/`.pfx`。
/// - Android 14+（API 34+）及未知版本：优先 `MORE_SECURITY_PRIVACY_SETTINGS`（更多安全与隐私设置），
///   该页面直接包含「加密与凭据 → 安装证书 → CA 证书」，随后按级别逐级回退。
fn user_ca_install_intents(sdk_int: u32) -> &'static [&'static str] {
    match sdk_int {
        1..=29 => &[
            "android.credentials.INSTALL",
            "android.settings.SECURITY_SETTINGS",
            "android.settings.SETTINGS",
        ],
        30..=33 => &[
            "com.android.settings.security.SECURITY_ADVANCED_SETTINGS",
            "android.settings.SECURITY_SETTINGS",
            "android.settings.SETTINGS",
        ],
        _ => &[
            "com.android.settings.MORE_SECURITY_PRIVACY_SETTINGS",
            "com.android.settings.security.SECURITY_ADVANCED_SETTINGS",
            "android.settings.SECURITY_SETTINGS",
            "android.settings.SETTINGS",
        ],
    }
}

/// 判断 `am start` 输出是否未触发错误（`am start` 失败时仍可能返回退出码 0）。
fn am_start_succeeded(out: &str) -> bool {
    !out.lines().any(|line| {
        let trimmed = line.trim_start();
        trimmed.starts_with("Error:")
            || trimmed.starts_with("Error ")
            || trimmed.contains("ActivityNotFoundException")
            || trimmed.contains("SecurityException")
            || trimmed.contains("Permission Denial")
            || trimmed.contains("Unable to resolve")
    })
}

/// 从 `android` 目录探测输出中按白名单精确选择 `Download` 目录（防异常 stderr 文本误命中与注入）。
fn select_user_ca_download_dir(dir_out: &str) -> &'static str {
    dir_out
        .lines()
        .map(str::trim)
        .find_map(|line| match line {
            "/storage/emulated/0/Download" => Some("/storage/emulated/0/Download"),
            "/sdcard/Download" => Some("/sdcard/Download"),
            _ => None,
        })
        .unwrap_or("/sdcard/Download")
}

/// 一键推送 CA 证书到设备 `Download/LogcatStudioCA.crt`，触发 MediaStore 索引并打开对应安装界面。
///
/// - 优先推送至规范路径 `/storage/emulated/0/Download` 并执行 `test -s` 校验，避免静默失败。
/// - 同时调用 `content call scan_file`（Android 10+ 同步入库）与旧版 `MEDIA_SCANNER_SCAN_FILE`
///   广播（Android 9 及以下），确保系统文件选择器可见该文件。
/// - Android 11+ 直接打开安全设置页，避免 `android.credentials.INSTALL` 过滤掉 `.crt` 造成空目录。
pub async fn install_user_ca_on_device(
    adb_path: &Path,
    serial: &str,
    ca_crt_path: &Path,
) -> Result<String, String> {
    if !is_valid_serial(serial) {
        return Err("Invalid device serial".to_string());
    }
    let dir_out = run_adb_capture_timeout(
        adb_path,
        &[
            "-s",
            serial,
            "shell",
            "if [ -d /storage/emulated/0 ]; then mkdir -p /storage/emulated/0/Download && echo /storage/emulated/0/Download; else mkdir -p /sdcard/Download && echo /sdcard/Download; fi",
        ],
        ADB_FAST_TIMEOUT,
    )
    .await
    .unwrap_or_default();
    let download_dir = select_user_ca_download_dir(&dir_out);
    let remote = format!("{download_dir}/LogcatStudioCA.crt");

    let local_raw = ca_crt_path.to_string_lossy().to_string();
    let local_str = strip_windows_verbatim_prefix_str(&local_raw).to_string();
    adb_transfer_local_file_with_ascii_fallback(
        adb_path,
        &["-s", serial, "push", &local_str, &remote],
        3,
        ca_crt_path,
        ADB_INSTALL_TIMEOUT,
        "proxy_ca",
        ".crt",
    )
    .await
    .map_err(|e| format!("Failed to push CA certificate: {e}"))?;

    // 校验远端文件确实存在且非空，防止 adb push 在异常存储状态下静默失败
    let verify_cmd = format!(
        "test -s {}",
        crate::session::adb_tools::shell_single_quote(&remote)
    );
    run_adb_capture_timeout(
        adb_path,
        &["-s", serial, "shell", &verify_cmd],
        ADB_FAST_TIMEOUT,
    )
    .await
    .map_err(|e| format!("CA certificate push verification failed at {remote}: {e}"))?;

    // 触发 MediaStore 扫描，保证 DocumentsUI 的「下载 / 最近」可见刚推送的 .crt 文件
    let _ = run_adb_capture_timeout(
        adb_path,
        &[
            "-s",
            serial,
            "shell",
            "content",
            "call",
            "--uri",
            "content://media/",
            "--method",
            "scan_file",
            "--arg",
            &remote,
        ],
        ADB_FAST_TIMEOUT,
    )
    .await;
    let file_uri = format!("file://{remote}");
    let _ = run_adb_capture_timeout(
        adb_path,
        &[
            "-s",
            serial,
            "shell",
            "am",
            "broadcast",
            "-a",
            "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
            "-d",
            &file_uri,
        ],
        ADB_FAST_TIMEOUT,
    )
    .await;

    let sdk_int = run_adb_capture_timeout(
        adb_path,
        &["-s", serial, "shell", "getprop ro.build.version.sdk"],
        ADB_FAST_TIMEOUT,
    )
    .await
    .ok()
    .and_then(|s| s.trim().parse::<u32>().ok())
    .unwrap_or(0);

    let mut opened_action: Option<&'static str> = None;
    for action in user_ca_install_intents(sdk_int) {
        // Android 7+（shell_v2）下 `am start` 失败信息写入 stderr 且退出码仍为 0，需同时校验两路输出
        if let Ok((status, stdout, stderr, _)) = run_adb_raw_timeout(
            adb_path,
            &[
                "-s",
                serial,
                "shell",
                "am",
                "start",
                "--activity-clear-top",
                "-a",
                action,
            ],
            ADB_FAST_TIMEOUT,
            64 * 1024,
        )
        .await
            && status.success()
            && am_start_succeeded(&String::from_utf8_lossy(&stdout))
            && am_start_succeeded(&String::from_utf8_lossy(&stderr))
        {
            opened_action = Some(*action);
            break;
        }
    }

    match opened_action {
        Some("android.credentials.INSTALL") => Ok(format!(
            "Pushed to {remote} and opened device certificate installer."
        )),
        Some(
            "com.android.settings.MORE_SECURITY_PRIVACY_SETTINGS"
            | "com.android.settings.security.SECURITY_ADVANCED_SETTINGS",
        ) => Ok(format!(
            "Pushed to {remote} (Downloads). Tap Encryption & credentials → Install a certificate → CA certificate and select LogcatStudioCA.crt."
        )),
        _ => Ok(format!(
            "Pushed to {remote} (Downloads). In Settings, go to Security → Encryption & credentials → Install a certificate → CA certificate and select LogcatStudioCA.crt."
        )),
    }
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
if [ -d \"$SRC\" ]; then \
  cp -a \"$SRC\"/. \"$TMP\"/; \
  ls \"$TMP\"/*.0 >/dev/null 2>&1 || {{ echo \"ERR_BACKUP_EMPTY\"; rm -rf \"$TMP\" \"{tmp_remote}\"; exit 1; }}; \
fi; \
cp \"{tmp_remote}\" \"$TMP/{cert_name}\"; \
chmod 644 \"$TMP/{cert_name}\"; \
if [ -d \"$SRC\" ]; then \
  if ! grep -q \" $SRC tmpfs \" /proc/mounts 2>/dev/null; then mount -t tmpfs tmpfs \"$SRC\"; fi; \
  cp -a \"$TMP\"/. \"$SRC\"/; \
  chmod 755 \"$SRC\"; \
  chmod 644 \"$SRC\"/*; \
  chcon -R u:object_r:system_security_cacerts_file:s0 \"$SRC\" 2>/dev/null || chcon -R u:object_r:system_file:s0 \"$SRC\" 2>/dev/null || true; \
  if [ \"{sdk_int}\" -ge 34 ] && command -v nsenter >/dev/null 2>&1; then \
    for ZPID in $(pidof zygote zygote64 2>/dev/null || true); do \
      nsenter --mount=/proc/$ZPID/ns/mnt -- sh -c \"grep -q ' $SRC tmpfs ' /proc/mounts 2>/dev/null || mount -t tmpfs tmpfs $SRC; cp -a $TMP/. $SRC/; chmod 755 $SRC; chmod 644 $SRC/*; chcon -R u:object_r:system_security_cacerts_file:s0 $SRC 2>/dev/null || chcon -R u:object_r:system_file:s0 $SRC 2>/dev/null || true\" 2>/dev/null || true; \
    done; \
  fi; \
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

/// 根据 Manifest `debuggable`、`networkSecurityConfig` 与 `targetSdkVersion` 归类证书信任状态。
fn classify_app_trust_status(
    debuggable: Option<bool>,
    has_nsc: bool,
    target_sdk: Option<u32>,
) -> (&'static str, &'static str) {
    match (debuggable, has_nsc, target_sdk) {
        (Some(true), true, _) => (
            "debuggable_has_nsc",
            "App is debuggable and defines networkSecurityConfig — likely trusts User CA on Android 7+ once <debug-overrides> includes <certificates src=\"user\" />.",
        ),
        (Some(true), false, _) => (
            "debuggable_no_nsc",
            "App is debuggable, but Android 7+ (API 24+) still needs network_security_config.xml with <debug-overrides> to trust User CA without root.",
        ),
        (_, true, _) => (
            "release_has_nsc",
            "App defines networkSecurityConfig (may trust User CA or pin certs depending on XML).",
        ),
        (Some(false), false, Some(t)) if t <= 23 => (
            "release_legacy_target",
            "Release build targets API 23 (Android 6.0) or lower — User CA is still trusted by default without root.",
        ),
        (Some(false), false, _) => (
            "release_restricted",
            "Release build without networkSecurityConfig — non-root capture only works up to Android 6.0 (API 23) or targetSdk <= 23. On Android 7+ use System CA (root/emulator) or a debug build.",
        ),
        (None, false, _) => (
            "unknown",
            "Could not confirm debuggable/networkSecurityConfig flags from manifest.",
        ),
    }
}

/// 探测目标应用 `AndroidManifest.xml` 是否为 `debuggable`、`networkSecurityConfig` 与 `targetSdkVersion`。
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
    let unzip_res = run_adb_raw_timeout(
        adb_path,
        &["-s", serial, "exec-out", &unzip_cmd],
        ADB_INSTALL_TIMEOUT,
        MAX_REMOTE_MANIFEST_BYTES,
    )
    .await;

    let (debuggable, has_nsc, target_sdk) = match unzip_res {
        Ok((status, manifest_bytes, _err_bytes, false)) if status.success() => {
            tokio::task::spawn_blocking(move || inspect_manifest_trust_flags(&manifest_bytes))
                .await
                .map_err(|e| format!("Manifest parse failed: {e}"))?
        }
        Ok((_, _, _, true)) => {
            return Err("AndroidManifest.xml exceeds 4 MiB limit".to_string());
        }
        _ => {
            // 多数 AOSP/Pixel/OEM user 版 ROM 不内置 unzip：回退至 `dumpsys package` 提取 targetSdk 与 DEBUGGABLE
            let dump = run_adb_capture_timeout(
                adb_path,
                &["-s", serial, "shell", "dumpsys", "package", package_name],
                ADB_FAST_TIMEOUT,
            )
            .await
            .map_err(|e| format!("Failed to inspect package metadata: {e}"))?;
            let dbg = if dump.contains("DEBUGGABLE") {
                Some(true)
            } else if dump.contains("pkgFlags=[") || dump.contains("flags=[") {
                Some(false)
            } else {
                None
            };
            let ts = dump.lines().find_map(|line| {
                let (_, rest) = line.split_once("targetSdk=")?;
                rest.split_whitespace().next()?.parse::<u32>().ok()
            });
            (dbg, false, ts)
        }
    };

    let (status, detail) = classify_app_trust_status(debuggable, has_nsc, target_sdk);

    Ok(ProxyAppTrustCheck {
        package_name: package_name.to_string(),
        debuggable,
        has_network_security_config: has_nsc,
        target_sdk,
        status: status.to_string(),
        detail: detail.to_string(),
    })
}

/// 轻量扫描二进制 AXML 中 `<application>` 的 `debuggable`、`networkSecurityConfig` 与 `targetSdkVersion` 属性。
fn inspect_manifest_trust_flags(axml: &[u8]) -> (Option<bool>, bool, Option<u32>) {
    let Some(summary) = crate::apk_analyzer::axml::parse_manifest_summary(axml, None) else {
        return (None, false, None);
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
    // 标准 Gradle Release APK 省略 android:debuggable 属性（系统默认 false），仅 AXML 解析失败返回 None
    (
        summary.debuggable.or(Some(false)),
        has_nsc,
        summary.target_sdk,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_user_ca_intents_by_sdk_level() {
        assert_eq!(
            user_ca_install_intents(29),
            &[
                "android.credentials.INSTALL",
                "android.settings.SECURITY_SETTINGS",
                "android.settings.SETTINGS",
            ]
        );
        assert_eq!(
            user_ca_install_intents(30),
            &[
                "com.android.settings.security.SECURITY_ADVANCED_SETTINGS",
                "android.settings.SECURITY_SETTINGS",
                "android.settings.SETTINGS",
            ]
        );
        assert_eq!(
            user_ca_install_intents(33),
            &[
                "com.android.settings.security.SECURITY_ADVANCED_SETTINGS",
                "android.settings.SECURITY_SETTINGS",
                "android.settings.SETTINGS",
            ]
        );
        assert_eq!(
            user_ca_install_intents(34),
            &[
                "com.android.settings.MORE_SECURITY_PRIVACY_SETTINGS",
                "com.android.settings.security.SECURITY_ADVANCED_SETTINGS",
                "android.settings.SECURITY_SETTINGS",
                "android.settings.SETTINGS",
            ]
        );
        assert_eq!(
            user_ca_install_intents(37),
            &[
                "com.android.settings.MORE_SECURITY_PRIVACY_SETTINGS",
                "com.android.settings.security.SECURITY_ADVANCED_SETTINGS",
                "android.settings.SECURITY_SETTINGS",
                "android.settings.SETTINGS",
            ]
        );
        assert_eq!(
            user_ca_install_intents(0),
            &[
                "com.android.settings.MORE_SECURITY_PRIVACY_SETTINGS",
                "com.android.settings.security.SECURITY_ADVANCED_SETTINGS",
                "android.settings.SECURITY_SETTINGS",
                "android.settings.SETTINGS",
            ]
        );
    }

    #[test]
    fn parses_device_ca_probe_variants() {
        let base = "__SDK__=37\n__QEMU__=\n__HW__=qcom\n__UID__=2000\n__SYS__=0\n__SU__=0\n__BUILD__=user\n";
        let user = parse_device_ca_probe_output("s", "deadbeef", &format!("{base}__USER__=1\n"));
        assert!(user.user_installed && !user.user_check_restricted);

        let none = parse_device_ca_probe_output("s", "deadbeef", &format!("{base}__USER__=0\n"));
        assert!(!none.user_installed && !none.user_check_restricted);

        let restricted =
            parse_device_ca_probe_output("s", "deadbeef", &format!("{base}__USER__=restricted\n"));
        assert!(!restricted.user_installed && restricted.user_check_restricted);
        assert!(!restricted.can_install_system);

        let sys = parse_device_ca_probe_output(
            "s",
            "deadbeef",
            "__SDK__=34\n__UID__=0\n__USER__=0\n__SYS__=1\n__SU__=1\n",
        );
        assert!(sys.system_installed && sys.can_install_system);
    }

    #[test]
    fn detects_am_start_failures() {
        assert!(am_start_succeeded(
            "Starting: Intent { act=com.android.settings.MORE_SECURITY_PRIVACY_SETTINGS }"
        ));
        assert!(!am_start_succeeded(
            "Error: Activity not started, unable to resolve Intent"
        ));
        assert!(!am_start_succeeded(
            "Error type 3\nError: Activity class does not exist."
        ));
        assert!(!am_start_succeeded(
            "java.lang.SecurityException: Permission Denial"
        ));
        assert!(!am_start_succeeded(
            "Permission Denial: starting Intent from Shell"
        ));
        assert!(!am_start_succeeded(
            "android.content.ActivityNotFoundException: No Activity found"
        ));
        assert!(!am_start_succeeded("Unable to resolve Intent"));
        // Android 7+ shell_v2 下 stdout 可能为空而失败信息位于 stderr
        let stdout = "";
        let stderr = "Error: Activity not started, unable to resolve Intent";
        assert!(!(am_start_succeeded(stdout) && am_start_succeeded(stderr)));
    }

    #[test]
    fn whitelists_user_ca_download_dir() {
        assert_eq!(
            select_user_ca_download_dir("/storage/emulated/0/Download\n"),
            "/storage/emulated/0/Download"
        );
        assert_eq!(
            select_user_ca_download_dir("/sdcard/Download\n"),
            "/sdcard/Download"
        );
        assert_eq!(
            select_user_ca_download_dir("/system/bin/sh: mkdir: failed\n"),
            "/sdcard/Download"
        );
        assert_eq!(
            select_user_ca_download_dir("/sdcard/Download; id\n"),
            "/sdcard/Download"
        );
    }

    #[test]
    fn classifies_app_trust_status_with_target_sdk() {
        assert_eq!(
            classify_app_trust_status(Some(true), true, Some(35)).0,
            "debuggable_has_nsc"
        );
        assert_eq!(
            classify_app_trust_status(Some(true), false, Some(35)).0,
            "debuggable_no_nsc"
        );
        assert_eq!(
            classify_app_trust_status(Some(false), true, Some(34)).0,
            "release_has_nsc"
        );
        assert_eq!(
            classify_app_trust_status(Some(false), false, Some(23)).0,
            "release_legacy_target"
        );
        assert_eq!(
            classify_app_trust_status(Some(false), false, Some(24)).0,
            "release_restricted"
        );
        assert_eq!(
            classify_app_trust_status(Some(false), false, None).0,
            "release_restricted"
        );
        assert_eq!(
            classify_app_trust_status(None, false, Some(34)).0,
            "unknown"
        );
    }

    #[test]
    fn builds_enable_http_proxy_shell_cmd() {
        let cmd = build_enable_http_proxy_shell_cmd("127.0.0.1:8888");
        assert!(cmd.contains("settings delete global global_proxy_pac_url"));
        assert!(cmd.contains("settings delete global global_http_proxy_exclusion_list"));
        assert!(cmd.contains(r#"= "127.0.0.1:8888""#));
        assert!(cmd.contains("settings put global http_proxy :0"));
        assert!(cmd.ends_with("settings put global http_proxy 127.0.0.1:8888"));
    }
}
