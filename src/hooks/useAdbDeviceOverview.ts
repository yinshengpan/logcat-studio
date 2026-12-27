/**
 * @file ADB 工具箱 - 共享设备概览快照 Hook
 * 供「设备调试」与「HTTP 代理」两个分区共享同一份 `AdbDeviceOverview` 快照，
 * 保持按需懒加载、切换两 Tab 零重复 ADB 请求，并在切换设备或局部修补时防竞态覆盖。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { adbGetDeviceOverview } from "../api/tauri";
import type { AdbDeviceOverview } from "../types";

export interface UseAdbDeviceOverviewOptions {
  /** 当前选中的在线设备序列号 */
  serial: string;
  /** 当前是否需要按需拉取设备概览（仅在设备调试/HTTP 代理 Tab 激活时为 true） */
  shouldLoad: boolean;
  /** 拉取设备概览失败时的错误回调 */
  onError?: (msg: string) => void;
}

export interface UseAdbDeviceOverviewResult {
  /** 当前设备概览快照（未加载或切换设备期间为 null） */
  overview: AdbDeviceOverview | null;
  /** 指向最新概览快照的只读引用，供异步回调读取最新字段 */
  overviewRef: React.RefObject<AdbDeviceOverview | null>;
  /** 是否正在发起 `adb_get_device_overview` 请求 */
  isLoading: boolean;
  /** 每次 `loadOverview` 成功完成时递增，便于未编辑态输入控件在手动刷新后同步最新值 */
  refreshCount: number;
  /** 主动重新拉取当前设备的概览快照 */
  loadOverview: () => Promise<void>;
  /**
   * 局部修补当前设备概览快照并作废在途的旧 `loadOverview` 回包。
   * - 快照已就绪时应用 updater、同步更新 ref 与 state 并返回 `true`；
   * - 快照尚未就绪时返回 `false`，调用方应回退执行 `await loadOverview()`。
   */
  patchOverview: (updater: (prev: AdbDeviceOverview) => AdbDeviceOverview) => boolean;
}

/**
 * 管理 ADB 工具箱共享设备概览快照与并发请求序号守卫。
 */
export function useAdbDeviceOverview({
  serial,
  shouldLoad,
  onError,
}: UseAdbDeviceOverviewOptions): UseAdbDeviceOverviewResult {
  const [overview, setOverview] = useState<AdbDeviceOverview | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);

  const overviewRef = useRef<AdbDeviceOverview | null>(null);
  const mountedRef = useRef(true);
  const serialRef = useRef(serial);
  serialRef.current = serial;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const overviewSeqRef = useRef(0);
  const loadedSerialRef = useRef("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      overviewSeqRef.current += 1;
    };
  }, []);

  const loadOverview = useCallback(async () => {
    if (!serial) return;
    const activeSerial = serial;
    const seq = overviewSeqRef.current + 1;
    overviewSeqRef.current = seq;
    setIsLoading(true);
    try {
      const data = await adbGetDeviceOverview(activeSerial);
      if (
        !mountedRef.current ||
        serialRef.current !== activeSerial ||
        overviewSeqRef.current !== seq
      ) {
        return;
      }
      overviewRef.current = data;
      setOverview(data);
      loadedSerialRef.current = activeSerial;
      setRefreshCount((c) => c + 1);
    } catch (e) {
      if (
        !mountedRef.current ||
        serialRef.current !== activeSerial ||
        overviewSeqRef.current !== seq
      ) {
        return;
      }
      onErrorRef.current?.(String(e));
    } finally {
      if (
        mountedRef.current &&
        serialRef.current === activeSerial &&
        overviewSeqRef.current === seq
      ) {
        setIsLoading(false);
      }
    }
  }, [serial]);

  // 切换设备时递增请求序号并清空旧快照，防止旧设备回包覆盖新设备或 ABA 竞态
  useEffect(() => {
    overviewSeqRef.current += 1;
    loadedSerialRef.current = "";
    overviewRef.current = null;
    setOverview(null);
    setIsLoading(false);
  }, [serial]);

  // 仅当目标分区激活且当前设备尚未加载过概览时按需发起 ADB 请求
  useEffect(() => {
    if (!shouldLoad || !serial || loadedSerialRef.current === serial) return;
    void loadOverview();
  }, [shouldLoad, serial, loadOverview]);

  const patchOverview = useCallback(
    (updater: (prev: AdbDeviceOverview) => AdbDeviceOverview): boolean => {
      // 快照尚未就绪时不作废在途初次 loadOverview，由调用方决定是否触发回退刷新
      if (!overviewRef.current) return false;
      // 作废在途旧 loadOverview 回包，防止覆盖刚修补的开关或代理状态
      overviewSeqRef.current += 1;
      setIsLoading(false);
      const next = updater(overviewRef.current);
      overviewRef.current = next;
      setOverview(next);
      return true;
    },
    []
  );

  return {
    overview,
    overviewRef,
    isLoading,
    refreshCount,
    loadOverview,
    patchOverview,
  };
}
