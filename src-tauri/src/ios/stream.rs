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
use idevice::services::os_trace_relay::{
    LogLevel as OsLogLevel, OsTraceLog, OsTraceRelayClient, SyslogLabel,
};
use idevice::services::syslog_relay::SyslogRelayClient;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Mutex, mpsc, oneshot, watch};

/// 单批最大直接刷盘条数（与 Android 流保持一致）。
const IOS_BATCH_MAX: usize = 256;
/// 建立日志流服务连接超时。
const IOS_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 空闲探测周期：仅当超过该时长未收到任何日志时才向 `usbmuxd` 确认设备是否仍在线，避免静默/锁屏设备被误断。
const IOS_LIVENESS_IDLE_THRESHOLD: Duration = Duration::from_secs(20);
/// `os_trace_relay` 固定二进制头部长度（与 `idevice 0.1.69` 协议定义对齐）。
const OS_TRACE_ENTRY_HEADER_LEN: usize = 129;
/// `os_trace_relay` 控制 plist 响应体上限（4 MiB）。
const OS_TRACE_MAX_CONTROL_LEN: usize = 4 * 1024 * 1024;
/// `os_trace_relay` 单条数据帧上限（16 MiB）。
const OS_TRACE_MAX_PACKET_LEN: usize = 16 * 1024 * 1024;
/// `SafeOsTraceReader` 堆分配读缓冲大小（64 KiB，避免在 `async fn` 栈上跨 `.await` 持有大数组）。
const OS_TRACE_READ_BUF_LEN: usize = 64 * 1024;
/// 长流期间按需刷新已安装应用索引的最小间隔。
const IOS_APP_REFRESH_INTERVAL: Duration = Duration::from_secs(60);
/// 活跃日志流发生偶发瞬态中断后的静默快重连退避（ms），避免短抖动立即闪现中断横幅。
const IOS_SILENT_RECONNECT_DELAYS_MS: &[u64] = &[200, 400, 600];
/// 录屏/投屏启停宽限期内的静默快重连退避（ms），覆盖 USB 通道重配置窗口。
const IOS_CAPTURE_TRANSITION_SILENT_DELAYS_MS: &[u64] = &[200, 300, 400, 500, 700, 900, 1000];

/// 计算本次中断是否应先执行静默快重连；返回 `None` 时升级为向前端推送 `reconnecting` 状态横幅。
fn next_silent_reconnect_delay(
    had_active_stream: bool,
    in_capture_transition: bool,
    silent_retries_used: usize,
) -> Option<Duration> {
    let schedule = if in_capture_transition {
        IOS_CAPTURE_TRANSITION_SILENT_DELAYS_MS
    } else if had_active_stream {
        IOS_SILENT_RECONNECT_DELAYS_MS
    } else {
        return None;
    };
    schedule
        .get(silent_retries_used)
        .copied()
        .map(Duration::from_millis)
}

/// 读取变长定长字节字段并安全剥离末尾最多一个 `\0` 终止符（即使 `size == 0` 也不下溢 panic）。
fn take_cstr_lossy(tail: &[u8], size: usize) -> (String, &[u8]) {
    let take = size.min(tail.len());
    let slice = &tail[..take];
    let clean = slice.strip_suffix(&[0]).unwrap_or(slice);
    (String::from_utf8_lossy(clean).into_owned(), &tail[take..])
}

fn read_le_u16(buf: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([buf[offset], buf[offset + 1]])
}

fn read_le_u32(buf: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        buf[offset],
        buf[offset + 1],
        buf[offset + 2],
        buf[offset + 3],
    ])
}

fn read_le_u64(buf: &[u8], offset: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&buf[offset..offset + 8]);
    u64::from_le_bytes(b)
}

fn read_uuid_bytes(buf: &[u8], offset: usize) -> uuid::Uuid {
    let mut b = [0u8; 16];
    b.copy_from_slice(&buf[offset..offset + 16]);
    uuid::Uuid::from_bytes(b)
}

/// 无 panic、容忍未知日志级别与空字段的 `os_trace_relay` 单包解析器。
/// 返回 `None` 表示当前包损坏或被截断，外层帧循环可直接跳过并保持流同步。
fn parse_os_trace_packet(packet: &[u8]) -> Option<OsTraceLog> {
    if packet.len() < OS_TRACE_ENTRY_HEADER_LEN {
        return None;
    }
    let pid = read_le_u32(packet, 9);
    let procid = read_le_u64(packet, 13);
    let process_image_uuid = read_uuid_bytes(packet, 21);
    let seconds = read_le_u32(packet, 55);
    let microseconds = read_le_u32(packet, 63);
    let level = match packet[68] {
        0 => OsLogLevel::Notice,
        1 => OsLogLevel::Info,
        2 => OsLogLevel::Debug,
        0x10 => OsLogLevel::Error,
        0x11 => OsLogLevel::Fault,
        _ => OsLogLevel::Notice,
    };
    let mach_timestamp = read_le_u64(packet, 73);
    let thread_id = read_le_u64(packet, 83);
    let image_uuid = read_uuid_bytes(packet, 91);
    let image_name_size = read_le_u16(packet, 107) as usize;
    let message_size = read_le_u16(packet, 109) as usize;
    let image_offset = read_le_u32(packet, 113);
    let subsystem_size = read_le_u32(packet, 117) as usize;
    let category_size = read_le_u32(packet, 121) as usize;

    let tail = &packet[OS_TRACE_ENTRY_HEADER_LEN..];
    let filename_end = tail.iter().position(|&b| b == 0)?;
    let filename = String::from_utf8_lossy(&tail[..filename_end]).into_owned();
    let tail = &tail[filename_end + 1..];

    let (image_name, tail) = take_cstr_lossy(tail, image_name_size);
    let (message, tail) = take_cstr_lossy(tail, message_size);
    let (subsystem, tail) = take_cstr_lossy(tail, subsystem_size);
    let (category, _) = take_cstr_lossy(tail, category_size);

    let label = if !subsystem.is_empty() || !category.is_empty() {
        Some(SyslogLabel {
            subsystem,
            category,
        })
    } else {
        None
    };
    // 保持与 `parser.rs` 中 `< 1_000_000 => * 1_000` 约定一致，避免时间戳精度错位
    let timestamp = chrono::DateTime::from_timestamp(seconds as i64, microseconds.min(999_999))
        .unwrap_or_else(chrono::Utc::now)
        .naive_utc();

    Some(OsTraceLog {
        pid,
        timestamp,
        level,
        image_name,
        filename,
        message,
        label,
        procid,
        thread_id,
        image_offset,
        image_uuid,
        process_image_uuid,
        mach_timestamp,
    })
}

/// 带 64 KiB 堆读缓冲、无 panic 解析且容忍控制帧的 `os_trace_relay` 读取器。
///
/// 替代 `idevice 0.1.69` 内置的 `OsTraceRelayReceiver::next()`，规避空字段 `len - 1` 下溢 panic、
/// 未知 `LogLevel` 断连以及遇到 `0x01`/`0x03` 帧直接失步退出等问题。
struct SafeOsTraceReader {
    client: OsTraceRelayClient,
    buf: Vec<u8>,
    pos: usize,
    filled: usize,
    pkt_buf: Vec<u8>,
}

impl SafeOsTraceReader {
    /// 发送 `StartActivity` 请求并校验响应头，建立带缓冲的日志读取器。
    async fn start(mut client: OsTraceRelayClient) -> Result<Self, idevice::IdeviceError> {
        let mut req_dict = plist::Dictionary::new();
        req_dict.insert(
            "Request".to_string(),
            plist::Value::String("StartActivity".to_string()),
        );
        req_dict.insert("Pid".to_string(), plist::Value::Integer((-1i64).into()));
        req_dict.insert(
            "MessageFilter".to_string(),
            plist::Value::Integer(65_535i64.into()),
        );
        req_dict.insert(
            "StreamFlags".to_string(),
            plist::Value::Integer(60i64.into()),
        );
        let mut req_bytes = Vec::new();
        plist::Value::Dictionary(req_dict).to_writer_binary(&mut req_bytes)?;
        let len_prefix = (req_bytes.len() as u32).to_be_bytes();
        {
            let socket = client
                .get_socket()
                .ok_or(idevice::IdeviceError::NoEstablishedConnection)?;
            socket.write_all(&len_prefix).await?;
            socket.write_all(&req_bytes).await?;
            socket.flush().await?;
        }

        let mut reader = Self {
            client,
            buf: vec![0u8; OS_TRACE_READ_BUF_LEN],
            pos: 0,
            filled: 0,
            pkt_buf: Vec::with_capacity(4096),
        };
        let mut lead = [0u8; 1];
        reader.read_exact_into(&mut lead).await?;
        let mut len_buf = [0u8; 4];
        reader.read_exact_into(&mut len_buf).await?;
        let resp_len = u32::from_be_bytes(len_buf) as usize;
        if resp_len > OS_TRACE_MAX_CONTROL_LEN {
            return Err(idevice::IdeviceError::UnexpectedResponse(format!(
                "os_trace_relay StartActivity response too large: {resp_len}"
            )));
        }
        let mut resp_buf = vec![0u8; resp_len];
        reader.read_exact_into(&mut resp_buf).await?;
        let res: plist::Dictionary = plist::from_bytes(&resp_buf)?;
        match res.get("Status").and_then(|v| v.as_string()) {
            Some("RequestSuccessful") => Ok(reader),
            _ => Err(idevice::IdeviceError::UnexpectedResponse(
                "Status was not RequestSuccessful in StartActivity response".into(),
            )),
        }
    }

    /// 精确读取 `out.len()` 字节（优先消费堆缓冲，大块直接读入目标切片减少拷贝）。
    async fn read_exact_into(&mut self, mut out: &mut [u8]) -> std::io::Result<()> {
        let socket = self.client.get_socket().ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::NotConnected,
                "os_trace_relay socket closed",
            )
        })?;
        while !out.is_empty() {
            if self.pos < self.filled {
                let avail = self.filled - self.pos;
                let take = avail.min(out.len());
                out[..take].copy_from_slice(&self.buf[self.pos..self.pos + take]);
                self.pos += take;
                out = &mut out[take..];
                continue;
            }
            if out.len() >= self.buf.len() {
                let n = socket.read(out).await?;
                if n == 0 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "os_trace_relay returned EOF",
                    ));
                }
                out = &mut out[n..];
            } else {
                let n = socket.read(&mut self.buf).await?;
                if n == 0 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "os_trace_relay returned EOF",
                    ));
                }
                self.pos = 0;
                self.filled = n;
            }
        }
        Ok(())
    }

    /// 精确跳过指定字节数，用于在遇到控制帧/归档帧时保持分帧同步。
    async fn skip_exact(&mut self, mut remaining: usize) -> std::io::Result<()> {
        let socket = self.client.get_socket().ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::NotConnected,
                "os_trace_relay socket closed",
            )
        })?;
        while remaining > 0 {
            if self.pos < self.filled {
                let avail = self.filled - self.pos;
                let take = avail.min(remaining);
                self.pos += take;
                remaining -= take;
                continue;
            }
            let n = socket.read(&mut self.buf).await?;
            if n == 0 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "os_trace_relay returned EOF",
                ));
            }
            self.pos = 0;
            self.filled = n;
        }
        Ok(())
    }

    /// 读取并解析下一条有效日志条目，自动跳过控制帧与畸形单包。
    async fn next_log(&mut self) -> Result<OsTraceLog, String> {
        let mut type_byte = [0u8; 1];
        let mut len_buf = [0u8; 4];
        loop {
            self.read_exact_into(&mut type_byte)
                .await
                .map_err(|e| e.to_string())?;
            match type_byte[0] {
                0x02 => {
                    self.read_exact_into(&mut len_buf)
                        .await
                        .map_err(|e| e.to_string())?;
                    let pkt_len = u32::from_le_bytes(len_buf) as usize;
                    if pkt_len > OS_TRACE_MAX_PACKET_LEN {
                        return Err(format!("os_trace_relay packet too large: {pkt_len}"));
                    }
                    let mut pkt = std::mem::take(&mut self.pkt_buf);
                    pkt.resize(pkt_len, 0);
                    let read_res = self.read_exact_into(&mut pkt).await;
                    let parsed = read_res
                        .as_ref()
                        .ok()
                        .and_then(|_| parse_os_trace_packet(&pkt));
                    if pkt.capacity() > 64 * 1024 {
                        pkt.shrink_to(4096);
                    }
                    self.pkt_buf = pkt;
                    read_res.map_err(|e| e.to_string())?;
                    if let Some(log) = parsed {
                        return Ok(log);
                    }
                }
                0x03 => {
                    self.read_exact_into(&mut len_buf)
                        .await
                        .map_err(|e| e.to_string())?;
                    let skip_len = u32::from_le_bytes(len_buf) as usize;
                    if skip_len > OS_TRACE_MAX_PACKET_LEN {
                        return Err(format!("os_trace_relay 0x03 frame too large: {skip_len}"));
                    }
                    self.skip_exact(skip_len).await.map_err(|e| e.to_string())?;
                }
                0x01 => {
                    self.read_exact_into(&mut len_buf)
                        .await
                        .map_err(|e| e.to_string())?;
                    let skip_len = u32::from_be_bytes(len_buf) as usize;
                    if skip_len > OS_TRACE_MAX_CONTROL_LEN {
                        return Err(format!("os_trace_relay 0x01 frame too large: {skip_len}"));
                    }
                    self.skip_exact(skip_len).await.map_err(|e| e.to_string())?;
                }
                other => {
                    return Err(format!(
                        "Unexpected os_trace_relay packet type: 0x{other:02x}"
                    ));
                }
            }
        }
    }
}

enum IosLogStream {
    OsTrace(SafeOsTraceReader),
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
        let mut silent_retries_used: usize = 0;
        let mut had_active_stream = false;
        let mut last_app_index: Option<IosAppIndex> = None;

        loop {
            if *cancel_rx.borrow() || !ios_cache.is_effective_enabled() {
                break;
            }
            if attempt == 0 && !had_active_stream {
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
                    if let Some(delay) = next_silent_reconnect_delay(
                        had_active_stream,
                        ios_cache.is_in_capture_transition(&udid),
                        silent_retries_used,
                    ) {
                        silent_retries_used = silent_retries_used.saturating_add(1);
                        if cancellable_sleep(&mut cancel_rx, delay).await {
                            ios_cache.stop_stdio_for_device(&udid);
                            break;
                        }
                        continue;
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

            // 静默快重连期间优先复用已有应用索引，避免在 USB 重配置瞬间阻塞于 installation_proxy 查询。
            let mut app_index: IosAppIndex = if silent_retries_used > 0
                && let Some(cached) = last_app_index.as_ref()
            {
                cached.clone()
            } else {
                match tokio::select! {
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
                        last_app_index = Some(idx.clone());
                        idx
                    }
                    Err(_) => last_app_index.clone().unwrap_or_default(),
                }
            };
            let mut last_app_refresh_at = Instant::now();
            let mut app_refresh_rx: Option<oneshot::Receiver<IosAppIndex>> = None;

            // 优先连接 os_trace_relay；明确属于锁屏或未配对/未信任错误时不盲目回退，直接上报结构化错误码供前端本地化展示。
            let trace_res = tokio::select! {
                res = tokio::time::timeout(IOS_CONNECT_TIMEOUT, async {
                    let client = OsTraceRelayClient::connect(&provider).await?;
                    SafeOsTraceReader::start(client).await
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
                            if let Some(delay) = next_silent_reconnect_delay(
                                had_active_stream,
                                ios_cache.is_in_capture_transition(&udid),
                                silent_retries_used,
                            ) {
                                silent_retries_used = silent_retries_used.saturating_add(1);
                                if cancellable_sleep(&mut cancel_rx, delay).await {
                                    ios_cache.stop_stdio_for_device(&udid);
                                    break;
                                }
                                continue;
                            }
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
                            if let Some(delay) = next_silent_reconnect_delay(
                                had_active_stream,
                                ios_cache.is_in_capture_transition(&udid),
                                silent_retries_used,
                            ) {
                                silent_retries_used = silent_retries_used.saturating_add(1);
                                if cancellable_sleep(&mut cancel_rx, delay).await {
                                    ios_cache.stop_stdio_for_device(&udid);
                                    break;
                                }
                                continue;
                            }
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
                    if let Some(delay) = next_silent_reconnect_delay(
                        had_active_stream,
                        ios_cache.is_in_capture_transition(&udid),
                        silent_retries_used,
                    ) {
                        silent_retries_used = silent_retries_used.saturating_add(1);
                        if cancellable_sleep(&mut cancel_rx, delay).await {
                            ios_cache.stop_stdio_for_device(&udid);
                            break;
                        }
                        continue;
                    }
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
            silent_retries_used = 0;
            had_active_stream = true;
            emit_stream_status(&app, &stream_key, "streaming", None, 0);

            // 将非 cancellation-safe 的 socket 帧读取隔离到独立任务中，避免 `select!` 的 100ms 刷新定时器取消半包读取引发协议失步。
            let (item_tx, mut item_rx) =
                mpsc::channel::<Result<RawIosItem, String>>(IOS_BATCH_MAX * 8);
            let pump_guard = AbortOnDropGuard(Some(tauri::async_runtime::spawn(async move {
                let mut stream = active_stream;
                loop {
                    let next_item = match &mut stream {
                        IosLogStream::OsTrace(rx) => rx.next_log().await.map(RawIosItem::OsTrace),
                        IosLogStream::Syslog(client) => client
                            .next()
                            .await
                            .map(RawIosItem::Syslog)
                            .map_err(|e| e.to_string()),
                    };
                    match next_item {
                        Ok(item) => {
                            if item_tx.send(Ok(item)).await.is_err() {
                                break;
                            }
                        }
                        Err(e) => {
                            let _ = item_tx.send(Err(e)).await;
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
            let mut consecutive_liveness_misses: u8 = 0;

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
                        if last_rx_at.elapsed() >= IOS_LIVENESS_IDLE_THRESHOLD
                            && !ios_cache.is_in_capture_transition(&udid)
                        {
                            let alive = tokio::select! {
                                res = find_usbmuxd_device(&ios_cache, &udid) => res,
                                _ = cancel_rx.changed() => break None,
                            };
                            match alive {
                                Ok(new_dev) if new_dev.device_id != dev.device_id => {
                                    break Some("iOS device reconnected".to_string());
                                }
                                Ok(_) => {
                                    consecutive_liveness_misses = 0;
                                }
                                Err(err) if err == "ERR_CODE:IOS_DEVICE_NOT_CONNECTED" => {
                                    consecutive_liveness_misses =
                                        consecutive_liveness_misses.saturating_add(1);
                                    if consecutive_liveness_misses >= 2 {
                                        break Some(err);
                                    }
                                }
                                Err(_) => {
                                    // 忽略空闲探测期间的瞬态 usbmuxd 超时或退避；真正断连的 socket 会由 pump 上报 EOF
                                }
                            }
                        }
                    }
                    maybe_res = item_rx.recv() => {
                        match maybe_res {
                            Some(Ok(raw_item)) => {
                                last_rx_at = Instant::now();
                                consecutive_liveness_misses = 0;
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
                if let Some(delay) = next_silent_reconnect_delay(
                    had_active_stream,
                    ios_cache.is_in_capture_transition(&udid),
                    silent_retries_used,
                ) {
                    silent_retries_used = silent_retries_used.saturating_add(1);
                    if cancellable_sleep(&mut cancel_rx, delay).await {
                        ios_cache.stop_stdio_for_device(&udid);
                        break;
                    }
                    continue;
                }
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

    #[test]
    fn silent_reconnect_schedule_respects_active_and_transition_windows() {
        assert_eq!(next_silent_reconnect_delay(false, false, 0), None);
        assert_eq!(
            next_silent_reconnect_delay(true, false, 0),
            Some(Duration::from_millis(200))
        );
        assert_eq!(
            next_silent_reconnect_delay(true, false, 2),
            Some(Duration::from_millis(600))
        );
        assert_eq!(next_silent_reconnect_delay(true, false, 3), None);
        assert_eq!(
            next_silent_reconnect_delay(false, true, 0),
            Some(Duration::from_millis(200))
        );
        assert_eq!(
            next_silent_reconnect_delay(true, true, 6),
            Some(Duration::from_millis(1000))
        );
        assert_eq!(next_silent_reconnect_delay(true, true, 7), None);
    }

    fn build_os_trace_packet(
        pid: u32,
        level: u8,
        filename: &[u8],
        image_name: &[u8],
        message: &[u8],
        subsystem: &[u8],
        category: &[u8],
    ) -> Vec<u8> {
        let mut pkt = vec![0u8; OS_TRACE_ENTRY_HEADER_LEN];
        pkt[9..13].copy_from_slice(&pid.to_le_bytes());
        pkt[55..59].copy_from_slice(&1_700_000_000u32.to_le_bytes());
        pkt[63..67].copy_from_slice(&123_456u32.to_le_bytes());
        pkt[68] = level;
        pkt[107..109].copy_from_slice(&(image_name.len() as u16).to_le_bytes());
        pkt[109..111].copy_from_slice(&(message.len() as u16).to_le_bytes());
        pkt[117..121].copy_from_slice(&(subsystem.len() as u32).to_le_bytes());
        pkt[121..125].copy_from_slice(&(category.len() as u32).to_le_bytes());
        pkt.extend_from_slice(filename);
        pkt.push(0);
        pkt.extend_from_slice(image_name);
        pkt.extend_from_slice(message);
        pkt.extend_from_slice(subsystem);
        pkt.extend_from_slice(category);
        pkt
    }

    #[test]
    fn parse_os_trace_packet_handles_valid_empty_unknown_and_truncated() {
        // 正常数据包
        let valid = build_os_trace_packet(
            42,
            0x10,
            b"/private/var/MyApp.app/MyApp",
            b"MyApp\0",
            b"hello\0",
            b"com.example\0",
            b"net\0",
        );
        let parsed = parse_os_trace_packet(&valid).expect("valid packet should parse");
        assert_eq!(parsed.pid, 42);
        assert_eq!(parsed.level, OsLogLevel::Error);
        assert_eq!(parsed.filename, "/private/var/MyApp.app/MyApp");
        assert_eq!(parsed.image_name, "MyApp");
        assert_eq!(parsed.message, "hello");
        assert_eq!(
            parsed.label,
            Some(SyslogLabel {
                subsystem: "com.example".to_string(),
                category: "net".to_string(),
            })
        );

        // image_name_size == 0 与 message_size == 0 不得下溢 panic
        let empty = build_os_trace_packet(7, 1, b"kernel", b"", b"", b"", b"");
        let parsed_empty = parse_os_trace_packet(&empty).expect("empty fields should parse");
        assert_eq!(parsed_empty.image_name, "");
        assert_eq!(parsed_empty.message, "");
        assert!(parsed_empty.label.is_none());

        // 未知日志级别字节应温和降级为 Notice 而不断流
        let unknown_lvl =
            build_os_trace_packet(9, 0x22, b"SpringBoard", b"SB\0", b"ok\0", b"", b"");
        let parsed_lvl = parse_os_trace_packet(&unknown_lvl).expect("unknown level should parse");
        assert_eq!(parsed_lvl.level, OsLogLevel::Notice);

        // 截断包应返回 None 供外层跳过
        assert!(parse_os_trace_packet(&[0u8; 32]).is_none());
    }
}
