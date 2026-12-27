//! cURL 命令生成与标准 HAR 1.2 导出模块。

use super::store::{CapturedFlow, decompress_body, header_value};
use crate::session::adb_tools::shell_single_quote;
use chrono::{DateTime, Utc};
use serde_json::{Value, json};

/// 将单条抓包流转换为可直接复制到终端执行的 `curl` 命令（复用调用方已解压的请求体文本）。
pub fn build_curl_command_with_decoded(
    flow: &CapturedFlow,
    decoded_req_text: Option<&str>,
) -> String {
    let mut parts = vec!["curl".to_string()];
    if flow.summary.method != "GET" {
        parts.push("-X".to_string());
        parts.push(shell_single_quote(&flow.summary.method));
    }
    parts.push(shell_single_quote(&flow.summary.url));

    for h in &flow.req_headers {
        let lower = h.name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host" | "content-length" | "connection" | "proxy-connection" | "transfer-encoding"
        ) {
            continue;
        }
        parts.push("-H".to_string());
        parts.push(shell_single_quote(&format!("{}: {}", h.name, h.value)));
    }

    if let Some(text) = decoded_req_text {
        parts.push("--data-raw".to_string());
        parts.push(shell_single_quote(text));
    }

    parts.join(" \\\n  ")
}

/// 将单条抓包流转换为可直接复制到终端执行的 `curl` 命令（供单元测试调用）。
#[cfg(test)]
pub fn build_curl_command(flow: &CapturedFlow, req_encoding: Option<&str>) -> String {
    if flow.req_body.is_empty() {
        return build_curl_command_with_decoded(flow, None);
    }
    let (decoded, _) = decompress_body(&flow.req_body, req_encoding);
    let text = std::str::from_utf8(&decoded).ok();
    build_curl_command_with_decoded(flow, text)
}

/// 将抓包流集合序列化为标准 HAR 1.2 JSON 对象（可导入 Chrome DevTools / Charles / Reqable）。
pub fn export_flows_to_har(flows: &[CapturedFlow]) -> Value {
    let entries: Vec<Value> = flows
        .iter()
        .map(|f| {
            let started = DateTime::<Utc>::from_timestamp_millis(f.summary.started_at_ms)
                .unwrap_or_else(Utc::now)
                .to_rfc3339();
            let req_headers: Vec<Value> = f
                .req_headers
                .iter()
                .map(|h| json!({ "name": h.name, "value": h.value }))
                .collect();
            let res_headers: Vec<Value> = f
                .res_headers
                .iter()
                .map(|h| json!({ "name": h.name, "value": h.value }))
                .collect();

            let req_enc = header_value(&f.req_headers, "content-encoding");
            let req_ct = header_value(&f.req_headers, "content-type").unwrap_or("");
            let res_enc = header_value(&f.res_headers, "content-encoding");
            let res_ct = header_value(&f.res_headers, "content-type").unwrap_or("");

            let mut request = json!({
                "method": f.summary.method,
                "url": f.summary.url,
                "httpVersion": "HTTP/1.1",
                "cookies": [],
                "headers": req_headers,
                "queryString": [],
                "headersSize": -1,
                "bodySize": f.summary.req_size,
            });
            if !f.req_body.is_empty() {
                let (decoded, _) = decompress_body(&f.req_body, req_enc);
                if let Ok(text) = std::str::from_utf8(&decoded) {
                    request["postData"] = json!({
                        "mimeType": req_ct,
                        "text": text,
                    });
                }
            }

            let (res_decoded, _) = decompress_body(&f.res_body, res_enc);
            let res_content = if let Ok(text) = std::str::from_utf8(&res_decoded) {
                json!({
                    "size": f.summary.res_size,
                    "mimeType": res_ct,
                    "text": text,
                })
            } else {
                json!({
                    "size": f.summary.res_size,
                    "mimeType": res_ct,
                })
            };

            json!({
                "startedDateTime": started,
                "time": f.summary.duration_ms,
                "request": request,
                "response": {
                    "status": f.summary.status.unwrap_or(0),
                    "statusText": "",
                    "httpVersion": "HTTP/1.1",
                    "cookies": [],
                    "headers": res_headers,
                    "content": res_content,
                    "redirectURL": "",
                    "headersSize": -1,
                    "bodySize": f.summary.res_size,
                },
                "cache": {},
                "timings": {
                    "send": 0,
                    "wait": f.summary.duration_ms,
                    "receive": 0,
                }
            })
        })
        .collect();

    json!({
        "log": {
            "version": "1.2",
            "creator": {
                "name": "Logcat Studio",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "entries": entries,
        }
    })
}
