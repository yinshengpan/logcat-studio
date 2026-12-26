//! Android `SharedPreferences` XML 解析与序列化子模块。

use super::*;

/// 读取 `quick-xml` 属性值并按 XML 实体规则解码。
fn xml_attr_string(e: &quick_xml::events::BytesStart<'_>, attr_name: &[u8]) -> Option<String> {
    for attr in e.attributes().flatten() {
        if attr.key.as_ref() == attr_name {
            return attr.unescape_value().ok().map(|v| v.into_owned());
        }
    }
    None
}

/// 解析 Android `SharedPreferences` XML 文件字节流。
pub fn parse_shared_prefs_xml(bytes: &[u8]) -> Result<Vec<KvEntry>, String> {
    if bytes.len() as u64 > MAX_KV_FILE_BYTES {
        return Err("SharedPreferences XML exceeds 8 MiB limit".to_string());
    }
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(Vec::new());
    }

    let mut reader = Reader::from_reader(bytes);
    reader.config_mut().trim_text(false);
    let mut buf = Vec::new();
    let mut entries = Vec::new();

    let mut cur_string_key: Option<String> = None;
    let mut cur_string_val = String::new();
    let mut cur_set_key: Option<String> = None;
    let mut cur_set_items: Vec<String> = Vec::new();
    let mut in_set_item = false;
    let mut cur_set_item = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let tag = e.name();
                match tag.as_ref() {
                    b"string" => {
                        if cur_set_key.is_some() {
                            in_set_item = true;
                            cur_set_item.clear();
                        } else {
                            cur_string_key = xml_attr_string(e, b"name");
                            cur_string_val.clear();
                        }
                    }
                    b"set" => {
                        cur_set_key = xml_attr_string(e, b"name");
                        cur_set_items.clear();
                    }
                    b"int" | b"long" | b"float" | b"boolean" => {
                        if let Some(key) = xml_attr_string(e, b"name") {
                            let val = xml_attr_string(e, b"value").unwrap_or_default();
                            entries.push(KvEntry {
                                key,
                                value_type: String::from_utf8_lossy(tag.as_ref()).into_owned(),
                                value: val,
                            });
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let tag = e.name();
                match tag.as_ref() {
                    b"string" => {
                        if cur_set_key.is_some() {
                            cur_set_items.push(String::new());
                        } else if let Some(key) = xml_attr_string(e, b"name") {
                            entries.push(KvEntry {
                                key,
                                value_type: "string".to_string(),
                                value: String::new(),
                            });
                        }
                    }
                    b"set" => {
                        if let Some(key) = xml_attr_string(e, b"name") {
                            entries.push(KvEntry {
                                key,
                                value_type: "string_set".to_string(),
                                value: "[]".to_string(),
                            });
                        }
                    }
                    b"int" | b"long" | b"float" | b"boolean" => {
                        if let Some(key) = xml_attr_string(e, b"name") {
                            let val = xml_attr_string(e, b"value").unwrap_or_default();
                            entries.push(KvEntry {
                                key,
                                value_type: String::from_utf8_lossy(tag.as_ref()).into_owned(),
                                value: val,
                            });
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                let text = e
                    .unescape()
                    .map(|v| v.into_owned())
                    .unwrap_or_else(|_| String::from_utf8_lossy(e.as_ref()).into_owned());
                if in_set_item {
                    cur_set_item.push_str(&text);
                } else if cur_string_key.is_some() {
                    cur_string_val.push_str(&text);
                }
            }
            Ok(Event::CData(e)) => {
                let text = String::from_utf8_lossy(e.as_ref());
                if in_set_item {
                    cur_set_item.push_str(&text);
                } else if cur_string_key.is_some() {
                    cur_string_val.push_str(&text);
                }
            }
            Ok(Event::End(ref e)) => match e.name().as_ref() {
                b"string" => {
                    if in_set_item {
                        cur_set_items.push(std::mem::take(&mut cur_set_item));
                        in_set_item = false;
                    } else if let Some(key) = cur_string_key.take() {
                        entries.push(KvEntry {
                            key,
                            value_type: "string".to_string(),
                            value: std::mem::take(&mut cur_string_val),
                        });
                    }
                }
                b"set" => {
                    if let Some(key) = cur_set_key.take() {
                        let json = serde_json::to_string(&cur_set_items)
                            .unwrap_or_else(|_| "[]".to_string());
                        entries.push(KvEntry {
                            key,
                            value_type: "string_set".to_string(),
                            value: json,
                        });
                        cur_set_items.clear();
                    }
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("Failed to parse SharedPreferences XML: {e}")),
            _ => {}
        }
        buf.clear();
    }

    // 按 last-wins 语义对重复键去重，保留最后出现的项，避免原文件含重复键时后续编辑保存报 Duplicate key
    let mut dedup: std::collections::HashMap<String, KvEntry> =
        std::collections::HashMap::with_capacity(entries.len());
    for entry in entries {
        dedup.insert(entry.key.clone(), entry);
    }
    let mut entries: Vec<KvEntry> = dedup.into_values().collect();
    entries.sort_by_key(|a| a.key.to_ascii_lowercase());
    Ok(entries)
}

/// 判断 `SharedPreferences` 条目是否包含 AndroidX `EncryptedSharedPreferences` 加密元数据键。
pub fn is_encrypted_shared_prefs(entries: &[KvEntry]) -> bool {
    entries.iter().any(|e| {
        e.key
            .starts_with("__androidx_security_crypto_encrypted_prefs_")
    })
}

/// 校验字符串仅包含 XML 1.0 合法字符（拒绝会导致 Android `XmlPullParser` 解析崩溃的控制字符与非字符）。
fn validate_xml10_str(input: &str, label: &str) -> Result<(), String> {
    for ch in input.chars() {
        let code = ch as u32;
        let illegal = code <= 0x08
            || code == 0x0B
            || code == 0x0C
            || (0x0E..=0x1F).contains(&code)
            || code == 0xFFFE
            || code == 0xFFFF;
        if illegal {
            return Err(format!(
                "{label} contains illegal XML 1.0 character (U+{code:04X})"
            ));
        }
    }
    Ok(())
}

/// 按 Android `SharedPreferences` / Java 规范格式化 `f32`（支持有限值与 `NaN` / `Infinity` / `-Infinity`）。
fn format_java_float(v: f32) -> String {
    if v.is_nan() {
        "NaN".to_string()
    } else if v.is_infinite() {
        if v.is_sign_positive() {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        }
    } else {
        v.to_string()
    }
}

fn escape_xml_attr(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\n' => out.push_str("&#10;"),
            '\r' => out.push_str("&#13;"),
            '\t' => out.push_str("&#9;"),
            _ => out.push(ch),
        }
    }
    out
}

fn escape_xml_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\r' => out.push_str("&#13;"),
            _ => out.push(ch),
        }
    }
    out
}

/// 将 `KvEntry` 列表无损序列化为 Android `SharedPreferences` XML（校验键唯一、类型合法与加密锁定）。
pub fn serialize_shared_prefs_xml(entries: &[KvEntry]) -> Result<Vec<u8>, String> {
    if is_encrypted_shared_prefs(entries) {
        return Err("EncryptedSharedPreferences cannot be edited".to_string());
    }
    let mut seen = std::collections::HashSet::with_capacity(entries.len());
    let mut sorted: Vec<&KvEntry> = Vec::with_capacity(entries.len());
    for e in entries {
        if !seen.insert(e.key.as_str()) {
            return Err(format!("Duplicate key: {}", e.key));
        }
        sorted.push(e);
    }
    sorted.sort_by_key(|a| a.key.to_ascii_lowercase());

    let mut xml = String::from("<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n");
    if sorted.is_empty() {
        xml.push_str("<map />\n");
    } else {
        xml.push_str("<map>\n");
        for e in sorted {
            validate_xml10_str(&e.key, "Key")?;
            let name = escape_xml_attr(&e.key);
            match e.value_type.as_str() {
                "string" => {
                    validate_xml10_str(&e.value, &format!("Value for key '{}'", e.key))?;
                    xml.push_str(&format!(
                        "    <string name=\"{name}\">{}</string>\n",
                        escape_xml_text(&e.value)
                    ));
                }
                "int" => {
                    let v: i32 = e.value.trim().parse().map_err(|_| {
                        format!("Invalid int value for key '{}': {}", e.key, e.value)
                    })?;
                    xml.push_str(&format!("    <int name=\"{name}\" value=\"{v}\" />\n"));
                }
                "long" => {
                    let v: i64 = e.value.trim().parse().map_err(|_| {
                        format!("Invalid long value for key '{}': {}", e.key, e.value)
                    })?;
                    xml.push_str(&format!("    <long name=\"{name}\" value=\"{v}\" />\n"));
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
                    let formatted = format_java_float(v);
                    xml.push_str(&format!(
                        "    <float name=\"{name}\" value=\"{formatted}\" />\n"
                    ));
                }
                "boolean" => {
                    let v = match e.value.trim() {
                        "true" => "true",
                        "false" => "false",
                        _ => {
                            return Err(format!(
                                "Invalid boolean value for key '{}': {}",
                                e.key, e.value
                            ));
                        }
                    };
                    xml.push_str(&format!("    <boolean name=\"{name}\" value=\"{v}\" />\n"));
                }
                "string_set" => {
                    let items: Vec<String> = serde_json::from_str(&e.value).map_err(|_| {
                        format!(
                            "Invalid string_set JSON array for key '{}': {}",
                            e.key, e.value
                        )
                    })?;
                    if items.is_empty() {
                        xml.push_str(&format!("    <set name=\"{name}\" />\n"));
                    } else {
                        xml.push_str(&format!("    <set name=\"{name}\">\n"));
                        for item in items {
                            validate_xml10_str(
                                &item,
                                &format!("StringSet item for key '{}'", e.key),
                            )?;
                            xml.push_str(&format!(
                                "        <string>{}</string>\n",
                                escape_xml_text(&item)
                            ));
                        }
                        xml.push_str("    </set>\n");
                    }
                }
                other => {
                    return Err(format!(
                        "Unsupported SharedPreferences type '{other}' for key '{}'",
                        e.key
                    ));
                }
            }
        }
        xml.push_str("</map>\n");
    }

    let bytes = xml.into_bytes();
    if bytes.len() as u64 > MAX_KV_FILE_BYTES {
        return Err("Serialized SharedPreferences XML exceeds 8 MiB limit".to_string());
    }
    Ok(bytes)
}
