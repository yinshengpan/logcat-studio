/**
 * @file Tauri IPC 统一契约层
 * 集中封装所有 Rust `#[tauri::command]` 调用（95 个命令）及后端事件监听（13 个事件），
 * 确保前后端命令名、参数键（camelCase）与返回类型保持单一事实来源。
 *
 * 注意：本模块不包含任何顶层副作用，以便在 Node Vitest 环境中安全导入引用它的工具模块。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AdbDeviceOverview,
  AdbDevToggleKind,
  AdbPackageInfo,
  AdbQuickActionKind,
  AdbReverseRule,
  AdbToolsWindowLaunch,
  AdbTopActivity,
  AppStorageCatalog,
  AutocompleteSuggestions,
  BugreportProgressEvent,
  ChunkedJsonResult,
  CrashSummaryItem,
  DeviceFileEntry,
  DeviceFilePreview,
  DeviceInfo,
  DisplayRow,
  FoldRule,
  KvEntry,
  KvFileContent,
  PackageAliases,
  QueryEvalResult,
  SqliteQueryResult,
  SqliteSnapshotInfo,
  StorageKind,
  StorageOpenSource,
  StorageWindowLaunch,
  ThemeMode,
  XlogDecodeProgress,
  XlogDecodeResult,
  XlogScanResult,
  XlogWindowLaunch,
} from "../types";

// ---------------------------------------------------------------------------
// 共享 IPC 类型定义
// ---------------------------------------------------------------------------

/** ADB 可执行文件来源分类 */
export type AdbSource = "custom" | "system" | "bundled";

/** `set_adb_path` 返回的 ADB 生效状态 */
export interface AdbStatusPayload {
  path: string | null;
  source: AdbSource | null;
  streamsRestarted?: boolean;
}

/** `detect_scrcpy` 返回的本机 scrcpy 探测状态（未安装时 path 与 version 均为 null） */
export interface ScrcpyStatus {
  path: string | null;
  version: string | null;
  activeSerials: string[];
}

/** `scrcpy-error` 晚退异常事件载荷 */
export interface ScrcpyErrorEvent {
  serial: string;
  message: string;
}

/** 局域网 mDNS 无线调试服务信息 */
export interface MdnsService {
  name: string;
  serviceType: string;
  address: string;
}

/** 已加载的 R8/ProGuard mapping.txt 统计信息 */
export interface MappingStats {
  classes: number;
  methods: number;
}

/** 设备应用调试动作类型 */
export type ProcessDebugAction =
  | "force_stop"
  | "restart"
  | "clear_data"
  | "clear_data_restart"
  | "revoke_permissions"
  | "revoke_permissions_restart"
  | "grant_permissions";

/** 日志导出格式 */
export type LogExportFormat = "logcat" | "txt";

/** `import_logcat_file` 返回值：[虚拟设备信息, streamKey, 可选过滤表达式提示] */
export type ImportedLogcatResult = [DeviceInfo, string, string | null];

/** `stream-updated` 事件载荷 */
export interface StreamUpdateEvent {
  streamKey: string;
  totalBuffered: number;
  bufferBytes: number;
  latestEntryId: number;
  firstEntryId: number;
}

/** 实时日志流连接状态 */
export type StreamStatusState = "connecting" | "streaming" | "reconnecting" | "error";

/** `stream-status` 事件载荷 */
export interface StreamStatusEvent {
  streamKey: string;
  state: StreamStatusState | (string & {});
  message: string | null;
  attempt: number;
}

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

// ---------------------------------------------------------------------------
// A. 窗口与诊断（src-tauri/src/lib.rs）
// ---------------------------------------------------------------------------

/** 上报前端未捕获异常到后端标准错误输出（stderr） */
export function reportFrontendError(message: string): Promise<void> {
  return invoke<void>("report_frontend_error", { message });
}

/** `set_app_tray_mode` 参数对象 */
export interface AppTrayModeParams {
  showTrayIcon: boolean;
  hideDockIcon: boolean;
  closeToTray: boolean;
  lang: "zh" | "en";
}

/** 同步顶部菜单栏（macOS）/ 系统托盘（Windows）与隐藏 Dock 模式 */
export function setAppTrayMode(params: AppTrayModeParams): Promise<void> {
  return invoke<void>("set_app_tray_mode", {
    showTrayIcon: params.showTrayIcon,
    hideDockIcon: params.hideDockIcon,
    closeToTray: params.closeToTray,
    lang: params.lang,
  });
}

/** 同步原生窗口标题栏主题 */
export function setWindowTheme(theme: ThemeMode): Promise<void> {
  return invoke<void>("set_window_theme", { theme });
}

/** 首帧绘制完成后显式展示主窗口（消除冷启动黑/白闪） */
export function showMainWindow(): Promise<void> {
  return invoke<void>("show_main_window");
}

/** 关闭或淡出主窗口小屏启动卡（macOS / Windows） */
export function dismissStartupSplash(immediate = false): Promise<void> {
  return invoke<void>("dismiss_startup_splash", { immediate });
}

// ---------------------------------------------------------------------------
// B. ADB、设备与日志流控制（src-tauri/src/session/device.rs）
// ---------------------------------------------------------------------------

/** 设置或清除自定义 ADB 路径（传 `null` 恢复自动探测） */
export function setAdbPath(path: string | null): Promise<AdbStatusPayload> {
  return invoke<AdbStatusPayload>("set_adb_path", { path });
}

/** 探测本机是否已安装 scrcpy（系统 PATH 与常见安装目录，不随包捆绑） */
export function detectScrcpy(): Promise<ScrcpyStatus> {
  return invoke<ScrcpyStatus>("detect_scrcpy");
}

/** 使用本机已安装的 scrcpy 启动指定在线设备投屏（自动复用当前生效 ADB 并兼容降级） */
export function launchScrcpy(
  serial: string,
  deviceLabel?: string | null,
  apiLevel?: number | null
): Promise<void> {
  return invoke<void>("launch_scrcpy", {
    serial,
    deviceLabel: deviceLabel ?? null,
    apiLevel: apiLevel ?? null,
  });
}

/** 获取所有已连接 ADB 设备与离线虚拟日志设备列表 */
export function listConnectedDevices(): Promise<DeviceInfo[]> {
  return invoke<DeviceInfo[]>("list_connected_devices");
}

/** 通过 `adb mdns services` 发现局域网无线调试设备 */
export function listMdnsDevices(): Promise<MdnsService[]> {
  return invoke<MdnsService[]>("list_mdns_devices");
}

/** 将 USB 设备切换至无线 TCP/IP 调试模式 */
export function switchUsbToWifi(serial: string): Promise<string> {
  return invoke<string>("switch_usb_to_wifi", { serial });
}

/** 获取设备当前前台 Activity 所属包名 */
export function getForegroundPackage(serial: string): Promise<string> {
  return invoke<string>("get_foreground_package", { serial });
}

/** 连接指定 `ip:port` 无线调试设备 */
export function wifiAdbConnect(address: string): Promise<string> {
  return invoke<string>("wifi_adb_connect", { address });
}

/** 配对指定 `ip:port` 无线调试设备 */
export function wifiAdbPair(address: string, code: string): Promise<string> {
  return invoke<string>("wifi_adb_pair", { address, code });
}

/** 启动（或复用）指定设备与缓冲区的实时 Logcat 流 */
export function startDeviceStream(serial: string, buffers: string[]): Promise<string> {
  return invoke<string>("start_device_stream", { serial, buffers });
}

/** 强制重启指定设备与缓冲区的实时 Logcat 流 */
export function restartDeviceStream(serial: string, buffers: string[]): Promise<string> {
  return invoke<string>("restart_device_stream", { serial, buffers });
}

/** 清空内存流缓冲区（可选同步执行 `adb logcat -c` 清空设备端缓冲） */
export function clearStreamBuffer(params: {
  paneId?: string | null;
  streamKey: string;
  clearDevice: boolean;
}): Promise<number> {
  return invoke<number>("clear_stream_buffer", {
    paneId: params.paneId ?? null,
    streamKey: params.streamKey,
    clearDevice: params.clearDevice,
  });
}

/** 同步包名别名映射表至后端查询引擎 */
export function setPackageAliases(aliases: PackageAliases): Promise<void> {
  return invoke<void>("set_package_aliases", { aliases });
}

/** 设置单设备环形日志缓冲区上限（MB） */
export function setMaxBufferMb(mb: number): Promise<void> {
  return invoke<void>("set_max_buffer_mb", { mb });
}

/** 获取设备已安装的应用包名列表 */
export function getInstalledPackages(serial: string): Promise<string[]> {
  return invoke<string[]>("get_installed_packages", { serial });
}

// ---------------------------------------------------------------------------
// C. 窗格查询、切片、检索、崩溃与书签（src-tauri/src/session/pane.rs）
// ---------------------------------------------------------------------------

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

/** 根据目标时间戳在窗格中查找最接近的行索引 */
export function findIndexByTimestamp(params: {
  paneId: string;
  streamKey: string;
  targetSec: number;
  targetNanos: number;
}): Promise<number | null> {
  return invoke<number | null>("find_index_by_timestamp", params);
}

/** 获取指定日志流中出现过的 Tag / 包名 / 进程名自动补全候选 */
export function getAutocompleteSuggestions(streamKey: string): Promise<AutocompleteSuggestions> {
  return invoke<AutocompleteSuggestions>("get_autocomplete_suggestions", { streamKey });
}

// ---------------------------------------------------------------------------
// D. 工具链、反混淆、项目探测与外部编辑器（src-tauri/src/session/tools.rs）
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// E. 文件导入导出与离线设备（src-tauri/src/session/io.rs）
// ---------------------------------------------------------------------------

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

/** 读取指定 `.json` 配置文件文本内容 */
export function readTextFile(filePath: string): Promise<string> {
  return invoke<string>("read_text_file", { filePath });
}

// ---------------------------------------------------------------------------
// F. 进程调试操作（src-tauri/src/session/actions.rs）
// ---------------------------------------------------------------------------

/** 执行目标应用的强停、重启、清数据或运行时权限批量授权/撤销 */
export function processDebugAction(params: {
  serial: string;
  action: ProcessDebugAction;
  packageName?: string | null;
}): Promise<string> {
  return invoke<string>("process_debug_action", {
    serial: params.serial,
    action: params.action,
    packageName: params.packageName ?? null,
  });
}

// ---------------------------------------------------------------------------
// G. 截屏、剪贴板与录屏（src-tauri/src/session/media.rs）
// ---------------------------------------------------------------------------

/** 截取设备屏幕并返回 PNG Base64 Data URL */
export function takeDeviceScreenshot(serial: string): Promise<string> {
  return invoke<string>("take_device_screenshot", { serial });
}

/** 将 Base64 PNG Data URL 保存为本地 `.png` 文件 */
export function saveBase64Png(dataUrl: string, filePath: string): Promise<void> {
  return invoke<void>("save_base64_png", { dataUrl, filePath });
}

/** 将 Base64 PNG 图像写入系统剪贴板 */
export function copyBase64PngToClipboard(dataUrl: string): Promise<void> {
  return invoke<void>("copy_base64_png_to_clipboard", { dataUrl });
}

/** 将纯文本写入系统剪贴板（WebView API 失败时的跨平台兜底） */
export function copyTextToClipboard(text: string): Promise<void> {
  return invoke<void>("copy_text_to_clipboard", { text });
}

/** 启动设备端 `screenrecord` 录屏任务 */
export function startScreenRecord(params: {
  serial: string;
  size?: string | null;
  bitRate?: number | null;
  showTouches?: boolean | null;
}): Promise<void> {
  return invoke<void>("start_screen_record", {
    serial: params.serial,
    size: params.size ?? null,
    bitRate: params.bitRate ?? null,
    showTouches: params.showTouches ?? null,
  });
}

/** 结束设备端录屏进程并还原 `show_touches`，保留临时 MP4 待拉取 */
export function finishScreenRecord(serial: string): Promise<void> {
  return invoke<void>("finish_screen_record", { serial });
}

/** 停止设备录屏；传入 `savePath` 时拉取到本地，否则仅清理设备端临时文件 */
export function stopScreenRecord(serial: string, savePath: string | null): Promise<void> {
  return invoke<void>("stop_screen_record", { serial, savePath });
}

// ---------------------------------------------------------------------------
// H. Mars Xlog 解密（src-tauri/src/xlog.rs）
// ---------------------------------------------------------------------------

/** 扫描目标 Xlog 文件或目录元数据 */
export function scanXlogTarget(path: string, recursive: boolean): Promise<XlogScanResult> {
  return invoke<XlogScanResult>("scan_xlog_target", { path, recursive });
}

/** 批量解密/解压 Xlog 文件 */
export function decodeXlogFiles(params: {
  jobId: string;
  inputPath: string;
  outputPath: string;
  privateKeyHex?: string | null;
  recursive: boolean;
}): Promise<XlogDecodeResult> {
  return invoke<XlogDecodeResult>("decode_xlog_files", {
    jobId: params.jobId,
    inputPath: params.inputPath,
    outputPath: params.outputPath,
    privateKeyHex: params.privateKeyHex ?? null,
    recursive: params.recursive,
  });
}

/** 取消进行中的 Xlog 解密任务 */
export function cancelXlogDecode(jobId: string): Promise<void> {
  return invoke<void>("cancel_xlog_decode", { jobId });
}

/** 在系统文件管理器中定位显示指定路径 */
export function revealInFileManager(path: string): Promise<void> {
  return invoke<void>("reveal_in_file_manager", { path });
}

/** 打开或聚焦独立的「Xlog 解密」窗口 */
export function openXlogWindow(launch?: XlogWindowLaunch): Promise<void> {
  return invoke<void>("open_xlog_window", { launch: launch ?? null });
}

/** 关闭独立「Xlog 解密」窗口 */
export function closeXlogWindow(): Promise<void> {
  return invoke<void>("close_xlog_window");
}

/** 原子消费独立「Xlog 解密」窗口挂载时的初始启动载荷 */
export function takePendingXlogLaunch(): Promise<XlogWindowLaunch | null> {
  return invoke<XlogWindowLaunch | null>("take_pending_xlog_launch");
}

/** 将已解密日志文件路径投递给主窗口并聚焦，以离线标签页形式打开 */
export function openLogFileInMain(filePath: string): Promise<void> {
  return invoke<void>("open_log_file_in_main", { filePath });
}

// ---------------------------------------------------------------------------
// I. 更新检查（src-tauri/src/update.rs）
// ---------------------------------------------------------------------------

/** 获取 GitHub 最新正式版 Release tag（无 Release 时返回 `null`） */
export function fetchLatestReleaseTag(): Promise<string | null> {
  return invoke<string | null>("fetch_latest_release_tag");
}

// ---------------------------------------------------------------------------
// J. ADB 工具箱（src-tauri/src/session/adb_tools.rs）
// ---------------------------------------------------------------------------

/** 列出设备已安装包名（`includeSystem` 为 `false` 时仅返回第三方应用） */
export function adbListPackages(serial: string, includeSystem: boolean): Promise<string[]> {
  return invoke<string[]>("adb_list_packages", { serial, includeSystem });
}

/** 批量解析已安装应用的显示名称（优先命中后端内存缓存，单批最多 32 个） */
export function adbGetAppLabels(
  serial: string,
  packages: string[],
  preferZh: boolean
): Promise<Record<string, string>> {
  return invoke<Record<string, string>>("adb_get_app_labels", {
    serial,
    packages,
    preferZh,
  });
}

/** 查询指定已安装应用的版本、SDK、应用名称及系统应用标记 */
export function adbGetPackageInfo(
  serial: string,
  packageName: string,
  preferZh?: boolean
): Promise<AdbPackageInfo> {
  return invoke<AdbPackageInfo>("adb_get_package_info", {
    serial,
    packageName,
    preferZh,
  });
}

/** 安装本地 APK 到指定设备 */
export function adbInstallApk(params: {
  serial: string;
  apkPath: string;
  replace: boolean;
  allowDowngrade: boolean;
  grantPermissions: boolean;
}): Promise<string> {
  return invoke<string>("adb_install_apk", params);
}

/** 卸载指定设备上的应用（可选保留数据） */
export function adbUninstallPackage(
  serial: string,
  packageName: string,
  keepData: boolean
): Promise<string> {
  return invoke<string>("adb_uninstall_package", { serial, packageName, keepData });
}

/** 提取指定应用的 Base APK 到本地 `.apk` 文件 */
export function adbPullApk(
  serial: string,
  packageName: string,
  savePath: string
): Promise<string> {
  return invoke<string>("adb_pull_apk", { serial, packageName, savePath });
}

/** 打开指定应用的系统「应用信息」详情页 */
export function adbOpenAppSettings(serial: string, packageName: string): Promise<void> {
  return invoke<void>("adb_open_app_settings", { serial, packageName });
}

/** 读取设备运行概览与常用开发者开关快照 */
export function adbGetDeviceOverview(serial: string): Promise<AdbDeviceOverview> {
  return invoke<AdbDeviceOverview>("adb_get_device_overview", { serial });
}

/** 设置设备高频开发者开关或全局 HTTP 代理 */
export function adbSetDevToggle(
  serial: string,
  toggle: AdbDevToggleKind,
  value: string
): Promise<void> {
  return invoke<void>("adb_set_dev_toggle", { serial, toggle, value });
}

/** 读取设备当前顶层前台 Activity */
export function adbGetTopActivity(serial: string): Promise<AdbTopActivity> {
  return invoke<AdbTopActivity>("adb_get_top_activity", { serial });
}

/** 执行白名单快捷 ADB 调试动作（DeepLink、文本输入、开发者选项、启动应用） */
export function adbQuickAction(
  serial: string,
  kind: AdbQuickActionKind,
  value?: string
): Promise<string> {
  return invoke<string>("adb_quick_action", { serial, kind, value });
}

/** 查询指定设备当前的 `adb reverse` 端口转发规则列表 */
export function adbListReverse(serial: string): Promise<AdbReverseRule[]> {
  return invoke<AdbReverseRule[]>("adb_list_reverse", { serial });
}

/** 添加 `adb reverse tcp:<remotePort> tcp:<localPort>` 映射并返回最新列表 */
export function adbAddReverse(
  serial: string,
  remotePort: number,
  localPort: number
): Promise<AdbReverseRule[]> {
  return invoke<AdbReverseRule[]>("adb_add_reverse", { serial, remotePort, localPort });
}

/** 移除单条 `adb reverse` 映射（不传 `remote` 时清空全部），并返回最新列表 */
export function adbRemoveReverse(serial: string, remote?: string | null): Promise<AdbReverseRule[]> {
  return invoke<AdbReverseRule[]>("adb_remove_reverse", { serial, remote: remote ?? null });
}

/** 启动后台 `adb bugreport` 采集任务（返回任务 ID，进度经 `bugreport-progress` 推送） */
export function adbStartBugreport(serial: string, savePath: string): Promise<string> {
  return invoke<string>("adb_start_bugreport", { serial, savePath });
}

/** 取消指定设备上正在运行的 Bugreport 采集任务 */
export function adbCancelBugreport(serial: string): Promise<void> {
  return invoke<void>("adb_cancel_bugreport", { serial });
}

/** 查询当前所有正在运行中的 Bugreport 任务进度快照（供独立窗口重开恢复显示） */
export function adbGetActiveBugreports(): Promise<BugreportProgressEvent[]> {
  return invoke<BugreportProgressEvent[]>("adb_get_active_bugreports");
}

/** 打开或聚焦独立的「ADB 工具箱」窗口 */
export function openAdbToolsWindow(launch?: AdbToolsWindowLaunch): Promise<void> {
  return invoke<void>("open_adb_tools_window", { launch: launch ?? null });
}

/** 关闭独立「ADB 工具箱」窗口 */
export function closeAdbToolsWindow(): Promise<void> {
  return invoke<void>("close_adb_tools_window");
}

/** 原子消费独立「ADB 工具箱」窗口挂载时的初始启动载荷 */
export function takePendingAdbToolsLaunch(): Promise<AdbToolsWindowLaunch | null> {
  return invoke<AdbToolsWindowLaunch | null>("take_pending_adb_tools_launch");
}

/** 将包名投递给主窗口并聚焦，在当前活跃窗格中应用 `package:` 筛选 */
export function filterPackageInMain(packageName: string): Promise<void> {
  return invoke<void>("filter_package_in_main", { packageName });
}

// ---------------------------------------------------------------------------
// K. 设备文件浏览器（src-tauri/src/session/device_explorer.rs）
// ---------------------------------------------------------------------------

/** 列出设备指定目录项（支持可选 `runAsPkg` 应用沙盒模式） */
export function adbFsList(
  serial: string,
  path: string,
  runAsPkg?: string | null
): Promise<DeviceFileEntry[]> {
  return invoke<DeviceFileEntry[]>("adb_fs_list", {
    serial,
    path,
    runAsPkg: runAsPkg || null,
  });
}

/** 只读流式预览设备文本文件（默认 1 MiB，自动检测二进制） */
export function adbFsReadPreview(
  serial: string,
  path: string,
  runAsPkg?: string | null,
  maxBytes?: number
): Promise<DeviceFilePreview> {
  return invoke<DeviceFilePreview>("adb_fs_read_preview", {
    serial,
    path,
    runAsPkg: runAsPkg || null,
    maxBytes,
  });
}

/** 从设备拉取文件到本地路径（未指定 `localPath` 时写入临时目录并返回路径） */
export function adbFsPull(params: {
  serial: string;
  remotePath: string;
  localPath?: string | null;
  isDir: boolean;
  runAsPkg?: string | null;
}): Promise<string> {
  return invoke<string>("adb_fs_pull", {
    serial: params.serial,
    remotePath: params.remotePath,
    localPath: params.localPath || null,
    isDir: params.isDir,
    runAsPkg: params.runAsPkg || null,
  });
}

/** 上传本地文件到设备目标目录 */
export function adbFsPush(params: {
  serial: string;
  localPath: string;
  remoteDir: string;
  runAsPkg?: string | null;
}): Promise<string> {
  return invoke<string>("adb_fs_push", {
    serial: params.serial,
    localPath: params.localPath,
    remoteDir: params.remoteDir,
    runAsPkg: params.runAsPkg || null,
  });
}

/** 在设备端创建目录 */
export function adbFsMkdir(
  serial: string,
  remotePath: string,
  runAsPkg?: string | null
): Promise<void> {
  return invoke<void>("adb_fs_mkdir", {
    serial,
    remotePath,
    runAsPkg: runAsPkg || null,
  });
}

/** 删除设备端文件或目录（受系统根目录/沙盒根目录保护） */
export function adbFsDelete(
  serial: string,
  remotePath: string,
  isDir: boolean,
  runAsPkg?: string | null
): Promise<void> {
  return invoke<void>("adb_fs_delete", {
    serial,
    remotePath,
    isDir,
    runAsPkg: runAsPkg || null,
  });
}

/** 读取设备剪贴板文本并直接写入电脑系统剪贴板（空串表示设备剪贴板为空或非文本） */
export function adbPullDeviceClipboard(serial: string): Promise<string> {
  return invoke<string>("adb_pull_device_clipboard", { serial });
}

/** 读取电脑系统剪贴板文本并发送到设备剪贴板（空串表示电脑剪贴板为空或非文本） */
export function adbPushDeviceClipboard(serial: string): Promise<string> {
  return invoke<string>("adb_push_device_clipboard", { serial });
}

/** 打开或聚焦独立的「应用存储检查器」窗口 */
export function openStorageWindow(launch?: StorageWindowLaunch): Promise<void> {
  return invoke<void>("open_storage_window", { launch: launch ?? null });
}

/** 使用系统默认浏览器打开受白名单约束的外部链接（Linux 便携模式下自动还原宿主 XDG 环境） */
export function openExternalUrl(url: string): Promise<void> {
  return invoke<void>("open_external_url", { url });
}

/** 关闭独立「应用存储检查器」窗口 */
export function closeStorageWindow(): Promise<void> {
  return invoke<void>("close_storage_window");
}

/** 同步独立「应用存储检查器」窗口是否存在未保存的 KV 草稿（供原生关窗拦截确认） */
export function setStorageWindowDirty(dirty: boolean): Promise<void> {
  return invoke<void>("set_storage_window_dirty", { dirty });
}

/** 原子消费独立「应用存储检查器」窗口挂载时的初始启动目标 */
export function takePendingStorageLaunch(): Promise<StorageWindowLaunch | null> {
  return invoke<StorageWindowLaunch | null>("take_pending_storage_launch");
}

/** 扫描设备指定应用包名下的 SQLite、SharedPreferences 与 DataStore 文件清单 */
export function storageListAppFiles(
  serial: string,
  packageName: string,
  userId?: string | null
): Promise<AppStorageCatalog> {
  return invoke<AppStorageCatalog>("storage_list_app_files", {
    serial,
    packageName,
    userId: userId || null,
  });
}

/** 拉取或打开 SQLite 数据库只读快照（设备端自动连带 -wal / -shm） */
export function storageOpenSqlite(source: StorageOpenSource): Promise<SqliteSnapshotInfo> {
  return invoke<SqliteSnapshotInfo>("storage_open_sqlite", { source });
}

/** 分页查询 SQLite 快照中的表或视图 */
export function storageQuerySqliteTable(params: {
  snapshotId: string;
  tableName: string;
  limit: number;
  offset: number;
  orderBy?: string | null;
  orderDir?: "ASC" | "DESC" | null;
  filterText?: string | null;
}): Promise<SqliteQueryResult> {
  return invoke<SqliteQueryResult>("storage_query_sqlite_table", {
    snapshotId: params.snapshotId,
    tableName: params.tableName,
    limit: params.limit,
    offset: params.offset,
    orderBy: params.orderBy || null,
    orderDir: params.orderDir || null,
    filterText: params.filterText || null,
  });
}

/** 在 SQLite 只读快照上执行自定义 SELECT / WITH / PRAGMA / EXPLAIN SQL */
export function storageExecSqliteSql(
  snapshotId: string,
  sql: string,
  maxRows = 500
): Promise<SqliteQueryResult> {
  return invoke<SqliteQueryResult>("storage_exec_sqlite_sql", {
    snapshotId,
    sql,
    maxRows,
  });
}

/** 读取并解析 SharedPreferences XML 或 Jetpack DataStore 文件 */
export function storageReadKvFile(
  source: StorageOpenSource,
  format: StorageKind
): Promise<KvFileContent> {
  return invoke<KvFileContent>("storage_read_kv_file", { source, format });
}

/** 将编辑后的 SharedPreferences XML 或 Preferences DataStore 写回目标文件（设备端自动强停应用） */
export function storageWriteKvFile(params: {
  source: StorageOpenSource;
  format: StorageKind;
  entries: KvEntry[];
  restartApp: boolean;
}): Promise<KvFileContent> {
  return invoke<KvFileContent>("storage_write_kv_file", params);
}

/** 导出存储检查器查询结果到 `.csv`（自动加 UTF-8 BOM）或 `.json` 文件 */
export function storageExportFile(filePath: string, content: string): Promise<void> {
  return invoke<void>("storage_export_file", { filePath, content });
}

// ---------------------------------------------------------------------------
// 后端推送事件监听封装
// ---------------------------------------------------------------------------

/** 监听设备列表变更事件 */
export function onDevicesChanged(handler: (devices: DeviceInfo[]) => void): Promise<UnlistenFn> {
  return listen<DeviceInfo[]>("devices-changed", (ev) => handler(ev.payload));
}

/** 监听日志流增量更新事件 */
export function onStreamUpdated(
  handler: (event: StreamUpdateEvent) => void
): Promise<UnlistenFn> {
  return listen<StreamUpdateEvent>("stream-updated", (ev) => handler(ev.payload));
}

/** 监听日志流连接状态变更事件 */
export function onStreamStatus(
  handler: (event: StreamStatusEvent) => void
): Promise<UnlistenFn> {
  return listen<StreamStatusEvent>("stream-status", (ev) => handler(ev.payload));
}

/** 监听 Xlog 解密进度事件 */
export function onXlogDecodeProgress(
  handler: (progress: XlogDecodeProgress) => void
): Promise<UnlistenFn> {
  return listen<XlogDecodeProgress>("xlog-decode-progress", (ev) => handler(ev.payload));
}

/** 监听主窗口向独立「Xlog 解密」窗口投递的新目标路径事件 */
export function onXlogOpenTarget(
  handler: (launch: XlogWindowLaunch) => void
): Promise<UnlistenFn> {
  return listen<XlogWindowLaunch>("xlog-open-target", (ev) => handler(ev.payload));
}

/** 监听独立「Xlog 解密」窗口向主窗口投递的打开已解密日志请求 */
export function onXlogOpenDecodedFile(
  handler: (filePath: string) => void
): Promise<UnlistenFn> {
  return listen<string>("xlog-open-decoded-file", (ev) => handler(ev.payload));
}

/** 监听菜单栏/系统托盘右键触发的「设置...」入口事件 */
export function onTrayOpenSettings(handler: () => void): Promise<UnlistenFn> {
  return listen("tray-open-settings", () => handler());
}

/** 监听主窗口向独立「应用存储检查器」投递的新目标文件事件 */
export function onStorageOpenTarget(
  handler: (launch: StorageWindowLaunch) => void
): Promise<UnlistenFn> {
  return listen<StorageWindowLaunch>("storage-open-target", (ev) => handler(ev.payload));
}

/** 监听操作系统关闭按钮触发的独立「应用存储检查器」未保存草稿关闭确认请求 */
export function onStorageCloseRequested(handler: () => void): Promise<UnlistenFn> {
  return listen("storage-close-requested", () => handler());
}

/** 监听正在投屏中的 scrcpy 设备序列号列表变更事件 */
export function onScrcpySessionsChanged(
  handler: (serials: string[]) => void
): Promise<UnlistenFn> {
  return listen<string[]>("scrcpy-sessions", (ev) => handler(ev.payload));
}

/** 监听 scrcpy 在探针通过后短时间内异常退出的错误事件 */
export function onScrcpyError(
  handler: (event: ScrcpyErrorEvent) => void
): Promise<UnlistenFn> {
  return listen<ScrcpyErrorEvent>("scrcpy-error", (ev) => handler(ev.payload));
}

/** 监听 ADB Bugreport 后台采集进度事件 */
export function onBugreportProgress(
  handler: (event: BugreportProgressEvent) => void
): Promise<UnlistenFn> {
  return listen<BugreportProgressEvent>("bugreport-progress", (ev) => handler(ev.payload));
}

/** 监听主窗口向独立「ADB 工具箱」投递的新启动上下文事件 */
export function onAdbToolsOpenTarget(
  handler: (launch: AdbToolsWindowLaunch) => void
): Promise<UnlistenFn> {
  return listen<AdbToolsWindowLaunch>("adb-tools-open-target", (ev) => handler(ev.payload));
}

/** 监听独立「ADB 工具箱」向主窗口投递的包名筛选事件 */
export function onAdbToolsFilterPackage(
  handler: (packageName: string) => void
): Promise<UnlistenFn> {
  return listen<string>("adb-tools-filter-package", (ev) => handler(ev.payload));
}
