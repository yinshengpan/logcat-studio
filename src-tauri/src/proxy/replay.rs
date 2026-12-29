//! 单条抓包请求的重放执行器（支持 HTTP/HTTPS 与上游代理串联）。

use super::rules::parse_http_url;
use super::server::{
    MAX_CONNECT_TIMEOUT_SECS, MAX_REPLAY_RES_BODY_BYTES, MAX_UPSTREAM_RESPONSE_TIMEOUT_SECS,
    ProxySharedCtx, record_flow_error,
};
use super::store::{CapturedFlow, MAX_SINGLE_BODY_BYTES, header_value, short_mime};
use super::upstream::{
    build_header_map, collect_body_limited, dial_upstream_tcp, extract_headers, format_full_url,
    send_http1_upstream,
};
use crate::models::{ProxyFlowSummary, ProxyReplayRequest};
use bytes::Bytes;
use http::Method;
use rustls_pki_types::ServerName;
use std::sync::Arc;
use tokio_rustls::TlsConnector;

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
    let mut req_headers_raw = build_header_map(&req.headers, true);
    let debug_cfg = ctx
        .debug_config
        .read()
        .ok()
        .map(|g| g.clone())
        .unwrap_or_default();
    super::decrypt::strip_configured_debug_headers(
        &debug_cfg.decrypt_rules,
        &mut req_headers_raw,
        None,
    );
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
