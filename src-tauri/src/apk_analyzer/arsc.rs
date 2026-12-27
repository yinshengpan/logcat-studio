//! 纯 Rust `resources.arsc` 资源表解析与按类型检索器（零外部依赖）。
//!
//! 负责：
//! - 解析 `RES_TABLE_TYPE` 顶层全局字符串池、包块（`RES_TABLE_PACKAGE_TYPE`）与类型/配置分布摘要；
//! - 支持标准 32 位偏移、`FLAG_OFFSET16`、`FLAG_SPARSE` 以及 Android 13+ `FLAG_COMPACT` / 复杂 Bag 条目；
//! - 格式化 `ResTable_config` 限定符（语言/地区/文字、屏幕尺寸、方向、夜间模式、密度、SDK 版本等）；
//! - 按 `package_id`、`type_id`、`config_filter` 与关键字分页检索条目明细。
//!
//! 所有切片读取均通过严格边界检查与步数预算保护，面对畸形/截断文件绝不 panic。

use crate::models::{
    ApkArscEntriesPage, ApkArscEntryItem, ApkArscPackageSummary, ApkArscSummary, ApkArscTypeGroup,
};
use std::collections::{BTreeMap, BTreeSet};

const RES_STRING_POOL_TYPE: u16 = 0x0001;
const RES_TABLE_TYPE: u16 = 0x0002;
const RES_TABLE_PACKAGE_TYPE: u16 = 0x0200;
const RES_TABLE_TYPE_TYPE: u16 = 0x0201;
const RES_TABLE_TYPE_SPEC_TYPE: u16 = 0x0202;

const STRING_POOL_UTF8_FLAG: u32 = 1 << 8;

const TYPE_FLAG_SPARSE: u8 = 0x01;
const TYPE_FLAG_OFFSET16: u8 = 0x02;
const ENTRY_FLAG_COMPLEX: u16 = 0x0001;
const ENTRY_FLAG_COMPACT: u16 = 0x0008;

const TYPE_NULL: u8 = 0x00;
const TYPE_REFERENCE: u8 = 0x01;
const TYPE_ATTRIBUTE: u8 = 0x02;
const TYPE_STRING: u8 = 0x03;
const TYPE_FLOAT: u8 = 0x04;
const TYPE_DIMENSION: u8 = 0x05;
const TYPE_FRACTION: u8 = 0x06;
const TYPE_DYNAMIC_REFERENCE: u8 = 0x07;
const TYPE_DYNAMIC_ATTRIBUTE: u8 = 0x08;
const TYPE_INT_DEC: u8 = 0x10;
const TYPE_INT_HEX: u8 = 0x11;
const TYPE_INT_BOOLEAN: u8 = 0x12;
const TYPE_INT_COLOR_ARGB8: u8 = 0x1C;
const TYPE_INT_COLOR_RGB8: u8 = 0x1D;
const TYPE_INT_COLOR_ARGB4: u8 = 0x1E;
const TYPE_INT_COLOR_RGB4: u8 = 0x1F;

const MAX_ARSC_SCAN_STEPS: usize = 5_000_000;
const MAX_SINGLE_STRING_BYTES: usize = 16 * 1024;
const MAX_DISPLAY_VALUE_CHARS: usize = 512;
const MAX_QUERY_LIMIT: usize = 500;
const MAX_BAG_PREVIEW_ITEMS: u32 = 3;

#[inline]
fn read_u16(data: &[u8], off: usize) -> Option<u16> {
    let bytes: [u8; 2] = data.get(off..off + 2)?.try_into().ok()?;
    Some(u16::from_le_bytes(bytes))
}

#[inline]
fn read_u32(data: &[u8], off: usize) -> Option<u32> {
    let bytes: [u8; 4] = data.get(off..off + 4)?.try_into().ok()?;
    Some(u32::from_le_bytes(bytes))
}

/// 零拷贝 `ResStringPool` 视图，支持 UTF-8 与 UTF-16LE 懒解码。
#[derive(Clone, Copy)]
struct StringPool<'a> {
    data: &'a [u8],
    offsets_start: usize,
    strings_start: usize,
    string_count: usize,
    is_utf8: bool,
}

impl<'a> StringPool<'a> {
    fn parse(chunk: &'a [u8]) -> Option<Self> {
        let header_size = read_u16(chunk, 2)? as usize;
        if header_size < 28 || header_size > chunk.len() {
            return None;
        }
        let string_count = read_u32(chunk, 8)? as usize;
        let flags = read_u32(chunk, 16)?;
        let strings_start = read_u32(chunk, 20)? as usize;
        if strings_start > chunk.len() {
            return None;
        }
        let offsets_end = header_size.checked_add(string_count.checked_mul(4)?)?;
        if offsets_end > chunk.len() {
            return None;
        }
        Some(Self {
            data: chunk,
            offsets_start: header_size,
            strings_start,
            string_count,
            is_utf8: (flags & STRING_POOL_UTF8_FLAG) != 0,
        })
    }

    fn get(&self, idx: u32) -> Option<String> {
        if idx == u32::MAX {
            return None;
        }
        let i = idx as usize;
        if i >= self.string_count {
            return None;
        }
        let rel_off = read_u32(self.data, self.offsets_start + i * 4)? as usize;
        let mut pos = self.strings_start.checked_add(rel_off)?;
        if pos >= self.data.len() {
            return None;
        }
        if self.is_utf8 {
            let b0 = *self.data.get(pos)?;
            pos += 1;
            if (b0 & 0x80) != 0 {
                pos = pos.checked_add(1)?;
            }
            let l0 = *self.data.get(pos)? as usize;
            pos += 1;
            let byte_len = if (l0 & 0x80) != 0 {
                let l1 = *self.data.get(pos)? as usize;
                pos += 1;
                ((l0 & 0x7F) << 8) | l1
            } else {
                l0
            };
            let bounded = byte_len.min(MAX_SINGLE_STRING_BYTES);
            let end = pos.checked_add(bounded)?;
            let slice = self.data.get(pos..end)?;
            Some(String::from_utf8_lossy(slice).into_owned())
        } else {
            let u0 = read_u16(self.data, pos)? as usize;
            pos += 2;
            let unit_len = if (u0 & 0x8000) != 0 {
                let u1 = read_u16(self.data, pos)? as usize;
                pos += 2;
                ((u0 & 0x7FFF) << 16) | u1
            } else {
                u0
            };
            let bounded = unit_len.min(MAX_SINGLE_STRING_BYTES / 2);
            let end = pos.checked_add(bounded.checked_mul(2)?)?;
            let slice = self.data.get(pos..end)?;
            let units: Vec<u16> = slice
                .as_chunks::<2>()
                .0
                .iter()
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            Some(String::from_utf16_lossy(&units))
        }
    }
}

/// 判断字节缓冲头部是否为二进制 `resources.arsc`（`RES_TABLE_TYPE = 0x0002`）。
pub fn is_binary_arsc(data: &[u8]) -> bool {
    data.len() >= 12 && read_u16(data, 0) == Some(RES_TABLE_TYPE)
}

/// 将单条字符串截断到展示字符上限，避免超长资源文本撑爆前端 DOM。
fn truncate_display(s: String) -> String {
    if s.chars().count() <= MAX_DISPLAY_VALUE_CHARS {
        return s;
    }
    let mut out: String = s.chars().take(MAX_DISPLAY_VALUE_CHARS).collect();
    out.push('…');
    out
}

/// 解析 `ResTable_package` 内固定 128 个 UTF-16LE 码元（256 字节）的包名字段。
fn read_package_name(pkg_chunk: &[u8]) -> String {
    let Some(raw) = pkg_chunk.get(12..268) else {
        return String::new();
    };
    let units: Vec<u16> = raw
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .take_while(|&u| u != 0)
        .collect();
    String::from_utf16_lossy(&units)
}

/// 解码 AOSP 2 字节压缩语言/地区编码（兼容 2 位 ASCII 与 5-bit 打包 3 字符 BCP-47）。
fn unpack_locale_code(bytes: [u8; 2], is_region: bool) -> Option<String> {
    if bytes == [0, 0] {
        return None;
    }
    if (bytes[0] & 0x80) != 0 {
        let base = if is_region { b'0' } else { b'a' };
        let b0 = bytes[0] & 0x7F;
        let b1 = bytes[1];
        let c0 = base.saturating_add(b1 & 0x1F);
        let c1 = base.saturating_add(((b1 >> 5) & 0x07) | ((b0 & 0x03) << 3));
        let c2 = base.saturating_add((b0 >> 2) & 0x1F);
        let out: String = [c0, c1, c2]
            .into_iter()
            .filter(|c| c.is_ascii_alphanumeric())
            .map(|c| c as char)
            .collect();
        return (!out.is_empty()).then_some(out);
    }
    if bytes[0].is_ascii_alphanumeric() && bytes[1].is_ascii_alphanumeric() {
        Some(format!("{}{}", bytes[0] as char, bytes[1] as char))
    } else {
        None
    }
}

/// 将 `ResTable_config` 字节切片格式化为标准 Android 限定符字符串（空限定符返回 `"default"`）。
pub(crate) fn format_res_table_config(cfg: &[u8]) -> String {
    let mut parts: Vec<String> = Vec::new();

    if cfg.len() >= 8 {
        let mcc = read_u16(cfg, 4).unwrap_or(0);
        let mnc = read_u16(cfg, 6).unwrap_or(0);
        if mcc != 0 {
            parts.push(format!("mcc{mcc}"));
        }
        if mnc != 0 {
            parts.push(format!("mnc{mnc}"));
        }
    }

    if cfg.len() >= 12 {
        let lang = unpack_locale_code([cfg[8], cfg[9]], false);
        let region = unpack_locale_code([cfg[10], cfg[11]], true);
        let script = if cfg.len() >= 40 && cfg[36..40].iter().any(|&b| b != 0) {
            let s: String = cfg[36..40]
                .iter()
                .copied()
                .take_while(|&b| b != 0)
                .filter(|b| b.is_ascii_alphanumeric())
                .map(|b| b as char)
                .collect();
            (!s.is_empty()).then_some(s)
        } else {
            None
        };
        let variant = if cfg.len() >= 48 && cfg[40..48].iter().any(|&b| b != 0) {
            let s: String = cfg[40..48]
                .iter()
                .copied()
                .take_while(|&b| b != 0)
                .filter(|b| b.is_ascii_alphanumeric())
                .map(|b| b as char)
                .collect();
            (!s.is_empty()).then_some(s)
        } else {
            None
        };
        if let Some(l) = lang {
            let mut loc = l;
            if let Some(sc) = script {
                loc.push('-');
                loc.push_str(&sc);
            }
            if let Some(r) = region {
                if r.len() == 2 {
                    loc.push_str("-r");
                } else {
                    loc.push('-');
                }
                loc.push_str(&r);
            }
            if let Some(v) = variant {
                loc.push('-');
                loc.push_str(&v);
            }
            parts.push(loc);
        } else if let Some(r) = region {
            parts.push(format!("r{r}"));
        }
    }

    if cfg.len() >= 29 {
        let sl = cfg[28];
        if (sl & 0xC0) == 0x80 {
            parts.push("ldrtl".to_string());
        } else if (sl & 0xC0) == 0x40 {
            parts.push("ldltr".to_string());
        }
        match sl & 0x0F {
            1 => parts.push("small".to_string()),
            2 => parts.push("normal".to_string()),
            3 => parts.push("large".to_string()),
            4 => parts.push("xlarge".to_string()),
            _ => {}
        }
        if (sl & 0x30) == 0x20 {
            parts.push("long".to_string());
        } else if (sl & 0x30) == 0x10 {
            parts.push("notlong".to_string());
        }
    }

    if cfg.len() >= 36 {
        let sw = read_u16(cfg, 30).unwrap_or(0);
        let w = read_u16(cfg, 32).unwrap_or(0);
        let h = read_u16(cfg, 34).unwrap_or(0);
        if sw != 0 {
            parts.push(format!("sw{sw}dp"));
        }
        if w != 0 {
            parts.push(format!("w{w}dp"));
        }
        if h != 0 {
            parts.push(format!("h{h}dp"));
        }
    }

    if cfg.len() >= 13 {
        match cfg[12] {
            1 => parts.push("port".to_string()),
            2 => parts.push("land".to_string()),
            _ => {}
        }
    }

    if cfg.len() >= 30 {
        let ui = cfg[29];
        match ui & 0x0F {
            2 => parts.push("desk".to_string()),
            3 => parts.push("car".to_string()),
            4 => parts.push("television".to_string()),
            5 => parts.push("appliance".to_string()),
            6 => parts.push("watch".to_string()),
            7 => parts.push("vrheadset".to_string()),
            _ => {}
        }
        match ui & 0x30 {
            0x20 => parts.push("night".to_string()),
            0x10 => parts.push("notnight".to_string()),
            _ => {}
        }
    }

    if cfg.len() >= 16 {
        let density = read_u16(cfg, 14).unwrap_or(0);
        match density {
            0 => {}
            120 => parts.push("ldpi".to_string()),
            160 => parts.push("mdpi".to_string()),
            213 => parts.push("tvdpi".to_string()),
            240 => parts.push("hdpi".to_string()),
            320 => parts.push("xhdpi".to_string()),
            480 => parts.push("xxhdpi".to_string()),
            640 => parts.push("xxxhdpi".to_string()),
            65534 => parts.push("anydpi".to_string()),
            65535 => parts.push("nodpi".to_string()),
            n => parts.push(format!("{n}dpi")),
        }
    }

    if cfg.len() >= 26 {
        let sdk = read_u16(cfg, 24).unwrap_or(0);
        if sdk != 0 {
            parts.push(format!("v{sdk}"));
        }
    }

    if cfg.len() >= 49 {
        match cfg[48] & 0x03 {
            2 => parts.push("round".to_string()),
            1 => parts.push("notround".to_string()),
            _ => {}
        }
    }

    if cfg.len() >= 50 {
        let cm = cfg[49];
        match cm & 0x03 {
            2 => parts.push("widecg".to_string()),
            1 => parts.push("nowidecg".to_string()),
            _ => {}
        }
        match cm & 0x0C {
            8 => parts.push("hdr".to_string()),
            4 => parts.push("lowdr".to_string()),
            _ => {}
        }
    }

    if parts.is_empty() {
        "default".to_string()
    } else {
        parts.join("-")
    }
}

/// 将二进制 `Res_value` 复杂浮点编码（dimension / fraction）转换为可读浮点数。
fn decode_complex_float(raw: u32) -> f64 {
    let mantissa = (raw as i32 >> 8) as f64;
    let radix = (raw >> 4) & 0x03;
    match radix {
        0 => mantissa,
        1 => mantissa / (1u64 << 7) as f64,
        2 => mantissa / (1u64 << 15) as f64,
        _ => mantissa / (1u64 << 23) as f64,
    }
}

/// 格式化单个 `Res_value`，返回 `(value_type, display_value)`。
fn format_res_value(
    global_pool: Option<&StringPool<'_>>,
    data_type: u8,
    data: u32,
) -> (&'static str, String) {
    match data_type {
        TYPE_NULL => (
            "null",
            if data == 1 {
                "@empty".to_string()
            } else {
                "@null".to_string()
            },
        ),
        TYPE_REFERENCE | TYPE_DYNAMIC_REFERENCE => ("ref", format!("@0x{data:08x}")),
        TYPE_ATTRIBUTE | TYPE_DYNAMIC_ATTRIBUTE => ("attr", format!("?0x{data:08x}")),
        TYPE_STRING => (
            "string",
            global_pool
                .and_then(|sp| sp.get(data))
                .map(truncate_display)
                .unwrap_or_else(|| format!("<str#{data}>")),
        ),
        TYPE_FLOAT => ("float", format!("{}", f32::from_bits(data))),
        TYPE_DIMENSION => {
            let unit = match data & 0x0F {
                0 => "px",
                1 => "dp",
                2 => "sp",
                3 => "pt",
                4 => "in",
                5 => "mm",
                _ => "",
            };
            ("dimen", format!("{:.2}{unit}", decode_complex_float(data)))
        }
        TYPE_FRACTION => {
            let unit = if (data & 0x0F) == 1 { "%p" } else { "%" };
            (
                "fraction",
                format!("{:.2}{unit}", decode_complex_float(data) * 100.0),
            )
        }
        TYPE_INT_DEC => ("int", (data as i32).to_string()),
        TYPE_INT_HEX => ("hex", format!("0x{data:x}")),
        TYPE_INT_BOOLEAN => ("bool", if data != 0 { "true" } else { "false" }.to_string()),
        TYPE_INT_COLOR_ARGB8 => ("color", format!("#{data:08x}")),
        TYPE_INT_COLOR_RGB8 => ("color", format!("#{:06x}", data & 0x00FF_FFFF)),
        // Android Res_value 的四种 COLOR 类型均存储完整 32 位 0xAARRGGBB
        TYPE_INT_COLOR_ARGB4 => (
            "color",
            format!(
                "#{:x}{:x}{:x}{:x}",
                (data >> 28) & 0xF,
                (data >> 20) & 0xF,
                (data >> 12) & 0xF,
                (data >> 4) & 0xF
            ),
        ),
        TYPE_INT_COLOR_RGB4 => (
            "color",
            format!(
                "#{:x}{:x}{:x}",
                (data >> 20) & 0xF,
                (data >> 12) & 0xF,
                (data >> 4) & 0xF
            ),
        ),
        other => ("raw", format!("(0x{other:02x}) 0x{data:08x}")),
    }
}

/// `resources.arsc` 顶层扫描视图（零拷贝切片引用）。
struct ArscRoot<'a> {
    global_pool: Option<StringPool<'a>>,
    global_pool_bytes: u64,
    packages: Vec<&'a [u8]>,
}

/// 顶层扫描 `RES_TABLE_TYPE`，提取全局字符串池及其大小与所有包块切片。
fn scan_arsc_root(data: &[u8]) -> Option<ArscRoot<'_>> {
    if !is_binary_arsc(data) {
        return None;
    }
    let root_header = read_u16(data, 2)? as usize;
    let total_size = (read_u32(data, 4)? as usize).min(data.len());
    if root_header < 12 || root_header > total_size {
        return None;
    }

    let mut global_pool: Option<StringPool<'_>> = None;
    let mut global_pool_bytes = 0u64;
    let mut packages: Vec<&[u8]> = Vec::new();
    let mut off = root_header;

    while off + 8 <= total_size {
        let ct = read_u16(data, off)?;
        let hs = read_u16(data, off + 2)? as usize;
        let cs = read_u32(data, off + 4)? as usize;
        if hs < 8 || cs < hs {
            break;
        }
        let end = off.checked_add(cs)?;
        if end > total_size {
            break;
        }
        let chunk = &data[off..end];
        match ct {
            RES_STRING_POOL_TYPE => {
                if global_pool.is_none() {
                    global_pool = StringPool::parse(chunk);
                    global_pool_bytes = chunk.len() as u64;
                }
            }
            RES_TABLE_PACKAGE_TYPE if hs >= 284 => {
                packages.push(chunk);
            }
            _ => {}
        }
        off = end;
    }

    Some(ArscRoot {
        global_pool,
        global_pool_bytes,
        packages,
    })
}

/// 根据包内相对偏移解析 `ResStringPool`（用于 `typeStrings` 与 `keyStrings`）。
fn parse_pool_at<'a>(pkg_chunk: &'a [u8], rel_off: u32) -> Option<StringPool<'a>> {
    if rel_off == 0 {
        return None;
    }
    let start = rel_off as usize;
    let tail = pkg_chunk.get(start..)?;
    if read_u16(tail, 0)? != RES_STRING_POOL_TYPE {
        return None;
    }
    let chunk_size = read_u32(tail, 4)? as usize;
    if chunk_size < 28 || chunk_size > tail.len() {
        return None;
    }
    StringPool::parse(&tail[..chunk_size])
}

/// 遍历单个 `ResTable_type` 块中的所有非空条目偏移 `(entry_idx, rel_off)`。
fn collect_valid_type_entries(
    type_chunk: &[u8],
    header_size: usize,
    steps_budget: &mut usize,
) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    if type_chunk.len() < 20 {
        return out;
    }
    let Some(flags) = type_chunk.get(9).copied() else {
        return out;
    };
    let Some(entry_count) = read_u32(type_chunk, 12).map(|v| v as usize) else {
        return out;
    };
    let Some(entries_start) = read_u32(type_chunk, 16).map(|v| v as usize) else {
        return out;
    };
    if entry_count == 0 || entries_start > type_chunk.len() {
        return out;
    }

    if (flags & TYPE_FLAG_SPARSE) != 0 {
        for i in 0..entry_count {
            if *steps_budget == 0 {
                break;
            }
            *steps_budget -= 1;
            let Some(pos) = header_size.checked_add(i.saturating_mul(4)) else {
                break;
            };
            if pos + 4 > type_chunk.len() {
                break;
            }
            if let (Some(idx), Some(off_div4)) =
                (read_u16(type_chunk, pos), read_u16(type_chunk, pos + 2))
            {
                let rel = (off_div4 as usize).saturating_mul(4);
                if entries_start.saturating_add(rel) < type_chunk.len() {
                    out.push((idx as usize, rel));
                }
            }
        }
    } else if (flags & TYPE_FLAG_OFFSET16) != 0 {
        for i in 0..entry_count {
            if *steps_budget == 0 {
                break;
            }
            *steps_budget -= 1;
            let Some(pos) = header_size.checked_add(i.saturating_mul(2)) else {
                break;
            };
            if pos + 2 > type_chunk.len() {
                break;
            }
            let Some(off16) = read_u16(type_chunk, pos) else {
                break;
            };
            if off16 == u16::MAX {
                continue;
            }
            let rel = (off16 as usize).saturating_mul(4);
            if entries_start.saturating_add(rel) < type_chunk.len() {
                out.push((i, rel));
            }
        }
    } else {
        for i in 0..entry_count {
            if *steps_budget == 0 {
                break;
            }
            *steps_budget -= 1;
            let Some(pos) = header_size.checked_add(i.saturating_mul(4)) else {
                break;
            };
            if pos + 4 > type_chunk.len() {
                break;
            }
            let Some(off32) = read_u32(type_chunk, pos) else {
                break;
            };
            if off32 == u32::MAX {
                continue;
            }
            let rel = off32 as usize;
            if entries_start.saturating_add(rel) < type_chunk.len() {
                out.push((i, rel));
            }
        }
    }

    out
}

/// 解析 `resources.arsc` 整体结构摘要（全局字符串池、各包资源类型与配置限定符分布）。
pub fn parse_arsc_summary(data: &[u8]) -> Option<ApkArscSummary> {
    let ArscRoot {
        global_pool,
        global_pool_bytes,
        packages: pkg_chunks,
    } = scan_arsc_root(data)?;
    if pkg_chunks.is_empty() {
        return None;
    }

    let mut steps_budget = MAX_ARSC_SCAN_STEPS;
    let mut packages = Vec::with_capacity(pkg_chunks.len());
    let mut total_entries = 0usize;
    let mut total_configs = 0usize;

    for pkg_chunk in pkg_chunks {
        let Some(pkg_header) = read_u16(pkg_chunk, 2).map(|v| v as usize) else {
            continue;
        };
        if pkg_header < 284 || pkg_header > pkg_chunk.len() {
            continue;
        }
        let Some(package_id) = read_u32(pkg_chunk, 8) else {
            continue;
        };
        let package_name = read_package_name(pkg_chunk);
        let type_strings = read_u32(pkg_chunk, 268).and_then(|o| parse_pool_at(pkg_chunk, o));
        let type_id_offset = if pkg_header >= 288 {
            read_u32(pkg_chunk, 284).unwrap_or(0)
        } else {
            0
        };

        // type_id -> (spec_entry_count, defined_values, unique_configs)
        let mut type_map: BTreeMap<u8, (usize, usize, BTreeSet<String>)> = BTreeMap::new();
        let mut pkg_configs = 0usize;

        let mut off = pkg_header;
        while off + 8 <= pkg_chunk.len() {
            if steps_budget == 0 {
                break;
            }
            steps_budget -= 1;
            let Some(ct) = read_u16(pkg_chunk, off) else {
                break;
            };
            let Some(hs) = read_u16(pkg_chunk, off + 2).map(|v| v as usize) else {
                break;
            };
            let Some(cs) = read_u32(pkg_chunk, off + 4).map(|v| v as usize) else {
                break;
            };
            if hs < 8 || cs < hs {
                break;
            }
            let Some(end) = off.checked_add(cs) else {
                break;
            };
            if end > pkg_chunk.len() {
                break;
            }
            let chunk = &pkg_chunk[off..end];
            match ct {
                RES_TABLE_TYPE_SPEC_TYPE if chunk.len() >= 16 => {
                    if let (Some(type_id), Some(ec)) = (chunk.get(8).copied(), read_u32(chunk, 12))
                    {
                        let slot = type_map
                            .entry(type_id)
                            .or_insert_with(|| (0, 0, BTreeSet::new()));
                        slot.0 = slot.0.max(ec as usize);
                    }
                }
                RES_TABLE_TYPE_TYPE if hs >= 24 && chunk.len() >= hs => {
                    if let Some(type_id) = chunk.get(8).copied() {
                        let cfg_label = format_res_table_config(chunk.get(20..hs).unwrap_or(&[]));
                        let valid_count =
                            collect_valid_type_entries(chunk, hs, &mut steps_budget).len();
                        let slot = type_map
                            .entry(type_id)
                            .or_insert_with(|| (0, 0, BTreeSet::new()));
                        if let Some(ec) = read_u32(chunk, 12) {
                            slot.0 = slot.0.max(ec as usize);
                        }
                        slot.1 = slot.1.saturating_add(valid_count);
                        slot.2.insert(cfg_label);
                        pkg_configs = pkg_configs.saturating_add(1);
                    }
                }
                _ => {}
            }
            off = end;
        }

        let mut types = Vec::with_capacity(type_map.len());
        let mut pkg_total_entries = 0usize;
        for (type_id, (entry_count, defined_values, cfg_set)) in type_map {
            let type_name = (type_id as u32)
                .checked_sub(1u32.saturating_add(type_id_offset))
                .and_then(|idx| type_strings.as_ref()?.get(idx))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("type_{type_id}"));
            let mut configs: Vec<String> = cfg_set.into_iter().collect();
            configs.sort_by(|a, b| match (a == "default", b == "default") {
                (true, false) => std::cmp::Ordering::Less,
                (false, true) => std::cmp::Ordering::Greater,
                _ => a.cmp(b),
            });
            pkg_total_entries = pkg_total_entries.saturating_add(entry_count);
            types.push(ApkArscTypeGroup {
                type_id,
                type_name,
                entry_count,
                defined_values,
                configs,
            });
        }

        // 将常用类型（string / drawable / mipmap / layout / color / dimen / style）排在前面，其余按定义值降序
        types.sort_by(|a, b| {
            let rank = |name: &str| match name {
                "string" => 0u8,
                "drawable" => 1,
                "mipmap" => 2,
                "layout" => 3,
                "color" => 4,
                "dimen" => 5,
                "style" => 6,
                "array" => 7,
                "plurals" => 8,
                "xml" => 9,
                "raw" => 10,
                _ => 20,
            };
            rank(&a.type_name)
                .cmp(&rank(&b.type_name))
                .then_with(|| b.defined_values.cmp(&a.defined_values))
                .then_with(|| a.type_name.cmp(&b.type_name))
        });

        total_entries = total_entries.saturating_add(pkg_total_entries);
        total_configs = total_configs.saturating_add(pkg_configs);
        packages.push(ApkArscPackageSummary {
            package_id,
            package_name,
            total_entries: pkg_total_entries,
            total_configs: pkg_configs,
            types,
        });
    }

    Some(ApkArscSummary {
        global_string_count: global_pool.as_ref().map(|p| p.string_count).unwrap_or(0),
        global_string_pool_bytes: global_pool_bytes,
        total_entries,
        total_configs,
        packages,
    })
}

/// 按包 ID、资源类型 ID、配置限定符与搜索关键词分页查询 `resources.arsc` 条目明细。
#[allow(clippy::too_many_arguments)]
pub fn inspect_arsc_type_entries(
    data: &[u8],
    package_id: u32,
    type_id: u8,
    config_filter: Option<&str>,
    query: Option<&str>,
    offset: usize,
    limit: usize,
) -> Result<ApkArscEntriesPage, String> {
    let clamped_limit = limit.clamp(1, MAX_QUERY_LIMIT);
    let ArscRoot {
        global_pool,
        packages: pkg_chunks,
        ..
    } = scan_arsc_root(data).ok_or_else(|| "Invalid resources.arsc table".to_string())?;
    let pkg_chunk = pkg_chunks
        .into_iter()
        .find(|p| read_u32(p, 8) == Some(package_id))
        .ok_or_else(|| format!("ARSC package 0x{package_id:02x} not found"))?;
    let pkg_header =
        read_u16(pkg_chunk, 2).ok_or_else(|| "Corrupt ARSC package header".to_string())? as usize;
    if pkg_header < 284 || pkg_header > pkg_chunk.len() {
        return Err("Corrupt ARSC package header bounds".to_string());
    }
    let key_strings = read_u32(pkg_chunk, 276).and_then(|o| parse_pool_at(pkg_chunk, o));

    let cfg_target = config_filter.map(str::trim).filter(|s| !s.is_empty());
    let query_lower = query
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());

    let mut steps_budget = MAX_ARSC_SCAN_STEPS;
    let mut total_matched = 0usize;
    let mut items: Vec<ApkArscEntryItem> = Vec::new();
    let mut has_more = false;

    let mut off = pkg_header;
    while off + 8 <= pkg_chunk.len() {
        if steps_budget == 0 {
            break;
        }
        steps_budget -= 1;
        let Some(ct) = read_u16(pkg_chunk, off) else {
            break;
        };
        let Some(hs) = read_u16(pkg_chunk, off + 2).map(|v| v as usize) else {
            break;
        };
        let Some(cs) = read_u32(pkg_chunk, off + 4).map(|v| v as usize) else {
            break;
        };
        if hs < 8 || cs < hs {
            break;
        }
        let Some(end) = off.checked_add(cs) else {
            break;
        };
        if end > pkg_chunk.len() {
            break;
        }

        if ct == RES_TABLE_TYPE_TYPE && hs >= 24 && pkg_chunk.get(off + 8) == Some(&type_id) {
            let type_chunk = &pkg_chunk[off..end];
            let cfg_label = format_res_table_config(type_chunk.get(20..hs).unwrap_or(&[]));
            if cfg_target.is_some_and(|want| want != cfg_label) {
                off = end;
                continue;
            }
            let Some(entries_start) = read_u32(type_chunk, 16).map(|v| v as usize) else {
                off = end;
                continue;
            };
            let valid_entries = collect_valid_type_entries(type_chunk, hs, &mut steps_budget);

            for (entry_idx, rel_off) in valid_entries {
                if steps_budget == 0 {
                    break;
                }
                steps_budget -= 1;
                let Some(entry_pos) = entries_start.checked_add(rel_off) else {
                    continue;
                };
                if entry_pos + 8 > type_chunk.len() {
                    continue;
                }
                let Some(entry_size) = read_u16(type_chunk, entry_pos).map(|v| v as usize) else {
                    continue;
                };
                let Some(entry_flags) = read_u16(type_chunk, entry_pos + 2) else {
                    continue;
                };

                let (key_idx, value_type, value) = if (entry_flags & ENTRY_FLAG_COMPACT) != 0 {
                    // Android 13+ 紧凑条目：key_idx(u16), flags(u16, 高字节为 data_type), data(u32)
                    let k = read_u16(type_chunk, entry_pos).unwrap_or(0) as u32;
                    let data_type = (entry_flags >> 8) as u8;
                    let data = read_u32(type_chunk, entry_pos + 4).unwrap_or(0);
                    let (vt, vv) = format_res_value(global_pool.as_ref(), data_type, data);
                    (k, vt, vv)
                } else if (entry_flags & ENTRY_FLAG_COMPLEX) != 0 {
                    if entry_pos + 16 > type_chunk.len() {
                        continue;
                    }
                    let k = read_u32(type_chunk, entry_pos + 4).unwrap_or(u32::MAX);
                    let parent = read_u32(type_chunk, entry_pos + 8).unwrap_or(0);
                    let bag_count = read_u32(type_chunk, entry_pos + 12).unwrap_or(0);
                    let mut preview_parts: Vec<String> = Vec::new();
                    let map_base = entry_pos.saturating_add(entry_size);
                    let sample_count = bag_count.min(MAX_BAG_PREVIEW_ITEMS);
                    for bi in 0..sample_count {
                        let Some(item_pos) = map_base.checked_add((bi as usize).saturating_mul(12))
                        else {
                            break;
                        };
                        if item_pos + 12 > type_chunk.len() {
                            break;
                        }
                        let name_id = read_u32(type_chunk, item_pos).unwrap_or(0);
                        let dt = type_chunk.get(item_pos + 7).copied().unwrap_or(0);
                        let dv = read_u32(type_chunk, item_pos + 8).unwrap_or(0);
                        let (_, formatted) = format_res_value(global_pool.as_ref(), dt, dv);
                        preview_parts.push(format!("0x{name_id:08x}={formatted}"));
                    }
                    let mut summary = if parent != 0 {
                        format!("bag ({bag_count}, parent 0x{parent:08x})")
                    } else {
                        format!("bag ({bag_count})")
                    };
                    if !preview_parts.is_empty() {
                        summary.push_str(": ");
                        summary.push_str(&preview_parts.join(", "));
                        if bag_count > sample_count {
                            summary.push_str(", …");
                        }
                    }
                    (k, "bag", truncate_display(summary))
                } else {
                    let Some(val_pos) = entry_pos.checked_add(entry_size) else {
                        continue;
                    };
                    if val_pos + 8 > type_chunk.len() {
                        continue;
                    }
                    let k = read_u32(type_chunk, entry_pos + 4).unwrap_or(u32::MAX);
                    let data_type = type_chunk.get(val_pos + 3).copied().unwrap_or(0);
                    let data = read_u32(type_chunk, val_pos + 4).unwrap_or(0);
                    let (vt, vv) = format_res_value(global_pool.as_ref(), data_type, data);
                    (k, vt, vv)
                };

                let res_id_num =
                    (package_id << 24) | ((type_id as u32) << 16) | (entry_idx as u32 & 0xFFFF);
                let res_id = format!("0x{res_id_num:08x}");
                let name = key_strings
                    .as_ref()
                    .and_then(|ks| ks.get(key_idx))
                    .unwrap_or_else(|| format!("entry_{entry_idx}"));

                if let Some(ref q) = query_lower {
                    let matched = res_id.to_ascii_lowercase().contains(q)
                        || name.to_lowercase().contains(q)
                        || value.to_lowercase().contains(q)
                        || cfg_label.to_ascii_lowercase().contains(q);
                    if !matched {
                        continue;
                    }
                }

                if total_matched >= offset {
                    if items.len() < clamped_limit {
                        items.push(ApkArscEntryItem {
                            res_id,
                            name,
                            config: cfg_label.clone(),
                            value_type: value_type.to_string(),
                            value,
                        });
                    } else {
                        has_more = true;
                    }
                }
                total_matched += 1;
            }
        }

        off = end;
    }

    Ok(ApkArscEntriesPage {
        total_matched,
        offset,
        has_more,
        items,
    })
}
