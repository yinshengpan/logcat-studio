/**
 * @file 窗格日志流同步核心状态机（单飞合并、清屏水位线、未读增量与重启防乱序）单元测试
 */
import { describe, expect, it } from "vitest";
import type { QueryEvalResult } from "../types";
import {
  buildOptimisticClearedEval,
  computeFollowupSyncDelayMs,
  computeSyncUnreadDelta,
  isStaleStreamOp,
  shouldCoalesceSync,
} from "./usePaneStreamSync";

const SAMPLE_EVAL: QueryEvalResult = {
  totalBuffered: 1200,
  filteredCount: 350,
  firstEntryId: 50,
  bufferFirstEntryId: 10,
  frontEvicted: 0,
  tailStartIndex: 250,
  tailEntries: [],
  errorCount: 12,
  warnCount: 30,
  crashCount: 1,
  bufferBytes: 512_000,
  markers: [],
  queryError: null,
  queryName: "Auth Flow",
};

describe("usePaneStreamSync core state transitions", () => {
  it("coalesces concurrent syncs when another sync or clear is in flight", () => {
    expect(shouldCoalesceSync(false, false)).toBe(false);
    expect(shouldCoalesceSync(true, false)).toBe(true);
    expect(shouldCoalesceSync(false, true)).toBe(true);
    expect(computeFollowupSyncDelayMs(true, 10)).toBe(0);
    expect(computeFollowupSyncDelayMs(false, 20)).toBe(90);
    expect(computeFollowupSyncDelayMs(false, 200)).toBe(20);
  });

  it("preserves buffer stats on view-only clear and zeros them on device buffer clear", () => {
    const soft = buildOptimisticClearedEval(SAMPLE_EVAL, false);
    expect(soft.filteredCount).toBe(0);
    expect(soft.totalBuffered).toBe(1200);
    expect(soft.bufferBytes).toBe(512_000);
    expect(soft.queryName).toBe("Auth Flow");

    const hard = buildOptimisticClearedEval(SAMPLE_EVAL, true);
    expect(hard.filteredCount).toBe(0);
    expect(hard.totalBuffered).toBe(0);
    expect(hard.bufferBytes).toBe(0);
    expect(hard.bufferFirstEntryId).toBe(0);
  });

  it("computes unread delta accurately under eviction while skipping paused/autoScroll/full-reset", () => {
    // 满缓冲淘汰 15 行且总行数持平 -> 实际新增了 15 行未读
    expect(
      computeSyncUnreadDelta({
        prevResetKey: "k1",
        currentResetKey: "k1",
        prevCount: 100,
        filteredCount: 100,
        frontEvicted: 15,
        autoScroll: false,
        isPaused: false,
      })
    ).toBe(15);

    // 暂停、贴底、查询键变化或全量失效哨兵均不应累加未读数
    expect(
      computeSyncUnreadDelta({
        prevResetKey: "k1",
        currentResetKey: "k1",
        prevCount: 100,
        filteredCount: 120,
        frontEvicted: 0,
        autoScroll: true,
        isPaused: false,
      })
    ).toBe(0);
    expect(
      computeSyncUnreadDelta({
        prevResetKey: "k1",
        currentResetKey: "k1",
        prevCount: 100,
        filteredCount: 120,
        frontEvicted: 0,
        autoScroll: false,
        isPaused: true,
      })
    ).toBe(0);
    expect(
      computeSyncUnreadDelta({
        prevResetKey: "k1",
        currentResetKey: "k2",
        prevCount: 100,
        filteredCount: 120,
        frontEvicted: 0,
        autoScroll: false,
        isPaused: false,
      })
    ).toBe(0);
    expect(
      computeSyncUnreadDelta({
        prevResetKey: "k1",
        currentResetKey: "k1",
        prevCount: 100,
        filteredCount: 120,
        frontEvicted: 0xffffffff,
        autoScroll: false,
        isPaused: false,
      })
    ).toBe(0);
  });

  it("rejects stale in-flight stream operations after unmount, device switch, epoch or seq bump", () => {
    const base = {
      mounted: true,
      currentSerial: "dev-1",
      capturedSerial: "dev-1",
      currentEpoch: 3,
      capturedEpoch: 3,
      currentSeq: 7,
      capturedSeq: 7,
    };
    expect(isStaleStreamOp(base)).toBe(false);
    expect(isStaleStreamOp({ ...base, mounted: false })).toBe(true);
    expect(isStaleStreamOp({ ...base, currentSerial: "dev-2" })).toBe(true);
    expect(isStaleStreamOp({ ...base, currentEpoch: 4 })).toBe(true);
    expect(isStaleStreamOp({ ...base, currentSeq: 8 })).toBe(true);
  });
});
