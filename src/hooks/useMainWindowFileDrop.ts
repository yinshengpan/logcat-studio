/**
 * @file 主窗口文件拖拽分派 Hook（useMainWindowFileDrop）
 * 按扩展名与内容探测将拖入主窗口的 `.xlog` / `.apk` / `.aab` / 存储文件 / 日志文件分发至对应工具窗口或离线标签页。
 */
import { useCallback, type MutableRefObject } from "react";
import { formatBackendError } from "../utils/errorMessages";
import {
  importLogcatFile,
  openAdbToolsWindow,
  openApkInspectorWindow,
  openStorageWindow,
  openXlogWindow,
  scanXlogTarget,
} from "../api/tauri";
import type { I18nMessages } from "../i18n";
import type { DeviceInfo } from "../types";
import { getActiveAndroidSerial } from "../utils/devicePlatform";
import { useTauriFileDrop } from "./useTauriFileDrop";

/** useMainWindowFileDrop 输入参数 */
export interface UseMainWindowFileDropParams {
  mountedRef: MutableRefObject<boolean>;
  activePaneSerialRef: MutableRefObject<string | undefined>;
  showAppToastRef: MutableRefObject<(msg: string, ms?: number) => void>;
  tRef: MutableRefObject<I18nMessages>;
  registerOfflineDeviceRef: MutableRefObject<(dev: DeviceInfo) => void>;
  createNewTabRef: MutableRefObject<
    (serial?: string, query?: string, customTitle?: string) => void
  >;
}

/** 绑定主窗口 Tauri 原生文件拖拽监听并返回是否正处于拖拽悬停状态。 */
export function useMainWindowFileDrop({
  mountedRef,
  activePaneSerialRef,
  showAppToastRef,
  tRef,
  registerOfflineDeviceRef,
  createNewTabRef,
}: UseMainWindowFileDropParams): boolean {
  const handleMainWindowFileDrop = useCallback(
    async (droppedPaths: string[]) => {
      const xlogPaths: string[] = [];
      const apkPaths: string[] = [];
      const aabPaths: string[] = [];
      const storagePaths: string[] = [];
      const logcatPaths: string[] = [];
      const unknownPaths: string[] = [];
      for (const p of droppedPaths) {
        if (/\.xlog$/i.test(p)) {
          xlogPaths.push(p);
        } else if (/\.apk$/i.test(p)) {
          apkPaths.push(p);
        } else if (/\.aab$/i.test(p)) {
          aabPaths.push(p);
        } else if (/\.(db|sqlite|sqlite3|db3|xml|preferences_pb|pb)$/i.test(p)) {
          storagePaths.push(p);
        } else if (/\.(logcat|json|txt|log)$/i.test(p)) {
          logcatPaths.push(p);
        } else {
          unknownPaths.push(p);
        }
      }
      if (aabPaths.length > 0) {
        openApkInspectorWindow({ apkPath: aabPaths[0] }).catch((e) => {
          showAppToastRef.current(tRef.current.toastActionFailed(formatBackendError(e, tRef.current)), 3500);
        });
      }
      if (storagePaths.length > 0) {
        const first = storagePaths[0];
        const kind = /\.xml$/i.test(first)
          ? "shared_prefs"
          : /\.(preferences_pb|pb)$/i.test(first)
            ? "datastore"
            : "sqlite";
        openStorageWindow({
          localPath: first,
          localPaths: storagePaths,
          kind,
        }).catch((e) => {
          showAppToastRef.current(tRef.current.toastActionFailed(formatBackendError(e, tRef.current)), 3500);
        });
      }
      if (apkPaths.length > 0) {
        const curSerial = activePaneSerialRef.current;
        openAdbToolsWindow({
          serial: getActiveAndroidSerial(curSerial) ?? null,
          apkPath: apkPaths[0],
          tab: "apps",
        }).catch((e) => {
          showAppToastRef.current(tRef.current.toastActionFailed(formatBackendError(e, tRef.current)), 3500);
        });
        if (apkPaths.length > 1) {
          const firstName = apkPaths[0].split(/[\\/]/).pop() || apkPaths[0];
          showAppToastRef.current(
            tRef.current.toastMultiApkDropped(firstName, apkPaths.length),
            3500
          );
        }
      }
      let openedXlog = false;
      if (xlogPaths.length > 0) {
        openXlogWindow({ path: xlogPaths[0] }).catch((e) => {
          showAppToastRef.current(tRef.current.toastActionFailed(formatBackendError(e, tRef.current)), 3500);
        });
        if (xlogPaths.length > 1) {
          const firstName = xlogPaths[0].split(/[\\/]/).pop() || xlogPaths[0];
          showAppToastRef.current(
            tRef.current.toastMultiXlogDropped(firstName, xlogPaths.length),
            3500
          );
        }
        openedXlog = true;
      }
      // 探测未知拖入项（支持直接拖入含 .xlog 的目录或无后缀/自定义后缀 xlog 文件）
      let hasUnsupported = false;
      for (const p of unknownPaths) {
        if (!mountedRef.current) return;
        try {
          const probe = await scanXlogTarget(p, true);
          if (!mountedRef.current) return;
          if ((probe.isDir && probe.fileCount > 0) || (!probe.isDir && probe.isLikelyXlog)) {
            if (!openedXlog) {
              openXlogWindow({ path: p }).catch((e) => {
                showAppToastRef.current(tRef.current.toastActionFailed(formatBackendError(e, tRef.current)), 3500);
              });
              openedXlog = true;
            }
          } else {
            hasUnsupported = true;
          }
        } catch {
          hasUnsupported = true;
        }
      }
      if (!mountedRef.current) return;
      if (hasUnsupported) {
        showAppToastRef.current(tRef.current.toastUnsupportedDropFile, 3500);
      }
      for (const p of logcatPaths) {
        if (!mountedRef.current) return;
        try {
          const [devInfo, serial, filterHint] = await importLogcatFile(p);
          if (!mountedRef.current) return;
          registerOfflineDeviceRef.current(devInfo);
          createNewTabRef.current(serial, filterHint || "", undefined);
        } catch (e) {
          if (mountedRef.current) {
            showAppToastRef.current(tRef.current.toastActionFailed(formatBackendError(e, tRef.current)), 3500);
          }
        }
      }
    },
    [
      activePaneSerialRef,
      createNewTabRef,
      mountedRef,
      registerOfflineDeviceRef,
      showAppToastRef,
      tRef,
    ]
  );

  return useTauriFileDrop(handleMainWindowFileDrop);
}
