/**
 * @file 视口切片纯状态转移与只读查找 helper 单元测试。
 * 验证全量失效哨兵、前部淘汰偏移、tail overlay 优先级以及未同步首帧的渲染安全语义。
 */
import { describe, expect, it } from "vitest";
import type { DisplayRow } from "../types";
import {
  applyPaneSliceToCache,
  computeViewportCacheAction,
  FULL_INVALIDATE_SENTINEL,
  lookupViewportRow,
} from "./useViewportSlices";

function makeRow(id: number): DisplayRow {
  return {
    entry: {
      id,
      entryType: "log",
      timestampSec: 1700000000 + id,
      timestampNanos: 0,
      pid: 100,
      tid: 100,
      level: "INFO",
      tag: "Test",
      packageName: "com.demo",
      processName: "com.demo",
      message: `msg-${id}`,
      isCrash: false,
      isStacktrace: false,
      lineCount: 1,
    },
    foldedCount: 1,
    foldedExpanded: false,
  };
}

describe("computeViewportCacheAction", () => {
  it("resets on cacheResetKey change or full-invalidation sentinel", () => {
    expect(computeViewportCacheAction("a", "b", 0)).toEqual({ kind: "reset" });
    expect(computeViewportCacheAction("a", "a", FULL_INVALIDATE_SENTINEL + 1)).toEqual({
      kind: "reset",
    });
  });

  it("returns evict for positive eviction counts and noop otherwise", () => {
    expect(computeViewportCacheAction("a", "a", 12)).toEqual({ kind: "evict", count: 12 });
    expect(computeViewportCacheAction("a", "a", 0)).toEqual({ kind: "noop" });
  });
});

describe("lookupViewportRow", () => {
  it("prefers tail entries and shifts stale cache reads before layout effect commits", () => {
    const cache = new Map<number, DisplayRow>([
      [0, makeRow(1)],
      [1, makeRow(2)],
      [2, makeRow(3)],
    ]);
    const tail = [makeRow(10), makeRow(11)];

    // 未同步且发生 reset 时，非尾部行屏蔽返回 undefined，尾部直接命中最新数据
    expect(lookupViewportRow(0, cache, 5, tail, false, { kind: "reset" })).toBeUndefined();
    expect(lookupViewportRow(5, cache, 5, tail, false, { kind: "reset" })?.entry.id).toBe(10);

    // 未同步且发生前部淘汰 1 行时，只读索引偏移 +1 对齐旧缓存，不产生一帧错位
    expect(lookupViewportRow(0, cache, 5, tail, false, { kind: "evict", count: 1 })?.entry.id).toBe(2);
    expect(lookupViewportRow(6, cache, 5, tail, false, { kind: "evict", count: 1 })?.entry.id).toBe(11);

    // 同步完成后优先复用 cacheRef 中既有对象引用（包括尾部索引），避免刷废 WeakMap 缓存
    const cachedTailRow = makeRow(10);
    cache.set(5, cachedTailRow);
    expect(lookupViewportRow(1, cache, 5, tail, true, { kind: "noop" })?.entry.id).toBe(2);
    expect(lookupViewportRow(5, cache, 5, tail, true, { kind: "noop" })).toBe(cachedTailRow);
  });
});

describe("applyPaneSliceToCache", () => {
  it("preserves index alignment across null evicted entries and reports hadMissing", () => {
    const cache = new Map<number, DisplayRow>();
    const res = applyPaneSliceToCache(cache, [null, makeRow(20), null, makeRow(22)], 10, 0);
    expect(res).toEqual({ wrote: true, hadMissing: true });
    expect(cache.get(10)).toBeUndefined();
    expect(cache.get(11)?.entry.id).toBe(20);
    expect(cache.get(12)).toBeUndefined();
    expect(cache.get(13)?.entry.id).toBe(22);
  });

  it("shifts indices by evictDelta without writing negative slots", () => {
    const cache = new Map<number, DisplayRow>();
    const res = applyPaneSliceToCache(cache, [makeRow(1), makeRow(2), makeRow(3)], 0, 2);
    expect(res).toEqual({ wrote: true, hadMissing: false });
    expect(cache.size).toBe(1);
    expect(cache.get(0)?.entry.id).toBe(3);
  });
});
