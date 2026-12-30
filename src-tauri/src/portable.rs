//! 绿色便携模式数据目录探测、Linux AppImage/XDG 环境隔离与外部链接白名单校验模块。

/// 解析当前应用可执行文件所在基目录（用于探测绿色便携目录、托盘配置与便携内置 ADB）。
///
/// Linux AppImage 运行时 `/proc/self/exe` 指向只读 FUSE 挂载点 `/tmp/.mount_...`，
/// 优先读取 `APPIMAGE` 环境变量指向的真实 `.AppImage` 所在父目录，再回退 `current_exe().parent()`。
pub(crate) fn resolve_app_base_dir() -> Option<std::path::PathBuf> {
    #[cfg(target_os = "linux")]
    if let Some(appimage) = std::env::var_os("APPIMAGE")
        && !appimage.is_empty()
    {
        let raw = std::path::PathBuf::from(appimage);
        // 规范化为绝对路径，避免相对 `APPIMAGE` 路径导致后续 `XDG_*_HOME` 变成相对路径被 freedesktop 忽略
        let abs = std::fs::canonicalize(&raw).unwrap_or_else(|_| {
            if raw.is_relative() {
                std::env::current_dir()
                    .map(|cwd| cwd.join(&raw))
                    .unwrap_or(raw)
            } else {
                raw
            }
        });
        if abs.exists()
            && let Some(parent) = abs.parent()
            && !parent.as_os_str().is_empty()
        {
            return Some(parent.to_path_buf());
        }
    }
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(std::path::Path::to_path_buf))
}

/// 判断可执行文件所在目录是否启用了绿色便携模式（Portable Mode）。
/// 当同级目录存在 `portable` / `portable.flag` / `portable.txt` 文件或已存在 `data/` 目录时，
/// 返回 `Some(<exe_dir>/data)` 作为 WebView 数据目录，使配置与工作区随绿色目录迁移。
pub(crate) fn resolve_portable_data_dir(exe_dir: &std::path::Path) -> Option<std::path::PathBuf> {
    let has_marker = ["portable", "portable.flag", "portable.txt"]
        .iter()
        .any(|name| exe_dir.join(name).is_file());
    let data_dir = exe_dir.join("data");
    if has_marker || data_dir.is_dir() {
        Some(data_dir)
    } else {
        None
    }
}

/// Linux 便携模式启用前保存的原始 `XDG_*` 环境变量快照，供启动外部编辑器 / `scrcpy` 等子进程前还原。
#[cfg(target_os = "linux")]
static ORIGINAL_LINUX_XDG_ENV: std::sync::OnceLock<
    [(&'static str, Option<std::ffi::OsString>); 3],
> = std::sync::OnceLock::new();

/// 返回当前是否处于 Linux 便携模式且已接管 `XDG_*` 环境变量。
#[allow(dead_code)]
pub(crate) fn is_linux_portable_xdg_active() -> bool {
    #[cfg(target_os = "linux")]
    {
        ORIGINAL_LINUX_XDG_ENV.get().is_some()
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Linux 下检测当前进程是否仍为单线程（读取 `/proc/self/task` 条目数 == 1），
/// 防止动态库 `.init_array` 构造器已拉起后台线程时调用 `std::env::set_var` 触发未定义行为。
#[cfg(target_os = "linux")]
fn is_linux_single_threaded() -> bool {
    std::fs::read_dir("/proc/self/task")
        .ok()
        .map(|rd| rd.take(2).count() == 1)
        .unwrap_or(false)
}

/// Linux 便携模式环境初始化：Tauri v2 / WebKitGTK 会忽略 `WebviewWindowBuilder::data_directory`，
/// 因此必须在 `run()` 入口、任何 Tauri/Tokio/GTK 线程启动前的单线程阶段重定向 XDG 数据、配置与缓存目录。
#[cfg(target_os = "linux")]
pub(crate) fn init_linux_portable_xdg_dirs() {
    let Some(data_dir) = resolve_app_base_dir().and_then(|dir| resolve_portable_data_dir(&dir))
    else {
        return;
    };
    if !is_linux_single_threaded() {
        eprintln!(
            "[PORTABLE_WARN] Process is already multi-threaded before init_linux_portable_xdg_dirs; skipping XDG redirection to avoid UB."
        );
        return;
    }
    let share_dir = data_dir.join("share");
    let config_dir = data_dir.join("config");
    let cache_dir = data_dir.join("cache");
    if std::fs::create_dir_all(&share_dir).is_ok()
        && std::fs::create_dir_all(&config_dir).is_ok()
        && std::fs::create_dir_all(&cache_dir).is_ok()
    {
        let _ = ORIGINAL_LINUX_XDG_ENV.set([
            ("XDG_DATA_HOME", std::env::var_os("XDG_DATA_HOME")),
            ("XDG_CONFIG_HOME", std::env::var_os("XDG_CONFIG_HOME")),
            ("XDG_CACHE_HOME", std::env::var_os("XDG_CACHE_HOME")),
        ]);
        // SAFETY: 已通过 `/proc/self/task` 确认当前进程处于单线程阶段。
        unsafe {
            std::env::set_var("XDG_DATA_HOME", &share_dir);
            std::env::set_var("XDG_CONFIG_HOME", &config_dir);
            std::env::set_var("XDG_CACHE_HOME", &cache_dir);
        }
    }
}

/// 校验外部跳转 URL 是否命中官方 GitHub 仓库或官方网站白名单。
pub(crate) fn is_allowed_external_url(raw: &str) -> bool {
    const REPO_URL: &str = "https://github.com/yinshengpan/logcat-studio";
    const REPO_PREFIX: &str = "https://github.com/yinshengpan/logcat-studio/";
    const WEBSITE_URL: &str = "https://logcat.pc.ci";
    const WEBSITE_PREFIX: &str = "https://logcat.pc.ci/";
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains("..")
        || trimmed.contains('\\')
        || trimmed.contains('@')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return false;
    }
    trimmed == REPO_URL
        || trimmed.starts_with(REPO_PREFIX)
        || trimmed == WEBSITE_URL
        || trimmed.starts_with(WEBSITE_PREFIX)
}

/// 校验日志内可点击外链是否为结构合法的 `http` / `https` URL（支持 `#fragment`、端口与 IPv6），
/// 拒绝危险协议、空 host、userinfo（`user@host` 钓鱼欺骗）、反斜杠、空白与控制字符。
pub(crate) fn is_allowed_http_url(raw: &str) -> bool {
    const MAX_LOG_URL_LEN: usize = 4096;
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_LOG_URL_LEN
        || trimmed.starts_with('-')
        || trimmed.contains('\\')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return false;
    }
    let rest = if trimmed
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
    {
        &trimmed[8..]
    } else if trimmed
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
    {
        &trimmed[7..]
    } else {
        return false;
    };
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    if let Some(after_open) = authority.strip_prefix('[') {
        let Some((ipv6, tail)) = after_open.split_once(']') else {
            return false;
        };
        if ipv6.is_empty()
            || !ipv6
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
        {
            return false;
        }
        if let Some(port_str) = tail.strip_prefix(':') {
            return !port_str.is_empty()
                && port_str.len() <= 5
                && port_str.bytes().all(|b| b.is_ascii_digit())
                && port_str.parse::<u16>().is_ok_and(|p| p > 0);
        }
        return tail.is_empty();
    }
    let (host, port_opt) = match authority.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if host.is_empty()
        || host.contains('[')
        || host.contains(']')
        || host.starts_with('.')
        || host.ends_with('.')
    {
        return false;
    }
    if let Some(port_str) = port_opt
        && (port_str.is_empty()
            || port_str.len() > 5
            || !port_str.bytes().all(|b| b.is_ascii_digit())
            || !port_str.parse::<u16>().is_ok_and(|p| p > 0))
    {
        return false;
    }
    true
}

/// Linux 便携模式下使用还原宿主 `XDG_*` 环境的 `xdg-open` 启动外部目标（URL 或目录），
/// 并在后台回收子进程，避免污染用户宿主配置或留下僵尸进程。
#[cfg(target_os = "linux")]
pub(crate) fn spawn_linux_xdg_open(target: &std::ffi::OsStr) -> Result<(), String> {
    let mut cmd = tokio::process::Command::new("xdg-open");
    cmd.arg(target)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    restore_host_xdg_env(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to launch xdg-open: {e}"))?;
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(())
}

/// 使用系统默认浏览器打开受白名单约束的外部链接（仅限 `main` 窗口调用）；
/// 在 Linux 便携模式下使用还原宿主 `XDG_*` 环境的 `xdg-open` 拉起，避免污染用户浏览器 Profile 与缓存。
#[tauri::command]
pub(crate) async fn open_external_url(
    window: tauri::Window,
    app: tauri::AppHandle,
    url: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("External links can only be opened from the main window".to_string());
    }
    let trimmed = url.trim().to_string();
    if !is_allowed_external_url(&trimmed) {
        return Err("URL is not in allowed external link whitelist".to_string());
    }
    #[cfg(target_os = "linux")]
    if is_linux_portable_xdg_active() {
        return spawn_linux_xdg_open(std::ffi::OsStr::new(&trimmed));
    }
    tokio::task::spawn_blocking(move || {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(&trimmed, None::<&str>)
            .map_err(|e| format!("Failed to open URL: {e}"))
    })
    .await
    .map_err(|e| format!("Open URL task failed: {e}"))?
}

/// 使用系统默认浏览器打开日志正文中的 `http` / `https` 链接（仅限 `main` 窗口调用）；
/// 与官方固定链接白名单 `open_external_url` 隔离，兼容 Linux 便携模式 `XDG_*` 还原。
#[tauri::command]
pub(crate) async fn open_log_url(
    window: tauri::Window,
    app: tauri::AppHandle,
    url: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Log links can only be opened from the main window".to_string());
    }
    let trimmed = url.trim().to_string();
    if !is_allowed_http_url(&trimmed) {
        return Err("URL must be a valid http or https link".to_string());
    }
    #[cfg(target_os = "linux")]
    if is_linux_portable_xdg_active() {
        return spawn_linux_xdg_open(std::ffi::OsStr::new(&trimmed));
    }
    tokio::task::spawn_blocking(move || {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(&trimmed, None::<&str>)
            .map_err(|e| format!("Failed to open URL: {e}"))
    })
    .await
    .map_err(|e| format!("Open URL task failed: {e}"))?
}

/// 在启动外部用户进程（如外部编辑器、`scrcpy`）前还原 Linux 便携模式改写的 `XDG_*` 环境变量。
/// 非 Linux 或非便携模式下为空操作。
pub(crate) fn restore_host_xdg_env(cmd: &mut tokio::process::Command) {
    #[cfg(target_os = "linux")]
    if let Some(orig) = ORIGINAL_LINUX_XDG_ENV.get() {
        for (key, val) in orig {
            match val {
                Some(v) => {
                    cmd.env(key, v);
                }
                None => {
                    cmd.env_remove(key);
                }
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = cmd;
}

/// 返回 Linux 便携模式改写前的原始 `XDG_CONFIG_HOME`（若未改写则返回当前环境变量），供 KDE 代理等宿主机探测使用。
#[cfg(target_os = "linux")]
pub(crate) fn original_linux_xdg_config_home() -> Option<std::path::PathBuf> {
    if let Some(orig) = ORIGINAL_LINUX_XDG_ENV.get() {
        for (key, val) in orig {
            if *key == "XDG_CONFIG_HOME" {
                return val.as_ref().map(std::path::PathBuf::from);
            }
        }
        return None;
    }
    std::env::var_os("XDG_CONFIG_HOME").map(std::path::PathBuf::from)
}

/// Linux NVIDIA 专有驱动 + WebKitGTK 4.1 易出现 DMABUF/GBM 白屏或崩溃，在单线程初始化阶段按需自动注入规避环境变量。
#[cfg(target_os = "linux")]
pub(crate) fn init_linux_webkit_env() {
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_some() {
        return;
    }
    if std::path::Path::new("/proc/driver/nvidia/version").exists() && is_linux_single_threaded() {
        // SAFETY: 已通过 `/proc/self/task` 确认当前进程处于单线程阶段。
        unsafe {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
    }
}

/// 带短退避重试的原子文件重命名（兼容 Windows Defender / 搜索索引器瞬时共享锁）。
pub(crate) fn atomic_rename_with_retry(
    from: &std::path::Path,
    to: &std::path::Path,
) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..3u64 {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if cfg!(target_os = "windows") && attempt < 2 {
                    std::thread::sleep(std::time::Duration::from_millis(50 * (attempt + 1)));
                } else if !cfg!(target_os = "windows") {
                    break;
                }
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("rename failed")))
}

/// 进程内缓存的绿色便携数据目录探测结果（仅在首次调用时访问磁盘，避免在 Tokio worker / UI 线程重复 stat）。
/// Linux 下与 `is_linux_portable_xdg_active()` 联动，防止动态库构造器提前起线程时 WebView 与后端数据目录分裂。
pub(crate) fn cached_portable_data_dir() -> Option<std::path::PathBuf> {
    static CACHED: std::sync::OnceLock<Option<std::path::PathBuf>> = std::sync::OnceLock::new();
    CACHED
        .get_or_init(|| {
            #[cfg(target_os = "linux")]
            if !is_linux_portable_xdg_active() {
                return None;
            }
            let dir =
                resolve_app_base_dir().and_then(|exe_dir| resolve_portable_data_dir(&exe_dir))?;
            if std::fs::create_dir_all(&dir).is_ok() {
                Some(dir)
            } else {
                None
            }
        })
        .clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试 `resolve_portable_data_dir` 在无标记、有标记文件及存在 `data/` 目录三种情况下的行为。
    #[test]
    fn test_resolve_portable_data_dir() {
        let tmp =
            std::env::temp_dir().join(format!("logcat_studio_portable_dir_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        assert_eq!(resolve_portable_data_dir(&tmp), None);

        let flag = tmp.join("portable.flag");
        std::fs::write(&flag, b"").unwrap();
        assert_eq!(resolve_portable_data_dir(&tmp), Some(tmp.join("data")));

        std::fs::remove_file(&flag).unwrap();
        let data_dir = tmp.join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        assert_eq!(resolve_portable_data_dir(&tmp), Some(data_dir));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 测试外部链接白名单校验（仅放行官方 GitHub 仓库、官方网站及对应子路径，拒绝其他域名或控制字符/参数注入）。
    #[test]
    fn test_is_allowed_external_url() {
        assert!(is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio"
        ));
        assert!(is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio/releases/tag/v0.7.0"
        ));
        assert!(is_allowed_external_url("https://logcat.pc.ci"));
        assert!(is_allowed_external_url("https://logcat.pc.ci/#download"));
        assert!(!is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio-evil"
        ));
        assert!(!is_allowed_external_url("https://logcat.pc.ci.evil.com"));
        assert!(!is_allowed_external_url("https://logcat.pc.ci@evil.com"));
        assert!(!is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio/../../other"
        ));
        assert!(!is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio\\foo"
        ));
        assert!(!is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio/@evil"
        ));
        assert!(!is_allowed_external_url("http://logcat.pc.ci"));
        assert!(!is_allowed_external_url("https://example.com"));
        assert!(!is_allowed_external_url("file:///etc/passwd"));
        assert!(!is_allowed_external_url("--help"));
        assert!(!is_allowed_external_url(
            "https://github.com/yinshengpan/logcat-studio\nfoo"
        ));
    }

    /// 测试日志内 `http` / `https` 链接安全校验（支持 fragment/端口/IPv6/path 中 `@`，拒绝危险协议/userinfo 钓鱼/控制字符）。
    #[test]
    fn test_is_allowed_http_url() {
        assert!(is_allowed_http_url(
            "https://images.tuyaeu.com/smart/icon/bay17289578568037AkA/6038022cf613f34bda3a388ff90c8b8b.png"
        ));
        assert!(is_allowed_http_url("http://localhost:8080/api/v1?a=1#top"));
        assert!(is_allowed_http_url("http://[::1]:3000/health"));
        assert!(is_allowed_http_url(
            "https://cdn.jsdelivr.net/npm/@scope/pkg@1.0.0/index.js"
        ));
        assert!(is_allowed_http_url("HTTPS://EXAMPLE.COM/path"));
        assert!(!is_allowed_http_url(""));
        assert!(!is_allowed_http_url("https://"));
        assert!(!is_allowed_http_url("https:///path"));
        assert!(!is_allowed_http_url("https://trusted.com@evil.com/path"));
        assert!(!is_allowed_http_url("https://example.com:99999/"));
        assert!(!is_allowed_http_url("https://example.com:0/"));
        assert!(!is_allowed_http_url("https://example.com:abc/"));
        assert!(!is_allowed_http_url("https://[::1/bad"));
        assert!(!is_allowed_http_url("file:///etc/passwd"));
        assert!(!is_allowed_http_url("javascript:alert(1)"));
        assert!(!is_allowed_http_url("data:text/html,hi"));
        assert!(!is_allowed_http_url("--help"));
        assert!(!is_allowed_http_url("https://example.com\\bad"));
        assert!(!is_allowed_http_url("https://example.com/a b"));
        assert!(!is_allowed_http_url("https://example.com/\nfoo"));
        // 多字节 UTF-8 前缀边界不得 panic（例如总字节数 >= 8 但第 7/8 字节落在字符内部）
        assert!(!is_allowed_http_url("你好世界"));
        assert!(is_allowed_http_url("https://example.com/路径?k=值"));
        let too_long = format!("https://example.com/{}", "a".repeat(4096));
        assert!(!is_allowed_http_url(&too_long));
    }
}
