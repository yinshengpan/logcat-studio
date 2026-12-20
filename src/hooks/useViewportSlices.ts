/**
 * @file 虚拟滚动视口切片缓存与预取 Hook。
 * 维护有界行缓存 `cacheRef`、单调递增代次 `cacheGenerationRef`、前部淘汰偏移 `evictionEpochRef`，
 * 保证 `React.StrictMode` 双执行幂等以及并发切换/淘汰场景下不产生脏写或无限重试循环。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { VirtualItem } from "@tanstack/react-virtual";
import { getPaneSlice } from "../api/tauri";
import type { DisplayRow } from "../types";

/** 单次向后端请求日志切片的行数批次大小 */
export const SLICE_BATCH = 80;
/** 前端行缓存最大条数上限，避免长时间滚动大日志时内存无限增长 */
export const MAX_CACHE_ENTRIES = 2400;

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
}

export interface UseViewportSlicesResult {
  cacheRef: React.MutableRefObject<Map<number, DisplayRow>>;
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
  /** 待在 effect 中同步应用的缓存复位/选区前移指令，避免在 useMemo 渲染阶段调用 setState */
  const pendingSelShiftRef = useRef<{ reset: boolean; evict: number }>({ reset: false, evict: 0 });
  const onSelectionShiftRef = useRef(onSelectionShift);
  onSelectionShiftRef.current = onSelectionShift;

  // 在虚拟列表渲染之前，幂等完成缓存重置/前部淘汰索引偏移以及尾部热数据直填（避免 StrictMode 双执行错位）
  useMemo(() => {
    const alreadyApplied =
      lastAppliedSyncRef.current.evalVersion === evalVersion &&
      lastAppliedSyncRef.current.resetKey === cacheResetKey;
    if (!alreadyApplied) {
      lastAppliedSyncRef.current = { evalVersion, resetKey: cacheResetKey };
      if (prevResetKeyRef.current !== cacheResetKey) {
        prevResetKeyRef.current = cacheResetKey;
        evictionEpochRef.current = 0;
        cacheGenerationRef.current += 1;
        cacheRef.current.clear();
        inflightRef.current.clear();
        pendingSelShiftRef.current = { reset: true, evict: 0 };
      } else if (frontEvicted > 1_000_000_000) {
        // 超大值哨兵代表全量失效（如折叠态淘汰 / age 重建 / 缓冲区重建），递增单调代次使在途切片全部作废
        evictionEpochRef.current = 0;
        cacheGenerationRef.current += 1;
        cacheRef.current.clear();
        inflightRef.current.clear();
        pendingSelShiftRef.current = { reset: true, evict: 0 };
      } else if (frontEvicted > 0 && cacheRef.current.size > 0) {
        // 环形缓冲区头部淘汰了 frontEvicted 行，将现有缓存键同步前移对齐
        evictionEpochRef.current += frontEvicted;
        const shifted = new Map<number, DisplayRow>();
        cacheRef.current.forEach((val, idx) => {
          if (idx >= frontEvicted) {
            shifted.set(idx - frontEvicted, val);
          }
        });
        cacheRef.current = shifted;
        pendingSelShiftRef.current = { reset: false, evict: frontEvicted };
      } else if (frontEvicted > 0) {
        evictionEpochRef.current += frontEvicted;
        pendingSelShiftRef.current = { reset: false, evict: frontEvicted };
      } else {
        pendingSelShiftRef.current = { reset: false, evict: 0 };
      }
    }
    for (let i = 0; i < tailEntries.length; i++) {
      cacheRef.current.set(tailStartIndex + i, tailEntries[i]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [evalVersion, cacheResetKey]);

  // 将选区复位/前移移入 effect，严格遵循 React 渲染纯度约束
  useEffect(() => {
    const pending = pendingSelShiftRef.current;
    if (pending.reset || pending.evict > 0) {
      pendingSelShiftRef.current = { reset: false, evict: 0 };
      onSelectionShiftRef.current(pending);
    }
  }, [evalVersion, cacheResetKey]);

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
          if (evictDelta < 0) return;
          let wrote = false;
          rows.forEach((row, idx) => {
            const targetIdx = base + idx - evictDelta;
            if (targetIdx >= 0) {
              cacheRef.current.set(targetIdx, row);
              wrote = true;
            }
          });
          if (wrote || evictDelta > 0) {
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
          }
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visKey, filteredCount, streamKey, paneId, cacheResetKey, evalVersion, renderTick]);

  return { cacheRef, renderTick };
}
