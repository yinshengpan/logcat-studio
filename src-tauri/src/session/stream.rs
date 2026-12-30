//! 实时日志流采集与设备监听模块。
//!
//! 负责后台轮询已连接设备列表（[`start_device_watcher`]）、按需启动实时 logcat 读取与进程跟踪任务
//! （[`ensure_stream_started`]），以及处理断线重连退避、重复日志去重、批量提交和进程启停事件合成。

use super::*;
use crate::models::DevicePlatform;

/// 可被取消信号中断的异步休眠；收到取消信号时返回 `true`。
pub(crate) async fn cancellable_sleep(
    cancel_rx: &mut watch::Receiver<bool>,
    dur: Duration,
) -> bool {
    if *cancel_rx.borrow() {
        return true;
    }
    tokio::select! {
        _ = tokio::time::sleep(dur) => false,
        res = cancel_rx.changed() => res.is_err() || *cancel_rx.borrow(),
    }
}

/// 启动后台设备监听任务，每 1.5 秒轮询一次在线 Android/iOS 设备并合并离线设备列表。
///
/// 仅当序列化后的设备列表快照发生变化时才向前端发送 `devices-changed` 事件，避免无效重绘；
/// 当本机未安装 ADB 时仍继续发现经 `usbmuxd` 连接的 iOS 设备。
///
/// # 并发注意点
/// 先释放 `prop_cache` 锁后再获取 `offline_devices` 锁，避免同时持有两把互斥锁。
pub fn start_device_watcher(app: AppHandle, mut shutdown_rx: watch::Receiver<bool>) {
    tauri::async_runtime::spawn(async move {
        let mut last_snapshot = String::new();
        let mut last_online_serials: HashSet<String> = HashSet::new();
        let mut last_by_platform: HashMap<DevicePlatform, Vec<DeviceInfo>> = HashMap::new();
        let mut last_orphan_prune = std::time::Instant::now();
        loop {
            if *shutdown_rx.borrow() {
                break;
            }
            let state = app.state::<AppState>();

            // 并行枚举全部已注册平台的在线设备；单平台瞬态失败时沿用上次成功快照防闪烁。
            let snapshot = tokio::select! {
                res = driver::discover_live_devices(&state) => res,
                _ = shutdown_rx.changed() => break,
            };

            for &platform in driver::DeviceDiscoverySnapshot::platform_order() {
                match snapshot.get(platform) {
                    Some(driver::PlatformDiscoveryResult::Ok(live_devs)) => {
                        if platform == DevicePlatform::Android {
                            let cur_serials: HashSet<String> =
                                live_devs.iter().map(|d| d.serial.clone()).collect();
                            if cur_serials != last_online_serials {
                                last_online_serials = cur_serials;
                                super::prune_disconnected_device_caches(&state, live_devs).await;
                            }
                        }
                        last_by_platform.insert(platform, live_devs.clone());
                    }
                    Some(driver::PlatformDiscoveryResult::Unavailable) | None => {
                        if platform == DevicePlatform::Android
                            && (!last_online_serials.is_empty()
                                || last_by_platform
                                    .get(&platform)
                                    .is_some_and(|v| !v.is_empty()))
                        {
                            last_online_serials.clear();
                            super::prune_disconnected_device_caches(&state, &[]).await;
                        }
                        last_by_platform.remove(&platform);
                    }
                    Some(driver::PlatformDiscoveryResult::TransientError) => {
                        // 单平台瞬态超时/失败：保留上次快照避免 UI 闪断消失
                    }
                }
            }

            let mut devs: Vec<DeviceInfo> = Vec::new();
            for platform in driver::DeviceDiscoverySnapshot::platform_order() {
                if let Some(list) = last_by_platform.get(platform) {
                    devs.extend(list.iter().cloned());
                }
            }

            let offline = state.log_streams.offline_devices.lock().await.clone();
            devs.extend(offline);

            if state
                .log_streams
                .device_watcher_resync
                .swap(false, std::sync::atomic::Ordering::AcqRel)
            {
                last_snapshot.clear();
            }

            // 仅在已有 WebView 窗口时才推送并记录快照，避免冷启动窗口创建前就提前消耗首帧推送
            if !app.webview_windows().is_empty()
                && let Ok(json) = serde_json::to_string(&devs)
                && json != last_snapshot
            {
                last_snapshot = json;
                let _ = app.emit("devices-changed", &devs);
            }

            // 每 10 秒执行一次兜底孤儿实时流回收，清理宽限期内切流/关窗后遗留的僵尸流
            if last_orphan_prune.elapsed() >= Duration::from_secs(10) {
                last_orphan_prune = std::time::Instant::now();
                super::prune_orphan_live_streams(&state).await;
            }
            if cancellable_sleep(&mut shutdown_rx, Duration::from_millis(1500)).await {
                break;
            }
        }
    });
}

/// 确保指定设备与缓冲区的日志流已启动；若已存在则直接复用，否则创建存储并拉起读取及进程跟踪任务。
///
/// # 参数
/// - `app`: Tauri 应用句柄，用于向前端广播流状态与更新事件
/// - `state`: 全局应用状态
/// - `serial`: 设备序列号或 `offline://` 开头的离线流标识
/// - `buffers`: 订阅的 logcat 缓冲区列表（为空时默认 `main`、`system`、`crash`）
///
/// # 返回值
/// 成功返回规范化后的 `stream_key`；若离线流不存在或未找到 ADB 可执行文件则返回错误信息。
///
/// # 并发注意点
/// 采用双重检查锁定：先短持有 `state.log_streams.streams` 检查是否已存在，完成参数校验与 `StreamStore` 初始化后再重新加锁插入，
/// 防止在解析 ADB 路径期间长时间占用 `streams` 锁。
pub async fn ensure_stream_started(
    app: &AppHandle,
    state: &AppState,
    serial: &str,
    buffers: Vec<String>,
) -> Result<String, String> {
    if serial.starts_with("offline://") {
        let streams = state.log_streams.streams.lock().await;
        if streams.contains_key(serial) {
            return Ok(serial.to_string());
        }
        return Err("Offline stream not found".to_string());
    }
    use driver::StreamDriver;
    let (drv, id) = driver::PlatformDriver::resolve(state, serial)?;
    let (stream_key, norm_buffers) = drv.normalize_stream_spec(serial, buffers)?;
    drv.start_live_stream(app, state, serial, &id, &stream_key, norm_buffers)
        .await
}

/// 停止一组已从 `state.log_streams.streams` 移除的实时流，并在限时窗口内等待其 reader/tracker 句柄退出。
///
/// 调用方必须先释放 `state.log_streams.streams` 锁，避免持锁等待后台任务退出引发死锁或阻塞高频请求。
pub(super) async fn stop_stream_stores(stores: Vec<Arc<Mutex<StreamStore>>>) {
    let mut handles = Vec::new();
    for store_arc in stores {
        let mut guard = store_arc.lock().await;
        if let Some(tx) = guard.cancel_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(h) = guard.reader_handle.take() {
            handles.push(h);
        }
        if let Some(h) = guard.tracker_handle.take() {
            handles.push(h);
        }
    }
    if !handles.is_empty() {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(450);
        for mut h in handles {
            if tokio::time::timeout_at(deadline, &mut h).await.is_err() {
                h.abort();
            }
        }
    }
}

/// 单行原始 logcat 字节缓冲上限（4 MiB），防止异常无换行符输出导致内存暴涨。
const MAX_LOG_LINE_BYTES: usize = 4 * 1024 * 1024;
/// `commit_batch` 广播 `stream-updated` 的最小间隔（约 30 Hz），抑制高吞吐日志风暴的 IPC 压力。
const STREAM_EMIT_MIN_INTERVAL: Duration = Duration::from_millis(33);
/// Android 活跃日志流发生偶发瞬态中断后的静默快重连退避（ms），避免短抖动立即闪现中断横幅。
const ANDROID_SILENT_RECONNECT_DELAYS_MS: &[u64] = &[200, 400, 600];
/// 空闲 Android 设备在 `adb logcat` 稳定存活该时长且无 stderr 错误时确认流就绪（消除 `-T` 重连后横幅卡死）。
const ANDROID_IDLE_ALIVE_CONFIRM: Duration = Duration::from_millis(800);

/// 判定 Android 日志流错误是否为不可静默吞掉的硬错误（权限/多设备/启动失败）。
pub(super) fn is_hard_android_stream_error(err_msg: Option<&str>) -> bool {
    let Some(msg) = err_msg else {
        return false;
    };
    let lower = msg.to_ascii_lowercase();
    lower.contains("unauthorized")
        || lower.contains("no permissions")
        || lower.contains("more than one device")
        || lower.contains("failed to start adb")
}

/// 可取消安全的有界单行读取：超出 `max_bytes` 的字节直接丢弃不压入 `buf`，防止无换行巨行导致 OOM。
async fn read_bounded_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<usize> {
    let mut total_read = 0usize;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Ok(total_read);
        }
        let (done, used) = match available.iter().position(|&b| b == b'\n') {
            Some(pos) => (true, pos + 1),
            None => (false, available.len()),
        };
        let remaining_cap = max_bytes.saturating_sub(buf.len());
        if remaining_cap > 0 {
            let take = used.min(remaining_cap);
            buf.extend_from_slice(&available[..take]);
        }
        reader.consume(used);
        total_read += used;
        if done {
            return Ok(total_read);
        }
    }
}

/// 当节流窗口已过（或 `force == true`）且存在尚未推送的缓冲条目时，补发一次 `stream-updated`，避免尾批次永久卡在后端。
pub(crate) async fn flush_unemitted_if_due(
    app: &AppHandle,
    stream_key: &str,
    store: &Arc<Mutex<StreamStore>>,
    force: bool,
) {
    let payload = {
        let mut guard = store.lock().await;
        if !guard.has_unemitted {
            return;
        }
        let now = std::time::Instant::now();
        let due = force
            || guard
                .last_emit_at
                .is_none_or(|prev| now.duration_since(prev) >= STREAM_EMIT_MIN_INTERVAL);
        if !due {
            return;
        }
        guard.last_emit_at = Some(now);
        guard.has_unemitted = false;
        StreamUpdateEvent {
            stream_key: stream_key.to_string(),
            total_buffered: guard.entries.len(),
            buffer_bytes: guard.total_bytes,
            latest_entry_id: guard.next_id.saturating_sub(1),
            first_entry_id: guard.entries.front().map(|e| e.id).unwrap_or(0),
        }
    };
    let _ = app.emit("stream-updated", payload);
}

/// 启动后台 `adb logcat` 读取任务，持续解析日志流并支持断线重连与增量去重。
///
/// # 参数
/// - `app`: Tauri 应用句柄
/// - `adb_path`: ADB 可执行文件路径
/// - `serial`: 目标设备序列号
/// - `buffers`: 需要采集的 logcat 缓冲区列表
/// - `stream_key`: 对应的流唯一标识
/// - `store`: 共享日志存储 [`StreamStore`]
/// - `cancel_rx`: 取消信号接收端，收到 `true` 时立即终止子进程并退出任务
pub(super) fn spawn_logcat_reader(
    app: AppHandle,
    adb_path: PathBuf,
    serial: String,
    buffers: Vec<String>,
    stream_key: String,
    store: Arc<Mutex<StreamStore>>,
    mut cancel_rx: watch::Receiver<bool>,
) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        let mut first_connect = true;
        let mut use_epoch = true;
        let mut use_since_t = true;
        let mut last_seen_epoch: Option<(i64, u32)> = None;
        let mut last_seen_fps: HashSet<u64> = HashSet::new();
        let mut epoch_probed = false;
        let mut attempt: u32 = 0;
        let mut had_active_stream = false;
        let mut silent_retries_used: usize = 0;
        loop {
            if *cancel_rx.borrow() {
                break;
            }

            if attempt == 0 && !had_active_stream {
                emit_stream_status(&app, &stream_key, "connecting", None, 0);
            }

            if !epoch_probed {
                // 仅探测一次：较老的 Android 版本不支持 `-v epoch`，确认语法错误后再回退到 `-v long`。
                let probe_args = [
                    "-s",
                    serial.as_str(),
                    "logcat",
                    "-d",
                    "-t",
                    "1",
                    "-v",
                    "long",
                    "-v",
                    "epoch",
                ];
                let probe_res = tokio::select! {
                    res = run_adb_capture(&adb_path, &probe_args) => res,
                    _ = cancel_rx.changed() => break,
                };
                match probe_res {
                    Ok(out) => {
                        let lower = out.to_ascii_lowercase();
                        let trimmed = out.trim();
                        let has_err = lower.contains("unrecognized")
                            || lower.contains("unknown")
                            || lower.contains("invalid")
                            || lower.contains("usage");
                        // Android 5.x (pre-shell_v2) 会将 stderr 混入 stdout 且退出码恒为 0，必须检查正文
                        let has_valid_marker = trimmed.contains("--------- beginning of")
                            || trimmed.lines().any(|l| l.starts_with("[ "));
                        if has_err || (!trimmed.is_empty() && !has_valid_marker) {
                            use_epoch = false;
                        }
                        epoch_probed = true;
                    }
                    Err(err) => {
                        let lower = err.to_ascii_lowercase();
                        if lower.contains("unrecognized")
                            || lower.contains("unknown")
                            || lower.contains("invalid")
                            || lower.contains("usage")
                        {
                            use_epoch = false;
                            epoch_probed = true;
                        }
                        // 其他错误（如设备离线等）保留未探测状态，待下次重连时重新探测。
                    }
                }
            }

            let mut cmd = Command::new(&adb_path);
            cmd.arg("-s").arg(&serial).arg("logcat");
            for b in &buffers {
                cmd.arg("-b").arg(b);
            }
            let using_since_t =
                !first_connect && use_epoch && use_since_t && last_seen_epoch.is_some();
            if using_since_t && let Some((sec, nanos)) = last_seen_epoch {
                cmd.arg("-T").arg(format!("{sec}.{:03}", nanos / 1_000_000));
            }
            cmd.arg("-v").arg("long");
            if use_epoch {
                cmd.arg("-v").arg("epoch");
            }
            configure_background_command(&mut cmd);
            cmd.stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);

            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(e) => {
                    attempt = attempt.saturating_add(1);
                    emit_stream_status(
                        &app,
                        &stream_key,
                        "error",
                        Some(format!("Failed to start adb: {e}")),
                        attempt,
                    );
                    if cancellable_sleep(&mut cancel_rx, reconnect_delay(attempt)).await {
                        break;
                    }
                    continue;
                }
            };
            let spawned_at = std::time::Instant::now();

            let Some(stdout) = child.stdout.take() else {
                let _ = child.kill().await;
                attempt = attempt.saturating_add(1);
                emit_stream_status(
                    &app,
                    &stream_key,
                    "error",
                    Some("Failed to capture adb output".to_string()),
                    attempt,
                );
                if cancellable_sleep(&mut cancel_rx, reconnect_delay(attempt)).await {
                    break;
                }
                continue;
            };

            // 持续排空 stderr 以防止子进程管道写满阻塞，同时记录最后一行错误文本（如设备离线、未授权）供断线提示与 -T 回退使用。
            let stderr_last: Arc<std::sync::Mutex<String>> =
                Arc::new(std::sync::Mutex::new(String::new()));
            let mut stderr_handle = child.stderr.take().map(|stderr| {
                let buf = stderr_last.clone();
                tauri::async_runtime::spawn(async move {
                    let mut reader = BufReader::new(stderr);
                    let mut raw_line = Vec::with_capacity(256);
                    loop {
                        raw_line.clear();
                        match read_bounded_line(&mut reader, &mut raw_line, 4096).await {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {
                                let decoded = String::from_utf8_lossy(&raw_line);
                                let t = decoded.trim();
                                if !t.is_empty()
                                    && let Ok(mut g) = buf.lock()
                                {
                                    *g = t.chars().take(300).collect();
                                }
                            }
                        }
                    }
                })
            });

            let mut skipping_dups = !first_connect && last_seen_epoch.is_some();
            let mut skipped_any_dup = false;
            let mut allow_clock_rollback_exit = false;
            let mut first_dup_at: Option<std::time::Instant> = None;
            let mut last_dup_at: Option<std::time::Instant> = None;
            if first_connect {
                // 在推送首批日志前先拉取一次初始进程表；仅在成功拿到非空映射或流真正连上后才置为 false，
                // 避免首连设备处于 offline/unauthorized 时永久错过启动期全量 PID 回填。
                let initial_map = tokio::select! {
                    m = fetch_process_map(&adb_path, &serial) => m,
                    _ = cancel_rx.changed() => {
                        let _ = child.kill().await;
                        break;
                    }
                };
                if !initial_map.is_empty() {
                    first_connect = false;
                    let mut guard = store.lock().await;
                    guard.pid_map = initial_map;
                }
            }

            let mut reader = BufReader::with_capacity(64 * 1024, stdout);
            let mut raw_buf: Vec<u8> = Vec::with_capacity(4096);
            let mut early_stdout = String::new();
            let mut assembler = LogcatStreamAssembler::default();
            let mut pending_batch: Vec<LogEntry> = Vec::with_capacity(64);
            let mut announced = false;
            // 每 25ms 周期性刷出累积批次与空闲多行日志，兼顾低延迟展示与减少锁/IPC 频率。
            let mut flush_tick = tokio::time::interval(Duration::from_millis(25));
            flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            loop {
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            let _ = child.kill().await;
                            return;
                        }
                    }
                    _ = flush_tick.tick() => {
                        if !announced
                            && spawned_at.elapsed() >= ANDROID_IDLE_ALIVE_CONFIRM
                            && child.try_wait().ok().flatten().is_none()
                            && stderr_last.lock().map(|g| g.is_empty()).unwrap_or(false)
                        {
                            announced = true;
                            first_connect = false;
                            had_active_stream = true;
                            attempt = 0;
                            silent_retries_used = 0;
                            emit_stream_status(&app, &stream_key, "streaming", None, 0);
                        }
                        // 仅在回放突发期结束（空闲 >= 400ms 或持续去重超过 3s 防持续日志流饿死）后才允许大时钟回拨退出去重
                        if skipping_dups
                            && skipped_any_dup
                            && !allow_clock_rollback_exit
                            && (last_dup_at
                                .is_some_and(|t| t.elapsed() >= Duration::from_millis(400))
                                || first_dup_at
                                    .is_some_and(|t| t.elapsed() >= Duration::from_secs(3)))
                        {
                            allow_clock_rollback_exit = true;
                        }
                        if let Some(idle_entry) = assembler.flush_if_idle() {
                            if should_accept_after_reconnect(
                                &idle_entry,
                                &mut skipping_dups,
                                &mut last_seen_epoch,
                                &mut last_seen_fps,
                                allow_clock_rollback_exit,
                            ) {
                                pending_batch.push(idle_entry);
                            } else {
                                skipped_any_dup = true;
                                first_dup_at.get_or_insert_with(std::time::Instant::now);
                                last_dup_at = Some(std::time::Instant::now());
                            }
                        }
                        if !pending_batch.is_empty() {
                            commit_batch(&app, &stream_key, &store, &mut pending_batch, false).await;
                        } else {
                            flush_unemitted_if_due(&app, &stream_key, &store, false).await;
                        }
                    }
                    line_res = read_bounded_line(&mut reader, &mut raw_buf, MAX_LOG_LINE_BYTES) => {
                        match line_res {
                            Ok(0) | Err(_) => {
                                // 若此前被 flush_tick 取消时 raw_buf 已累积了无换行尾行，先喂入状态机避免丢弃最后半行
                                if !raw_buf.is_empty() {
                                    let maybe_entry = {
                                        let line = String::from_utf8_lossy(&raw_buf);
                                        assembler.push_line(&line)
                                    };
                                    raw_buf.clear();
                                    if let Some(entry) = maybe_entry
                                        && should_accept_after_reconnect(
                                            &entry,
                                            &mut skipping_dups,
                                            &mut last_seen_epoch,
                                            &mut last_seen_fps,
                                            allow_clock_rollback_exit,
                                        )
                                    {
                                        pending_batch.push(entry);
                                    }
                                }
                                if let Some(last) = assembler.flush()
                                    && should_accept_after_reconnect(
                                        &last,
                                        &mut skipping_dups,
                                        &mut last_seen_epoch,
                                        &mut last_seen_fps,
                                        allow_clock_rollback_exit,
                                    ) {
                                        pending_batch.push(last);
                                    }
                                if using_since_t && !announced {
                                    // 先有界等待 stderr 排空任务结束，防止旧版 Android `logcat -T` 立刻 EOF 时漏抓 usage 错误
                                    if let Some(sh) = stderr_handle.take() {
                                        let _ = tokio::time::timeout(
                                            Duration::from_millis(150),
                                            sh,
                                        )
                                        .await;
                                    }
                                    let err_lower = stderr_last
                                        .lock()
                                        .map(|g| g.to_ascii_lowercase())
                                        .unwrap_or_default();
                                    let combined = format!("{err_lower}\n{}", early_stdout.to_ascii_lowercase());
                                    if combined.contains("unrecognized")
                                        || combined.contains("unknown")
                                        || combined.contains("invalid")
                                        || combined.contains("usage")
                                    {
                                        use_since_t = false;
                                    }
                                }
                                if !*cancel_rx.borrow() {
                                    if !pending_batch.is_empty() {
                                        commit_batch(&app, &stream_key, &store, &mut pending_batch, true).await;
                                    } else {
                                        flush_unemitted_if_due(&app, &stream_key, &store, true).await;
                                    }
                                }
                                break;
                            }
                            Ok(_) => {
                                if raw_buf.ends_with(b"\n") {
                                    raw_buf.pop();
                                }
                                let maybe_entry = {
                                    let line = String::from_utf8_lossy(&raw_buf);
                                    if !announced {
                                        let is_header = line.starts_with("--------- beginning of")
                                            || line.starts_with("[ ");
                                        if is_header {
                                            announced = true;
                                            first_connect = false;
                                            had_active_stream = true;
                                            attempt = 0;
                                            silent_retries_used = 0;
                                            emit_stream_status(
                                                &app,
                                                &stream_key,
                                                "streaming",
                                                None,
                                                0,
                                            );
                                        } else if early_stdout.len() < 512 {
                                            let remain = 512 - early_stdout.len();
                                            let snippet: String =
                                                line.chars().take(remain).collect();
                                            early_stdout.push_str(&snippet);
                                            early_stdout.push('\n');
                                        }
                                    }
                                    assembler.push_line(&line)
                                };
                                // 仅在 read_bounded_line 完整返回并消费完本行后清空缓冲，超长后自动收缩容量
                                raw_buf.clear();
                                if raw_buf.capacity() > 64 * 1024 {
                                    raw_buf.shrink_to(4096);
                                }
                                if let Some(entry) = maybe_entry {
                                    if !announced {
                                        announced = true;
                                        first_connect = false;
                                        had_active_stream = true;
                                        attempt = 0;
                                        silent_retries_used = 0;
                                        emit_stream_status(&app, &stream_key, "streaming", None, 0);
                                    }
                                    if !should_accept_after_reconnect(
                                        &entry,
                                        &mut skipping_dups,
                                        &mut last_seen_epoch,
                                        &mut last_seen_fps,
                                        allow_clock_rollback_exit,
                                    ) {
                                        skipped_any_dup = true;
                                        first_dup_at.get_or_insert_with(std::time::Instant::now);
                                        last_dup_at = Some(std::time::Instant::now());
                                        continue;
                                    }
                                    pending_batch.push(entry);
                                    if pending_batch.len() >= 128 {
                                        commit_batch(&app, &stream_key, &store, &mut pending_batch, false).await;
                                    }
                                }
                            }
                        }
                    }
                }
            }

            let _ = child.kill().await;
            if *cancel_rx.borrow() {
                break;
            }
            // 有界等待 stderr 读取任务收尾（最多 150ms），同时响应取消信号避免退出拖慢。
            if let Some(sh) = stderr_handle.take() {
                tokio::select! {
                    _ = tokio::time::timeout(Duration::from_millis(150), sh) => {}
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            break;
                        }
                    }
                }
            } else if cancellable_sleep(&mut cancel_rx, Duration::from_millis(60)).await {
                break;
            }
            let err_msg = stderr_last
                .lock()
                .ok()
                .map(|g| g.clone())
                .filter(|s| !s.is_empty());
            if had_active_stream
                && !is_hard_android_stream_error(err_msg.as_deref())
                && let Some(&delay_ms) = ANDROID_SILENT_RECONNECT_DELAYS_MS.get(silent_retries_used)
            {
                silent_retries_used = silent_retries_used.saturating_add(1);
                if cancellable_sleep(&mut cancel_rx, Duration::from_millis(delay_ms)).await {
                    break;
                }
                continue;
            }
            // 若本次连接曾成功输出过日志（announced），重连计数重置为 1，从最短退避重新开始。
            attempt = if announced {
                1
            } else {
                attempt.saturating_add(1)
            };
            let state = if err_msg.is_some() {
                "error"
            } else {
                "reconnecting"
            };
            emit_stream_status(&app, &stream_key, state, err_msg, attempt);
            if cancellable_sleep(&mut cancel_rx, reconnect_delay(attempt)).await {
                break;
            }
        }
    })
}

/// 计算日志条目的内容指纹，用于在重连同毫秒去重时区分不同日志而不误吞。
fn entry_fingerprint(entry: &LogEntry) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    entry.pid.hash(&mut h);
    entry.tid.hash(&mut h);
    entry.tag.hash(&mut h);
    entry.message.hash(&mut h);
    h.finish()
}

/// 判断重连阶段收到的日志是否应被接受并更新最新时间戳与同毫秒指纹集合。
/// - `ts < last`：重连回放的旧日志，直接跳过；
/// - `ts == last`：仅当指纹已见过时跳过，避免吞掉断线瞬间同毫秒的其他日志；
/// - `ts > last`：结束去重，更新基准时间戳并重置同毫秒指纹集合。
pub(super) fn should_accept_after_reconnect(
    entry: &LogEntry,
    skipping_dups: &mut bool,
    last_seen_epoch: &mut Option<(i64, u32)>,
    last_seen_fps: &mut HashSet<u64>,
    allow_clock_rollback_exit: bool,
) -> bool {
    let ts = (entry.timestamp_sec, entry.timestamp_nanos);
    let fp = entry_fingerprint(entry);
    if *skipping_dups {
        if let Some(last) = *last_seen_epoch {
            // 仅在历史回放突发期结束后仍检测到大幅时钟回拨（>1 小时），才主动退出去重避免永久丢日志
            if allow_clock_rollback_exit && last.0.saturating_sub(ts.0) > 3600 {
                *skipping_dups = false;
                *last_seen_epoch = Some(ts);
                last_seen_fps.clear();
                last_seen_fps.insert(fp);
                return true;
            }
            if ts < last {
                return false;
            }
            if ts == last {
                if last_seen_fps.contains(&fp) {
                    return false;
                }
                last_seen_fps.insert(fp);
                return true;
            }
        }
        *skipping_dups = false;
    }
    match *last_seen_epoch {
        Some(last) if ts == last => {
            last_seen_fps.insert(fp);
        }
        Some(last) if ts < last => {
            // 非去重模式下若出现时钟微回拨条目，保持基准时间戳不回退，正常放行
        }
        _ => {
            *last_seen_epoch = Some(ts);
            last_seen_fps.clear();
            last_seen_fps.insert(fp);
        }
    }
    true
}

/// 计算断线重连的指数退避时长：依次为 1.2s、2.4s、4.8s、9.6s，最高上限 10s。
pub(crate) fn reconnect_delay(attempt: u32) -> Duration {
    let exp = attempt.saturating_sub(1).min(4);
    Duration::from_millis(1200u64.saturating_mul(1u64 << exp).min(10_000))
}

/// 构造流状态变更事件载荷 [`StreamStatusEvent`]。
pub(super) fn stream_status_event(
    stream_key: &str,
    state: &str,
    message: Option<String>,
    attempt: u32,
) -> StreamStatusEvent {
    StreamStatusEvent {
        stream_key: stream_key.to_string(),
        state: state.to_string(),
        message,
        attempt,
    }
}

/// 向前端广播 `stream-status` 事件，通知连接中、流传输中、重连中或错误状态。
pub(crate) fn emit_stream_status(
    app: &AppHandle,
    stream_key: &str,
    state: &str,
    message: Option<String>,
    attempt: u32,
) {
    if (state == "error" || state == "reconnecting")
        && let Some(msg) = message.as_deref()
        && let Some(tools) = app.try_state::<Arc<DeviceToolsState>>()
    {
        tools.record_diagnostic_error(&format!("stream[{state}#{attempt}]: {msg}"));
    }
    let _ = app.emit(
        "stream-status",
        stream_status_event(stream_key, state, message, attempt),
    );
}

/// 将累积的一批日志原子写入 [`StreamStore`] 并通知前端刷新。
///
/// 若批次中出现未知 PID 或 `ActivityManager` 进程死亡线索，会触发 [`StreamStore::refresh_pids`]
/// 唤醒进程跟踪器尽快刷新进程表。
pub(crate) async fn commit_batch(
    app: &AppHandle,
    stream_key: &str,
    store: &Arc<Mutex<StreamStore>>,
    batch: &mut Vec<LogEntry>,
    force_emit: bool,
) {
    let (total, bytes, latest_entry_id, first_entry_id, refresh_notify, should_emit) = {
        let mut guard = store.lock().await;
        let mut unseen_pid = false;
        for entry in batch.drain(..) {
            if entry.pid > 0 && !guard.pid_map.contains_key(&entry.pid) {
                unseen_pid = true;
            }
            if is_process_death_hint(&entry) {
                unseen_pid = true;
            }
            guard.push_entry(entry);
        }
        let notify = if unseen_pid {
            Some(guard.refresh_pids.clone())
        } else {
            None
        };
        let now = std::time::Instant::now();
        let emit = force_emit
            || guard
                .last_emit_at
                .is_none_or(|prev| now.duration_since(prev) >= STREAM_EMIT_MIN_INTERVAL);
        if emit {
            guard.last_emit_at = Some(now);
            guard.has_unemitted = false;
        } else {
            // 记录存在被节流跳过发送的新增批次，待下一次 flush_tick 补发避免尾批次永久不可见
            guard.has_unemitted = true;
        }
        let latest_id = guard.next_id.saturating_sub(1);
        let first_id = guard.entries.front().map(|e| e.id).unwrap_or(0);
        (
            guard.entries.len(),
            guard.total_bytes,
            latest_id,
            first_id,
            notify,
            emit,
        )
    };

    if let Some(notify) = refresh_notify {
        notify.notify_one();
    }

    if should_emit {
        let _ = app.emit(
            "stream-updated",
            StreamUpdateEvent {
                stream_key: stream_key.to_string(),
                total_buffered: total,
                buffer_bytes: bytes,
                latest_entry_id,
                first_entry_id,
            },
        );
    }
}

/// 启动后台进程跟踪任务，周期性或按需拉取设备进程映射表以维护进程生命周期与包名回填。
///
/// # 并发注意点
/// `fetch_process_map` 在持有 `store` 锁之外执行，避免外部 `adb` 命令耗时阻塞日志主采集循环；
/// 仅在回填最近条目、更新 `pid_map` 与插入生命周期分隔行时短时间加锁。
pub(super) fn spawn_process_tracker(
    app: AppHandle,
    adb_path: PathBuf,
    serial: String,
    stream_key: String,
    store: Arc<Mutex<StreamStore>>,
    refresh_pids: Arc<Notify>,
    mut cancel_rx: watch::Receiver<bool>,
) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        let mut initialized = false;
        let mut prev_map: HashMap<u32, String> = HashMap::new();
        loop {
            tokio::select! {
                _ = cancel_rx.changed() => {
                    if *cancel_rx.borrow() {
                        break;
                    }
                }
                _ = refresh_pids.notified() => {
                    // 收到未知 PID 或死亡线索通知后防抖 200ms，合并高频触发并等待设备端进程表更新落盘。
                    if cancellable_sleep(&mut cancel_rx, Duration::from_millis(200)).await {
                        break;
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(2000)) => {}
            }

            if *cancel_rx.borrow() {
                break;
            }

            let new_map = tokio::select! {
                m = fetch_process_map(&adb_path, &serial) => m,
                _ = cancel_rx.changed() => break,
            };
            if new_map.is_empty() {
                continue;
            }

            let mut lifecycle_events = Vec::new();
            // 仅在首次基线建立之后对比前后快照差值，避免把连接前早已存在的进程误报为“新启动”。
            if initialized {
                for (&pid, name) in &new_map {
                    if !prev_map.contains_key(&pid) && is_app_process(name) {
                        let pkg = extract_package_from_process(name);
                        lifecycle_events.push(LogEntry {
                            id: 0,
                            entry_type: EntryType::ProcessStarted,
                            timestamp_sec: 0,
                            timestamp_nanos: 0,
                            pid,
                            tid: pid,
                            uid: None,
                            level: LogLevel::Info,
                            tag: String::new(),
                            package_name: pkg.clone(),
                            process_name: name.clone(),
                            message: format!("PROCESS STARTED ({pid}) for package {pkg}"),
                            is_crash: false,
                            is_stacktrace: false,
                            line_count: 1,
                            buffer: String::new(),
                        });
                    }
                }
                for (&pid, name) in &prev_map {
                    if !new_map.contains_key(&pid) && is_app_process(name) {
                        let pkg = extract_package_from_process(name);
                        lifecycle_events.push(LogEntry {
                            id: 0,
                            entry_type: EntryType::ProcessEnded,
                            timestamp_sec: 0,
                            timestamp_nanos: 0,
                            pid,
                            tid: pid,
                            uid: None,
                            level: LogLevel::Info,
                            tag: String::new(),
                            package_name: pkg.clone(),
                            process_name: name.clone(),
                            message: format!("PROCESS ENDED ({pid}) for package {pkg}"),
                            is_crash: false,
                            is_stacktrace: false,
                            line_count: 1,
                            buffer: String::new(),
                        });
                    }
                }
            }

            let emit_payload = {
                let mut guard = store.lock().await;
                // 回填近期因进程表尚未就绪而缺失 process_name 的日志条目；
                // 判定依据改为 process_name.is_empty() 避免内核线程（无 package_name）每 2 秒重复触发全量重建。
                let mut did_backfill = false;
                let mut byte_delta: isize = 0;
                let mut backfilled_names: Vec<(String, String)> = Vec::new();
                for arc_entry in guard.entries.iter_mut().rev().take(2000) {
                    if arc_entry.process_name.is_empty()
                        && let Some(name) = new_map.get(&arc_entry.pid)
                    {
                        // 仅当条目被暂停快照共享时通过 Arc::make_mut 写时复制，避免原地改写破坏快照一致性
                        let entry = Arc::make_mut(arc_entry);
                        let old_bytes = entry.approx_bytes();
                        entry.process_name = name.clone();
                        entry.package_name = extract_package_from_process(name);
                        let new_bytes = entry.approx_bytes();
                        byte_delta += new_bytes as isize - old_bytes as isize;
                        backfilled_names
                            .push((entry.package_name.clone(), entry.process_name.clone()));
                        did_backfill = true;
                    }
                }
                if byte_delta > 0 {
                    guard.total_bytes = guard.total_bytes.saturating_add(byte_delta as usize);
                } else if byte_delta < 0 {
                    guard.total_bytes = guard.total_bytes.saturating_sub((-byte_delta) as usize);
                }
                while guard.total_bytes > guard.max_bytes && guard.entries.len() > 1 {
                    if let Some(ev) = guard.entries.pop_front() {
                        guard.total_bytes = guard.total_bytes.saturating_sub(ev.approx_bytes());
                    }
                }
                for (pkg, proc_name) in backfilled_names {
                    if !pkg.is_empty() {
                        guard.known_packages.insert(&pkg);
                    }
                    if !proc_name.is_empty() {
                        guard.known_processes.insert(&proc_name);
                    }
                }
                if did_backfill {
                    // 递增回填版本号，使依赖包名过滤条件的前端面板缓存触发重算。
                    guard.backfill_version += 1;
                }
                // 当 pid_map 积累过多已退出的历史 PID 时按当前活跃进程表重置，防止长时运行内存膨胀与 PID 复用误映射
                if guard.pid_map.len() > 2048 {
                    guard.pid_map.retain(|pid, _| new_map.contains_key(pid));
                }
                for (pid, name) in &new_map {
                    guard.pid_map.insert(*pid, name.clone());
                }
                let emitted_lifecycle = !lifecycle_events.is_empty();
                for mut ev in lifecycle_events.drain(..) {
                    // 锚定设备端最新日志时间戳并递进 1ns，避免设备与宿主机时钟偏差导致横幅乱序。
                    let last_ts = guard
                        .entries
                        .back()
                        .map(|e| (e.timestamp_sec, e.timestamp_nanos));
                    let (sec, nanos) = next_banner_timestamp(last_ts);
                    ev.timestamp_sec = sec;
                    ev.timestamp_nanos = nanos;
                    guard.push_entry(ev);
                }
                if (did_backfill || emitted_lifecycle) && !guard.entries.is_empty() {
                    Some(StreamUpdateEvent {
                        stream_key: stream_key.clone(),
                        total_buffered: guard.entries.len(),
                        buffer_bytes: guard.total_bytes,
                        latest_entry_id: guard.next_id.saturating_sub(1),
                        first_entry_id: guard.entries.front().map(|e| e.id).unwrap_or(0),
                    })
                } else {
                    None
                }
            };

            if let Some(payload) = emit_payload
                && !*cancel_rx.borrow()
            {
                let _ = app.emit("stream-updated", payload);
            }

            prev_map = new_map;
            initialized = true;
        }
    })
}

/// `ActivityManager` 会输出进程终止日志（如 `Process x (pid N) has died`、`Killing N:x/...`）；
/// 借此立即触发 PID 映射表刷新，无需被动等待 2 秒轮询周期。
pub(super) fn is_process_death_hint(entry: &LogEntry) -> bool {
    entry.tag == "ActivityManager"
        && (entry.message.contains("has died") || entry.message.starts_with("Killing "))
}

/// 计算进程生命周期横幅时间戳：若已有设备日志则取最新日志时间戳 `+ 1ns`（满 `1_000_000_000` 进位到下一秒），
/// 否则回退到宿主机当前时间 [`now_epoch`]。
pub(super) fn next_banner_timestamp(last_ts: Option<(i64, u32)>) -> (i64, u32) {
    match last_ts {
        Some((sec, nanos)) => {
            let next_nanos = nanos.saturating_add(1);
            if next_nanos >= 1_000_000_000 {
                (sec.saturating_add(1), 0)
            } else {
                (sec, next_nanos)
            }
        }
        None => now_epoch(),
    }
}

/// 判断进程名是否为普通 Android 应用进程（排除内核线程 `[...]` 及无点号的底层原生守护进程）。
pub(super) fn is_app_process(name: &str) -> bool {
    !name.starts_with('[') && name.contains('.')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn next_banner_timestamp_anchors_to_device_clock_and_carries_nanos() {
        assert_eq!(
            next_banner_timestamp(Some((1_700_000_000, 123_456_789))),
            (1_700_000_000, 123_456_790)
        );
        // 纳秒满 1_000_000_000 时应向秒位进位并归零
        assert_eq!(
            next_banner_timestamp(Some((1_700_000_000, 999_999_999))),
            (1_700_000_001, 0)
        );
        // 空缓冲区回退到宿主机当前时间
        let before = now_epoch().0;
        let (sec, nanos) = next_banner_timestamp(None);
        let after = now_epoch().0;
        assert!(sec >= before && sec <= after);
        assert!(nanos < 1_000_000_000);
    }

    #[test]
    fn next_banner_timestamp_preserves_monotonic_order_for_multiple_banners() {
        let mut store = StreamStore::new("dev-1".to_string(), false, 1024 * 1024);
        // 模拟设备时钟大幅落后宿主机时钟的场景
        store.push_entry(LogEntry {
            id: 0,
            entry_type: EntryType::Log,
            timestamp_sec: 946_684_800,
            timestamp_nanos: 999_999_999,
            pid: 100,
            tid: 100,
            uid: None,
            level: LogLevel::Info,
            tag: "App".to_string(),
            package_name: "com.demo".to_string(),
            process_name: "com.demo".to_string(),
            message: "boot".to_string(),
            is_crash: false,
            is_stacktrace: false,
            line_count: 1,
            buffer: String::new(),
        });

        let ts1 = next_banner_timestamp(
            store
                .entries
                .back()
                .map(|e| (e.timestamp_sec, e.timestamp_nanos)),
        );
        assert_eq!(ts1, (946_684_801, 0));
        store.push_entry(LogEntry {
            id: 0,
            entry_type: EntryType::ProcessStarted,
            timestamp_sec: ts1.0,
            timestamp_nanos: ts1.1,
            pid: 200,
            tid: 200,
            uid: None,
            level: LogLevel::Info,
            tag: String::new(),
            package_name: "com.demo".to_string(),
            process_name: "com.demo".to_string(),
            message: "PROCESS STARTED (200) for package com.demo".to_string(),
            is_crash: false,
            is_stacktrace: false,
            line_count: 1,
            buffer: String::new(),
        });

        let ts2 = next_banner_timestamp(
            store
                .entries
                .back()
                .map(|e| (e.timestamp_sec, e.timestamp_nanos)),
        );
        assert_eq!(ts2, (946_684_801, 1));
    }

    #[test]
    fn test_reconnect_clock_rollback_exits_dedup() {
        let mut skipping = true;
        let mut last_ts = Some((1_700_000_000, 0));
        let mut fps = HashSet::new();
        let rolled_back = LogEntry {
            id: 1,
            entry_type: EntryType::Log,
            timestamp_sec: 1_699_990_000,
            timestamp_nanos: 0,
            pid: 1,
            tid: 1,
            uid: None,
            level: LogLevel::Info,
            tag: "T".to_string(),
            package_name: String::new(),
            process_name: String::new(),
            message: "after reboot".to_string(),
            is_crash: false,
            is_stacktrace: false,
            line_count: 1,
            buffer: String::new(),
        };
        // 初始历史回放突发期：即使日志早于 last_seen > 1 小时也必须跳过，不得误退出去重
        assert!(!should_accept_after_reconnect(
            &rolled_back,
            &mut skipping,
            &mut last_ts,
            &mut fps,
            false
        ));
        assert!(skipping);
        assert_eq!(last_ts, Some((1_700_000_000, 0)));

        // 空闲窗口结束后仍收到 > 1 小时前的条目：判定为真实时钟回拨并退出去重
        assert!(should_accept_after_reconnect(
            &rolled_back,
            &mut skipping,
            &mut last_ts,
            &mut fps,
            true
        ));
        assert!(!skipping);
        assert_eq!(last_ts, Some((1_699_990_000, 0)));
    }

    #[test]
    fn test_read_bounded_line_caps_and_handles_no_newline() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        rt.block_on(async {
            let input = b"first line\n0123456789abcdef\ntail".to_vec();
            let mut reader = tokio::io::BufReader::new(std::io::Cursor::new(input));
            let mut buf = Vec::new();

            assert_eq!(
                read_bounded_line(&mut reader, &mut buf, 64).await.unwrap(),
                11
            );
            assert_eq!(&buf, b"first line\n");

            buf.clear();
            let n = read_bounded_line(&mut reader, &mut buf, 8).await.unwrap();
            assert!(n > 8);
            assert_eq!(buf.len(), 8);

            buf.clear();
            assert_eq!(
                read_bounded_line(&mut reader, &mut buf, 64).await.unwrap(),
                4
            );
            assert_eq!(&buf, b"tail");
        });
    }
}
