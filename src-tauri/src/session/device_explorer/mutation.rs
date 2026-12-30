//! 设备端目录创建与文件/目录删除命令子模块。

use super::*;

/// 删除设备端存在的可选辅助文件（如 `SharedPreferences` 的 `.xml.bak` 备份）；
/// 构造可同时兼容 `run-as` 与普通 `sh` 的幂等删除命令（`rm -f` 是单可执行文件且文件不存在时返回 0）。
pub(super) fn build_remove_file_if_exists_cmd(norm_path: &str) -> String {
    format!("rm -f {}", shell_single_quote(norm_path))
}

/// 删除设备端指定路径文件（若存在则静默移除；不存在视为成功），
/// 支持与读写一致的 Root 回退链路，避免 `.bak` 残留导致 Android 启动时静默回滚旧配置。
pub(in crate::session) async fn remove_device_file_if_exists_internal(
    state: &AppState,
    serial: &str,
    remote_path: &str,
    run_as_pkg: Option<String>,
) -> Result<(), String> {
    if !is_valid_serial(serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }
    let explicit_pkg = validate_optional_run_as(run_as_pkg)?;
    let norm_path = normalize_and_validate_device_path(remote_path)?;
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let direct_cmd = build_remove_file_if_exists_cmd(&norm_path);
    if let Some(ref run_as_target) = resolve_run_as_target(explicit_pkg, &norm_path) {
        let cmd = wrap_shell_cmd(direct_cmd.clone(), Some(run_as_target));
        match run_shell_mutation(state, &adb, serial, &cmd, Duration::from_secs(8)).await {
            Ok(()) => Ok(()),
            Err(err) => {
                if is_run_as_fallback_err(&err) {
                    run_shell_mutation(state, &adb, serial, &direct_cmd, Duration::from_secs(8))
                        .await
                        .map_err(|_| format_run_as_error(err, Some(&run_as_target.package)))
                } else {
                    Err(format_run_as_error(err, Some(&run_as_target.package)))
                }
            }
        }
    } else {
        run_shell_mutation(state, &adb, serial, &direct_cmd, Duration::from_secs(8)).await
    }
}

pub(super) const LEGACY_OK_MARKER: &str = "__LC_OK__";
pub(super) const LEGACY_ERR_MARKER: &str = "__LC_ERR__";

/// 解析旧版 legacy `adb shell` 附带退出哨兵的输出，避免非 `shell_v2` 环境吞掉失败退出码。
pub(super) fn parse_legacy_mutation_output(output: &str) -> Result<(), String> {
    let trimmed = output.trim_end();
    if trimmed.ends_with(LEGACY_OK_MARKER) {
        return Ok(());
    }
    let clean = trimmed
        .strip_suffix(LEGACY_ERR_MARKER)
        .unwrap_or(trimmed)
        .trim();
    if clean.is_empty() {
        Err("Remote command failed".to_string())
    } else {
        Err(clean.to_string())
    }
}

/// 执行设备端变更命令（`mkdir`/`rm`）：支持 `shell -T` 时直接校验真实退出码，
/// 旧版 legacy shell 则附加哨兵标记准确识别失败，确保 `run-as` 回退链路可靠生效。
pub(super) async fn run_shell_mutation(
    state: &AppState,
    adb: &Path,
    serial: &str,
    cmd: &str,
    timeout: Duration,
) -> Result<(), String> {
    let use_shell_t = is_shell_t_binary_safe_cached(state, adb, serial).await;
    if use_shell_t {
        run_adb_capture_timeout(adb, &["-s", serial, "shell", "-T", cmd], timeout).await?;
        Ok(())
    } else {
        let wrapped = format!("({cmd}) && echo '{LEGACY_OK_MARKER}' || echo '{LEGACY_ERR_MARKER}'");
        let out = run_adb_capture_timeout(adb, &["-s", serial, "shell", &wrapped], timeout).await?;
        parse_legacy_mutation_output(&out)
    }
}

/// 在设备端创建目录（`mkdir -p --`；自动推断 `run-as` 失败时支持直连回退）。
#[tauri::command]
pub async fn adb_fs_mkdir(
    state: tauri::State<'_, AppState>,
    serial: String,
    remote_path: String,
    run_as_pkg: Option<String>,
) -> Result<(), String> {
    use crate::session::driver::{DevicePlatformDriver, FsOptions, PlatformDriver};
    let (drv, id) = PlatformDriver::resolve(&state, &serial)?;
    drv.fs_mkdir(
        &state,
        &id,
        &remote_path,
        FsOptions {
            run_as_pkg: run_as_pkg.as_deref(),
        },
    )
    .await
}

/// Android（ADB）创建目录实现（供 `AndroidDeviceDriver::fs_mkdir` 统一调用）。
pub(in crate::session) async fn android_fs_mkdir(
    state: &AppState,
    serial: &str,
    remote_path: &str,
    run_as_pkg: Option<&str>,
) -> Result<(), String> {
    let explicit_pkg = validate_optional_run_as(run_as_pkg.map(str::to_string))?;
    let has_explicit = explicit_pkg.is_some();
    let norm_path = normalize_and_validate_device_path(remote_path)?;
    let target = resolve_run_as_target(explicit_pkg, &norm_path);
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let direct_cmd = format!("mkdir -p {}", shell_single_quote(&norm_path));
    if let Some(ref run_as_target) = target {
        let cmd = wrap_shell_cmd(direct_cmd.clone(), Some(run_as_target));
        match run_shell_mutation(state, &adb, serial, &cmd, Duration::from_secs(10)).await {
            Ok(()) => Ok(()),
            Err(err) => {
                if !has_explicit && is_run_as_fallback_err(&err) {
                    if run_shell_mutation(state, &adb, serial, &direct_cmd, Duration::from_secs(10))
                        .await
                        .is_ok()
                    {
                        return Ok(());
                    }
                    if let Some(su_mode) = state.get_android_su_mode(&adb, serial).await {
                        let su_cmd = wrap_su_command(&direct_cmd, su_mode);
                        if run_shell_mutation(state, &adb, serial, &su_cmd, Duration::from_secs(10))
                            .await
                            .is_ok()
                        {
                            return Ok(());
                        }
                    }
                }
                Err(format_run_as_error(err, Some(&run_as_target.package)))
            }
        }
    } else {
        run_shell_mutation(state, &adb, serial, &direct_cmd, Duration::from_secs(10)).await
    }
}

/// 构造安全的设备端重命名命令：同时校验 `[ ! -e ]` 与 `[ ! -L ]` 防止覆写已有文件或悬空软链；
/// 仅大小写不同时额外放行 `[ from -ef to ]` 以兼容 `/sdcard` 等大小写不敏感文件系统。
pub(super) fn build_rename_cmd(from_path: &str, to_path: &str) -> String {
    let q_from = shell_single_quote(from_path);
    let q_to = shell_single_quote(to_path);
    if from_path.eq_ignore_ascii_case(to_path) {
        format!(
            "([ ! -e {q_to} ] && [ ! -L {q_to} ] || [ {q_from} -ef {q_to} ]) && mv {q_from} {q_to}"
        )
    } else {
        format!("[ ! -e {q_to} ] && [ ! -L {q_to} ] && mv {q_from} {q_to}")
    }
}

/// 构造在 `run-as` 沙盒身份下执行的完整重命名命令，用 `sh -c` 包裹复合 `&&` 避免 `mv` 逃逸回 `shell` 身份。
pub(super) fn build_run_as_rename_cmd(
    target: &RunAsTarget,
    from_path: &str,
    to_path: &str,
) -> String {
    let inner = build_rename_cmd(from_path, to_path);
    format!(
        "{} sh -c {}",
        run_as_prefix(target),
        shell_single_quote(&inner)
    )
}

/// 重命名设备端文件或目录（拒绝覆盖已有目标、受保护根目录与移动到自身子路径）。
#[tauri::command]
pub async fn adb_fs_rename(
    state: tauri::State<'_, AppState>,
    serial: String,
    from_path: String,
    to_path: String,
    run_as_pkg: Option<String>,
) -> Result<(), String> {
    use crate::session::driver::{DevicePlatformDriver, FsOptions, PlatformDriver};
    let (drv, id) = PlatformDriver::resolve(&state, &serial)?;
    drv.fs_rename(
        &state,
        &id,
        &from_path,
        &to_path,
        FsOptions {
            run_as_pkg: run_as_pkg.as_deref(),
        },
    )
    .await
}

/// Android（ADB）重命名实现（供 `AndroidDeviceDriver::fs_rename` 统一调用）。
pub(in crate::session) async fn android_fs_rename(
    state: &AppState,
    serial: &str,
    from_path: &str,
    to_path: &str,
    run_as_pkg: Option<&str>,
) -> Result<(), String> {
    let explicit_pkg = validate_optional_run_as(run_as_pkg.map(str::to_string))?;
    let has_explicit = explicit_pkg.is_some();
    let norm_from = normalize_and_validate_device_path(from_path)?;
    let norm_to = normalize_and_validate_device_path(to_path)?;
    if norm_from == norm_to {
        return Err("Source and destination paths are identical".to_string());
    }
    if is_protected_device_path(&norm_from) || is_protected_device_path(&norm_to) {
        return Err(format!("Refusing to rename protected path: {norm_from}"));
    }
    if norm_to.starts_with(&format!("{norm_from}/")) {
        return Err("Cannot move a directory into itself".to_string());
    }
    let from_target = resolve_run_as_target(explicit_pkg.clone(), &norm_from);
    let to_target = resolve_run_as_target(explicit_pkg, &norm_to);
    if !has_explicit && from_target != to_target {
        return Err("Cannot rename across different app sandboxes".to_string());
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let direct_cmd = build_rename_cmd(&norm_from, &norm_to);
    if let Some(ref run_as_target) = from_target {
        let cmd = build_run_as_rename_cmd(run_as_target, &norm_from, &norm_to);
        match run_shell_mutation(state, &adb, serial, &cmd, Duration::from_secs(10)).await {
            Ok(()) => Ok(()),
            Err(err) => {
                if !has_explicit && is_run_as_fallback_err(&err) {
                    if run_shell_mutation(state, &adb, serial, &direct_cmd, Duration::from_secs(10))
                        .await
                        .is_ok()
                    {
                        return Ok(());
                    }
                    if let Some(su_mode) = state.get_android_su_mode(&adb, serial).await {
                        let su_cmd = wrap_su_command(&direct_cmd, su_mode);
                        if run_shell_mutation(state, &adb, serial, &su_cmd, Duration::from_secs(10))
                            .await
                            .is_ok()
                        {
                            return Ok(());
                        }
                    }
                }
                Err(format_run_as_error(err, Some(&run_as_target.package)))
            }
        }
    } else {
        run_shell_mutation(state, &adb, serial, &direct_cmd, Duration::from_secs(10)).await
    }
}

/// 删除设备端文件或目录（内置系统根目录与多用户沙盒根目录保护黑名单；支持直连回退）。
#[tauri::command]
pub async fn adb_fs_delete(
    state: tauri::State<'_, AppState>,
    serial: String,
    remote_path: String,
    is_dir: bool,
    run_as_pkg: Option<String>,
) -> Result<(), String> {
    use crate::session::driver::{DevicePlatformDriver, FsOptions, PlatformDriver};
    let (drv, id) = PlatformDriver::resolve(&state, &serial)?;
    drv.fs_delete(
        &state,
        &id,
        &remote_path,
        is_dir,
        FsOptions {
            run_as_pkg: run_as_pkg.as_deref(),
        },
    )
    .await
}

/// Android（ADB）删除文件或目录实现（供 `AndroidDeviceDriver::fs_delete` 统一调用）。
pub(in crate::session) async fn android_fs_delete(
    state: &AppState,
    serial: &str,
    remote_path: &str,
    is_dir: bool,
    run_as_pkg: Option<&str>,
) -> Result<(), String> {
    let explicit_pkg = validate_optional_run_as(run_as_pkg.map(str::to_string))?;
    let has_explicit = explicit_pkg.is_some();
    let norm_path = normalize_and_validate_device_path(remote_path)?;
    let target = resolve_run_as_target(explicit_pkg, &norm_path);
    if is_protected_device_path(&norm_path) {
        return Err(format!("Refusing to delete protected path: {norm_path}"));
    }
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    let rm_flag = if is_dir { "-rf" } else { "-f" };
    let direct_cmd = format!("rm {rm_flag} {}", shell_single_quote(&norm_path));
    if let Some(ref run_as_target) = target {
        let cmd = wrap_shell_cmd(direct_cmd.clone(), Some(run_as_target));
        match run_shell_mutation(state, &adb, serial, &cmd, Duration::from_secs(15)).await {
            Ok(()) => Ok(()),
            Err(err) => {
                if !has_explicit && is_run_as_fallback_err(&err) {
                    if run_shell_mutation(state, &adb, serial, &direct_cmd, Duration::from_secs(15))
                        .await
                        .is_ok()
                    {
                        return Ok(());
                    }
                    if let Some(su_mode) = state.get_android_su_mode(&adb, serial).await {
                        let su_cmd = wrap_su_command(&direct_cmd, su_mode);
                        if run_shell_mutation(state, &adb, serial, &su_cmd, Duration::from_secs(15))
                            .await
                            .is_ok()
                        {
                            return Ok(());
                        }
                    }
                }
                Err(format_run_as_error(err, Some(&run_as_target.package)))
            }
        }
    } else {
        run_shell_mutation(state, &adb, serial, &direct_cmd, Duration::from_secs(15)).await
    }
}
