//! 设备调试进程控制模块。
//!
//! 提供应用强停、重启、清除数据及运行时权限批量授予/撤销等 ADB 调试操作，
//! 并在命令拼接前对设备序列号、包名与权限名执行严格的格式白名单校验，防止 shell 注入与参数注入。

use super::*;
use std::path::Path;

/// 校验 Android 包名或权限标识符：必须是由点号分隔的 `[A-Za-z0-9_]` 片段，且不以数字或点号开头/结尾。
pub(crate) fn is_valid_package_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && !s.starts_with('.')
        && !s.ends_with('.')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
        && !s.chars().next().is_some_and(|c| c.is_ascii_digit())
}

/// 校验 ADB 设备序列号（如 `emulator-5554`、`192.168.1.5:5555`、`[fe80::1]:5555`），禁止以 `-` 开头以免被识别为选项参数。
pub(crate) fn is_valid_serial(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && !s.starts_with('-')
        && s.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-' | '[' | ']' | '%')
        })
}

/// 通过 `monkey` 触发应用默认的 `LAUNCHER` 入口 Activity 来启动指定包名的应用。
///
/// 使用 `monkey -c android.intent.category.LAUNCHER 1` 可避免先解析具体入口 Activity 名称的额外查询。
/// 若输出包含 `"No activities found"`，说明应用无桌面入口，返回错误。
pub(super) async fn launch_app(
    adb: &std::path::Path,
    serial: &str,
    pkg: &str,
) -> Result<(), String> {
    let out = run_adb_capture(
        adb,
        &[
            "-s",
            serial,
            "shell",
            "monkey",
            "-p",
            pkg,
            "-c",
            "android.intent.category.LAUNCHER",
            "1",
        ],
    )
    .await?;
    if out.contains("No activities found") {
        return Err(format!("No launcher activity found for {pkg}"));
    }
    Ok(())
}

/// 查询设备当前活跃用户 ID（兼容 Android 14+ HSUM / 多用户平板，失败回退 `"0"`）。
async fn resolve_current_android_user(adb: &Path, serial: &str) -> String {
    run_adb_capture_timeout(
        adb,
        &["-s", serial, "shell", "am", "get-current-user"],
        Duration::from_secs(4),
    )
    .await
    .ok()
    .map(|out| out.trim().to_string())
    .filter(|u| !u.is_empty() && u.bytes().all(|b| b.is_ascii_digit()))
    .unwrap_or_else(|| "0".to_string())
}

/// 解析 `dumpsys package` 输出中的运行时权限条目（`perm: granted=true|false`），按指定用户分段筛选以避免跨用户串扰。
fn parse_runtime_permissions_for_user(dump: &str, granted: bool, target_user: &str) -> Vec<String> {
    let mut in_runtime = false;
    let mut saw_user_header = false;
    let mut in_target_user = true;
    let mut out: Vec<String> = Vec::new();
    for line in dump.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("User ")
            && let Some((uid, _)) = rest.split_once(':')
            && !uid.is_empty()
            && uid.bytes().all(|b| b.is_ascii_digit())
        {
            saw_user_header = true;
            in_target_user = uid == target_user;
            in_runtime = false;
            continue;
        }
        if trimmed.ends_with("runtime permissions:") {
            in_runtime = !saw_user_header || in_target_user;
            continue;
        }
        if !in_runtime {
            continue;
        }
        if let Some((name, rest)) = trimmed.split_once(": granted=")
            && name.contains('.')
            && !name.contains(' ')
        {
            let is_granted = rest.starts_with("true");
            if is_granted == granted && !out.iter().any(|p| p == name) {
                out.push(name.to_string());
            }
            continue;
        }
        // 离开缩进的 runtime permissions 区块后立即终止收集，避免误匹配其他段落中的字段
        if !line.starts_with(' ')
            || (!trimmed.is_empty()
                && !trimmed.contains("granted=")
                && !trimmed.contains("runtime permissions"))
        {
            in_runtime = false;
        }
    }
    out
}

/// 解析 `dumpsys package` 输出中 `User 0:` 的运行时权限条目（兼容旧版不含 `User <id>:` 标题的输出）。
#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn parse_runtime_permissions(dump: &str, granted: bool) -> Vec<String> {
    parse_runtime_permissions_for_user(dump, granted, "0")
}

/// 批量权限脚本成功输出标记，供脚本构造与结果统计复用。
const PERM_OK_MARKER: &str = "__PERM_OK__";

/// 构造单次 `adb shell` 批量授予/撤销运行时权限的脚本。
/// 调用前 `pkg` 与每项 `perm` 均已通过 `is_valid_package_name`（仅含 `[A-Za-z0-9_.]`），无注入风险。
/// 末尾追加 `; true` 保证单条系统锁定权限失败不会导致 `adb shell` 返回非零而丢弃整批成功计数。
fn build_batch_permission_script_for_user(
    verb: &str,
    pkg: &str,
    perms: &[String],
    user_id: &str,
) -> String {
    if perms.is_empty() {
        return String::new();
    }
    let body = perms
        .iter()
        .map(|perm| {
            format!(
                "pm {verb} --user {user_id} {pkg} {perm} >/dev/null 2>&1 && echo {PERM_OK_MARKER}"
            )
        })
        .collect::<Vec<_>>()
        .join("; ");
    format!("{body}; true")
}

#[cfg(test)]
fn build_batch_permission_script(verb: &str, pkg: &str, perms: &[String]) -> String {
    build_batch_permission_script_for_user(verb, pkg, perms, "0")
}

/// 统计批量权限脚本输出中成功执行的条目数。
fn count_batch_permission_ok(output: &str) -> usize {
    output
        .lines()
        .filter(|line| line.trim() == PERM_OK_MARKER)
        .count()
}

/// 对设备上的目标应用执行调试操作（强停、重启、清数据、批量授权/撤销权限）。
///
/// - `serial`: 目标 ADB 设备序列号。
/// - `action`: 支持 `"force_stop"`、`"restart"`、`"clear_data"`、`"clear_data_restart"`、
///   `"grant_permissions"`、`"revoke_permissions"`、`"revoke_permissions_restart"`。
/// - `package_name`: 可选包名或 `package:process` 进程名（会自动截取冒号前的包名部分）。
///
/// 权限类操作返回变更的权限数量字符串，其余操作返回清理后的包名。
#[tauri::command]
pub async fn process_debug_action(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    serial: String,
    action: String,
    package_name: Option<String>,
) -> Result<String, String> {
    use super::driver::DevicePlatformDriver;
    let (drv, id) = super::driver::PlatformDriver::resolve(&state, &serial)?;
    drv.process_debug_action(app, &state, &serial, &id, &action, package_name.as_deref())
        .await
}

/// Android 应用进程调试动作实现（供 [`driver::AndroidDeviceDriver`] 分派调用）。
pub(super) async fn android_process_debug_action(
    state: &AppState,
    serial: &str,
    action: &str,
    package_name: Option<&str>,
) -> Result<String, String> {
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    // 日志中的进程名可能带有 `:service` 等后缀，先截断冒号后的进程后缀还原纯包名
    let clean_pkg = package_name
        .map(str::trim)
        .map(|p| p.split(':').next().unwrap_or(p))
        .filter(|p| !p.is_empty());
    // `adb shell` 会在设备端再次解析参数，因此在命令进入 shell 前必须拦截非标准包名字符串，防止命令注入
    if let Some(p) = clean_pkg
        && !is_valid_package_name(p)
    {
        return Err(format!("Invalid package name: {p}"));
    }

    match action {
        "force_stop" => {
            let pkg = clean_pkg.ok_or_else(|| "Package name is required".to_string())?;
            run_adb_capture(&adb, &["-s", serial, "shell", "am", "force-stop", pkg]).await?;
            Ok(pkg.to_string())
        }
        "restart" => {
            let pkg = clean_pkg.ok_or_else(|| "Package name is required".to_string())?;
            run_adb_capture(&adb, &["-s", serial, "shell", "am", "force-stop", pkg]).await?;
            launch_app(&adb, serial, pkg).await?;
            Ok(pkg.to_string())
        }
        "clear_data" | "clear_data_restart" => {
            let pkg = clean_pkg.ok_or_else(|| "Package name is required".to_string())?;
            let out = run_adb_capture(&adb, &["-s", serial, "shell", "pm", "clear", pkg]).await?;
            if out.to_ascii_lowercase().contains("failed") {
                return Err(out.trim().to_string());
            }
            if action == "clear_data_restart" {
                launch_app(&adb, serial, pkg).await?;
            }
            Ok(pkg.to_string())
        }
        "grant_permissions" | "revoke_permissions" | "revoke_permissions_restart" => {
            let pkg = clean_pkg.ok_or_else(|| "Package name is required".to_string())?;
            let user_id = resolve_current_android_user(&adb, serial).await;
            let dump =
                run_adb_capture(&adb, &["-s", serial, "shell", "dumpsys", "package", pkg]).await?;
            let grant = action == "grant_permissions";
            // 仅筛选状态与目标相反的权限（授权时取未授予项，撤销时取已授予项），避免无意义的 pm 调用
            let perms: Vec<String> = parse_runtime_permissions_for_user(&dump, !grant, &user_id)
                .into_iter()
                .filter(|p| is_valid_package_name(p))
                .collect();
            let verb = if grant { "grant" } else { "revoke" };
            let mut changed = 0usize;
            if !perms.is_empty() {
                for chunk in perms.chunks(20) {
                    let script = build_batch_permission_script_for_user(verb, pkg, chunk, &user_id);
                    let out = run_adb_capture_timeout(
                        &adb,
                        &["-s", serial, "shell", &script],
                        Duration::from_secs(20),
                    )
                    .await?;
                    changed += count_batch_permission_ok(&out);
                }
            }
            if action == "revoke_permissions_restart" {
                run_adb_capture(&adb, &["-s", serial, "shell", "am", "force-stop", pkg]).await?;
                launch_app(&adb, serial, pkg).await?;
            }
            Ok(changed.to_string())
        }
        _ => Err(format!("Unsupported process action: {action}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_and_counts_batch_permission_script() {
        let perms = vec![
            "android.permission.CAMERA".to_string(),
            "android.permission.RECORD_AUDIO".to_string(),
        ];
        let script = build_batch_permission_script("grant", "com.demo.app", &perms);
        assert_eq!(
            script,
            "pm grant --user 0 com.demo.app android.permission.CAMERA >/dev/null 2>&1 && echo __PERM_OK__; pm grant --user 0 com.demo.app android.permission.RECORD_AUDIO >/dev/null 2>&1 && echo __PERM_OK__; true"
        );
        assert_eq!(
            build_batch_permission_script("grant", "com.demo.app", &[]),
            ""
        );
        assert_eq!(
            count_batch_permission_ok("__PERM_OK__\nwarn\n __PERM_OK__ \n"),
            2
        );
        assert_eq!(count_batch_permission_ok(""), 0);
    }

    #[test]
    fn parse_runtime_permissions_scopes_to_default_user() {
        let dump = "\
    User 0: ceDataInode=123 installed=true
      runtime permissions:
        android.permission.CAMERA: granted=false
        android.permission.RECORD_AUDIO: granted=true
    User 10: ceDataInode=456 installed=true
      runtime permissions:
        android.permission.ACCESS_FINE_LOCATION: granted=false
        android.permission.POST_NOTIFICATIONS: granted=true
";
        assert_eq!(
            parse_runtime_permissions(dump, false),
            vec!["android.permission.CAMERA".to_string()]
        );
        assert_eq!(
            parse_runtime_permissions(dump, true),
            vec!["android.permission.RECORD_AUDIO".to_string()]
        );
    }
}
