/**
 * @file 主窗口独立工具窗口启动编排 Hook。
 * 统一收敛 ADB 工具箱、Xlog 解密、应用存储检查器、APK 检查器与网络抓包 5 个工具窗口的
 * 在线 Android 序列号提取、包名提示推导、策略化存储文件拉取与错误提示。
 */
import { useCallback, useRef } from "react";
import {
  adbFsPull,
  openAdbToolsWindow,
  openApkInspectorWindow,
  openNetworkProxyWindow,
  openStorageWindow,
  openXlogWindow,
} from "../api/tauri";
import type { GuideToolWindowId } from "../components/modals/GuideModal";
import type { I18nMessages } from "../i18n";
import type { PackageAliases, PaneState, StorageKind } from "../types";
import { getActiveAndroidSerial, getDevicePlatformDescriptor } from "../utils/devicePlatform";
import { formatBackendError } from "../utils/errorMessages";
import { extractSinglePackageFromQuery } from "../utils/querySyntax";

export interface UseToolWindowLaunchersParams {
  activePaneIdRef: React.RefObject<string | undefined>;
  panesRef: React.RefObject<Record<string, PaneState>>;
  aliases: PackageAliases;
  tRef: React.RefObject<I18nMessages>;
  showAppToast: (msg: string, ms?: number) => void;
  onCloseGuide: () => void;
}

/**
 * 封装主窗口内所有独立工具窗口的启动与文件移交逻辑，避免 `App.tsx` 重复拼装目标设备上下文。
 */
export function useToolWindowLaunchers({
  activePaneIdRef,
  panesRef,
  aliases,
  tRef,
  showAppToast,
  onCloseGuide,
}: UseToolWindowLaunchersParams) {
  const openingPullStorageRef = useRef(false);

  const resolveLaunchContext = useCallback(
    (pane?: PaneState) => {
      const targetPane =
        pane ?? (activePaneIdRef.current ? panesRef.current[activePaneIdRef.current] : undefined);
      const liveSerial = getActiveAndroidSerial(targetPane?.deviceSerial);
      const detectedPkg =
        liveSerial && targetPane
          ? extractSinglePackageFromQuery(targetPane.query, aliases)
          : null;
      const launchWithPkg = liveSerial
        ? { serial: liveSerial, ...(detectedPkg ? { packageName: detectedPkg } : {}) }
        : undefined;
      return { liveSerial, launchWithPkg };
    },
    [activePaneIdRef, aliases, panesRef]
  );

  const launchTool = useCallback(
    (tool: GuideToolWindowId, pane?: PaneState) => {
      const { liveSerial, launchWithPkg } = resolveLaunchContext(pane);
      const task =
        tool === "proxy"
          ? openNetworkProxyWindow(launchWithPkg)
          : tool === "apk"
            ? openApkInspectorWindow(launchWithPkg)
            : tool === "storage"
              ? openStorageWindow(launchWithPkg)
              : tool === "adb"
                ? openAdbToolsWindow(liveSerial ? { serial: liveSerial } : undefined)
                : openXlogWindow();
      task.catch((e) => {
        showAppToast(tRef.current.toastActionFailed(formatBackendError(e, tRef.current)), 3500);
      });
    },
    [resolveLaunchContext, showAppToast, tRef]
  );

  const handleOpenToolWindowFromGuide = useCallback(
    (tool: GuideToolWindowId) => {
      onCloseGuide();
      launchTool(tool);
    },
    [launchTool, onCloseGuide]
  );

  const handleOpenDeviceXlogFile = useCallback(
    (localPath: string) => {
      openXlogWindow({ path: localPath }).catch((e) => {
        showAppToast(tRef.current.toastActionFailed(formatBackendError(e, tRef.current)), 3500);
      });
    },
    [showAppToast, tRef]
  );

  const handleOpenDeviceStorageFile = useCallback(
    (serial: string, remotePath: string, kind: StorageKind) => {
      const storageOpenMode = getDevicePlatformDescriptor(undefined, serial).storageOpenMode;
      if (storageOpenMode === "pull_with_sidecars") {
        if (openingPullStorageRef.current) return;
        openingPullStorageRef.current = true;
        showAppToast(tRef.current.toastOpeningIosStorage, 2000);
        void (async () => {
          const localPath = await adbFsPull({ serial, remotePath, isDir: false });
          if (kind === "sqlite") {
            // 伴随尽力拉取 WAL/journal 附属文件，避免 SQLite WAL 模式丢失最新事务
            await Promise.allSettled([
              adbFsPull({
                serial,
                remotePath: `${remotePath}-wal`,
                localPath: `${localPath}-wal`,
                isDir: false,
              }),
              adbFsPull({
                serial,
                remotePath: `${remotePath}-journal`,
                localPath: `${localPath}-journal`,
                isDir: false,
              }),
            ]);
          }
          await openStorageWindow({ localPath, kind });
        })()
          .catch((e) => {
            showAppToast(formatBackendError(e, tRef.current), 3500);
          })
          .finally(() => {
            openingPullStorageRef.current = false;
          });
        return;
      }
      openStorageWindow({ serial, remotePath, kind }).catch((e) => {
        showAppToast(formatBackendError(e, tRef.current), 3500);
      });
    },
    [showAppToast, tRef]
  );

  return {
    launchTool,
    handleOpenToolWindowFromGuide,
    handleOpenDeviceXlogFile,
    handleOpenDeviceStorageFile,
  };
}
