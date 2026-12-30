//! 纯 Rust APK / AAB / DEX 包体分析器核心引擎（零新增依赖、全平台秒级扫描）。
//!
//! 负责：
//! - ZIP / ZIP64 中央目录全量枚举、分类体积统计与 CRC-32 重复文件检测；
//! - APK Signature Scheme v1 / v2 / v3 / v3.1 检测；
//! - 二进制 `AndroidManifest.xml` 解码与 `resources.arsc` 应用名关联（[`axml`]）；
//! - Native `.so` 的 ELF `PT_LOAD` 与 ZIP 16 KB 页大小联合检查（[`elf16k`]）；
//! - 单条目就地预览（图片、解码 XML、文本、DEX 统计、`.so` 详情、Hex Dump）与双 APK Diff 对比。

pub mod arsc;
pub mod axml;
pub mod elf16k;
pub mod native_origin;

use crate::dex_index::{
    ApkDexIndex, MAX_ARCHIVE_FILE_BYTES, dex_entry_sort_key, is_dex_entry_name,
    normalize_dex_display_name, read_dex_header_stat,
};
use crate::models::{
    Apk16kSummary, ApkAbiStat, ApkAnalysisReport, ApkArchiveEntry, ApkCategoryDiff,
    ApkCategoryStat, ApkCompareReport, ApkDexFileStat, ApkDuplicateGroup, ApkEntryPreview,
    ApkFileDiffEntry, ApkNativeLibInfo, ApkSigningInfo,
};
use crate::retrace::Mapping;
use base64::Engine;
use flate2::read::DeflateDecoder;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const MAX_EOCD_SEARCH_BYTES: u64 = 65_557;
const MAX_CENTRAL_DIR_BYTES: usize = 32 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 200_000;
const MAX_MANIFEST_BYTES: u64 = 16 * 1024 * 1024;
pub(crate) const MAX_ARSC_BYTES: u64 = 64 * 1024 * 1024;
const MAX_IMAGE_PREVIEW_BYTES: u64 = 8 * 1024 * 1024;
const DEFAULT_TEXT_PREVIEW_BYTES: u64 = 1024 * 1024;
const MAX_EXPANDABLE_TEXT_BYTES: u64 = 4 * 1024 * 1024;
const DEFAULT_BINARY_HEX_BYTES: u64 = 4 * 1024;
const MAX_EXPANDABLE_BINARY_HEX_BYTES: u64 = 64 * 1024;
const MAX_DUPLICATE_GROUPS: usize = 200;
const MAX_COMPARE_FILES: usize = 5_000;

const APK_SIG_BLOCK_MAGIC: &[u8; 16] = b"APK Sig Block 42";
const APK_SIG_V2_BLOCK_ID: u32 = 0x7109_871A;
const APK_SIG_V3_BLOCK_ID: u32 = 0xF053_68C0;
const APK_SIG_V31_BLOCK_ID: u32 = 0x1B93_AD61;
const DEX_MAGIC_PREFIX: &[u8; 4] = b"dex\n";

const CATEGORY_ORDER: &[&str] = &["dex", "native", "res", "assets", "arsc", "meta", "other"];

/// ZIP 中央目录中的单个原始条目记录。
#[derive(Debug, Clone)]
pub(crate) struct RawZipEntry {
    pub(crate) name: String,
    pub(crate) method: u16,
    pub(crate) crc32: u32,
    pub(crate) compressed_size: u64,
    pub(crate) uncompressed_size: u64,
    pub(crate) local_header_offset: u64,
    pub(crate) is_dir: bool,
}

#[inline]
fn read_u16_le(buf: &[u8], off: usize) -> Option<u16> {
    let b: [u8; 2] = buf.get(off..off + 2)?.try_into().ok()?;
    Some(u16::from_le_bytes(b))
}

#[inline]
fn read_u32_le(buf: &[u8], off: usize) -> Option<u32> {
    let b: [u8; 4] = buf.get(off..off + 4)?.try_into().ok()?;
    Some(u32::from_le_bytes(b))
}

#[inline]
fn read_u64_le(buf: &[u8], off: usize) -> Option<u64> {
    let b: [u8; 8] = buf.get(off..off + 8)?.try_into().ok()?;
    Some(u64::from_le_bytes(b))
}

/// 读取 ZIP / ZIP64 中央目录，返回全部条目与中央目录起始偏移（用于定位 APK Signing Block）。
pub(crate) fn read_all_zip_entries(
    file: &mut File,
    file_len: u64,
) -> Result<(Vec<RawZipEntry>, u64), String> {
    if file_len < 22 {
        return Err("File is too small to be a valid APK/AAB archive".to_string());
    }
    let tail_len = file_len.min(MAX_EOCD_SEARCH_BYTES);
    let tail_start = file_len - tail_len;
    file.seek(SeekFrom::Start(tail_start))
        .map_err(|e| format!("Failed to seek ZIP footer: {e}"))?;
    let mut tail = vec![0u8; tail_len as usize];
    file.read_exact(&mut tail)
        .map_err(|e| format!("Failed to read ZIP footer: {e}"))?;

    let mut eocd_pos = None;
    let mut i = tail.len().saturating_sub(22);
    loop {
        if tail[i..].starts_with(b"PK\x05\x06") {
            let comment_len = read_u16_le(&tail, i + 20).unwrap_or(u16::MAX) as usize;
            if i + 22 + comment_len == tail.len() {
                eocd_pos = Some(i);
                break;
            }
        }
        if i == 0 {
            break;
        }
        i -= 1;
    }
    let eocd_rel = eocd_pos
        .ok_or_else(|| "Invalid APK/AAB: ZIP End of Central Directory not found".to_string())?;
    let eocd_abs = tail_start + eocd_rel as u64;

    let mut cd_size =
        read_u32_le(&tail, eocd_rel + 12).ok_or_else(|| "Corrupt ZIP EOCD".to_string())? as u64;
    let mut cd_offset =
        read_u32_le(&tail, eocd_rel + 16).ok_or_else(|| "Corrupt ZIP EOCD".to_string())? as u64;

    if (cd_size == 0xFFFF_FFFF || cd_offset == 0xFFFF_FFFF) && eocd_abs >= 20 {
        let loc_abs = eocd_abs - 20;
        file.seek(SeekFrom::Start(loc_abs))
            .map_err(|e| format!("Failed to seek ZIP64 locator: {e}"))?;
        let mut loc = [0u8; 20];
        if file.read_exact(&mut loc).is_ok() && &loc[0..4] == b"PK\x06\x07" {
            let z64_off =
                read_u64_le(&loc, 8).ok_or_else(|| "Corrupt ZIP64 locator".to_string())?;
            if z64_off.checked_add(56).is_some_and(|end| end <= file_len) {
                file.seek(SeekFrom::Start(z64_off))
                    .map_err(|e| format!("Failed to seek ZIP64 EOCD: {e}"))?;
                let mut z64 = [0u8; 56];
                file.read_exact(&mut z64)
                    .map_err(|e| format!("Failed to read ZIP64 EOCD: {e}"))?;
                if &z64[0..4] == b"PK\x06\x06" {
                    cd_size = read_u64_le(&z64, 40).unwrap_or(cd_size);
                    cd_offset = read_u64_le(&z64, 48).unwrap_or(cd_offset);
                }
            }
        }
    }

    if cd_size > MAX_CENTRAL_DIR_BYTES as u64 || cd_offset.saturating_add(cd_size) > file_len {
        return Err("Invalid ZIP central directory bounds".to_string());
    }

    file.seek(SeekFrom::Start(cd_offset))
        .map_err(|e| format!("Failed to seek ZIP central directory: {e}"))?;
    let mut cd = vec![0u8; cd_size as usize];
    file.read_exact(&mut cd)
        .map_err(|e| format!("Failed to read ZIP central directory: {e}"))?;

    let mut entries = Vec::new();
    let mut pos = 0usize;
    while pos + 46 <= cd.len() {
        if &cd[pos..pos + 4] != b"PK\x01\x02" {
            break;
        }
        if entries.len() >= MAX_ARCHIVE_ENTRIES {
            break;
        }
        let method = read_u16_le(&cd, pos + 10).unwrap_or(0);
        let crc32 = read_u32_le(&cd, pos + 16).unwrap_or(0);
        let mut comp_size = read_u32_le(&cd, pos + 20).unwrap_or(0) as u64;
        let mut uncomp_size = read_u32_le(&cd, pos + 24).unwrap_or(0) as u64;
        let name_len = read_u16_le(&cd, pos + 28).unwrap_or(0) as usize;
        let extra_len = read_u16_le(&cd, pos + 30).unwrap_or(0) as usize;
        let comment_len = read_u16_le(&cd, pos + 32).unwrap_or(0) as usize;
        let mut local_off = read_u32_le(&cd, pos + 42).unwrap_or(0) as u64;

        let name_start = pos + 46;
        let extra_start = name_start + name_len;
        let next_pos = extra_start + extra_len + comment_len;
        if next_pos > cd.len() {
            return Err("Corrupt ZIP central directory entry".to_string());
        }
        let name = String::from_utf8_lossy(&cd[name_start..extra_start]).to_string();

        if comp_size == 0xFFFF_FFFF || uncomp_size == 0xFFFF_FFFF || local_off == 0xFFFF_FFFF {
            let extra = &cd[extra_start..extra_start + extra_len];
            let mut ep = 0usize;
            while ep + 4 <= extra.len() {
                let hid = read_u16_le(extra, ep).unwrap_or(0);
                let sz = read_u16_le(extra, ep + 2).unwrap_or(0) as usize;
                let data_start = ep + 4;
                if data_start + sz > extra.len() {
                    break;
                }
                if hid == 0x0001 {
                    let mut fp = data_start;
                    if uncomp_size == 0xFFFF_FFFF && fp + 8 <= data_start + sz {
                        uncomp_size = read_u64_le(extra, fp).unwrap_or(uncomp_size);
                        fp += 8;
                    }
                    if comp_size == 0xFFFF_FFFF && fp + 8 <= data_start + sz {
                        comp_size = read_u64_le(extra, fp).unwrap_or(comp_size);
                        fp += 8;
                    }
                    if local_off == 0xFFFF_FFFF && fp + 8 <= data_start + sz {
                        local_off = read_u64_le(extra, fp).unwrap_or(local_off);
                    }
                    break;
                }
                ep = data_start + sz;
            }
        }

        let is_dir = name.ends_with('/');
        entries.push(RawZipEntry {
            name,
            method,
            crc32,
            compressed_size: comp_size,
            uncompressed_size: uncomp_size,
            local_header_offset: local_off,
            is_dir,
        });
        pos = next_pos;
    }

    Ok((entries, cd_offset))
}

/// 通过读取 30 字节 Local File Header 计算条目数据区在压缩包内的精确起始偏移（零解压开销）。
pub(crate) fn resolve_zip_data_offset(
    file: &mut File,
    file_len: u64,
    local_header_offset: u64,
) -> Option<u64> {
    if local_header_offset.saturating_add(30) > file_len {
        return None;
    }
    file.seek(SeekFrom::Start(local_header_offset)).ok()?;
    let mut lh = [0u8; 30];
    file.read_exact(&mut lh).ok()?;
    if &lh[0..4] != b"PK\x03\x04" {
        return None;
    }
    let name_len = read_u16_le(&lh, 26)? as u64;
    let extra_len = read_u16_le(&lh, 28)? as u64;
    Some(
        local_header_offset
            .saturating_add(30)
            .saturating_add(name_len)
            .saturating_add(extra_len),
    )
}

/// 按字节上限读取单个 ZIP 条目内容（`STORED` 或 `DEFLATE`）；返回 `(bytes, truncated)`。
fn read_zip_entry_bounded(
    file: &mut File,
    file_len: u64,
    entry: &RawZipEntry,
    max_bytes: u64,
) -> Result<(Vec<u8>, bool), String> {
    let data_offset = resolve_zip_data_offset(file, file_len, entry.local_header_offset)
        .ok_or_else(|| format!("Invalid ZIP local header for '{}'", entry.name))?;
    if data_offset.saturating_add(entry.compressed_size) > file_len {
        return Err(format!("Corrupt ZIP data bounds for '{}'", entry.name));
    }
    file.seek(SeekFrom::Start(data_offset))
        .map_err(|e| format!("Failed to seek ZIP data '{}': {e}", entry.name))?;

    let read_cap = max_bytes.saturating_add(1);
    let mut out =
        Vec::with_capacity(entry.uncompressed_size.min(max_bytes).min(1024 * 1024) as usize);
    match entry.method {
        0 => {
            file.by_ref()
                .take(entry.compressed_size.min(read_cap))
                .read_to_end(&mut out)
                .map_err(|e| format!("Failed to read stored entry '{}': {e}", entry.name))?;
        }
        8 => {
            let src = file.by_ref().take(entry.compressed_size);
            DeflateDecoder::new(src)
                .take(read_cap)
                .read_to_end(&mut out)
                .map_err(|e| format!("Failed to inflate entry '{}': {e}", entry.name))?;
        }
        other => {
            return Err(format!(
                "Unsupported ZIP compression method {other} for '{}'",
                entry.name
            ));
        }
    }

    let truncated = out.len() as u64 > max_bytes;
    if truncated {
        out.truncate(max_bytes as usize);
    }
    Ok((out, truncated))
}

/// 有符号差值计算（通过 `i128` 运算并钳制到 `i64`，防恶意 ZIP64 巨型长度溢出 panic）。
fn checked_delta_i64(new_val: u64, old_val: u64) -> i64 {
    (new_val as i128 - old_val as i128).clamp(i64::MIN as i128, i64::MAX as i128) as i64
}

/// 将包内路径归类到固定体积分类集合（优先识别 `assets/` / `res/` 避免嵌套 `.so` 误判，并识别 AAB `resources.pb`）。
pub fn classify_entry(path: &str) -> &'static str {
    if is_dex_entry_name(path) {
        "dex"
    } else if path == "resources.arsc"
        || path.ends_with("/resources.arsc")
        || path == "resources.pb"
        || path.ends_with("/resources.pb")
    {
        "arsc"
    } else if path.starts_with("assets/") || path.contains("/assets/") {
        "assets"
    } else if path.starts_with("res/") || path.contains("/res/") {
        "res"
    } else if elf16k::parse_abi_and_name(path).is_some() {
        "native"
    } else if path.starts_with("META-INF/")
        || path == "AndroidManifest.xml"
        || path.ends_with("/manifest/AndroidManifest.xml")
    {
        "meta"
    } else {
        "other"
    }
}

/// 检测 APK v1（JAR）与 v2/v3/v3.1（APK Signing Block）签名方案。
pub(crate) fn detect_signing_schemes(
    file: &mut File,
    cd_offset: u64,
    entries: &[RawZipEntry],
) -> ApkSigningInfo {
    let mut info = ApkSigningInfo::default();
    let mut has_manifest = false;
    let mut has_sf = false;
    for e in entries {
        if let Some(rest) = e.name.strip_prefix("META-INF/") {
            if rest.contains('/') {
                continue;
            }
            let upper = rest.to_ascii_uppercase();
            if upper == "MANIFEST.MF" {
                has_manifest = true;
            } else if upper.ends_with(".SF") {
                has_sf = true;
            } else if upper.ends_with(".RSA") || upper.ends_with(".DSA") || upper.ends_with(".EC") {
                info.cert_files.push(e.name.clone());
            }
        }
    }
    info.v1 = has_manifest && has_sf && !info.cert_files.is_empty();

    if cd_offset < 32 {
        return info;
    }
    // APK Signing Block footer 位于 cd_offset 前 24 字节：size_of_block (u64) + "APK Sig Block 42" (16B)
    if file.seek(SeekFrom::Start(cd_offset - 24)).is_err() {
        return info;
    }
    let mut footer = [0u8; 24];
    if file.read_exact(&mut footer).is_err() || &footer[8..24] != APK_SIG_BLOCK_MAGIC {
        return info;
    }
    let block_size = match read_u64_le(&footer, 0) {
        Some(s) if (24..=16 * 1024 * 1024).contains(&s) => s,
        _ => return info,
    };
    let total_size = block_size.saturating_add(8);
    if total_size > cd_offset {
        return info;
    }
    let block_start = cd_offset - total_size;
    if file.seek(SeekFrom::Start(block_start)).is_err() {
        return info;
    }
    let mut header = [0u8; 8];
    if file.read_exact(&mut header).is_err() || read_u64_le(&header, 0) != Some(block_size) {
        return info;
    }

    let pairs_end = cd_offset - 24;
    let mut cur = block_start + 8;
    let mut pairs = 0usize;
    while cur + 12 <= pairs_end && pairs < 256 {
        pairs += 1;
        if file.seek(SeekFrom::Start(cur)).is_err() {
            break;
        }
        let mut ph = [0u8; 12];
        if file.read_exact(&mut ph).is_err() {
            break;
        }
        let pair_len = match read_u64_le(&ph, 0) {
            Some(l) if l >= 4 && cur.saturating_add(8).saturating_add(l) <= pairs_end => l,
            _ => break,
        };
        let id = read_u32_le(&ph, 8).unwrap_or(0);
        match id {
            APK_SIG_V2_BLOCK_ID => info.v2 = true,
            APK_SIG_V3_BLOCK_ID => info.v3 = true,
            APK_SIG_V31_BLOCK_ID => info.v31 = true,
            _ => {}
        }
        cur = cur.saturating_add(8).saturating_add(pair_len);
    }

    info
}

/// 基于 `(crc32, raw_size)` 汇总非空重复文件分组（按浪费压缩体积降序）。
fn compute_duplicate_groups(entries: &[ApkArchiveEntry]) -> (Vec<ApkDuplicateGroup>, u64, u64) {
    let mut buckets: HashMap<(u32, u64), Vec<&ApkArchiveEntry>> = HashMap::new();
    for e in entries {
        if e.raw_size == 0 {
            continue;
        }
        buckets.entry((e.crc32, e.raw_size)).or_default().push(e);
    }

    let mut groups: Vec<ApkDuplicateGroup> = Vec::new();
    let mut total_wasted_raw = 0u64;
    let mut total_wasted_comp = 0u64;
    for ((crc32, raw_size), list) in buckets {
        if list.len() < 2 {
            continue;
        }
        let wasted_raw = raw_size.saturating_mul((list.len() - 1) as u64);
        let mut comp_sizes: Vec<u64> = list.iter().map(|e| e.compressed_size).collect();
        comp_sizes.sort_unstable();
        let wasted_comp: u64 = comp_sizes.iter().skip(1).copied().sum();
        total_wasted_raw = total_wasted_raw.saturating_add(wasted_raw);
        total_wasted_comp = total_wasted_comp.saturating_add(wasted_comp);
        let mut paths: Vec<String> = list.into_iter().map(|e| e.path.clone()).collect();
        paths.sort();
        groups.push(ApkDuplicateGroup {
            crc32,
            raw_size,
            wasted_raw_bytes: wasted_raw,
            wasted_compressed_bytes: wasted_comp,
            paths,
        });
    }

    groups.sort_by(|a, b| {
        b.wasted_compressed_bytes
            .cmp(&a.wasted_compressed_bytes)
            .then_with(|| b.wasted_raw_bytes.cmp(&a.wasted_raw_bytes))
            .then_with(|| a.paths.cmp(&b.paths))
    });
    groups.truncate(MAX_DUPLICATE_GROUPS);
    (groups, total_wasted_raw, total_wasted_comp)
}

/// 汇总 16 KB 总体结论与按 ABI 分组统计。
fn summarize_native_libs(
    native_libs: &[ApkNativeLibInfo],
    extract_native_libs: Option<bool>,
) -> (Vec<ApkAbiStat>, Apk16kSummary) {
    let mut abi_map: BTreeMap<String, ApkAbiStat> = BTreeMap::new();
    let mut total_64 = 0usize;
    let mut compatible = 0usize;
    let mut elf_incompat = 0usize;
    let mut zip_unaligned = 0usize;

    for lib in native_libs {
        let entry = abi_map.entry(lib.abi.clone()).or_insert(ApkAbiStat {
            abi: lib.abi.clone(),
            is_64bit: lib.is_64bit,
            lib_count: 0,
            raw_size: 0,
            compressed_size: 0,
            unaligned_count: 0,
        });
        entry.lib_count += 1;
        entry.raw_size = entry.raw_size.saturating_add(lib.raw_size);
        entry.compressed_size = entry.compressed_size.saturating_add(lib.compressed_size);

        if lib.is_64bit {
            total_64 += 1;
            match lib.status.as_str() {
                "compatible" => compatible += 1,
                "incompatible" | "invalid_elf" => {
                    elf_incompat += 1;
                    entry.unaligned_count += 1;
                }
                "zip_unaligned" => {
                    zip_unaligned += 1;
                    entry.unaligned_count += 1;
                }
                _ => {}
            }
        }
    }

    let mut abi_stats: Vec<ApkAbiStat> = abi_map.into_values().collect();
    abi_stats.sort_by(|a, b| {
        b.is_64bit
            .cmp(&a.is_64bit)
            .then_with(|| b.raw_size.cmp(&a.raw_size))
            .then_with(|| a.abi.cmp(&b.abi))
    });

    let overall_status = if total_64 == 0 {
        "no_native"
    } else if elf_incompat > 0 {
        "incompatible"
    } else if zip_unaligned > 0 {
        "warning"
    } else {
        "compatible"
    }
    .to_string();

    let summary = Apk16kSummary {
        total_64bit_libs: total_64,
        compatible_libs: compatible,
        elf_incompatible_libs: elf_incompat,
        zip_unaligned_libs: zip_unaligned,
        has_64bit_libs: total_64 > 0,
        extract_native_libs,
        overall_status,
    };

    (abi_stats, summary)
}

/// 生成完整 APK / AAB / DEX 包体分析报告。
pub fn analyze_archive_path(
    path: &Path,
    session_id: String,
    source_label: String,
    dex_index: Option<&ApkDexIndex>,
    mapping: Option<&Mapping>,
) -> Result<ApkAnalysisReport, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Failed to stat archive: {e}"))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".to_string());
    }
    let file_len = meta.len();
    if file_len == 0 {
        return Err("File is empty".to_string());
    }
    if file_len > MAX_ARCHIVE_FILE_BYTES {
        return Err("File exceeds 1 GiB limit".to_string());
    }
    let mut file = File::open(path).map_err(|e| format!("Failed to open archive: {e}"))?;

    let mut head = [0u8; 4];
    file.read_exact(&mut head)
        .map_err(|e| format!("Failed to read file header: {e}"))?;
    file.seek(SeekFrom::Start(0))
        .map_err(|e| format!("Failed to rewind file: {e}"))?;

    if &head == DEX_MAGIC_PREFIX {
        let dex_files = match dex_index {
            Some(idx) => idx.dex_files().to_vec(),
            None => {
                let mut hdr = [0u8; 112];
                if file.read_exact(&mut hdr).is_ok() {
                    read_dex_header_stat(&hdr, source_label.clone(), file_len, file_len)
                        .into_iter()
                        .collect()
                } else {
                    Vec::new()
                }
            }
        };
        let dex_packages = dex_index
            .map(|idx| idx.compute_dex_package_stats(mapping))
            .unwrap_or_default();
        return Ok(ApkAnalysisReport {
            session_id,
            source_label: source_label.clone(),
            is_archive: false,
            apk_file_size: file_len,
            total_raw_size: file_len,
            estimated_download_size: file_len,
            file_count: 1,
            categories: vec![ApkCategoryStat {
                category: "dex".to_string(),
                raw_size: file_len,
                compressed_size: file_len,
                file_count: 1,
            }],
            entries: vec![ApkArchiveEntry {
                path: source_label,
                category: "dex".to_string(),
                raw_size: file_len,
                compressed_size: file_len,
                compression_method: 0,
                crc32: 0,
                data_offset: 0,
            }],
            manifest: None,
            signing: ApkSigningInfo::default(),
            native_libs: Vec::new(),
            abi_stats: Vec::new(),
            page_16k: Apk16kSummary {
                total_64bit_libs: 0,
                compatible_libs: 0,
                elf_incompatible_libs: 0,
                zip_unaligned_libs: 0,
                has_64bit_libs: false,
                extract_native_libs: None,
                overall_status: "no_native".to_string(),
            },
            duplicates: Vec::new(),
            total_duplicate_wasted_raw: 0,
            total_duplicate_wasted_compressed: 0,
            dex_files,
            dex_packages,
        });
    }

    let (raw_entries, cd_offset) = read_all_zip_entries(&mut file, file_len)?;
    let is_aab = raw_entries
        .iter()
        .any(|e| e.name == "BundleConfig.pb" || e.name.ends_with("/manifest/AndroidManifest.xml"));
    let mut signing = detect_signing_schemes(&mut file, cd_offset, &raw_entries);
    // 检测同目录伴随 APK Signature Scheme v4 sidecar（`<apk_path>.idsig`，小端 u32 版本号 == 2）
    if !is_aab {
        let mut idsig_os = path.as_os_str().to_os_string();
        idsig_os.push(".idsig");
        let idsig_path = std::path::PathBuf::from(idsig_os);
        if let Ok(m) = std::fs::metadata(&idsig_path)
            && m.is_file()
            && m.len() >= 4
            && let Ok(mut f) = File::open(&idsig_path)
        {
            let mut ver_bytes = [0u8; 4];
            if f.read_exact(&mut ver_bytes).is_ok() && u32::from_le_bytes(ver_bytes) == 2 {
                signing.v4 = true;
            }
        }
    }

    // 解析 AndroidManifest.xml 与 resources.arsc（优先 APK 根路径，兼容 AAB base/）
    let manifest_entry = raw_entries
        .iter()
        .find(|e| e.name == "AndroidManifest.xml")
        .or_else(|| {
            raw_entries
                .iter()
                .find(|e| e.name.ends_with("/manifest/AndroidManifest.xml"))
        });
    let arsc_entry = raw_entries
        .iter()
        .find(|e| e.name == "resources.arsc")
        .or_else(|| {
            raw_entries
                .iter()
                .find(|e| e.name.ends_with("/resources.arsc"))
        });

    let manifest = if let Some(me) = manifest_entry
        && me.uncompressed_size <= MAX_MANIFEST_BYTES
    {
        let manifest_bytes = read_zip_entry_bounded(&mut file, file_len, me, MAX_MANIFEST_BYTES)
            .ok()
            .filter(|(_, trunc)| !trunc)
            .map(|(b, _)| b);
        let arsc_bytes = arsc_entry
            .filter(|ae| ae.uncompressed_size <= MAX_ARSC_BYTES)
            .and_then(|ae| read_zip_entry_bounded(&mut file, file_len, ae, MAX_ARSC_BYTES).ok())
            .filter(|(_, trunc)| !trunc)
            .map(|(b, _)| b);
        manifest_bytes
            .as_deref()
            .and_then(|mb| axml::parse_manifest_summary(mb, arsc_bytes.as_deref()))
    } else {
        None
    };

    let extract_native_libs = manifest.as_ref().and_then(|m| m.extract_native_libs);

    let mut entries = Vec::with_capacity(raw_entries.len());
    let mut cat_map: HashMap<&'static str, (u64, u64, usize)> = HashMap::new();
    let mut native_libs = Vec::new();
    let mut dex_files_fallback: Vec<ApkDexFileStat> = Vec::new();
    let mut total_raw = 0u64;
    let mut total_comp = 0u64;

    for re in &raw_entries {
        if re.is_dir {
            continue;
        }
        let cat = classify_entry(&re.name);
        let data_offset_opt = if cat == "native" {
            resolve_zip_data_offset(&mut file, file_len, re.local_header_offset)
        } else {
            None
        };
        let data_offset = data_offset_opt.unwrap_or(0);

        if cat == "native" {
            let info = elf16k::inspect_native_lib_from_zip(
                &mut file,
                file_len,
                &re.name,
                re.method,
                re.compressed_size,
                re.uncompressed_size,
                data_offset_opt,
                extract_native_libs,
                is_aab,
            );
            native_libs.push(info);
        } else if cat == "dex"
            && dex_index.is_none()
            && let Ok((hdr, _)) = read_zip_entry_bounded(&mut file, file_len, re, 112)
        {
            let short = normalize_dex_display_name(&re.name);
            if let Some(st) =
                read_dex_header_stat(&hdr, short, re.uncompressed_size, re.compressed_size)
            {
                dex_files_fallback.push(st);
            }
        }

        total_raw = total_raw.saturating_add(re.uncompressed_size);
        total_comp = total_comp.saturating_add(re.compressed_size);
        let slot = cat_map.entry(cat).or_insert((0, 0, 0));
        slot.0 = slot.0.saturating_add(re.uncompressed_size);
        slot.1 = slot.1.saturating_add(re.compressed_size);
        slot.2 += 1;

        entries.push(ApkArchiveEntry {
            path: re.name.clone(),
            category: cat.to_string(),
            raw_size: re.uncompressed_size,
            compressed_size: re.compressed_size,
            compression_method: re.method,
            crc32: re.crc32,
            data_offset,
        });
    }

    // 异常 Native 库优先排列（incompatible -> zip_unaligned -> invalid_elf -> compatible -> 32bit），同类按大小降序
    native_libs.sort_by(|a, b| {
        let rank = |s: &str| match s {
            "incompatible" => 0u8,
            "zip_unaligned" => 1,
            "invalid_elf" => 2,
            "compatible" => 3,
            _ => 4,
        };
        rank(&a.status)
            .cmp(&rank(&b.status))
            .then_with(|| b.raw_size.cmp(&a.raw_size))
            .then_with(|| a.path.cmp(&b.path))
    });

    let (abi_stats, page_16k) = summarize_native_libs(&native_libs, extract_native_libs);
    let (duplicates, total_dup_raw, total_dup_comp) = compute_duplicate_groups(&entries);

    let categories: Vec<ApkCategoryStat> = CATEGORY_ORDER
        .iter()
        .filter_map(|&cat| {
            let &(raw_size, compressed_size, file_count) = cat_map.get(cat)?;
            Some(ApkCategoryStat {
                category: cat.to_string(),
                raw_size,
                compressed_size,
                file_count,
            })
        })
        .collect();

    let dex_files = match dex_index {
        Some(idx) => idx.dex_files().to_vec(),
        None => {
            dex_files_fallback.sort_by(|a, b| {
                dex_entry_sort_key(&a.dex_name).cmp(&dex_entry_sort_key(&b.dex_name))
            });
            dex_files_fallback
        }
    };
    let dex_packages = dex_index
        .map(|idx| idx.compute_dex_package_stats(mapping))
        .unwrap_or_default();

    Ok(ApkAnalysisReport {
        session_id,
        source_label,
        is_archive: true,
        apk_file_size: file_len,
        total_raw_size: total_raw,
        estimated_download_size: total_comp,
        file_count: entries.len(),
        categories,
        entries,
        manifest,
        signing,
        native_libs,
        abi_stats,
        page_16k,
        duplicates,
        total_duplicate_wasted_raw: total_dup_raw,
        total_duplicate_wasted_compressed: total_dup_comp,
        dex_files,
        dex_packages,
    })
}

/// 轻量解析常见位图格式（PNG / GIF / JPEG / WebP）宽高像素尺寸。
fn detect_image_dimensions(bytes: &[u8], mime: &str) -> Option<(u32, u32)> {
    match mime {
        "image/png" if bytes.len() >= 24 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" => {
            let w = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
            let h = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
            Some((w, h))
        }
        "image/gif" if bytes.len() >= 10 && &bytes[0..3] == b"GIF" => {
            let w = u16::from_le_bytes(bytes[6..8].try_into().ok()?) as u32;
            let h = u16::from_le_bytes(bytes[8..10].try_into().ok()?) as u32;
            Some((w, h))
        }
        "image/jpeg" if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 => {
            let mut i = 2usize;
            while i + 9 < bytes.len() {
                if bytes[i] != 0xFF {
                    i += 1;
                    continue;
                }
                while i + 1 < bytes.len() && bytes[i + 1] == 0xFF {
                    i += 1;
                }
                if i + 1 >= bytes.len() {
                    break;
                }
                let marker = bytes[i + 1];
                if marker == 0xD9 || marker == 0xDA {
                    break;
                }
                if marker == 0x00 || (0xD0..=0xD8).contains(&marker) {
                    i += 2;
                    continue;
                }
                if i + 4 > bytes.len() {
                    break;
                }
                let seg_len = u16::from_be_bytes(bytes[i + 2..i + 4].try_into().ok()?) as usize;
                if seg_len < 2 || i + 2 + seg_len > bytes.len() {
                    break;
                }
                if matches!(marker, 0xC0..=0xC2) && i + 9 <= bytes.len() {
                    let h = u16::from_be_bytes(bytes[i + 5..i + 7].try_into().ok()?) as u32;
                    let w = u16::from_be_bytes(bytes[i + 7..i + 9].try_into().ok()?) as u32;
                    return Some((w, h));
                }
                i += 2 + seg_len;
            }
            None
        }
        "image/webp"
            if bytes.len() >= 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" =>
        {
            let chunk = &bytes[12..16];
            if chunk == b"VP8X" && bytes.len() >= 30 {
                let w =
                    1 + (bytes[24] as u32 | ((bytes[25] as u32) << 8) | ((bytes[26] as u32) << 16));
                let h =
                    1 + (bytes[27] as u32 | ((bytes[28] as u32) << 8) | ((bytes[29] as u32) << 16));
                Some((w, h))
            } else if chunk == b"VP8 " && bytes.len() >= 30 && bytes[23..26] == [0x9D, 0x01, 0x2A] {
                let w = (u16::from_le_bytes(bytes[26..28].try_into().ok()?) & 0x3FFF) as u32;
                let h = (u16::from_le_bytes(bytes[28..30].try_into().ok()?) & 0x3FFF) as u32;
                Some((w, h))
            } else if chunk == b"VP8L" && bytes.len() >= 25 && bytes[20] == 0x2F {
                let bits = u32::from_le_bytes(bytes[21..25].try_into().ok()?);
                Some(((bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1))
            } else {
                None
            }
        }
        _ => None,
    }
}

/// 生成十六进制 + ASCII 对照预览文本。
fn format_hex_dump(bytes: &[u8]) -> String {
    let mut out = String::new();
    for (row, chunk) in bytes.chunks(16).enumerate() {
        out.push_str(&format!("{:08x}  ", row * 16));
        for i in 0..16 {
            if let Some(&b) = chunk.get(i) {
                out.push_str(&format!("{b:02x} "));
            } else {
                out.push_str("   ");
            }
            if i == 7 {
                out.push(' ');
            }
        }
        out.push_str(" |");
        for &b in chunk {
            let ch = if (0x20..=0x7E).contains(&b) {
                b as char
            } else {
                '.'
            };
            out.push(ch);
        }
        out.push_str("|\n");
    }
    out
}

/// 按字节上限从归档中读取指定条目原始字节（供 `resources.arsc` 缓存复用）。
pub fn read_archive_entry_bytes(
    path: &Path,
    entry_path: &str,
    max_bytes: u64,
) -> Result<(Vec<u8>, bool), String> {
    let clean = entry_path.trim();
    if clean.is_empty() {
        return Err("Entry path is empty".to_string());
    }
    let meta = std::fs::metadata(path).map_err(|e| format!("Failed to stat archive: {e}"))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".to_string());
    }
    let file_len = meta.len();
    if file_len == 0 {
        return Err("File is empty".to_string());
    }
    if file_len > MAX_ARCHIVE_FILE_BYTES {
        return Err("File exceeds 1 GiB limit".to_string());
    }
    let mut file = File::open(path).map_err(|e| format!("Failed to open archive: {e}"))?;
    let (raw_entries, _) = read_all_zip_entries(&mut file, file_len)?;
    let entry = raw_entries
        .iter()
        .find(|e| e.name == clean && !e.is_dir)
        .ok_or_else(|| format!("Entry not found in archive: {clean}"))?;
    read_zip_entry_bounded(&mut file, file_len, entry, max_bytes)
}

/// 按路径从归档中就地预览单个文件（仅供单元测试便捷调用；生产链路走 [`preview_archive_entry_with_arsc`]）。
#[cfg(test)]
pub fn preview_archive_entry(
    path: &Path,
    entry_path: &str,
    dex_index: Option<&ApkDexIndex>,
    extract_native_libs: Option<bool>,
) -> Result<ApkEntryPreview, String> {
    preview_archive_entry_with_arsc(path, entry_path, dex_index, extract_native_libs, None)
        .map(|(preview, _)| preview)
}

/// 按路径预览单个归档条目，并支持可扩上限与返回可缓存的 `resources.arsc` 原始字节。
pub fn preview_archive_entry_with_arsc(
    path: &Path,
    entry_path: &str,
    dex_index: Option<&ApkDexIndex>,
    extract_native_libs: Option<bool>,
    max_bytes: Option<u64>,
) -> Result<(ApkEntryPreview, Option<Vec<u8>>), String> {
    let clean = entry_path.trim();
    if clean.is_empty() {
        return Err("Entry path is empty".to_string());
    }
    let meta = std::fs::metadata(path).map_err(|e| format!("Failed to stat archive: {e}"))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".to_string());
    }
    let file_len = meta.len();
    if file_len == 0 {
        return Err("File is empty".to_string());
    }
    if file_len > MAX_ARCHIVE_FILE_BYTES {
        return Err("File exceeds 1 GiB limit".to_string());
    }
    let mut file = File::open(path).map_err(|e| format!("Failed to open archive: {e}"))?;

    // 独立 `.dex` 文件直接返回头部 64K 统计预览（避免走 ZIP EOCD 解析报错）
    if file_len >= 4 {
        let mut head = [0u8; 4];
        if file.read_exact(&mut head).is_ok() && &head == DEX_MAGIC_PREFIX {
            let _ = file.seek(SeekFrom::Start(0));
            let short = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(clean)
                .to_string();
            let dex_stat = dex_index
                .and_then(|idx| idx.dex_files().first().cloned())
                .or_else(|| {
                    let mut hdr = [0u8; 112];
                    file.read_exact(&mut hdr).ok()?;
                    read_dex_header_stat(&hdr, short, file_len, file_len)
                });
            return Ok((
                ApkEntryPreview {
                    path: clean.to_string(),
                    kind: "dex".to_string(),
                    raw_size: file_len,
                    compressed_size: file_len,
                    compression_method: 0,
                    crc32: 0,
                    mime: None,
                    data_uri: None,
                    image_width: None,
                    image_height: None,
                    text_content: None,
                    previewed_bytes: file_len,
                    truncated: false,
                    dex_stat,
                    native_info: None,
                    arsc_summary: None,
                },
                None,
            ));
        }
        let _ = file.seek(SeekFrom::Start(0));
    }

    let (raw_entries, _) = read_all_zip_entries(&mut file, file_len)?;
    let entry = raw_entries
        .iter()
        .find(|e| e.name == clean && !e.is_dir)
        .ok_or_else(|| format!("Entry not found in archive: {clean}"))?;

    let lower = entry.name.to_ascii_lowercase();
    let image_mime = if lower.ends_with(".png") {
        Some("image/png")
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if lower.ends_with(".webp") {
        Some("image/webp")
    } else if lower.ends_with(".gif") {
        Some("image/gif")
    } else {
        None
    };

    if let Some(mime) = image_mime {
        let (bytes, truncated) =
            read_zip_entry_bounded(&mut file, file_len, entry, MAX_IMAGE_PREVIEW_BYTES)?;
        let (w, h) = if !truncated {
            detect_image_dimensions(&bytes, mime)
                .map(|(w, h)| (Some(w), Some(h)))
                .unwrap_or((None, None))
        } else {
            (None, None)
        };
        let data_uri = if !truncated {
            let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
            Some(format!("data:{mime};base64,{b64}"))
        } else {
            None
        };
        return Ok((
            ApkEntryPreview {
                path: entry.name.clone(),
                kind: "image".to_string(),
                raw_size: entry.uncompressed_size,
                compressed_size: entry.compressed_size,
                compression_method: entry.method,
                crc32: entry.crc32,
                mime: Some(mime.to_string()),
                data_uri,
                image_width: w,
                image_height: h,
                text_content: None,
                previewed_bytes: bytes.len() as u64,
                truncated,
                dex_stat: None,
                native_info: None,
                arsc_summary: None,
            },
            None,
        ));
    }

    if lower == "resources.arsc" || lower.ends_with("/resources.arsc") {
        let (bytes, truncated) =
            read_zip_entry_bounded(&mut file, file_len, entry, MAX_ARSC_BYTES)?;
        if !truncated
            && arsc::is_binary_arsc(&bytes)
            && let Some(summary) = arsc::parse_arsc_summary(&bytes)
        {
            let size = bytes.len() as u64;
            return Ok((
                ApkEntryPreview {
                    path: entry.name.clone(),
                    kind: "arsc".to_string(),
                    raw_size: entry.uncompressed_size,
                    compressed_size: entry.compressed_size,
                    compression_method: entry.method,
                    crc32: entry.crc32,
                    mime: None,
                    data_uri: None,
                    image_width: None,
                    image_height: None,
                    text_content: None,
                    previewed_bytes: size,
                    truncated: false,
                    dex_stat: None,
                    native_info: None,
                    arsc_summary: Some(summary),
                },
                Some(bytes),
            ));
        }
    }

    if is_dex_entry_name(&entry.name) {
        let short = normalize_dex_display_name(&entry.name);
        let dex_stat = dex_index
            .and_then(|idx| {
                idx.dex_files()
                    .iter()
                    .find(|d| d.dex_name == short)
                    .cloned()
            })
            .or_else(|| {
                let (hdr, _) = read_zip_entry_bounded(&mut file, file_len, entry, 112).ok()?;
                read_dex_header_stat(&hdr, short, entry.uncompressed_size, entry.compressed_size)
            });
        return Ok((
            ApkEntryPreview {
                path: entry.name.clone(),
                kind: "dex".to_string(),
                raw_size: entry.uncompressed_size,
                compressed_size: entry.compressed_size,
                compression_method: entry.method,
                crc32: entry.crc32,
                mime: None,
                data_uri: None,
                image_width: None,
                image_height: None,
                text_content: None,
                previewed_bytes: entry.uncompressed_size,
                truncated: false,
                dex_stat,
                native_info: None,
                arsc_summary: None,
            },
            None,
        ));
    }

    if elf16k::parse_abi_and_name(&entry.name).is_some() {
        let is_aab = raw_entries.iter().any(|e| {
            e.name == "BundleConfig.pb" || e.name.ends_with("/manifest/AndroidManifest.xml")
        });
        let data_offset_opt =
            resolve_zip_data_offset(&mut file, file_len, entry.local_header_offset);
        let info = elf16k::inspect_native_lib_from_zip(
            &mut file,
            file_len,
            &entry.name,
            entry.method,
            entry.compressed_size,
            entry.uncompressed_size,
            data_offset_opt,
            extract_native_libs,
            is_aab,
        );
        return Ok((
            ApkEntryPreview {
                path: entry.name.clone(),
                kind: "native".to_string(),
                raw_size: entry.uncompressed_size,
                compressed_size: entry.compressed_size,
                compression_method: entry.method,
                crc32: entry.crc32,
                mime: None,
                data_uri: None,
                image_width: None,
                image_height: None,
                text_content: None,
                previewed_bytes: entry.uncompressed_size,
                truncated: false,
                dex_stat: None,
                native_info: Some(info),
                arsc_summary: None,
            },
            None,
        ));
    }

    let text_limit = max_bytes
        .unwrap_or(DEFAULT_TEXT_PREVIEW_BYTES)
        .clamp(16 * 1024, MAX_EXPANDABLE_TEXT_BYTES);
    let hex_limit = max_bytes
        .unwrap_or(DEFAULT_BINARY_HEX_BYTES)
        .clamp(512, MAX_EXPANDABLE_BINARY_HEX_BYTES);

    if lower.ends_with(".xml") {
        let (bytes, truncated) =
            read_zip_entry_bounded(&mut file, file_len, entry, MAX_MANIFEST_BYTES)?;
        if axml::is_binary_axml(&bytes)
            && let Some((xml, axml_truncated)) = axml::decode_axml_to_xml_checked(&bytes)
        {
            let xml_truncated = truncated || axml_truncated;
            return Ok((
                ApkEntryPreview {
                    path: entry.name.clone(),
                    kind: "xml".to_string(),
                    raw_size: entry.uncompressed_size,
                    compressed_size: entry.compressed_size,
                    compression_method: entry.method,
                    crc32: entry.crc32,
                    mime: Some("application/xml".to_string()),
                    data_uri: None,
                    image_width: None,
                    image_height: None,
                    text_content: Some(xml),
                    previewed_bytes: bytes.len() as u64,
                    truncated: xml_truncated,
                    dex_stat: None,
                    native_info: None,
                    arsc_summary: None,
                },
                None,
            ));
        }
        let clipped_len = bytes.len().min(text_limit as usize);
        let slice = &bytes[..clipped_len];
        let trimmed_text = std::str::from_utf8(slice)
            .ok()
            .filter(|s| !s.as_bytes().contains(&0))
            .map(|s| s.strip_prefix('\u{feff}').unwrap_or(s).trim_start());
        // 非二进制 AXML 且非可读文本 XML（如 AAB Protobuf XML）时回退为 Hex Dump，避免展示乱码
        if let Some(t) = trimmed_text
            && t.starts_with('<')
        {
            let text_trunc = truncated || bytes.len() > clipped_len;
            return Ok((
                ApkEntryPreview {
                    path: entry.name.clone(),
                    kind: "xml".to_string(),
                    raw_size: entry.uncompressed_size,
                    compressed_size: entry.compressed_size,
                    compression_method: entry.method,
                    crc32: entry.crc32,
                    mime: Some("application/xml".to_string()),
                    data_uri: None,
                    image_width: None,
                    image_height: None,
                    text_content: Some(String::from_utf8_lossy(slice).into_owned()),
                    previewed_bytes: slice.len() as u64,
                    truncated: text_trunc,
                    dex_stat: None,
                    native_info: None,
                    arsc_summary: None,
                },
                None,
            ));
        }
        let hex_len = bytes.len().min(hex_limit as usize);
        return Ok((
            ApkEntryPreview {
                path: entry.name.clone(),
                kind: "binary".to_string(),
                raw_size: entry.uncompressed_size,
                compressed_size: entry.compressed_size,
                compression_method: entry.method,
                crc32: entry.crc32,
                mime: None,
                data_uri: None,
                image_width: None,
                image_height: None,
                text_content: Some(format_hex_dump(&bytes[..hex_len])),
                previewed_bytes: hex_len as u64,
                truncated: entry.uncompressed_size > hex_len as u64,
                dex_stat: None,
                native_info: None,
                arsc_summary: None,
            },
            None,
        ));
    }

    let is_known_text = [
        ".txt",
        ".json",
        ".properties",
        ".mf",
        ".sf",
        ".pro",
        ".cfg",
        ".svg",
        ".html",
        ".htm",
        ".css",
        ".js",
        ".mjs",
        ".yml",
        ".yaml",
        ".version",
        ".md",
        ".csv",
        ".glsl",
        ".vert",
        ".frag",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext));

    if is_known_text {
        let (bytes, truncated) = read_zip_entry_bounded(&mut file, file_len, entry, text_limit)?;
        let len = bytes.len() as u64;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        return Ok((
            ApkEntryPreview {
                path: entry.name.clone(),
                kind: "text".to_string(),
                raw_size: entry.uncompressed_size,
                compressed_size: entry.compressed_size,
                compression_method: entry.method,
                crc32: entry.crc32,
                mime: None,
                data_uri: None,
                image_width: None,
                image_height: None,
                text_content: Some(text),
                previewed_bytes: len,
                truncated,
                dex_stat: None,
                native_info: None,
                arsc_summary: None,
            },
            None,
        ));
    }

    let (bytes, truncated) = read_zip_entry_bounded(&mut file, file_len, entry, hex_limit)?;
    let len = bytes.len() as u64;
    Ok((
        ApkEntryPreview {
            path: entry.name.clone(),
            kind: "binary".to_string(),
            raw_size: entry.uncompressed_size,
            compressed_size: entry.compressed_size,
            compression_method: entry.method,
            crc32: entry.crc32,
            mime: None,
            data_uri: None,
            image_width: None,
            image_height: None,
            text_content: Some(format_hex_dump(&bytes)),
            previewed_bytes: len,
            truncated: truncated || entry.uncompressed_size > len,
            dex_stat: None,
            native_info: None,
            arsc_summary: None,
        },
        None,
    ))
}

/// 对比基线 APK (`old_path`) 与当前已分析报告 (`new_report`)，输出体积与 16 KB 适配差异报告。
pub fn compare_apk_reports(
    old_path: &Path,
    new_report: &ApkAnalysisReport,
) -> Result<ApkCompareReport, String> {
    let old_label = old_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("baseline.apk")
        .to_string();
    let old_report = analyze_archive_path(
        old_path,
        "compare-baseline".to_string(),
        old_label.clone(),
        None,
        None,
    )?;

    let mut old_cat_map: HashMap<&str, &ApkCategoryStat> = HashMap::new();
    for c in &old_report.categories {
        old_cat_map.insert(c.category.as_str(), c);
    }
    let mut new_cat_map: HashMap<&str, &ApkCategoryStat> = HashMap::new();
    for c in &new_report.categories {
        new_cat_map.insert(c.category.as_str(), c);
    }
    let mut categories = Vec::new();
    for &cat in CATEGORY_ORDER {
        let old_c = old_cat_map.get(cat);
        let new_c = new_cat_map.get(cat);
        if old_c.is_none() && new_c.is_none() {
            continue;
        }
        let old_raw = old_c.map(|c| c.raw_size).unwrap_or(0);
        let new_raw = new_c.map(|c| c.raw_size).unwrap_or(0);
        let old_comp = old_c.map(|c| c.compressed_size).unwrap_or(0);
        let new_comp = new_c.map(|c| c.compressed_size).unwrap_or(0);
        categories.push(ApkCategoryDiff {
            category: cat.to_string(),
            old_raw_size: old_raw,
            new_raw_size: new_raw,
            raw_delta: checked_delta_i64(new_raw, old_raw),
            old_compressed_size: old_comp,
            new_compressed_size: new_comp,
            compressed_delta: checked_delta_i64(new_comp, old_comp),
        });
    }

    // 16 KB 适配变更（修复 / 退化）
    let old_bad: HashSet<&str> = old_report
        .native_libs
        .iter()
        .filter(|l| l.is_64bit && l.status != "compatible")
        .map(|l| l.path.as_str())
        .collect();
    let new_bad: HashSet<&str> = new_report
        .native_libs
        .iter()
        .filter(|l| l.is_64bit && l.status != "compatible")
        .map(|l| l.path.as_str())
        .collect();
    let mut fixed_16k_libs: Vec<String> = old_bad
        .difference(&new_bad)
        .filter(|p| new_report.native_libs.iter().any(|l| l.path == **p))
        .map(|p| (*p).to_string())
        .collect();
    fixed_16k_libs.sort();
    let mut regressed_16k_libs: Vec<String> = new_bad
        .difference(&old_bad)
        .map(|p| (*p).to_string())
        .collect();
    regressed_16k_libs.sort();

    // 文件级差异
    let old_entries: HashMap<&str, &ApkArchiveEntry> = old_report
        .entries
        .iter()
        .map(|e| (e.path.as_str(), e))
        .collect();
    let new_entries: HashMap<&str, &ApkArchiveEntry> = new_report
        .entries
        .iter()
        .map(|e| (e.path.as_str(), e))
        .collect();

    let mut files = Vec::new();
    let mut added_count = 0usize;
    let mut removed_count = 0usize;
    let mut modified_count = 0usize;

    for (path, ne) in &new_entries {
        match old_entries.get(path) {
            None => {
                added_count += 1;
                files.push(ApkFileDiffEntry {
                    path: (*path).to_string(),
                    category: ne.category.clone(),
                    status: "added".to_string(),
                    old_raw_size: 0,
                    new_raw_size: ne.raw_size,
                    raw_delta: checked_delta_i64(ne.raw_size, 0),
                    old_compressed_size: 0,
                    new_compressed_size: ne.compressed_size,
                    compressed_delta: checked_delta_i64(ne.compressed_size, 0),
                });
            }
            Some(oe) => {
                if oe.raw_size != ne.raw_size
                    || oe.compressed_size != ne.compressed_size
                    || oe.crc32 != ne.crc32
                {
                    modified_count += 1;
                    files.push(ApkFileDiffEntry {
                        path: (*path).to_string(),
                        category: ne.category.clone(),
                        status: "modified".to_string(),
                        old_raw_size: oe.raw_size,
                        new_raw_size: ne.raw_size,
                        raw_delta: checked_delta_i64(ne.raw_size, oe.raw_size),
                        old_compressed_size: oe.compressed_size,
                        new_compressed_size: ne.compressed_size,
                        compressed_delta: checked_delta_i64(ne.compressed_size, oe.compressed_size),
                    });
                }
            }
        }
    }
    for (path, oe) in &old_entries {
        if !new_entries.contains_key(path) {
            removed_count += 1;
            files.push(ApkFileDiffEntry {
                path: (*path).to_string(),
                category: oe.category.clone(),
                status: "removed".to_string(),
                old_raw_size: oe.raw_size,
                new_raw_size: 0,
                raw_delta: checked_delta_i64(0, oe.raw_size),
                old_compressed_size: oe.compressed_size,
                new_compressed_size: 0,
                compressed_delta: checked_delta_i64(0, oe.compressed_size),
            });
        }
    }

    files.sort_by(|a, b| {
        b.compressed_delta
            .unsigned_abs()
            .cmp(&a.compressed_delta.unsigned_abs())
            .then_with(|| b.raw_delta.unsigned_abs().cmp(&a.raw_delta.unsigned_abs()))
            .then_with(|| a.path.cmp(&b.path))
    });
    files.truncate(MAX_COMPARE_FILES);

    let old_16k_unaligned =
        old_report.page_16k.elf_incompatible_libs + old_report.page_16k.zip_unaligned_libs;
    let new_16k_unaligned =
        new_report.page_16k.elf_incompatible_libs + new_report.page_16k.zip_unaligned_libs;

    Ok(ApkCompareReport {
        old_label,
        new_label: new_report.source_label.clone(),
        old_file_size: old_report.apk_file_size,
        new_file_size: new_report.apk_file_size,
        file_size_delta: checked_delta_i64(new_report.apk_file_size, old_report.apk_file_size),
        old_raw_size: old_report.total_raw_size,
        new_raw_size: new_report.total_raw_size,
        raw_size_delta: checked_delta_i64(new_report.total_raw_size, old_report.total_raw_size),
        old_download_size: old_report.estimated_download_size,
        new_download_size: new_report.estimated_download_size,
        download_size_delta: checked_delta_i64(
            new_report.estimated_download_size,
            old_report.estimated_download_size,
        ),
        categories,
        old_16k_unaligned,
        new_16k_unaligned,
        fixed_16k_libs,
        regressed_16k_libs,
        added_count,
        removed_count,
        modified_count,
        files,
    })
}

#[cfg(test)]
mod tests;
