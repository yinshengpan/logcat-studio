//! 网络抓包代理引擎单元测试与回环冒烟测试。

use super::ca::{compute_android_subject_hash_old, ensure_or_load_ca};
use super::har::{build_curl_command, export_flows_to_har};
use super::rules::{BreakpointHub, rewrite_target_url, url_matches_pattern};
use super::server::{
    create_shared_ctx, execute_replay_request, should_decrypt_host, start_proxy_server,
};
use super::store::{
    CapturedFlow, MAX_CAPTURE_FLOWS, MAX_DECOMPRESSED_BODY_BYTES, ProxyFlowStore,
    decode_body_for_display, decompress_body,
};
use super::ws::WsFrameTap;
use crate::models::{
    ProxyBreakpointResolution, ProxyBreakpointRule, ProxyDebugConfig, ProxyDecryptEnvelope,
    ProxyDecryptRule, ProxyFlowFilter, ProxyFlowSummary, ProxyHeaderPair, ProxyReplayRequest,
    ProxyRewriteRule, ProxySslPolicy, ProxyThrottleConfig, ProxyUpstreamConfig,
};
use flate2::Compression;
use flate2::write::{GzEncoder, ZlibEncoder};
use rustls_pki_types::{CertificateDer, ServerName};
use std::io::Write;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, Notify};
use tokio_rustls::TlsConnector;

fn make_temp_dir(tag: &str) -> std::path::PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("logcat_studio_proxy_{tag}_{nanos}"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn make_dummy_flow(
    method: &str,
    scheme: &str,
    host: &str,
    path: &str,
    status: Option<u16>,
    content_type: &str,
) -> CapturedFlow {
    CapturedFlow {
        summary: ProxyFlowSummary {
            id: 0,
            started_at_ms: 1_700_000_000_000,
            duration_ms: 42,
            method: method.to_string(),
            scheme: scheme.to_string(),
            host: host.to_string(),
            port: if scheme == "https" || scheme == "wss" {
                443
            } else {
                80
            },
            path: path.to_string(),
            url: format!("{scheme}://{host}{path}"),
            status,
            content_type: content_type.to_string(),
            req_size: 0,
            res_size: 0,
            state: "done".to_string(),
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
    }
}

fn encode_ws_frame(opcode: u8, payload: &[u8], mask: Option<[u8; 4]>) -> Vec<u8> {
    let mut out = vec![0x80 | opcode];
    let mask_bit = if mask.is_some() { 0x80 } else { 0x00 };
    if payload.len() < 126 {
        out.push(mask_bit | payload.len() as u8);
    } else if payload.len() <= u16::MAX as usize {
        out.push(mask_bit | 126);
        out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        out.push(mask_bit | 127);
        out.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    if let Some(m) = mask {
        out.extend_from_slice(&m);
        for (i, &b) in payload.iter().enumerate() {
            out.push(b ^ m[i % 4]);
        }
    } else {
        out.extend_from_slice(payload);
    }
    out
}

#[test]
fn test_subject_hash_old_and_truncated_der() {
    let dir = make_temp_dir("hash");
    let ca = ensure_or_load_ca(&dir, true).unwrap();
    assert_eq!(ca.subject_hash_old.len(), 8);
    assert!(
        ca.subject_hash_old
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    );
    assert_eq!(compute_android_subject_hash_old(&[]), None);
    assert_eq!(compute_android_subject_hash_old(&[0x30, 0x05, 0x01]), None);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_ca_reload_preserves_identity_and_validates_tls_chain() {
    let dir = make_temp_dir("ca_reload");
    let ca1 = ensure_or_load_ca(&dir, true).unwrap();
    let orig_pem = ca1.cert_pem.clone();
    let orig_der = ca1.cert_der.clone();
    let orig_hash = ca1.subject_hash_old.clone();
    let orig_fp = ca1.fingerprint.clone();

    // 重新从磁盘加载，验证 PEM/DER/hash/指纹完全一致
    let ca2 = ensure_or_load_ca(&dir, false).unwrap();
    assert_eq!(ca2.cert_pem, orig_pem);
    assert_eq!(ca2.cert_der, orig_der);
    assert_eq!(ca2.subject_hash_old, orig_hash);
    assert_eq!(ca2.fingerprint, orig_fp);

    // 验证 DNS 与 IPv4 SAN 叶子证书均可签发
    let _ = ca2.sign_leaf_for_host("127.0.0.1").unwrap();
    let sni_cfg = ca2
        .sign_leaf_for_host_and_sni("203.0.113.7", Some("api.example.org"))
        .unwrap();
    let leaf_server_cfg = ca2.sign_leaf_for_host("api.example.com").unwrap();

    // 用最初生成的 disk CA DER 建立 rustls 客户端信任库，验证重载 CA 签发的叶子证书能通过完整 TLS 握手
    let mut root_store = rustls::RootCertStore::empty();
    root_store.add(CertificateDer::from(orig_der)).unwrap();
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let client_cfg = Arc::new(
        rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(root_store)
            .with_no_client_auth(),
    );

    let (client_io, server_io) = tokio::io::duplex(16 * 1024);
    let acceptor = tokio_rustls::TlsAcceptor::from(leaf_server_cfg);
    let connector = TlsConnector::from(client_cfg);
    let sn = ServerName::try_from("api.example.com".to_string()).unwrap();

    let server_task = tokio::spawn(async move {
        let mut s = acceptor.accept(server_io).await.unwrap();
        let mut buf = [0u8; 4];
        s.read_exact(&mut buf).await.unwrap();
        s.write_all(&buf).await.unwrap();
    });

    let mut c = connector.connect(sn, client_io).await.unwrap();
    c.write_all(b"ping").await.unwrap();
    let mut reply = [0u8; 4];
    c.read_exact(&mut reply).await.unwrap();
    assert_eq!(&reply, b"ping");
    server_task.await.unwrap();

    // IP 目标 + SNI 域名：证书 SAN 须覆盖 SNI，客户端按域名校验应通过
    let mut roots2 = rustls::RootCertStore::empty();
    roots2
        .add(CertificateDer::from(ca2.cert_der.clone()))
        .unwrap();
    let client_cfg2 = Arc::new(
        rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots2)
        .with_no_client_auth(),
    );
    let (c2, s2) = tokio::io::duplex(16 * 1024);
    let acceptor2 = tokio_rustls::TlsAcceptor::from(sni_cfg);
    let task2 = tokio::spawn(async move {
        let mut s = acceptor2.accept(s2).await.unwrap();
        s.write_all(b"ok").await.unwrap();
        s.flush().await.unwrap();
    });
    let sn2 = ServerName::try_from("api.example.org".to_string()).unwrap();
    let mut cc = TlsConnector::from(client_cfg2)
        .connect(sn2, c2)
        .await
        .unwrap();
    let mut got = [0u8; 2];
    cc.read_exact(&mut got).await.unwrap();
    assert_eq!(&got, b"ok");
    task2.await.unwrap();

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_ws_frame_tap_masked_extended_split_and_opcodes() {
    let mut tap_send = WsFrameTap::new("send");
    let mut sent_frames = Vec::new();

    let json_msg = br#"{"op":"hello","ok":true}"#;
    let masked_bytes = encode_ws_frame(0x1, json_msg, Some([0x12, 0x34, 0x56, 0x78]));
    // 逐字节拆分喂入验证增量状态机
    for chunk in masked_bytes.chunks(3) {
        tap_send.feed(chunk, |f| sent_frames.push(f));
    }
    assert_eq!(sent_frames.len(), 1);
    assert_eq!(sent_frames[0].direction, "send");
    assert_eq!(sent_frames[0].opcode, "text");
    assert!(sent_frames[0].is_json);
    assert_eq!(
        sent_frames[0].payload_text.as_deref(),
        Some(r#"{"op":"hello","ok":true}"#)
    );

    // 16 位扩展长度 (>125 字节) 无掩码服务端帧 + binary + ping + close
    let mut tap_recv = WsFrameTap::new("recv");
    let mut recv_frames = Vec::new();
    let long_payload = "A".repeat(200);
    let mut stream = encode_ws_frame(0x1, long_payload.as_bytes(), None);
    stream.extend_from_slice(&encode_ws_frame(0x2, &[0xDE, 0xAD, 0xBE, 0xEF], None));
    stream.extend_from_slice(&encode_ws_frame(0x9, b"hb", None));
    let mut close_payload = vec![0x03, 0xE8]; // 1000 normal closure
    close_payload.extend_from_slice(b"bye");
    stream.extend_from_slice(&encode_ws_frame(0x8, &close_payload, None));

    tap_recv.feed(&stream, |f| recv_frames.push(f));
    assert_eq!(recv_frames.len(), 4);
    assert_eq!(recv_frames[0].opcode, "text");
    assert_eq!(recv_frames[0].size, 200);
    assert_eq!(
        recv_frames[0].payload_text.as_deref(),
        Some(long_payload.as_str())
    );
    assert_eq!(recv_frames[1].opcode, "binary");
    assert_eq!(recv_frames[1].payload_text.as_deref(), Some("de ad be ef"));
    assert_eq!(recv_frames[2].opcode, "ping");
    assert_eq!(recv_frames[2].payload_text.as_deref(), Some("hb"));
    assert_eq!(recv_frames[3].opcode, "close");
    assert_eq!(
        recv_frames[3].payload_text.as_deref(),
        Some("code=1000 bye")
    );
}

#[test]
fn test_store_eviction_and_filters() {
    let mut store = ProxyFlowStore::new();
    for _ in 0..(MAX_CAPTURE_FLOWS + 10) {
        store.insert_flow(make_dummy_flow(
            "GET",
            "https",
            "api.test",
            "/v1/items",
            Some(200),
            "application/json",
        ));
    }
    let (count, _, latest_id) = store.stats();
    assert_eq!(count, MAX_CAPTURE_FLOWS);
    assert_eq!(latest_id, (MAX_CAPTURE_FLOWS + 10) as u64);

    store.insert_flow(make_dummy_flow(
        "POST",
        "https",
        "auth.test",
        "/login",
        Some(401),
        "text/plain",
    ));
    store.insert_flow(make_dummy_flow(
        "GET",
        "wss",
        "ws.test",
        "/socket",
        Some(101),
        "websocket",
    ));

    let p_post = store.list_flows(&ProxyFlowFilter {
        query: Some("login".to_string()),
        method: Some("POST".to_string()),
        status_group: Some("4xx".to_string()),
        only_json: Some(false),
        host: None,
        ..Default::default()
    });
    assert_eq!(p_post.items.len(), 1);
    assert_eq!(p_post.items[0].host, "auth.test");

    let p_ws = store.list_flows(&ProxyFlowFilter {
        query: None,
        method: None,
        status_group: Some("ws".to_string()),
        only_json: None,
        host: None,
        ..Default::default()
    });
    assert_eq!(p_ws.items.len(), 1);
    assert_eq!(p_ws.items[0].scheme, "wss");

    let p_json = store.list_flows(&ProxyFlowFilter {
        query: None,
        method: None,
        status_group: None,
        only_json: Some(true),
        host: Some("api.test".to_string()),
        ..Default::default()
    });
    assert_eq!(p_json.items.len(), MAX_CAPTURE_FLOWS - 2);

    // 包含/排除域名规则（支持通配符，排除优先于包含）
    let mut host_store = ProxyFlowStore::new();
    for h in [
        "api.example.com",
        "sub.api.example.com",
        "telemetry.example.com",
        "other.org",
    ] {
        host_store.insert_flow(make_dummy_flow(
            "GET",
            "https",
            h,
            "/v1",
            Some(200),
            "application/json",
        ));
    }
    let inc = host_store.list_flows(&ProxyFlowFilter {
        include_hosts: vec!["*.example.com".to_string()],
        ..Default::default()
    });
    assert_eq!(inc.items.len(), 3);

    let inc_and_exc = host_store.list_flows(&ProxyFlowFilter {
        include_hosts: vec!["*.example.com".to_string()],
        exclude_hosts: vec!["telemetry.example.com".to_string()],
        ..Default::default()
    });
    assert_eq!(inc_and_exc.items.len(), 2);
    assert!(
        inc_and_exc
            .items
            .iter()
            .all(|i| i.host != "telemetry.example.com")
    );

    let exc_only = host_store.list_flows(&ProxyFlowFilter {
        exclude_hosts: vec!["*.example.com".to_string()],
        ..Default::default()
    });
    assert_eq!(exc_only.items.len(), 1);
    assert_eq!(exc_only.items[0].host, "other.org");
}

#[test]
fn test_decompress_all_codecs_and_bomb_cap() {
    let payload = br#"{"hello":"logcat-studio","items":[1,2,3]}"#;

    // gzip
    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(payload).unwrap();
    let gz_bytes = gz.finish().unwrap();
    let (dec_gz, trunc) = decompress_body(&gz_bytes, Some("gzip"));
    assert_eq!(dec_gz, payload);
    assert!(!trunc);

    // deflate (zlib)
    let mut zl = ZlibEncoder::new(Vec::new(), Compression::default());
    zl.write_all(payload).unwrap();
    let zl_bytes = zl.finish().unwrap();
    let (dec_zl, trunc) = decompress_body(&zl_bytes, Some("deflate"));
    assert_eq!(dec_zl, payload);
    assert!(!trunc);

    // zstd
    let zstd_bytes = zstd::encode_all(&payload[..], 3).unwrap();
    let (dec_zstd, trunc) = decompress_body(&zstd_bytes, Some("zstd"));
    assert_eq!(dec_zstd, payload);
    assert!(!trunc);

    // brotli
    let mut br_bytes = Vec::new();
    {
        let mut enc = brotli::CompressorWriter::new(&mut br_bytes, 4096, 4, 22);
        enc.write_all(payload).unwrap();
    }
    let (dec_br, trunc) = decompress_body(&br_bytes, Some("br"));
    assert_eq!(dec_br, payload);
    assert!(!trunc);

    // decode_body_for_display 识别解压后的 JSON
    let view = decode_body_for_display(
        &gz_bytes,
        "application/json; charset=utf-8",
        Some("gzip"),
        false,
    );
    assert_eq!(view.kind, "json");
    assert_eq!(view.decoded_size, payload.len());
    assert!(!view.truncated);

    // 简易解压炸弹上限截断保护
    let zeros = vec![0u8; MAX_DECOMPRESSED_BODY_BYTES + 64 * 1024];
    let mut bomb = GzEncoder::new(Vec::new(), Compression::fast());
    bomb.write_all(&zeros).unwrap();
    let bomb_bytes = bomb.finish().unwrap();
    let (dec_bomb, bomb_trunc) = decompress_body(&bomb_bytes, Some("gzip"));
    assert!(bomb_trunc);
    assert_eq!(dec_bomb.len(), MAX_DECOMPRESSED_BODY_BYTES);
}

#[test]
fn test_ssl_policy_curl_escaping_and_har_export() {
    let all_policy = ProxySslPolicy {
        mode: "all".to_string(),
        passthrough_hosts: vec!["*.pin.example.com".to_string(), "exact.org".to_string()],
        decrypt_hosts: vec![],
    };
    assert!(should_decrypt_host("api.example.com", &all_policy));
    assert!(!should_decrypt_host("a.pin.example.com", &all_policy));
    assert!(!should_decrypt_host("pin.example.com", &all_policy));
    assert!(!should_decrypt_host("exact.org", &all_policy));

    let allow_policy = ProxySslPolicy {
        mode: "allowlist".to_string(),
        passthrough_hosts: vec!["skip.api.example.com".to_string()],
        decrypt_hosts: vec!["*.api.example.com".to_string()],
    };
    assert!(should_decrypt_host("v1.api.example.com", &allow_policy));
    assert!(!should_decrypt_host("skip.api.example.com", &allow_policy));
    assert!(!should_decrypt_host("other.com", &allow_policy));

    let pass_policy = ProxySslPolicy {
        mode: "passthrough_all".to_string(),
        passthrough_hosts: vec![],
        decrypt_hosts: vec!["api.example.com".to_string()],
    };
    assert!(!should_decrypt_host("api.example.com", &pass_policy));

    let mut flow = make_dummy_flow(
        "POST",
        "https",
        "api.example.com",
        "/echo",
        Some(200),
        "application/json",
    );
    flow.req_headers.push(ProxyHeaderPair {
        name: "X-Note".to_string(),
        value: "it's ok".to_string(),
    });
    flow.req_body = br#"{"msg":"hi'there"}"#.to_vec();
    flow.summary.req_size = flow.req_body.len() as u64;
    flow.res_body = br#"{"ok":true}"#.to_vec();
    flow.summary.res_size = flow.res_body.len() as u64;

    let curl = build_curl_command(&flow, None);
    assert!(curl.contains("curl"));
    assert!(curl.contains("it'\\''s ok"));
    assert!(curl.contains("hi'\\''there"));

    let har = export_flows_to_har(&[flow]);
    assert_eq!(har["log"]["version"], "1.2");
    assert_eq!(har["log"]["entries"].as_array().unwrap().len(), 1);
    assert_eq!(har["log"]["entries"][0]["response"]["status"], 200);
}

#[tokio::test]
async fn test_loopback_http_proxy_and_builtin_ca_page() {
    let dir = make_temp_dir("loopback");
    let ca = Arc::new(ensure_or_load_ca(&dir, true).unwrap());
    let store = Arc::new(Mutex::new(ProxyFlowStore::new()));
    let notify = Arc::new(Notify::new());
    let ctx = create_shared_ctx(
        Arc::clone(&ca),
        vec![],
        super::ca::build_upstream_tls_config().unwrap(),
        Arc::clone(&store),
        Arc::clone(&notify),
        ProxySslPolicy {
            mode: "all".to_string(),
            passthrough_hosts: vec![],
            decrypt_hosts: vec![],
        },
        ProxyUpstreamConfig {
            mode: "direct".to_string(),
            host_port: String::new(),
        },
        ProxyDebugConfig::default(),
        Arc::new(BreakpointHub::new()),
        None,
    );

    // 启动本地上游 HTTP 回显服务
    let up_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let up_port = up_listener.local_addr().unwrap().port();
    let up_task = tokio::spawn(async move {
        if let Ok((mut s, _)) = up_listener.accept().await {
            let mut buf = vec![0u8; 4096];
            let _ = s.read(&mut buf).await;
            let body = r#"{"proxy":"works"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = s.write_all(resp.as_bytes()).await;
        }
    });

    // 启动抓包代理
    let handle = start_proxy_server(0, "usb", ctx).await.unwrap();
    let proxy_port = handle.port;

    // 1. 经代理请求上游 HTTP 服务
    let mut c1 = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
    let req1 = format!(
        "GET http://127.0.0.1:{up_port}/hello HTTP/1.1\r\nHost: 127.0.0.1:{up_port}\r\nConnection: close\r\n\r\n"
    );
    c1.write_all(req1.as_bytes()).await.unwrap();
    let mut resp1 = Vec::new();
    c1.read_to_end(&mut resp1).await.unwrap();
    let resp1_str = String::from_utf8_lossy(&resp1);
    assert!(resp1_str.contains("200 OK"), "got: {resp1_str}");
    assert!(
        resp1_str.contains(r#"{"proxy":"works"}"#),
        "got: {resp1_str}"
    );

    // 2. 验证内置 http://logcat.proxy/ca.crt 下载页
    let mut c2 = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
    c2.write_all(b"GET http://logcat.proxy/ca.crt HTTP/1.1\r\nHost: logcat.proxy\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut resp2 = Vec::new();
    c2.read_to_end(&mut resp2).await.unwrap();
    let resp2_str = String::from_utf8_lossy(&resp2);
    assert!(resp2_str.contains("200 OK"), "got: {resp2_str}");
    assert!(resp2_str.contains("BEGIN CERTIFICATE"), "got: {resp2_str}");

    // 稍等 tee 任务落盘
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    let page = store.lock().await.list_flows(&ProxyFlowFilter::default());
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].path, "/hello");
    assert_eq!(page.items[0].status, Some(200));

    let _ = handle.shutdown_tx.send(true);
    let _ = handle.join_handle.await;
    let _ = up_task.await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_url_matching_and_rewrite_target() {
    assert!(url_matches_pattern(
        "https://api.example.com/v1/user?id=1",
        "example.com/v1"
    ));
    assert!(url_matches_pattern(
        "https://api.example.com/v1/user?id=1",
        "*api.example.com/*/user*"
    ));
    assert!(!url_matches_pattern(
        "https://api.example.com/v2/user",
        "*api.example.com/v1/*"
    ));
    assert!(!url_matches_pattern("https://a.com", "   "));

    assert_eq!(
        rewrite_target_url("/ping?a=1", "http://127.0.0.1:9000").unwrap(),
        (
            "http".to_string(),
            "127.0.0.1".to_string(),
            9000,
            "/ping?a=1".to_string()
        )
    );
    assert_eq!(
        rewrite_target_url("/ping?a=1", "https://mock.local/override?b=2").unwrap(),
        (
            "https".to_string(),
            "mock.local".to_string(),
            443,
            "/override?b=2".to_string()
        )
    );
    assert!(rewrite_target_url("/x", "ftp://bad.local").is_err());
}

#[tokio::test]
async fn test_map_local_inline_and_file() {
    let dir = make_temp_dir("map_local");
    let mock_file = dir.join("mock.json");
    std::fs::write(&mock_file, r#"{"source":"file"}"#).unwrap();

    let ca = Arc::new(ensure_or_load_ca(&dir, true).unwrap());
    let store = Arc::new(Mutex::new(ProxyFlowStore::new()));
    let notify = Arc::new(Notify::new());
    let debug_cfg = ProxyDebugConfig {
        rewrite_rules: vec![
            ProxyRewriteRule {
                id: "r1".to_string(),
                name: "Inline".to_string(),
                enabled: true,
                kind: "map_local".to_string(),
                match_pattern: "*/mock/inline".to_string(),
                method: Some("GET".to_string()),
                local_status: 201,
                local_content_type: "application/json".to_string(),
                local_headers: vec![ProxyHeaderPair {
                    name: "X-Custom".to_string(),
                    value: "yes".to_string(),
                }],
                local_body_source: "inline".to_string(),
                local_body: r#"{"source":"inline"}"#.to_string(),
                local_file_path: String::new(),
                remote_target: String::new(),
            },
            ProxyRewriteRule {
                id: "r2".to_string(),
                name: "File".to_string(),
                enabled: true,
                kind: "map_local".to_string(),
                match_pattern: "*/mock/file".to_string(),
                method: None,
                local_status: 200,
                local_content_type: "application/json".to_string(),
                local_headers: vec![],
                local_body_source: "file".to_string(),
                local_body: String::new(),
                local_file_path: mock_file.to_string_lossy().to_string(),
                remote_target: String::new(),
            },
        ],
        breakpoint_rules: vec![],
        breakpoints_enabled: false,
        throttle: ProxyThrottleConfig::default(),
        decrypt_rules: vec![],
    };
    let ctx = create_shared_ctx(
        ca,
        vec![],
        super::ca::build_upstream_tls_config().unwrap(),
        Arc::clone(&store),
        notify,
        ProxySslPolicy::default(),
        ProxyUpstreamConfig::default(),
        debug_cfg,
        Arc::new(BreakpointHub::new()),
        None,
    );
    let handle = start_proxy_server(0, "usb", ctx).await.unwrap();

    // Inline mock
    let mut c1 = TcpStream::connect(("127.0.0.1", handle.port))
        .await
        .unwrap();
    c1.write_all(b"GET http://nonexistent.local/mock/inline HTTP/1.1\r\nHost: nonexistent.local\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut r1 = Vec::new();
    c1.read_to_end(&mut r1).await.unwrap();
    let r1_str = String::from_utf8_lossy(&r1);
    assert!(r1_str.contains("201 Created"), "got: {r1_str}");
    assert!(r1_str.contains("x-custom: yes") || r1_str.contains("X-Custom: yes"));
    assert!(r1_str.contains(r#"{"source":"inline"}"#));

    // File mock
    let mut c2 = TcpStream::connect(("127.0.0.1", handle.port))
        .await
        .unwrap();
    c2.write_all(b"GET http://nonexistent.local/mock/file HTTP/1.1\r\nHost: nonexistent.local\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut r2 = Vec::new();
    c2.read_to_end(&mut r2).await.unwrap();
    let r2_str = String::from_utf8_lossy(&r2);
    assert!(r2_str.contains("200 OK"), "got: {r2_str}");
    assert!(r2_str.contains(r#"{"source":"file"}"#));

    let page = store.lock().await.list_flows(&ProxyFlowFilter::default());
    assert_eq!(page.items.len(), 2);
    assert!(
        page.items
            .iter()
            .all(|f| f.rewritten_by.as_deref() == Some("map_local"))
    );

    let _ = handle.shutdown_tx.send(true);
    let _ = handle.join_handle.await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_map_remote_and_replay_loopback() {
    let dir = make_temp_dir("map_remote");
    let up_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let up_port = up_listener.local_addr().unwrap().port();
    let up_task = tokio::spawn(async move {
        for _ in 0..2 {
            if let Ok((mut s, _)) = up_listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = req.lines().next().unwrap_or("");
                let body = format!(r#"{{"line":"{first_line}"}}"#);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = s.write_all(resp.as_bytes()).await;
            }
        }
    });

    let ca = Arc::new(ensure_or_load_ca(&dir, true).unwrap());
    let store = Arc::new(Mutex::new(ProxyFlowStore::new()));
    let notify = Arc::new(Notify::new());
    let debug_cfg = ProxyDebugConfig {
        rewrite_rules: vec![ProxyRewriteRule {
            id: "rm1".to_string(),
            name: "To local".to_string(),
            enabled: true,
            kind: "map_remote".to_string(),
            match_pattern: "*fake.local*".to_string(),
            method: None,
            local_status: 200,
            local_content_type: String::new(),
            local_headers: vec![],
            local_body_source: "inline".to_string(),
            local_body: String::new(),
            local_file_path: String::new(),
            remote_target: format!("http://127.0.0.1:{up_port}"),
        }],
        breakpoint_rules: vec![],
        breakpoints_enabled: false,
        throttle: ProxyThrottleConfig::default(),
        decrypt_rules: vec![],
    };
    let ctx = create_shared_ctx(
        ca,
        vec![],
        super::ca::build_upstream_tls_config().unwrap(),
        Arc::clone(&store),
        notify,
        ProxySslPolicy::default(),
        ProxyUpstreamConfig::default(),
        debug_cfg,
        Arc::new(BreakpointHub::new()),
        None,
    );
    let handle = start_proxy_server(0, "usb", Arc::clone(&ctx))
        .await
        .unwrap();

    // 1. Map Remote
    let mut c = TcpStream::connect(("127.0.0.1", handle.port))
        .await
        .unwrap();
    c.write_all(
        b"GET http://fake.local/ping?a=1 HTTP/1.1\r\nHost: fake.local\r\nConnection: close\r\n\r\n",
    )
    .await
    .unwrap();
    let mut resp = Vec::new();
    c.read_to_end(&mut resp).await.unwrap();
    let resp_str = String::from_utf8_lossy(&resp);
    assert!(
        resp_str.contains("GET /ping?a=1 HTTP/1.1"),
        "got: {resp_str}"
    );

    // 2. Replay
    let replay_id = execute_replay_request(
        Arc::clone(&ctx),
        ProxyReplayRequest {
            method: "POST".to_string(),
            url: format!("http://127.0.0.1:{up_port}/replay"),
            headers: vec![],
            body: r#"{"hi":1}"#.to_string(),
        },
    )
    .await
    .unwrap();
    assert!(replay_id >= 2);

    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
    let page = store.lock().await.list_flows(&ProxyFlowFilter::default());
    assert_eq!(page.items[0].rewritten_by.as_deref(), Some("map_remote"));
    assert_eq!(page.items[1].rewritten_by.as_deref(), Some("replay"));

    let _ = handle.shutdown_tx.send(true);
    let _ = handle.join_handle.await;
    let _ = up_task.await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_breakpoints_modify_request_response_and_release_all() {
    let dir = make_temp_dir("bp");
    let up_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let up_port = up_listener.local_addr().unwrap().port();
    let up_task = tokio::spawn(async move {
        if let Ok((mut s, _)) = up_listener.accept().await {
            let mut buf = vec![0u8; 4096];
            let n = s.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let body = if req.contains("x-bp-req: edited") || req.contains("X-Bp-Req: edited") {
                "upstream-saw-edit"
            } else {
                "upstream-raw"
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = s.write_all(resp.as_bytes()).await;
        }
    });

    let ca = Arc::new(ensure_or_load_ca(&dir, true).unwrap());
    let store = Arc::new(Mutex::new(ProxyFlowStore::new()));
    let notify = Arc::new(Notify::new());
    let hub = Arc::new(BreakpointHub::new());
    let debug_cfg = ProxyDebugConfig {
        rewrite_rules: vec![],
        breakpoint_rules: vec![ProxyBreakpointRule {
            id: "b1".to_string(),
            name: "All".to_string(),
            enabled: true,
            match_pattern: "*/bp-test".to_string(),
            method: None,
            break_request: true,
            break_response: true,
        }],
        breakpoints_enabled: true,
        throttle: ProxyThrottleConfig::default(),
        decrypt_rules: vec![],
    };
    let (bp_tx, mut bp_rx) = tokio::sync::mpsc::channel(4);
    let cb = Arc::new(move |hit| {
        let _ = bp_tx.try_send(hit);
    });
    let ctx = create_shared_ctx(
        ca,
        vec![],
        super::ca::build_upstream_tls_config().unwrap(),
        Arc::clone(&store),
        notify,
        ProxySslPolicy::default(),
        ProxyUpstreamConfig::default(),
        debug_cfg,
        Arc::clone(&hub),
        Some(cb),
    );
    let handle = start_proxy_server(0, "usb", ctx).await.unwrap();
    let proxy_port = handle.port;

    let client_task = tokio::spawn(async move {
        let mut c = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
        let req = format!(
            "GET http://127.0.0.1:{up_port}/bp-test HTTP/1.1\r\nHost: 127.0.0.1:{up_port}\r\nConnection: close\r\n\r\n"
        );
        c.write_all(req.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        c.read_to_end(&mut out).await.unwrap();
        String::from_utf8_lossy(&out).into_owned()
    });

    // 1. 请求阶段断点：注入自定义 Header
    let req_hit = bp_rx.recv().await.unwrap();
    assert_eq!(req_hit.phase, "request");
    let mut edited_headers = req_hit.headers.clone();
    edited_headers.push(ProxyHeaderPair {
        name: "X-Bp-Req".to_string(),
        value: "edited".to_string(),
    });
    assert!(
        hub.resolve(
            &req_hit.id,
            ProxyBreakpointResolution {
                action: "continue".to_string(),
                method: None,
                url: None,
                status: None,
                headers: Some(edited_headers),
                body_text: None,
            },
        )
        .await
    );

    // 2. 响应阶段断点：确认上游收到改写，并修改状态码与响应体
    let res_hit = bp_rx.recv().await.unwrap();
    assert_eq!(res_hit.phase, "response");
    assert_eq!(res_hit.body_text, "upstream-saw-edit");
    assert!(
        hub.resolve(
            &res_hit.id,
            ProxyBreakpointResolution {
                action: "continue".to_string(),
                method: None,
                url: None,
                status: Some(202),
                headers: None,
                body_text: Some("bp-final-body".to_string()),
            },
        )
        .await
    );

    let final_resp = client_task.await.unwrap();
    assert!(final_resp.contains("202 Accepted"), "got: {final_resp}");
    assert!(final_resp.contains("bp-final-body"), "got: {final_resp}");

    let page = store.lock().await.list_flows(&ProxyFlowFilter::default());
    assert_eq!(page.items[0].rewritten_by.as_deref(), Some("breakpoint"));

    // 验证 release_all 能立刻解除挂起等待
    let (_, rx) = hub
        .register(crate::models::ProxyBreakpointHit {
            id: String::new(),
            flow_id: 99,
            phase: "request".to_string(),
            method: "GET".to_string(),
            url: "http://example.com".to_string(),
            status: None,
            headers: vec![],
            body_text: String::new(),
            body_truncated: false,
            created_at_ms: 0,
        })
        .await;
    assert_eq!(hub.count().await, 1);
    hub.release_all().await;
    assert_eq!(hub.count().await, 0);
    assert_eq!(rx.await.unwrap().action, "passthrough");

    let _ = handle.shutdown_tx.send(true);
    let _ = handle.join_handle.await;
    let _ = up_task.await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_throttle_offline_and_latency() {
    let dir = make_temp_dir("throttle");
    let ca = Arc::new(ensure_or_load_ca(&dir, true).unwrap());
    let store = Arc::new(Mutex::new(ProxyFlowStore::new()));
    let notify = Arc::new(Notify::new());
    let debug_cfg = ProxyDebugConfig {
        rewrite_rules: vec![],
        breakpoint_rules: vec![],
        breakpoints_enabled: false,
        throttle: ProxyThrottleConfig {
            enabled: true,
            preset: "offline".to_string(),
            latency_ms: 0,
            down_kbps: 0,
            up_kbps: 0,
            packet_loss_pct: 100,
        },
        decrypt_rules: vec![],
    };
    let ctx = create_shared_ctx(
        ca,
        vec![],
        super::ca::build_upstream_tls_config().unwrap(),
        store,
        notify,
        ProxySslPolicy::default(),
        ProxyUpstreamConfig::default(),
        debug_cfg,
        Arc::new(BreakpointHub::new()),
        None,
    );
    let handle = start_proxy_server(0, "usb", Arc::clone(&ctx))
        .await
        .unwrap();

    // 1. 100% 丢包返回 503
    let mut c1 = TcpStream::connect(("127.0.0.1", handle.port))
        .await
        .unwrap();
    c1.write_all(
        b"GET http://example.com/off HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n",
    )
    .await
    .unwrap();
    let mut r1 = Vec::new();
    c1.read_to_end(&mut r1).await.unwrap();
    assert!(String::from_utf8_lossy(&r1).contains("503 Service Unavailable"));

    // 2. 80ms 延迟生效（搭配 Map Local 免依赖外部网络）
    {
        let mut g = ctx.debug_config.write().unwrap();
        g.throttle.packet_loss_pct = 0;
        g.throttle.latency_ms = 80;
        g.rewrite_rules.push(ProxyRewriteRule {
            id: "lat".to_string(),
            name: "Latency".to_string(),
            enabled: true,
            kind: "map_local".to_string(),
            match_pattern: "*/lat".to_string(),
            method: None,
            local_status: 200,
            local_content_type: "text/plain".to_string(),
            local_headers: vec![],
            local_body_source: "inline".to_string(),
            local_body: "ok".to_string(),
            local_file_path: String::new(),
            remote_target: String::new(),
        });
    }
    let started = std::time::Instant::now();
    let mut c2 = TcpStream::connect(("127.0.0.1", handle.port))
        .await
        .unwrap();
    c2.write_all(
        b"GET http://example.com/lat HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n",
    )
    .await
    .unwrap();
    let mut r2 = Vec::new();
    c2.read_to_end(&mut r2).await.unwrap();
    assert!(String::from_utf8_lossy(&r2).contains("200 OK"));
    assert!(started.elapsed().as_millis() >= 70);

    let _ = handle.shutdown_tx.send(true);
    let _ = handle.join_handle.await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_parse_http_url_rejects_crlf_and_strips_userinfo() {
    assert!(super::rules::parse_http_url("http://evil.com\r\nInjected: 1/").is_err());
    assert!(super::rules::parse_http_url("http://example.com/a b").is_err());
    let (scheme, host, port, pq) =
        super::rules::parse_http_url("https://user:pass@api.example.com:8443/v1?x=1").unwrap();
    assert_eq!(scheme, "https");
    assert_eq!(host, "api.example.com");
    assert_eq!(port, 8443);
    assert_eq!(pq, "/v1?x=1");
}

#[test]
fn test_decompress_truncated_gzip_keeps_prefix() {
    let payload = "hello-gzip-prefix-".repeat(200);
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(payload.as_bytes()).unwrap();
    let gz = enc.finish().unwrap();
    let cut = &gz[..gz.len().saturating_sub(12)];
    let (dec, trunc) = decompress_body(cut, Some("gzip"));
    assert!(trunc);
    assert!(String::from_utf8_lossy(&dec).starts_with("hello-gzip-prefix-"));
}

#[test]
fn test_ws_tap_continuation_inherits_binary_opcode() {
    let mut tap = WsFrameTap::new("recv");
    // 1) Binary frame (opcode 0x2, FIN=0, len=2)
    let mut bytes = vec![0x02, 0x02, 0xaa, 0xbb];
    // 2) Continuation frame (opcode 0x0, FIN=1, len=2)
    bytes.extend_from_slice(&[0x80, 0x02, 0xcc, 0xdd]);
    let mut frames = Vec::new();
    tap.feed(&bytes, |f| frames.push(f));
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0].opcode, "binary");
    assert_eq!(frames[1].opcode, "binary");
}

#[tokio::test]
async fn test_lan_mode_blocks_loopback_and_adb_port() {
    let dir = make_temp_dir("lan-ssrf");
    let ca = Arc::new(ensure_or_load_ca(&dir, true).unwrap());
    let ctx = create_shared_ctx(
        ca,
        vec![],
        super::ca::build_upstream_tls_config().unwrap(),
        Arc::new(Mutex::new(ProxyFlowStore::new())),
        Arc::new(Notify::new()),
        ProxySslPolicy::default(),
        ProxyUpstreamConfig::default(),
        ProxyDebugConfig::default(),
        Arc::new(BreakpointHub::new()),
        None,
    );
    let handle = start_proxy_server(0, "lan", Arc::clone(&ctx))
        .await
        .unwrap();

    let mut c1 = TcpStream::connect(("127.0.0.1", handle.port))
        .await
        .unwrap();
    c1.write_all(
        b"GET http://127.0.0.1:5037/ HTTP/1.1\r\nHost: 127.0.0.1:5037\r\nConnection: close\r\n\r\n",
    )
    .await
    .unwrap();
    let mut r1 = Vec::new();
    c1.read_to_end(&mut r1).await.unwrap();
    assert!(String::from_utf8_lossy(&r1).contains("502 Bad Gateway"));

    let _ = handle.shutdown_tx.send(true);
    let _ = handle.join_handle.await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_breakpoint_guard_drop_removes_pending_entry() {
    let hub = Arc::new(BreakpointHub::new());
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let (hit, _rx) = hub
            .register(crate::models::ProxyBreakpointHit {
                id: String::new(),
                flow_id: 7,
                phase: "request".to_string(),
                method: "GET".to_string(),
                url: "https://example.com/guard".to_string(),
                status: None,
                headers: vec![],
                body_text: String::new(),
                body_truncated: false,
                created_at_ms: 0,
            })
            .await;
        assert_eq!(hub.count().await, 1);
        {
            let notify = Arc::new(Notify::new());
            let _guard = super::rules::BreakpointGuard::new(Arc::clone(&hub), hit.id, Some(notify));
            assert_eq!(hub.count().await, 1);
        }
        assert_eq!(hub.count().await, 0);
    });
}

#[tokio::test]
async fn test_map_local_blocks_vault_and_skips_conflicting_content_length() {
    let dir = make_temp_dir("map-local-sec");
    let ca_dir = dir.join("proxy-ca");
    std::fs::create_dir_all(&ca_dir).unwrap();
    let vault_file = dir.join("xlog-profiles.vault.json");
    std::fs::write(&vault_file, r#"{"secret":true}"#).unwrap();

    let blocked_rule = ProxyRewriteRule {
        id: "sec".to_string(),
        name: "Vault".to_string(),
        enabled: true,
        kind: "map_local".to_string(),
        match_pattern: "*".to_string(),
        method: None,
        local_status: 200,
        local_content_type: "application/json".to_string(),
        local_headers: vec![],
        local_body_source: "file".to_string(),
        local_body: String::new(),
        local_file_path: vault_file.to_string_lossy().to_string(),
        remote_target: String::new(),
    };
    let blocked_dirs = vec![ca_dir.clone(), dir.clone()];
    assert!(super::rules::build_map_local_payload(&blocked_rule, &blocked_dirs).is_err());

    // 自定义与默认解密调试头在 strip_configured_debug_headers（WS/回放路径）中均必须被剥离
    let mut hdrs = http::HeaderMap::new();
    hdrs.insert(
        "x-logcat-studio-decrypt-key",
        http::HeaderValue::from_static("secret-default"),
    );
    hdrs.insert(
        "x-custom-debug-key",
        http::HeaderValue::from_static("secret-custom"),
    );
    let custom_rule = crate::models::ProxyDecryptRule {
        id: "r1".to_string(),
        name: "Custom".to_string(),
        enabled: true,
        host_pattern: "*".to_string(),
        path_pattern: "*".to_string(),
        preset: "envelope".to_string(),
        key_source: "header".to_string(),
        header_name: "X-Custom-Debug-Key".to_string(),
        static_key: String::new(),
        strip_header: true,
        envelope: None,
    };
    super::decrypt::strip_configured_debug_headers(&[custom_rule], &mut hdrs, None);
    assert!(hdrs.get("x-logcat-studio-decrypt-key").is_none());
    assert!(hdrs.get("x-custom-debug-key").is_none());

    // 自定义 Content-Length 头不得与代理自动计算的 content-length 冲突产生重复头
    let ca = Arc::new(ensure_or_load_ca(&ca_dir, true).unwrap());
    let ctx = create_shared_ctx(
        ca,
        blocked_dirs,
        super::ca::build_upstream_tls_config().unwrap(),
        Arc::new(Mutex::new(ProxyFlowStore::new())),
        Arc::new(Notify::new()),
        ProxySslPolicy::default(),
        ProxyUpstreamConfig::default(),
        ProxyDebugConfig {
            rewrite_rules: vec![ProxyRewriteRule {
                id: "cl".to_string(),
                name: "CL".to_string(),
                enabled: true,
                kind: "map_local".to_string(),
                match_pattern: "*/cl-test".to_string(),
                method: None,
                local_status: 200,
                local_content_type: "text/plain".to_string(),
                local_headers: vec![ProxyHeaderPair {
                    name: "Content-Length".to_string(),
                    value: "9999".to_string(),
                }],
                local_body_source: "inline".to_string(),
                local_body: "hello".to_string(),
                local_file_path: String::new(),
                remote_target: String::new(),
            }],
            breakpoint_rules: vec![],
            breakpoints_enabled: false,
            throttle: ProxyThrottleConfig::default(),
            decrypt_rules: vec![],
        },
        Arc::new(BreakpointHub::new()),
        None,
    );
    let handle = start_proxy_server(0, "usb", ctx).await.unwrap();
    let mut c = TcpStream::connect(("127.0.0.1", handle.port))
        .await
        .unwrap();
    c.write_all(
        b"GET http://nonexistent.local/cl-test HTTP/1.1\r\nHost: nonexistent.local\r\nConnection: close\r\n\r\n",
    )
    .await
    .unwrap();
    let mut resp = Vec::new();
    c.read_to_end(&mut resp).await.unwrap();
    let resp_str = String::from_utf8_lossy(&resp);
    let cl_count = resp_str
        .lines()
        .filter(|l| l.to_ascii_lowercase().starts_with("content-length:"))
        .count();
    assert_eq!(
        cl_count, 1,
        "expected single content-length header: {resp_str}"
    );
    assert!(resp_str.to_ascii_lowercase().contains("content-length: 5"));

    let _ = handle.shutdown_tx.send(true);
    let _ = handle.join_handle.await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_ws_frame_tap_dense_small_frames_and_partial_chunks() {
    let mut tap = WsFrameTap::new("recv");
    let mut stream = Vec::new();
    for i in 0..64 {
        stream.extend_from_slice(&encode_ws_frame(0x1, format!("m{i}").as_bytes(), None));
    }
    let mut frames = Vec::new();
    // 以奇数切片投喂，跨越 header/payload/leftover 全部边界
    for chunk in stream.chunks(5) {
        tap.feed(chunk, |f| frames.push(f));
    }
    assert_eq!(frames.len(), 64);
    assert_eq!(frames[0].payload_text.as_deref(), Some("m0"));
    assert_eq!(frames[63].payload_text.as_deref(), Some("m63"));
}

#[tokio::test]
async fn test_start_proxy_server_exits_when_shutdown_tx_dropped() {
    let dir = make_temp_dir("drop-tx");
    let ca = Arc::new(ensure_or_load_ca(&dir, true).unwrap());
    let ctx = create_shared_ctx(
        ca,
        vec![],
        super::ca::build_upstream_tls_config().unwrap(),
        Arc::new(Mutex::new(ProxyFlowStore::new())),
        Arc::new(Notify::new()),
        ProxySslPolicy::default(),
        ProxyUpstreamConfig::default(),
        ProxyDebugConfig::default(),
        Arc::new(BreakpointHub::new()),
        None,
    );
    let handle = start_proxy_server(0, "usb", ctx).await.unwrap();
    drop(handle.shutdown_tx);
    // 提前丢弃 shutdown_tx（如 proxy_start 异常返回）必须立即退出 accept 循环而非死循环
    tokio::time::timeout(std::time::Duration::from_secs(2), handle.join_handle)
        .await
        .expect("accept loop hung after shutdown_tx drop")
        .unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_ensure_or_load_ca_regenerates_on_mismatched_keypair() {
    let dir1 = make_temp_dir("ca-mismatch-1");
    let dir2 = make_temp_dir("ca-mismatch-2");
    let ca1 = ensure_or_load_ca(&dir1, true).unwrap();
    let ca2 = ensure_or_load_ca(&dir2, true).unwrap();
    // 用 ca2 的私钥覆盖 ca1 的私钥，模拟崩溃造成的公私钥错配
    std::fs::copy(
        dir2.join("logcat-studio-ca.key"),
        dir1.join("logcat-studio-ca.key"),
    )
    .unwrap();
    let reloaded = ensure_or_load_ca(&dir1, false).unwrap();
    assert_ne!(reloaded.fingerprint, ca1.fingerprint);
    assert_ne!(reloaded.fingerprint, ca2.fingerprint);
    let _ = std::fs::remove_dir_all(&dir1);
    let _ = std::fs::remove_dir_all(&dir2);
}

#[tokio::test]
async fn test_mitm_rejects_nested_connect_with_405() {
    let dir = make_temp_dir("nested-connect");
    let ca = Arc::new(ensure_or_load_ca(&dir, true).unwrap());
    let ctx = create_shared_ctx(
        Arc::clone(&ca),
        vec![],
        super::ca::build_upstream_tls_config().unwrap(),
        Arc::new(Mutex::new(ProxyFlowStore::new())),
        Arc::new(Notify::new()),
        ProxySslPolicy::default(),
        ProxyUpstreamConfig::default(),
        ProxyDebugConfig::default(),
        Arc::new(BreakpointHub::new()),
        None,
    );
    let handle = start_proxy_server(0, "usb", ctx).await.unwrap();
    let mut tcp = TcpStream::connect(("127.0.0.1", handle.port))
        .await
        .unwrap();
    tcp.write_all(b"CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n")
        .await
        .unwrap();
    let mut buf = [0u8; 128];
    let n = tcp.read(&mut buf).await.unwrap();
    let connect_resp = String::from_utf8_lossy(&buf[..n]);
    assert!(
        connect_resp.starts_with("HTTP/1.1 200"),
        "got: {connect_resp}"
    );

    let mut root_store = rustls::RootCertStore::empty();
    root_store
        .add(CertificateDer::from(ca.cert_der.clone()))
        .unwrap();
    let client_cfg = Arc::new(
        rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(root_store)
        .with_no_client_auth(),
    );
    let mut tls = TlsConnector::from(client_cfg)
        .connect(
            ServerName::try_from("example.com".to_string()).unwrap(),
            tcp,
        )
        .await
        .unwrap();
    tls.write_all(b"CONNECT inner.example:443 HTTP/1.1\r\nHost: inner.example:443\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut resp = Vec::new();
    tls.read_to_end(&mut resp).await.unwrap();
    assert!(
        String::from_utf8_lossy(&resp).contains("405 Method Not Allowed"),
        "expected 405, got: {}",
        String::from_utf8_lossy(&resp)
    );

    let _ = handle.shutdown_tx.send(true);
    let _ = handle.join_handle.await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_ws_frame_tap_large_burst_of_tiny_frames() {
    let mut tap = WsFrameTap::new("send");
    let mut stream = Vec::new();
    for _ in 0..5000 {
        stream.extend_from_slice(&encode_ws_frame(0x1, b"x", Some([1, 2, 3, 4])));
    }
    let mut count = 0usize;
    tap.feed(&stream, |_| count += 1);
    assert_eq!(count, 5000);
}

#[test]
fn test_curl_strips_content_encoding_and_har_bounded() {
    let mut flow = make_dummy_flow(
        "POST",
        "https",
        "example.com",
        "/api",
        Some(200),
        "application/json",
    );
    flow.req_headers.push(ProxyHeaderPair {
        name: "Content-Encoding".to_string(),
        value: "gzip".to_string(),
    });
    let curl = super::har::build_curl_command_with_decoded(&flow, Some("{\"a\":1}"));
    assert!(!curl.to_ascii_lowercase().contains("content-encoding"));
    assert!(curl.contains("--data-raw"));

    let mut out = Vec::new();
    let err = super::har::write_flows_to_har_bounded(&[flow.clone()], &mut out, 32).unwrap_err();
    assert!(err.contains("exceeds"));

    let mut ok_out = Vec::new();
    let written =
        super::har::write_flows_to_har_bounded(&[flow], &mut ok_out, 1024 * 1024).unwrap();
    assert_eq!(written, ok_out.len());
    let parsed: serde_json::Value = serde_json::from_slice(&ok_out).unwrap();
    assert_eq!(parsed["log"]["version"], "1.2");
}

#[test]
fn test_extract_sni_from_client_hello() {
    assert_eq!(
        super::server::extract_sni_from_client_hello(b"GET / HTTP/1.1"),
        None
    );
    let host = b"api.example.com";
    let mut sni_ext = Vec::new();
    let list_len = (1 + 2 + host.len()) as u16;
    sni_ext.extend_from_slice(&list_len.to_be_bytes());
    sni_ext.push(0u8);
    sni_ext.extend_from_slice(&(host.len() as u16).to_be_bytes());
    sni_ext.extend_from_slice(host);

    let mut exts = Vec::new();
    exts.extend_from_slice(&0x0000u16.to_be_bytes());
    exts.extend_from_slice(&(sni_ext.len() as u16).to_be_bytes());
    exts.extend_from_slice(&sni_ext);

    let mut hs_body = Vec::new();
    hs_body.extend_from_slice(&[0x03, 0x03]);
    hs_body.extend_from_slice(&[0u8; 32]);
    hs_body.push(0); // session id len
    hs_body.extend_from_slice(&2u16.to_be_bytes());
    hs_body.extend_from_slice(&[0x13, 0x01]);
    hs_body.push(1);
    hs_body.push(0);
    hs_body.extend_from_slice(&(exts.len() as u16).to_be_bytes());
    hs_body.extend_from_slice(&exts);

    let mut hs = vec![0x01];
    let hs_len = hs_body.len();
    hs.push(((hs_len >> 16) & 0xFF) as u8);
    hs.push(((hs_len >> 8) & 0xFF) as u8);
    hs.push((hs_len & 0xFF) as u8);
    hs.extend_from_slice(&hs_body);

    let mut record = vec![0x16, 0x03, 0x01];
    record.extend_from_slice(&(hs.len() as u16).to_be_bytes());
    record.extend_from_slice(&hs);

    assert_eq!(
        super::server::extract_sni_from_client_hello(&record),
        Some("api.example.com".to_string())
    );
}

#[allow(deprecated)]
fn test_encrypt_aes_gcm(key: &[u8], nonce_bytes: &[u8; 12], plaintext: &[u8]) -> String {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes128Gcm, Aes256Gcm, Nonce};
    use base64::Engine;

    let nonce = Nonce::from_slice(nonce_bytes);
    let ct = match key.len() {
        16 => Aes128Gcm::new_from_slice(key)
            .unwrap()
            .encrypt(nonce, plaintext)
            .unwrap(),
        32 => Aes256Gcm::new_from_slice(key)
            .unwrap()
            .encrypt(nonce, plaintext)
            .unwrap(),
        _ => panic!("unexpected test key length"),
    };
    let mut combined = Vec::with_capacity(12 + ct.len());
    combined.extend_from_slice(nonce_bytes);
    combined.extend_from_slice(&ct);
    base64::engine::general_purpose::STANDARD.encode(combined)
}

#[allow(deprecated)]
fn test_encrypt_aes_ecb_pkcs7(key: &[u8], plaintext: &[u8]) -> String {
    use aes::cipher::{BlockEncrypt, KeyInit, generic_array::GenericArray};
    use aes::{Aes128, Aes256};
    use base64::Engine;

    let pad_len = 16 - (plaintext.len() % 16);
    let mut buf = plaintext.to_vec();
    buf.resize(plaintext.len() + pad_len, pad_len as u8);
    match key.len() {
        16 => {
            let cipher = Aes128::new_from_slice(key).unwrap();
            for chunk in buf.as_chunks_mut::<16>().0 {
                cipher.encrypt_block(GenericArray::from_mut_slice(chunk));
            }
        }
        32 => {
            let cipher = Aes256::new_from_slice(key).unwrap();
            for chunk in buf.as_chunks_mut::<16>().0 {
                cipher.encrypt_block(GenericArray::from_mut_slice(chunk));
            }
        }
        _ => panic!("unexpected test key length"),
    }
    base64::engine::general_purpose::STANDARD.encode(buf)
}

fn test_md5_sign(payload: &str, t: &str, key_str: &str) -> String {
    use md5::{Digest, Md5};
    let digest = Md5::digest(format!("payload={payload}||t={t}||{key_str}").as_bytes());
    format!("{digest:x}")
}

fn test_encode_decrypt_header(
    alg: &str,
    key: &[u8],
    sub_keys: Option<serde_json::Value>,
) -> String {
    use base64::Engine;
    let b64 = &base64::engine::general_purpose::STANDARD;
    let mut obj = serde_json::json!({
        "v": 1,
        "alg": alg,
        "key": b64.encode(key),
    });
    if let Some(sk) = sub_keys {
        obj["subKeys"] = sk;
    }
    b64.encode(obj.to_string().as_bytes())
}

fn make_sample_envelope() -> ProxyDecryptEnvelope {
    let mut algorithm_map = std::collections::HashMap::new();
    algorithm_map.insert("3".to_string(), "aes_gcm".to_string());
    algorithm_map.insert("2".to_string(), "aes_ecb".to_string());
    ProxyDecryptEnvelope {
        req_source: "form".to_string(),
        req_field: "data".to_string(),
        res_source: "json".to_string(),
        res_field: "payload".to_string(),
        algorithm: "aes_gcm".to_string(),
        algorithm_field: "ver".to_string(),
        algorithm_map,
        res_compress_header: "x-payload-compress".to_string(),
        res_sign_field: "sig".to_string(),
        res_sign_template: "payload={{payload}}||t={{t}}||{{key}}".to_string(),
        batch_array_field: "items".to_string(),
        batch_id_field: "id".to_string(),
        batch_cipher_field: "body".to_string(),
        batch_algorithm_field: "ver".to_string(),
        label_fields: String::new(),
    }
}

fn make_envelope_header_rule() -> ProxyDecryptRule {
    ProxyDecryptRule {
        id: "dec-env".to_string(),
        name: "Envelope Demo".to_string(),
        enabled: true,
        host_pattern: "*.example.com".to_string(),
        path_pattern: "/rpc".to_string(),
        preset: "envelope".to_string(),
        key_source: "header".to_string(),
        header_name: super::decrypt::DEFAULT_DECRYPT_HEADER.to_string(),
        static_key: String::new(),
        strip_header: true,
        envelope: Some(make_sample_envelope()),
    }
}

#[test]
fn envelope_aes_gcm_decrypt_gzip_and_sign_verify() {
    use super::decrypt::extract_and_strip_decrypt_context;
    use super::store::build_flow_detail_with_rules;

    let key_str = "0123456789abcdef";
    let key = key_str.as_bytes();
    let req_plain = r#"{"roomId":123,"mode":"auto"}"#;
    let res_plain = r#"{"ok":true,"list":[{"id":"n1"}]}"#;
    let req_cipher_b64 = test_encrypt_aes_gcm(key, &[1u8; 12], req_plain.as_bytes());

    let mut gz_encoder = GzEncoder::new(Vec::new(), Compression::default());
    gz_encoder.write_all(res_plain.as_bytes()).unwrap();
    let gz_bytes = gz_encoder.finish().unwrap();
    let res_cipher_b64 = test_encrypt_aes_gcm(key, &[2u8; 12], &gz_bytes);
    let ts = "1735350000000";
    let good_sign = test_md5_sign(&res_cipher_b64, ts, key_str);

    let mut headers = http::HeaderMap::new();
    headers.insert(
        "x-logcat-studio-decrypt-key",
        http::HeaderValue::from_str(&test_encode_decrypt_header("3", key, None)).unwrap(),
    );
    let ctx = extract_and_strip_decrypt_context(
        "api.example.com",
        "/rpc",
        &[make_envelope_header_rule()],
        &mut headers,
    )
    .expect("should extract decrypt context");
    assert!(headers.get("x-logcat-studio-decrypt-key").is_none());
    assert!(!format!("{ctx:?}").contains(key_str));

    let mut flow = make_dummy_flow(
        "POST",
        "https",
        "api.example.com",
        "/rpc",
        Some(200),
        "application/json",
    );
    flow.req_headers.push(ProxyHeaderPair {
        name: "content-type".to_string(),
        value: "application/x-www-form-urlencoded".to_string(),
    });
    flow.res_headers.push(ProxyHeaderPair {
        name: "x-payload-compress".to_string(),
        value: "gzip".to_string(),
    });
    let encoded_data = url_form_encode(&req_cipher_b64);
    flow.req_body = format!("ver=3&data={encoded_data}").into_bytes();
    flow.res_body = serde_json::json!({
        "t": 1735350000000i64,
        "sig": good_sign,
        "payload": res_cipher_b64,
    })
    .to_string()
    .into_bytes();
    flow.decrypt_ctx = Some(ctx);

    let detail = build_flow_detail_with_rules(&flow, &[]);
    let req_dec = detail.req_decrypted.expect("req decrypted");
    assert_eq!(req_dec.status, "ok");
    assert_eq!(req_dec.algorithm, "AES-GCM (ver=3)");
    let req_json: serde_json::Value =
        serde_json::from_str(req_dec.body.unwrap().text.as_deref().unwrap()).unwrap();
    assert_eq!(req_json["roomId"], 123);

    let res_dec = detail.res_decrypted.expect("res decrypted");
    assert_eq!(res_dec.status, "ok");
    assert_eq!(res_dec.signature_valid, Some(true));
    assert!(res_dec.gunzipped);
    let res_json: serde_json::Value =
        serde_json::from_str(res_dec.body.unwrap().text.as_deref().unwrap()).unwrap();
    assert_eq!(res_json["list"][0]["id"], "n1");

    // 验签失败应标记为 Some(false)
    let bad_flow = {
        let mut f = flow.clone();
        f.res_body = serde_json::json!({
            "t": 1735350000000i64,
            "sig": "00000000000000000000000000000000",
            "payload": res_cipher_b64,
        })
        .to_string()
        .into_bytes();
        f
    };
    let bad_detail = build_flow_detail_with_rules(&bad_flow, &[]);
    assert_eq!(
        bad_detail.res_decrypted.unwrap().signature_valid,
        Some(false)
    );
}

fn url_form_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[test]
fn envelope_dynamic_ecb_and_nested_batch_decrypt() {
    use super::decrypt::FlowDecryptContext;
    use super::store::build_flow_detail_with_rules;
    use std::collections::HashMap;
    use zeroize::Zeroizing;

    // 1. 动态字段映射 AES-ECB 往返
    let key = b"abcdef0123456789";
    let req_cipher = test_encrypt_aes_ecb_pkcs7(key, br#"{"hello":"ecb"}"#);
    let res_cipher = test_encrypt_aes_ecb_pkcs7(key, br#"{"ok":true,"val":42}"#);
    let mut flow = make_dummy_flow(
        "POST",
        "https",
        "api.example.com",
        "/rpc",
        Some(200),
        "application/json",
    );
    flow.req_body = format!("ver=2&data={}", url_form_encode(&req_cipher)).into_bytes();
    flow.res_body = serde_json::json!({
        "t": 1700000000,
        "sig": test_md5_sign(&res_cipher, "1700000000", "abcdef0123456789"),
        "payload": res_cipher,
    })
    .to_string()
    .into_bytes();
    flow.decrypt_ctx = Some(FlowDecryptContext {
        preset: "envelope".to_string(),
        rule_name: "Envelope".to_string(),
        key_source: "header".to_string(),
        algo_hint: Some("2".to_string()),
        envelope: Some(make_sample_envelope()),
        key: Zeroizing::new(key.to_vec()),
        sub_keys: HashMap::new(),
        header_error: None,
        warnings: Vec::new(),
    });
    let detail = build_flow_detail_with_rules(&flow, &[]);
    assert_eq!(
        detail.req_decrypted.as_ref().unwrap().algorithm,
        "AES-ECB (ver=2)"
    );
    assert!(
        detail
            .req_decrypted
            .unwrap()
            .body
            .unwrap()
            .text
            .unwrap()
            .contains("ecb")
    );
    assert_eq!(
        detail.res_decrypted.as_ref().unwrap().signature_valid,
        Some(true)
    );
    assert!(
        detail
            .res_decrypted
            .unwrap()
            .body
            .unwrap()
            .text
            .unwrap()
            .contains("42")
    );

    // 2. 批量嵌套子项双层解密
    let sub_key = b"subkey0123456789";
    let sub_cipher = test_encrypt_aes_gcm(sub_key, &[9u8; 12], br#"{"nodeId":"d99"}"#);
    let outer_json = serde_json::json!({
        "group": 1,
        "items": [{
            "id": "sub-req-1",
            "ver": "3",
            "body": sub_cipher,
        }]
    })
    .to_string();
    let outer_cipher = test_encrypt_aes_gcm(key, &[8u8; 12], outer_json.as_bytes());
    let mut sub_keys = HashMap::new();
    sub_keys.insert("sub-req-1".to_string(), Zeroizing::new(sub_key.to_vec()));
    let mut bflow = make_dummy_flow(
        "POST",
        "https",
        "api.example.com",
        "/rpc",
        Some(200),
        "application/json",
    );
    bflow.req_body = format!("ver=3&data={}", url_form_encode(&outer_cipher)).into_bytes();
    bflow.decrypt_ctx = Some(FlowDecryptContext {
        preset: "envelope".to_string(),
        rule_name: "Envelope".to_string(),
        key_source: "header".to_string(),
        algo_hint: Some("3".to_string()),
        envelope: Some(make_sample_envelope()),
        key: Zeroizing::new(key.to_vec()),
        sub_keys,
        header_error: None,
        warnings: Vec::new(),
    });
    let bdetail = build_flow_detail_with_rules(&bflow, &[]);
    let breq = bdetail.req_decrypted.unwrap();
    assert_eq!(breq.status, "ok");
    assert_eq!(breq.batch_decrypted_count, Some(1));
    assert_eq!(breq.batch_total_count, Some(1));
    let parsed: serde_json::Value =
        serde_json::from_str(breq.body.unwrap().text.as_deref().unwrap()).unwrap();
    assert_eq!(parsed["items"][0]["body"]["nodeId"], "d99");
}

#[test]
fn generic_aes_gcm_and_ecb_static_rules() {
    use super::store::build_flow_detail_with_rules;

    let key_str = "0123456789abcdef0123456789abcdef";
    let key = key_str.as_bytes();
    let gcm_rule = ProxyDecryptRule {
        id: "g1".to_string(),
        name: "GCM Rule".to_string(),
        enabled: true,
        host_pattern: "gcm.example.com".to_string(),
        path_pattern: String::new(),
        preset: "aes_gcm".to_string(),
        key_source: "static".to_string(),
        header_name: String::new(),
        static_key: key_str.to_string(),
        strip_header: true,
        envelope: None,
    };
    let mut gflow = make_dummy_flow(
        "POST",
        "https",
        "gcm.example.com",
        "/v1",
        Some(200),
        "text/plain",
    );
    gflow.req_body = test_encrypt_aes_gcm(key, &[3u8; 12], br#"{"k":"gcm"}"#).into_bytes();
    let gdetail = build_flow_detail_with_rules(&gflow, &[gcm_rule]);
    assert!(
        gdetail
            .req_decrypted
            .unwrap()
            .body
            .unwrap()
            .text
            .unwrap()
            .contains("gcm")
    );

    let ecb_rule = ProxyDecryptRule {
        id: "e1".to_string(),
        name: "ECB Rule".to_string(),
        enabled: true,
        host_pattern: "ecb.example.com".to_string(),
        path_pattern: String::new(),
        preset: "aes_ecb".to_string(),
        key_source: "static".to_string(),
        header_name: String::new(),
        static_key: format!(
            "hex:{}",
            key.iter().map(|b| format!("{b:02x}")).collect::<String>()
        ),
        strip_header: true,
        envelope: None,
    };
    let mut eflow = make_dummy_flow(
        "POST",
        "https",
        "ecb.example.com",
        "/v1",
        Some(200),
        "text/plain",
    );
    eflow.res_body = test_encrypt_aes_ecb_pkcs7(key, br#"{"k":"ecb"}"#).into_bytes();
    let edetail = build_flow_detail_with_rules(&eflow, &[ecb_rule]);
    assert!(
        edetail
            .res_decrypted
            .unwrap()
            .body
            .unwrap()
            .text
            .unwrap()
            .contains("ecb")
    );
}

#[tokio::test]
async fn loopback_proxy_extracts_and_strips_decrypt_header() {
    let key_str = "0123456789abcdef";
    let key = key_str.as_bytes();
    let req_cipher = test_encrypt_aes_gcm(key, &[4u8; 12], br#"{"ping":"pong"}"#);
    let res_cipher = test_encrypt_aes_gcm(key, &[5u8; 12], br#"{"ok":true,"msg":"done"}"#);
    let res_sign = test_md5_sign(&res_cipher, "1700000001", key_str);
    let res_json = serde_json::json!({
        "t": 1700000001,
        "sig": res_sign,
        "payload": res_cipher,
    })
    .to_string();

    // 上游回环服务：断言未收到 X-Logcat-Studio-Decrypt-Key
    let up_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let up_addr = up_listener.local_addr().unwrap();
    let saw_leaked_header = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let saw_c = Arc::clone(&saw_leaked_header);
    let res_json_c = res_json.clone();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = up_listener.accept().await {
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let raw = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            if raw.contains("x-logcat-studio-decrypt-key") {
                saw_c.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{res_json_c}",
                res_json_c.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let ca_dir = make_temp_dir("decrypt_strip");
    let ca = Arc::new(ensure_or_load_ca(&ca_dir, false).unwrap());
    let upstream_tls = super::ca::get_shared_upstream_tls_config().await.unwrap();
    let store = Arc::new(Mutex::new(ProxyFlowStore::new()));
    let notify = Arc::new(Notify::new());
    let rule = ProxyDecryptRule {
        id: "r-loop".to_string(),
        name: "Loopback Envelope".to_string(),
        enabled: true,
        host_pattern: "127.0.0.1".to_string(),
        path_pattern: "/rpc".to_string(),
        preset: "envelope".to_string(),
        key_source: "header".to_string(),
        header_name: super::decrypt::DEFAULT_DECRYPT_HEADER.to_string(),
        static_key: String::new(),
        strip_header: true,
        envelope: Some(make_sample_envelope()),
    };
    let debug_cfg = ProxyDebugConfig {
        decrypt_rules: vec![rule],
        ..Default::default()
    };
    let ctx = create_shared_ctx(
        ca,
        Vec::new(),
        upstream_tls,
        Arc::clone(&store),
        notify,
        ProxySslPolicy::default(),
        ProxyUpstreamConfig::default(),
        debug_cfg,
        Arc::new(BreakpointHub::new()),
        None,
    );
    let srv = start_proxy_server(0, "usb", ctx).await.unwrap();
    let mut client = TcpStream::connect(("127.0.0.1", srv.port)).await.unwrap();
    let body = format!("ver=3&data={}", url_form_encode(&req_cipher));
    let hdr_val = test_encode_decrypt_header("3", key, None);
    let req_raw = format!(
        "POST http://127.0.0.1:{}/rpc HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/x-www-form-urlencoded\r\nX-Logcat-Studio-Decrypt-Key: {hdr_val}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        up_addr.port(),
        up_addr.port(),
        body.len()
    );
    client.write_all(req_raw.as_bytes()).await.unwrap();
    let mut resp_buf = Vec::new();
    let _ = client.read_to_end(&mut resp_buf).await;
    let _ = srv.shutdown_tx.send(true);

    assert!(
        !saw_leaked_header.load(std::sync::atomic::Ordering::SeqCst),
        "decrypt header must be stripped before forwarding to upstream"
    );

    let flow = store.lock().await.clone_flow(1).expect("captured flow #1");
    assert!(
        flow.req_headers
            .iter()
            .all(|h| !h.name.eq_ignore_ascii_case("x-logcat-studio-decrypt-key"))
    );
    let detail = super::store::build_flow_detail_with_rules(&flow, &[]);
    assert!(
        !detail
            .curl
            .to_ascii_lowercase()
            .contains("x-logcat-studio-decrypt-key")
    );
    let mut har_buf = Vec::new();
    super::har::write_flows_to_har_bounded(&[flow], &mut har_buf, 1024 * 1024).unwrap();
    let har_str = String::from_utf8(har_buf).unwrap().to_ascii_lowercase();
    assert!(!har_str.contains("x-logcat-studio-decrypt-key"));
    assert!(
        detail
            .req_decrypted
            .unwrap()
            .body
            .unwrap()
            .text
            .unwrap()
            .contains("pong")
    );
    assert_eq!(
        detail.res_decrypted.as_ref().unwrap().signature_valid,
        Some(true)
    );
    assert!(
        detail
            .res_decrypted
            .unwrap()
            .body
            .unwrap()
            .text
            .unwrap()
            .contains("ok")
    );

    let _ = std::fs::remove_dir_all(&ca_dir);
}

#[test]
fn decrypt_review_fixes_strip_disabled_static_invalid_and_numeric_batch() {
    use super::decrypt::{FlowDecryptContext, extract_and_strip_decrypt_context};
    use super::store::build_flow_detail_with_rules;
    use std::collections::HashMap;
    use zeroize::Zeroizing;

    // 1. 自定义 Header 在规则被禁用或路径未命中时仍应强制剥离
    let disabled_rule = ProxyDecryptRule {
        id: "dis-1".to_string(),
        name: "Disabled Custom".to_string(),
        enabled: false,
        host_pattern: "api.example.com".to_string(),
        path_pattern: "/rpc".to_string(),
        preset: "aes_gcm".to_string(),
        key_source: "header".to_string(),
        header_name: "X-Custom-Decrypt-Key".to_string(),
        static_key: String::new(),
        strip_header: true,
        envelope: None,
    };
    let mut hdrs = http::HeaderMap::new();
    hdrs.insert(
        "x-custom-decrypt-key",
        http::HeaderValue::from_static("0123456789abcdef"),
    );
    let ctx = extract_and_strip_decrypt_context(
        "other.example.com",
        "/other",
        &[disabled_rule],
        &mut hdrs,
    );
    assert!(ctx.is_none());
    assert!(hdrs.get("x-custom-decrypt-key").is_none());

    // 2. static 规则抓包阶段不分配上下文（避免无关 GET 请求误标 decrypted）
    let bad_static = ProxyDecryptRule {
        id: "bad-st".to_string(),
        name: "Bad Static".to_string(),
        enabled: true,
        host_pattern: "static.example.com".to_string(),
        path_pattern: String::new(),
        preset: "aes_gcm".to_string(),
        key_source: "static".to_string(),
        header_name: String::new(),
        static_key: "too-short".to_string(),
        strip_header: true,
        envelope: None,
    };
    let mut hdrs2 = http::HeaderMap::new();
    assert!(
        extract_and_strip_decrypt_context(
            "static.example.com",
            "/favicon.ico",
            std::slice::from_ref(&bad_static),
            &mut hdrs2,
        )
        .is_none()
    );

    // 3. 静态 Key 长度不合法时在有正文的一侧明确返回 error（且不回显密钥内容）
    let mut sflow = make_dummy_flow(
        "POST",
        "https",
        "static.example.com",
        "/v1",
        Some(200),
        "text/plain",
    );
    sflow.req_body = b"abc".to_vec();
    let sdetail = build_flow_detail_with_rules(&sflow, &[bad_static]);
    let serr = sdetail.req_decrypted.expect("should return error view");
    assert_eq!(serr.status, "error");
    assert!(!serr.error.unwrap_or_default().contains("too-short"));
    assert!(sdetail.res_decrypted.is_none());

    // 4. 批量子项支持数字型 id 与算法版本字段
    let outer_key = b"0123456789abcdef";
    let sub_key = b"subkey0123456789";
    let sub_cipher = test_encrypt_aes_gcm(sub_key, &[7u8; 12], br#"{"ok":1}"#);
    let outer_json = serde_json::json!({
        "items": [{
            "id": 1001,
            "ver": 3,
            "body": sub_cipher,
        }]
    })
    .to_string();
    let outer_cipher = test_encrypt_aes_gcm(outer_key, &[6u8; 12], outer_json.as_bytes());
    let mut sub_keys = HashMap::new();
    sub_keys.insert("1001".to_string(), Zeroizing::new(sub_key.to_vec()));
    let mut bflow = make_dummy_flow(
        "POST",
        "https",
        "api.example.com",
        "/rpc",
        Some(200),
        "application/json",
    );
    bflow.req_body = format!("ver=3&data={}", url_form_encode(&outer_cipher)).into_bytes();
    bflow.decrypt_ctx = Some(FlowDecryptContext {
        preset: "envelope".to_string(),
        rule_name: "NumBatch".to_string(),
        key_source: "header".to_string(),
        algo_hint: Some("3".to_string()),
        envelope: Some(make_sample_envelope()),
        key: Zeroizing::new(outer_key.to_vec()),
        sub_keys,
        header_error: None,
        warnings: Vec::new(),
    });
    let bdetail = build_flow_detail_with_rules(&bflow, &[]);
    let breq = bdetail.req_decrypted.unwrap();
    assert_eq!(breq.batch_decrypted_count, Some(1));
    assert_eq!(breq.batch_total_count, Some(1));
}

#[test]
fn decrypt_enhancements_header_err_auto_query_batch_res_gzip_magic_and_cache() {
    use super::decrypt::{extract_and_strip_decrypt_context, summarize_decrypt_status};
    use super::store::build_flow_detail_and_cache;
    use base64::Engine;
    use md5::Digest;
    use std::collections::HashMap;

    // 1. Debug Header 格式错误时返回 header_error 且不回显原始密钥，同时仍强制剥离
    let mut bad_hdrs = http::HeaderMap::new();
    bad_hdrs.insert(
        "x-logcat-studio-decrypt-key",
        http::HeaderValue::from_static("short-secret-value"),
    );
    let err_ctx = extract_and_strip_decrypt_context(
        "api.example.com",
        "/rpc",
        &[make_envelope_header_rule()],
        &mut bad_hdrs,
    )
    .expect("should preserve header error context");
    assert!(bad_hdrs.get("x-logcat-studio-decrypt-key").is_none());
    assert!(err_ctx.header_error.is_some());
    assert!(
        !err_ctx
            .header_error
            .as_deref()
            .unwrap()
            .contains("short-secret-value")
    );
    let mut err_flow = make_dummy_flow(
        "POST",
        "https",
        "api.example.com",
        "/rpc",
        Some(200),
        "application/json",
    );
    err_flow.req_body = b"data=abc".to_vec();
    err_flow.decrypt_ctx = Some(err_ctx);
    let (err_detail, _) = build_flow_detail_and_cache(&err_flow, &[]);
    let err_view = err_detail.req_decrypted.as_ref().expect("error view");
    assert_eq!(err_view.status, "error");
    assert_eq!(
        summarize_decrypt_status(err_detail.req_decrypted.as_ref(), None),
        (true, Some("error".to_string()))
    );

    // 2. JSON Header 支持 hex: 主密钥与 subKeys，auto + URL Query 回退 + 嵌套路径 + 未知算法提示 +
    //    响应批量展开（含缺失 subKey 错误明细）+ GZIP 魔数自动解压 + 非 UTF-8 密钥 MD5 验签 + 标签提取
    let raw_key: [u8; 16] = [
        0xff, 0xfe, 0x01, 0x02, 0x80, 0x90, 0xa0, 0xb0, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77,
        0x88,
    ];
    let key_hex: String = format!(
        "hex:{}",
        raw_key
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    );
    let sub_key = b"subkey0123456789";
    let sub_cipher = test_encrypt_aes_gcm(sub_key, &[9u8; 12], br#"{"ok":true}"#);
    let mut alg_map = HashMap::new();
    alg_map.insert("3".to_string(), "aes_gcm".to_string());
    let env = ProxyDecryptEnvelope {
        req_source: "auto".to_string(),
        req_field: "postData, data".to_string(),
        res_source: "json".to_string(),
        res_field: "result.payload, payload".to_string(),
        algorithm: "aes_gcm".to_string(),
        algorithm_field: "et".to_string(),
        algorithm_map: alg_map,
        res_compress_header: "x-payload-compress".to_string(),
        res_sign_field: "sig".to_string(),
        res_sign_template: "p={{result.payload}}||{{key}}".to_string(),
        batch_array_field: "result.items".to_string(),
        batch_id_field: "id".to_string(),
        batch_cipher_field: "body".to_string(),
        batch_algorithm_field: String::new(),
        label_fields: "api,v".to_string(),
    };
    let rule = ProxyDecryptRule {
        id: "r-enh".to_string(),
        name: "Enhanced Envelope".to_string(),
        enabled: true,
        host_pattern: "*.example.com".to_string(),
        path_pattern: "/gw".to_string(),
        preset: "envelope".to_string(),
        key_source: "header".to_string(),
        header_name: super::decrypt::DEFAULT_DECRYPT_HEADER.to_string(),
        static_key: String::new(),
        strip_header: true,
        envelope: Some(env),
    };
    let hdr_json = serde_json::json!({
        "alg": "99",
        "key": key_hex,
        "subKeys": {
            "1": base64::engine::general_purpose::STANDARD.encode(sub_key)
        }
    })
    .to_string();
    let hdr_b64 = base64::engine::general_purpose::STANDARD.encode(hdr_json.as_bytes());
    let mut hdrs = http::HeaderMap::new();
    hdrs.insert(
        "x-logcat-studio-decrypt-key",
        http::HeaderValue::from_str(&hdr_b64).unwrap(),
    );
    let ctx = extract_and_strip_decrypt_context(
        "api.example.com",
        "/gw?api=foo.bar&v=1.0",
        std::slice::from_ref(&rule),
        &mut hdrs,
    )
    .expect("should parse hex key header");

    let req_cipher = test_encrypt_aes_gcm(&raw_key, &[1u8; 12], br#"{"ping":1}"#);
    let res_plain = serde_json::json!({
        "result": {
            "items": [
                { "id": 1, "body": sub_cipher },
                { "id": 2, "body": "AAAA" }
            ]
        }
    })
    .to_string();
    // 刻意不加 x-payload-compress 头，验证 GZIP 魔数自动解压
    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(res_plain.as_bytes()).unwrap();
    let res_cipher = test_encrypt_aes_gcm(&raw_key, &[2u8; 12], &gz.finish().unwrap());
    let mut sig_input = Vec::new();
    sig_input.extend_from_slice(b"p=");
    sig_input.extend_from_slice(res_cipher.as_bytes());
    sig_input.extend_from_slice(b"||");
    sig_input.extend_from_slice(&raw_key);
    let sig_hex = format!("{:x}", md5::Md5::digest(&sig_input));

    let mut flow = make_dummy_flow(
        "GET",
        "https",
        "api.example.com",
        &format!(
            "/gw?api=foo.bar&v=1.0&postData={}",
            url_form_encode(&req_cipher)
        ),
        Some(200),
        "application/json",
    );
    flow.res_body = serde_json::json!({
        "sig": sig_hex,
        "result": { "payload": res_cipher }
    })
    .to_string()
    .into_bytes();
    flow.decrypt_ctx = Some(ctx);

    let (detail, cache) = build_flow_detail_and_cache(&flow, std::slice::from_ref(&rule));
    let req_d = detail.req_decrypted.expect("req query fallback");
    assert_eq!(req_d.status, "ok");
    assert!(
        req_d
            .warnings
            .iter()
            .any(|w| w.contains("Unmapped algorithm"))
    );
    let res_d = detail.res_decrypted.expect("res decrypted");
    assert_eq!(res_d.status, "ok");
    assert_eq!(res_d.signature_valid, Some(true));
    assert!(res_d.gunzipped);
    assert_eq!(res_d.batch_decrypted_count, Some(1));
    assert_eq!(res_d.batch_total_count, Some(2));
    assert_eq!(res_d.batch_errors.len(), 1);
    assert!(res_d.batch_errors[0].contains("missing subKey"));
    assert_eq!(
        detail.summary.decrypt_label.as_deref(),
        Some("foo.bar · 1.0")
    );

    // 3. 响应头错标 gzip 但明文不是 gzip 时不应报错，应附带 warning
    let plain_res_cipher = test_encrypt_aes_gcm(&raw_key, &[3u8; 12], br#"{"plain":true}"#);
    let mut flow_bad_gz = flow.clone();
    flow_bad_gz.res_headers.push(ProxyHeaderPair {
        name: "x-payload-compress".to_string(),
        value: "gzip".to_string(),
    });
    flow_bad_gz.res_body = serde_json::json!({
        "result": { "payload": plain_res_cipher }
    })
    .to_string()
    .into_bytes();
    let (bad_gz_detail, _) = build_flow_detail_and_cache(&flow_bad_gz, std::slice::from_ref(&rule));
    let bad_gz_res = bad_gz_detail.res_decrypted.expect("plain fallback ok");
    assert_eq!(bad_gz_res.status, "ok");
    assert!(!bad_gz_res.gunzipped);
    assert!(bad_gz_res.warnings.iter().any(|w| w.contains("not gzip")));

    // 4. 缓存命中与列表明文检索
    let mut store = ProxyFlowStore::new();
    flow.decrypted_cache = cache;
    let _ = store.insert_flow(flow);
    let hit = store.list_flows_with_rules(
        &ProxyFlowFilter {
            query: Some("ping".to_string()),
            ..Default::default()
        },
        &[rule],
    );
    assert_eq!(hit.items.len(), 1);
    assert_eq!(hit.items[0].decrypt_label.as_deref(), Some("foo.bar · 1.0"));
}
