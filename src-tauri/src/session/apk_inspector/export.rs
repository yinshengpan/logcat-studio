//! 后台整包反编译工作区缓存、流式导出、另存 APK 及 `jadx` 进度解析子模块。

use super::*;

/// 剥离 ANSI CSI 转义序列（如 `\x1b[2K`、`\x1b[31m`）与控制字符，保留可读文本。
fn strip_ansi_csi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            for nc in chars.by_ref() {
                if ('@'..='~').contains(&nc) {
                    break;
                }
            }
            continue;
        }
        if !c.is_control() || c == ' ' || c == '\t' {
            out.push(c);
        }
    }
    out
}

/// 单行 `jadx` 整包导出输出解析结果。
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct JadxLineParse {
    pub(super) percent: Option<u8>,
    pub(super) stage: Option<String>,
    pub(super) error_count: Option<u32>,
}

/// 解析 `jadx` 整包导出输出的单行进度、阶段摘要与局部错误计数。
///
/// 兼容 `INFO  - progress: 42 of 100 (42%)`、`progress: 42%`、`ERROR - finished with errors, count: 17` 等常见格式；
/// 仅在包含 `progress` 关键字的行上解析 `0..=100%`，避免 URL 编码 `%20` 或报错文本误触进度条。
pub(super) fn parse_jadx_export_line(line: &str) -> JadxLineParse {
    let cleaned = strip_ansi_csi(line);
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return JadxLineParse::default();
    }

    let lower = trimmed.to_ascii_lowercase();
    let mut parsed = JadxLineParse::default();

    // 提取 `finished with errors, count: N`
    if let Some(pos) = lower.find("finished with errors, count:") {
        let after = trimmed[pos + "finished with errors, count:".len()..].trim_start();
        let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(n) = digits.parse::<u32>() {
            parsed.error_count = Some(n);
        }
    }

    // 仅在 progress 行上提取合法 0..=100% 百分比
    if lower.contains("progress")
        && let Some(pct_idx) = trimmed.rfind('%')
    {
        let prefix = trimmed[..pct_idx].trim_end();
        let mut digit_count = 0usize;
        let mut cut = prefix.len();
        for (i, ch) in prefix.char_indices().rev() {
            if ch.is_ascii_digit() {
                digit_count += 1;
                cut = i;
            } else {
                break;
            }
        }
        let boundary_ok = prefix[..cut]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_ascii_alphanumeric());
        if boundary_ok && (1..=3).contains(&digit_count) {
            let digits = &prefix[cut..];
            if let Ok(p) = digits.parse::<u8>()
                && p <= 100
            {
                parsed.percent = Some(p);
            }
        }
    }

    if parsed.percent.is_some()
        || parsed.error_count.is_some()
        || lower.contains("loading")
        || lower.contains("processing")
        || lower.contains("decompiling")
        || lower.contains("saving")
        || lower.contains("progress")
        || lower.contains("done")
        || lower.contains("finished")
        || lower.contains("error")
        || lower.contains("warn")
    {
        parsed.stage = Some(trimmed.to_string());
    }

    parsed
}

/// 校验用户提供的目标绝对路径不含 `..` 父目录跳转且非选项注入。
fn validate_absolute_target_path(raw: &str, err_label: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err(err_label.to_string());
    }
    let clean = PathBuf::from(crate::adb::strip_windows_verbatim_prefix_str(trimmed));
    if clean.as_os_str().is_empty() || !clean.is_absolute() {
        return Err(format!("{err_label} (absolute path required)"));
    }
    if clean
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(format!("{err_label} (parent directory '..' not allowed)"));
    }
    Ok(clean)
}

/// 校验整包反编译输出目录（拒绝相对路径、`..`、根目录、非目录/失效软链及非空目录，防止污染桌面或误覆盖）。
pub(super) fn validate_export_output_dir(raw: &str) -> Result<PathBuf, String> {
    let clean = validate_absolute_target_path(raw, "Invalid export output directory")?;
    if clean.parent().is_none() {
        return Err("Refusing to export directly into a filesystem root directory".to_string());
    }
    match std::fs::symlink_metadata(&clean) {
        Ok(meta) => {
            if !meta.is_dir() {
                return Err("Export target path already exists and is not a directory".to_string());
            }
            let mut entries = std::fs::read_dir(&clean)
                .map_err(|e| format!("Failed to inspect export directory: {e}"))?;
            if entries.next().is_some() {
                return Err("ERR_CODE:APK_EXPORT_DIR_NOT_EMPTY".to_string());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("Failed to inspect export directory: {e}")),
    }
    Ok(clean)
}

/// 判断目录是否已存在任何文件或子目录（用于 `--mappings-path` 空目录回退重试判定）。
fn dir_has_any_entry(dir: &Path) -> bool {
    std::fs::read_dir(dir)
        .ok()
        .and_then(|mut it| it.next())
        .is_some()
}

/// 有界递归判断目录下是否存在至少一个普通文件（避免空 `sources/` 目录被误判为成功导出，支持深层包名）。
fn dir_contains_regular_file(dir: &Path, depth: usize, visited: &mut usize) -> bool {
    if depth > 24 || *visited > 4096 {
        return false;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        *visited += 1;
        if *visited > 4096 {
            return false;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_file() {
            return true;
        }
        if ft.is_dir() && dir_contains_regular_file(&entry.path(), depth + 1, visited) {
            return true;
        }
    }
    false
}

/// 判断导出目录的 `sources/`、`resources/` 或 `app/` 中是否真正产出了至少一个文件。
pub(super) fn has_export_output_artifacts(dir: &Path) -> bool {
    for sub in ["sources", "resources", "app"] {
        let p = dir.join(sub);
        let mut visited = 0usize;
        if p.is_dir() && dir_contains_regular_file(&p, 0, &mut visited) {
            return true;
        }
    }
    false
}

/// 判断 `jadx` 输出是否表明不支持 `--mappings-path` 参数。
pub(super) fn is_mappings_flag_unsupported(diag: &str) -> bool {
    let lower = diag.to_ascii_lowercase();
    lower.contains("mappings-path")
        && (lower.contains("unknown")
            || lower.contains("unrecognized")
            || lower.contains("was not expected")
            || lower.contains("invalid"))
}

/// 流式读取整包 `jadx` 输出管道，按 `\r`/`\n` 切分后阻塞等待投递（接收端关闭时立即退出，避免丢弃末尾诊断行）。
async fn pump_jadx_stream<R: tokio::io::AsyncRead + Unpin>(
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
                            if tx.send(line).await.is_err() {
                                return;
                            }
                        }
                    } else if pending.len() < MAX_EXPORT_LINE_BYTES {
                        pending.push(byte);
                    }
                }
            }
        }
    }
    if !pending.is_empty() {
        let line = String::from_utf8_lossy(&pending).into_owned();
        let _ = tx.send(line).await;
    }
}

/// 刷新整包导出最新快照并向前端推送 `apk-export-progress` 事件。
fn emit_export_progress(
    app: &AppHandle,
    last_event: &Arc<std::sync::Mutex<ApkExportProgressEvent>>,
    payload: ApkExportProgressEvent,
) {
    if let Ok(mut guard) = last_event.lock() {
        *guard = payload.clone();
    }
    let _ = app.emit("apk-export-progress", payload);
}

/// 刷新工作区整包反编译最新快照并向前端推送 `apk-workspace-decompile-progress` 事件。
fn emit_workspace_progress(
    app: &AppHandle,
    last_event: &Arc<std::sync::Mutex<ApkWorkspaceDecompileStatus>>,
    payload: ApkWorkspaceDecompileStatus,
) {
    if let Ok(mut guard) = last_event.lock() {
        *guard = payload.clone();
    }
    let _ = app.emit("apk-workspace-decompile-progress", payload);
}

/// 格式化整包导出失败时的尾部关键诊断行。
fn format_export_diag_tail(recent_lines: &VecDeque<String>) -> String {
    let joined: Vec<&str> = recent_lines
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .rev()
        .take(3)
        .collect();
    joined.into_iter().rev().collect::<Vec<_>>().join(" | ")
}

/// 将当前会话关联的 `.apk` / `.aab` / `.dex` 异步原子另存到用户指定路径。
#[tauri::command]
pub async fn apk_save_apk(
    app: tauri::AppHandle,
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    session_id: String,
    dest_path: String,
) -> Result<String, String> {
    let dst = validate_absolute_target_path(&dest_path, "Invalid destination path")?;
    if !is_supported_apk_ext(&dst) {
        return Err("Only .apk, .aab, or .dex destination files are supported".to_string());
    }
    let blocked_dirs = crate::session::io::collect_app_blocked_dirs(&app);
    let session = get_session_entry(&apk_state, &session_id).await?;
    let src = session.apk_path.clone();

    tokio::task::spawn_blocking(move || -> Result<String, String> {
        let _keep_session = &session;
        crate::session::io::validate_user_file_path_not_in_blocked_dirs(&dst, &blocked_dirs)?;
        if !src.is_file() {
            return Err("Source APK file no longer exists".to_string());
        }
        if dst.exists()
            && let (Ok(canon_src), Ok(canon_dst)) =
                (std::fs::canonicalize(&src), std::fs::canonicalize(&dst))
            && canon_src == canon_dst
        {
            return Err("ERR_CODE:APK_SAVE_SAME_PATH".to_string());
        }
        if let Some(parent) = dst.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create target directory: {e}"))?;
        }
        let file_name = dst
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("app.apk");
        let part_dst = dst.with_file_name(format!(
            "{file_name}.part.{}.{}",
            std::process::id(),
            next_temp_seq()
        ));
        if let Err(e) = std::fs::copy(&src, &part_dst) {
            let _ = std::fs::remove_file(&part_dst);
            return Err(format!("Failed to copy APK: {e}"));
        }
        let mut rename_err: Option<std::io::Error> = None;
        for attempt in 0..3u64 {
            match std::fs::rename(&part_dst, &dst) {
                Ok(()) => {
                    rename_err = None;
                    break;
                }
                Err(e) => {
                    rename_err = Some(e);
                    if cfg!(target_os = "windows") && attempt < 2 {
                        std::thread::sleep(std::time::Duration::from_millis(50 * (attempt + 1)));
                    } else {
                        break;
                    }
                }
            }
        }
        if let Some(e) = rename_err {
            let _ = std::fs::remove_file(&part_dst);
            return Err(format!("Failed to finalize saved APK: {e}"));
        }
        Ok(dst.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Save APK task failed: {e}"))?
}

/// 单次整包 `jadx` 进程执行结果。
enum JadxExportRunOutcome {
    Finished {
        status: std::process::ExitStatus,
        error_count: Option<u32>,
        recent_lines: VecDeque<String>,
    },
    Cancelled,
    TimedOut,
    SpawnOrWaitError(String),
}

/// 启动并流式监控一次整包 `jadx` 进程（支持实时进度回调、取消与 30 分钟超时）。
#[allow(clippy::too_many_arguments)]
async fn run_single_jadx_full_job<F>(
    output_dir_str: &str,
    jadx_bin: &Path,
    apk_path: &Path,
    options: &ApkFullExportOptions,
    mapping_path: Option<&Path>,
    java_home: Option<&Path>,
    cancel_rx: &mut watch::Receiver<bool>,
    mut on_progress: F,
) -> JadxExportRunOutcome
where
    F: FnMut(Option<u8>, String, Option<u32>),
{
    if *cancel_rx.borrow() {
        return JadxExportRunOutcome::Cancelled;
    }

    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8)
        .to_string();
    let apk_str = apk_path.to_string_lossy().to_string();
    let map_str = mapping_path.map(|p| p.to_string_lossy().to_string());

    let mut args: Vec<&str> = vec!["-j", &threads, "-d", output_dir_str];
    match options.mode.as_str() {
        "sources_only" => args.push("--no-res"),
        "gradle" => args.push("--export-gradle"),
        _ => {}
    }
    if options.deobf {
        args.push("--deobf");
    }
    if let Some(ref ms) = map_str {
        args.push("--mappings-path");
        args.push(ms);
    }
    args.push(&apk_str);

    let mut cmd = match build_jadx_command(jadx_bin, &args, java_home) {
        Ok(c) => c,
        Err(e) => return JadxExportRunOutcome::SpawnOrWaitError(e),
    };
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return JadxExportRunOutcome::SpawnOrWaitError(format!("Failed to spawn jadx: {e}"));
        }
    };
    #[cfg(target_os = "windows")]
    let child_pid = child.id();

    let (line_tx, mut line_rx) = tokio::sync::mpsc::channel::<String>(256);
    let out_h = child
        .stdout
        .take()
        .map(|s| tokio::spawn(pump_jadx_stream(s, line_tx.clone())));
    let err_h = child
        .stderr
        .take()
        .map(|s| tokio::spawn(pump_jadx_stream(s, line_tx.clone())));
    drop(line_tx);

    let mut recent_lines: VecDeque<String> = VecDeque::with_capacity(MAX_EXPORT_DIAG_LINES);
    let mut last_percent: Option<u8> = Some(0);
    let mut last_stage = "Starting jadx…".to_string();
    let mut parsed_error_count: Option<u32> = None;
    let mut last_emit = std::time::Instant::now();
    let mut pipes_open = true;
    let deadline = tokio::time::Instant::now() + JADX_FULL_EXPORT_TIMEOUT;
    let mut wait_fut = Box::pin(child.wait());

    let mut consume_line = |line: String| {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        if recent_lines.len() >= MAX_EXPORT_DIAG_LINES {
            recent_lines.pop_front();
        }
        recent_lines.push_back(trimmed.to_string());

        let parsed = parse_jadx_export_line(trimmed);
        let mut pct_changed = false;
        if let Some(p) = parsed.percent
            && last_percent != Some(p)
        {
            last_percent = Some(p);
            pct_changed = true;
        }
        if let Some(cnt) = parsed.error_count {
            parsed_error_count = Some(cnt);
        }
        let mut stage_changed = false;
        if let Some(st) = parsed.stage
            && st != last_stage
        {
            last_stage = st;
            stage_changed = true;
        }

        if pct_changed || (stage_changed && last_emit.elapsed() >= EXPORT_PROGRESS_EMIT_INTERVAL) {
            last_emit = std::time::Instant::now();
            on_progress(last_percent, last_stage.clone(), parsed_error_count);
        }
    };

    let exit_status = loop {
        tokio::select! {
            biased;
            res = cancel_rx.changed() => {
                // 收到显式取消信号或发送端被丢弃时均立即终止子进程，避免孤儿 JVM 泄漏
                let should_cancel = match res {
                    Ok(()) => *cancel_rx.borrow(),
                    Err(_) => true,
                };
                if should_cancel {
                    drop(wait_fut);
                    #[cfg(target_os = "windows")]
                    terminate_windows_process_tree(child_pid).await;
                    let _ = tokio::time::timeout(Duration::from_secs(2), child.kill()).await;
                    return JadxExportRunOutcome::Cancelled;
                }
            }
            _ = tokio::time::sleep_until(deadline) => {
                drop(wait_fut);
                #[cfg(target_os = "windows")]
                terminate_windows_process_tree(child_pid).await;
                let _ = tokio::time::timeout(Duration::from_secs(2), child.kill()).await;
                return JadxExportRunOutcome::TimedOut;
            }
            maybe_line = line_rx.recv(), if pipes_open => {
                match maybe_line {
                    Some(line) => consume_line(line),
                    None => pipes_open = false,
                }
            }
            res = &mut wait_fut => {
                match res {
                    Ok(st) => break st,
                    Err(e) => {
                        return JadxExportRunOutcome::SpawnOrWaitError(format!(
                            "Failed waiting for jadx: {e}"
                        ));
                    }
                }
            }
        }
    };

    // 进程退出后先带超时排空通道（避免管道泵任务阻塞），再等待任务结束，确保末尾错误计数不丢失
    if pipes_open {
        let drain_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while let Ok(Some(line)) = tokio::time::timeout_at(drain_deadline, line_rx.recv()).await {
            consume_line(line);
        }
    }
    if let Some(h) = out_h {
        let _ = tokio::time::timeout(Duration::from_secs(1), h).await;
    }
    if let Some(h) = err_h {
        let _ = tokio::time::timeout(Duration::from_secs(1), h).await;
    }

    JadxExportRunOutcome::Finished {
        status: exit_status,
        error_count: parsed_error_count,
        recent_lines,
    }
}

/// 执行整包 `jadx`，当首次带 `--mappings-path` 失败且输出目录仍为空且报错提示参数不受支持时，自动去映射重试一次。
#[allow(clippy::too_many_arguments)]
async fn run_jadx_full_with_mapping_fallback<F, G>(
    output_dir: &Path,
    output_dir_str: &str,
    jadx_bin: &Path,
    apk_path: &Path,
    options: &ApkFullExportOptions,
    mapping_path: Option<&Path>,
    java_home: Option<&Path>,
    cancel_rx: &mut watch::Receiver<bool>,
    fallback_message: &str,
    mut on_fallback: G,
    mut on_progress: F,
) -> (JadxExportRunOutcome, bool, Option<String>)
where
    F: FnMut(Option<u8>, String, Option<u32>, bool, Option<&str>),
    G: FnMut(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + '_>>,
{
    let mut used_mapping = mapping_path.is_some();
    let mut outcome = run_single_jadx_full_job(
        output_dir_str,
        jadx_bin,
        apk_path,
        options,
        mapping_path,
        java_home,
        cancel_rx,
        |pct, stage, err_cnt| on_progress(pct, stage, err_cnt, used_mapping, None),
    )
    .await;

    let mut fallback_note: Option<String> = None;
    if used_mapping
        && let JadxExportRunOutcome::Finished {
            ref status,
            ref recent_lines,
            ..
        } = outcome
        && !status.success()
    {
        let diag_all = recent_lines.iter().cloned().collect::<Vec<_>>().join(" ");
        let dir_empty = tokio::task::spawn_blocking({
            let d = output_dir.to_path_buf();
            move || !dir_has_any_entry(&d)
        })
        .await
        .unwrap_or(false);
        if dir_empty && is_mappings_flag_unsupported(&diag_all) {
            used_mapping = false;
            fallback_note = Some(fallback_message.to_string());
            on_fallback(fallback_message).await;
            outcome = run_single_jadx_full_job(
                output_dir_str,
                jadx_bin,
                apk_path,
                options,
                None,
                java_home,
                cancel_rx,
                |pct, stage, err_cnt| {
                    on_progress(pct, stage, err_cnt, false, fallback_note.as_deref());
                },
            )
            .await;
        }
    }

    (outcome, used_mapping, fallback_note)
}

/// 统一判定 `jadx` 整包执行退出后的成功/局部错误/失败结论，供导出与工作区缓存共用。
async fn classify_jadx_finished_outcome(
    output_dir: &Path,
    status: std::process::ExitStatus,
    error_count: Option<u32>,
    recent_lines: &VecDeque<String>,
) -> Result<Option<u32>, String> {
    let has_artifacts = tokio::task::spawn_blocking({
        let d = output_dir.to_path_buf();
        move || has_export_output_artifacts(&d)
    })
    .await
    .unwrap_or(false);
    let mentions_finished_with_errors = recent_lines
        .iter()
        .any(|l| l.to_ascii_lowercase().contains("finished with errors"));
    if status.success()
        || (has_artifacts && (error_count.is_some() || mentions_finished_with_errors))
    {
        let final_err_count = if status.success() {
            error_count.filter(|&c| c > 0)
        } else {
            error_count.or(Some(1))
        };
        Ok(final_err_count)
    } else {
        let diag_tail = format_export_diag_tail(recent_lines);
        Err(if diag_tail.is_empty() {
            format!("jadx exited with {status} and produced no output")
        } else {
            format!("jadx exited with {status}: {diag_tail}")
        })
    }
}

/// 最大缓存目录递归深度（防恶意深层目录栈溢出）。
const MAX_CACHE_COPY_DEPTH: usize = 32;
/// 单次缓存直拷允许的最大文件数上限。
const MAX_CACHE_COPY_FILES: usize = 500_000;

/// 统计目录内普通文件总数（有界安全遍历并响应取消信号，用于缓存直拷进度计算）。
fn collect_dir_files_recursive(
    root: &Path,
    cur: &Path,
    depth: usize,
    cancel_rx: &watch::Receiver<bool>,
    out: &mut Vec<PathBuf>,
) -> Result<bool, String> {
    if *cancel_rx.borrow() {
        return Ok(true);
    }
    if depth > MAX_CACHE_COPY_DEPTH {
        return Err("Workspace cache directory depth exceeds limit".to_string());
    }
    let entries = std::fs::read_dir(cur).map_err(|e| format!("Failed to read cache dir: {e}"))?;
    for entry in entries {
        if *cancel_rx.borrow() {
            return Ok(true);
        }
        let entry = entry.map_err(|e| format!("Failed to read cache entry: {e}"))?;
        let path = entry.path();
        let ft = entry
            .file_type()
            .map_err(|e| format!("Failed to stat cache entry: {e}"))?;
        if ft.is_dir() {
            if collect_dir_files_recursive(root, &path, depth + 1, cancel_rx, out)? {
                return Ok(true);
            }
        } else if ft.is_file() {
            if out.len() >= MAX_CACHE_COPY_FILES {
                return Err("Workspace cache exceeds maximum file count limit".to_string());
            }
            if let Ok(rel) = path.strip_prefix(root) {
                out.push(rel.to_path_buf());
            }
        }
    }
    Ok(false)
}

/// 启动后台整包反编译导出（或当已就绪工作区缓存参数一致时直接流式拷贝缓存目录）。
#[tauri::command]
pub async fn apk_start_full_export(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    session_id: String,
    output_dir: String,
    options: ApkFullExportOptions,
) -> Result<String, String> {
    if !matches!(options.mode.as_str(), "full" | "sources_only" | "gradle") {
        return Err(format!("Unsupported export mode: {}", options.mode));
    }

    // 先完成只读参数校验与前置依赖解析，避免失败时在磁盘残留空目录
    let validated_dir =
        tokio::task::spawn_blocking(move || validate_export_output_dir(&output_dir))
            .await
            .map_err(|e| format!("Validate export directory failed: {e}"))??;

    let session = get_session_entry(&apk_state, &session_id).await?;
    let (_, mapping_path, mapping_rev) =
        read_mapping_snapshot(&state.log_streams, options.use_mapping).await;
    let effective_use_mapping = mapping_path.is_some();

    // 检查是否可直接复用已就绪的工作区整包反编译缓存（免重跑 jadx，兼容回退缓存）
    let reusable_ws = if options.mode == "full" && !options.deobf {
        let guard = apk_state.workspace_cache.lock().await;
        guard.as_ref().and_then(|ws| {
            let map_ok = (!effective_use_mapping && !ws.used_mapping)
                || (effective_use_mapping
                    && ((ws.used_mapping && ws.mapping_rev == mapping_rev) || ws.mapping_fallback));
            if ws.session_id == session_id && ws.ready && map_ok {
                Some((Arc::clone(&ws.cache_dir), ws.error_count, ws.note.clone()))
            } else {
                None
            }
        })
    } else {
        None
    };

    let jadx_and_java = if reusable_ws.is_none() {
        let custom = apk_state.custom_jadx_path.read().await.clone();
        let (jadx_bin, _, _) = resolve_jadx_with_gui_async(custom)
            .await
            .ok_or_else(|| "ERR_CODE:JADX_NOT_FOUND".to_string())?;
        let java_home = resolve_java_home_cached(&apk_state).await;
        Some((jadx_bin, java_home))
    } else {
        None
    };

    // 在 workspace_op_lock 下复查会话存活、唯一性检查、同步 spawn 并写入句柄（无任何异步 I/O 跨锁）
    let _op_guard = apk_state.workspace_op_lock.lock().await;
    if !apk_state.sessions.lock().await.contains_key(&session_id) {
        return Err("APK session was closed".to_string());
    }

    let mut slot = apk_state.active_full_export.lock().await;
    if let Some(existing) = slot.as_ref() {
        if !existing.handle.inner().is_finished() {
            return Err("ERR_CODE:APK_EXPORT_ALREADY_RUNNING".to_string());
        }
        slot.take();
    }

    let job_id = format!("apk-export-{}", next_temp_seq());
    let output_dir_str = validated_dir.to_string_lossy().to_string();
    let initial_stage = if reusable_ws.is_some() {
        "Copying from workspace cache…".to_string()
    } else {
        "Starting jadx…".to_string()
    };
    let initial_event = ApkExportProgressEvent {
        job_id: job_id.clone(),
        session_id: session_id.clone(),
        status: "running".to_string(),
        percent: Some(0),
        stage: initial_stage,
        output_dir: output_dir_str.clone(),
        elapsed_ms: 0,
        error_count: None,
        note: None,
        error: None,
    };
    let last_event = Arc::new(std::sync::Mutex::new(initial_event.clone()));
    let (cancel_tx, mut cancel_rx) = watch::channel(false);

    emit_export_progress(&app, &last_event, initial_event);

    let apk_state_arc = Arc::clone(&apk_state);
    apk_state_arc
        .active_job_count
        .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    let active_guard_state = Arc::clone(&apk_state_arc);
    let app_c = app.clone();
    let last_event_c = Arc::clone(&last_event);
    let job_id_c = job_id.clone();
    let session_id_c = session_id.clone();
    let output_dir_c = validated_dir.clone();
    let output_dir_str_c = output_dir_str.clone();
    let session_keep = Arc::clone(&session);

    let handle = tauri::async_runtime::spawn(async move {
        struct ActiveJobGuard(Arc<ApkInspectorState>);
        impl Drop for ActiveJobGuard {
            fn drop(&mut self) {
                self.0
                    .active_job_count
                    .fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
            }
        }
        let _active_guard = ActiveJobGuard(active_guard_state);
        let start = std::time::Instant::now();
        let final_event = if let Err(dir_err) = tokio::fs::create_dir_all(&output_dir_c).await {
            ApkExportProgressEvent {
                job_id: job_id_c.clone(),
                session_id: session_id_c.clone(),
                status: "error".to_string(),
                percent: None,
                stage: "Failed".to_string(),
                output_dir: output_dir_str_c,
                elapsed_ms: start.elapsed().as_millis() as u64,
                error_count: None,
                note: None,
                error: Some(format!("Failed to create export directory: {dir_err}")),
            }
        } else if let Some((ws_dir, cached_err_count, cached_note)) = reusable_ws {
            // 缓存直拷快路径：直接 move ws_dir 进 spawn_blocking 避免额外持有引用
            let copy_res = tokio::task::spawn_blocking({
                let out_c = output_dir_c.clone();
                let app_copy = app_c.clone();
                let last_ev_copy = Arc::clone(&last_event_c);
                let jid = job_id_c.clone();
                let sid = session_id_c.clone();
                let out_str = output_dir_str_c.clone();
                let cancel_poll = cancel_rx.clone();
                move || -> Result<bool, String> {
                    let root = ws_dir.path();
                    let mut files = Vec::new();
                    if collect_dir_files_recursive(root, root, 0, &cancel_poll, &mut files)? {
                        return Ok(true);
                    }
                    let total = files.len().max(1);
                    let mut last_pct: u8 = 0;
                    let mut last_emit = std::time::Instant::now();
                    for (idx, rel) in files.iter().enumerate() {
                        if *cancel_poll.borrow() {
                            return Ok(true);
                        }
                        let src_f = root.join(rel);
                        let dst_f = out_c.join(rel);
                        if let Some(parent) = dst_f.parent() {
                            std::fs::create_dir_all(parent)
                                .map_err(|e| format!("Failed to create dir: {e}"))?;
                        }
                        std::fs::copy(&src_f, &dst_f)
                            .map_err(|e| format!("Failed to copy file: {e}"))?;
                        let pct = (((idx + 1) * 100) / total).min(100) as u8;
                        if pct != last_pct
                            && (pct == 100 || last_emit.elapsed() >= EXPORT_PROGRESS_EMIT_INTERVAL)
                        {
                            last_pct = pct;
                            last_emit = std::time::Instant::now();
                            emit_export_progress(
                                &app_copy,
                                &last_ev_copy,
                                ApkExportProgressEvent {
                                    job_id: jid.clone(),
                                    session_id: sid.clone(),
                                    status: "running".to_string(),
                                    percent: Some(pct),
                                    stage: format!("Copying {} / {} files…", idx + 1, files.len()),
                                    output_dir: out_str.clone(),
                                    elapsed_ms: start.elapsed().as_millis() as u64,
                                    error_count: cached_err_count,
                                    note: None,
                                    error: None,
                                },
                            );
                        }
                    }
                    Ok(false)
                }
            })
            .await;

            let elapsed_ms = start.elapsed().as_millis() as u64;
            match copy_res {
                Ok(Ok(true)) => ApkExportProgressEvent {
                    job_id: job_id_c.clone(),
                    session_id: session_id_c.clone(),
                    status: "cancelled".to_string(),
                    percent: None,
                    stage: "Cancelled".to_string(),
                    output_dir: output_dir_str_c,
                    elapsed_ms,
                    error_count: None,
                    note: None,
                    error: None,
                },
                Ok(Ok(false)) => {
                    let note = Some(match cached_note {
                        Some(n) => format!("Copied from workspace cache. {n}"),
                        None => "Copied directly from workspace decompile cache.".to_string(),
                    });
                    ApkExportProgressEvent {
                        job_id: job_id_c.clone(),
                        session_id: session_id_c.clone(),
                        status: "done".to_string(),
                        percent: Some(100),
                        stage: "Done".to_string(),
                        output_dir: output_dir_str_c,
                        elapsed_ms,
                        error_count: cached_err_count,
                        note,
                        error: None,
                    }
                }
                Ok(Err(e)) => ApkExportProgressEvent {
                    job_id: job_id_c.clone(),
                    session_id: session_id_c.clone(),
                    status: "error".to_string(),
                    percent: None,
                    stage: "Failed".to_string(),
                    output_dir: output_dir_str_c,
                    elapsed_ms,
                    error_count: None,
                    note: None,
                    error: Some(e),
                },
                Err(e) => ApkExportProgressEvent {
                    job_id: job_id_c.clone(),
                    session_id: session_id_c.clone(),
                    status: "error".to_string(),
                    percent: None,
                    stage: "Failed".to_string(),
                    output_dir: output_dir_str_c,
                    elapsed_ms,
                    error_count: None,
                    note: None,
                    error: Some(format!("Copy task failed: {e}")),
                },
            }
        } else {
            let (jadx_bin, java_home) = jadx_and_java.expect("checked when reusable_ws is None");
            let apk_path_c = session_keep.apk_path.clone();

            let (outcome, _used_mapping, fallback_note) = run_jadx_full_with_mapping_fallback(
                &output_dir_c,
                &output_dir_str_c,
                &jadx_bin,
                &apk_path_c,
                &options,
                mapping_path.as_deref(),
                java_home.as_deref(),
                &mut cancel_rx,
                "Current jadx version does not support --mappings-path; exported without mapping.",
                |note| {
                    let app_f = app_c.clone();
                    let last_f = Arc::clone(&last_event_c);
                    let jid = job_id_c.clone();
                    let sid = session_id_c.clone();
                    let out_s = output_dir_str_c.clone();
                    let note_s = note.to_string();
                    Box::pin(async move {
                        emit_export_progress(
                            &app_f,
                            &last_f,
                            ApkExportProgressEvent {
                                job_id: jid,
                                session_id: sid,
                                status: "running".to_string(),
                                percent: Some(0),
                                stage: "Retrying without --mappings-path…".to_string(),
                                output_dir: out_s,
                                elapsed_ms: start.elapsed().as_millis() as u64,
                                error_count: None,
                                note: Some(note_s),
                                error: None,
                            },
                        );
                    })
                },
                |pct, stage, err_cnt, _um, note| {
                    emit_export_progress(
                        &app_c,
                        &last_event_c,
                        ApkExportProgressEvent {
                            job_id: job_id_c.clone(),
                            session_id: session_id_c.clone(),
                            status: "running".to_string(),
                            percent: pct,
                            stage,
                            output_dir: output_dir_str_c.clone(),
                            elapsed_ms: start.elapsed().as_millis() as u64,
                            error_count: err_cnt,
                            note: note.map(str::to_string),
                            error: None,
                        },
                    );
                },
            )
            .await;

            let elapsed_ms = start.elapsed().as_millis() as u64;
            match outcome {
                JadxExportRunOutcome::Cancelled => ApkExportProgressEvent {
                    job_id: job_id_c.clone(),
                    session_id: session_id_c.clone(),
                    status: "cancelled".to_string(),
                    percent: None,
                    stage: "Cancelled".to_string(),
                    output_dir: output_dir_str_c,
                    elapsed_ms,
                    error_count: None,
                    note: fallback_note,
                    error: None,
                },
                JadxExportRunOutcome::TimedOut => ApkExportProgressEvent {
                    job_id: job_id_c.clone(),
                    session_id: session_id_c.clone(),
                    status: "error".to_string(),
                    percent: None,
                    stage: "Timed out".to_string(),
                    output_dir: output_dir_str_c,
                    elapsed_ms,
                    error_count: None,
                    note: fallback_note,
                    error: Some("jadx full export timed out after 30 minutes".to_string()),
                },
                JadxExportRunOutcome::SpawnOrWaitError(err) => ApkExportProgressEvent {
                    job_id: job_id_c.clone(),
                    session_id: session_id_c.clone(),
                    status: "error".to_string(),
                    percent: None,
                    stage: "Failed".to_string(),
                    output_dir: output_dir_str_c,
                    elapsed_ms,
                    error_count: None,
                    note: fallback_note,
                    error: Some(err),
                },
                JadxExportRunOutcome::Finished {
                    status,
                    error_count,
                    recent_lines,
                } => match classify_jadx_finished_outcome(
                    &output_dir_c,
                    status,
                    error_count,
                    &recent_lines,
                )
                .await
                {
                    Ok(final_err_count) => ApkExportProgressEvent {
                        job_id: job_id_c.clone(),
                        session_id: session_id_c.clone(),
                        status: "done".to_string(),
                        percent: Some(100),
                        stage: "Done".to_string(),
                        output_dir: output_dir_str_c,
                        elapsed_ms,
                        error_count: final_err_count,
                        note: fallback_note,
                        error: None,
                    },
                    Err(err_msg) => ApkExportProgressEvent {
                        job_id: job_id_c.clone(),
                        session_id: session_id_c.clone(),
                        status: "error".to_string(),
                        percent: None,
                        stage: "Failed".to_string(),
                        output_dir: output_dir_str_c,
                        elapsed_ms,
                        error_count,
                        note: fallback_note,
                        error: Some(err_msg),
                    },
                },
            }
        };

        emit_export_progress(&app_c, &last_event_c, final_event);
        // 在阻塞线程池中释放 session_keep，避免最后引用释放时在 Tokio worker 同步删目录
        let _ = tokio::task::spawn_blocking(move || drop(session_keep)).await;

        // 仅在槽位仍指向当前任务时清理，防止误清后续新启动的任务
        let mut s = apk_state_arc.active_full_export.lock().await;
        if s.as_ref().is_some_and(|j| j.job_id == job_id_c) {
            s.take();
        }
    });

    *slot = Some(FullExportJobHandle {
        job_id: job_id.clone(),
        session_id,
        cancel_tx,
        last_event,
        handle,
    });

    Ok(job_id)
}

/// 取消当前正在进行的整包 `jadx` 反编译导出任务。
#[tauri::command]
pub async fn apk_cancel_full_export(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
) -> Result<(), String> {
    if let Some(job) = apk_state.active_full_export.lock().await.as_ref() {
        let _ = job.cancel_tx.send(true);
    }
    Ok(())
}

/// 查询当前活跃整包导出任务的最新进度快照（供窗口重渲染或恢复状态使用）。
#[tauri::command]
pub async fn apk_get_full_export_status(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
) -> Result<Option<ApkExportProgressEvent>, String> {
    let slot = apk_state.active_full_export.lock().await;
    let Some(job) = slot.as_ref() else {
        return Ok(None);
    };
    if job.handle.inner().is_finished() {
        return Ok(None);
    }
    Ok(job.last_event.lock().ok().map(|g| g.clone()))
}

/// 启动当前会话的后台整包反编译工作区缓存（默认完整「源码 + 资源」模式，磁盘仅保留 1 份）。
#[tauri::command]
pub async fn apk_start_workspace_decompile(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    session_id: String,
    use_mapping: bool,
    force_rebuild: Option<bool>,
) -> Result<String, String> {
    // 串行化工作区任务启停，防止并发双启动 JVM 与嵌套锁
    let _op_guard = apk_state.workspace_op_lock.lock().await;

    let session = get_session_entry(&apk_state, &session_id).await?;
    let (_, mapping_path, mapping_rev) =
        read_mapping_snapshot(&state.log_streams, use_mapping).await;
    let effective_use_mapping = mapping_path.is_some();

    // 若非强制重建且同会话同 Mapping（含回退）缓存已就绪或正在运行，直接复用
    if !force_rebuild.unwrap_or(false) {
        let reuse_id = {
            let ws_guard = apk_state.workspace_cache.lock().await;
            ws_guard.as_ref().and_then(|ws| {
                let map_ok = (!effective_use_mapping && !ws.used_mapping)
                    || (effective_use_mapping
                        && ((ws.used_mapping && ws.mapping_rev == mapping_rev)
                            || ws.mapping_fallback));
                if ws.session_id == session_id && map_ok {
                    Some((
                        ws.job_id.clone(),
                        ws.ready,
                        ws.used_mapping,
                        ws.mapping_rev,
                        ws.error_count,
                        ws.note.clone(),
                    ))
                } else {
                    None
                }
            })
        };
        if let Some((existing_job_id, is_ready, ws_um, ws_rev, err_cnt, note)) = reuse_id {
            if is_ready {
                let _ = app.emit(
                    "apk-workspace-decompile-progress",
                    ApkWorkspaceDecompileStatus {
                        job_id: existing_job_id.clone(),
                        session_id,
                        status: "ready".to_string(),
                        percent: Some(100),
                        stage: "Ready".to_string(),
                        elapsed_ms: 0,
                        used_mapping: ws_um,
                        mapping_rev: ws_rev,
                        error_count: err_cnt,
                        note,
                        error: None,
                    },
                );
                return Ok(existing_job_id);
            }
            let still_running = apk_state
                .active_workspace_job
                .lock()
                .await
                .as_ref()
                .is_some_and(|j| j.job_id == existing_job_id && !j.handle.inner().is_finished());
            if still_running {
                return Ok(existing_job_id);
            }
        }
    }

    let custom = apk_state.custom_jadx_path.read().await.clone();
    let (jadx_bin, _, _) = resolve_jadx_with_gui_async(custom)
        .await
        .ok_or_else(|| "ERR_CODE:JADX_NOT_FOUND".to_string())?;
    let java_home = resolve_java_home_cached(&apk_state).await;

    // 异步探测完成后复查会话是否仍存活，避免关闭会话期间仍启动工作区 jadx 任务
    if !apk_state.sessions.lock().await.contains_key(&session_id) {
        return Err("APK session was closed".to_string());
    }

    // 取消上一个工作区任务并释放旧缓存目录（保证磁盘最多只保留 1 份工作区缓存，绝不嵌套锁）
    let prev_job = apk_state.active_workspace_job.lock().await.take();
    if let Some(job) = prev_job {
        let _ = job.cancel_tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(2), job.handle).await;
    }
    let prev_cache = apk_state.workspace_cache.lock().await.take();
    if let Some(old_c) = prev_cache {
        let _ = tokio::task::spawn_blocking(move || drop(old_c)).await;
    }

    let ws_dir_path = apk_inspector_temp_root().join(format!(
        "ws_{}_{}_{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis(),
        next_temp_seq()
    ));
    let ws_dir_c = ws_dir_path.clone();
    tokio::task::spawn_blocking(move || create_private_dir_sync(&ws_dir_c))
        .await
        .map_err(|e| format!("Workspace temp dir task failed: {e}"))??;
    let ws_guard = Arc::new(TempDirGuard(ws_dir_path.clone()));

    let job_id = format!("apk-ws-{}", next_temp_seq());
    let initial_event = ApkWorkspaceDecompileStatus {
        job_id: job_id.clone(),
        session_id: session_id.clone(),
        status: "running".to_string(),
        percent: Some(0),
        stage: "Starting jadx…".to_string(),
        elapsed_ms: 0,
        used_mapping: effective_use_mapping,
        mapping_rev,
        error_count: None,
        note: None,
        error: None,
    };
    let last_event = Arc::new(std::sync::Mutex::new(initial_event.clone()));
    let (cancel_tx, mut cancel_rx) = watch::channel(false);

    // 独立获取 workspace_cache 锁登记（不与 active_workspace_job 嵌套）
    let replaced_cache = {
        let mut cache_slot = apk_state.workspace_cache.lock().await;
        cache_slot.replace(WorkspaceDecompileCache {
            job_id: job_id.clone(),
            session_id: session_id.clone(),
            cache_dir: Arc::clone(&ws_guard),
            used_mapping: effective_use_mapping,
            mapping_rev,
            mapping_fallback: false,
            ready: false,
            error_count: None,
            note: None,
        })
    };
    if let Some(old) = replaced_cache {
        let _ = tokio::task::spawn_blocking(move || drop(old)).await;
    }

    emit_workspace_progress(&app, &last_event, initial_event);

    let apk_state_arc = Arc::clone(&apk_state);
    let app_c = app.clone();
    let last_event_c = Arc::clone(&last_event);
    let job_id_c = job_id.clone();
    let session_id_c = session_id.clone();
    let ws_dir_str = ws_dir_path.to_string_lossy().to_string();
    let options = ApkFullExportOptions {
        mode: "full".to_string(),
        use_mapping: effective_use_mapping,
        deobf: false,
    };
    let session_keep = Arc::clone(&session);
    // 持 active_workspace_job 锁完成同步 spawn 与句柄写入（无异步 I/O 跨锁），避免瞬时结束时写入过期句柄
    let mut job_slot = apk_state.active_workspace_job.lock().await;
    apk_state_arc
        .active_job_count
        .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    let ws_guard_state = Arc::clone(&apk_state_arc);

    let handle = tauri::async_runtime::spawn(async move {
        struct ActiveJobGuard(Arc<ApkInspectorState>);
        impl Drop for ActiveJobGuard {
            fn drop(&mut self) {
                self.0
                    .active_job_count
                    .fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
            }
        }
        let _active_guard = ActiveJobGuard(ws_guard_state);
        let start = std::time::Instant::now();
        let apk_path_c = session_keep.apk_path.clone();

        let (outcome, actual_used_mapping, fallback_note) = run_jadx_full_with_mapping_fallback(
            &ws_dir_path,
            &ws_dir_str,
            &jadx_bin,
            &apk_path_c,
            &options,
            mapping_path.as_deref(),
            java_home.as_deref(),
            &mut cancel_rx,
            "Current jadx version does not support --mappings-path; decompiled without mapping.",
            |note| {
                let st_f = Arc::clone(&apk_state_arc);
                let app_f = app_c.clone();
                let last_f = Arc::clone(&last_event_c);
                let jid = job_id_c.clone();
                let sid = session_id_c.clone();
                let note_s = note.to_string();
                Box::pin(async move {
                    {
                        let mut cs = st_f.workspace_cache.lock().await;
                        if let Some(ws) = cs.as_mut().filter(|w| w.job_id == jid) {
                            ws.used_mapping = false;
                            ws.mapping_rev = 0;
                            ws.mapping_fallback = true;
                            ws.note = Some(note_s.clone());
                        }
                    }
                    emit_workspace_progress(
                        &app_f,
                        &last_f,
                        ApkWorkspaceDecompileStatus {
                            job_id: jid,
                            session_id: sid,
                            status: "running".to_string(),
                            percent: Some(0),
                            stage: "Retrying without --mappings-path…".to_string(),
                            elapsed_ms: start.elapsed().as_millis() as u64,
                            used_mapping: false,
                            mapping_rev: 0,
                            error_count: None,
                            note: Some(note_s),
                            error: None,
                        },
                    );
                })
            },
            |pct, stage, err_cnt, um, note| {
                emit_workspace_progress(
                    &app_c,
                    &last_event_c,
                    ApkWorkspaceDecompileStatus {
                        job_id: job_id_c.clone(),
                        session_id: session_id_c.clone(),
                        status: "running".to_string(),
                        percent: pct,
                        stage,
                        elapsed_ms: start.elapsed().as_millis() as u64,
                        used_mapping: um,
                        mapping_rev: if um { mapping_rev } else { 0 },
                        error_count: err_cnt,
                        note: note.map(str::to_string),
                        error: None,
                    },
                );
            },
        )
        .await;

        let elapsed_ms = start.elapsed().as_millis() as u64;
        let final_event = match outcome {
            JadxExportRunOutcome::Cancelled => ApkWorkspaceDecompileStatus {
                job_id: job_id_c.clone(),
                session_id: session_id_c.clone(),
                status: "cancelled".to_string(),
                percent: None,
                stage: "Cancelled".to_string(),
                elapsed_ms,
                used_mapping: actual_used_mapping,
                mapping_rev: if actual_used_mapping { mapping_rev } else { 0 },
                error_count: None,
                note: fallback_note.clone(),
                error: None,
            },
            JadxExportRunOutcome::TimedOut => ApkWorkspaceDecompileStatus {
                job_id: job_id_c.clone(),
                session_id: session_id_c.clone(),
                status: "error".to_string(),
                percent: None,
                stage: "Timed out".to_string(),
                elapsed_ms,
                used_mapping: actual_used_mapping,
                mapping_rev: if actual_used_mapping { mapping_rev } else { 0 },
                error_count: None,
                note: fallback_note.clone(),
                error: Some("jadx workspace decompile timed out after 30 minutes".to_string()),
            },
            JadxExportRunOutcome::SpawnOrWaitError(err) => ApkWorkspaceDecompileStatus {
                job_id: job_id_c.clone(),
                session_id: session_id_c.clone(),
                status: "error".to_string(),
                percent: None,
                stage: "Failed".to_string(),
                elapsed_ms,
                used_mapping: actual_used_mapping,
                mapping_rev: if actual_used_mapping { mapping_rev } else { 0 },
                error_count: None,
                note: fallback_note.clone(),
                error: Some(err),
            },
            JadxExportRunOutcome::Finished {
                status,
                error_count,
                recent_lines,
            } => match classify_jadx_finished_outcome(
                &ws_dir_path,
                status,
                error_count,
                &recent_lines,
            )
            .await
            {
                Ok(final_err_count) => ApkWorkspaceDecompileStatus {
                    job_id: job_id_c.clone(),
                    session_id: session_id_c.clone(),
                    status: "ready".to_string(),
                    percent: Some(100),
                    stage: "Ready".to_string(),
                    elapsed_ms,
                    used_mapping: actual_used_mapping,
                    mapping_rev: if actual_used_mapping { mapping_rev } else { 0 },
                    error_count: final_err_count,
                    note: fallback_note.clone(),
                    error: None,
                },
                Err(err_msg) => ApkWorkspaceDecompileStatus {
                    job_id: job_id_c.clone(),
                    session_id: session_id_c.clone(),
                    status: "error".to_string(),
                    percent: None,
                    stage: "Failed".to_string(),
                    elapsed_ms,
                    used_mapping: actual_used_mapping,
                    mapping_rev: if actual_used_mapping { mapping_rev } else { 0 },
                    error_count,
                    note: fallback_note.clone(),
                    error: Some(err_msg),
                },
            },
        };

        // 成功时置 ready=true；取消或失败时移出不完整缓存，并先发事件再统一在 spawn_blocking 中清理磁盘目录
        let drop_cache = {
            let mut cs = apk_state_arc.workspace_cache.lock().await;
            if final_event.status == "ready" {
                if let Some(ws) = cs.as_mut().filter(|w| w.job_id == job_id_c) {
                    ws.ready = true;
                    ws.used_mapping = final_event.used_mapping;
                    ws.mapping_rev = final_event.mapping_rev;
                    ws.error_count = final_event.error_count;
                    ws.note = final_event.note.clone();
                }
                None
            } else if cs.as_ref().is_some_and(|w| w.job_id == job_id_c) {
                cs.take()
            } else {
                None
            }
        };

        emit_workspace_progress(&app_c, &last_event_c, final_event);

        {
            let mut js = apk_state_arc.active_workspace_job.lock().await;
            if js.as_ref().is_some_and(|j| j.job_id == job_id_c) {
                js.take();
            }
        }

        let _ = tokio::task::spawn_blocking(move || {
            drop(drop_cache);
            drop(ws_guard);
            drop(session_keep);
        })
        .await;
    });

    *job_slot = Some(WorkspaceDecompileJobHandle {
        job_id: job_id.clone(),
        session_id,
        cancel_tx,
        last_event,
        handle,
    });
    drop(job_slot);

    Ok(job_id)
}

/// 取消当前正在进行的后台整包反编译工作区任务并清理不完整缓存目录。
#[tauri::command]
pub async fn apk_cancel_workspace_decompile(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
) -> Result<(), String> {
    let _op_guard = apk_state.workspace_op_lock.lock().await;
    let job = apk_state.active_workspace_job.lock().await.take();
    if let Some(j) = job {
        let _ = j.cancel_tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(2), j.handle).await;
    }
    let cache = apk_state.workspace_cache.lock().await.take();
    if let Some(c) = cache {
        let _ = tokio::task::spawn_blocking(move || drop(c)).await;
    }
    Ok(())
}

/// 查询当前后台工作区反编译任务或已就绪缓存的状态快照。
#[tauri::command]
pub async fn apk_get_workspace_decompile_status(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
) -> Result<Option<ApkWorkspaceDecompileStatus>, String> {
    {
        let slot = apk_state.active_workspace_job.lock().await;
        if let Some(job) = slot.as_ref()
            && !job.handle.inner().is_finished()
        {
            return Ok(job.last_event.lock().ok().map(|g| g.clone()));
        }
    }
    let cache_slot = apk_state.workspace_cache.lock().await;
    Ok(cache_slot
        .as_ref()
        .filter(|c| c.ready)
        .map(|c| ApkWorkspaceDecompileStatus {
            job_id: c.job_id.clone(),
            session_id: c.session_id.clone(),
            status: "ready".to_string(),
            percent: Some(100),
            stage: "Ready".to_string(),
            elapsed_ms: 0,
            used_mapping: c.used_mapping,
            mapping_rev: c.mapping_rev,
            error_count: c.error_count,
            note: c.note.clone(),
            error: None,
        }))
}
