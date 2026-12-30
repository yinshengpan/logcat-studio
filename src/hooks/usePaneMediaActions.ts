/**
 * @file 窗格设备媒体与导入导出操作 Hook
 * 封装 scrcpy 投屏启动、截屏预览、设备/电脑剪贴板双向同步、日志导出（`.logcat` / `.txt`）与离线日志导入，
 * 内置防连点状态、对话框重入锁 `pickingDialogRef` 以及跨设备/卸载竞态保护。
 */
import { useCallback, useRef, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  adbPullDeviceClipboard,
  adbPushDeviceClipboard,
  exportPaneLogs,
  importLogcatFile,
  launchScrcpy,
  openDeviceScreenMirror,
  takeDeviceScreenshot,
} from "../api/tauri";
import type { I18nMessages } from "../i18n";
import type { DeviceInfo, PaneState } from "../types";
import { formatBackendError } from "../utils/errorMessages";

export interface UsePaneMediaActionsParams {
  paneId: string;
  deviceSerial: string;
  streamKey: string;
  selectedDevice: DeviceInfo | undefined;
  isLiveDeviceOnline: boolean;
  activeScrcpySerials: string[];
  activeMirrorSerials?: string[];
  t: I18nMessages;
  paneRef: React.MutableRefObject<PaneState>;
  paneMountedRef: React.MutableRefObject<boolean>;
  pickingDialogRef: React.MutableRefObject<boolean>;
  showPaneToast: (msg: string) => void;
  onOpenScreenshot: (dataUrl: string, model: string) => void;
  onImportedFileDevice: (
    serial: string,
    filterHint?: string | null,
    device?: DeviceInfo
  ) => void;
  onRefreshScrcpy?: (force?: boolean) => void;
  onCloseIoMenu: () => void;
}

/**
 * 提供窗格级媒体工具与导入导出操作及其运行态标志。
 */
export function usePaneMediaActions({
  paneId,
  deviceSerial,
  streamKey,
  selectedDevice,
  isLiveDeviceOnline,
  activeScrcpySerials,
  activeMirrorSerials = [],
  t,
  paneRef,
  paneMountedRef,
  pickingDialogRef,
  showPaneToast,
  onOpenScreenshot,
  onImportedFileDevice,
  onRefreshScrcpy,
  onCloseIoMenu,
}: UsePaneMediaActionsParams) {
  const [isTakingScreenshot, setIsTakingScreenshot] = useState(false);
  const screenshotSeqRef = useRef(0);
  const [isLaunchingScrcpy, setIsLaunchingScrcpy] = useState(false);
  const launchingScrcpyRef = useRef(false);
  const scrcpySeqRef = useRef(0);
  const [isOpeningMirror, setIsOpeningMirror] = useState(false);
  const openingMirrorRef = useRef(false);
  const mirrorSeqRef = useRef(0);
  const [clipboardSyncing, setClipboardSyncing] = useState<"pull" | "push" | null>(null);
  const clipSyncSeqRef = useRef(0);

  const isScrcpyRunning = Boolean(
    isLiveDeviceOnline && deviceSerial && activeScrcpySerials.includes(deviceSerial)
  );
  const isMirrorRunning = Boolean(
    isLiveDeviceOnline && deviceSerial && activeMirrorSerials.includes(deviceSerial)
  );

  /** 将剪贴板文本压缩为单行短预览（按 Unicode 码点最多 40 字符，避免截断 Emoji 代理对） */
  const formatClipboardPreview = (text: string): string => {
    const singleLine = text.replace(/\s+/g, " ").trim();
    if (!singleLine) return t.clipWhitespaceSummary(text.length);
    const chars = Array.from(singleLine);
    return chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : singleLine;
  };

  /** 启动当前窗格在线设备的 scrcpy 投屏（支持多设备并发、单设备运行中自动防重与跨设备切换竞态保护） */
  const handleLaunchScrcpy = async (alwaysOnTop = false) => {
    if (
      !isLiveDeviceOnline ||
      !deviceSerial ||
      launchingScrcpyRef.current ||
      isLaunchingScrcpy ||
      isScrcpyRunning
    ) {
      return;
    }
    const capturedSerial = deviceSerial;
    const capturedModel = selectedDevice?.model || capturedSerial;
    const capturedApi = selectedDevice?.apiLevel ?? null;
    const seq = ++scrcpySeqRef.current;
    launchingScrcpyRef.current = true;
    setIsLaunchingScrcpy(true);
    try {
      await launchScrcpy(capturedSerial, capturedModel, capturedApi, alwaysOnTop);
      if (
        !paneMountedRef.current ||
        scrcpySeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      showPaneToast(t.scrcpyLaunchedToast(capturedModel));
    } catch (e) {
      if (
        !paneMountedRef.current ||
        scrcpySeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      const msg = String(e);
      showPaneToast(t.scrcpyLaunchFailed(msg));
      if (msg.toLowerCase().includes("scrcpy not found")) {
        onRefreshScrcpy?.(true);
      }
    } finally {
      if (scrcpySeqRef.current === seq) {
        launchingScrcpyRef.current = false;
        if (paneMountedRef.current) {
          setIsLaunchingScrcpy(false);
        }
      }
    }
  };

  /** 打开或前置聚焦 macOS 原生只读 iOS 投屏预览窗口 */
  const handleOpenMirror = async () => {
    if (!isLiveDeviceOnline || !deviceSerial || openingMirrorRef.current || isOpeningMirror) {
      return;
    }
    const capturedSerial = deviceSerial;
    const capturedModel = selectedDevice?.model || capturedSerial;
    const wasOpen = activeMirrorSerials.includes(capturedSerial);
    const seq = ++mirrorSeqRef.current;
    openingMirrorRef.current = true;
    setIsOpeningMirror(true);
    try {
      await openDeviceScreenMirror(capturedSerial, capturedModel);
      if (
        !paneMountedRef.current ||
        mirrorSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      if (!wasOpen) {
        showPaneToast(t.iosMirrorLaunchedToast(capturedModel));
      }
    } catch (e) {
      if (
        !paneMountedRef.current ||
        mirrorSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      showPaneToast(t.iosMirrorLaunchFailed(formatBackendError(e, t)));
    } finally {
      if (mirrorSeqRef.current === seq) {
        openingMirrorRef.current = false;
        if (paneMountedRef.current) {
          setIsOpeningMirror(false);
        }
      }
    }
  };

  /** 抓取当前在线设备屏幕截图并打开预览弹窗（带防连点加载态与跨设备竞态保护） */
  const handleScreenshot = async () => {
    if (!isLiveDeviceOnline || !deviceSerial || isTakingScreenshot) return;
    const capturedSerial = deviceSerial;
    const capturedModel = selectedDevice?.model || capturedSerial;
    const seq = ++screenshotSeqRef.current;
    setIsTakingScreenshot(true);
    try {
      const dataUrl = await takeDeviceScreenshot(capturedSerial);
      if (
        !paneMountedRef.current ||
        screenshotSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      onOpenScreenshot(dataUrl, capturedModel);
    } catch (e) {
      if (
        !paneMountedRef.current ||
        screenshotSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      showPaneToast(t.toastActionFailed(`${t.errPrefixScreenshot}: ${formatBackendError(e, t)}`));
    } finally {
      if (paneMountedRef.current && screenshotSeqRef.current === seq) {
        setIsTakingScreenshot(false);
      }
    }
  };

  /** 从当前在线设备读取剪贴板（自动识别文本或图片）并直接写入电脑系统剪贴板 */
  const handlePullDeviceClipboard = async () => {
    if (!isLiveDeviceOnline || !deviceSerial || clipboardSyncing) return;
    const capturedSerial = deviceSerial;
    const seq = ++clipSyncSeqRef.current;
    setClipboardSyncing("pull");
    try {
      const result = await adbPullDeviceClipboard(capturedSerial);
      if (
        !paneMountedRef.current ||
        clipSyncSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      if (result.kind === "empty") {
        showPaneToast(t.toastClipDeviceEmpty);
      } else if (result.kind === "image") {
        showPaneToast(t.toastClipImagePulled(result.imageWidth ?? 0, result.imageHeight ?? 0));
      } else {
        showPaneToast(t.toastClipPulled(formatClipboardPreview(result.text)));
      }
    } catch (e) {
      if (
        !paneMountedRef.current ||
        clipSyncSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      showPaneToast(t.toastActionFailed(`${t.errPrefixClipboard}: ${formatBackendError(e, t)}`));
    } finally {
      if (paneMountedRef.current && clipSyncSeqRef.current === seq) {
        setClipboardSyncing(null);
      }
    }
  };

  /** 读取电脑系统剪贴板文本并发送到当前在线设备剪贴板 */
  const handlePushDeviceClipboard = async () => {
    if (!isLiveDeviceOnline || !deviceSerial || clipboardSyncing) return;
    const capturedSerial = deviceSerial;
    const seq = ++clipSyncSeqRef.current;
    setClipboardSyncing("push");
    try {
      const text = await adbPushDeviceClipboard(capturedSerial);
      if (
        !paneMountedRef.current ||
        clipSyncSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      if (!text) {
        showPaneToast(t.toastClipHostEmpty);
      } else {
        showPaneToast(t.toastClipPushed(formatClipboardPreview(text)));
      }
    } catch (e) {
      if (
        !paneMountedRef.current ||
        clipSyncSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      showPaneToast(t.toastActionFailed(`${t.errPrefixClipboard}: ${formatBackendError(e, t)}`));
    } finally {
      if (paneMountedRef.current && clipSyncSeqRef.current === seq) {
        setClipboardSyncing(null);
      }
    }
  };

  /** 将当前窗格过滤后的日志导出为 Android Studio `.logcat` 格式或纯文本 `.txt` 文件 */
  const handleExport = async (format: "logcat" | "txt") => {
    onCloseIoMenu();
    if (!streamKey || pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    const ext = format === "logcat" ? "logcat" : "txt";
    try {
      let filePath: string | null;
      try {
        filePath = await saveDialog({
          defaultPath: `logcat-${Date.now()}.${ext}`,
          filters: [
            {
              name: format === "logcat" ? "Android Studio Logcat" : "Plain Text",
              extensions: [ext],
            },
          ],
        });
      } catch (e) {
        if (paneMountedRef.current) {
          showPaneToast(t.toastActionFailed(`${t.errPrefixExport}: ${e}`));
        }
        return;
      }
      if (!filePath || !paneMountedRef.current) return;
      try {
        const count = await exportPaneLogs({
          paneId,
          streamKey,
          filePath,
          format,
          device: selectedDevice || null,
        });
        if (paneMountedRef.current) {
          showPaneToast(t.toastExportedLines(count));
        }
      } catch (e) {
        if (paneMountedRef.current) {
          showPaneToast(t.toastActionFailed(`${t.errPrefixExport}: ${e}`));
        }
      }
    } finally {
      pickingDialogRef.current = false;
    }
  };

  /** 导入外部 `.logcat` / `.json` / `.txt` / `.log` 日志文件作为离线设备流并切换当前窗格 */
  const handleImport = useCallback(async () => {
    onCloseIoMenu();
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      let picked: string | string[] | null;
      try {
        picked = await openDialog({
          multiple: false,
          filters: [{ name: "Logcat Files", extensions: ["logcat", "json", "txt", "log"] }],
        });
      } catch (e) {
        if (paneMountedRef.current) {
          showPaneToast(t.toastActionFailed(`${t.errPrefixImport}: ${e}`));
        }
        return;
      }
      if (typeof picked !== "string" || !paneMountedRef.current) return;
      try {
        const [devInfo, serial, filterHint] = await importLogcatFile(picked);
        if (paneMountedRef.current) {
          onImportedFileDevice(serial, filterHint, devInfo);
        }
      } catch (e) {
        if (paneMountedRef.current) {
          showPaneToast(t.toastActionFailed(`${t.errPrefixImport}: ${e}`));
        }
      }
    } finally {
      pickingDialogRef.current = false;
    }
  }, [onCloseIoMenu, onImportedFileDevice, paneMountedRef, pickingDialogRef, t, showPaneToast]);

  /** 重置所有在途媒体/剪贴板请求序号与按钮加载态（供流切换/重连复位时调用） */
  const resetMediaActions = useCallback(() => {
    clipSyncSeqRef.current += 1;
    screenshotSeqRef.current += 1;
    scrcpySeqRef.current += 1;
    launchingScrcpyRef.current = false;
    mirrorSeqRef.current += 1;
    openingMirrorRef.current = false;
    setClipboardSyncing(null);
    setIsTakingScreenshot(false);
    setIsLaunchingScrcpy(false);
    setIsOpeningMirror(false);
  }, []);

  return {
    isTakingScreenshot,
    isLaunchingScrcpy,
    isScrcpyRunning,
    isOpeningMirror,
    isMirrorRunning,
    clipboardSyncing,
    resetMediaActions,
    handleLaunchScrcpy,
    handleOpenMirror,
    handleScreenshot,
    handlePullDeviceClipboard,
    handlePushDeviceClipboard,
    handleExport,
    handleImport,
  };
}
