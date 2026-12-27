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

fn read_u16_le(buf: &[u8], off: usize) -> Option<u16> {
    let b = buf.get(off..off + 2)?;
    Some(u16::from_le_bytes([b[0], b[1]]))
}

fn read_u32_le(buf: &[u8], off: usize) -> Option<u32> {
    let b = buf.get(off..off + 4)?;
    Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

fn read_u64_le(buf: &[u8], off: usize) -> Option<u64> {
    let b = buf.get(off..off + 8)?;
    Some(u64::from_le_bytes([
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
    ]))
}

/// 读取 ZIP 中央目录并提取所有 `classes*.dex` 条目元数据。
fn read_zip_dex_entries(file: &mut File, file_len: u64) -> Result<Vec<ZipDexEntry>, String> {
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
fn extract_zip_entry(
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

/// 解析 DEX MUTF-8 字符串表中的单个字符串项（受 `MAX_DEX_STRING_BYTES` 上限保护）。
fn read_dex_string(data: &[u8], str_data_off: usize) -> Option<String> {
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
fn intern_type(interner: &mut HashMap<String, Arc<str>>, name: String) -> Arc<str> {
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
fn parse_single_dex(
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

/// 格式化 DEX 类访问修饰符与类型关键字。
fn format_class_modifiers(flags: u32) -> String {
    let mut parts = Vec::new();
    if flags & 0x0001 != 0 {
        parts.push("public");
    } else if flags & 0x0002 != 0 {
        parts.push("private");
    } else if flags & 0x0004 != 0 {
        parts.push("protected");
    }
    if flags & 0x0008 != 0 {
        parts.push("static");
    }
    if flags & 0x0010 != 0 && (flags & 0x4000) == 0 {
        parts.push("final");
    }
    if flags & 0x0200 != 0 {
        parts.push(if flags & 0x2000 != 0 {
            "@interface"
        } else {
            "interface"
        });
    } else if flags & 0x4000 != 0 {
        parts.push("enum");
    } else {
        if flags & 0x0400 != 0 {
            parts.push("abstract");
        }
        parts.push("class");
    }
    parts.join(" ")
}

/// 格式化字段访问修饰符。
fn format_field_modifiers(flags: u32) -> String {
    let mut parts = Vec::new();
    if flags & 0x0001 != 0 {
        parts.push("public");
    } else if flags & 0x0002 != 0 {
        parts.push("private");
    } else if flags & 0x0004 != 0 {
        parts.push("protected");
    }
    if flags & 0x0008 != 0 {
        parts.push("static");
    }
    if flags & 0x0010 != 0 {
        parts.push("final");
    }
    if flags & 0x0040 != 0 {
        parts.push("volatile");
    }
    if flags & 0x0080 != 0 {
        parts.push("transient");
    }
    parts.join(" ")
}

/// 格式化方法访问修饰符。
fn format_method_modifiers(flags: u32) -> String {
    let mut parts = Vec::new();
    if flags & 0x0001 != 0 {
        parts.push("public");
    } else if flags & 0x0002 != 0 {
        parts.push("private");
    } else if flags & 0x0004 != 0 {
        parts.push("protected");
    }
    if flags & 0x0008 != 0 {
        parts.push("static");
    }
    if flags & 0x0010 != 0 {
        parts.push("final");
    }
    if flags & 0x0020 != 0 {
        parts.push("synchronized");
    }
    if flags & 0x0400 != 0 {
        parts.push("abstract");
    }
    if flags & 0x0100 != 0 {
        parts.push("native");
    }
    parts.join(" ")
}

/// 拆分 Java 类型名中的基础类型与末尾数组后缀 `[]`。
fn split_array_type(ty: &str) -> (&str, &str) {
    let trimmed = ty.trim_end_matches("[]");
    (trimmed, &ty[trimmed.len()..])
}

/// 依据短名映射表将全限定类型名缩短（保留数组后缀 `[]`）。
fn shorten_type(short_map: &HashMap<String, String>, ty: &str) -> String {
    let (base, dims) = split_array_type(ty);
    match short_map.get(base) {
        Some(short) => format!("{short}{dims}"),
        None => ty.to_string(),
    }
}

/// 由纯 Rust 符号表生成可读的 Java 类声明存根（自动生成 `import` 缩短类型名，未安装 `jadx` 时即可清晰核对签名）。
fn build_java_stub(
    cls: &IndexedClass,
    mapped_original: Option<&str>,
    fields: &[ApkFieldInfo],
    methods: &[ApkMethodInfo],
) -> String {
    use std::collections::{BTreeSet, HashSet};

    // 收集所有引用到的基础全限定类型名
    let mut referenced: HashSet<&str> = HashSet::new();
    fn record<'a>(set: &mut HashSet<&'a str>, ty: &'a str) {
        let (base, _) = split_array_type(ty);
        if base.contains('.') {
            set.insert(base);
        }
    }
    if let Some(ref sup) = cls.superclass
        && sup.as_ref() != "java.lang.Object"
    {
        record(&mut referenced, sup);
    }
    for iface in &cls.interfaces {
        record(&mut referenced, iface);
    }
    for f in fields {
        record(&mut referenced, &f.field_type);
    }
    for m in methods {
        record(&mut referenced, &m.return_type);
        for p in &m.params {
            record(&mut referenced, p);
        }
    }

    // 统计各简单类名对应的不同全限定类名集合，仅对无冲突类型缩短并生成 import
    let mut by_simple: HashMap<&str, BTreeSet<&str>> = HashMap::new();
    for &fqcn in &referenced {
        if let Some((pkg, simple)) = fqcn.rsplit_once('.') {
            if pkg == "java.lang" || (!cls.package_name.is_empty() && pkg == cls.package_name) {
                continue;
            }
            by_simple.entry(simple).or_default().insert(fqcn);
        }
    }

    let mut short_map: HashMap<String, String> = HashMap::new();
    let mut imported_simples: HashSet<String> = HashSet::new();
    let mut imports: Vec<String> = Vec::new();
    for (simple, fqcns) in by_simple {
        if fqcns.len() == 1
            && simple != cls.simple_name
            && let Some(&fqcn) = fqcns.iter().next()
        {
            imports.push(fqcn.to_string());
            imported_simples.insert(simple.to_string());
            short_map.insert(fqcn.to_string(), simple.to_string());
        }
    }
    imports.sort();

    // java.lang 与同包类型在不冲突时直接缩短，不输出 import
    for &fqcn in &referenced {
        if let Some((pkg, simple)) = fqcn.rsplit_once('.')
            && (pkg == "java.lang" || (!cls.package_name.is_empty() && pkg == cls.package_name))
            && simple != cls.simple_name
            && !imported_simples.contains(simple)
        {
            short_map.insert(fqcn.to_string(), simple.to_string());
        }
    }

    let mut out = String::new();
    if !cls.package_name.is_empty() {
        out.push_str(&format!("package {};\n\n", cls.package_name));
    }
    if !imports.is_empty() {
        for imp in &imports {
            out.push_str(&format!("import {imp};\n"));
        }
        out.push('\n');
    }
    if let Some(orig) = mapped_original
        && orig != cls.class_name
    {
        out.push_str(&format!("// R8 Mapping original class: {orig}\n"));
    }
    if let Some(sf) = &cls.source_file {
        out.push_str(&format!("// Source file: {sf} ({})\n", cls.dex_name));
    } else {
        out.push_str(&format!("// DEX: {}\n", cls.dex_name));
    }
    out.push_str(&format!(
        "{} {}",
        format_class_modifiers(cls.access_flags),
        cls.simple_name
    ));
    if let Some(ref sup) = cls.superclass
        && sup.as_ref() != "java.lang.Object"
    {
        out.push_str(&format!(" extends {}", shorten_type(&short_map, sup)));
    }
    if !cls.interfaces.is_empty() {
        let short_ifaces: Vec<String> = cls
            .interfaces
            .iter()
            .map(|i| shorten_type(&short_map, i.as_ref()))
            .collect();
        out.push_str(&format!(" implements {}", short_ifaces.join(", ")));
    }
    out.push_str(" {\n");

    for f in fields {
        let mut line = String::from("    ");
        if !f.modifiers.is_empty() {
            line.push_str(&f.modifiers);
            line.push(' ');
        }
        line.push_str(&format!(
            "{} {};",
            shorten_type(&short_map, &f.field_type),
            f.name
        ));
        if let Some(ref orig) = f.mapped_name
            && orig != &f.name
        {
            line.push_str(&format!(" // mapped: {orig}"));
        }
        out.push_str(&line);
        out.push('\n');
    }

    if !fields.is_empty() && !methods.is_empty() {
        out.push('\n');
    }

    for m in methods {
        let mut line = String::from("    ");
        let params: Vec<String> = m
            .params
            .iter()
            .map(|p| shorten_type(&short_map, p))
            .collect();
        let params_str = params.join(", ");
        let body = if m.has_code {
            " { /* bytecode */ }"
        } else {
            ";"
        };
        if m.name == "<clinit>" {
            // 静态代码块本身即以 static 开头，避免与 ACC_STATIC 修饰符重复拼出 `static static`
            line.push_str(&format!("static{body}"));
        } else {
            if !m.modifiers.is_empty() {
                line.push_str(&m.modifiers);
                line.push(' ');
            }
            if m.name == "<init>" {
                line.push_str(&format!("{}({params_str}){body}", cls.simple_name));
            } else {
                line.push_str(&format!(
                    "{} {}({params_str}){body}",
                    shorten_type(&short_map, &m.return_type),
                    m.name
                ));
            }
        }
        if let Some(ref orig) = m.mapped_name
            && orig != &m.name
        {
            line.push_str(&format!(" // mapped: {orig}"));
        }
        out.push_str(&line);
        out.push('\n');
    }
    out.push_str("}\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::retrace::parse_mapping;
    use flate2::Compression;
    use flate2::write::DeflateEncoder;
    use std::io::Write;

    fn write_uleb128(out: &mut Vec<u8>, mut val: u32) {
        loop {
            let mut byte = (val & 0x7F) as u8;
            val >>= 7;
            if val != 0 {
                byte |= 0x80;
            }
            out.push(byte);
            if val == 0 {
                break;
            }
        }
    }

    /// 构造包含单个类（含 1 个静态字段、1 个方法）的合法最小 DEX 字节流供单元测试使用。
    fn build_synthetic_dex(class_desc: &str, field_name: &str, method_name: &str) -> Vec<u8> {
        let strings = [
            class_desc.to_string(),
            "Ljava/lang/Object;".to_string(),
            "Ljava/lang/String;".to_string(),
            "V".to_string(),
            field_name.to_string(),
            method_name.to_string(),
            "Main.kt".to_string(),
        ];
        // type_ids: 0=class_desc, 1=Object, 2=String, 3=V
        let type_desc_idxs = [0u32, 1, 2, 3];

        let mut data = vec![0u8; DEX_HEADER_SIZE];
        let string_ids_off = data.len() as u32;
        data.resize(data.len() + strings.len() * 4, 0);

        let type_ids_off = data.len() as u32;
        for &d_idx in &type_desc_idxs {
            data.extend_from_slice(&d_idx.to_le_bytes());
        }

        // proto_ids: 0 -> ()V
        let proto_ids_off = data.len() as u32;
        data.extend_from_slice(&3u32.to_le_bytes()); // shorty_idx
        data.extend_from_slice(&3u32.to_le_bytes()); // return_type_idx = V
        data.extend_from_slice(&0u32.to_le_bytes()); // parameters_off = 0

        // field_ids: 0 -> class.field_name : String
        let field_ids_off = data.len() as u32;
        data.extend_from_slice(&0u16.to_le_bytes()); // class_idx
        data.extend_from_slice(&2u16.to_le_bytes()); // type_idx = String
        data.extend_from_slice(&4u32.to_le_bytes()); // name_idx = field_name

        // method_ids: 0 -> class.method_name()V
        let method_ids_off = data.len() as u32;
        data.extend_from_slice(&0u16.to_le_bytes()); // class_idx
        data.extend_from_slice(&0u16.to_le_bytes()); // proto_idx
        data.extend_from_slice(&5u32.to_le_bytes()); // name_idx = method_name

        // class_defs: 0
        let class_defs_off = data.len() as u32;
        data.resize(data.len() + 32, 0);

        // 写入 string_data 并回填 string_ids
        for (i, s) in strings.iter().enumerate() {
            let off = data.len() as u32;
            write_uleb128(&mut data, s.len() as u32);
            data.extend_from_slice(s.as_bytes());
            data.push(0);
            let slot = string_ids_off as usize + i * 4;
            data[slot..slot + 4].copy_from_slice(&off.to_le_bytes());
        }

        // 写入 class_data
        let class_data_off = data.len() as u32;
        write_uleb128(&mut data, 1); // static_fields_size
        write_uleb128(&mut data, 0); // instance_fields_size
        write_uleb128(&mut data, 0); // direct_methods_size
        write_uleb128(&mut data, 1); // virtual_methods_size
        // static field 0, public static (0x09)
        write_uleb128(&mut data, 0);
        write_uleb128(&mut data, 0x09);
        // virtual method 0, public (0x01), code_off=1
        write_uleb128(&mut data, 0);
        write_uleb128(&mut data, 0x01);
        write_uleb128(&mut data, 1);

        // 回填 class_def
        let cd = class_defs_off as usize;
        data[cd..cd + 4].copy_from_slice(&0u32.to_le_bytes()); // class_idx
        data[cd + 4..cd + 8].copy_from_slice(&0x0001u32.to_le_bytes()); // public
        data[cd + 8..cd + 12].copy_from_slice(&1u32.to_le_bytes()); // superclass = Object
        data[cd + 12..cd + 16].copy_from_slice(&0u32.to_le_bytes()); // interfaces_off
        data[cd + 16..cd + 20].copy_from_slice(&6u32.to_le_bytes()); // source_file = Main.kt
        data[cd + 24..cd + 28].copy_from_slice(&class_data_off.to_le_bytes());

        // 回填 header
        data[0..8].copy_from_slice(b"dex\n039\0");
        let file_size = data.len() as u32;
        data[0x20..0x24].copy_from_slice(&file_size.to_le_bytes());
        data[0x24..0x28].copy_from_slice(&(DEX_HEADER_SIZE as u32).to_le_bytes());
        data[0x28..0x2C].copy_from_slice(&DEX_ENDIAN_CONSTANT.to_le_bytes());
        data[0x38..0x3C].copy_from_slice(&(strings.len() as u32).to_le_bytes());
        data[0x3C..0x40].copy_from_slice(&string_ids_off.to_le_bytes());
        data[0x40..0x44].copy_from_slice(&(type_desc_idxs.len() as u32).to_le_bytes());
        data[0x44..0x48].copy_from_slice(&type_ids_off.to_le_bytes());
        data[0x48..0x4C].copy_from_slice(&1u32.to_le_bytes());
        data[0x4C..0x50].copy_from_slice(&proto_ids_off.to_le_bytes());
        data[0x50..0x54].copy_from_slice(&1u32.to_le_bytes());
        data[0x54..0x58].copy_from_slice(&field_ids_off.to_le_bytes());
        data[0x58..0x5C].copy_from_slice(&1u32.to_le_bytes());
        data[0x5C..0x60].copy_from_slice(&method_ids_off.to_le_bytes());
        data[0x60..0x64].copy_from_slice(&1u32.to_le_bytes());
        data[0x64..0x68].copy_from_slice(&class_defs_off.to_le_bytes());
        data
    }

    /// 构造包含单或多个文件的最小有效 ZIP（支持 STORED / DEFLATE）。
    fn build_synthetic_zip(entries: &[(&str, &[u8], u16)]) -> Vec<u8> {
        let mut zip = Vec::new();
        let mut central = Vec::new();
        for &(name, raw, method) in entries {
            let payload = if method == 8 {
                let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
                enc.write_all(raw).unwrap();
                enc.finish().unwrap()
            } else {
                raw.to_vec()
            };
            let local_off = zip.len() as u32;
            let name_bytes = name.as_bytes();
            zip.extend_from_slice(b"PK\x03\x04");
            zip.extend_from_slice(&20u16.to_le_bytes()); // version needed
            zip.extend_from_slice(&0u16.to_le_bytes()); // flags
            zip.extend_from_slice(&method.to_le_bytes());
            zip.extend_from_slice(&0u32.to_le_bytes()); // mod time/date
            zip.extend_from_slice(&0u32.to_le_bytes()); // crc32 (unused by indexer)
            zip.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            zip.extend_from_slice(&(raw.len() as u32).to_le_bytes());
            zip.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            zip.extend_from_slice(&0u16.to_le_bytes()); // extra len
            zip.extend_from_slice(name_bytes);
            zip.extend_from_slice(&payload);

            central.extend_from_slice(b"PK\x01\x02");
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&method.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            central.extend_from_slice(&(raw.len() as u32).to_le_bytes());
            central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&local_off.to_le_bytes());
            central.extend_from_slice(name_bytes);
        }
        let cd_off = zip.len() as u32;
        zip.extend_from_slice(&central);
        zip.extend_from_slice(b"PK\x05\x06");
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        zip.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        zip.extend_from_slice(&(central.len() as u32).to_le_bytes());
        zip.extend_from_slice(&cd_off.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip
    }

    #[test]
    fn test_descriptor_to_java_type() {
        assert_eq!(
            descriptor_to_java_type("Ljava/lang/String;"),
            "java.lang.String"
        );
        assert_eq!(descriptor_to_java_type("[I"), "int[]");
        assert_eq!(
            descriptor_to_java_type("[[Lcom/demo/Foo$Bar;"),
            "com.demo.Foo$Bar[][]"
        );
        assert_eq!(descriptor_to_java_type("V"), "void");
    }

    #[test]
    fn test_zip_stored_and_deflate_and_aab_dex_extraction() {
        let dex1 = build_synthetic_dex("La/b;", "x", "y");
        let dex2 = build_synthetic_dex("Lcom/demo/Kept;", "TAG", "run");
        let zip_bytes = build_synthetic_zip(&[
            ("classes.dex", &dex1, 0),
            ("base/dex/classes2.dex", &dex2, 8),
        ]);
        let tmp =
            std::env::temp_dir().join(format!("logcat_studio_dex_test_{}.aab", std::process::id()));
        std::fs::write(&tmp, &zip_bytes).unwrap();
        let idx = ApkDexIndex::load_from_path(&tmp, "demo.aab".to_string()).unwrap();
        let _ = std::fs::remove_file(&tmp);

        assert_eq!(idx.dex_count, 2);
        assert_eq!(idx.class_count(), 2);
        assert_eq!(idx.method_count, 2);
        assert_eq!(idx.field_count, 2);

        let mapping = parse_mapping(
            "\
com.demo.Secret -> a.b:
    java.lang.String apiKey -> x
    1:1:void execute():10:10 -> y
",
        );

        // 1. kept
        let d_kept = idx.diagnose_symbol("com.demo.Kept", Some("run"), Some(&mapping));
        assert_eq!(d_kept.status, "kept");
        assert_eq!(d_kept.resolved_dex_class.as_deref(), Some("com.demo.Kept"));

        // 2. obfuscated
        let d_obf = idx.diagnose_symbol("com.demo.Secret", Some("execute"), Some(&mapping));
        assert_eq!(d_obf.status, "obfuscated");
        assert_eq!(d_obf.resolved_dex_class.as_deref(), Some("a.b"));
        assert_eq!(d_obf.matched_members.len(), 1);
        assert!(!d_obf.suggested_keep_rules.is_empty());

        // 3. member_missing
        let d_miss = idx.diagnose_symbol("com.demo.Kept", Some("removedMethod"), Some(&mapping));
        assert_eq!(d_miss.status, "member_missing");
        assert!(!d_miss.suggested_keep_rules.is_empty());

        // 4. stripped
        let d_strip = idx.diagnose_symbol("com.demo.Gone", None, Some(&mapping));
        assert_eq!(d_strip.status, "stripped");
        assert!(d_strip.resolved_dex_class.is_none());
        assert!(!d_strip.suggested_keep_rules.is_empty());

        // detail stub includes mapped original names
        let detail = idx
            .get_class_detail("com.demo.Secret", Some(&mapping))
            .unwrap();
        assert_eq!(detail.class_name, "a.b");
        assert_eq!(detail.mapped_original.as_deref(), Some("com.demo.Secret"));
        assert!(detail.stub_code.contains("// mapped: execute"));
        assert!(detail.stub_code.contains("// mapped: apiKey"));
    }

    #[test]
    fn test_malformed_dex_and_zip_bomb_rejected() {
        let bad =
            std::env::temp_dir().join(format!("logcat_studio_bad_dex_{}.dex", std::process::id()));
        std::fs::write(&bad, b"dex\n039\0short").unwrap();
        assert!(ApkDexIndex::load_from_path(&bad, "bad.dex".into()).is_err());
        let _ = std::fs::remove_file(&bad);

        let entry = ZipDexEntry {
            name: "classes.dex".into(),
            method: 8,
            compressed_size: 16,
            uncompressed_size: MAX_SINGLE_DEX_BYTES + 1,
            local_header_offset: 0,
        };
        let cursor =
            std::env::temp_dir().join(format!("logcat_studio_bomb_{}.apk", std::process::id()));
        std::fs::write(&cursor, [0u8; 64]).unwrap();
        let mut f = File::open(&cursor).unwrap();
        assert!(extract_zip_entry(&mut f, 64, &entry, MAX_SINGLE_DEX_BYTES).is_err());
        let _ = std::fs::remove_file(&cursor);

        // 验证 ZIP 头部谎报小 uncompressed_size 但实际 DEFLATE 解压超限时仍被拒绝
        let inflated = vec![b'A'; 64];
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
        enc.write_all(&inflated).unwrap();
        let compressed = enc.finish().unwrap();
        let name_bytes = b"classes.dex";
        let mut fake_zip = Vec::new();
        fake_zip.extend_from_slice(b"PK\x03\x04");
        fake_zip.extend_from_slice(&20u16.to_le_bytes());
        fake_zip.extend_from_slice(&0u16.to_le_bytes());
        fake_zip.extend_from_slice(&8u16.to_le_bytes());
        fake_zip.extend_from_slice(&0u32.to_le_bytes());
        fake_zip.extend_from_slice(&0u32.to_le_bytes());
        fake_zip.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
        fake_zip.extend_from_slice(&16u32.to_le_bytes()); // 谎报为 16B
        fake_zip.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        fake_zip.extend_from_slice(&0u16.to_le_bytes());
        fake_zip.extend_from_slice(name_bytes);
        fake_zip.extend_from_slice(&compressed);

        let fake_path =
            std::env::temp_dir().join(format!("logcat_studio_fake_zip_{}.apk", std::process::id()));
        std::fs::write(&fake_path, &fake_zip).unwrap();
        let mut fake_file = File::open(&fake_path).unwrap();
        let fake_entry = ZipDexEntry {
            name: "classes.dex".into(),
            method: 8,
            compressed_size: compressed.len() as u64,
            uncompressed_size: 16,
            local_header_offset: 0,
        };
        assert!(extract_zip_entry(&mut fake_file, fake_zip.len() as u64, &fake_entry, 32).is_err());
        let _ = std::fs::remove_file(&fake_path);
    }

    #[test]
    fn test_kept_class_with_obfuscated_member_and_hide_framework_search() {
        let dex_app = build_synthetic_dex("Lcom/demo/KeptActivity;", "TAG", "run");
        let dex_fw = build_synthetic_dex("Landroidx/core/Activity;", "TAG", "run");
        let zip_bytes =
            build_synthetic_zip(&[("classes.dex", &dex_app, 0), ("classes2.dex", &dex_fw, 0)]);
        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_dex_member_obf_{}.apk",
            std::process::id()
        ));
        std::fs::write(&tmp, &zip_bytes).unwrap();
        let idx = ApkDexIndex::load_from_path(&tmp, "demo.apk".to_string()).unwrap();
        let _ = std::fs::remove_file(&tmp);

        let mapping = parse_mapping(
            "\
com.demo.KeptActivity -> com.demo.KeptActivity:
    1:1:void secretRun():10:10 -> run
",
        );

        let diag = idx.diagnose_symbol("com.demo.KeptActivity", Some("secretRun"), Some(&mapping));
        assert_eq!(diag.status, "obfuscated");
        assert!(!diag.suggested_keep_rules.is_empty());

        // 勾选隐藏框架类后，普通搜索词仍过滤 androidx.*
        let filtered = idx.search_classes("Activity", None, None, true, false, None, 50);
        assert_eq!(filtered.total_matched, 1);
        assert_eq!(filtered.items[0].class_name, "com.demo.KeptActivity");

        // 显式输入框架包前缀时仍可检索
        let explicit_fw =
            idx.search_classes("androidx.core.Activity", None, None, true, false, None, 50);
        assert_eq!(explicit_fw.total_matched, 1);
        assert_eq!(explicit_fw.items[0].class_name, "androidx.core.Activity");
    }

    #[test]
    fn test_obfuscated_query_keep_rule_uses_original_names_and_dex_sort_and_string_cap() {
        let dex = build_synthetic_dex("La/b;", "x", "y");
        let zip_bytes = build_synthetic_zip(&[("classes.dex", &dex, 0)]);
        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_dex_keep_orig_{}.apk",
            std::process::id()
        ));
        std::fs::write(&tmp, &zip_bytes).unwrap();
        let idx = ApkDexIndex::load_from_path(&tmp, "demo.apk".to_string()).unwrap();
        let _ = std::fs::remove_file(&tmp);

        let mapping = parse_mapping(
            "\
com.demo.Secret -> a.b:
    1:1:void execute():10:10 -> y
",
        );

        let diag = idx.diagnose_symbol("a.b", Some("y"), Some(&mapping));
        assert_eq!(diag.status, "obfuscated");
        let joined = diag.suggested_keep_rules.join("\n");
        assert!(
            joined.contains("-keep class com.demo.Secret"),
            "got: {joined}"
        );
        assert!(joined.contains("execute"), "got: {joined}");
        assert!(!joined.contains("*** y"), "got: {joined}");

        let mut names = vec!["classes10.dex", "classes2.dex", "classes.dex"];
        names.sort_by(|a, b| dex_entry_sort_key(a).cmp(&dex_entry_sort_key(b)));
        assert_eq!(names, vec!["classes.dex", "classes2.dex", "classes10.dex"]);

        let mut huge = vec![0x80u8, 0x20]; // uleb128 len
        huge.resize(2 + MAX_DEX_STRING_BYTES + 16, b'A');
        huge.push(0);
        assert_eq!(read_dex_string(&huge, 0), None);
    }

    #[test]
    fn test_default_listing_deprioritizes_generated_noise_classes() {
        let d1 = build_synthetic_dex("Lcom/demo/BuildConfig;", "DEBUG", "clinit");
        let d2 = build_synthetic_dex("Lcom/demo/R;", "TAG", "init");
        let d3 = build_synthetic_dex("Lcom/demo/R$id;", "btn", "init");
        let d4 = build_synthetic_dex("Lcom/demo/MainActivity;", "TAG", "onCreate");
        let zip_bytes = build_synthetic_zip(&[
            ("classes.dex", &d1, 0),
            ("classes2.dex", &d2, 0),
            ("classes3.dex", &d3, 0),
            ("classes4.dex", &d4, 0),
        ]);
        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_dex_noise_{}.apk",
            std::process::id()
        ));
        std::fs::write(&tmp, &zip_bytes).unwrap();
        let idx = ApkDexIndex::load_from_path(&tmp, "demo.apk".to_string()).unwrap();
        let _ = std::fs::remove_file(&tmp);

        let res = idx.search_classes("", None, None, true, false, None, 20);
        let names: Vec<&str> = res.items.iter().map(|c| c.class_name.as_str()).collect();
        assert_eq!(names[0], "com.demo.MainActivity");
        assert!(names.contains(&"com.demo.BuildConfig"));
        assert!(names.contains(&"com.demo.R"));
        assert!(names.contains(&"com.demo.R$id"));

        // 隐藏内部类 ($) 生效，显式包含 $ 时仍可检索
        let no_inner = idx.search_classes("", None, None, true, true, None, 20);
        assert!(no_inner.items.iter().all(|c| !c.simple_name.contains('$')));
        let explicit_inner = idx.search_classes("R$id", None, None, true, true, None, 20);
        assert_eq!(explicit_inner.total_matched, 1);
        assert_eq!(explicit_inner.items[0].class_name, "com.demo.R$id");

        assert!(starts_with_ascii_icase("MainActivity", "main"));
        assert!(!starts_with_ascii_icase("MainActivity", "act"));
        assert!(contains_ascii_icase("MainActivity", "activ"));
    }

    #[test]
    fn test_java_stub_imports_and_clinit_formatting() {
        let cls = IndexedClass {
            class_name: "com.demo.Main".into(),
            simple_name: "Main".into(),
            package_name: "com.demo".into(),
            dex_name: "classes.dex".into(),
            source_file: Some("Main.kt".into()),
            access_flags: 0x0011,
            superclass: Some("java.lang.Object".into()),
            interfaces: vec![],
            fields: vec![],
            methods: vec![],
        };
        let fields = vec![ApkFieldInfo {
            name: "api".into(),
            mapped_name: None,
            field_type: "com.vendor.api.Client[]".into(),
            modifiers: "private static final".into(),
            is_static: true,
        }];
        let methods = vec![
            ApkMethodInfo {
                name: "<clinit>".into(),
                mapped_name: None,
                return_type: "void".into(),
                params: vec![],
                modifiers: "static".into(),
                is_direct: true,
                has_code: true,
            },
            ApkMethodInfo {
                name: "call".into(),
                mapped_name: None,
                return_type: "java.lang.String".into(),
                params: vec!["com.vendor.api.Client".into()],
                modifiers: "public".into(),
                is_direct: false,
                has_code: true,
            },
        ];
        let stub = build_java_stub(&cls, None, &fields, &methods);
        assert!(
            stub.contains("import com.vendor.api.Client;\n"),
            "got:\n{stub}"
        );
        assert!(stub.contains("Client[] api;"), "got:\n{stub}");
        assert!(stub.contains("String call(Client)"), "got:\n{stub}");
        assert!(
            stub.contains("    static { /* bytecode */ }"),
            "got:\n{stub}"
        );
        assert!(!stub.contains("static static"), "got:\n{stub}");
        assert!(!stub.contains("import java.lang.String;"), "got:\n{stub}");
    }

    #[test]
    fn test_diagnose_kept_class_with_obfuscated_member_and_non_ascii_search() {
        let mut by_name = HashMap::new();
        by_name.insert("com.demo.ÜberKept".to_string(), 0);
        let index = ApkDexIndex {
            source_label: "test.apk".into(),
            dex_count: 1,
            method_count: 1,
            field_count: 0,
            classes: vec![IndexedClass {
                class_name: "com.demo.ÜberKept".into(),
                simple_name: "ÜberKept".into(),
                package_name: "com.demo".into(),
                dex_name: "classes.dex".into(),
                source_file: None,
                access_flags: 0x0001,
                superclass: Some("java.lang.Object".into()),
                interfaces: vec![],
                fields: vec![],
                methods: vec![IndexedMethod {
                    name: "a".into(),
                    return_type: "void".into(),
                    params: vec![],
                    access_flags: 0x0001,
                    is_direct: false,
                    has_code: true,
                }],
            }],
            by_name,
            top_packages: vec![],
            dex_files: vec![],
        };

        // 非 ASCII 大写搜索应正确匹配
        let res = index.search_classes("Über", None, None, false, false, None, 10);
        assert_eq!(res.total_matched, 1);

        // 保留类 + 混淆成员：直接查询混淆名 `a` 也应判定为 obfuscated 并还原原名 secretRun
        let map_text = "com.demo.ÜberKept -> com.demo.ÜberKept:\n    void secretRun() -> a\n";
        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_diag_obf_mem_{}.txt",
            std::process::id()
        ));
        std::fs::write(&tmp, map_text).unwrap();
        let mapping = crate::retrace::index_mapping_file(&tmp, 1024 * 1024).unwrap();

        let diag = index.diagnose_symbol("com.demo.ÜberKept", Some("a"), Some(&mapping));
        let _ = std::fs::remove_file(&tmp);
        assert_eq!(diag.status, "obfuscated");
        assert!(
            diag.suggested_keep_rules
                .iter()
                .any(|r| r.contains("secretRun")),
            "expected keep rule with secretRun, got: {:?}",
            diag.suggested_keep_rules
        );
    }
}
