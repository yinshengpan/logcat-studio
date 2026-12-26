/**
 * @file bookmarkTimeline 导出格式化单测。
 */
import { describe, expect, it } from "vitest";
import type { LogEntry } from "../types";
import {
  formatBookmarkTimelineMarkdown,
  formatBookmarkTimelineText,
  type BookmarkTimelineItem,
  type BookmarkTimelineMeta,
} from "./bookmarkTimeline";

function makeEntry(id: number, sec: number, message: string, tag = "Net"): LogEntry {
  return {
    id,
    entryType: "log",
    timestampSec: sec,
    timestampNanos: 0,
    pid: 1000,
    tid: 1001,
    level: "INFO",
    tag,
    packageName: "com.demo.app",
    processName: "com.demo.app",
    message,
    isCrash: false,
    isStacktrace: false,
    lineCount: 1,
  };
}

const META: BookmarkTimelineMeta = {
  deviceLabel: "Pixel 8",
  query: "package:mine",
  exportedAt: "2026-12-26 12:00:00",
  totalBookmarks: 3,
  hiddenCount: 1,
  timestampFormat: "time",
};

describe("bookmarkTimeline", () => {
  it("escapes markdown table cells and chooses safe backtick fences", () => {
    const items: BookmarkTimelineItem[] = [
      {
        entry: makeEntry(1, 1_700_000_000, "a | b\n```json\n{}\n```", "Tag|1"),
        note: "first | step",
        deltaFromPrevMs: null,
        deltaFromFirstMs: 0,
      },
      {
        entry: makeEntry(2, 1_700_000_002, "request done", "Net"),
        deltaFromPrevMs: 2000,
        deltaFromFirstMs: 2000,
      },
    ];
    const md = formatBookmarkTimelineMarkdown(items, META);
    expect(md).toContain("Pixel 8");
    expect(md).toContain("1 hidden by filter");
    expect(md).toContain("Tag\\|1");
    expect(md).toContain("[Note: first \\| step]");
    expect(md).toContain("> first | step");
    expect(md).toContain("````text");
    expect(md).toContain("+2.00 s");
  });

  it("formats plain text timeline and handles empty lists", () => {
    expect(formatBookmarkTimelineMarkdown([], META)).toContain("No visible bookmarks");
    expect(formatBookmarkTimelineText([], META)).toContain("No visible bookmarks");

    const txt = formatBookmarkTimelineText(
      [
        {
          entry: makeEntry(1, 1_700_000_000, "boot ok"),
          note: "app cold start",
          deltaFromPrevMs: null,
          deltaFromFirstMs: 0,
        },
      ],
      META
    );
    expect(txt).toContain("Note: app cold start");
    expect(txt).toContain("ΔPrev=BASE");
    expect(txt).toContain("boot ok");

    const truncMeta = { ...META, truncatedCount: 15 };
    expect(formatBookmarkTimelineMarkdown([], truncMeta)).toContain("15 truncated at export cap");
    expect(formatBookmarkTimelineText([], truncMeta)).toContain("15 truncated at export cap");
  });
});
