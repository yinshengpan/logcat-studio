import { describe, expect, it } from "vitest";
import {
  collectPaneIds,
  pruneSplitTree,
  splitTreeInsert,
  splitTreeRemove,
  splitTreeUpdateRatio,
} from "./splitTree";
import { SplitNode } from "../types";

describe("splitTree helpers", () => {
  it("inserts, updates ratio, collects, and removes panes cleanly", () => {
    const root: SplitNode = { type: "leaf", paneId: "p1" };
    const h = splitTreeInsert(root, "p1", "p2", "horizontal");
    expect(h.type).toBe("split");
    if (h.type !== "split") return;
    expect(collectPaneIds(h)).toEqual(["p1", "p2"]);

    const v = splitTreeInsert(h, "p2", "p3", "vertical");
    expect(collectPaneIds(v)).toEqual(["p1", "p2", "p3"]);

    const resized = splitTreeUpdateRatio(v, h.id, 0.3);
    expect(resized.type === "split" ? resized.ratio : 0).toBe(0.3);

    const afterRemove = splitTreeRemove(resized, "p2");
    expect(afterRemove && collectPaneIds(afterRemove)).toEqual(["p1", "p3"]);

    const last = afterRemove ? splitTreeRemove(afterRemove, "p3") : null;
    expect(last).toEqual({ type: "leaf", paneId: "p1" });

    expect(splitTreeRemove(root, "p1")).toBeNull();
  });

  it("prunes missing leaf panes and lifts surviving subtrees", () => {
    const tree: SplitNode = {
      type: "split",
      id: "s1",
      direction: "horizontal",
      ratio: 0.5,
      first: { type: "leaf", paneId: "p1" },
      second: {
        type: "split",
        id: "s2",
        direction: "vertical",
        ratio: 0.5,
        first: { type: "leaf", paneId: "p2-missing" },
        second: { type: "leaf", paneId: "p3" },
      },
    };
    const pruned = pruneSplitTree(tree, new Set(["p1", "p3"]));
    expect(pruned).not.toBeNull();
    expect(pruned && collectPaneIds(pruned)).toEqual(["p1", "p3"]);

    const single = pruneSplitTree(tree, new Set(["p3"]));
    expect(single).toEqual({ type: "leaf", paneId: "p3" });

    expect(pruneSplitTree(tree, new Set(["other"]))).toBeNull();
  });
});
