import { describe, expect, it } from "vitest";
import { mergeMineAlias, shouldDetectMine } from "./aliases";

describe("mergeMineAlias", () => {
  it("adds detected ids to an empty mine alias", () => {
    expect(mergeMineAlias({}, ["com.demo.app"])).toEqual({ mine: ["com.demo.app"] });
  });

  it("keeps user entries and de-duplicates", () => {
    const prev = { mine: ["com.custom"], eu: ["com.demo.eu"] };
    const out = mergeMineAlias(prev, ["com.demo.app", "com.custom"]);
    expect(out.mine).toEqual(["com.custom", "com.demo.app"]);
    expect(out.eu).toEqual(["com.demo.eu"]);
  });

  it("returns the same object when nothing was detected", () => {
    const prev = { mine: ["x"] };
    expect(mergeMineAlias(prev, [])).toBe(prev);
  });

  it("does not mutate the previous aliases", () => {
    const prev = { mine: ["a"] };
    mergeMineAlias(prev, ["b"]);
    expect(prev.mine).toEqual(["a"]);
  });
});

describe("shouldDetectMine", () => {
  it("skips empty roots and already detected roots", () => {
    expect(shouldDetectMine("", null)).toBe(false);
    expect(shouldDetectMine("   ", null)).toBe(false);
    expect(shouldDetectMine("/p", "/p")).toBe(false);
  });

  it("runs for a new or changed root", () => {
    expect(shouldDetectMine("/p", null)).toBe(true);
    expect(shouldDetectMine("/q", "/p")).toBe(true);
  });
});
