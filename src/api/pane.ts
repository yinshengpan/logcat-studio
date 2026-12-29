/**
 * @file 窗格查询、切片、检索、反混淆与导入导出 IPC 子模块
 * 对应后端 `src-tauri/src/session/{pane,chunked,tools,io}.rs`。
 */
import { invoke } from "@tauri-apps/api/core";
import type {
  AutocompleteSuggestions,
  ChunkedJsonResult,
  CrashSummaryItem,
  DeviceInfo,
  DisplayRow,
  FoldRule,
  QueryEvalResult,
  TimestampMatchResult,
} from "../types";

/** 已加载的 R8/ProGuard mapping.txt 统计信息 */
export interface MappingStats {
  classes: number;
  methods: number;
}

/** 日志导出格式 */
export type LogExportFormat = "logcat" | "txt";

/** `import_logcat_file` 返回值：[虚拟设备信息, streamKey, 可选过滤表达式提示] */
export type ImportedLogcatResult = [DeviceInfo, string, string | null];

/** `sync_pane_query` 参数对象 */
export interface SyncPaneQueryParams {
  paneId: string;
  streamKey: string;
  query: string;
  caseSensitive: boolean;
  minEntryId: number;
  maxEntryId: number | null;
  foldRules?: FoldRule[] | null;
  expandedFoldIds?: number[] | null;
}

/** 判断后端 `retrace_text` 返回的错误是否表示尚未加载 mapping.txt 文件 */
export function isNoMappingError(err: unknown): boolean {
  return String(err).includes("NO_MAPPING");
}

/** 增量同步或重算窗格查询表达式并返回汇总统计与尾部切片 */
export function syncPaneQuery(params: SyncPaneQueryParams): Promise<QueryEvalResult> {
  return invoke<QueryEvalResult>("sync_pane_query", {
    paneId: params.paneId,
    streamKey: params.streamKey,
    query: params.query,
    caseSensitive: params.caseSensitive,
    minEntryId: params.minEntryId,
    maxEntryId: params.maxEntryId,
    foldRules: params.foldRules ?? null,
    expandedFoldIds: params.expandedFoldIds ?? null,
  });
}

/** 按偏移量与条数读取窗格过滤后的虚拟列表切片（已淘汰槽位返回 `null` 以保持下标严格对齐） */
export function getPaneSlice(params: {
  paneId: string;
  streamKey: string;
  offset: number;
  limit: number;
}): Promise<(DisplayRow | null)[]> {
  return invoke<(DisplayRow | null)[]>("get_pane_slice", params);
}

/** 获取当前窗格匹配的崩溃/ANR 汇总列表 */
export function getPaneCrashes(paneId: string, streamKey: string): Promise<CrashSummaryItem[]> {
  return invoke<CrashSummaryItem[]>("get_pane_crashes", { paneId, streamKey });
}

/** 将一批条目 ID 映射为当前过滤结果中的 `[entryId, filteredIndex]` 索引对 */
export function resolveEntryIndices(
  paneId: string,
  entryIds: number[]
): Promise<[number, number][]> {
  return invoke<[number, number][]>("resolve_entry_indices", { paneId, entryIds });
}

/** 按需拼装指定 `streamKey` 与 `entryId` 所属的 `ChunkedDebugTree` 分片日志 */
export function resolveChunkedJson(
  streamKey: string,
  entryId: number
): Promise<ChunkedJsonResult> {
  return invoke<ChunkedJsonResult>("resolve_chunked_json", { streamKey, entryId });
}

/** 判断 `resolve_chunked_json` 返回的错误是否表示锚点条目已被环形缓冲淘汰 */
export function isChunkedEntryEvictedError(err: unknown): boolean {
  return String(err).includes("ENTRY_EVICTED");
}

/** 获取指定流当前最新的条目 ID */
export function getLatestEntryId(streamKey: string): Promise<number> {
  return invoke<number>("get_latest_entry_id", { streamKey });
}

/** 在当前窗格过滤结果中搜索关键词或正则，返回命中的行索引列表 */
export function findInPane(params: {
  paneId: string;
  streamKey: string;
  pattern: string;
  isRegex: boolean;
  caseSensitive: boolean;
}): Promise<number[]> {
  return invoke<number[]>("find_in_pane", params);
}

/** 根据目标时间戳在窗格中查找最接近的行索引及有符号毫秒偏差 */
export function findIndexByTimestamp(params: {
  paneId: string;
  streamKey: string;
  targetSec: number;
  targetNanos: number;
}): Promise<TimestampMatchResult | null> {
  return invoke<TimestampMatchResult | null>("find_index_by_timestamp", params);
}

/** 获取指定日志流中出现过的 Tag / 包名 / 进程名自动补全候选 */
export function getAutocompleteSuggestions(streamKey: string): Promise<AutocompleteSuggestions> {
  return invoke<AutocompleteSuggestions>("get_autocomplete_suggestions", { streamKey });
}

/** 释放已关闭窗格的后端缓存，并回收不再被引用的实时流 */
export function disposePanes(paneIds: string[]): Promise<void> {
  return invoke<void>("dispose_panes", { paneIds });
}

/** 加载（或传空字符串清空）R8/ProGuard `mapping.txt` 文件 */
export function loadMappingFile(path: string): Promise<MappingStats> {
  return invoke<MappingStats>("load_mapping_file", { path });
}

/** 使用当前已加载的 mapping 还原混淆堆栈文本 */
export function retraceText(text: string): Promise<string> {
  return invoke<string>("retrace_text", { text });
}

/** 扫描本地 Android 工程 Gradle 脚本提取 `applicationId` 列表 */
export function detectProjectPackages(projectRoot: string): Promise<string[]> {
  return invoke<string[]>("detect_project_packages", { projectRoot });
}

/** 在工程目录下定位源码文件并用外部编辑器打开指定行号 */
export function openInExternalEditor(params: {
  commandTemplate: string;
  projectRoot?: string | null;
  fileName: string;
  line: number;
  packageHint?: string | null;
}): Promise<boolean> {
  return invoke<boolean>("open_in_external_editor", {
    commandTemplate: params.commandTemplate,
    projectRoot: params.projectRoot ?? null,
    fileName: params.fileName,
    line: params.line,
    packageHint: params.packageHint ?? null,
  });
}

/** 在系统文件管理器中定位显示指定路径 */
export function revealInFileManager(path: string): Promise<void> {
  return invoke<void>("reveal_in_file_manager", { path });
}

/** 导出指定窗格当前过滤后的日志为 `.logcat` JSON 或纯文本 */
export function exportPaneLogs(params: {
  paneId: string;
  streamKey: string;
  filePath: string;
  format: LogExportFormat;
  device?: DeviceInfo | null;
}): Promise<number> {
  return invoke<number>("export_pane_logs", {
    paneId: params.paneId,
    streamKey: params.streamKey,
    filePath: params.filePath,
    format: params.format,
    device: params.device ?? null,
  });
}

/** 导入本地离线 `.logcat` / `.txt` 日志文件并创建虚拟设备流 */
export function importLogcatFile(filePath: string): Promise<ImportedLogcatResult> {
  return invoke<ImportedLogcatResult>("import_logcat_file", { filePath });
}

/** 移除离线导入文件虚拟设备及其内存流 */
export function removeOfflineDevice(serial: string): Promise<void> {
  return invoke<void>("remove_offline_device", { serial });
}

/** 将 JSON 配置文本写入指定 `.json` 文件 */
export function writeTextFile(filePath: string, content: string): Promise<void> {
  return invoke<void>("write_text_file", { filePath, content });
}

/** 将书签排障时间线或反编译源码等文本内容写入指定 `.md`、`.txt` 或 `.java` 文件 */
export function writeExportTextFile(filePath: string, content: string): Promise<void> {
  return invoke<void>("write_export_text_file", { filePath, content });
}

/** 将内置的 Windows 免管理员 iOS 一键安装与环境体检脚本导出到指定 `.cmd` 文件 */
export function exportWindowsIosSetupScript(filePath: string): Promise<void> {
  return invoke<void>("export_windows_ios_setup_script", { filePath });
}

/** 读取指定 `.json` 配置文件文本内容 */
export function readTextFile(filePath: string): Promise<string> {
  return invoke<string>("read_text_file", { filePath });
}
