//! 纯 Rust APK 应用显示名称解析器（零外部依赖）。
//!
//! 直接解析从设备 `unzip -p` 读取的二进制 `AndroidManifest.xml`（AXML）与 `resources.arsc`（ARSC）：
//! - 在 AXML 中定位 `<application android:label="...">` 属性（字面量或 `@string/...` 引用）；
//! - 在 ARSC 中解析 `ResTable_type`（兼容标准 32 位偏移、`FLAG_OFFSET16`、`FLAG_SPARSE`
//!   以及 Android 13+ `FLAG_COMPACT` 紧凑条目），按 `prefer_zh` 评分挑选最佳语言/地区字符串。
//!
//! 所有切片访问均做严格边界检查，面对畸形/截断输入绝不 panic。

use std::collections::{HashMap, HashSet};

/// 单次 ARSC 资源解析允许的最大类型块遍历步数，防范畸形或环形引用触发指数级递归放大 DoS。
const MAX_ARSC_RESOLVE_STEPS: usize = 100_000;

/// 从二进制 `AndroidManifest.xml` 提取到的 `<application android:label>`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AxmlLabel {
    /// 直接写在清单中的字符串字面量
    Literal(String),
    /// 指向 `resources.arsc` 的资源 ID（如 `0x7f100001`）
    ResId(u32),
}

const RES_STRING_POOL_TYPE: u16 = 0x0001;
const RES_TABLE_TYPE: u16 = 0x0002;
const RES_XML_TYPE: u16 = 0x0003;
const RES_XML_START_ELEMENT_TYPE: u16 = 0x0102;
const RES_XML_RESOURCE_MAP_TYPE: u16 = 0x0180;
const RES_TABLE_PACKAGE_TYPE: u16 = 0x0200;
const RES_TABLE_TYPE_TYPE: u16 = 0x0201;

const STRING_POOL_UTF8_FLAG: u32 = 1 << 8;
const ATTR_ID_LABEL: u32 = 0x0101_0001;
const TYPE_REFERENCE: u8 = 0x01;
const TYPE_STRING: u8 = 0x03;

const TYPE_FLAG_SPARSE: u8 = 0x01;
const TYPE_FLAG_OFFSET16: u8 = 0x02;
const ENTRY_FLAG_COMPLEX: u16 = 0x0001;
const ENTRY_FLAG_COMPACT: u16 = 0x0008;

/// 安全读取小端 `u16`。
#[inline]
fn read_u16(data: &[u8], off: usize) -> Option<u16> {
    let bytes: [u8; 2] = data.get(off..off + 2)?.try_into().ok()?;
    Some(u16::from_le_bytes(bytes))
}

/// 安全读取小端 `u32`。
#[inline]
fn read_u32(data: &[u8], off: usize) -> Option<u32> {
    let bytes: [u8; 4] = data.get(off..off + 4)?.try_into().ok()?;
    Some(u32::from_le_bytes(bytes))
}

/// 已解析的 `ResStringPool` 零拷贝视图，按索引懒解码 UTF-8 或 UTF-16LE 字符串。
#[derive(Clone, Copy)]
struct StringPool<'a> {
    data: &'a [u8],
    offsets_start: usize,
    strings_start: usize,
    string_count: usize,
    is_utf8: bool,
}

impl<'a> StringPool<'a> {
    /// 解析位于 `chunk`（已按 chunk size 切片）处的 `ResStringPool`。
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

    /// 按下标懒解码单条字符串。
    fn get(&self, idx: u32) -> Option<String> {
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
            const MAX_LABEL_BYTES: usize = 4096;
            // UTF-8 字符串池条目依次包含：UTF-16 字符长度（1~2B）、UTF-8 字节长度（1~2B）、正文与 `\0`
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
            if byte_len > MAX_LABEL_BYTES {
                return None;
            }
            let end = pos.checked_add(byte_len)?;
            let slice = self.data.get(pos..end)?;
            Some(String::from_utf8_lossy(slice).into_owned())
        } else {
            const MAX_LABEL_UNITS: usize = 2048;
            // UTF-16LE 字符串池条目包含：UTF-16 码元长度（2~4B）、正文与 `\0\0`
            let u0 = read_u16(self.data, pos)? as usize;
            pos += 2;
            let unit_len = if (u0 & 0x8000) != 0 {
                let u1 = read_u16(self.data, pos)? as usize;
                pos += 2;
                ((u0 & 0x7FFF) << 16) | u1
            } else {
                u0
            };
            if unit_len > MAX_LABEL_UNITS {
                return None;
            }
            let byte_len = unit_len.checked_mul(2)?;
            let end = pos.checked_add(byte_len)?;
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

/// 从二进制 `AndroidManifest.xml` 中提取 `<application android:label="...">`。
pub fn parse_axml_app_label(axml: &[u8]) -> Option<AxmlLabel> {
    if read_u16(axml, 0)? != RES_XML_TYPE {
        return None;
    }
    let root_header = read_u16(axml, 2)? as usize;
    let total_size = (read_u32(axml, 4)? as usize).min(axml.len());
    if root_header < 8 || root_header > total_size {
        return None;
    }

    let mut pool: Option<StringPool<'_>> = None;
    let mut res_map: Vec<u32> = Vec::new();
    let mut offset = root_header;

    while offset + 8 <= total_size {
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
                let name_idx = read_u32(chunk, header_size + 4)?;
                let Some(elem_name) = sp.get(name_idx) else {
                    offset = chunk_end;
                    continue;
                };
                if elem_name == "application" {
                    let attr_start = read_u16(chunk, header_size + 8)? as usize;
                    let attr_size = read_u16(chunk, header_size + 10)? as usize;
                    let attr_count = read_u16(chunk, header_size + 12)? as usize;
                    if attr_size < 20 {
                        offset = chunk_end;
                        continue;
                    }
                    let mut fallback_label: Option<AxmlLabel> = None;
                    for i in 0..attr_count {
                        let Some(attr_off) = header_size
                            .checked_add(attr_start)
                            .and_then(|v| v.checked_add(i.checked_mul(attr_size)?))
                        else {
                            break;
                        };
                        if attr_off + 20 > chunk.len() {
                            break;
                        }
                        let a_name_idx = read_u32(chunk, attr_off + 4)?;
                        let raw_val_idx = read_u32(chunk, attr_off + 8)?;
                        let data_type = *chunk.get(attr_off + 15)?;
                        let data = read_u32(chunk, attr_off + 16)?;

                        let is_res_id_match =
                            res_map.get(a_name_idx as usize) == Some(&ATTR_ID_LABEL);
                        let is_name_match =
                            !is_res_id_match && sp.get(a_name_idx).is_some_and(|n| n == "label");
                        if !is_res_id_match && !is_name_match {
                            continue;
                        }

                        let candidate = match data_type {
                            TYPE_STRING => {
                                let text = sp
                                    .get(data)
                                    .or_else(|| {
                                        if raw_val_idx != u32::MAX {
                                            sp.get(raw_val_idx)
                                        } else {
                                            None
                                        }
                                    })
                                    .filter(|s| !s.trim().is_empty());
                                text.map(AxmlLabel::Literal)
                            }
                            TYPE_REFERENCE if data != 0 => Some(AxmlLabel::ResId(data)),
                            _ => None,
                        };
                        if let Some(lbl) = candidate {
                            if is_res_id_match {
                                return Some(lbl);
                            }
                            if fallback_label.is_none() {
                                fallback_label = Some(lbl);
                            }
                        }
                    }
                    if fallback_label.is_some() {
                        return fallback_label;
                    }
                }
            }
            _ => {}
        }

        offset = chunk_end;
    }

    None
}

/// 根据 `ResTable_config` 语言/地区、`localeScript` 与 `prefer_zh` 对候选条目打分（分数越高越优先）。
fn score_arsc_config(config: &[u8], prefer_zh: bool) -> i32 {
    if config.len() < 12 {
        return 0;
    }
    let lang = [config[8], config[9]];
    let country = [config[10], config[11]];
    let script = if config.len() >= 40 {
        [config[36], config[37], config[38], config[39]]
    } else {
        [0, 0, 0, 0]
    };

    let mut score = if prefer_zh {
        match (lang, country, script) {
            ([b'z', b'h'], [b'C', b'N'], _) => 100,
            ([b'z', b'h'], [0, 0], [b'H', b'a', b'n', b's']) => 98,
            ([b'z', b'h'], [0, 0], [0, 0, 0, 0]) => 92,
            ([b'z', b'h'], [b'S', b'G'], _) => 88,
            ([b'z', b'h'], [b'T', b'W'] | [b'H', b'K'], _) => 84,
            ([b'z', b'h'], [0, 0], [b'H', b'a', b'n', b't']) => 82,
            ([b'z', b'h'], _, _) => 80,
            ([0, 0], [0, 0], _) => 60,
            ([b'e', b'n'], [0, 0], _) => 50,
            ([b'e', b'n'], _, _) => 45,
            _ => 10,
        }
    } else {
        match (lang, country, script) {
            ([b'e', b'n'], [0, 0], _) => 100,
            ([b'e', b'n'], [b'U', b'S'], _) => 96,
            ([b'e', b'n'], _, _) => 90,
            ([0, 0], [0, 0], _) => 75,
            ([b'z', b'h'], [b'C', b'N'], _) => 40,
            ([b'z', b'h'], _, _) => 35,
            _ => 10,
        }
    };

    // 偏爱未限定 mcc/mnc 与非设备形态（uiMode/screenWidthDp/orientation/density）的通用配置
    let imsi = read_u32(config, 4).unwrap_or(0);
    if imsi != 0 {
        score -= 5;
    }
    // ResTable_config 偏移：orientation/touchscreen/density 在 [12..20]，screenLayout/uiMode/smallestScreenWidthDp 在 [28..32]
    let has_screen_or_ui_qualifier = (config.len() >= 20 && config[12..20].iter().any(|&b| b != 0))
        || (config.len() >= 32 && config[28..32].iter().any(|&b| b != 0));
    if has_screen_or_ui_qualifier {
        score -= 15;
    }
    score
}

/// 解析单个 `ResTable_type` chunk 中 `entry_idx` 对应的 `(data_type, data)`。
fn lookup_type_entry(
    chunk: &[u8],
    header_size: usize,
    entry_idx: usize,
    steps_budget: &mut usize,
) -> Option<(u8, u32)> {
    if chunk.len() < 20 {
        return None;
    }
    let flags = *chunk.get(9)?;
    let entry_count = read_u32(chunk, 12)? as usize;
    let entries_start = read_u32(chunk, 16)? as usize;
    if entry_count == 0 || entries_start > chunk.len() {
        return None;
    }

    let rel_entry_off = if (flags & TYPE_FLAG_SPARSE) != 0 {
        let mut found: Option<usize> = None;
        for i in 0..entry_count {
            if *steps_budget == 0 {
                return None;
            }
            *steps_budget = steps_budget.saturating_sub(1);
            let pos = header_size.checked_add(i.checked_mul(4)?)?;
            if pos + 4 > chunk.len() {
                break;
            }
            let idx = read_u16(chunk, pos)? as usize;
            if idx == entry_idx {
                let off_div4 = read_u16(chunk, pos + 2)? as usize;
                found = Some(off_div4.checked_mul(4)?);
                break;
            }
        }
        found?
    } else if (flags & TYPE_FLAG_OFFSET16) != 0 {
        if entry_idx >= entry_count {
            return None;
        }
        let pos = header_size.checked_add(entry_idx.checked_mul(2)?)?;
        let off16 = read_u16(chunk, pos)?;
        if off16 == u16::MAX {
            return None;
        }
        (off16 as usize).checked_mul(4)?
    } else {
        if entry_idx >= entry_count {
            return None;
        }
        let pos = header_size.checked_add(entry_idx.checked_mul(4)?)?;
        let off32 = read_u32(chunk, pos)?;
        if off32 == u32::MAX {
            return None;
        }
        off32 as usize
    };

    let entry_pos = entries_start.checked_add(rel_entry_off)?;
    if entry_pos + 8 > chunk.len() {
        return None;
    }
    let entry_size = read_u16(chunk, entry_pos)? as usize;
    let entry_flags = read_u16(chunk, entry_pos + 2)?;

    if (entry_flags & ENTRY_FLAG_COMPACT) != 0 {
        // Android 13+ 紧凑条目：key_idx(u16), flags(u16, 高字节为 data_type), data(u32)
        let data_type = (entry_flags >> 8) as u8;
        let data = read_u32(chunk, entry_pos + 4)?;
        return Some((data_type, data));
    }
    if (entry_flags & ENTRY_FLAG_COMPLEX) != 0 {
        return None;
    }
    let val_pos = entry_pos.checked_add(entry_size)?;
    if val_pos + 8 > chunk.len() {
        return None;
    }
    let data_type = *chunk.get(val_pos + 3)?;
    let data = read_u32(chunk, val_pos + 4)?;
    Some((data_type, data))
}

/// 从 `resources.arsc` 中按资源 ID 与语言偏好解析最终字符串（支持最多 2 跳引用重定向）。
pub fn resolve_arsc_string(arsc: &[u8], res_id: u32, prefer_zh: bool) -> Option<String> {
    if read_u16(arsc, 0)? != RES_TABLE_TYPE {
        return None;
    }
    let root_header = read_u16(arsc, 2)? as usize;
    let total_size = (read_u32(arsc, 4)? as usize).min(arsc.len());
    if root_header < 12 || root_header > total_size {
        return None;
    }

    let mut global_pool: Option<StringPool<'_>> = None;
    let mut packages: Vec<&[u8]> = Vec::new();
    let mut offset = root_header;

    while offset + 8 <= total_size {
        let chunk_type = read_u16(arsc, offset)?;
        let header_size = read_u16(arsc, offset + 2)? as usize;
        let chunk_size = read_u32(arsc, offset + 4)? as usize;
        if header_size < 8 || chunk_size < header_size {
            break;
        }
        let chunk_end = offset.checked_add(chunk_size)?;
        if chunk_end > total_size {
            break;
        }
        let chunk = &arsc[offset..chunk_end];
        match chunk_type {
            RES_STRING_POOL_TYPE => {
                if global_pool.is_none() {
                    global_pool = StringPool::parse(chunk);
                }
            }
            RES_TABLE_PACKAGE_TYPE => {
                packages.push(chunk);
            }
            _ => {}
        }
        offset = chunk_end;
    }

    let sp = global_pool?;
    let mut steps_budget = MAX_ARSC_RESOLVE_STEPS;
    let mut visited = HashSet::new();
    let mut cache = HashMap::new();
    resolve_arsc_with_index(
        sp,
        &packages,
        res_id,
        prefer_zh,
        0,
        &mut steps_budget,
        &mut visited,
        &mut cache,
    )
}

/// 递归解析 ARSC 字符串或引用（`depth` 上限为 2，叠加 `visited` 防环、`steps_budget` 与缓存防指数放大）。
#[allow(clippy::too_many_arguments)]
fn resolve_arsc_with_index(
    sp: StringPool<'_>,
    packages: &[&[u8]],
    res_id: u32,
    prefer_zh: bool,
    depth: u8,
    steps_budget: &mut usize,
    visited: &mut HashSet<u32>,
    cache: &mut HashMap<u32, Option<String>>,
) -> Option<String> {
    if depth > 2 || *steps_budget == 0 {
        return None;
    }
    if let Some(cached) = cache.get(&res_id) {
        return cached.clone();
    }
    if !visited.insert(res_id) {
        return None;
    }
    let target_pkg_id = res_id >> 24;
    let target_type_id = ((res_id >> 16) & 0xFF) as u8;
    let target_entry_idx = (res_id & 0xFFFF) as usize;

    let mut best: Option<(i32, String)> = None;

    'outer: for pkg_chunk in packages {
        let Some(pkg_header) = read_u16(pkg_chunk, 2).map(|v| v as usize) else {
            continue;
        };
        if pkg_header < 12 || pkg_header > pkg_chunk.len() {
            continue;
        }
        if read_u32(pkg_chunk, 8) != Some(target_pkg_id) {
            continue;
        }
        let mut off = pkg_header;
        while off + 8 <= pkg_chunk.len() {
            if *steps_budget == 0 {
                break 'outer;
            }
            *steps_budget = steps_budget.saturating_sub(1);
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
            if ct == RES_TABLE_TYPE_TYPE
                && hs >= 24
                && pkg_chunk.get(off + 8) == Some(&target_type_id)
            {
                let type_chunk = &pkg_chunk[off..end];
                if let Some((data_type, data)) =
                    lookup_type_entry(type_chunk, hs, target_entry_idx, steps_budget)
                    && (data_type == TYPE_STRING || (data_type == TYPE_REFERENCE && data != 0))
                {
                    let cfg = type_chunk.get(20..hs).unwrap_or(&[]);
                    let score = score_arsc_config(cfg, prefer_zh);
                    if best.as_ref().is_none_or(|(bs, _)| score > *bs) {
                        // 先完整解析候选字符串（含跨条目引用），避免不可解析的框架引用盖掉可用文本
                        let resolved = match data_type {
                            TYPE_STRING => sp.get(data).filter(|s| !s.trim().is_empty()),
                            TYPE_REFERENCE => resolve_arsc_with_index(
                                sp,
                                packages,
                                data,
                                prefer_zh,
                                depth + 1,
                                steps_budget,
                                visited,
                                cache,
                            ),
                            _ => None,
                        };
                        if let Some(text) = resolved {
                            best = Some((score, text));
                        }
                    }
                }
            }
            off = end;
        }
    }

    visited.remove(&res_id);
    let result = best.map(|(_, text)| text);
    // 仅在预算尚未耗尽时缓存结果，避免因预算截断把有效资源误缓存为 None
    if *steps_budget > 0 {
        cache.insert(res_id, result.clone());
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_utf8_pool(strings: &[&str]) -> Vec<u8> {
        let mut str_bytes = Vec::new();
        let mut offsets = Vec::new();
        for s in strings {
            offsets.push(str_bytes.len() as u32);
            let char_len = s.encode_utf16().count();
            let b = s.as_bytes();
            str_bytes.push(char_len as u8);
            str_bytes.push(b.len() as u8);
            str_bytes.extend_from_slice(b);
            str_bytes.push(0);
        }
        while str_bytes.len() % 4 != 0 {
            str_bytes.push(0);
        }
        let header_size = 28u16;
        let strings_start = (header_size as usize + offsets.len() * 4) as u32;
        let total = strings_start as usize + str_bytes.len();
        let mut out = Vec::with_capacity(total);
        out.extend_from_slice(&RES_STRING_POOL_TYPE.to_le_bytes());
        out.extend_from_slice(&header_size.to_le_bytes());
        out.extend_from_slice(&(total as u32).to_le_bytes());
        out.extend_from_slice(&(strings.len() as u32).to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes()); // style_count
        out.extend_from_slice(&STRING_POOL_UTF8_FLAG.to_le_bytes());
        out.extend_from_slice(&strings_start.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes()); // styles_start
        for off in offsets {
            out.extend_from_slice(&off.to_le_bytes());
        }
        out.extend_from_slice(&str_bytes);
        out
    }

    fn build_axml_with_app_label(data_type: u8, data_val: u32, literal_str: &str) -> Vec<u8> {
        let pool = build_utf8_pool(&["label", "application", literal_str]);
        let mut res_map = Vec::new();
        res_map.extend_from_slice(&RES_XML_RESOURCE_MAP_TYPE.to_le_bytes());
        res_map.extend_from_slice(&8u16.to_le_bytes());
        res_map.extend_from_slice(&12u32.to_le_bytes());
        res_map.extend_from_slice(&ATTR_ID_LABEL.to_le_bytes());

        // ResXMLTree_startElement: 16 (node) + 20 (attrExt) + 20 (1 attr) = 56
        let mut elem = vec![0u8; 56];
        elem[0..2].copy_from_slice(&RES_XML_START_ELEMENT_TYPE.to_le_bytes());
        elem[2..4].copy_from_slice(&16u16.to_le_bytes());
        elem[4..8].copy_from_slice(&56u32.to_le_bytes());
        elem[20..24].copy_from_slice(&1u32.to_le_bytes()); // "application"
        elem[24..26].copy_from_slice(&20u16.to_le_bytes()); // attr_start
        elem[26..28].copy_from_slice(&20u16.to_le_bytes()); // attr_size
        elem[28..30].copy_from_slice(&1u16.to_le_bytes()); // attr_count
        elem[36..40].copy_from_slice(&u32::MAX.to_le_bytes()); // ns
        elem[40..44].copy_from_slice(&0u32.to_le_bytes()); // name = "label"
        elem[44..48].copy_from_slice(&u32::MAX.to_le_bytes()); // raw_value
        elem[48..50].copy_from_slice(&8u16.to_le_bytes()); // value_size
        elem[51] = data_type;
        elem[52..56].copy_from_slice(&data_val.to_le_bytes());

        let total = 8 + pool.len() + res_map.len() + elem.len();
        let mut out = Vec::with_capacity(total);
        out.extend_from_slice(&RES_XML_TYPE.to_le_bytes());
        out.extend_from_slice(&8u16.to_le_bytes());
        out.extend_from_slice(&(total as u32).to_le_bytes());
        out.extend_from_slice(&pool);
        out.extend_from_slice(&res_map);
        out.extend_from_slice(&elem);
        out
    }

    fn build_type_chunk(
        flags: u8,
        lang: [u8; 2],
        country: [u8; 2],
        str_idx: u32,
        data_type: u8,
        compact: bool,
    ) -> Vec<u8> {
        let header_size = 20 + 64; // header + 64-byte config
        let offsets = if (flags & TYPE_FLAG_SPARSE) != 0 {
            let mut v = Vec::new();
            v.extend_from_slice(&0u16.to_le_bytes()); // entry idx 0
            v.extend_from_slice(&0u16.to_le_bytes()); // offset / 4 = 0
            v
        } else if (flags & TYPE_FLAG_OFFSET16) != 0 {
            0u16.to_le_bytes().to_vec()
        } else {
            0u32.to_le_bytes().to_vec()
        };
        let mut entry = Vec::new();
        if compact {
            let e_flags = ENTRY_FLAG_COMPACT | ((data_type as u16) << 8);
            entry.extend_from_slice(&0u16.to_le_bytes()); // key idx
            entry.extend_from_slice(&e_flags.to_le_bytes());
            entry.extend_from_slice(&str_idx.to_le_bytes());
        } else {
            entry.extend_from_slice(&8u16.to_le_bytes()); // entry size
            entry.extend_from_slice(&0u16.to_le_bytes()); // flags
            entry.extend_from_slice(&0u32.to_le_bytes()); // key idx
            entry.extend_from_slice(&8u16.to_le_bytes()); // value size
            entry.push(0); // res0
            entry.push(data_type);
            entry.extend_from_slice(&str_idx.to_le_bytes());
        }
        let mut offsets_padded = offsets;
        while offsets_padded.len() % 4 != 0 {
            offsets_padded.push(0);
        }
        let entries_start = (header_size + offsets_padded.len()) as u32;
        let total = entries_start as usize + entry.len();
        let mut out = vec![0u8; header_size];
        out[0..2].copy_from_slice(&RES_TABLE_TYPE_TYPE.to_le_bytes());
        out[2..4].copy_from_slice(&(header_size as u16).to_le_bytes());
        out[4..8].copy_from_slice(&(total as u32).to_le_bytes());
        out[8] = 1; // type_id = 1
        out[9] = flags;
        out[12..16].copy_from_slice(&1u32.to_le_bytes()); // entry_count
        out[16..20].copy_from_slice(&entries_start.to_le_bytes());
        out[20..24].copy_from_slice(&64u32.to_le_bytes()); // config size
        out[28..30].copy_from_slice(&lang);
        out[30..32].copy_from_slice(&country);
        out.extend_from_slice(&offsets_padded);
        out.extend_from_slice(&entry);
        out
    }

    fn build_arsc(strings: &[&str], type_chunks: &[Vec<u8>]) -> Vec<u8> {
        let pool = build_utf8_pool(strings);
        let pkg_header = 288u16;
        let body_len: usize = type_chunks.iter().map(Vec::len).sum();
        let pkg_size = pkg_header as usize + body_len;
        let mut pkg = vec![0u8; pkg_header as usize];
        pkg[0..2].copy_from_slice(&RES_TABLE_PACKAGE_TYPE.to_le_bytes());
        pkg[2..4].copy_from_slice(&pkg_header.to_le_bytes());
        pkg[4..8].copy_from_slice(&(pkg_size as u32).to_le_bytes());
        pkg[8..12].copy_from_slice(&0x7fu32.to_le_bytes());
        for tc in type_chunks {
            pkg.extend_from_slice(tc);
        }

        let total = 12 + pool.len() + pkg.len();
        let mut out = Vec::with_capacity(total);
        out.extend_from_slice(&RES_TABLE_TYPE.to_le_bytes());
        out.extend_from_slice(&12u16.to_le_bytes());
        out.extend_from_slice(&(total as u32).to_le_bytes());
        out.extend_from_slice(&1u32.to_le_bytes()); // package_count
        out.extend_from_slice(&pool);
        out.extend_from_slice(&pkg);
        out
    }

    #[test]
    fn parses_axml_literal_and_reference_labels() {
        let lit = build_axml_with_app_label(TYPE_STRING, 2, "Demo App");
        assert_eq!(
            parse_axml_app_label(&lit),
            Some(AxmlLabel::Literal("Demo App".to_string()))
        );
        let rf = build_axml_with_app_label(TYPE_REFERENCE, 0x7f01_0000, "");
        assert_eq!(
            parse_axml_app_label(&rf),
            Some(AxmlLabel::ResId(0x7f01_0000))
        );
        assert_eq!(parse_axml_app_label(b"corrupt"), None);
    }

    #[test]
    fn resolves_arsc_standard_offset16_sparse_and_compact_entries() {
        let arsc_locale = build_arsc(
            &["DefaultApp", "EnglishApp", "中文应用"],
            &[
                build_type_chunk(0, [0, 0], [0, 0], 0, TYPE_STRING, false),
                build_type_chunk(TYPE_FLAG_OFFSET16, *b"en", *b"US", 1, TYPE_STRING, false),
                build_type_chunk(TYPE_FLAG_SPARSE, *b"zh", *b"CN", 2, TYPE_STRING, true),
            ],
        );
        assert_eq!(
            resolve_arsc_string(&arsc_locale, 0x7f01_0000, true).as_deref(),
            Some("中文应用")
        );
        assert_eq!(
            resolve_arsc_string(&arsc_locale, 0x7f01_0000, false).as_deref(),
            Some("EnglishApp")
        );

        // `zh-Hans` 应优于 `zh-Hant`；不可解析的框架引用（0x0104_0001）不能盖掉可用的默认值
        let mut zh_hant = build_type_chunk(0, *b"zh", [0, 0], 1, TYPE_STRING, false);
        zh_hant[56..60].copy_from_slice(b"Hant");
        let mut zh_hans = build_type_chunk(0, *b"zh", [0, 0], 2, TYPE_STRING, false);
        zh_hans[56..60].copy_from_slice(b"Hans");
        let mut zh_cn_watch =
            build_type_chunk(0, *b"zh", *b"CN", 0x0104_0001, TYPE_REFERENCE, false);
        zh_cn_watch[49] = 0x04; // config[29] = uiMode = UI_MODE_TYPE_WATCH
        let arsc_script = build_arsc(
            &["Fallback", "繁體應用", "简体应用"],
            &[zh_hant, zh_hans, zh_cn_watch],
        );
        assert_eq!(
            resolve_arsc_string(&arsc_script, 0x7f01_0000, true).as_deref(),
            Some("简体应用")
        );
    }

    fn build_utf16_pool(strings: &[&str]) -> Vec<u8> {
        let mut str_bytes = Vec::new();
        let mut offsets = Vec::new();
        for s in strings {
            offsets.push(str_bytes.len() as u32);
            let units: Vec<u16> = s.encode_utf16().collect();
            str_bytes.extend_from_slice(&(units.len() as u16).to_le_bytes());
            for u in units {
                str_bytes.extend_from_slice(&u.to_le_bytes());
            }
            str_bytes.extend_from_slice(&0u16.to_le_bytes());
        }
        let header_size = 28usize;
        let strings_start = header_size + offsets.len() * 4;
        let total = strings_start + str_bytes.len();
        let mut out = vec![0u8; header_size];
        out[0..2].copy_from_slice(&RES_STRING_POOL_TYPE.to_le_bytes());
        out[2..4].copy_from_slice(&(header_size as u16).to_le_bytes());
        out[4..8].copy_from_slice(&(total as u32).to_le_bytes());
        out[8..12].copy_from_slice(&(strings.len() as u32).to_le_bytes());
        out[16..20].copy_from_slice(&0u32.to_le_bytes()); // UTF-16LE（不设 UTF8 flag）
        out[20..24].copy_from_slice(&(strings_start as u32).to_le_bytes());
        for off in offsets {
            out.extend_from_slice(&off.to_le_bytes());
        }
        out.extend_from_slice(&str_bytes);
        out
    }

    #[test]
    fn decodes_utf16_string_pool_and_guards_reference_amplification() {
        let pool_bytes = build_utf16_pool(&["Logcat Studio 中文"]);
        let sp = StringPool::parse(&pool_bytes).expect("utf16 pool should parse");
        assert_eq!(sp.get(0).as_deref(), Some("Logcat Studio 中文"));

        // 构造 400 个全部指向不可解析引用 0x7f01_0000 的自环类型块，验证防环与步数预算迅速收敛
        let chunks: Vec<Vec<u8>> = (0..400)
            .map(|_| build_type_chunk(0, [0, 0], [0, 0], 0x7f01_0000, TYPE_REFERENCE, false))
            .collect();
        let arsc = build_arsc(&["unused"], &chunks);
        let pool = StringPool::parse(&arsc[12..]).expect("pool inside arsc");
        let pkg_off = 12 + read_u32(&arsc, 16).unwrap() as usize;
        let pkg = &arsc[pkg_off..];
        let mut budget = MAX_ARSC_RESOLVE_STEPS;
        let mut visited = HashSet::new();
        let mut cache = HashMap::new();
        assert_eq!(
            resolve_arsc_with_index(
                pool,
                &[pkg],
                0x7f01_0000,
                true,
                0,
                &mut budget,
                &mut visited,
                &mut cache
            ),
            None
        );
        // 借助 visited 防环，遍历应仅消耗单层 400 步左右而非 400^3
        assert!(MAX_ARSC_RESOLVE_STEPS - budget <= 500);
    }
}
