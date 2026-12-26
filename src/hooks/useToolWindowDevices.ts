/**
 * @file 独立工具窗口通用设备列表与在线回退 Hook
 * 封装 `listConnectedDevices` 冷启动拉取、`onDevicesChanged` 实时订阅与自动选中首个在线设备逻辑，
 * 并在冷/热启动指定目标设备时避免尚未到来的设备推送过早覆盖目标序列号，
 * 供「ADB 工具箱」与「应用存储检查器」等独立窗口复用。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listConnectedDevices, onDevicesChanged } from "../api/tauri";
import type { DeviceInfo } from "../types";

export interface UseToolWindowDevicesResult {
  devices: DeviceInfo[];
  devicesRef: React.RefObject<DeviceInfo[]>;
  devicesLoaded: boolean;
  onlineDevices: DeviceInfo[];
  selectedSerial: string;
  setSelectedSerial: React.Dispatch<React.SetStateAction<string>>;
  /** 由冷/热启动载荷设置目标设备，同时主动拉取一次最新设备列表以避免刚重连设备被旧列表误覆盖 */
  selectLaunchedSerial: (serial: string) => void;
}

/**
 * 订阅在线 ADB 设备列表，并在当前选中设备掉线或未选中时自动回退至首个在线设备。
 */
export function useToolWindowDevices(): UseToolWindowDevicesResult {
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [devicesLoaded, setDevicesLoaded] = useState(false);
  const [selectedSerial, setSelectedSerial] = useState("");
  const devicesRef = useRef<DeviceInfo[]>([]);
  devicesRef.current = devices;
  const pendingLaunchSerialRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  const onlineDevices = useMemo(
    () => devices.filter((d) => !d.isOfflineFile && d.state === "device"),
    [devices]
  );

  const resolveNextSerial = useCallback((list: DeviceInfo[], prev: string): string => {
    const isOnline = (s: string) =>
      Boolean(s) && list.some((d) => d.serial === s && !d.isOfflineFile && d.state === "device");
    const pending = pendingLaunchSerialRef.current;
    if (pending) {
      if (isOnline(pending)) {
        pendingLaunchSerialRef.current = null;
        return pending;
      }
      // 刚投递的启动目标尚待刷新确认时暂不覆盖，交由紧随的 listConnectedDevices 结果裁决
      if (prev === pending) return prev;
    }
    if (isOnline(prev)) return prev;
    return list.find((d) => !d.isOfflineFile && d.state === "device")?.serial ?? "";
  }, []);

  const selectLaunchedSerial = useCallback(
    (targetSerial: string) => {
      const clean = targetSerial.trim();
      if (!clean || clean.startsWith("offline://")) return;
      pendingLaunchSerialRef.current = clean;
      setSelectedSerial(clean);
      // 立即拉取一次最新设备列表以确认目标是否在线，避免仅靠旧推送误覆盖或永久停留在离线序列号
      listConnectedDevices()
        .then((list) => {
          if (!mountedRef.current) return;
          setDevices(list);
          setDevicesLoaded(true);
          if (pendingLaunchSerialRef.current === clean) {
            pendingLaunchSerialRef.current = null;
          }
          setSelectedSerial((prev) => resolveNextSerial(list, prev));
        })
        .catch(() => {
          if (pendingLaunchSerialRef.current === clean) {
            pendingLaunchSerialRef.current = null;
          }
        });
    },
    [resolveNextSerial]
  );

  useEffect(() => {
    mountedRef.current = true;
    let disposed = false;
    let receivedPush = false;

    const unlistenP = onDevicesChanged((list) => {
      if (disposed) return;
      receivedPush = true;
      setDevices(list);
      setDevicesLoaded(true);
      setSelectedSerial((prev) => resolveNextSerial(list, prev));
    });

    listConnectedDevices()
      .then((list) => {
        if (disposed || receivedPush) return;
        setDevices(list);
        setDevicesLoaded(true);
        setSelectedSerial((prev) => resolveNextSerial(list, prev));
      })
      .catch(() => {
        if (!disposed) setDevicesLoaded(true);
      });

    return () => {
      mountedRef.current = false;
      disposed = true;
      unlistenP.then((fn) => fn()).catch(() => {});
    };
  }, [resolveNextSerial]);

  // 设备列表完成加载且无在途启动目标时兜底修正选中的在线序列号
  useEffect(() => {
    if (!devicesLoaded || pendingLaunchSerialRef.current) return;
    if (onlineDevices.length === 0) {
      if (selectedSerial !== "") setSelectedSerial("");
      return;
    }
    if (!onlineDevices.some((d) => d.serial === selectedSerial)) {
      setSelectedSerial(onlineDevices[0].serial);
    }
  }, [devicesLoaded, onlineDevices, selectedSerial]);

  return {
    devices,
    devicesRef,
    devicesLoaded,
    onlineDevices,
    selectedSerial,
    setSelectedSerial,
    selectLaunchedSerial,
  };
}
