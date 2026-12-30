//! APK 检查器、DEX 索引、反编译导出、Manifest、Native SO 与对比分析数据模型。

use serde::{Deserialize, Serialize};

/// 独立「APK 检查器 / 反编译」窗口启动时由主窗口投递的目标上下文载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkInspectorWindowLaunch {
    /// 目标在线设备序列号（可选，用于自动拉取应用 APK）
    pub serial: Option<String>,
    /// 目标应用包名（可选）
    pub package_name: Option<String>,
    /// 本地 `.apk` / `.aab` / `.dex` 文件路径（可选）
    pub apk_path: Option<String>,
    /// 待诊断的 Java/Kotlin 目标全限定类名（可选）
    pub target_class: Option<String>,
    /// 待诊断的目标方法或字段名（可选）
    pub target_member: Option<String>,
    /// 触发入口处的异常摘要文案（可选，用于在界面顶部提示上下文）
    pub exception_summary: Option<String>,
}

/// 本机 `jadx` / `jadx-gui` 探测状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JadxStatus {
    /// 是否探测到可用的 `jadx` CLI
    pub available: bool,
    /// 生效的 `jadx` 可执行文件路径
    pub path: Option<String>,
    /// 探测到的同源 `jadx-gui` 路径（若有）
    pub gui_path: Option<String>,
    /// `jadx --version` 返回的版本号
    pub version: Option<String>,
    /// 来源分类：`custom` | `system` | `none`
    pub source: String,
    /// 探测失败或未安装时的诊断信息
    pub error: Option<String>,
}

/// APK 索引中的包名前缀分组统计。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkPackageGroup {
    /// 二/三级包名前缀
    pub prefix: String,
    /// 该前缀下的类数量
    pub class_count: usize,
}

/// 已打开 APK / AAB / DEX 会话的摘要信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkSessionSummary {
    /// 后端会话唯一 ID
    pub session_id: String,
    /// 来源展示标签（文件名或包名）
    pub source_label: String,
    /// 本地 APK/AAB/DEX 文件路径
    pub apk_path: String,
    /// 是否由设备临时拉取（关闭会话/退出应用时自动删除）
    pub is_pulled_from_device: bool,
    /// 解析到的 `classes*.dex` 数量
    pub dex_count: usize,
    /// 索引类总数
    pub class_count: usize,
    /// 方法定义总数
    pub method_count: usize,
    /// 字段定义总数
    pub field_count: usize,
    /// 业务类数量靠前的包名前缀列表
    pub top_packages: Vec<ApkPackageGroup>,
    /// 设备端检测到的额外 Split APK 数量（大于 0 时仅拉取了 `base.apk`，用于提示动态分包类可能缺失）
    pub split_apk_count: usize,
}

/// APK 类检索结果中的单条类摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkClassSummary {
    /// DEX 中真实全限定类名（如 `a.b.c` 或 `com.demo.MainActivity`）
    pub class_name: String,
    /// 简单类名（末段名称）
    pub simple_name: String,
    /// 所属包名
    pub package_name: String,
    /// 通过当前 `mapping.txt` 还原出的原始类名（若存在）
    pub mapped_original: Option<String>,
    /// 所在 DEX 文件名（如 `classes.dex`）
    pub dex_name: String,
    /// DEX 元数据中的源文件名
    pub source_file: Option<String>,
    /// 修饰符标签（如 `public final class`）
    pub access_flags: String,
    /// 类自身字段数量
    pub field_count: usize,
    /// 类自身方法数量
    pub method_count: usize,
}

/// APK 类检索响应载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkClassSearchResult {
    /// 命中总数（可能大于 `items.len()`）
    pub total_matched: usize,
    /// 分页截断后的展示列表
    pub items: Vec<ApkClassSummary>,
}

/// DEX 类字段元信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkFieldInfo {
    /// DEX 中真实字段名
    pub name: String,
    /// 通过 `mapping.txt` 还原出的原始字段名（若有）
    pub mapped_name: Option<String>,
    /// 转换后的 Java 类型名称
    pub field_type: String,
    /// 访问修饰符文本
    pub modifiers: String,
    /// 是否为静态字段
    pub is_static: bool,
}

/// DEX 类方法元信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkMethodInfo {
    /// DEX 中真实方法名
    pub name: String,
    /// 通过 `mapping.txt` 还原出的原始方法名列表（若有）
    pub mapped_name: Option<String>,
    /// 转换后的返回值类型
    pub return_type: String,
    /// 参数类型列表
    pub params: Vec<String>,
    /// 访问修饰符文本
    pub modifiers: String,
    /// 是否为 direct 方法（构造器 / static / private）
    pub is_direct: bool,
    /// 是否携带字节码实现（`abstract` / `native` 方法为 `false`）
    pub has_code: bool,
}

/// 单个类的完整 DEX 结构详情与声明存根代码。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkClassDetail {
    /// DEX 中真实全限定类名
    pub class_name: String,
    /// 通过 `mapping.txt` 还原出的原始类名（若有）
    pub mapped_original: Option<String>,
    /// 所在 DEX 文件名
    pub dex_name: String,
    /// DEX 元数据记录的源文件名
    pub source_file: Option<String>,
    /// 类修饰符与关键字（如 `public final class`）
    pub modifiers: String,
    /// 父类全限定类名
    pub superclass: Option<String>,
    /// 实现的接口列表
    pub interfaces: Vec<String>,
    /// 类字段清单
    pub fields: Vec<ApkFieldInfo>,
    /// 类方法清单
    pub methods: Vec<ApkMethodInfo>,
    /// 由纯 Rust 索引直接拼装的 Java 声明存根代码（无 JADX 时即时可见）
    pub stub_code: String,
}

/// R8/ProGuard 四态混淆/裁剪诊断结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolDiagnostic {
    /// 诊断结论：`kept` | `obfuscated` | `stripped` | `member_missing`
    pub status: String,
    /// 用户查询的原始类名
    pub queried_class: String,
    /// 用户查询的目标方法或字段名（若有）
    pub queried_member: Option<String>,
    /// 在 DEX 中实际命中的全限定类名
    pub resolved_dex_class: Option<String>,
    /// Mapping 还原出的原始类名
    pub mapped_original_class: Option<String>,
    /// Mapping 指向的混淆类名
    pub mapped_obfuscated_class: Option<String>,
    /// 命中的成员签名摘要列表
    pub matched_members: Vec<String>,
    /// 当前是否已加载 R8 Mapping 文件
    pub has_mapping: bool,
    /// 可直接复制到 `proguard-rules.pro` 的 `-keep` 规则建议
    pub suggested_keep_rules: Vec<String>,
    /// 类未命中时提供的相似候选类名（最多 5 条）
    pub similar_classes: Vec<String>,
}

/// `jadx` 单类按需反编译结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkDecompileResult {
    /// 用户请求反编译的类名
    pub class_name: String,
    /// 实际执行反编译的类名（内部类失败回退到外层类时会不同）
    pub decompiled_class_name: String,
    /// 反编译得到的 Java 源码
    pub code: String,
    /// 本次反编译是否应用了 `mapping.txt`
    pub used_mapping: bool,
    /// 是否命中后端内存缓存或工作区缓存
    pub cached: bool,
    /// 是否直接从整包反编译工作区磁盘秒读
    pub from_workspace: bool,
    /// 回退说明（如旧版 jadx 不支持 `--mappings-path` 或内部类回退外层类）
    pub fallback_note: Option<String>,
}

/// 当前全局已加载 R8 Mapping 的摘要状态（供 APK 检查器窗口展示）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkMappingStatus {
    /// 是否已加载映射表
    pub loaded: bool,
    /// 映射文件路径
    pub path: Option<String>,
    /// 类数量
    pub classes: usize,
    /// 方法映射条数
    pub methods: usize,
}

/// 整包 `jadx` 反编译导出选项（仅输出独立文件夹，不使用 `.zip` 打包）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkFullExportOptions {
    /// 导出模式：`full`（源码 + 资源）| `sources_only`（仅源码 `--no-res`）| `gradle`（Gradle 工程 `--export-gradle`）
    pub mode: String,
    /// 是否透传当前全局已加载的 `mapping.txt`（`--mappings-path`）
    pub use_mapping: bool,
    /// 是否开启 `jadx` 基础反混淆重命名（`--deobf`）
    pub deobf: bool,
}

/// 整包 `jadx` 反编译导出进度与结果事件载荷（通过 `apk-export-progress` 推送）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkExportProgressEvent {
    /// 后台导出任务 ID
    pub job_id: String,
    /// 关联的 APK 会话 ID
    pub session_id: String,
    /// 任务状态：`running` | `done` | `cancelled` | `error`
    pub status: String,
    /// 解析得到的反编译进度百分比（`0..=100`）
    pub percent: Option<u8>,
    /// 当前阶段摘要文本
    pub stage: String,
    /// 目标导出目录路径
    pub output_dir: String,
    /// 已耗时（毫秒）
    pub elapsed_ms: u64,
    /// 大包导出存在局部反编译错误时解析出的错误数量
    pub error_count: Option<u32>,
    /// 非致命回退提示（如旧版 `jadx` 不支持 `--mappings-path`）
    pub note: Option<String>,
    /// 失败时的错误摘要
    pub error: Option<String>,
}

/// 后台整包反编译工作区缓存任务进度与状态载荷（通过 `apk-workspace-decompile-progress` 推送）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkWorkspaceDecompileStatus {
    /// 后台工作区反编译任务 ID
    pub job_id: String,
    /// 关联的 APK 会话 ID
    pub session_id: String,
    /// 状态：`running` | `ready` | `cancelled` | `error`
    pub status: String,
    /// 解析得到的反编译进度百分比（`0..=100`）
    pub percent: Option<u8>,
    /// 当前阶段摘要文本
    pub stage: String,
    /// 已耗时（毫秒）
    pub elapsed_ms: u64,
    /// 构建工作区缓存时是否应用了 `mapping.txt`
    pub used_mapping: bool,
    /// 构建工作区缓存时的全局 Mapping 代次（用于前端判定 Mapping 是否已更新）
    pub mapping_rev: u64,
    /// 局部反编译错误计数
    pub error_count: Option<u32>,
    /// 非致命回退说明
    pub note: Option<String>,
    /// 失败时的错误摘要
    pub error: Option<String>,
}

/// 后台反编译工作区全包源码全文检索单条命中。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkWorkspaceSearchHit {
    /// 由 `sources/` 相对路径还原的类全限定名（如 `com.example.MainActivity`）
    pub class_name: String,
    /// 相对工作区 `sources/` 的文件路径
    pub rel_path: String,
    /// 命中行号（`1`-based）
    pub line_no: usize,
    /// 命中行文本预览（最长 200 字符）
    pub preview: String,
}

/// 后台反编译工作区全包源码全文检索结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkWorkspaceSearchResult {
    /// 命中条目列表（受 `limit` 上限保护）
    pub hits: Vec<ApkWorkspaceSearchHit>,
    /// 本次实际扫描的源码文件数
    pub scanned_files: usize,
    /// 是否因达到结果上限或超时上限而提前终止扫描
    pub truncated: bool,
}

/// 压缩包（APK / AAB）内单个条目的元信息记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkArchiveEntry {
    /// ZIP 内相对路径
    pub path: String,
    /// 归类：`dex` | `native` | `res` | `assets` | `arsc` | `meta` | `other`
    pub category: String,
    /// 未压缩原始字节大小
    pub raw_size: u64,
    /// 压缩后字节大小
    pub compressed_size: u64,
    /// ZIP 压缩算法（`0` = STORED，`8` = DEFLATE）
    pub compression_method: u16,
    /// ZIP CRC-32 校验值
    pub crc32: u32,
    /// 条目数据区在包内的起始字节偏移（未读取 Local Header 时为 `0`）
    pub data_offset: u64,
}

/// 包体体积分类统计。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkCategoryStat {
    /// 归类标识：`dex` | `native` | `res` | `assets` | `arsc` | `meta` | `other`
    pub category: String,
    /// 原始总大小（字节）
    pub raw_size: u64,
    /// 压缩后总大小（字节）
    pub compressed_size: u64,
    /// 文件数量
    pub file_count: usize,
}

/// `AndroidManifest.xml` 中 `<queries>` 的单条可见性声明。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkManifestQueryItem {
    /// 类型：`package` | `intent` | `provider`
    pub kind: String,
    /// 主值（包名、authorities 或 intent action 摘要）
    pub value: String,
    /// 补充明细（仅 `intent` 包含 category/scheme/host/mimeType 时填写）
    pub detail: Option<String>,
}

/// `AndroidManifest.xml` 中的 `<meta-data>` 键值对条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkManifestMetaData {
    /// 所属作用域（如 `application` 或 `activity: .MainActivity`）
    pub scope: String,
    /// `android:name`
    pub name: String,
    /// 解码后的 `android:value` 或 `android:resource`
    pub value: String,
}

/// `AndroidManifest.xml` 中的 `<uses-feature>` 声明。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkManifestFeature {
    /// 特性名称或 OpenGL ES 版本描述
    pub name: String,
    /// `android:required`（未声明时为 `None`，Android 默认为 `true`）
    pub required: Option<bool>,
}

/// `AndroidManifest.xml` 中的 `<uses-library>` / `<uses-native-library>` 声明。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkManifestLibrary {
    /// 库名称
    pub name: String,
    /// `android:required`
    pub required: Option<bool>,
    /// 是否为 `<uses-native-library>`
    pub native: bool,
}

/// 解析自二进制 `AndroidManifest.xml` 的关键清单摘要与核心声明列表。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkManifestSummary {
    /// 应用包名（`manifest@package`）
    pub package_name: Option<String>,
    /// 版本号（`android:versionCode`）
    pub version_code: Option<String>,
    /// 版本名（`android:versionName`）
    pub version_name: Option<String>,
    /// `minSdkVersion`
    pub min_sdk: Option<u32>,
    /// `targetSdkVersion`
    pub target_sdk: Option<u32>,
    /// `compileSdkVersion`
    pub compile_sdk: Option<u32>,
    /// `android:debuggable`
    pub debuggable: Option<bool>,
    /// `android:extractNativeLibs`（影响未压缩 `.so` 的 16 KB ZIP 对齐要求）
    pub extract_native_libs: Option<bool>,
    /// 应用显示名（优先通过 `resources.arsc` 解码）
    pub application_label: Option<String>,
    /// 去重后的 `uses-permission` 权限列表
    pub permissions: Vec<String>,
    /// `<queries>` 包可见性声明列表
    pub queries: Vec<ApkManifestQueryItem>,
    /// `<meta-data>` 元数据键值对列表
    pub meta_data: Vec<ApkManifestMetaData>,
    /// `<uses-feature>` 特性声明列表
    pub uses_features: Vec<ApkManifestFeature>,
    /// `<uses-library>` / `<uses-native-library>` 声明列表
    pub uses_libraries: Vec<ApkManifestLibrary>,
    /// `<activity>` 与 `<activity-alias>` 数量
    pub activity_count: usize,
    /// `<service>` 数量
    pub service_count: usize,
    /// `<receiver>` 数量
    pub receiver_count: usize,
    /// `<provider>` 数量（排除 `<queries>` 内声明的 provider）
    pub provider_count: usize,
}

/// APK 签名方案检测结果（v1 / v2 / v3 / v3.1）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkSigningInfo {
    /// 是否包含 JAR v1 签名（`META-INF/*.SF` + 证书文件）
    pub v1: bool,
    /// 是否包含 APK Signature Scheme v2 块（`0x7109871a`）
    pub v2: bool,
    /// 是否包含 APK Signature Scheme v3 块（`0xf05368c0`）
    pub v3: bool,
    /// 是否包含 APK Signature Scheme v3.1 块（`0x1b93ad61`）
    pub v31: bool,
    /// 是否检测到同目录伴随 `.idsig` v4 签名文件（header version == 2）
    #[serde(default)]
    pub v4: bool,
    /// 检测到的 v1 证书文件列表
    pub cert_files: Vec<String>,
}

/// ELF `PT_LOAD` 段对齐信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkElfLoadSegment {
    /// 段文件偏移 `p_offset`
    pub offset: u64,
    /// 段虚拟地址 `p_vaddr`
    pub vaddr: u64,
    /// 段文件大小 `p_filesz`
    pub filesz: u64,
    /// 段内存大小 `p_memsz`
    pub memsz: u64,
    /// 段对齐值 `p_align`
    pub align: u64,
    /// 段权限标志 `p_flags`
    pub flags: u32,
    /// 是否满足 16 KB 页对齐（`p_align >= 16384 && p_offset % 16384 == p_vaddr % 16384`）
    pub aligned_16k: bool,
}

/// 单个 Native `.so` 库的体积、ZIP 偏移与 ELF 16 KB 页对齐检查结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkNativeLibInfo {
    /// 包内完整路径（如 `lib/arm64-v8a/libfoo.so`）
    pub path: String,
    /// 库文件名（如 `libfoo.so`）
    pub lib_name: String,
    /// ABI 架构目录名（如 `arm64-v8a` / `armeabi-v7a` / `x86_64`）
    pub abi: String,
    /// 是否属于 64 位 ABI（Google Play 16 KB 强制要求针对 64 位库）
    pub is_64bit: bool,
    /// 未压缩大小（字节）
    pub raw_size: u64,
    /// 压缩后大小（字节）
    pub compressed_size: u64,
    /// 是否为 `STORED`（未压缩直映）
    pub is_stored: bool,
    /// ZIP 数据区在 APK 文件内的精确起始字节偏移
    pub zip_data_offset: u64,
    /// `zip_data_offset % 16384 == 0`
    pub zip_aligned_16k: bool,
    /// `zip_data_offset % 4096 == 0`
    pub zip_aligned_4k: bool,
    /// ELF 头是否解析成功
    pub elf_valid: bool,
    /// ELF 位数：`0`（无效）、`32` 或 `64`
    pub elf_class: u8,
    /// 所有 `PT_LOAD` 段中的最小 `p_align`
    pub min_load_align: u64,
    /// 所有 `PT_LOAD` 段是否均满足 16 KB 对齐
    pub elf_aligned_16k: bool,
    /// 解析出的 `PT_LOAD` 段列表
    pub load_segments: Vec<ApkElfLoadSegment>,
    /// 调试符号裁剪状态：`stripped` | `has_debug` | `unknown`
    pub strip_status: String,
    /// 综合结论：`compatible` | `incompatible` | `zip_unaligned` | `not_applicable_32bit` | `invalid_elf`
    pub status: String,
    /// 可读诊断说明
    pub detail: String,
}

/// Native `.so` 疑似来源依赖提示。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkNativeDepHint {
    /// 展示名称（SDK 名、Artifact 名或包名前缀）
    pub name: String,
    /// 可选 Maven 坐标（如 `com.tencent:mmkv`）
    pub coordinate: Option<String>,
    /// 推断依据：`known_lib` | `meta_inf` | `jni_package` | `caller_package`
    pub source: String,
}

/// DEX 中定位到的 `loadLibrary` / `System.load` 调用点。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkNativeLoaderCall {
    /// DEX 内实际类名（混淆后）
    pub class_name: String,
    /// 若已加载 `mapping.txt` 且存在映射，则为还原后原类名
    pub original_class_name: Option<String>,
    /// 发起加载的方法名（如 `<clinit>` / `load`）
    pub method_name: String,
    /// 加载 API 简称（如 `System.loadLibrary` / `ReLinker.loadLibrary`）
    pub load_api: String,
    /// 所在 DEX 文件名
    pub dex_name: String,
}

/// ELF `.dynsym` 中导出的 JNI 类及其方法清单。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkNativeJniClass {
    /// 解码自 `Java_*` 符号的类名
    pub class_name: String,
    /// 若已加载 `mapping.txt` 且存在映射，则为还原后原类名
    pub original_class_name: Option<String>,
    /// 该类对应的导出 JNI 方法名列表
    pub methods: Vec<String>,
    /// 当前 APK 的 DEX 索引中是否包含该类
    pub in_dex: bool,
}

/// `.so` 的 `DT_NEEDED` 或反向依赖（`required_by`）条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkNativeLibDep {
    /// 共享库文件名（如 `libc++_shared.so` / `liblog.so`）
    pub lib_name: String,
    /// 若存在于同 ABI 目录下，则为完整归档路径（支持点击跳转）
    pub in_apk_path: Option<String>,
    /// 是否属于 Android NDK 系统自带库
    pub is_system: bool,
}

/// 单个 `.so` 库的完整来源依赖与调用归因报告。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkNativeOriginReport {
    /// `.so` 在归档内的完整路径
    pub path: String,
    /// 库文件名
    pub lib_name: String,
    /// 所属 ABI 目录名
    pub abi: String,
    /// ELF `DT_SONAME`（若有）
    pub soname: Option<String>,
    /// 是否导出了 `JNI_OnLoad`（动态注册 JNI）
    pub has_jni_onload: bool,
    /// 疑似所属依赖 / SDK 提示
    pub dependency_hints: Vec<ApkNativeDepHint>,
    /// DEX `loadLibrary` / `load` 调用点
    pub loader_calls: Vec<ApkNativeLoaderCall>,
    /// ELF 导出的 `Java_*` JNI 类与方法
    pub jni_classes: Vec<ApkNativeJniClass>,
    /// 正向依赖库（`DT_NEEDED`）
    pub needed_libs: Vec<ApkNativeLibDep>,
    /// 同 ABI 下反向依赖此库的 `.so`
    pub required_by: Vec<ApkNativeLibDep>,
    /// 是否因体积或符号数上限被截断
    pub elf_symbols_truncated: bool,
}

/// 按 ABI 汇总的 Native 库体积与 16 KB 适配情况。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkAbiStat {
    /// ABI 名称
    pub abi: String,
    /// 是否为 64 位 ABI
    pub is_64bit: bool,
    /// 该 ABI 下 `.so` 文件数
    pub lib_count: usize,
    /// 原始总大小（字节）
    pub raw_size: u64,
    /// 压缩后总大小（字节）
    pub compressed_size: u64,
    /// 未满足 16 KB 对齐要求的 64 位库数量
    pub unaligned_count: usize,
}

/// APK 16 KB 页大小适配总览。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Apk16kSummary {
    /// 64 位 `.so` 总数
    pub total_64bit_libs: usize,
    /// 满足 ELF + ZIP 16 KB 对齐的 64 位库数量
    pub compatible_libs: usize,
    /// ELF `PT_LOAD` 未对齐 16 KB 的 64 位库数量
    pub elf_incompatible_libs: usize,
    /// ELF 合格但 ZIP 数据偏移未对齐 16 KB 的 64 位库数量
    pub zip_unaligned_libs: usize,
    /// 是否包含 64 位 Native 库
    pub has_64bit_libs: bool,
    /// 清单中的 `android:extractNativeLibs` 值
    pub extract_native_libs: Option<bool>,
    /// 总体状态：`compatible` | `incompatible` | `warning` | `no_native`
    pub overall_status: String,
}

/// 基于 ZIP CRC-32 与原始大小检测出的重复文件分组。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkDuplicateGroup {
    /// CRC-32 校验值
    pub crc32: u32,
    /// 单份文件原始字节大小
    pub raw_size: u64,
    /// 冗余浪费的原始总大小（`raw_size * (count - 1)`）
    pub wasted_raw_bytes: u64,
    /// 冗余浪费的压缩后总大小
    pub wasted_compressed_bytes: u64,
    /// 内容相同的包内路径列表
    pub paths: Vec<String>,
}

/// 单个 `classes*.dex` 文件的 64K 引用上限与体积统计。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkDexFileStat {
    /// DEX 文件名（如 `classes.dex`）
    pub dex_name: String,
    /// 未压缩大小（字节）
    pub raw_size: u64,
    /// 压缩后大小（字节）
    pub compressed_size: u64,
    /// 字符串引用表大小
    pub string_ids: u32,
    /// 类型引用表大小
    pub type_ids: u32,
    /// 方法原型表大小
    pub proto_ids: u32,
    /// 字段引用表大小（64K 上限约束）
    pub field_ids: u32,
    /// 方法引用表大小（64K 上限约束）
    pub method_ids: u32,
    /// 类定义数量
    pub class_defs: u32,
    /// 自身定义的方法数
    pub defined_methods: usize,
    /// 自身定义的字段数
    pub defined_fields: usize,
}

/// DEX 按包名前缀聚合的体积估算与方法数分布。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkDexPackageStat {
    /// 2–3 段包名前缀（加载 `mapping.txt` 时使用还原后原包名）
    pub prefix: String,
    /// 类数量
    pub class_count: usize,
    /// 定义的方法数量
    pub method_count: usize,
    /// 定义的字段数量
    pub field_count: usize,
    /// 按类成员权重估算占用的 DEX 字节数
    pub estimated_bytes: u64,
}

/// 完整的 APK / AAB / DEX 包体分析报告。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkAnalysisReport {
    /// 关联会话 ID
    pub session_id: String,
    /// 来源展示标签
    pub source_label: String,
    /// 是否为 ZIP 归档（`.apk` / `.aab` 为 `true`，独立 `.dex` 为 `false`）
    pub is_archive: bool,
    /// 磁盘文件总大小（字节）
    pub apk_file_size: u64,
    /// 所有条目未压缩大小总和（字节）
    pub total_raw_size: u64,
    /// 估算下载体积（所有条目压缩大小总和，不含 ZIP 头与签名块开销）
    pub estimated_download_size: u64,
    /// 文件条目总数
    pub file_count: usize,
    /// 分类体积汇总
    pub categories: Vec<ApkCategoryStat>,
    /// 全量 ZIP 条目列表（供前端虚拟化树表与大文件榜使用）
    pub entries: Vec<ApkArchiveEntry>,
    /// 解析后的清单摘要（仅归档含 `AndroidManifest.xml` 时存在）
    pub manifest: Option<ApkManifestSummary>,
    /// 签名方案检测结果
    pub signing: ApkSigningInfo,
    /// 所有 Native `.so` 详细检查结果
    pub native_libs: Vec<ApkNativeLibInfo>,
    /// 按 ABI 汇总的体积与未对齐数
    pub abi_stats: Vec<ApkAbiStat>,
    /// 16 KB 页大小适配总览
    pub page_16k: Apk16kSummary,
    /// 重复文件分组（按浪费压缩体积降序）
    pub duplicates: Vec<ApkDuplicateGroup>,
    /// 重复文件浪费的原始字节总数
    pub total_duplicate_wasted_raw: u64,
    /// 重复文件浪费的压缩字节总数
    pub total_duplicate_wasted_compressed: u64,
    /// 各 DEX 文件 64K 统计
    pub dex_files: Vec<ApkDexFileStat>,
    /// 按包名前缀统计的 DEX 分布
    pub dex_packages: Vec<ApkDexPackageStat>,
}

/// `resources.arsc` 中单个资源类型（如 `string`、`drawable`、`color`）的聚合摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkArscTypeGroup {
    /// 资源类型 ID（如 `0x01` ~ `0xFF`）
    pub type_id: u8,
    /// 资源类型名称（如 `string` / `drawable` / `color`）
    pub type_name: String,
    /// 逻辑资源槽位总数（取 `typeSpec` 与各配置块的最大 `entry_count`）
    pub entry_count: usize,
    /// 跨所有配置限定符的实际非空值条目总数
    pub defined_values: usize,
    /// 已出现的配置限定符列表（`"default"` 置顶）
    pub configs: Vec<String>,
}

/// `resources.arsc` 中单个资源包（`ResTable_package`）的结构摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkArscPackageSummary {
    /// 包 ID（通常主包为 `0x7f`）
    pub package_id: u32,
    /// 资源包名（如 `com.example.app`）
    pub package_name: String,
    /// 逻辑资源总条目数
    pub total_entries: usize,
    /// 资源类型配置块总数
    pub total_configs: usize,
    /// 按常用优先级排序的资源类型列表
    pub types: Vec<ApkArscTypeGroup>,
}

/// `resources.arsc` 顶层解析摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkArscSummary {
    /// 全局字符串池条目数量
    pub global_string_count: usize,
    /// 全局字符串池原始字节大小
    pub global_string_pool_bytes: u64,
    /// 全部资源包逻辑条目总数
    pub total_entries: usize,
    /// 全部资源包配置块总数
    pub total_configs: usize,
    /// 资源包列表
    pub packages: Vec<ApkArscPackageSummary>,
}

/// `resources.arsc` 单条资源明细记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkArscEntryItem {
    /// 十六进制资源 ID（如 `0x7f0e0001`）
    pub res_id: String,
    /// 资源键名（如 `app_name`）
    pub name: String,
    /// 配置限定符（如 `default` / `zh-rCN` / `night-xxhdpi`）
    pub config: String,
    /// 值类型：`string` | `color` | `dimen` | `ref` | `attr` | `bool` | `int` | `hex` | `float` | `fraction` | `bag` | `null` | `raw`
    pub value_type: String,
    /// 解码后的可读值字符串
    pub value: String,
}

/// `resources.arsc` 按类型分页检索结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkArscEntriesPage {
    /// 匹配过滤条件的总条目数
    pub total_matched: usize,
    /// 当前分页起始偏移
    pub offset: usize,
    /// 是否仍有后续条目
    pub has_more: bool,
    /// 当前页条目列表
    pub items: Vec<ApkArscEntryItem>,
}

/// 包内单条文件的就地预览结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkEntryPreview {
    /// 条目路径
    pub path: String,
    /// 预览类型：`image` | `xml` | `text` | `dex` | `native` | `arsc` | `binary`
    pub kind: String,
    /// 未压缩大小
    pub raw_size: u64,
    /// 压缩大小
    pub compressed_size: u64,
    /// ZIP 压缩方式
    pub compression_method: u16,
    /// CRC-32
    pub crc32: u32,
    /// MIME 类型（图片预览时返回）
    pub mime: Option<String>,
    /// Base64 Data URI（图片预览时返回）
    pub data_uri: Option<String>,
    /// 图片像素宽
    pub image_width: Option<u32>,
    /// 图片像素高
    pub image_height: Option<u32>,
    /// 解码后的 XML / 文本内容 / Hex Dump
    pub text_content: Option<String>,
    /// 本次预览实际读取/展示的字节数（便于准确区分头部 Hex 预览与超大文本截断）
    pub previewed_bytes: u64,
    /// 是否因体积极限被截断
    pub truncated: bool,
    /// 若为 `.dex`，附加头部 64K 统计
    pub dex_stat: Option<ApkDexFileStat>,
    /// 若为 `.so`，附加 16 KB 与 `PT_LOAD` 详情
    pub native_info: Option<ApkNativeLibInfo>,
    /// 若为 `resources.arsc`，附加结构化资源表摘要
    pub arsc_summary: Option<ApkArscSummary>,
}

/// 双 APK 对比中的分类体积变化。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkCategoryDiff {
    /// 分类标识
    pub category: String,
    /// 基线原始大小
    pub old_raw_size: u64,
    /// 当前原始大小
    pub new_raw_size: u64,
    /// 原始大小变化量（`new - old`）
    pub raw_delta: i64,
    /// 基线压缩大小
    pub old_compressed_size: u64,
    /// 当前压缩大小
    pub new_compressed_size: u64,
    /// 压缩大小变化量（`new - old`）
    pub compressed_delta: i64,
}

/// 双 APK 对比中的单个文件差异条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkFileDiffEntry {
    /// 条目路径
    pub path: String,
    /// 分类标识
    pub category: String,
    /// 变更状态：`added` | `removed` | `modified`
    pub status: String,
    /// 基线原始大小
    pub old_raw_size: u64,
    /// 当前原始大小
    pub new_raw_size: u64,
    /// 原始大小变化量（`new - old`）
    pub raw_delta: i64,
    /// 基线压缩大小
    pub old_compressed_size: u64,
    /// 当前压缩大小
    pub new_compressed_size: u64,
    /// 压缩大小变化量（`new - old`）
    pub compressed_delta: i64,
}

/// 双 APK 版本对比分析报告。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkCompareReport {
    /// 基线 APK 标签
    pub old_label: String,
    /// 当前 APK 标签
    pub new_label: String,
    /// 基线 APK 文件大小
    pub old_file_size: u64,
    /// 当前 APK 文件大小
    pub new_file_size: u64,
    /// APK 文件大小差值
    pub file_size_delta: i64,
    /// 基线未压缩总大小
    pub old_raw_size: u64,
    /// 当前未压缩总大小
    pub new_raw_size: u64,
    /// 未压缩总大小差值
    pub raw_size_delta: i64,
    /// 基线估算下载体积
    pub old_download_size: u64,
    /// 当前估算下载体积
    pub new_download_size: u64,
    /// 估算下载体积差值
    pub download_size_delta: i64,
    /// 分类体积差异列表
    pub categories: Vec<ApkCategoryDiff>,
    /// 基线未适配 16 KB 的 64 位 `.so` 数量
    pub old_16k_unaligned: usize,
    /// 当前未适配 16 KB 的 64 位 `.so` 数量
    pub new_16k_unaligned: usize,
    /// 由未适配变为已适配的 `.so` 路径列表
    pub fixed_16k_libs: Vec<String>,
    /// 由已适配退化为未适配（或新增未适配）的 `.so` 路径列表
    pub regressed_16k_libs: Vec<String>,
    /// 新增文件数
    pub added_count: usize,
    /// 删除文件数
    pub removed_count: usize,
    /// 修改文件数
    pub modified_count: usize,
    /// 按压缩体积变化绝对值降序排列的文件差异明细
    pub files: Vec<ApkFileDiffEntry>,
}
