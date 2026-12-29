//! iOS 开发者模式检查与本地 DDI（Cryptex1 / Personalized / Legacy）发现与挂载。
//!
//! 不随包内置任何 Apple 专有 DDI 镜像；优先扫描用户配置目录与环境变量，
//! 默认系统目录委托 [`crate::host`] 提供。

use crate::ios::rsd::{IosRsdSession, RSD_CRYPTEXD, connect_rsd_stream, map_ios_idevice_error};
use crate::ios::{
    IosDeviceCache, is_device_locked_idevice_error, is_pairing_or_trust_idevice_error,
};
use idevice::IdeviceError;
use idevice::IdeviceService;
use idevice::provider::{IdeviceProvider, UsbmuxdProvider};
use idevice::services::amfi::AmfiClient;
use idevice::services::cryptexd::{
    Cryptex1Assets, CryptexInstallRequest, CryptexdClient, CryptexdError, FEATURE_CRYPTEX_INSTALL,
    FEATURE_READ_IDENTIFIERS,
};
use idevice::services::lockdown::LockdownClient;
use idevice::services::mobile_image_mounter::ImageMounter;
use idevice::tss::{TSSRequest, select_build_identity, select_cryptex_build_identity};
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// AMFI 开发者模式查询超时。
const AMFI_TIMEOUT: Duration = Duration::from_secs(3);
/// 本地 DDI 挂载（含 TSS 签名与上传）超时。
const DDI_MOUNT_TIMEOUT: Duration = Duration::from_secs(45);
/// Lockdown 元数据查询超时。
const LOCKDOWN_QUERY_TIMEOUT: Duration = Duration::from_secs(4);
/// DDI 目录扫描最大递归深度（兼容 GitHub 压缩包多出一层顶层目录的嵌套解压结构）。
const DDI_SCAN_MAX_DEPTH: usize = 6;
/// DDI 目录扫描最大目录数量上限（防止用户误选根目录/大目录导致内存与 IO 失控）。
const MAX_DDI_SCAN_DIRS: usize = 3000;
/// 本地 DDI 目录扫描超时。
const DDI_SCAN_TIMEOUT: Duration = Duration::from_secs(5);
/// Cryptex1 DDI 清单载荷键列表。
const CRYPTEX1_PAYLOAD_KEYS: [&str; 4] = [
    "Cryptex1,GenericDmg",
    "Cryptex1,GenericTrustCache",
    "Cryptex1,CryptexInfoPlist",
    "Cryptex1,GenericVolume",
];
/// DDI 镜像单文件体积上限（512 MiB，防止误读异常超大文件）。
const MAX_DDI_FILE_BYTES: u64 = 512 * 1024 * 1024;
/// DDI 清单文件（BuildManifest.plist）体积上限（16 MiB）。
const MAX_DDI_MANIFEST_BYTES: u64 = 16 * 1024 * 1024;

/// 检测 iOS 27+ 设备是否已安装 `com.apple.MobileAsset.DDI` Cryptex1 镜像。
async fn is_cryptex_ddi_installed(session: &mut IosRsdSession) -> Result<bool, IdeviceError> {
    let stream = connect_rsd_stream(session, RSD_CRYPTEXD).await?;
    let client = CryptexdClient::new(stream).await?;
    Ok(client
        .copy_installed()
        .await?
        .into_iter()
        .any(|c| c.identifier == "com.apple.MobileAsset.DDI"))
}

/// 在已建立的 RSD 会话上完成 Cryptex1 DDI 个性化签名与安装（每步独立建连满足 daemon 协议约束）。
async fn install_cryptex_ddi(
    session: &mut IosRsdSession,
    assets: &Cryptex1Assets,
) -> Result<(), IdeviceError> {
    let chip_instance = {
        let stream = connect_rsd_stream(session, RSD_CRYPTEXD).await?;
        CryptexdClient::new(stream)
            .await?
            .read_personalization_identifiers()
            .await?
    };
    let nonce = {
        let stream = connect_rsd_stream(session, RSD_CRYPTEXD).await?;
        CryptexdClient::new(stream)
            .await?
            .cryptex_nonce(assets.nonce_domain()?)
            .await?
    };

    let mut request = TSSRequest::new();
    request.add_cryptex1_tags(&assets.build_identity, &chip_instance, &nonce)?;
    let response = request
        .send()
        .await?
        .into_dictionary()
        .ok_or(CryptexdError::MissingField("(TSS response)"))?;
    let im4m = response
        .get("Cryptex1,Ticket")
        .or_else(|| response.get("ApImg4Ticket"))
        .and_then(|v| v.as_data())
        .ok_or(CryptexdError::MissingField("Cryptex1,Ticket"))?
        .to_vec();

    let stream = connect_rsd_stream(session, RSD_CRYPTEXD).await?;
    CryptexdClient::new(stream)
        .await?
        .install(CryptexInstallRequest::new(
            assets.image.clone(),
            assets.trustcache.clone(),
            im4m,
            assets.info.clone(),
            assets.volumehash.clone(),
            assets.cryptex1_properties()?,
        ))
        .await?;

    if is_cryptex_ddi_installed(session).await? {
        Ok(())
    } else {
        Err(IdeviceError::ImageNotMounted)
    }
}

/// 个性化开发者磁盘镜像（iOS 17–26 Personalized DDI）文件路径集合。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PersonalizedDdiPaths {
    pub image: PathBuf,
    pub trustcache: PathBuf,
    pub build_manifest: PathBuf,
}

/// 解析 iOS 版本号字符串（如 `"17.4.1"`、`"18.0"`、`"16"`）的主/次版本号。
pub(crate) fn parse_ios_major_minor(version: &str) -> Option<(u32, u32)> {
    let trimmed = version.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = trimmed.split('.');
    let major: u32 = parts.next()?.trim().parse().ok()?;
    let minor: u32 = match parts.next() {
        Some(m) => {
            let digits: String = m
                .trim()
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if digits.is_empty() {
                0
            } else {
                digits.parse().ok()?
            }
        }
        None => 0,
    };
    Some((major, minor))
}

/// 格式化 DDI 挂载失败错误；若命中 TSS/网络错误特征，补充直连 `gs.apple.com` 与代理限制说明。
fn format_ddi_mount_error(err: &impl std::fmt::Display) -> String {
    let msg = err.to_string();
    let lower = msg.to_ascii_lowercase();
    let is_net_or_tss = lower.contains("gs.apple.com")
        || lower.contains("tss")
        || lower.contains("http")
        || lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("connection refused")
        || lower.contains("connection reset")
        || lower.contains("dns")
        || lower.contains("resolve");
    if is_net_or_tss {
        format!(
            "ERR_CODE:IOS_DDI_MOUNT_FAILED|{msg} (Note: initial DDI personalization requires direct access to http://gs.apple.com; idevice TSS does not use system HTTP proxies)"
        )
    } else {
        format!("ERR_CODE:IOS_DDI_MOUNT_FAILED|{msg}")
    }
}

/// 收集跨平台候选本地 DDI 搜索根目录（自定义目录与环境变量优先，默认根委托 `crate::host`）。
fn collect_local_ddi_roots(custom_dir: Option<&str>) -> Vec<PathBuf> {
    let mut roots = Vec::new();

    if let Some(dir) = custom_dir.map(str::trim).filter(|s| !s.is_empty()) {
        roots.push(PathBuf::from(dir));
    }

    if let Ok(env_dir) = std::env::var("LOGCAT_STUDIO_IOS_DDI_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            roots.push(PathBuf::from(trimmed));
        }
    }

    for default_root in crate::host::default_ios_ddi_search_roots() {
        if !roots.contains(&default_root) {
            roots.push(default_root);
        }
    }

    roots
}

/// 受限深度与数量扫描目录列表（跳过符号链接，防循环引用与全盘遍历）。
fn walk_dirs_bounded(roots: &[PathBuf], max_depth: usize) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = roots
        .iter()
        .filter(|p| p.is_dir())
        .rev()
        .map(|p| (p.clone(), 0))
        .collect();

    while let Some((dir, depth)) = stack.pop() {
        if dirs.len() >= MAX_DDI_SCAN_DIRS {
            break;
        }
        dirs.push(dir.clone());
        if depth >= max_depth {
            continue;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<PathBuf> = read_dir
            .flatten()
            .filter_map(|entry| {
                let ft = entry.file_type().ok()?;
                if !ft.is_dir() || ft.is_symlink() {
                    return None;
                }
                let path = entry.path();
                let meta = entry.metadata().ok()?;
                if crate::host::is_symlink_or_junction(&path, &meta) {
                    return None;
                }
                Some(path)
            })
            .collect();
        children.sort();
        for child in children.into_iter().rev() {
            if dirs.len() + stack.len() >= MAX_DDI_SCAN_DIRS {
                break;
            }
            stack.push((child, depth + 1));
        }
    }
    dirs
}

/// 安全解析 `BuildManifest.plist` 中声明的相对资产路径（拒绝绝对路径、盘符前缀、`.`/`..`、控制字符与符号链接逃逸）。
pub(crate) fn resolve_manifest_rel_path(base: &Path, rel: &str) -> Option<PathBuf> {
    let trimmed = rel.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.chars().any(|c| c.is_control())
    {
        return None;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return None;
    }
    let mut out = base.to_path_buf();
    let mut has_part = false;
    for part in trimmed.split(['/', '\\']) {
        if part.is_empty() {
            continue;
        }
        if part == "." || part == ".." {
            return None;
        }
        has_part = true;
        out.push(part);
        // 拒绝路径中间或末尾的符号链接，防止恶意解压包通过 symlink 逃逸 DDI 目录
        let meta = std::fs::symlink_metadata(&out).ok()?;
        if meta.file_type().is_symlink() {
            return None;
        }
    }
    if !has_part {
        return None;
    }
    let meta = std::fs::symlink_metadata(&out).ok()?;
    if !meta.is_file() {
        return None;
    }
    let canon_base = std::fs::canonicalize(base).ok()?;
    let canon_out = std::fs::canonicalize(&out).ok()?;
    if canon_out.starts_with(&canon_base) {
        Some(out)
    } else {
        None
    }
}

/// 判断目录路径是否明确属于非 iOS 平台镜像目录（防止误选 `macOS_DDI` / `tvOS_DDI` / `watchOS_DDI` / `xrOS_DDI`）。
fn is_non_ios_ddi_dir_path(dir: &Path) -> bool {
    dir.components().any(|comp| {
        let lower = comp.as_os_str().to_string_lossy().to_ascii_lowercase();
        matches!(
            lower.as_str(),
            "macos_ddi"
                | "tvos_ddi"
                | "watchos_ddi"
                | "xros_ddi"
                | "appletvos"
                | "watchos"
                | "xros"
        ) || lower.contains("macos_ddi")
            || lower.contains("tvos_ddi")
            || lower.contains("watchos_ddi")
            || lower.contains("xros_ddi")
            || lower.contains("appletvos")
            || lower.contains("watchos")
            || lower.contains("xros")
    })
}

/// 校验已解析的 `BuildManifest.plist` 字典是否适用于 iOS/iPadOS/iPod 设备。
///
/// 实际 Xcode 中 `macOS_DDI` / `tvOS_DDI` / `watchOS_DDI` / `xrOS_DDI` 与 `iOS_DDI`
/// 均同时包含 `PersonalizedDMG` 与 `Cryptex1,GenericDmg`，必须依据 `SupportedProductTypes` 区分。
fn is_ios_build_manifest_dict(dict: &plist::Dictionary, dir: &Path) -> bool {
    if let Some(types) = dict.get("SupportedProductTypes").and_then(|v| v.as_array())
        && !types.is_empty()
    {
        return types.iter().any(|v| {
            v.as_string().is_some_and(|s| {
                s.starts_with("iPhone") || s.starts_with("iPad") || s.starts_with("iPod")
            })
        });
    }
    !is_non_ios_ddi_dir_path(dir)
}

/// 从单个 `BuildIdentity` 提取 `PersonalizedDMG` 与 `LoadableTrustCache` 安全路径。
fn extract_personalized_from_identity(
    dir: &Path,
    manifest_path: &Path,
    id: &plist::Dictionary,
) -> Option<PersonalizedDdiPaths> {
    let manifest = id.get("Manifest")?.as_dictionary()?;
    let dmg_rel = manifest
        .get("PersonalizedDMG")
        .and_then(|d| d.as_dictionary())
        .and_then(|d| d.get("Info"))
        .and_then(|d| d.as_dictionary())
        .and_then(|d| d.get("Path"))
        .and_then(|v| v.as_string())?;
    let tc_rel = manifest
        .get("LoadableTrustCache")
        .and_then(|d| d.as_dictionary())
        .and_then(|d| d.get("Info"))
        .and_then(|d| d.as_dictionary())
        .and_then(|d| d.get("Path"))
        .and_then(|v| v.as_string())?;
    let image = resolve_manifest_rel_path(dir, dmg_rel)?;
    let trustcache = resolve_manifest_rel_path(dir, tc_rel)?;
    Some(PersonalizedDdiPaths {
        image,
        trustcache,
        build_manifest: manifest_path.to_path_buf(),
    })
}

/// 从已解析的 `BuildManifest.plist` 字典提取真实的 `PersonalizedDMG` 与 `LoadableTrustCache` 路径。
/// 若传入目标设备的 `(BoardId, ChipID)`，优先调用 `select_build_identity` 精确匹配该机型身份。
fn parse_personalized_paths_from_dict(
    dir: &Path,
    manifest_path: &Path,
    dict: &plist::Dictionary,
    device_ids: Option<(u64, u64)>,
) -> Option<PersonalizedDdiPaths> {
    if let Some((board_id, chip_id)) = device_ids {
        let matched = select_build_identity(dict, board_id, chip_id, None).ok()?;
        return extract_personalized_from_identity(dir, manifest_path, matched);
    }
    let identities = dict.get("BuildIdentities").and_then(|v| v.as_array())?;
    for id in identities {
        if let Some(id_dict) = id.as_dictionary()
            && let Some(found) = extract_personalized_from_identity(dir, manifest_path, id_dict)
        {
            return Some(found);
        }
    }
    None
}

/// 检查给定目录是否包含完整的 iOS 17–26 Personalized DDI 三件套
/// （优先解析 `BuildManifest.plist` 中的编号文件名，并过滤非 iOS 平台镜像；回退兼容 `Image.dmg` 布局且校验符号链接）。
fn personalized_ddi_in_dir(
    dir: &Path,
    device_ids: Option<(u64, u64)>,
) -> Option<PersonalizedDdiPaths> {
    if is_non_ios_ddi_dir_path(dir) {
        return None;
    }
    let build_manifest = resolve_manifest_rel_path(dir, "BuildManifest.plist")?;
    let meta = std::fs::metadata(&build_manifest).ok()?;
    if meta.len() > MAX_DDI_MANIFEST_BYTES {
        return None;
    }
    let raw = std::fs::read(&build_manifest).ok()?;
    if let Ok(val) = plist::Value::from_reader(Cursor::new(&raw))
        && let Some(dict) = val.as_dictionary()
    {
        if !is_ios_build_manifest_dict(dict, dir) {
            return None;
        }
        if let Some(found) =
            parse_personalized_paths_from_dict(dir, &build_manifest, dict, device_ids)
        {
            return Some(found);
        }
        // 当调用方指定了 (BoardId, ChipID) 且此清单不含匹配机型时，不要误回退至 Image.dmg
        if device_ids.is_some() {
            return None;
        }
    }
    let image = resolve_manifest_rel_path(dir, "Image.dmg")?;
    let trustcache = resolve_manifest_rel_path(dir, "Image.dmg.trustcache")?;
    Some(PersonalizedDdiPaths {
        image,
        trustcache,
        build_manifest,
    })
}

/// 按可选 `(BoardId, ChipID)` 优先匹配 iOS 17–26 Personalized DDI；若全部目录均未命中机型，回退至首个可用清单。
fn discover_local_personalized_ddi_for_device(
    roots: &[PathBuf],
    device_ids: Option<(u64, u64)>,
) -> Option<PersonalizedDdiPaths> {
    let scan_once = |target_ids: Option<(u64, u64)>| -> Option<PersonalizedDdiPaths> {
        for root in roots {
            if !root.is_dir() {
                continue;
            }
            for rel in [
                "",
                "Restore",
                "PersonalizedImages/Xcode_iOS_DDI_Personalized/Restore",
                "iOS_DDI/Restore",
            ] {
                let candidate = if rel.is_empty() {
                    root.clone()
                } else {
                    root.join(rel)
                };
                if let Some(found) = personalized_ddi_in_dir(&candidate, target_ids) {
                    return Some(found);
                }
            }
        }
        for dir in walk_dirs_bounded(roots, DDI_SCAN_MAX_DEPTH) {
            if let Some(found) = personalized_ddi_in_dir(&dir, target_ids) {
                return Some(found);
            }
        }
        None
    };

    if device_ids.is_some() {
        return scan_once(device_ids).or_else(|| scan_once(None));
    }
    scan_once(None)
}

/// 在给定根目录列表中查找 iOS 17–26 Personalized DDI（供无设备上下文扫描与单测复用）。
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn discover_local_personalized_ddi_in(
    roots: &[PathBuf],
) -> Option<PersonalizedDdiPaths> {
    discover_local_personalized_ddi_for_device(roots, None)
}

/// 从 `BuildIdentity` 提取指定 Cryptex1 资产键的安全相对路径。
fn cryptex_payload_rel_path<'a>(identity: &'a plist::Dictionary, key: &str) -> Option<&'a str> {
    identity
        .get("Manifest")
        .and_then(|m| m.as_dictionary())
        .and_then(|m| m.get(key))
        .and_then(|e| e.as_dictionary())
        .and_then(|e| e.get("Info"))
        .and_then(|i| i.as_dictionary())
        .and_then(|i| i.get("Path"))
        .and_then(|p| p.as_string())
}

/// 判断目录是否为合法的 iOS 27+ Cryptex1 DDI `Restore` 目录
/// （严格解析 plist、过滤非 iOS 平台、校验 `select_cryptex_build_identity` 与全部 4 个载荷存在且未逃逸目录）。
fn is_cryptex_ddi_dir(dir: &Path) -> bool {
    if is_non_ios_ddi_dir_path(dir) {
        return false;
    }
    let Some(manifest) = resolve_manifest_rel_path(dir, "BuildManifest.plist") else {
        return false;
    };
    let Ok(meta) = std::fs::metadata(&manifest) else {
        return false;
    };
    if meta.len() > MAX_DDI_MANIFEST_BYTES {
        return false;
    }
    let Ok(raw) = std::fs::read(&manifest) else {
        return false;
    };
    let Ok(val) = plist::Value::from_reader(Cursor::new(&raw)) else {
        return false;
    };
    let Some(dict) = val.as_dictionary() else {
        return false;
    };
    if !is_ios_build_manifest_dict(dict, dir) {
        return false;
    }
    let Ok(identity) = select_cryptex_build_identity(dict) else {
        return false;
    };
    CRYPTEX1_PAYLOAD_KEYS.iter().all(|key| {
        cryptex_payload_rel_path(identity, key)
            .and_then(|rel| resolve_manifest_rel_path(dir, rel))
            .is_some()
    })
}

/// 安全加载 Cryptex1 DDI 载荷（替代无边界与无路径校验的上游 `Cryptex1Assets::load`）。
async fn load_bounded_cryptex1_assets(ddi_dir: &Path) -> Result<Cryptex1Assets, String> {
    let manifest_path = resolve_manifest_rel_path(ddi_dir, "BuildManifest.plist")
        .ok_or_else(|| "Invalid or missing BuildManifest.plist".to_string())?;
    let manifest_bytes = read_bounded_ddi_file(
        &manifest_path,
        MAX_DDI_MANIFEST_BYTES,
        "BuildManifest.plist",
    )
    .await?;
    let manifest_dict: plist::Dictionary = plist::from_bytes(&manifest_bytes)
        .map_err(|e| format!("Invalid BuildManifest.plist: {e}"))?;
    if !is_ios_build_manifest_dict(&manifest_dict, ddi_dir) {
        return Err("BuildManifest.plist does not target iOS".to_string());
    }
    let build_identity = select_cryptex_build_identity(&manifest_dict)
        .map_err(|e| format!("Missing Cryptex1 build identity: {e}"))?
        .clone();

    let mut payloads: Vec<Vec<u8>> = Vec::with_capacity(CRYPTEX1_PAYLOAD_KEYS.len());
    for (idx, key) in CRYPTEX1_PAYLOAD_KEYS.iter().enumerate() {
        let rel = cryptex_payload_rel_path(&build_identity, key)
            .ok_or_else(|| format!("BuildManifest missing payload path for {key}"))?;
        let path = resolve_manifest_rel_path(ddi_dir, rel)
            .ok_or_else(|| format!("Invalid or missing DDI payload path for {key}"))?;
        let limit = if idx == 0 {
            MAX_DDI_FILE_BYTES
        } else {
            MAX_DDI_MANIFEST_BYTES
        };
        payloads.push(read_bounded_ddi_file(&path, limit, key).await?);
    }

    let mut iter = payloads.into_iter();
    Ok(Cryptex1Assets::from_parts(
        iter.next().unwrap_or_default(),
        iter.next().unwrap_or_default(),
        iter.next().unwrap_or_default(),
        iter.next().unwrap_or_default(),
        build_identity,
    ))
}

/// 在给定根目录列表中查找 iOS 27+ Cryptex1 DDI 目录。
pub(crate) fn discover_local_cryptex_ddi_in(roots: &[PathBuf]) -> Option<PathBuf> {
    for root in roots {
        if !root.is_dir() {
            continue;
        }
        for rel in [
            "",
            "Restore",
            "iOS_DDI/Restore",
            "PersonalizedImages/Xcode_iOS_DDI_Personalized/Restore",
        ] {
            let candidate = if rel.is_empty() {
                root.clone()
            } else {
                root.join(rel)
            };
            if is_cryptex_ddi_dir(&candidate) {
                return Some(candidate);
            }
        }
    }
    walk_dirs_bounded(roots, DDI_SCAN_MAX_DEPTH)
        .into_iter()
        .find(|dir| is_cryptex_ddi_dir(dir))
}

/// 在给定根目录列表中查找匹配指定 iOS `major.minor` 的旧版 Developer Disk Image（iOS ≤16），过滤非 iOS 平台目录。
pub(crate) fn discover_local_legacy_ddi_in(
    roots: &[PathBuf],
    major: u32,
    minor: u32,
) -> Option<(PathBuf, PathBuf)> {
    let prefix = format!("{major}.{minor}");
    let prefix_space = format!("{prefix} ");
    let prefix_dot = format!("{prefix}.");
    for dir in walk_dirs_bounded(roots, DDI_SCAN_MAX_DEPTH) {
        if is_non_ios_ddi_dir_path(&dir) {
            continue;
        }
        let Some(name) = dir.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if (name == prefix || name.starts_with(&prefix_space) || name.starts_with(&prefix_dot))
            && let (Some(img), Some(sig)) = (
                resolve_manifest_rel_path(&dir, "DeveloperDiskImage.dmg"),
                resolve_manifest_rel_path(&dir, "DeveloperDiskImage.dmg.signature"),
            )
        {
            return Some((img, sig));
        }
    }
    None
}

/// 读取受体积上限约束的本地 DDI 文件内容（防超大文件 OOM）。
async fn read_bounded_ddi_file(
    path: &Path,
    max_bytes: u64,
    label: &str,
) -> Result<Vec<u8>, String> {
    let meta = tokio::fs::metadata(path)
        .await
        .map_err(|e| format!("Failed to stat {label} ({}): {e}", path.display()))?;
    if meta.len() > max_bytes {
        return Err(format!("{label} exceeds safe size limit"));
    }
    tokio::fs::read(path)
        .await
        .map_err(|e| format!("Failed to read {label} ({}): {e}", path.display()))
}

/// 查询 Lockdown 基础值（`UniqueChipID` 与 `ProductVersion`）。
pub(crate) async fn query_lockdown_ecid_and_version(
    provider: &UsbmuxdProvider,
) -> Result<(Option<u64>, Option<String>), String> {
    tokio::time::timeout(LOCKDOWN_QUERY_TIMEOUT, async {
        let mut lockdown = LockdownClient::connect(provider)
            .await
            .map_err(|e| map_ios_idevice_error(&e, "Failed to connect Lockdown"))?;
        let pairing = provider
            .get_pairing_file()
            .await
            .map_err(|e| map_ios_idevice_error(&e, "Failed to read pairing record"))?;
        lockdown
            .start_session(&pairing)
            .await
            .map_err(|e| map_ios_idevice_error(&e, "Failed to start Lockdown session"))?;
        let ecid = lockdown
            .get_value(Some("UniqueChipID"), None)
            .await
            .ok()
            .and_then(|v| v.as_unsigned_integer());
        let version = lockdown
            .get_value(Some("ProductVersion"), None)
            .await
            .ok()
            .and_then(|v| v.as_string().map(str::to_string));
        Ok((ecid, version))
    })
    .await
    .map_err(|_| "Timed out querying iOS device metadata".to_string())?
}

/// 检查开发者模式与 DDI 挂载状态，并在本机存在 DDI 时按需自动挂载。
///
/// 返回 `Ok(true)` 表示刚刚新挂载了 DDI（调用方应重开 RSD 会话并重试一次）；
/// 返回 `Ok(false)` 表示 DDI 本已挂载（若服务仍缺失，应提示该机型/系统不支持）。
pub(crate) async fn ensure_ios_developer_ready(
    cache: &IosDeviceCache,
    provider: &UsbmuxdProvider,
    rsd_session: Option<&mut IosRsdSession>,
) -> Result<bool, String> {
    // 按设备粒度串行化 DDI 挂载，并记录入锁前代际号：若等待期间并发同伴已完成挂载，返回 Ok(true) 让调用方重开 RSD
    let epoch_before = cache.get_ddi_mount_epoch(&provider.udid);
    let mount_lock = cache.ddi_mount_lock(&provider.udid);
    let _mount_guard = mount_lock.lock().await;
    if cache.get_ddi_mount_epoch(&provider.udid) > epoch_before {
        return Ok(true);
    }
    let custom_ddi_dir = cache.get_custom_ddi_dir();

    // 第一步：通过 AMFI 检查开发者模式；若关闭则尝试在设备设置中显示开关并提示用户开启
    let dev_mode_check = tokio::time::timeout(AMFI_TIMEOUT, async {
        let mut amfi = AmfiClient::connect(provider).await?;
        let enabled = amfi.get_developer_mode_status().await?;
        if !enabled {
            let _ = amfi.reveal_developer_mode_option_in_ui().await;
        }
        Ok::<bool, IdeviceError>(enabled)
    })
    .await;

    if let Ok(Ok(false)) = dev_mode_check {
        return Err("ERR_CODE:IOS_DEV_MODE_OFF".to_string());
    }
    if let Ok(Err(ref e)) = dev_mode_check {
        if is_device_locked_idevice_error(e) {
            return Err("ERR_CODE:IOS_LOCKED".to_string());
        }
        if is_pairing_or_trust_idevice_error(e) {
            return Err("ERR_CODE:IOS_UNTRUSTED".to_string());
        }
    }

    let (ecid_opt, version_opt) = query_lockdown_ecid_and_version(provider).await?;
    let (major, minor) = version_opt
        .as_deref()
        .and_then(parse_ios_major_minor)
        .unwrap_or((17, 0));

    // 第二步：iOS 27+ Cryptex1 DDI 通道（严格校验 RSD features 含 CryptexInstall + ReadIdentifiers；
    // 若系统主版本 < 27 且目录缺失或安装失败，允许回落至 Step 3 的 Personalized DDI）
    if let Some(sess) = rsd_session
        && let Some(cryptex_svc) = sess.handshake.services.get(RSD_CRYPTEXD)
        && let Some(features) = cryptex_svc.features.as_deref()
        && features.iter().any(|f| f == FEATURE_CRYPTEX_INSTALL)
        && features.iter().any(|f| f == FEATURE_READ_IDENTIFIERS)
    {
        if let Ok(true) = tokio::time::timeout(AMFI_TIMEOUT, is_cryptex_ddi_installed(sess))
            .await
            .unwrap_or(Ok(false))
        {
            return Ok(false);
        }
        let custom_dir_scan = custom_ddi_dir.clone();
        let scan_res = tokio::time::timeout(
            DDI_SCAN_TIMEOUT,
            tokio::task::spawn_blocking(move || {
                let roots = collect_local_ddi_roots(custom_dir_scan.as_deref());
                discover_local_cryptex_ddi_in(&roots)
            }),
        )
        .await;

        let ddi_dir_opt = match scan_res {
            Ok(Ok(opt)) => opt,
            Ok(Err(e)) => return Err(format!("DDI scan task failed: {e}")),
            Err(_) => {
                return Err(format_ddi_mount_error(
                    &"Timed out scanning local DDI directories",
                ));
            }
        };

        if let Some(ddi_dir) = ddi_dir_opt {
            let install_res = tokio::time::timeout(DDI_MOUNT_TIMEOUT, async {
                let assets = load_bounded_cryptex1_assets(&ddi_dir)
                    .await
                    .map_err(|e| format_ddi_mount_error(&e))?;
                Box::pin(install_cryptex_ddi(sess, &assets))
                    .await
                    .map_err(|e| format_ddi_mount_error(&e))?;
                Ok::<(), String>(())
            })
            .await;
            match install_res {
                Ok(Ok(())) => {
                    cache.bump_ddi_mount_epoch(&provider.udid);
                    return Ok(true);
                }
                Ok(Err(err)) if major >= 27 => return Err(err),
                Err(_) if major >= 27 => {
                    return Err(format_ddi_mount_error(&"Timed out installing Cryptex1 DDI"));
                }
                Ok(Err(_)) | Err(_) => {
                    // iOS < 27 下回落尝试 Personalized DDI
                }
            }
        } else if major >= 27 {
            return Err("ERR_CODE:IOS_DDI_REQUIRED".to_string());
        }
    }

    // 第三步：iOS 17–26 Personalized DDI 或 iOS ≤16 Legacy Developer DDI
    let image_type = if major >= 17 {
        "Personalized"
    } else {
        "Developer"
    };
    let mut device_ids: Option<(u64, u64)> = None;
    let mounted = tokio::time::timeout(AMFI_TIMEOUT, async {
        let mut mounter = ImageMounter::connect(provider).await?;
        let is_mounted = match mounter.lookup_image(image_type).await {
            Ok(sig) => !sig.is_empty(),
            Err(IdeviceError::NotFound | IdeviceError::ImageNotMounted) => false,
            Err(e) if is_pairing_or_trust_idevice_error(&e) => return Err(e),
            Err(_) => {
                let devices = mounter.copy_devices().await?;
                !devices.is_empty()
            }
        };
        if !is_mounted
            && major >= 17
            && let Ok(ids) = mounter.query_personalization_identifiers(None).await
            && let (Some(board_id), Some(chip_id)) = (
                ids.get("BoardId").and_then(|v| v.as_unsigned_integer()),
                ids.get("ChipID").and_then(|v| v.as_unsigned_integer()),
            )
        {
            device_ids = Some((board_id, chip_id));
        }
        Ok::<bool, IdeviceError>(is_mounted)
    })
    .await;
    if let Ok(Ok(true)) = mounted {
        return Ok(false);
    }
    if let Ok(Err(ref e)) = mounted {
        if is_device_locked_idevice_error(e) {
            return Err("ERR_CODE:IOS_LOCKED".to_string());
        }
        if is_pairing_or_trust_idevice_error(e) {
            return Err("ERR_CODE:IOS_UNTRUSTED".to_string());
        }
    }

    if major >= 17 {
        let custom_dir_scan = custom_ddi_dir.clone();
        let paths = tokio::time::timeout(
            DDI_SCAN_TIMEOUT,
            tokio::task::spawn_blocking(move || {
                let roots = collect_local_ddi_roots(custom_dir_scan.as_deref());
                discover_local_personalized_ddi_for_device(&roots, device_ids)
            }),
        )
        .await
        .map_err(|_| format_ddi_mount_error(&"Timed out scanning local DDI directories"))?
        .map_err(|e| format!("DDI scan task failed: {e}"))?
        .ok_or_else(|| "ERR_CODE:IOS_DDI_REQUIRED".to_string())?;

        let ecid = ecid_opt.ok_or_else(|| {
            "ERR_CODE:IOS_DDI_MOUNT_FAILED|Missing device UniqueChipID".to_string()
        })?;

        tokio::time::timeout(DDI_MOUNT_TIMEOUT, async {
            let image = read_bounded_ddi_file(&paths.image, MAX_DDI_FILE_BYTES, "PersonalizedDMG")
                .await
                .map_err(|e| format_ddi_mount_error(&e))?;
            let trustcache = read_bounded_ddi_file(
                &paths.trustcache,
                MAX_DDI_MANIFEST_BYTES,
                "LoadableTrustCache",
            )
            .await
            .map_err(|e| format_ddi_mount_error(&e))?;
            let manifest = read_bounded_ddi_file(
                &paths.build_manifest,
                MAX_DDI_MANIFEST_BYTES,
                "BuildManifest.plist",
            )
            .await
            .map_err(|e| format_ddi_mount_error(&e))?;
            let mut mounter = ImageMounter::connect(provider)
                .await
                .map_err(|e| format_ddi_mount_error(&e))?;
            Box::pin(
                mounter.mount_personalized(provider, image, trustcache, &manifest, None, ecid),
            )
            .await
            .map_err(|e| format_ddi_mount_error(&e))?;
            Ok::<(), String>(())
        })
        .await
        .map_err(|_| format_ddi_mount_error(&"Timed out mounting personalized DDI"))??;
        cache.bump_ddi_mount_epoch(&provider.udid);
        Ok(true)
    } else {
        let custom_dir_scan = custom_ddi_dir;
        let (img_path, sig_path) = tokio::time::timeout(
            DDI_SCAN_TIMEOUT,
            tokio::task::spawn_blocking(move || {
                let roots = collect_local_ddi_roots(custom_dir_scan.as_deref());
                discover_local_legacy_ddi_in(&roots, major, minor)
            }),
        )
        .await
        .map_err(|_| format_ddi_mount_error(&"Timed out scanning local DDI directories"))?
        .map_err(|e| format!("DDI scan task failed: {e}"))?
        .ok_or_else(|| "ERR_CODE:IOS_DDI_REQUIRED".to_string())?;

        tokio::time::timeout(DDI_MOUNT_TIMEOUT, async {
            let image =
                read_bounded_ddi_file(&img_path, MAX_DDI_FILE_BYTES, "DeveloperDiskImage.dmg")
                    .await
                    .map_err(|e| format_ddi_mount_error(&e))?;
            let signature = read_bounded_ddi_file(
                &sig_path,
                MAX_DDI_MANIFEST_BYTES,
                "DeveloperDiskImage.dmg.signature",
            )
            .await
            .map_err(|e| format_ddi_mount_error(&e))?;
            let mut mounter = ImageMounter::connect(provider)
                .await
                .map_err(|e| format_ddi_mount_error(&e))?;
            mounter
                .mount_developer(&image, signature)
                .await
                .map_err(|e| format_ddi_mount_error(&e))?;
            Ok::<(), String>(())
        })
        .await
        .map_err(|_| format_ddi_mount_error(&"Timed out mounting developer DDI"))??;
        cache.bump_ddi_mount_epoch(&provider.udid);
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "logcat_ios_ddi_{tag}_{}_{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn discovers_personalized_cryptex_and_legacy_ddi_layouts() {
        let root = make_temp_dir("layouts");

        // Personalized DDI
        let p_dir = root.join("personalized/PersonalizedImages/Xcode_iOS_DDI_Personalized/Restore");
        std::fs::create_dir_all(&p_dir).unwrap();
        std::fs::write(p_dir.join("Image.dmg"), b"dmg").unwrap();
        std::fs::write(p_dir.join("Image.dmg.trustcache"), b"tc").unwrap();
        std::fs::write(p_dir.join("BuildManifest.plist"), b"plist").unwrap();
        assert_eq!(
            discover_local_personalized_ddi_in(&[root.join("personalized")]),
            Some(PersonalizedDdiPaths {
                image: p_dir.join("Image.dmg"),
                trustcache: p_dir.join("Image.dmg.trustcache"),
                build_manifest: p_dir.join("BuildManifest.plist"),
            })
        );

        // Cryptex1 DDI（合法清单 + 4 个载荷齐全）
        let c_dir = root.join("cryptex/Restore");
        std::fs::create_dir_all(&c_dir).unwrap();
        std::fs::write(c_dir.join("cryptex.dmg"), b"dmg").unwrap();
        std::fs::write(c_dir.join("cryptex.trustcache"), b"tc").unwrap();
        std::fs::write(c_dir.join("info.plist"), b"info").unwrap();
        std::fs::write(c_dir.join("volume.hash"), b"vh").unwrap();
        std::fs::write(
            c_dir.join("BuildManifest.plist"),
            br#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>SupportedProductTypes</key><array><string>iPhone16,1</string></array>
  <key>BuildIdentities</key><array><dict>
    <key>Info</key><dict><key>Variant</key><string>iOS Developer Disk Image Cryptex</string></dict>
    <key>Manifest</key><dict>
      <key>Cryptex1,GenericDmg</key><dict><key>Info</key><dict><key>Path</key><string>cryptex.dmg</string></dict></dict>
      <key>Cryptex1,GenericTrustCache</key><dict><key>Info</key><dict><key>Path</key><string>cryptex.trustcache</string></dict></dict>
      <key>Cryptex1,CryptexInfoPlist</key><dict><key>Info</key><dict><key>Path</key><string>info.plist</string></dict></dict>
      <key>Cryptex1,GenericVolume</key><dict><key>Info</key><dict><key>Path</key><string>volume.hash</string></dict></dict>
    </dict>
  </dict></array>
</dict></plist>"#,
        )
        .unwrap();
        assert_eq!(
            discover_local_cryptex_ddi_in(&[root.join("cryptex")]),
            Some(c_dir)
        );

        // Legacy DDI
        let l_dir = root.join("legacy/16.4 (20E247)");
        std::fs::create_dir_all(&l_dir).unwrap();
        std::fs::write(l_dir.join("DeveloperDiskImage.dmg"), b"dmg").unwrap();
        std::fs::write(l_dir.join("DeveloperDiskImage.dmg.signature"), b"sig").unwrap();
        assert_eq!(
            discover_local_legacy_ddi_in(&[root.join("legacy")], 16, 4),
            Some((
                l_dir.join("DeveloperDiskImage.dmg"),
                l_dir.join("DeveloperDiskImage.dmg.signature"),
            ))
        );
        assert_eq!(
            discover_local_legacy_ddi_in(&[root.join("legacy")], 15, 7),
            None
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn discovers_numbered_xcode_personalized_ddi_and_blocks_traversal() {
        let root = make_temp_dir("numbered_pdi");
        let r_dir = root.join("iOS_DDI/Restore");
        let fw_dir = r_dir.join("Firmware");
        std::fs::create_dir_all(&fw_dir).unwrap();
        let dmg = r_dir.join("022-22798-052.dmg");
        let tc = fw_dir.join("022-22798-052.dmg.trustcache");
        std::fs::write(&dmg, b"dmg").unwrap();
        std::fs::write(&tc, b"tc").unwrap();
        let manifest_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>BuildIdentities</key><array><dict>
    <key>Manifest</key><dict>
      <key>PersonalizedDMG</key><dict><key>Info</key><dict><key>Path</key><string>022-22798-052.dmg</string></dict></dict>
      <key>LoadableTrustCache</key><dict><key>Info</key><dict><key>Path</key><string>Firmware/022-22798-052.dmg.trustcache</string></dict></dict>
    </dict>
  </dict></array>
</dict></plist>"#;
        let mf = r_dir.join("BuildManifest.plist");
        std::fs::write(&mf, manifest_xml.as_bytes()).unwrap();

        assert_eq!(
            discover_local_personalized_ddi_in(std::slice::from_ref(&root)),
            Some(PersonalizedDdiPaths {
                image: dmg,
                trustcache: tc,
                build_manifest: mf,
            })
        );
        assert!(resolve_manifest_rel_path(&r_dir, "../escape.dmg").is_none());
        assert!(resolve_manifest_rel_path(&r_dir, "/etc/passwd").is_none());
        assert!(resolve_manifest_rel_path(&r_dir, "C:\\Windows\\system32").is_none());
        assert!(format_ddi_mount_error(&"failed connecting to gs.apple.com").contains("proxies"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn filters_non_ios_ddi_manifests_and_scans_depth_five() {
        let root = make_temp_dir("platform_filter");
        let make_ddi = |rel_dir: &str,
                        product_type: &str|
         -> (PathBuf, PathBuf, PathBuf, PathBuf) {
            let r_dir = root.join(rel_dir);
            let fw_dir = r_dir.join("Firmware");
            std::fs::create_dir_all(&fw_dir).unwrap();
            let dmg = r_dir.join("022-00001.dmg");
            let tc = fw_dir.join("022-00001.dmg.trustcache");
            std::fs::write(&dmg, b"dmg").unwrap();
            std::fs::write(&tc, b"tc").unwrap();
            let manifest_xml = format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>SupportedProductTypes</key><array><string>{product_type}</string></array>
  <key>BuildIdentities</key><array><dict>
    <key>Info</key><dict><key>Variant</key><string>iOS Developer Disk Image Cryptex</string></dict>
    <key>Manifest</key><dict>
      <key>PersonalizedDMG</key><dict><key>Info</key><dict><key>Path</key><string>022-00001.dmg</string></dict></dict>
      <key>LoadableTrustCache</key><dict><key>Info</key><dict><key>Path</key><string>Firmware/022-00001.dmg.trustcache</string></dict></dict>
      <key>Cryptex1,GenericDmg</key><dict><key>Info</key><dict><key>Path</key><string>022-00001.dmg</string></dict></dict>
      <key>Cryptex1,GenericTrustCache</key><dict><key>Info</key><dict><key>Path</key><string>Firmware/022-00001.dmg.trustcache</string></dict></dict>
      <key>Cryptex1,CryptexInfoPlist</key><dict><key>Info</key><dict><key>Path</key><string>022-00001.dmg</string></dict></dict>
      <key>Cryptex1,GenericVolume</key><dict><key>Info</key><dict><key>Path</key><string>022-00001.dmg</string></dict></dict>
    </dict>
  </dict></array>
</dict></plist>"#
            );
            let mf = r_dir.join("BuildManifest.plist");
            std::fs::write(&mf, manifest_xml.as_bytes()).unwrap();
            (r_dir, dmg, tc, mf)
        };

        // 仅含 macOS / watchOS 镜像时均不得误匹配
        make_ddi("macOS_DDI/Restore", "Mac14,10");
        make_ddi("watchOS_DDI/Restore", "Watch6,1");
        assert_eq!(
            discover_local_personalized_ddi_in(std::slice::from_ref(&root)),
            None
        );
        assert_eq!(
            discover_local_cryptex_ddi_in(std::slice::from_ref(&root)),
            None
        );

        // 同时存在 iOS 镜像时均应精准命中 iOS_DDI/Restore
        let (ios_dir, ios_dmg, ios_tc, ios_mf) = make_ddi("iOS_DDI/Restore", "iPhone16,1");
        assert_eq!(
            discover_local_personalized_ddi_in(std::slice::from_ref(&root)),
            Some(PersonalizedDdiPaths {
                image: ios_dmg,
                trustcache: ios_tc,
                build_manifest: ios_mf,
            })
        );
        assert_eq!(
            discover_local_cryptex_ddi_in(std::slice::from_ref(&root)),
            Some(ios_dir)
        );

        // 深度 5 嵌套解压目录仍应被扫描发现
        let deep_root = make_temp_dir("deep_five");
        let deep_dir = deep_root.join(
            "repo-main/DeveloperDiskImages/PersonalizedImages/Xcode_iOS_DDI_Personalized/Restore",
        );
        std::fs::create_dir_all(&deep_dir).unwrap();
        std::fs::write(deep_dir.join("Image.dmg"), b"dmg").unwrap();
        std::fs::write(deep_dir.join("Image.dmg.trustcache"), b"tc").unwrap();
        std::fs::write(deep_dir.join("BuildManifest.plist"), b"plist").unwrap();
        assert_eq!(
            discover_local_personalized_ddi_in(std::slice::from_ref(&deep_root)),
            Some(PersonalizedDdiPaths {
                image: deep_dir.join("Image.dmg"),
                trustcache: deep_dir.join("Image.dmg.trustcache"),
                build_manifest: deep_dir.join("BuildManifest.plist"),
            })
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&deep_root);
    }

    #[test]
    fn cryptex_rejects_corrupt_plist_and_legacy_skips_non_ios() {
        let root = make_temp_dir("corrupt_and_legacy");
        let corrupt = root.join("iOS_DDI/Restore");
        std::fs::create_dir_all(&corrupt).unwrap();
        // 包含关键字但 XML 损坏，必须返回 false 避免阻断后续目录
        std::fs::write(
            corrupt.join("BuildManifest.plist"),
            b"not plist Cryptex1,GenericDmg",
        )
        .unwrap();
        assert!(!is_cryptex_ddi_dir(&corrupt));

        // Legacy DDI 必须跳过 watchOS / tvOS 目录
        let watch_dir = root.join("watchOS/16.4");
        std::fs::create_dir_all(&watch_dir).unwrap();
        std::fs::write(watch_dir.join("DeveloperDiskImage.dmg"), b"w").unwrap();
        std::fs::write(watch_dir.join("DeveloperDiskImage.dmg.signature"), b"s").unwrap();
        assert_eq!(
            discover_local_legacy_ddi_in(std::slice::from_ref(&root), 16, 4),
            None
        );

        let ios_dir = root.join("DeviceSupport/16.4 (20E247)");
        std::fs::create_dir_all(&ios_dir).unwrap();
        std::fs::write(ios_dir.join("DeveloperDiskImage.dmg"), b"i").unwrap();
        std::fs::write(ios_dir.join("DeveloperDiskImage.dmg.signature"), b"s").unwrap();
        assert_eq!(
            discover_local_legacy_ddi_in(std::slice::from_ref(&root), 16, 4),
            Some((
                ios_dir.join("DeveloperDiskImage.dmg"),
                ios_dir.join("DeveloperDiskImage.dmg.signature"),
            ))
        );

        #[cfg(unix)]
        {
            let target = root.join("secret.txt");
            std::fs::write(&target, b"secret").unwrap();
            let link = ios_dir.join("escape.dmg");
            let _ = std::os::unix::fs::symlink(&target, &link);
            assert!(resolve_manifest_rel_path(&ios_dir, "escape.dmg").is_none());
        }

        let _ = std::fs::remove_dir_all(&root);
    }
}
