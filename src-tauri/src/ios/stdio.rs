//! CoreDevice `OpenStdioSocketClient` 实时 `stdout`/`stderr` 日志捕获泵。
//!
//! 仅在 `tokio::select!` 中等待 cancellation-safe 的 `reader.fill_buf()`，
//! 将半行缓冲保留在外部避免 100ms 刷新定时器打断读取；退出时主动关闭 RSD 会话。

use crate::ios::IosDeviceCache;
use crate::ios::cache::StdioStopReason;
use crate::ios::parser::detect_ios_crash_and_stack;
use crate::ios::rsd::IosRsdSession;
use crate::models::{EntryType, LogEntry, LogLevel};
use crate::parser::now_epoch;
use crate::session::{StreamStore, commit_batch, flush_unemitted_if_due};
use idevice::services::core_device::OpenStdioSocketClient;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{Mutex, watch};

/// 单行 `stdout`/`stderr` 最大保留字节数（64 KiB），防止无换行符输出导致内存放大。
const MAX_STDIO_LINE_BYTES: usize = 64 * 1024;
/// `stdout`/`stderr` 批量刷盘上限。
const STDIO_BATCH_MAX: usize = 128;

/// 重启应用时用于实时回传 `stdout`/`stderr`（`print()` / `NSLog`）的目标日志流上下文。
pub type IosStdioTarget = (
    tauri::AppHandle,
    String,
    Arc<Mutex<StreamStore>>,
    watch::Receiver<bool>,
    watch::Receiver<bool>,
);

/// 将 `OpenStdioSocketClient` 读取到的单行明文转换为 `LogEntry`（归入 `buffer = "app"`、`tag = "stdout"`）。
pub(crate) fn stdio_line_to_log_entry(line: &str, pid: u32, bundle_id: &str) -> Option<LogEntry> {
    let trimmed = line.trim_end_matches(['\r', '\n', '\0']);
    if trimmed.trim().is_empty() {
        return None;
    }
    let (timestamp_sec, timestamp_nanos) = now_epoch();
    let short_name = bundle_id
        .rsplit('.')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(bundle_id);
    let message = if trimmed.len() > MAX_STDIO_LINE_BYTES {
        let mut end = MAX_STDIO_LINE_BYTES;
        while end > 0 && !trimmed.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}... [truncated]", &trimmed[..end])
    } else {
        trimmed.to_string()
    };
    let (is_crash, is_stacktrace) = detect_ios_crash_and_stack("stdout", LogLevel::Info, &message);
    let level = if is_crash {
        LogLevel::Error
    } else {
        LogLevel::Info
    };
    Some(LogEntry {
        id: 0,
        entry_type: EntryType::Log,
        timestamp_sec,
        timestamp_nanos,
        pid,
        tid: 0,
        uid: None,
        level,
        tag: "stdout".to_string(),
        package_name: bundle_id.to_string(),
        process_name: short_name.to_string(),
        message,
        is_crash,
        is_stacktrace,
        line_count: 1,
        buffer: "app".to_string(),
    })
}

/// 仅检查缓冲区末尾最多 3 字节是否为被截断的 UTF-8 不完整序列并弹出，避免因前半段脏字节误删合法尾部字符。
pub(crate) fn trim_incomplete_utf8_tail_bytes(buf: &mut Vec<u8>) {
    let mut back = 0usize;
    while back < buf.len() && back < 4 {
        let idx = buf.len() - 1 - back;
        let b = buf[idx];
        if (b & 0x80) == 0 {
            return;
        }
        if (b & 0xC0) == 0xC0 {
            let expected = if (b & 0xE0) == 0xC0 {
                2
            } else if (b & 0xF0) == 0xE0 {
                3
            } else if (b & 0xF8) == 0xF0 {
                4
            } else {
                return;
            };
            let actual = back + 1;
            if actual < expected {
                buf.truncate(idx);
            }
            return;
        }
        back += 1;
    }
}

/// 生成 `stdout`/`stderr` 捕获因 CoreDevice 隧道被抢占而暂停时的系统提示横幅条目。
pub(crate) fn stdio_preempted_notice_entry(pid: u32, bundle_id: &str) -> LogEntry {
    let (timestamp_sec, timestamp_nanos) = now_epoch();
    let short_name = bundle_id
        .rsplit('.')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(bundle_id);
    LogEntry {
        id: 0,
        entry_type: EntryType::SystemNotice,
        timestamp_sec,
        timestamp_nanos,
        pid,
        tid: 0,
        uid: None,
        level: LogLevel::Info,
        tag: "stdout".to_string(),
        package_name: bundle_id.to_string(),
        process_name: short_name.to_string(),
        message: format!(
            "iOS stdout/stderr capture paused for {bundle_id} (PID {pid}) because another CoreDevice action used the tunnel — restart the app to resume."
        ),
        is_crash: false,
        is_stacktrace: false,
        line_count: 1,
        buffer: "app".to_string(),
    }
}

/// 在后台持续消费 `OpenStdioSocketClient` 的 `stdout`/`stderr` 行并节流刷入目标 `StreamStore`。
///
/// 仅在 `tokio::select!` 中等待 cancellation-safe 的 `reader.fill_buf()`，
/// 将 `line_buf` 与 `line_truncated` 保持在 `select!` 外部，避免 100ms 刷新定时器打断半行读取导致丢数据；
/// 退出或取消时主动关闭 `IosRsdSession` 并清理 `stdio_cancels` 登记。
#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_ios_stdio_pump(
    cache: Arc<IosDeviceCache>,
    udid: String,
    token: u64,
    mut session: IosRsdSession,
    stdio: OpenStdioSocketClient,
    pid: u32,
    bundle_id: String,
    target: IosStdioTarget,
    mut cancel_rx: watch::Receiver<StdioStopReason>,
) {
    let (app, stream_key, store, mut shutdown_rx, mut stream_cancel_rx) = target;
    tauri::async_runtime::spawn(async move {
        let mut reader = BufReader::new(stdio.inner);
        let mut line_buf: Vec<u8> = Vec::with_capacity(512);
        let mut line_truncated = false;
        let mut batch: Vec<LogEntry> = Vec::with_capacity(STDIO_BATCH_MAX);
        let mut flush_tick = tokio::time::interval(Duration::from_millis(100));
        flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let emit_line = |buf: &mut Vec<u8>, truncated: &mut bool, out: &mut Vec<LogEntry>| {
            if buf.is_empty() && !*truncated {
                return;
            }
            if *truncated {
                trim_incomplete_utf8_tail_bytes(buf);
            }
            let decoded = String::from_utf8_lossy(buf);
            let final_text = if *truncated {
                format!(
                    "{}... [truncated]",
                    decoded.trim_end_matches(['\r', '\n', '\0'])
                )
            } else {
                decoded.into_owned()
            };
            buf.clear();
            *truncated = false;
            if let Some(entry) = stdio_line_to_log_entry(&final_text, pid, &bundle_id) {
                out.push(entry);
            }
        };

        loop {
            if *cancel_rx.borrow() != StdioStopReason::Active
                || *shutdown_rx.borrow()
                || *stream_cancel_rx.borrow()
                || !cache.is_effective_enabled()
            {
                break;
            }
            tokio::select! {
                res = cancel_rx.changed() => {
                    if res.is_err() || *cancel_rx.borrow() != StdioStopReason::Active {
                        break;
                    }
                }
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        break;
                    }
                }
                res = stream_cancel_rx.changed() => {
                    if res.is_err() || *stream_cancel_rx.borrow() {
                        break;
                    }
                }
                _ = flush_tick.tick() => {
                    if !batch.is_empty() {
                        commit_batch(&app, &stream_key, &store, &mut batch, false).await;
                    } else {
                        flush_unemitted_if_due(&app, &stream_key, &store, false).await;
                    }
                }
                buf_res = reader.fill_buf() => {
                    let available = match buf_res {
                        Ok(buf) => buf,
                        Err(_) => {
                            emit_line(&mut line_buf, &mut line_truncated, &mut batch);
                            break;
                        }
                    };
                    if available.is_empty() {
                        emit_line(&mut line_buf, &mut line_truncated, &mut batch);
                        break;
                    }
                    let mut consumed = 0usize;
                    while consumed < available.len() {
                        let slice = &available[consumed..];
                        let (hit_nl, seg_len) = match slice.iter().position(|&b| b == b'\n') {
                            Some(pos) => (true, pos + 1),
                            None => (false, slice.len()),
                        };
                        let seg = &slice[..seg_len];
                        let remain = MAX_STDIO_LINE_BYTES.saturating_sub(line_buf.len());
                        if remain > 0 {
                            let take = seg.len().min(remain);
                            line_buf.extend_from_slice(&seg[..take]);
                            if take < seg.len() {
                                line_truncated = true;
                            }
                        } else if !seg.is_empty() {
                            line_truncated = true;
                        }
                        consumed += seg_len;
                        if hit_nl {
                            emit_line(&mut line_buf, &mut line_truncated, &mut batch);
                            if batch.len() >= STDIO_BATCH_MAX {
                                reader.consume(consumed);
                                consumed = 0;
                                commit_batch(&app, &stream_key, &store, &mut batch, false).await;
                                break;
                            }
                        }
                    }
                    if consumed > 0 {
                        reader.consume(consumed);
                    }
                }
            }
        }

        // 仅当被其他 CoreDevice 动作抢占隧道且应用与日志流仍活跃时提示用户恢复方式
        if *cancel_rx.borrow() == StdioStopReason::PreemptedByTunnel
            && !*shutdown_rx.borrow()
            && !*stream_cancel_rx.borrow()
            && cache.is_effective_enabled()
        {
            batch.push(stdio_preempted_notice_entry(pid, &bundle_id));
        }

        if !batch.is_empty() {
            commit_batch(&app, &stream_key, &store, &mut batch, true).await;
        } else {
            flush_unemitted_if_due(&app, &stream_key, &store, true).await;
        }
        session.close().await;
        cache.finish_stdio_cancel(&udid, token);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_stdio_lines_with_app_buffer_and_crash_detection() {
        assert!(stdio_line_to_log_entry("   \r\n", 123, "com.example.demo").is_none());
        assert!(stdio_line_to_log_entry("", 123, "com.example.demo").is_none());

        let normal =
            stdio_line_to_log_entry("hello from Swift print()\r\n", 456, "com.example.demo")
                .unwrap();
        assert_eq!(normal.buffer, "app");
        assert_eq!(normal.tag, "stdout");
        assert_eq!(normal.pid, 456);
        assert_eq!(normal.package_name, "com.example.demo");
        assert_eq!(normal.process_name, "demo");
        assert_eq!(normal.level, LogLevel::Info);
        assert_eq!(normal.message, "hello from Swift print()");
        assert!(!normal.is_crash);

        let crash = stdio_line_to_log_entry(
            "*** Terminating app due to uncaught exception 'NSRangeException'",
            456,
            "com.example.demo",
        )
        .unwrap();
        assert!(crash.is_crash);
        assert_eq!(crash.level, LogLevel::Error);
    }

    #[test]
    fn stdio_line_truncates_on_utf8_boundary() {
        let long_zh = "中".repeat(MAX_STDIO_LINE_BYTES);
        let entry = stdio_line_to_log_entry(&long_zh, 42, "com.example.app").unwrap();
        assert!(entry.message.ends_with("... [truncated]"));
        assert!(!entry.message.contains('\u{FFFD}'));
    }

    #[test]
    fn trim_utf8_tail_preserves_ascii_after_invalid_prefix_and_detects_swift_fatal() {
        let mut raw = vec![0xFF, b'a', b'b', b'c'];
        raw.extend_from_slice(&"你".as_bytes()[..2]);
        trim_incomplete_utf8_tail_bytes(&mut raw);
        assert_eq!(raw, vec![0xFF, b'a', b'b', b'c']);

        let fatal =
            stdio_line_to_log_entry("Fatal error: Index out of range", 100, "com.example.demo")
                .unwrap();
        assert!(fatal.is_crash);
        assert_eq!(fatal.level, LogLevel::Error);
    }

    #[test]
    fn builds_system_notice_when_stdio_tunnel_is_preempted() {
        let notice = stdio_preempted_notice_entry(789, "com.example.demo");
        assert_eq!(notice.entry_type, EntryType::SystemNotice);
        assert_eq!(notice.buffer, "app");
        assert_eq!(notice.tag, "stdout");
        assert_eq!(notice.package_name, "com.example.demo");
        assert_eq!(notice.process_name, "demo");
        assert_eq!(notice.pid, 789);
        assert_eq!(notice.level, LogLevel::Info);
        assert!(notice.message.contains("com.example.demo"));
        assert!(notice.message.contains("789"));
        assert!(notice.message.contains("restart the app to resume"));
    }
}
