//! ADB 可执行文件路径探测、命令执行封装及设备/进程/应用包名查询模块。

use crate::models::DeviceInfo;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tokio::process::Command;

/// 在 Windows 平台上启动后台 `adb` 子进程时隐藏控制台黑框窗口。
/// 参数 `cmd` 为待配置的 `tokio::process::Command` 实例。
pub fn configure_background_command(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = cmd;
}

/// 返回当前目标操作系统对应的 ADB 可执行文件名称。
fn adb_binary_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "adb.exe"
    } else {
        "adb"
    }
}

/// 按优先级顺序探测本地可用的 `adb` 可执行文件路径。
/// 参数 `custom_path` 为用户手动配置的路径（可指向 `adb` 文件本身或所在目录）。
/// 返回找到的首个有效文件路径；若所有候选位置均不存在则返回 `None`。
/// 探测顺序：用户自定义路径 -> `ANDROID_HOME`/`ANDROID_SDK_ROOT` -> 平台默认 SDK 目录与常见包管理器路径 -> `PATH` 环境变量。
pub fn resolve_adb_path(custom_path: Option<&str>) -> Option<PathBuf> {
    let adb_bin = adb_binary_name();

    // 1. 优先尊重用户显式配置的自定义路径（兼容直接填可执行文件或目录两种写法）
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

    // 2. 检查 Android SDK 标准环境变量
    for env_key in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
        if let Ok(val) = std::env::var(env_key) {
            let candidate = Path::new(&val).join("platform-tools").join(adb_bin);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    // 3. GUI 桌面应用在各平台往往不继承终端的完整环境变量，因此补充探测默认 SDK 安装目录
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

    // 4. 兜底扫描系统 PATH 环境变量中的可执行目录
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

/// 异步执行 `adb` 子命令并捕获标准输出文本。
/// 参数 `adb_path` 为 `adb` 可执行文件路径，`args` 为命令行参数切片。
/// 命令退出码非零时优先提取 `stderr`（为空时回退 `stdout`）作为错误描述返回。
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

/// 异步执行 `adb` 子命令并捕获原始字节数组（适用于 `screencap -p` 等二进制数据流）。
/// 参数 `adb_path` 为 `adb` 可执行文件路径，`args` 为命令行参数切片。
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

/// 查询当前连接的所有 ADB 设备列表，并补全在线设备的型号、Android 版本与 API Level。
/// 参数 `adb_path` 为 `adb` 可执行文件路径，`prop_cache` 用于缓存已查询过的在线设备属性以减少轮询时的 `getprop` 开销。
/// 注意点：处于 `unauthorized` 或 `offline` 状态的设备无法执行 `shell getprop`，仅从 `adb devices -l` 中提取基础字段。
pub async fn list_devices(
    adb_path: &Path,
    prop_cache: &mut HashMap<String, (String, String, Option<u32>)>,
) -> Result<Vec<DeviceInfo>, String> {
    let stdout = run_adb_capture(adb_path, &["devices", "-l"]).await?;
    let mut devices = Vec::new();

    // 跳过首行标题 "List of devices attached"
    for line in stdout.lines().skip(1) {
        let trimmed = line.trim();
        // 忽略空行及 adb daemon 启动/重启提示行（如 "* daemon started successfully *"）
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

        // 根据序列号格式推断连接类型：emulator- 前缀为模拟器，含冒号为无线 ADB，其余为 USB
        let connection_type = if serial.starts_with("emulator-") {
            "emulator".to_string()
        } else if serial.contains(':') {
            "wifi".to_string()
        } else {
            "usb".to_string()
        };

        // 仅当设备处于就绪状态（"device"）时才可通过 shell 查询系统属性，并复用缓存结果避免频繁轮询拖慢设备响应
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

/// 并发执行三条 `getprop` 命令获取指定设备的型号、系统版本号及 SDK API Level。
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

/// 采集指定设备当前存活进程的 `PID -> 进程名` 映射表，用于在日志解析阶段将 PID 关联到应用包名。
/// 注意点：优先使用 `ps -A -o PID,NAME` 获取紧凑输出；若旧版 Android（< API 26）不支持该参数则回退到无参 `ps`。
pub async fn fetch_process_map(adb_path: &Path, serial: &str) -> HashMap<u32, String> {
    let mut map = HashMap::new();
    let out = match run_adb_capture(adb_path, &["-s", serial, "shell", "ps", "-A", "-o", "PID,NAME"]).await {
        Ok(o) => o,
        Err(_) => {
            // 兼容旧版 Android（< API 26）的回退方案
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
            // 标准 `ps` 输出列格式：USER PID PPID ... NAME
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

/// 规范化进程名称字符串（裁剪空白并保留 `[kernel]` 形式的内核线程名）。
fn normalize_proc_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('[') && trimmed.ends_with(']') {
        return trimmed.to_string();
    }
    trimmed.to_string()
}

/// 查询指定设备上已安装的所有应用包名，返回排序并去重后的包名列表。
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

    /// 测试 `resolve_adb_path` 能正确识别显式传入的 `adb` 可执行文件路径及包含 `adb` 的目录路径。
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
