//! `jadx` / `jadx-gui` 与 `JAVA_HOME` 探测、子进程命令构建及 `jadx-gui` 分离启动子模块。

use super::*;

/// 校验允许作为自定义 `jadx` 可执行文件的文件名白名单，防止误指任意脚本或系统命令。
fn is_allowed_jadx_filename(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "jadx" | "jadx.bat" | "jadx.cmd" | "jadx.exe"
    )
}

/// 判断路径是否为可执行文件（Unix 额外校验执行位）。
fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// 枚举各平台常见的 `jadx` 安装目录（桌面 GUI 应用通常不继承终端 shell `PATH`）。
fn known_jadx_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let p = PathBuf::from(profile);
            dirs.push(
                p.join("scoop")
                    .join("apps")
                    .join("jadx")
                    .join("current")
                    .join("bin"),
            );
            dirs.push(p.join("scoop").join("shims"));
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            dirs.push(
                PathBuf::from(local)
                    .join("Microsoft")
                    .join("WinGet")
                    .join("Links"),
            );
        }
        dirs.push(PathBuf::from(r"C:\ProgramData\chocolatey\bin"));
        dirs.push(PathBuf::from(r"C:\jadx\bin"));
        dirs.push(PathBuf::from(r"C:\Tools\jadx\bin"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        for known in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/opt/local/bin",
            "/usr/bin",
            "/snap/bin",
        ] {
            dirs.push(PathBuf::from(known));
        }
        if let Ok(home) = std::env::var("HOME") {
            let h = PathBuf::from(home);
            dirs.push(h.join(".local").join("bin"));
            dirs.push(h.join("bin"));
            dirs.push(h.join("jadx").join("bin"));
        }
    }
    dirs
}

/// 根据已找到的 `jadx` 路径在同目录探测兄弟 `jadx-gui` 可执行文件。
fn find_sibling_jadx_gui(jadx_path: &Path) -> Option<PathBuf> {
    let parent = jadx_path.parent()?;
    let candidates: &[&str] = if cfg!(target_os = "windows") {
        &["jadx-gui.exe", "jadx-gui.bat", "jadx-gui.cmd"]
    } else {
        &["jadx-gui"]
    };
    for name in candidates {
        let p = parent.join(name);
        if is_executable_file(&p) {
            return Some(p);
        }
    }
    // 也尝试在 PATH 中兜底查找 jadx-gui
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in candidates {
                let p = dir.join(name);
                if is_executable_file(&p) {
                    return Some(p);
                }
            }
        }
    }
    None
}

/// 探测本机 `jadx` 路径与来源分类（优先校验用户自定义路径，再扫描 `PATH` 与常见目录）。
fn resolve_jadx_binary(custom: Option<&str>) -> Option<(PathBuf, &'static str)> {
    if let Some(raw) = custom {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && !trimmed.starts_with('-') {
            let p = PathBuf::from(crate::adb::strip_windows_verbatim_prefix_str(trimmed));
            if is_allowed_jadx_filename(&p) && is_executable_file(&p) {
                return Some((p, "custom"));
            }
        }
    }

    let names: &[&str] = if cfg!(target_os = "windows") {
        &["jadx.bat", "jadx.cmd", "jadx.exe"]
    } else {
        &["jadx"]
    };

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in names {
                let p = dir.join(name);
                if is_executable_file(&p) {
                    return Some((p, "system"));
                }
            }
        }
    }

    for dir in known_jadx_dirs() {
        for name in names {
            let p = dir.join(name);
            if is_executable_file(&p) {
                return Some((p, "system"));
            }
        }
    }

    None
}

/// 在后台阻塞线程中探测 `jadx` 及同源 `jadx-gui` 路径，避免阻塞 Tokio worker。
pub(super) async fn resolve_jadx_with_gui_async(
    custom: Option<String>,
) -> Option<(PathBuf, &'static str, Option<PathBuf>)> {
    tokio::task::spawn_blocking(move || {
        let custom_trim = custom.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let (bin, source) = resolve_jadx_binary(custom_trim)?;
        let gui = find_sibling_jadx_gui(&bin);
        Some((bin, source, gui))
    })
    .await
    .ok()
    .flatten()
}

/// 校验指定目录是否为包含 `bin/java` 的有效 `JAVA_HOME`。
fn is_valid_java_home(dir: &Path) -> bool {
    let java_bin = if cfg!(target_os = "windows") {
        dir.join("bin").join("java.exe")
    } else {
        dir.join("bin").join("java")
    };
    java_bin.is_file()
}

/// 探测本机可用的 `JAVA_HOME`（解决 macOS Homebrew `jadx` 默认包含 `@@HOMEBREW_JAVA@@` 占位符导致的启动失败）。
///
/// 若当前环境变量中的 `JAVA_HOME` 已指向有效 JDK，则返回 `None` 表示直接沿用现有环境。
fn resolve_java_home_blocking() -> Option<PathBuf> {
    if let Ok(existing) = std::env::var("JAVA_HOME") {
        let trimmed = existing.trim();
        if !trimmed.is_empty()
            && !trimmed.contains("@@HOMEBREW_JAVA@@")
            && is_valid_java_home(Path::new(trimmed))
        {
            return None;
        }
    }

    #[cfg(target_os = "macos")]
    {
        // 优先选择 JDK 11+，避免多 JDK 环境下默认选中 JDK 8 导致 jadx 1.4+ 报版本不兼容
        for args in [vec!["-v", "11+"], vec![]] {
            if let Ok(out) = std::process::Command::new("/usr/libexec/java_home")
                .args(&args)
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
                && out.status.success()
            {
                let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
                let p = PathBuf::from(&text);
                if !text.is_empty() && is_valid_java_home(&p) {
                    return Some(p);
                }
            }
        }

        let mut candidates = vec![
            PathBuf::from("/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home"),
            PathBuf::from("/usr/local/opt/openjdk/libexec/openjdk.jdk/Contents/Home"),
            PathBuf::from("/Applications/Android Studio.app/Contents/jbr/Contents/Home"),
        ];
        if let Ok(home) = std::env::var("HOME") {
            let h = PathBuf::from(home);
            candidates.push(
                h.join("Applications")
                    .join("Android Studio.app")
                    .join("Contents")
                    .join("jbr")
                    .join("Contents")
                    .join("Home"),
            );
        }
        for c in candidates {
            if is_valid_java_home(&c) {
                return Some(c);
            }
        }

        let mut jvm_roots = vec![PathBuf::from("/Library/Java/JavaVirtualMachines")];
        if let Ok(home) = std::env::var("HOME") {
            jvm_roots.push(
                PathBuf::from(home)
                    .join("Library")
                    .join("Java")
                    .join("JavaVirtualMachines"),
            );
        }
        for root in jvm_roots {
            if let Ok(entries) = std::fs::read_dir(root) {
                let mut homes: Vec<PathBuf> = entries
                    .flatten()
                    .map(|e| e.path().join("Contents").join("Home"))
                    .filter(|p| is_valid_java_home(p))
                    .collect();
                homes.sort();
                if let Some(last) = homes.pop() {
                    return Some(last);
                }
            }
        }
        None
    }

    #[cfg(target_os = "linux")]
    {
        let default_java = PathBuf::from("/usr/lib/jvm/default-java");
        if is_valid_java_home(&default_java) {
            return Some(default_java);
        }
        if let Ok(entries) = std::fs::read_dir("/usr/lib/jvm") {
            let mut homes: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| is_valid_java_home(p))
                .collect();
            homes.sort();
            if let Some(last) = homes.pop() {
                return Some(last);
            }
        }
        if let Some(path_var) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let candidate = dir.join("java");
                if candidate.is_file()
                    && let Ok(real) = std::fs::canonicalize(candidate)
                    && let Some(home) = real.parent().and_then(Path::parent)
                    && is_valid_java_home(home)
                {
                    return Some(home.to_path_buf());
                }
            }
        }
        None
    }

    #[cfg(target_os = "windows")]
    {
        let mut candidates = Vec::new();
        if let Ok(pf) = std::env::var("ProgramFiles") {
            let pf_path = PathBuf::from(pf);
            candidates.push(pf_path.join("Android").join("Android Studio").join("jbr"));
            for vendor in ["Java", "Eclipse Adoptium", "Microsoft", "Zulu", "BellSoft"] {
                let vendor_dir = pf_path.join(vendor);
                if let Ok(entries) = std::fs::read_dir(&vendor_dir) {
                    let mut children: Vec<PathBuf> = entries
                        .flatten()
                        .map(|e| e.path())
                        .filter(|p| is_valid_java_home(p))
                        .collect();
                    children.sort();
                    if let Some(latest) = children.pop() {
                        candidates.push(latest);
                    }
                }
            }
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            candidates.push(
                PathBuf::from(local)
                    .join("Programs")
                    .join("Android Studio")
                    .join("jbr"),
            );
        }
        for c in candidates {
            if is_valid_java_home(&c) {
                return Some(c);
            }
        }
        if let Some(path_var) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let candidate = dir.join("java.exe");
                if candidate.is_file() {
                    let resolved = std::fs::canonicalize(&candidate).unwrap_or(candidate);
                    if let Some(home) = resolved.parent().and_then(Path::parent)
                        && is_valid_java_home(home)
                    {
                        return Some(home.to_path_buf());
                    }
                }
            }
        }
        None
    }
}

/// 读取或按需探测并缓存可用 `JAVA_HOME`。
pub(super) async fn resolve_java_home_cached(apk_state: &ApkInspectorState) -> Option<PathBuf> {
    if let Some(cached) = apk_state.java_home_cache.read().await.clone() {
        return cached;
    }
    let resolved = tokio::task::spawn_blocking(resolve_java_home_blocking)
        .await
        .ok()
        .flatten();
    *apk_state.java_home_cache.write().await = Some(resolved.clone());
    resolved
}

/// 在 macOS / Linux 上保留用户原有 `PATH` 优先级并在末尾兜底补充常见 Homebrew / 系统路径，
/// 若已探测到 `java_home` 则前置 `<java_home>/bin`，确保 `jadx` / `jadx-gui` 始终能找到可用 `java`。
#[cfg(not(target_os = "windows"))]
fn merged_unix_path(java_home: Option<&Path>) -> String {
    let base_path = std::env::var("PATH").unwrap_or_default();
    let extra = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
    let merged = if base_path.is_empty() {
        extra.to_string()
    } else {
        format!("{base_path}:{extra}")
    };
    if let Some(jh) = java_home {
        format!("{}:{merged}", jh.join("bin").to_string_lossy())
    } else {
        merged
    }
}

/// 构建跨平台 `std::process::Command`（Windows `.bat`/`.cmd` 经 `cmd.exe /D /V:OFF /S /C` 安全调用，Unix 注入 `PATH`/`JAVA_HOME`）。
fn build_std_jadx_process(
    bin: &Path,
    args: &[&str],
    java_home: Option<&Path>,
) -> Result<std::process::Command, String> {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let ext = bin
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let mut c = if ext == "bat" || ext == "cmd" {
            let arg_strings: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
            let raw_arg =
                super::tools::build_windows_cmd_raw_arg(&bin.to_string_lossy(), &arg_strings)?;
            let cmd_exe = std::env::var_os("ComSpec")
                .map(PathBuf::from)
                .filter(|p| p.is_file())
                .unwrap_or_else(|| PathBuf::from("cmd"));
            let mut std_cmd = std::process::Command::new(cmd_exe);
            std_cmd.args(["/D", "/V:OFF", "/S", "/C"]).raw_arg(raw_arg);
            std_cmd
        } else {
            let mut proc_cmd = std::process::Command::new(bin);
            proc_cmd.args(args);
            proc_cmd
        };
        c.creation_flags(0x0800_0000);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = std::process::Command::new(bin);
        c.args(args);
        c.env("PATH", merged_unix_path(java_home));
        c
    };

    if let Some(jh) = java_home {
        cmd.env("JAVA_HOME", jh);
    }
    Ok(cmd)
}

/// 为 `jadx` 子进程构建异步命令（复用 [`build_std_jadx_process`] 并开启后台选项与 `kill_on_drop`）。
pub(super) fn build_jadx_command(
    bin: &Path,
    args: &[&str],
    java_home: Option<&Path>,
) -> Result<Command, String> {
    let std_cmd = build_std_jadx_process(bin, args, java_home)?;
    let mut cmd = Command::from(std_cmd);
    configure_background_command(&mut cmd);
    cmd.kill_on_drop(true);
    Ok(cmd)
}

/// 有界读取异步输出流并排空剩余字节至 EOF，防止子进程因管道满而死锁。
pub(super) async fn read_bounded_stream<R: tokio::io::AsyncRead + Unpin>(
    mut stream: R,
    limit: usize,
) -> Vec<u8> {
    let mut captured = Vec::new();
    let mut buf = vec![0u8; 4096];
    loop {
        match stream.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if captured.len() < limit {
                    let take = (limit - captured.len()).min(n);
                    captured.extend_from_slice(&buf[..take]);
                }
            }
        }
    }
    captured
}

/// 执行一次 `jadx --version` 探测并构造 [`JadxStatus`]。
async fn probe_jadx_status(custom: Option<&str>, java_home: Option<&Path>) -> JadxStatus {
    let custom_trim = custom.map(str::trim).filter(|s| !s.is_empty());
    let Some((bin, source, gui_opt)) =
        resolve_jadx_with_gui_async(custom_trim.map(str::to_string)).await
    else {
        let err = custom_trim.map(|c| format!("Configured jadx path is invalid or not found: {c}"));
        return JadxStatus {
            available: false,
            path: None,
            gui_path: None,
            version: None,
            source: "none".to_string(),
            error: err,
        };
    };

    let gui_path = gui_opt.map(|p| p.to_string_lossy().to_string());
    let bin_str = bin.to_string_lossy().to_string();

    let mut cmd = match build_jadx_command(&bin, &["--version"], java_home) {
        Ok(c) => c,
        Err(e) => {
            return JadxStatus {
                available: false,
                path: Some(bin_str),
                gui_path,
                version: None,
                source: source.to_string(),
                error: Some(e),
            };
        }
    };
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return JadxStatus {
                available: false,
                path: Some(bin_str),
                gui_path,
                version: None,
                source: source.to_string(),
                error: Some(format!("Failed to run jadx: {e}")),
            };
        }
    };
    #[cfg(target_os = "windows")]
    let child_pid = child.id();
    let out_h = child
        .stdout
        .take()
        .map(|s| tokio::spawn(read_bounded_stream(s, 4096)));
    let err_h = child
        .stderr
        .take()
        .map(|s| tokio::spawn(read_bounded_stream(s, 4096)));

    let res = tokio::select! {
        biased;
        _ = tokio::time::sleep(JADX_VERSION_TIMEOUT) => {
            if let Some(ref h) = out_h {
                h.abort();
            }
            if let Some(ref h) = err_h {
                h.abort();
            }
            #[cfg(target_os = "windows")]
            terminate_windows_process_tree(child_pid).await;
            let _ = tokio::time::timeout(Duration::from_secs(2), child.kill()).await;
            Err(())
        }
        w = child.wait() => {
            let status_res = w.map_err(|e| format!("Failed waiting for jadx: {e}"));
            let stdout = match out_h {
                Some(h) => tokio::time::timeout(Duration::from_secs(1), h)
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or_default(),
                None => Vec::new(),
            };
            let stderr = match err_h {
                Some(h) => tokio::time::timeout(Duration::from_secs(1), h)
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or_default(),
                None => Vec::new(),
            };
            Ok(status_res.map(|status| (status, stdout, stderr)))
        }
    };

    match res {
        Ok(Ok((status, stdout, stderr))) if status.success() => {
            let ver = String::from_utf8_lossy(&stdout)
                .lines()
                .find(|l| !l.trim().is_empty())
                .map(|s| s.trim().to_string());
            let err_note = if ver.is_none() {
                let s = String::from_utf8_lossy(&stderr).trim().to_string();
                (!s.is_empty()).then_some(s)
            } else {
                None
            };
            JadxStatus {
                available: true,
                path: Some(bin_str),
                gui_path,
                version: ver,
                source: source.to_string(),
                error: err_note,
            }
        }
        Ok(Ok((status, stdout, stderr))) => {
            let stderr_s = String::from_utf8_lossy(&stderr).trim().to_string();
            let stdout_s = String::from_utf8_lossy(&stdout).trim().to_string();
            let detail = if !stderr_s.is_empty() {
                stderr_s
            } else if !stdout_s.is_empty() {
                stdout_s
            } else {
                format!("exited with {status}")
            };
            JadxStatus {
                available: false,
                path: Some(bin_str),
                gui_path,
                version: None,
                source: source.to_string(),
                error: Some(detail),
            }
        }
        Ok(Err(e)) => JadxStatus {
            available: false,
            path: Some(bin_str),
            gui_path,
            version: None,
            source: source.to_string(),
            error: Some(e),
        },
        Err(_) => JadxStatus {
            available: false,
            path: Some(bin_str),
            gui_path,
            version: None,
            source: source.to_string(),
            error: Some("Timed out probing jadx --version".to_string()),
        },
    }
}

/// 探测本机 `jadx` / `jadx-gui` 可用状态与版本号（带代次校验防并发覆盖）。
#[tauri::command]
pub async fn detect_jadx(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    force: Option<bool>,
) -> Result<JadxStatus, String> {
    let is_force = force.unwrap_or(false);
    if !is_force && let Some(cached) = apk_state.jadx_cache.read().await.clone() {
        return Ok(cached);
    }
    if is_force {
        *apk_state.java_home_cache.write().await = None;
    }
    let my_gen = apk_state.jadx_cache_gen.load(Ordering::SeqCst);
    let custom = apk_state.custom_jadx_path.read().await.clone();
    let java_home = resolve_java_home_cached(&apk_state).await;
    let status = probe_jadx_status(custom.as_deref(), java_home.as_deref()).await;
    let mut cache_guard = apk_state.jadx_cache.write().await;
    if apk_state.jadx_cache_gen.load(Ordering::SeqCst) == my_gen {
        *cache_guard = Some(status.clone());
    }
    Ok(status)
}

/// 设置或清空用户自定义 `jadx` 路径，立即失效旧缓存；仅当 `probe` 为 `true`（默认）时立即启动探测。
#[tauri::command]
pub async fn set_jadx_path(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    path: String,
    probe: Option<bool>,
) -> Result<JadxStatus, String> {
    let trimmed = path.trim().to_string();
    let val = (!trimmed.is_empty()).then_some(trimmed);
    *apk_state.custom_jadx_path.write().await = val.clone();
    *apk_state.java_home_cache.write().await = None;
    let my_gen = {
        let mut cache_guard = apk_state.jadx_cache.write().await;
        let next_gen = apk_state.jadx_cache_gen.fetch_add(1, Ordering::SeqCst) + 1;
        *cache_guard = None;
        next_gen
    };
    if !probe.unwrap_or(true) {
        return Ok(JadxStatus {
            available: false,
            path: None,
            gui_path: None,
            version: None,
            source: "none".to_string(),
            error: None,
        });
    }
    let java_home = resolve_java_home_cached(&apk_state).await;
    let status = probe_jadx_status(val.as_deref(), java_home.as_deref()).await;
    let mut cache_guard = apk_state.jadx_cache.write().await;
    if apk_state.jadx_cache_gen.load(Ordering::SeqCst) == my_gen {
        *cache_guard = Some(status.clone());
    }
    Ok(status)
}

/// 在 Windows 取消/超时 `jadx.bat` 时异步强杀整棵子进程树，避免阻塞 Tokio worker 或残留 `java.exe` 孤儿进程。
#[cfg(target_os = "windows")]
pub(super) async fn terminate_windows_process_tree(pid: Option<u32>) {
    let Some(p) = pid else {
        return;
    };
    let mut cmd = Command::new("taskkill");
    cmd.args(["/PID", &p.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    configure_background_command(&mut cmd);
    cmd.kill_on_drop(true);
    let _ = tokio::time::timeout(Duration::from_secs(2), cmd.status()).await;
}

/// 在本机 `jadx-gui` 中分离打开当前会话对应的 APK / AAB / DEX 文件。
#[tauri::command]
pub async fn apk_open_in_jadx_gui(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    session_id: String,
) -> Result<(), String> {
    let session = get_session_entry(&apk_state, &session_id).await?;
    let custom = apk_state.custom_jadx_path.read().await.clone();
    let (_, _, gui_opt) = resolve_jadx_with_gui_async(custom)
        .await
        .ok_or_else(|| "ERR_CODE:JADX_NOT_FOUND".to_string())?;
    let gui_bin = gui_opt.ok_or_else(|| "jadx-gui executable not found".to_string())?;
    let java_home = resolve_java_home_cached(&apk_state).await;
    let apk_str = session.apk_path.to_string_lossy().to_string();

    let mut async_cmd = tokio::process::Command::from(build_std_jadx_process(
        &gui_bin,
        &[&apk_str],
        java_home.as_deref(),
    )?);
    crate::restore_host_xdg_env(&mut async_cmd);
    async_cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = async_cmd
        .spawn()
        .map_err(|e| format!("Failed to launch jadx-gui: {e}"))?;
    // 持有临时目录引用直至外部 jadx-gui 进程退出，防止关会话提前删除设备拉取的 APK
    let temp_dir_keep = session._temp_dir.clone();
    tokio::spawn(async move {
        let _ = child.wait().await;
        if let Some(td) = temp_dir_keep {
            let _ = tokio::task::spawn_blocking(move || drop(td)).await;
        }
    });
    Ok(())
}
