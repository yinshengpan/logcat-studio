//! Mars Xlog App secp256k1 私钥受保护凭据存储模块。
//!
//! 取代历史上写入 WebView `localStorage` 的明文方案：
//! - 将私钥收敛至应用私有配置目录（便携模式落于 `<exe_dir>/data/`）下的受限权限文件（Unix 目录 `0o700`、文件 `0o600`），原子替换落盘；
//! - 内存中所有私钥均通过 [`Zeroizing`] 包装，绝不写入日志、错误文案或回传给前端 WebView；
//! - 前端仅获取脱敏摘要 [`XlogProfileSummary`]（`id` / `name` / `keyPreview` / `hasKey`），解密时按 `profileId` 由后端直接取钥。

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};
use zeroize::Zeroizing;

/// 凭据库文件名（与便携目录 / `app_config_dir` 配合隔离）。
const VAULT_FILE_NAME: &str = "xlog-profiles.vault.json";
/// 凭据库文件大小上限（512 KiB，防止异常/篡改大文件耗尽内存）。
const MAX_VAULT_BYTES: u64 = 512 * 1024;
/// 允许保存的最大 Profile 数量上限。
const MAX_PROFILES: usize = 128;

/// 进程内文件读写互斥锁，防止并发保存/迁移/删除交错覆盖凭据文件。
fn vault_file_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// 内部落盘结构（仅在后端读写，绝不直接序列化返回前端）。
#[derive(Serialize, Deserialize)]
struct StoredVault {
    version: u32,
    profiles: Vec<StoredProfile>,
}

#[derive(Serialize, Deserialize)]
struct StoredProfile {
    id: String,
    name: String,
    private_key: String,
}

impl Drop for StoredProfile {
    fn drop(&mut self) {
        // 析构前主动擦除内存中的明文私钥字节
        zeroize::Zeroize::zeroize(&mut self.private_key);
    }
}

/// 返回前端的安全脱敏 Profile 摘要（不含任何明文私钥）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlogProfileSummary {
    pub id: String,
    pub name: String,
    pub key_preview: String,
    pub has_key: bool,
}

/// 从旧版 `localStorage` 迁移时前端传入的单条遗留记录。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyXlogProfileInput {
    pub id: String,
    pub name: String,
    pub private_key: String,
}

impl Drop for LegacyXlogProfileInput {
    fn drop(&mut self) {
        zeroize::Zeroize::zeroize(&mut self.private_key);
    }
}

/// 生成脱敏私钥预览字符串（仅保留首尾各 6 位，隐藏中间 52 位；非 ASCII 或短串安全降级防 UTF-8 切片 panic）。
pub(crate) fn mask_private_key(key: &str) -> String {
    let k = key.trim();
    if !k.is_ascii() || k.len() <= 12 {
        return "••••••••".to_string();
    }
    format!("{}••••••{}", &k[..6], &k[k.len() - 6..])
}

/// 校验 Profile ID 合法性（非空、长度 <= 128、仅含安全 ASCII 字符）。
fn is_valid_profile_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// 生成不依赖外部 RNG crate 的唯一 Profile ID。
fn generate_profile_id(existing: &[StoredProfile]) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    loop {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let candidate = format!("xlog-app-{ts}-{n}");
        if !existing.iter().any(|p| p.id == candidate) {
            return candidate;
        }
    }
}

/// 计算受保护凭据库文件路径（绿色便携模式优先落在 `<exe_dir>/data/`）。
fn resolve_vault_path(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(portable_dir) =
        crate::resolve_app_base_dir().and_then(|dir| crate::resolve_portable_data_dir(&dir))
    {
        return Ok(portable_dir.join(VAULT_FILE_NAME));
    }
    app.path()
        .app_config_dir()
        .map(|dir| dir.join(VAULT_FILE_NAME))
        .map_err(|e| format!("Failed to resolve app config dir: {e}"))
}

/// 将内部凭据列表转为前端脱敏摘要列表。
fn to_summaries(profiles: &[StoredProfile]) -> Vec<XlogProfileSummary> {
    profiles
        .iter()
        .map(|p| XlogProfileSummary {
            id: p.id.clone(),
            name: p.name.clone(),
            key_preview: mask_private_key(&p.private_key),
            has_key: !p.private_key.trim().is_empty(),
        })
        .collect()
}

/// 从磁盘加载凭据库（文件不存在时返回空库，采用 open -> fstat -> bounded take 消除 TOCTOU）。
fn read_vault_at(path: &Path) -> Result<StoredVault, String> {
    let file = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(StoredVault {
                version: 1,
                profiles: Vec::new(),
            });
        }
        Err(e) => return Err(format!("Failed to open Xlog vault: {e}")),
    };
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed to inspect Xlog vault: {e}"))?;
    if !meta.is_file() {
        return Err("Xlog vault path is not a regular file".to_string());
    }
    if meta.len() > MAX_VAULT_BYTES {
        return Err("Xlog vault file exceeds safety size limit".to_string());
    }
    let mut bytes = Zeroizing::new(Vec::with_capacity(meta.len().min(MAX_VAULT_BYTES) as usize));
    file.take(MAX_VAULT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read Xlog vault: {e}"))?;
    if bytes.len() as u64 > MAX_VAULT_BYTES {
        return Err("Xlog vault file exceeds safety size limit".to_string());
    }
    let raw = Zeroizing::new(
        String::from_utf8(std::mem::take(&mut *bytes))
            .map_err(|_| "Xlog vault file is corrupted".to_string())?,
    );
    serde_json::from_str::<StoredVault>(&raw)
        .map_err(|_| "Xlog vault file is corrupted".to_string())
}

/// 将凭据库以受限权限（Unix 目录 `0o700`、文件 `0o600`）原子写入磁盘；
/// 临时文件使用递增序号 + `create_new(true)` 防 symlink 劫持，Windows 遇到瞬态占用时仅短退避重试 `rename`，绝不先删除既有凭据库。
fn write_vault_at(path: &Path, vault: &StoredVault) -> Result<(), String> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create vault dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }

    let serialized = Zeroizing::new(
        serde_json::to_string_pretty(vault)
            .map_err(|e| format!("Failed to serialize Xlog vault: {e}"))?,
    );

    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = path.with_extension(format!("tmp.{}.{seq}", std::process::id()));
    let write_res = (|| -> Result<(), String> {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&tmp_path)
                .map_err(|e| format!("Failed to create temp vault file: {e}"))?
        };
        #[cfg(not(unix))]
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temp vault file: {e}"))?;

        file.write_all(serialized.as_bytes())
            .map_err(|e| format!("Failed to write temp vault file: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("Failed to flush temp vault file: {e}"))?;
        drop(file);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
        }

        let mut last_err = None;
        for attempt in 0..3u64 {
            match fs::rename(&tmp_path, path) {
                Ok(()) => {
                    last_err = None;
                    break;
                }
                Err(e) => {
                    last_err = Some(e);
                    if attempt < 2 {
                        std::thread::sleep(std::time::Duration::from_millis(50 * (attempt + 1)));
                    }
                }
            }
        }
        if let Some(rename_err) = last_err {
            return Err(format!("Failed to replace Xlog vault: {rename_err}"));
        }
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

/// 在指定路径执行 Profile 列表查询。
fn list_profiles_at(path: &Path) -> Result<Vec<XlogProfileSummary>, String> {
    let _guard = vault_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let vault = read_vault_at(path)?;
    Ok(to_summaries(&vault.profiles))
}

/// 在指定路径新增或更新 Profile（编辑已有项且未传入新私钥时保留既有私钥）。
fn save_profile_at(
    path: &Path,
    id: Option<&str>,
    name: &str,
    private_key_hex: Option<Zeroizing<String>>,
) -> Result<Vec<XlogProfileSummary>, String> {
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Err("Profile name cannot be empty".to_string());
    }
    let clean_key = private_key_hex
        .map(|k| Zeroizing::new(k.trim().to_string()))
        .filter(|k| !k.is_empty());
    if let Some(ref key) = clean_key {
        crate::xlog::parse_private_key(key)?;
    }

    let _guard = vault_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut vault = read_vault_at(path)?;

    let editing_id = id.map(str::trim).filter(|s| !s.is_empty());
    if let Some(eid) = editing_id
        && !is_valid_profile_id(eid)
    {
        return Err("Invalid profile id".to_string());
    }

    let lower_name = clean_name.to_lowercase();
    if vault
        .profiles
        .iter()
        .any(|p| Some(p.id.as_str()) != editing_id && p.name.trim().to_lowercase() == lower_name)
    {
        return Err("A profile with this name already exists".to_string());
    }

    if let Some(eid) = editing_id
        && let Some(existing) = vault.profiles.iter_mut().find(|p| p.id == eid)
    {
        existing.name = clean_name.to_string();
        if let Some(new_key) = clean_key {
            zeroize::Zeroize::zeroize(&mut existing.private_key);
            existing.private_key = new_key.as_str().to_string();
        }
    } else {
        if vault.profiles.len() >= MAX_PROFILES {
            return Err(format!("Maximum profile limit ({MAX_PROFILES}) reached"));
        }
        let Some(new_key) = clean_key else {
            return Err("Private key cannot be empty".to_string());
        };
        let new_id = editing_id
            .map(ToString::to_string)
            .unwrap_or_else(|| generate_profile_id(&vault.profiles));
        vault.profiles.push(StoredProfile {
            id: new_id,
            name: clean_name.to_string(),
            private_key: new_key.as_str().to_string(),
        });
    }

    write_vault_at(path, &vault)?;
    Ok(to_summaries(&vault.profiles))
}

/// 在指定路径删除指定 ID 的 Profile。
fn delete_profile_at(path: &Path, id: &str) -> Result<Vec<XlogProfileSummary>, String> {
    let clean_id = id.trim();
    if !is_valid_profile_id(clean_id) {
        return Err("Invalid profile id".to_string());
    }
    let _guard = vault_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut vault = read_vault_at(path)?;
    let before = vault.profiles.len();
    vault.profiles.retain(|p| p.id != clean_id);
    if vault.profiles.len() != before {
        write_vault_at(path, &vault)?;
    }
    Ok(to_summaries(&vault.profiles))
}

/// 幂等迁移旧版 `localStorage` 中的遗留 Profile 至受保护凭据库（跳过格式错误或重名/重 ID 条目）。
fn migrate_legacy_profiles_at(
    path: &Path,
    legacy_profiles: Vec<LegacyXlogProfileInput>,
) -> Result<Vec<XlogProfileSummary>, String> {
    let _guard = vault_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut vault = read_vault_at(path)?;
    let mut changed = false;

    for item in legacy_profiles {
        if vault.profiles.len() >= MAX_PROFILES {
            break;
        }
        let clean_name = item.name.trim();
        let clean_key = item.private_key.trim();
        if clean_name.is_empty() || crate::xlog::parse_private_key(clean_key).is_err() {
            continue;
        }
        let candidate_id = item.id.trim();
        let target_id = if is_valid_profile_id(candidate_id) {
            candidate_id.to_string()
        } else {
            generate_profile_id(&vault.profiles)
        };
        let lower_name = clean_name.to_lowercase();
        let exists = vault
            .profiles
            .iter()
            .any(|p| p.id == target_id || p.name.trim().to_lowercase() == lower_name);
        if exists {
            continue;
        }
        vault.profiles.push(StoredProfile {
            id: target_id,
            name: clean_name.to_string(),
            private_key: clean_key.to_string(),
        });
        changed = true;
    }

    if changed {
        write_vault_at(path, &vault)?;
    }
    Ok(to_summaries(&vault.profiles))
}

/// 供 `decode_xlog_files` 内部按 `profile_id` 直接读取受保护私钥（以 [`Zeroizing`] 包装返回，绝不外泄给前端）。
pub(crate) fn load_profile_secret_by_id(
    app: &AppHandle,
    profile_id: &str,
) -> Result<Zeroizing<String>, String> {
    let clean_id = profile_id.trim();
    if !is_valid_profile_id(clean_id) {
        return Err("Invalid Xlog profile id".to_string());
    }
    let path = resolve_vault_path(app)?;
    let _guard = vault_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let vault = read_vault_at(&path)?;
    vault
        .profiles
        .iter()
        .find(|p| p.id == clean_id)
        .map(|p| Zeroizing::new(p.private_key.clone()))
        .ok_or_else(|| "Selected Xlog profile was not found".to_string())
}

/// 列出所有已保存在受保护凭据库中的 Xlog Profile 脱敏摘要。
#[tauri::command]
pub async fn xlog_list_profiles(app: AppHandle) -> Result<Vec<XlogProfileSummary>, String> {
    let path = resolve_vault_path(&app)?;
    tokio::task::spawn_blocking(move || list_profiles_at(&path))
        .await
        .map_err(|e| format!("Failed to list Xlog profiles: {e}"))?
}

/// 新增或更新一个 Xlog Profile（私钥仅保存在受保护后端凭据库，返回最新脱敏摘要列表）。
#[tauri::command]
pub async fn xlog_save_profile(
    app: AppHandle,
    id: Option<String>,
    name: String,
    private_key_hex: Option<String>,
) -> Result<Vec<XlogProfileSummary>, String> {
    let path = resolve_vault_path(&app)?;
    let secret = private_key_hex.map(Zeroizing::new);
    tokio::task::spawn_blocking(move || save_profile_at(&path, id.as_deref(), &name, secret))
        .await
        .map_err(|e| format!("Failed to save Xlog profile: {e}"))?
}

/// 从受保护后端凭据库删除指定 Xlog Profile 并返回最新脱敏摘要列表。
#[tauri::command]
pub async fn xlog_delete_profile(
    app: AppHandle,
    id: String,
) -> Result<Vec<XlogProfileSummary>, String> {
    let path = resolve_vault_path(&app)?;
    tokio::task::spawn_blocking(move || delete_profile_at(&path, &id))
        .await
        .map_err(|e| format!("Failed to delete Xlog profile: {e}"))?
}

/// 一次性将旧版 `localStorage` 明文 Xlog Profile 迁移入后端受保护凭据库（幂等）。
#[tauri::command]
pub async fn xlog_migrate_legacy_profiles(
    app: AppHandle,
    legacy_profiles: Vec<LegacyXlogProfileInput>,
) -> Result<Vec<XlogProfileSummary>, String> {
    let path = resolve_vault_path(&app)?;
    tokio::task::spawn_blocking(move || migrate_legacy_profiles_at(&path, legacy_profiles))
        .await
        .map_err(|e| format!("Failed to migrate Xlog profiles: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_vault_path(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "logcat_studio_xlog_vault_{}_{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir.join(VAULT_FILE_NAME)
    }

    #[test]
    fn test_vault_crud_rename_preserves_secret_and_unix_mode() {
        let path = temp_vault_path("crud");
        let valid_key = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";

        let list = save_profile_at(
            &path,
            None,
            "Prod App",
            Some(Zeroizing::new(valid_key.to_string())),
        )
        .unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "Prod App");
        assert!(list[0].has_key);
        assert_eq!(list[0].key_preview, "112233••••••ddeeff");
        assert!(!list[0].key_preview.contains("77889900"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // 重命名时不传新私钥应保留既有私钥
        let pid = list[0].id.clone();
        let renamed = save_profile_at(&path, Some(&pid), "Prod App EU", None).unwrap();
        assert_eq!(renamed[0].name, "Prod App EU");
        assert_eq!(renamed[0].key_preview, "112233••••••ddeeff");

        // 重名拒绝（不区分大小写）
        assert!(
            save_profile_at(
                &path,
                None,
                "prod app eu",
                Some(Zeroizing::new(valid_key.to_string()))
            )
            .is_err()
        );

        // 非法私钥拒绝
        assert!(
            save_profile_at(&path, None, "Bad", Some(Zeroizing::new("1234".to_string()))).is_err()
        );

        // 删除后列表为空
        let after_del = delete_profile_at(&path, &pid).unwrap();
        assert!(after_del.is_empty());

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn test_legacy_migration_is_idempotent_and_skips_invalid() {
        let path = temp_vault_path("migrate");
        let k1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let k2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

        let res1 = migrate_legacy_profiles_at(
            &path,
            vec![
                LegacyXlogProfileInput {
                    id: "legacy-1".into(),
                    name: "Main App".into(),
                    private_key: k1.into(),
                },
                LegacyXlogProfileInput {
                    id: "bad-key".into(),
                    name: "Broken".into(),
                    private_key: "not-hex".into(),
                },
            ],
        )
        .unwrap();
        assert_eq!(res1.len(), 1);
        assert_eq!(res1[0].id, "legacy-1");

        // 重复迁移相同 ID 或重名应幂等跳过，新增合法项正常合入
        let res2 = migrate_legacy_profiles_at(
            &path,
            vec![
                LegacyXlogProfileInput {
                    id: "legacy-1".into(),
                    name: "Main App".into(),
                    private_key: k1.into(),
                },
                LegacyXlogProfileInput {
                    id: "legacy-2".into(),
                    name: "Beta App".into(),
                    private_key: k2.into(),
                },
            ],
        )
        .unwrap();
        assert_eq!(res2.len(), 2);

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn test_mask_private_key_handles_non_ascii_without_panicking() {
        assert_eq!(mask_private_key("112233••••••ddeeff"), "••••••••");
        assert_eq!(mask_private_key("中文密钥内容超过十二字节"), "••••••••");
        assert_eq!(mask_private_key("short"), "••••••••");
    }
}
