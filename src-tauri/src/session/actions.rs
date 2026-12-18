use super::*;

/// Android package / permission identifiers: dot-separated segments of `[A-Za-z0-9_]`.
pub(super) fn is_valid_package_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && !s.starts_with('.')
        && !s.ends_with('.')
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
        && !s.chars().next().is_some_and(|c| c.is_ascii_digit())
}

/// adb serials (`emulator-5554`, `192.168.1.5:5555`, `R58M...`, `[fe80::1]:5555`) must not look like options.
pub(super) fn is_valid_serial(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && !s.starts_with('-')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-' | '[' | ']' | '%'))
}

pub(super) async fn launch_app(adb: &std::path::Path, serial: &str, pkg: &str) -> Result<(), String> {
    let out = run_adb_capture(
        adb,
        &["-s", serial, "shell", "monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1"],
    )
    .await?;
    if out.contains("No activities found") {
        return Err(format!("No launcher activity found for {pkg}"));
    }
    Ok(())
}

/// Parses `dumpsys package` runtime permission entries (`perm: granted=true|false`).
/// Returns permissions currently granted (`granted == true`) or currently denied.
pub(super) fn parse_runtime_permissions(dump: &str, granted: bool) -> Vec<String> {
    let mut in_runtime = false;
    let mut out: Vec<String> = Vec::new();
    for line in dump.lines() {
        let trimmed = line.trim();
        if trimmed.ends_with("runtime permissions:") {
            in_runtime = true;
            continue;
        }
        if !in_runtime {
            continue;
        }
        if let Some((name, rest)) = trimmed.split_once(": granted=") {
            if name.contains('.') && !name.contains(' ') {
                let is_granted = rest.starts_with("true");
                if is_granted == granted && !out.iter().any(|p| p == name) {
                    out.push(name.to_string());
                }
                continue;
            }
        }
        if !line.starts_with(' ') || (!trimmed.is_empty() && !trimmed.contains("granted=") && !trimmed.contains("runtime permissions")) {
            in_runtime = false;
        }
    }
    out
}

#[tauri::command]
pub async fn process_debug_action(
    state: tauri::State<'_, AppState>,
    serial: String,
    action: String,
    package_name: Option<String>,
) -> Result<String, String> {
    let adb = state
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;

    if !is_valid_serial(&serial) {
        return Err(format!("Invalid device serial: {serial}"));
    }

    let clean_pkg = package_name
        .as_deref()
        .map(str::trim)
        .map(|p| p.split(':').next().unwrap_or(p))
        .filter(|p| !p.is_empty());
    // `adb shell` re-parses its arguments on the device, so reject anything that
    // is not a plain Android package name before it reaches the shell.
    if let Some(p) = clean_pkg {
        if !is_valid_package_name(p) {
            return Err(format!("Invalid package name: {p}"));
        }
    }

    match action.as_str() {
        "force_stop" => {
            let pkg = clean_pkg.ok_or_else(|| "Package name is required".to_string())?;
            run_adb_capture(&adb, &["-s", &serial, "shell", "am", "force-stop", pkg]).await?;
            Ok(pkg.to_string())
        }
        "restart" => {
            let pkg = clean_pkg.ok_or_else(|| "Package name is required".to_string())?;
            run_adb_capture(&adb, &["-s", &serial, "shell", "am", "force-stop", pkg]).await?;
            launch_app(&adb, &serial, pkg).await?;
            Ok(pkg.to_string())
        }
        "clear_data" | "clear_data_restart" => {
            let pkg = clean_pkg.ok_or_else(|| "Package name is required".to_string())?;
            let out = run_adb_capture(&adb, &["-s", &serial, "shell", "pm", "clear", pkg]).await?;
            if out.to_ascii_lowercase().contains("failed") {
                return Err(out.trim().to_string());
            }
            if action == "clear_data_restart" {
                launch_app(&adb, &serial, pkg).await?;
            }
            Ok(pkg.to_string())
        }
        "grant_permissions" | "revoke_permissions" | "revoke_permissions_restart" => {
            let pkg = clean_pkg.ok_or_else(|| "Package name is required".to_string())?;
            let dump = run_adb_capture(&adb, &["-s", &serial, "shell", "dumpsys", "package", pkg]).await?;
            let grant = action == "grant_permissions";
            let perms: Vec<String> = parse_runtime_permissions(&dump, !grant)
                .into_iter()
                .filter(|p| is_valid_package_name(p))
                .collect();
            let verb = if grant { "grant" } else { "revoke" };
            let mut changed = 0usize;
            for perm in &perms {
                if run_adb_capture(&adb, &["-s", &serial, "shell", "pm", verb, pkg, perm]).await.is_ok() {
                    changed += 1;
                }
            }
            if action == "revoke_permissions_restart" {
                run_adb_capture(&adb, &["-s", &serial, "shell", "am", "force-stop", pkg]).await?;
                launch_app(&adb, &serial, pkg).await?;
            }
            Ok(changed.to_string())
        }
        _ => Err(format!("Unsupported process action: {action}")),
    }
}
