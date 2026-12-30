//! Mars Xlog App secp256k1 私钥受保护凭据存储模块（v2 AEAD 静态加密）。
//!
//! - 落盘格式升级为 `version: 2`（ChaCha20-Poly1305 随机 12 字节 nonce + AAD 绑定），消除磁盘明文 JSON 风险；
//! - 非便携模式下主密钥优先由系统凭据服务托管（macOS Keychain / Windows DPAPI）；
//!   Linux 及绿色便携模式（`<exe_dir>/data/`）使用同目录受限权限密钥文件（Unix `0o600`），保持便携目录可迁移且不污染宿主系统；
//! - 兼容读取旧版 `version: 1` 明文凭据库，并在非空时持锁自动原子升级为 `v2` 密文；
//! - 内存中所有私钥与主密钥均通过 [`Zeroizing`] 包装，绝不写入日志、错误文案或回传给前端 WebView。

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use chacha20poly1305::aead::{Aead, KeyInit, OsRng, Payload};
use chacha20poly1305::{AeadCore, ChaCha20Poly1305, Key, Nonce};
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
/// 便携模式 / Linux / Keychain 不可用降级时的本地主密钥文件名（Unix `0o600`）。
const VAULT_KEY_FILE_NAME: &str = "xlog-profiles.vault.key";
/// 凭据库文件大小上限（512 KiB，防止异常/篡改大文件耗尽内存）。
const MAX_VAULT_BYTES: u64 = 512 * 1024;
/// 本地主密钥文件大小（严格 32 字节原始随机密钥）。
const MASTER_KEY_LEN: usize = 32;
/// ChaCha20-Poly1305 nonce 长度（12 字节）。
const NONCE_LEN: usize = 12;
/// 允许保存的最大 Profile 数量上限。
const MAX_PROFILES: usize = 128;
/// 允许保存的单条 Profile 名称字符数上限（防止写入超大文件超过 `MAX_VAULT_BYTES` 自锁）。
const MAX_PROFILE_NAME_CHARS: usize = 256;
/// v2 信封算法标识。
const VAULT_ALG: &str = "chacha20poly1305";
/// v2 AEAD 关联附加数据，防止密文跨协议/跨版本替换。
const VAULT_AAD: &[u8] = b"logcat-studio:xlog-vault:v2";
/// macOS Keychain 服务标识与账户名。
#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "com.logcat-studio.xlog-vault";
#[cfg(target_os = "macos")]
const KEYCHAIN_ACCOUNT: &str = "master-key-v2";

/// 主密钥保护方式标识。
const PROTECTION_OS_KEYCHAIN: &str = "os-keychain";
const PROTECTION_WINDOWS_DPAPI: &str = "windows-dpapi";
const PROTECTION_FILE_KEY: &str = "file-key";

/// 进程内文件读写互斥锁，防止并发保存/迁移/删除交错覆盖凭据文件。
fn vault_file_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// 内部主密钥托管模式（测试模式下使用固定密钥，绝不访问宿主真实 Keychain / DPAPI）。
#[derive(Clone, Copy)]
enum VaultKeyMode {
    Installed,
    Portable,
    #[cfg(test)]
    FixedKey([u8; MASTER_KEY_LEN]),
}

/// 内部明文凭据载荷结构（仅在后端内存解密/序列化，绝不直接序列化落盘或返回前端）。
#[derive(Serialize, Deserialize)]
struct StoredVault {
    version: u32,
    profiles: Vec<StoredProfile>,
}

impl StoredVault {
    fn empty() -> Self {
        Self {
            version: 2,
            profiles: Vec::new(),
        }
    }
}

/// v2 磁盘加密信封结构。
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncryptedVaultEnvelope {
    version: u32,
    alg: String,
    protection: String,
    nonce_b64: String,
    ciphertext_b64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wrapped_key_b64: Option<String>,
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

/// 计算受保护凭据库文件路径与主密钥模式（绿色便携模式优先落在 `<exe_dir>/data/`）。
fn resolve_vault_target(app: &AppHandle) -> Result<(PathBuf, VaultKeyMode), String> {
    if let Some(portable_dir) = crate::cached_portable_data_dir() {
        return Ok((portable_dir.join(VAULT_FILE_NAME), VaultKeyMode::Portable));
    }
    let path = app
        .path()
        .app_config_dir()
        .map(|dir| dir.join(VAULT_FILE_NAME))
        .map_err(|e| format!("Failed to resolve app config dir: {e}"))?;
    Ok((path, VaultKeyMode::Installed))
}

/// 将字节内容以受限权限（Unix 目录 `0o700`、文件 `0o600`）原子写入磁盘；
/// 临时文件使用递增序号 + `create_new(true)` 防 symlink 劫持，Windows 遇到瞬态占用时仅短退避重试 `rename`，绝不先删除既有文件。
fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create vault dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }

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

        file.write_all(bytes)
            .map_err(|e| format!("Failed to write temp vault file: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("Failed to flush temp vault file: {e}"))?;
        drop(file);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
        }
        #[cfg(target_os = "windows")]
        {
            // 便携版数据目录需支持跨电脑/跨账户拷贝，仅安装版收紧为当前用户 SID 独占 ACL
            let is_portable_path =
                crate::cached_portable_data_dir().is_some_and(|dir| path.starts_with(&dir));
            if !is_portable_path {
                let _ = crate::host::restrict_file_to_current_user(&tmp_path);
            }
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

/// 解析与凭据库同目录下的本地主密钥文件路径。
fn resolve_key_file_path(vault_path: &Path) -> PathBuf {
    match vault_path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(VAULT_KEY_FILE_NAME),
        _ => PathBuf::from(VAULT_KEY_FILE_NAME),
    }
}

/// 使用 CSPRNG 生成随机 32 字节主密钥。
fn generate_master_key() -> Zeroizing<[u8; MASTER_KEY_LEN]> {
    let key = ChaCha20Poly1305::generate_key(&mut OsRng);
    let mut raw = Zeroizing::new([0u8; MASTER_KEY_LEN]);
    raw.copy_from_slice(&key);
    raw
}

/// 从受限权限本地密钥文件读取严格 32 字节主密钥（open -> fstat -> bounded read 消除 TOCTOU）。
fn read_file_key(vault_path: &Path) -> Result<Zeroizing<[u8; MASTER_KEY_LEN]>, String> {
    let key_path = resolve_key_file_path(vault_path);
    let file =
        fs::File::open(&key_path).map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
    let meta = file
        .metadata()
        .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
    if !meta.is_file() || meta.len() != MASTER_KEY_LEN as u64 {
        return Err("ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string());
    }
    let mut buf = Zeroizing::new(Vec::with_capacity(MASTER_KEY_LEN));
    file.take((MASTER_KEY_LEN + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
    if buf.len() != MASTER_KEY_LEN {
        return Err("ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string());
    }
    let mut out = Zeroizing::new([0u8; MASTER_KEY_LEN]);
    out.copy_from_slice(&buf);
    Ok(out)
}

/// 读取现有本地主密钥文件；不存在时原子生成新密钥并落盘（Unix `0o600`）。
fn load_or_create_file_key(vault_path: &Path) -> Result<Zeroizing<[u8; MASTER_KEY_LEN]>, String> {
    let key_path = resolve_key_file_path(vault_path);
    match fs::File::open(&key_path) {
        Ok(file) => {
            let meta = file
                .metadata()
                .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
            if !meta.is_file() || meta.len() != MASTER_KEY_LEN as u64 {
                return Err("ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string());
            }
            let mut buf = Zeroizing::new(Vec::with_capacity(MASTER_KEY_LEN));
            file.take((MASTER_KEY_LEN + 1) as u64)
                .read_to_end(&mut buf)
                .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
            if buf.len() != MASTER_KEY_LEN {
                return Err("ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string());
            }
            let mut out = Zeroizing::new([0u8; MASTER_KEY_LEN]);
            out.copy_from_slice(&buf);
            Ok(out)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let new_key = generate_master_key();
            write_bytes_atomic(&key_path, new_key.as_slice())?;
            Ok(new_key)
        }
        Err(e) => Err(format!("Failed to open Xlog vault key file: {e}")),
    }
}

/// macOS Keychain 通用密码读写封装（无头/未签名失败时返回错误码，读取既有密文绝不静默降级）。
#[cfg(target_os = "macos")]
mod os_keychain {
    use super::*;
    use security_framework::passwords::{get_generic_password, set_generic_password};

    /// 从 macOS Keychain 读取 32 字节主密钥。
    pub(super) fn read_master_key() -> Result<Zeroizing<[u8; MASTER_KEY_LEN]>, String> {
        let bytes = get_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
            .map_err(|e| format!("ERR_CODE:XLOG_VAULT_KEYCHAIN_UNAVAILABLE|{e}"))?;
        let raw = Zeroizing::new(bytes);
        if raw.len() != MASTER_KEY_LEN {
            return Err("ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string());
        }
        let mut out = Zeroizing::new([0u8; MASTER_KEY_LEN]);
        out.copy_from_slice(&raw);
        Ok(out)
    }

    /// 读取或新建并写入 macOS Keychain 主密钥（仅在 `errSecItemNotFound` 时新建，绝不在锁定/授权异常时覆盖既有主密钥）。
    pub(super) fn load_or_create_master_key() -> Result<Zeroizing<[u8; MASTER_KEY_LEN]>, String> {
        const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
        match get_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
            Ok(bytes) => {
                let raw = Zeroizing::new(bytes);
                if raw.len() != MASTER_KEY_LEN {
                    return Err("ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string());
                }
                let mut out = Zeroizing::new([0u8; MASTER_KEY_LEN]);
                out.copy_from_slice(&raw);
                Ok(out)
            }
            Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => {
                let new_key = generate_master_key();
                set_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, new_key.as_slice())
                    .map_err(|e| format!("ERR_CODE:XLOG_VAULT_KEYCHAIN_UNAVAILABLE|{e}"))?;
                Ok(new_key)
            }
            Err(err) => Err(format!("ERR_CODE:XLOG_VAULT_KEYCHAIN_UNAVAILABLE|{err}")),
        }
    }
}

/// Windows DPAPI 密钥封装与解封（`CryptProtectData` / `CryptUnprotectData` + `CRYPTPROTECT_UI_FORBIDDEN`）。
#[cfg(target_os = "windows")]
mod win_dpapi {
    use super::*;
    use std::ptr;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    };

    /// 使用当前 Windows 用户凭据通过 DPAPI 加密主密钥。
    pub(super) fn protect(plain: &[u8]) -> Result<Vec<u8>, String> {
        let len = u32::try_from(plain.len())
            .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: len,
            pbData: plain.as_ptr() as *mut u8,
        };
        let mut out_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                ptr::null(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pbData.is_null() {
            return Err("ERR_CODE:XLOG_VAULT_KEYCHAIN_UNAVAILABLE|dpapi_protect".to_string());
        }
        let out_slice =
            unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
        let wrapped = out_slice.to_vec();
        unsafe {
            let _ = LocalFree(out_blob.pbData as _);
        }
        Ok(wrapped)
    }

    /// 使用当前 Windows 用户凭据通过 DPAPI 解封主密钥（释放系统缓冲前主动擦零）。
    pub(super) fn unprotect(wrapped: &[u8]) -> Result<Zeroizing<[u8; MASTER_KEY_LEN]>, String> {
        let len = u32::try_from(wrapped.len())
            .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: len,
            pbData: wrapped.as_ptr() as *mut u8,
        };
        let mut out_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                ptr::null_mut(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pbData.is_null() {
            return Err("ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string());
        }
        let out_slice =
            unsafe { std::slice::from_raw_parts_mut(out_blob.pbData, out_blob.cbData as usize) };
        let result = if out_slice.len() == MASTER_KEY_LEN {
            let mut key = Zeroizing::new([0u8; MASTER_KEY_LEN]);
            key.copy_from_slice(out_slice);
            Ok(key)
        } else {
            Err("ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())
        };
        zeroize::Zeroize::zeroize(out_slice);
        unsafe {
            let _ = LocalFree(out_blob.pbData as _);
        }
        result
    }
}

/// 写入凭据库时解析出的主密钥与保护元数据。
struct WriteKeyMaterial {
    master_key: Zeroizing<[u8; MASTER_KEY_LEN]>,
    protection: &'static str,
    wrapped_key_b64: Option<String>,
}

/// 读取既有凭据库 `v2` 信封中的 `protection` 字段（文件不存在、超限或为 v1 明文时返回 `None`）。
fn inspect_existing_vault_protection(path: &Path) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_VAULT_BYTES {
        return None;
    }
    let mut raw = Zeroizing::new(Vec::with_capacity(meta.len().min(MAX_VAULT_BYTES) as usize));
    file.take(MAX_VAULT_BYTES + 1).read_to_end(&mut raw).ok()?;
    if raw.len() as u64 > MAX_VAULT_BYTES {
        return None;
    }
    let val: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    (val.get("version").and_then(|v| v.as_u64()) == Some(2))
        .then(|| {
            val.get("protection")
                .and_then(|v| v.as_str())
                .map(ToOwned::to_owned)
        })
        .flatten()
}

/// 判断 macOS Keychain 不可用时是否允许回退到磁盘密钥文件：
/// - 既有库已受 `os-keychain` 保护时**绝不允许**静默降级；
/// - 用户取消、鉴权失败或禁止交互（`-128` / `-25293` / `-25308`）时不降级。
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn should_allow_keychain_fallback(existing_protection: Option<&str>, err_msg: &str) -> bool {
    if existing_protection == Some(PROTECTION_OS_KEYCHAIN) {
        return false;
    }
    let lower = err_msg.to_ascii_lowercase();
    !(err_msg.contains("-128")
        || err_msg.contains("-25293")
        || err_msg.contains("-25308")
        || lower.contains("user canceled")
        || lower.contains("auth failed")
        || lower.contains("interaction is not allowed"))
}

/// 准备加密落盘所需的主密钥、保护模式标签及可选的封装密文。
fn acquire_write_key(
    path: &Path,
    mode: VaultKeyMode,
    existing_protection: Option<&str>,
) -> Result<WriteKeyMaterial, String> {
    match mode {
        #[cfg(test)]
        VaultKeyMode::FixedKey(raw) => Ok(WriteKeyMaterial {
            master_key: Zeroizing::new(raw),
            protection: PROTECTION_FILE_KEY,
            wrapped_key_b64: None,
        }),
        VaultKeyMode::Portable => {
            let master_key = load_or_create_file_key(path)?;
            Ok(WriteKeyMaterial {
                master_key,
                protection: PROTECTION_FILE_KEY,
                wrapped_key_b64: None,
            })
        }
        VaultKeyMode::Installed => {
            #[cfg(target_os = "macos")]
            {
                match os_keychain::load_or_create_master_key() {
                    Ok(master_key) => Ok(WriteKeyMaterial {
                        master_key,
                        protection: PROTECTION_OS_KEYCHAIN,
                        wrapped_key_b64: None,
                    }),
                    Err(err) => {
                        if !should_allow_keychain_fallback(existing_protection, &err) {
                            return Err(err);
                        }
                        // 仅在首次建库/升级且非用户拒绝/锁定时回退受限权限密钥文件
                        let master_key = load_or_create_file_key(path)?;
                        Ok(WriteKeyMaterial {
                            master_key,
                            protection: PROTECTION_FILE_KEY,
                            wrapped_key_b64: None,
                        })
                    }
                }
            }
            #[cfg(target_os = "windows")]
            {
                let _ = existing_protection;
                let master_key = generate_master_key();
                let wrapped = win_dpapi::protect(master_key.as_slice())?;
                Ok(WriteKeyMaterial {
                    master_key,
                    protection: PROTECTION_WINDOWS_DPAPI,
                    wrapped_key_b64: Some(BASE64.encode(wrapped)),
                })
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                let _ = existing_protection;
                let master_key = load_or_create_file_key(path)?;
                Ok(WriteKeyMaterial {
                    master_key,
                    protection: PROTECTION_FILE_KEY,
                    wrapped_key_b64: None,
                })
            }
        }
    }
}

/// 解析读取 v2 加密信封所需的主密钥（严禁在读取既有系统钥匙串密文时静默降级）。
fn resolve_read_key(
    path: &Path,
    mode: VaultKeyMode,
    envelope: &EncryptedVaultEnvelope,
) -> Result<Zeroizing<[u8; MASTER_KEY_LEN]>, String> {
    match envelope.protection.as_str() {
        PROTECTION_OS_KEYCHAIN => {
            #[cfg(target_os = "macos")]
            {
                os_keychain::read_master_key()
            }
            #[cfg(not(target_os = "macos"))]
            {
                Err("ERR_CODE:XLOG_VAULT_KEYCHAIN_UNAVAILABLE|unsupported_os".to_string())
            }
        }
        PROTECTION_WINDOWS_DPAPI => {
            #[cfg(target_os = "windows")]
            {
                let wrapped_b64 = envelope
                    .wrapped_key_b64
                    .as_deref()
                    .ok_or_else(|| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
                let wrapped = BASE64
                    .decode(wrapped_b64)
                    .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
                win_dpapi::unprotect(&wrapped)
            }
            #[cfg(not(target_os = "windows"))]
            {
                Err("ERR_CODE:XLOG_VAULT_KEYCHAIN_UNAVAILABLE|unsupported_os".to_string())
            }
        }
        PROTECTION_FILE_KEY => match mode {
            #[cfg(test)]
            VaultKeyMode::FixedKey(raw) => Ok(Zeroizing::new(raw)),
            _ => read_file_key(path),
        },
        _ => Err("ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string()),
    }
}

/// 将内存中的 [`StoredVault`] 序列化并使用 ChaCha20-Poly1305 加密为 `v2` 信封。
fn encrypt_vault_payload(
    vault: &StoredVault,
    master_key: &[u8; MASTER_KEY_LEN],
    protection: &str,
    wrapped_key_b64: Option<String>,
) -> Result<EncryptedVaultEnvelope, String> {
    let payload_to_store = StoredVault {
        version: 2,
        profiles: vault
            .profiles
            .iter()
            .map(|p| StoredProfile {
                id: p.id.clone(),
                name: p.name.clone(),
                private_key: p.private_key.clone(),
            })
            .collect(),
    };
    let plaintext = Zeroizing::new(
        serde_json::to_vec(&payload_to_store)
            .map_err(|e| format!("Failed to serialize Xlog vault: {e}"))?,
    );
    let cipher = ChaCha20Poly1305::new(&Key::from(*master_key));
    let nonce = ChaCha20Poly1305::generate_nonce(&mut OsRng);
    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: plaintext.as_slice(),
                aad: VAULT_AAD,
            },
        )
        .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;

    Ok(EncryptedVaultEnvelope {
        version: 2,
        alg: VAULT_ALG.to_string(),
        protection: protection.to_string(),
        nonce_b64: BASE64.encode(nonce),
        ciphertext_b64: BASE64.encode(&ciphertext),
        wrapped_key_b64,
    })
}

/// 将凭据库以 `v2` 加密信封原子写入磁盘（校验信封体积不超过读取上限防止自锁）。
fn write_vault_at(path: &Path, mode: VaultKeyMode, vault: &StoredVault) -> Result<(), String> {
    let existing_protection = inspect_existing_vault_protection(path);
    let mat = acquire_write_key(path, mode, existing_protection.as_deref())?;
    let envelope =
        encrypt_vault_payload(vault, &mat.master_key, mat.protection, mat.wrapped_key_b64)?;
    let encoded = serde_json::to_vec_pretty(&envelope)
        .map_err(|e| format!("Failed to encode Xlog vault envelope: {e}"))?;
    if encoded.len() as u64 > MAX_VAULT_BYTES {
        return Err("Xlog vault exceeds 512 KiB limit".to_string());
    }
    write_bytes_atomic(path, &encoded)
}

/// 从磁盘加载凭据库，返回 `(vault, needs_v1_upgrade)`；
/// 文件不存在时返回空库，采用 open -> fstat -> bounded take 消除 TOCTOU。
fn read_vault_at(path: &Path, mode: VaultKeyMode) -> Result<(StoredVault, bool), String> {
    let file = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok((StoredVault::empty(), false));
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
            .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?,
    );

    #[derive(Deserialize)]
    struct VaultHeaderProbe {
        version: u64,
        profiles: Option<serde::de::IgnoredAny>,
    }
    let probe: VaultHeaderProbe =
        serde_json::from_str(&raw).map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
    let version = probe.version;

    if version == 1 && probe.profiles.is_some() {
        let legacy: StoredVault = serde_json::from_str(&raw)
            .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
        return Ok((legacy, true));
    }

    if version != 2 {
        return Err("ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string());
    }

    let envelope: EncryptedVaultEnvelope =
        serde_json::from_str(&raw).map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
    if envelope.alg != VAULT_ALG {
        return Err("ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string());
    }
    let nonce_bytes = BASE64
        .decode(&envelope.nonce_b64)
        .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
    let nonce_arr: [u8; NONCE_LEN] = nonce_bytes
        .try_into()
        .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
    let ciphertext = BASE64
        .decode(&envelope.ciphertext_b64)
        .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;

    let master_key = resolve_read_key(path, mode, &envelope)?;
    let cipher = ChaCha20Poly1305::new(&Key::from(*master_key));
    let nonce = Nonce::from(nonce_arr);
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                &nonce,
                Payload {
                    msg: ciphertext.as_slice(),
                    aad: VAULT_AAD,
                },
            )
            .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?,
    );
    let vault: StoredVault = serde_json::from_slice(&plaintext)
        .map_err(|_| "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED".to_string())?;
    Ok((vault, false))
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

/// 在指定路径执行 Profile 列表查询（命中非空 v1 明文库时自动原子升级为 v2 密文）。
fn list_profiles_at(path: &Path, mode: VaultKeyMode) -> Result<Vec<XlogProfileSummary>, String> {
    let _guard = vault_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let (vault, needs_upgrade) = read_vault_at(path, mode)?;
    if needs_upgrade && !vault.profiles.is_empty() {
        write_vault_at(path, mode, &vault)?;
    }
    Ok(to_summaries(&vault.profiles))
}

/// 在指定路径新增或更新 Profile（编辑已有项且未传入新私钥时保留既有私钥）。
fn save_profile_at(
    path: &Path,
    mode: VaultKeyMode,
    id: Option<&str>,
    name: &str,
    private_key_hex: Option<Zeroizing<String>>,
) -> Result<Vec<XlogProfileSummary>, String> {
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Err("Profile name cannot be empty".to_string());
    }
    if clean_name.chars().count() > MAX_PROFILE_NAME_CHARS {
        return Err(format!(
            "Profile name is too long (limit {MAX_PROFILE_NAME_CHARS} chars)"
        ));
    }
    let clean_key = private_key_hex
        .map(|k| Zeroizing::new(k.trim().to_string()))
        .filter(|k| !k.is_empty());
    if let Some(ref key) = clean_key {
        crate::xlog::parse_private_key(key)?;
    }

    let _guard = vault_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let (mut vault, _) = read_vault_at(path, mode)?;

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

    write_vault_at(path, mode, &vault)?;
    Ok(to_summaries(&vault.profiles))
}

/// 在指定路径删除指定 ID 的 Profile。
fn delete_profile_at(
    path: &Path,
    mode: VaultKeyMode,
    id: &str,
) -> Result<Vec<XlogProfileSummary>, String> {
    let clean_id = id.trim();
    if !is_valid_profile_id(clean_id) {
        return Err("Invalid profile id".to_string());
    }
    let _guard = vault_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let (mut vault, needs_upgrade) = read_vault_at(path, mode)?;
    let before = vault.profiles.len();
    vault.profiles.retain(|p| p.id != clean_id);
    if vault.profiles.len() != before || (needs_upgrade && !vault.profiles.is_empty()) {
        write_vault_at(path, mode, &vault)?;
    }
    Ok(to_summaries(&vault.profiles))
}

/// 幂等迁移旧版 `localStorage` 中的遗留 Profile 至受保护凭据库（跳过格式错误或重名/重 ID 条目）。
fn migrate_legacy_profiles_at(
    path: &Path,
    mode: VaultKeyMode,
    legacy_profiles: Vec<LegacyXlogProfileInput>,
) -> Result<Vec<XlogProfileSummary>, String> {
    let _guard = vault_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let (mut vault, needs_upgrade) = read_vault_at(path, mode)?;
    let mut changed = false;

    for item in legacy_profiles {
        if vault.profiles.len() >= MAX_PROFILES {
            break;
        }
        let clean_name = item.name.trim();
        let clean_key = item.private_key.trim();
        if clean_name.is_empty()
            || clean_name.chars().count() > MAX_PROFILE_NAME_CHARS
            || crate::xlog::parse_private_key(clean_key).is_err()
        {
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

    if changed || (needs_upgrade && !vault.profiles.is_empty()) {
        write_vault_at(path, mode, &vault)?;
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
    let (path, mode) = resolve_vault_target(app)?;
    let _guard = vault_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let (vault, needs_upgrade) = read_vault_at(&path, mode)?;
    if needs_upgrade && !vault.profiles.is_empty() {
        write_vault_at(&path, mode, &vault)?;
    }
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
    let (path, mode) = resolve_vault_target(&app)?;
    tokio::task::spawn_blocking(move || list_profiles_at(&path, mode))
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
    let (path, mode) = resolve_vault_target(&app)?;
    let secret = private_key_hex.map(Zeroizing::new);
    tokio::task::spawn_blocking(move || save_profile_at(&path, mode, id.as_deref(), &name, secret))
        .await
        .map_err(|e| format!("Failed to save Xlog profile: {e}"))?
}

/// 从受保护后端凭据库删除指定 Xlog Profile 并返回最新脱敏摘要列表。
#[tauri::command]
pub async fn xlog_delete_profile(
    app: AppHandle,
    id: String,
) -> Result<Vec<XlogProfileSummary>, String> {
    let (path, mode) = resolve_vault_target(&app)?;
    tokio::task::spawn_blocking(move || delete_profile_at(&path, mode, &id))
        .await
        .map_err(|e| format!("Failed to delete Xlog profile: {e}"))?
}

/// 一次性将旧版 `localStorage` 明文 Xlog Profile 迁移入后端受保护凭据库（幂等）。
#[tauri::command]
pub async fn xlog_migrate_legacy_profiles(
    app: AppHandle,
    legacy_profiles: Vec<LegacyXlogProfileInput>,
) -> Result<Vec<XlogProfileSummary>, String> {
    let (path, mode) = resolve_vault_target(&app)?;
    tokio::task::spawn_blocking(move || migrate_legacy_profiles_at(&path, mode, legacy_profiles))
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

    fn test_mode() -> VaultKeyMode {
        VaultKeyMode::FixedKey([0x42u8; MASTER_KEY_LEN])
    }

    #[test]
    fn test_vault_crud_rename_preserves_secret_and_unix_mode() {
        let path = temp_vault_path("crud");
        let mode = test_mode();
        let valid_key = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";

        let list = save_profile_at(
            &path,
            mode,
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
            let file_mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(file_mode, 0o600);
        }

        // 重命名时不传新私钥应保留既有私钥
        let pid = list[0].id.clone();
        let renamed = save_profile_at(&path, mode, Some(&pid), "Prod App EU", None).unwrap();
        assert_eq!(renamed[0].name, "Prod App EU");
        assert_eq!(renamed[0].key_preview, "112233••••••ddeeff");

        // 重名拒绝（不区分大小写）
        assert!(
            save_profile_at(
                &path,
                mode,
                None,
                "prod app eu",
                Some(Zeroizing::new(valid_key.to_string()))
            )
            .is_err()
        );

        // 非法私钥拒绝
        assert!(
            save_profile_at(
                &path,
                mode,
                None,
                "Bad",
                Some(Zeroizing::new("1234".to_string()))
            )
            .is_err()
        );

        // 删除后列表为空
        let after_del = delete_profile_at(&path, mode, &pid).unwrap();
        assert!(after_del.is_empty());

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn test_v2_vault_encrypts_at_rest_and_detects_tampering() {
        let path = temp_vault_path("aead");
        let mode = VaultKeyMode::Portable;
        let secret = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";

        save_profile_at(
            &path,
            mode,
            None,
            "Secret Prod App",
            Some(Zeroizing::new(secret.to_string())),
        )
        .unwrap();

        let disk_raw = fs::read_to_string(&path).unwrap();
        assert!(!disk_raw.contains(secret));
        assert!(!disk_raw.contains("Secret Prod App"));
        let env: EncryptedVaultEnvelope = serde_json::from_str(&disk_raw).unwrap();
        assert_eq!(env.version, 2);
        assert_eq!(env.alg, VAULT_ALG);
        assert_eq!(env.protection, PROTECTION_FILE_KEY);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let key_mode = fs::metadata(resolve_key_file_path(&path))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(key_mode, 0o600);
        }

        // 错误主密钥必须解密失败
        let wrong_mode = VaultKeyMode::FixedKey([0x99u8; MASTER_KEY_LEN]);
        assert_eq!(
            list_profiles_at(&path, wrong_mode).unwrap_err(),
            "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED"
        );

        // 篡改密文任意 1 字节必须被 AEAD 拒绝
        let mut ct = BASE64.decode(&env.ciphertext_b64).unwrap();
        ct[0] ^= 0x01;
        let tampered = EncryptedVaultEnvelope {
            ciphertext_b64: BASE64.encode(&ct),
            ..env
        };
        fs::write(&path, serde_json::to_vec(&tampered).unwrap()).unwrap();
        assert_eq!(
            list_profiles_at(&path, mode).unwrap_err(),
            "ERR_CODE:XLOG_VAULT_DECRYPT_FAILED"
        );

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn test_v1_plaintext_vault_auto_upgrades_to_v2_on_read() {
        let path = temp_vault_path("upgrade");
        let mode = test_mode();
        let secret = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let v1_json = serde_json::json!({
            "version": 1,
            "profiles": [
                {
                    "id": "legacy-v1",
                    "name": "Legacy App",
                    "private_key": secret
                }
            ]
        });
        fs::write(&path, serde_json::to_vec_pretty(&v1_json).unwrap()).unwrap();

        let summaries = list_profiles_at(&path, mode).unwrap();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].id, "legacy-v1");
        assert_eq!(summaries[0].name, "Legacy App");

        // 磁盘文件应已被自动重写为 v2 密文且不含明文私钥/名称
        let upgraded = fs::read_to_string(&path).unwrap();
        assert!(!upgraded.contains(secret));
        assert!(!upgraded.contains("Legacy App"));
        let env: EncryptedVaultEnvelope = serde_json::from_str(&upgraded).unwrap();
        assert_eq!(env.version, 2);
        assert_eq!(env.alg, VAULT_ALG);

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn test_legacy_migration_is_idempotent_and_skips_invalid() {
        let path = temp_vault_path("migrate");
        let mode = test_mode();
        let k1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let k2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

        let res1 = migrate_legacy_profiles_at(
            &path,
            mode,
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
            mode,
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

    #[test]
    fn test_save_profile_rejects_oversized_name() {
        let path = temp_vault_path("oversized_name");
        let mode = VaultKeyMode::FixedKey([7u8; MASTER_KEY_LEN]);
        let long_name = "a".repeat(MAX_PROFILE_NAME_CHARS + 1);
        let err = save_profile_at(
            &path,
            mode,
            None,
            &long_name,
            Some(Zeroizing::new(
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string(),
            )),
        )
        .unwrap_err();
        assert!(err.contains("too long"));
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn test_should_allow_keychain_fallback_blocks_downgrade_and_auth_errors() {
        assert!(!should_allow_keychain_fallback(
            Some(PROTECTION_OS_KEYCHAIN),
            "ERR_CODE:XLOG_VAULT_KEYCHAIN_UNAVAILABLE|generic"
        ));
        assert!(!should_allow_keychain_fallback(
            None,
            "ERR_CODE:XLOG_VAULT_KEYCHAIN_UNAVAILABLE|OSStatus -128 User canceled"
        ));
        assert!(!should_allow_keychain_fallback(
            None,
            "ERR_CODE:XLOG_VAULT_KEYCHAIN_UNAVAILABLE|OSStatus -25293"
        ));
        assert!(!should_allow_keychain_fallback(
            None,
            "ERR_CODE:XLOG_VAULT_KEYCHAIN_UNAVAILABLE|OSStatus -25308"
        ));
        assert!(should_allow_keychain_fallback(
            None,
            "ERR_CODE:XLOG_VAULT_KEYCHAIN_UNAVAILABLE|missing entitlement"
        ));
    }
}
