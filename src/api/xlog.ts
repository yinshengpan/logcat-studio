/**
 * @file Mars Xlog 解密与独立 Xlog 窗口 IPC 子模块
 * 对应后端 `src-tauri/src/xlog.rs` 与 `lib.rs` Xlog 窗口命令。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  LegacyXlogAppProfile,
  XlogAppProfile,
  XlogDecodeProgress,
  XlogDecodeResult,
  XlogScanResult,
  XlogWindowLaunch,
} from "../types";

/** 列出后端受保护凭据库中的所有 Xlog App Profile 脱敏摘要 */
export function xlogListProfiles(): Promise<XlogAppProfile[]> {
  return invoke<XlogAppProfile[]>("xlog_list_profiles");
}

/** 新增或更新受保护凭据库中的 Xlog Profile（编辑时 `privateKeyHex` 传 `null` 保留既有私钥） */
export function xlogSaveProfile(params: {
  id?: string | null;
  name: string;
  privateKeyHex?: string | null;
}): Promise<XlogAppProfile[]> {
  return invoke<XlogAppProfile[]>("xlog_save_profile", {
    id: params.id ?? null,
    name: params.name,
    privateKeyHex: params.privateKeyHex ?? null,
  });
}

/** 从受保护凭据库删除指定 ID 的 Xlog Profile */
export function xlogDeleteProfile(id: string): Promise<XlogAppProfile[]> {
  return invoke<XlogAppProfile[]>("xlog_delete_profile", { id });
}

/** 将历史遗留的 localStorage 明文 Xlog Profile 一次性迁移至后端受保护凭据库 */
export function xlogMigrateLegacyProfiles(
  legacyProfiles: LegacyXlogAppProfile[]
): Promise<XlogAppProfile[]> {
  return invoke<XlogAppProfile[]>("xlog_migrate_legacy_profiles", {
    legacyProfiles,
  });
}

/** 扫描目标 Xlog 文件或目录元数据 */
export function scanXlogTarget(path: string, recursive: boolean): Promise<XlogScanResult> {
  return invoke<XlogScanResult>("scan_xlog_target", { path, recursive });
}

/** 批量解密/解压 Xlog 文件（优先传 `profileId` 由后端直接取钥，明文私钥不经前端） */
export function decodeXlogFiles(params: {
  jobId: string;
  inputPath: string;
  outputPath: string;
  profileId?: string | null;
  privateKeyHex?: string | null;
  recursive: boolean;
}): Promise<XlogDecodeResult> {
  return invoke<XlogDecodeResult>("decode_xlog_files", {
    jobId: params.jobId,
    inputPath: params.inputPath,
    outputPath: params.outputPath,
    profileId: params.profileId ?? null,
    privateKeyHex: params.privateKeyHex ?? null,
    recursive: params.recursive,
  });
}

/** 取消进行中的 Xlog 解密任务 */
export function cancelXlogDecode(jobId: string): Promise<void> {
  return invoke<void>("cancel_xlog_decode", { jobId });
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
