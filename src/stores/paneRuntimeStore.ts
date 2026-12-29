/**
 * @file 窗格高频运行态外部 Store（基于 React 19 `useSyncExternalStore`）
 * 将实时日志流每 ~110ms 刷新的统计计数、选区统计、录屏秒数与流异常状态从 `App.tsx` 根状态解耦：
 * - `LogcatPane` 直接向 Store 写入，不再引发根组件全树重渲染；
 * - 底部状态栏与标签页标题按需订阅对应 `paneId` 的细粒度通道（如 `usePaneQueryName` 仅在 `queryName` 变化时触发重渲染）。
 */
import { useCallback, useSyncExternalStore } from "react";
import type { QueryEvalResult } from "../types";

export interface PaneSelectionRuntime {
  count: number;
  deltaMs: number | null;
}

export interface PaneStreamIssueRuntime {
  state: string;
  attempt: number;
}

export interface PaneStatsRuntime {
  evalRes: QueryEvalResult;
  streamKey: string;
}

type Listener = () => void;

const statsMap = new Map<string, PaneStatsRuntime>();
const selectionMap = new Map<string, PaneSelectionRuntime | null>();
const recordingMap = new Map<string, number | null>();
const streamIssueMap = new Map<string, PaneStreamIssueRuntime | null>();

const statsListeners = new Map<string, Set<Listener>>();
const queryNameListeners = new Map<string, Set<Listener>>();
const selectionListeners = new Map<string, Set<Listener>>();
const recordingListeners = new Map<string, Set<Listener>>();
const streamIssueListeners = new Map<string, Set<Listener>>();

function subscribeKey(
  bucket: Map<string, Set<Listener>>,
  paneId: string | undefined,
  listener: Listener
): () => void {
  if (!paneId) return () => {};
  let set = bucket.get(paneId);
  if (!set) {
    set = new Set();
    bucket.set(paneId, set);
  }
  set.add(listener);
  return () => {
    const cur = bucket.get(paneId);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) bucket.delete(paneId);
  };
}

function notifyKey(bucket: Map<string, Set<Listener>>, paneId: string): void {
  const set = bucket.get(paneId);
  if (!set) return;
  for (const listener of set) listener();
}

/** 写入指定窗格的最新查询统计快照（浅比较核心展示字段，未变化时跳过通知） */
export function setPaneRuntimeStats(
  paneId: string,
  evalRes: QueryEvalResult,
  streamKey: string
): void {
  const cur = statsMap.get(paneId);
  const prevQueryName = cur?.evalRes.queryName;
  if (
    cur &&
    cur.streamKey === streamKey &&
    cur.evalRes.filteredCount === evalRes.filteredCount &&
    cur.evalRes.totalBuffered === evalRes.totalBuffered &&
    cur.evalRes.errorCount === evalRes.errorCount &&
    cur.evalRes.warnCount === evalRes.warnCount &&
    cur.evalRes.bufferBytes === evalRes.bufferBytes &&
    prevQueryName === evalRes.queryName
  ) {
    return;
  }
  statsMap.set(paneId, { evalRes, streamKey });
  notifyKey(statsListeners, paneId);
  if (prevQueryName !== evalRes.queryName) {
    notifyKey(queryNameListeners, paneId);
  }
}

/** 写入指定窗格的多选日志行数与时间差统计 */
export function setPaneRuntimeSelection(
  paneId: string,
  info: PaneSelectionRuntime | null
): void {
  const cur = selectionMap.get(paneId) ?? null;
  if (cur?.count === info?.count && cur?.deltaMs === info?.deltaMs) return;
  if (info === null) {
    selectionMap.delete(paneId);
  } else {
    selectionMap.set(paneId, info);
  }
  notifyKey(selectionListeners, paneId);
}

/** 写入指定窗格的录屏已进行秒数（未录屏时传 `null`） */
export function setPaneRuntimeRecording(paneId: string, elapsedSec: number | null): void {
  const cur = recordingMap.get(paneId) ?? null;
  if (cur === elapsedSec) return;
  if (elapsedSec === null) {
    recordingMap.delete(paneId);
  } else {
    recordingMap.set(paneId, elapsedSec);
  }
  notifyKey(recordingListeners, paneId);
}

/** 写入指定窗格的流重连/错误状态（正常时传 `null`） */
export function setPaneRuntimeStreamIssue(
  paneId: string,
  status: PaneStreamIssueRuntime | null
): void {
  const cur = streamIssueMap.get(paneId) ?? null;
  if (cur?.state === status?.state && cur?.attempt === status?.attempt) return;
  if (status === null) {
    streamIssueMap.delete(paneId);
  } else {
    streamIssueMap.set(paneId, status);
  }
  notifyKey(streamIssueListeners, paneId);
}

/** 清空指定窗格集合的统计信息（例如离线设备被移除或无可用设备时） */
export function clearPaneRuntimeStats(paneIds: Iterable<string>): void {
  for (const paneId of paneIds) {
    const prev = statsMap.get(paneId);
    if (!prev) continue;
    statsMap.delete(paneId);
    notifyKey(statsListeners, paneId);
    if (prev.evalRes.queryName) {
      notifyKey(queryNameListeners, paneId);
    }
  }
}

/** 释放已关闭窗格对应的全部运行态快照，防止内存泄漏 */
export function removePaneRuntime(paneIds: Iterable<string>): void {
  for (const paneId of paneIds) {
    const hadStats = statsMap.delete(paneId);
    const hadSel = selectionMap.delete(paneId);
    const hadRec = recordingMap.delete(paneId);
    const hadIssue = streamIssueMap.delete(paneId);
    if (hadStats) {
      notifyKey(statsListeners, paneId);
      notifyKey(queryNameListeners, paneId);
    }
    if (hadSel) notifyKey(selectionListeners, paneId);
    if (hadRec) notifyKey(recordingListeners, paneId);
    if (hadIssue) notifyKey(streamIssueListeners, paneId);
  }
}

/** 订阅指定窗格的查询统计快照（供底部状态栏使用） */
export function usePaneRuntimeStats(paneId: string | undefined): QueryEvalResult | undefined {
  const subscribe = useCallback(
    (listener: Listener) => subscribeKey(statsListeners, paneId, listener),
    [paneId]
  );
  const getSnapshot = useCallback(
    () => (paneId ? statsMap.get(paneId)?.evalRes : undefined),
    [paneId]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 同步读取指定窗格当前缓存的查询 `name:`（不建立 React 订阅，供双击重命名等一次性事件读取） */
export function getPaneQueryName(paneId: string | undefined): string | null | undefined {
  return paneId ? statsMap.get(paneId)?.evalRes.queryName : undefined;
}

/** 仅订阅指定窗格查询中的 `name:` 标签页命名（避免统计数字高频变化引起标签栏重渲染） */
export function usePaneQueryName(paneId: string | undefined): string | null | undefined {
  const subscribe = useCallback(
    (listener: Listener) => subscribeKey(queryNameListeners, paneId, listener),
    [paneId]
  );
  const getSnapshot = useCallback(
    () => (paneId ? statsMap.get(paneId)?.evalRes.queryName : undefined),
    [paneId]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 订阅指定窗格的选区行数与时间差 */
export function usePaneRuntimeSelection(
  paneId: string | undefined
): PaneSelectionRuntime | null {
  const subscribe = useCallback(
    (listener: Listener) => subscribeKey(selectionListeners, paneId, listener),
    [paneId]
  );
  const getSnapshot = useCallback(
    () => (paneId ? (selectionMap.get(paneId) ?? null) : null),
    [paneId]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 订阅指定窗格的录屏秒数 */
export function usePaneRuntimeRecording(paneId: string | undefined): number | null {
  const subscribe = useCallback(
    (listener: Listener) => subscribeKey(recordingListeners, paneId, listener),
    [paneId]
  );
  const getSnapshot = useCallback(
    () => (paneId ? (recordingMap.get(paneId) ?? null) : null),
    [paneId]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 订阅一组窗格中是否存在任意正在录屏的窗格（仅返回布尔值，避免每秒重渲染标签栏） */
export function useAnyPaneRecording(paneIds: readonly string[]): boolean {
  const key = paneIds.join(",");
  const subscribe = useCallback(
    (listener: Listener) => {
      if (!key) return () => {};
      const ids = key.split(",");
      const unsubs = ids.map((id) => subscribeKey(recordingListeners, id, listener));
      return () => {
        for (const unsub of unsubs) unsub();
      };
    },
    [key]
  );
  const getSnapshot = useCallback(() => {
    if (!key) return false;
    return key.split(",").some((id) => recordingMap.get(id) != null);
  }, [key]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 订阅指定窗格的流重连/错误状态 */
export function usePaneRuntimeStreamIssue(
  paneId: string | undefined
): PaneStreamIssueRuntime | null {
  const subscribe = useCallback(
    (listener: Listener) => subscribeKey(streamIssueListeners, paneId, listener),
    [paneId]
  );
  const getSnapshot = useCallback(
    () => (paneId ? (streamIssueMap.get(paneId) ?? null) : null),
    [paneId]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
