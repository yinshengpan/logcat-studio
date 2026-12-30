//! 跨平台宿主机 HTTP/HTTPS 代理探测（macOS `scutil` / Windows 注册表 / Linux GNOME / 环境变量）。

use super::parsers::{detect_host_lan_ip, is_valid_http_proxy};
use crate::adb::configure_background_command;
use crate::models::{HostProxyInfo, HostProxySnapshot};
use std::process::Stdio;
use std::time::Duration;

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
    if crate::net_utils::is_loopback_host(clean_host) {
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

/// 以无弹窗、可超时、丢弃 stderr 的方式执行宿主机代理探测命令（Linux 便携模式下先还原宿主 `XDG_*`）。
async fn run_host_cmd_capture(program: &str, args: &[&str]) -> Option<String> {
    let mut cmd = tokio::process::Command::new(program);
    configure_background_command(&mut cmd);
    crate::restore_host_xdg_env(&mut cmd);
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

/// 在 Linux KDE Plasma 桌面环境下读取宿主机 `kioslaverc` 手动 HTTP/HTTPS 代理配置。
#[cfg(target_os = "linux")]
fn detect_kde_proxy() -> Option<(String, u16)> {
    let config_root = crate::original_linux_xdg_config_home().or_else(|| {
        std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".config"))
    })?;
    let path = config_root.join("kioslaverc");
    let meta = std::fs::metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 256 * 1024 {
        return None;
    }
    let content = std::fs::read_to_string(&path).ok()?;
    let mut in_proxy_section = false;
    let mut proxy_type: Option<u32> = None;
    let mut http_proxy: Option<String> = None;
    let mut https_proxy: Option<String> = None;
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_proxy_section = line == "[Proxy Settings]";
            continue;
        }
        if !in_proxy_section {
            continue;
        }
        let Some((key, val)) = line.split_once('=') else {
            continue;
        };
        match key.trim() {
            "ProxyType" => proxy_type = val.trim().parse::<u32>().ok(),
            "httpProxy" => http_proxy = Some(val.trim().to_string()),
            "httpsProxy" => https_proxy = Some(val.trim().to_string()),
            _ => {}
        }
    }
    if proxy_type != Some(1) {
        return None;
    }
    for cand in [https_proxy, http_proxy].into_iter().flatten() {
        let first = cand.split_whitespace().next().unwrap_or("").trim();
        if first.is_empty() {
            continue;
        }
        if let Some(pair) = parse_env_proxy_url(first).or_else(|| parse_host_port_value(first)) {
            return Some(pair);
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
    if let Some(pair) = detect_gnome_proxy().await.or_else(detect_kde_proxy) {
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
pub(crate) async fn detect_host_proxy(host_lan_ip: &str) -> Option<HostProxyInfo> {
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
    {
        if let Some((host, port)) = detect_gnome_proxy().await
            && let Some(info) = normalize_host_proxy_target(&host, port, host_lan_ip, "gnome")
        {
            return Some(info);
        }
        if let Some((host, port)) = detect_kde_proxy()
            && let Some(info) = normalize_host_proxy_target(&host, port, host_lan_ip, "kde")
        {
            return Some(info);
        }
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
