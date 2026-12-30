//! 纯 Rust ELF64/ELF32 与 ZIP 16 KB 页大小对齐检查模块。
//!
//! 无需任何外部工具（`readelf` / `objdump` / NDK）或额外依赖：
//! - 仅流式读取每个 `.so` 前 `256 KiB`（不将几十 MB 的库整文件解压到内存），解析 ELF Header 与 `PT_LOAD` 段；
//! - 联合校验 64 位库的 `PT_LOAD` 对齐（`p_align >= 16384 && p_align.is_power_of_two() && p_offset % 16384 == p_vaddr % 16384`）
//!   以及 ZIP 未压缩直映（`STORED` 或 `android:extractNativeLibs="false"`）时的数据区文件偏移 16 KB 对齐。

use crate::models::{ApkElfLoadSegment, ApkNativeLibInfo};
use flate2::read::DeflateDecoder;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

/// Android 15+ 16 KB 内存页大小（`0x4000`）。
pub const PAGE_SIZE_16K: u64 = 16_384;
/// 传统 4 KB 内存页大小（`0x1000`）。
pub const PAGE_SIZE_4K: u64 = 4_096;

/// 读取单个 `.so` 头部用于解析 Program Header 的字节上限。
const ELF_PREFIX_READ_LIMIT: usize = 256 * 1024;
/// 最多解析的 Program Header 条目数（防畸形 ELF 放大 CPU）。
const MAX_PROGRAM_HEADERS: usize = 128;
/// 最多检查的 Section Header 条目数（用于判定 `strip_status`）。
const MAX_SECTION_HEADERS: usize = 256;
/// 读取 `.shstrtab` 的最大字节上限。
const MAX_SHSTRTAB_BYTES: usize = 256 * 1024;

const PT_LOAD: u32 = 1;
const ELF_MAGIC: &[u8; 4] = b"\x7fELF";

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

/// 从 ZIP 内路径解析 `(abi, lib_name)`，兼容 APK (`lib/<abi>/<name>.so`) 与 AAB (`<module>/lib/<abi>/<name>.so`)。
/// 排除 `assets/`、`res/`、`META-INF/` 下嵌套的 `.so` 载荷，避免误报 16 KB 未对齐。
pub fn parse_abi_and_name(path: &str) -> Option<(String, String)> {
    let rel = if let Some(r) = path.strip_prefix("lib/") {
        r
    } else if let Some((module, r)) = path.split_once("/lib/") {
        if module.is_empty()
            || module.contains('/')
            || matches!(module, "assets" | "res" | "META-INF")
        {
            return None;
        }
        r
    } else {
        return None;
    };
    let (abi, name) = rel.split_once('/')?;
    if abi.is_empty() || name.is_empty() || name.contains('/') || !name.ends_with(".so") {
        return None;
    }
    Some((abi.to_string(), name.to_string()))
}

/// 判断 ABI 是否属于 64 位架构（Google Play 16 KB 强制要求针对 64 位 Native 库）。
pub fn is_64bit_abi(abi: &str) -> bool {
    matches!(abi, "arm64-v8a" | "x86_64" | "riscv64")
}

/// ELF 头部与 `PT_LOAD` 段解析结果。
#[derive(Debug, Default)]
pub struct ElfParseResult {
    pub elf_valid: bool,
    pub elf_class: u8,
    pub min_load_align: u64,
    pub elf_aligned_16k: bool,
    pub ph_truncated: bool,
    pub load_segments: Vec<ApkElfLoadSegment>,
    pub e_shoff: u64,
    pub e_shentsize: u16,
    pub e_shnum: u16,
    pub e_shstrndx: u16,
}

/// 解析 ELF 头部及所有 `PT_LOAD` 段对齐属性。
pub fn inspect_elf_header_and_loads(prefix: &[u8]) -> ElfParseResult {
    if prefix.len() < 52 || &prefix[0..4] != ELF_MAGIC {
        return ElfParseResult::default();
    }
    let ei_class = prefix[4]; // 1 = ELF32, 2 = ELF64
    let ei_data = prefix[5]; // 1 = little-endian
    if ei_data != 1 {
        return ElfParseResult::default();
    }

    if ei_class == 1 {
        // 32 位 ELF：仅校验基本合法性，不参与 64 位 16 KB 强制拦截
        let e_phoff = read_u32_le(prefix, 28).unwrap_or(0) as u64;
        let e_shoff = read_u32_le(prefix, 32).unwrap_or(0) as u64;
        let e_phentsize = read_u16_le(prefix, 42).unwrap_or(0) as usize;
        let e_phnum = read_u16_le(prefix, 44).unwrap_or(0) as usize;
        let e_shentsize = read_u16_le(prefix, 46).unwrap_or(0);
        let e_shnum = read_u16_le(prefix, 48).unwrap_or(0);
        let e_shstrndx = read_u16_le(prefix, 50).unwrap_or(0);

        let mut load_segments = Vec::new();
        let mut ph_truncated = false;
        if e_phentsize >= 32 {
            if e_phnum > MAX_PROGRAM_HEADERS {
                ph_truncated = true;
            }
            for i in 0..e_phnum.min(MAX_PROGRAM_HEADERS) {
                let Some(off) = (e_phoff as usize).checked_add(i.saturating_mul(e_phentsize))
                else {
                    ph_truncated = true;
                    break;
                };
                if off + 32 > prefix.len() {
                    ph_truncated = true;
                    break;
                }
                if read_u32_le(prefix, off) != Some(PT_LOAD) {
                    continue;
                }
                let p_offset = read_u32_le(prefix, off + 4).unwrap_or(0) as u64;
                let p_vaddr = read_u32_le(prefix, off + 8).unwrap_or(0) as u64;
                let p_filesz = read_u32_le(prefix, off + 16).unwrap_or(0) as u64;
                let p_memsz = read_u32_le(prefix, off + 20).unwrap_or(0) as u64;
                let p_flags = read_u32_le(prefix, off + 24).unwrap_or(0);
                let p_align = read_u32_le(prefix, off + 28).unwrap_or(0) as u64;
                let aligned_16k = p_align >= PAGE_SIZE_16K
                    && p_align.is_power_of_two()
                    && (p_offset % PAGE_SIZE_16K) == (p_vaddr % PAGE_SIZE_16K);
                load_segments.push(ApkElfLoadSegment {
                    offset: p_offset,
                    vaddr: p_vaddr,
                    filesz: p_filesz,
                    memsz: p_memsz,
                    align: p_align,
                    flags: p_flags,
                    aligned_16k,
                });
            }
        }
        let min_load_align = load_segments.iter().map(|s| s.align).min().unwrap_or(0);
        let elf_aligned_16k = !ph_truncated
            && !load_segments.is_empty()
            && load_segments.iter().all(|s| s.aligned_16k);
        return ElfParseResult {
            elf_valid: true,
            elf_class: 32,
            min_load_align,
            elf_aligned_16k,
            ph_truncated,
            load_segments,
            e_shoff,
            e_shentsize,
            e_shnum,
            e_shstrndx,
        };
    }

    if ei_class != 2 || prefix.len() < 64 {
        return ElfParseResult::default();
    }

    let e_phoff = read_u64_le(prefix, 32).unwrap_or(0);
    let e_shoff = read_u64_le(prefix, 40).unwrap_or(0);
    let e_phentsize = read_u16_le(prefix, 54).unwrap_or(0) as usize;
    let e_phnum = read_u16_le(prefix, 56).unwrap_or(0) as usize;
    let e_shentsize = read_u16_le(prefix, 58).unwrap_or(0);
    let e_shnum = read_u16_le(prefix, 60).unwrap_or(0);
    let e_shstrndx = read_u16_le(prefix, 62).unwrap_or(0);

    let mut load_segments = Vec::new();
    let mut ph_truncated = false;
    if e_phentsize >= 56 && e_phoff < prefix.len() as u64 {
        if e_phnum > MAX_PROGRAM_HEADERS {
            ph_truncated = true;
        }
        let base = e_phoff as usize;
        for i in 0..e_phnum.min(MAX_PROGRAM_HEADERS) {
            let Some(off) = i
                .checked_mul(e_phentsize)
                .and_then(|rel| base.checked_add(rel))
            else {
                ph_truncated = true;
                break;
            };
            if off + 56 > prefix.len() {
                ph_truncated = true;
                break;
            }
            if read_u32_le(prefix, off) != Some(PT_LOAD) {
                continue;
            }
            let p_flags = read_u32_le(prefix, off + 4).unwrap_or(0);
            let p_offset = read_u64_le(prefix, off + 8).unwrap_or(0);
            let p_vaddr = read_u64_le(prefix, off + 16).unwrap_or(0);
            let p_filesz = read_u64_le(prefix, off + 32).unwrap_or(0);
            let p_memsz = read_u64_le(prefix, off + 40).unwrap_or(0);
            let p_align = read_u64_le(prefix, off + 48).unwrap_or(0);
            let aligned_16k = p_align >= PAGE_SIZE_16K
                && p_align.is_power_of_two()
                && (p_offset % PAGE_SIZE_16K) == (p_vaddr % PAGE_SIZE_16K);
            load_segments.push(ApkElfLoadSegment {
                offset: p_offset,
                vaddr: p_vaddr,
                filesz: p_filesz,
                memsz: p_memsz,
                align: p_align,
                flags: p_flags,
                aligned_16k,
            });
        }
    } else if e_phnum > 0 {
        ph_truncated = true;
    }

    let min_load_align = load_segments.iter().map(|s| s.align).min().unwrap_or(0);
    let elf_aligned_16k =
        !ph_truncated && !load_segments.is_empty() && load_segments.iter().all(|s| s.aligned_16k);

    ElfParseResult {
        elf_valid: true,
        elf_class: 64,
        min_load_align,
        elf_aligned_16k,
        ph_truncated,
        load_segments,
        e_shoff,
        e_shentsize,
        e_shnum,
        e_shstrndx,
    }
}

/// 在 `STORED` 未压缩 `.so` 上零解压探测调试符号段（`.symtab` / `.debug_*`）。
fn detect_strip_status_stored(
    file: &mut File,
    file_len: u64,
    data_offset: u64,
    raw_size: u64,
    parsed: &ElfParseResult,
) -> &'static str {
    if !parsed.elf_valid {
        return "unknown";
    }
    if parsed.e_shnum == 0 && parsed.e_shoff == 0 {
        return "stripped";
    }
    if parsed.e_shnum == 0
        || parsed.e_shoff == 0
        || parsed.e_shnum as usize > MAX_SECTION_HEADERS
        || parsed.e_shstrndx == 0xFFFF
    {
        return "unknown";
    }
    let sh_entry_size = parsed.e_shentsize as u64;
    let sh_count = parsed.e_shnum as usize;
    let sh_table_bytes = sh_entry_size.saturating_mul(sh_count as u64);
    if parsed.e_shoff.saturating_add(sh_table_bytes) > raw_size
        || data_offset
            .saturating_add(parsed.e_shoff)
            .saturating_add(sh_table_bytes)
            > file_len
        || sh_table_bytes > 64 * 1024
        || (parsed.elf_class == 64 && sh_entry_size < 64)
        || (parsed.elf_class == 32 && sh_entry_size < 40)
    {
        return "unknown";
    }

    if file
        .seek(SeekFrom::Start(data_offset.saturating_add(parsed.e_shoff)))
        .is_err()
    {
        return "unknown";
    }
    let mut sh_buf = vec![0u8; sh_table_bytes as usize];
    if file.read_exact(&mut sh_buf).is_err() {
        return "unknown";
    }

    let str_idx = parsed.e_shstrndx as usize;
    if str_idx >= sh_count {
        return "unknown";
    }
    let str_off_pos = str_idx * (sh_entry_size as usize);
    let (shstr_off, shstr_size) = if parsed.elf_class == 64 {
        (
            read_u64_le(&sh_buf, str_off_pos + 24).unwrap_or(0),
            read_u64_le(&sh_buf, str_off_pos + 32).unwrap_or(0),
        )
    } else {
        (
            read_u32_le(&sh_buf, str_off_pos + 16).unwrap_or(0) as u64,
            read_u32_le(&sh_buf, str_off_pos + 20).unwrap_or(0) as u64,
        )
    };
    if shstr_size == 0
        || shstr_size > MAX_SHSTRTAB_BYTES as u64
        || shstr_off.saturating_add(shstr_size) > raw_size
        || data_offset
            .saturating_add(shstr_off)
            .saturating_add(shstr_size)
            > file_len
    {
        return "unknown";
    }

    if file
        .seek(SeekFrom::Start(data_offset.saturating_add(shstr_off)))
        .is_err()
    {
        return "unknown";
    }
    let mut shstr = vec![0u8; shstr_size as usize];
    if file.read_exact(&mut shstr).is_err() {
        return "unknown";
    }

    for i in 0..sh_count {
        let base = i * (sh_entry_size as usize);
        let name_off = read_u32_le(&sh_buf, base).unwrap_or(u32::MAX) as usize;
        if name_off >= shstr.len() {
            continue;
        }
        let end = shstr[name_off..]
            .iter()
            .position(|&b| b == 0)
            .map(|p| name_off + p)
            .unwrap_or(shstr.len());
        let name = String::from_utf8_lossy(&shstr[name_off..end]);
        if name == ".symtab" || name.starts_with(".debug_") {
            return "has_debug";
        }
    }
    "stripped"
}

/// 格式化对齐字节数为紧凑文本（如 `16 KB (0x4000)`）。
fn format_align_label(align: u64) -> String {
    if align == 0 {
        return "0".to_string();
    }
    if align >= 1024 && align.is_multiple_of(1024) {
        format!("{} KB (0x{align:x})", align / 1024)
    } else {
        format!("{align} B (0x{align:x})")
    }
}

/// 从 ZIP 数据区流式读取单个 `.so` 头部，输出完整的 16 KB ELF + ZIP 联合检查结果。
#[allow(clippy::too_many_arguments)]
pub fn inspect_native_lib_from_zip(
    file: &mut File,
    file_len: u64,
    path: &str,
    method: u16,
    compressed_size: u64,
    uncompressed_size: u64,
    data_offset_opt: Option<u64>,
    extract_native_libs: Option<bool>,
    is_aab: bool,
) -> ApkNativeLibInfo {
    let (abi, lib_name) = parse_abi_and_name(path).unwrap_or_else(|| {
        (
            "unknown".to_string(),
            path.rsplit('/').next().unwrap_or(path).to_string(),
        )
    });
    let is_64bit = is_64bit_abi(&abi);
    let is_stored = method == 0;
    let Some(data_offset) = data_offset_opt else {
        return ApkNativeLibInfo {
            path: path.to_string(),
            lib_name,
            abi,
            is_64bit,
            raw_size: uncompressed_size,
            compressed_size,
            is_stored,
            zip_data_offset: 0,
            zip_aligned_16k: false,
            zip_aligned_4k: false,
            elf_valid: false,
            elf_class: 0,
            min_load_align: 0,
            elf_aligned_16k: false,
            load_segments: Vec::new(),
            strip_status: "unknown".to_string(),
            status: if is_64bit {
                "invalid_elf".to_string()
            } else {
                "not_applicable_32bit".to_string()
            },
            detail: "Invalid ZIP local file header offset".to_string(),
        };
    };
    let zip_aligned_16k = data_offset.is_multiple_of(PAGE_SIZE_16K);
    let zip_aligned_4k = data_offset.is_multiple_of(PAGE_SIZE_4K);

    let mut prefix = Vec::new();
    if data_offset.saturating_add(compressed_size) <= file_len
        && file.seek(SeekFrom::Start(data_offset)).is_ok()
    {
        match method {
            0 => {
                let to_read = compressed_size.min(ELF_PREFIX_READ_LIMIT as u64);
                let _ = file.by_ref().take(to_read).read_to_end(&mut prefix);
            }
            8 => {
                let limited_src = file.by_ref().take(compressed_size);
                let mut dec = DeflateDecoder::new(limited_src).take(ELF_PREFIX_READ_LIMIT as u64);
                let _ = dec.read_to_end(&mut prefix);
            }
            _ => {}
        }
    }

    let parsed = inspect_elf_header_and_loads(&prefix);
    let strip_status = if !parsed.elf_valid {
        "unknown"
    } else if parsed.e_shnum == 0 && parsed.e_shoff == 0 {
        "stripped"
    } else if is_stored {
        detect_strip_status_stored(file, file_len, data_offset, uncompressed_size, &parsed)
    } else {
        "unknown"
    }
    .to_string();

    let (status, detail) = if !is_64bit {
        (
            "not_applicable_32bit".to_string(),
            if parsed.elf_valid {
                format!(
                    "32-bit ABI ({abi}); {}",
                    match parsed.elf_class {
                        32 => "ELF32",
                        64 => "ELF64",
                        _ => "ELF?",
                    }
                )
            } else {
                format!("32-bit ABI ({abi}); invalid ELF header")
            },
        )
    } else if !parsed.elf_valid {
        (
            "invalid_elf".to_string(),
            "Unable to parse ELF64 header or unsupported compression".to_string(),
        )
    } else if parsed.elf_class != 64 {
        (
            "incompatible".to_string(),
            format!(
                "ELF{} binary placed inside 64-bit ABI directory ({abi})",
                parsed.elf_class
            ),
        )
    } else if parsed.ph_truncated {
        (
            "incompatible".to_string(),
            "ELF program header table exceeds inspection limit; unable to verify all PT_LOAD segments"
                .to_string(),
        )
    } else if !parsed.elf_aligned_16k {
        let bad_seg = parsed.load_segments.iter().find(|s| !s.aligned_16k);
        let reason = match bad_seg {
            Some(seg) if seg.align < PAGE_SIZE_16K => format!(
                "PT_LOAD p_align={} < 16 KB (0x4000)",
                format_align_label(seg.align)
            ),
            Some(seg) if !seg.align.is_power_of_two() => format!(
                "PT_LOAD p_align={} is not a power of two",
                format_align_label(seg.align)
            ),
            Some(seg) => format!(
                "PT_LOAD offset%16K (0x{:x}) != vaddr%16K (0x{:x})",
                seg.offset % PAGE_SIZE_16K,
                seg.vaddr % PAGE_SIZE_16K
            ),
            None => "No PT_LOAD segments found".to_string(),
        };
        (
            "incompatible".to_string(),
            format!("ELF not 16 KB aligned: {reason}"),
        )
    } else if !is_aab && is_stored && !zip_aligned_16k {
        if extract_native_libs == Some(true) {
            (
                "compatible".to_string(),
                format!(
                    "ELF PT_LOAD {} · STORED (extractNativeLibs=true, extracted at install time)",
                    format_align_label(parsed.min_load_align)
                ),
            )
        } else {
            (
                "zip_unaligned".to_string(),
                format!(
                    "ELF PT_LOAD {} ok, but ZIP STORED offset 0x{data_offset:x} is {} aligned (expected 16 KB)",
                    format_align_label(parsed.min_load_align),
                    if zip_aligned_4k { "4 KB" } else { "unaligned" }
                ),
            )
        }
    } else if !is_aab && !is_stored && extract_native_libs == Some(false) {
        (
            "zip_unaligned".to_string(),
            "extractNativeLibs=false requires STORED (uncompressed) & 16 KB ZIP aligned .so"
                .to_string(),
        )
    } else if is_aab {
        (
            "compatible".to_string(),
            format!(
                "ELF PT_LOAD {} · AAB (ZIP alignment applied when generating APKs)",
                format_align_label(parsed.min_load_align)
            ),
        )
    } else if is_stored {
        (
            "compatible".to_string(),
            format!(
                "ELF PT_LOAD {} · ZIP STORED 16 KB aligned (0x{data_offset:x})",
                format_align_label(parsed.min_load_align)
            ),
        )
    } else {
        (
            "compatible".to_string(),
            format!(
                "ELF PT_LOAD {} · DEFLATED (extracted at install time)",
                format_align_label(parsed.min_load_align)
            ),
        )
    };

    ApkNativeLibInfo {
        path: path.to_string(),
        lib_name,
        abi,
        is_64bit,
        raw_size: uncompressed_size,
        compressed_size,
        is_stored,
        zip_data_offset: data_offset,
        zip_aligned_16k,
        zip_aligned_4k,
        elf_valid: parsed.elf_valid,
        elf_class: parsed.elf_class,
        min_load_align: parsed.min_load_align,
        elf_aligned_16k: parsed.elf_aligned_16k,
        load_segments: parsed.load_segments,
        strip_status,
        status,
        detail,
    }
}
