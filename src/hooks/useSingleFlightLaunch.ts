/**
 * @file 独立工具窗口冷启动单飞消费 + 热投递防竞态 Hook
 * 通过模块级单飞 Promise 缓存 `takePending*` 调用，确保 React 19 StrictMode 双挂载共享同一次冷启动结果；
 * 若在冷启动拉取返回前已收到主窗口热投递事件，则自动丢弃较旧的冷启动载荷防止回退覆盖。
 */
import { useEffect, useRef } from "react";

type UnlistenFn = () => void;

const pendingPromiseCache = new Map<string, Promise<unknown>>();

/**
 * 获取或创建指定窗口键的单飞冷启动 Promise（兼容 React 19 StrictMode 双挂载共享同一次拉取）。
 * 导出供单元测试直接验证单飞去重语义。
 */
export function getOrStartSingleFlight<T>(
  cacheKey: string,
  takePending: () => Promise<T | null>
): Promise<T | null> {
  const existing = pendingPromiseCache.get(cacheKey);
  if (existing) {
    return existing as Promise<T | null>;
  }
  const p = takePending().catch(() => null);
  pendingPromiseCache.set(cacheKey, p);
  return p;
}

/** 仅在测试中清理模块级单飞缓存，避免用例间相互污染。 */
export function resetSingleFlightLaunchCacheForTest(): void {
  pendingPromiseCache.clear();
}

/**
 * 判断冷启动异步载荷返回后是否仍应投递（组件未卸载、未收到更新的热投递且载荷非空）。
 */
export function shouldApplyColdLaunch<T>(
  disposed: boolean,
  receivedHotLaunch: boolean,
  payload: T | null | undefined
): payload is T {
  return !disposed && !receivedHotLaunch && Boolean(payload);
}

export interface UseSingleFlightLaunchOptions<T> {
  /** 窗口唯一缓存键（如 `"storage"` / `"adb-tools"` / `"xlog"`） */
  key: string;
  /** 消费后端暂存的冷启动载荷 */
  takePending: () => Promise<T | null>;
  /** 订阅窗口已打开后的热投递事件 */
  onHotTarget: (handler: (payload: T) => void) => Promise<UnlistenFn>;
  /** 处理冷启动或热投递到达的目标载荷 */
  onLaunch: (payload: T) => void;
}

/**
 * 统一处理独立工具窗口的冷启动单飞载荷消费与后续热投递事件监听。
 */
export function useSingleFlightLaunch<T>({
  key,
  takePending,
  onHotTarget,
  onLaunch,
}: UseSingleFlightLaunchOptions<T>): void {
  const onLaunchRef = useRef(onLaunch);
  onLaunchRef.current = onLaunch;
  const takePendingRef = useRef(takePending);
  takePendingRef.current = takePending;
  const onHotTargetRef = useRef(onHotTarget);
  onHotTargetRef.current = onHotTarget;

  useEffect(() => {
    let disposed = false;
    let receivedHotLaunch = false;

    const unlistenP = onHotTargetRef.current((payload) => {
      if (disposed || !payload) return;
      receivedHotLaunch = true;
      onLaunchRef.current(payload);
    });

    getOrStartSingleFlight(key, () => takePendingRef.current()).then((payload) => {
      if (shouldApplyColdLaunch(disposed, receivedHotLaunch, payload)) {
        onLaunchRef.current(payload);
      }
    });

    return () => {
      disposed = true;
      unlistenP.then((fn) => fn()).catch(() => {});
    };
  }, [key]);
}
