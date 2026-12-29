//! 基于 `hyper` 1.x + `tokio-rustls` 的异步 HTTP/1.1、HTTPS MITM、WebSocket 与 SSE 抓包代理核心。
//!
//! 辅助子模块：
//! - [`super::tls_peek`]：ClientHello 窥探、SNI 提取、防回环与 SSL 解密策略；
//! - [`super::upstream`]：上游拨号、二级代理串联、限量读取与 Header 工具；
//! - [`super::websocket`]：RFC 6455 WebSocket 升级与双向帧中继；
//! - [`super::replay`]：请求重放执行器。

use super::ca::ProxyCaAuthority;
use super::decrypt::{extract_and_strip_decrypt_context, strip_configured_debug_headers};
use super::rules::{
    BREAKPOINT_TIMEOUT_SECS, BreakpointGuard, BreakpointHub, build_map_local_payload,
    compute_pacing_delay, find_matching_breakpoint_rule, find_matching_rewrite_rule,
    parse_http_url, rewrite_target_url, should_drop_packet,
};
use super::store::{
    CapturedFlow, MAX_SINGLE_BODY_BYTES, ProxyFlowStore, decompress_body, header_value, short_mime,
};
use super::tls_peek::{PrefixedIo, is_self_target, peek_tls_client_hello};
use super::upstream::{
    MpscFrameBody, append_safe_headers, build_header_map, collect_body_limited, dial_upstream_tcp,
    extract_headers, format_full_url, format_host_header, full_body, send_http1_upstream,
    split_host_port, wait_shutdown,
};
use super::websocket::handle_websocket_upgrade;
use crate::models::{
    ProxyBreakpointHit, ProxyBreakpointResolution, ProxyDebugConfig, ProxyFlowSummary,
    ProxyHeaderPair, ProxySslPolicy, ProxyUpstreamConfig,
};
use crate::net_utils::{is_link_local_ip, is_loopback_host};
use bytes::Bytes;
use http::{HeaderValue, Method, Request, Response, StatusCode};
use http_body_util::BodyExt;
use http_body_util::combinators::BoxBody;
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use rustls_pki_types::ServerName;
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, Notify, Semaphore, watch};
use tokio_rustls::{LazyConfigAcceptor, TlsConnector};

pub use super::replay::execute_replay_request;
#[cfg(test)]
pub(crate) use super::tls_peek::extract_sni_from_client_hello;
pub use super::tls_peek::{host_matches_pattern, should_decrypt_host};

const MAX_CONCURRENT_CONNS: usize = 256;
pub(super) const MAX_CONNECT_TIMEOUT_SECS: u64 = 15;
pub(super) const MAX_UPSTREAM_RESPONSE_TIMEOUT_SECS: u64 = 60;
const MAX_PROXY_REQ_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_BP_RES_BODY_BYTES: usize = 16 * 1024 * 1024;
pub(super) const MAX_REPLAY_RES_BODY_BYTES: usize = 16 * 1024 * 1024;
pub(super) const PROXY_LOOP_HEADER: &str = "x-logcat-studio-loop";

pub(super) type ProxyBody = BoxBody<Bytes, std::io::Error>;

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
            .timer(hyper_util::rt::TokioTimer::new())
            .preserve_header_case(true)
            .title_case_headers(false)
            .header_read_timeout(std::time::Duration::from_secs(15))
            .serve_connection(io, svc)
            .with_upgrades() => res.map_err(|e| e.to_string()),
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

    // 读取当前主动调试规则快照（不跨 .await 持锁），确保 WebSocket 升级与普通 HTTP 请求均强制剥离解密调试头
    let debug_cfg = ctx
        .debug_config
        .read()
        .ok()
        .map(|g| g.clone())
        .unwrap_or_default();
    let mut req_headers_raw = req_headers_raw;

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
        strip_configured_debug_headers(&debug_cfg.decrypt_rules, &mut req_headers_raw, None);
        return handle_websocket_upgrade(
            req,
            req_headers_raw,
            ctx,
            default_scheme,
            &host,
            port,
            &path_and_query,
        )
        .await;
    }

    let scheme = default_scheme;
    let mut url = format_full_url(scheme, &host, port, &path_and_query);
    let mut method_str = req.method().as_str().to_string();
    let mut method = req.method().clone();
    let started_at_ms = chrono::Utc::now().timestamp_millis();
    let started_instant = std::time::Instant::now();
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

    // 读取请求体（受 32 MiB 上限与超时保护防 Slowloris/OOM，抓包缓冲截断至 2 MiB）
    let mut body_bytes = match tokio::time::timeout(
        std::time::Duration::from_secs(MAX_UPSTREAM_RESPONSE_TIMEOUT_SECS),
        collect_body_limited(req.into_body(), MAX_PROXY_REQ_BODY_BYTES),
    )
    .await
    {
        Ok(Ok(b)) => b,
        Ok(Err(e)) => {
            return Response::builder()
                .status(StatusCode::PAYLOAD_TOO_LARGE)
                .body(full_body(format!("Failed to read request body: {e}")))
                .unwrap_or_else(|_| Response::new(full_body("Payload too large")));
        }
        Err(_) => {
            return Response::builder()
                .status(StatusCode::REQUEST_TIMEOUT)
                .body(full_body("Request body read timed out"))
                .unwrap_or_else(|_| Response::new(full_body("Request timeout")));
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
                    }
                    // 断点编辑后再次强制剥离配置了 strip_header 的解密调试头，防止手动填回泄漏至上游
                    strip_configured_debug_headers(
                        &debug_cfg.decrypt_rules,
                        &mut req_headers_raw,
                        None,
                    );
                    req_headers_list = extract_headers(&req_headers_raw);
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
        let server_cfg = if let Some(cached) = ctx.ca.get_cached_leaf(&host, sni.as_deref()) {
            cached
        } else {
            let ca = Arc::clone(&ctx.ca);
            let host_c = host.clone();
            let sni_c = sni.clone();
            match tokio::task::spawn_blocking(move || {
                ca.sign_leaf_for_host_and_sni(&host_c, sni_c.as_deref())
            })
            .await
            {
                Ok(Ok(c)) => c,
                Ok(Err(err)) => {
                    let mut store = ctx.store.lock().await;
                    store.insert_flow(make_tls_error_flow(&effective_host, port, err));
                    drop(store);
                    ctx.notify.notify_one();
                    return;
                }
                Err(e) => {
                    let mut store = ctx.store.lock().await;
                    store.insert_flow(make_tls_error_flow(
                        &effective_host,
                        port,
                        format!("TLS leaf signing task failed: {e}"),
                    ));
                    drop(store);
                    ctx.notify.notify_one();
                    return;
                }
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
                .timer(hyper_util::rt::TokioTimer::new())
                .preserve_header_case(true)
                .title_case_headers(false)
                .header_read_timeout(std::time::Duration::from_secs(15))
                .serve_connection(TokioIo::new(tls_stream), svc)
                .with_upgrades() => {}
        }
    });

    Response::builder()
        .status(StatusCode::OK)
        .body(full_body(Bytes::new()))
        .unwrap_or_else(|_| Response::new(full_body(Bytes::new())))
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
pub(super) async fn record_flow_error(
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

#[allow(clippy::too_many_arguments)]
/// 构造共享代理上下文（由调用方传入已异步缓存的 `upstream_tls` 与敏感 `blocked_dirs` 列表）。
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
