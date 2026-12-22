/**
 * @file 设备列表监听、ADB 路径同步与离线虚拟设备清理 Hook。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  listConnectedDevices,
  onDevicesChanged,
  removeOfflineDevice,
  setAdbPath,
  type AdbSource,
} from "../api/tauri";
import type { I18nMessages } from "../i18n";
import type { DeviceInfo, PaneState, QueryEvalResult } from "../types";

export interface UseDeviceEventsParams {
  adbPath: string;
  panes: Record<string, PaneState>;
  setPanes: React.Dispatch<React.SetStateAction<Record<string, PaneState>>>;
  setPaneStats: React.Dispatch<
    React.SetStateAction<Record<string, { evalRes: QueryEvalResult; streamKey: string }>>
  >;
  activePaneIdRef: React.RefObject<string | undefined>;
  updatePane: (paneId: string, patch: Partial<PaneState>) => void;
  onCloseWifiModal: () => void;
  showAppToast: (msg: string, ms?: number) => void;
  tRef: React.RefObject<I18nMessages>;
}

export function useDeviceEvents({
  adbPath,
  panes,
  setPanes,
  setPaneStats,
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

  // 同步自定义 ADB 路径并获取实际生效路径与来源
  useEffect(() => {
    let cancelled = false;
    setAdbPath(adbPath || null)
      .then((res) => {
        if (cancelled) return;
        setAdbPathResolved(res.path);
        setAdbSourceResolved(res.source);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [adbPath]);

  // 启动时主动拉取一次已连接设备，并监听后端推送的 devices-changed 事件；
  // 若推送先于初始拉取返回，丢弃过期的初始拉取结果，避免覆盖最新设备列表。
  useEffect(() => {
    let cancelled = false;
    let receivedPush = false;
    listConnectedDevices()
      .then((list) => {
        if (cancelled || receivedPush) return;
        setDevices(list);
        setDevicesLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setDevicesLoaded(true);
      });
    const unlisten = onDevicesChanged((list) => {
      if (cancelled) return;
      receivedPush = true;
      pushSeqRef.current += 1;
      setDevices(list);
      setDevicesLoaded(true);
    });
    return () => {
      cancelled = true;
      unlisten.then((fn) => fn()).catch(() => {});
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
    if (!fallback) {
      setPaneStats((prev) => {
        const copy = { ...prev };
        for (const id of resetToEmptyIds) delete copy[id];
        return copy;
      });
    }
  }, [devices, devicesLoaded, setPanes, setPaneStats]);

  const handleRefreshDevices = useCallback(async () => {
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
  }, [showAppToast, tRef]);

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
        updatePane(pid, {
          deviceSerial: serial,
          minEntryId: 0,
          isPaused: false,
          pausedMaxId: null,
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
        if (!fallback && affectedIds.length > 0) {
          setPaneStats((prev) => {
            const copy = { ...prev };
            for (const id of affectedIds) delete copy[id];
            return copy;
          });
        }
      } catch (e) {
        showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
      }
    },
    [setPanes, setPaneStats, showAppToast, tRef]
  );

  return {
    devices,
    devicesLoaded,
    adbPathResolved,
    adbSourceResolved,
    devicesRef,
    handleRefreshDevices,
    handleSelectWifiDevice,
    handleRemoveOfflineDevice,
  };
}
