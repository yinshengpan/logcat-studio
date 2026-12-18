import { describe, expect, it } from "vitest";
import { filterCrashItems } from "./CrashSummaryDrawer";
import { CrashSummaryItem } from "../types";

function makeCrash(over: Partial<CrashSummaryItem> = {}): CrashSummaryItem {
  return {
    filteredIndex: 0,
    entryId: 1,
    kind: "java_crash",
    timestampSec: 1_700_000_000,
    timestampNanos: 0,
    pid: 100,
    tag: "AndroidRuntime",
    packageName: "com.demo",
    summary: "NullPointerException",
    message: "FATAL EXCEPTION: main",
    ...over,
  };
}

describe("filterCrashItems", () => {
  const sample = [
    makeCrash({ entryId: 1, kind: "java_crash" }),
    makeCrash({ entryId: 2, kind: "anr" }),
    makeCrash({ entryId: 3, kind: "native_crash" }),
  ];

  it("支持按全部及指定崩溃类型筛选", () => {
    expect(filterCrashItems(sample, "all", false).map((i) => i.entryId)).toEqual([1, 2, 3]);
    expect(filterCrashItems(sample, "anr", false).map((i) => i.entryId)).toEqual([2]);
    expect(filterCrashItems(sample, "native_crash", false).map((i) => i.entryId)).toEqual([3]);
  });

  it("支持最新优先倒序排列且不修改原数组", () => {
    const reversed = filterCrashItems(sample, "all", true);
    expect(reversed.map((i) => i.entryId)).toEqual([3, 2, 1]);
    expect(sample.map((i) => i.entryId)).toEqual([1, 2, 3]);
  });
});
