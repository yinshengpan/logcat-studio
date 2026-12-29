/**
 * @file 设备列表监听、ADB 路径同步与离线虚拟设备清理 Hook。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  detectScrcpy,
  getHostCapabilities,
  getIosBackendStatus,
  type IosBackendStatus,
  listConnectedDevices,
  listDeviceScreenMirrors,
  onDevicesChanged,
  onIosMirrorSessionsChanged,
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
import { getDevicePlatformDescriptor, isLiveIosSerial } from "../utils/devicePlatform";
import { formatBackendError } from "../utils/errorMessages";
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
  // 三态设计：null 表示冷启动尚未完成平台权限探测，避免无管理员权限 Windows 首帧误发 setIosDdiDir 或闪现 iOS UI
  const [iosSupported, setIosSupported] = useState<boolean | null>(null);
  const [activeScrcpySerials, setActiveScrcpySerials] = useState<string[]>([]);
  const [activeMirrorSerials, setActiveMirrorSerials] = useState<string[]>([]);
  const scrcpyInflightRef = useRef(false);
  const lastScrcpyProbeAtRef = useRef(0);
  const iosProbeInflightRef = useRef(false);
  const lastIosProbeAtRef = useRef(0);

  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const panesRef = useRef(panes);
  panesRef.current = panes;
  const iosEnabledRef = useRef(iosEnabled);
  iosEnabledRef.current = iosEnabled;
  const iosSupportedRef = useRef<boolean | null>(iosSupported);
  iosSupportedRef.current = iosSupported;
  const filterDevicesForIosPolicy = useCallback((list: DeviceInfo[]) => {
    return !iosEnabledRef.current || iosSupportedRef.current === false
      ? list.filter((d) => !isLiveIosSerial(d.serial))
      : list;
  }, []);
  const mountedRef = useRef(true);
  const receivedNonEmptyPushRef = useRef(false);
  const pushSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const applyPulledDevices = useCallback(
    (list: DeviceInfo[], allowEmptyOverwrite: boolean) => {
      const filtered = filterDevicesForIosPolicy(list);
      if (
        !allowEmptyOverwrite &&
        filtered.length === 0 &&
        (receivedNonEmptyPushRef.current || devicesRef.current.some((d) => !d.isOfflineFile))
      ) {
        return filtered;
      }
      setDevices(filtered);
      setDevicesLoaded(true);
      return filtered;
    },
    [filterDevicesForIosPolicy]
  );
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 冷启动拉取一次后端宿主机能力快照，在 usbmuxd 探测完成前即可先行确定 iOS 平台受限状态
  useEffect(() => {
    let cancelled = false;
    void getHostCapabilities()
      .then((caps) => {
        if (cancelled || !mountedRef.current) return;
        iosSupportedRef.current = caps.iosPlatformAllowed;
        setIosSupported(caps.iosPlatformAllowed);
      })
      .catch(() => {
        // 降级交由 getIosBackendStatus 探测兜底
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 同步用户手动配置的本地 iOS DDI 搜索目录（仅在 iOS 已启用且确认宿主机支持后执行）
  useEffect(() => {
    if (!iosEnabled || iosSupported !== true) return;
    void setIosDdiDir(iosDdiDir || null).catch((e) => {
      if (mountedRef.current) {
        showAppToast(formatBackendError(e, tRef.current), 4000);
      }
    });
  }, [iosDdiDir, iosEnabled, iosSupported, showAppToast, tRef]);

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
              applyPulledDevices(list, false);
            })
            .catch(() => {});
        }
      })
      .catch((e) => {
        if (cancelled) return;
        setAdbPathResolved(null);
        setAdbSourceResolved(null);
        showAppToast(tRef.current.toastActionFailed(formatBackendError(e, tRef.current)), 4000);
      });
    return () => {
      cancelled = true;
    };
  }, [adbPath, applyPulledDevices, showAppToast, tRef]);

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
      if (mountedRef.current) {
        const supported = res.supported !== false;
        iosSupportedRef.current = supported;
        setIosSupported(supported);
        setIosBackendStatus(res);
      }
    } catch {
      if (mountedRef.current) {
        setIosSupported((prev) => {
          const next = prev ?? true;
          iosSupportedRef.current = next;
          return next;
        });
        setIosBackendStatus({ available: false, detail: null });
      }
    } finally {
      iosProbeInflightRef.current = false;
    }
  }, []);

  // 同步 iOS 设备支持开关（停用时仍拉取一次零开销平台受限状态；启用时先完成平台探测再刷新设备列表，消除冷启动竞态）
  useEffect(() => {
    let cancelled = false;
    if (iosEnabled) {
      setIosBackendStatus(null);
    }
    void setIosEnabled(iosEnabled)
      .then(async () => {
        if (cancelled) return;
        if (!iosEnabled) {
          receivedNonEmptyPushRef.current = false;
          try {
            const res = await getIosBackendStatus();
            if (cancelled || !mountedRef.current) return;
            const supported = res.supported !== false;
            iosSupportedRef.current = supported;
            setIosSupported(supported);
            setIosBackendStatus(res);
          } catch {
            if (!cancelled && mountedRef.current) {
              setIosSupported((prev) => {
                const next = prev ?? true;
                iosSupportedRef.current = next;
                return next;
              });
            }
          }
        } else {
          await refreshIosBackendStatus(true);
        }
        if (cancelled) return;
        const seq = pushSeqRef.current;
        try {
          const list = await listConnectedDevices();
          if (cancelled || pushSeqRef.current !== seq) return;
          applyPulledDevices(list, !iosEnabled);
        } catch {
          // 忽略列表刷新瞬态异常，由 watcher 后续推送补齐
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [iosEnabled, refreshIosBackendStatus, applyPulledDevices]);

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
    void listDeviceScreenMirrors()
      .then((list) => {
        if (!cancelled) setActiveMirrorSerials(list);
      })
      .catch(() => {});
    const unlistenMirrors = onIosMirrorSessionsChanged((serials) => {
      if (!cancelled) setActiveMirrorSerials(serials);
    });
    return () => {
      cancelled = true;
      unlistenSessions.then((fn) => fn()).catch(() => {});
      unlistenError.then((fn) => fn()).catch(() => {});
      unlistenMirrors.then((fn) => fn()).catch(() => {});
    };
  }, [refreshScrcpy, showAppToast, tRef]);

  // 尚未检测到 iOS 连接服务时，窗口聚焦或可见时自动复检（就绪、已停用、探测中或平台受限时立即解绑）
  useEffect(() => {
    if (!iosEnabled || iosSupported !== true || iosBackendStatus?.available) return;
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
  }, [iosEnabled, iosSupported, iosBackendStatus?.available, refreshIosBackendStatus]);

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
          const filtered = filterDevicesForIosPolicy(list);
          if (filtered.length > 0) {
            receivedNonEmptyPush = true;
            receivedNonEmptyPushRef.current = true;
            if (retryTimer !== null) {
              window.clearTimeout(retryTimer);
              retryTimer = null;
            }
          } else if (receivedNonEmptyPushRef.current) {
            receivedNonEmptyPushRef.current = false;
          }
          pushSeqRef.current += 1;
          setDevices(filtered);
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
        const seq = pushSeqRef.current;
        try {
          const list = await listConnectedDevices();
          if (cancelled || pushSeqRef.current !== seq) return;
          const filtered = applyPulledDevices(list, false);
          if (!isRetry && filtered.length === 0 && !receivedNonEmptyPush && !receivedNonEmptyPushRef.current) {
            retryTimer = window.setTimeout(() => {
              retryTimer = null;
              if (!cancelled && !receivedNonEmptyPush) {
                void fetchOnce(true);
              }
            }, 1500);
          }
        } catch {
          if (!cancelled && pushSeqRef.current === seq) setDevicesLoaded(true);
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
  }, [filterDevicesForIosPolicy, applyPulledDevices]);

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

  // 停用 iOS 支持或确认平台受限时，统一复位所有引用实时 ios:// 的窗格，防止僵尸状态残留（探测中 null 不误清）
  useEffect(() => {
    if (iosEnabled && iosSupported !== false) return;
    const affectedIds = Object.values(panesRef.current)
      .filter((p) => isLiveIosSerial(p.deviceSerial))
      .map((p) => p.id);
    if (affectedIds.length === 0) return;

    const nonIosDevices = devices.filter((d) => !isLiveIosSerial(d.serial));
    const fallbackDev =
      nonIosDevices.find((d) => !d.isOfflineFile && d.state === "device") ||
      nonIosDevices[0];
    const fallback = fallbackDev?.serial || "";

    setPanes((prev) => {
      let changed = false;
      const next: Record<string, PaneState> = {};
      for (const [id, p] of Object.entries(prev)) {
        if (isLiveIosSerial(p.deviceSerial)) {
          changed = true;
          const nextQuery = adjustQueryForDeviceSwitch(
            getDevicePlatformDescriptor(undefined, p.deviceSerial),
            getDevicePlatformDescriptor(fallbackDev, fallback),
            p.query
          );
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
    clearPaneRuntimeStats(affectedIds);
  }, [iosEnabled, iosSupported, devices, setPanes]);

  const handleRefreshDevices = useCallback(async () => {
    if (iosEnabled && iosSupported === true) {
      void refreshIosBackendStatus(false);
    }
    const reqSeq = ++refreshSeqRef.current;
    const seenPush = pushSeqRef.current;
    try {
      const list = await listConnectedDevices();
      if (!mountedRef.current || reqSeq !== refreshSeqRef.current || pushSeqRef.current !== seenPush) {
        return devicesRef.current;
      }
      const filtered = filterDevicesForIosPolicy(list);
      setDevices(filtered);
      setDevicesLoaded(true);
      return filtered;
    } catch (e) {
      if (mountedRef.current) {
        showAppToast(tRef.current.toastActionFailed(formatBackendError(e, tRef.current)), 3500);
      }
      return devicesRef.current;
    }
  }, [iosEnabled, iosSupported, refreshIosBackendStatus, filterDevicesForIosPolicy, showAppToast, tRef]);

  const handleSelectWifiDevice = useCallback(
    async (serial: string) => {
      const reqSeq = ++refreshSeqRef.current;
      const seenPush = pushSeqRef.current;
      try {
        const list = await listConnectedDevices();
        if (mountedRef.current && reqSeq === refreshSeqRef.current && pushSeqRef.current === seenPush) {
          setDevices(filterDevicesForIosPolicy(list));
          setDevicesLoaded(true);
        }
      } catch {
        // 忽略刷新异常，仍尝试切换目标序列号
      }
      if (!mountedRef.current) return;
      const pid = activePaneIdRef.current;
      if (pid) {
        const prevPane = panesRef.current[pid];
        const prevDev = prevPane
          ? devicesRef.current.find((d) => d.serial === prevPane.deviceSerial)
          : undefined;
        const nextDev = devicesRef.current.find((d) => d.serial === serial);
        const nextQuery = prevPane
          ? adjustQueryForDeviceSwitch(
              getDevicePlatformDescriptor(prevDev, prevPane.deviceSerial),
              getDevicePlatformDescriptor(nextDev, serial),
              prevPane.query
            )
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
    [activePaneIdRef, updatePane, onCloseWifiModal, filterDevicesForIosPolicy]
  );

  const handleRemoveOfflineDevice = useCallback(
    async (serialToRemove: string) => {
      try {
        await removeOfflineDevice(serialToRemove);
        const removedDev = devicesRef.current.find((d) => d.serial === serialToRemove);
        const remaining = devicesRef.current.filter((d) => d.serial !== serialToRemove);
        const fallbackDev =
          remaining.find((d) => d.state === "device") || remaining[0];
        const fallback = fallbackDev?.serial || "";
        const affectedIds = Object.values(panesRef.current)
          .filter((p) => p.deviceSerial === serialToRemove)
          .map((p) => p.id);
        setPanes((prev) => {
          let changed = false;
          const next: Record<string, PaneState> = {};
          for (const [id, p] of Object.entries(prev)) {
            if (p.deviceSerial === serialToRemove) {
              changed = true;
              const nextQuery = adjustQueryForDeviceSwitch(
                getDevicePlatformDescriptor(removedDev, p.deviceSerial),
                getDevicePlatformDescriptor(fallbackDev, fallback),
                p.query
              );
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
    iosSupported,
    activeScrcpySerials,
    activeMirrorSerials,
    refreshScrcpy,
    devicesRef,
    registerOfflineDevice,
    handleRefreshDevices,
    handleSelectWifiDevice,
    handleRemoveOfflineDevice,
  };
}
