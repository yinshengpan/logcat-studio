import { describe, expect, it } from "vitest";
import { compareVersions, releaseFromTag } from "./updateCheck";

describe("compareVersions", () => {
  it("compares numerically per segment", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("v1.0.0", "1.0.1")).toBeLessThan(0);
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
  });
  it("ignores pre-release suffix and invalid input", () => {
    expect(compareVersions("1.2.0-beta.1", "1.2.0")).toBe(0);
    expect(compareVersions("abc", "1.0.0")).toBe(0);
  });
});

describe("releaseFromTag", () => {
  it("builds version and url from a tag", () => {
    expect(releaseFromTag("v0.2.0")).toEqual({
      version: "0.2.0",
      url: "https://github.com/yinshengpan/logcat-studio/releases/tag/v0.2.0",
    });
  });
  it("rejects invalid tags", () => {
    expect(releaseFromTag("nightly")).toBeNull();
    expect(releaseFromTag(null)).toBeNull();
    expect(releaseFromTag("")).toBeNull();
  });
});
