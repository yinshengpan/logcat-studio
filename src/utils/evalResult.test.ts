import { describe, expect, it } from "vitest";
import { isEvalResultEquivalent } from "./evalResult";
import type { DisplayRow, QueryEvalResult } from "../types";

function row(id: number, foldedCount = 1): DisplayRow {
  return { entry: { id } as DisplayRow["entry"], foldedCount };
}

function base(over: Partial<QueryEvalResult> = {}): QueryEvalResult {
  return {
    totalBuffered: 100,
    filteredCount: 5,
    firstEntryId: 1,
    frontEvicted: 0,
    tailStartIndex: 0,
    tailEntries: [row(1), row(9)],
    errorCount: 1,
    warnCount: 0,
    crashCount: 0,
    bufferBytes: 1000,
    markers: [{ filteredIndex: 4, level: 6 }],
    ...over,
  };
}

describe("isEvalResultEquivalent", () => {
  it("仅被过滤掉的日志增长（totalBuffered/bufferBytes 变化）视为等价", () => {
    expect(
      isEvalResultEquivalent(base(), base({ totalBuffered: 999, bufferBytes: 5000 }))
    ).toBe(true);
  });

  it("行数、尾行 ID 或折叠计数变化视为不等价", () => {
    expect(isEvalResultEquivalent(base(), base({ filteredCount: 6 }))).toBe(false);
    expect(
      isEvalResultEquivalent(base(), base({ tailEntries: [row(1), row(10)] }))
    ).toBe(false);
    expect(
      isEvalResultEquivalent(base(), base({ tailEntries: [row(1), row(9, 2)] }))
    ).toBe(false);
  });

  it("发生前部淘汰（含全量失效哨兵）永远不等价", () => {
    expect(isEvalResultEquivalent(base(), base({ frontEvicted: 1 }))).toBe(false);
    expect(isEvalResultEquivalent(base(), base({ frontEvicted: 4_294_967_295 }))).toBe(false);
  });

  it("标记刻度或级别计数变化视为不等价", () => {
    expect(
      isEvalResultEquivalent(base(), base({ markers: [{ filteredIndex: 3, level: 6 }] }))
    ).toBe(false);
    expect(isEvalResultEquivalent(base(), base({ errorCount: 2 }))).toBe(false);
  });

  it("bufferFirstEntryId 变化（软清屏恢复历史横幅显隐）视为不等价", () => {
    expect(
      isEvalResultEquivalent(
        base({ bufferFirstEntryId: undefined }),
        base({ bufferFirstEntryId: 1 })
      )
    ).toBe(false);
    expect(
      isEvalResultEquivalent(
        base({ bufferFirstEntryId: 1 }),
        base({ bufferFirstEntryId: 20 })
      )
    ).toBe(false);
  });
});
