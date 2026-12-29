//! 纯 Rust APK / AAB / DEX 符号索引与 R8 混淆/裁剪诊断模块。
//!
//! 仅解析 ZIP 中央目录与 DEX 结构索引表（`string_ids`、`type_ids`、`proto_ids`、
//! `field_ids`、`method_ids`、`class_defs`、`class_data_off`），不反编译方法体指令，
//! 可在数十至数百毫秒内完成大型 Release APK 的全量类/成员检索，并配合 [`Mapping`]
//! 给出 `kept` / `obfuscated` / `stripped` / `member_missing` 四态诊断结论。

use crate::models::{
    ApkClassDetail, ApkClassSearchResult, ApkClassSummary, ApkDexFileStat, ApkDexPackageStat,
    ApkFieldInfo, ApkMethodInfo, ApkPackageGroup, SymbolDiagnostic,
};
use crate::retrace::Mapping;
use flate2::read::DeflateDecoder;
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Arc;

mod stub;
mod zip_dex;

use stub::{
    build_java_stub, format_class_modifiers, format_field_modifiers, format_method_modifiers,
};
pub(crate) use zip_dex::{
    dex_entry_sort_key, is_dex_entry_name, normalize_dex_display_name, read_dex_header_stat,
};
use zip_dex::{extract_zip_entry, parse_single_dex, read_zip_dex_entries};

/// 允许打开的 APK/AAB/DEX 最大文件体积（1 GiB）。
pub const MAX_ARCHIVE_FILE_BYTES: u64 = 1024 * 1024 * 1024;
/// 单个压缩包最多提取的 `classes*.dex` 文件数量。
const MAX_DEX_FILES: usize = 64;
/// 单个 DEX 文件解压后字节上限（128 MiB，防 Zip Bomb）。
const MAX_SINGLE_DEX_BYTES: u64 = 128 * 1024 * 1024;
/// 所有 DEX 文件解压后总字节上限（512 MiB，防 Zip Bomb）。
const MAX_TOTAL_DEX_BYTES: u64 = 512 * 1024 * 1024;
/// ZIP 中央目录读取上限（32 MiB）。
const MAX_CENTRAL_DIR_BYTES: usize = 32 * 1024 * 1024;
/// ZIP EOCD 注释最大搜索尾巴长度（64 KiB + EOCD 22B）。
const MAX_EOCD_SEARCH_BYTES: u64 = 65_557;
/// 单个类中最多解析的字段/方法条数，防止畸形 DEX 触发超大分配。
const MAX_CLASS_MEMBERS: u32 = 65_536;
/// 整个压缩包累计解析的字段/方法总数上限，防止畸形 DEX 复用 `class_data_off` 放大内存。
const MAX_TOTAL_MEMBERS: usize = 4_000_000;
/// 单个 DEX 字符串表条目最大扫描字节数，防止畸形 DEX 重复引用巨型字符串放大 OOM。
const MAX_DEX_STRING_BYTES: usize = 4096;

/// DEX 文件魔数前缀 `dex\n`（兼容版本 035–041）。
const DEX_MAGIC_PREFIX: &[u8; 4] = b"dex\n";
/// DEX 小端字节序标识常量。
const DEX_ENDIAN_CONSTANT: u32 = 0x1234_5678;
/// DEX 头部最小固定长度。
const DEX_HEADER_SIZE: usize = 0x70;
/// 表示无索引的哨兵值。
const NO_INDEX: u32 = 0xFFFF_FFFF;

/// ZIP 中央目录中筛选出的单个 DEX 条目元数据。
#[derive(Debug, Clone)]
struct ZipDexEntry {
    name: String,
    method: u16,
    compressed_size: u64,
    uncompressed_size: u64,
    local_header_offset: u64,
}

/// 已解析的单个 DEX 类字段记录（类型名通过 `Arc<str>` 跨 DEX 全局驻留共享，大幅降低超大 APK 内存）。
#[derive(Debug, Clone)]
struct IndexedField {
    name: String,
    field_type: Arc<str>,
    access_flags: u32,
    is_static: bool,
}

/// 已解析的单个 DEX 类方法记录（返回类型与参数类型通过 `Arc<str>` 共享）。
#[derive(Debug, Clone)]
struct IndexedMethod {
    name: String,
    return_type: Arc<str>,
    params: Vec<Arc<str>>,
    access_flags: u32,
    is_direct: bool,
    has_code: bool,
}

/// 单个类的完整索引记录。
#[derive(Debug, Clone)]
struct IndexedClass {
    class_name: String,
    simple_name: String,
    package_name: String,
    dex_name: Arc<str>,
    source_file: Option<String>,
    access_flags: u32,
    superclass: Option<Arc<str>>,
    interfaces: Vec<Arc<str>>,
    fields: Vec<IndexedField>,
    methods: Vec<IndexedMethod>,
}

/// 整个 APK / AAB / DEX 的内存符号索引。
#[derive(Debug)]
pub struct ApkDexIndex {
    /// 来源展示名称（文件名或应用包名）。
    pub source_label: String,
    /// 提取并解析成功的 DEX 文件数量。
    pub dex_count: usize,
    /// 所有类自身定义的方法总数。
    pub method_count: usize,
    /// 所有类自身定义的字段总数。
    pub field_count: usize,
    /// 全部已索引类列表。
    classes: Vec<IndexedClass>,
    /// 全限定类名 -> `classes` 下标（O(1) 精确查找）。
    by_name: HashMap<String, usize>,
    /// 预先统计的业务包名前缀分组（按类数倒序）。
    top_packages: Vec<ApkPackageGroup>,
    /// 各 DEX 文件头部 64K 引用统计与体积记录。
    dex_files: Vec<ApkDexFileStat>,
}

impl ApkDexIndex {
    /// 从本地 `.apk`、`.aab` 或 `.dex` 文件构建全量 DEX 符号索引。
    pub fn load_from_path(path: &Path, source_label: String) -> Result<Self, String> {
        let mut file = File::open(path).map_err(|e| format!("Failed to open file: {e}"))?;
        let meta = file
            .metadata()
            .map_err(|e| format!("Failed to stat file: {e}"))?;
        if !meta.is_file() {
            return Err("Target path is not a regular file".to_string());
        }
        let file_len = meta.len();
        if file_len == 0 {
            return Err("File is empty".to_string());
        }
        if file_len > MAX_ARCHIVE_FILE_BYTES {
            return Err(format!(
                "File is too large (> {} MB)",
                MAX_ARCHIVE_FILE_BYTES / (1024 * 1024)
            ));
        }

        let mut head = [0u8; 4];
        file.read_exact(&mut head)
            .map_err(|e| format!("Failed to read file header: {e}"))?;
        file.seek(SeekFrom::Start(0))
            .map_err(|e| format!("Failed to rewind file: {e}"))?;

        let mut classes = Vec::new();
        let mut dex_files = Vec::new();
        let mut type_interner: HashMap<String, Arc<str>> = HashMap::new();
        let mut dex_count = 0usize;

        let mut total_members = 0usize;
        if &head == DEX_MAGIC_PREFIX {
            if file_len > MAX_SINGLE_DEX_BYTES {
                return Err("DEX file exceeds 128 MiB limit".to_string());
            }
            let mut bytes = Vec::with_capacity(file_len as usize);
            file.take(MAX_SINGLE_DEX_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| format!("Failed to read DEX file: {e}"))?;
            if bytes.len() as u64 > MAX_SINGLE_DEX_BYTES {
                return Err("DEX file exceeds 128 MiB limit".to_string());
            }
            let dex_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("classes.dex");
            let dex_name_arc: Arc<str> = Arc::from(dex_name);
            let stat = parse_single_dex(
                &bytes,
                file_len,
                dex_name_arc,
                &mut type_interner,
                &mut classes,
                &mut total_members,
            )?;
            dex_files.push(stat);
            dex_count = 1;
        } else {
            let entries = read_zip_dex_entries(&mut file, file_len)?;
            if entries.is_empty() {
                return Err(
                    "No classes*.dex entries found in archive (expected .apk or .aab)".to_string(),
                );
            }
            let mut total_bytes = 0u64;
            for entry in entries {
                let bytes = extract_zip_entry(&mut file, file_len, &entry, MAX_SINGLE_DEX_BYTES)?;
                total_bytes = total_bytes.saturating_add(bytes.len() as u64);
                if total_bytes > MAX_TOTAL_DEX_BYTES {
                    return Err("Total extracted DEX size exceeds 512 MiB limit".to_string());
                }
                let display_name = normalize_dex_display_name(&entry.name);
                let dex_name_arc: Arc<str> = Arc::from(display_name.as_str());
                let stat = parse_single_dex(
                    &bytes,
                    entry.compressed_size,
                    dex_name_arc,
                    &mut type_interner,
                    &mut classes,
                    &mut total_members,
                )?;
                dex_files.push(stat);
                dex_count += 1;
            }
        }

        let mut by_name = HashMap::with_capacity(classes.len());
        let mut method_count = 0usize;
        let mut field_count = 0usize;
        let mut pkg_counts: HashMap<String, usize> = HashMap::new();
        for (idx, cls) in classes.iter().enumerate() {
            by_name.entry(cls.class_name.clone()).or_insert(idx);
            method_count += cls.methods.len();
            field_count += cls.fields.len();
            if !cls.package_name.is_empty() && !is_framework_package(&cls.package_name) {
                let prefix = package_group_prefix(&cls.package_name);
                *pkg_counts.entry(prefix).or_insert(0) += 1;
            }
        }

        let mut top_packages: Vec<ApkPackageGroup> = pkg_counts
            .into_iter()
            .map(|(prefix, class_count)| ApkPackageGroup {
                prefix,
                class_count,
            })
            .collect();
        top_packages.sort_by(|a, b| {
            b.class_count
                .cmp(&a.class_count)
                .then_with(|| a.prefix.cmp(&b.prefix))
        });
        top_packages.truncate(24);

        Ok(Self {
            source_label,
            dex_count,
            method_count,
            field_count,
            classes,
            by_name,
            top_packages,
            dex_files,
        })
    }

    /// 返回各 DEX 文件头部 64K 引用统计与体积记录。
    pub fn dex_files(&self) -> &[ApkDexFileStat] {
        &self.dex_files
    }

    /// 判断索引中是否存在指定全限定类名。
    pub fn contains_class(&self, class_name: &str) -> bool {
        self.by_name.contains_key(class_name)
    }

    /// 按包名前缀聚合 DEX 类/成员数，并按 `(1 + fields + methods * 4)` 权重将各 DEX 字节数分摊估算到包级。
    /// 若传入 `mapping`，则优先使用还原后的原始包名前缀。
    pub fn compute_dex_package_stats(&self, mapping: Option<&Mapping>) -> Vec<ApkDexPackageStat> {
        let mut dex_raw_sizes: HashMap<&str, u64> = HashMap::with_capacity(self.dex_files.len());
        for df in &self.dex_files {
            *dex_raw_sizes.entry(df.dex_name.as_str()).or_insert(0) += df.raw_size;
        }
        let mut dex_total_weight: HashMap<&str, u64> = HashMap::with_capacity(self.dex_files.len());
        for cls in &self.classes {
            let w = 1u64
                .saturating_add(cls.fields.len() as u64)
                .saturating_add((cls.methods.len() as u64).saturating_mul(4));
            *dex_total_weight.entry(cls.dex_name.as_ref()).or_insert(0) += w;
        }

        let mut agg: HashMap<String, ApkDexPackageStat> = HashMap::new();
        for cls in &self.classes {
            let mapped = mapping.and_then(|m| m.lookup_original_name_ref(&cls.class_name));
            let pkg = match mapped {
                Some(orig) => orig.rsplit_once('.').map(|(p, _)| p).unwrap_or(""),
                None => cls.package_name.as_str(),
            };
            let prefix = if pkg.is_empty() {
                "(default)".to_string()
            } else {
                package_group_prefix(pkg)
            };
            let w = 1u64
                .saturating_add(cls.fields.len() as u64)
                .saturating_add((cls.methods.len() as u64).saturating_mul(4));
            let dex_raw = dex_raw_sizes
                .get(cls.dex_name.as_ref())
                .copied()
                .unwrap_or(0);
            let total_w = dex_total_weight
                .get(cls.dex_name.as_ref())
                .copied()
                .unwrap_or(1)
                .max(1);
            let est_bytes =
                ((dex_raw as u128).saturating_mul(w as u128) / (total_w as u128)) as u64;

            let entry = agg.entry(prefix.clone()).or_insert(ApkDexPackageStat {
                prefix,
                class_count: 0,
                method_count: 0,
                field_count: 0,
                estimated_bytes: 0,
            });
            entry.class_count += 1;
            entry.method_count += cls.methods.len();
            entry.field_count += cls.fields.len();
            entry.estimated_bytes = entry.estimated_bytes.saturating_add(est_bytes);
        }

        let mut out: Vec<ApkDexPackageStat> = agg.into_values().collect();
        out.sort_by(|a, b| {
            b.estimated_bytes
                .cmp(&a.estimated_bytes)
                .then_with(|| b.method_count.cmp(&a.method_count))
                .then_with(|| a.prefix.cmp(&b.prefix))
        });
        out.truncate(60);
        out
    }

    /// 返回已索引的类总数。
    pub fn class_count(&self) -> usize {
        self.classes.len()
    }

    /// 返回业务包名前缀分组统计列表。
    pub fn top_packages(&self) -> &[ApkPackageGroup] {
        &self.top_packages
    }

    /// 检索类名（同时匹配 DEX 真实类名与 `mapping.txt` 还原后的原始类名）。
    ///
    /// 热路径针对 ASCII 查询采用零分配忽略大小写匹配 + 借用 `Mapping` 原名 + Top-K 部分选择排序，
    /// 可在 15 万+ 类规模下保持毫秒级响应。
    #[allow(clippy::too_many_arguments)]
    pub fn search_classes(
        &self,
        query: &str,
        package_prefix: Option<&str>,
        dex_name: Option<&str>,
        hide_framework: bool,
        hide_inner: bool,
        mapping: Option<&Mapping>,
        limit: usize,
    ) -> ApkClassSearchResult {
        let q_raw = query.trim();
        let pkg_raw = package_prefix.map(str::trim).filter(|s| !s.is_empty());
        let dex_filter = dex_name.map(str::trim).filter(|s| !s.is_empty());
        let ascii_mode = q_raw.is_ascii() && pkg_raw.is_none_or(str::is_ascii);
        let q = if ascii_mode {
            q_raw.to_ascii_lowercase()
        } else {
            q_raw.to_lowercase()
        };
        let pkg_filter = pkg_raw.map(|s| {
            if ascii_mode {
                s.to_ascii_lowercase()
            } else {
                s.to_lowercase()
            }
        });
        let pkg_prefix_dot = pkg_filter.as_ref().map(|pf| format!("{pf}."));
        let query_targets_fw = !q.is_empty() && is_framework_package(&q);
        let pkg_targets_fw = pkg_filter.as_deref().is_some_and(is_framework_package);
        let query_targets_inner = q.contains('$');
        let cap = limit.clamp(1, 2000);

        let mut scored: Vec<(u8, u8, usize)> = Vec::new();
        for (idx, cls) in self.classes.iter().enumerate() {
            if let Some(df) = dex_filter
                && cls.dex_name.as_ref() != df
            {
                continue;
            }
            if hide_framework
                && dex_filter.is_none()
                && is_framework_package(&cls.package_name)
                && !query_targets_fw
                && !pkg_targets_fw
            {
                continue;
            }
            if hide_inner && !query_targets_inner && cls.simple_name.contains('$') {
                continue;
            }
            let mapped = mapping.and_then(|m| m.lookup_original_name_ref(&cls.class_name));
            if let (Some(pf), Some(pf_dot)) = (pkg_filter.as_deref(), pkg_prefix_dot.as_deref()) {
                let in_pkg = if ascii_mode {
                    cls.package_name.eq_ignore_ascii_case(pf)
                        || starts_with_ascii_icase(&cls.package_name, pf_dot)
                        || mapped.is_some_and(|ml| starts_with_ascii_icase(ml, pf_dot))
                } else {
                    let pkg_lc = cls.package_name.to_lowercase();
                    pkg_lc == pf
                        || pkg_lc.starts_with(pf_dot)
                        || mapped.is_some_and(|ml| ml.to_lowercase().starts_with(pf_dot))
                };
                if !in_pkg {
                    continue;
                }
            }
            let noise_tier: u8 = if is_generated_noise_class(&cls.simple_name) {
                2
            } else if cls.simple_name.contains('$') {
                1
            } else {
                0
            };
            if q.is_empty() {
                let rank = if is_framework_package(&cls.package_name) {
                    3
                } else {
                    noise_tier
                };
                scored.push((rank, noise_tier, idx));
                continue;
            }
            let mapped_simple = mapped.map(|s| s.rsplit('.').next().unwrap_or(s));
            let rank = if ascii_mode {
                if cls.class_name.eq_ignore_ascii_case(&q)
                    || mapped.is_some_and(|m| m.eq_ignore_ascii_case(&q))
                {
                    0
                } else if cls.simple_name.eq_ignore_ascii_case(&q)
                    || mapped_simple.is_some_and(|s| s.eq_ignore_ascii_case(&q))
                {
                    1
                } else if starts_with_ascii_icase(&cls.simple_name, &q)
                    || mapped_simple.is_some_and(|s| starts_with_ascii_icase(s, &q))
                {
                    2
                } else if contains_ascii_icase(&cls.class_name, &q)
                    || mapped.is_some_and(|m| contains_ascii_icase(m, &q))
                {
                    3
                } else {
                    continue;
                }
            } else {
                let name_lc = cls.class_name.to_lowercase();
                let simple_lc = cls.simple_name.to_lowercase();
                let mapped_lc = mapped.map(str::to_lowercase);
                let mapped_simple_lc = mapped_lc
                    .as_deref()
                    .map(|s| s.rsplit('.').next().unwrap_or(s));
                if name_lc == q || mapped_lc.as_deref() == Some(q.as_str()) {
                    0
                } else if simple_lc == q || mapped_simple_lc == Some(q.as_str()) {
                    1
                } else if simple_lc.starts_with(&q)
                    || mapped_simple_lc.is_some_and(|s| s.starts_with(&q))
                {
                    2
                } else if name_lc.contains(&q)
                    || mapped_lc.as_deref().is_some_and(|s| s.contains(&q))
                {
                    3
                } else {
                    continue;
                }
            };
            scored.push((rank, noise_tier, idx));
        }

        let total_matched = scored.len();
        let classes_ref = &self.classes;
        let cmp = |a: &(u8, u8, usize), b: &(u8, u8, usize)| {
            a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)).then_with(|| {
                classes_ref[a.2]
                    .class_name
                    .cmp(&classes_ref[b.2].class_name)
            })
        };
        if scored.len() > cap {
            scored.select_nth_unstable_by(cap, cmp);
            scored.truncate(cap);
        }
        scored.sort_by(cmp);

        let items = scored
            .into_iter()
            .map(|(_, _, idx)| {
                let cls = &self.classes[idx];
                let mapped_original = mapping.and_then(|m| m.lookup_original_name(&cls.class_name));
                ApkClassSummary {
                    class_name: cls.class_name.clone(),
                    simple_name: cls.simple_name.clone(),
                    package_name: cls.package_name.clone(),
                    mapped_original,
                    dex_name: cls.dex_name.to_string(),
                    source_file: cls.source_file.clone(),
                    access_flags: format_class_modifiers(cls.access_flags),
                    field_count: cls.fields.len(),
                    method_count: cls.methods.len(),
                }
            })
            .collect();

        ApkClassSearchResult {
            total_matched,
            items,
        }
    }

    /// 获取指定类（按 DEX 真实类名或原始映射类名）的完整结构详情与 Java 声明存根代码。
    pub fn get_class_detail(
        &self,
        class_name: &str,
        mapping: Option<&Mapping>,
    ) -> Option<ApkClassDetail> {
        let trimmed = class_name.trim();
        let idx = self.by_name.get(trimmed).copied().or_else(|| {
            let obf = mapping?.lookup_obfuscated_name(trimmed)?;
            self.by_name.get(&obf).copied()
        })?;
        let cls = &self.classes[idx];
        let mapped_members = mapping.and_then(|m| m.lookup_class_members(&cls.class_name).ok()?);
        let mapped_original = mapped_members
            .as_ref()
            .map(|mm| mm.original_class.clone())
            .or_else(|| mapping.and_then(|m| m.lookup_original_name(&cls.class_name)));

        let fields: Vec<ApkFieldInfo> = cls
            .fields
            .iter()
            .map(|f| ApkFieldInfo {
                name: f.name.clone(),
                mapped_name: mapped_members.as_ref().and_then(|mm| {
                    mm.fields_by_obf
                        .get(&f.name)
                        .filter(|v| !v.is_empty())
                        .map(|v| v.join(" / "))
                }),
                field_type: f.field_type.to_string(),
                modifiers: format_field_modifiers(f.access_flags),
                is_static: f.is_static,
            })
            .collect();

        let methods: Vec<ApkMethodInfo> = cls
            .methods
            .iter()
            .map(|m| ApkMethodInfo {
                name: m.name.clone(),
                mapped_name: mapped_members.as_ref().and_then(|mm| {
                    mm.methods_by_obf
                        .get(&m.name)
                        .filter(|v| !v.is_empty())
                        .map(|v| v.join(" / "))
                }),
                return_type: m.return_type.to_string(),
                params: m.params.iter().map(|p| p.to_string()).collect(),
                modifiers: format_method_modifiers(m.access_flags),
                is_direct: m.is_direct,
                has_code: m.has_code,
            })
            .collect();

        let stub_code = build_java_stub(cls, mapped_original.as_deref(), &fields, &methods);

        Some(ApkClassDetail {
            class_name: cls.class_name.clone(),
            mapped_original,
            dex_name: cls.dex_name.to_string(),
            source_file: cls.source_file.clone().or_else(|| {
                mapped_members
                    .as_ref()
                    .and_then(|mm| mm.source_file.clone())
            }),
            modifiers: format_class_modifiers(cls.access_flags),
            superclass: cls.superclass.as_ref().map(|s| s.to_string()),
            interfaces: cls.interfaces.iter().map(|s| s.to_string()).collect(),
            fields,
            methods,
            stub_code,
        })
    }

    /// 针对目标类名与可选成员名（方法/字段）执行四态 R8 混淆与裁剪诊断：
    /// - `kept`：原名直接存在于 DEX 中（且若指定成员，目标成员也存在）；
    /// - `obfuscated`：原名不在 DEX，但通过 `mapping.txt` 映射到存在于 DEX 的混淆类（且目标成员存在）；
    /// - `member_missing`：类在 DEX 中存在，但目标方法或字段缺失（典型反射/序列化/JNI 崩溃）；
    /// - `stripped`：类本身在 DEX 中未找到（可能被 R8 裁剪、内联或未打入当前包）。
    pub fn diagnose_symbol(
        &self,
        class_query: &str,
        member_query: Option<&str>,
        mapping: Option<&Mapping>,
    ) -> SymbolDiagnostic {
        let queried_class = class_query.trim().to_string();
        let queried_member = member_query
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let has_mapping = mapping.is_some();

        let direct_idx = self.by_name.get(&queried_class).copied();
        let mapped_obf = mapping.and_then(|m| m.lookup_obfuscated_name(&queried_class));
        let mapped_orig_of_query = mapping.and_then(|m| m.lookup_original_name(&queried_class));

        let (resolved_idx, was_obfuscated) = if let Some(idx) = direct_idx {
            let obf_note = mapped_orig_of_query
                .as_deref()
                .is_some_and(|orig| orig != queried_class);
            (Some(idx), obf_note)
        } else if let Some(ref obf_name) = mapped_obf {
            (self.by_name.get(obf_name).copied(), true)
        } else {
            (None, false)
        };

        let Some(idx) = resolved_idx else {
            let keep_target = mapped_orig_of_query
                .clone()
                .unwrap_or_else(|| queried_class.clone());
            let mut rules = vec![format!("-keep class {keep_target} {{ *; }}")];
            if let Some(ref mem) = queried_member {
                rules.insert(
                    0,
                    format!("-keepclassmembers class {keep_target} {{\n    *** {mem}(...);\n}}"),
                );
            }
            return SymbolDiagnostic {
                status: "stripped".to_string(),
                queried_class: queried_class.clone(),
                queried_member,
                resolved_dex_class: None,
                mapped_original_class: mapped_orig_of_query,
                mapped_obfuscated_class: mapped_obf,
                matched_members: Vec::new(),
                has_mapping,
                suggested_keep_rules: rules,
                similar_classes: self.find_similar_classes(&queried_class, mapping, 5),
            };
        };

        let cls = &self.classes[idx];
        let mapped_members = mapping.and_then(|m| m.lookup_class_members(&cls.class_name).ok()?);
        let mapped_original_class = mapped_members
            .as_ref()
            .map(|mm| mm.original_class.clone())
            .or_else(|| mapped_orig_of_query.clone());
        let mapped_obfuscated_class = mapped_obf.clone().or_else(|| {
            if was_obfuscated {
                Some(cls.class_name.clone())
            } else {
                None
            }
        });

        let mut matched_members = Vec::new();
        let mut member_ok = true;
        let mut member_direct_hit = false;
        let mut member_mapped_only_hit = false;

        if let Some(ref mem_q) = queried_member {
            let target_obf_methods: Vec<String> = mapped_members
                .as_ref()
                .and_then(|mm| mm.methods_by_orig.get(mem_q).cloned())
                .unwrap_or_default();
            let target_obf_fields: Vec<String> = mapped_members
                .as_ref()
                .and_then(|mm| mm.fields_by_orig.get(mem_q).cloned())
                .unwrap_or_default();

            for m in &cls.methods {
                let direct_hit = m.name == *mem_q;
                let mapped_hit = target_obf_methods.iter().any(|obf| obf == &m.name);
                if direct_hit || mapped_hit {
                    if direct_hit {
                        member_direct_hit = true;
                    } else {
                        member_mapped_only_hit = true;
                    }
                    let note = if mapped_hit && !direct_hit {
                        format!(" [mapped from {mem_q}]")
                    } else {
                        String::new()
                    };
                    matched_members.push(format!(
                        "{} {} {}({}){note}",
                        format_method_modifiers(m.access_flags),
                        m.return_type,
                        m.name,
                        m.params
                            .iter()
                            .map(|p| p.as_ref())
                            .collect::<Vec<_>>()
                            .join(", ")
                    ));
                }
            }
            for f in &cls.fields {
                let direct_hit = f.name == *mem_q;
                let mapped_hit = target_obf_fields.iter().any(|obf| obf == &f.name);
                if direct_hit || mapped_hit {
                    if direct_hit {
                        member_direct_hit = true;
                    } else {
                        member_mapped_only_hit = true;
                    }
                    let note = if mapped_hit && !direct_hit {
                        format!(" [mapped from {mem_q}]")
                    } else {
                        String::new()
                    };
                    matched_members.push(format!(
                        "{} {} {}{note}",
                        format_field_modifiers(f.access_flags),
                        f.field_type,
                        f.name
                    ));
                }
            }
            member_ok = !matched_members.is_empty();
        }

        let direct_hit_was_renamed = if member_direct_hit {
            if let (Some(mem_q), Some(mm)) = (queried_member.as_ref(), mapped_members.as_ref()) {
                let method_renamed = mm.methods_by_obf.get(mem_q).is_some_and(|origs| {
                    origs
                        .iter()
                        .any(|orig| orig != mem_q && !orig.contains('.'))
                });
                let field_renamed = mm
                    .fields_by_obf
                    .get(mem_q)
                    .is_some_and(|origs| origs.iter().any(|orig| orig != mem_q));
                method_renamed || field_renamed
            } else {
                false
            }
        } else {
            false
        };
        let member_was_obfuscated =
            (!member_direct_hit && member_mapped_only_hit) || direct_hit_was_renamed;
        let status = if !member_ok {
            "member_missing"
        } else if was_obfuscated || member_was_obfuscated {
            "obfuscated"
        } else {
            "kept"
        };

        let keep_cls = mapped_original_class
            .clone()
            .unwrap_or_else(|| cls.class_name.clone());
        // 当用户传入的是混淆成员名（如 a.b#y）且映射表可还原为本类原始成员名时，生成的 -keep 规则应使用原始成员名
        let keep_member: Option<String> = queried_member.as_ref().map(|mem_q| {
            if member_direct_hit && let Some(mm) = mapped_members.as_ref() {
                if let Some(orig) = mm
                    .methods_by_obf
                    .get(mem_q)
                    .and_then(|v| v.iter().find(|n| !n.contains('.')))
                {
                    return orig.clone();
                }
                if let Some(orig) = mm.fields_by_obf.get(mem_q).and_then(|v| v.first()) {
                    return orig.clone();
                }
            }
            mem_q.clone()
        });
        let suggested_keep_rules = match (status, keep_member.as_deref()) {
            ("member_missing", Some("<init>")) => vec![
                format!("-keepclassmembers class {keep_cls} {{\n    public <init>(...);\n}}"),
                format!("-keep class {keep_cls} {{ *; }}"),
            ],
            ("member_missing", Some(mem)) => vec![
                format!(
                    "-keepclassmembers class {keep_cls} {{\n    *** {mem}(...);\n    *** {mem};\n}}"
                ),
                format!("-keep class {keep_cls} {{ *; }}"),
            ],
            ("obfuscated", Some("<init>")) => {
                if was_obfuscated {
                    vec![format!(
                        "-keep class {keep_cls} {{\n    public <init>(...);\n}}"
                    )]
                } else {
                    vec![format!(
                        "-keepclassmembers class {keep_cls} {{\n    public <init>(...);\n}}"
                    )]
                }
            }
            ("obfuscated", Some(mem)) => {
                if was_obfuscated {
                    vec![format!(
                        "-keep class {keep_cls} {{\n    *** {mem}(...);\n    *** {mem};\n}}"
                    )]
                } else {
                    vec![format!(
                        "-keepclassmembers class {keep_cls} {{\n    *** {mem}(...);\n    *** {mem};\n}}"
                    )]
                }
            }
            ("obfuscated", None) => vec![format!("-keep class {keep_cls} {{ *; }}")],
            _ => Vec::new(),
        };

        SymbolDiagnostic {
            status: status.to_string(),
            queried_class,
            queried_member,
            resolved_dex_class: Some(cls.class_name.clone()),
            mapped_original_class,
            mapped_obfuscated_class,
            matched_members,
            has_mapping,
            suggested_keep_rules,
            similar_classes: Vec::new(),
        }
    }

    /// 查找与未命中查询最相似的前 `limit` 个候选类名（按简单名精确匹配 / 子串匹配优先级排序）。
    fn find_similar_classes(
        &self,
        queried_class: &str,
        mapping: Option<&Mapping>,
        limit: usize,
    ) -> Vec<String> {
        let simple = queried_class
            .rsplit('.')
            .next()
            .unwrap_or(queried_class)
            .to_ascii_lowercase();
        if simple.len() < 2 {
            return Vec::new();
        }
        let mut hits: Vec<(u8, String)> = Vec::new();
        for cls in &self.classes {
            let s_lc = cls.simple_name.to_ascii_lowercase();
            let mapped = mapping.and_then(|m| m.lookup_original_name(&cls.class_name));
            let m_simple_lc = mapped
                .as_deref()
                .map(|m| m.rsplit('.').next().unwrap_or(m).to_ascii_lowercase());
            let rank = if s_lc == simple || m_simple_lc.as_deref() == Some(simple.as_str()) {
                0
            } else if s_lc.contains(&simple)
                || m_simple_lc
                    .as_deref()
                    .is_some_and(|ms| ms.contains(&simple))
            {
                1
            } else {
                continue;
            };
            let label = match mapped {
                Some(orig) if orig != cls.class_name => format!("{orig} -> {}", cls.class_name),
                _ => cls.class_name.clone(),
            };
            hits.push((rank, label));
        }
        hits.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        hits.truncate(limit);
        hits.into_iter().map(|(_, s)| s).collect()
    }
}

/// 零分配 ASCII 忽略大小写前缀匹配（`needle_lc` 须已转为小写）。
#[inline]
fn starts_with_ascii_icase(haystack: &str, needle_lc: &str) -> bool {
    let hb = haystack.as_bytes();
    let nb = needle_lc.as_bytes();
    hb.len() >= nb.len() && hb[..nb.len()].eq_ignore_ascii_case(nb)
}

/// 零分配 ASCII 忽略大小写子串匹配（`needle_lc` 须已转为小写）。
#[inline]
fn contains_ascii_icase(haystack: &str, needle_lc: &str) -> bool {
    let hb = haystack.as_bytes();
    let nb = needle_lc.as_bytes();
    if nb.is_empty() {
        return true;
    }
    hb.windows(nb.len()).any(|w| w.eq_ignore_ascii_case(nb))
}

/// 判断是否为 Android/R8 生成的噪音类（`R`、`R$*`、`BuildConfig`、合成 lambda 等），用于在默认列表中后置排序。
fn is_generated_noise_class(simple_name: &str) -> bool {
    simple_name == "R"
        || simple_name.starts_with("R$")
        || simple_name == "BuildConfig"
        || simple_name.contains("$$ExternalSynthetic")
        || simple_name.contains("$$Lambda")
}

/// 判断是否为常见系统或三方框架包名，用于在默认视图中优先展示业务类。
fn is_framework_package(pkg: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "android.",
        "androidx.",
        "kotlin.",
        "kotlinx.",
        "java.",
        "javax.",
        "dalvik.",
        "sun.",
        "org.json",
        "org.w3c.",
        "org.xml.",
        "org.apache.",
    ];
    PREFIXES
        .iter()
        .any(|p| pkg == p.trim_end_matches('.') || pkg.starts_with(p))
}

/// 将包名归并至前 3 段（如 `com.example.feature.ui` -> `com.example.feature`）以便左侧快捷筛选。
fn package_group_prefix(pkg: &str) -> String {
    let mut parts = pkg.split('.').take(3);
    let collected: Vec<&str> = parts.by_ref().collect();
    collected.join(".")
}

/// 拆分全限定类名为 `(package_name, simple_name)`。
fn split_fqcn(fqcn: &str) -> (String, String) {
    match fqcn.rsplit_once('.') {
        Some((pkg, simple)) => (pkg.to_string(), simple.to_string()),
        None => (String::new(), fqcn.to_string()),
    }
}

#[cfg(test)]
mod tests;
