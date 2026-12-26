/**
 * @file 独立工具窗口通用设备列表与在线回退 Hook
 * 封装 `listConnectedDevices` 冷启动拉取、`onDevicesChanged` 实时订阅与自动选中首个在线设备逻辑，
 * 供「ADB 工具箱」与「应用存储检查器」等独立窗口复用。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { listConnectedDevices, onDevicesChanged } from "../api/tauri";
import type { DeviceInfo } from "../types";

export interface UseToolWindowDevicesResult {
  devices: DeviceInfo[];
  devicesRef: React.RefObject<DeviceInfo[]>;
  onlineDevices: DeviceInfo[];
  selectedSerial: string;
  setSelectedSerial: React.Dispatch<React.SetStateAction<string>>;
}

/**
 * 订阅在线 ADB 设备列表，并在当前选中设备掉线或未选中时自动回退至首个在线设备。
 */
export function useToolWindowDevices(): UseToolWindowDevicesResult {
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [selectedSerial, setSelectedSerial] = useState("");
  const devicesRef = useRef<DeviceInfo[]>([]);
  devicesRef.current = devices;

  const onlineDevices = useMemo(
    () => devices.filter((d) => !d.isOfflineFile && d.state === "device"),
    [devices]
  );

  useEffect(() => {
    let disposed = false;
    let receivedPush = false;

    const unlistenP = onDevicesChanged((list) => {
      if (disposed) return;
      receivedPush = true;
      setDevices(list);
      setSelectedSerial((prev) => {
        if (list.some((d) => d.serial === prev && !d.isOfflineFile && d.state === "device")) {
          return prev;
        }
        return list.find((d) => !d.isOfflineFile && d.state === "device")?.serial ?? "";
      });
    });

    listConnectedDevices()
      .then((list) => {
        if (disposed || receivedPush) return;
        setDevices(list);
        const first = list.find((d) => !d.isOfflineFile && d.state === "device");
        if (first) setSelectedSerial((prev) => prev || first.serial);
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlistenP.then((fn) => fn()).catch(() => {});
    };
  }, []);

  // 设备列表异步到达晚于冷启动载荷时兜底修正选中的在线序列号
  useEffect(() => {
    if (onlineDevices.length === 0) return;
    if (!onlineDevices.some((d) => d.serial === selectedSerial)) {
      setSelectedSerial(onlineDevices[0].serial);
    }
  }, [onlineDevices, selectedSerial]);

  return {
    devices,
    devicesRef,
    onlineDevices,
    selectedSerial,
    setSelectedSerial,
  };
}
