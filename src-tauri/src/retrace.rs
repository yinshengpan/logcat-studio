//! R8 / ProGuard `mapping.txt` 映射文件解析与混淆堆栈还原（Retrace）模块。
//!
//! 同时支持两种后端：
//! - 内存后端（`parse_mapping`）：适合小文本与单元测试；
//! - 流式索引后端（`index_mapping_file`）：仅扫描顶层类声明记录字节偏移区间，
//!   Retrace 时按需 `seek` 读取单个类的成员区块并有界缓存（512 类），轻松支持 363 MB～2 GiB 大文件。

use regex::Regex;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::SystemTime;

/// 按需解析索引后端的内存类缓存上限（超出时按 LRU 淘汰最久未用条目，避免反复整表抖动）。
const MAX_CACHED_CLASSES: usize = 512;
/// 单个类成员区块读取字节上限（32 MiB），防止畸形文件触发 OOM。
const MAX_SINGLE_CLASS_SECTION_BYTES: u64 = 32 * 1024 * 1024;
/// 流式建索引时的 `BufReader` 缓冲大小（256 KiB）。
const INDEX_READ_BUF_BYTES: usize = 256 * 1024;
/// 流式建索引单行字节上限（1 MiB），防止 2 GiB 无换行二进制文件触发 OOM。
const MAX_MAPPING_LINE_BYTES: usize = 1024 * 1024;

/// 匹配 Java/Kotlin 标准堆栈帧行（如 `\tat a.a.b(SourceFile:2)`）的正则，捕获缩进前缀、类名、方法名（含 Kotlin value class 的 `-`）、括号内位置及行尾后缀。
static FRAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(\s*at\s+)([\w.$]+)\.([\w$<>\-]+)\(([^)]*)\)(.*)$").expect("valid frame regex")
});

/// 匹配全限定类名（至少包含一个点号分隔符）的正则，用于在非堆栈行中替换残留的混淆类名。
static TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+").expect("valid token regex")
});

/// 单条方法映射条目，描述混淆后的行号区间到原始类、方法名及原始行号区间的对应关系。
#[derive(Debug, Clone)]
struct MethodMapping {
    /// 混淆后字节码行号范围起止（无行号信息时为 `None`）
    start: Option<u32>,
    end: Option<u32>,
    /// 内联方法来源的原始类名（若方法归属于当前外层类则为 `None`）
    orig_class: Option<String>,
    /// 原始方法名
    orig_name: String,
    /// 原始源码行号范围起止
    orig_start: Option<u32>,
    orig_end: Option<u32>,
}

/// 单个混淆类的映射信息，包括原始类名、R8 注释中的源文件名、方法映射以及字段映射。
#[derive(Debug, Default, Clone)]
struct ClassMapping {
    original: String,
    source_file: Option<String>,
    methods: HashMap<String, Vec<MethodMapping>>,
    /// 混淆后字段名 -> 去重后的原始字段名列表（DEX 允许同类不同类型字段同名混淆，仅用于 APK 检查器反向诊断）。
    fields: HashMap<String, Vec<String>>,
}

/// 面向 APK 检查器与 R8 诊断导出的单类成员映射视图。
#[derive(Debug, Clone)]
pub struct MappedClassMembers {
    /// 原始全限定类名。
    pub original_class: String,
    /// 注释中的源文件名（如 `Foo.kt`）。
    pub source_file: Option<String>,
    /// 混淆方法名 -> 去重后的原始方法名列表（内联/合并时可能对应多个）。
    pub methods_by_obf: HashMap<String, Vec<String>>,
    /// 原始方法名 -> 去重后的混淆方法名列表。
    pub methods_by_orig: HashMap<String, Vec<String>>,
    /// 混淆字段名 -> 去重后的原始字段名列表。
    pub fields_by_obf: HashMap<String, Vec<String>>,
    /// 原始字段名 -> 去重后的混淆字段名列表。
    pub fields_by_orig: HashMap<String, Vec<String>>,
}

/// 流式索引记录的单个顶层类元数据与成员区块字节范围。
#[derive(Debug, Clone)]
struct ClassIndexEntry {
    original: String,
    obfuscated: String,
    source_file: Option<String>,
    body_offset: u64,
    body_len: u64,
}

/// 简易 LRU 缓存：以单调递增 `clock` 记录每个已加载类的最近访问序。
#[derive(Debug, Default)]
struct LruClassCache {
    clock: u64,
    entries: HashMap<usize, (u64, Arc<ClassMapping>)>,
}

impl LruClassCache {
    fn get(&mut self, idx: usize) -> Option<Arc<ClassMapping>> {
        if let Some((last_used, cm)) = self.entries.get_mut(&idx) {
            self.clock = self.clock.wrapping_add(1);
            *last_used = self.clock;
            return Some(Arc::clone(cm));
        }
        None
    }

    fn insert(&mut self, idx: usize, cm: Arc<ClassMapping>, max_entries: usize) {
        self.clock = self.clock.wrapping_add(1);
        let stamp = self.clock;
        if self.entries.len() >= max_entries && !self.entries.contains_key(&idx) {
            // 淘汰最久未用的一条（512 条以内 O(N) 扫描仅微秒级，且无额外链表维护开销）
            if let Some(evict_key) = self
                .entries
                .iter()
                .min_by_key(|(_, (used, _))| *used)
                .map(|(k, _)| *k)
            {
                self.entries.remove(&evict_key);
            }
        }
        self.entries.insert(idx, (stamp, cm));
    }
}

/// 基于磁盘字节偏移索引的懒加载映射后端。
#[derive(Debug)]
struct IndexedMapping {
    path: PathBuf,
    file_len: u64,
    modified: Option<SystemTime>,
    entries: Vec<ClassIndexEntry>,
    by_obf: HashMap<String, usize>,
    by_original: HashMap<String, usize>,
    /// 有界单类解析 LRU 缓存（叶子锁：严禁在持锁期间执行任何磁盘 I/O）
    cache: Mutex<LruClassCache>,
}

/// 映射表内部存储后端。
#[derive(Debug)]
enum MappingBackend {
    InMemory {
        classes: HashMap<String, Arc<ClassMapping>>,
        by_original: HashMap<String, String>,
    },
    Indexed(IndexedMapping),
}

/// 已解析或已建索引的 R8 / ProGuard 符号映射表。
#[derive(Debug)]
pub struct Mapping {
    backend: MappingBackend,
    /// 解析到的方法映射总条数
    method_count: usize,
}

impl Default for Mapping {
    fn default() -> Self {
        Self {
            backend: MappingBackend::InMemory {
                classes: HashMap::new(),
                by_original: HashMap::new(),
            },
            method_count: 0,
        }
    }
}

impl Mapping {
    /// 返回映射表中包含的类数量。
    pub fn class_count(&self) -> usize {
        match &self.backend {
            MappingBackend::InMemory { classes, .. } => classes.len(),
            MappingBackend::Indexed(idx) => idx.entries.len(),
        }
    }

    /// 返回映射表中解析到的方法映射条目总数。
    pub fn method_count(&self) -> usize {
        self.method_count
    }

    /// 返回流式索引后端关联的磁盘 `mapping.txt` 路径（内存后端返回 `None`）。
    pub fn mapping_file_path(&self) -> Option<&Path> {
        match &self.backend {
            MappingBackend::InMemory { .. } => None,
            MappingBackend::Indexed(idx) => Some(idx.path.as_path()),
        }
    }

    /// 按原始全限定类名 O(1) 查询对应的混淆类名。
    pub fn lookup_obfuscated_name(&self, original_fqcn: &str) -> Option<String> {
        match &self.backend {
            MappingBackend::InMemory { by_original, .. } => by_original.get(original_fqcn).cloned(),
            MappingBackend::Indexed(indexed) => indexed
                .by_original
                .get(original_fqcn)
                .map(|&idx| indexed.entries[idx].obfuscated.clone()),
        }
    }

    /// 按混淆全限定类名 O(1) 零拷贝查询对应的原始类名引用。
    pub fn lookup_original_name_ref(&self, obf_fqcn: &str) -> Option<&str> {
        match &self.backend {
            MappingBackend::InMemory { classes, .. } => {
                classes.get(obf_fqcn).map(|c| c.original.as_str())
            }
            MappingBackend::Indexed(indexed) => indexed
                .by_obf
                .get(obf_fqcn)
                .map(|&idx| indexed.entries[idx].original.as_str()),
        }
    }

    /// 按混淆全限定类名 O(1) 查询对应的原始类名。
    pub fn lookup_original_name(&self, obf_fqcn: &str) -> Option<String> {
        self.lookup_original_name_ref(obf_fqcn).map(str::to_string)
    }

    /// 查询指定混淆类的全部方法与字段映射视图（索引后端校验文件新鲜度后再命中 LRU 缓存或按需 `seek` 读取单个类区块）。
    pub fn lookup_class_members(
        &self,
        obf_fqcn: &str,
    ) -> Result<Option<MappedClassMembers>, String> {
        if let MappingBackend::Indexed(indexed) = &self.backend {
            ensure_indexed_fresh(indexed)?;
        }
        let mut file_handle: Option<File> = None;
        let Some(cm) = self.get_class_mapping(obf_fqcn, &mut file_handle)? else {
            return Ok(None);
        };
        let mut methods_by_obf: HashMap<String, Vec<String>> = HashMap::new();
        let mut methods_by_orig: HashMap<String, Vec<String>> = HashMap::new();
        for (obf_name, list) in &cm.methods {
            let mut orig_names: Vec<String> = Vec::new();
            for m in list {
                // 内联自其他类的方法不计入当前类自身原始方法名，避免误判目标类成员已保留
                if m.orig_class.is_some() {
                    continue;
                }
                if !orig_names.iter().any(|x| x == &m.orig_name) {
                    orig_names.push(m.orig_name.clone());
                }
                let obf_list = methods_by_orig.entry(m.orig_name.clone()).or_default();
                if !obf_list.iter().any(|x| x == obf_name) {
                    obf_list.push(obf_name.clone());
                }
            }
            if orig_names.is_empty() {
                for m in list {
                    let label = match &m.orig_class {
                        Some(c) => format!("{c}.{}", m.orig_name),
                        None => m.orig_name.clone(),
                    };
                    if !orig_names.iter().any(|x| x == &label) {
                        orig_names.push(label);
                    }
                }
            }
            methods_by_obf.insert(obf_name.clone(), orig_names);
        }
        let mut fields_by_orig: HashMap<String, Vec<String>> = HashMap::new();
        for (obf_f, orig_list) in &cm.fields {
            for orig_f in orig_list {
                let obf_list = fields_by_orig.entry(orig_f.clone()).or_default();
                if !obf_list.iter().any(|x| x == obf_f) {
                    obf_list.push(obf_f.clone());
                }
            }
        }
        Ok(Some(MappedClassMembers {
            original_class: cm.original.clone(),
            source_file: cm.source_file.clone(),
            methods_by_obf,
            methods_by_orig,
            fields_by_obf: cm.fields.clone(),
            fields_by_orig,
        }))
    }

    /// 逐行还原 `text` 中的混淆堆栈与类名（失败时回退保留原文本，供同步内存单测使用）。
    #[cfg(test)]
    pub fn retrace(&self, text: &str) -> String {
        self.retrace_checked(text)
            .unwrap_or_else(|_| text.to_string())
    }

    /// 逐行还原 `text` 中的混淆堆栈与类名：标准堆栈帧会还原为原始类名、方法名与源码行号（支持内联帧展开），
    /// 其余普通文本行则替换其中出现的已映射混淆类名。
    ///
    /// 若使用流式索引后端且磁盘文件已被修改或删除，返回明确错误提示重新加载。
    pub fn retrace_checked(&self, text: &str) -> Result<String, String> {
        if let MappingBackend::Indexed(indexed) = &self.backend {
            ensure_indexed_fresh(indexed)?;
        }

        let mut file_handle: Option<File> = None;
        let mut out = String::with_capacity(text.len() + 256);
        for (i, line) in text.split('\n').enumerate() {
            if i > 0 {
                out.push('\n');
            }
            out.push_str(&self.retrace_line(line, &mut file_handle)?);
        }
        Ok(out)
    }

    /// 还原单行文本：若匹配堆栈帧格式且所属类存在映射，则展开还原所有对应堆栈帧；否则仅替换行内混淆类名。
    fn retrace_line(&self, line: &str, file_handle: &mut Option<File>) -> Result<String, String> {
        let trimmed_end = line.trim_end_matches('\r');
        if let Some(caps) = FRAME_RE.captures(trimmed_end) {
            let prefix = &caps[1];
            let class = &caps[2];
            let method = &caps[3];
            let location = &caps[4];
            let suffix = &caps[5];
            if let Some(cm) = self.get_class_mapping(class, file_handle)? {
                let line_no = location
                    .rsplit_once(':')
                    .and_then(|(_, n)| n.trim().parse::<u32>().ok());
                let frames = self.resolve_frames(&cm, method, line_no);
                let mut rendered = Vec::with_capacity(frames.len());
                for (cls, name, ln) in frames {
                    let file = self.source_file_for(&cls);
                    let formatted = match ln {
                        Some(n) => format!("{prefix}{cls}.{name}({file}:{n}){suffix}"),
                        None => format!("{prefix}{cls}.{name}({file}){suffix}"),
                    };
                    rendered.push(formatted);
                }
                return Ok(rendered.join("\n"));
            }
            return Ok(self.replace_class_tokens(trimmed_end));
        }
        Ok(self.replace_class_tokens(trimmed_end))
    }

    /// 获取混淆类对应的完整成员映射（索引后端优先命中缓存，否则按偏移从磁盘惰性读取）。
    fn get_class_mapping(
        &self,
        obf_class: &str,
        file_handle: &mut Option<File>,
    ) -> Result<Option<Arc<ClassMapping>>, String> {
        match &self.backend {
            MappingBackend::InMemory { classes, .. } => Ok(classes.get(obf_class).cloned()),
            MappingBackend::Indexed(indexed) => {
                let Some(&idx) = indexed.by_obf.get(obf_class) else {
                    return Ok(None);
                };
                load_indexed_class(indexed, idx, file_handle).map(Some)
            }
        }
    }

    /// 根据混淆类映射、混淆方法名及可选行号解析还原后的 `(原始类名, 原始方法名, 原始行号)` 帧列表。
    /// 注意点：若存在多个内联帧共享同一混淆行号区间，会按 mapping 中的顺序展开返回多个帧。
    fn resolve_frames(
        &self,
        cm: &ClassMapping,
        method: &str,
        line_no: Option<u32>,
    ) -> Vec<(String, String, Option<u32>)> {
        let Some(methods) = cm.methods.get(method) else {
            return vec![(cm.original.clone(), method.to_string(), line_no)];
        };

        let mut picked: Vec<&MethodMapping> = Vec::new();
        // 1. 优先按混淆行号精准落入 `[start, end]` 区间匹配（R8 内联栈依赖行号区分多条候选）
        if let Some(l) = line_no {
            picked = methods
                .iter()
                .filter(|m| matches!((m.start, m.end), (Some(s), Some(e)) if l >= s && l <= e))
                .collect();
        }
        // 2. 若未命中行号区间（或堆栈本身无行号），回退到无行号限定的通用方法映射
        if picked.is_empty() {
            picked = methods.iter().filter(|m| m.start.is_none()).collect();
            // 无行号条目本身不会构成内联栈；存在多个同名无行号重载时仅保留首条候选，避免展开虚假内联栈
            if picked.len() > 1 {
                picked.truncate(1);
            }
        }
        if picked.is_empty() {
            if let Some(first) = methods.first() {
                // 行号未知或超出范围：回退采用首条候选的方法名但不强行改写行号，避免误导定位
                return vec![(
                    first
                        .orig_class
                        .clone()
                        .unwrap_or_else(|| cm.original.clone()),
                    first.orig_name.clone(),
                    line_no,
                )];
            }
            return vec![(cm.original.clone(), method.to_string(), line_no)];
        }

        picked
            .into_iter()
            .map(|m| {
                let cls = m.orig_class.clone().unwrap_or_else(|| cm.original.clone());
                // 根据混淆行号相对起点的偏移量推算原始源码行号；若映射仅提供单点行号 orig_start（无 orig_end）则直接固定到 orig_start
                let mapped_line = match (line_no, m.start, m.orig_start, m.orig_end) {
                    (Some(_), _, Some(os), Some(oe)) if os == oe => Some(os),
                    (Some(l), Some(s), Some(os), Some(oe)) => {
                        Some(os.saturating_add(l.saturating_sub(s)).min(oe))
                    }
                    (_, _, Some(os), None) => Some(os),
                    (l, _, _, _) => l,
                };
                (cls, m.orig_name.clone(), mapped_line)
            })
            .collect()
    }

    /// 查找原始类对应的源文件名：优先读取 R8 mapping 注释中的 `sourceFile`（兼容 `.kt` 等文件），
    /// 缺失时按外部类名推导 `{OuterClass}.java`。
    fn source_file_for(&self, original_class: &str) -> String {
        match &self.backend {
            MappingBackend::InMemory {
                classes,
                by_original,
            } => {
                if let Some(obf) = by_original.get(original_class)
                    && let Some(file) = classes.get(obf).and_then(|c| c.source_file.clone())
                {
                    return file;
                }
            }
            MappingBackend::Indexed(indexed) => {
                if let Some(&idx) = indexed.by_original.get(original_class) {
                    // 建索引阶段已完整扫描类体注释，直接返回结果，避免无 sourceFile 的类反复重读磁盘
                    if let Some(file) = indexed.entries[idx].source_file.clone() {
                        return file;
                    }
                }
            }
        }
        // 内部类（Foo$Bar）与外部类位于同一源文件，剥离 `$` 后缀取外部类简单名
        let outer = original_class
            .rsplit('.')
            .next()
            .unwrap_or(original_class)
            .split('$')
            .next()
            .unwrap_or(original_class);
        format!("{outer}.java")
    }

    /// 扫描普通文本行中的全限定标识符，将已知的混淆类名替换为原始类名（索引后端零磁盘 I/O）。
    fn replace_class_tokens(&self, line: &str) -> String {
        TOKEN_RE
            .replace_all(line, |caps: &regex::Captures| {
                let tok = &caps[0];
                match &self.backend {
                    MappingBackend::InMemory { classes, .. } => match classes.get(tok) {
                        Some(cm) => cm.original.clone(),
                        None => tok.to_string(),
                    },
                    MappingBackend::Indexed(indexed) => match indexed.by_obf.get(tok) {
                        Some(&idx) => indexed.entries[idx].original.clone(),
                        None => tok.to_string(),
                    },
                }
            })
            .into_owned()
    }
}

/// 校验流式索引后端对应的磁盘 `mapping.txt` 未被修改或删除，防止按过期偏移读出错位映射。
fn ensure_indexed_fresh(indexed: &IndexedMapping) -> Result<(), String> {
    let meta = std::fs::metadata(&indexed.path).map_err(|_| {
        "Mapping file changed or is no longer accessible; please reload it".to_string()
    })?;
    if meta.len() != indexed.file_len
        || (indexed.modified.is_some() && meta.modified().ok() != indexed.modified)
    {
        return Err(
            "Mapping file changed or is no longer accessible; please reload it".to_string(),
        );
    }
    Ok(())
}

/// 按偏移量从磁盘惰性加载并解析单个类的成员区块，结果写入有界内存缓存（不在持锁期间做磁盘 I/O）。
fn load_indexed_class(
    indexed: &IndexedMapping,
    idx: usize,
    file_handle: &mut Option<File>,
) -> Result<Arc<ClassMapping>, String> {
    {
        let mut cache = indexed.cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = cache.get(idx) {
            return Ok(hit);
        }
    }

    let entry = &indexed.entries[idx];
    let parsed = if entry.body_len == 0 {
        Arc::new(ClassMapping {
            original: entry.original.clone(),
            source_file: entry.source_file.clone(),
            ..Default::default()
        })
    } else {
        if entry.body_len > MAX_SINGLE_CLASS_SECTION_BYTES {
            return Err(format!(
                "Mapping section for '{}' exceeds 32 MiB limit",
                entry.original
            ));
        }
        let f = match file_handle {
            Some(f) => f,
            None => file_handle.insert(
                File::open(&indexed.path)
                    .map_err(|e| format!("Failed to open mapping file: {e}"))?,
            ),
        };
        f.seek(SeekFrom::Start(entry.body_offset))
            .map_err(|e| format!("Failed to seek mapping file: {e}"))?;
        let mut buf = vec![0u8; entry.body_len as usize];
        f.read_exact(&mut buf)
            .map_err(|e| format!("Failed to read mapping section: {e}"))?;
        Arc::new(parse_class_body(&entry.original, &buf))
    };

    {
        let mut cache = indexed.cache.lock().unwrap_or_else(|e| e.into_inner());
        cache.insert(idx, Arc::clone(&parsed), MAX_CACHED_CLASSES);
    }
    Ok(parsed)
}

/// 解析单个类的成员区块字节流，提取 `sourceFile` 与全部方法映射。
fn parse_class_body(original_class: &str, section_bytes: &[u8]) -> ClassMapping {
    let mut cm = ClassMapping {
        original: original_class.to_string(),
        ..Default::default()
    };
    let text = String::from_utf8_lossy(section_bytes);
    for raw in text.lines() {
        let line = raw.trim_end();
        if line.is_empty() {
            continue;
        }
        if line.trim_start().starts_with('#') {
            if let Some(f) = extract_source_file(line.trim_start()) {
                cm.source_file = Some(f);
            }
            continue;
        }
        if line.starts_with(char::is_whitespace) {
            let trimmed = line.trim();
            if let Some((obf_name, mm)) = parse_method_line(trimmed) {
                cm.methods.entry(obf_name).or_default().push(mm);
            } else if let Some((obf_field, orig_field)) = parse_field_line(trimmed) {
                let list = cm.fields.entry(obf_field).or_default();
                if !list.iter().any(|x| x == &orig_field) {
                    list.push(orig_field);
                }
            }
        }
    }
    cm
}

/// 有界读取一行字节，返回 `(实际消费字节数, 是否超出上限被截断)`。
/// 当单行超过 `max_bytes` 时继续流式丢弃该行剩余字节直到 `\n` 或 EOF，确保调用方文件偏移始终精确。
fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<(usize, bool)> {
    buf.clear();
    let mut consumed = 0usize;
    let mut truncated = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            break;
        }
        let (chunk_len, hit_nl) = match available.iter().position(|&b| b == b'\n') {
            Some(pos) => (pos + 1, true),
            None => (available.len(), false),
        };
        if !truncated {
            let remaining = max_bytes.saturating_sub(buf.len());
            if chunk_len <= remaining {
                buf.extend_from_slice(&available[..chunk_len]);
            } else {
                buf.extend_from_slice(&available[..remaining]);
                truncated = true;
            }
        }
        reader.consume(chunk_len);
        consumed = consumed.saturating_add(chunk_len);
        if hit_nl {
            break;
        }
    }
    if truncated && buf.capacity() > 64 * 1024 {
        buf.clear();
        buf.shrink_to(64 * 1024);
    }
    Ok((consumed, truncated))
}
/// 流式扫描 R8/ProGuard `mapping.txt` 并构建按类索引，仅将字节偏移量驻留内存。
///
/// 先打开文件句柄再校验文件类型与 `max_bytes` 体积上限（避免 stat-then-open TOCTOU），
/// 并记录文件长度与修改时间用于 Retrace 时检测外部变更。
pub fn index_mapping_file(path: &Path, max_bytes: u64) -> Result<Mapping, String> {
    let file = File::open(path).map_err(|e| format!("Failed to open mapping file: {e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed to stat mapping file: {e}"))?;
    if !meta.is_file() {
        return Err("Mapping path is not a regular file".to_string());
    }
    let file_len = meta.len();
    if file_len > max_bytes {
        return Err(format!(
            "Mapping file is too large (> {} MB)",
            max_bytes / (1024 * 1024)
        ));
    }
    let modified = meta.modified().ok();
    let mut reader = BufReader::with_capacity(INDEX_READ_BUF_BYTES, file);
    let mut line_buf = Vec::with_capacity(512);

    let mut entries: Vec<ClassIndexEntry> = Vec::new();
    let mut by_obf: HashMap<String, usize> = HashMap::new();
    let mut by_original: HashMap<String, usize> = HashMap::new();
    let mut method_count = 0usize;
    let mut active_class: Option<usize> = None;
    let mut offset = 0u64;

    loop {
        let (n, truncated) = read_bounded_line(&mut reader, &mut line_buf, MAX_MAPPING_LINE_BYTES)
            .map_err(|e| format!("Failed to read mapping file: {e}"))?;
        if n == 0 {
            break;
        }
        let next_offset = offset.saturating_add(n as u64);

        // 超长行（如误选无换行二进制文件）跳过解析，同时严格保留准确字节偏移
        if truncated {
            offset = next_offset;
            continue;
        }

        let mut slice = line_buf.as_slice();
        if offset == 0
            && let Some(stripped) = slice.strip_prefix(&[0xEF, 0xBB, 0xBF])
        {
            slice = stripped;
        }
        while let Some(&b) = slice.last() {
            if b == b'\n' || b == b'\r' || b == b' ' || b == b'\t' {
                slice = &slice[..slice.len() - 1];
            } else {
                break;
            }
        }

        if !slice.is_empty() {
            let trimmed_start = slice
                .iter()
                .position(|b| !b.is_ascii_whitespace())
                .map_or(&[][..], |idx| &slice[idx..]);
            if trimmed_start.starts_with(b"#") {
                if let Some(curr_idx) = active_class
                    && entries[curr_idx].source_file.is_none()
                    && let Ok(comment) = std::str::from_utf8(trimmed_start)
                    && let Some(sf) = extract_source_file(comment)
                {
                    entries[curr_idx].source_file = Some(sf);
                }
            } else if !slice[0].is_ascii_whitespace() {
                // 非空白开头的顶层行：先收口前一个类的成员字节长度
                if let Some(prev_idx) = active_class.take() {
                    entries[prev_idx].body_len =
                        offset.saturating_sub(entries[prev_idx].body_offset);
                }
                if let Ok(line_str) = std::str::from_utf8(slice)
                    && let Some(body) = line_str.strip_suffix(':')
                    && let Some((orig, obf)) = body.split_once(" -> ")
                {
                    let orig_name = orig.trim().to_string();
                    let obf_name = obf.trim().to_string();
                    let idx = entries.len();
                    entries.push(ClassIndexEntry {
                        original: orig_name.clone(),
                        obfuscated: obf_name.clone(),
                        source_file: None,
                        body_offset: next_offset,
                        body_len: 0,
                    });
                    by_original.insert(orig_name, idx);
                    by_obf.insert(obf_name, idx);
                    active_class = Some(idx);
                }
            } else if active_class.is_some() && is_method_line_bytes(slice) {
                method_count += 1;
            }
        }

        offset = next_offset;
    }

    if let Some(last_idx) = active_class {
        entries[last_idx].body_len = offset.saturating_sub(entries[last_idx].body_offset);
    }

    Ok(Mapping {
        backend: MappingBackend::Indexed(IndexedMapping {
            path: path.to_path_buf(),
            file_len,
            modified,
            entries,
            by_obf,
            by_original,
            cache: Mutex::new(LruClassCache::default()),
        }),
        method_count,
    })
}

/// 零分配快速判断缩进行字节流是否为方法映射行（含 `" -> "` 且左侧包含 `'('`）。
fn is_method_line_bytes(line: &[u8]) -> bool {
    const SEP: &[u8] = b" -> ";
    if let Some(pos) = line.windows(SEP.len()).position(|w| w == SEP) {
        line[..pos].contains(&b'(')
    } else {
        false
    }
}

/// 解析 R8 / ProGuard `mapping.txt` 完整文本内容，构建内存版 `Mapping` 索引结构（用于测试与小文本场景）。
#[cfg(test)]
pub fn parse_mapping(text: &str) -> Mapping {
    let mut classes: HashMap<String, Arc<ClassMapping>> = HashMap::new();
    let mut by_original: HashMap<String, String> = HashMap::new();
    let mut method_count = 0usize;
    let mut current: Option<(String, ClassMapping)> = None;

    // 遇到新类定义或文件结束时，将正在累积的当前类提交到总映射表及反向索引中
    let flush = |classes: &mut HashMap<String, Arc<ClassMapping>>,
                 by_original: &mut HashMap<String, String>,
                 cur: Option<(String, ClassMapping)>| {
        if let Some((obf, cm)) = cur {
            by_original.insert(cm.original.clone(), obf.clone());
            classes.insert(obf, Arc::new(cm));
        }
    };

    for raw in text.lines() {
        let line = raw.trim_end();
        if line.is_empty() {
            continue;
        }
        if line.trim_start().starts_with('#') {
            // R8 会在类声明下方用 `# {"id":"sourceFile","fileName":"..."}`（通常带 4 空格缩进）附带真实源文件名
            if let Some((_, cm)) = current.as_mut()
                && let Some(f) = extract_source_file(line.trim_start())
            {
                cm.source_file = Some(f);
            }
            continue;
        }
        // 非空白缩进行表示顶层类映射声明：`original.Class -> obf.a:`
        if !line.starts_with(char::is_whitespace) {
            flush(&mut classes, &mut by_original, current.take());
            if let Some(body) = line.strip_suffix(':')
                && let Some((orig, obf)) = body.split_once(" -> ")
            {
                current = Some((
                    obf.trim().to_string(),
                    ClassMapping {
                        original: orig.trim().to_string(),
                        ..Default::default()
                    },
                ));
            }
            continue;
        }
        // 缩进行属于当前类的成员（字段或方法）映射
        if let Some((_, cm)) = current.as_mut() {
            let trimmed = line.trim();
            if let Some((obf_name, mm)) = parse_method_line(trimmed) {
                method_count += 1;
                cm.methods.entry(obf_name).or_default().push(mm);
            } else if let Some((obf_field, orig_field)) = parse_field_line(trimmed) {
                let list = cm.fields.entry(obf_field).or_default();
                if !list.iter().any(|x| x == &orig_field) {
                    list.push(orig_field);
                }
            }
        }
    }
    flush(&mut classes, &mut by_original, current.take());
    Mapping {
        backend: MappingBackend::InMemory {
            classes,
            by_original,
        },
        method_count,
    }
}

/// 从 R8 元数据注释行 `# {"id":"sourceFile","fileName":"Foo.kt"}` 中轻量提取 `fileName` 值。
/// 使用字符串扫描而非反序列化整行 JSON，以减少超大 mapping 文件的解析开销。
fn extract_source_file(line: &str) -> Option<String> {
    if !line.contains("\"sourceFile\"") {
        return None;
    }
    let idx = line.find("\"fileName\"")?;
    let rest = &line[idx + "\"fileName\"".len()..];
    let q1 = rest.find('"')?;
    let rest2 = &rest[q1 + 1..];
    let q2 = rest2.find('"')?;
    Some(rest2[..q2].to_string())
}

/// 解析单行方法映射 `[start:end:]ret [cls.]name(args)[:origStart[:origEnd]] -> obfName`。
/// 返回 `(混淆后方法名, MethodMapping)`；若为字段映射行（不含 `(`）则直接忽略返回 `None`。
fn parse_method_line(line: &str) -> Option<(String, MethodMapping)> {
    let (left, obf) = line.split_once(" -> ")?;
    if !left.contains('(') {
        return None; // 字段映射，堆栈还原不需要
    }

    let mut rest = left;
    let (mut start, mut end) = (None, None);
    // 提取可选的混淆后行号区间前缀 `start:end:`
    if rest.starts_with(|c: char| c.is_ascii_digit()) {
        let a = rest.find(':')?;
        let s: u32 = rest[..a].parse().ok()?;
        let after = &rest[a + 1..];
        let b = after.find(':')?;
        let e: u32 = after[..b].parse().ok()?;
        start = Some(s);
        end = Some(e);
        rest = &after[b + 1..];
    }

    let close = rest.rfind(')')?;
    let sig = &rest[..=close];
    let tail = &rest[close + 1..];

    let sp = sig.find(' ')?;
    let name_part = &sig[sp + 1..];
    let paren = name_part.find('(')?;
    let full_name = &name_part[..paren];
    // 方法名前带有类限定符时，说明该方法是 R8 从其他类内联过来的
    let (orig_class, orig_name) = match full_name.rsplit_once('.') {
        Some((c, n)) => (Some(c.to_string()), n.to_string()),
        None => (None, full_name.to_string()),
    };

    let mut orig_start = None;
    let mut orig_end = None;
    if let Some(t) = tail.strip_prefix(':') {
        let mut it = t.split(':');
        orig_start = it.next().and_then(|v| v.trim().parse().ok());
        orig_end = it.next().and_then(|v| v.trim().parse().ok());
    }

    Some((
        obf.trim().to_string(),
        MethodMapping {
            start,
            end,
            orig_class,
            orig_name,
            orig_start,
            orig_end,
        },
    ))
}

/// 解析单行字段映射 `type [cls.]name -> obfName`，返回 `(混淆后字段名, 原始字段名)`。
fn parse_field_line(line: &str) -> Option<(String, String)> {
    let (left, obf) = line.split_once(" -> ")?;
    if left.contains('(') {
        return None;
    }
    let obf_name = obf.trim();
    if obf_name.is_empty() {
        return None;
    }
    let (_, raw_name) = left.trim().rsplit_once(' ')?;
    let orig_name = raw_name
        .rsplit_once('.')
        .map_or(raw_name, |(_, n)| n)
        .trim();
    if orig_name.is_empty() {
        return None;
    }
    Some((obf_name.to_string(), orig_name.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\
# compiler: R8
com.example.Foo -> a.a:
# {\"id\":\"sourceFile\",\"fileName\":\"Foo.kt\"}
    int field -> a
    1:3:void bar():10:12 -> b
    4:4:void baz():20 -> b
    5:5:void com.example.Util.helper():7 -> b
com.example.Util -> a.b:
# {\"id\":\"sourceFile\",\"fileName\":\"Util.kt\"}
    5:5:void helper():7 -> c
";

    /// 测试 `parse_mapping` 能准确统计类与方法映射数量并忽略字段映射。
    #[test]
    fn test_parse_counts() {
        let m = parse_mapping(SAMPLE);
        assert_eq!(m.class_count(), 2);
        assert_eq!(m.method_count(), 4);
    }

    /// 测试按混淆行号区间映射并计算相对偏移后的原始行号还原。
    #[test]
    fn test_retrace_line_ranges() {
        let m = parse_mapping(SAMPLE);
        let out = m.retrace("\tat a.a.b(SourceFile:2)");
        assert_eq!(out, "\tat com.example.Foo.bar(Foo.kt:11)");
        let out = m.retrace("\tat a.a.b(SourceFile:4)");
        assert_eq!(out, "\tat com.example.Foo.baz(Foo.kt:20)");
    }

    /// 测试跨类内联方法帧的原始类名、方法名与源文件名还原。
    #[test]
    fn test_retrace_inlined_frames() {
        let m = parse_mapping(SAMPLE);
        let out = m.retrace("    at a.a.b(SourceFile:5)");
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0], "    at com.example.Util.helper(Util.kt:7)");
    }

    /// 测试普通非堆栈行（如 `Caused by:`）中混淆类名的替换与未混淆文本的原样保留。
    #[test]
    fn test_retrace_class_names_in_plain_lines() {
        let m = parse_mapping(SAMPLE);
        assert_eq!(
            m.retrace("Caused by: a.a: boom"),
            "Caused by: com.example.Foo: boom"
        );
        assert_eq!(m.retrace("untouched line"), "untouched line");
    }

    /// 回归测试：当 `orig_start == orig_end`（常见于 R8 内联点）时，映射行号不得超出 `orig_end`。
    #[test]
    fn test_retrace_clamps_inline_single_line_range() {
        let mapping = "\
com.example.Inline -> a.b:
    1:5:void run():42:42 -> c
";
        let m = parse_mapping(mapping);
        assert_eq!(
            m.retrace("\tat a.b.c(SourceFile:4)"),
            "\tat com.example.Inline.run(Inline.java:42)"
        );
    }

    /// 验证流式索引后端在 UTF-8 BOM + CRLF 文件上与全内存解析结果完全一致。
    #[test]
    fn test_indexed_mapping_matches_in_memory_retrace() {
        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_retrace_idx_{}.txt",
            std::process::id()
        ));
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(SAMPLE.replace('\n', "\r\n").as_bytes());
        std::fs::write(&tmp, &bytes).unwrap();

        let mem = parse_mapping(SAMPLE);
        let idx = index_mapping_file(&tmp, 1024 * 1024).unwrap();
        assert_eq!(idx.class_count(), mem.class_count());
        assert_eq!(idx.method_count(), mem.method_count());

        let stack = "\
Caused by: a.a: boom
\tat a.a.b(SourceFile:2)
\tat a.a.b(SourceFile:4)
    at a.a.b(SourceFile:5)
untouched line";
        assert_eq!(idx.retrace_checked(stack).unwrap(), mem.retrace(stack));

        let _ = std::fs::remove_file(&tmp);
    }

    /// 验证流式索引后端拒绝超限文件，并在源文件变更或删除后返回明确过期错误。
    #[test]
    fn test_indexed_mapping_size_limit_and_stale_file_detection() {
        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_retrace_stale_{}.txt",
            std::process::id()
        ));
        std::fs::write(&tmp, SAMPLE.as_bytes()).unwrap();

        assert!(index_mapping_file(&tmp, 10).is_err());

        let idx = index_mapping_file(&tmp, 1024 * 1024).unwrap();
        assert!(idx.retrace_checked("\tat a.a.b(SourceFile:2)").is_ok());

        // 模拟外部修改文件长度后 Retrace 报错提示重新加载
        std::fs::write(&tmp, format!("{SAMPLE}\n# changed\n")).unwrap();
        let err = idx
            .retrace_checked("\tat a.a.b(SourceFile:2)")
            .expect_err("should detect modified mapping file");
        assert!(err.contains("reload"));

        // 删除文件后同样报错
        std::fs::remove_file(&tmp).unwrap();
        let err2 = idx
            .retrace_checked("\tat a.a.b(SourceFile:2)")
            .expect_err("should detect deleted mapping file");
        assert!(err2.contains("reload"));
    }

    #[test]
    fn test_read_bounded_line_tracks_offset_and_lru_preserves_hot_class() {
        let data = format!("{}\ncom.example.After -> x.y:\n", "A".repeat(128));
        let mut cursor = std::io::Cursor::new(data.as_bytes());
        let mut buf = Vec::new();
        let (n1, trunc1) = read_bounded_line(&mut cursor, &mut buf, 32).unwrap();
        assert!(trunc1);
        assert_eq!(n1, 129);
        let (n2, trunc2) = read_bounded_line(&mut cursor, &mut buf, 32).unwrap();
        assert!(!trunc2);
        assert_eq!(
            String::from_utf8_lossy(&buf[..n2]),
            "com.example.After -> x.y:\n"
        );

        let mut cache = LruClassCache::default();
        let mk = |name: &str| {
            Arc::new(ClassMapping {
                original: name.to_string(),
                ..Default::default()
            })
        };
        cache.insert(1, mk("A"), 2);
        cache.insert(2, mk("B"), 2);
        assert!(cache.get(1).is_some()); // 刷新 1 为热条目，2 变为最久未用
        cache.insert(3, mk("C"), 2);
        assert!(cache.get(1).is_some());
        assert!(cache.get(2).is_none());
        assert!(cache.get(3).is_some());
    }

    #[test]
    fn test_indented_r8_source_file_comment_recognized() {
        const INDENTED: &str = "\
com.example.KotlinScreen -> x.a:
    # {\"id\":\"sourceFile\",\"fileName\":\"KotlinScreen.kt\"}
    1:1:void render():10:10 -> a
";
        let mem = parse_mapping(INDENTED);
        let out_mem = mem.retrace_checked("\tat x.a.a(SourceFile:1)").unwrap();
        assert!(out_mem.contains("KotlinScreen.kt:10"), "got: {out_mem}");

        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_retrace_indented_{}.txt",
            std::process::id()
        ));
        std::fs::write(&tmp, INDENTED.as_bytes()).unwrap();
        let idx = index_mapping_file(&tmp, 1024 * 1024).unwrap();
        let out_idx = idx.retrace_checked("\tat x.a.a(SourceFile:1)").unwrap();
        let _ = std::fs::remove_file(&tmp);
        assert!(out_idx.contains("KotlinScreen.kt:10"), "got: {out_idx}");
    }

    #[test]
    fn test_kotlin_value_class_dash_method_and_ambiguous_no_line() {
        const MAP: &str = "\
com.example.Box -> x.b:
    void getValue-d1pmJ48() -> a-impl
    void overloadOne() -> ov
    void overloadTwo() -> ov
";
        let mem = parse_mapping(MAP);
        let out_dash = mem
            .retrace_checked("\tat x.b.a-impl(SourceFile:5)")
            .unwrap();
        assert!(
            out_dash.contains("com.example.Box.getValue-d1pmJ48"),
            "got: {out_dash}"
        );

        // 无行号且存在多个同名无行号重载时，不应展开成伪内联多层栈帧
        let out_amb = mem.retrace_checked("\tat x.b.ov(Unknown Source)").unwrap();
        assert_eq!(out_amb.lines().count(), 1, "got: {out_amb}");

        // 即便堆栈带行号但未命中任何区间而回退到无行号重载，也不应展开为多层伪内联栈
        let out_amb_line = mem.retrace_checked("\tat x.b.ov(SourceFile:99)").unwrap();
        assert_eq!(out_amb_line.lines().count(), 1, "got: {out_amb_line}");
    }

    #[test]
    fn test_reverse_lookup_and_class_members_both_backends() {
        let mem = parse_mapping(SAMPLE);
        assert_eq!(
            mem.lookup_obfuscated_name("com.example.Foo").as_deref(),
            Some("a.a")
        );
        assert_eq!(
            mem.lookup_original_name("a.a").as_deref(),
            Some("com.example.Foo")
        );
        assert_eq!(mem.mapping_file_path(), None);

        let members = mem.lookup_class_members("a.a").unwrap().unwrap();
        assert_eq!(members.original_class, "com.example.Foo");
        assert_eq!(members.source_file.as_deref(), Some("Foo.kt"));
        assert_eq!(
            members.fields_by_obf.get("a"),
            Some(&vec!["field".to_string()])
        );
        assert_eq!(
            members.fields_by_orig.get("field"),
            Some(&vec!["a".to_string()])
        );
        assert_eq!(
            members.methods_by_orig.get("bar"),
            Some(&vec!["b".to_string()])
        );
        // 内联自 Util 的 helper 方法不应混入 Foo 自身 methods_by_orig
        assert!(!members.methods_by_orig.contains_key("helper"));

        // 验证同类不同类型字段共用混淆名时不会互相覆盖
        let overloaded = "\
com.example.Fields -> x.f:
    int count -> a
    java.lang.String title -> a
";
        let ov_mem = parse_mapping(overloaded);
        let ov_members = ov_mem.lookup_class_members("x.f").unwrap().unwrap();
        assert_eq!(
            ov_members.fields_by_obf.get("a"),
            Some(&vec!["count".to_string(), "title".to_string()])
        );
        assert_eq!(
            ov_members.fields_by_orig.get("count"),
            Some(&vec!["a".to_string()])
        );
        assert_eq!(
            ov_members.fields_by_orig.get("title"),
            Some(&vec!["a".to_string()])
        );

        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_retrace_rev_{}.txt",
            std::process::id()
        ));
        std::fs::write(&tmp, SAMPLE.as_bytes()).unwrap();
        let idx = index_mapping_file(&tmp, 1024 * 1024).unwrap();
        assert_eq!(idx.mapping_file_path(), Some(tmp.as_path()));
        assert_eq!(
            idx.lookup_obfuscated_name("com.example.Foo").as_deref(),
            Some("a.a")
        );
        assert_eq!(
            idx.lookup_original_name("a.a").as_deref(),
            Some("com.example.Foo")
        );
        let idx_members = idx.lookup_class_members("a.a").unwrap().unwrap();
        assert_eq!(idx_members.fields_by_orig, members.fields_by_orig);
        assert_eq!(idx_members.methods_by_orig, members.methods_by_orig);

        // 文件被原地改写后，lookup_class_members 必须拒绝读取过期偏移
        std::fs::write(&tmp, format!("{SAMPLE}\n# modified\n").as_bytes()).unwrap();
        assert!(idx.lookup_class_members("a.a").is_err());
        let _ = std::fs::remove_file(&tmp);
    }
}
