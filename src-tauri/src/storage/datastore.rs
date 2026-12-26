//! Jetpack DataStore（PreferencesProto 与通用 Wire 回退）解析与序列化子模块。

use super::*;

pub(super) fn encode_varint(mut v: u64, out: &mut Vec<u8>) {
    loop {
        let mut b = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            b |= 0x80;
        }
        out.push(b);
        if v == 0 {
            break;
        }
    }
}

fn encode_len_delimited(field_num: u32, payload: &[u8], out: &mut Vec<u8>) {
    encode_varint((u64::from(field_num) << 3) | 2, out);
    encode_varint(payload.len() as u64, out);
    out.extend_from_slice(payload);
}

/// 从原始 `PreferencesProto.PreferenceMap` 字节流提取 `bytes` 字段原值（field 8），保证未修改的二进制项写回零失真。
pub fn extract_datastore_raw_bytes(data: &[u8]) -> std::collections::HashMap<String, Vec<u8>> {
    let mut map = std::collections::HashMap::new();
    let mut pos = 0;
    while pos < data.len() {
        let Some((field_num, wire_type)) = read_tag(data, &mut pos) else {
            break;
        };
        if field_num != 1 || wire_type != 2 {
            if skip_proto_field(data, &mut pos, wire_type).is_none() {
                break;
            }
            continue;
        }
        let Some(entry_bytes) = read_len_delimited(data, &mut pos) else {
            break;
        };
        let mut epos = 0;
        let mut key: Option<String> = None;
        let mut raw_bytes: Option<Vec<u8>> = None;
        while epos < entry_bytes.len() {
            let Some((efield, ewire)) = read_tag(entry_bytes, &mut epos) else {
                break;
            };
            match (efield, ewire) {
                (1, 2) => {
                    if let Some(s) = read_len_delimited(entry_bytes, &mut epos)
                        && let Ok(k) = std::str::from_utf8(s)
                    {
                        key = Some(k.to_string());
                    }
                }
                (2, 2) => {
                    if let Some(vbytes) = read_len_delimited(entry_bytes, &mut epos) {
                        let mut vpos = 0;
                        while vpos < vbytes.len() {
                            let Some((vf, vw)) = read_tag(vbytes, &mut vpos) else {
                                break;
                            };
                            if vf == 8 && vw == 2 {
                                if let Some(b) = read_len_delimited(vbytes, &mut vpos) {
                                    raw_bytes = Some(b.to_vec());
                                }
                            } else if skip_proto_field(vbytes, &mut vpos, vw).is_none() {
                                break;
                            }
                        }
                    }
                }
                _ => {
                    if skip_proto_field(entry_bytes, &mut epos, ewire).is_none() {
                        break;
                    }
                }
            }
        }
        if let Some(b) = raw_bytes {
            map.insert(key.unwrap_or_default(), b);
        }
    }
    map
}

/// 将 `KvEntry` 列表无损编码为 AndroidX `PreferencesProto.PreferenceMap`（仅允许保留已提取的原始 `bytes` 字段）。
pub fn serialize_preferences_datastore(
    entries: &[KvEntry],
    preserved_bytes: &std::collections::HashMap<String, Vec<u8>>,
) -> Result<Vec<u8>, String> {
    let mut seen = std::collections::HashSet::with_capacity(entries.len());
    let mut sorted: Vec<&KvEntry> = Vec::with_capacity(entries.len());
    for e in entries {
        if !seen.insert(e.key.as_str()) {
            return Err(format!("Duplicate key: {}", e.key));
        }
        sorted.push(e);
    }
    sorted.sort_by_key(|a| a.key.to_ascii_lowercase());

    let mut out = Vec::new();
    for e in sorted {
        let mut val_buf = Vec::new();
        match e.value_type.as_str() {
            "boolean" => {
                let flag = match e.value.trim() {
                    "true" => 1u64,
                    "false" => 0u64,
                    _ => {
                        return Err(format!(
                            "Invalid boolean value for key '{}': {}",
                            e.key, e.value
                        ));
                    }
                };
                encode_varint(1 << 3, &mut val_buf);
                encode_varint(flag, &mut val_buf);
            }
            "float" => {
                let raw = e.value.trim();
                let v: f32 = match raw {
                    "NaN" => f32::NAN,
                    "Infinity" | "+Infinity" => f32::INFINITY,
                    "-Infinity" => f32::NEG_INFINITY,
                    _ => raw.parse().map_err(|_| {
                        format!("Invalid float value for key '{}': {}", e.key, e.value)
                    })?,
                };
                encode_varint((2 << 3) | 5, &mut val_buf);
                val_buf.extend_from_slice(&v.to_le_bytes());
            }
            "int" => {
                let v: i32 =
                    e.value.trim().parse().map_err(|_| {
                        format!("Invalid int value for key '{}': {}", e.key, e.value)
                    })?;
                encode_varint(3 << 3, &mut val_buf);
                // Protobuf int32 负数按 64 位补码 varint 编码，与 decode_pref_value 的 `as i32` 互逆
                encode_varint((v as i64) as u64, &mut val_buf);
            }
            "long" => {
                let v: i64 =
                    e.value.trim().parse().map_err(|_| {
                        format!("Invalid long value for key '{}': {}", e.key, e.value)
                    })?;
                encode_varint(4 << 3, &mut val_buf);
                encode_varint(v as u64, &mut val_buf);
            }
            "string" => {
                encode_len_delimited(5, e.value.as_bytes(), &mut val_buf);
            }
            "string_set" => {
                let items: Vec<String> = serde_json::from_str(&e.value).map_err(|_| {
                    format!(
                        "Invalid string_set JSON array for key '{}': {}",
                        e.key, e.value
                    )
                })?;
                let mut set_buf = Vec::new();
                for item in items {
                    encode_len_delimited(1, item.as_bytes(), &mut set_buf);
                }
                encode_len_delimited(6, &set_buf, &mut val_buf);
            }
            "double" => {
                let raw = e.value.trim();
                let v: f64 = match raw {
                    "NaN" => f64::NAN,
                    "Infinity" | "+Infinity" => f64::INFINITY,
                    "-Infinity" => f64::NEG_INFINITY,
                    _ => raw.parse().map_err(|_| {
                        format!("Invalid double value for key '{}': {}", e.key, e.value)
                    })?,
                };
                encode_varint((7 << 3) | 1, &mut val_buf);
                val_buf.extend_from_slice(&v.to_le_bytes());
            }
            "bytes" => {
                let raw = preserved_bytes.get(&e.key).ok_or_else(|| {
                    format!(
                        "Cannot write bytes key '{}': original raw bytes are unavailable",
                        e.key
                    )
                })?;
                encode_len_delimited(8, raw, &mut val_buf);
            }
            other => {
                return Err(format!(
                    "Unsupported DataStore type '{other}' for key '{}'",
                    e.key
                ));
            }
        }

        let mut entry_buf = Vec::new();
        if !e.key.is_empty() {
            encode_len_delimited(1, e.key.as_bytes(), &mut entry_buf);
        }
        encode_len_delimited(2, &val_buf, &mut entry_buf);
        encode_len_delimited(1, &entry_buf, &mut out);
    }

    if out.len() as u64 > MAX_KV_FILE_BYTES {
        return Err("Serialized DataStore exceeds 8 MiB limit".to_string());
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Protobuf Wire 读取原语与 Jetpack DataStore 解码
// ---------------------------------------------------------------------------

pub(super) fn read_varint(data: &[u8], pos: &mut usize) -> Option<u64> {
    let mut result = 0u64;
    let mut shift = 0u32;
    loop {
        let b = *data.get(*pos)?;
        *pos += 1;
        if shift >= 64 {
            return None;
        }
        // 第 10 字节（shift == 63）仅允许最低位为 1（b <= 0x01），否则发生 u64 溢出
        if shift == 63 && b > 0x01 {
            return None;
        }
        result |= u64::from(b & 0x7f) << shift;
        if b & 0x80 == 0 {
            return Some(result);
        }
        shift += 7;
    }
}

fn read_tag(data: &[u8], pos: &mut usize) -> Option<(u32, u8)> {
    let key = read_varint(data, pos)?;
    let field_num = u32::try_from(key >> 3).ok()?;
    if field_num == 0 {
        return None;
    }
    Some((field_num, (key & 0x07) as u8))
}

fn read_len_delimited<'a>(data: &'a [u8], pos: &mut usize) -> Option<&'a [u8]> {
    let len = usize::try_from(read_varint(data, pos)?).ok()?;
    let end = pos.checked_add(len)?;
    let slice = data.get(*pos..end)?;
    *pos = end;
    Some(slice)
}

fn skip_proto_field(data: &[u8], pos: &mut usize, wire_type: u8) -> Option<()> {
    match wire_type {
        0 => {
            read_varint(data, pos)?;
        }
        1 => {
            *pos = pos.checked_add(8)?;
            if *pos > data.len() {
                return None;
            }
        }
        2 => {
            read_len_delimited(data, pos)?;
        }
        5 => {
            *pos = pos.checked_add(4)?;
            if *pos > data.len() {
                return None;
            }
        }
        _ => return None,
    }
    Some(())
}

/// 解析 AndroidX `PreferencesProto.StringSet`（repeated string strings = 1）。
fn decode_pref_string_set(data: &[u8]) -> Option<Vec<String>> {
    let mut pos = 0;
    let mut out = Vec::new();
    while pos < data.len() {
        let (field_num, wire_type) = read_tag(data, &mut pos)?;
        if field_num == 1 && wire_type == 2 {
            let slice = read_len_delimited(data, &mut pos)?;
            out.push(std::str::from_utf8(slice).ok()?.to_string());
        } else {
            skip_proto_field(data, &mut pos, wire_type)?;
        }
    }
    Some(out)
}

/// 解析 AndroidX `PreferencesProto.Value` oneof 消息。
fn decode_pref_value(data: &[u8]) -> Option<(String, String)> {
    let mut pos = 0;
    let mut result: Option<(String, String)> = None;
    while pos < data.len() {
        let (field_num, wire_type) = read_tag(data, &mut pos)?;
        match (field_num, wire_type) {
            (1, 0) => {
                let v = read_varint(data, &mut pos)?;
                result = Some(("boolean".to_string(), (v != 0).to_string()));
            }
            (2, 5) => {
                let end = pos.checked_add(4)?;
                let b: [u8; 4] = data.get(pos..end)?.try_into().ok()?;
                pos = end;
                result = Some(("float".to_string(), f32::from_le_bytes(b).to_string()));
            }
            (3, 0) => {
                let v = read_varint(data, &mut pos)? as i32;
                result = Some(("int".to_string(), v.to_string()));
            }
            (4, 0) => {
                let v = read_varint(data, &mut pos)? as i64;
                result = Some(("long".to_string(), v.to_string()));
            }
            (5, 2) => {
                let slice = read_len_delimited(data, &mut pos)?;
                let s = std::str::from_utf8(slice).ok()?.to_string();
                result = Some(("string".to_string(), s));
            }
            (6, 2) => {
                let slice = read_len_delimited(data, &mut pos)?;
                let set = decode_pref_string_set(slice)?;
                let json = serde_json::to_string(&set).unwrap_or_else(|_| "[]".to_string());
                result = Some(("string_set".to_string(), json));
            }
            (7, 1) => {
                let end = pos.checked_add(8)?;
                let b: [u8; 8] = data.get(pos..end)?.try_into().ok()?;
                pos = end;
                result = Some(("double".to_string(), f64::from_le_bytes(b).to_string()));
            }
            (8, 2) => {
                const MAX_DS_BYTES_PREVIEW: usize = 4096;
                let slice = read_len_delimited(data, &mut pos)?;
                let preview_len = slice.len().min(MAX_DS_BYTES_PREVIEW);
                let suffix = if slice.len() > preview_len {
                    " …"
                } else {
                    ""
                };
                result = Some((
                    "bytes".to_string(),
                    format!(
                        "<{} B> {}{}",
                        slice.len(),
                        BASE64.encode(&slice[..preview_len]),
                        suffix
                    ),
                ));
            }
            _ => {
                skip_proto_field(data, &mut pos, wire_type)?;
            }
        }
    }
    result
}

/// 尝试按 AndroidX `PreferencesProto.PreferenceMap` 严格解码。
pub(super) fn try_decode_preferences_datastore(data: &[u8]) -> Option<Vec<KvEntry>> {
    let mut pos = 0;
    let mut entries = Vec::new();
    while pos < data.len() {
        let (field_num, wire_type) = read_tag(data, &mut pos)?;
        if field_num != 1 || wire_type != 2 {
            return None;
        }
        let entry_bytes = read_len_delimited(data, &mut pos)?;
        let mut epos = 0;
        let mut key: Option<String> = None;
        let mut val: Option<(String, String)> = None;
        while epos < entry_bytes.len() {
            let (efield, ewire) = read_tag(entry_bytes, &mut epos)?;
            match (efield, ewire) {
                (1, 2) => {
                    let s = read_len_delimited(entry_bytes, &mut epos)?;
                    key = Some(std::str::from_utf8(s).ok()?.to_string());
                }
                (2, 2) => {
                    let v = read_len_delimited(entry_bytes, &mut epos)?;
                    val = decode_pref_value(v);
                }
                _ => {
                    skip_proto_field(entry_bytes, &mut epos, ewire)?;
                }
            }
        }
        // Proto3 会省略默认值字段 1（空字符串键 `""`），存在有效值时允许回退为空键
        let (vtype, vstr) = val?;
        let k = key.unwrap_or_default();
        entries.push(KvEntry {
            key: k,
            value_type: vtype,
            value: vstr,
        });
    }
    if pos != data.len() {
        return None;
    }
    // 按 Protobuf map 规范采用 last-wins 去重，防止原文件重复键阻断编辑保存
    let mut dedup: std::collections::HashMap<String, KvEntry> =
        std::collections::HashMap::with_capacity(entries.len());
    for entry in entries {
        dedup.insert(entry.key.clone(), entry);
    }
    let mut entries: Vec<KvEntry> = dedup.into_values().collect();
    entries.sort_by_key(|a| a.key.to_ascii_lowercase());
    Some(entries)
}

/// 判断字节序列是否更像是可打印 UTF-8 文本而非二进制消息。
fn looks_like_printable_utf8(slice: &[u8]) -> Option<&str> {
    let s = std::str::from_utf8(slice).ok()?;
    if s.chars()
        .all(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'))
    {
        Some(s)
    } else {
        None
    }
}

/// 递归解码任意 Protobuf Wire Format 载荷为可读 JSON 值（带深度与字段数上限）。
fn decode_proto_wire_to_json(
    data: &[u8],
    depth: usize,
    fields_budget: &mut usize,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    if depth > MAX_PROTO_DEPTH {
        return None;
    }
    let mut pos = 0;
    let mut map = serde_json::Map::new();
    while pos < data.len() {
        if *fields_budget == 0 {
            break;
        }
        let (field_num, wire_type) = read_tag(data, &mut pos)?;
        *fields_budget -= 1;
        let key = format!("#{field_num}");
        let val = match wire_type {
            0 => serde_json::Value::from(read_varint(data, &mut pos)?),
            1 => {
                let end = pos.checked_add(8)?;
                let b: [u8; 8] = data.get(pos..end)?.try_into().ok()?;
                pos = end;
                serde_json::Value::String(format!("0x{:016x}", u64::from_le_bytes(b)))
            }
            5 => {
                let end = pos.checked_add(4)?;
                let b: [u8; 4] = data.get(pos..end)?.try_into().ok()?;
                pos = end;
                serde_json::Value::String(format!("0x{:08x}", u32::from_le_bytes(b)))
            }
            2 => {
                let slice = read_len_delimited(data, &mut pos)?;
                if slice.is_empty() {
                    serde_json::Value::String(String::new())
                } else if let Some(s) = looks_like_printable_utf8(slice) {
                    serde_json::Value::String(s.to_string())
                } else if depth < MAX_PROTO_DEPTH
                    && let Some(nested) = decode_proto_wire_to_json(slice, depth + 1, fields_budget)
                    && !nested.is_empty()
                {
                    serde_json::Value::Object(nested)
                } else {
                    serde_json::Value::String(format!(
                        "<{} B> {}",
                        slice.len(),
                        BASE64.encode(&slice[..slice.len().min(48)])
                    ))
                }
            }
            _ => return None,
        };
        if let Some(existing) = map.get_mut(&key) {
            match existing {
                serde_json::Value::Array(arr) => arr.push(val),
                _ => {
                    let prev = existing.take();
                    *existing = serde_json::Value::Array(vec![prev, val]);
                }
            }
        } else {
            map.insert(key, val);
        }
    }
    if pos != data.len() {
        return None;
    }
    Some(map)
}

/// 将任意 Protobuf Wire Format 载荷解码为扁平 `KvEntry` 列表。
fn decode_proto_wire_entries(data: &[u8]) -> Result<Vec<KvEntry>, String> {
    let mut pos = 0;
    let mut budget = MAX_PROTO_FIELDS;
    let mut entries = Vec::new();
    while pos < data.len() && budget > 0 {
        let (field_num, wire_type) =
            read_tag(data, &mut pos).ok_or_else(|| "Invalid Protobuf wire tag".to_string())?;
        budget -= 1;
        let key = format!("field #{field_num}");
        let (vtype, value) = match wire_type {
            0 => {
                let v = read_varint(data, &mut pos)
                    .ok_or_else(|| "Truncated Protobuf varint".to_string())?;
                ("varint".to_string(), v.to_string())
            }
            1 => {
                let end = pos
                    .checked_add(8)
                    .ok_or_else(|| "Truncated Protobuf fixed64".to_string())?;
                let b: [u8; 8] = data
                    .get(pos..end)
                    .ok_or_else(|| "Truncated Protobuf fixed64".to_string())?
                    .try_into()
                    .unwrap_or([0u8; 8]);
                pos = end;
                (
                    "fixed64".to_string(),
                    format!(
                        "{} (0x{:016x})",
                        u64::from_le_bytes(b),
                        u64::from_le_bytes(b)
                    ),
                )
            }
            5 => {
                let end = pos
                    .checked_add(4)
                    .ok_or_else(|| "Truncated Protobuf fixed32".to_string())?;
                let b: [u8; 4] = data
                    .get(pos..end)
                    .ok_or_else(|| "Truncated Protobuf fixed32".to_string())?
                    .try_into()
                    .unwrap_or([0u8; 4]);
                pos = end;
                (
                    "fixed32".to_string(),
                    format!(
                        "{} (0x{:08x})",
                        u32::from_le_bytes(b),
                        u32::from_le_bytes(b)
                    ),
                )
            }
            2 => {
                let slice = read_len_delimited(data, &mut pos)
                    .ok_or_else(|| "Truncated Protobuf length-delimited field".to_string())?;
                if slice.is_empty() {
                    ("bytes".to_string(), String::new())
                } else if let Some(s) = looks_like_printable_utf8(slice) {
                    ("string".to_string(), s.to_string())
                } else {
                    let mut sub_budget = budget;
                    let nested_opt = decode_proto_wire_to_json(slice, 1, &mut sub_budget);
                    // 无论嵌套探测成功或失败，都将已消耗预算同步扣回外层，防止畸形输入反复白嫖预算放大
                    budget = sub_budget;
                    if let Some(nested) = nested_opt
                        && !nested.is_empty()
                    {
                        (
                            "message".to_string(),
                            serde_json::to_string_pretty(&nested).unwrap_or_default(),
                        )
                    } else {
                        let preview_len = slice.len().min(4096);
                        let suffix = if slice.len() > preview_len {
                            " …"
                        } else {
                            ""
                        };
                        (
                            "bytes".to_string(),
                            format!(
                                "<{} B> {}{}",
                                slice.len(),
                                BASE64.encode(&slice[..preview_len]),
                                suffix
                            ),
                        )
                    }
                }
            }
            other => {
                return Err(format!("Unsupported Protobuf wire type: {other}"));
            }
        };
        entries.push(KvEntry {
            key,
            value_type: vtype,
            value,
        });
    }
    Ok(entries)
}

/// 解析 Jetpack DataStore 文件（`.preferences_pb` 精确解码 + 自定义 `.pb` 通用 Proto Wire 回退）。
/// 返回 `(detected_schema, entries)`，其中 `detected_schema` 为 `"preferences_datastore"` 或 `"proto_wire"`。
pub fn parse_datastore_bytes(
    bytes: &[u8],
    file_name: &str,
) -> Result<(String, Vec<KvEntry>), String> {
    if bytes.len() as u64 > MAX_KV_FILE_BYTES {
        return Err("DataStore file exceeds 8 MiB limit".to_string());
    }
    let is_prefs_ext = file_name.to_ascii_lowercase().ends_with(".preferences_pb");
    if bytes.is_empty() {
        return Ok((
            if is_prefs_ext {
                "preferences_datastore"
            } else {
                "proto_wire"
            }
            .to_string(),
            Vec::new(),
        ));
    }

    if let Some(entries) = try_decode_preferences_datastore(bytes)
        && (is_prefs_ext || !entries.is_empty())
    {
        return Ok(("preferences_datastore".to_string(), entries));
    }

    let entries = decode_proto_wire_entries(bytes)?;
    Ok(("proto_wire".to_string(), entries))
}
