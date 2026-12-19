//! 实时日志流采集与设备监听模块。
//!
//! 负责后台轮询已连接设备列表（[`start_device_watcher`]）、按需启动实时 logcat 读取与进程跟踪任务
//! （[`ensure_stream_started`]），以及处理断线重连退避、重复日志去重、批量提交和进程启停事件合成。

use super::*;

/// 启动后台设备监听任务，每 1.5 秒轮询一次在线 ADB 设备并合并离线设备列表。
///
/// 仅当序列化后的设备列表快照发生变化时才向前端发送 `devices-changed` 事件，避免无效重绘。
///
/// # 并发注意点
/// 先释放 `prop_cache` 锁后再获取 `offline_devices` 锁，避免同时持有两把互斥锁。
pub fn start_device_watcher(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut last_snapshot = String::new();
        loop {
            let state = app.state::<AppState>();
            if let Some(adb) = state.get_adb_path().await {
                let mut cache = state.prop_cache.lock().await;
                if let Ok(mut devs) = list_devices(&adb, &mut cache).await {
                    // 在获取 offline_devices 锁前显式释放 prop_cache，避免锁嵌套。
                    drop(cache);
                    let offline = state.offline_devices.lock().await.clone();
                    devs.extend(offline);
                    if let Ok(json) = serde_json::to_string(&devs)
                        && json != last_snapshot {
                            last_snapshot = json;
                            let _ = app.emit("devices-changed", &devs);
                        }
                }
            }
            tokio::time::sleep(Duration::from_millis(1500)).await;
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
/// 采用双重检查锁定：先短持有 `state.streams` 检查是否已存在，完成参数校验与 `StreamStore` 初始化后再重新加锁插入，
/// 防止在解析 ADB 路径期间长时间占用 `streams` 锁。
pub async fn ensure_stream_started(
    app: &AppHandle,
    state: &AppState,
    serial: &str,
    buffers: Vec<String>,
) -> Result<String, String> {
    if !is_valid_stream_serial(serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let norm_buffers = normalize_and_validate_buffers(buffers)?;
    let stream_key = if serial.starts_with("offline://") {
        serial.to_string()
    } else {
        format!("live:{}:{}", serial, norm_buffers.join(","))
    };

    {
        let streams = state.streams.lock().await;
        if streams.contains_key(&stream_key) {
            return Ok(stream_key);
        }
    }

    if serial.starts_with("offline://") {
        return Err("Offline stream not found".to_string());
    }

    let adb_path = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB executable not found. Configure ADB path in Settings.".to_string())?;

    let max_bytes = *state.max_buffer_bytes.read().await;
    let mut store = StreamStore::new(
        serial.to_string(),
        false,
        max_bytes,
    );
    let (cancel_tx, cancel_rx) = watch::channel(false);
    store.cancel_tx = Some(cancel_tx);
    let refresh_pids = store.refresh_pids.clone();
    let store_arc = Arc::new(Mutex::new(store));

    {
        let mut streams = state.streams.lock().await;
        // 二次检查：防止并发调用在释放首次锁期间重复创建同一路流。
        if streams.contains_key(&stream_key) {
            return Ok(stream_key);
        }
        streams.insert(stream_key.clone(), store_arc.clone());
    }

    spawn_logcat_reader(
        app.clone(),
        adb_path.clone(),
        serial.to_string(),
        norm_buffers,
        stream_key.clone(),
        store_arc.clone(),
        cancel_rx.clone(),
    );

    spawn_process_tracker(
        app.clone(),
        adb_path,
        serial.to_string(),
        stream_key.clone(),
        store_arc,
        refresh_pids,
        cancel_rx,
    );

    Ok(stream_key)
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
) {
    tauri::async_runtime::spawn(async move {
        let mut first_connect = true;
        let mut use_epoch = true;
        let mut last_seen_epoch: Option<(i64, u32)> = None;
        let mut last_seen_fps: HashSet<u64> = HashSet::new();
        let mut epoch_probed = false;
        let mut attempt: u32 = 0;
        loop {
            if *cancel_rx.borrow() {
                break;
            }

            if attempt == 0 {
                emit_stream_status(&app, &stream_key, "connecting", None, 0);
            }

            if !epoch_probed {
                // 仅探测一次：较老的 Android 版本不支持 `-v epoch`，确认语法错误后再回退到 `-v long`。
                match run_adb_capture(
                    &adb_path,
                    &["-s", &serial, "logcat", "-d", "-t", "1", "-v", "long", "-v", "epoch"],
                )
                .await
                {
                    Ok(_) => epoch_probed = true,
                    Err(err) => {
                        let lower = err.to_ascii_lowercase();
                        if lower.contains("unrecognized")
                            || lower.contains("unknown")
                            || lower.contains("invalid")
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
            cmd.arg("-v").arg("long");
            if use_epoch {
                cmd.arg("-v").arg("epoch");
            }
            configure_background_command(&mut cmd);
            cmd.stdout(Stdio::piped())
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
                    tokio::time::sleep(reconnect_delay(attempt)).await;
                    continue;
                }
            };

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
                tokio::time::sleep(reconnect_delay(attempt)).await;
                continue;
            };

            // 持续排空 stderr 以防止子进程管道写满阻塞，同时记录最后一行错误文本（如设备离线、未授权）供断线提示使用。
            let stderr_last: Arc<std::sync::Mutex<String>> =
                Arc::new(std::sync::Mutex::new(String::new()));
            if let Some(stderr) = child.stderr.take() {
                let buf = stderr_last.clone();
                tauri::async_runtime::spawn(async move {
                    let mut lines = BufReader::new(stderr).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let t = line.trim();
                        if !t.is_empty()
                            && let Ok(mut g) = buf.lock() {
                                *g = t.chars().take(300).collect();
                            }
                    }
                });
            }

            let mut skipping_dups = !first_connect && last_seen_epoch.is_some();
            if first_connect {
                first_connect = false;
                // 在推送首批日志前先拉取一次初始进程表，避免初期日志缺失包名和进程名。
                let initial_map = fetch_process_map(&adb_path, &serial).await;
                let mut guard = store.lock().await;
                guard.pid_map = initial_map;
            }

            let mut reader = BufReader::with_capacity(64 * 1024, stdout);
            let mut raw_buf: Vec<u8> = Vec::with_capacity(4096);
            let mut assembler = LogcatStreamAssembler::default();
            let mut pending_batch: Vec<LogEntry> = Vec::with_capacity(64);
            let mut announced = false;
            // 每 25ms 周期性刷出累积批次与空闲多行日志，兼顾低延迟展示与减少锁/IPC 频率。
            let mut flush_tick = tokio::time::interval(Duration::from_millis(25));
            flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            loop {
                raw_buf.clear();
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            let _ = child.kill().await;
                            return;
                        }
                    }
                    _ = flush_tick.tick() => {
                        if let Some(idle_entry) = assembler.flush_if_idle()
                            && should_accept_after_reconnect(
                                &idle_entry,
                                &mut skipping_dups,
                                &mut last_seen_epoch,
                                &mut last_seen_fps,
                            ) {
                                pending_batch.push(idle_entry);
                            }
                        if !pending_batch.is_empty() {
                            commit_batch(&app, &stream_key, &store, &mut pending_batch).await;
                        }
                    }
                    line_res = reader.read_until(b'\n', &mut raw_buf) => {
                        match line_res {
                            Ok(0) | Err(_) => {
                                if let Some(last) = assembler.flush()
                                    && should_accept_after_reconnect(
                                        &last,
                                        &mut skipping_dups,
                                        &mut last_seen_epoch,
                                        &mut last_seen_fps,
                                    ) {
                                        pending_batch.push(last);
                                    }
                                if !pending_batch.is_empty() {
                                    commit_batch(&app, &stream_key, &store, &mut pending_batch).await;
                                }
                                break;
                            }
                            Ok(_) => {
                                if !announced {
                                    announced = true;
                                    attempt = 0;
                                    emit_stream_status(&app, &stream_key, "streaming", None, 0);
                                }
                                if raw_buf.ends_with(b"\n") {
                                    raw_buf.pop();
                                }
                                let line = String::from_utf8_lossy(&raw_buf);
                                if let Some(entry) = assembler.push_line(&line) {
                                    if !should_accept_after_reconnect(
                                        &entry,
                                        &mut skipping_dups,
                                        &mut last_seen_epoch,
                                        &mut last_seen_fps,
                                    ) {
                                        continue;
                                    }
                                    pending_batch.push(entry);
                                    if pending_batch.len() >= 128 {
                                        commit_batch(&app, &stream_key, &store, &mut pending_batch).await;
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
            // 短暂等待 stderr 读取协程收尾，确保在读取错误信息前已捕获子进程退出前的最后一行输出。
            tokio::time::sleep(Duration::from_millis(60)).await;
            let err_msg = stderr_last
                .lock()
                .ok()
                .map(|g| g.clone())
                .filter(|s| !s.is_empty());
            // 若本次连接曾成功输出过日志（announced），重连计数重置为 1，从最短退避重新开始。
            attempt = if announced { 1 } else { attempt.saturating_add(1) };
            let state = if err_msg.is_some() { "error" } else { "reconnecting" };
            emit_stream_status(&app, &stream_key, state, err_msg, attempt);
            tokio::time::sleep(reconnect_delay(attempt)).await;
        }
    });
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
) -> bool {
    let ts = (entry.timestamp_sec, entry.timestamp_nanos);
    let fp = entry_fingerprint(entry);
    if *skipping_dups {
        if let Some(last) = *last_seen_epoch {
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
pub(super) fn reconnect_delay(attempt: u32) -> Duration {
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
pub(super) fn emit_stream_status(
    app: &AppHandle,
    stream_key: &str,
    state: &str,
    message: Option<String>,
    attempt: u32,
) {
    let _ = app.emit(
        "stream-status",
        stream_status_event(stream_key, state, message, attempt),
    );
}

/// 将累积的一批日志原子写入 [`StreamStore`] 并通知前端刷新。
///
/// 若批次中出现未知 PID 或 `ActivityManager` 进程死亡线索，会触发 [`StreamStore::refresh_pids`]
/// 唤醒进程跟踪器尽快刷新进程表。
pub(super) async fn commit_batch(
    app: &AppHandle,
    stream_key: &str,
    store: &Arc<Mutex<StreamStore>>,
    batch: &mut Vec<LogEntry>,
) {
    let (total, bytes, refresh_notify) = {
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
        (guard.entries.len(), guard.total_bytes, notify)
    };

    if let Some(notify) = refresh_notify {
        notify.notify_one();
    }

    let _ = app.emit(
        "stream-updated",
        StreamUpdateEvent {
            stream_key: stream_key.to_string(),
            total_buffered: total,
            buffer_bytes: bytes,
        },
    );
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
) {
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
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                _ = tokio::time::sleep(Duration::from_millis(2000)) => {}
            }

            if *cancel_rx.borrow() {
                break;
            }

            let new_map = fetch_process_map(&adb_path, &serial).await;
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

            {
                let mut guard = store.lock().await;
                // 回填近期因进程表尚未就绪而缺失 package_name 的日志条目；限制扫描最近 2000 条以控制锁持有时间。
                let mut did_backfill = false;
                for entry in guard.entries.iter_mut().rev().take(2000) {
                    if entry.package_name.is_empty()
                        && let Some(name) = new_map.get(&entry.pid) {
                            entry.process_name = name.clone();
                            entry.package_name = extract_package_from_process(name);
                            did_backfill = true;
                        }
                }
                if did_backfill {
                    // 递增回填版本号，使依赖包名过滤条件的前端面板缓存触发重算。
                    guard.backfill_version += 1;
                }
                for (pid, name) in &new_map {
                    guard.pid_map.insert(*pid, name.clone());
                }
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
                if !guard.entries.is_empty() {
                    let _ = app.emit(
                        "stream-updated",
                        StreamUpdateEvent {
                            stream_key: stream_key.clone(),
                            total_buffered: guard.entries.len(),
                            buffer_bytes: guard.total_bytes,
                        },
                    );
                }
            }

            prev_map = new_map;
            initialized = true;
        }
    });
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

// ---------------- Tauri 命令 ----------------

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
}
