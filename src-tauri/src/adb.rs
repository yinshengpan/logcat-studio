use crate::models::DeviceInfo;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tokio::process::Command;

/// Hides the console window on Windows when spawning background `adb` processes.
pub fn configure_background_command(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = cmd;
}

fn adb_binary_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "adb.exe"
    } else {
        "adb"
    }
}

pub fn resolve_adb_path(custom_path: Option<&str>) -> Option<PathBuf> {
    let adb_bin = adb_binary_name();

    if let Some(custom) = custom_path {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                return Some(p);
            }
            let nested = p.join(adb_bin);
            if nested.is_file() {
                return Some(nested);
            }
        }
    }

    for env_key in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
        if let Ok(val) = std::env::var(env_key) {
            let candidate = Path::new(&val).join("platform-tools").join(adb_bin);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let win_sdk = Path::new(&local_app_data)
                .join("Android")
                .join("Sdk")
                .join("platform-tools")
                .join(adb_bin);
            if win_sdk.is_file() {
                return Some(win_sdk);
            }
        }
        if let Ok(user_profile) = std::env::var("USERPROFILE") {
            let win_sdk = Path::new(&user_profile)
                .join("AppData")
                .join("Local")
                .join("Android")
                .join("Sdk")
                .join("platform-tools")
                .join(adb_bin);
            if win_sdk.is_file() {
                return Some(win_sdk);
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = std::env::var("HOME") {
            let mac_sdk = Path::new(&home)
                .join("Library")
                .join("Android")
                .join("sdk")
                .join("platform-tools")
                .join(adb_bin);
            if mac_sdk.is_file() {
                return Some(mac_sdk);
            }
        }

        for known in [
            "/opt/homebrew/bin/adb",
            "/usr/local/bin/adb",
            "/usr/bin/adb",
        ] {
            let p = PathBuf::from(known);
            if p.is_file() {
                return Some(p);
            }
        }
    }

    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(adb_bin);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

pub async fn run_adb_capture(adb_path: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new(adb_path);
    cmd.args(args);
    configure_background_command(&mut cmd);
    let output = cmd
        .output()
        .await
        .map_err(|e| format!("Failed to run adb: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let detail = if stderr.is_empty() { stdout } else { stderr };
        return Err(if detail.is_empty() {
            format!("adb exited with status {}", output.status)
        } else {
            detail
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

pub async fn run_adb_bytes(adb_path: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let mut cmd = Command::new(adb_path);
    cmd.args(args);
    configure_background_command(&mut cmd);
    let output = cmd
        .output()
        .await
        .map_err(|e| format!("Failed to run adb: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("adb exited with status {}", output.status)
        } else {
            stderr
        });
    }
    Ok(output.stdout)
}

pub async fn list_devices(
    adb_path: &Path,
    prop_cache: &mut HashMap<String, (String, String, Option<u32>)>,
) -> Result<Vec<DeviceInfo>, String> {
    let stdout = run_adb_capture(adb_path, &["devices", "-l"]).await?;
    let mut devices = Vec::new();

    for line in stdout.lines().skip(1) {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('*') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(serial) = parts.next() else {
            continue;
        };
        let Some(state) = parts.next() else {
            continue;
        };

        let mut model = String::new();
        let mut product = String::new();
        for kv in parts {
            if let Some(v) = kv.strip_prefix("model:") {
                model = v.replace('_', " ");
            } else if let Some(v) = kv.strip_prefix("product:") {
                product = v.to_string();
            }
        }

        let connection_type = if serial.starts_with("emulator-") {
            "emulator".to_string()
        } else if serial.contains(':') {
            "wifi".to_string()
        } else {
            "usb".to_string()
        };

        let (resolved_model, android_version, api_level) = if state == "device" {
            if let Some(cached) = prop_cache.get(serial) {
                cached.clone()
            } else {
                let props = fetch_device_props(adb_path, serial).await;
                prop_cache.insert(serial.to_string(), props.clone());
                props
            }
        } else {
            (
                if model.is_empty() {
                    serial.to_string()
                } else {
                    model.clone()
                },
                String::new(),
                None,
            )
        };

        let final_model = if !resolved_model.is_empty() {
            resolved_model
        } else if !model.is_empty() {
            model
        } else {
            serial.to_string()
        };

        devices.push(DeviceInfo {
            serial: serial.to_string(),
            state: state.to_string(),
            model: final_model,
            product,
            android_version,
            api_level,
            connection_type,
            is_offline_file: false,
        });
    }

    Ok(devices)
}

async fn fetch_device_props(adb_path: &Path, serial: &str) -> (String, String, Option<u32>) {
    let args_model = ["-s", serial, "shell", "getprop", "ro.product.model"];
    let args_rel = ["-s", serial, "shell", "getprop", "ro.build.version.release"];
    let args_sdk = ["-s", serial, "shell", "getprop", "ro.build.version.sdk"];
    let (model_res, release_res, sdk_res) = tokio::join!(
        run_adb_capture(adb_path, &args_model),
        run_adb_capture(adb_path, &args_rel),
        run_adb_capture(adb_path, &args_sdk),
    );
    let model = model_res.map(|s| s.trim().to_string()).unwrap_or_default();
    let release = release_res.map(|s| s.trim().to_string()).unwrap_or_default();
    let sdk = sdk_res.ok().and_then(|s| s.trim().parse::<u32>().ok());
    (model, release, sdk)
}

pub async fn fetch_process_map(adb_path: &Path, serial: &str) -> HashMap<u32, String> {
    let mut map = HashMap::new();
    let out = match run_adb_capture(adb_path, &["-s", serial, "shell", "ps", "-A", "-o", "PID,NAME"]).await {
        Ok(o) => o,
        Err(_) => {
            // Legacy Android fallback (< API 26)
            run_adb_capture(adb_path, &["-s", serial, "shell", "ps"])
                .await
                .unwrap_or_default()
        }
    };

    for line in out.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() == 2 {
            if let Ok(pid) = cols[0].parse::<u32>() {
                let name = normalize_proc_name(cols[1]);
                if !name.is_empty() {
                    map.insert(pid, name);
                }
            }
        } else if cols.len() >= 9 {
            // Standard `ps` output: USER PID PPID ... NAME
            if let Ok(pid) = cols[1].parse::<u32>() {
                let name = normalize_proc_name(cols.last().copied().unwrap_or(""));
                if !name.is_empty() {
                    map.insert(pid, name);
                }
            }
        }
    }
    map
}

fn normalize_proc_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('[') && trimmed.ends_with(']') {
        return trimmed.to_string();
    }
    trimmed.to_string()
}

pub async fn list_installed_packages(adb_path: &Path, serial: &str) -> Result<Vec<String>, String> {
    let out = run_adb_capture(adb_path, &["-s", serial, "shell", "pm", "list", "packages"]).await?;
    let mut pkgs: Vec<String> = out
        .lines()
        .filter_map(|l| l.trim().strip_prefix("package:"))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    pkgs.sort();
    pkgs.dedup();
    Ok(pkgs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_resolve_adb_path_custom_file_and_dir() {
        let tmp = std::env::temp_dir().join(format!("logcat_studio_adb_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let bin = tmp.join(adb_binary_name());
        std::fs::write(&bin, b"stub").unwrap();

        let from_file = resolve_adb_path(Some(&bin.to_string_lossy())).expect("should resolve file");
        assert_eq!(from_file, bin);

        let from_dir = resolve_adb_path(Some(&tmp.to_string_lossy())).expect("should resolve dir");
        assert_eq!(from_dir, bin);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
