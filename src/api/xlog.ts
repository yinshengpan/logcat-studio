/**
 * @file Mars Xlog 解密与独立 Xlog 窗口 IPC 子模块
 * 对应后端 `src-tauri/src/xlog.rs` 与 `lib.rs` Xlog 窗口命令。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  XlogDecodeProgress,
  XlogDecodeResult,
  XlogScanResult,
  XlogWindowLaunch,
} from "../types";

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
