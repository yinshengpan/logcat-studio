//! 纯 Rust Native `.so` 来源与调用归因分析模块（零外部依赖、按需执行）。
//!
//! 结合四层静态信号交叉还原 `.so` 归属：
//! 1. ELF `.dynsym` / `.dynstr` / `.dynamic`：导出 JNI 方法（`Java_*` 解码为精确类名与方法名）、`JNI_OnLoad` 与 `DT_NEEDED` 依赖链（含同 ABI 反向依赖 `required_by`）；
//! 2. DEX 字节码定向扫描（两阶段剪枝）：定位调用 `System.loadLibrary` / `Runtime.loadLibrary` / `System.load` / `ReLinker` / `SoLoader` 的类与方法；
//! 3. `ApkDexIndex` 联动：核验类名是否存在于当前 DEX 并结合已加载 `mapping.txt` 还原混淆类名；
//! 4. 疑似来源依赖推断：结合内置常见 Android Native 库字典、`META-INF/*.version` 与调用类/JNI 类包名前缀。
//!
//! 所有切片与偏移访问均经过严格边界检查与体积上限保护，面对畸形/截断输入绝不 panic。

use super::elf16k;
use super::{read_all_zip_entries, read_zip_entry_bounded, resolve_zip_data_offset};
use crate::dex_index::{
    ApkDexIndex, MAX_ARCHIVE_FILE_BYTES, is_dex_entry_name, normalize_dex_display_name,
};
use crate::models::{
    ApkArchiveEntry, ApkNativeDepHint, ApkNativeJniClass, ApkNativeLibDep, ApkNativeLoaderCall,
    ApkNativeOriginReport,
};
use crate::retrace::Mapping;
use flate2::read::DeflateDecoder;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const ELF_MAGIC: &[u8; 4] = b"\x7fELF";
const DEX_MAGIC_PREFIX: &[u8; 4] = b"dex\n";
const DEX_ENDIAN_CONSTANT: u32 = 0x1234_5678;

const PT_LOAD: u32 = 1;
const PT_DYNAMIC: u32 = 2;

const SHT_DYNAMIC: u32 = 6;
const SHT_STRTAB: u32 = 3;
const SHT_DYNSYM: u32 = 11;

const DT_NULL: u64 = 0;
const DT_NEEDED: u64 = 1;
const DT_STRTAB: u64 = 5;
const DT_SYMTAB: u64 = 6;
const DT_STRSZ: u64 = 10;
const DT_SYMENT: u64 = 11;
const DT_SONAME: u64 = 14;

const MAX_SO_INSPECT_BYTES: u64 = 64 * 1024 * 1024;
const MAX_ELF_SECTION_BYTES: u64 = 16 * 1024 * 1024;
const MAX_SIBLING_DEFLATE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_ABI_TOTAL_DEFLATE_BYTES: u64 = 128 * 1024 * 1024;
const MAX_SECTION_HEADERS: usize = 256;
const MAX_PROGRAM_HEADERS: usize = 128;
const MAX_DYNSYM_ENTRIES: usize = 65_536;
const MAX_DYNAMIC_ENTRIES: usize = 4_096;
const MAX_JNI_CLASSES: usize = 128;
const MAX_JNI_METHODS_PER_CLASS: usize = 64;

const MAX_SINGLE_DEX_BYTES: u64 = 64 * 1024 * 1024;
const MAX_TOTAL_DEX_BYTES: u64 = 256 * 1024 * 1024;
const MAX_CALLERS_PER_LIB: usize = 64;
const MAX_CLASS_METHODS: u32 = 65_536;
const MAX_INSNS_PER_METHOD: usize = 65_536;
const MAX_DEX_STRING_BYTES: usize = 1024;

/// 常见 Android NDK 系统自带共享库集合（用于标记 `isSystem`）。
const SYSTEM_NDK_LIBS: &[&str] = &[
    "libc.so",
    "libm.so",
    "libdl.so",
    "liblog.so",
    "libz.so",
    "libandroid.so",
    "libstdc++.so",
    "libEGL.so",
    "libGLESv1_CM.so",
    "libGLESv2.so",
    "libGLESv3.so",
    "libvulkan.so",
    "libjnigraphics.so",
    "libOpenSLES.so",
    "libOpenMAXAL.so",
    "libaaudio.so",
    "libmediandk.so",
    "libcamera2ndk.so",
    "libnativewindow.so",
    "libnativehelper.so",
    "libsync.so",
    "libneuralnetworks.so",
    "libbinder_ndk.so",
    "libamidi.so",
    "libicu.so",
    "libicui18n.so",
    "libicuuc.so",
];

/// 常见开源/商业 Android Native 库前缀映射 `(库名前缀, 展示名, 常见 Maven 坐标)`。
const KNOWN_NATIVE_LIBS: &[(&str, &str, Option<&str>)] = &[
    (
        "libc++_shared.so",
        "Android NDK C++ Shared Runtime (libc++_shared)",
        None,
    ),
    ("libmmkv.so", "Tencent MMKV", Some("com.tencent:mmkv")),
    (
        "libmarsxlog.so",
        "Tencent Mars Xlog",
        Some("com.tencent.mars:mars-xlog"),
    ),
    (
        "libwcdb",
        "Tencent WCDB",
        Some("com.tencent.wcdb:wcdb-android"),
    ),
    ("libflutter.so", "Flutter Engine", None),
    ("libapp.so", "Flutter AOT App Snapshot", None),
    ("libhermes.so", "React Native Hermes JS Engine", None),
    ("libreactnativejni.so", "React Native Runtime", None),
    ("libreactnative.so", "React Native Runtime", None),
    ("libjsi.so", "React Native JSI", None),
    (
        "libfbjni.so",
        "Meta fbjni",
        Some("com.facebook.fbjni:fbjni"),
    ),
    (
        "libimagepipeline.so",
        "Fresco ImagePipeline",
        Some("com.facebook.fresco:imagepipeline"),
    ),
    (
        "libstatic-webp.so",
        "Fresco WebP",
        Some("com.facebook.fresco:webpsupport"),
    ),
    ("libnative-filters.so", "Fresco Native Filters", None),
    (
        "libnative-imagetranscoder.so",
        "Fresco Native Transcoder",
        None,
    ),
    (
        "libsqlcipher.so",
        "SQLCipher",
        Some("net.zetetic:sqlcipher-android"),
    ),
    (
        "libconscrypt_jni.so",
        "Conscrypt TLS Provider",
        Some("org.conscrypt:conscrypt-android"),
    ),
    (
        "libcronet",
        "Chromium Cronet",
        Some("org.chromium.net:cronet-embedded"),
    ),
    (
        "libandroidx.graphics.path.so",
        "AndroidX Graphics Path",
        Some("androidx.graphics:graphics-path"),
    ),
    (
        "libdatastore_shared_counter.so",
        "Jetpack DataStore Multi-Process",
        Some("androidx.datastore:datastore-core"),
    ),
    ("libbugly", "Tencent Bugly", None),
    (
        "libxcrash.so",
        "iQIYI xCrash",
        Some("com.iqiyi.xcrash:xcrash-android-lib"),
    ),
    ("libagora", "Agora RTC SDK", None),
    ("libliteavsdk.so", "Tencent LiteAV SDK", None),
    ("libavcodec.so", "FFmpeg libavcodec", None),
    ("libavformat.so", "FFmpeg libavformat", None),
    ("libavutil.so", "FFmpeg libavutil", None),
    ("libswscale.so", "FFmpeg libswscale", None),
    ("libswresample.so", "FFmpeg libswresample", None),
    ("libopencv_java", "OpenCV Android", None),
    ("libtensorflowlite", "TensorFlow Lite", None),
    ("libyuv", "libyuv", None),
    ("librealm-jni.so", "Realm Database", None),
    ("librenderscript-toolkit.so", "RenderScript Toolkit", None),
    (
        "libpl_droidsonroids_gif.so",
        "android-gif-drawable",
        Some("pl.droidsonroids.gif:android-gif-drawable"),
    ),
    (
        "libdatastore",
        "Jetpack DataStore",
        Some("androidx.datastore:datastore"),
    ),
    (
        "libcrashlytics",
        "Firebase Crashlytics NDK",
        Some("com.google.firebase:firebase-crashlytics-ndk"),
    ),
    ("libunity.so", "Unity Engine", None),
    ("libil2cpp.so", "Unity IL2CPP", None),
];

/// Dalvik 操作码宽度表（单位：16-bit code unit；`0` 表示变长/伪指令负载或未定义）。
const DALVIK_OP_WIDTHS: [u8; 256] = [
    1, 1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 1, 1, 1, 1, 1, // 0x00..0x0f
    1, 1, 1, 2, 3, 2, 2, 3, 5, 2, 2, 3, 2, 1, 1, 2, // 0x10..0x1f
    2, 1, 2, 2, 3, 3, 3, 1, 1, 2, 3, 3, 3, 2, 2, 2, // 0x20..0x2f
    2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, // 0x30..0x3f
    1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, // 0x40..0x4f
    2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, // 0x50..0x5f
    2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 3, // 0x60..0x6f
    3, 3, 3, 1, 3, 3, 3, 3, 3, 1, 1, 1, 1, 1, 1, 1, // 0x70..0x7f
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, // 0x80..0x8f
    2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, // 0x90..0x9f
    2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, // 0xa0..0xaf
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, // 0xb0..0xbf
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, // 0xc0..0xcf
    2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, // 0xd0..0xdf
    2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, // 0xe0..0xef
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 4, 4, 3, 3, 2, 2, // 0xf0..0xff
];

/// 单个 ELF 的动态依赖与 JNI 导出摘要（按会话+路径缓存）。
#[derive(Debug, Clone, Default)]
pub struct ElfDynamicSummary {
    pub soname: Option<String>,
    pub needed: Vec<String>,
    pub has_jni_onload: bool,
    /// `class_name -> sorted method_names`
    pub jni_exports: BTreeMap<String, Vec<String>>,
    pub truncated: bool,
}

/// 单条 DEX 中 `loadLibrary` / `load` 的原始调用点记录（按会话缓存）。
#[derive(Debug, Clone)]
pub struct RawDexLoadSite {
    pub class_name: String,
    pub method_name: String,
    pub load_api: String,
    pub dex_name: String,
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

/// 读取 C 字符串（`NUL` 结尾），超长时截断。
fn read_cstr(buf: &[u8], off: usize) -> Option<String> {
    let tail = buf.get(off..)?;
    let end = tail.iter().position(|&b| b == 0).unwrap_or(tail.len());
    let bounded = end.min(MAX_DEX_STRING_BYTES);
    Some(String::from_utf8_lossy(&tail[..bounded]).into_owned())
}

/// 将标准 JNI 导出符号名（如 `Java_com_example_Foo_00024Inner_bar__I`）解码为 `(class_name, method_name)`。
pub(crate) fn decode_jni_symbol_name(sym: &str) -> Option<(String, String)> {
    let rest = sym.strip_prefix("Java_")?;
    let body = rest.split_once("__").map(|(head, _)| head).unwrap_or(rest);
    if body.is_empty() {
        return None;
    }

    let bytes = body.as_bytes();
    let mut parts: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] == b'_' {
            if let Some(&next) = bytes.get(i + 1) {
                match next {
                    b'1' => {
                        cur.push('_');
                        i += 2;
                        continue;
                    }
                    b'2' => {
                        cur.push(';');
                        i += 2;
                        continue;
                    }
                    b'3' => {
                        cur.push('[');
                        i += 2;
                        continue;
                    }
                    b'0' if i + 6 <= bytes.len() => {
                        let hex = std::str::from_utf8(&bytes[i + 2..i + 6]).ok();
                        if let Some(h) = hex
                            && let Ok(code) = u32::from_str_radix(h, 16)
                            && let Some(ch) = char::from_u32(code)
                        {
                            cur.push(ch);
                            i += 6;
                            continue;
                        }
                    }
                    _ => {}
                }
            }
            if !cur.is_empty() {
                parts.push(std::mem::take(&mut cur));
            }
            i += 1;
        } else {
            let s = &body[i..];
            let ch = s.chars().next()?;
            cur.push(ch);
            i += ch.len_utf8();
        }
    }
    if !cur.is_empty() {
        parts.push(cur);
    }
    if parts.len() < 2 {
        return None;
    }
    let method_name = parts.pop()?;
    let class_name = parts.join(".");
    Some((class_name, method_name))
}

/// 节区表最小描述符。
#[derive(Debug, Clone, Copy)]
struct ElfSectionHeader {
    sh_type: u32,
    sh_offset: u64,
    sh_size: u64,
    sh_link: u32,
    sh_entsize: u64,
}

/// `PT_LOAD` 虚拟地址到文件偏移的最小映射项。
#[derive(Debug, Clone, Copy)]
struct VaddrMap {
    vaddr: u64,
    offset: u64,
    filesz: u64,
}

fn vaddr_to_offset(maps: &[VaddrMap], vaddr: u64) -> Option<u64> {
    for m in maps {
        if vaddr >= m.vaddr && vaddr < m.vaddr.saturating_add(m.filesz) {
            return Some(m.offset.saturating_add(vaddr - m.vaddr));
        }
    }
    None
}

/// 解析 `.dynamic` 与 `.dynstr` 中的 `DT_NEEDED` 与 `DT_SONAME`。
fn parse_dynamic_entries(
    dyn_buf: &[u8],
    dynstr: &[u8],
    elf_class: u8,
    summary: &mut ElfDynamicSummary,
) {
    let ent_size = if elf_class == 64 { 16usize } else { 8usize };
    let count = (dyn_buf.len() / ent_size).min(MAX_DYNAMIC_ENTRIES);
    let mut needed_seen: HashSet<String> = HashSet::new();

    for i in 0..count {
        let off = i * ent_size;
        let (tag, val) = if elf_class == 64 {
            (
                read_u64_le(dyn_buf, off).unwrap_or(DT_NULL),
                read_u64_le(dyn_buf, off + 8).unwrap_or(0),
            )
        } else {
            (
                read_u32_le(dyn_buf, off).unwrap_or(0) as u64,
                read_u32_le(dyn_buf, off + 4).unwrap_or(0) as u64,
            )
        };
        if tag == DT_NULL {
            break;
        }
        match tag {
            DT_NEEDED => {
                if let Some(name) = read_cstr(dynstr, val as usize)
                    && !name.is_empty()
                    && needed_seen.insert(name.clone())
                {
                    summary.needed.push(name);
                }
            }
            DT_SONAME if summary.soname.is_none() => {
                summary.soname = read_cstr(dynstr, val as usize).filter(|s| !s.is_empty());
            }
            _ => {}
        }
    }
}

/// 解析 `.dynsym` 与 `.dynstr` 中的 `JNI_OnLoad` 与已导出 `Java_*` 符号。
fn parse_dynsym_entries(
    sym_buf: &[u8],
    dynstr: &[u8],
    elf_class: u8,
    ent_size: usize,
    summary: &mut ElfDynamicSummary,
) {
    let min_ent = if elf_class == 64 { 24usize } else { 16usize };
    let step = ent_size.max(min_ent);
    let total = sym_buf.len() / step;
    if total > MAX_DYNSYM_ENTRIES {
        summary.truncated = true;
    }
    let count = total.min(MAX_DYNSYM_ENTRIES);
    let mut jni_sets: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

    for i in 0..count {
        let off = i * step;
        let (st_name, st_info, st_shndx) = if elf_class == 64 {
            (
                read_u32_le(sym_buf, off).unwrap_or(0),
                sym_buf.get(off + 4).copied().unwrap_or(0),
                read_u16_le(sym_buf, off + 6).unwrap_or(0),
            )
        } else {
            (
                read_u32_le(sym_buf, off).unwrap_or(0),
                sym_buf.get(off + 12).copied().unwrap_or(0),
                read_u16_le(sym_buf, off + 14).unwrap_or(0),
            )
        };
        // 仅统计已定义（st_shndx != 0）的 GLOBAL(1) / WEAK(2) 符号
        let bind = st_info >> 4;
        if st_shndx == 0 || !matches!(bind, 1 | 2) {
            continue;
        }
        let Some(sym) = read_cstr(dynstr, st_name as usize) else {
            continue;
        };
        if sym == "JNI_OnLoad" {
            summary.has_jni_onload = true;
        } else if sym.starts_with("Java_")
            && let Some((cls, method)) = decode_jni_symbol_name(&sym)
        {
            if !jni_sets.contains_key(&cls) && jni_sets.len() >= MAX_JNI_CLASSES {
                summary.truncated = true;
                continue;
            }
            let set = jni_sets.entry(cls).or_default();
            if set.len() < MAX_JNI_METHODS_PER_CLASS {
                set.insert(method);
            } else {
                summary.truncated = true;
            }
        }
    }

    summary.jni_exports = jni_sets
        .into_iter()
        .map(|(k, v)| (k, v.into_iter().collect()))
        .collect();
}

/// 读取 ELF 节区表（仅支持小端 ELF32/ELF64）。
fn parse_section_headers_from_reader<F>(
    elf_class: u8,
    e_shoff: u64,
    e_shentsize: usize,
    e_shnum: usize,
    mut read_range: F,
) -> Option<Vec<ElfSectionHeader>>
where
    F: FnMut(u64, usize) -> Option<Vec<u8>>,
{
    let min_sh = if elf_class == 64 { 64usize } else { 40usize };
    if e_shoff == 0 || e_shnum == 0 || e_shnum > MAX_SECTION_HEADERS || e_shentsize < min_sh {
        return None;
    }
    let table_len = e_shnum.checked_mul(e_shentsize)?;
    if table_len > 256 * 1024 {
        return None;
    }
    let buf = read_range(e_shoff, table_len)?;
    let mut out = Vec::with_capacity(e_shnum);
    for i in 0..e_shnum {
        let base = i * e_shentsize;
        let sh_type = read_u32_le(&buf, base + 4)?;
        let (sh_offset, sh_size, sh_link, sh_entsize) = if elf_class == 64 {
            (
                read_u64_le(&buf, base + 24)?,
                read_u64_le(&buf, base + 32)?,
                read_u32_le(&buf, base + 40)?,
                read_u64_le(&buf, base + 56)?,
            )
        } else {
            (
                read_u32_le(&buf, base + 16)? as u64,
                read_u32_le(&buf, base + 20)? as u64,
                read_u32_le(&buf, base + 24)?,
                read_u32_le(&buf, base + 36)? as u64,
            )
        };
        out.push(ElfSectionHeader {
            sh_type,
            sh_offset,
            sh_size,
            sh_link,
            sh_entsize,
        });
    }
    Some(out)
}

/// 基于任意范围读取闭包解析 ELF 动态依赖与（可选）JNI 导出符号。
fn parse_elf_dynamic_with_reader<F>(
    raw_size: u64,
    include_symbols: bool,
    mut read_range: F,
) -> ElfDynamicSummary
where
    F: FnMut(u64, usize) -> Option<Vec<u8>>,
{
    let mut summary = ElfDynamicSummary::default();
    let Some(hdr) = read_range(0, 64.min(raw_size as usize)) else {
        return summary;
    };
    if hdr.len() < 52 || &hdr[0..4] != ELF_MAGIC || hdr[5] != 1 {
        return summary;
    }
    let (elf_class, e_phoff, e_shoff, e_phentsize, e_phnum, e_shentsize, e_shnum) = match hdr[4] {
        1 => (
            32u8,
            read_u32_le(&hdr, 28).unwrap_or(0) as u64,
            read_u32_le(&hdr, 32).unwrap_or(0) as u64,
            read_u16_le(&hdr, 42).unwrap_or(0) as usize,
            read_u16_le(&hdr, 44).unwrap_or(0) as usize,
            read_u16_le(&hdr, 46).unwrap_or(0) as usize,
            read_u16_le(&hdr, 48).unwrap_or(0) as usize,
        ),
        2 if hdr.len() >= 64 => (
            64u8,
            read_u64_le(&hdr, 32).unwrap_or(0),
            read_u64_le(&hdr, 40).unwrap_or(0),
            read_u16_le(&hdr, 54).unwrap_or(0) as usize,
            read_u16_le(&hdr, 56).unwrap_or(0) as usize,
            read_u16_le(&hdr, 58).unwrap_or(0) as usize,
            read_u16_le(&hdr, 60).unwrap_or(0) as usize,
        ),
        _ => return summary,
    };

    // 路径 1：优先使用 Section Headers（精准读取 SHT_DYNAMIC / SHT_DYNSYM / .dynstr）
    if let Some(sections) =
        parse_section_headers_from_reader(elf_class, e_shoff, e_shentsize, e_shnum, &mut read_range)
    {
        if let Some(dyn_sh) = sections.iter().find(|s| s.sh_type == SHT_DYNAMIC)
            && dyn_sh.sh_size > 0
            && dyn_sh.sh_size <= MAX_ELF_SECTION_BYTES
            && let Some(str_sh) = sections.get(dyn_sh.sh_link as usize)
            && str_sh.sh_type == SHT_STRTAB
            && str_sh.sh_size > 0
            && str_sh.sh_size <= MAX_ELF_SECTION_BYTES
            && let (Some(dyn_buf), Some(str_buf)) = (
                read_range(dyn_sh.sh_offset, dyn_sh.sh_size as usize),
                read_range(str_sh.sh_offset, str_sh.sh_size as usize),
            )
        {
            parse_dynamic_entries(&dyn_buf, &str_buf, elf_class, &mut summary);
        }

        if include_symbols
            && let Some(sym_sh) = sections.iter().find(|s| s.sh_type == SHT_DYNSYM)
            && sym_sh.sh_size > 0
            && sym_sh.sh_size <= MAX_ELF_SECTION_BYTES
            && let Some(str_sh) = sections.get(sym_sh.sh_link as usize)
            && str_sh.sh_type == SHT_STRTAB
            && str_sh.sh_size > 0
            && str_sh.sh_size <= MAX_ELF_SECTION_BYTES
            && let (Some(sym_buf), Some(str_buf)) = (
                read_range(sym_sh.sh_offset, sym_sh.sh_size as usize),
                read_range(str_sh.sh_offset, str_sh.sh_size as usize),
            )
        {
            parse_dynsym_entries(
                &sym_buf,
                &str_buf,
                elf_class,
                sym_sh.sh_entsize as usize,
                &mut summary,
            );
        }

        if !summary.needed.is_empty()
            || summary.soname.is_some()
            || !summary.jni_exports.is_empty()
            || summary.has_jni_onload
        {
            return summary;
        }
    }

    // 路径 2：无节区表（被 strip section headers）时回退解析 Program Headers (`PT_DYNAMIC` + `PT_LOAD`)
    let min_ph = if elf_class == 64 { 56usize } else { 32usize };
    if e_phoff == 0 || e_phnum == 0 || e_phentsize < min_ph {
        return summary;
    }
    let ph_len = e_phnum.min(MAX_PROGRAM_HEADERS).checked_mul(e_phentsize);
    let Some(ph_len) = ph_len else {
        return summary;
    };
    let Some(ph_buf) = read_range(e_phoff, ph_len) else {
        return summary;
    };

    let mut loads = Vec::new();
    let mut dyn_off = None;
    let mut dyn_sz = 0u64;
    for i in 0..e_phnum.min(MAX_PROGRAM_HEADERS) {
        let base = i * e_phentsize;
        let p_type = read_u32_le(&ph_buf, base).unwrap_or(0);
        let (off, vaddr, filesz) = if elf_class == 64 {
            (
                read_u64_le(&ph_buf, base + 8).unwrap_or(0),
                read_u64_le(&ph_buf, base + 16).unwrap_or(0),
                read_u64_le(&ph_buf, base + 32).unwrap_or(0),
            )
        } else {
            (
                read_u32_le(&ph_buf, base + 4).unwrap_or(0) as u64,
                read_u32_le(&ph_buf, base + 8).unwrap_or(0) as u64,
                read_u32_le(&ph_buf, base + 16).unwrap_or(0) as u64,
            )
        };
        if p_type == PT_LOAD {
            loads.push(VaddrMap {
                vaddr,
                offset: off,
                filesz,
            });
        } else if p_type == PT_DYNAMIC {
            dyn_off = Some(off);
            dyn_sz = filesz;
        }
    }

    let (Some(d_off), true) = (dyn_off, dyn_sz > 0 && dyn_sz <= MAX_ELF_SECTION_BYTES) else {
        return summary;
    };
    let Some(dyn_buf) = read_range(d_off, dyn_sz as usize) else {
        return summary;
    };

    let ent_size = if elf_class == 64 { 16usize } else { 8usize };
    let mut strtab_va = None;
    let mut strsz = 0u64;
    let mut symtab_va = None;
    let mut syment = if elf_class == 64 { 24u64 } else { 16u64 };

    for i in 0..(dyn_buf.len() / ent_size).min(MAX_DYNAMIC_ENTRIES) {
        let off = i * ent_size;
        let (tag, val) = if elf_class == 64 {
            (
                read_u64_le(&dyn_buf, off).unwrap_or(DT_NULL),
                read_u64_le(&dyn_buf, off + 8).unwrap_or(0),
            )
        } else {
            (
                read_u32_le(&dyn_buf, off).unwrap_or(0) as u64,
                read_u32_le(&dyn_buf, off + 4).unwrap_or(0) as u64,
            )
        };
        match tag {
            DT_NULL => break,
            DT_STRTAB => strtab_va = Some(val),
            DT_STRSZ => strsz = val,
            DT_SYMTAB => symtab_va = Some(val),
            DT_SYMENT => syment = val,
            _ => {}
        }
    }

    let (Some(st_va), true) = (strtab_va, strsz > 0 && strsz <= MAX_ELF_SECTION_BYTES) else {
        return summary;
    };
    let Some(st_off) = vaddr_to_offset(&loads, st_va) else {
        return summary;
    };
    let Some(dynstr) = read_range(st_off, strsz as usize) else {
        return summary;
    };
    parse_dynamic_entries(&dyn_buf, &dynstr, elf_class, &mut summary);

    if include_symbols
        && let Some(sym_va) = symtab_va
        && let Some(sym_off) = vaddr_to_offset(&loads, sym_va)
        && syment > 0
    {
        // PT_DYNAMIC 不含 symtab 精确长度，仅在位于 strtab 之前时使用 (st_off - sym_off) 作为安全上界
        let sym_len = if st_off > sym_off {
            (st_off - sym_off).min(MAX_ELF_SECTION_BYTES)
        } else {
            raw_size.saturating_sub(sym_off).min(2 * 1024 * 1024)
        };
        if let Some(sym_buf) = read_range(sym_off, sym_len as usize) {
            parse_dynsym_entries(&sym_buf, &dynstr, elf_class, syment as usize, &mut summary);
        }
    }

    summary
}

/// 从归档读取单个 `.so` 的动态依赖（`DT_NEEDED`/`DT_SONAME`）与导出 JNI 符号。
///
/// 对 `STORED` 未压缩 `.so` 直接 `seek` 读取节区表与动态节区（毫秒级、几乎零内存）；
/// 对 `DEFLATED` `.so` 受 `64 MiB` 上限保护流式解压。
pub fn inspect_elf_dynamic_from_zip(
    path: &Path,
    entry_path: &str,
) -> Result<ElfDynamicSummary, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Failed to stat archive: {e}"))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".to_string());
    }
    let file_len = meta.len();
    if file_len == 0 || file_len > MAX_ARCHIVE_FILE_BYTES {
        return Err("Archive size out of bounds".to_string());
    }
    let mut file = File::open(path).map_err(|e| format!("Failed to open archive: {e}"))?;
    let (entries, _) = read_all_zip_entries(&mut file, file_len)?;
    let entry = entries
        .iter()
        .find(|e| e.name == entry_path && !e.is_dir)
        .ok_or_else(|| format!("Native library not found: {entry_path}"))?;

    if entry.method == 0 {
        let data_off = resolve_zip_data_offset(&mut file, file_len, entry.local_header_offset)
            .ok_or_else(|| "Invalid ZIP local header".to_string())?;
        let raw_size = entry.uncompressed_size;
        let summary = parse_elf_dynamic_with_reader(raw_size, true, |rel_off, len| {
            if len == 0
                || rel_off.saturating_add(len as u64) > raw_size
                || data_off.saturating_add(rel_off).saturating_add(len as u64) > file_len
            {
                return None;
            }
            file.seek(SeekFrom::Start(data_off.saturating_add(rel_off)))
                .ok()?;
            let mut buf = vec![0u8; len];
            file.read_exact(&mut buf).ok()?;
            Some(buf)
        });
        return Ok(summary);
    }

    let (bytes, truncated) =
        read_zip_entry_bounded(&mut file, file_len, entry, MAX_SO_INSPECT_BYTES)?;
    let raw_len = bytes.len() as u64;
    let mut summary = parse_elf_dynamic_with_reader(raw_len, true, |rel_off, len| {
        let start = rel_off as usize;
        let end = start.checked_add(len)?;
        bytes.get(start..end).map(|s| s.to_vec())
    });
    if truncated {
        summary.truncated = true;
    }
    Ok(summary)
}

/// 扫描指定 ABI 目录下所有 `.so` 的 `DT_NEEDED` 依赖列表（供计算反向依赖 `required_by`）。
pub fn scan_abi_needed_map(
    path: &Path,
    target_abi: &str,
) -> Result<HashMap<String, Vec<String>>, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Failed to stat archive: {e}"))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".to_string());
    }
    let file_len = meta.len();
    if file_len == 0 || file_len > MAX_ARCHIVE_FILE_BYTES {
        return Err("Archive size out of bounds".to_string());
    }
    let mut file = File::open(path).map_err(|e| format!("Failed to open archive: {e}"))?;
    let (entries, _) = read_all_zip_entries(&mut file, file_len)?;

    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    let mut deflate_budget = MAX_ABI_TOTAL_DEFLATE_BYTES;

    for entry in &entries {
        if entry.is_dir {
            continue;
        }
        let Some((abi, lib_name)) = elf16k::parse_abi_and_name(&entry.name) else {
            continue;
        };
        if abi != target_abi {
            continue;
        }
        if entry.method == 0 {
            let Some(data_off) =
                resolve_zip_data_offset(&mut file, file_len, entry.local_header_offset)
            else {
                continue;
            };
            let raw_size = entry.uncompressed_size;
            let summary = parse_elf_dynamic_with_reader(raw_size, false, |rel_off, len| {
                if len == 0
                    || rel_off.saturating_add(len as u64) > raw_size
                    || data_off.saturating_add(rel_off).saturating_add(len as u64) > file_len
                {
                    return None;
                }
                file.seek(SeekFrom::Start(data_off.saturating_add(rel_off)))
                    .ok()?;
                let mut buf = vec![0u8; len];
                file.read_exact(&mut buf).ok()?;
                Some(buf)
            });
            map.insert(lib_name, summary.needed);
        } else if entry.method == 8 && deflate_budget > 0 {
            let cap = MAX_SIBLING_DEFLATE_BYTES.min(deflate_budget);
            if entry.uncompressed_size > cap {
                continue;
            }
            if let Ok((bytes, _)) = read_zip_entry_bounded(&mut file, file_len, entry, cap) {
                deflate_budget = deflate_budget.saturating_sub(bytes.len() as u64);
                let raw_len = bytes.len() as u64;
                let summary = parse_elf_dynamic_with_reader(raw_len, false, |rel_off, len| {
                    let start = rel_off as usize;
                    let end = start.checked_add(len)?;
                    bytes.get(start..end).map(|s| s.to_vec())
                });
                map.insert(lib_name, summary.needed);
            }
        }
    }

    Ok(map)
}

/// 解码 ULEB128 无符号变长整数。
fn read_uleb128(data: &[u8], pos: &mut usize) -> Option<u32> {
    let mut result = 0u32;
    let mut shift = 0u32;
    for _ in 0..5 {
        let byte = *data.get(*pos)?;
        *pos += 1;
        result |= ((byte & 0x7F) as u32) << shift;
        if (byte & 0x80) == 0 {
            return Some(result);
        }
        shift += 7;
    }
    None
}

/// 从 DEX `string_ids` 读取单个字符串（受 `MAX_DEX_STRING_BYTES` 上限保护）。
fn read_dex_str_by_idx(
    data: &[u8],
    str_ids_off: usize,
    str_ids_size: usize,
    idx: u32,
) -> Option<String> {
    let i = idx as usize;
    if i >= str_ids_size {
        return None;
    }
    let mut pos = read_u32_le(data, str_ids_off + i * 4)? as usize;
    let _utf16_len = read_uleb128(data, &mut pos)?;
    let start = pos;
    let limit = start.saturating_add(MAX_DEX_STRING_BYTES).min(data.len());
    while pos < limit && data[pos] != 0 {
        pos += 1;
    }
    if pos >= data.len() || data[pos] != 0 {
        return None;
    }
    Some(String::from_utf8_lossy(&data[start..pos]).into_owned())
}

/// 将 `Ljava/lang/System;` 转为 `java.lang.System`。
fn desc_to_class_name(desc: &str) -> String {
    desc.strip_prefix('L')
        .and_then(|s| s.strip_suffix(';'))
        .unwrap_or(desc)
        .replace('/', ".")
}

/// 将加载参数（如 `"mmkv"` 或 `"/data/.../libmmkv.so"`）归一化为 `.so` 匹配键 `"mmkv"`。
fn normalize_lib_key(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 160 {
        return None;
    }
    let base = trimmed.rsplit('/').next().unwrap_or(trimmed);
    let stripped = base
        .strip_prefix("lib")
        .and_then(|s| s.strip_suffix(".so"))
        .unwrap_or(base);
    if stripped.is_empty() {
        None
    } else {
        Some(stripped.to_string())
    }
}

/// 将单条 `.so` 文件名（如 `libmmkv.so`）归一化为匹配键 `"mmkv"`。
fn lib_file_to_key(lib_name: &str) -> String {
    lib_name
        .strip_prefix("lib")
        .and_then(|s| s.strip_suffix(".so"))
        .unwrap_or(lib_name)
        .to_string()
}

/// 在单个 DEX 字节缓冲内定向扫描调用 `loadLibrary` / `System.load` 的方法字节码。
fn scan_single_dex_loaders(
    data: &[u8],
    dex_name: &str,
    out: &mut HashMap<String, Vec<RawDexLoadSite>>,
    seen: &mut HashSet<(String, String, String)>,
) {
    if data.len() < 0x70 || &data[0..4] != DEX_MAGIC_PREFIX || data[7] != 0 {
        return;
    }
    if read_u32_le(data, 0x28) != Some(DEX_ENDIAN_CONSTANT) {
        return;
    }

    let str_ids_size = read_u32_le(data, 0x38).unwrap_or(0) as usize;
    let str_ids_off = read_u32_le(data, 0x3C).unwrap_or(0) as usize;
    let type_ids_size = read_u32_le(data, 0x40).unwrap_or(0) as usize;
    let type_ids_off = read_u32_le(data, 0x44).unwrap_or(0) as usize;
    let method_ids_size = read_u32_le(data, 0x58).unwrap_or(0) as usize;
    let method_ids_off = read_u32_le(data, 0x5C).unwrap_or(0) as usize;
    let class_defs_size = read_u32_le(data, 0x60).unwrap_or(0) as usize;
    let class_defs_off = read_u32_le(data, 0x64).unwrap_or(0) as usize;

    if str_ids_size == 0
        || type_ids_size == 0
        || method_ids_size == 0
        || class_defs_size == 0
        || str_ids_off.saturating_add(str_ids_size.saturating_mul(4)) > data.len()
        || type_ids_off.saturating_add(type_ids_size.saturating_mul(4)) > data.len()
        || method_ids_off.saturating_add(method_ids_size.saturating_mul(8)) > data.len()
        || class_defs_off.saturating_add(class_defs_size.saturating_mul(32)) > data.len()
    {
        return;
    }

    // 阶段 1：仅筛出目标加载 API 的 method_idx；无命中则直接跳过整个 DEX
    let mut target_methods: HashMap<u32, String> = HashMap::new();
    for mid in 0..method_ids_size {
        let base = method_ids_off + mid * 8;
        let class_idx = read_u16_le(data, base).unwrap_or(u16::MAX) as usize;
        let name_idx = read_u32_le(data, base + 4).unwrap_or(u32::MAX);
        let Some(m_name) = read_dex_str_by_idx(data, str_ids_off, str_ids_size, name_idx) else {
            continue;
        };
        if !matches!(m_name.as_str(), "loadLibrary" | "load" | "loadLibrary0") {
            continue;
        }
        if class_idx >= type_ids_size {
            continue;
        }
        let desc_idx = read_u32_le(data, type_ids_off + class_idx * 4).unwrap_or(u32::MAX);
        let Some(class_desc) = read_dex_str_by_idx(data, str_ids_off, str_ids_size, desc_idx)
        else {
            continue;
        };
        let is_system_or_runtime = matches!(
            class_desc.as_str(),
            "Ljava/lang/System;" | "Ljava/lang/Runtime;"
        );
        if m_name == "loadLibrary" || is_system_or_runtime {
            let full_cls = desc_to_class_name(&class_desc);
            let simple_cls = full_cls.rsplit('.').next().unwrap_or(&full_cls);
            target_methods.insert(mid as u32, format!("{simple_cls}.{m_name}"));
        }
    }
    if target_methods.is_empty() {
        return;
    }

    // 阶段 2：遍历方法字节码，追踪 const-string / move-object -> invoke-* 参数寄存器
    for ci in 0..class_defs_size {
        let cbase = class_defs_off + ci * 32;
        let class_idx = read_u32_le(data, cbase).unwrap_or(u32::MAX) as usize;
        let class_data_off = read_u32_le(data, cbase + 24).unwrap_or(0) as usize;
        if class_data_off == 0 || class_data_off >= data.len() || class_idx >= type_ids_size {
            continue;
        }
        let desc_idx = read_u32_le(data, type_ids_off + class_idx * 4).unwrap_or(u32::MAX);
        let Some(cls_desc) = read_dex_str_by_idx(data, str_ids_off, str_ids_size, desc_idx) else {
            continue;
        };
        let class_name = desc_to_class_name(&cls_desc);

        let mut pos = class_data_off;
        let (
            Some(static_fields),
            Some(instance_fields),
            Some(direct_methods),
            Some(virtual_methods),
        ) = (
            read_uleb128(data, &mut pos),
            read_uleb128(data, &mut pos),
            read_uleb128(data, &mut pos),
            read_uleb128(data, &mut pos),
        )
        else {
            continue;
        };
        // 跳过字段定义
        for _ in 0..static_fields
            .saturating_add(instance_fields)
            .min(MAX_CLASS_METHODS)
        {
            if read_uleb128(data, &mut pos).is_none() || read_uleb128(data, &mut pos).is_none() {
                break;
            }
        }

        for method_count in [direct_methods, virtual_methods] {
            let mut method_idx = 0u32;
            for _ in 0..method_count.min(MAX_CLASS_METHODS) {
                let (Some(diff), Some(_access), Some(code_off)) = (
                    read_uleb128(data, &mut pos),
                    read_uleb128(data, &mut pos),
                    read_uleb128(data, &mut pos),
                ) else {
                    break;
                };
                method_idx = method_idx.wrapping_add(diff);
                if code_off == 0 {
                    continue;
                }
                let coff = code_off as usize;
                if coff + 16 > data.len() {
                    continue;
                }
                let insns_size = read_u32_le(data, coff + 12).unwrap_or(0) as usize;
                let insns_start = coff + 16;
                let Some(insns_bytes) = insns_size.checked_mul(2) else {
                    continue;
                };
                if insns_size == 0
                    || insns_size > MAX_INSNS_PER_METHOD
                    || insns_start.saturating_add(insns_bytes) > data.len()
                {
                    continue;
                }

                // 快速预扫：仅在字节码确实引用了目标 method_idx 时才运行指令解释追踪
                let mut reg_str: HashMap<u16, u32> = HashMap::new();
                let mut resolved_m_name: Option<String> = None;
                let mut pc = 0usize;
                while pc < insns_size {
                    let word_off = insns_start + pc * 2;
                    let code_unit = read_u16_le(data, word_off).unwrap_or(0);
                    let op = (code_unit & 0xFF) as u8;

                    if op == 0x00 {
                        let ident = code_unit >> 8;
                        let step = match ident {
                            0x01 => {
                                let sz = read_u16_le(data, word_off + 2).unwrap_or(0) as usize;
                                4 + sz * 2
                            }
                            0x02 => {
                                let sz = read_u16_le(data, word_off + 2).unwrap_or(0) as usize;
                                2 + sz * 4
                            }
                            0x03 => {
                                let ew = read_u16_le(data, word_off + 2).unwrap_or(0) as usize;
                                let sz = read_u32_le(data, word_off + 4).unwrap_or(0) as usize;
                                4 + (sz.saturating_mul(ew)).div_ceil(2)
                            }
                            _ => 1,
                        };
                        pc = pc.saturating_add(step.max(1));
                        continue;
                    }

                    let width = DALVIK_OP_WIDTHS[op as usize].max(1) as usize;
                    if pc + width > insns_size {
                        break;
                    }

                    match op {
                        // const-string vAA, string@BBBB
                        0x1A => {
                            let reg = code_unit >> 8;
                            let sid = read_u16_le(data, word_off + 2).unwrap_or(0) as u32;
                            reg_str.insert(reg, sid);
                        }
                        // const-string/jumbo vAA, string@BBBBBBBB
                        0x1B => {
                            let reg = code_unit >> 8;
                            let sid = read_u32_le(data, word_off + 2).unwrap_or(0);
                            reg_str.insert(reg, sid);
                        }
                        // move-object vA, vB
                        0x07 => {
                            let dst = (code_unit >> 8) & 0x0F;
                            let src = (code_unit >> 12) & 0x0F;
                            if let Some(&sid) = reg_str.get(&src) {
                                reg_str.insert(dst, sid);
                            } else {
                                reg_str.remove(&dst);
                            }
                        }
                        // move-object/from16 vAA, vBBBB
                        0x08 => {
                            let dst = code_unit >> 8;
                            let src = read_u16_le(data, word_off + 2).unwrap_or(0);
                            if let Some(&sid) = reg_str.get(&src) {
                                reg_str.insert(dst, sid);
                            } else {
                                reg_str.remove(&dst);
                            }
                        }
                        // move-object/16 vAAAA, vBBBB
                        0x09 => {
                            let dst = read_u16_le(data, word_off + 2).unwrap_or(0);
                            let src = read_u16_le(data, word_off + 4).unwrap_or(0);
                            if let Some(&sid) = reg_str.get(&src) {
                                reg_str.insert(dst, sid);
                            } else {
                                reg_str.remove(&dst);
                            }
                        }
                        // invoke-* (format 35c)
                        0x6E..=0x72 => {
                            let called_mid = read_u16_le(data, word_off + 2).unwrap_or(0) as u32;
                            if let Some(api) = target_methods.get(&called_mid) {
                                let arg_count = ((code_unit >> 12) & 0x0F) as usize;
                                let arg_word = read_u16_le(data, word_off + 4).unwrap_or(0);
                                let regs = [
                                    arg_word & 0x0F,
                                    (arg_word >> 4) & 0x0F,
                                    (arg_word >> 8) & 0x0F,
                                    (arg_word >> 12) & 0x0F,
                                    (code_unit >> 8) & 0x0F,
                                ];
                                for &r in regs.iter().take(arg_count.min(5)) {
                                    if let Some(&sid) = reg_str.get(&r)
                                        && let Some(raw_lib) = read_dex_str_by_idx(
                                            data,
                                            str_ids_off,
                                            str_ids_size,
                                            sid,
                                        )
                                        && let Some(lib_key) = normalize_lib_key(&raw_lib)
                                    {
                                        let m_name = resolved_m_name
                                            .get_or_insert_with(|| {
                                                let mid_base =
                                                    method_ids_off + (method_idx as usize) * 8;
                                                let mn_idx = read_u32_le(data, mid_base + 4)
                                                    .unwrap_or(u32::MAX);
                                                read_dex_str_by_idx(
                                                    data,
                                                    str_ids_off,
                                                    str_ids_size,
                                                    mn_idx,
                                                )
                                                .unwrap_or_else(|| format!("m_{method_idx}"))
                                            })
                                            .clone();
                                        let dedup =
                                            (lib_key.clone(), class_name.clone(), m_name.clone());
                                        if seen.insert(dedup) {
                                            let slot = out.entry(lib_key).or_default();
                                            if slot.len() < MAX_CALLERS_PER_LIB {
                                                slot.push(RawDexLoadSite {
                                                    class_name: class_name.clone(),
                                                    method_name: m_name,
                                                    load_api: api.clone(),
                                                    dex_name: dex_name.to_string(),
                                                });
                                            }
                                        }
                                        break;
                                    }
                                }
                            }
                        }
                        // invoke-*/range (format 3rc)
                        0x74..=0x78 => {
                            let called_mid = read_u16_le(data, word_off + 2).unwrap_or(0) as u32;
                            if let Some(api) = target_methods.get(&called_mid) {
                                let arg_count = code_unit >> 8;
                                let start_reg = read_u16_le(data, word_off + 4).unwrap_or(0);
                                for r in start_reg..start_reg.saturating_add(arg_count.min(8)) {
                                    if let Some(&sid) = reg_str.get(&r)
                                        && let Some(raw_lib) = read_dex_str_by_idx(
                                            data,
                                            str_ids_off,
                                            str_ids_size,
                                            sid,
                                        )
                                        && let Some(lib_key) = normalize_lib_key(&raw_lib)
                                    {
                                        let m_name = resolved_m_name
                                            .get_or_insert_with(|| {
                                                let mid_base =
                                                    method_ids_off + (method_idx as usize) * 8;
                                                let mn_idx = read_u32_le(data, mid_base + 4)
                                                    .unwrap_or(u32::MAX);
                                                read_dex_str_by_idx(
                                                    data,
                                                    str_ids_off,
                                                    str_ids_size,
                                                    mn_idx,
                                                )
                                                .unwrap_or_else(|| format!("m_{method_idx}"))
                                            })
                                            .clone();
                                        let dedup =
                                            (lib_key.clone(), class_name.clone(), m_name.clone());
                                        if seen.insert(dedup) {
                                            let slot = out.entry(lib_key).or_default();
                                            if slot.len() < MAX_CALLERS_PER_LIB {
                                                slot.push(RawDexLoadSite {
                                                    class_name: class_name.clone(),
                                                    method_name: m_name,
                                                    load_api: api.clone(),
                                                    dex_name: dex_name.to_string(),
                                                });
                                            }
                                        }
                                        break;
                                    }
                                }
                            }
                        }
                        // 遇到跳转/返回/异常终结时清空寄存器追踪，避免跨分支误报
                        0x0E..=0x11 | 0x27 => reg_str.clear(),
                        // 常见写入目的寄存器 vAA/vA 的非字符串指令，清除旧字符串标记防误报
                        0x01..=0x06
                        | 0x0A..=0x0D
                        | 0x12..=0x19
                        | 0x1C
                        | 0x1F..=0x23
                        | 0x44..=0x4A
                        | 0x52..=0x58
                        | 0x60..=0x66 => {
                            let dst =
                                if matches!(op, 0x01 | 0x04 | 0x20 | 0x21 | 0x23 | 0x52..=0x58) {
                                    (code_unit >> 8) & 0x0F
                                } else {
                                    code_unit >> 8
                                };
                            reg_str.remove(&dst);
                        }
                        _ => {}
                    }

                    pc = pc.saturating_add(width);
                }
            }
        }
    }
}

/// 构建整个 APK / AAB / DEX 的 `loadLibrary` 调用点索引（按会话缓存，首次按需触发）。
pub fn build_dex_load_library_index(
    path: &Path,
) -> Result<HashMap<String, Vec<RawDexLoadSite>>, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Failed to stat archive: {e}"))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".to_string());
    }
    let file_len = meta.len();
    if file_len == 0 || file_len > MAX_ARCHIVE_FILE_BYTES {
        return Err("Archive size out of bounds".to_string());
    }
    let mut file = File::open(path).map_err(|e| format!("Failed to open archive: {e}"))?;
    let mut out: HashMap<String, Vec<RawDexLoadSite>> = HashMap::new();
    let mut seen: HashSet<(String, String, String)> = HashSet::new();

    // 独立 .dex 文件直接扫描
    if file_len >= 4 {
        let mut head = [0u8; 4];
        if file.read_exact(&mut head).is_ok() && &head == DEX_MAGIC_PREFIX {
            if file_len <= MAX_SINGLE_DEX_BYTES {
                let _ = file.seek(SeekFrom::Start(0));
                let mut bytes = Vec::with_capacity(file_len as usize);
                if file.read_to_end(&mut bytes).is_ok() {
                    let short = path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("classes.dex");
                    scan_single_dex_loaders(&bytes, short, &mut out, &mut seen);
                }
            }
            return Ok(out);
        }
        let _ = file.seek(SeekFrom::Start(0));
    }

    let (entries, _) = read_all_zip_entries(&mut file, file_len)?;
    let mut total_bytes = 0u64;
    for entry in &entries {
        if entry.is_dir || !is_dex_entry_name(&entry.name) {
            continue;
        }
        let remain = MAX_TOTAL_DEX_BYTES.saturating_sub(total_bytes);
        if remain == 0 || entry.uncompressed_size > MAX_SINGLE_DEX_BYTES.min(remain) {
            continue;
        }
        let Ok(data_off) =
            resolve_zip_data_offset(&mut file, file_len, entry.local_header_offset).ok_or(())
        else {
            continue;
        };
        if data_off.saturating_add(entry.compressed_size) > file_len {
            continue;
        }
        if file.seek(SeekFrom::Start(data_off)).is_err() {
            continue;
        }
        let mut bytes = Vec::with_capacity(entry.uncompressed_size.min(4 * 1024 * 1024) as usize);
        let ok = match entry.method {
            0 => file
                .by_ref()
                .take(entry.compressed_size.min(MAX_SINGLE_DEX_BYTES))
                .read_to_end(&mut bytes)
                .is_ok(),
            8 => {
                let src = file.by_ref().take(entry.compressed_size);
                DeflateDecoder::new(src)
                    .take(MAX_SINGLE_DEX_BYTES.saturating_add(1))
                    .read_to_end(&mut bytes)
                    .is_ok()
            }
            _ => false,
        };
        if ok && (bytes.len() as u64) <= MAX_SINGLE_DEX_BYTES {
            total_bytes = total_bytes.saturating_add(bytes.len() as u64);
            let short = normalize_dex_display_name(&entry.name);
            scan_single_dex_loaders(&bytes, &short, &mut out, &mut seen);
        }
    }
    Ok(out)
}

/// 将包名缩短为 2–3 段可读前缀（用于疑似依赖推断）。
fn package_hint_prefix(class_name: &str) -> Option<String> {
    let pkg = class_name.rsplit_once('.')?.0;
    let segs: Vec<&str> = pkg.split('.').collect();
    if segs.is_empty() {
        return None;
    }
    let take = if segs.len() >= 3
        && matches!(
            segs[0],
            "com" | "org" | "net" | "io" | "cn" | "tv" | "me" | "de"
        ) {
        3
    } else {
        2.min(segs.len())
    };
    Some(segs[..take].join("."))
}

/// 从 `META-INF/*.version` 文件名提取 Maven 坐标 `(group, artifact)`。
fn parse_meta_inf_version_coords(entries: &[ApkArchiveEntry]) -> Vec<(String, String, String)> {
    let mut out = Vec::new();
    for e in entries {
        let lower = e.path.to_ascii_lowercase();
        if !lower.starts_with("meta-inf/") || !lower.ends_with(".version") {
            continue;
        }
        let fname = &e.path["META-INF/".len()..];
        let stem = &fname[..fname.len() - ".version".len()];
        if let Some((group, artifact)) = stem.split_once('_')
            && !group.is_empty()
            && !artifact.is_empty()
        {
            out.push((
                group.to_string(),
                artifact.to_string(),
                format!("{group}:{artifact}"),
            ));
        }
    }
    out
}

/// 组装完整的 Native `.so` 来源与调用归因报告。
#[allow(clippy::too_many_arguments)]
pub fn assemble_native_origin_report(
    entry_path: &str,
    elf_summary: &ElfDynamicSummary,
    abi_needed_map: &HashMap<String, Vec<String>>,
    dex_loaders_map: &HashMap<String, Vec<RawDexLoadSite>>,
    archive_entries: &[ApkArchiveEntry],
    dex_index: &ApkDexIndex,
    mapping: Option<&Mapping>,
) -> ApkNativeOriginReport {
    let (abi, lib_name) = elf16k::parse_abi_and_name(entry_path).unwrap_or_else(|| {
        (
            "unknown".to_string(),
            entry_path
                .rsplit('/')
                .next()
                .unwrap_or(entry_path)
                .to_string(),
        )
    });
    let lib_key = lib_file_to_key(&lib_name);

    // 同 ABI 目录下所有 .so 路径索引
    let mut abi_lib_paths: HashMap<String, String> = HashMap::new();
    for e in archive_entries {
        if let Some((e_abi, e_name)) = elf16k::parse_abi_and_name(&e.path)
            && e_abi == abi
        {
            abi_lib_paths.insert(e_name, e.path.clone());
        }
    }

    // 正向依赖 DT_NEEDED
    let needed_libs: Vec<ApkNativeLibDep> = elf_summary
        .needed
        .iter()
        .map(|name| {
            let in_apk_path = abi_lib_paths.get(name).cloned();
            let is_system = SYSTEM_NDK_LIBS.contains(&name.as_str());
            ApkNativeLibDep {
                lib_name: name.clone(),
                in_apk_path,
                is_system,
            }
        })
        .collect();

    // 反向依赖 required_by
    let mut req_names: BTreeSet<String> = BTreeSet::new();
    for (sibling, deps) in abi_needed_map {
        if sibling != &lib_name && deps.iter().any(|d| d == &lib_name) {
            req_names.insert(sibling.clone());
        }
    }
    let required_by: Vec<ApkNativeLibDep> = req_names
        .into_iter()
        .map(|name| ApkNativeLibDep {
            in_apk_path: abi_lib_paths.get(&name).cloned(),
            is_system: false,
            lib_name: name,
        })
        .collect();

    // DEX loadLibrary 调用点
    let loader_calls: Vec<ApkNativeLoaderCall> = dex_loaders_map
        .get(&lib_key)
        .map(|list| {
            list.iter()
                .map(|c| {
                    let original_class_name = mapping
                        .and_then(|m| m.lookup_original_name_ref(&c.class_name))
                        .map(str::to_string)
                        .filter(|orig| orig != &c.class_name);
                    ApkNativeLoaderCall {
                        class_name: c.class_name.clone(),
                        original_class_name,
                        method_name: c.method_name.clone(),
                        load_api: c.load_api.clone(),
                        dex_name: c.dex_name.clone(),
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    // ELF JNI 导出类
    let jni_classes: Vec<ApkNativeJniClass> = elf_summary
        .jni_exports
        .iter()
        .map(|(cls, methods)| {
            let original_class_name = mapping
                .and_then(|m| m.lookup_original_name_ref(cls))
                .map(str::to_string)
                .filter(|orig| orig != cls);
            ApkNativeJniClass {
                class_name: cls.clone(),
                original_class_name,
                methods: methods.clone(),
                in_dex: dex_index.contains_class(cls),
            }
        })
        .collect();

    // 疑似来源依赖汇总（去重，按可信度排序）
    let mut dependency_hints: Vec<ApkNativeDepHint> = Vec::new();
    let mut hint_seen: HashSet<String> = HashSet::new();
    let lower_lib = lib_name.to_ascii_lowercase();

    for &(prefix, label, coord) in KNOWN_NATIVE_LIBS {
        if lower_lib.starts_with(prefix) && hint_seen.insert(label.to_string()) {
            dependency_hints.push(ApkNativeDepHint {
                name: label.to_string(),
                coordinate: coord.map(str::to_string),
                source: "known_lib".to_string(),
            });
        }
    }

    // 结合 JNI 类名与 loadLibrary 调用类名匹配 META-INF/*.version
    let all_ref_classes: Vec<String> = jni_classes
        .iter()
        .map(|c| {
            c.original_class_name
                .clone()
                .unwrap_or_else(|| c.class_name.clone())
        })
        .chain(loader_calls.iter().map(|c| {
            c.original_class_name
                .clone()
                .unwrap_or_else(|| c.class_name.clone())
        }))
        .collect();
    let meta_coords = parse_meta_inf_version_coords(archive_entries);
    let lib_key_lower = lib_key.to_ascii_lowercase();
    for (group, artifact, coord) in meta_coords {
        let g_low = group.to_ascii_lowercase();
        let a_low = artifact.to_ascii_lowercase().replace('-', "_");
        let matched_class = all_ref_classes
            .iter()
            .any(|cls| cls.to_ascii_lowercase().starts_with(&g_low));
        let matched_lib = lib_key_lower.len() >= 4
            && (a_low.contains(&lib_key_lower) || lib_key_lower.contains(&a_low));
        if (matched_class || matched_lib) && hint_seen.insert(coord.clone()) {
            dependency_hints.push(ApkNativeDepHint {
                name: artifact,
                coordinate: Some(coord),
                source: "meta_inf".to_string(),
            });
            if dependency_hints.len() >= 6 {
                break;
            }
        }
    }

    // 若未命中强特征，补充 JNI 类或调用类包名前缀
    let mut pkg_added = 0usize;
    for cls in &jni_classes {
        let display = cls
            .original_class_name
            .as_deref()
            .unwrap_or(cls.class_name.as_str());
        if let Some(prefix) = package_hint_prefix(display)
            && hint_seen.insert(prefix.clone())
        {
            dependency_hints.push(ApkNativeDepHint {
                name: prefix,
                coordinate: None,
                source: "jni_package".to_string(),
            });
            pkg_added += 1;
            if pkg_added >= 2 {
                break;
            }
        }
    }
    if pkg_added == 0 {
        for call in &loader_calls {
            let display = call
                .original_class_name
                .as_deref()
                .unwrap_or(call.class_name.as_str());
            if let Some(prefix) = package_hint_prefix(display)
                && hint_seen.insert(prefix.clone())
            {
                dependency_hints.push(ApkNativeDepHint {
                    name: prefix,
                    coordinate: None,
                    source: "caller_package".to_string(),
                });
                pkg_added += 1;
                if pkg_added >= 2 {
                    break;
                }
            }
        }
    }

    ApkNativeOriginReport {
        path: entry_path.to_string(),
        lib_name,
        abi,
        soname: elf_summary.soname.clone(),
        has_jni_onload: elf_summary.has_jni_onload,
        dependency_hints,
        loader_calls,
        jni_classes,
        needed_libs,
        required_by,
        elf_symbols_truncated: elf_summary.truncated,
    }
}
