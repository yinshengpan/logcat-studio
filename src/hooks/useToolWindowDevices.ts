/**
 * @file 独立工具窗口通用设备列表与在线回退 Hook
 * 封装 `listConnectedDevices` 冷启动拉取、`onDevicesChanged` 实时订阅与自动选中首个在线设备逻辑，
 * 并在冷/热启动指定目标设备时避免尚未到来的设备推送过早覆盖目标序列号，
 * 供「ADB 工具箱」与「应用存储检查器」等独立窗口复用。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listConnectedDevices, onDevicesChanged } from "../api/tauri";
import type { DeviceInfo } from "../types";
import { getActiveAndroidSerial, isAndroidToolEligible } from "../utils/devicePlatform";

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

export interface UseToolWindowDevicesOptions {
  /** 允许用户主动选择空设备（如网络抓包「仅本机监听」模式），不自动弹回首台在线设备 */
  allowEmptySelection?: boolean;
}

/**
 * 订阅在线 ADB 设备列表，并在当前选中设备掉线或未选中时自动回退至首个在线设备。
 */
export function useToolWindowDevices(
  options?: UseToolWindowDevicesOptions
): UseToolWindowDevicesResult {
  const allowEmptySelection = Boolean(options?.allowEmptySelection);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [devicesLoaded, setDevicesLoaded] = useState(false);
  const [selectedSerial, setSelectedSerialState] = useState("");
  const devicesRef = useRef<DeviceInfo[]>([]);
  devicesRef.current = devices;
  const pendingLaunchSerialRef = useRef<string | null>(null);
  const userChoseEmptyRef = useRef(false);
  const mountedRef = useRef(true);
  const pushSeqRef = useRef(0);
  const launchSeqRef = useRef(0);

  const onlineDevices = useMemo(
    () => devices.filter((d) => isAndroidToolEligible(d)),
    [devices]
  );

  const setSelectedSerial: React.Dispatch<React.SetStateAction<string>> = useCallback(
    (action) => {
      setSelectedSerialState((prev) => {
        const next = typeof action === "function" ? action(prev) : action;
        if (allowEmptySelection) {
          userChoseEmptyRef.current = next === "";
        }
        return next;
      });
    },
    [allowEmptySelection]
  );

  const resolveNextSerial = useCallback(
    (list: DeviceInfo[], prev: string): string => {
      const isOnline = (s: string) =>
        Boolean(s) && list.some((d) => d.serial === s && isAndroidToolEligible(d));
      const pending = pendingLaunchSerialRef.current;
      if (pending) {
        if (isOnline(pending)) {
          pendingLaunchSerialRef.current = null;
          return pending;
        }
        // 刚投递的启动目标尚待刷新确认时暂不覆盖，交由紧随的 listConnectedDevices 结果裁决
        if (prev === pending) return prev;
      }
      if (allowEmptySelection && userChoseEmptyRef.current && prev === "") {
        return "";
      }
      if (isOnline(prev)) return prev;
      return list.find((d) => isAndroidToolEligible(d))?.serial ?? "";
    },
    [allowEmptySelection]
  );

  const selectLaunchedSerial = useCallback(
    (targetSerial: string) => {
      const clean = getActiveAndroidSerial(targetSerial.trim());
      if (!clean) return;
      userChoseEmptyRef.current = false;
      pendingLaunchSerialRef.current = clean;
      const myLaunchSeq = ++launchSeqRef.current;
      const startPushSeq = pushSeqRef.current;
      setSelectedSerialState(clean);
      // 立即拉取一次最新设备列表以确认目标是否在线，避免仅靠旧推送误覆盖或永久停留在离线序列号
      listConnectedDevices()
        .then((list) => {
          if (!mountedRef.current || myLaunchSeq !== launchSeqRef.current) return;
          if (pushSeqRef.current !== startPushSeq) {
            if (pendingLaunchSerialRef.current === clean) {
              pendingLaunchSerialRef.current = null;
            }
            setSelectedSerialState((prev) => resolveNextSerial(devicesRef.current, prev));
            return;
          }
          setDevices(list);
          setDevicesLoaded(true);
          if (pendingLaunchSerialRef.current === clean) {
            pendingLaunchSerialRef.current = null;
          }
          setSelectedSerialState((prev) => resolveNextSerial(list, prev));
        })
        .catch(() => {
          if (!mountedRef.current || myLaunchSeq !== launchSeqRef.current) return;
          if (pendingLaunchSerialRef.current === clean) {
            pendingLaunchSerialRef.current = null;
          }
          setSelectedSerialState((prev) => resolveNextSerial(devicesRef.current, prev));
        });
    },
    [resolveNextSerial]
  );

  useEffect(() => {
    mountedRef.current = true;
    let disposed = false;
    let receivedNonEmptyPush = false;
    let unlistenFn: (() => void) | null = null;

    const setup = async () => {
      try {
        const fn = await onDevicesChanged((list) => {
          if (disposed) return;
          if (list.length > 0) receivedNonEmptyPush = true;
          pushSeqRef.current += 1;
          setDevices(list);
          setDevicesLoaded(true);
          setSelectedSerialState((prev) => resolveNextSerial(list, prev));
        });
        if (disposed) {
          fn();
          return;
        }
        unlistenFn = fn;
      } catch {
        // 忽略监听注册异常，仍执行主动拉取
      }

      try {
        const startPushSeq = pushSeqRef.current;
        const list = await listConnectedDevices();
        if (
          disposed ||
          pushSeqRef.current !== startPushSeq ||
          (list.length === 0 && receivedNonEmptyPush)
        ) {
          return;
        }
        setDevices(list);
        setDevicesLoaded(true);
        setSelectedSerialState((prev) => resolveNextSerial(list, prev));
      } catch {
        if (!disposed) setDevicesLoaded(true);
      }
    };

    void setup();

    return () => {
      mountedRef.current = false;
      disposed = true;
      if (unlistenFn) unlistenFn();
    };
  }, [resolveNextSerial]);

  // 设备列表完成加载且无在途启动目标时兜底修正选中的在线序列号
  useEffect(() => {
    if (!devicesLoaded || pendingLaunchSerialRef.current) return;
    if (onlineDevices.length === 0) {
      if (selectedSerial !== "") setSelectedSerialState("");
      return;
    }
    if (allowEmptySelection && userChoseEmptyRef.current && selectedSerial === "") {
      return;
    }
    if (!onlineDevices.some((d) => d.serial === selectedSerial)) {
      setSelectedSerialState(onlineDevices[0].serial);
    }
  }, [allowEmptySelection, devicesLoaded, onlineDevices, selectedSerial]);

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
