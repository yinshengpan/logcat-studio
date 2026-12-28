/**
 * @file APK 检查器、DEX 符号索引与 `jadx` 反编译 IPC 子模块
 * 对应后端 `src-tauri/src/session/apk_inspector/` 与 `lib.rs` 窗口命令。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  ApkAnalysisReport,
  ApkArscEntriesPage,
  ApkClassDetail,
  ApkClassSearchResult,
  ApkCompareReport,
  ApkDecompileResult,
  ApkEntryPreview,
  ApkExportProgressEvent,
  ApkFullExportOptions,
  ApkInspectorWindowLaunch,
  ApkMappingStatus,
  ApkNativeOriginReport,
  ApkSessionSummary,
  ApkWorkspaceDecompileStatus,
  ApkWorkspaceSearchResult,
  JadxStatus,
  SymbolDiagnostic,
} from "../types";

/** 打开或聚焦独立的「APK 检查器 / 反编译」窗口 */
export function openApkInspectorWindow(launch?: ApkInspectorWindowLaunch): Promise<void> {
  return invoke<void>("open_apk_inspector_window", { launch: launch ?? null });
}

/** 关闭独立「APK 检查器 / 反编译」窗口 */
export function closeApkInspectorWindow(): Promise<void> {
  return invoke<void>("close_apk_inspector_window");
}

/** 原子消费独立「APK 检查器 / 反编译」窗口挂载时的初始启动目标 */
export function takePendingApkInspectorLaunch(): Promise<ApkInspectorWindowLaunch | null> {
  return invoke<ApkInspectorWindowLaunch | null>("take_pending_apk_inspector_launch");
}

/** 监听主窗口向独立「APK 检查器」投递的新目标载荷 */
export function onApkInspectorOpenTarget(
  handler: (launch: ApkInspectorWindowLaunch) => void
): Promise<UnlistenFn> {
  return listen<ApkInspectorWindowLaunch>("apk-inspector-open-target", (ev) =>
    handler(ev.payload)
  );
}

/** 探测本机 jadx / jadx-gui 可用状态与版本号 */
export function detectJadx(force = false): Promise<JadxStatus> {
  return invoke<JadxStatus>("detect_jadx", { force });
}

/** 设置或清空用户自定义 jadx 路径；`probe=false` 时仅更新配置并清空缓存，避免冷启动拉起 JVM */
export function setJadxPath(path: string, probe = true): Promise<JadxStatus> {
  return invoke<JadxStatus>("set_jadx_path", { path, probe });
}

/** 查询当前全局已加载的 R8 Mapping 摘要状态 */
export function apkGetMappingStatus(): Promise<ApkMappingStatus> {
  return invoke<ApkMappingStatus>("apk_get_mapping_status");
}

/** 打开并索引本地 `.apk` / `.aab` / `.dex` 文件 */
export function apkOpenLocal(path: string): Promise<ApkSessionSummary> {
  return invoke<ApkSessionSummary>("apk_open_local", { path });
}

/** 从在线设备拉取指定应用包名的 Base APK 并构建 DEX 索引 */
export function apkPullFromDevice(
  serial: string,
  packageName: string
): Promise<ApkSessionSummary> {
  return invoke<ApkSessionSummary>("apk_pull_from_device", { serial, packageName });
}

/** 关闭指定 APK 会话并清理临时拉取文件 */
export function apkCloseSession(sessionId: string): Promise<void> {
  return invoke<void>("apk_close_session", { sessionId });
}

/** 在已打开的 APK 索引中检索类列表 */
export function apkSearchClasses(params: {
  sessionId: string;
  query: string;
  packagePrefix?: string | null;
  dexName?: string | null;
  hideFramework: boolean;
  hideInner?: boolean;
  limit?: number;
}): Promise<ApkClassSearchResult> {
  return invoke<ApkClassSearchResult>("apk_search_classes", {
    sessionId: params.sessionId,
    query: params.query,
    packagePrefix: params.packagePrefix || null,
    dexName: params.dexName || null,
    hideFramework: params.hideFramework,
    hideInner: params.hideInner ?? false,
    limit: params.limit ?? 200,
  });
}

/** 监听全局 R8/ProGuard `mapping.txt` 加载/清空状态变更事件（跨窗口同步） */
export function onMappingStatusChanged(
  handler: (status: ApkMappingStatus) => void
): Promise<UnlistenFn> {
  return listen<ApkMappingStatus>("mapping-status-changed", (ev) => handler(ev.payload));
}

/** 获取指定类的 DEX 字段、方法清单及 Java 声明存根 */
export function apkGetClassDetail(
  sessionId: string,
  className: string
): Promise<ApkClassDetail> {
  return invoke<ApkClassDetail>("apk_get_class_detail", { sessionId, className });
}

/** 针对目标类与可选成员名执行 R8 四态混淆/裁剪诊断 */
export function apkDiagnoseSymbol(params: {
  sessionId: string;
  className: string;
  memberName?: string | null;
}): Promise<SymbolDiagnostic> {
  return invoke<SymbolDiagnostic>("apk_diagnose_symbol", {
    sessionId: params.sessionId,
    className: params.className,
    memberName: params.memberName || null,
  });
}

/** 读取类反编译源码：优先命中整包工作区缓存，其次内存 LRU；可选 `forceSingle` 在后台整包运行期间强制单类反编译 */
export function apkDecompileClass(params: {
  sessionId: string;
  className: string;
  useMapping: boolean;
  forceSingle?: boolean;
}): Promise<ApkDecompileResult> {
  return invoke<ApkDecompileResult>("apk_decompile_class", {
    sessionId: params.sessionId,
    className: params.className,
    useMapping: params.useMapping,
    forceSingle: params.forceSingle ?? false,
  });
}

/** 在已就绪的整包 `jadx` 反编译工作区源码中执行受限全文检索 */
export function apkSearchWorkspace(params: {
  sessionId: string;
  query: string;
  caseSensitive?: boolean;
  limit?: number;
}): Promise<ApkWorkspaceSearchResult> {
  return invoke<ApkWorkspaceSearchResult>("apk_search_workspace", {
    sessionId: params.sessionId,
    query: params.query,
    caseSensitive: params.caseSensitive ?? false,
    limit: params.limit ?? 100,
  });
}

/** 使用本机 jadx-gui 打开当前会话的 APK */
export function apkOpenInJadxGui(sessionId: string): Promise<void> {
  return invoke<void>("apk_open_in_jadx_gui", { sessionId });
}

/** 将当前会话关联的 `.apk` / `.aab` / `.dex` 异步原子另存到目标路径 */
export function apkSaveApk(sessionId: string, destPath: string): Promise<string> {
  return invoke<string>("apk_save_apk", { sessionId, destPath });
}

/** 启动整包 `jadx` 反编译导出后台任务（纯文件夹输出），立即返回 `jobId` */
export function apkStartFullExport(
  sessionId: string,
  outputDir: string,
  options: ApkFullExportOptions
): Promise<string> {
  return invoke<string>("apk_start_full_export", { sessionId, outputDir, options });
}

/** 取消当前正在进行的整包 `jadx` 反编译导出任务 */
export function apkCancelFullExport(): Promise<void> {
  return invoke<void>("apk_cancel_full_export");
}

/** 查询当前活跃整包导出任务的最新进度快照 */
export function apkGetFullExportStatus(): Promise<ApkExportProgressEvent | null> {
  return invoke<ApkExportProgressEvent | null>("apk_get_full_export_status");
}

/** 监听整包 `jadx` 反编译导出进度与结果事件 */
export function onApkExportProgress(
  handler: (event: ApkExportProgressEvent) => void
): Promise<UnlistenFn> {
  return listen<ApkExportProgressEvent>("apk-export-progress", (ev) => handler(ev.payload));
}

/** 启动当前会话的后台整包反编译工作区缓存（默认完整「源码 + 资源」模式） */
export function apkStartWorkspaceDecompile(
  sessionId: string,
  useMapping: boolean,
  forceRebuild = false
): Promise<string> {
  return invoke<string>("apk_start_workspace_decompile", {
    sessionId,
    useMapping,
    forceRebuild,
  });
}

/** 取消当前正在进行的后台整包反编译工作区任务并清理不完整缓存 */
export function apkCancelWorkspaceDecompile(): Promise<void> {
  return invoke<void>("apk_cancel_workspace_decompile");
}

/** 查询当前后台工作区反编译任务或已就绪缓存的状态快照 */
export function apkGetWorkspaceDecompileStatus(): Promise<ApkWorkspaceDecompileStatus | null> {
  return invoke<ApkWorkspaceDecompileStatus | null>("apk_get_workspace_decompile_status");
}

/** 监听后台工作区整包反编译进度与状态事件 */
export function onApkWorkspaceDecompileProgress(
  handler: (status: ApkWorkspaceDecompileStatus) => void
): Promise<UnlistenFn> {
  return listen<ApkWorkspaceDecompileStatus>("apk-workspace-decompile-progress", (ev) =>
    handler(ev.payload)
  );
}

/** 分析当前会话 APK / AAB / DEX 的包体体积、分类、Manifest、签名、16 KB 对齐、重复文件与 DEX 64K 分布 */
export function apkAnalyzePackage(
  sessionId: string,
  forceRefresh = false
): Promise<ApkAnalysisReport> {
  return invoke<ApkAnalysisReport>("apk_analyze_package", {
    sessionId,
    forceRefresh,
  });
}

/** 就地预览归档内的单个文件（图片、解码 AXML、文本、`resources.arsc` 摘要、DEX 统计、`.so` 16 KB 详情或 Hex Dump） */
export function apkPreviewArchiveEntry(
  sessionId: string,
  entryPath: string,
  maxBytes?: number
): Promise<ApkEntryPreview> {
  return invoke<ApkEntryPreview>("apk_preview_archive_entry", {
    sessionId,
    entryPath,
    maxBytes: maxBytes ?? null,
  });
}

/** 按包 ID、资源类型 ID、配置限定符与搜索关键词分页检索 `resources.arsc` 条目明细 */
export function apkInspectArscEntries(params: {
  sessionId: string;
  entryPath: string;
  packageId: number;
  typeId: number;
  configFilter?: string | null;
  query?: string | null;
  offset?: number;
  limit?: number;
}): Promise<ApkArscEntriesPage> {
  return invoke<ApkArscEntriesPage>("apk_inspect_arsc_entries", {
    sessionId: params.sessionId,
    entryPath: params.entryPath,
    packageId: params.packageId,
    typeId: params.typeId,
    configFilter: params.configFilter || null,
    query: params.query || null,
    offset: params.offset ?? 0,
    limit: params.limit ?? 100,
  });
}

/** 按需分析单个 `.so` 的来源依赖、`loadLibrary` 调用点、JNI 导出符号与正反向 `DT_NEEDED` 依赖 */
export function apkInspectNativeOrigin(
  sessionId: string,
  entryPath: string
): Promise<ApkNativeOriginReport> {
  return invoke<ApkNativeOriginReport>("apk_inspect_native_origin", {
    sessionId,
    entryPath,
  });
}

/** 将当前会话 APK 与指定的本地基线 APK / AAB 文件执行体积与 16 KB 适配差异对比 */
export function apkCompareWithFile(
  sessionId: string,
  otherApkPath: string
): Promise<ApkCompareReport> {
  return invoke<ApkCompareReport>("apk_compare_with_file", {
    sessionId,
    otherApkPath,
  });
}
