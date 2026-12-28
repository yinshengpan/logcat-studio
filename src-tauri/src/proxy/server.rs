//! 基于 `hyper` 1.x + `tokio-rustls` 的异步 HTTP/1.1、HTTPS MITM、WebSocket 与 SSE 抓包代理核心。
//!
//! 关键特性：
//! - `CONNECT` 按域名 SSL 策略动态决定透传（`copy_bidirectional`）或 `rcgen` MITM 解密；
//! - 透明支持 `ws://` 与 `wss://` 的 `101 Switching Protocols` 升级与双向 [`WsFrameTap`] 帧嗅探；
//! - 支持上游二级代理串联（直连 / 跟随本机系统代理 / 手动 `host:port`）；
//! - 内置 `http://logcat.proxy/ca.crt` 证书直下载页，方便手机浏览器快速安装；
//! - 大响应体流式直通转发给设备，仅截断 Tee 前 `2 MiB` 到环形缓冲，防 OOM 与高延迟。

use super::ca::ProxyCaAuthority;
use super::decrypt::{DEFAULT_DECRYPT_HEADER, extract_and_strip_decrypt_context};
use super::rules::{
    BREAKPOINT_TIMEOUT_SECS, BreakpointGuard, BreakpointHub, build_map_local_payload,
    compute_pacing_delay, find_matching_breakpoint_rule, find_matching_rewrite_rule,
    parse_http_url, rewrite_target_url, should_drop_packet,
};
use super::store::{
    CapturedFlow, MAX_SINGLE_BODY_BYTES, ProxyFlowStore, decompress_body, header_value, short_mime,
};
use super::ws::WsFrameTap;
use crate::models::{
    ProxyBreakpointHit, ProxyBreakpointResolution, ProxyDebugConfig, ProxyFlowSummary,
    ProxyHeaderPair, ProxyReplayRequest, ProxySslPolicy, ProxyUpstreamConfig,
};
use crate::net_utils::{is_link_local_ip, is_loopback_host, is_loopback_ip, normalize_ip};
use bytes::Bytes;
use http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode, Uri};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Body, Frame, Incoming};
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use rustls_pki_types::ServerName;
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, Notify, Semaphore, watch};
use tokio_rustls::{LazyConfigAcceptor, TlsConnector};

const MAX_CONCURRENT_CONNS: usize = 256;
const MAX_CONNECT_TIMEOUT_SECS: u64 = 15;
const MAX_UPSTREAM_RESPONSE_TIMEOUT_SECS: u64 = 60;
const MAX_PROXY_REQ_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_BP_RES_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_REPLAY_RES_BODY_BYTES: usize = 16 * 1024 * 1024;
const PROXY_LOOP_HEADER: &str = "x-logcat-studio-loop";
const MAX_TLS_CLIENT_HELLO_BYTES: usize = 16 * 1024;

type ProxyBody = BoxBody<Bytes, std::io::Error>;

/// 将字节切片包装为无错误的完整响应/请求体。
fn full_body(bytes: impl Into<Bytes>) -> ProxyBody {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed()
}

/// 在给定字节上限内流式收集 HTTP Body，防止大上传/下载导致 OOM。
async fn collect_body_limited<B>(mut body: B, max_bytes: usize) -> Result<Bytes, String>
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
async fn wait_shutdown(rx: &mut Option<watch::Receiver<bool>>) {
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
fn append_safe_headers(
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

/// 将已预读的字节前缀重新拼接回底层异步流，供 `LazyConfigAcceptor` 无损解析 TLS `ClientHello`。
struct PrefixedIo<IO> {
    prefix: Vec<u8>,
    pos: usize,
    inner: IO,
}

impl<IO> PrefixedIo<IO> {
    fn new(prefix: Vec<u8>, inner: IO) -> Self {
        Self {
            prefix,
            pos: 0,
            inner,
        }
    }
}

impl<IO: AsyncRead + Unpin> AsyncRead for PrefixedIo<IO> {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let this = self.get_mut();
        if this.pos < this.prefix.len() {
            let rem = &this.prefix[this.pos..];
            let take = rem.len().min(buf.remaining());
            buf.put_slice(&rem[..take]);
            this.pos += take;
            return std::task::Poll::Ready(Ok(()));
        }
        std::pin::Pin::new(&mut this.inner).poll_read(cx, buf)
    }
}

impl<IO: AsyncWrite + Unpin> AsyncWrite for PrefixedIo<IO> {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

/// 从原始 TLS Handshake record 字节中安全提取 `ClientHello` 的 `server_name`（SNI）。
pub(crate) fn extract_sni_from_client_hello(data: &[u8]) -> Option<String> {
    // TLS record header: type(1) == 0x16, version(2) == 0x03 0x00..=0x04, length(2)
    if data.len() < 9 || data[0] != 0x16 || data[1] != 0x03 {
        return None;
    }
    let rec_len = u16::from_be_bytes([data[3], data[4]]) as usize;
    let rec_end = (5 + rec_len).min(data.len());
    let hs = data.get(5..rec_end)?;
    // Handshake type == ClientHello(0x01)
    if hs.len() < 4 || hs[0] != 0x01 {
        return None;
    }
    let hs_len = ((hs[1] as usize) << 16) | ((hs[2] as usize) << 8) | (hs[3] as usize);
    let body = hs.get(4..(4 + hs_len).min(hs.len()))?;
    // legacy_version(2) + random(32)
    let mut pos = 34;
    if pos >= body.len() {
        return None;
    }
    let sid_len = *body.get(pos)? as usize;
    pos = pos.checked_add(1 + sid_len)?;
    let cipher_len = u16::from_be_bytes([*body.get(pos)?, *body.get(pos + 1)?]) as usize;
    pos = pos.checked_add(2 + cipher_len)?;
    let comp_len = *body.get(pos)? as usize;
    pos = pos.checked_add(1 + comp_len)?;
    let ext_total = u16::from_be_bytes([*body.get(pos)?, *body.get(pos + 1)?]) as usize;
    pos = pos.checked_add(2)?;
    let ext_end = pos.checked_add(ext_total)?.min(body.len());
    while pos + 4 <= ext_end {
        let ext_type = u16::from_be_bytes([body[pos], body[pos + 1]]);
        let ext_len = u16::from_be_bytes([body[pos + 2], body[pos + 3]]) as usize;
        pos += 4;
        if pos + ext_len > ext_end {
            break;
        }
        if ext_type == 0x0000 {
            let ext = &body[pos..pos + ext_len];
            if ext.len() < 2 {
                return None;
            }
            let list_len = u16::from_be_bytes([ext[0], ext[1]]) as usize;
            let mut ep = 2;
            let list_end = (2 + list_len).min(ext.len());
            while ep + 3 <= list_end {
                let name_type = ext[ep];
                let name_len = u16::from_be_bytes([ext[ep + 1], ext[ep + 2]]) as usize;
                ep += 3;
                if ep + name_len > list_end {
                    break;
                }
                if name_type == 0 {
                    let s = std::str::from_utf8(&ext[ep..ep + name_len]).ok()?;
                    let trimmed = s.trim().to_ascii_lowercase();
                    return (!trimmed.is_empty()).then_some(trimmed);
                }
                ep += name_len;
            }
            return None;
        }
        pos += ext_len;
    }
    None
}

/// 读取首段 TLS `ClientHello` record 字节（非 TLS 时立即返回已读前缀，受 16 KiB 与截止时间保护）。
async fn peek_tls_client_hello<IO: AsyncRead + Unpin>(
    io: &mut IO,
    deadline: tokio::time::Instant,
    shutdown: &mut Option<watch::Receiver<bool>>,
) -> Result<(Vec<u8>, Option<String>), String> {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = vec![0u8; 2048];
    let mut expected_total: Option<usize> = None;
    loop {
        let read_res = tokio::select! {
            _ = wait_shutdown(shutdown) => return Err("Proxy stopped".to_string()),
            r = tokio::time::timeout_at(deadline, io.read(&mut tmp)) => r,
        };
        let n = match read_res {
            Ok(Ok(n)) => n,
            Ok(Err(e)) => return Err(format!("TLS ClientHello read failed ({e})")),
            Err(_) => return Err("TLS ClientHello timed out".to_string()),
        };
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.len() >= 5 {
            if buf[0] != 0x16 || buf[1] != 0x03 {
                return Ok((buf, None));
            }
            if expected_total.is_none() {
                let rec_len = u16::from_be_bytes([buf[3], buf[4]]) as usize;
                expected_total = Some((5 + rec_len).min(MAX_TLS_CLIENT_HELLO_BYTES));
            }
        }
        if expected_total.is_some_and(|need| buf.len() >= need)
            || buf.len() >= MAX_TLS_CLIENT_HELLO_BYTES
        {
            break;
        }
    }
    let sni = extract_sni_from_client_hello(&buf);
    Ok((buf, sni))
}

/// 判断目标 `(host, port)` 是否指向代理自身监听地址（防自代理死循环，兼容 IPv4-mapped IPv6）。
fn is_self_target(ctx: &ProxySharedCtx, host: &str, port: u16) -> bool {
    let Some((is_lan, listen_port, lan_ip)) = ctx.listen_info.read().ok().and_then(|g| g.clone())
    else {
        return false;
    };
    if port != listen_port {
        return false;
    }
    let clean = host
        .trim()
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    if is_loopback_host(&clean) {
        return true;
    }
    if is_lan && let Some(ref lip) = lan_ip {
        if clean == lip.to_ascii_lowercase() {
            return true;
        }
        if let (Ok(target_ip), Ok(local_ip)) = (
            clean.parse::<std::net::IpAddr>(),
            lip.parse::<std::net::IpAddr>(),
        ) && normalize_ip(target_ip) == normalize_ip(local_ip)
        {
            return true;
        }
    }
    false
}

/// 断点命中通知回调类型。
pub type BreakpointHitCallback = Arc<dyn Fn(ProxyBreakpointHit) + Send + Sync>;

/// 代理运行期共享上下文。
pub struct ProxySharedCtx {
    pub ca: Arc<ProxyCaAuthority>,
    /// Map Local 文件模式禁止读取的敏感目录列表（包含 `proxy-ca` 及应用数据/配置目录）。
    pub blocked_dirs: Vec<PathBuf>,
    pub upstream_tls: Arc<rustls::ClientConfig>,
    pub store: Arc<Mutex<ProxyFlowStore>>,
    pub notify: Arc<Notify>,
    pub ssl_policy: RwLock<ProxySslPolicy>,
    pub upstream: RwLock<ProxyUpstreamConfig>,
    pub debug_config: RwLock<ProxyDebugConfig>,
    pub breakpoints: Arc<BreakpointHub>,
    pub on_breakpoint_hit: Option<BreakpointHitCallback>,
    pub resolved_sys_proxy: RwLock<Option<(String, u16)>>,
    pub listen_info: RwLock<Option<(bool, u16, Option<String>)>>,
    pub shutdown_rx: RwLock<Option<watch::Receiver<bool>>>,
    pub conn_sem: Arc<Semaphore>,
    /// 升级后的长连接（CONNECT 隧道）独立信号量，避免与外层连接许可嵌套自饥饿。
    pub tunnel_sem: Arc<Semaphore>,
    /// WebSocket 升级中继独立信号量，避免 `CONNECT` MITM 内升级 `wss://` 时嵌套占用 `tunnel_sem`。
    pub ws_sem: Arc<Semaphore>,
}

/// 运行中的代理服务句柄。
pub struct ProxyServerHandle {
    pub port: u16,
    pub shutdown_tx: watch::Sender<bool>,
    pub join_handle: tokio::task::JoinHandle<()>,
}

/// 判断主机名是否匹配单个通配模式（支持精确匹配与 `*.example.com`）。
pub fn host_matches_pattern(host: &str, pattern: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    let p = pattern.trim().to_ascii_lowercase();
    if h.is_empty() || p.is_empty() {
        return false;
    }
    if let Some(suffix) = p.strip_prefix("*.") {
        h == suffix || h.ends_with(&format!(".{suffix}"))
    } else {
        h == p
    }
}

/// 按 SSL 策略判定目标域名是否需要执行 HTTPS MITM 解密。
pub fn should_decrypt_host(host: &str, policy: &ProxySslPolicy) -> bool {
    if policy.mode == "passthrough_all" {
        return false;
    }
    if policy
        .passthrough_hosts
        .iter()
        .any(|p| host_matches_pattern(host, p))
    {
        return false;
    }
    if policy.mode == "allowlist" {
        return policy
            .decrypt_hosts
            .iter()
            .any(|p| host_matches_pattern(host, p));
    }
    true
}

/// 启动异步代理监听（`usb` 仅绑定 `127.0.0.1`，`lan` 绑定 `0.0.0.0`）。
pub async fn start_proxy_server(
    port: u16,
    bind_mode: &str,
    ctx: Arc<ProxySharedCtx>,
) -> Result<ProxyServerHandle, String> {
    let bind_ip = if bind_mode == "lan" {
        "0.0.0.0"
    } else {
        "127.0.0.1"
    };
    let listener = match TcpListener::bind(format!("{bind_ip}:{port}")).await {
        Ok(l) => l,
        Err(e) => return Err(format!("Failed to bind proxy on {bind_ip}:{port}: {e}")),
    };
    let actual_port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read proxy addr: {e}"))?
        .port();

    let is_lan = bind_mode == "lan";
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    if let Ok(mut g) = ctx.listen_info.write() {
        *g = Some((is_lan, actual_port, detect_primary_lan_ip()));
    }
    if let Ok(mut g) = ctx.shutdown_rx.write() {
        *g = Some(shutdown_rx.clone());
    }
    let join_handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    let Ok((stream, _peer)) = accept_res else {
                        continue;
                    };
                    let Ok(permit) = Arc::clone(&ctx.conn_sem).try_acquire_owned() else {
                        continue;
                    };
                    let ctx_c = Arc::clone(&ctx);
                    let conn_rx = shutdown_rx.clone();
                    tokio::spawn(async move {
                        let _permit = permit;
                        let _ = handle_client_connection(stream, ctx_c, conn_rx).await;
                    });
                }
            }
        }
    });

    Ok(ProxyServerHandle {
        port: actual_port,
        shutdown_tx,
        join_handle,
    })
}

/// 处理单条入站客户端 TCP 连接（监听停机信号以尽快释放长连接）。
async fn handle_client_connection(
    stream: TcpStream,
    ctx: Arc<ProxySharedCtx>,
    shutdown_rx: watch::Receiver<bool>,
) -> Result<(), String> {
    let io = TokioIo::new(stream);
    let svc = service_fn(move |req| {
        let ctx_c = Arc::clone(&ctx);
        async move { Ok::<_, Infallible>(handle_proxy_request(req, ctx_c, "http", None, None).await) }
    });
    let mut rx_opt = Some(shutdown_rx);
    tokio::select! {
        _ = wait_shutdown(&mut rx_opt) => Ok(()),
        res = server_http1::Builder::new()
            .preserve_header_case(true)
            .title_case_headers(false)
            .serve_connection(io, svc)
            .with_upgrades() => res.map_err(|e| e.to_string()),
    }
}

/// 拆分 `host:port`（支持 IPv6 `[::1]:443`）。
fn split_host_port(authority: &str, default_port: u16) -> (String, u16) {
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
fn extract_headers(headers: &HeaderMap) -> Vec<ProxyHeaderPair> {
    headers
        .iter()
        .map(|(k, v)| ProxyHeaderPair {
            name: k.as_str().to_string(),
            value: String::from_utf8_lossy(v.as_bytes()).into_owned(),
        })
        .collect()
}

/// 获取当前配置的上游 HTTP 代理地址（若指向代理自身则忽略以防递归死循环）。
fn get_active_upstream_proxy(ctx: &ProxySharedCtx) -> Option<(String, u16)> {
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
async fn dial_upstream_tcp(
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
                && (is_loopback_ip(ip) || lan_ip.is_some_and(|l| normalize_ip(l) == ip));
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
        // LAN 模式下走上游代理前先做本地 DNS SSRF 预检，拦截 127.0.0.1.nip.io / 169.254.169.254 等回环与链路本地绕过
        if is_lan
            && host_ip.is_none()
            && let Ok(Ok(resolved)) =
                tokio::time::timeout(timeout, tokio::net::lookup_host((host, port))).await
        {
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

/// 生成内置 CA 下载页与 `.crt` 响应。
fn handle_builtin_ca_page(ctx: &ProxySharedCtx, path: &str) -> Response<ProxyBody> {
    if path == "/ca.crt" || path == "/cert" || path == "/ssl" {
        let pem = ctx.ca.cert_pem.clone();
        return Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "application/x-x509-ca-cert")
            .header(
                "content-disposition",
                "attachment; filename=\"LogcatStudioCA.crt\"",
            )
            .body(full_body(pem))
            .unwrap_or_else(|_| Response::new(full_body("error")));
    }
    let html = format!(
        "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>Logcat Studio Proxy CA</title></head>\
        <body style='font-family:system-ui,sans-serif;max-width:460px;margin:40px auto;padding:0 16px;line-height:1.5'>\
        <h2>Logcat Studio Proxy CA</h2>\
        <p>Android hash: <code>{}.0</code></p>\
        <p><a href='/ca.crt' style='display:inline-block;padding:10px 18px;background:#3574f0;color:#fff;text-decoration:none;border-radius:6px'>Download CA Certificate (.crt)</a></p>\
        <p style='color:#666;font-size:13px'>After downloading, open Settings → Security → Encryption &amp; credentials → Install a certificate → CA certificate.</p>\
        </body></html>",
        ctx.ca.subject_hash_old
    );
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/html; charset=utf-8")
        .body(full_body(html))
        .unwrap_or_else(|_| Response::new(full_body("ok")))
}

/// 通过显式 `Box + Send` 打破 `handle_proxy_request` ↔ `handle_connect_tunnel` 的递归 `Send` 自动推导环。
fn handle_proxy_request_boxed(
    req: Request<Incoming>,
    ctx: Arc<ProxySharedCtx>,
    default_scheme: &'static str,
    tls_host_override: Option<String>,
    tls_port_override: Option<u16>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Response<ProxyBody>> + Send>> {
    Box::pin(handle_proxy_request(
        req,
        ctx,
        default_scheme,
        tls_host_override,
        tls_port_override,
    ))
}

/// 核心请求分派函数（处理 `CONNECT`、内置 CA 下载页、WebSocket 升级与常规 HTTP/HTTPS 转发）。
async fn handle_proxy_request(
    req: Request<Incoming>,
    ctx: Arc<ProxySharedCtx>,
    default_scheme: &'static str,
    tls_host_override: Option<String>,
    tls_port_override: Option<u16>,
) -> Response<ProxyBody> {
    if req.headers().contains_key(PROXY_LOOP_HEADER) {
        return Response::builder()
            .status(StatusCode::LOOP_DETECTED)
            .body(full_body("Blocked self-proxy loop"))
            .unwrap_or_else(|_| Response::new(full_body("Loop detected")));
    }
    if req.method() == Method::CONNECT {
        // 禁止在已解密的 MITM TLS 隧道内嵌套 CONNECT，防止单连接耗尽 tunnel_sem
        if tls_host_override.is_some() {
            return Response::builder()
                .status(StatusCode::METHOD_NOT_ALLOWED)
                .body(full_body("Nested CONNECT inside TLS tunnel is not allowed"))
                .unwrap_or_else(|_| Response::new(full_body("Method not allowed")));
        }
        return handle_connect_tunnel(req, ctx).await;
    }

    let uri = req.uri().clone();
    let req_headers_raw = req.headers().clone();
    let host_hdr = req_headers_raw
        .get("host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    let (host, port) = if let (Some(h), Some(p)) = (tls_host_override.as_ref(), tls_port_override) {
        (h.clone(), p)
    } else if let Some(auth) = uri.authority() {
        split_host_port(
            auth.as_str(),
            if default_scheme == "https" { 443 } else { 80 },
        )
    } else {
        split_host_port(host_hdr, if default_scheme == "https" { 443 } else { 80 })
    };

    let path_and_query = uri
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());

    // 内置 CA 证书下载页（手机配置代理后访问 http://logcat.proxy/ca.crt 即可下载）
    if default_scheme == "http"
        && (host.eq_ignore_ascii_case("logcat.proxy")
            || host.eq_ignore_ascii_case("chls.pro")
            || path_and_query == "/ca.crt" && (host == "127.0.0.1" || host == "localhost"))
    {
        return handle_builtin_ca_page(&ctx, &path_and_query);
    }

    if host.is_empty() {
        return Response::builder()
            .status(StatusCode::BAD_REQUEST)
            .body(full_body("Missing Host"))
            .unwrap_or_else(|_| Response::new(full_body("Missing Host")));
    }

    // 严格校验 WebSocket 升级请求（仅 GET + Upgrade: websocket + Connection 含 upgrade）
    let has_conn_upgrade = req_headers_raw
        .get_all("connection")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .any(|tok| tok.trim().eq_ignore_ascii_case("upgrade"));
    let is_ws = req.method() == Method::GET
        && has_conn_upgrade
        && req_headers_raw
            .get("upgrade")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    if is_ws {
        return handle_websocket_upgrade(req, ctx, default_scheme, &host, port, &path_and_query)
            .await;
    }

    let scheme = default_scheme;
    let mut url = format_full_url(scheme, &host, port, &path_and_query);
    let mut method_str = req.method().as_str().to_string();
    let mut method = req.method().clone();
    let started_at_ms = chrono::Utc::now().timestamp_millis();
    let started_instant = std::time::Instant::now();
    let mut req_headers_raw = req_headers_raw;
    // 读取当前主动调试规则快照（不跨 .await 持锁），在提取头列表与转发上游前完成密钥提取和强制剥离
    let debug_cfg = ctx
        .debug_config
        .read()
        .ok()
        .map(|g| g.clone())
        .unwrap_or_default();
    let decrypt_ctx = extract_and_strip_decrypt_context(
        &host,
        &path_and_query,
        &debug_cfg.decrypt_rules,
        &mut req_headers_raw,
    );
    let has_decrypt_ctx = decrypt_ctx.is_some();
    let initial_decrypt_status = decrypt_ctx.as_ref().map(|c| {
        if c.header_error.is_some() {
            "error".to_string()
        } else {
            "matched".to_string()
        }
    });
    let mut req_headers_list = extract_headers(&req_headers_raw);
    let mut eff_scheme = scheme.to_string();
    let mut eff_host = host.clone();
    let mut eff_port = port;
    let mut eff_path = path_and_query.clone();

    // 读取请求体（受 32 MiB 上限保护防 OOM，抓包缓冲截断至 2 MiB）
    let mut body_bytes = match collect_body_limited(req.into_body(), MAX_PROXY_REQ_BODY_BYTES).await
    {
        Ok(b) => b,
        Err(e) => {
            return Response::builder()
                .status(StatusCode::PAYLOAD_TOO_LARGE)
                .body(full_body(format!("Failed to read request body: {e}")))
                .unwrap_or_else(|_| Response::new(full_body("Payload too large")));
        }
    };
    let req_size = body_bytes.len() as u64;
    let req_truncated = body_bytes.len() > MAX_SINGLE_BODY_BYTES;
    let captured_req_body = body_bytes[..body_bytes.len().min(MAX_SINGLE_BODY_BYTES)].to_vec();

    let flow_id = {
        let mut flow = CapturedFlow {
            summary: ProxyFlowSummary {
                id: 0,
                started_at_ms,
                duration_ms: 0,
                method: method_str.clone(),
                scheme: scheme.to_string(),
                host: host.clone(),
                port,
                path: path_and_query.clone(),
                url: url.clone(),
                status: None,
                content_type: String::new(),
                req_size,
                res_size: 0,
                state: "pending".to_string(),
                error: None,
                tls_handshake_failed: false,
                ws_frame_count: 0,
                is_sse: false,
                rewritten_by: None,
                decrypted: has_decrypt_ctx,
                decrypt_status: initial_decrypt_status,
                decrypt_label: None,
            },
            req_headers: req_headers_list.clone(),
            res_headers: Vec::new(),
            req_body: captured_req_body,
            req_truncated,
            res_body: Vec::new(),
            res_truncated: false,
            ws_frames: Vec::new(),
            decrypt_ctx,
            decrypted_cache: None,
            estimated_bytes: 0,
        };
        if let Some(label_fields) = flow
            .decrypt_ctx
            .as_ref()
            .and_then(|c| c.envelope.as_ref())
            .map(|e| e.label_fields.clone())
            .filter(|s| !s.trim().is_empty())
        {
            flow.summary.decrypt_label =
                super::decrypt::extract_flow_label(&flow, &label_fields, None, None);
        }
        let mut store = ctx.store.lock().await;
        store.insert_flow(flow)
    };
    ctx.notify.notify_one();

    let down_kbps = if debug_cfg.throttle.enabled {
        debug_cfg.throttle.down_kbps
    } else {
        0
    };

    // 1. 弱网模拟（丢包、固定延迟、上行带宽限速）
    if debug_cfg.throttle.enabled {
        if should_drop_packet(debug_cfg.throttle.packet_loss_pct) {
            let err = "Simulated packet loss / offline".to_string();
            record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
            return Response::builder()
                .status(StatusCode::SERVICE_UNAVAILABLE)
                .body(full_body(err))
                .unwrap_or_else(|_| Response::new(full_body("Offline")));
        }
        if debug_cfg.throttle.latency_ms > 0 {
            let delay_ms = debug_cfg.throttle.latency_ms.min(30_000);
            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
        }
        if let Some(d) = compute_pacing_delay(body_bytes.len(), debug_cfg.throttle.up_kbps) {
            tokio::time::sleep(d).await;
        }
    }

    // 2. 请求阶段断点拦截
    if find_matching_breakpoint_rule(&url, &method_str, "request", &debug_cfg).is_some() {
        let req_enc = header_value(&req_headers_list, "content-encoding");
        let (dec_req, dec_trunc) = decompress_body(
            &body_bytes[..body_bytes.len().min(MAX_SINGLE_BODY_BYTES)],
            req_enc,
        );
        let editable_body = String::from_utf8_lossy(&dec_req).into_owned();
        let hit = ProxyBreakpointHit {
            id: String::new(),
            flow_id,
            phase: "request".to_string(),
            method: method_str.clone(),
            url: url.clone(),
            status: None,
            headers: req_headers_list.clone(),
            body_text: editable_body,
            body_truncated: req_truncated || dec_trunc,
            created_at_ms: chrono::Utc::now().timestamp_millis(),
        };
        if let Some(res) = await_breakpoint(&ctx, flow_id, hit).await {
            match res.action.as_str() {
                "abort" => {
                    let err = "Aborted at request breakpoint".to_string();
                    record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
                    return Response::builder()
                        .status(StatusCode::BAD_GATEWAY)
                        .body(full_body(err))
                        .unwrap_or_else(|_| Response::new(full_body("Aborted")));
                }
                "continue" => {
                    if let Some(new_m) = res.method.as_deref()
                        && let Ok(parsed_m) = Method::from_bytes(new_m.trim().as_bytes())
                    {
                        method_str = parsed_m.as_str().to_string();
                        method = parsed_m;
                    }
                    let prev_host_hdr = format_host_header(&eff_host, &eff_scheme, eff_port);
                    let prev_host_raw = eff_host.clone();
                    let mut host_changed = false;
                    if let Some(new_u) = res.url.as_deref()
                        && let Ok((s, h, p, pq)) = parse_http_url(new_u)
                    {
                        host_changed = h != eff_host || p != eff_port || s != eff_scheme;
                        eff_scheme = s;
                        eff_host = h;
                        eff_port = p;
                        eff_path = pq;
                        url = format_full_url(&eff_scheme, &eff_host, eff_port, &eff_path);
                    }
                    let body_edited = res.body_text.is_some();
                    if let Some(new_body) = res.body_text {
                        body_bytes = Bytes::from(new_body.into_bytes());
                    }
                    if let Some(new_headers) = res.headers {
                        req_headers_raw = build_header_map(&new_headers, body_edited);
                        if host_changed {
                            let cur_host = req_headers_raw
                                .get("host")
                                .and_then(|v| v.to_str().ok())
                                .map(str::trim)
                                .unwrap_or("");
                            if cur_host.is_empty()
                                || cur_host.eq_ignore_ascii_case(&prev_host_hdr)
                                || cur_host.eq_ignore_ascii_case(&prev_host_raw)
                            {
                                let host_hdr_val =
                                    format_host_header(&eff_host, &eff_scheme, eff_port);
                                if let Ok(hv) = HeaderValue::from_str(&host_hdr_val) {
                                    req_headers_raw.insert("host", hv);
                                }
                            }
                        }
                        req_headers_list = extract_headers(&req_headers_raw);
                    } else if body_edited || host_changed {
                        if body_edited {
                            req_headers_raw.remove("content-encoding");
                            req_headers_raw.remove("content-length");
                        }
                        if host_changed {
                            let host_hdr_val = format_host_header(&eff_host, &eff_scheme, eff_port);
                            if let Ok(hv) = HeaderValue::from_str(&host_hdr_val) {
                                req_headers_raw.insert("host", hv);
                            }
                        }
                        req_headers_list = extract_headers(&req_headers_raw);
                    }
                    let snap_body =
                        body_bytes[..body_bytes.len().min(MAX_SINGLE_BODY_BYTES)].to_vec();
                    let snap_size = body_bytes.len() as u64;
                    let snap_trunc = body_bytes.len() > MAX_SINGLE_BODY_BYTES;
                    let mut store = ctx.store.lock().await;
                    store.mutate_flow(flow_id, |f| {
                        f.summary.method = method_str.clone();
                        f.summary.scheme = eff_scheme.clone();
                        f.summary.host = eff_host.clone();
                        f.summary.port = eff_port;
                        f.summary.path = eff_path.clone();
                        f.summary.url = url.clone();
                        f.summary.req_size = snap_size;
                        f.summary.state = "pending".to_string();
                        f.summary.rewritten_by = Some("breakpoint".to_string());
                        f.req_headers = req_headers_list.clone();
                        f.req_body = snap_body;
                        f.req_truncated = snap_trunc;
                    });
                    drop(store);
                    ctx.notify.notify_one();
                }
                _ => {
                    let mut store = ctx.store.lock().await;
                    store.mutate_flow(flow_id, |f| {
                        f.summary.state = "pending".to_string();
                    });
                    drop(store);
                    ctx.notify.notify_one();
                }
            }
        } else {
            let mut store = ctx.store.lock().await;
            store.mutate_flow(flow_id, |f| {
                f.summary.state = "pending".to_string();
            });
            drop(store);
            ctx.notify.notify_one();
        }
    }

    // 3. Map Local / Map Remote 规则重写
    if let Some(rule) = find_matching_rewrite_rule(&url, &method_str, &debug_cfg.rewrite_rules) {
        if rule.kind == "map_local" {
            let rule_owned = rule.clone();
            let blocked_dirs = ctx.blocked_dirs.clone();
            let mock_res = tokio::task::spawn_blocking(move || {
                build_map_local_payload(&rule_owned, &blocked_dirs)
            })
            .await
            .map_err(|e| format!("Map Local task failed: {e}"))
            .and_then(|r| r);
            match mock_res {
                Ok((st, headers, mock_body)) => {
                    let ct_raw = header_value(&headers, "content-type").unwrap_or("");
                    let content_type = short_mime(ct_raw);
                    if let Some(d) = compute_pacing_delay(mock_body.len(), down_kbps) {
                        tokio::time::sleep(d).await;
                    }
                    let res_size = mock_body.len() as u64;
                    let res_trunc = mock_body.len() > MAX_SINGLE_BODY_BYTES;
                    let captured = mock_body[..mock_body.len().min(MAX_SINGLE_BODY_BYTES)].to_vec();
                    let mut store = ctx.store.lock().await;
                    store.mutate_flow(flow_id, |f| {
                        f.summary.status = Some(st);
                        f.summary.content_type = content_type;
                        f.summary.res_size = res_size;
                        f.summary.duration_ms = started_instant.elapsed().as_millis() as u64;
                        f.summary.state = "done".to_string();
                        f.summary.rewritten_by = Some("map_local".to_string());
                        f.res_headers = headers.clone();
                        f.res_body = captured;
                        f.res_truncated = res_trunc;
                    });
                    drop(store);
                    ctx.notify.notify_one();

                    let builder =
                        append_safe_headers(Response::builder().status(st), &headers, true)
                            .header("content-length", mock_body.len().to_string());
                    return builder
                        .body(full_body(mock_body))
                        .unwrap_or_else(|_| Response::new(full_body("mock error")));
                }
                Err(err) => {
                    record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
                    return Response::builder()
                        .status(StatusCode::INTERNAL_SERVER_ERROR)
                        .body(full_body(err))
                        .unwrap_or_else(|_| Response::new(full_body("mock error")));
                }
            }
        } else if rule.kind == "map_remote" {
            match rewrite_target_url(&eff_path, &rule.remote_target) {
                Ok((new_scheme, new_host, new_port, new_pq)) => {
                    eff_scheme = new_scheme;
                    eff_host = new_host;
                    eff_port = new_port;
                    eff_path = new_pq;
                    let host_hdr_val = format_host_header(&eff_host, &eff_scheme, eff_port);
                    if let Ok(hv) = HeaderValue::from_str(&host_hdr_val) {
                        req_headers_raw.insert("host", hv);
                    }
                    let mapped_url = format_full_url(&eff_scheme, &eff_host, eff_port, &eff_path);
                    let mut store = ctx.store.lock().await;
                    store.mutate_flow(flow_id, |f| {
                        f.summary.rewritten_by = Some("map_remote".to_string());
                        f.req_headers.push(ProxyHeaderPair {
                            name: "X-Logcat-Studio-Mapped-To".to_string(),
                            value: mapped_url,
                        });
                    });
                    drop(store);
                    ctx.notify.notify_one();
                }
                Err(err) => {
                    record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
                    return Response::builder()
                        .status(StatusCode::BAD_GATEWAY)
                        .body(full_body(err))
                        .unwrap_or_else(|_| Response::new(full_body("map remote error")));
                }
            }
        }
    }

    // 建立上游连接并发送请求
    let tcp = match dial_upstream_tcp(&ctx, &eff_host, eff_port).await {
        Ok(s) => s,
        Err(err) => {
            record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
            return Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(full_body(err))
                .unwrap_or_else(|_| Response::new(full_body("Bad gateway")));
        }
    };

    let upstream_resp = if eff_scheme == "https" {
        let connector = TlsConnector::from(Arc::clone(&ctx.upstream_tls));
        let server_name = match ServerName::try_from(eff_host.clone()) {
            Ok(sn) => sn,
            Err(e) => {
                let err = format!("Invalid TLS server name '{eff_host}': {e}");
                record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
                return Response::builder()
                    .status(StatusCode::BAD_GATEWAY)
                    .body(full_body(err))
                    .unwrap_or_else(|_| Response::new(full_body("Bad gateway")));
            }
        };
        let tls_timeout = std::time::Duration::from_secs(MAX_CONNECT_TIMEOUT_SECS);
        let tls_stream =
            match tokio::time::timeout(tls_timeout, connector.connect(server_name, tcp)).await {
                Ok(Ok(s)) => s,
                Ok(Err(e)) => {
                    let err = format!("Upstream TLS failed ({eff_host}): {e}");
                    record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
                    return Response::builder()
                        .status(StatusCode::BAD_GATEWAY)
                        .body(full_body(err))
                        .unwrap_or_else(|_| Response::new(full_body("Bad gateway")));
                }
                Err(_) => {
                    let err = format!("Upstream TLS timeout ({eff_host})");
                    record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
                    return Response::builder()
                        .status(StatusCode::GATEWAY_TIMEOUT)
                        .body(full_body(err))
                        .unwrap_or_else(|_| Response::new(full_body("Gateway timeout")));
                }
            };
        send_http1_upstream(
            tls_stream,
            method,
            &eff_host,
            eff_port,
            &eff_path,
            &req_headers_raw,
            body_bytes,
        )
        .await
    } else {
        send_http1_upstream(
            tcp,
            method,
            &eff_host,
            eff_port,
            &eff_path,
            &req_headers_raw,
            body_bytes,
        )
        .await
    };

    let resp = match upstream_resp {
        Ok(r) => r,
        Err(err) => {
            record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
            return Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(full_body(err))
                .unwrap_or_else(|_| Response::new(full_body("Bad gateway")));
        }
    };

    let status = resp.status();
    let res_headers_raw = resp.headers().clone();
    let res_headers_list = extract_headers(&res_headers_raw);
    let ct_raw = header_value(&res_headers_list, "content-type").unwrap_or("");
    let content_type = short_mime(ct_raw);
    let is_sse = content_type.eq_ignore_ascii_case("text/event-stream");

    {
        let mut store = ctx.store.lock().await;
        store.mutate_flow(flow_id, |f| {
            f.summary.status = Some(status.as_u16());
            f.summary.content_type = content_type.clone();
            f.summary.is_sse = is_sse;
            f.summary.state = if is_sse { "active" } else { "pending" }.to_string();
            f.res_headers = res_headers_list.clone();
        });
    }
    ctx.notify.notify_one();

    // 4. 响应阶段断点拦截（非 SSE 响应受 16 MiB 上限缓冲后交给用户检查/修改）
    if !is_sse && find_matching_breakpoint_rule(&url, &method_str, "response", &debug_cfg).is_some()
    {
        let mut raw_bytes = match tokio::time::timeout(
            std::time::Duration::from_secs(MAX_UPSTREAM_RESPONSE_TIMEOUT_SECS),
            collect_body_limited(resp.into_body(), MAX_BP_RES_BODY_BYTES),
        )
        .await
        {
            Ok(Ok(b)) => b.to_vec(),
            Ok(Err(e)) => {
                let err = format!("Failed to buffer response for breakpoint: {e}");
                record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
                return Response::builder()
                    .status(StatusCode::BAD_GATEWAY)
                    .body(full_body(err))
                    .unwrap_or_else(|_| Response::new(full_body("Bad gateway")));
            }
            Err(_) => {
                let err = "Timed out buffering response for breakpoint".to_string();
                record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
                return Response::builder()
                    .status(StatusCode::GATEWAY_TIMEOUT)
                    .body(full_body(err))
                    .unwrap_or_else(|_| Response::new(full_body("Gateway timeout")));
            }
        };
        let mut out_status = status.as_u16();
        let mut out_headers = res_headers_list.clone();
        let mut rewritten = false;

        let res_enc = header_value(&res_headers_list, "content-encoding");
        let (dec_res, dec_trunc) = decompress_body(
            &raw_bytes[..raw_bytes.len().min(MAX_SINGLE_BODY_BYTES)],
            res_enc,
        );
        let hit = ProxyBreakpointHit {
            id: String::new(),
            flow_id,
            phase: "response".to_string(),
            method: method_str.clone(),
            url: url.clone(),
            status: Some(out_status),
            headers: res_headers_list.clone(),
            body_text: String::from_utf8_lossy(&dec_res).into_owned(),
            body_truncated: raw_bytes.len() > MAX_SINGLE_BODY_BYTES || dec_trunc,
            created_at_ms: chrono::Utc::now().timestamp_millis(),
        };

        if let Some(res) = await_breakpoint(&ctx, flow_id, hit).await {
            match res.action.as_str() {
                "abort" => {
                    let err = "Aborted at response breakpoint".to_string();
                    record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
                    return Response::builder()
                        .status(StatusCode::BAD_GATEWAY)
                        .body(full_body(err))
                        .unwrap_or_else(|_| Response::new(full_body("Aborted")));
                }
                "continue" => {
                    rewritten = true;
                    if let Some(new_st) = res.status
                        && (100..=599).contains(&new_st)
                    {
                        out_status = new_st;
                    }
                    let body_edited = res.body_text.is_some();
                    if let Some(new_body) = res.body_text {
                        raw_bytes = new_body.into_bytes();
                    }
                    if let Some(new_headers) = res.headers {
                        out_headers = new_headers
                            .into_iter()
                            .filter(|h| {
                                let l = h.name.to_ascii_lowercase();
                                !matches!(
                                    l.as_str(),
                                    "connection"
                                        | "keep-alive"
                                        | "transfer-encoding"
                                        | "content-length"
                                ) && !(body_edited && l == "content-encoding")
                            })
                            .collect();
                    } else if body_edited {
                        out_headers.retain(|h| {
                            !matches!(
                                h.name.to_ascii_lowercase().as_str(),
                                "content-encoding" | "content-length" | "transfer-encoding"
                            )
                        });
                    }
                }
                _ => {}
            }
        }

        if let Some(d) = compute_pacing_delay(raw_bytes.len(), down_kbps) {
            tokio::time::sleep(d).await;
        }
        let ct_out = short_mime(header_value(&out_headers, "content-type").unwrap_or(""));
        let res_size = raw_bytes.len() as u64;
        let res_trunc = raw_bytes.len() > MAX_SINGLE_BODY_BYTES;
        let captured = raw_bytes[..raw_bytes.len().min(MAX_SINGLE_BODY_BYTES)].to_vec();
        let mut store = ctx.store.lock().await;
        store.mutate_flow(flow_id, |f| {
            f.summary.status = Some(out_status);
            f.summary.content_type = ct_out;
            f.summary.res_size = res_size;
            f.summary.duration_ms = started_instant.elapsed().as_millis() as u64;
            f.summary.state = "done".to_string();
            if rewritten {
                f.summary.rewritten_by = Some("breakpoint".to_string());
            }
            f.res_headers = out_headers.clone();
            f.res_body = captured;
            f.res_truncated = res_trunc;
        });
        drop(store);
        ctx.notify.notify_one();

        let builder =
            append_safe_headers(Response::builder().status(out_status), &out_headers, true)
                .header("content-length", raw_bytes.len().to_string());
        return builder
            .body(full_body(raw_bytes))
            .unwrap_or_else(|_| Response::new(full_body("response error")));
    }

    // 使用 StreamBody 实现边转发给设备边 Tee 截断采集（支持大文件下载、SSE 流式、下行限速与停机中止）
    let mut incoming_body = resp.into_body();
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Frame<Bytes>, std::io::Error>>(16);
    let ctx_tee = Arc::clone(&ctx);
    let mut tee_shutdown = ctx.shutdown_rx.read().ok().and_then(|g| g.clone());
    tokio::spawn(async move {
        let mut captured = Vec::new();
        let mut total_res = 0u64;
        let mut res_truncated = false;
        let mut stream_err: Option<String> = None;
        let mut last_sse_flush = std::time::Instant::now();

        loop {
            let frame_opt = tokio::select! {
                _ = wait_shutdown(&mut tee_shutdown) => {
                    stream_err = Some("Proxy stopped".to_string());
                    break;
                }
                _ = tx.closed() => {
                    break;
                }
                f = incoming_body.frame() => f,
            };
            let Some(frame_res) = frame_opt else {
                break;
            };
            match frame_res {
                Ok(frame) => {
                    let mut chunk_len = 0usize;
                    if let Some(chunk) = frame.data_ref() {
                        chunk_len = chunk.len();
                        total_res = total_res.saturating_add(chunk.len() as u64);
                        if captured.len() < MAX_SINGLE_BODY_BYTES {
                            let rem = MAX_SINGLE_BODY_BYTES - captured.len();
                            let take = rem.min(chunk.len());
                            captured.extend_from_slice(&chunk[..take]);
                            if take < chunk.len() {
                                res_truncated = true;
                            }
                        } else {
                            res_truncated = true;
                        }
                        if is_sse && last_sse_flush.elapsed().as_millis() >= 180 {
                            last_sse_flush = std::time::Instant::now();
                            let snap = captured.clone();
                            let mut store = ctx_tee.store.lock().await;
                            store.mutate_flow(flow_id, |f| {
                                f.summary.res_size = total_res;
                                f.summary.duration_ms =
                                    started_instant.elapsed().as_millis() as u64;
                                f.res_body = snap;
                                f.res_truncated = res_truncated;
                            });
                            drop(store);
                            ctx_tee.notify.notify_one();
                        }
                    }
                    if let Some(d) = compute_pacing_delay(chunk_len, down_kbps) {
                        tokio::select! {
                            _ = wait_shutdown(&mut tee_shutdown) => {
                                stream_err = Some("Proxy stopped".to_string());
                                break;
                            }
                            _ = tx.closed() => {
                                break;
                            }
                            _ = tokio::time::sleep(d) => {}
                        }
                    }
                    if tx.send(Ok(frame)).await.is_err() {
                        break;
                    }
                }
                Err(e) => {
                    let msg = e.to_string();
                    stream_err = Some(msg.clone());
                    let _ = tx.send(Err(std::io::Error::other(msg))).await;
                    break;
                }
            }
        }

        let mut store = ctx_tee.store.lock().await;
        store.mutate_flow(flow_id, |f| {
            f.summary.res_size = total_res;
            f.summary.duration_ms = started_instant.elapsed().as_millis() as u64;
            if let Some(err) = stream_err {
                f.summary.state = "error".to_string();
                f.summary.error = Some(err);
            } else {
                f.summary.state = "done".to_string();
            }
            f.res_body = captured;
            f.res_truncated = res_truncated;
        });
        drop(store);
        ctx_tee.notify.notify_one();
    });

    let body = MpscFrameBody { rx }.boxed();
    let mut builder = Response::builder().status(status);
    for (k, v) in res_headers_raw.iter() {
        if k.as_str().eq_ignore_ascii_case("connection")
            || k.as_str().eq_ignore_ascii_case("keep-alive")
            || k.as_str().eq_ignore_ascii_case("transfer-encoding")
        {
            continue;
        }
        builder = builder.header(k, v);
    }
    builder
        .body(body)
        .unwrap_or_else(|_| Response::new(full_body("response error")))
}

/// 将 `mpsc::Receiver` 直接实现为 `hyper::body::Body`（无需额外 `futures-core` 依赖）。
struct MpscFrameBody {
    rx: tokio::sync::mpsc::Receiver<Result<Frame<Bytes>, std::io::Error>>,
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
async fn send_http1_upstream<IO>(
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

/// 处理 `CONNECT host:port` 隧道（透传或 MITM 动态证书解密）。
async fn handle_connect_tunnel(
    req: Request<Incoming>,
    ctx: Arc<ProxySharedCtx>,
) -> Response<ProxyBody> {
    let authority = req.uri().authority().map(|a| a.as_str()).unwrap_or("");
    let (host, port) = split_host_port(authority, 443);
    if host.is_empty() {
        return Response::builder()
            .status(StatusCode::BAD_REQUEST)
            .body(full_body("Invalid CONNECT target"))
            .unwrap_or_else(|_| Response::new(full_body("Bad CONNECT")));
    }

    if is_self_target(&ctx, &host, port) {
        return Response::builder()
            .status(StatusCode::FORBIDDEN)
            .body(full_body("Blocked self-proxy loop to listening port"))
            .unwrap_or_else(|_| Response::new(full_body("Forbidden")));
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
    let host_is_ip = host_ip.is_some();
    if is_lan && (is_loopback_host(&host) || port == 5037 || host_ip.is_some_and(is_link_local_ip))
    {
        return Response::builder()
            .status(StatusCode::FORBIDDEN)
            .body(full_body(format!(
                "LAN mode blocks forwarding to loopback or ADB port ({host}:{port})"
            )))
            .unwrap_or_else(|_| Response::new(full_body("Forbidden")));
    }

    let Ok(tunnel_permit) = Arc::clone(&ctx.tunnel_sem).try_acquire_owned() else {
        return Response::builder()
            .status(StatusCode::SERVICE_UNAVAILABLE)
            .body(full_body("Too many concurrent connections"))
            .unwrap_or_else(|_| Response::new(full_body("Busy")));
    };

    let decrypt = ctx
        .ssl_policy
        .read()
        .map(|p| should_decrypt_host(&host, &p))
        .unwrap_or(true);

    // 明确的域名透传模式：先完成上游拨号校验，避免策略拦截或上游不可达时仍向客户端返回 200 OK
    let pre_dialed_passthrough = if !decrypt && !host_is_ip {
        let started = std::time::Instant::now();
        match dial_upstream_tcp(&ctx, &host, port).await {
            Ok(up) => Some((up, started)),
            Err(err) => {
                let mut store = ctx.store.lock().await;
                let flow_id = store.insert_flow(CapturedFlow {
                    summary: ProxyFlowSummary {
                        id: 0,
                        started_at_ms: chrono::Utc::now().timestamp_millis(),
                        duration_ms: started.elapsed().as_millis() as u64,
                        method: "CONNECT".to_string(),
                        scheme: "tunnel".to_string(),
                        host: host.clone(),
                        port,
                        path: format!("{host}:{port}"),
                        url: format!("tunnel://{host}:{port}"),
                        status: None,
                        content_type: "SSL Passthrough".to_string(),
                        req_size: 0,
                        res_size: 0,
                        state: "error".to_string(),
                        error: Some(err.clone()),
                        tls_handshake_failed: false,
                        ws_frame_count: 0,
                        is_sse: false,
                        rewritten_by: None,
                        decrypted: false,
                        decrypt_status: None,
                        decrypt_label: None,
                    },
                    req_headers: Vec::new(),
                    res_headers: Vec::new(),
                    req_body: Vec::new(),
                    req_truncated: false,
                    res_body: Vec::new(),
                    res_truncated: false,
                    ws_frames: Vec::new(),
                    decrypt_ctx: None,
                    decrypted_cache: None,
                    estimated_bytes: 0,
                });
                let _ = flow_id;
                drop(store);
                ctx.notify.notify_one();
                return Response::builder()
                    .status(StatusCode::BAD_GATEWAY)
                    .body(full_body(err))
                    .unwrap_or_else(|_| Response::new(full_body("Bad gateway")));
            }
        }
    } else {
        None
    };

    let upgrade = hyper::upgrade::on(req);
    let mut tunnel_shutdown = ctx.shutdown_rx.read().ok().and_then(|g| g.clone());

    tokio::spawn(async move {
        let _permit = tunnel_permit;
        let Ok(upgraded) = upgrade.await else {
            return;
        };
        let mut client_io = TokioIo::new(upgraded);

        if let Some((mut up, started)) = pre_dialed_passthrough {
            let flow_id = {
                let mut store = ctx.store.lock().await;
                store.insert_flow(CapturedFlow {
                    summary: ProxyFlowSummary {
                        id: 0,
                        started_at_ms: chrono::Utc::now().timestamp_millis(),
                        duration_ms: 0,
                        method: "CONNECT".to_string(),
                        scheme: "tunnel".to_string(),
                        host: host.clone(),
                        port,
                        path: format!("{host}:{port}"),
                        url: format!("tunnel://{host}:{port}"),
                        status: Some(200),
                        content_type: "SSL Passthrough".to_string(),
                        req_size: 0,
                        res_size: 0,
                        state: "active".to_string(),
                        error: None,
                        tls_handshake_failed: false,
                        ws_frame_count: 0,
                        is_sse: false,
                        rewritten_by: None,
                        decrypted: false,
                        decrypt_status: None,
                        decrypt_label: None,
                    },
                    req_headers: Vec::new(),
                    res_headers: Vec::new(),
                    req_body: Vec::new(),
                    req_truncated: false,
                    res_body: Vec::new(),
                    res_truncated: false,
                    ws_frames: Vec::new(),
                    decrypt_ctx: None,
                    decrypted_cache: None,
                    estimated_bytes: 0,
                })
            };
            ctx.notify.notify_one();
            let (sent, recv) = tokio::select! {
                _ = wait_shutdown(&mut tunnel_shutdown) => (0, 0),
                res = tokio::io::copy_bidirectional(&mut client_io, &mut up) => res.unwrap_or((0, 0)),
            };
            let mut store = ctx.store.lock().await;
            store.mutate_flow(flow_id, |f| {
                f.summary.req_size = sent;
                f.summary.res_size = recv;
                f.summary.duration_ms = started.elapsed().as_millis() as u64;
                f.summary.state = "done".to_string();
            });
            drop(store);
            ctx.notify.notify_one();
            return;
        }

        // 共享握手截止时间，防止慢速客户端长期占用隧道
        let deadline =
            tokio::time::Instant::now() + std::time::Duration::from_secs(MAX_CONNECT_TIMEOUT_SECS);

        // IP 目标先预读 ClientHello 提取 SNI，再按真实域名复判 SSL 透传/解密策略，避免 DoH/Cronet 场景绕过策略
        let mitm_io = if host_is_ip {
            let (peeked, peeked_sni) =
                match peek_tls_client_hello(&mut client_io, deadline, &mut tunnel_shutdown).await {
                    Ok(v) => v,
                    Err(err_msg) => {
                        if err_msg != "Proxy stopped" {
                            let mut store = ctx.store.lock().await;
                            store.insert_flow(make_tls_error_flow(&host, port, err_msg));
                            drop(store);
                            ctx.notify.notify_one();
                        }
                        return;
                    }
                };
            let policy_host = peeked_sni.as_deref().unwrap_or(&host);
            let decrypt_for_sni = ctx
                .ssl_policy
                .read()
                .map(|p| should_decrypt_host(policy_host, &p))
                .unwrap_or(true);
            if !decrypt_for_sni {
                let display_host = policy_host.to_string();
                let started = std::time::Instant::now();
                let flow_id = {
                    let mut store = ctx.store.lock().await;
                    store.insert_flow(CapturedFlow {
                        summary: ProxyFlowSummary {
                            id: 0,
                            started_at_ms: chrono::Utc::now().timestamp_millis(),
                            duration_ms: 0,
                            method: "CONNECT".to_string(),
                            scheme: "tunnel".to_string(),
                            host: display_host.clone(),
                            port,
                            path: format!("{display_host}:{port}"),
                            url: format!("tunnel://{display_host}:{port}"),
                            status: Some(200),
                            content_type: "SSL Passthrough".to_string(),
                            req_size: 0,
                            res_size: 0,
                            state: "active".to_string(),
                            error: None,
                            tls_handshake_failed: false,
                            ws_frame_count: 0,
                            is_sse: false,
                            rewritten_by: None,
                            decrypted: false,
                            decrypt_status: None,
                            decrypt_label: None,
                        },
                        req_headers: Vec::new(),
                        res_headers: Vec::new(),
                        req_body: Vec::new(),
                        req_truncated: false,
                        res_body: Vec::new(),
                        res_truncated: false,
                        ws_frames: Vec::new(),
                        decrypt_ctx: None,
                        decrypted_cache: None,
                        estimated_bytes: 0,
                    })
                };
                ctx.notify.notify_one();
                match dial_upstream_tcp(&ctx, &host, port).await {
                    Ok(mut up) => {
                        if !peeked.is_empty() && up.write_all(&peeked).await.is_err() {
                            record_flow_error(
                                &ctx,
                                flow_id,
                                started,
                                "Failed to replay ClientHello to upstream".to_string(),
                                false,
                            )
                            .await;
                            return;
                        }
                        let (sent, recv) = tokio::select! {
                            _ = wait_shutdown(&mut tunnel_shutdown) => (0, 0),
                            res = tokio::io::copy_bidirectional(&mut client_io, &mut up) => res.unwrap_or((0, 0)),
                        };
                        let mut store = ctx.store.lock().await;
                        store.mutate_flow(flow_id, |f| {
                            f.summary.req_size = sent.saturating_add(peeked.len() as u64);
                            f.summary.res_size = recv;
                            f.summary.duration_ms = started.elapsed().as_millis() as u64;
                            f.summary.state = "done".to_string();
                        });
                        drop(store);
                        ctx.notify.notify_one();
                    }
                    Err(err) => {
                        record_flow_error(&ctx, flow_id, started, err, false).await;
                    }
                }
                return;
            }
            PrefixedIo::new(peeked, client_io)
        } else {
            PrefixedIo::new(Vec::new(), client_io)
        };

        let start_hello = tokio::select! {
            _ = wait_shutdown(&mut tunnel_shutdown) => return,
            r = tokio::time::timeout_at(
                deadline,
                LazyConfigAcceptor::new(rustls::server::Acceptor::default(), mitm_io),
            ) => r,
        };
        let start_hello = match start_hello {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => {
                let err_msg = format!(
                    "TLS ClientHello read failed ({e}). Client may not speak TLS on this tunnel."
                );
                let mut store = ctx.store.lock().await;
                store.insert_flow(make_tls_error_flow(&host, port, err_msg));
                drop(store);
                ctx.notify.notify_one();
                return;
            }
            Err(_) => {
                let mut store = ctx.store.lock().await;
                store.insert_flow(make_tls_error_flow(
                    &host,
                    port,
                    "TLS ClientHello timed out".to_string(),
                ));
                drop(store);
                ctx.notify.notify_one();
                return;
            }
        };
        let sni = start_hello
            .client_hello()
            .server_name()
            .map(str::to_ascii_lowercase)
            .filter(|s| !s.is_empty());
        let host_is_ip = host
            .trim_matches(|c| c == '[' || c == ']')
            .parse::<std::net::IpAddr>()
            .is_ok();
        // 目标为 IP 且客户端携带 SNI 时，以 SNI 作为有效主机名（证书 SAN 与上游 TLS 校验均需域名）
        let effective_host = match (&sni, host_is_ip) {
            (Some(s), true) => s.clone(),
            _ => host.clone(),
        };
        let server_cfg = match ctx.ca.sign_leaf_for_host_and_sni(&host, sni.as_deref()) {
            Ok(c) => c,
            Err(err) => {
                let mut store = ctx.store.lock().await;
                store.insert_flow(make_tls_error_flow(&effective_host, port, err));
                drop(store);
                ctx.notify.notify_one();
                return;
            }
        };
        let tls_stream = tokio::select! {
            _ = wait_shutdown(&mut tunnel_shutdown) => return,
            r = tokio::time::timeout_at(deadline, start_hello.into_stream(server_cfg)) => r,
        };
        let tls_stream = match tls_stream {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => {
                let err_msg = format!(
                    "TLS handshake rejected by client ({e}). App may not trust User CA or uses SSL Pinning."
                );
                let mut store = ctx.store.lock().await;
                store.insert_flow(make_tls_error_flow(&effective_host, port, err_msg));
                drop(store);
                ctx.notify.notify_one();
                return;
            }
            Err(_) => {
                let mut store = ctx.store.lock().await;
                store.insert_flow(make_tls_error_flow(
                    &effective_host,
                    port,
                    "TLS handshake timed out".to_string(),
                ));
                drop(store);
                ctx.notify.notify_one();
                return;
            }
        };

        let ctx_inner = Arc::clone(&ctx);
        let h_clone = effective_host.clone();
        let svc = service_fn(move |inner_req| {
            let ctx_c = Arc::clone(&ctx_inner);
            let h = h_clone.clone();
            async move {
                Ok::<_, Infallible>(
                    handle_proxy_request_boxed(inner_req, ctx_c, "https", Some(h), Some(port))
                        .await,
                )
            }
        });
        tokio::select! {
            _ = wait_shutdown(&mut tunnel_shutdown) => {}
            _ = server_http1::Builder::new()
                .preserve_header_case(true)
                .title_case_headers(false)
                .serve_connection(TokioIo::new(tls_stream), svc)
                .with_upgrades() => {}
        }
    });

    Response::builder()
        .status(StatusCode::OK)
        .body(full_body(Bytes::new()))
        .unwrap_or_else(|_| Response::new(full_body(Bytes::new())))
}

/// 处理 `ws://` / `wss://` WebSocket 升级与双向帧窥探中继。
async fn handle_websocket_upgrade(
    req: Request<Incoming>,
    ctx: Arc<ProxySharedCtx>,
    http_scheme: &str,
    host: &str,
    port: u16,
    path_and_query: &str,
) -> Response<ProxyBody> {
    let ws_scheme = if http_scheme == "https" { "wss" } else { "ws" };
    let url = format_full_url(ws_scheme, host, port, path_and_query);
    let req_headers_raw = req.headers().clone();
    let req_headers_list = extract_headers(&req_headers_raw);
    let started_at_ms = chrono::Utc::now().timestamp_millis();
    let started = std::time::Instant::now();

    let flow_id = {
        let mut store = ctx.store.lock().await;
        store.insert_flow(CapturedFlow {
            summary: ProxyFlowSummary {
                id: 0,
                started_at_ms,
                duration_ms: 0,
                method: "GET".to_string(),
                scheme: ws_scheme.to_string(),
                host: host.to_string(),
                port,
                path: path_and_query.to_string(),
                url,
                status: None,
                content_type: "websocket".to_string(),
                req_size: 0,
                res_size: 0,
                state: "pending".to_string(),
                error: None,
                tls_handshake_failed: false,
                ws_frame_count: 0,
                is_sse: false,
                rewritten_by: None,
                decrypted: false,
                decrypt_status: None,
                decrypt_label: None,
            },
            req_headers: req_headers_list,
            res_headers: Vec::new(),
            req_body: Vec::new(),
            req_truncated: false,
            res_body: Vec::new(),
            res_truncated: false,
            ws_frames: Vec::new(),
            decrypt_ctx: None,
            decrypted_cache: None,
            estimated_bytes: 0,
        })
    };
    ctx.notify.notify_one();

    // 拨号上游并发送原始 HTTP/1.1 Upgrade 请求
    let tcp = match dial_upstream_tcp(&ctx, host, port).await {
        Ok(s) => s,
        Err(err) => {
            record_flow_error(&ctx, flow_id, started, err.clone(), false).await;
            return Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(full_body(err))
                .unwrap_or_else(|_| Response::new(full_body("Bad gateway")));
        }
    };

    let mut raw_req = format!("GET {path_and_query} HTTP/1.1\r\n");
    let mut has_host = false;
    for (k, v) in req_headers_raw.iter() {
        let lower = k.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "proxy-connection" | "proxy-authorization" | "content-length" | "transfer-encoding"
        ) {
            continue;
        }
        if lower == "host" {
            has_host = true;
        }
        raw_req.push_str(&format!(
            "{}: {}\r\n",
            k.as_str(),
            String::from_utf8_lossy(v.as_bytes())
        ));
    }
    if !has_host {
        let h_val = format_host_header(host, http_scheme, port);
        raw_req.push_str(&format!("Host: {h_val}\r\n"));
    }
    raw_req.push_str(&format!("{PROXY_LOOP_HEADER}: 1\r\n"));
    raw_req.push_str("\r\n");

    let upgrade = hyper::upgrade::on(req);

    if http_scheme == "https" {
        let connector = TlsConnector::from(Arc::clone(&ctx.upstream_tls));
        let sn = match ServerName::try_from(host.to_string()) {
            Ok(s) => s,
            Err(e) => {
                let err = format!("Invalid TLS host '{host}': {e}");
                record_flow_error(&ctx, flow_id, started, err.clone(), false).await;
                return Response::builder()
                    .status(StatusCode::BAD_GATEWAY)
                    .body(full_body(err))
                    .unwrap_or_else(|_| Response::new(full_body("Invalid TLS host")));
            }
        };
        let tls_timeout = std::time::Duration::from_secs(MAX_CONNECT_TIMEOUT_SECS);
        let up_tls = match tokio::time::timeout(tls_timeout, connector.connect(sn, tcp)).await {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => {
                let err = format!("Upstream WSS TLS failed: {e}");
                record_flow_error(&ctx, flow_id, started, err.clone(), false).await;
                return Response::builder()
                    .status(StatusCode::BAD_GATEWAY)
                    .body(full_body(err))
                    .unwrap_or_else(|_| Response::new(full_body("WSS error")));
            }
            Err(_) => {
                let err = "Upstream WSS TLS timeout".to_string();
                record_flow_error(&ctx, flow_id, started, err.clone(), false).await;
                return Response::builder()
                    .status(StatusCode::GATEWAY_TIMEOUT)
                    .body(full_body(err))
                    .unwrap_or_else(|_| Response::new(full_body("WSS timeout")));
            }
        };
        finish_ws_handshake_and_relay(up_tls, raw_req, upgrade, ctx, flow_id, started).await
    } else {
        finish_ws_handshake_and_relay(tcp, raw_req, upgrade, ctx, flow_id, started).await
    }
}

/// 完成上游 `101 Switching Protocols` 握手并返回升级响应，后台双向中继并嗅探 RFC 6455 帧。
async fn finish_ws_handshake_and_relay<IO>(
    mut up_io: IO,
    raw_req: String,
    client_upgrade: hyper::upgrade::OnUpgrade,
    ctx: Arc<ProxySharedCtx>,
    flow_id: u64,
    started: std::time::Instant,
) -> Response<ProxyBody>
where
    IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let deadline =
        tokio::time::Instant::now() + std::time::Duration::from_secs(MAX_CONNECT_TIMEOUT_SECS);
    match tokio::time::timeout_at(deadline, up_io.write_all(raw_req.as_bytes())).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            let err = format!("WS upgrade write failed: {e}");
            record_flow_error(&ctx, flow_id, started, err.clone(), false).await;
            return Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(full_body(err))
                .unwrap_or_else(|_| Response::new(full_body("WS error")));
        }
        Err(_) => {
            let err = "WS upgrade write timeout".to_string();
            record_flow_error(&ctx, flow_id, started, err.clone(), false).await;
            return Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(full_body(err))
                .unwrap_or_else(|_| Response::new(full_body("WS timeout")));
        }
    }

    let mut head_buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 1024];
    let header_end = loop {
        match tokio::time::timeout_at(deadline, up_io.read(&mut chunk)).await {
            Ok(Ok(0)) => {
                let err = "Upstream closed before WS 101".to_string();
                record_flow_error(&ctx, flow_id, started, err.clone(), false).await;
                return Response::builder()
                    .status(StatusCode::BAD_GATEWAY)
                    .body(full_body(err))
                    .unwrap_or_else(|_| Response::new(full_body("WS closed")));
            }
            Ok(Ok(n)) => {
                head_buf.extend_from_slice(&chunk[..n]);
                if let Some(pos) = head_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos;
                }
                if head_buf.len() > 16 * 1024 {
                    let err = "WS response header too large".to_string();
                    record_flow_error(&ctx, flow_id, started, err.clone(), false).await;
                    return Response::builder()
                        .status(StatusCode::BAD_GATEWAY)
                        .body(full_body(err))
                        .unwrap_or_else(|_| Response::new(full_body("WS header")));
                }
            }
            _ => {
                let err = "WS upgrade response timeout".to_string();
                record_flow_error(&ctx, flow_id, started, err.clone(), false).await;
                return Response::builder()
                    .status(StatusCode::BAD_GATEWAY)
                    .body(full_body(err))
                    .unwrap_or_else(|_| Response::new(full_body("WS timeout")));
            }
        }
    };

    let head_str = String::from_utf8_lossy(&head_buf[..header_end]);
    let leftover = head_buf[header_end + 4..].to_vec();
    let mut lines = head_str.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(502);

    let mut res_headers = Vec::new();
    let mut resp_builder = Response::builder().status(status_code);
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let kn = k.trim();
            let kv = v.trim();
            res_headers.push(ProxyHeaderPair {
                name: kn.to_string(),
                value: kv.to_string(),
            });
            if status_code != 101
                && matches!(
                    kn.to_ascii_lowercase().as_str(),
                    "content-length" | "transfer-encoding"
                )
            {
                continue;
            }
            if let (Ok(hn), Ok(hv)) = (
                http::header::HeaderName::from_bytes(kn.as_bytes()),
                HeaderValue::from_str(kv),
            ) {
                resp_builder = resp_builder.header(hn, hv);
            }
        }
    }

    if status_code == 101 {
        let Ok(ws_permit) = Arc::clone(&ctx.ws_sem).try_acquire_owned() else {
            record_flow_error(
                &ctx,
                flow_id,
                started,
                "Too many concurrent WebSocket connections".to_string(),
                false,
            )
            .await;
            return Response::builder()
                .status(StatusCode::SERVICE_UNAVAILABLE)
                .body(full_body("Too many concurrent connections"))
                .unwrap_or_else(|_| Response::new(full_body("Busy")));
        };
        {
            let mut store = ctx.store.lock().await;
            store.mutate_flow(flow_id, |f| {
                f.summary.status = Some(status_code);
                f.summary.state = "active".to_string();
                f.res_headers = res_headers;
            });
        }
        ctx.notify.notify_one();

        let mut ws_shutdown_s = ctx.shutdown_rx.read().ok().and_then(|g| g.clone());
        let mut ws_shutdown_r = ws_shutdown_s.clone();
        tokio::spawn(async move {
            let _permit = ws_permit;
            let Ok(upgraded) = client_upgrade.await else {
                record_flow_error(
                    &ctx,
                    flow_id,
                    started,
                    "Client WebSocket upgrade failed".to_string(),
                    false,
                )
                .await;
                return;
            };
            let mut client_io = TokioIo::new(upgraded);
            let mut send_tap = WsFrameTap::new("send");
            let mut recv_tap = WsFrameTap::new("recv");

            if !leftover.is_empty() {
                let mut frames = Vec::new();
                recv_tap.feed(&leftover, |f| frames.push(f));
                if !frames.is_empty() {
                    let mut store = ctx.store.lock().await;
                    for fr in frames {
                        store.append_ws_frame(flow_id, fr);
                    }
                    drop(store);
                    ctx.notify.notify_one();
                }
                if client_io.write_all(&leftover).await.is_err() {
                    record_flow_error(
                        &ctx,
                        flow_id,
                        started,
                        "Failed to forward initial WebSocket frames to client".to_string(),
                        false,
                    )
                    .await;
                    return;
                }
            }

            let (mut c_read, mut c_write) = tokio::io::split(client_io);
            let (mut u_read, mut u_write) = tokio::io::split(up_io);

            let ctx_s = Arc::clone(&ctx);
            let c2u = async move {
                let mut buf = vec![0u8; 16 * 1024];
                let mut total = 0u64;
                loop {
                    let read_res = tokio::select! {
                        _ = wait_shutdown(&mut ws_shutdown_s) => break,
                        r = c_read.read(&mut buf) => r,
                    };
                    let Ok(n) = read_res else {
                        break;
                    };
                    if n == 0 {
                        break;
                    }
                    total = total.saturating_add(n as u64);
                    let mut frames = Vec::new();
                    send_tap.feed(&buf[..n], |f| frames.push(f));
                    if !frames.is_empty() {
                        let mut store = ctx_s.store.lock().await;
                        for fr in frames {
                            store.append_ws_frame(flow_id, fr);
                        }
                        store.mutate_flow(flow_id, |f| {
                            f.summary.req_size = total;
                            f.summary.duration_ms = started.elapsed().as_millis() as u64;
                        });
                        drop(store);
                        ctx_s.notify.notify_one();
                    }
                    if u_write.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
                let _ = u_write.shutdown().await;
                total
            };

            let ctx_r = Arc::clone(&ctx);
            let u2c = async move {
                let mut buf = vec![0u8; 16 * 1024];
                let mut total = 0u64;
                loop {
                    let read_res = tokio::select! {
                        _ = wait_shutdown(&mut ws_shutdown_r) => break,
                        r = u_read.read(&mut buf) => r,
                    };
                    let Ok(n) = read_res else {
                        break;
                    };
                    if n == 0 {
                        break;
                    }
                    total = total.saturating_add(n as u64);
                    let mut frames = Vec::new();
                    recv_tap.feed(&buf[..n], |f| frames.push(f));
                    if !frames.is_empty() {
                        let mut store = ctx_r.store.lock().await;
                        for fr in frames {
                            store.append_ws_frame(flow_id, fr);
                        }
                        store.mutate_flow(flow_id, |f| {
                            f.summary.res_size = total;
                            f.summary.duration_ms = started.elapsed().as_millis() as u64;
                        });
                        drop(store);
                        ctx_r.notify.notify_one();
                    }
                    if c_write.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
                let _ = c_write.shutdown().await;
                total
            };

            let (sent, recv) = tokio::join!(c2u, u2c);
            let mut store = ctx.store.lock().await;
            store.mutate_flow(flow_id, |f| {
                f.summary.req_size = sent;
                f.summary.res_size = recv;
                f.summary.duration_ms = started.elapsed().as_millis() as u64;
                f.summary.state = "done".to_string();
            });
            drop(store);
            ctx.notify.notify_one();
        });

        resp_builder
            .body(full_body(Bytes::new()))
            .unwrap_or_else(|_| Response::new(full_body(Bytes::new())))
    } else {
        // 非 101 拒绝升级响应：按 Content-Length 或 EOF 补读完整错误响应体（受 MAX_SINGLE_BODY_BYTES 保护）
        let declared_len = header_value(&res_headers, "content-length")
            .and_then(|v| v.trim().parse::<usize>().ok());
        let mut body = leftover;
        let mut truncated = false;
        let want_more = match declared_len {
            Some(cl) => body.len() < cl.min(MAX_SINGLE_BODY_BYTES),
            None => body.len() < MAX_SINGLE_BODY_BYTES,
        };
        if want_more {
            let target_cap = declared_len
                .map(|cl| cl.min(MAX_SINGLE_BODY_BYTES))
                .unwrap_or(MAX_SINGLE_BODY_BYTES);
            let mut tmp = vec![0u8; 4096];
            while body.len() < target_cap {
                let remain = target_cap - body.len();
                let read_len = remain.min(tmp.len());
                match tokio::time::timeout_at(deadline, up_io.read(&mut tmp[..read_len])).await {
                    Ok(Ok(0)) => break,
                    Ok(Ok(n)) => body.extend_from_slice(&tmp[..n]),
                    _ => break,
                }
            }
            if let Some(cl) = declared_len
                && body.len() < cl
            {
                truncated = true;
            }
        } else if declared_len.is_some_and(|cl| cl > MAX_SINGLE_BODY_BYTES) {
            body.truncate(MAX_SINGLE_BODY_BYTES);
            truncated = true;
        }
        let res_size = body.len() as u64;
        let ct = short_mime(header_value(&res_headers, "content-type").unwrap_or(""));
        {
            let mut store = ctx.store.lock().await;
            store.mutate_flow(flow_id, |f| {
                f.summary.status = Some(status_code);
                f.summary.content_type = ct;
                f.summary.res_size = res_size;
                f.summary.duration_ms = started.elapsed().as_millis() as u64;
                f.summary.state = "done".to_string();
                f.res_headers = res_headers;
                f.res_body = body.clone();
                f.res_truncated = truncated;
            });
        }
        ctx.notify.notify_one();
        let len = body.len();
        resp_builder
            .header("content-length", len.to_string())
            .body(full_body(body))
            .unwrap_or_else(|_| Response::new(full_body(Bytes::new())))
    }
}

/// 拼装规范化 `Host` 请求头值（IPv6 自动加方括号，默认端口省略端口号）。
fn format_host_header(host: &str, scheme: &str, port: u16) -> String {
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
fn format_full_url(scheme: &str, host: &str, port: u16, path_and_query: &str) -> String {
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

/// 构造表示 TLS 握手失败的抓包记录条目。
fn make_tls_error_flow(host: &str, port: u16, error: String) -> CapturedFlow {
    CapturedFlow {
        summary: ProxyFlowSummary {
            id: 0,
            started_at_ms: chrono::Utc::now().timestamp_millis(),
            duration_ms: 0,
            method: "CONNECT".to_string(),
            scheme: "https".to_string(),
            host: host.to_string(),
            port,
            path: format!("{host}:{port}"),
            url: format!("https://{host}:{port}"),
            status: None,
            content_type: "TLS Error".to_string(),
            req_size: 0,
            res_size: 0,
            state: "error".to_string(),
            error: Some(error),
            tls_handshake_failed: true,
            ws_frame_count: 0,
            is_sse: false,
            rewritten_by: None,
            decrypted: false,
            decrypt_status: None,
            decrypt_label: None,
        },
        req_headers: Vec::new(),
        res_headers: Vec::new(),
        req_body: Vec::new(),
        req_truncated: false,
        res_body: Vec::new(),
        res_truncated: false,
        ws_frames: Vec::new(),
        decrypt_ctx: None,
        decrypted_cache: None,
        estimated_bytes: 0,
    }
}

/// 将指定流标记为错误态并记录耗时与 TLS 失败标识。
async fn record_flow_error(
    ctx: &ProxySharedCtx,
    flow_id: u64,
    started: std::time::Instant,
    err: String,
    tls_failed: bool,
) {
    let mut store = ctx.store.lock().await;
    store.mutate_flow(flow_id, |f| {
        f.summary.state = "error".to_string();
        f.summary.error = Some(err);
        f.summary.tls_handshake_failed = tls_failed;
        f.summary.duration_ms = started.elapsed().as_millis() as u64;
    });
    drop(store);
    ctx.notify.notify_one();
}

/// 将用户编辑后的头列表重建为 `HeaderMap`（正文改写时自动移除旧 `content-encoding`/`content-length`）。
fn build_header_map(headers: &[ProxyHeaderPair], strip_body_meta: bool) -> HeaderMap {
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

/// 挂起当前流等待用户在断点检查器中处理（超时后自动放行并返回 `None`）。
async fn await_breakpoint(
    ctx: &ProxySharedCtx,
    flow_id: u64,
    hit: ProxyBreakpointHit,
) -> Option<ProxyBreakpointResolution> {
    let (registered, rx) = ctx.breakpoints.register(hit).await;
    // 守卫在任意退出路径（含 future 被取消）同步清理断点条目并通知前端
    let _bp_guard = BreakpointGuard::new(
        Arc::clone(&ctx.breakpoints),
        registered.id.clone(),
        Some(Arc::clone(&ctx.notify)),
    );
    {
        let mut store = ctx.store.lock().await;
        store.mutate_flow(flow_id, |f| {
            f.summary.state = "paused".to_string();
        });
    }
    ctx.notify.notify_one();
    if let Some(ref cb) = ctx.on_breakpoint_hit {
        cb(registered);
    }

    match tokio::time::timeout(std::time::Duration::from_secs(BREAKPOINT_TIMEOUT_SECS), rx).await {
        Ok(Ok(res)) => Some(res),
        _ => None,
    }
}

/// 主动重放或手工构造发送一次 HTTP/HTTPS 请求，并将结果写入抓包缓冲（标记 `rewritten_by = "replay"`）。
pub async fn execute_replay_request(
    ctx: Arc<ProxySharedCtx>,
    req: ProxyReplayRequest,
) -> Result<u64, String> {
    let (scheme, host, port, path_and_query) = parse_http_url(&req.url)?;
    let method = Method::from_bytes(req.method.trim().as_bytes())
        .map_err(|_| format!("Invalid HTTP method: {}", req.method))?;
    let method_str = method.as_str().to_string();
    let url = format_full_url(&scheme, &host, port, &path_and_query);
    let body_bytes = Bytes::from(req.body.into_bytes());
    let req_headers_raw = build_header_map(&req.headers, true);
    let req_headers_list = extract_headers(&req_headers_raw);
    let started_at_ms = chrono::Utc::now().timestamp_millis();
    let started_instant = std::time::Instant::now();
    let req_size = body_bytes.len() as u64;
    let req_truncated = body_bytes.len() > MAX_SINGLE_BODY_BYTES;
    let captured_req = body_bytes[..body_bytes.len().min(MAX_SINGLE_BODY_BYTES)].to_vec();

    let flow_id = {
        let mut store = ctx.store.lock().await;
        store.insert_flow(CapturedFlow {
            summary: ProxyFlowSummary {
                id: 0,
                started_at_ms,
                duration_ms: 0,
                method: method_str,
                scheme: scheme.clone(),
                host: host.clone(),
                port,
                path: path_and_query.clone(),
                url,
                status: None,
                content_type: String::new(),
                req_size,
                res_size: 0,
                state: "pending".to_string(),
                error: None,
                tls_handshake_failed: false,
                ws_frame_count: 0,
                is_sse: false,
                rewritten_by: Some("replay".to_string()),
                decrypted: false,
                decrypt_status: None,
                decrypt_label: None,
            },
            req_headers: req_headers_list,
            res_headers: Vec::new(),
            req_body: captured_req,
            req_truncated,
            res_body: Vec::new(),
            res_truncated: false,
            ws_frames: Vec::new(),
            decrypt_ctx: None,
            decrypted_cache: None,
            estimated_bytes: 0,
        })
    };
    ctx.notify.notify_one();

    let tcp = match dial_upstream_tcp(&ctx, &host, port).await {
        Ok(s) => s,
        Err(err) => {
            record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
            return Err(err);
        }
    };

    let upstream_resp = if scheme == "https" {
        let connector = TlsConnector::from(Arc::clone(&ctx.upstream_tls));
        let sn = match ServerName::try_from(host.clone()) {
            Ok(s) => s,
            Err(e) => {
                let err = format!("Invalid TLS server name '{host}': {e}");
                record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
                return Err(err);
            }
        };
        let tls_timeout = std::time::Duration::from_secs(MAX_CONNECT_TIMEOUT_SECS);
        let tls_stream = match tokio::time::timeout(tls_timeout, connector.connect(sn, tcp)).await {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => {
                let err = format!("Upstream TLS failed ({host}): {e}");
                record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
                return Err(err);
            }
            Err(_) => {
                let err = format!("Upstream TLS timeout ({host})");
                record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
                return Err(err);
            }
        };
        send_http1_upstream(
            tls_stream,
            method,
            &host,
            port,
            &path_and_query,
            &req_headers_raw,
            body_bytes,
        )
        .await
    } else {
        send_http1_upstream(
            tcp,
            method,
            &host,
            port,
            &path_and_query,
            &req_headers_raw,
            body_bytes,
        )
        .await
    };

    let resp = match upstream_resp {
        Ok(r) => r,
        Err(err) => {
            record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
            return Err(err);
        }
    };

    let status = resp.status().as_u16();
    let res_headers_list = extract_headers(resp.headers());
    let ct_raw = header_value(&res_headers_list, "content-type").unwrap_or("");
    let content_type = short_mime(ct_raw);
    let raw_bytes = match tokio::time::timeout(
        std::time::Duration::from_secs(MAX_UPSTREAM_RESPONSE_TIMEOUT_SECS),
        collect_body_limited(resp.into_body(), MAX_REPLAY_RES_BODY_BYTES),
    )
    .await
    {
        Ok(Ok(b)) => b,
        Ok(Err(e)) => {
            let err = format!("Failed to read replay response body: {e}");
            record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
            return Err(err);
        }
        Err(_) => {
            let err = "Replay response body timed out".to_string();
            record_flow_error(&ctx, flow_id, started_instant, err.clone(), false).await;
            return Err(err);
        }
    };
    let res_size = raw_bytes.len() as u64;
    let res_trunc = raw_bytes.len() > MAX_SINGLE_BODY_BYTES;
    let captured_res = raw_bytes[..raw_bytes.len().min(MAX_SINGLE_BODY_BYTES)].to_vec();

    let mut store = ctx.store.lock().await;
    store.mutate_flow(flow_id, |f| {
        f.summary.status = Some(status);
        f.summary.content_type = content_type;
        f.summary.res_size = res_size;
        f.summary.duration_ms = started_instant.elapsed().as_millis() as u64;
        f.summary.state = "done".to_string();
        f.res_headers = res_headers_list;
        f.res_body = captured_res;
        f.res_truncated = res_trunc;
    });
    drop(store);
    ctx.notify.notify_one();

    Ok(flow_id)
}

/// 构造共享代理上下文（由调用方传入已异步缓存的 `upstream_tls` 与敏感 `blocked_dirs` 列表）。
#[allow(clippy::too_many_arguments)]
pub fn create_shared_ctx(
    ca: Arc<ProxyCaAuthority>,
    blocked_dirs: Vec<PathBuf>,
    upstream_tls: Arc<rustls::ClientConfig>,
    store: Arc<Mutex<ProxyFlowStore>>,
    notify: Arc<Notify>,
    ssl_policy: ProxySslPolicy,
    upstream: ProxyUpstreamConfig,
    debug_config: ProxyDebugConfig,
    breakpoints: Arc<BreakpointHub>,
    on_breakpoint_hit: Option<BreakpointHitCallback>,
) -> Arc<ProxySharedCtx> {
    Arc::new(ProxySharedCtx {
        ca,
        blocked_dirs,
        upstream_tls,
        store,
        notify,
        ssl_policy: RwLock::new(ssl_policy),
        upstream: RwLock::new(upstream),
        debug_config: RwLock::new(debug_config),
        breakpoints,
        on_breakpoint_hit,
        resolved_sys_proxy: RwLock::new(None),
        listen_info: RwLock::new(None),
        shutdown_rx: RwLock::new(None),
        conn_sem: Arc::new(Semaphore::new(MAX_CONCURRENT_CONNS)),
        tunnel_sem: Arc::new(Semaphore::new(MAX_CONCURRENT_CONNS)),
        ws_sem: Arc::new(Semaphore::new(MAX_CONCURRENT_CONNS)),
    })
}

/// 快速探测本机首选局域网 IPv4 地址（LAN 模式展示用）。
pub fn detect_primary_lan_ip() -> Option<String> {
    crate::net_utils::detect_host_lan_ip(None)
}
