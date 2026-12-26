/**
 * @file 窗格页内查找状态转移（满缓冲淘汰偏移、锚点维持与哨兵守卫）单元测试
 */
import { describe, expect, it } from "vitest";
import { resolveFindAnchorPos, shiftFindHitsOnEviction } from "./usePaneSearch";

describe("usePaneSearch eviction & anchor state transitions", () => {
  it("shifts hit indices and active position accurately on partial front eviction", () => {
    const res = shiftFindHitsOnEviction([2, 5, 10, 18], 2, 6);
    expect(res).toEqual({
      hits: [4, 12],
      activePos: 0,
      anchor: 4,
    });
  });

  it("resets active cursor and anchor when all previous hits are evicted", () => {
    const res = shiftFindHitsOnEviction([1, 3, 5], 1, 10);
    expect(res).toEqual({
      hits: [],
      activePos: -1,
      anchor: null,
    });
  });

  it("ignores full-invalidation sentinel (>= 1e9) and non-positive evictions", () => {
    expect(shiftFindHitsOnEviction([1, 5], 0, 0)).toBeNull();
    expect(shiftFindHitsOnEviction([1, 5], 0, -3)).toBeNull();
    expect(shiftFindHitsOnEviction([1, 5], 0, 0xffffffff)).toBeNull();
    expect(shiftFindHitsOnEviction([], -1, 5)).toBeNull();
  });

  it("preserves exact anchor when present, or moves to next >= anchor without silent jumping", () => {
    expect(resolveFindAnchorPos([4, 12, 20], 12, 0)).toEqual({
      activePos: 1,
      nextAnchor: 12,
    });
    // 原锚点 10 已消失，应定位到首个 >= 10 的后继命中 12
    expect(resolveFindAnchorPos([4, 12, 20], 10, 0)).toEqual({
      activePos: 1,
      nextAnchor: 12,
    });
    // 所有命中均小于锚点时回退至最后一项
    expect(resolveFindAnchorPos([1, 3], 15, 0)).toEqual({
      activePos: 1,
      nextAnchor: 3,
    });
    expect(resolveFindAnchorPos([], 5, 0)).toEqual({
      activePos: -1,
      nextAnchor: null,
    });
  });
});
