//! ADB 工具箱应用包管理命令（列表、标签解析、详情、时间戳、安装/卸载、提取 APK、打开系统设置）。

use super::super::*;
use super::parsers::{
    check_am_start_output, parse_package_info, parse_package_timestamps,
    parse_pm_list_packages_with_paths, pick_base_apk_path,
};
use crate::adb::run_adb_raw_timeout;
use crate::apk_label::{AxmlLabel, parse_axml_app_label, resolve_arsc_string};
use crate::models::{AdbPackageInfo, AdbPackageTimestamps};

/// 列出设备已安装包名（`include_system` 为 `false` 时仅返回第三方应用 `-3`），并缓存 APK 路径。
#[tauri::command]
pub async fn adb_list_packages(
    state: tauri::State<'_, AppState>,
    serial: String,
    include_system: bool,
) -> Result<Vec<String>, String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let args: Vec<&str> = if include_system {
        vec!["-s", &serial, "shell", "pm", "list", "packages", "-f"]
    } else {
        vec!["-s", &serial, "shell", "pm", "list", "packages", "-3", "-f"]
    };
    let out = run_adb_capture_timeout(&adb, &args, Duration::from_secs(15)).await?;
    let pairs = parse_pm_list_packages_with_paths(&out);
    {
        let mut cache = state.adb.pkg_apk_cache.lock().await;
        if cache.len() > 4096 {
            cache.clear();
        }
        for (pkg, apk) in &pairs {
            if !apk.is_empty() {
                cache.insert((serial.clone(), pkg.clone()), apk.clone());
            }
        }
    }
    Ok(pairs.into_iter().map(|(pkg, _)| pkg).collect())
}

/// APK 内部条目的提取参数（避免多参数函数触发 clippy 告警并保持语义清晰）。
struct ApkEntryRequest<'a> {
    remote_cmd: &'a str,
    timeout: Duration,
    max_bytes: usize,
    use_shell_t: bool,
    expected_magic: [u8; 2],
}

/// APK 内部条目的拉取与解析结果：严格区分“确认无此标签（可负缓存）”与“瞬态 ADB/传输故障（严禁写负缓存）”。
enum ApkEntryFetch<T> {
    Found(T),
    DefinitiveNone,
    TransientError,
}

/// 单个应用显示名称的提取结果，供上层决定是否写入正/负缓存。
enum LabelFetchResult {
    Found(String),
    DefinitiveNone,
    TransientError,
}

/// 执行二进制提取命令：依据 `use_shell_t` 优先走 `shell -T`（保留独立 stderr 与真实退出码），
/// 失败或未命中预期二进制魔数时回退 `adb exec-out`；若已完整返回合法魔数但解析器返回 `None`（如系统框架引用或无 label），
/// 直接短路返回 `DefinitiveNone` 避免重复拉取高达 64 MB 的 `resources.arsc`。
async fn extract_apk_entry_parsed<T, F>(
    adb: &std::path::Path,
    serial: &str,
    req: ApkEntryRequest<'_>,
    parse: F,
) -> ApkEntryFetch<T>
where
    T: Send + 'static,
    F: Fn(&[u8]) -> Option<T> + Send + Sync + 'static,
{
    let parse = std::sync::Arc::new(parse);
    let expected_magic = req.expected_magic;
    let modes: &[&[&str]] = if req.use_shell_t {
        &[&["shell", "-T"], &["exec-out"]]
    } else {
        &[&["exec-out"]]
    };
    for mode in modes {
        let mut args = Vec::with_capacity(mode.len() + 3);
        args.push("-s");
        args.push(serial);
        args.extend_from_slice(mode);
        args.push(req.remote_cmd);
        match run_adb_raw_timeout(adb, &args, req.timeout, req.max_bytes).await {
            Ok((status, bytes, _, truncated)) => {
                if status.success() && !truncated && !bytes.is_empty() {
                    // 将最大可达 64 MiB 的 AXML/ARSC 二进制解析移至阻塞线程池，避免占满 Tokio async worker
                    let parse_fn = std::sync::Arc::clone(&parse);
                    let Ok((parsed_opt, magic_ok)) = tokio::task::spawn_blocking(move || {
                        let ok = bytes.starts_with(&expected_magic);
                        (parse_fn(&bytes), ok)
                    })
                    .await
                    else {
                        return ApkEntryFetch::TransientError;
                    };
                    if let Some(parsed) = parsed_opt {
                        return ApkEntryFetch::Found(parsed);
                    }
                    // 字节流完整且头部魔数合法，说明传输未被 `\n`->`\r\n` 破坏，无需再走 exec-out 重拉
                    if magic_ok {
                        return ApkEntryFetch::DefinitiveNone;
                    }
                }
            }
            Err(err) => {
                let lower = err.to_ascii_lowercase();
                if lower.contains("timed out")
                    || lower.contains("offline")
                    || lower.contains("not found")
                {
                    return ApkEntryFetch::TransientError;
                }
            }
        }
    }
    ApkEntryFetch::TransientError
}

/// 判断资源 ID 是否归属 Android 系统框架包（`0x01xxxxxx`）：此类资源不在应用自身 `resources.arsc` 中，应直接短路跳过解压。
pub(super) fn is_framework_android_res_id(res_id: u32) -> bool {
    (res_id >> 24) == 0x01
}

/// 从设备 APK 读取并解析单个应用的显示名称（先读 AXML，若为资源引用再读 `resources.arsc`）。
async fn extract_single_app_label(
    adb: &std::path::Path,
    serial: &str,
    apk_path: &str,
    prefer_zh: bool,
    use_shell_t: bool,
) -> LabelFetchResult {
    let quoted_apk = shell_single_quote(apk_path);
    let manifest_cmd = format!("unzip -p {quoted_apk} AndroidManifest.xml");
    let axml_label = match extract_apk_entry_parsed(
        adb,
        serial,
        ApkEntryRequest {
            remote_cmd: &manifest_cmd,
            timeout: Duration::from_secs(6),
            max_bytes: 4 * 1024 * 1024,
            use_shell_t,
            expected_magic: [0x03, 0x00],
        },
        parse_axml_app_label,
    )
    .await
    {
        ApkEntryFetch::Found(v) => v,
        ApkEntryFetch::DefinitiveNone => return LabelFetchResult::DefinitiveNone,
        ApkEntryFetch::TransientError => return LabelFetchResult::TransientError,
    };
    match axml_label {
        AxmlLabel::Literal(text) => LabelFetchResult::Found(text),
        AxmlLabel::ResId(res_id) => {
            if is_framework_android_res_id(res_id) {
                return LabelFetchResult::DefinitiveNone;
            }
            let arsc_cmd = format!("unzip -p {quoted_apk} resources.arsc");
            match extract_apk_entry_parsed(
                adb,
                serial,
                ApkEntryRequest {
                    remote_cmd: &arsc_cmd,
                    timeout: Duration::from_secs(12),
                    max_bytes: 64 * 1024 * 1024,
                    use_shell_t,
                    expected_magic: [0x02, 0x00],
                },
                move |bytes| resolve_arsc_string(bytes, res_id, prefer_zh),
            )
            .await
            {
                ApkEntryFetch::Found(text) => LabelFetchResult::Found(text),
                ApkEntryFetch::DefinitiveNone => LabelFetchResult::DefinitiveNone,
                ApkEntryFetch::TransientError => LabelFetchResult::TransientError,
            }
        }
    }
}

/// 批量解析指定应用的显示名称（优先命中内存缓存，单批最多 32 个、并发度 4）。
#[tauri::command]
pub async fn adb_get_app_labels(
    state: tauri::State<'_, AppState>,
    serial: String,
    packages: Vec<String>,
    prefer_zh: bool,
) -> Result<HashMap<String, String>, String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let mut result: HashMap<String, String> = HashMap::new();
    let mut pending: Vec<(String, Option<String>)> = Vec::new();
    let mut candidates: Vec<(String, Option<String>)> = Vec::new();
    {
        // 先读取并释放 pkg_apk_cache 叶子锁，再按需获取 app_label_cache 锁
        let apk_cache = state.adb.pkg_apk_cache.lock().await;
        for raw_pkg in packages {
            if candidates.len() >= 32 {
                break;
            }
            let pkg = raw_pkg.trim();
            if !is_valid_package_name(pkg) {
                continue;
            }
            if !candidates.iter().any(|(p, _)| p == pkg) {
                let cached_apk = apk_cache.get(&(serial.clone(), pkg.to_string())).cloned();
                candidates.push((pkg.to_string(), cached_apk));
            }
        }
    }
    {
        let label_cache = state.adb.app_label_cache.lock().await;
        for (pkg, cached_apk) in candidates {
            if let Some(ref apk) = cached_apk
                && let Some(cached_entry) =
                    label_cache.get(&(serial.clone(), apk.clone(), prefer_zh))
            {
                // 命中正缓存直接返回，命中负缓存（None）直接跳过不再重复解压 APK
                if let Some(label) = cached_entry {
                    result.insert(pkg, label.clone());
                }
                continue;
            }
            pending.push((pkg, cached_apk));
        }
    }

    if pending.is_empty() {
        return Ok(result);
    }
    if !state.is_android_unzip_available(&adb, &serial).await {
        return Ok(result);
    }

    let use_shell_t = crate::session::is_shell_t_binary_safe_cached(&state, &adb, &serial).await;
    let sem = Arc::new(tokio::sync::Semaphore::new(4));
    let mut join_set = tokio::task::JoinSet::new();
    for (pkg, cached_apk) in pending {
        let adb_c = adb.clone();
        let serial_c = serial.clone();
        let sem_c = sem.clone();
        join_set.spawn(async move {
            let Ok(_permit) = sem_c.acquire_owned().await else {
                return (pkg, None, LabelFetchResult::TransientError);
            };
            let apk = match cached_apk {
                Some(a) => a,
                None => {
                    let out = run_adb_capture_timeout(
                        &adb_c,
                        &["-s", &serial_c, "shell", "pm", "path", &pkg],
                        Duration::from_secs(6),
                    )
                    .await
                    .unwrap_or_default();
                    let Some(a) = pick_base_apk_path(&out) else {
                        return (pkg, None, LabelFetchResult::TransientError);
                    };
                    a
                }
            };
            let label =
                extract_single_app_label(&adb_c, &serial_c, &apk, prefer_zh, use_shell_t).await;
            (pkg, Some(apk), label)
        });
    }

    let mut fresh_apks: Vec<(String, String)> = Vec::new();
    let mut fresh_labels: Vec<(String, Option<String>)> = Vec::new();
    while let Some(Ok((pkg, apk_opt, label_res))) = join_set.join_next().await {
        if let Some(apk) = apk_opt {
            fresh_apks.push((pkg.clone(), apk.clone()));
            match label_res {
                LabelFetchResult::Found(label) => {
                    result.insert(pkg, label.clone());
                    fresh_labels.push((apk, Some(label)));
                }
                LabelFetchResult::DefinitiveNone => {
                    // 仅对确认无 label 或系统框架资源的包写入负缓存；瞬态 ADB/传输失败不写负缓存，便于后续重试恢复
                    fresh_labels.push((apk, None));
                }
                LabelFetchResult::TransientError => {}
            }
        }
    }

    if !fresh_apks.is_empty() {
        let mut apk_cache = state.adb.pkg_apk_cache.lock().await;
        if apk_cache.len() > 4096 {
            apk_cache.clear();
        }
        for (pkg, apk) in fresh_apks {
            apk_cache.insert((serial.clone(), pkg), apk);
        }
    }
    if !fresh_labels.is_empty() {
        let mut label_cache = state.adb.app_label_cache.lock().await;
        if label_cache.len() > 2048 {
            label_cache.clear();
        }
        for (apk, label) in fresh_labels {
            label_cache.insert((serial.clone(), apk, prefer_zh), label);
        }
    }

    Ok(result)
}

/// 快速查询指定应用的版本信息、目标 SDK 与系统应用标记（设备端 grep 过滤，单次往返毫秒级返回）。
#[tauri::command]
pub async fn adb_get_package_info(
    state: tauri::State<'_, AppState>,
    serial: String,
    package_name: String,
    prefer_zh: Option<bool>,
) -> Result<AdbPackageInfo, String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    if !is_valid_package_name(&package_name) {
        return Err(format!("Invalid package name: {package_name}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let q_pkg = shell_single_quote(&package_name);
    let cmd = format!(
        "if command -v grep >/dev/null 2>&1; then dumpsys package {q_pkg} | grep -E 'versionName=|versionCode=|minSdk=|targetSdk=|installerPackageName=|firstInstallTime=|lastUpdateTime=|User [0-9]+:|flags=\\[|pkgFlags=\\[' || true; else dumpsys package {q_pkg}; fi"
    );
    let dump = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", &cmd],
        Duration::from_secs(10),
    )
    .await?;
    let cached_apk = state
        .adb
        .pkg_apk_cache
        .lock()
        .await
        .get(&(serial.clone(), package_name.clone()))
        .cloned();
    let cached_app_name = if let Some(apk) = cached_apk {
        let label_cache = state.adb.app_label_cache.lock().await;
        let key_zh = prefer_zh.unwrap_or(true);
        label_cache
            .get(&(serial.clone(), apk, key_zh))
            .and_then(|opt| opt.as_deref())
            .unwrap_or("")
            .to_string()
    } else {
        String::new()
    };
    Ok(parse_package_info(&package_name, &dump, &cached_app_name))
}

/// 批量提取设备已安装应用的首次安装时间与最近更新时间（单次 `dumpsys package packages` 设备端过滤）。
#[tauri::command]
pub async fn adb_get_package_timestamps(
    state: tauri::State<'_, AppState>,
    serial: String,
) -> Result<HashMap<String, AdbPackageTimestamps>, String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    const TIMESTAMPS_SCRIPT: &str = "if command -v grep >/dev/null 2>&1; then dumpsys package packages 2>/dev/null | grep -E '^  Package \\[|firstInstallTime=|lastUpdateTime=|User [0-9]+:' || true; else dumpsys package packages 2>/dev/null; fi";
    let out = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", TIMESTAMPS_SCRIPT],
        Duration::from_secs(15),
    )
    .await?;
    Ok(parse_package_timestamps(&out))
}

/// 安装本地 APK 到指定设备，支持 `-r` 覆盖、`-d` 降级、`-t` testOnly 与 `-g` 自动授权。
#[tauri::command]
pub async fn adb_install_apk(
    state: tauri::State<'_, AppState>,
    serial: String,
    apk_path: String,
    replace: bool,
    allow_downgrade: bool,
    grant_permissions: bool,
    allow_test_only: Option<bool>,
) -> Result<String, String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    let trimmed = apk_path.trim().to_string();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err("Invalid APK path".to_string());
    }
    let is_apk = std::path::Path::new(&trimmed)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("apk"));
    if !is_apk {
        return Err("Selected file must have .apk extension".to_string());
    }
    let path_check = trimmed.clone();
    let is_file = tokio::task::spawn_blocking(move || {
        std::fs::metadata(&path_check)
            .map(|m| m.is_file())
            .unwrap_or(false)
    })
    .await
    .map_err(|e| format!("Failed to stat APK: {e}"))?;
    if !is_file {
        return Err("APK file does not exist".to_string());
    }

    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let sdk_level = if grant_permissions {
        state.get_android_sdk_level(&adb, &serial).await
    } else {
        None
    };
    let mut args: Vec<&str> = vec!["-s", &serial, "install"];
    if replace {
        args.push("-r");
    }
    if allow_downgrade {
        args.push("-d");
    }
    // `pm install -g` 从 Android 6.0 (API 23) 起才受支持，API 21–22 携带会直接报错
    if grant_permissions && !sdk_level.is_some_and(|sdk| sdk < 23) {
        args.push("-g");
    }
    if allow_test_only.unwrap_or(false) {
        args.push("-t");
    }
    args.push(&trimmed);

    let out = crate::session::adb_transfer_local_file_with_ascii_fallback(
        &adb,
        &args,
        args.len() - 1,
        std::path::Path::new(&trimmed),
        Duration::from_secs(120),
        "logcat_studio_inst",
        ".apk",
    )
    .await?;
    if out.contains("Failure") {
        return Err(out.trim().to_string());
    }
    // 清理当前设备缓存，兼容 Android <= 10 覆盖安装复用旧 APK 路径导致应用名陈旧
    {
        let mut apk_cache = state.adb.pkg_apk_cache.lock().await;
        apk_cache.retain(|(s, _), _| s != &serial);
    }
    {
        let mut label_cache = state.adb.app_label_cache.lock().await;
        label_cache.retain(|(s, _, _), _| s != &serial);
    }
    Ok(out.trim().to_string())
}

/// 卸载指定设备上的应用（可选 `-k` 保留数据与缓存）。
#[tauri::command]
pub async fn adb_uninstall_package(
    state: tauri::State<'_, AppState>,
    serial: String,
    package_name: String,
    keep_data: bool,
) -> Result<String, String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    if !is_valid_package_name(&package_name) {
        return Err(format!("Invalid package name: {package_name}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let mut args: Vec<&str> = vec!["-s", &serial, "uninstall"];
    if keep_data {
        args.push("-k");
    }
    args.push(&package_name);
    let out = run_adb_capture_timeout(&adb, &args, Duration::from_secs(30)).await?;
    if out.contains("Failure") {
        return Err(out.trim().to_string());
    }
    let old_apk = state
        .adb
        .pkg_apk_cache
        .lock()
        .await
        .remove(&(serial.clone(), package_name.clone()));
    if let Some(old_apk) = old_apk {
        let mut label_cache = state.adb.app_label_cache.lock().await;
        label_cache.retain(|(s, apk, _), _| !(s == &serial && apk == &old_apk));
    }
    Ok(out.trim().to_string())
}

/// 从设备提取指定应用的 Base APK 到本地 `.apk` 文件（Windows 非 ASCII 路径自动走临时目录兜底）。
#[tauri::command]
pub async fn adb_pull_apk(
    state: tauri::State<'_, AppState>,
    serial: String,
    package_name: String,
    save_path: String,
) -> Result<String, String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    if !is_valid_package_name(&package_name) {
        return Err(format!("Invalid package name: {package_name}"));
    }
    let target = save_path.trim().to_string();
    if target.is_empty() || target.starts_with('-') {
        return Err("Invalid APK save path".to_string());
    }
    let has_apk_ext = std::path::Path::new(&target)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("apk"));
    if !has_apk_ext {
        return Err("Save path must end with .apk".to_string());
    }

    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let pm_path = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", "pm", "path", &package_name],
        Duration::from_secs(10),
    )
    .await?;
    let remote_apk = pick_base_apk_path(&pm_path)
        .ok_or_else(|| format!("APK path not found for {package_name}"))?;

    crate::session::adb_pull_file_with_ascii_fallback(
        &adb,
        &serial,
        &remote_apk,
        &target,
        Duration::from_secs(120),
        "logcat_studio_apk",
        ".apk",
    )
    .await?;
    Ok(target)
}

/// 打开指定应用的系统「应用信息」详情页。
#[tauri::command]
pub async fn adb_open_app_settings(
    state: tauri::State<'_, AppState>,
    serial: String,
    package_name: String,
) -> Result<(), String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    if !is_valid_package_name(&package_name) {
        return Err(format!("Invalid package name: {package_name}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let uri = format!("package:{package_name}");
    let out = run_adb_capture_timeout(
        &adb,
        &[
            "-s",
            &serial,
            "shell",
            "am",
            "start",
            "-a",
            "android.settings.APPLICATION_DETAILS_SETTINGS",
            "-d",
            &uri,
        ],
        Duration::from_secs(10),
    )
    .await?;
    check_am_start_output(&out)?;
    Ok(())
}
