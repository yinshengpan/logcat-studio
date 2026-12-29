//! 上游 HTTP/HTTPS 连接拨号、二级代理串联、请求体限量读取与 Header 工具函数。

use super::decrypt::DEFAULT_DECRYPT_HEADER;
use super::server::{
    MAX_CONNECT_TIMEOUT_SECS, MAX_UPSTREAM_RESPONSE_TIMEOUT_SECS, PROXY_LOOP_HEADER, ProxyBody,
    ProxySharedCtx,
};
use super::tls_peek::is_self_target;
use crate::models::ProxyHeaderPair;
use crate::net_utils::{
    is_link_local_ip, is_local_interface_ip, is_loopback_host, is_loopback_ip, normalize_ip,
};
use bytes::Bytes;
use http::{HeaderMap, HeaderValue, Method, Request, Response, Uri};
use http_body_util::{BodyExt, Full};
use hyper::body::{Body, Frame, Incoming};
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::watch;

/// 将字节切片包装为无错误的完整响应/请求体。
pub(super) fn full_body(bytes: impl Into<Bytes>) -> ProxyBody {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed()
}

/// 在给定字节上限内流式收集 HTTP Body，防止大上传/下载导致 OOM。
pub(super) async fn collect_body_limited<B>(mut body: B, max_bytes: usize) -> Result<Bytes, String>
where
    B: Body<Data = Bytes> + Unpin,
    B::Error: std::fmt::Display,
{
    let mut out = bytes::BytesMut::new();
    while let Some(frame_res) = body.frame().await {
        let frame = frame_res.map_err(|e| format!("Body read failed: {e}"))?;
        if let Some(chunk) = frame.data_ref() {
            if out.len().saturating_add(chunk.len()) > max_bytes {
                return Err(format!("Body exceeded {max_bytes} bytes limit"));
            }
            out.extend_from_slice(chunk);
        }
    }
    Ok(out.freeze())
}

/// 等待可选的停机通知（无通知通道时永久挂起以简化 `tokio::select!` 分支）。
pub(super) async fn wait_shutdown(rx: &mut Option<watch::Receiver<bool>>) {
    if let Some(r) = rx.as_mut() {
        while !*r.borrow() {
            if r.changed().await.is_err() {
                break;
            }
        }
    } else {
        std::future::pending::<()>().await;
    }
}

/// 逐条安全追加 HTTP 响应头（跳过非法头名/值，避免单条脏头毒化整条响应）。
pub(super) fn append_safe_headers(
    mut builder: http::response::Builder,
    headers: &[ProxyHeaderPair],
    skip_hop_by_hop: bool,
) -> http::response::Builder {
    for h in headers {
        let name = h.name.trim();
        if name.is_empty() {
            continue;
        }
        if skip_hop_by_hop
            && matches!(
                name.to_ascii_lowercase().as_str(),
                "connection" | "keep-alive" | "transfer-encoding" | "content-length"
            )
        {
            continue;
        }
        if let (Ok(hn), Ok(hv)) = (
            http::header::HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&h.value),
        ) {
            builder = builder.header(hn, hv);
        }
    }
    builder
}

/// 拆分 `host:port`（支持 IPv6 `[::1]:443`）。
pub(super) fn split_host_port(authority: &str, default_port: u16) -> (String, u16) {
    let trimmed = authority.trim();
    if let Some(rest) = trimmed.strip_prefix('[')
        && let Some((host, tail)) = rest.split_once(']')
    {
        let port = tail
            .strip_prefix(':')
            .and_then(|p| p.parse::<u16>().ok())
            .unwrap_or(default_port);
        return (host.to_string(), port);
    }
    if let Some((host, port_s)) = trimmed.rsplit_once(':')
        && let Ok(port) = port_s.parse::<u16>()
    {
        return (host.to_string(), port);
    }
    (trimmed.to_string(), default_port)
}

/// 提取请求头列表（过滤内部伪头）。
pub(super) fn extract_headers(headers: &HeaderMap) -> Vec<ProxyHeaderPair> {
    headers
        .iter()
        .map(|(k, v)| ProxyHeaderPair {
            name: k.as_str().to_string(),
            value: String::from_utf8_lossy(v.as_bytes()).into_owned(),
        })
        .collect()
}

/// 获取当前配置的上游 HTTP 代理地址（若指向代理自身则忽略以防递归死循环）。
pub(super) fn get_active_upstream_proxy(ctx: &ProxySharedCtx) -> Option<(String, u16)> {
    let cfg = ctx.upstream.read().ok()?.clone();
    let pair = match cfg.mode.as_str() {
        "manual" => crate::session::adb_tools::parse_host_port_value(&cfg.host_port),
        "system" => ctx.resolved_sys_proxy.read().ok()?.clone(),
        _ => None,
    }?;
    if is_self_target(ctx, &pair.0, pair.1) {
        return None;
    }
    Some(pair)
}

/// 与目标 `(host, port)` 建立上游 TCP（防 CRLF/自环/LAN SSRF；若配置了上游 HTTP 代理则经 `CONNECT` 建隧）。
pub(super) async fn dial_upstream_tcp(
    ctx: &ProxySharedCtx,
    host: &str,
    port: u16,
) -> Result<TcpStream, String> {
    if host.is_empty() || host.bytes().any(|b| b <= 0x20 || b == 0x7F) {
        return Err("Invalid upstream host".to_string());
    }
    if is_self_target(ctx, host, port) {
        return Err("Blocked self-proxy loop to listening port".to_string());
    }
    let is_lan = ctx
        .listen_info
        .read()
        .ok()
        .and_then(|g| g.as_ref().map(|x| x.0))
        .unwrap_or(false);
    let host_ip = host
        .trim()
        .trim_matches(|c| c == '[' || c == ']')
        .parse::<std::net::IpAddr>()
        .ok();
    if is_lan && (is_loopback_host(host) || port == 5037 || host_ip.is_some_and(is_link_local_ip)) {
        return Err(format!(
            "LAN mode blocks forwarding to loopback or ADB port ({host}:{port})"
        ));
    }

    let timeout = std::time::Duration::from_secs(MAX_CONNECT_TIMEOUT_SECS);
    let lan_ip: Option<std::net::IpAddr> = ctx
        .listen_info
        .read()
        .ok()
        .and_then(|g| g.as_ref().and_then(|x| x.2.clone()))
        .and_then(|s| s.parse().ok());
    let listen_port = ctx
        .listen_info
        .read()
        .ok()
        .and_then(|g| g.as_ref().map(|x| x.1));
    let validate_resolved_addrs = |addrs: &[std::net::SocketAddr]| -> Result<(), String> {
        for a in addrs {
            let ip = normalize_ip(a.ip());
            let hits_self = listen_port == Some(a.port())
                && (is_loopback_ip(ip)
                    || (is_lan && is_local_interface_ip(ip))
                    || lan_ip.is_some_and(|l| normalize_ip(l) == ip));
            if hits_self {
                return Err("Blocked self-proxy loop to listening port".to_string());
            }
            if is_lan && (is_loopback_ip(ip) || is_link_local_ip(ip)) {
                return Err(format!(
                    "LAN mode blocks forwarding to loopback or link-local address ({host} -> {ip})"
                ));
            }
        }
        Ok(())
    };

    if let Some((px_host, px_port)) = get_active_upstream_proxy(ctx) {
        // LAN 模式下走上游代理前先做本地 DNS SSRF 预检，解析失败时按 fail-closed 拦截
        if is_lan && host_ip.is_none() {
            let resolved =
                tokio::time::timeout(timeout, tokio::net::lookup_host((host, port)))
                    .await
                    .map_err(|_| {
                        format!(
                            "LAN mode blocked upstream proxy target '{host}': local DNS validation timed out"
                        )
                    })?
                    .map_err(|e| {
                        format!(
                            "LAN mode blocked upstream proxy target '{host}': local DNS validation failed ({e})"
                        )
                    })?;
            let addrs: Vec<std::net::SocketAddr> = resolved.collect();
            validate_resolved_addrs(&addrs)?;
        }
        let mut stream =
            tokio::time::timeout(timeout, TcpStream::connect((px_host.as_str(), px_port)))
                .await
                .map_err(|_| format!("Upstream proxy connect timeout: {px_host}:{px_port}"))?
                .map_err(|e| format!("Upstream proxy connect failed: {e}"))?;
        let target = if host.contains(':') {
            format!("[{host}]:{port}")
        } else {
            format!("{host}:{port}")
        };
        let req = format!(
            "CONNECT {target} HTTP/1.1\r\nHost: {target}\r\nProxy-Connection: keep-alive\r\nX-Logcat-Studio-Loop: 1\r\n\r\n"
        );
        let deadline = tokio::time::Instant::now() + timeout;
        tokio::time::timeout_at(deadline, stream.write_all(req.as_bytes()))
            .await
            .map_err(|_| "Upstream CONNECT write timeout".to_string())?
            .map_err(|e| format!("Upstream CONNECT write failed: {e}"))?;
        let mut resp_buf = vec![0u8; 4096];
        let mut filled = 0usize;
        loop {
            let n = tokio::time::timeout_at(deadline, stream.read(&mut resp_buf[filled..]))
                .await
                .map_err(|_| "Upstream CONNECT response timeout".to_string())?
                .map_err(|e| format!("Upstream CONNECT read failed: {e}"))?;
            if n == 0 {
                return Err("Upstream proxy closed connection".to_string());
            }
            filled += n;
            if resp_buf[..filled].windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
            if filled >= resp_buf.len() {
                return Err("Upstream CONNECT header too large".to_string());
            }
        }
        let status_line = String::from_utf8_lossy(&resp_buf[..filled]);
        if !status_line.starts_with("HTTP/1.1 200") && !status_line.starts_with("HTTP/1.0 200") {
            let first = status_line.lines().next().unwrap_or("error");
            return Err(format!("Upstream proxy rejected CONNECT: {first}"));
        }
        Ok(stream)
    } else {
        // 先解析再校验所有候选 IP，最后按 IP 直连，防止 DNS 指向回环/链路本地/自身的 SSRF 绕过
        let addrs: Vec<std::net::SocketAddr> =
            tokio::time::timeout(timeout, tokio::net::lookup_host((host, port)))
                .await
                .map_err(|_| format!("DNS lookup timeout: {host}"))?
                .map_err(|e| format!("DNS lookup failed ({host}): {e}"))?
                .collect();
        if addrs.is_empty() {
            return Err(format!("DNS lookup returned no address: {host}"));
        }
        validate_resolved_addrs(&addrs)?;
        tokio::time::timeout(timeout, TcpStream::connect(&addrs[..]))
            .await
            .map_err(|_| format!("Connect timeout: {host}:{port}"))?
            .map_err(|e| format!("Connect failed ({host}:{port}): {e}"))
    }
}

/// 将 `mpsc::Receiver` 直接实现为 `hyper::body::Body`（无需额外 `futures-core` 依赖）。
pub(super) struct MpscFrameBody {
    pub(super) rx: tokio::sync::mpsc::Receiver<Result<Frame<Bytes>, std::io::Error>>,
}

impl Body for MpscFrameBody {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        self.rx.poll_recv(cx)
    }
}

/// 在任意异步字节流（TCP 或 TLS）上发送单次 HTTP/1.1 请求并返回上游响应。
pub(super) async fn send_http1_upstream<IO>(
    io: IO,
    method: Method,
    host: &str,
    port: u16,
    path_and_query: &str,
    orig_headers: &HeaderMap,
    body_bytes: Bytes,
) -> Result<Response<Incoming>, String>
where
    IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let deadline = tokio::time::Instant::now()
        + std::time::Duration::from_secs(MAX_UPSTREAM_RESPONSE_TIMEOUT_SECS);
    let (mut sender, conn) = tokio::time::timeout_at(
        deadline,
        hyper::client::conn::http1::Builder::new()
            .preserve_header_case(true)
            .title_case_headers(false)
            .handshake(TokioIo::new(io)),
    )
    .await
    .map_err(|_| "Upstream handshake timeout".to_string())?
    .map_err(|e| format!("Upstream handshake failed: {e}"))?;

    tokio::spawn(async move {
        let _ = conn.await;
    });

    let origin_uri: Uri = path_and_query
        .parse()
        .unwrap_or_else(|_| Uri::from_static("/"));
    let mut req_builder = Request::builder().method(method).uri(origin_uri);
    let mut has_host = false;
    for (k, v) in orig_headers.iter() {
        let lower = k.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "proxy-connection"
                | "proxy-authorization"
                | "keep-alive"
                | "transfer-encoding"
                | "connection"
                | "content-length"
        ) || lower == DEFAULT_DECRYPT_HEADER.to_ascii_lowercase()
        {
            continue;
        }
        if lower == "host" {
            has_host = true;
        }
        req_builder = req_builder.header(k, v);
    }
    if !has_host {
        let h_val = format_host_header(host, if port == 443 { "https" } else { "http" }, port);
        if let Ok(hv) = HeaderValue::from_str(&h_val) {
            req_builder = req_builder.header("host", hv);
        }
    }
    if !body_bytes.is_empty() {
        req_builder = req_builder.header("content-length", body_bytes.len().to_string());
    }
    req_builder = req_builder.header(PROXY_LOOP_HEADER, "1");
    req_builder = req_builder.header("connection", "close");

    let req = req_builder
        .body(full_body(body_bytes))
        .map_err(|e| format!("Build upstream request failed: {e}"))?;

    tokio::time::timeout_at(deadline, sender.send_request(req))
        .await
        .map_err(|_| "Upstream response timeout".to_string())?
        .map_err(|e| format!("Upstream send failed: {e}"))
}

/// 拼装规范化 `Host` 请求头值（IPv6 自动加方括号，默认端口省略端口号）。
pub(super) fn format_host_header(host: &str, scheme: &str, port: u16) -> String {
    let clean = host.trim().trim_matches(|c| c == '[' || c == ']');
    let host_disp = if clean.contains(':') {
        format!("[{clean}]")
    } else {
        clean.to_string()
    };
    let default_p = match scheme {
        "https" | "wss" => 443,
        _ => 80,
    };
    if port == default_p {
        host_disp
    } else {
        format!("{host_disp}:{port}")
    }
}

/// 拼装规范化完整 URL（默认端口省略端口号，IPv6 自动加方括号）。
pub(super) fn format_full_url(scheme: &str, host: &str, port: u16, path_and_query: &str) -> String {
    let default_p = match scheme {
        "https" | "wss" => 443,
        _ => 80,
    };
    let host_disp = if host.contains(':') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    if port == default_p {
        format!("{scheme}://{host_disp}{path_and_query}")
    } else {
        format!("{scheme}://{host_disp}:{port}{path_and_query}")
    }
}

/// 将用户编辑后的头列表重建为 `HeaderMap`（正文改写时自动移除旧 `content-encoding`/`content-length`）。
pub(super) fn build_header_map(headers: &[ProxyHeaderPair], strip_body_meta: bool) -> HeaderMap {
    let mut map = HeaderMap::new();
    for h in headers {
        let lower = h.name.trim().to_ascii_lowercase();
        if lower.is_empty()
            || (strip_body_meta && matches!(lower.as_str(), "content-encoding" | "content-length"))
        {
            continue;
        }
        if let (Ok(name), Ok(val)) = (
            http::header::HeaderName::from_bytes(h.name.trim().as_bytes()),
            HeaderValue::from_str(&h.value),
        ) {
            map.append(name, val);
        }
    }
    map
}
