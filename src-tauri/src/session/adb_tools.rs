//! ADB 工具箱命令模块。
//!
//! 提供应用管理（列表/详情/安装/卸载/提取 APK/打开系统设置页）、设备概览与开发者开关、
//! HTTP 代理设置、顶层 Activity 检查及快捷操作（DeepLink、文本输入、开发者选项、启动应用）。
//! 所有进入 `adb` / `adb shell` 的外部参数均经过严格白名单或单引号转义校验。

use super::*;
use crate::adb::run_adb_raw_timeout;
use crate::apk_label::{AxmlLabel, parse_axml_app_label, resolve_arsc_string};
use crate::models::{
    AdbDeviceOverview, AdbPackageInfo, AdbPackageTimestamps, AdbTopActivity, HostProxyInfo,
    HostProxySnapshot,
};

/// 静态设备概览采集脚本（不含任何外部输入插值，单次往返拉齐属性、开关与硬件状态）。
const DEVICE_OVERVIEW_SCRIPT: &str = "\
echo __MODEL__=$(getprop ro.product.model);\
echo __MFR__=$(getprop ro.product.manufacturer);\
echo __REL__=$(getprop ro.build.version.release);\
echo __SDK__=$(getprop ro.build.version.sdk);\
echo __ABI__=$(getprop ro.product.cpu.abi);\
echo __LAYOUT__=$(getprop debug.layout);\
echo __OVERDRAW__=$(getprop debug.hwui.overdraw);\
echo __TOUCHES__=$(settings get system show_touches);\
echo __POINTER__=$(settings get system pointer_location);\
echo __STAY__=$(settings get global stay_on_while_plugged_in);\
echo __ANIM__=$(settings get global animator_duration_scale);\
echo __PROXY__=$(settings get global http_proxy);\
echo __FONTSCALE__=$(settings get system font_scale);\
echo __NIGHT__=$(cmd uimode night 2>/dev/null);\
echo __WMSIZE__; wm size 2>/dev/null;\
echo __WMDENS__; wm density 2>/dev/null;\
echo __BATT__; dumpsys battery 2>/dev/null;\
echo __DF__; (df -kP /data 2>/dev/null || df /data 2>/dev/null);\
echo __IP__; ip -f inet addr 2>/dev/null; ip route show table all 2>/dev/null | grep -E 'dev (wlan|swlan|eth|ap)' | head -n 10; ifconfig wlan0 2>/dev/null; cmd wifi status 2>/dev/null | head -n 30; getprop dhcp.wlan0.ipaddress 2>/dev/null;\
echo __WIFI__; (dumpsys wifi 2>/dev/null | grep -m 4 -E 'mWifiInfo|Currently Connected: true' || true)";

/// 校验 HTTP 代理设置值：允许空字符串或 `:0`（清除代理），否则须为 `host:port`。
pub(super) fn is_valid_http_proxy(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == ":0" {
        return true;
    }
    let Some((host, port_str)) = trimmed.rsplit_once(':') else {
        return false;
    };
    let host_ok = if let Some(inner) = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')) {
        inner.parse::<std::net::Ipv6Addr>().is_ok()
    } else {
        !host.is_empty()
            && host.len() <= 253
            && !host.starts_with('-')
            && host
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    };
    if !host_ok {
        return false;
    }
    port_str.parse::<u16>().is_ok_and(|port| port > 0)
}

/// 校验 DeepLink / URI 格式：须含合法 `scheme://` 且不含空白或控制字符。
pub(super) fn is_valid_deeplink_uri(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return false;
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return false;
    };
    if scheme.is_empty() || rest.is_empty() {
        return false;
    }
    let mut chars = scheme.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
}

/// 将字符串包裹为安全的 POSIX 单引号字面量，供 `adb shell` 远端解析。
pub(crate) fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// 判断文本是否适合直接通过 `adb shell input text` 输入（不改动手机剪贴板，兼容禁粘贴输入框）。
/// Android `Input.java` 会把字面量 `%s` 无条件替换为空格且无转义语法，含 `%s` 时须走剪贴板桥接通道。
pub(super) fn can_use_direct_adb_input(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 512
        && raw.is_ascii()
        && !raw.starts_with('-')
        && !raw.contains("%s")
        && !raw.chars().any(|c| c.is_control())
}

/// 校验经剪贴板桥接推送到设备输入框的通用文本（支持中文、Emoji 与多行）。
pub(super) fn validate_push_input_text(raw: &str) -> Result<(), String> {
    if raw.is_empty() {
        return Err("Text cannot be empty".to_string());
    }
    if raw.len() > 64 * 1024 {
        return Err("Text is too long (max 64 KB)".to_string());
    }
    if raw.contains('\0') {
        return Err("Text cannot contain NUL bytes".to_string());
    }
    Ok(())
}

/// 编码待发送给 `adb shell input text` 的 ASCII 文本。
pub(super) fn encode_adb_input_text(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("Text cannot be empty".to_string());
    }
    if raw.len() > 512 {
        return Err("Text is too long (max 512 chars)".to_string());
    }
    if !raw.is_ascii() {
        return Err("adb input text only supports ASCII characters".to_string());
    }
    if raw.chars().any(|c| c.is_control()) {
        return Err("Text cannot contain control characters".to_string());
    }
    if raw.starts_with('-') {
        return Err("Text cannot start with '-' (would be parsed as an input flag)".to_string());
    }
    let mut out = String::with_capacity(raw.len() + 16);
    for ch in raw.chars() {
        match ch {
            ' ' => out.push_str("%s"),
            '\\' | '"' | '\'' | '&' | '|' | ';' | '<' | '>' | '(' | ')' | '$' | '`' | '*' | '?'
            | '[' | ']' | '#' | '~' | '!' | '{' | '}' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    Ok(out)
}

/// 解析 `pm list packages` 输出（去除 `package:` 前缀、去重并排序）。
pub(super) fn parse_pm_list_packages(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        let pkg = trimmed.strip_prefix("package:").unwrap_or(trimmed).trim();
        if is_valid_package_name(pkg) && !out.iter().any(|p| p == pkg) {
            out.push(pkg.to_string());
        }
    }
    out.sort();
    out
}

/// 从 `pm path <pkg>` 输出中挑选 APK 路径（Split APK 场景优先返回 `/base.apk`）。
pub(crate) fn pick_base_apk_path(pm_path: &str) -> Option<String> {
    let paths: Vec<String> = pm_path
        .lines()
        .filter_map(|l| l.trim().strip_prefix("package:"))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !s.starts_with('-'))
        .collect();
    paths
        .iter()
        .find(|p| p.ends_with("/base.apk"))
        .cloned()
        .or_else(|| paths.into_iter().next())
}

/// 检查 `am start` 输出是否包含 `Error:` 行（`am start` 无法解析 Intent 时仍返回退出码 0）。
fn check_am_start_output(out: &str) -> Result<(), String> {
    if out.lines().any(|l| l.trim_start().starts_with("Error:")) {
        return Err(out.trim().to_string());
    }
    Ok(())
}

/// 解析 `pm list packages -f` 输出为 `(package_name, apk_path)` 列表（去重排序）。
pub(super) fn parse_pm_list_packages_with_paths(raw: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        let body = trimmed.strip_prefix("package:").unwrap_or(trimmed).trim();
        if let Some((apk, pkg)) = body.rsplit_once('=') {
            let pkg_clean = pkg.trim();
            let apk_clean = apk.trim();
            if is_valid_package_name(pkg_clean)
                && apk_clean.starts_with('/')
                && !apk_clean.starts_with('-')
                && !out.iter().any(|(p, _)| p == pkg_clean)
            {
                out.push((pkg_clean.to_string(), apk_clean.to_string()));
            }
        } else if is_valid_package_name(body) && !out.iter().any(|(p, _)| p == body) {
            out.push((body.to_string(), String::new()));
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// 解析 `cmd uimode night` 输出为 `"yes"` / `"no"` / `"auto"`，无法识别时返回空串。
/// 仅匹配冒号后的精确枚举值，避免将 `"unknown"` / `"not supported"` 等报错中的 `"no"` 子串误判为浅色模式。
pub(super) fn parse_night_mode(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return String::new();
    }
    let val = lower
        .rsplit_once(':')
        .map(|(_, v)| v.trim())
        .unwrap_or(lower.as_str());
    match val {
        "yes" | "no" | "auto" => val.to_string(),
        _ => String::new(),
    }
}

/// 探测宿主机当前活跃局域网 IPv4（通过 UDP `connect` 纯本地内核路由查找，不发送任何数据包）。
fn detect_host_lan_ip(device_ip: &str) -> Option<String> {
    let mut targets: Vec<std::net::Ipv4Addr> = Vec::with_capacity(3);
    if let Ok(ip) = device_ip.trim().parse::<std::net::Ipv4Addr>() {
        targets.push(ip);
    }
    targets.push(std::net::Ipv4Addr::new(1, 1, 1, 1));
    targets.push(std::net::Ipv4Addr::new(192, 168, 1, 1));

    for target in targets {
        let Ok(socket) = std::net::UdpSocket::bind("0.0.0.0:0") else {
            return None;
        };
        if socket.connect((target, 80)).is_ok()
            && let Ok(std::net::SocketAddr::V4(addr)) = socket.local_addr()
        {
            let ip = *addr.ip();
            if !ip.is_loopback() && !ip.is_unspecified() && !ip.is_link_local() {
                return Some(ip.to_string());
            }
        }
    }
    None
}

/// 清洗并校验 Wi-Fi SSID 候选值，过滤未连接或系统占位符。
fn clean_wifi_ssid(raw: &str) -> Option<String> {
    if raw.is_empty()
        || raw.eq_ignore_ascii_case("<unknown ssid>")
        || raw.eq_ignore_ascii_case("<none>")
        || raw.eq_ignore_ascii_case("null")
        || raw == "0x"
    {
        return None;
    }
    Some(raw.to_string())
}

/// 从包含 `SSID:` 的单行文本中提取 Wi-Fi 名称（兼容含逗号或空格的引号包裹值）。
fn extract_ssid_field(line: &str) -> Option<String> {
    let idx = line.find("SSID:")?;
    let rest = line[idx + "SSID:".len()..].trim_start();
    let candidate = if let Some(inner) = rest.strip_prefix('"') {
        if let Some((v, _)) = inner.split_once("\", BSSID:") {
            v
        } else if let Some((v, _)) = inner.split_once("\", ") {
            v
        } else if let Some((v, _)) = inner.split_once('"') {
            v
        } else {
            return None;
        }
    } else {
        rest.split(',').next().unwrap_or(rest).trim()
    };
    clean_wifi_ssid(candidate)
}

/// 从 `cmd wifi status` 或 `dumpsys wifi` 输出中提取当前已连接 Wi-Fi 的 SSID。
///
/// 优先级：`Wifi is connected to "..."` > `WifiInfo:`/`mWifiInfo`（忽略非 `COMPLETED` 状态）
/// > `Currently Connected: true` 配置行。
pub(super) fn parse_wifi_ssid(raw: &str) -> Option<String> {
    let mut from_wifi_info: Option<String> = None;
    let mut from_connected_cfg: Option<String> = None;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("Wifi is connected to ") {
            let unquoted = rest
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .unwrap_or(rest);
            if let Some(ssid) = clean_wifi_ssid(unquoted) {
                return Some(ssid);
            }
        }
        if from_wifi_info.is_none()
            && (trimmed.contains("WifiInfo:") || trimmed.starts_with("mWifiInfo"))
        {
            if let Some(state_idx) = trimmed.find("Supplicant state:") {
                let after_state = &trimmed[state_idx..];
                if !after_state.starts_with("Supplicant state: COMPLETED") {
                    continue;
                }
            }
            if let Some(ssid) = extract_ssid_field(trimmed) {
                from_wifi_info = Some(ssid);
            }
        }
        if from_connected_cfg.is_none()
            && trimmed.contains("Currently Connected: true")
            && let Some(ssid) = extract_ssid_field(trimmed)
        {
            from_connected_cfg = Some(ssid);
        }
    }

    from_wifi_info.or(from_connected_cfg)
}

/// 解析 `dumpsys package` 中的 `User <id>:` 分段头，返回用户编号。
fn parse_user_section_id(trimmed: &str) -> Option<u32> {
    let rest = trimmed.strip_prefix("User ")?;
    let (id_str, _) = rest.split_once(':')?;
    if id_str.is_empty() || !id_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    id_str.parse::<u32>().ok()
}

/// 清洗 `firstInstallTime=` / `lastUpdateTime=` 字段值。
fn parse_clean_timestamp(val: &str) -> Option<String> {
    let clean = val.trim();
    if clean.is_empty() || clean.eq_ignore_ascii_case("null") {
        return None;
    }
    Some(clean.to_string())
}

/// 解析 `dumpsys package packages` 过滤输出为 `包名 -> AdbPackageTimestamps` 映射（User 0 优先）。
pub(super) fn parse_package_timestamps(raw: &str) -> HashMap<String, AdbPackageTimestamps> {
    let mut map = HashMap::new();
    let mut current_pkg = String::new();
    let mut current_user: Option<u32> = None;
    let mut first_install = String::new();
    let mut last_update = String::new();
    let mut user0_first_set = false;

    let flush = |map: &mut HashMap<String, AdbPackageTimestamps>,
                 pkg: &mut String,
                 first: &mut String,
                 last: &mut String| {
        if !pkg.is_empty() && (!first.is_empty() || !last.is_empty()) {
            map.insert(
                std::mem::take(pkg),
                AdbPackageTimestamps {
                    first_install_time: std::mem::take(first),
                    last_update_time: std::mem::take(last),
                },
            );
        } else {
            pkg.clear();
            first.clear();
            last.clear();
        }
    };

    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Package [") {
            flush(
                &mut map,
                &mut current_pkg,
                &mut first_install,
                &mut last_update,
            );
            current_user = None;
            user0_first_set = false;
            if let Some((pkg, _)) = rest.split_once(']')
                && is_valid_package_name(pkg)
            {
                current_pkg = pkg.to_string();
            }
            continue;
        }
        if current_pkg.is_empty() {
            continue;
        }
        if let Some(uid) = parse_user_section_id(trimmed) {
            current_user = Some(uid);
            continue;
        }
        if last_update.is_empty()
            && let Some(val) = trimmed.strip_prefix("lastUpdateTime=")
            && let Some(clean) = parse_clean_timestamp(val)
        {
            last_update = clean;
            continue;
        }
        if let Some(val) = trimmed.strip_prefix("firstInstallTime=")
            && let Some(clean) = parse_clean_timestamp(val)
        {
            if current_user == Some(0) {
                first_install = clean;
                user0_first_set = true;
            } else if !user0_first_set && first_install.is_empty() {
                first_install = clean;
            }
        }
    }

    flush(
        &mut map,
        &mut current_pkg,
        &mut first_install,
        &mut last_update,
    );
    map
}

/// 判断主机名或 IP 是否指向本机回环/未指定地址（需替换为宿主机局域网 IP 供手机访问）。
fn is_loopback_host(host: &str) -> bool {
    let bare = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host)
        .trim();
    if bare.eq_ignore_ascii_case("localhost") {
        return true;
    }
    if let Ok(ip) = bare.parse::<std::net::IpAddr>() {
        return ip.is_loopback() || ip.is_unspecified();
    }
    false
}

/// 从 URL 或 `host:port` 字符串提取 HTTP/HTTPS 代理主机与端口（自动剥离凭据与路径，拒绝 SOCKS/FTP）。
pub(crate) fn parse_host_port_value(raw: &str) -> Option<(String, u16)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_scheme = if let Some((scheme, rest)) = trimmed.split_once("://") {
        if scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https") {
            rest
        } else {
            return None;
        }
    } else {
        trimmed
    };
    let authority = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(without_scheme);
    // 剥离可选 `user:pass@`，避免代理凭据外泄到 UI 或设备配置
    let host_port = authority
        .rsplit_once('@')
        .map(|(_, hp)| hp)
        .unwrap_or(authority);
    let (host_raw, port_str) = host_port.rsplit_once(':')?;
    let port = port_str.parse::<u16>().ok()?;
    if port == 0 {
        return None;
    }
    let host = host_raw
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host_raw)
        .trim();
    let formatted = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    if !is_valid_http_proxy(&formatted) {
        return None;
    }
    Some((host.to_string(), port))
}

/// 解析 macOS `scutil --proxy` 输出中的 HTTP(S) 系统代理（优先 HTTP，次选 HTTPS，忽略纯 SOCKS）。
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
pub(super) fn parse_scutil_proxy(raw: &str) -> Option<(String, u16)> {
    let mut http_enable = false;
    let mut http_host = String::new();
    let mut http_port: Option<u16> = None;
    let mut https_enable = false;
    let mut https_host = String::new();
    let mut https_port: Option<u16> = None;

    for line in raw.lines() {
        let trimmed = line.trim();
        let Some((k, v)) = trimmed.split_once(':') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim();
        match key {
            "HTTPEnable" => http_enable = val == "1",
            "HTTPProxy" => http_host = val.to_string(),
            "HTTPPort" => http_port = val.parse::<u16>().ok().filter(|&p| p > 0),
            "HTTPSEnable" => https_enable = val == "1",
            "HTTPSProxy" => https_host = val.to_string(),
            "HTTPSPort" => https_port = val.parse::<u16>().ok().filter(|&p| p > 0),
            _ => {}
        }
    }

    if http_enable
        && let Some(port) = http_port
        && let Some(parsed) = parse_host_port_value(&format!(
            "{}:{port}",
            if http_host.contains(':') {
                format!("[{http_host}]")
            } else {
                http_host.clone()
            }
        ))
    {
        return Some(parsed);
    }
    if https_enable
        && let Some(port) = https_port
        && let Some(parsed) = parse_host_port_value(&format!(
            "{}:{port}",
            if https_host.contains(':') {
                format!("[{https_host}]")
            } else {
                https_host
            }
        ))
    {
        return Some(parsed);
    }
    None
}

/// 解析 Windows 注册表 `Internet Settings` 输出中的 HTTP(S) 系统代理。
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
pub(super) fn parse_windows_reg_proxy(raw: &str) -> Option<(String, u16)> {
    let mut enabled = false;
    let mut server = String::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        let cols: Vec<&str> = trimmed.split_whitespace().collect();
        if cols.len() >= 3 && cols[0].eq_ignore_ascii_case("ProxyEnable") {
            let val = cols[2].to_ascii_lowercase();
            enabled = val == "0x1" || val == "1";
        } else if cols.len() >= 3
            && cols[0].eq_ignore_ascii_case("ProxyServer")
            && let Some(idx) = trimmed.find("REG_SZ")
        {
            server = trimmed[idx + "REG_SZ".len()..].trim().to_string();
        }
    }

    if !enabled || server.is_empty() {
        return None;
    }
    if server.contains('=') {
        let mut https_candidate: Option<(String, u16)> = None;
        for entry in server.split(';') {
            let Some((proto, addr)) = entry.trim().split_once('=') else {
                continue;
            };
            let proto_lower = proto.trim().to_ascii_lowercase();
            if proto_lower == "http"
                && let Some(parsed) = parse_host_port_value(addr)
            {
                return Some(parsed);
            }
            if proto_lower == "https" && https_candidate.is_none() {
                https_candidate = parse_host_port_value(addr);
            }
        }
        return https_candidate;
    }
    parse_host_port_value(&server)
}

/// 解析环境变量中的 HTTP/HTTPS 代理地址（拒绝 `socks*://`）。
pub(super) fn parse_env_proxy_url(raw: &str) -> Option<(String, u16)> {
    parse_host_port_value(raw)
}

/// 将解析出的宿主机代理主机与端口归一化为 [`HostProxyInfo`]（回环地址自动替换为局域网 IP）。
pub(super) fn normalize_host_proxy_target(
    host: &str,
    port: u16,
    host_lan_ip: &str,
    source: &str,
) -> Option<HostProxyInfo> {
    if port == 0 {
        return None;
    }
    let clean_host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host)
        .trim();
    let formatted_host = if clean_host.contains(':') {
        format!("[{clean_host}]")
    } else {
        clean_host.to_string()
    };
    let raw_proxy = format!("{formatted_host}:{port}");
    if !is_valid_http_proxy(&raw_proxy) {
        return None;
    }
    if is_loopback_host(clean_host) {
        let clean_lan = host_lan_ip.trim();
        let device_proxy = if !clean_lan.is_empty() {
            let candidate = format!("{clean_lan}:{port}");
            if is_valid_http_proxy(&candidate) {
                candidate
            } else {
                String::new()
            }
        } else {
            String::new()
        };
        Some(HostProxyInfo {
            raw_proxy,
            device_proxy,
            rewritten_loopback: true,
            source: source.to_string(),
        })
    } else {
        Some(HostProxyInfo {
            raw_proxy: raw_proxy.clone(),
            device_proxy: raw_proxy,
            rewritten_loopback: false,
            source: source.to_string(),
        })
    }
}

/// 以无弹窗、可超时、丢弃 stderr 的方式执行宿主机代理探测命令。
async fn run_host_cmd_capture(program: &str, args: &[&str]) -> Option<String> {
    let mut cmd = tokio::process::Command::new(program);
    configure_background_command(&mut cmd);
    cmd.args(args)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let out = tokio::time::timeout(Duration::from_secs(3), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// 在 Linux GNOME 桌面环境下读取 `gsettings` 手动 HTTP/HTTPS 代理配置。
#[cfg(target_os = "linux")]
async fn detect_gnome_proxy() -> Option<(String, u16)> {
    let mode =
        run_host_cmd_capture("gsettings", &["get", "org.gnome.system.proxy", "mode"]).await?;
    if mode.trim().trim_matches('\'') != "manual" {
        return None;
    }
    for schema in [
        "org.gnome.system.proxy.http",
        "org.gnome.system.proxy.https",
    ] {
        let Some(host_out) = run_host_cmd_capture("gsettings", &["get", schema, "host"]).await
        else {
            continue;
        };
        let Some(port_out) = run_host_cmd_capture("gsettings", &["get", schema, "port"]).await
        else {
            continue;
        };
        let host = host_out.trim().trim_matches('\'');
        let port = port_out.trim().parse::<u16>().ok().filter(|&p| p > 0);
        if let Some(p) = port
            && !host.is_empty()
        {
            let formatted = if host.contains(':') {
                format!("[{host}]:{p}")
            } else {
                format!("{host}:{p}")
            };
            if let Some(parsed) = parse_host_port_value(&formatted) {
                return Some(parsed);
            }
        }
    }
    None
}

/// 跨平台探测宿主机当前开启的原始 HTTP(S) 系统代理 `(host, port)`（供代理上游 `system` 模式与设备同步复用）。
pub(crate) async fn detect_raw_host_proxy() -> Option<(String, u16)> {
    #[cfg(target_os = "macos")]
    if let Some(out) = run_host_cmd_capture("scutil", &["--proxy"]).await
        && let Some(pair) = parse_scutil_proxy(&out)
    {
        return Some(pair);
    }

    #[cfg(target_os = "windows")]
    if let Some(out) = run_host_cmd_capture(
        "reg",
        &[
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ],
    )
    .await
        && let Some(pair) = parse_windows_reg_proxy(&out)
    {
        return Some(pair);
    }

    #[cfg(target_os = "linux")]
    if let Some(pair) = detect_gnome_proxy().await {
        return Some(pair);
    }

    for var in ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"] {
        if let Ok(val) = std::env::var(var)
            && let Some(pair) = parse_env_proxy_url(&val)
        {
            return Some(pair);
        }
    }
    None
}

/// 跨平台探测宿主机当前开启的 HTTP(S) 系统代理（未命中时回退检查进程环境变量）。
async fn detect_host_proxy(host_lan_ip: &str) -> Option<HostProxyInfo> {
    #[cfg(target_os = "macos")]
    if let Some(out) = run_host_cmd_capture("scutil", &["--proxy"]).await
        && let Some((host, port)) = parse_scutil_proxy(&out)
        && let Some(info) = normalize_host_proxy_target(&host, port, host_lan_ip, "macos")
    {
        return Some(info);
    }

    #[cfg(target_os = "windows")]
    if let Some(out) = run_host_cmd_capture(
        "reg",
        &[
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ],
    )
    .await
        && let Some((host, port)) = parse_windows_reg_proxy(&out)
        && let Some(info) = normalize_host_proxy_target(&host, port, host_lan_ip, "windows")
    {
        return Some(info);
    }

    #[cfg(target_os = "linux")]
    if let Some((host, port)) = detect_gnome_proxy().await
        && let Some(info) = normalize_host_proxy_target(&host, port, host_lan_ip, "gnome")
    {
        return Some(info);
    }

    for var in ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"] {
        if let Ok(val) = std::env::var(var)
            && let Some((host, port)) = parse_env_proxy_url(&val)
            && let Some(info) = normalize_host_proxy_target(&host, port, host_lan_ip, "env")
        {
            return Some(info);
        }
    }
    None
}

/// 解析 `dumpsys package <pkg>` 输出为 [`AdbPackageInfo`]。
pub(super) fn parse_package_info(package_name: &str, dump: &str, app_name: &str) -> AdbPackageInfo {
    let mut version_name = String::new();
    let mut version_code = String::new();
    let mut target_sdk = String::new();
    let mut min_sdk = String::new();
    let mut is_system = false;
    let mut is_debuggable = false;
    let mut installer = String::new();
    let mut first_install_time = String::new();
    let mut last_update_time = String::new();
    let mut current_user: Option<u32> = None;
    let mut user0_first_set = false;

    for line in dump.lines() {
        let trimmed = line.trim();
        if let Some(uid) = parse_user_section_id(trimmed) {
            current_user = Some(uid);
            continue;
        }
        if version_name.is_empty()
            && let Some(v) = trimmed.strip_prefix("versionName=")
        {
            version_name = v.trim().to_string();
        }
        if version_code.is_empty()
            && let Some(rest) = trimmed.strip_prefix("versionCode=")
        {
            let mut parts = rest.split_whitespace();
            if let Some(vc) = parts.next() {
                version_code = vc.trim().to_string();
            }
            for tok in parts {
                if min_sdk.is_empty()
                    && let Some(v) = tok.strip_prefix("minSdk=")
                {
                    min_sdk = v.trim().to_string();
                } else if target_sdk.is_empty()
                    && let Some(v) = tok.strip_prefix("targetSdk=")
                {
                    target_sdk = v.trim().to_string();
                }
            }
        }
        if target_sdk.is_empty()
            && let Some(v) = trimmed.strip_prefix("targetSdk=")
        {
            target_sdk = v.trim().to_string();
        }
        if min_sdk.is_empty()
            && let Some(v) = trimmed.strip_prefix("minSdk=")
        {
            min_sdk = v.trim().to_string();
        }
        if installer.is_empty()
            && let Some(v) = trimmed.strip_prefix("installerPackageName=")
        {
            let clean = v.trim();
            if !clean.is_empty() && clean != "null" {
                installer = clean.to_string();
            }
        }
        if last_update_time.is_empty()
            && let Some(v) = trimmed.strip_prefix("lastUpdateTime=")
            && let Some(clean) = parse_clean_timestamp(v)
        {
            last_update_time = clean;
        }
        if let Some(v) = trimmed.strip_prefix("firstInstallTime=")
            && let Some(clean) = parse_clean_timestamp(v)
        {
            if current_user == Some(0) {
                first_install_time = clean;
                user0_first_set = true;
            } else if !user0_first_set && first_install_time.is_empty() {
                first_install_time = clean;
            }
        }
        if (trimmed.starts_with("flags=[") || trimmed.starts_with("pkgFlags=["))
            && let Some((_, rest)) = trimmed.split_once('[')
            && let Some((inner, _)) = rest.split_once(']')
        {
            for tok in inner.split_whitespace() {
                if tok == "SYSTEM" {
                    is_system = true;
                } else if tok == "DEBUGGABLE" {
                    is_debuggable = true;
                }
            }
        }
    }

    AdbPackageInfo {
        package_name: package_name.to_string(),
        version_name,
        version_code,
        target_sdk,
        min_sdk,
        app_name: app_name.to_string(),
        is_system,
        is_debuggable,
        installer,
        first_install_time,
        last_update_time,
    }
}

/// 将字节数格式化为易读的 TB / GB / MB / KB 文本（保留合适小数位，并处理临界舍入进位如 `1048575 KiB -> 1.0 GB`）。
fn format_storage_bytes(bytes: u64) -> String {
    const KIB: f64 = 1024.0;
    const MIB: f64 = KIB * 1024.0;
    const GIB: f64 = MIB * 1024.0;
    const TIB: f64 = GIB * 1024.0;
    let b = bytes as f64;
    if b >= TIB {
        format!("{:.1} TB", b / TIB)
    } else if b >= GIB {
        let g = (b / GIB * 10.0).round() / 10.0;
        if g >= 1024.0 {
            format!("{:.1} TB", b / TIB)
        } else {
            format!("{g:.1} GB")
        }
    } else if b >= MIB {
        let m = (b / MIB * 10.0).round() / 10.0;
        if m >= 1024.0 {
            format!("{:.1} GB", b / GIB)
        } else {
            format!("{m:.1} MB")
        }
    } else {
        let k = (b / KIB).round().max(0.0);
        if k >= 1024.0 {
            format!("{:.1} MB", b / MIB)
        } else {
            format!("{k:.0} KB")
        }
    }
}

/// 将 `df` 列值格式化为统一单位：纯数字按 `block_bytes` 换算，已带单位后缀（`K`/`M`/`G`/`T`、`Ki`/`Mi`/`Gi`/`Ti`、`B`）则规范化。
fn format_df_token(tok: &str, block_bytes: u64) -> String {
    let trimmed = tok.trim();
    if let Ok(blocks) = trimmed.parse::<u64>() {
        return format_storage_bytes(blocks.saturating_mul(block_bytes));
    }
    let split_idx = trimmed.find(|c: char| !(c.is_ascii_digit() || c == '.'));
    if let Some(idx) = split_idx
        && idx > 0
    {
        let num_part = &trimmed[..idx];
        let unit_part = trimmed[idx..].to_ascii_lowercase();
        if let Ok(val) = num_part.parse::<f64>()
            && val.is_finite()
            && val >= 0.0
        {
            let norm = match unit_part.as_str() {
                "t" | "ti" | "tb" | "tib" => Some("TB"),
                "g" | "gi" | "gb" | "gib" => Some("GB"),
                "m" | "mi" | "mb" | "mib" => Some("MB"),
                "k" | "ki" | "kb" | "kib" => Some("KB"),
                "b" => return format_storage_bytes(val.round() as u64),
                _ => None,
            };
            if let Some(u) = norm {
                return format!("{num_part} {u}");
            }
        }
    }
    trimmed.to_string()
}

/// 解析静态概览脚本输出为 [`AdbDeviceOverview`]。
pub(super) fn parse_device_overview(raw: &str) -> AdbDeviceOverview {
    let mut overview = AdbDeviceOverview {
        model: String::new(),
        manufacturer: String::new(),
        android_version: String::new(),
        api_level: String::new(),
        abi: String::new(),
        resolution: String::new(),
        density: String::new(),
        ip_address: String::new(),
        wifi_ssid: String::new(),
        battery_level: None,
        battery_temp_c: None,
        is_charging: false,
        storage_summary: String::new(),
        show_layout_bounds: false,
        show_touches: false,
        pointer_location: false,
        overdraw_mode: String::new(),
        stay_awake: false,
        animator_scale: "1".to_string(),
        http_proxy: String::new(),
        night_mode: String::new(),
        font_scale: "1".to_string(),
        host_lan_ip: String::new(),
        host_proxy: None,
    };

    let mut section = "";
    let mut df_block_bytes: u64 = 1024;
    let mut physical_size = String::new();
    let mut override_size = String::new();
    let mut physical_density = String::new();
    let mut override_density = String::new();
    let mut ip_buf = String::new();
    let mut wifi_buf = String::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match trimmed {
            "__WMSIZE__" => {
                section = "wmsize";
                continue;
            }
            "__WMDENS__" => {
                section = "wmdens";
                continue;
            }
            "__BATT__" => {
                section = "batt";
                continue;
            }
            "__DF__" => {
                section = "df";
                continue;
            }
            "__IP__" => {
                section = "ip";
                continue;
            }
            "__WIFI__" => {
                section = "wifi";
                continue;
            }
            _ => {}
        }

        if section.is_empty() {
            if let Some(v) = trimmed.strip_prefix("__MODEL__=") {
                overview.model = v.trim().to_string();
            } else if let Some(v) = trimmed.strip_prefix("__MFR__=") {
                overview.manufacturer = v.trim().to_string();
            } else if let Some(v) = trimmed.strip_prefix("__REL__=") {
                overview.android_version = v.trim().to_string();
            } else if let Some(v) = trimmed.strip_prefix("__SDK__=") {
                overview.api_level = v.trim().to_string();
            } else if let Some(v) = trimmed.strip_prefix("__ABI__=") {
                overview.abi = v.trim().to_string();
            } else if let Some(v) = trimmed.strip_prefix("__LAYOUT__=") {
                let lv = v.trim();
                overview.show_layout_bounds = lv.eq_ignore_ascii_case("true") || lv == "1";
            } else if let Some(v) = trimmed.strip_prefix("__OVERDRAW__=") {
                let ov = v.trim();
                overview.overdraw_mode = if ov == "null" || ov == "false" {
                    String::new()
                } else {
                    ov.to_string()
                };
            } else if let Some(v) = trimmed.strip_prefix("__TOUCHES__=") {
                overview.show_touches = v.trim() == "1";
            } else if let Some(v) = trimmed.strip_prefix("__POINTER__=") {
                overview.pointer_location = v.trim() == "1";
            } else if let Some(v) = trimmed.strip_prefix("__STAY__=") {
                overview.stay_awake = v.trim().parse::<u32>().is_ok_and(|n| n > 0);
            } else if let Some(v) = trimmed.strip_prefix("__ANIM__=") {
                let av = v.trim();
                overview.animator_scale = if av.is_empty() || av == "null" {
                    "1".to_string()
                } else {
                    av.to_string()
                };
            } else if let Some(v) = trimmed.strip_prefix("__PROXY__=") {
                let pv = v.trim();
                overview.http_proxy = if pv == "null" || pv == ":0" {
                    String::new()
                } else {
                    pv.to_string()
                };
            } else if let Some(v) = trimmed.strip_prefix("__FONTSCALE__=") {
                let fv = v.trim();
                overview.font_scale = if fv.is_empty() || fv == "null" {
                    "1".to_string()
                } else {
                    fv.to_string()
                };
            } else if let Some(v) = trimmed.strip_prefix("__NIGHT__=") {
                overview.night_mode = parse_night_mode(v);
            }
            continue;
        }

        match section {
            "wmsize" => {
                if let Some(v) = trimmed.strip_prefix("Override size:") {
                    override_size = v.trim().to_string();
                } else if let Some(v) = trimmed.strip_prefix("Physical size:") {
                    physical_size = v.trim().to_string();
                }
            }
            "wmdens" => {
                if let Some(v) = trimmed.strip_prefix("Override density:") {
                    override_density = v.trim().to_string();
                } else if let Some(v) = trimmed.strip_prefix("Physical density:") {
                    physical_density = v.trim().to_string();
                }
            }
            "batt" => {
                if let Some(v) = trimmed.strip_prefix("level:") {
                    overview.battery_level = v.trim().parse::<u32>().ok();
                } else if let Some(v) = trimmed.strip_prefix("temperature:") {
                    if let Ok(raw_t) = v.trim().parse::<f32>() {
                        overview.battery_temp_c = Some(raw_t / 10.0);
                    }
                } else if (trimmed.starts_with("AC powered:")
                    || trimmed.starts_with("USB powered:")
                    || trimmed.starts_with("Wireless powered:"))
                    && trimmed.ends_with("true")
                {
                    overview.is_charging = true;
                }
            }
            "df" => {
                if trimmed.starts_with("Filesystem") {
                    df_block_bytes = if trimmed.contains("512-blocks") {
                        512
                    } else {
                        1024
                    };
                } else {
                    let cols: Vec<&str> = trimmed.split_whitespace().collect();
                    // 按 `%` 列相对定位，兼容长设备路径导致的折行或不同列数输出
                    if let Some(pct_idx) = cols.iter().position(|c| {
                        c.ends_with('%')
                            && c.len() > 1
                            && c[..c.len() - 1].bytes().all(|b| b.is_ascii_digit())
                    }) && pct_idx >= 3
                    {
                        let used = format_df_token(cols[pct_idx - 2], df_block_bytes);
                        let total = format_df_token(cols[pct_idx - 3], df_block_bytes);
                        let avail = format_df_token(cols[pct_idx - 1], df_block_bytes);
                        overview.storage_summary = format!("{used} / {total} ({avail} free)");
                    }
                }
            }
            "ip" => {
                ip_buf.push_str(trimmed);
                ip_buf.push('\n');
            }
            "wifi" => {
                wifi_buf.push_str(trimmed);
                wifi_buf.push('\n');
            }
            _ => {}
        }
    }

    overview.resolution = if !override_size.is_empty() {
        override_size
    } else {
        physical_size
    };
    overview.density = if !override_density.is_empty() {
        override_density
    } else {
        physical_density
    };
    overview.ip_address = parse_wlan_ip(&ip_buf).unwrap_or_default();
    overview.wifi_ssid = parse_wifi_ssid(&ip_buf)
        .or_else(|| parse_wifi_ssid(&wifi_buf))
        .unwrap_or_default();
    overview
}

/// 从 `dumpsys activity activities` 或 `dumpsys window displays` 输出中提取当前顶层 Activity。
///
/// 全量扫描并按关键字优先级选择最佳匹配，避免前导 `mResumedActivity: null` / `mCurrentFocus=null`
/// 提前中止解析。
pub(super) fn parse_top_activity(raw: &str) -> Option<AdbTopActivity> {
    const KEYS: [(&str, usize); 5] = [
        ("topResumedActivity=", 0),
        ("mCurrentFocus=", 1),
        ("mResumedActivity:", 2),
        ("ResumedActivity:", 3),
        ("mFocusedApp=", 4),
    ];
    let mut best: Option<(usize, AdbTopActivity)> = None;
    for line in raw.lines() {
        let trimmed = line.trim();
        let Some((_, prio)) = KEYS.iter().find(|(k, _)| trimmed.contains(k)) else {
            continue;
        };
        if let Some((best_prio, _)) = best
            && *prio >= best_prio
        {
            continue;
        }
        // 仅接受合法 `pkg/activity` 组件名，忽略窗体标题中偶发的 `1/2` 等非包名片段
        let Some((pkg_clean, act_raw)) = trimmed.split_whitespace().find_map(|tok| {
            let cleaned = tok.trim_end_matches('}').trim_start_matches('{');
            if cleaned.contains("http://") || cleaned.contains("https://") {
                return None;
            }
            let (pkg, act) = cleaned.split_once('/')?;
            let pkg_clean = pkg.trim();
            let act_clean = act.trim();
            if is_valid_package_name(pkg_clean)
                && (pkg_clean.contains('.') || pkg_clean == "android")
                && !act_clean.is_empty()
            {
                Some((pkg_clean, act_clean))
            } else {
                None
            }
        }) else {
            continue;
        };
        let activity_name = if let Some(rel) = act_raw.strip_prefix('.') {
            format!("{pkg_clean}.{rel}")
        } else {
            act_raw.to_string()
        };
        best = Some((
            *prio,
            AdbTopActivity {
                package_name: pkg_clean.to_string(),
                activity_name,
                raw_line: trimmed.to_string(),
            },
        ));
        if *prio == 0 {
            break;
        }
    }
    best.map(|(_, act)| act)
}

/// 列出设备已安装包名（`include_system` 为 `false` 时仅返回第三方应用 `-3`），并缓存 APK 路径。
#[tauri::command]
pub async fn adb_list_packages(
    state: tauri::State<'_, AppState>,
    serial: String,
    include_system: bool,
) -> Result<Vec<String>, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let args: Vec<&str> = if include_system {
        vec!["-s", &serial, "shell", "pm", "list", "packages", "-f"]
    } else {
        vec!["-s", &serial, "shell", "pm", "list", "packages", "-3", "-f"]
    };
    let out = run_adb_capture_timeout(&adb, &args, Duration::from_secs(15)).await?;
    let pairs = parse_pm_list_packages_with_paths(&out);
    {
        let mut cache = state.adb.pkg_apk_cache.lock().await;
        if cache.len() > 4096 {
            cache.clear();
        }
        for (pkg, apk) in &pairs {
            if !apk.is_empty() {
                cache.insert((serial.clone(), pkg.clone()), apk.clone());
            }
        }
    }
    Ok(pairs.into_iter().map(|(pkg, _)| pkg).collect())
}

/// APK 内部条目的提取参数（避免多参数函数触发 clippy 告警并保持语义清晰）。
struct ApkEntryRequest<'a> {
    remote_cmd: &'a str,
    timeout: Duration,
    max_bytes: usize,
    use_shell_t: bool,
    expected_magic: [u8; 2],
}

/// APK 内部条目的拉取与解析结果：严格区分“确认无此标签（可负缓存）”与“瞬态 ADB/传输故障（严禁写负缓存）”。
enum ApkEntryFetch<T> {
    Found(T),
    DefinitiveNone,
    TransientError,
}

/// 单个应用显示名称的提取结果，供上层决定是否写入正/负缓存。
enum LabelFetchResult {
    Found(String),
    DefinitiveNone,
    TransientError,
}

/// 执行二进制提取命令：依据 `use_shell_t` 优先走 `shell -T`（保留独立 stderr 与真实退出码），
/// 失败或未命中预期二进制魔数时回退 `adb exec-out`；若已完整返回合法魔数但解析器返回 `None`（如系统框架引用或无 label），
/// 直接短路返回 `DefinitiveNone` 避免重复拉取高达 64 MB 的 `resources.arsc`。
async fn extract_apk_entry_parsed<T, F>(
    adb: &std::path::Path,
    serial: &str,
    req: ApkEntryRequest<'_>,
    parse: F,
) -> ApkEntryFetch<T>
where
    T: Send + 'static,
    F: Fn(&[u8]) -> Option<T> + Send + Sync + 'static,
{
    let parse = std::sync::Arc::new(parse);
    let expected_magic = req.expected_magic;
    let modes: &[&[&str]] = if req.use_shell_t {
        &[&["shell", "-T"], &["exec-out"]]
    } else {
        &[&["exec-out"]]
    };
    for mode in modes {
        let mut args = Vec::with_capacity(mode.len() + 3);
        args.push("-s");
        args.push(serial);
        args.extend_from_slice(mode);
        args.push(req.remote_cmd);
        match run_adb_raw_timeout(adb, &args, req.timeout, req.max_bytes).await {
            Ok((status, bytes, _, truncated)) => {
                if status.success() && !truncated && !bytes.is_empty() {
                    // 将最大可达 64 MiB 的 AXML/ARSC 二进制解析移至阻塞线程池，避免占满 Tokio async worker
                    let parse_fn = std::sync::Arc::clone(&parse);
                    let Ok((parsed_opt, magic_ok)) = tokio::task::spawn_blocking(move || {
                        let ok = bytes.starts_with(&expected_magic);
                        (parse_fn(&bytes), ok)
                    })
                    .await
                    else {
                        return ApkEntryFetch::TransientError;
                    };
                    if let Some(parsed) = parsed_opt {
                        return ApkEntryFetch::Found(parsed);
                    }
                    // 字节流完整且头部魔数合法，说明传输未被 `\n`->`\r\n` 破坏，无需再走 exec-out 重拉
                    if magic_ok {
                        return ApkEntryFetch::DefinitiveNone;
                    }
                }
            }
            Err(err) => {
                let lower = err.to_ascii_lowercase();
                if lower.contains("timed out")
                    || lower.contains("offline")
                    || lower.contains("not found")
                {
                    return ApkEntryFetch::TransientError;
                }
            }
        }
    }
    ApkEntryFetch::TransientError
}

/// 判断资源 ID 是否归属 Android 系统框架包（`0x01xxxxxx`）：此类资源不在应用自身 `resources.arsc` 中，应直接短路跳过解压。
fn is_framework_android_res_id(res_id: u32) -> bool {
    (res_id >> 24) == 0x01
}

/// 从设备 APK 读取并解析单个应用的显示名称（先读 AXML，若为资源引用再读 `resources.arsc`）。
async fn extract_single_app_label(
    adb: &std::path::Path,
    serial: &str,
    apk_path: &str,
    prefer_zh: bool,
    use_shell_t: bool,
) -> LabelFetchResult {
    let quoted_apk = shell_single_quote(apk_path);
    let manifest_cmd = format!("unzip -p {quoted_apk} AndroidManifest.xml");
    let axml_label = match extract_apk_entry_parsed(
        adb,
        serial,
        ApkEntryRequest {
            remote_cmd: &manifest_cmd,
            timeout: Duration::from_secs(6),
            max_bytes: 4 * 1024 * 1024,
            use_shell_t,
            expected_magic: [0x03, 0x00],
        },
        parse_axml_app_label,
    )
    .await
    {
        ApkEntryFetch::Found(v) => v,
        ApkEntryFetch::DefinitiveNone => return LabelFetchResult::DefinitiveNone,
        ApkEntryFetch::TransientError => return LabelFetchResult::TransientError,
    };
    match axml_label {
        AxmlLabel::Literal(text) => LabelFetchResult::Found(text),
        AxmlLabel::ResId(res_id) => {
            if is_framework_android_res_id(res_id) {
                return LabelFetchResult::DefinitiveNone;
            }
            let arsc_cmd = format!("unzip -p {quoted_apk} resources.arsc");
            match extract_apk_entry_parsed(
                adb,
                serial,
                ApkEntryRequest {
                    remote_cmd: &arsc_cmd,
                    timeout: Duration::from_secs(12),
                    max_bytes: 64 * 1024 * 1024,
                    use_shell_t,
                    expected_magic: [0x02, 0x00],
                },
                move |bytes| resolve_arsc_string(bytes, res_id, prefer_zh),
            )
            .await
            {
                ApkEntryFetch::Found(text) => LabelFetchResult::Found(text),
                ApkEntryFetch::DefinitiveNone => LabelFetchResult::DefinitiveNone,
                ApkEntryFetch::TransientError => LabelFetchResult::TransientError,
            }
        }
    }
}

/// 批量解析指定应用的显示名称（优先命中内存缓存，单批最多 32 个、并发度 4）。
#[tauri::command]
pub async fn adb_get_app_labels(
    state: tauri::State<'_, AppState>,
    serial: String,
    packages: Vec<String>,
    prefer_zh: bool,
) -> Result<HashMap<String, String>, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let mut result: HashMap<String, String> = HashMap::new();
    let mut pending: Vec<(String, Option<String>)> = Vec::new();
    let mut candidates: Vec<(String, Option<String>)> = Vec::new();
    {
        // 先读取并释放 pkg_apk_cache 叶子锁，再按需获取 app_label_cache 锁
        let apk_cache = state.adb.pkg_apk_cache.lock().await;
        for raw_pkg in packages {
            if candidates.len() >= 32 {
                break;
            }
            let pkg = raw_pkg.trim();
            if !is_valid_package_name(pkg) {
                continue;
            }
            if !candidates.iter().any(|(p, _)| p == pkg) {
                let cached_apk = apk_cache.get(&(serial.clone(), pkg.to_string())).cloned();
                candidates.push((pkg.to_string(), cached_apk));
            }
        }
    }
    {
        let label_cache = state.adb.app_label_cache.lock().await;
        for (pkg, cached_apk) in candidates {
            if let Some(ref apk) = cached_apk
                && let Some(cached_entry) =
                    label_cache.get(&(serial.clone(), apk.clone(), prefer_zh))
            {
                // 命中正缓存直接返回，命中负缓存（None）直接跳过不再重复解压 APK
                if let Some(label) = cached_entry {
                    result.insert(pkg, label.clone());
                }
                continue;
            }
            pending.push((pkg, cached_apk));
        }
    }

    if pending.is_empty() {
        return Ok(result);
    }

    let use_shell_t = super::is_shell_t_binary_safe_cached(&state, &adb, &serial).await;
    let sem = Arc::new(tokio::sync::Semaphore::new(4));
    let mut join_set = tokio::task::JoinSet::new();
    for (pkg, cached_apk) in pending {
        let adb_c = adb.clone();
        let serial_c = serial.clone();
        let sem_c = sem.clone();
        join_set.spawn(async move {
            let Ok(_permit) = sem_c.acquire_owned().await else {
                return (pkg, None, LabelFetchResult::TransientError);
            };
            let apk = match cached_apk {
                Some(a) => a,
                None => {
                    let out = run_adb_capture_timeout(
                        &adb_c,
                        &["-s", &serial_c, "shell", "pm", "path", &pkg],
                        Duration::from_secs(6),
                    )
                    .await
                    .unwrap_or_default();
                    let Some(a) = pick_base_apk_path(&out) else {
                        return (pkg, None, LabelFetchResult::TransientError);
                    };
                    a
                }
            };
            let label =
                extract_single_app_label(&adb_c, &serial_c, &apk, prefer_zh, use_shell_t).await;
            (pkg, Some(apk), label)
        });
    }

    let mut fresh_apks: Vec<(String, String)> = Vec::new();
    let mut fresh_labels: Vec<(String, Option<String>)> = Vec::new();
    while let Some(Ok((pkg, apk_opt, label_res))) = join_set.join_next().await {
        if let Some(apk) = apk_opt {
            fresh_apks.push((pkg.clone(), apk.clone()));
            match label_res {
                LabelFetchResult::Found(label) => {
                    result.insert(pkg, label.clone());
                    fresh_labels.push((apk, Some(label)));
                }
                LabelFetchResult::DefinitiveNone => {
                    // 仅对确认无 label 或系统框架资源的包写入负缓存；瞬态 ADB/传输失败不写负缓存，便于后续重试恢复
                    fresh_labels.push((apk, None));
                }
                LabelFetchResult::TransientError => {}
            }
        }
    }

    if !fresh_apks.is_empty() {
        let mut apk_cache = state.adb.pkg_apk_cache.lock().await;
        if apk_cache.len() > 4096 {
            apk_cache.clear();
        }
        for (pkg, apk) in fresh_apks {
            apk_cache.insert((serial.clone(), pkg), apk);
        }
    }
    if !fresh_labels.is_empty() {
        let mut label_cache = state.adb.app_label_cache.lock().await;
        if label_cache.len() > 2048 {
            label_cache.clear();
        }
        for (apk, label) in fresh_labels {
            label_cache.insert((serial.clone(), apk, prefer_zh), label);
        }
    }

    Ok(result)
}

/// 快速查询指定应用的版本信息、目标 SDK 与系统应用标记（设备端 grep 过滤，单次往返毫秒级返回）。
#[tauri::command]
pub async fn adb_get_package_info(
    state: tauri::State<'_, AppState>,
    serial: String,
    package_name: String,
    prefer_zh: Option<bool>,
) -> Result<AdbPackageInfo, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    if !is_valid_package_name(&package_name) {
        return Err(format!("Invalid package name: {package_name}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let cmd = format!(
        "dumpsys package {} | grep -E 'versionName=|versionCode=|minSdk=|targetSdk=|installerPackageName=|firstInstallTime=|lastUpdateTime=|User [0-9]+:|flags=\\[|pkgFlags=\\[' || true",
        shell_single_quote(&package_name)
    );
    let dump = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", &cmd],
        Duration::from_secs(10),
    )
    .await?;
    let cached_apk = state
        .adb
        .pkg_apk_cache
        .lock()
        .await
        .get(&(serial.clone(), package_name.clone()))
        .cloned();
    let cached_app_name = if let Some(apk) = cached_apk {
        let label_cache = state.adb.app_label_cache.lock().await;
        let key_zh = prefer_zh.unwrap_or(true);
        label_cache
            .get(&(serial.clone(), apk, key_zh))
            .and_then(|opt| opt.as_deref())
            .unwrap_or("")
            .to_string()
    } else {
        String::new()
    };
    Ok(parse_package_info(&package_name, &dump, &cached_app_name))
}

/// 批量提取设备已安装应用的首次安装时间与最近更新时间（单次 `dumpsys package packages` 设备端过滤）。
#[tauri::command]
pub async fn adb_get_package_timestamps(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<HashMap<String, AdbPackageTimestamps>, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    const TIMESTAMPS_SCRIPT: &str = "dumpsys package packages 2>/dev/null | grep -E '^  Package \\[|firstInstallTime=|lastUpdateTime=|User [0-9]+:' || true";
    let out = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", TIMESTAMPS_SCRIPT],
        Duration::from_secs(15),
    )
    .await?;
    Ok(parse_package_timestamps(&out))
}

/// 探测宿主机当前活跃局域网 IP 与系统 HTTP 代理配置（供前端一键同步或手动重新检测）。
#[tauri::command]
pub async fn adb_detect_host_proxy(device_ip: Option<String>) -> Result<HostProxySnapshot, String> {
    let host_lan_ip = detect_host_lan_ip(device_ip.as_deref().unwrap_or("")).unwrap_or_default();
    let host_proxy = detect_host_proxy(&host_lan_ip).await;
    Ok(HostProxySnapshot {
        host_lan_ip,
        host_proxy,
    })
}

/// 安装本地 APK 到指定设备，支持 `-r` 覆盖、`-d` 降级、`-t` testOnly 与 `-g` 自动授权。
#[tauri::command]
pub async fn adb_install_apk(
    state: tauri::State<'_, AppState>,
    serial: String,
    apk_path: String,
    replace: bool,
    allow_downgrade: bool,
    grant_permissions: bool,
    allow_test_only: Option<bool>,
) -> Result<String, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let trimmed = apk_path.trim().to_string();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err("Invalid APK path".to_string());
    }
    let is_apk = std::path::Path::new(&trimmed)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("apk"));
    if !is_apk {
        return Err("Selected file must have .apk extension".to_string());
    }
    let path_check = trimmed.clone();
    let is_file = tokio::task::spawn_blocking(move || {
        std::fs::metadata(&path_check)
            .map(|m| m.is_file())
            .unwrap_or(false)
    })
    .await
    .map_err(|e| format!("Failed to stat APK: {e}"))?;
    if !is_file {
        return Err("APK file does not exist".to_string());
    }

    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let mut args: Vec<&str> = vec!["-s", &serial, "install"];
    if replace {
        args.push("-r");
    }
    if allow_downgrade {
        args.push("-d");
    }
    if grant_permissions {
        args.push("-g");
    }
    if allow_test_only.unwrap_or(false) {
        args.push("-t");
    }
    args.push(&trimmed);

    let out = super::adb_transfer_local_file_with_ascii_fallback(
        &adb,
        &args,
        args.len() - 1,
        std::path::Path::new(&trimmed),
        Duration::from_secs(120),
        "logcat_studio_inst",
        ".apk",
    )
    .await?;
    if out.contains("Failure") {
        return Err(out.trim().to_string());
    }
    // 清理当前设备缓存，兼容 Android <= 10 覆盖安装复用旧 APK 路径导致应用名陈旧
    {
        let mut apk_cache = state.adb.pkg_apk_cache.lock().await;
        apk_cache.retain(|(s, _), _| s != &serial);
    }
    {
        let mut label_cache = state.adb.app_label_cache.lock().await;
        label_cache.retain(|(s, _, _), _| s != &serial);
    }
    Ok(out.trim().to_string())
}

/// 卸载指定设备上的应用（可选 `-k` 保留数据与缓存）。
#[tauri::command]
pub async fn adb_uninstall_package(
    state: tauri::State<'_, AppState>,
    serial: String,
    package_name: String,
    keep_data: bool,
) -> Result<String, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    if !is_valid_package_name(&package_name) {
        return Err(format!("Invalid package name: {package_name}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let mut args: Vec<&str> = vec!["-s", &serial, "uninstall"];
    if keep_data {
        args.push("-k");
    }
    args.push(&package_name);
    let out = run_adb_capture_timeout(&adb, &args, Duration::from_secs(30)).await?;
    if out.contains("Failure") {
        return Err(out.trim().to_string());
    }
    let old_apk = state
        .adb
        .pkg_apk_cache
        .lock()
        .await
        .remove(&(serial.clone(), package_name.clone()));
    if let Some(old_apk) = old_apk {
        let mut label_cache = state.adb.app_label_cache.lock().await;
        label_cache.retain(|(s, apk, _), _| !(s == &serial && apk == &old_apk));
    }
    Ok(out.trim().to_string())
}

/// 从设备提取指定应用的 Base APK 到本地 `.apk` 文件（Windows 非 ASCII 路径自动走临时目录兜底）。
#[tauri::command]
pub async fn adb_pull_apk(
    state: tauri::State<'_, AppState>,
    serial: String,
    package_name: String,
    save_path: String,
) -> Result<String, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    if !is_valid_package_name(&package_name) {
        return Err(format!("Invalid package name: {package_name}"));
    }
    let target = save_path.trim().to_string();
    if target.is_empty() || target.starts_with('-') {
        return Err("Invalid APK save path".to_string());
    }
    let has_apk_ext = std::path::Path::new(&target)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("apk"));
    if !has_apk_ext {
        return Err("Save path must end with .apk".to_string());
    }

    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let pm_path = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", "pm", "path", &package_name],
        Duration::from_secs(10),
    )
    .await?;
    let remote_apk = pick_base_apk_path(&pm_path)
        .ok_or_else(|| format!("APK path not found for {package_name}"))?;

    super::adb_pull_file_with_ascii_fallback(
        &adb,
        &serial,
        &remote_apk,
        &target,
        Duration::from_secs(120),
        "logcat_studio_apk",
        ".apk",
    )
    .await?;
    Ok(target)
}

/// 打开指定应用的系统「应用信息」详情页。
#[tauri::command]
pub async fn adb_open_app_settings(
    state: tauri::State<'_, AppState>,
    serial: String,
    package_name: String,
) -> Result<(), String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    if !is_valid_package_name(&package_name) {
        return Err(format!("Invalid package name: {package_name}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let uri = format!("package:{package_name}");
    let out = run_adb_capture_timeout(
        &adb,
        &[
            "-s",
            &serial,
            "shell",
            "am",
            "start",
            "-a",
            "android.settings.APPLICATION_DETAILS_SETTINGS",
            "-d",
            &uri,
        ],
        Duration::from_secs(10),
    )
    .await?;
    check_am_start_output(&out)?;
    Ok(())
}

/// 读取设备运行概览与常用开发者开关状态。
#[tauri::command]
pub async fn adb_get_device_overview(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<AdbDeviceOverview, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let out = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", DEVICE_OVERVIEW_SCRIPT],
        Duration::from_secs(12),
    )
    .await?;
    let mut overview = parse_device_overview(&out);
    overview.host_lan_ip = detect_host_lan_ip(&overview.ip_address).unwrap_or_default();
    overview.host_proxy = detect_host_proxy(&overview.host_lan_ip).await;
    Ok(overview)
}

/// 设置设备上的高频开发者开关或全局 HTTP 代理（仅接受白名单键与值）。
#[tauri::command]
pub async fn adb_set_dev_toggle(
    state: tauri::State<'_, AppState>,
    serial: String,
    toggle: String,
    value: String,
) -> Result<(), String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    match toggle.as_str() {
        "layout_bounds" => {
            let v = if value == "true" || value == "1" {
                "true"
            } else {
                "false"
            };
            // 单次 shell 合并写入属性与 ActivityManager 刷新，减少往返耗时
            let cmd = format!(
                "setprop debug.layout {v} && (service call activity 1599295570 >/dev/null 2>&1 || true)"
            );
            run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "shell", &cmd],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "show_touches" => {
            let v = if value == "true" || value == "1" {
                "1"
            } else {
                "0"
            };
            run_adb_capture_timeout(
                &adb,
                &[
                    "-s",
                    &serial,
                    "shell",
                    "settings",
                    "put",
                    "system",
                    "show_touches",
                    v,
                ],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "pointer_location" => {
            let v = if value == "true" || value == "1" {
                "1"
            } else {
                "0"
            };
            run_adb_capture_timeout(
                &adb,
                &[
                    "-s",
                    &serial,
                    "shell",
                    "settings",
                    "put",
                    "system",
                    "pointer_location",
                    v,
                ],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "overdraw" => {
            let v = match value.as_str() {
                "show" | "show_deuteranomaly" => value.as_str(),
                "" | "false" | "off" => "false",
                _ => return Err(format!("Unsupported overdraw mode: {value}")),
            };
            let cmd = format!(
                "setprop debug.hwui.overdraw {v} && (service call activity 1599295570 >/dev/null 2>&1 || true)"
            );
            run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "shell", &cmd],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "stay_awake" => {
            // 7 = AC(1) | USB(2) | Wireless(4)
            let v = if value == "true" || value == "1" {
                "7"
            } else {
                "0"
            };
            run_adb_capture_timeout(
                &adb,
                &[
                    "-s",
                    &serial,
                    "shell",
                    "settings",
                    "put",
                    "global",
                    "stay_on_while_plugged_in",
                    v,
                ],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "animator_scale" => {
            let v = match value.as_str() {
                "0" | "0.5" | "1" | "1.5" | "2" => value.as_str(),
                _ => return Err(format!("Unsupported animation scale: {value}")),
            };
            let cmd = format!(
                "settings put global window_animation_scale {v} && settings put global transition_animation_scale {v} && settings put global animator_duration_scale {v}"
            );
            run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "shell", &cmd],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "http_proxy" => {
            if !is_valid_http_proxy(&value) {
                return Err(
                    "Invalid proxy format (expected host:port or empty to clear)".to_string(),
                );
            }
            let trimmed = value.trim();
            if trimmed.is_empty() || trimmed == ":0" {
                // 单次 shell 先写 :0 触发旧版 Android 的 PROXY_CHANGE_ACTION 广播，再清理残留全局代理键
                let cmd = "settings put global http_proxy :0 && (settings delete global http_proxy; settings delete global global_http_proxy_host; settings delete global global_http_proxy_port; settings delete global global_http_proxy_exclusion_list; settings delete global global_proxy_pac_url; true) >/dev/null 2>&1";
                run_adb_capture_timeout(
                    &adb,
                    &["-s", &serial, "shell", cmd],
                    Duration::from_secs(10),
                )
                .await?;
                Ok(())
            } else {
                let quoted_proxy = shell_single_quote(trimmed);
                let put_cmd = format!("settings put global http_proxy {quoted_proxy}");
                run_adb_capture_timeout(
                    &adb,
                    &["-s", &serial, "shell", &put_cmd],
                    Duration::from_secs(10),
                )
                .await?;
                Ok(())
            }
        }
        "night_mode" => {
            let v = match value.as_str() {
                "yes" | "no" | "auto" => value.as_str(),
                _ => return Err(format!("Unsupported night mode: {value}")),
            };
            run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "shell", "cmd", "uimode", "night", v],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        "font_scale" => {
            let v = match value.as_str() {
                "0.85" | "1" | "1.0" | "1.15" | "1.3" => value.as_str(),
                _ => return Err(format!("Unsupported font scale: {value}")),
            };
            run_adb_capture_timeout(
                &adb,
                &[
                    "-s",
                    &serial,
                    "shell",
                    "settings",
                    "put",
                    "system",
                    "font_scale",
                    v,
                ],
                Duration::from_secs(10),
            )
            .await?;
            Ok(())
        }
        _ => Err(format!("Unsupported toggle: {toggle}")),
    }
}

/// 检查设备当前顶层前台 Activity（优先读取 `dumpsys activity activities`，失败时回退 `dumpsys window displays`）。
#[tauri::command]
pub async fn adb_get_top_activity(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<AdbTopActivity, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let activities_res = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", "dumpsys", "activity", "activities"],
        Duration::from_secs(10),
    )
    .await;
    match activities_res {
        Ok(out) => {
            if let Some(top) = parse_top_activity(&out) {
                return Ok(top);
            }
        }
        Err(err) => {
            let lower = err.to_ascii_lowercase();
            if lower.contains("offline")
                || lower.contains("unauthorized")
                || lower.contains("not found")
                || lower.contains("no devices")
                || lower.contains("timed out")
            {
                return Err(err);
            }
        }
    }
    let window_out = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", "dumpsys", "window", "displays"],
        Duration::from_secs(10),
    )
    .await?;
    parse_top_activity(&window_out).ok_or_else(|| "No resumed activity found".to_string())
}

/// 执行白名单快捷 ADB 调试动作（DeepLink 跳转、文本输入、开发者选项、启动应用）。
#[tauri::command]
pub async fn adb_quick_action(
    state: tauri::State<'_, AppState>,
    serial: String,
    kind: String,
    value: Option<String>,
) -> Result<String, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    match kind.as_str() {
        "deeplink" => {
            let uri = value.unwrap_or_default();
            if !is_valid_deeplink_uri(&uri) {
                return Err("Invalid DeepLink URI (expected scheme://...)".to_string());
            }
            let quoted = shell_single_quote(uri.trim());
            let cmd = format!("am start -a android.intent.action.VIEW -d {quoted}");
            let out = run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "shell", &cmd],
                Duration::from_secs(12),
            )
            .await?;
            check_am_start_output(&out)?;
            Ok(out.trim().to_string())
        }
        "input_text" | "input_text_enter" => {
            let text = value.unwrap_or_default();
            let press_enter = kind == "input_text_enter";
            let mode = if can_use_direct_adb_input(&text) {
                let encoded = encode_adb_input_text(&text)?;
                let cmd = format!("input text {encoded}");
                run_adb_capture_timeout(
                    &adb,
                    &["-s", &serial, "shell", &cmd],
                    Duration::from_secs(10),
                )
                .await?;
                "ascii"
            } else {
                validate_push_input_text(&text)?;
                super::push_text_to_device_clipboard(&state, &adb, &serial, &text).await?;
                run_adb_capture_timeout(
                    &adb,
                    &["-s", &serial, "shell", "input", "keyevent", "279"],
                    Duration::from_secs(10),
                )
                .await?;
                "clipboard"
            };
            if press_enter {
                run_adb_capture_timeout(
                    &adb,
                    &["-s", &serial, "shell", "input", "keyevent", "66"],
                    Duration::from_secs(10),
                )
                .await?;
            }
            Ok(mode.to_string())
        }
        "open_dev_settings" => {
            let out = run_adb_capture_timeout(
                &adb,
                &[
                    "-s",
                    &serial,
                    "shell",
                    "am",
                    "start",
                    "-a",
                    "android.settings.APPLICATION_DEVELOPMENT_SETTINGS",
                ],
                Duration::from_secs(10),
            )
            .await?;
            check_am_start_output(&out)?;
            Ok("OK".to_string())
        }
        "launch_app" => {
            let pkg = value.unwrap_or_default();
            let clean = pkg.trim();
            if !is_valid_package_name(clean) {
                return Err(format!("Invalid package name: {clean}"));
            }
            launch_app(&adb, &serial, clean).await?;
            Ok(clean.to_string())
        }
        "keyevent" => {
            let key = value.unwrap_or_default();
            let code = match key.trim() {
                "back" => "4",
                "home" => "3",
                "recents" => "187",
                "power" => "26",
                "volume_up" => "24",
                "volume_down" => "25",
                "enter" => "66",
                other => return Err(format!("Unsupported keyevent: {other}")),
            };
            run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "shell", "input", "keyevent", code],
                Duration::from_secs(8),
            )
            .await?;
            Ok("OK".to_string())
        }
        _ => Err(format!("Unsupported quick action: {kind}")),
    }
}

/// 校验 `adb reverse` 端点格式（仅允许合法 `tcp:<1..=65535>` 或安全的 Unix abstract/reserved/filesystem socket）。
fn is_valid_reverse_endpoint(s: &str) -> bool {
    if let Some(port_str) = s.strip_prefix("tcp:") {
        return !port_str.is_empty()
            && port_str.bytes().all(|b| b.is_ascii_digit())
            && port_str.parse::<u16>().is_ok_and(|p| p > 0);
    }
    for prefix in ["localabstract:", "localreserved:", "localfilesystem:"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            return !rest.is_empty()
                && rest.len() <= 128
                && !rest.starts_with('-')
                && !rest.contains("..")
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'));
        }
    }
    false
}

/// 解析 `adb reverse --list` 输出为结构化规则列表。
fn parse_adb_reverse_list(output: &str) -> Vec<crate::models::AdbReverseRule> {
    let mut rules = Vec::new();
    for line in output.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() >= 3
            && is_valid_reverse_endpoint(parts[1])
            && is_valid_reverse_endpoint(parts[2])
        {
            rules.push(crate::models::AdbReverseRule {
                remote: parts[1].to_string(),
                local: parts[2].to_string(),
            });
        }
    }
    rules
}

async fn list_reverse_inner(
    adb: &std::path::Path,
    serial: &str,
) -> Result<Vec<crate::models::AdbReverseRule>, String> {
    let out = run_adb_capture_timeout(
        adb,
        &["-s", serial, "reverse", "--list"],
        Duration::from_secs(8),
    )
    .await?;
    Ok(parse_adb_reverse_list(&out))
}

/// 查询指定设备当前的 `adb reverse` 端口转发规则列表。
#[tauri::command]
pub async fn adb_list_reverse(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<Vec<crate::models::AdbReverseRule>, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    list_reverse_inner(&adb, &serial).await
}

/// 为指定设备添加 `adb reverse tcp:<remote_port> tcp:<local_port>` 映射并返回最新规则列表。
#[tauri::command]
pub async fn adb_add_reverse(
    state: tauri::State<'_, AppState>,
    serial: String,
    remote_port: u16,
    local_port: u16,
) -> Result<Vec<crate::models::AdbReverseRule>, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    if remote_port == 0 || local_port == 0 {
        return Err("Port must be between 1 and 65535".to_string());
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let remote = format!("tcp:{remote_port}");
    let local = format!("tcp:{local_port}");
    run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "reverse", &remote, &local],
        Duration::from_secs(8),
    )
    .await?;
    list_reverse_inner(&adb, &serial).await
}

/// 移除指定设备的单条 `adb reverse` 映射（传入 `None` 时清空全部），并返回最新规则列表。
#[tauri::command]
pub async fn adb_remove_reverse(
    state: tauri::State<'_, AppState>,
    serial: String,
    remote: Option<String>,
) -> Result<Vec<crate::models::AdbReverseRule>, String> {
    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    match remote.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(ep) => {
            if !is_valid_reverse_endpoint(ep) {
                return Err(format!("Invalid reverse endpoint: {ep}"));
            }
            run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "reverse", "--remove", ep],
                Duration::from_secs(8),
            )
            .await?;
        }
        None => {
            run_adb_capture_timeout(
                &adb,
                &["-s", &serial, "reverse", "--remove-all"],
                Duration::from_secs(8),
            )
            .await?;
        }
    }
    list_reverse_inner(&adb, &serial).await
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn parses_and_validates_adb_reverse_rules() {
        assert!(is_valid_reverse_endpoint("tcp:8081"));
        assert!(is_valid_reverse_endpoint("localabstract:metro_sock"));
        assert!(!is_valid_reverse_endpoint("tcp:0"));
        assert!(!is_valid_reverse_endpoint("tcp:70000"));
        assert!(!is_valid_reverse_endpoint("tcp:8081;id"));
        assert!(!is_valid_reverse_endpoint("localfilesystem:../evil"));

        let out = "\
UsbFfs tcp:8081 tcp:8081
(reverse) tcp:3000 tcp:8080
bad line
UsbFfs tcp:0 tcp:9999
";
        let rules = parse_adb_reverse_list(out);
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0].remote, "tcp:8081");
        assert_eq!(rules[0].local, "tcp:8081");
        assert_eq!(rules[1].remote, "tcp:3000");
        assert_eq!(rules[1].local, "tcp:8080");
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
            parse_wifi_ssid(
                "* ID: 0 SSID: \"HomeNet\" PROVIDER-NAME: null Currently Connected: true"
            ),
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
}
