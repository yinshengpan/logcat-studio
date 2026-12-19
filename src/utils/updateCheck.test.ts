import { describe, expect, it } from "vitest";
import { compareVersions, parseLatestRelease, RELEASES_PAGE_URL } from "./updateCheck";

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

describe("parseLatestRelease", () => {
  it("parses a normal release", () => {
    expect(
      parseLatestRelease({
        tag_name: "v0.2.0",
        html_url: "https://github.com/yinshengpan/logcat-studio/releases/tag/v0.2.0",
      }),
    ).toEqual({
      version: "0.2.0",
      url: "https://github.com/yinshengpan/logcat-studio/releases/tag/v0.2.0",
    });
  });
  it("skips draft / prerelease / invalid data", () => {
    expect(parseLatestRelease({ tag_name: "v1.0.0", draft: true })).toBeNull();
    expect(parseLatestRelease({ tag_name: "v1.0.0", prerelease: true })).toBeNull();
    expect(parseLatestRelease({ tag_name: "nightly" })).toBeNull();
    expect(parseLatestRelease(null)).toBeNull();
  });
  it("falls back to releases page for foreign urls", () => {
    expect(parseLatestRelease({ tag_name: "v1.0.0", html_url: "https://evil.com/x" })?.url).toBe(
      RELEASES_PAGE_URL,
    );
  });
});
