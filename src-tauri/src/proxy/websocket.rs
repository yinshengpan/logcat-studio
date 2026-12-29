//! RFC 6455 WebSocket 透明升级握手与双向帧嗅探中继。

use super::server::{
    MAX_CONNECT_TIMEOUT_SECS, PROXY_LOOP_HEADER, ProxyBody, ProxySharedCtx, record_flow_error,
};
use super::store::{CapturedFlow, MAX_SINGLE_BODY_BYTES, header_value, short_mime};
use super::upstream::{
    dial_upstream_tcp, extract_headers, format_full_url, format_host_header, full_body,
    wait_shutdown,
};
use super::ws::WsFrameTap;
use crate::models::{ProxyFlowSummary, ProxyHeaderPair};
use bytes::Bytes;
use http::{HeaderValue, Request, Response, StatusCode};
use hyper::body::Incoming;
use hyper_util::rt::TokioIo;
use rustls_pki_types::ServerName;
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio_rustls::TlsConnector;

/// 处理 `ws://` / `wss://` WebSocket 升级与双向帧窥探中继。
pub(super) async fn handle_websocket_upgrade(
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
