//! ADB Bugreport 后台采集与进度解析模块。
//!
//! 负责按设备互斥地执行 `adb bugreport <temp.zip>`，并发流式解析 `\r`/`\n` 进度输出并节流推送
//! `bugreport-progress` 事件到前端；全程使用 ASCII 临时文件以兼容 Windows 非 ASCII 路径，并在
//! 取消、超时（10 分钟）或应用退出时可靠终止子进程并回收临时产物。

use super::*;
use crate::models::BugreportProgressEvent;
use std::path::Path;
use tokio::io::{AsyncRead, AsyncReadExt};

/// 单次 Bugreport 采集允许的最大耗时上限（10 分钟）。
const BUGREPORT_TIMEOUT: Duration = Duration::from_secs(600);
/// 进度事件推送最小节流间隔（百分比变化时立即推送）。
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(150);
/// 单条进度/诊断行最大字节上限，防止畸形设备输出无限撑大内存。
const MAX_LINE_BYTES: usize = 4096;
/// 失败时回传给用户的最近诊断行数上限。
const MAX_DIAG_LINES: usize = 20;

/// 正在运行的单设备 Bugreport 采集任务句柄（由 [`AppState`] 托管）。
pub struct BugreportJobHandle {
    pub job_id: String,
    pub cancel_tx: watch::Sender<bool>,
    pub temp_path: PathBuf,
    /// 最新一次广播的进度快照（叶子同步锁，严禁跨 `.await` 持锁；供独立窗口重开恢复进度）
    pub last_event: Arc<std::sync::Mutex<BugreportProgressEvent>>,
    pub handle: tauri::async_runtime::JoinHandle<()>,
}

/// 解析 `adb bugreport` 输出的单行进度或阶段描述。
///
/// 兼容 `[ 42%] generating bugreport...`、`[100%] Done` 等格式（百分比钳制到 `0..=100`）；
/// 对不含百分比但包含明确阶段关键字的行返回 `(None, trimmed)`。
pub(super) fn parse_bugreport_progress_line(line: &str) -> Option<(Option<u8>, String)> {
    let cleaned: String = line
        .chars()
        .filter(|c| !c.is_control() || *c == ' ' || *c == '\t')
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Some(open_idx) = trimmed.find('[')
        && let Some(rel_close) = trimmed[open_idx + 1..].find(']')
    {
        let inner = trimmed[open_idx + 1..open_idx + 1 + rel_close].trim();
        if let Some(num_str) = inner.strip_suffix('%') {
            let digits = num_str.trim();
            if !digits.is_empty()
                && digits.len() <= 3
                && digits.bytes().all(|b| b.is_ascii_digit())
                && let Ok(pct) = digits.parse::<u8>()
            {
                let after = trimmed[open_idx + 1 + rel_close + 1..].trim();
                let stage = if after.is_empty() {
                    trimmed.to_string()
                } else {
                    after.to_string()
                };
                return Some((Some(pct.min(100)), stage));
            }
        }
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("pulling")
        || lower.contains("generating")
        || lower.contains("waiting")
        || lower.contains("bug report")
        || lower.contains("bugreport")
        || lower.contains("dumpstate")
        || lower.contains("collecting")
        || lower.contains("compressing")
    {
        return Some((None, trimmed.to_string()));
    }

    None
}

/// 流式读取子进程管道，按 `\r` 与 `\n` 切分后非阻塞投递到有界通道（使用堆缓冲防止跨 `.await` 大栈占用）。
async fn pump_bugreport_stream<R: AsyncRead + Unpin>(
    mut reader: R,
    tx: tokio::sync::mpsc::Sender<String>,
) {
    let mut buf = vec![0u8; 4096];
    let mut pending: Vec<u8> = Vec::with_capacity(512);
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                for &byte in &buf[..n] {
                    if byte == b'\r' || byte == b'\n' {
                        if !pending.is_empty() {
                            let line = String::from_utf8_lossy(&pending).into_owned();
                            pending.clear();
                            let _ = tx.try_send(line);
                        }
                    } else if pending.len() < MAX_LINE_BYTES {
                        pending.push(byte);
                    }
                }
            }
        }
    }
    if !pending.is_empty() {
        let line = String::from_utf8_lossy(&pending).into_owned();
        let _ = tx.try_send(line);
    }
}

/// 校验并定位临时 `.zip` 产物（兼容部分老版本 `adb` 自动追加 `.zip` 后缀），随后移动到目标路径。
fn move_temp_bugreport(work_zip: &Path, dst: &Path) -> Result<u64, String> {
    let alt_zip = PathBuf::from(format!("{}.zip", work_zip.to_string_lossy()));
    let src = if work_zip.is_file() {
        work_zip.to_path_buf()
    } else if alt_zip.is_file() {
        alt_zip.clone()
    } else {
        return Err(
            "Bugreport zip was not generated (requires Android 7.0+ with adb bugreport support)"
                .to_string(),
        );
    };

    if let Some(parent) = dst.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create target directory: {e}"))?;
    }

    if crate::atomic_rename_with_retry(&src, dst).is_err() {
        let part_dst = dst.with_extension(format!(
            "zip.part.{}.{}",
            std::process::id(),
            super::next_temp_seq()
        ));
        if let Err(e) = std::fs::copy(&src, &part_dst) {
            let _ = std::fs::remove_file(&part_dst);
            return Err(format!("Failed to save bugreport zip: {e}"));
        }
        if let Err(e) = crate::atomic_rename_with_retry(&part_dst, dst) {
            let _ = std::fs::remove_file(&part_dst);
            return Err(format!("Failed to finalize bugreport zip: {e}"));
        }
        let _ = std::fs::remove_file(&src);
    }

    let _ = std::fs::remove_file(work_zip);
    let _ = std::fs::remove_file(&alt_zip);

    std::fs::metadata(dst)
        .map(|m| m.len())
        .map_err(|e| format!("Failed to read saved bugreport size: {e}"))
}

/// 应用退出时清理当前进程专属的 Bugreport 临时目录（仅在运行期初始化过 ASCII 目录时清理，避免退出阶段触发磁盘探测）。
pub fn cleanup_bugreport_temp_dir_on_exit() {
    let Some(base) = super::cached_ascii_pull_temp_dir_if_initialized() else {
        return;
    };
    let dir = base.join(format!("logcat-studio-bugreport-{}", std::process::id()));
    if dir.exists() {
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// 清理指定临时 Bugreport 文件及其可能的双后缀副本。
async fn remove_temp_bugreport_files(work_zip: &Path) {
    let alt_zip = PathBuf::from(format!("{}.zip", work_zip.to_string_lossy()));
    let _ = tokio::fs::remove_file(work_zip).await;
    let _ = tokio::fs::remove_file(&alt_zip).await;
}

/// 向前端推送 Bugreport 进度事件并同步刷新任务快照。
fn emit_progress(
    app: &AppHandle,
    last_event: &Arc<std::sync::Mutex<BugreportProgressEvent>>,
    payload: BugreportProgressEvent,
) {
    if let Ok(mut guard) = last_event.lock() {
        *guard = payload.clone();
    }
    let _ = app.emit("bugreport-progress", payload);
}

/// 格式化失败时的尾部诊断文本，避免直接暴露过长日志。
fn format_diag_tail(recent_lines: &VecDeque<String>) -> String {
    let joined: Vec<&str> = recent_lines
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .rev()
        .take(3)
        .collect();
    joined.into_iter().rev().collect::<Vec<_>>().join(" | ")
}

/// 启动后台 `adb bugreport` 采集任务（按设备互斥，立即返回 `jobId` 并通过 `bugreport-progress` 推送进度）。
#[tauri::command]
pub async fn adb_start_bugreport(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    serial: String,
    save_path: String,
) -> Result<String, String> {
    let serial = super::driver::PlatformDriver::require_android_serial(&serial)?;
    let target = save_path.trim().to_string();
    if target.is_empty() || target.starts_with('-') {
        return Err("Invalid bugreport save path".to_string());
    }
    let is_zip = Path::new(&target)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("zip"));
    if !is_zip {
        return Err("Save path must end with .zip".to_string());
    }

    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let seq = super::next_temp_seq();
    let started_at_ms = chrono::Utc::now().timestamp_millis();
    let job_id = format!("br-{started_at_ms}-{seq}");
    let temp_root = super::select_ascii_pull_temp_dir_async()
        .await
        .join(format!("logcat-studio-bugreport-{}", std::process::id()));
    let temp_root_for_mkdir = temp_root.clone();
    tokio::task::spawn_blocking(move || super::create_private_dir_sync(&temp_root_for_mkdir))
        .await
        .map_err(|e| format!("Failed to prepare bugreport temp dir: {e}"))??;
    let work_zip = temp_root.join(format!("bugreport_{seq}.zip"));

    // 先检查并清理该设备已结束的旧句柄，严禁持锁执行外部进程或 I/O
    {
        let mut jobs = state.device_tools.bugreport_jobs.lock().await;
        if let Some(existing) = jobs.get(&serial) {
            if !existing.handle.inner().is_finished() {
                return Err("A bugreport capture is already running for this device".to_string());
            }
            jobs.remove(&serial);
        }

        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let initial_event = BugreportProgressEvent {
            job_id: job_id.clone(),
            serial: serial.clone(),
            status: "running".to_string(),
            percent: Some(0),
            stage: String::new(),
            output_path: target.clone(),
            file_size_bytes: None,
            started_at_ms: Some(started_at_ms),
            error: None,
        };
        let last_event = Arc::new(std::sync::Mutex::new(initial_event.clone()));
        let app_c = app.clone();
        let serial_c = serial.clone();
        let save_path_c = target.clone();
        let job_id_c = job_id.clone();
        let work_zip_c = work_zip.clone();
        let last_event_c = Arc::clone(&last_event);

        // 先推送初始 running 事件再 spawn 后台任务，保证极端快失败场景下事件顺序严格为 running -> error
        emit_progress(&app, &last_event, initial_event);

        let tools_for_guard = Arc::clone(&state.device_tools);
        tools_for_guard
            .active_bugreport_count
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);

        let handle = tauri::async_runtime::spawn(async move {
            struct ActiveBugreportGuard(Arc<super::DeviceToolsState>);
            impl Drop for ActiveBugreportGuard {
                fn drop(&mut self) {
                    self.0
                        .active_bugreport_count
                        .fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
                }
            }
            let _active_guard = ActiveBugreportGuard(tools_for_guard);
            let work_zip_arg = work_zip_c.to_string_lossy().to_string();
            let mut cmd = Command::new(&adb);
            cmd.args(["-s", &serial_c, "bugreport", &work_zip_arg])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            configure_background_command(&mut cmd);

            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(e) => {
                    emit_progress(
                        &app_c,
                        &last_event_c,
                        BugreportProgressEvent {
                            job_id: job_id_c.clone(),
                            serial: serial_c.clone(),
                            status: "error".to_string(),
                            percent: None,
                            stage: String::new(),
                            output_path: save_path_c,
                            file_size_bytes: None,
                            started_at_ms: Some(started_at_ms),
                            error: Some(format!("Failed to start adb bugreport: {e}")),
                        },
                    );
                    let st = app_c.state::<AppState>();
                    let mut jobs = st.device_tools.bugreport_jobs.lock().await;
                    if jobs.get(&serial_c).is_some_and(|j| j.job_id == job_id_c) {
                        jobs.remove(&serial_c);
                    }
                    return;
                }
            };

            let (line_tx, mut line_rx) = tokio::sync::mpsc::channel::<String>(64);
            let stdout_task = child.stdout.take().map(|out| {
                let tx = line_tx.clone();
                tauri::async_runtime::spawn(pump_bugreport_stream(out, tx))
            });
            let stderr_task = child.stderr.take().map(|err| {
                let tx = line_tx.clone();
                tauri::async_runtime::spawn(pump_bugreport_stream(err, tx))
            });
            drop(line_tx);

            let mut last_percent: Option<u8> = Some(0);
            let mut last_stage = String::new();
            let mut last_emit = std::time::Instant::now();
            let mut recent_lines: VecDeque<String> = VecDeque::with_capacity(MAX_DIAG_LINES);
            let mut lines_closed = false;
            let mut cancelled = false;
            let mut timed_out = false;
            let mut exit_status = None;

            let deadline = tokio::time::sleep(BUGREPORT_TIMEOUT);
            tokio::pin!(deadline);

            loop {
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            cancelled = true;
                            let _ = child.kill().await;
                            break;
                        }
                    }
                    _ = &mut deadline => {
                        timed_out = true;
                        let _ = child.kill().await;
                        break;
                    }
                    maybe_line = line_rx.recv(), if !lines_closed => {
                        match maybe_line {
                            Some(line) => {
                                if let Some((pct, stage)) = parse_bugreport_progress_line(&line) {
                                    let pct_changed = pct.is_some() && pct != last_percent;
                                    if let Some(p) = pct {
                                        last_percent = Some(p.max(last_percent.unwrap_or(0)));
                                    }
                                    if !stage.is_empty() {
                                        last_stage = stage;
                                    }
                                    if pct_changed || last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
                                        last_emit = std::time::Instant::now();
                                        emit_progress(
                                            &app_c,
                                            &last_event_c,
                                            BugreportProgressEvent {
                                                job_id: job_id_c.clone(),
                                                serial: serial_c.clone(),
                                                status: "running".to_string(),
                                                percent: last_percent,
                                                stage: last_stage.clone(),
                                                output_path: save_path_c.clone(),
                                                file_size_bytes: None,
                                                started_at_ms: Some(started_at_ms),
                                                error: None,
                                            },
                                        );
                                    }
                                }
                                if recent_lines.len() >= MAX_DIAG_LINES {
                                    recent_lines.pop_front();
                                }
                                recent_lines.push_back(line);
                            }
                            None => {
                                lines_closed = true;
                            }
                        }
                    }
                    res = child.wait() => {
                        exit_status = Some(res);
                        break;
                    }
                }
            }

            if cancelled || timed_out {
                let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
                if let Some(t) = stdout_task {
                    t.abort();
                }
                if let Some(t) = stderr_task {
                    t.abort();
                }
            } else {
                // 正常退出或快速失败时给予极短收尾窗口读完 stdout/stderr 尾部，避免丢失真实报错
                let drain_deadline = tokio::time::Instant::now() + Duration::from_millis(300);
                for mut task in [stdout_task, stderr_task].into_iter().flatten() {
                    let rem = drain_deadline.saturating_duration_since(tokio::time::Instant::now());
                    if rem.is_zero() || tokio::time::timeout(rem, &mut task).await.is_err() {
                        task.abort();
                    }
                }
            }
            while let Ok(line) = line_rx.try_recv() {
                if recent_lines.len() >= MAX_DIAG_LINES {
                    recent_lines.pop_front();
                }
                recent_lines.push_back(line);
            }

            let final_event = if cancelled {
                remove_temp_bugreport_files(&work_zip_c).await;
                BugreportProgressEvent {
                    job_id: job_id_c.clone(),
                    serial: serial_c.clone(),
                    status: "cancelled".to_string(),
                    percent: last_percent,
                    stage: last_stage,
                    output_path: save_path_c,
                    file_size_bytes: None,
                    started_at_ms: Some(started_at_ms),
                    error: None,
                }
            } else if timed_out {
                remove_temp_bugreport_files(&work_zip_c).await;
                BugreportProgressEvent {
                    job_id: job_id_c.clone(),
                    serial: serial_c.clone(),
                    status: "error".to_string(),
                    percent: last_percent,
                    stage: last_stage,
                    output_path: save_path_c,
                    file_size_bytes: None,
                    started_at_ms: Some(started_at_ms),
                    error: Some("Bugreport timed out after 10 minutes".to_string()),
                }
            } else {
                match exit_status {
                    Some(Ok(st)) if st.success() => {
                        let src_zip = work_zip_c.clone();
                        let dst_zip = PathBuf::from(&save_path_c);
                        let move_res = tokio::task::spawn_blocking(move || {
                            move_temp_bugreport(&src_zip, &dst_zip)
                        })
                        .await
                        .map_err(|e| format!("Save bugreport task failed: {e}"))
                        .and_then(|r| r);
                        match move_res {
                            Ok(size) => BugreportProgressEvent {
                                job_id: job_id_c.clone(),
                                serial: serial_c.clone(),
                                status: "done".to_string(),
                                percent: Some(100),
                                stage: String::new(),
                                output_path: save_path_c,
                                file_size_bytes: Some(size),
                                started_at_ms: Some(started_at_ms),
                                error: None,
                            },
                            Err(err) => {
                                remove_temp_bugreport_files(&work_zip_c).await;
                                BugreportProgressEvent {
                                    job_id: job_id_c.clone(),
                                    serial: serial_c.clone(),
                                    status: "error".to_string(),
                                    percent: last_percent,
                                    stage: last_stage,
                                    output_path: save_path_c,
                                    file_size_bytes: None,
                                    started_at_ms: Some(started_at_ms),
                                    error: Some(err),
                                }
                            }
                        }
                    }
                    Some(Ok(st)) => {
                        remove_temp_bugreport_files(&work_zip_c).await;
                        let tail = format_diag_tail(&recent_lines);
                        let msg = if tail.is_empty() {
                            format!("adb bugreport exited with {st}")
                        } else {
                            tail
                        };
                        BugreportProgressEvent {
                            job_id: job_id_c.clone(),
                            serial: serial_c.clone(),
                            status: "error".to_string(),
                            percent: last_percent,
                            stage: last_stage,
                            output_path: save_path_c,
                            file_size_bytes: None,
                            started_at_ms: Some(started_at_ms),
                            error: Some(msg),
                        }
                    }
                    Some(Err(e)) => {
                        remove_temp_bugreport_files(&work_zip_c).await;
                        BugreportProgressEvent {
                            job_id: job_id_c.clone(),
                            serial: serial_c.clone(),
                            status: "error".to_string(),
                            percent: last_percent,
                            stage: last_stage,
                            output_path: save_path_c,
                            file_size_bytes: None,
                            started_at_ms: Some(started_at_ms),
                            error: Some(format!("Failed to wait adb bugreport: {e}")),
                        }
                    }
                    None => {
                        remove_temp_bugreport_files(&work_zip_c).await;
                        BugreportProgressEvent {
                            job_id: job_id_c.clone(),
                            serial: serial_c.clone(),
                            status: "error".to_string(),
                            percent: last_percent,
                            stage: last_stage,
                            output_path: save_path_c,
                            file_size_bytes: None,
                            started_at_ms: Some(started_at_ms),
                            error: Some("Bugreport process terminated unexpectedly".to_string()),
                        }
                    }
                }
            };

            emit_progress(&app_c, &last_event_c, final_event);
            let st = app_c.state::<AppState>();
            let mut jobs = st.device_tools.bugreport_jobs.lock().await;
            if jobs.get(&serial_c).is_some_and(|j| j.job_id == job_id_c) {
                jobs.remove(&serial_c);
            }
        });

        jobs.insert(
            serial.clone(),
            BugreportJobHandle {
                job_id: job_id.clone(),
                cancel_tx,
                temp_path: work_zip,
                last_event,
                handle,
            },
        );
    }

    Ok(job_id)
}

/// 查询当前所有正在运行中的 Bugreport 任务进度快照（供独立 ADB 工具窗口重开后恢复显示）。
#[tauri::command]
pub async fn adb_get_active_bugreports(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<BugreportProgressEvent>, String> {
    let slots: Vec<Arc<std::sync::Mutex<BugreportProgressEvent>>> = {
        let jobs = state.device_tools.bugreport_jobs.lock().await;
        jobs.values()
            .filter(|j| !j.handle.inner().is_finished())
            .map(|j| Arc::clone(&j.last_event))
            .collect()
    };
    let mut out = Vec::with_capacity(slots.len());
    for slot in slots {
        if let Ok(ev) = slot.lock()
            && ev.status == "running"
        {
            out.push(ev.clone());
        }
    }
    Ok(out)
}

/// 取消指定设备上正在运行的 Bugreport 采集任务。
#[tauri::command]
pub async fn adb_cancel_bugreport(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<(), String> {
    let serial = super::driver::PlatformDriver::require_android_serial(&serial)?;
    if let Some(job) = state.device_tools.bugreport_jobs.lock().await.get(&serial) {
        let _ = job.cancel_tx.send(true);
    }
    Ok(())
}

/// 应用退出时并发有界取消并清理所有正在进行的 Bugreport 子进程及临时 `.zip` 文件。
pub async fn cleanup_bugreport_jobs_async(state: &AppState) {
    let drained: Vec<BugreportJobHandle> = {
        let mut jobs = state.device_tools.bugreport_jobs.lock().await;
        jobs.drain().map(|(_, v)| v).collect()
    };
    if drained.is_empty() {
        return;
    }
    // 先向全部任务广播取消信号，再在共享截止时间内并发等待收尾，避免多设备串行超时
    for job in &drained {
        let _ = job.cancel_tx.send(true);
    }
    let deadline = tokio::time::Instant::now() + Duration::from_millis(500);
    let mut waiters = tokio::task::JoinSet::new();
    for mut job in drained {
        waiters.spawn(async move {
            if tokio::time::timeout_at(deadline, &mut job.handle)
                .await
                .is_err()
            {
                job.handle.abort();
                let _ = tokio::time::timeout(Duration::from_millis(50), &mut job.handle).await;
            }
            remove_temp_bugreport_files(&job.temp_path).await;
        });
    }
    while waiters.join_next().await.is_some() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bugreport_progress_and_stage_lines() {
        assert_eq!(
            parse_bugreport_progress_line("[ 42%] generating bugreport..."),
            Some((Some(42), "generating bugreport...".to_string()))
        );
        assert_eq!(
            parse_bugreport_progress_line("[100%]"),
            Some((Some(100), "[100%]".to_string()))
        );
        assert_eq!(
            parse_bugreport_progress_line("[120%] overflowing"),
            Some((Some(100), "overflowing".to_string()))
        );
        assert_eq!(
            parse_bugreport_progress_line("Pulling /data/user_de/0/bugreport.zip"),
            Some((None, "Pulling /data/user_de/0/bugreport.zip".to_string()))
        );
        assert_eq!(
            parse_bugreport_progress_line("Bug report copied to out.zip"),
            Some((None, "Bug report copied to out.zip".to_string()))
        );
        assert_eq!(parse_bugreport_progress_line("   \t  "), None);
        assert_eq!(parse_bugreport_progress_line("[abc%] invalid"), None);
        assert_eq!(parse_bugreport_progress_line("random noise line"), None);
    }

    #[test]
    fn moves_legacy_zip_zip_output_atomically() {
        let dir = std::env::temp_dir().join(format!(
            "logcat_studio_bugreport_move_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let work = dir.join("work.zip");
        let alt = dir.join("work.zip.zip");
        let dst = dir.join("out/final.zip");
        std::fs::write(&alt, b"PK\x03\x04demo").unwrap();

        let size = move_temp_bugreport(&work, &dst).unwrap();
        assert_eq!(size, 8);
        assert!(dst.is_file());
        assert!(!alt.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
