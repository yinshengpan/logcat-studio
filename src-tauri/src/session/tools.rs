//! 工具链与辅助能力模块。
//!
//! 包含 R8/ProGuard 混淆映射加载与堆栈反混淆、Gradle 项目包名探测、
//! 窗格与孤立实时流的资源清理，以及堆栈源码跳转外部编辑器的路径检索与启动。

use super::*;

/// 已加载的 R8/ProGuard 映射文件统计信息（序列化为 camelCase 返回前端）。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MappingStats {
    /// 映射中包含的类数量。
    pub classes: usize,
    /// 映射中包含的方法条目数量。
    pub methods: usize,
}

/// 最大允许加载的 R8/ProGuard `mapping.txt` 文件体积（2 GiB，采用流式类偏移索引避免全文驻留内存）。
const MAX_MAPPING_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// 加载（或当 `path` 为空时清空）用于反混淆的 R8/ProGuard `mapping.txt` 文件。
///
/// 采用流式单遍扫描构建顶层类字节偏移索引（常驻内存数十 MB，Retrace 时按需 `seek` 读取），
/// 避免 300 MB+ 大文件触发上限或 OOM；若解析后类映射数量为 0，则返回错误以避免静默覆盖已有映射。
#[tauri::command]
pub async fn load_mapping_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    path: String,
) -> Result<MappingStats, String> {
    use tauri::Emitter;
    let trimmed = crate::adb::strip_windows_verbatim_prefix_str(path.trim()).to_string();
    if trimmed.starts_with('-') {
        return Err("Invalid mapping file path".to_string());
    }
    if trimmed.is_empty() {
        {
            let mut guard = state.log_streams.mapping.write().await;
            *guard = None;
            state
                .log_streams
                .mapping_rev
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        let _ = app.emit(
            "mapping-status-changed",
            crate::models::ApkMappingStatus {
                loaded: false,
                path: None,
                classes: 0,
                methods: 0,
            },
        );
        return Ok(MappingStats {
            classes: 0,
            methods: 0,
        });
    }
    let mapping_path_str = trimmed.clone();
    let mapping = tokio::task::spawn_blocking(move || -> Result<Mapping, String> {
        index_mapping_file(std::path::Path::new(&trimmed), MAX_MAPPING_FILE_BYTES)
    })
    .await
    .map_err(|e| e.to_string())??;
    if mapping.class_count() == 0 {
        return Err("No class mappings found in file".to_string());
    }
    let stats = MappingStats {
        classes: mapping.class_count(),
        methods: mapping.method_count(),
    };
    {
        let mut guard = state.log_streams.mapping.write().await;
        *guard = Some(Arc::new(mapping));
        state
            .log_streams
            .mapping_rev
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
    let _ = app.emit(
        "mapping-status-changed",
        crate::models::ApkMappingStatus {
            loaded: true,
            path: Some(mapping_path_str),
            classes: stats.classes,
            methods: stats.methods,
        },
    );
    Ok(stats)
}

/// 使用当前已加载的映射表对混淆堆栈文本执行反混淆还原。
///
/// 若尚未加载任何映射文件，则返回错误码 `"ERR_CODE:NO_MAPPING"` 供前端提示用户选择映射文件。
#[tauri::command]
pub async fn retrace_text(
    state: tauri::State<'_, AppState>,
    text: String,
) -> Result<String, String> {
    let mapping = state
        .log_streams
        .mapping
        .read()
        .await
        .clone()
        .ok_or_else(|| "ERR_CODE:NO_MAPPING".to_string())?;
    tokio::task::spawn_blocking(move || mapping.retrace_checked(&text))
        .await
        .map_err(|e| e.to_string())?
}

/// 规范化待在系统文件管理器中定位的路径：
/// 去除首尾空白、复用 `strip_windows_verbatim_prefix_str` 剥离非 UNC 形态的 Windows 扩展长度前缀 `\\?\`、
/// 清理非根目录末尾分隔符，并在 Windows 上将 `/` 统一为 `\` 以适配 `SHOpenFolderAndSelectItems`。
fn normalize_reveal_path(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = crate::adb::strip_windows_verbatim_prefix_str(trimmed);
    #[cfg(target_os = "windows")]
    let mut normalized = stripped.replace('/', r"\");
    #[cfg(not(target_os = "windows"))]
    let mut normalized = stripped.to_string();

    // 去除非根目录末尾多余的路径分隔符（保留 Unix `/`、Windows 盘符根如 `C:\` 与 UNC 根）
    while normalized.len() > 1 && (normalized.ends_with('/') || normalized.ends_with('\\')) {
        let bytes = normalized.as_bytes();
        // 保留 Windows 盘符根目录（如 `C:\` 或 `C:/`）
        if bytes.len() == 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            break;
        }
        // 保留 `\\?\UNC\server\share` 这类 UNC 前缀本身（至少包含服务器与共享名时不截断前缀）
        if normalized
            .get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case(r"\\?\UNC\"))
            && normalized.len() <= 8
        {
            break;
        }
        normalized.pop();
    }
    normalized
}

/// 在系统文件管理器（Finder / Explorer / Linux 文件管理器）中定位并高亮显示文件或目录。
///
/// 使用 `spawn_blocking` 避免同步外壳调用阻塞主 UI 线程；
/// Linux 便携模式下改为调用还原宿主 `XDG_*` 环境的 `xdg-open`，防止污染用户文件管理器配置。
#[tauri::command]
pub async fn reveal_in_file_manager(app: AppHandle, path: String) -> Result<(), String> {
    let normalized = normalize_reveal_path(&path);
    if normalized.is_empty() || normalized.starts_with('-') {
        return Err("Invalid reveal path".to_string());
    }
    #[cfg(target_os = "linux")]
    if crate::is_linux_portable_xdg_active() {
        let normalized_for_fs = normalized.clone();
        let dir_to_open = tokio::task::spawn_blocking(move || -> Result<PathBuf, String> {
            let raw = std::path::PathBuf::from(&normalized_for_fs);
            let target = std::fs::canonicalize(&raw).unwrap_or(raw);
            if !target.exists() {
                return Err("Target path does not exist".to_string());
            }
            let dir = if target.is_dir() {
                target
            } else {
                target
                    .parent()
                    .map(std::path::Path::to_path_buf)
                    .unwrap_or(target)
            };
            if dir.as_os_str().is_empty() || !dir.is_dir() {
                return Err("Invalid reveal directory".to_string());
            }
            Ok(dir)
        })
        .await
        .map_err(|e| format!("Reveal path resolution failed: {e}"))??;
        if dir_to_open.to_string_lossy().starts_with('-') {
            return Err("Invalid reveal directory".to_string());
        }
        return crate::spawn_linux_xdg_open(dir_to_open.as_os_str());
    }
    tokio::task::spawn_blocking(move || {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .reveal_item_in_dir(&normalized)
            .map_err(|e| format!("Failed to reveal path: {e}"))
    })
    .await
    .map_err(|e| format!("Reveal task failed: {e}"))?
}

/// 扫描工程目录中的 Gradle 构建脚本以提取 `applicationId` 列表（用于自动填充 `mine` 过滤别名）。
#[tauri::command]
pub async fn detect_project_packages(project_root: String) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || crate::project::detect_application_ids(&project_root))
        .await
        .map_err(|e| e.to_string())
}

/// 新建实时流的孤立回收宽限期（防止 `start_device_stream` 刚建流尚未绑定窗格时被并发清理误杀）。
const ORPHAN_STREAM_GRACE: Duration = Duration::from_secs(8);

/// 停止并移除不再被任何活跃窗格引用的实时日志流（`offline://` 离线流与宽限期内的刚启动流予以保留）。
pub(super) async fn prune_orphan_live_streams(state: &AppState) {
    prune_orphan_live_streams_with_grace(state, ORPHAN_STREAM_GRACE).await;
}

/// 收集当前所有窗格缓存引用的非空 `stream_key` 集合（先快照句柄再逐个短锁读取，避免锁嵌套）。
async fn collect_referenced_stream_keys(state: &AppState) -> HashSet<String> {
    let caches = state.snapshot_all_pane_caches().await;
    let mut keys = HashSet::with_capacity(caches.len());
    for (_, cache_arc) in caches {
        let key = cache_arc.lock().await.stream_key.clone();
        if !key.is_empty() {
            keys.insert(key);
        }
    }
    keys
}

/// 按指定宽限期 `grace` 回收未被任何活跃窗格引用的孤立实时流。
///
/// # 锁顺序
/// 先瞬时快照全部窗格缓存句柄收集活跃 `stream_key` 并释放；再短锁 `streams` 筛选候选后立即释放；
/// 无 `streams` 锁状态下限时等待单个 [`StreamStore`] 锁判断宽限期（避免 `try_lock()` 冲突漏回收）；
/// 最后重新校验最新活跃 `stream_key` 并二次锁 `streams` 移除后，在无锁态停止流任务。
pub(super) async fn prune_orphan_live_streams_with_grace(state: &AppState, grace: Duration) {
    let referenced_keys = collect_referenced_stream_keys(state).await;

    let candidates: Vec<(String, Arc<Mutex<StreamStore>>)> = {
        let streams = state.log_streams.streams.lock().await;
        streams
            .iter()
            .filter(|(k, _)| !k.starts_with("offline://") && !referenced_keys.contains(*k))
            .map(|(k, s)| (k.clone(), Arc::clone(s)))
            .collect()
    };

    if candidates.is_empty() {
        return;
    }

    let now = std::time::Instant::now();
    let mut expired_entries: Vec<(String, Arc<Mutex<StreamStore>>)> = Vec::new();
    for (k, store_arc) in candidates {
        let expired = if grace.is_zero() {
            true
        } else {
            tokio::time::timeout(Duration::from_millis(50), store_arc.lock())
                .await
                .ok()
                .is_some_and(|g| now.duration_since(g.created_at) >= grace)
        };
        if expired {
            expired_entries.push((k, store_arc));
        }
    }

    if expired_entries.is_empty() {
        return;
    }

    // 二次确认：读取绑定代次 → 收集最新窗格引用 → 锁定 `streams` 校验代次未变、无在途绑定且仍为同一 Arc 实例（防 ABA 与 TOCTOU）
    let mut to_stop = Vec::new();
    for _attempt in 0..2 {
        let epoch_before = state
            .log_streams
            .stream_bind_epoch
            .load(std::sync::atomic::Ordering::Acquire);
        let latest_referenced = collect_referenced_stream_keys(state).await;
        let mut streams = state.log_streams.streams.lock().await;
        let epoch_after = state
            .log_streams
            .stream_bind_epoch
            .load(std::sync::atomic::Ordering::Acquire);
        if epoch_after != epoch_before {
            drop(streams);
            continue;
        }
        let in_flight = state
            .log_streams
            .in_flight_stream_bindings
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for (k, cand) in expired_entries {
            if !latest_referenced.contains(&k)
                && !in_flight.contains_key(&k)
                && streams.get(&k).is_some_and(|cur| Arc::ptr_eq(cur, &cand))
                && let Some(s) = streams.remove(&k)
            {
                to_stop.push(s);
            }
        }
        break;
    }

    // 释放 streams 锁后再触发取消并等待旧句柄退出，避免持锁阻塞或产生过期事件
    stream::stop_stream_stores(to_stop).await;
}

/// 释放指定的窗格缓存，并停止不再被任何剩余窗格引用的实时日志流采集任务。
///
/// 注意：离线文件流（`offline://`）即使暂时无窗格引用也会保留，以便用户切换回该离线设备查看。
#[tauri::command]
pub async fn dispose_panes(
    state: tauri::State<'_, AppState>,
    pane_ids: Vec<String>,
) -> Result<(), String> {
    {
        let mut caches = state.log_streams.pane_caches.lock().await;
        for pid in &pane_ids {
            caches.remove(pid);
        }
    }
    prune_orphan_live_streams(&state).await;
    Ok(())
}

/// 判断程序名是否为禁止直接作为外部编辑器模板拉起的通用脚本/Shell 解释器或系统代理。
pub(super) fn is_blocked_editor_shell(program: &str) -> bool {
    let base = std::path::Path::new(program)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(program)
        .trim_end_matches(['.', ' '])
        .to_ascii_lowercase();
    let mut stem = base.as_str();
    while let Some(stripped) = stem
        .strip_suffix(".exe")
        .or_else(|| stem.strip_suffix(".cmd"))
        .or_else(|| stem.strip_suffix(".bat"))
        .or_else(|| stem.strip_suffix(".com"))
    {
        stem = stripped;
    }
    // 拦截版本化脚本解释器（如 python3.12 / perl5.34 / ruby3.3 / php8.2）
    if ["python", "perl", "ruby", "php"].iter().any(|prefix| {
        if let Some(rest) = stem.strip_prefix(prefix) {
            !rest.is_empty()
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || b == b'.' || b == b'w')
        } else {
            false
        }
    }) {
        return true;
    }
    matches!(
        stem,
        "sh" | "bash"
            | "zsh"
            | "fish"
            | "dash"
            | "ksh"
            | "csh"
            | "cmd"
            | "powershell"
            | "powershell_ise"
            | "pwsh"
            | "osascript"
            | "wscript"
            | "cscript"
            | "mshta"
            | "python"
            | "pythonw"
            | "py"
            | "pyw"
            | "node"
            | "deno"
            | "bun"
            | "perl"
            | "ruby"
            | "php"
            | "lua"
            | "awk"
            | "gawk"
            | "env"
            | "nohup"
            | "xargs"
            | "open"
            | "xdg-open"
            | "rundll32"
            | "regsvr32"
            | "explorer"
            | "wsl"
            | "wt"
            | "conhost"
            | "forfiles"
            | "sudo"
            | "ssh"
            | "timeout"
            | "git"
            | "tcsh"
            | "ash"
            | "busybox"
            | "busybox64"
            | "setsid"
            | "script"
            | "expect"
            | "tclsh"
            | "swift"
            | "java"
            | "jshell"
            | "make"
            | "find"
            | "tar"
            | "curl"
            | "wget"
            | "launchctl"
            | "screen"
            | "tmux"
            | "sed"
            | "raku"
            | "julia"
            | "rscript"
            | "msiexec"
            | "certutil"
            | "bitsadmin"
            | "pcalua"
            | "hh"
            | "msbuild"
            | "csc"
            | "installutil"
            | "git-bash"
    )
}

/// 校验编辑器命令模板首个 token 是否安全（禁止将 `{file}` 占位符直接作为待执行程序）。
pub(super) fn is_safe_editor_template_program(raw_first_token: &str) -> bool {
    !raw_first_token.contains("{file}") && !raw_first_token.contains("{line}")
}

/// 为 Windows `cmd.exe /D /S /C` 构造单层外引号包裹的原始命令行，并拒绝含 `cmd.exe` 逃逸/注入字符的参数。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn build_windows_cmd_raw_arg(program: &str, args: &[String]) -> Result<String, String> {
    let reject_dangerous = |s: &str| -> Result<(), String> {
        if s.chars()
            .any(|c| matches!(c, '\r' | '\n' | '"' | '%' | '\0'))
        {
            return Err(
                "Editor command or file path contains unsupported characters for cmd.exe"
                    .to_string(),
            );
        }
        Ok(())
    };
    reject_dangerous(program)?;
    let quote_one = |s: &str| -> String {
        let needs_quote = s.is_empty()
            || s.chars().any(|c| {
                c.is_whitespace()
                    || matches!(c, '&' | '|' | '<' | '>' | '^' | '(' | ')' | ',' | ';' | '=')
            });
        if needs_quote {
            format!("\"{s}\"")
        } else {
            s.to_string()
        }
    };
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(quote_one(program));
    for arg in args {
        reject_dangerous(arg)?;
        parts.push(quote_one(arg));
    }
    Ok(format!("\"{}\"", parts.join(" ")))
}

/// 判断路径字符串是否已携带 Windows 可执行文件扩展名。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn has_windows_exec_ext(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".exe") || lower.ends_with(".cmd") || lower.ends_with(".bat")
}

/// 生成 Windows 常见编辑器（Android Studio / VS Code / Cursor）未加入 PATH 时的兜底安装路径候选。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn windows_editor_fallback_candidates(
    program: &str,
    program_files: Option<&str>,
    local_app_data: Option<&str>,
) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    let lower = program.to_ascii_lowercase();
    let push_pf = |out: &mut Vec<std::path::PathBuf>, rel: &str| {
        if let Some(pf) = program_files.filter(|s| !s.trim().is_empty()) {
            out.push(std::path::Path::new(pf).join(rel));
        }
    };
    let push_local = |out: &mut Vec<std::path::PathBuf>, rel: &str| {
        if let Some(la) = local_app_data.filter(|s| !s.trim().is_empty()) {
            out.push(std::path::Path::new(la).join(rel));
        }
    };
    match lower.as_str() {
        "studio" | "studio64" => {
            push_pf(&mut out, r"Android\Android Studio\bin\studio64.exe");
            push_pf(&mut out, r"Android\Android Studio\bin\studio.exe");
            push_local(&mut out, r"Programs\Android Studio\bin\studio64.exe");
            push_local(&mut out, r"Programs\Android Studio\bin\studio.exe");
        }
        "code" => {
            push_local(&mut out, r"Programs\Microsoft VS Code\bin\code.cmd");
            push_pf(&mut out, r"Microsoft VS Code\bin\code.cmd");
        }
        "cursor" => {
            push_local(&mut out, r"Programs\cursor\resources\app\bin\cursor.cmd");
            push_pf(&mut out, r"cursor\resources\app\bin\cursor.cmd");
        }
        _ => {}
    }
    out
}

/// 在不同操作系统上解析外部编辑器可执行文件路径（macOS GUI 进程不继承终端 PATH，Windows 需识别 .cmd/.bat 与默认安装目录）。
fn resolve_editor_command(program: &str, args: &[String]) -> (String, Vec<String>) {
    #[cfg(target_os = "windows")]
    {
        let has_path = program.contains('\\') || program.contains('/');
        if !has_windows_exec_ext(program) {
            if has_path {
                for ext in [".exe", ".cmd", ".bat"] {
                    let cand = std::path::PathBuf::from(format!("{program}{ext}"));
                    if cand.is_file() {
                        return (cand.to_string_lossy().to_string(), args.to_vec());
                    }
                }
            } else {
                let mut names: Vec<String> = vec![program.to_string()];
                if program.eq_ignore_ascii_case("studio") {
                    names.insert(0, "studio64".to_string());
                }
                if let Ok(path_var) = std::env::var("PATH") {
                    for dir in std::env::split_paths(&path_var) {
                        for name in &names {
                            for ext in [".exe", ".cmd", ".bat"] {
                                let cand = dir.join(format!("{name}{ext}"));
                                if cand.is_file() {
                                    return (cand.to_string_lossy().to_string(), args.to_vec());
                                }
                            }
                        }
                    }
                }
                let pf = std::env::var("ProgramFiles").ok();
                let local = std::env::var("LOCALAPPDATA").ok();
                for cand in
                    windows_editor_fallback_candidates(program, pf.as_deref(), local.as_deref())
                {
                    if cand.is_file() {
                        return (cand.to_string_lossy().to_string(), args.to_vec());
                    }
                }
            }
        }
        (program.to_string(), args.to_vec())
    }

    #[cfg(target_os = "macos")]
    {
        if !program.contains('/') {
            // 优先解析 PATH 中的真实完整路径，确保后续 canonicalize 能识别改名软链指向的被禁解释器
            if let Some(resolved) = resolve_unix_program_in_path(program) {
                return (resolved, args.to_vec());
            }
            let mut candidates = vec![
                format!("/opt/homebrew/bin/{program}"),
                format!("/usr/local/bin/{program}"),
            ];
            let home = std::env::var("HOME").ok();
            match program {
                "code" => {
                    candidates.push(
                        "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
                            .to_string(),
                    );
                    if let Some(ref h) = home {
                        candidates.push(format!(
                            "{h}/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
                        ));
                    }
                }
                "cursor" => {
                    candidates.push(
                        "/Applications/Cursor.app/Contents/Resources/app/bin/cursor".to_string(),
                    );
                    if let Some(ref h) = home {
                        candidates.push(format!(
                            "{h}/Applications/Cursor.app/Contents/Resources/app/bin/cursor"
                        ));
                    }
                }
                "studio" => {
                    candidates
                        .push("/Applications/Android Studio.app/Contents/MacOS/studio".to_string());
                    if let Some(ref h) = home {
                        candidates.push(format!(
                            "{h}/Applications/Android Studio.app/Contents/MacOS/studio"
                        ));
                    }
                }
                _ => {}
            }
            for cand in candidates {
                if std::path::Path::new(&cand).is_file() {
                    return (cand, args.to_vec());
                }
            }
        }
        (program.to_string(), args.to_vec())
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if !program.contains('/') {
            if let Some(resolved) = resolve_unix_program_in_path(program) {
                return (resolved, args.to_vec());
            }
            let mut dirs: Vec<PathBuf> = Vec::new();
            if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
                dirs.push(home.join(".local/bin"));
                dirs.push(home.join(".nix-profile/bin"));
            }
            dirs.push(PathBuf::from("/usr/local/bin"));
            dirs.push(PathBuf::from("/usr/bin"));
            dirs.push(PathBuf::from("/snap/bin"));
            for dir in dirs {
                let cand = dir.join(program);
                if is_unix_executable_file(&cand) {
                    return (cand.to_string_lossy().to_string(), args.to_vec());
                }
            }
        }
        (program.to_string(), args.to_vec())
    }
}

/// 在 Unix `PATH` 中定位可执行文件并返回其完整路径，确保后续 `canonicalize` 可复检软链真实目标。
#[cfg(unix)]
fn resolve_unix_program_in_path(program: &str) -> Option<String> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let cand = dir.join(program);
        if is_unix_executable_file(&cand) {
            return Some(cand.to_string_lossy().to_string());
        }
    }
    None
}

#[cfg(unix)]
fn is_unix_executable_file(path: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .map(|m| m.is_file() && (m.permissions().mode() & 0o111) != 0)
        .unwrap_or(false)
}

/// 在工程目录下定位堆栈帧对应的源码文件，并按命令模板拉起外部编辑器跳转至指定行号。
///
/// - `command_template`: 外部编辑器命令模板，支持 `{file}` 和 `{line}` 占位符。
/// - `project_root`: 本地工程根目录；为空或未找到目标文件时返回 `Ok(false)`。
/// - `file_name`: 目标文件名（如 `MainActivity.kt`）。
/// - `line`: 目标行号（1-based）。
/// - `package_hint`: 可选包名/路径提示，用于在多模块同名文件场景下优先匹配正确路径。
#[tauri::command]
pub async fn open_in_external_editor(
    command_template: String,
    project_root: Option<String>,
    file_name: String,
    line: u32,
    package_hint: Option<String>,
) -> Result<bool, String> {
    let template = command_template.trim();
    if template.is_empty() {
        return Ok(false);
    }

    let resolved_path = if let Some(root) = project_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
    {
        let fname = file_name.clone();
        let pkg_hint = package_hint.clone();
        tokio::task::spawn_blocking(move || find_file_under_root(root, &fname, pkg_hint.as_deref()))
            .await
            .map_err(|e| e.to_string())?
    } else {
        None
    };

    let Some(target_file) = resolved_path else {
        return Ok(false);
    };

    let file_str = target_file.to_string_lossy().to_string();
    let tokens = parse_command_args(template);
    if tokens.is_empty() {
        return Ok(false);
    }
    if !is_safe_editor_template_program(&tokens[0]) {
        return Err(
            "Editor command executable cannot contain {file} or {line} placeholders".to_string(),
        );
    }

    let mut args: Vec<String> = tokens
        .into_iter()
        .map(|tok| {
            tok.replace("{file}", &file_str)
                .replace("{line}", &line.to_string())
        })
        .collect();
    let program = args.remove(0);
    if is_blocked_editor_shell(&program) {
        return Err(format!(
            "Refusing to launch shell interpreter as editor: {program}"
        ));
    }
    // 将 PATH 遍历、canonicalize 及工程根目录逃逸校验整体移入阻塞线程池，避免慢盘阻塞 Tokio worker
    let program_for_task = program.clone();
    let args_for_task = args.clone();
    let root_for_task = project_root.clone();
    let (launch_prog, launch_args) = tokio::task::spawn_blocking(move || {
        let (launch_prog, launch_args) = resolve_editor_command(&program_for_task, &args_for_task);
        if is_blocked_editor_shell(&launch_prog) {
            return Err(format!(
                "Refusing to launch shell interpreter as editor: {launch_prog}"
            ));
        }
        // 无条件规范化可执行路径并复检解释器黑名单，封堵软链改名绕过
        let canon_prog_opt = std::fs::canonicalize(&launch_prog).ok();
        if let Some(ref canon_prog) = canon_prog_opt
            && is_blocked_editor_shell(&canon_prog.to_string_lossy())
        {
            return Err(format!(
                "Refusing to launch shell interpreter as editor: {launch_prog}"
            ));
        }
        // 拒绝直接执行工程根目录内的脚本或可执行文件，防止恶意工程配置借编辑器模板越权执行
        if let Some(root_str) = root_for_task
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && let Ok(canon_root) = std::fs::canonicalize(root_str)
        {
            if let Some(ref canon_prog) = canon_prog_opt
                && canon_prog.starts_with(&canon_root)
            {
                return Err(format!(
                    "Refusing to execute file inside project root as editor: {launch_prog}"
                ));
            }
            // 对裸名/相对路径补充检查工程根目录下同名文件（Windows 同步检查隐式 `.exe`/`.cmd`/`.bat`），
            // 防范 Windows CreateProcess 优先搜索当前目录绕过。
            let prog_path = std::path::Path::new(&launch_prog);
            if !prog_path.is_absolute() {
                #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
                let mut root_candidates = vec![canon_root.join(prog_path)];
                #[cfg(target_os = "windows")]
                if !has_windows_exec_ext(&launch_prog) {
                    for ext in [".exe", ".cmd", ".bat"] {
                        root_candidates.push(canon_root.join(format!("{launch_prog}{ext}")));
                    }
                }
                for cand in root_candidates {
                    if let Ok(canon_in_root) = std::fs::canonicalize(cand)
                        && canon_in_root.starts_with(&canon_root)
                    {
                        return Err(format!(
                            "Refusing to execute file inside project root as editor: {launch_prog}"
                        ));
                    }
                }
            }
        }
        Ok((launch_prog, launch_args))
    })
    .await
    .map_err(|e| format!("Editor resolution task failed: {e}"))??;

    #[cfg(target_os = "windows")]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let r_low = launch_prog.to_ascii_lowercase();
        let mut c = if r_low.ends_with(".cmd") || r_low.ends_with(".bat") {
            let raw_arg = build_windows_cmd_raw_arg(&launch_prog, &launch_args)?;
            let cmd_exe = std::env::var_os("ComSpec")
                .map(PathBuf::from)
                .filter(|p| p.is_file())
                .unwrap_or_else(|| PathBuf::from("cmd"));
            let mut cmd_proc = std::process::Command::new(cmd_exe);
            cmd_proc.args(["/D", "/V:OFF", "/S", "/C"]).raw_arg(raw_arg);
            cmd_proc
        } else {
            let mut proc_cmd = std::process::Command::new(&launch_prog);
            proc_cmd.args(&launch_args);
            proc_cmd
        };
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = std::process::Command::new(&launch_prog);
        c.args(&launch_args);
        c
    };

    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut async_cmd = Command::from(cmd);
    crate::restore_host_xdg_env(&mut async_cmd);
    let mut child = async_cmd
        .spawn()
        .map_err(|e| format!("Failed to launch {program}: {e}"))?;
    // 异步回收已退出的子进程句柄，防止 Unix 平台长期累积 <defunct> 僵尸进程且不额外占用 OS 线程
    tauri::async_runtime::spawn(async move {
        let _ = child.wait().await;
    });

    Ok(true)
}

/// 在工程根目录 `root` 下深度优先搜索名为 `target_name` 的文件。
///
/// 为防止大型仓库扫描过慢，限制最大遍历深度为 12、最大访问条目数为 15000，并跳过常见构建/依赖目录；
/// 当提供 `package_hint` 时优先返回路径后缀完全匹配的文件，否则回退到得分最高的候选路径。
pub(super) fn find_file_under_root(
    root: PathBuf,
    target_name: &str,
    package_hint: Option<&str>,
) -> Option<PathBuf> {
    if !root.is_dir() {
        return None;
    }
    let hint_segments: Vec<String> = package_hint
        .map(|h| {
            h.trim()
                .split(['.', '/', '\\'])
                .filter(|s| !s.is_empty())
                .map(|s| s.to_ascii_lowercase())
                .collect()
        })
        .unwrap_or_default();

    let mut stack = vec![(root, 0usize)];
    let mut visited = 0usize;
    let mut best_match: Option<(usize, PathBuf)> = None;

    while let Some((dir, depth)) = stack.pop() {
        if depth > 12 || visited > 15_000 {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited > 15_000 {
                break;
            }
            let path = entry.path();
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            let is_real_dir = entry
                .file_type()
                .is_ok_and(|t| t.is_dir() && !t.is_symlink());
            if is_real_dir {
                // 跳过版本控制、依赖及构建产物目录，避免无效遍历和匹配到生成文件
                if matches!(
                    name_s.as_ref(),
                    ".git" | "node_modules" | "build" | "target" | ".gradle" | ".idea" | "dist"
                ) {
                    continue;
                }
                stack.push((path, depth + 1));
            } else if name_s == target_name {
                if hint_segments.is_empty() {
                    return Some(path);
                }
                let score = score_path_against_hint(&path, &hint_segments);
                // 满分表示父目录末尾完全贴合包名层级，可直接命中返回
                if score == hint_segments.len() {
                    return Some(path);
                }
                if best_match
                    .as_ref()
                    .is_none_or(|(best_s, _)| score > *best_s)
                {
                    best_match = Some((score, path));
                }
            }
        }
    }
    best_match.map(|(_, p)| p)
}

/// 计算候选文件路径与包名分段提示 `hint_segments` 的匹配得分，分值越高越优先。
pub(super) fn score_path_against_hint(path: &std::path::Path, hint_segments: &[String]) -> usize {
    let parent_parts: Vec<String> = path
        .parent()
        .map(|p| {
            p.components()
                .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
                .collect()
        })
        .unwrap_or_default();
    if parent_parts.len() < hint_segments.len() {
        return hint_segments
            .iter()
            .filter(|seg| parent_parts.contains(seg))
            .count();
    }
    // 优先检查父目录尾部是否与包名分段完全后缀匹配，不匹配时再退化为任意分段重合计数
    let tail = &parent_parts[parent_parts.len() - hint_segments.len()..];
    if tail == hint_segments {
        return hint_segments.len();
    }
    hint_segments
        .iter()
        .filter(|seg| parent_parts.contains(seg))
        .count()
}

/// 将命令行模板字符串按空白拆分，支持单引号与双引号包裹的含空格参数。
pub(super) fn parse_command_args(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for ch in input.chars() {
        match quote {
            Some(q) if ch == q => quote = None,
            Some(_) => cur.push(ch),
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            None => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// 脱敏诊断文本中的本地用户名路径、长十六进制疑似密钥/Token，并截断至最多 512 个字符。
pub(crate) fn redact_diagnostic_text(raw: &str) -> String {
    use std::sync::OnceLock;
    static USER_PATH_UNIX_RE: OnceLock<regex::Regex> = OnceLock::new();
    static USER_PATH_WIN_RE: OnceLock<regex::Regex> = OnceLock::new();
    static IPV4_RE: OnceLock<regex::Regex> = OnceLock::new();
    static BEARER_RE: OnceLock<regex::Regex> = OnceLock::new();
    static LONG_HEX_RE: OnceLock<regex::Regex> = OnceLock::new();
    static SECRET_KV_RE: OnceLock<regex::Regex> = OnceLock::new();

    let unix_re = USER_PATH_UNIX_RE
        .get_or_init(|| regex::Regex::new(r"/(Users|home)/[^/\s\\:]+").expect("valid unix regex"));
    let win_re = USER_PATH_WIN_RE.get_or_init(|| {
        regex::Regex::new(r"(?i)([A-Z]:[/\\]Users[/\\])[^\\\s/:]+").expect("valid win regex")
    });
    let ipv4_re = IPV4_RE.get_or_init(|| {
        regex::Regex::new(r"\b(?:\d{1,3}\.){3}\d{1,3}\b").expect("valid ipv4 regex")
    });
    let bearer_re = BEARER_RE.get_or_init(|| {
        regex::Regex::new(r"(?i)Bearer\s+[A-Za-z0-9._\-+/=]+").expect("valid bearer regex")
    });
    let hex_re = LONG_HEX_RE
        .get_or_init(|| regex::Regex::new(r"\b[0-9a-fA-F]{32,}\b").expect("valid hex regex"));
    let kv_re = SECRET_KV_RE.get_or_init(|| {
        regex::Regex::new(
            r"(?i)\b(token|secret|password|apikey|api_key|private_key)\s*([:=])\s*[^\s,;]+",
        )
        .expect("valid kv regex")
    });

    let s = unix_re.replace_all(raw.trim(), "/$1/<user>");
    let s = win_re.replace_all(&s, "${1}<user>");
    let s = ipv4_re.replace_all(&s, "<ip>");
    let s = bearer_re.replace_all(&s, "Bearer <redacted>");
    let s = kv_re.replace_all(&s, "$1$2<redacted>");
    let s = hex_re.replace_all(&s, "<redacted-hex>");
    let mut out = s.into_owned();
    if out.chars().count() > 512 {
        out = out.chars().take(512).collect::<String>();
        out.push('…');
    }
    out
}

/// 纯内存采集后端运行时脱敏诊断摘要（严禁触发 ADB 命令或读取任何凭据/私钥/Vault 文件）。
#[tauri::command]
pub async fn collect_diagnostics_info(
    state: tauri::State<'_, AppState>,
) -> Result<DiagnosticsInfo, String> {
    let adb_info = state.get_adb_info().await;
    let (adb_ready, adb_source, adb_path_redacted) = match adb_info {
        Some(info) => {
            let source = match info.source {
                crate::adb::AdbSource::Custom => "custom",
                crate::adb::AdbSource::System => "system",
                crate::adb::AdbSource::Bundled => "bundled",
            }
            .to_string();
            (
                true,
                Some(source),
                Some(redact_diagnostic_text(&info.path.to_string_lossy())),
            )
        }
        None => (false, None, None),
    };

    let (active_stream_count, total_buffered_bytes) = {
        let streams = state.log_streams.streams.lock().await;
        let count = streams.len();
        let mut total = 0usize;
        for store_arc in streams.values() {
            if let Ok(store) = store_arc.try_lock() {
                total = total.saturating_add(store.total_bytes);
            }
        }
        (count, total)
    };
    let active_pane_cache_count = state.log_streams.pane_caches.lock().await.len();
    let max_buffer_mb = (*state.log_streams.max_buffer_bytes.read().await) / (1024 * 1024);
    let active_recording_count = state.device_tools.screen_records.lock().await.len();
    let active_scrcpy_count = state
        .device_tools
        .active_scrcpy
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .len();
    let mapping_loaded = state.log_streams.mapping.read().await.is_some();
    let recent_backend_errors = state
        .device_tools
        .recent_errors
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .cloned()
        .collect();
    #[cfg(target_os = "linux")]
    let portable_mode = crate::is_linux_portable_xdg_active();
    #[cfg(not(target_os = "linux"))]
    let portable_mode = crate::cached_portable_data_dir().is_some();

    Ok(DiagnosticsInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        portable_mode,
        adb_ready,
        adb_source,
        adb_path_redacted,
        active_stream_count,
        active_pane_cache_count,
        max_buffer_mb,
        total_buffered_bytes,
        active_recording_count,
        active_scrcpy_count,
        mapping_loaded,
        recent_backend_errors,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_store_with_cancel(
        serial: &str,
        is_offline: bool,
    ) -> (Arc<Mutex<StreamStore>>, watch::Receiver<bool>) {
        let mut store = StreamStore::new(serial.to_string(), is_offline, 1024 * 1024);
        let (tx, rx) = watch::channel(false);
        store.cancel_tx = Some(tx);
        (Arc::new(Mutex::new(store)), rx)
    }

    #[tokio::test]
    async fn prune_orphan_live_streams_prunes_unreferenced_and_preserves_referenced_and_offline() {
        let state = AppState::new();
        let (active_store, active_rx) = make_store_with_cancel("dev-a", false);
        let (orphan_store, orphan_rx) = make_store_with_cancel("dev-b", false);
        let (offline_store, offline_rx) = make_store_with_cancel("offline://1", true);

        {
            let mut streams = state.log_streams.streams.lock().await;
            streams.insert("live:dev-a:main".to_string(), active_store);
            streams.insert("live:dev-b:main".to_string(), orphan_store);
            streams.insert("offline://1".to_string(), offline_store);
        }
        {
            let mut caches = state.log_streams.pane_caches.lock().await;
            let cache = PaneCache {
                stream_key: "live:dev-a:main".to_string(),
                ..PaneCache::default()
            };
            caches.insert("pane-1".to_string(), Arc::new(Mutex::new(cache)));
        }

        prune_orphan_live_streams_with_grace(&state, Duration::ZERO).await;

        let streams = state.log_streams.streams.lock().await;
        assert!(streams.contains_key("live:dev-a:main"));
        assert!(!streams.contains_key("live:dev-b:main"));
        assert!(streams.contains_key("offline://1"));
        assert!(!*active_rx.borrow());
        assert!(*orphan_rx.borrow());
        assert!(!*offline_rx.borrow());
    }

    #[tokio::test]
    async fn prune_orphan_live_streams_respects_grace_period() {
        let state = AppState::new();
        let (fresh_store, fresh_rx) = make_store_with_cancel("dev-fresh", false);
        state
            .log_streams
            .streams
            .lock()
            .await
            .insert("live:dev-fresh:main".to_string(), fresh_store);

        prune_orphan_live_streams_with_grace(&state, Duration::from_secs(60)).await;
        assert!(
            state
                .log_streams
                .streams
                .lock()
                .await
                .contains_key("live:dev-fresh:main")
        );
        assert!(!*fresh_rx.borrow());
    }

    #[test]
    fn build_windows_cmd_raw_arg_preserves_spaces_in_program_and_file() {
        let raw = build_windows_cmd_raw_arg(
            r"C:\Program Files\Microsoft VS Code\bin\code.cmd",
            &[
                "-g".to_string(),
                r"C:\Users\My Name\App\MainActivity.kt:42".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(
            raw,
            r#"""C:\Program Files\Microsoft VS Code\bin\code.cmd" -g "C:\Users\My Name\App\MainActivity.kt:42"""#
        );
        // cmd.exe 批处理参数分隔符 `,`、`;`、`=` 必须加引号以防被拆分
        let sep_raw = build_windows_cmd_raw_arg(
            "code.cmd",
            &[
                r"C:\src\a,b.kt:1".to_string(),
                r"C:\src\c;d.kt:2".to_string(),
                r"C:\src\e=f.kt:3".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(
            sep_raw,
            r#""code.cmd "C:\src\a,b.kt:1" "C:\src\c;d.kt:2" "C:\src\e=f.kt:3"""#
        );
        let studio_cands = windows_editor_fallback_candidates(
            "studio",
            Some(r"C:\Program Files"),
            Some(r"C:\Users\Demo\AppData\Local"),
        );
        assert!(
            studio_cands
                .iter()
                .any(|p| p.to_string_lossy().contains("studio64.exe"))
        );
        let code_cands = windows_editor_fallback_candidates(
            "code",
            Some(r"C:\Program Files"),
            Some(r"C:\Users\Demo\AppData\Local"),
        );
        assert!(
            code_cands
                .iter()
                .any(|p| p.to_string_lossy().contains("code.cmd"))
        );
        assert!(build_windows_cmd_raw_arg("code.cmd", &["a\"&calc&".to_string()]).is_err());
        assert!(build_windows_cmd_raw_arg("code.cmd", &["%COMSPEC%".to_string()]).is_err());
        assert!(build_windows_cmd_raw_arg("code.cmd", &["foo\nbar".to_string()]).is_err());
        assert!(is_blocked_editor_shell("sh"));
        assert!(is_blocked_editor_shell("powershell.exe"));
        assert!(is_blocked_editor_shell("cmd.exe."));
        assert!(is_blocked_editor_shell("cmd.exe "));
        assert!(is_blocked_editor_shell("python3"));
        assert!(is_blocked_editor_shell("python3.12"));
        assert!(is_blocked_editor_shell("perl5.34"));
        assert!(is_blocked_editor_shell("xdg-open"));
        assert!(is_blocked_editor_shell("deno"));
        assert!(is_blocked_editor_shell("bun"));
        assert!(is_blocked_editor_shell("node"));
        assert!(is_blocked_editor_shell("open"));
        assert!(is_blocked_editor_shell("wsl.exe"));
        assert!(!is_safe_editor_template_program("{file}"));
        assert!(is_safe_editor_template_program("code"));
        assert!(!is_blocked_editor_shell("code"));
        assert!(!is_blocked_editor_shell("studio"));
    }

    #[test]
    fn test_normalize_reveal_path() {
        assert_eq!(
            normalize_reveal_path(r"  \\?\C:\Users\demo\out.log  "),
            r"C:\Users\demo\out.log"
        );
        assert_eq!(
            normalize_reveal_path(r"  \\?\UNC\server\share\out.log  "),
            r"\\?\UNC\server\share\out.log"
        );
        assert_eq!(
            normalize_reveal_path(r"\\?\unc\server\share\out.log"),
            r"\\?\unc\server\share\out.log"
        );
        assert_eq!(normalize_reveal_path(r"\\?\中文\out.log"), r"中文\out.log");
        #[cfg(target_os = "windows")]
        {
            assert_eq!(
                normalize_reveal_path("  C:/Users/demo/out.log  "),
                r"C:\Users\demo\out.log"
            );
            assert_eq!(
                normalize_reveal_path(r"\\?\C:/Users/demo/out.log"),
                r"C:\Users\demo\out.log"
            );
        }
        #[cfg(not(target_os = "windows"))]
        {
            assert_eq!(
                normalize_reveal_path("  /Users/demo/out.log  "),
                "/Users/demo/out.log"
            );
            assert_eq!(normalize_reveal_path("/Users/demo/out/"), "/Users/demo/out");
            assert_eq!(normalize_reveal_path("/"), "/");
        }
        assert_eq!(
            normalize_reveal_path(r"C:\Users\demo\out_decoded\"),
            r"C:\Users\demo\out_decoded"
        );
        assert_eq!(normalize_reveal_path(r"C:\"), r"C:\");
    }

    #[test]
    fn test_redact_diagnostic_text() {
        let raw = "Failed at /Users/alice/sdk/adb and /home/bob/bin and C:\\Users\\Charlie\\AppData C:/Users/dave/sdk 192.168.1.50:5555 Bearer abc.def key=0123456789abcdef0123456789abcdef";
        let out = redact_diagnostic_text(raw);
        assert!(!out.contains("alice"));
        assert!(!out.contains("bob"));
        assert!(!out.contains("Charlie"));
        assert!(!out.contains("dave"));
        assert!(!out.contains("192.168.1.50"));
        assert!(!out.contains("abc.def"));
        assert!(!out.contains("0123456789abcdef0123456789abcdef"));
        assert!(out.contains("/Users/<user>/sdk/adb"));
        assert!(out.contains("/home/<user>/bin"));
        assert!(out.contains(r"C:\Users\<user>\AppData"));
        assert!(out.contains("C:/Users/<user>/sdk"));
        assert!(out.contains("<ip>"));
        assert!(out.contains("Bearer <redacted>"));
        assert!(out.contains("<redacted-hex>"));
    }

    #[cfg(unix)]
    #[test]
    fn test_resolve_unix_program_in_path_resolves_symlink_target() {
        use std::os::unix::fs::symlink;
        let dir =
            std::env::temp_dir().join(format!("logcat_studio_editor_path_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("my-custom-editor-link");
        symlink("/bin/sh", &fake).unwrap();
        let prev_path = std::env::var_os("PATH").unwrap_or_default();
        let mut joined = dir.as_os_str().to_os_string();
        joined.push(":");
        joined.push(&prev_path);
        unsafe {
            std::env::set_var("PATH", &joined);
        }
        let resolved = resolve_unix_program_in_path("my-custom-editor-link");
        unsafe {
            std::env::set_var("PATH", &prev_path);
        }
        assert_eq!(resolved, Some(fake.to_string_lossy().to_string()));
        let canon = std::fs::canonicalize(resolved.unwrap()).unwrap();
        assert!(is_blocked_editor_shell(&canon.to_string_lossy()));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
