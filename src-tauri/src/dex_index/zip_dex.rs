//! ZIP / AAB 中央目录读取、DEX 条目筛选排序与 DEX 二进制结构解析。

use super::*;

/// 判断 ZIP 条目路径是否为 APK（`classes*.dex`）或 AAB（`*/dex/classes*.dex`）中的有效 DEX。
pub(crate) fn is_dex_entry_name(name: &str) -> bool {
    let file_name = if let Some(rest) = name.rsplit_once("/dex/").map(|(_, f)| f) {
        rest
    } else if !name.contains('/') {
        name
    } else {
        return false;
    };
    let Some(mid) = file_name
        .strip_prefix("classes")
        .and_then(|s| s.strip_suffix(".dex"))
    else {
        return false;
    };
    mid.is_empty() || mid.bytes().all(|b| b.is_ascii_digit())
}

// ============================================================================
// 纯 Rust 轻量 ZIP 中央目录解析（支持 STORED / DEFLATE 与 ZIP64）
// ============================================================================

pub(super) fn read_u16_le(buf: &[u8], off: usize) -> Option<u16> {
    let b = buf.get(off..off + 2)?;
    Some(u16::from_le_bytes([b[0], b[1]]))
}

pub(super) fn read_u32_le(buf: &[u8], off: usize) -> Option<u32> {
    let b = buf.get(off..off + 4)?;
    Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

pub(super) fn read_u64_le(buf: &[u8], off: usize) -> Option<u64> {
    let b = buf.get(off..off + 8)?;
    Some(u64::from_le_bytes([
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
    ]))
}

/// 读取 ZIP 中央目录并提取所有 `classes*.dex` 条目元数据。
pub(super) fn read_zip_dex_entries(
    file: &mut File,
    file_len: u64,
) -> Result<Vec<ZipDexEntry>, String> {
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

    // 若 EOCD 填入哨兵值，尝试回溯读取 ZIP64 EOCD Locator / Record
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

    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos + 46 <= cd.len() {
        if &cd[pos..pos + 4] != b"PK\x01\x02" {
            break;
        }
        let method = read_u16_le(&cd, pos + 10).unwrap_or(0);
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

        // 解析可选 ZIP64 extra field (header id 0x0001)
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

        if is_dex_entry_name(&name) {
            if out.len() >= MAX_DEX_FILES {
                return Err(format!(
                    "Archive exceeds maximum of {MAX_DEX_FILES} DEX files"
                ));
            }
            out.push(ZipDexEntry {
                name,
                method,
                compressed_size: comp_size,
                uncompressed_size: uncomp_size,
                local_header_offset: local_off,
            });
        }
        pos = next_pos;
    }

    out.sort_by(|a, b| dex_entry_sort_key(&a.name).cmp(&dex_entry_sort_key(&b.name)));
    Ok(out)
}

/// 规范化 DEX 条目展示名：APK 与 AAB `base` 模块保留文件名，其余动态模块保留 `<module>/classes*.dex` 防重名冲突。
pub(crate) fn normalize_dex_display_name(entry_name: &str) -> String {
    if let Some((module_dir, file)) = entry_name.rsplit_once("/dex/") {
        if module_dir == "base" {
            file.to_string()
        } else {
            format!("{module_dir}/{file}")
        }
    } else {
        entry_name
            .rsplit('/')
            .next()
            .unwrap_or(entry_name)
            .to_string()
    }
}

/// 生成 DEX 条目自然序排序键（保证 `classes.dex` < `classes2.dex` < `classes10.dex`）。
pub(crate) fn dex_entry_sort_key(name: &str) -> (&str, u32, &str) {
    let (prefix, file) = match name.rsplit_once('/') {
        Some((dir, f)) => (dir, f),
        None => ("", name),
    };
    let num = file
        .strip_prefix("classes")
        .and_then(|s| s.strip_suffix(".dex"))
        .map(|mid| {
            if mid.is_empty() {
                1u32
            } else {
                mid.parse::<u32>().unwrap_or(u32::MAX)
            }
        })
        .unwrap_or(u32::MAX);
    (prefix, num, name)
}

/// 按严格字节上限解压提取单个 ZIP 条目（支持 STORED 0 与 DEFLATE 8）。
pub(super) fn extract_zip_entry(
    file: &mut File,
    file_len: u64,
    entry: &ZipDexEntry,
    max_bytes: u64,
) -> Result<Vec<u8>, String> {
    if entry.uncompressed_size > max_bytes {
        return Err(format!(
            "DEX entry '{}' exceeds size limit ({} bytes)",
            entry.name, entry.uncompressed_size
        ));
    }
    if entry.local_header_offset.saturating_add(30) > file_len {
        return Err(format!("Invalid local header offset for '{}'", entry.name));
    }
    file.seek(SeekFrom::Start(entry.local_header_offset))
        .map_err(|e| format!("Failed to seek ZIP entry '{}': {e}", entry.name))?;
    let mut lh = [0u8; 30];
    file.read_exact(&mut lh)
        .map_err(|e| format!("Failed to read ZIP local header '{}': {e}", entry.name))?;
    if &lh[0..4] != b"PK\x03\x04" {
        return Err(format!(
            "Invalid ZIP local header signature for '{}'",
            entry.name
        ));
    }
    let name_len = read_u16_le(&lh, 26).unwrap_or(0) as u64;
    let extra_len = read_u16_le(&lh, 28).unwrap_or(0) as u64;
    let data_offset = entry
        .local_header_offset
        .saturating_add(30)
        .saturating_add(name_len)
        .saturating_add(extra_len);
    if data_offset.saturating_add(entry.compressed_size) > file_len {
        return Err(format!("Corrupt ZIP data bounds for '{}'", entry.name));
    }
    file.seek(SeekFrom::Start(data_offset))
        .map_err(|e| format!("Failed to seek ZIP data '{}': {e}", entry.name))?;

    let read_cap = max_bytes.saturating_add(1);
    let mut out = Vec::with_capacity(entry.uncompressed_size.min(16 * 1024 * 1024) as usize);
    match entry.method {
        0 => {
            if entry.compressed_size > max_bytes {
                return Err(format!("DEX entry '{}' exceeds size limit", entry.name));
            }
            file.take(entry.compressed_size.min(max_bytes + 1))
                .read_to_end(&mut out)
                .map_err(|e| format!("Failed to read stored DEX '{}': {e}", entry.name))?;
        }
        8 => {
            let limited_src = file.take(entry.compressed_size);
            let mut decoder = DeflateDecoder::new(limited_src).take(read_cap);
            decoder
                .read_to_end(&mut out)
                .map_err(|e| format!("Failed to decompress DEX '{}': {e}", entry.name))?;
        }
        other => {
            return Err(format!(
                "Unsupported ZIP compression method {other} for '{}'",
                entry.name
            ));
        }
    }

    if out.len() as u64 > max_bytes {
        return Err(format!(
            "Decompressed DEX '{}' exceeds {} MiB limit",
            entry.name,
            max_bytes / (1024 * 1024)
        ));
    }
    Ok(out)
}

// ============================================================================
// DEX 字节码符号表解析器（Header + String/Type/Proto/Field/Method/ClassDef）
// ============================================================================

/// 解码 ULEB128 无符号变长整数（最多 5 字节），同时返回新游标位置。
pub(super) fn read_uleb128(data: &[u8], pos: &mut usize) -> Option<u32> {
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

/// 解析 DEX MUTF-8 字符串表中的单个字符串项（受 `MAX_DEX_STRING_BYTES` 上限保护）。
pub(super) fn read_dex_string(data: &[u8], str_data_off: usize) -> Option<String> {
    let mut pos = str_data_off;
    let _utf16_len = read_uleb128(data, &mut pos)?;
    let start = pos;
    let limit = start.saturating_add(MAX_DEX_STRING_BYTES).min(data.len());
    while pos < limit && data[pos] != 0 {
        pos += 1;
    }
    if pos == limit && (pos >= data.len() || data[pos] != 0) {
        return None;
    }
    let slice = &data[start..pos];
    if let Ok(s) = std::str::from_utf8(slice) {
        return Some(s.to_string());
    }
    // 非标准 UTF-8 的 MUTF-8 序列回退为 lossy 替换字符
    Some(String::from_utf8_lossy(slice).into_owned())
}

/// 将 JVM/DEX 类型描述符（如 `Ljava/lang/String;`、`[I`、`[[Lcom/foo/Bar;`）转换为可读 Java 类型名。
pub fn descriptor_to_java_type(desc: &str) -> String {
    let mut dims = 0usize;
    let mut rest = desc;
    while let Some(r) = rest.strip_prefix('[') {
        dims += 1;
        rest = r;
    }
    let base = if let Some(inner) = rest.strip_prefix('L').and_then(|s| s.strip_suffix(';')) {
        inner.replace('/', ".")
    } else {
        match rest {
            "V" => "void",
            "Z" => "boolean",
            "B" => "byte",
            "S" => "short",
            "C" => "char",
            "I" => "int",
            "J" => "long",
            "F" => "float",
            "D" => "double",
            other => other,
        }
        .to_string()
    };
    if dims == 0 {
        base
    } else {
        let mut s = base;
        for _ in 0..dims {
            s.push_str("[]");
        }
        s
    }
}

/// 在字符串驻留池中复用或插入 `Arc<str>`，大幅降低百万级类型引用时的堆分配开销。
#[inline]
pub(super) fn intern_type(interner: &mut HashMap<String, Arc<str>>, name: String) -> Arc<str> {
    if let Some(existing) = interner.get(name.as_str()) {
        return Arc::clone(existing);
    }
    let arc: Arc<str> = Arc::from(name.as_str());
    interner.insert(name, Arc::clone(&arc));
    arc
}

/// 仅从 DEX 头部 112 字节快速读取引用计数与体积统计（供对比 APK 或预览使用，无需解析类成员）。
pub(crate) fn read_dex_header_stat(
    data: &[u8],
    dex_name: String,
    raw_size: u64,
    compressed_size: u64,
) -> Option<ApkDexFileStat> {
    if data.len() < DEX_HEADER_SIZE || &data[0..4] != DEX_MAGIC_PREFIX || data[7] != 0 {
        return None;
    }
    if read_u32_le(data, 0x28)? != DEX_ENDIAN_CONSTANT {
        return None;
    }
    Some(ApkDexFileStat {
        dex_name,
        raw_size,
        compressed_size,
        string_ids: read_u32_le(data, 0x38)?,
        type_ids: read_u32_le(data, 0x40)?,
        proto_ids: read_u32_le(data, 0x48)?,
        field_ids: read_u32_le(data, 0x50)?,
        method_ids: read_u32_le(data, 0x58)?,
        class_defs: read_u32_le(data, 0x60)?,
        defined_methods: 0,
        defined_fields: 0,
    })
}

/// 解析单个 DEX 字节缓冲并追加其所有类定义至 `out_classes`，同时返回该 DEX 头部 64K 统计。
pub(super) fn parse_single_dex(
    data: &[u8],
    compressed_size: u64,
    dex_name: Arc<str>,
    type_interner: &mut HashMap<String, Arc<str>>,
    out_classes: &mut Vec<IndexedClass>,
    total_members: &mut usize,
) -> Result<ApkDexFileStat, String> {
    if data.len() < DEX_HEADER_SIZE {
        return Err(format!("Invalid DEX '{dex_name}': file too short"));
    }
    if &data[0..4] != DEX_MAGIC_PREFIX || data[7] != 0 {
        return Err(format!("Invalid DEX '{dex_name}': bad magic bytes"));
    }
    let endian = read_u32_le(data, 0x28).unwrap_or(0);
    if endian != DEX_ENDIAN_CONSTANT {
        return Err(format!("Invalid DEX '{dex_name}': unsupported endianness"));
    }

    let string_ids_size = read_u32_le(data, 0x38).unwrap_or(0) as usize;
    let string_ids_off = read_u32_le(data, 0x3C).unwrap_or(0) as usize;
    let type_ids_size = read_u32_le(data, 0x40).unwrap_or(0) as usize;
    let type_ids_off = read_u32_le(data, 0x44).unwrap_or(0) as usize;
    let proto_ids_size = read_u32_le(data, 0x48).unwrap_or(0) as usize;
    let proto_ids_off = read_u32_le(data, 0x4C).unwrap_or(0) as usize;
    let field_ids_size = read_u32_le(data, 0x50).unwrap_or(0) as usize;
    let field_ids_off = read_u32_le(data, 0x54).unwrap_or(0) as usize;
    let method_ids_size = read_u32_le(data, 0x58).unwrap_or(0) as usize;
    let method_ids_off = read_u32_le(data, 0x5C).unwrap_or(0) as usize;
    let class_defs_size = read_u32_le(data, 0x60).unwrap_or(0) as usize;
    let class_defs_off = read_u32_le(data, 0x64).unwrap_or(0) as usize;

    let get_string = |idx: u32| -> Option<String> {
        let i = idx as usize;
        if i >= string_ids_size {
            return None;
        }
        let off = string_ids_off.checked_add(i.checked_mul(4)?)?;
        let str_data_off = read_u32_le(data, off)? as usize;
        read_dex_string(data, str_data_off)
    };

    let unknown_type: Arc<str> = intern_type(type_interner, "?".to_string());
    let void_type: Arc<str> = intern_type(type_interner, "void".to_string());

    // 预解析 type_ids 为驻留共享的 Arc<str> Java 类型名，显著降低大型 APK 内存占用与分配次数
    let mut types: Vec<Arc<str>> = Vec::with_capacity(type_ids_size.min(131_072));
    for i in 0..type_ids_size {
        let off = type_ids_off
            .checked_add(i * 4)
            .ok_or_else(|| format!("Invalid DEX '{dex_name}': type_ids overflow"))?;
        let desc_idx = read_u32_le(data, off)
            .ok_or_else(|| format!("Invalid DEX '{dex_name}': type_ids out of bounds"))?;
        let java_type = get_string(desc_idx)
            .map(|d| descriptor_to_java_type(&d))
            .unwrap_or_default();
        types.push(intern_type(type_interner, java_type));
    }

    let get_type = |idx: u32| -> Option<Arc<str>> {
        if idx == NO_INDEX {
            return None;
        }
        types.get(idx as usize).cloned()
    };

    let get_proto = |idx: u32| -> Option<(Arc<str>, Vec<Arc<str>>)> {
        let i = idx as usize;
        if i >= proto_ids_size {
            return None;
        }
        let off = proto_ids_off.checked_add(i.checked_mul(12)?)?;
        let ret_idx = read_u32_le(data, off + 4)?;
        let params_off = read_u32_le(data, off + 8)? as usize;
        let ret_type = get_type(ret_idx).unwrap_or_else(|| Arc::clone(&void_type));
        let mut params = Vec::new();
        if params_off != 0 {
            let count = read_u32_le(data, params_off)? as usize;
            let list_start = params_off.checked_add(4)?;
            let bounded = count.min(256);
            for p in 0..bounded {
                let type_idx = read_u16_le(data, list_start.checked_add(p * 2)?)? as u32;
                params.push(get_type(type_idx).unwrap_or_else(|| Arc::clone(&unknown_type)));
            }
        }
        Some((ret_type, params))
    };

    let get_field = |idx: u32| -> Option<(String, Arc<str>)> {
        let i = idx as usize;
        if i >= field_ids_size {
            return None;
        }
        let off = field_ids_off.checked_add(i.checked_mul(8)?)?;
        let type_idx = read_u16_le(data, off + 2)? as u32;
        let name_idx = read_u32_le(data, off + 4)?;
        Some((
            get_string(name_idx)?,
            get_type(type_idx).unwrap_or_else(|| Arc::clone(&unknown_type)),
        ))
    };

    let get_method = |idx: u32| -> Option<(String, Arc<str>, Vec<Arc<str>>)> {
        let i = idx as usize;
        if i >= method_ids_size {
            return None;
        }
        let off = method_ids_off.checked_add(i.checked_mul(8)?)?;
        let proto_idx = read_u16_le(data, off + 2)? as u32;
        let name_idx = read_u32_le(data, off + 4)?;
        let name = get_string(name_idx)?;
        let (ret_type, params) =
            get_proto(proto_idx).unwrap_or_else(|| (Arc::clone(&void_type), Vec::new()));
        Some((name, ret_type, params))
    };

    let start_total_members = out_classes.len();
    out_classes.reserve(class_defs_size.min(65_536));
    for i in 0..class_defs_size {
        let off = class_defs_off
            .checked_add(i * 32)
            .ok_or_else(|| format!("Invalid DEX '{dex_name}': class_defs overflow"))?;
        if off + 32 > data.len() {
            return Err(format!("Invalid DEX '{dex_name}': class_defs truncated"));
        }
        let class_idx = read_u32_le(data, off).unwrap_or(NO_INDEX);
        let access_flags = read_u32_le(data, off + 4).unwrap_or(0);
        let superclass_idx = read_u32_le(data, off + 8).unwrap_or(NO_INDEX);
        let interfaces_off = read_u32_le(data, off + 12).unwrap_or(0) as usize;
        let source_file_idx = read_u32_le(data, off + 16).unwrap_or(NO_INDEX);
        let class_data_off = read_u32_le(data, off + 24).unwrap_or(0) as usize;

        let Some(class_name) = get_type(class_idx) else {
            continue;
        };
        let (package_name, simple_name) = split_fqcn(&class_name);
        let superclass = get_type(superclass_idx);
        let source_file = if source_file_idx == NO_INDEX {
            None
        } else {
            get_string(source_file_idx)
        };

        let mut interfaces = Vec::new();
        if interfaces_off != 0
            && let Some(count) = read_u32_le(data, interfaces_off)
        {
            let bounded = (count as usize).min(256);
            for k in 0..bounded {
                if let Some(t_idx) = read_u16_le(data, interfaces_off + 4 + k * 2)
                    && let Some(iface) = get_type(t_idx as u32)
                {
                    interfaces.push(iface);
                }
            }
        }

        let mut fields = Vec::new();
        let mut methods = Vec::new();
        if class_data_off != 0 && class_data_off < data.len() {
            let mut pos = class_data_off;
            if let (Some(sf_sz), Some(if_sz), Some(dm_sz), Some(vm_sz)) = (
                read_uleb128(data, &mut pos),
                read_uleb128(data, &mut pos),
                read_uleb128(data, &mut pos),
                read_uleb128(data, &mut pos),
            ) {
                let sf_sz = sf_sz.min(MAX_CLASS_MEMBERS);
                let if_sz = if_sz.min(MAX_CLASS_MEMBERS);
                let dm_sz = dm_sz.min(MAX_CLASS_MEMBERS);
                let vm_sz = vm_sz.min(MAX_CLASS_MEMBERS);

                let mut field_idx = 0u32;
                for _ in 0..sf_sz {
                    let (Some(diff), Some(flags)) =
                        (read_uleb128(data, &mut pos), read_uleb128(data, &mut pos))
                    else {
                        break;
                    };
                    field_idx = field_idx.wrapping_add(diff);
                    if let Some((name, field_type)) = get_field(field_idx) {
                        fields.push(IndexedField {
                            name,
                            field_type,
                            access_flags: flags,
                            is_static: true,
                        });
                    }
                }
                field_idx = 0;
                for _ in 0..if_sz {
                    let (Some(diff), Some(flags)) =
                        (read_uleb128(data, &mut pos), read_uleb128(data, &mut pos))
                    else {
                        break;
                    };
                    field_idx = field_idx.wrapping_add(diff);
                    if let Some((name, field_type)) = get_field(field_idx) {
                        fields.push(IndexedField {
                            name,
                            field_type,
                            access_flags: flags,
                            is_static: false,
                        });
                    }
                }

                let mut method_idx = 0u32;
                for _ in 0..dm_sz {
                    let (Some(diff), Some(flags), Some(code_off)) = (
                        read_uleb128(data, &mut pos),
                        read_uleb128(data, &mut pos),
                        read_uleb128(data, &mut pos),
                    ) else {
                        break;
                    };
                    method_idx = method_idx.wrapping_add(diff);
                    if let Some((name, return_type, params)) = get_method(method_idx) {
                        methods.push(IndexedMethod {
                            name,
                            return_type,
                            params,
                            access_flags: flags,
                            is_direct: true,
                            has_code: code_off != 0,
                        });
                    }
                }
                method_idx = 0;
                for _ in 0..vm_sz {
                    let (Some(diff), Some(flags), Some(code_off)) = (
                        read_uleb128(data, &mut pos),
                        read_uleb128(data, &mut pos),
                        read_uleb128(data, &mut pos),
                    ) else {
                        break;
                    };
                    method_idx = method_idx.wrapping_add(diff);
                    if let Some((name, return_type, params)) = get_method(method_idx) {
                        methods.push(IndexedMethod {
                            name,
                            return_type,
                            params,
                            access_flags: flags,
                            is_direct: false,
                            has_code: code_off != 0,
                        });
                    }
                }
            }
        }

        let new_members = fields.len().saturating_add(methods.len());
        *total_members = total_members.saturating_add(new_members);
        if *total_members > MAX_TOTAL_MEMBERS {
            return Err(format!(
                "Invalid DEX '{dex_name}': total class member count exceeds {MAX_TOTAL_MEMBERS} limit"
            ));
        }

        out_classes.push(IndexedClass {
            class_name: class_name.to_string(),
            simple_name,
            package_name,
            dex_name: Arc::clone(&dex_name),
            source_file,
            access_flags,
            superclass,
            interfaces,
            fields,
            methods,
        });
    }

    let mut defined_methods = 0usize;
    let mut defined_fields = 0usize;
    for cls in &out_classes[start_total_members..] {
        defined_methods += cls.methods.len();
        defined_fields += cls.fields.len();
    }

    Ok(ApkDexFileStat {
        dex_name: dex_name.to_string(),
        raw_size: data.len() as u64,
        compressed_size,
        string_ids: string_ids_size as u32,
        type_ids: type_ids_size as u32,
        proto_ids: proto_ids_size as u32,
        field_ids: field_ids_size as u32,
        method_ids: method_ids_size as u32,
        class_defs: class_defs_size as u32,
        defined_methods,
        defined_fields,
    })
}
