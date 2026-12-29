//! iOS 实时日志采集任务模块。
//!
//! 优先通过 `os_trace_relay` 接收结构化 `os_log` 流；若因非配对/非信任类错误无法启动，
//! 自动回退到 `syslog_relay` 文本日志流。直接复用 `session::stream` 的批量提交、节流与断线退避原语。

use super::parser::{lookup_bundle_id, os_trace_to_log_entry, syslog_line_to_log_entry};
use super::{
    IosAppIndex, IosDeviceCache, build_provider, fetch_ios_app_index, find_usbmuxd_device,
    is_device_locked_idevice_error, is_pairing_or_trust_idevice_error,
};
use crate::models::LogEntry;
use crate::session::StreamStore;
use crate::session::{
    cancellable_sleep, commit_batch, emit_stream_status, flush_unemitted_if_due, reconnect_delay,
};
use idevice::IdeviceService;
use idevice::services::os_trace_relay::{OsTraceLog, OsTraceRelayClient, OsTraceRelayReceiver};
use idevice::services::syslog_relay::SyslogRelayClient;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio::sync::{Mutex, mpsc, oneshot, watch};

/// 单批最大直接刷盘条数（与 Android 流保持一致）。
const IOS_BATCH_MAX: usize = 256;
/// 建立日志流服务连接超时。
const IOS_CONNECT_TIMEOUT: Duration = Duration::from_secs(4);
/// 空闲探测周期：仅当超过该时长未收到任何日志时才向 `usbmuxd` 确认设备是否仍在线，避免静默/锁屏设备被误断。
const IOS_LIVENESS_IDLE_THRESHOLD: Duration = Duration::from_secs(15);
/// 长流期间按需刷新已安装应用索引的最小间隔。
const IOS_APP_REFRESH_INTERVAL: Duration = Duration::from_secs(60);

enum IosLogStream {
    OsTrace(OsTraceRelayReceiver),
    Syslog(SyslogRelayClient),
}

enum RawIosItem {
    OsTrace(OsTraceLog),
    Syslog(String),
}

/// RAII 守卫：当外层 `spawn_ios_log_reader` 被 `stop_stream_stores` 强制 `abort()` 时，
/// 同步中止底层 `pump_handle` 读取任务，防止孤儿任务持续占用 `usbmuxd` 连接。
struct AbortOnDropGuard(Option<tauri::async_runtime::JoinHandle<()>>);

impl AbortOnDropGuard {
    async fn stop(mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
            let _ = handle.await;
        }
    }
}

impl Drop for AbortOnDropGuard {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

/// 将后台刷新得到的 `IosAppIndex` 回填至缓冲区尚缺包名的条目，同步维护 `total_bytes` 与 `max_bytes` 淘汰不变量。
fn backfill_store_package_names(guard: &mut StreamStore, idx: &IosAppIndex) -> bool {
    for pkg in &idx.user_bundle_ids {
        guard.known_packages.insert(pkg);
    }
    let mut backfilled = false;
    for item in &mut guard.entries {
        if item.package_name.is_empty() && !item.process_name.is_empty() {
            let pkg = lookup_bundle_id(idx, &item.process_name, "");
            if !pkg.is_empty() {
                let before_bytes = item.approx_bytes();
                let mutable = Arc::make_mut(item);
                mutable.package_name = pkg;
                let after_bytes = mutable.approx_bytes();
                if after_bytes >= before_bytes {
                    guard.total_bytes =
                        guard.total_bytes.saturating_add(after_bytes - before_bytes);
                } else {
                    guard.total_bytes =
                        guard.total_bytes.saturating_sub(before_bytes - after_bytes);
                }
                backfilled = true;
            }
        }
    }
    if backfilled {
        while guard.total_bytes > guard.max_bytes && guard.entries.len() > 1 {
            if let Some(popped) = guard.entries.pop_front() {
                guard.total_bytes = guard.total_bytes.saturating_sub(popped.approx_bytes());
            }
        }
        guard.backfill_version = guard.backfill_version.saturating_add(1);
        guard.has_unemitted = true;
    }
    backfilled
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
            if *cancel_rx.borrow() || !ios_cache.is_effective_enabled() {
                break;
            }
            if attempt == 0 {
                emit_stream_status(&app, &stream_key, "connecting", None, 0);
            }

            let dev = match tokio::select! {
                res = find_usbmuxd_device(&ios_cache, &udid) => res,
                _ = cancel_rx.changed() => break,
            } {
                Ok(d) => d,
                Err(msg) => {
                    if !ios_cache.is_effective_enabled() {
                        break;
                    }
                    attempt = attempt.saturating_add(1);
                    emit_stream_status(&app, &stream_key, "reconnecting", Some(msg), attempt);
                    if cancellable_sleep(&mut cancel_rx, reconnect_delay(attempt)).await {
                        break;
                    }
                    continue;
                }
            };

            let provider = build_provider(&dev);

            // 尽力加载容器路径 / 进程名 -> Bundle ID 索引并预热自动补全包名集合（失败不阻断日志流）。
            let mut app_index: IosAppIndex = match tokio::select! {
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
                    idx
                }
                Err(_) => IosAppIndex::default(),
            };
            let mut last_app_refresh_at = Instant::now();
            let mut app_refresh_rx: Option<oneshot::Receiver<IosAppIndex>> = None;

            // 优先连接 os_trace_relay；明确属于锁屏或未配对/未信任错误时不盲目回退，直接上报结构化错误码供前端本地化展示。
            let trace_res = tokio::select! {
                res = tokio::time::timeout(IOS_CONNECT_TIMEOUT, async {
                    let client = OsTraceRelayClient::connect(&provider).await?;
                    client.start_trace(None).await
                }) => res,
                _ = cancel_rx.changed() => break,
            };

            let active_stream = match trace_res {
                Ok(Ok(rx)) => IosLogStream::OsTrace(rx),
                Ok(Err(e)) => {
                    let is_locked = is_device_locked_idevice_error(&e);
                    let is_untrusted = is_pairing_or_trust_idevice_error(&e);
                    let msg = e.to_string();
                    if is_locked || is_untrusted {
                        attempt = attempt.saturating_add(1);
                        let code = if is_locked {
                            "ERR_CODE:IOS_LOCKED"
                        } else {
                            "ERR_CODE:IOS_UNTRUSTED"
                        };
                        emit_stream_status(
                            &app,
                            &stream_key,
                            "error",
                            Some(code.to_string()),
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

            // 将非 cancellation-safe 的 socket 帧读取隔离到独立任务中，避免 `select!` 的 100ms 刷新定时器取消半包读取引发协议失步。
            let (item_tx, mut item_rx) =
                mpsc::channel::<Result<RawIosItem, String>>(IOS_BATCH_MAX * 2);
            let pump_guard = AbortOnDropGuard(Some(tauri::async_runtime::spawn(async move {
                let mut stream = active_stream;
                loop {
                    let next_item = match &mut stream {
                        IosLogStream::OsTrace(rx) => rx.next().await.map(RawIosItem::OsTrace),
                        IosLogStream::Syslog(client) => client.next().await.map(RawIosItem::Syslog),
                    };
                    match next_item {
                        Ok(item) => {
                            if item_tx.send(Ok(item)).await.is_err() {
                                break;
                            }
                        }
                        Err(e) => {
                            let _ = item_tx.send(Err(e.to_string())).await;
                            break;
                        }
                    }
                }
            })));

            let mut batch: Vec<LogEntry> = Vec::with_capacity(IOS_BATCH_MAX);
            let mut flush_tick = tokio::time::interval(Duration::from_millis(100));
            flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut liveness_tick = tokio::time::interval(IOS_LIVENESS_IDLE_THRESHOLD);
            liveness_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut last_rx_at = Instant::now();

            let disconnect_reason: Option<String> = loop {
                if !ios_cache.is_effective_enabled() {
                    break None;
                }
                // 非阻塞收割已完成的后台应用索引刷新结果，并回填缓冲区中尚缺包名的已有条目
                if let Some(rx) = &mut app_refresh_rx {
                    match rx.try_recv() {
                        Ok(idx) => {
                            {
                                let mut guard = store.lock().await;
                                backfill_store_package_names(&mut guard, &idx);
                            }
                            app_index = idx;
                            app_refresh_rx = None;
                        }
                        Err(oneshot::error::TryRecvError::Closed) => {
                            app_refresh_rx = None;
                        }
                        Err(oneshot::error::TryRecvError::Empty) => {}
                    }
                }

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
                    _ = liveness_tick.tick() => {
                        if last_rx_at.elapsed() >= IOS_LIVENESS_IDLE_THRESHOLD {
                            let alive = tokio::select! {
                                res = find_usbmuxd_device(&ios_cache, &udid) => res,
                                _ = cancel_rx.changed() => break None,
                            };
                            match alive {
                                Ok(new_dev) if new_dev.device_id != dev.device_id => {
                                    break Some("iOS device reconnected".to_string());
                                }
                                Ok(_) => {}
                                Err(err) => break Some(err),
                            }
                        }
                    }
                    maybe_res = item_rx.recv() => {
                        match maybe_res {
                            Some(Ok(raw_item)) => {
                                last_rx_at = Instant::now();
                                let entry_opt = match raw_item {
                                    RawIosItem::OsTrace(log) => {
                                        // 仅针对用户安装目录 `/containers/Bundle/Application/` 触发应用索引刷新，
                                        // 排除 SpringBoard.app / Applications/*.app 等系统应用避免每 60s 无效重拉。
                                        let is_user_app_path = log
                                            .filename
                                            .to_ascii_lowercase()
                                            .contains("/containers/bundle/application/");
                                        let entry = os_trace_to_log_entry(log, &app_index);
                                        if is_user_app_path
                                            && entry.package_name.is_empty()
                                            && app_refresh_rx.is_none()
                                            && last_app_refresh_at.elapsed() >= IOS_APP_REFRESH_INTERVAL
                                        {
                                            last_app_refresh_at = Instant::now();
                                            let (tx, rx) = oneshot::channel();
                                            let cache_clone = Arc::clone(&ios_cache);
                                            let udid_clone = udid.clone();
                                            tauri::async_runtime::spawn(async move {
                                                cache_clone.invalidate_apps(&udid_clone);
                                                if let Ok(idx) = fetch_ios_app_index(&cache_clone, &udid_clone).await {
                                                    let _ = tx.send(idx);
                                                }
                                            });
                                            app_refresh_rx = Some(rx);
                                        }
                                        Some(entry)
                                    }
                                    RawIosItem::Syslog(line) => {
                                        syslog_line_to_log_entry(&line, &app_index)
                                    }
                                };
                                if let Some(entry) = entry_opt {
                                    batch.push(entry);
                                    if batch.len() >= IOS_BATCH_MAX {
                                        commit_batch(&app, &stream_key, &store, &mut batch, false).await;
                                    }
                                }
                            }
                            Some(Err(err)) => break Some(err),
                            None => break Some("iOS log stream closed".to_string()),
                        }
                    }
                }
            };

            pump_guard.stop().await;

            if !batch.is_empty() {
                commit_batch(&app, &stream_key, &store, &mut batch, true).await;
            } else {
                flush_unemitted_if_due(&app, &stream_key, &store, true).await;
            }

            if *cancel_rx.borrow() || !ios_cache.is_effective_enabled() {
                ios_cache.stop_stdio_for_device(&udid);
                break;
            }
            if let Some(reason) = disconnect_reason {
                attempt = attempt.saturating_add(1);
                emit_stream_status(&app, &stream_key, "reconnecting", Some(reason), attempt);
                if cancellable_sleep(&mut cancel_rx, reconnect_delay(attempt)).await {
                    ios_cache.stop_stdio_for_device(&udid);
                    break;
                }
            }
        }
        ios_cache.stop_stdio_for_device(&udid);
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{EntryType, LogLevel};
    use std::collections::HashMap;

    fn make_entry(proc_name: &str, msg: &str) -> LogEntry {
        LogEntry {
            id: 0,
            entry_type: EntryType::Log,
            timestamp_sec: 1,
            timestamp_nanos: 0,
            pid: 100,
            tid: 100,
            uid: None,
            level: LogLevel::Info,
            tag: "App".to_string(),
            package_name: String::new(),
            process_name: proc_name.to_string(),
            message: msg.to_string(),
            is_crash: false,
            is_stacktrace: false,
            line_count: 1,
            buffer: "app".to_string(),
        }
    }

    #[test]
    fn backfill_updates_total_bytes_and_enforces_max_bytes() {
        let mut store = StreamStore::new("ios://test".to_string(), false, 1024);
        store.push_entry(make_entry("MyApp", "first"));
        store.push_entry(make_entry("MyApp", "second"));
        let entry_bytes = store.entries[0].approx_bytes();
        // 精确设置上限使回填 2 条长包名后必然超限并触发头部淘汰
        store.max_bytes = entry_bytes * 2 + 10;
        let long_pkg = "com.example.very.long.bundle.identifier.for.eviction";
        let mut exec_to_bundle = HashMap::new();
        exec_to_bundle.insert("MyApp".to_string(), long_pkg.to_string());
        let idx = IosAppIndex {
            path_to_bundle: HashMap::new(),
            exec_to_bundle,
            user_bundle_ids: vec![long_pkg.to_string()],
        };

        assert!(backfill_store_package_names(&mut store, &idx));
        let actual_sum: usize = store.entries.iter().map(|e| e.approx_bytes()).sum();
        assert_eq!(store.total_bytes, actual_sum);
        assert!(store.total_bytes <= store.max_bytes);
        assert_eq!(store.entries.len(), 1);
        assert_eq!(store.entries[0].package_name, long_pkg);
        assert_eq!(store.backfill_version, 1);
    }
}
