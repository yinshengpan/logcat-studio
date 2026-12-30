/**
 * @file APK 检查器、DEX 索引、反编译导出、Manifest、Native SO 与 16 KB 对齐类型模块。
 */

/** 独立「APK 检查器 / 反编译」窗口启动时投递的目标上下文 */
export interface ApkInspectorWindowLaunch {
  serial?: string;
  packageName?: string;
  apkPath?: string;
  targetClass?: string;
  targetMember?: string;
  exceptionSummary?: string;
}

/** 本机 jadx / jadx-gui 探测状态 */
export interface JadxStatus {
  available: boolean;
  path: string | null;
  guiPath: string | null;
  version: string | null;
  source: string;
  error: string | null;
}

/** APK 索引中的包名前缀分组统计 */
export interface ApkPackageGroup {
  prefix: string;
  classCount: number;
}

/** 已打开 APK / AAB / DEX 会话摘要 */
export interface ApkSessionSummary {
  sessionId: string;
  sourceLabel: string;
  apkPath: string;
  isPulledFromDevice: boolean;
  dexCount: number;
  classCount: number;
  methodCount: number;
  fieldCount: number;
  topPackages: ApkPackageGroup[];
  splitApkCount: number;
}

/** APK 类检索单条摘要 */
export interface ApkClassSummary {
  className: string;
  simpleName: string;
  packageName: string;
  mappedOriginal: string | null;
  dexName: string;
  sourceFile: string | null;
  accessFlags: string;
  fieldCount: number;
  methodCount: number;
}

/** APK 类检索结果 */
export interface ApkClassSearchResult {
  totalMatched: number;
  items: ApkClassSummary[];
}

/** DEX 类字段元信息 */
export interface ApkFieldInfo {
  name: string;
  mappedName: string | null;
  fieldType: string;
  modifiers: string;
  isStatic: boolean;
}

/** DEX 类方法元信息 */
export interface ApkMethodInfo {
  name: string;
  mappedName: string | null;
  returnType: string;
  params: string[];
  modifiers: string;
  isDirect: boolean;
  hasCode: boolean;
}

/** 单个类的完整 DEX 结构详情与声明存根代码 */
export interface ApkClassDetail {
  className: string;
  mappedOriginal: string | null;
  dexName: string;
  sourceFile: string | null;
  modifiers: string;
  superclass: string | null;
  interfaces: string[];
  fields: ApkFieldInfo[];
  methods: ApkMethodInfo[];
  stubCode: string;
}

/** R8/ProGuard 四态诊断结论 */
export interface SymbolDiagnostic {
  status: "kept" | "obfuscated" | "stripped" | "member_missing";
  queriedClass: string;
  queriedMember: string | null;
  resolvedDexClass: string | null;
  mappedOriginalClass: string | null;
  mappedObfuscatedClass: string | null;
  matchedMembers: string[];
  hasMapping: boolean;
  suggestedKeepRules: string[];
  similarClasses: string[];
}

/** jadx 单类按需反编译或工作区缓存直读结果 */
export interface ApkDecompileResult {
  className: string;
  decompiledClassName: string;
  code: string;
  usedMapping: boolean;
  cached: boolean;
  fromWorkspace: boolean;
  fallbackNote: string | null;
}

/** 当前全局已加载 R8 Mapping 摘要状态 */
export interface ApkMappingStatus {
  loaded: boolean;
  path: string | null;
  classes: number;
  methods: number;
}

/** 整包反编译导出模式（仅输出独立文件夹） */
export type ApkExportMode = "full" | "sources_only" | "gradle";

/** 整包 `jadx` 反编译导出选项 */
export interface ApkFullExportOptions {
  mode: ApkExportMode;
  useMapping: boolean;
  deobf: boolean;
}

/** 整包 `jadx` 反编译导出进度与结果事件载荷 */
export interface ApkExportProgressEvent {
  jobId: string;
  sessionId: string;
  status: "running" | "done" | "cancelled" | "error";
  percent: number | null;
  stage: string;
  outputDir: string;
  elapsedMs: number;
  errorCount: number | null;
  note: string | null;
  error: string | null;
}

/** 后台整包反编译工作区缓存任务进度与状态载荷 */
export interface ApkWorkspaceDecompileStatus {
  jobId: string;
  sessionId: string;
  status: "running" | "ready" | "cancelled" | "error";
  percent: number | null;
  stage: string;
  elapsedMs: number;
  usedMapping: boolean;
  mappingRev: number;
  errorCount: number | null;
  note: string | null;
  error: string | null;
}

/** 后台反编译工作区全包源码全文检索单条命中 */
export interface ApkWorkspaceSearchHit {
  className: string;
  relPath: string;
  lineNo: number;
  preview: string;
}

/** 后台反编译工作区全包源码全文检索结果 */
export interface ApkWorkspaceSearchResult {
  hits: ApkWorkspaceSearchHit[];
  scannedFiles: number;
  truncated: boolean;
}

/** APK / AAB 压缩包条目体积分类标识 */
export type ApkEntryCategory =
  | "dex"
  | "native"
  | "res"
  | "assets"
  | "arsc"
  | "meta"
  | "other";

/** 压缩包内单个条目元数据 */
export interface ApkArchiveEntry {
  path: string;
  category: ApkEntryCategory;
  rawSize: number;
  compressedSize: number;
  compressionMethod: number;
  crc32: number;
  dataOffset: number;
}

/** 包体分类体积汇总 */
export interface ApkCategoryStat {
  category: ApkEntryCategory;
  rawSize: number;
  compressedSize: number;
  fileCount: number;
}

/** AndroidManifest.xml 中 <queries> 的单条包可见性声明 */
export interface ApkManifestQueryItem {
  kind: "package" | "intent" | "provider";
  value: string;
  detail: string | null;
}

/** AndroidManifest.xml 中的 <meta-data> 元数据条目 */
export interface ApkManifestMetaData {
  scope: string;
  name: string;
  value: string;
}

/** AndroidManifest.xml 中的 <uses-feature> 声明 */
export interface ApkManifestFeature {
  name: string;
  required: boolean | null;
}

/** AndroidManifest.xml 中的 <uses-library> / <uses-native-library> 声明 */
export interface ApkManifestLibrary {
  name: string;
  required: boolean | null;
  native: boolean;
}

/** 解码自二进制 AndroidManifest.xml 的摘要信息与核心声明列表 */
export interface ApkManifestSummary {
  packageName: string | null;
  versionCode: string | null;
  versionName: string | null;
  minSdk: number | null;
  targetSdk: number | null;
  compileSdk: number | null;
  debuggable: boolean | null;
  extractNativeLibs: boolean | null;
  applicationLabel: string | null;
  permissions: string[];
  queries: ApkManifestQueryItem[];
  metaData: ApkManifestMetaData[];
  usesFeatures: ApkManifestFeature[];
  usesLibraries: ApkManifestLibrary[];
  activityCount: number;
  serviceCount: number;
  receiverCount: number;
  providerCount: number;
}

/** APK 签名方案检测结果（v1 / v2 / v3 / v3.1 / v4） */
export interface ApkSigningInfo {
  v1: boolean;
  v2: boolean;
  v3: boolean;
  v31: boolean;
  v4?: boolean;
  certFiles: string[];
}

/** ELF PT_LOAD 段对齐信息 */
export interface ApkElfLoadSegment {
  offset: number;
  vaddr: number;
  filesz: number;
  memsz: number;
  align: number;
  flags: number;
  aligned16k: boolean;
}

/** 单个 Native .so 的体积与 16 KB 页对齐检查结果 */
export interface ApkNativeLibInfo {
  path: string;
  libName: string;
  abi: string;
  is64bit: boolean;
  rawSize: number;
  compressedSize: number;
  isStored: boolean;
  zipDataOffset: number;
  zipAligned16k: boolean;
  zipAligned4k: boolean;
  elfValid: boolean;
  elfClass: number;
  minLoadAlign: number;
  elfAligned16k: boolean;
  loadSegments: ApkElfLoadSegment[];
  stripStatus: "stripped" | "has_debug" | "unknown";
  status:
    | "compatible"
    | "incompatible"
    | "zip_unaligned"
    | "not_applicable_32bit"
    | "invalid_elf";
  detail: string;
}

/** Native .so 疑似来源依赖提示 */
export interface ApkNativeDepHint {
  name: string;
  coordinate: string | null;
  source: "known_lib" | "meta_inf" | "jni_package" | "caller_package";
}

/** DEX 中定位到的 loadLibrary / System.load 调用点 */
export interface ApkNativeLoaderCall {
  className: string;
  originalClassName: string | null;
  methodName: string;
  loadApi: string;
  dexName: string;
}

/** ELF .dynsym 导出的 JNI 类及其方法 */
export interface ApkNativeJniClass {
  className: string;
  originalClassName: string | null;
  methods: string[];
  inDex: boolean;
}

/** .so 的 DT_NEEDED 正向依赖或 required_by 反向依赖条目 */
export interface ApkNativeLibDep {
  libName: string;
  inApkPath: string | null;
  isSystem: boolean;
}

/** 单个 .so 的完整来源与调用归因报告 */
export interface ApkNativeOriginReport {
  path: string;
  libName: string;
  abi: string;
  soname: string | null;
  hasJniOnload: boolean;
  dependencyHints: ApkNativeDepHint[];
  loaderCalls: ApkNativeLoaderCall[];
  jniClasses: ApkNativeJniClass[];
  neededLibs: ApkNativeLibDep[];
  requiredBy: ApkNativeLibDep[];
  elfSymbolsTruncated: boolean;
}

/** 按 ABI 汇总的 Native 库体积与未对齐数 */
export interface ApkAbiStat {
  abi: string;
  is64bit: boolean;
  libCount: number;
  rawSize: number;
  compressedSize: number;
  unalignedCount: number;
}

/** APK 16 KB 页大小适配总览 */
export interface Apk16kSummary {
  total64bitLibs: number;
  compatibleLibs: number;
  elfIncompatibleLibs: number;
  zipUnalignedLibs: number;
  has64bitLibs: boolean;
  extractNativeLibs: boolean | null;
  overallStatus: "compatible" | "incompatible" | "warning" | "no_native";
}

/** CRC-32 重复文件分组 */
export interface ApkDuplicateGroup {
  crc32: number;
  rawSize: number;
  wastedRawBytes: number;
  wastedCompressedBytes: number;
  paths: string[];
}

/** 单个 classes*.dex 头部 64K 引用上限与体积统计 */
export interface ApkDexFileStat {
  dexName: string;
  rawSize: number;
  compressedSize: number;
  stringIds: number;
  typeIds: number;
  protoIds: number;
  fieldIds: number;
  methodIds: number;
  classDefs: number;
  definedMethods: number;
  definedFields: number;
}

/** 按包名前缀统计的 DEX 体积估算 */
export interface ApkDexPackageStat {
  prefix: string;
  classCount: number;
  methodCount: number;
  fieldCount: number;
  estimatedBytes: number;
}

/** 完整 APK / AAB / DEX 包体分析报告 */
export interface ApkAnalysisReport {
  sessionId: string;
  sourceLabel: string;
  isArchive: boolean;
  apkFileSize: number;
  totalRawSize: number;
  estimatedDownloadSize: number;
  fileCount: number;
  categories: ApkCategoryStat[];
  entries: ApkArchiveEntry[];
  manifest: ApkManifestSummary | null;
  signing: ApkSigningInfo;
  nativeLibs: ApkNativeLibInfo[];
  abiStats: ApkAbiStat[];
  page16k: Apk16kSummary;
  duplicates: ApkDuplicateGroup[];
  totalDuplicateWastedRaw: number;
  totalDuplicateWastedCompressed: number;
  dexFiles: ApkDexFileStat[];
  dexPackages: ApkDexPackageStat[];
}

/** `resources.arsc` 单个资源类型聚合摘要 */
export interface ApkArscTypeGroup {
  typeId: number;
  typeName: string;
  entryCount: number;
  definedValues: number;
  configs: string[];
}

/** `resources.arsc` 单个资源包结构摘要 */
export interface ApkArscPackageSummary {
  packageId: number;
  packageName: string;
  totalEntries: number;
  totalConfigs: number;
  types: ApkArscTypeGroup[];
}

/** `resources.arsc` 顶层解析摘要 */
export interface ApkArscSummary {
  globalStringCount: number;
  globalStringPoolBytes: number;
  totalEntries: number;
  totalConfigs: number;
  packages: ApkArscPackageSummary[];
}

/** `resources.arsc` 单条资源明细 */
export interface ApkArscEntryItem {
  resId: string;
  name: string;
  config: string;
  valueType: string;
  value: string;
}

/** `resources.arsc` 分页检索结果 */
export interface ApkArscEntriesPage {
  totalMatched: number;
  offset: number;
  hasMore: boolean;
  items: ApkArscEntryItem[];
}

/** 包内单文件就地预览结果 */
export interface ApkEntryPreview {
  path: string;
  kind: "image" | "xml" | "text" | "dex" | "native" | "arsc" | "binary";
  rawSize: number;
  compressedSize: number;
  compressionMethod: number;
  crc32: number;
  mime: string | null;
  dataUri: string | null;
  imageWidth: number | null;
  imageHeight: number | null;
  textContent: string | null;
  previewedBytes: number;
  truncated: boolean;
  dexStat: ApkDexFileStat | null;
  nativeInfo: ApkNativeLibInfo | null;
  arscSummary: ApkArscSummary | null;
}

/** 双 APK 分类差异 */
export interface ApkCategoryDiff {
  category: ApkEntryCategory;
  oldRawSize: number;
  newRawSize: number;
  rawDelta: number;
  oldCompressedSize: number;
  newCompressedSize: number;
  compressedDelta: number;
}

/** 双 APK 单文件差异 */
export interface ApkFileDiffEntry {
  path: string;
  category: ApkEntryCategory;
  status: "added" | "removed" | "modified";
  oldRawSize: number;
  newRawSize: number;
  rawDelta: number;
  oldCompressedSize: number;
  newCompressedSize: number;
  compressedDelta: number;
}

/** 双 APK 版本对比报告 */
export interface ApkCompareReport {
  oldLabel: string;
  newLabel: string;
  oldFileSize: number;
  newFileSize: number;
  fileSizeDelta: number;
  oldRawSize: number;
  newRawSize: number;
  rawSizeDelta: number;
  oldDownloadSize: number;
  newDownloadSize: number;
  downloadSizeDelta: number;
  categories: ApkCategoryDiff[];
  old16kUnaligned: number;
  new16kUnaligned: number;
  fixed16kLibs: string[];
  regressed16kLibs: string[];
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  files: ApkFileDiffEntry[];
}

