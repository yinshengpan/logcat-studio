/**
 * @file 设备连接、日志流控制、投屏、截屏/录屏与剪贴板 IPC 子模块
 * 对应后端 `src-tauri/src/session/{device,scrcpy,actions,media,clipboard}.rs`。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { DeviceClipboardPullResult, DeviceInfo, PackageAliases } from "../types";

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

/** 宿主机操作系统分类（与后端 `HostOs` 1:1 对齐）。 */
export type HostOs = "macos" | "windows" | "linux";

/** 后端下发的宿主机运行环境与平台能力快照。 */
export interface HostCapabilities {
  os: HostOs;
  arch: string;
  portableMode: boolean;
  supportsTray: boolean;
  supportsHideDock: boolean;
  iosPlatformAllowed: boolean;
  restrictedReason?: string | null;
}

/** 宿主机 iOS 连接服务（usbmuxd / AMDS）可用性与平台权限状态 */
export interface IosBackendStatus {
  available: boolean;
  detail: string | null;
  /** 当前宿主机是否具备使用 iOS 功能的平台权限（非管理员 Windows 为 false） */
  supported?: boolean;
  /** 平台级受限原因（如 "windows_admin_required"） */
  restrictedReason?: string | null;
}

/** 局域网 mDNS 无线调试服务信息 */
export interface MdnsService {
  name: string;
  serviceType: string;
  address: string;
}

/** 后端纯内存采集的脱敏诊断摘要（严禁读取凭据/私钥/Vault） */
export interface DiagnosticsInfo {
  appVersion: string;
  os: string;
  arch: string;
  portableMode: boolean;
  adbReady: boolean;
  adbSource: string | null;
  adbPathRedacted: string | null;
  activeStreamCount: number;
  activePaneCacheCount: number;
  maxBufferMb: number;
  totalBufferedBytes: number;
  activeRecordingCount: number;
  activeScrcpyCount: number;
  mappingLoaded: boolean;
  recentBackendErrors: string[];
}

/** 采集后端运行时脱敏诊断信息（纯内存只读，不触发 ADB 命令） */
export function collectDiagnosticsInfo(): Promise<DiagnosticsInfo> {
  return invoke<DiagnosticsInfo>("collect_diagnostics_info");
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
  apiLevel?: number | null,
  alwaysOnTop?: boolean
): Promise<void> {
  return invoke<void>("launch_scrcpy", {
    serial,
    deviceLabel: deviceLabel ?? null,
    apiLevel: apiLevel ?? null,
    alwaysOnTop: Boolean(alwaysOnTop),
  });
}

/** 获取当前宿主机操作系统与平台能力快照（用于三端自适应 UI 渲染） */
export function getHostCapabilities(): Promise<HostCapabilities> {
  return invoke<HostCapabilities>("get_host_capabilities");
}

/** 获取所有已连接 Android/iOS 设备与离线虚拟日志设备列表 */
export function listConnectedDevices(): Promise<DeviceInfo[]> {
  return invoke<DeviceInfo[]>("list_connected_devices");
}

/** 探测本机 iOS 连接服务（usbmuxd / AMDS）可用性（免管理员权限只读探测） */
export function getIosBackendStatus(): Promise<IosBackendStatus> {
  return invoke<IosBackendStatus>("get_ios_backend_status");
}

/** 主动向未信任的 iOS 设备发起「信任此电脑」配对请求（免管理员权限） */
export function pairIosDevice(serial: string): Promise<void> {
  return invoke<void>("pair_ios_device", { serial });
}

/** 更新本机自定义的 iOS Developer Disk Image (DDI) 目录（传空或 null 恢复自动探测） */
export function setIosDdiDir(path: string | null): Promise<void> {
  return invoke<void>("set_ios_ddi_dir", { path });
}

/** 启用或停用 iOS 设备支持（停用时后端停止活跃 iOS 流并跳过 `usbmuxd` 后台探测） */
export function setIosEnabled(enabled: boolean): Promise<void> {
  return invoke<void>("set_ios_enabled", { enabled });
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

/** 启动设备端录屏任务（Android 走 `screenrecord`，macOS USB iOS 走 `CoreMediaIO`，Windows/Linux USB iOS 走 `CoreDevice displayservice`） */
export function startScreenRecord(params: {
  serial: string;
  size?: string | null;
  bitRate?: number | null;
  showTouches?: boolean | null;
  recordAudio?: boolean | null;
}): Promise<void> {
  return invoke<void>("start_screen_record", {
    serial: params.serial,
    size: params.size ?? null,
    bitRate: params.bitRate ?? null,
    showTouches: params.showTouches ?? null,
    recordAudio: params.recordAudio ?? null,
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

/** 读取设备剪贴板内容（自动识别文本或图片）并直接写入电脑系统剪贴板 */
export function adbPullDeviceClipboard(serial: string): Promise<DeviceClipboardPullResult> {
  return invoke<DeviceClipboardPullResult>("adb_pull_device_clipboard", { serial });
}

/** 读取电脑系统剪贴板文本并发送到设备剪贴板（空串表示电脑剪贴板为空或非文本） */
export function adbPushDeviceClipboard(serial: string): Promise<string> {
  return invoke<string>("adb_push_device_clipboard", { serial });
}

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

/** 打开或前置聚焦指定设备的原生只读投屏预览窗口（macOS + USB iOS 真机） */
export function openDeviceScreenMirror(
  serial: string,
  deviceLabel?: string | null
): Promise<void> {
  return invoke<void>("open_device_screen_mirror", {
    serial,
    deviceLabel: deviceLabel ?? null,
  });
}

/** 关闭指定设备的原生只读投屏预览窗口 */
export function closeDeviceScreenMirror(serial: string): Promise<void> {
  return invoke<void>("close_device_screen_mirror", { serial });
}

/** 获取当前处于打开状态的原生只读投屏预览设备序列号列表 */
export function listDeviceScreenMirrors(): Promise<string[]> {
  return invoke<string[]>("list_device_screen_mirrors");
}

/** CoreDevice 只读投屏预览单帧 HEVC 载荷事件 */
export interface IosMirrorFrameEvent {
  serial: string;
  hubGen?: number;
  frameSeq: number;
  paramGen: number;
  codec: string;
  descriptionB64?: string;
  width: number;
  height: number;
  codedWidth?: number;
  codedHeight?: number;
  cropLeft?: number;
  cropTop?: number;
  isKeyframe: boolean;
  timestampUs: number;
  dataB64: string;
}

/** CoreDevice 只读投屏预览状态事件 */
export interface IosMirrorStatusEvent {
  serial: string;
  state: "streaming" | "disconnected" | "error";
  message?: string;
}

/** 通知后端指定设备的 WebCodecs 投屏预览窗口已挂载就绪，触发关键帧回放、单独请求关键帧、静默重连或裁剪后窗口等比缩放 */
export function iosMirrorWindowReady(
  serial: string,
  requestKeyframeOnly?: boolean,
  reconnect?: boolean,
  aspectWidth?: number,
  aspectHeight?: number,
  releaseStream?: boolean,
  stageHeight?: number
): Promise<void> {
  return invoke<void>("ios_mirror_window_ready", {
    serial,
    requestKeyframeOnly,
    reconnect,
    aspectWidth,
    aspectHeight,
    releaseStream,
    stageHeight,
  });
}

/** 监听原生只读投屏预览窗口会话列表变更事件 */
export function onIosMirrorSessionsChanged(
  handler: (serials: string[]) => void
): Promise<UnlistenFn> {
  return listen<string[]>("ios-mirror-sessions", (ev) => handler(ev.payload));
}

/** 监听 CoreDevice 只读投屏预览单帧 HEVC 事件 */
export function onIosMirrorFrame(
  handler: (ev: IosMirrorFrameEvent) => void
): Promise<UnlistenFn> {
  return listen<IosMirrorFrameEvent>("ios-mirror-frame", (ev) => handler(ev.payload));
}

/** 监听 CoreDevice 只读投屏预览状态变更事件 */
export function onIosMirrorStatus(
  handler: (ev: IosMirrorStatusEvent) => void
): Promise<UnlistenFn> {
  return listen<IosMirrorStatusEvent>("ios-mirror-status", (ev) => handler(ev.payload));
}
