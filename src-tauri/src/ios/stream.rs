//! iOS 实时日志采集任务模块。
//!
//! 优先通过 `os_trace_relay` 接收结构化 `os_log` 流；若因非配对/非信任类错误无法启动，
//! 自动回退到 `syslog_relay` 文本日志流。直接复用 `session::stream` 的批量提交、节流与断线退避原语。

use super::parser::{os_trace_to_log_entry, syslog_line_to_log_entry};
use super::{
    IosDeviceCache, build_provider, fetch_ios_app_index, find_usbmuxd_device,
    is_pairing_or_trust_error,
};
use crate::models::LogEntry;
use crate::session::StreamStore;
use crate::session::{
    cancellable_sleep, commit_batch, emit_stream_status, flush_unemitted_if_due, reconnect_delay,
};
use idevice::IdeviceService;
use idevice::services::os_trace_relay::{OsTraceRelayClient, OsTraceRelayReceiver};
use idevice::services::syslog_relay::SyslogRelayClient;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tauri::AppHandle;
use tokio::sync::{Mutex, watch};

/// 单批最大直接刷盘条数（与 Android 流保持一致）。
const IOS_BATCH_MAX: usize = 256;
/// 建立日志流服务连接超时。
const IOS_CONNECT_TIMEOUT: Duration = Duration::from_secs(4);
/// 单次读取 `os_trace_relay` / `syslog_relay` 超时（防止拔线后半开连接长期阻塞）。
const IOS_READ_TIMEOUT: Duration = Duration::from_secs(20);

enum IosLogStream {
    OsTrace(OsTraceRelayReceiver),
    Syslog(SyslogRelayClient),
}

/// 启动后台 iOS 实时日志采集任务。
///
/// # 并发与取消
/// 收到 `cancel_rx` 变为 `true` 后立即退出循环；退出前尽力刷出缓冲区残留批次。
/// 内部不跨 `.await` 持有任何大栈数组，确保兼容 Windows 默认 1 MiB 线程栈。
pub(crate) fn spawn_ios_log_reader(
    app: AppHandle,
    udid: String,
    stream_key: String,
    store: Arc<Mutex<StreamStore>>,
    ios_cache: Arc<IosDeviceCache>,
    mut cancel_rx: watch::Receiver<bool>,
) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        let mut attempt: u32 = 0;

        loop {
            if *cancel_rx.borrow() {
                break;
            }
            if attempt == 0 {
                emit_stream_status(&app, &stream_key, "connecting", None, 0);
            }

            let dev = match tokio::select! {
                res = find_usbmuxd_device(&udid) => res,
                _ = cancel_rx.changed() => break,
            } {
                Ok(d) => d,
                Err(msg) => {
                    attempt = attempt.saturating_add(1);
                    emit_stream_status(&app, &stream_key, "reconnecting", Some(msg), attempt);
                    if cancellable_sleep(&mut cancel_rx, reconnect_delay(attempt)).await {
                        break;
                    }
                    continue;
                }
            };

            let provider = build_provider(&dev);

            // 尽力加载进程名 -> Bundle ID 索引并预热自动补全包名集合（失败不阻断日志流）。
            let exec_to_bundle: HashMap<String, String> = match tokio::select! {
                res = fetch_ios_app_index(&ios_cache, &udid) => res,
                _ = cancel_rx.changed() => break,
            } {
                Ok(idx) => {
                    if !idx.user_bundle_ids.is_empty() {
                        let mut guard = store.lock().await;
                        for pkg in &idx.user_bundle_ids {
                            guard.known_packages.insert(pkg);
                        }
                    }
                    idx.exec_to_bundle
                }
                Err(_) => HashMap::new(),
            };

            // 优先连接 os_trace_relay；明确属于未配对/未信任错误时不盲目回退，直接上报友好提示。
            let trace_res = tokio::select! {
                res = tokio::time::timeout(IOS_CONNECT_TIMEOUT, async {
                    let client = OsTraceRelayClient::connect(&provider).await?;
                    client.start_trace(None).await
                }) => res,
                _ = cancel_rx.changed() => break,
            };

            let mut active_stream = match trace_res {
                Ok(Ok(rx)) => IosLogStream::OsTrace(rx),
                Ok(Err(e)) => {
                    let msg = e.to_string();
                    if is_pairing_or_trust_error(&msg) {
                        attempt = attempt.saturating_add(1);
                        emit_stream_status(
                            &app,
                            &stream_key,
                            "error",
                            Some(
                                "iOS device is not trusted. Unlock the device and tap Trust."
                                    .to_string(),
                            ),
                            attempt,
                        );
                        if cancellable_sleep(&mut cancel_rx, reconnect_delay(attempt)).await {
                            break;
                        }
                        continue;
                    }
                    // 非配对错误尝试回退 syslog_relay
                    let syslog_res = tokio::select! {
                        res = tokio::time::timeout(
                            IOS_CONNECT_TIMEOUT,
                            SyslogRelayClient::connect(&provider),
                        ) => res,
                        _ = cancel_rx.changed() => break,
                    };
                    match syslog_res {
                        Ok(Ok(client)) => IosLogStream::Syslog(client),
                        Ok(Err(se)) => {
                            attempt = attempt.saturating_add(1);
                            emit_stream_status(
                                &app,
                                &stream_key,
                                "reconnecting",
                                Some(format!("os_trace_relay: {msg}; syslog_relay: {se}")),
                                attempt,
                            );
                            if cancellable_sleep(&mut cancel_rx, reconnect_delay(attempt)).await {
                                break;
                            }
                            continue;
                        }
                        Err(_) => {
                            attempt = attempt.saturating_add(1);
                            emit_stream_status(
                                &app,
                                &stream_key,
                                "reconnecting",
                                Some("Timed out starting iOS log relay".to_string()),
                                attempt,
                            );
                            if cancellable_sleep(&mut cancel_rx, reconnect_delay(attempt)).await {
                                break;
                            }
                            continue;
                        }
                    }
                }
                Err(_) => {
                    attempt = attempt.saturating_add(1);
                    emit_stream_status(
                        &app,
                        &stream_key,
                        "reconnecting",
                        Some("Timed out connecting to os_trace_relay".to_string()),
                        attempt,
                    );
                    if cancellable_sleep(&mut cancel_rx, reconnect_delay(attempt)).await {
                        break;
                    }
                    continue;
                }
            };

            attempt = 0;
            emit_stream_status(&app, &stream_key, "streaming", None, 0);

            let mut batch: Vec<LogEntry> = Vec::with_capacity(IOS_BATCH_MAX);
            let mut flush_tick = tokio::time::interval(Duration::from_millis(100));
            flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            let disconnect_reason: Option<String> = loop {
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            break None;
                        }
                    }
                    _ = flush_tick.tick() => {
                        if !batch.is_empty() {
                            commit_batch(&app, &stream_key, &store, &mut batch, false).await;
                        } else {
                            flush_unemitted_if_due(&app, &stream_key, &store, false).await;
                        }
                    }
                    res = async {
                        match &mut active_stream {
                            IosLogStream::OsTrace(rx) => {
                                match tokio::time::timeout(IOS_READ_TIMEOUT, rx.next()).await {
                                    Ok(Ok(log)) => Ok(Some(os_trace_to_log_entry(log, &exec_to_bundle))),
                                    Ok(Err(e)) => Err(e.to_string()),
                                    Err(_) => Err("iOS log stream timed out".to_string()),
                                }
                            }
                            IosLogStream::Syslog(client) => {
                                match tokio::time::timeout(IOS_READ_TIMEOUT, client.next()).await {
                                    Ok(Ok(line)) => Ok(syslog_line_to_log_entry(&line, &exec_to_bundle)),
                                    Ok(Err(e)) => Err(e.to_string()),
                                    Err(_) => Err("iOS syslog stream timed out".to_string()),
                                }
                            }
                        }
                    } => {
                        match res {
                            Ok(Some(entry)) => {
                                batch.push(entry);
                                if batch.len() >= IOS_BATCH_MAX {
                                    commit_batch(&app, &stream_key, &store, &mut batch, false).await;
                                }
                            }
                            Ok(None) => {}
                            Err(err) => break Some(err),
                        }
                    }
                }
            };

            if !batch.is_empty() {
                commit_batch(&app, &stream_key, &store, &mut batch, true).await;
            } else {
                flush_unemitted_if_due(&app, &stream_key, &store, true).await;
            }

            if *cancel_rx.borrow() {
                break;
            }
            if let Some(reason) = disconnect_reason {
                attempt = attempt.saturating_add(1);
                emit_stream_status(&app, &stream_key, "reconnecting", Some(reason), attempt);
                if cancellable_sleep(&mut cancel_rx, reconnect_delay(attempt)).await {
                    break;
                }
            }
        }
    })
}
