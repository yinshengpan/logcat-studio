/**
 * @file ADB 工具箱、Bugreport 与设备文件浏览器 IPC 子模块
 * 对应后端 `src-tauri/src/session/{adb_tools,bugreport,device_explorer}.rs` 与 `lib.rs` ADB 工具箱窗口命令。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AdbDeviceOverview,
  AdbDevToggleKind,
  AdbPackageInfo,
  AdbPackageTimestamps,
  AdbQuickActionKind,
  AdbReverseRule,
  AdbToolsWindowLaunch,
  AdbTopActivity,
  BugreportProgressEvent,
  DeviceFileEntry,
  DeviceFilePreview,
  HostProxySnapshot,
} from "../types";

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

/** 查询指定已安装应用的版本、SDK、应用名称、系统应用、可调试（`isDebuggable`）、安装来源及安装/更新时间 */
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

/** 批量提取已安装应用的首次安装时间与最近更新时间 */
export function adbGetPackageTimestamps(
  serial: string
): Promise<Record<string, AdbPackageTimestamps>> {
  return invoke<Record<string, AdbPackageTimestamps>>("adb_get_package_timestamps", { serial });
}

/** 探测宿主机当前活跃局域网 IP 与系统 HTTP 代理配置 */
export function adbDetectHostProxy(deviceIp?: string): Promise<HostProxySnapshot> {
  return invoke<HostProxySnapshot>("adb_detect_host_proxy", {
    deviceIp: deviceIp || null,
  });
}

/** 安装本地 APK 到指定设备 */
export function adbInstallApk(params: {
  serial: string;
  apkPath: string;
  replace: boolean;
  allowDowngrade: boolean;
  grantPermissions: boolean;
  allowTestOnly?: boolean;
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

/** 重命名设备端文件或目录（拒绝覆盖已有目标） */
export function adbFsRename(
  serial: string,
  fromPath: string,
  toPath: string,
  runAsPkg?: string | null
): Promise<void> {
  return invoke<void>("adb_fs_rename", {
    serial,
    fromPath,
    toPath,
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
