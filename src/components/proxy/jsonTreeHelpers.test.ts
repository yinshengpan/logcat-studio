/**
 * @file JSON 树视图纯函数与搜索索引状态机单元测试
 */
import { describe, expect, it } from "vitest";
import {
  appendJsonPath,
  buildSearchIndex,
  isTreeNodeOpen,
  resolveVisibleChildCount,
} from "./jsonTreeHelpers";

describe("jsonTreeHelpers", () => {
  it("formats JSONPath segments for identifiers, special keys, and array items", () => {
    expect(appendJsonPath("$", "data", false)).toBe("$.data");
    expect(appendJsonPath("$.data", "a-b", false)).toBe('$.data["a-b"]');
    expect(appendJsonPath("$.data", 12, true)).toBe("$.data[12]");
  });

  it("computes minVisibleCount so matches past index 150 remain visible", () => {
    const items = Array.from({ length: 220 }, (_, i) => ({
      id: i,
      label: i === 199 ? "needle-target" : "normal",
    }));
    const index = buildSearchIndex({ items }, "needle-target");
    expect(index.matchCount).toBe(1);
    expect(index.autoExpandPaths.has("$")).toBe(true);
    expect(index.autoExpandPaths.has("$.items")).toBe(true);
    expect(resolveVisibleChildCount("$.items", {}, index.minVisibleCount)).toBe(200);
  });

  it("lets searchCollapsed override autoExpand during active search", () => {
    const expanded = new Set(["$"]);
    const autoExpand = new Set(["$", "$.items"]);
    const searchCollapsed = new Set(["$.items"]);
    expect(isTreeNodeOpen("$.items", false, expanded, autoExpand, new Set())).toBe(true);
    expect(isTreeNodeOpen("$.items", false, expanded, autoExpand, searchCollapsed)).toBe(false);
  });
});
