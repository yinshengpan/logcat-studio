/**
 * @file 设备列表监听、ADB 路径同步与离线虚拟设备清理 Hook。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  detectScrcpy,
  getIosBackendStatus,
  type IosBackendStatus,
  listConnectedDevices,
  onDevicesChanged,
  onScrcpyError,
  onScrcpySessionsChanged,
  removeOfflineDevice,
  setAdbPath,
  setIosDdiDir,
  setIosEnabled,
  type AdbSource,
  type ScrcpyStatus,
} from "../api/tauri";
import type { I18nMessages } from "../i18n";
import { clearPaneRuntimeStats } from "../stores/paneRuntimeStore";
import type { DeviceInfo, PaneState } from "../types";
import { emitAppEvent } from "../utils/appEvents";
import { adjustQueryForDeviceSwitch } from "../utils/querySyntax";

export interface UseDeviceEventsParams {
  adbPath: string;
  iosEnabled: boolean;
  iosDdiDir: string;
  panes: Record<string, PaneState>;
  setPanes: React.Dispatch<React.SetStateAction<Record<string, PaneState>>>;
  activePaneIdRef: React.RefObject<string | undefined>;
  updatePane: (paneId: string, patch: Partial<PaneState>) => void;
  onCloseWifiModal: () => void;
  showAppToast: (msg: string, ms?: number) => void;
  tRef: React.RefObject<I18nMessages>;
}

export function useDeviceEvents({
  adbPath,
  iosEnabled,
  iosDdiDir,
  panes,
  setPanes,
  activePaneIdRef,
  updatePane,
  onCloseWifiModal,
  showAppToast,
  tRef,
}: UseDeviceEventsParams) {
  const [devicesLoaded, setDevicesLoaded] = useState(false);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [adbPathResolved, setAdbPathResolved] = useState<string | null>(null);
  const [adbSourceResolved, setAdbSourceResolved] = useState<AdbSource | null>(null);
  const [scrcpyStatus, setScrcpyStatus] = useState<ScrcpyStatus | null>(null);
  const [iosBackendStatus, setIosBackendStatus] = useState<IosBackendStatus | null>(null);
  const [activeScrcpySerials, setActiveScrcpySerials] = useState<string[]>([]);
  const scrcpyInflightRef = useRef(false);
  const lastScrcpyProbeAtRef = useRef(0);
  const iosProbeInflightRef = useRef(false);
  const lastIosProbeAtRef = useRef(0);

  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const panesRef = useRef(panes);
  panesRef.current = panes;
  const mountedRef = useRef(true);
  const pushSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 同步用户手动配置的本地 iOS DDI 搜索目录（仅本机生效）
  useEffect(() => {
    void setIosDdiDir(iosDdiDir || null).catch(() => {});
  }, [iosDdiDir]);

  // 同步自定义 ADB 路径并获取实际生效路径与来源；若后端因路径变更重启了实时流或冷启动晚于初始设备拉取，同步通知窗格复位并重拉设备列表
  useEffect(() => {
    let cancelled = false;
    setAdbPath(adbPath || null)
      .then((res) => {
        if (cancelled) return;
        setAdbPathResolved(res.path);
        setAdbSourceResolved(res.source);
        if (res.streamsRestarted) {
          emitAppEvent("logcat-adb-restarted");
        }
        if (res.path || devicesRef.current.length === 0) {
          const seq = pushSeqRef.current;
          listConnectedDevices()
            .then((list) => {
              if (cancelled || pushSeqRef.current !== seq) return;
              setDevices(list);
              setDevicesLoaded(true);
            })
            .catch(() => {});
        }
      })
      .catch((e) => {
        if (cancelled) return;
        setAdbPathResolved(null);
        setAdbSourceResolved(null);
        showAppToast(tRef.current.toastActionFailed(String(e)), 4000);
      });
    return () => {
      cancelled = true;
    };
  }, [adbPath, showAppToast, tRef]);

  /** 重新探测本机 scrcpy（带单飞保护与 1.5s 节流，避免窗口频繁切回时重复拉起探测子进程） */
  const refreshScrcpy = useCallback(async (force = false) => {
    if (scrcpyInflightRef.current) return;
    const now = Date.now();
    if (!force && now - lastScrcpyProbeAtRef.current < 1500) return;
    scrcpyInflightRef.current = true;
    lastScrcpyProbeAtRef.current = now;
    try {
      const res = await detectScrcpy();
      if (mountedRef.current) {
        setScrcpyStatus(res);
        setActiveScrcpySerials(res.activeSerials ?? []);
      }
    } catch {
      if (mountedRef.current) {
        setScrcpyStatus({ path: null, version: null, activeSerials: [] });
      }
    } finally {
      scrcpyInflightRef.current = false;
    }
  }, []);

  /** 重新探测本机 iOS usbmuxd / AMDS 服务状态（带单飞保护与 1.5s 节流） */
  const refreshIosBackendStatus = useCallback(async (force = false) => {
    if (iosProbeInflightRef.current) return;
    const now = Date.now();
    if (!force && now - lastIosProbeAtRef.current < 1500) return;
    iosProbeInflightRef.current = true;
    lastIosProbeAtRef.current = now;
    try {
      const res = await getIosBackendStatus();
      if (mountedRef.current) setIosBackendStatus(res);
    } catch {
      if (mountedRef.current) {
        setIosBackendStatus({ available: false, detail: null });
      }
    } finally {
      iosProbeInflightRef.current = false;
    }
  }, []);

  // 同步 iOS 设备支持开关（停用时清空状态并刷新设备列表以移除 iOS 设备；启用时立即探测并刷新列表）
  useEffect(() => {
    let cancelled = false;
    setIosEnabled(iosEnabled)
      .then(() => {
        if (cancelled) return;
        const seq = pushSeqRef.current;
        if (!iosEnabled) {
          setIosBackendStatus(null);
        } else {
          void refreshIosBackendStatus(true);
        }
        listConnectedDevices()
          .then((list) => {
            if (cancelled || pushSeqRef.current !== seq) return;
            setDevices(list);
            setDevicesLoaded(true);
          })
          .catch(() => {});
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [iosEnabled, refreshIosBackendStatus]);

  // 启动时自动探测一次 scrcpy，并订阅活跃投屏会话列表与晚退异常事件
  useEffect(() => {
    void refreshScrcpy(true);
    let cancelled = false;
    const unlistenSessions = onScrcpySessionsChanged((serials) => {
      if (!cancelled) setActiveScrcpySerials(serials);
    });
    const unlistenError = onScrcpyError((ev) => {
      if (!cancelled) {
        showAppToast(tRef.current.scrcpyLaunchFailed(ev.message), 5000);
      }
    });
    return () => {
      cancelled = true;
      unlistenSessions.then((fn) => fn()).catch(() => {});
      unlistenError.then((fn) => fn()).catch(() => {});
    };
  }, [refreshScrcpy, showAppToast, tRef]);

  // 尚未检测到 iOS 连接服务时，窗口聚焦或可见时自动复检（就绪后或已停用时立即解绑）
  useEffect(() => {
    if (!iosEnabled || iosBackendStatus?.available) return;
    const onFocus = () => {
      void refreshIosBackendStatus(false);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void refreshIosBackendStatus(false);
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [iosEnabled, iosBackendStatus?.available, refreshIosBackendStatus]);

  // 尚未探测到 scrcpy 时，窗口重新聚焦或变为可见时自动复检，用户安装后切回即可自动显示图标；
  // 一旦命中有效路径立即解绑监听，避免日常切换窗口反复创建子进程。
  useEffect(() => {
    if (scrcpyStatus?.path) return;
    const onFocus = () => {
      void refreshScrcpy(false);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void refreshScrcpy(false);
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [scrcpyStatus?.path, refreshScrcpy]);

  // 启动时先确保 devices-changed 监听注册完成再拉取一次已连接设备；
  // 防止空推送覆盖非空拉取结果，并在首次拉取为空时做一次 1.5s 兜底重试。
  useEffect(() => {
    let cancelled = false;
    let receivedNonEmptyPush = false;
    let unlistenFn: (() => void) | null = null;
    let retryTimer: number | null = null;

    const setup = async () => {
      try {
        const fn = await onDevicesChanged((list) => {
          if (cancelled) return;
          if (list.length > 0) {
            receivedNonEmptyPush = true;
            if (retryTimer !== null) {
              window.clearTimeout(retryTimer);
              retryTimer = null;
            }
          }
          pushSeqRef.current += 1;
          setDevices(list);
          setDevicesLoaded(true);
        });
        if (cancelled) {
          fn();
          return;
        }
        unlistenFn = fn;
      } catch {
        // 忽略监听注册异常，仍执行主动拉取
      }

      const fetchOnce = async (isRetry: boolean) => {
        try {
          const list = await listConnectedDevices();
          if (cancelled) return;
          if (list.length === 0 && receivedNonEmptyPush) return;
          if (list.length > 0 || !receivedNonEmptyPush) {
            setDevices(list);
            setDevicesLoaded(true);
          }
          if (!isRetry && list.length === 0 && !receivedNonEmptyPush) {
            retryTimer = window.setTimeout(() => {
              retryTimer = null;
              if (!cancelled && !receivedNonEmptyPush) {
                void fetchOnce(true);
              }
            }, 1500);
          }
        } catch {
          if (!cancelled) setDevicesLoaded(true);
        }
      };

      await fetchOnce(false);
    };

    void setup();
    return () => {
      cancelled = true;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (unlistenFn) unlistenFn();
    };
  }, []);

  // 仅在首次设备列表加载完成后，同步复位引用失效 offline://N 的窗格
  useEffect(() => {
    if (!devicesLoaded) return;
    const validSet = new Set(devices.map((d) => d.serial));
    const fallback = devices.find((d) => d.state === "device")?.serial || devices[0]?.serial || "";
    const resetToEmptyIds = Object.values(panesRef.current)
      .filter((p) => p.deviceSerial.startsWith("offline://") && !validSet.has(p.deviceSerial))
      .map((p) => p.id);
    if (resetToEmptyIds.length === 0) return;

    setPanes((prev) => {
      let changed = false;
      const next: Record<string, PaneState> = {};
      for (const [id, p] of Object.entries(prev)) {
        if (p.deviceSerial.startsWith("offline://") && !validSet.has(p.deviceSerial)) {
          changed = true;
          next[id] = {
            ...p,
            deviceSerial: fallback,
            minEntryId: 0,
            isPaused: false,
            pausedMaxId: null,
          };
        } else {
          next[id] = p;
        }
      }
      return changed ? next : prev;
    });
    if (resetToEmptyIds.length > 0) {
      clearPaneRuntimeStats(resetToEmptyIds);
    }
  }, [devices, devicesLoaded, setPanes]);

  const handleRefreshDevices = useCallback(async () => {
    void refreshIosBackendStatus(false);
    const reqSeq = ++refreshSeqRef.current;
    const seenPush = pushSeqRef.current;
    try {
      const list = await listConnectedDevices();
      if (!mountedRef.current || reqSeq !== refreshSeqRef.current || pushSeqRef.current !== seenPush) {
        return devicesRef.current;
      }
      setDevices(list);
      setDevicesLoaded(true);
      return list;
    } catch (e) {
      if (mountedRef.current) {
        showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
      }
      return devicesRef.current;
    }
  }, [refreshIosBackendStatus, showAppToast, tRef]);

  const handleSelectWifiDevice = useCallback(
    async (serial: string) => {
      const reqSeq = ++refreshSeqRef.current;
      const seenPush = pushSeqRef.current;
      try {
        const list = await listConnectedDevices();
        if (mountedRef.current && reqSeq === refreshSeqRef.current && pushSeqRef.current === seenPush) {
          setDevices(list);
          setDevicesLoaded(true);
        }
      } catch {
        // 忽略刷新异常，仍尝试切换目标序列号
      }
      if (!mountedRef.current) return;
      const pid = activePaneIdRef.current;
      if (pid) {
        const prevPane = panesRef.current[pid];
        const nextQuery = prevPane
          ? adjustQueryForDeviceSwitch(prevPane.deviceSerial, serial, prevPane.query)
          : undefined;
        updatePane(pid, {
          deviceSerial: serial,
          minEntryId: 0,
          isPaused: false,
          pausedMaxId: null,
          ...(nextQuery !== undefined ? { query: nextQuery } : {}),
        });
      }
      onCloseWifiModal();
    },
    [activePaneIdRef, updatePane, onCloseWifiModal]
  );

  const handleRemoveOfflineDevice = useCallback(
    async (serialToRemove: string) => {
      try {
        await removeOfflineDevice(serialToRemove);
        const remaining = devicesRef.current.filter((d) => d.serial !== serialToRemove);
        const fallback =
          remaining.find((d) => d.state === "device")?.serial || remaining[0]?.serial || "";
        const affectedIds = Object.values(panesRef.current)
          .filter((p) => p.deviceSerial === serialToRemove)
          .map((p) => p.id);
        setPanes((prev) => {
          let changed = false;
          const next: Record<string, PaneState> = {};
          for (const [id, p] of Object.entries(prev)) {
            if (p.deviceSerial === serialToRemove) {
              changed = true;
              const nextQuery = adjustQueryForDeviceSwitch(p.deviceSerial, fallback, p.query);
              next[id] = {
                ...p,
                deviceSerial: fallback,
                minEntryId: 0,
                isPaused: false,
                pausedMaxId: null,
                ...(nextQuery !== undefined ? { query: nextQuery } : {}),
              };
            } else {
              next[id] = p;
            }
          }
          return changed ? next : prev;
        });
        if (affectedIds.length > 0) {
          clearPaneRuntimeStats(affectedIds);
        }
      } catch (e) {
        showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
      }
    },
    [setPanes, showAppToast, tRef]
  );

  /** 同步注册导入的离线日志设备，消除 `importLogcatFile` 返回早于 `devices-changed` 推送导致被误清空的竞态 */
  const registerOfflineDevice = useCallback((dev: DeviceInfo) => {
    setDevices((prev) => (prev.some((d) => d.serial === dev.serial) ? prev : [...prev, dev]));
    setDevicesLoaded(true);
  }, []);

  return {
    devices,
    devicesLoaded,
    adbPathResolved,
    adbSourceResolved,
    scrcpyStatus,
    iosBackendStatus,
    activeScrcpySerials,
    refreshScrcpy,
    devicesRef,
    registerOfflineDevice,
    handleRefreshDevices,
    handleSelectWifiDevice,
    handleRemoveOfflineDevice,
  };
}
