/**
 * @file 日志内 HTTP/HTTPS 链接识别、尾部标点裁剪与区间合并单元测试
 */
import { describe, expect, it } from "vitest";
import {
  findInlineLinkRanges,
  findUrlRanges,
  trimTrailingUrlPunctuation,
} from "./urlLink";

describe("trimTrailingUrlPunctuation", () => {
  it("strips common trailing delimiters while keeping balanced parentheses", () => {
    expect(
      trimTrailingUrlPunctuation("https://images.tuyaeu.com/a/b.png,")
    ).toBe("https://images.tuyaeu.com/a/b.png");
    expect(
      trimTrailingUrlPunctuation("https://example.com/a.png).")
    ).toBe("https://example.com/a.png");
    expect(
      trimTrailingUrlPunctuation("https://en.wikipedia.org/wiki/Foo_(bar)")
    ).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
    expect(
      trimTrailingUrlPunctuation("https://en.wikipedia.org/wiki/Foo_(bar)),")
    ).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
    expect(trimTrailingUrlPunctuation("https://example.com/a]")).toBe(
      "https://example.com/a"
    );
    expect(trimTrailingUrlPunctuation("https://example.com/a}")).toBe(
      "https://example.com/a"
    );
    expect(trimTrailingUrlPunctuation("https://example.com/a。")).toBe(
      "https://example.com/a"
    );
  });
});

describe("findUrlRanges", () => {
  it("extracts URL from key=value log lines and skips non-URL prefixes", () => {
    const line =
      "iconInfo url=https://images.tuyaeu.com/smart/icon/bay17289578568037AkA/6038022cf613f34bda3a388ff90c8b8b.png, size=12";
    const ranges = findUrlRanges(line);
    expect(ranges).toHaveLength(1);
    expect(ranges[0].raw).toBe(
      "https://images.tuyaeu.com/smart/icon/bay17289578568037AkA/6038022cf613f34bda3a388ff90c8b8b.png"
    );
    expect(line.slice(ranges[0].start, ranges[0].end)).toBe(ranges[0].raw);
  });

  it("extracts URLs inside JSON strings without consuming closing quotes or escapes", () => {
    const jsonLine = '{"url":"https://example.com/a.png?x=1&y=2","next":"http://localhost:8080/#ok"}';
    const ranges = findUrlRanges(jsonLine);
    expect(ranges.map((r) => r.raw)).toEqual([
      "https://example.com/a.png?x=1&y=2",
      "http://localhost:8080/#ok",
    ]);
  });

  it("rejects empty hosts, userinfo spoofing, and respects maxMatches", () => {
    expect(findUrlRanges("plain log without protocol")).toEqual([]);
    expect(findUrlRanges("bad https:// and https:///path")).toEqual([]);
    expect(findUrlRanges("phish https://trusted.com@evil.com/a")).toEqual([]);
    const many = Array.from({ length: 10 }, (_, i) => `https://a.test/${i}`).join(" ");
    expect(findUrlRanges(many, 3)).toHaveLength(3);
  });
});

describe("findInlineLinkRanges", () => {
  it("merges URLs and stack links in order and prefers URL on overlap", () => {
    const line =
      "at com.demo.App.load(App.kt:12) url=https://example.com/a(Main.kt:1) done (Tail.kt:9)";
    const merged = findInlineLinkRanges(line, {
      enableUrls: true,
      enableStackLinks: true,
    });
    expect(merged.map((m) => [m.kind, m.raw])).toEqual([
      ["stack", "(App.kt:12)"],
      ["url", "https://example.com/a(Main.kt:1)"],
      ["stack", "(Tail.kt:9)"],
    ]);
    expect(merged[0].kind === "stack" && merged[0].packageHint).toBe("com.demo");
  });
});
