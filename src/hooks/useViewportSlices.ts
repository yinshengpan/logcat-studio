/**
 * @file 虚拟滚动视口切片缓存与预取 Hook。
 * 维护有界行缓存 `cacheRef`、单调递增代次 `cacheGenerationRef`、前部淘汰偏移 `evictionEpochRef`，
 * 保证 `React.StrictMode` 双执行幂等以及并发切换/淘汰场景下不产生脏写或无限重试循环。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { VirtualItem } from "@tanstack/react-virtual";
import { getPaneSlice } from "../api/tauri";
import type { DisplayRow } from "../types";

/** 单次向后端请求日志切片的行数批次大小 */
export const SLICE_BATCH = 80;
/** 前端行缓存最大条数上限，避免长时间滚动大日志时内存无限增长 */
export const MAX_CACHE_ENTRIES = 2400;

/** 视口切片缓存全量失效哨兵（与后端 `u32::MAX` 对应） */
export const FULL_INVALIDATE_SENTINEL = 1_000_000_000;

export type ViewportCacheAction =
  | { kind: "noop" }
  | { kind: "reset" }
  | { kind: "evict"; count: number };

/** 纯函数：判定新评估结果对既有行缓存应执行的操作（无副作用，便于单测与 StrictMode 幂等）。 */
export function computeViewportCacheAction(
  prevResetKey: string,
  nextResetKey: string,
  frontEvicted: number
): ViewportCacheAction {
  if (prevResetKey !== nextResetKey || frontEvicted > FULL_INVALIDATE_SENTINEL) {
    return { kind: "reset" };
  }
  if (frontEvicted > 0) {
    return { kind: "evict", count: frontEvicted };
  }
  return { kind: "noop" };
}

/**
 * 纯函数：在 render 阶段只读查询指定逻辑行（严禁修改 cacheRef）。
 * 当 `useLayoutEffect` 尚未完成本轮同步时，先命中 `tailEntries`，再按 `pendingAction` 对旧缓存做只读偏移或屏蔽，
 * 避免新帧渲染出现短暂行错位或闪烁。
 */
export function lookupViewportRow(
  index: number,
  cache: ReadonlyMap<number, DisplayRow>,
  tailStartIndex: number,
  tailEntries: readonly DisplayRow[],
  synced: boolean,
  pendingAction: ViewportCacheAction
): DisplayRow | undefined {
  if (index < 0) return undefined;
  // 同步完成后优先复用 cacheRef 内经内容比对保留的旧对象引用，避免 110ms 刷新刷废 WeakMap 缓存
  if (synced) {
    const cached = cache.get(index);
    if (cached !== undefined) return cached;
  }
  const tailOffset = index - tailStartIndex;
  if (tailOffset >= 0 && tailOffset < tailEntries.length) {
    return tailEntries[tailOffset];
  }
  if (!synced) {
    if (pendingAction.kind === "reset") {
      return undefined;
    }
    if (pendingAction.kind === "evict") {
      return cache.get(index + pendingAction.count);
    }
  }
  return cache.get(index);
}

/**
 * 纯函数：将后端返回的定长对齐切片写入前端缓存。
 * 遇到 `null`（锁切换窗口期内被淘汰）时绝不前移后续行下标，而是标记 `hadMissing` 交由上层触发轻量重同步。
 */
export function applyPaneSliceToCache(
  cache: Map<number, DisplayRow>,
  rows: readonly (DisplayRow | null)[],
  base: number,
  evictDelta: number
): { wrote: boolean; hadMissing: boolean } {
  let wrote = false;
  let hadMissing = false;
  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx];
    if (row === null) {
      hadMissing = true;
      continue;
    }
    const targetIdx = base + idx - evictDelta;
    if (targetIdx >= 0) {
      cache.set(targetIdx, row);
      wrote = true;
    }
  }
  return { wrote, hadMissing };
}

export interface UseViewportSlicesParams {
  paneId: string;
  streamKey: string;
  filteredCount: number;
  frontEvicted: number;
  tailStartIndex: number;
  tailEntries: DisplayRow[];
  cacheResetKey: string;
  evalVersion: number;
  virtualItems: VirtualItem[];
  visKey: string;
  /** 在 effect 中回调父组件复位或前移选区（避免 render 阶段调用 setState） */
  onSelectionShift: (shift: { reset: boolean; evict: number }) => void;
  /** 当切片出现 `null` 或长度短于预期（通常为竞态淘汰）时触发上层重同步 */
  onStaleSlice?: () => void;
}

export interface UseViewportSlicesResult {
  cacheRef: React.MutableRefObject<Map<number, DisplayRow>>;
  getRow: (index: number) => DisplayRow | undefined;
  renderTick: number;
}

export function useViewportSlices({
  paneId,
  streamKey,
  filteredCount,
  frontEvicted,
  tailStartIndex,
  tailEntries,
  cacheResetKey,
  evalVersion,
  virtualItems,
  visKey,
  onSelectionShift,
  onStaleSlice,
}: UseViewportSlicesParams): UseViewportSlicesResult {
  /** 行渲染缓存：filteredIndex -> DisplayRow */
  const cacheRef = useRef<Map<number, DisplayRow>>(new Map());
  /** 记录正在请求中的切片起始偏移量，避免同一批次重复发起 IPC 请求 */
  const inflightRef = useRef<Set<number>>(new Set());
  /** 保存最新的 cacheResetKey，供异步回调比对以丢弃过期响应 */
  const cacheResetKeyRef = useRef(cacheResetKey);
  cacheResetKeyRef.current = cacheResetKey;

  /** 用于在切片加载完成或需要重绘、驱动下一轮缺失切片检查时触发刷新 */
  const [renderTick, setRenderTick] = useState(0);
  const prevResetKeyRef = useRef(cacheResetKey);
  /** 累计前部淘汰偏移量（用于与异步 get_pane_slice 响应对齐，避免淘汰期间旧切片写错下标） */
  const evictionEpochRef = useRef(0);
  /** 单调递增缓存代次（每次全量清空 cacheRef 均 +1，永不归零，彻底修复折叠态 u32::MAX 淘汰竞态） */
  const cacheGenerationRef = useRef(0);
  /** 记录已应用到 cacheRef 的最近一次 (evalVersion, cacheResetKey)，保证 StrictMode 双执行幂等 */
  const lastAppliedSyncRef = useRef<{ evalVersion: number; resetKey: string }>({
    evalVersion: -1,
    resetKey: "",
  });
  const onSelectionShiftRef = useRef(onSelectionShift);
  onSelectionShiftRef.current = onSelectionShift;
  const onStaleSliceRef = useRef(onStaleSlice);
  onStaleSliceRef.current = onStaleSlice;
  const lastStaleSyncAtRef = useRef(0);

  const isSynced =
    lastAppliedSyncRef.current.evalVersion === evalVersion &&
    lastAppliedSyncRef.current.resetKey === cacheResetKey;
  const pendingAction: ViewportCacheAction = isSynced
    ? { kind: "noop" }
    : computeViewportCacheAction(prevResetKeyRef.current, cacheResetKey, frontEvicted);

  // 所有 ref 变更与选区前移回调均放在 useLayoutEffect 中，严格遵守 React 19 render 纯度规范
  useLayoutEffect(() => {
    const alreadyApplied =
      lastAppliedSyncRef.current.evalVersion === evalVersion &&
      lastAppliedSyncRef.current.resetKey === cacheResetKey;
    if (!alreadyApplied) {
      const action = computeViewportCacheAction(
        prevResetKeyRef.current,
        cacheResetKey,
        frontEvicted
      );
      lastAppliedSyncRef.current = { evalVersion, resetKey: cacheResetKey };
      prevResetKeyRef.current = cacheResetKey;
      if (action.kind === "reset") {
        evictionEpochRef.current = 0;
        cacheGenerationRef.current += 1;
        cacheRef.current.clear();
        inflightRef.current.clear();
        onSelectionShiftRef.current({ reset: true, evict: 0 });
      } else if (action.kind === "evict") {
        evictionEpochRef.current += action.count;
        if (cacheRef.current.size > 0) {
          const shifted = new Map<number, DisplayRow>();
          cacheRef.current.forEach((val, idx) => {
            if (idx >= action.count) {
              shifted.set(idx - action.count, val);
            }
          });
          cacheRef.current = shifted;
        }
        onSelectionShiftRef.current({ reset: false, evict: action.count });
      }
    }
    for (let i = 0; i < tailEntries.length; i++) {
      const idx = tailStartIndex + i;
      const next = tailEntries[i];
      const prev = cacheRef.current.get(idx);
      // 复用内容未变的尾部对象引用，避免 110ms 同步刷废 WeakMap 缓存并饿死分片拼装防抖
      if (
        prev &&
        prev.foldedCount === next.foldedCount &&
        prev.foldedExpanded === next.foldedExpanded &&
        prev.foldedLabel === next.foldedLabel &&
        prev.entry.id === next.entry.id &&
        prev.entry.packageName === next.entry.packageName &&
        prev.entry.message === next.entry.message &&
        prev.entry.pid === next.entry.pid &&
        prev.entry.tid === next.entry.tid &&
        prev.entry.level === next.entry.level &&
        prev.entry.tag === next.entry.tag
      ) {
        continue;
      }
      cacheRef.current.set(idx, next);
    }
  }, [evalVersion, cacheResetKey, frontEvicted, tailStartIndex, tailEntries]);

  const pendingEvictCount = pendingAction.kind === "evict" ? pendingAction.count : 0;
  const getRow = useCallback(
    (index: number): DisplayRow | undefined => {
      // 调用时实时核对 useLayoutEffect 是否已完成本轮 cacheRef 迁移，
      // 防止 render 后事件回调沿用过期 isSynced/pendingAction 触发二次偏移或误判 reset
      const syncedNow =
        lastAppliedSyncRef.current.evalVersion === evalVersion &&
        lastAppliedSyncRef.current.resetKey === cacheResetKey;
      const actionNow: ViewportCacheAction = syncedNow ? { kind: "noop" } : pendingAction;
      return lookupViewportRow(
        index,
        cacheRef.current,
        tailStartIndex,
        tailEntries,
        syncedNow,
        actionNow
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      evalVersion,
      cacheResetKey,
      tailStartIndex,
      tailEntries,
      pendingAction.kind,
      pendingEvictCount,
      renderTick,
    ]
  );

  // 当浏览大量历史日志导致 cacheRef 超过 MAX_CACHE_ENTRIES 时，保留当前可见窗口前后 900 行并裁剪其余缓存
  useEffect(() => {
    if (cacheRef.current.size <= MAX_CACHE_ENTRIES || virtualItems.length === 0) return;
    const visStart = virtualItems[0].index;
    const visEnd = virtualItems[virtualItems.length - 1].index;
    const keepMin = Math.max(0, visStart - 900);
    const keepMax = visEnd + 900;
    for (const key of cacheRef.current.keys()) {
      if (key < keepMin || key > keepMax) {
        cacheRef.current.delete(key);
      }
      if (cacheRef.current.size <= MAX_CACHE_ENTRIES - 400) break;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visKey]);

  // 按 SLICE_BATCH 对齐计算可见区及其附近缺失的批次，向后端异步预取切片
  useEffect(() => {
    if (!streamKey || filteredCount === 0 || virtualItems.length === 0) return;
    const first = virtualItems[0].index;
    const last = virtualItems[virtualItems.length - 1].index;
    const rangeStart = Math.max(0, Math.floor(first / SLICE_BATCH) * SLICE_BATCH);
    const rangeEnd = Math.min(
      filteredCount - 1,
      Math.floor((last + SLICE_BATCH) / SLICE_BATCH) * SLICE_BATCH
    );

    const blocksToFetch: number[] = [];
    for (let base = rangeStart; base <= rangeEnd; base += SLICE_BATCH) {
      let missing = false;
      const limit = Math.min(SLICE_BATCH, filteredCount - base);
      for (let i = 0; i < limit; i++) {
        if (!cacheRef.current.has(base + i)) {
          missing = true;
          break;
        }
      }
      if (missing && !inflightRef.current.has(base)) {
        blocksToFetch.push(base);
      }
    }

    if (blocksToFetch.length === 0) return;

    const capturedResetKey = cacheResetKey;
    const capturedGen = cacheGenerationRef.current;
    const capturedEvictionEpoch = evictionEpochRef.current;
    for (const base of blocksToFetch) {
      inflightRef.current.add(base);
      let needsRefetch = false;
      getPaneSlice({
        paneId,
        streamKey,
        offset: base,
        limit: SLICE_BATCH,
      })
        .then((rows) => {
          // 若期间发生重置/折叠态淘汰/age 重建（代次改变），丢弃旧响应以防污染当前缓存
          if (
            capturedResetKey !== cacheResetKeyRef.current ||
            capturedGen !== cacheGenerationRef.current
          ) {
            return;
          }
          const evictDelta = evictionEpochRef.current - capturedEvictionEpoch;
          // 跨前部淘汰窗口的切片无法判断快照落在淘汰前还是淘汰后，丢弃并在移除 inflight 后按最新下标重拉
          if (evictDelta !== 0) {
            needsRefetch = true;
            return;
          }
          const expectedLimit = Math.min(SLICE_BATCH, Math.max(0, filteredCount - base));
          const { wrote, hadMissing } = applyPaneSliceToCache(
            cacheRef.current,
            rows,
            base,
            0
          );
          if ((hadMissing || rows.length < expectedLimit) && onStaleSliceRef.current) {
            const now = Date.now();
            if (now - lastStaleSyncAtRef.current >= 250) {
              lastStaleSyncAtRef.current = now;
              onStaleSliceRef.current();
            }
          }
          if (wrote) {
            setRenderTick((t) => t + 1);
          }
        })
        .catch(() => {
          // 忽略瞬时 IPC 错误，避免触发 renderTick 死循环重试
        })
        .finally(() => {
          if (
            capturedGen === cacheGenerationRef.current &&
            capturedResetKey === cacheResetKeyRef.current
          ) {
            inflightRef.current.delete(base);
            if (needsRefetch) {
              setRenderTick((t) => t + 1);
            }
          }
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visKey, filteredCount, streamKey, paneId, cacheResetKey, evalVersion, renderTick]);

  return { cacheRef, getRow, renderTick };
}
