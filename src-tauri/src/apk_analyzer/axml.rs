//! 纯 Rust 二进制 Android XML（AXML）解码与 `AndroidManifest.xml` 摘要提取器。
//!
//! 零外部依赖，所有切片读取均做严格边界检查并限制输出体积，面对畸形或截断文件绝不 panic。
//! 可复用 [`crate::apk_label::resolve_arsc_string`] 将 `<application android:label>` 的资源 ID 解析为可读应用名。

use crate::models::{
    ApkManifestFeature, ApkManifestLibrary, ApkManifestMetaData, ApkManifestQueryItem,
    ApkManifestSummary,
};
use std::collections::{HashMap, HashSet};

const RES_STRING_POOL_TYPE: u16 = 0x0001;
const RES_XML_TYPE: u16 = 0x0003;
const RES_XML_START_NAMESPACE_TYPE: u16 = 0x0100;
const RES_XML_END_NAMESPACE_TYPE: u16 = 0x0101;
const RES_XML_START_ELEMENT_TYPE: u16 = 0x0102;
const RES_XML_END_ELEMENT_TYPE: u16 = 0x0103;
const RES_XML_CDATA_TYPE: u16 = 0x0104;
const RES_XML_RESOURCE_MAP_TYPE: u16 = 0x0180;

const STRING_POOL_UTF8_FLAG: u32 = 1 << 8;

const TYPE_REFERENCE: u8 = 0x01;
const TYPE_ATTRIBUTE: u8 = 0x02;
const TYPE_STRING: u8 = 0x03;
const TYPE_FLOAT: u8 = 0x04;
const TYPE_DIMENSION: u8 = 0x05;
const TYPE_FRACTION: u8 = 0x06;
const TYPE_INT_DEC: u8 = 0x10;
const TYPE_INT_HEX: u8 = 0x11;
const TYPE_INT_BOOLEAN: u8 = 0x12;
const TYPE_INT_COLOR_ARGB8: u8 = 0x1C;
const TYPE_INT_COLOR_RGB8: u8 = 0x1D;
const TYPE_INT_COLOR_ARGB4: u8 = 0x1E;
const TYPE_INT_COLOR_RGB4: u8 = 0x1F;

const MAX_XML_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_XML_NODES: usize = 65_536;
const MAX_XML_CHUNKS: usize = 262_144;
const MAX_NS_DECLS: usize = 256;
const MAX_SINGLE_STRING_BYTES: usize = 32 * 1024;
const MAX_PERMISSIONS: usize = 512;
const MAX_QUERIES: usize = 512;
const MAX_META_DATA: usize = 512;
const MAX_FEATURES: usize = 128;
const MAX_LIBRARIES: usize = 128;
const ANDROID_NS_URI: &str = "http://schemas.android.com/apk/res/android";

/// 将 Android 框架属性资源 ID 映射到标准属性名（兼容 AndResGuard / aapt2 剥离字符串名的 AXML）。
fn android_attr_name_from_res_id(res_id: u32) -> Option<&'static str> {
    match res_id {
        0x0101_0001 => Some("label"),
        0x0101_0003 => Some("name"),
        0x0101_000f => Some("debuggable"),
        0x0101_0018 => Some("authorities"),
        0x0101_0024 => Some("value"),
        0x0101_0025 => Some("resource"),
        0x0101_0026 => Some("mimeType"),
        0x0101_0027 => Some("scheme"),
        0x0101_0028 => Some("host"),
        0x0101_020c => Some("minSdkVersion"),
        0x0101_021b => Some("versionCode"),
        0x0101_021c => Some("versionName"),
        0x0101_0270 => Some("targetSdkVersion"),
        0x0101_0281 => Some("glEsVersion"),
        0x0101_028e => Some("required"),
        0x0101_04ea => Some("extractNativeLibs"),
        0x0101_0572 => Some("compileSdkVersion"),
        0x0101_0576 => Some("versionCodeMajor"),
        _ => None,
    }
}

/// 解析属性名：优先取字符串池非空名称，其次回退 `RES_XML_RESOURCE_MAP_TYPE` 中的资源 ID 映射。
fn resolve_attr_name(
    sp: &StringPool<'_>,
    res_map: &[u32],
    a_name_idx: u32,
    allow_generic_fallback: bool,
) -> Option<String> {
    if let Some(name) = sp.get(a_name_idx)
        && !name.is_empty()
    {
        return Some(name);
    }
    if let Some(&res_id) = res_map.get(a_name_idx as usize) {
        if let Some(known) = android_attr_name_from_res_id(res_id) {
            return Some(known.to_string());
        }
        if allow_generic_fallback {
            return Some(format!("attr_0x{res_id:08x}"));
        }
    }
    if allow_generic_fallback {
        Some("attr".to_string())
    } else {
        None
    }
}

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

/// 判断字节缓冲头部是否为二进制 AXML（`RES_XML_TYPE = 0x0003`）。
pub fn is_binary_axml(data: &[u8]) -> bool {
    data.len() >= 8 && read_u16(data, 0) == Some(RES_XML_TYPE)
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

/// 将单个 AXML 属性值格式化为 XML 字符串。
fn format_axml_value(pool: &StringPool<'_>, raw_idx: u32, data_type: u8, data: u32) -> String {
    if let Some(raw) = pool.get(raw_idx) {
        return raw;
    }
    match data_type {
        TYPE_STRING => pool.get(data).unwrap_or_default(),
        TYPE_REFERENCE => format!("@0x{data:08x}"),
        TYPE_ATTRIBUTE => format!("?0x{data:08x}"),
        TYPE_INT_DEC => (data as i32).to_string(),
        TYPE_INT_HEX => format!("0x{data:x}"),
        TYPE_INT_BOOLEAN => if data != 0 { "true" } else { "false" }.to_string(),
        TYPE_FLOAT => {
            let f = f32::from_bits(data);
            format!("{f}")
        }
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
            format!("{:.2}{unit}", decode_complex_float(data))
        }
        TYPE_FRACTION => {
            let unit = match data & 0x0F {
                0 => "%",
                1 => "%p",
                _ => "%",
            };
            format!("{:.2}{unit}", decode_complex_float(data) * 100.0)
        }
        TYPE_INT_COLOR_ARGB8 => format!("#{data:08x}"),
        TYPE_INT_COLOR_RGB8 => format!("#{:06x}", data & 0x00FF_FFFF),
        // Android Res_value 的四种 COLOR 类型均存储完整 32 位 0xAARRGGBB
        TYPE_INT_COLOR_ARGB4 => format!(
            "#{:x}{:x}{:x}{:x}",
            (data >> 28) & 0xF,
            (data >> 20) & 0xF,
            (data >> 12) & 0xF,
            (data >> 4) & 0xF
        ),
        TYPE_INT_COLOR_RGB4 => format!(
            "#{:x}{:x}{:x}",
            (data >> 20) & 0xF,
            (data >> 12) & 0xF,
            (data >> 4) & 0xF
        ),
        _ => format!("0x{data:x}"),
    }
}

/// 转义 XML 属性与文本内容中的特殊字符。
fn escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            c if c.is_control() && !matches!(c, '\n' | '\r' | '\t') => {}
            c => out.push(c),
        }
    }
    out
}

/// 将二进制 AXML（`AndroidManifest.xml`、`res/layout/*.xml` 等）解码为缩进格式的可读 XML 文本，
/// 同时返回是否触发输出字节或节点数量上限的 `truncated` 标志。
pub fn decode_axml_to_xml_checked(axml: &[u8]) -> Option<(String, bool)> {
    if !is_binary_axml(axml) {
        return None;
    }
    let root_header = read_u16(axml, 2)? as usize;
    let total_size = (read_u32(axml, 4)? as usize).min(axml.len());
    if root_header < 8 || root_header > total_size {
        return None;
    }

    let mut pool: Option<StringPool<'_>> = None;
    let mut res_map: Vec<u32> = Vec::new();
    let mut ns_uri_to_prefix: HashMap<String, Vec<String>> = HashMap::new();
    let mut pending_ns_decls: Vec<(String, String)> = Vec::new();
    let mut out = String::from("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n");
    let mut depth: usize = 0;
    let mut node_count: usize = 0;
    let mut chunk_count: usize = 0;
    let mut offset = root_header;

    while offset + 8 <= total_size
        && node_count < MAX_XML_NODES
        && chunk_count < MAX_XML_CHUNKS
        && out.len() < MAX_XML_OUTPUT_BYTES
    {
        chunk_count += 1;
        let chunk_type = read_u16(axml, offset)?;
        let header_size = read_u16(axml, offset + 2)? as usize;
        let chunk_size = read_u32(axml, offset + 4)? as usize;
        if header_size < 8 || chunk_size < header_size {
            break;
        }
        let chunk_end = offset.checked_add(chunk_size)?;
        if chunk_end > total_size {
            break;
        }
        let chunk = &axml[offset..chunk_end];

        match chunk_type {
            RES_STRING_POOL_TYPE => {
                if pool.is_none() {
                    pool = StringPool::parse(chunk);
                }
            }
            RES_XML_RESOURCE_MAP_TYPE => {
                let body = chunk.get(header_size..).unwrap_or(&[]);
                res_map = body
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                    .collect();
            }
            RES_XML_START_NAMESPACE_TYPE => {
                if let Some(sp) = pool.as_ref()
                    && chunk.len() >= header_size + 8
                    && pending_ns_decls.len() < MAX_NS_DECLS
                    && ns_uri_to_prefix.len() < MAX_NS_DECLS
                {
                    let prefix_idx = read_u32(chunk, header_size).unwrap_or(u32::MAX);
                    let uri_idx = read_u32(chunk, header_size + 4).unwrap_or(u32::MAX);
                    if let (Some(prefix), Some(uri)) = (sp.get(prefix_idx), sp.get(uri_idx)) {
                        let stack = ns_uri_to_prefix.entry(uri.clone()).or_default();
                        if stack.len() < MAX_NS_DECLS {
                            stack.push(prefix.clone());
                            pending_ns_decls.push((prefix, uri));
                        }
                    }
                }
            }
            RES_XML_END_NAMESPACE_TYPE => {
                if let Some(sp) = pool.as_ref()
                    && chunk.len() >= header_size + 8
                {
                    let uri_idx = read_u32(chunk, header_size + 4).unwrap_or(u32::MAX);
                    if let Some(uri) = sp.get(uri_idx)
                        && let Some(stack) = ns_uri_to_prefix.get_mut(&uri)
                    {
                        stack.pop();
                        if stack.is_empty() {
                            ns_uri_to_prefix.remove(&uri);
                        }
                    }
                }
            }
            RES_XML_START_ELEMENT_TYPE => {
                let Some(sp) = pool.as_ref() else {
                    offset = chunk_end;
                    continue;
                };
                if header_size < 16 || chunk.len() < header_size + 20 {
                    offset = chunk_end;
                    continue;
                }
                node_count += 1;
                let ns_idx = read_u32(chunk, header_size).unwrap_or(u32::MAX);
                let name_idx = read_u32(chunk, header_size + 4).unwrap_or(u32::MAX);
                let attr_start = read_u16(chunk, header_size + 8).unwrap_or(20) as usize;
                let attr_size = read_u16(chunk, header_size + 10).unwrap_or(20) as usize;
                let attr_count = read_u16(chunk, header_size + 12).unwrap_or(0) as usize;

                let elem_name = sp.get(name_idx).unwrap_or_else(|| "node".to_string());
                let elem_ns = sp.get(ns_idx);
                let full_elem = match elem_ns
                    .as_deref()
                    .and_then(|u| ns_uri_to_prefix.get(u))
                    .and_then(|v| v.last())
                {
                    Some(p) if !p.is_empty() => format!("{p}:{elem_name}"),
                    _ => elem_name,
                };

                for _ in 0..depth.min(32) {
                    out.push_str("  ");
                }
                out.push('<');
                out.push_str(&full_elem);

                if !pending_ns_decls.is_empty() {
                    for (prefix, uri) in pending_ns_decls.drain(..) {
                        if out.len() >= MAX_XML_OUTPUT_BYTES {
                            break;
                        }
                        if prefix.is_empty() {
                            out.push_str(&format!(" xmlns=\"{}\"", escape_xml(&uri)));
                        } else {
                            out.push_str(&format!(
                                " xmlns:{}=\"{}\"",
                                escape_xml(&prefix),
                                escape_xml(&uri)
                            ));
                        }
                    }
                }

                if attr_size >= 20 {
                    for i in 0..attr_count.min(256) {
                        if out.len() >= MAX_XML_OUTPUT_BYTES {
                            break;
                        }
                        let Some(attr_off) = header_size
                            .checked_add(attr_start)
                            .and_then(|v| v.checked_add(i.checked_mul(attr_size)?))
                        else {
                            break;
                        };
                        if attr_off + 20 > chunk.len() {
                            break;
                        }
                        let a_ns_idx = read_u32(chunk, attr_off).unwrap_or(u32::MAX);
                        let a_name_idx = read_u32(chunk, attr_off + 4).unwrap_or(u32::MAX);
                        let raw_val_idx = read_u32(chunk, attr_off + 8).unwrap_or(u32::MAX);
                        let data_type = *chunk.get(attr_off + 15).unwrap_or(&0);
                        let data = read_u32(chunk, attr_off + 16).unwrap_or(0);

                        let a_name = resolve_attr_name(sp, &res_map, a_name_idx, true)
                            .unwrap_or_else(|| "attr".to_string());
                        let a_ns = sp.get(a_ns_idx);
                        let full_attr = match a_ns
                            .as_deref()
                            .and_then(|u| ns_uri_to_prefix.get(u))
                            .and_then(|v| v.last())
                        {
                            Some(p) if !p.is_empty() => format!("{p}:{a_name}"),
                            _ => a_name,
                        };
                        let val = format_axml_value(sp, raw_val_idx, data_type, data);
                        out.push_str(&format!(" {full_attr}=\"{}\"", escape_xml(&val)));
                    }
                }
                out.push_str(">\n");
                depth = depth.saturating_add(1);
            }
            RES_XML_END_ELEMENT_TYPE => {
                let Some(sp) = pool.as_ref() else {
                    offset = chunk_end;
                    continue;
                };
                if header_size >= 16 && chunk.len() >= header_size + 8 {
                    depth = depth.saturating_sub(1);
                    let ns_idx = read_u32(chunk, header_size).unwrap_or(u32::MAX);
                    let name_idx = read_u32(chunk, header_size + 4).unwrap_or(u32::MAX);
                    let elem_name = sp.get(name_idx).unwrap_or_else(|| "node".to_string());
                    let elem_ns = sp.get(ns_idx);
                    let full_elem = match elem_ns
                        .as_deref()
                        .and_then(|u| ns_uri_to_prefix.get(u))
                        .and_then(|v| v.last())
                    {
                        Some(p) if !p.is_empty() => format!("{p}:{elem_name}"),
                        _ => elem_name,
                    };
                    for _ in 0..depth.min(32) {
                        out.push_str("  ");
                    }
                    out.push_str("</");
                    out.push_str(&full_elem);
                    out.push_str(">\n");
                }
            }
            RES_XML_CDATA_TYPE => {
                if let Some(sp) = pool.as_ref()
                    && chunk.len() >= header_size + 4
                {
                    let text_idx = read_u32(chunk, header_size).unwrap_or(u32::MAX);
                    if let Some(text) = sp.get(text_idx)
                        && !text.trim().is_empty()
                    {
                        for _ in 0..depth.min(32) {
                            out.push_str("  ");
                        }
                        out.push_str(&escape_xml(text.trim()));
                        out.push('\n');
                    }
                }
            }
            _ => {}
        }

        offset = chunk_end;
    }

    let hit_node_limit = node_count >= MAX_XML_NODES;
    let hit_size_limit = out.len() >= MAX_XML_OUTPUT_BYTES;
    let truncated = hit_node_limit || hit_size_limit;
    if hit_size_limit {
        out.push_str("\n<!-- Output truncated at 2 MiB -->\n");
    } else if hit_node_limit {
        out.push_str("\n<!-- Output truncated at node limit -->\n");
    }
    Some((out, truncated))
}

/// `<queries><intent>` 子标签收集缓冲。
#[derive(Default)]
struct QueryIntentBuf {
    actions: Vec<String>,
    categories: Vec<String>,
    data_specs: Vec<String>,
}

/// 提取单个 AXML 属性的字符串值（优先 `raw_val_idx`，其次 `TYPE_STRING`）。
fn get_attr_string(
    sp: &StringPool<'_>,
    raw_val_idx: u32,
    data_type: u8,
    data: u32,
) -> Option<String> {
    sp.get(raw_val_idx).filter(|s| !s.is_empty()).or_else(|| {
        if data_type == TYPE_STRING {
            sp.get(data).filter(|s| !s.is_empty())
        } else {
            None
        }
    })
}

/// 从二进制 `AndroidManifest.xml` 提取结构化应用元数据与核心声明列表（可选结合 `resources.arsc` 解码应用名与引用值）。
pub fn parse_manifest_summary(axml: &[u8], arsc: Option<&[u8]>) -> Option<ApkManifestSummary> {
    if !is_binary_axml(axml) {
        return None;
    }
    let root_header = read_u16(axml, 2)? as usize;
    let total_size = (read_u32(axml, 4)? as usize).min(axml.len());
    if root_header < 8 || root_header > total_size {
        return None;
    }

    let mut pool: Option<StringPool<'_>> = None;
    let mut res_map: Vec<u32> = Vec::new();
    let mut package_name: Option<String> = None;
    let mut version_code_low: Option<u32> = None;
    let mut version_code_major: Option<u32> = None;
    let mut version_code_str: Option<String> = None;
    let mut version_name: Option<String> = None;
    let mut min_sdk: Option<u32> = None;
    let mut target_sdk: Option<u32> = None;
    let mut compile_sdk: Option<u32> = None;
    let mut debuggable: Option<bool> = None;
    let mut extract_native_libs: Option<bool> = None;
    let mut application_label: Option<String> = None;
    let mut permissions: Vec<String> = Vec::new();
    let mut perm_seen: HashSet<String> = HashSet::new();
    let mut queries: Vec<ApkManifestQueryItem> = Vec::new();
    let mut meta_data: Vec<ApkManifestMetaData> = Vec::new();
    let mut uses_features: Vec<ApkManifestFeature> = Vec::new();
    let mut uses_libraries: Vec<ApkManifestLibrary> = Vec::new();
    let mut activity_count = 0usize;
    let mut service_count = 0usize;
    let mut receiver_count = 0usize;
    let mut provider_count = 0usize;
    let mut node_count = 0usize;

    let mut elem_stack: Vec<(String, Option<String>)> = Vec::new();
    let mut queries_depth: usize = 0;
    let mut current_intent: Option<QueryIntentBuf> = None;

    let mut offset = root_header;
    while offset + 8 <= total_size && node_count < MAX_XML_NODES {
        let chunk_type = read_u16(axml, offset)?;
        let header_size = read_u16(axml, offset + 2)? as usize;
        let chunk_size = read_u32(axml, offset + 4)? as usize;
        if header_size < 8 || chunk_size < header_size {
            break;
        }
        let chunk_end = offset.checked_add(chunk_size)?;
        if chunk_end > total_size {
            break;
        }
        let chunk = &axml[offset..chunk_end];

        match chunk_type {
            RES_STRING_POOL_TYPE => {
                if pool.is_none() {
                    pool = StringPool::parse(chunk);
                }
            }
            RES_XML_RESOURCE_MAP_TYPE => {
                let body = chunk.get(header_size..).unwrap_or(&[]);
                res_map = body
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                    .collect();
            }
            RES_XML_START_ELEMENT_TYPE => {
                let Some(sp) = pool.as_ref() else {
                    offset = chunk_end;
                    continue;
                };
                if header_size < 16 || chunk.len() < header_size + 20 {
                    offset = chunk_end;
                    continue;
                }
                node_count += 1;
                let name_idx = read_u32(chunk, header_size + 4).unwrap_or(u32::MAX);
                let Some(elem_name) = sp.get(name_idx) else {
                    offset = chunk_end;
                    continue;
                };
                let attr_start = read_u16(chunk, header_size + 8).unwrap_or(20) as usize;
                let attr_size = read_u16(chunk, header_size + 10).unwrap_or(20) as usize;
                let attr_count = read_u16(chunk, header_size + 12).unwrap_or(0) as usize;

                let in_queries = queries_depth > 0;
                if !in_queries {
                    match elem_name.as_str() {
                        "activity" | "activity-alias" => activity_count += 1,
                        "service" => service_count += 1,
                        "receiver" => receiver_count += 1,
                        "provider" => provider_count += 1,
                        _ => {}
                    }
                }
                if elem_name == "queries" {
                    queries_depth = queries_depth.saturating_add(1);
                } else if in_queries && elem_name == "intent" && current_intent.is_none() {
                    current_intent = Some(QueryIntentBuf::default());
                }

                let mut elem_attr_name: Option<String> = None;
                let mut query_authorities: Option<String> = None;
                let mut meta_name: Option<String> = None;
                let mut meta_val: Option<String> = None;
                let mut meta_res: Option<String> = None;
                let mut feat_name: Option<String> = None;
                let mut feat_gl: Option<u32> = None;
                let mut feat_required: Option<bool> = None;
                let mut data_scheme: Option<String> = None;
                let mut data_host: Option<String> = None;
                let mut data_mime: Option<String> = None;

                if attr_size >= 20 {
                    for i in 0..attr_count.min(256) {
                        let Some(attr_off) = header_size
                            .checked_add(attr_start)
                            .and_then(|v| v.checked_add(i.checked_mul(attr_size)?))
                        else {
                            break;
                        };
                        if attr_off + 20 > chunk.len() {
                            break;
                        }
                        let a_ns_idx = read_u32(chunk, attr_off).unwrap_or(u32::MAX);
                        let a_name_idx = read_u32(chunk, attr_off + 4).unwrap_or(u32::MAX);
                        let raw_val_idx = read_u32(chunk, attr_off + 8).unwrap_or(u32::MAX);
                        let data_type = *chunk.get(attr_off + 15).unwrap_or(&0);
                        let data = read_u32(chunk, attr_off + 16).unwrap_or(0);
                        let Some(a_name) = resolve_attr_name(sp, &res_map, a_name_idx, false)
                        else {
                            continue;
                        };
                        let attr_ns = sp.get(a_ns_idx);
                        let is_no_ns = attr_ns.as_deref().is_none_or(str::is_empty);
                        let is_android_ns = attr_ns.as_deref() == Some(ANDROID_NS_URI)
                            || res_map
                                .get(a_name_idx as usize)
                                .is_some_and(|id| (id >> 16) == 0x0101 && is_no_ns);

                        if a_name == "name" && is_android_ns {
                            elem_attr_name = get_attr_string(sp, raw_val_idx, data_type, data);
                        }

                        match (elem_name.as_str(), a_name.as_str()) {
                            ("manifest", "package") if is_no_ns => {
                                package_name = get_attr_string(sp, raw_val_idx, data_type, data);
                            }
                            ("manifest", "versionCode") if is_android_ns => match data_type {
                                TYPE_INT_DEC | TYPE_INT_HEX => version_code_low = Some(data),
                                TYPE_STRING => version_code_str = sp.get(data),
                                _ => version_code_str = sp.get(raw_val_idx),
                            },
                            ("manifest", "versionCodeMajor") if is_android_ns => {
                                if matches!(data_type, TYPE_INT_DEC | TYPE_INT_HEX) {
                                    version_code_major = Some(data);
                                }
                            }
                            ("manifest", "versionName") if is_android_ns => {
                                version_name = get_attr_string(sp, raw_val_idx, data_type, data)
                                    .or_else(|| {
                                        if data_type == TYPE_REFERENCE && data != 0 {
                                            arsc.and_then(|buf| {
                                                crate::apk_label::resolve_arsc_string(
                                                    buf, data, false,
                                                )
                                            })
                                        } else {
                                            None
                                        }
                                    });
                            }
                            ("manifest", "compileSdkVersion") if is_android_ns => {
                                if matches!(data_type, TYPE_INT_DEC | TYPE_INT_HEX) {
                                    compile_sdk = Some(data);
                                }
                            }
                            ("uses-sdk", "minSdkVersion") if is_android_ns => {
                                if matches!(data_type, TYPE_INT_DEC | TYPE_INT_HEX) {
                                    min_sdk = Some(data);
                                } else if data_type == TYPE_STRING
                                    && let Some(s) = sp.get(data)
                                {
                                    min_sdk = s.parse::<u32>().ok();
                                }
                            }
                            ("uses-sdk", "targetSdkVersion") if is_android_ns => {
                                if matches!(data_type, TYPE_INT_DEC | TYPE_INT_HEX) {
                                    target_sdk = Some(data);
                                } else if data_type == TYPE_STRING
                                    && let Some(s) = sp.get(data)
                                {
                                    target_sdk = s.parse::<u32>().ok();
                                }
                            }
                            ("application", "debuggable") if is_android_ns => {
                                if matches!(data_type, TYPE_INT_BOOLEAN | TYPE_INT_DEC) {
                                    debuggable = Some(data != 0);
                                }
                            }
                            ("application", "extractNativeLibs") if is_android_ns => {
                                if matches!(data_type, TYPE_INT_BOOLEAN | TYPE_INT_DEC) {
                                    extract_native_libs = Some(data != 0);
                                }
                            }
                            ("uses-permission" | "uses-permission-sdk-23", "name")
                                if is_android_ns =>
                            {
                                if permissions.len() < MAX_PERMISSIONS
                                    && let Some(perm) =
                                        get_attr_string(sp, raw_val_idx, data_type, data)
                                    && !perm.trim().is_empty()
                                    && perm_seen.insert(perm.clone())
                                {
                                    permissions.push(perm);
                                }
                            }
                            ("provider", "authorities") if is_android_ns && in_queries => {
                                query_authorities =
                                    get_attr_string(sp, raw_val_idx, data_type, data);
                            }
                            ("data", "scheme") if is_android_ns && current_intent.is_some() => {
                                data_scheme = get_attr_string(sp, raw_val_idx, data_type, data);
                            }
                            ("data", "host") if is_android_ns && current_intent.is_some() => {
                                data_host = get_attr_string(sp, raw_val_idx, data_type, data);
                            }
                            ("data", "mimeType") if is_android_ns && current_intent.is_some() => {
                                data_mime = get_attr_string(sp, raw_val_idx, data_type, data);
                            }
                            ("meta-data", "name") if is_android_ns => {
                                meta_name = get_attr_string(sp, raw_val_idx, data_type, data);
                            }
                            ("meta-data", "value") if is_android_ns => {
                                let formatted = if data_type == TYPE_REFERENCE && data != 0 {
                                    arsc.and_then(|buf| {
                                        crate::apk_label::resolve_arsc_string(buf, data, true)
                                            .or_else(|| {
                                                crate::apk_label::resolve_arsc_string(
                                                    buf, data, false,
                                                )
                                            })
                                    })
                                    .map(|s| format!("{s} (@0x{data:08x})"))
                                    .unwrap_or_else(|| format!("@0x{data:08x}"))
                                } else {
                                    format_axml_value(sp, raw_val_idx, data_type, data)
                                };
                                meta_val = Some(formatted);
                            }
                            ("meta-data", "resource") if is_android_ns => {
                                let formatted = if data_type == TYPE_REFERENCE && data != 0 {
                                    arsc.and_then(|buf| {
                                        crate::apk_label::resolve_arsc_string(buf, data, true)
                                            .or_else(|| {
                                                crate::apk_label::resolve_arsc_string(
                                                    buf, data, false,
                                                )
                                            })
                                    })
                                    .map(|s| format!("{s} (@0x{data:08x})"))
                                    .unwrap_or_else(|| format!("@0x{data:08x}"))
                                } else {
                                    format_axml_value(sp, raw_val_idx, data_type, data)
                                };
                                meta_res = Some(formatted);
                            }
                            ("uses-feature", "name") if is_android_ns => {
                                feat_name = get_attr_string(sp, raw_val_idx, data_type, data);
                            }
                            ("uses-feature", "glEsVersion") if is_android_ns => {
                                if matches!(data_type, TYPE_INT_DEC | TYPE_INT_HEX) {
                                    feat_gl = Some(data);
                                }
                            }
                            (
                                "uses-feature" | "uses-library" | "uses-native-library",
                                "required",
                            ) if is_android_ns => {
                                if matches!(data_type, TYPE_INT_BOOLEAN | TYPE_INT_DEC) {
                                    feat_required = Some(data != 0);
                                }
                            }
                            _ => {}
                        }
                    }
                }

                // 收集 <queries> 子元素
                if in_queries && queries.len() < MAX_QUERIES {
                    match elem_name.as_str() {
                        "package" => {
                            if let Some(pkg) = elem_attr_name.clone() {
                                queries.push(ApkManifestQueryItem {
                                    kind: "package".to_string(),
                                    value: pkg,
                                    detail: None,
                                });
                            }
                        }
                        "provider" => {
                            if let Some(auth) = query_authorities {
                                queries.push(ApkManifestQueryItem {
                                    kind: "provider".to_string(),
                                    value: auth,
                                    detail: None,
                                });
                            }
                        }
                        "action" => {
                            if let (Some(buf), Some(act)) =
                                (current_intent.as_mut(), elem_attr_name.clone())
                            {
                                buf.actions.push(act);
                            }
                        }
                        "category" => {
                            if let (Some(buf), Some(cat)) =
                                (current_intent.as_mut(), elem_attr_name.clone())
                            {
                                buf.categories.push(cat);
                            }
                        }
                        "data" => {
                            if let Some(buf) = current_intent.as_mut() {
                                let mut parts = Vec::new();
                                if let Some(s) = data_scheme {
                                    parts.push(format!("scheme={s}"));
                                }
                                if let Some(h) = data_host {
                                    parts.push(format!("host={h}"));
                                }
                                if let Some(m) = data_mime {
                                    parts.push(format!("mime={m}"));
                                }
                                if !parts.is_empty() {
                                    buf.data_specs.push(parts.join(", "));
                                }
                            }
                        }
                        _ => {}
                    }
                }

                // 收集 <meta-data>
                if elem_name == "meta-data"
                    && meta_data.len() < MAX_META_DATA
                    && let Some(name) = meta_name
                {
                    let scope = elem_stack
                        .last()
                        .map(|(tag, cname)| match cname.as_deref() {
                            Some(n) if tag != "application" => format!("{tag}: {n}"),
                            _ => tag.clone(),
                        })
                        .unwrap_or_else(|| "manifest".to_string());
                    let value = meta_val.or(meta_res).unwrap_or_default();
                    meta_data.push(ApkManifestMetaData { scope, name, value });
                }

                // 收集 <uses-feature>
                if elem_name == "uses-feature" && uses_features.len() < MAX_FEATURES {
                    let name = feat_name.or_else(|| {
                        feat_gl.map(|v| {
                            let major = v >> 16;
                            let minor = v & 0xFFFF;
                            format!("OpenGL ES {major}.{minor} (0x{v:08x})")
                        })
                    });
                    if let Some(n) = name {
                        uses_features.push(ApkManifestFeature {
                            name: n,
                            required: feat_required,
                        });
                    }
                }

                // 收集 <uses-library> / <uses-native-library>
                if matches!(elem_name.as_str(), "uses-library" | "uses-native-library")
                    && uses_libraries.len() < MAX_LIBRARIES
                    && let Some(name) = elem_attr_name.clone()
                {
                    uses_libraries.push(ApkManifestLibrary {
                        name,
                        required: feat_required,
                        native: elem_name == "uses-native-library",
                    });
                }

                elem_stack.push((elem_name, elem_attr_name));
            }
            RES_XML_END_ELEMENT_TYPE => {
                if let Some(sp) = pool.as_ref()
                    && header_size >= 16
                    && chunk.len() >= header_size + 8
                {
                    let name_idx = read_u32(chunk, header_size + 4).unwrap_or(u32::MAX);
                    let end_name = sp.get(name_idx).unwrap_or_default();
                    if end_name == "intent"
                        && let Some(buf) = current_intent.take()
                        && queries.len() < MAX_QUERIES
                    {
                        let value = if buf.actions.is_empty() {
                            "<intent>".to_string()
                        } else {
                            buf.actions.join(", ")
                        };
                        let mut detail_parts = Vec::new();
                        if !buf.categories.is_empty() {
                            detail_parts.push(format!("category: {}", buf.categories.join(", ")));
                        }
                        if !buf.data_specs.is_empty() {
                            detail_parts.push(format!("data: {}", buf.data_specs.join(" | ")));
                        }
                        queries.push(ApkManifestQueryItem {
                            kind: "intent".to_string(),
                            value,
                            detail: (!detail_parts.is_empty()).then(|| detail_parts.join(" · ")),
                        });
                    }
                    if end_name == "queries" {
                        queries_depth = queries_depth.saturating_sub(1);
                    }
                    elem_stack.pop();
                }
            }
            _ => {}
        }

        offset = chunk_end;
    }

    let version_code = match (version_code_major, version_code_low) {
        (Some(major), Some(low)) if major > 0 => {
            Some((((major as u64) << 32) | (low as u64)).to_string())
        }
        (_, Some(low)) => Some(low.to_string()),
        _ => version_code_str,
    };

    // 复用 apk_label 模块精准提取 <application android:label>（支持字面量与 ARSC 紧凑/稀疏条目）
    if let Some(lbl) = crate::apk_label::parse_axml_app_label(axml) {
        application_label = match lbl {
            crate::apk_label::AxmlLabel::Literal(s) => Some(s),
            crate::apk_label::AxmlLabel::ResId(id) => arsc.and_then(|buf| {
                crate::apk_label::resolve_arsc_string(buf, id, true)
                    .or_else(|| crate::apk_label::resolve_arsc_string(buf, id, false))
            }),
        };
    }

    Some(ApkManifestSummary {
        package_name,
        version_code,
        version_name,
        min_sdk,
        target_sdk,
        compile_sdk,
        debuggable,
        extract_native_libs,
        application_label,
        permissions,
        queries,
        meta_data,
        uses_features,
        uses_libraries,
        activity_count,
        service_count,
        receiver_count,
        provider_count,
    })
}
