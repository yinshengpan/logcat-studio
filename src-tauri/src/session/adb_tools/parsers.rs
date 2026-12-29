//! ADB 工具箱参数校验、文本编码与命令输出解析纯函数模块。

use crate::models::{AdbDeviceOverview, AdbPackageInfo, AdbPackageTimestamps, AdbTopActivity};
use crate::session::{is_valid_package_name, parse_wlan_ip};
use std::collections::HashMap;

/// 静态设备概览采集脚本（不含任何外部输入插值，单次往返拉齐属性、开关与硬件状态）。
pub(super) const DEVICE_OVERVIEW_SCRIPT: &str = "\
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
pub(crate) fn is_valid_http_proxy(raw: &str) -> bool {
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
pub(crate) fn parse_pm_list_packages(raw: &str) -> Vec<String> {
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
pub(super) fn check_am_start_output(out: &str) -> Result<(), String> {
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

/// 构造 `adb` `shell` `dumpsys` 所需的单引号安全转义（委托共享 [`crate::net_utils::detect_host_lan_ip`]）。
pub(super) fn detect_host_lan_ip(device_ip: &str) -> Option<String> {
    crate::net_utils::detect_host_lan_ip(Some(device_ip))
}

/// 清洗并校验 Wi-Fi SSID 候选值，过滤未连接或系统占位符。
pub(super) fn clean_wifi_ssid(raw: &str) -> Option<String> {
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
pub(super) fn extract_ssid_field(line: &str) -> Option<String> {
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
pub(super) fn parse_user_section_id(trimmed: &str) -> Option<u32> {
    let rest = trimmed.strip_prefix("User ")?;
    let (id_str, _) = rest.split_once(':')?;
    if id_str.is_empty() || !id_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    id_str.parse::<u32>().ok()
}

/// 清洗 `firstInstallTime=` / `lastUpdateTime=` 字段值。
pub(super) fn parse_clean_timestamp(val: &str) -> Option<String> {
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
            let key = std::mem::take(pkg);
            map.entry(key).or_insert(AdbPackageTimestamps {
                first_install_time: std::mem::take(first),
                last_update_time: std::mem::take(last),
            });
            first.clear();
            last.clear();
        } else {
            pkg.clear();
            first.clear();
            last.clear();
        }
    };

    for line in raw.lines() {
        let trimmed = line.trim();
        // `Hidden system packages:` 节仅含出厂存根时间，遇到后立即结束以免覆盖已更新系统应用的真实时间
        if trimmed == "Hidden system packages:" {
            flush(
                &mut map,
                &mut current_pkg,
                &mut first_install,
                &mut last_update,
            );
            break;
        }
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
            if current_user == Some(0) && !user0_first_set {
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
        // 遇到隐藏系统包节后立即停止，防止出厂存根数据覆盖活跃包信息
        if trimmed == "Hidden system packages:" {
            break;
        }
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
            if current_user == Some(0) && !user0_first_set {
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
pub(super) fn format_storage_bytes(bytes: u64) -> String {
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
pub(super) fn format_df_token(tok: &str, block_bytes: u64) -> String {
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
