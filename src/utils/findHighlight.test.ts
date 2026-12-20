import { describe, expect, it } from "vitest";
import { splitHighlightMatches } from "./findHighlight";

describe("splitHighlightMatches", () => {
  it("handles regex capturing groups without parity shifts or duplicated text", () => {
    const res = splitHighlightMatches("hello (foo) bar foo", /(foo|bar)/gi);
    expect(res).toEqual([
      { text: "hello (", matched: false },
      { text: "foo", matched: true },
      { text: ") ", matched: false },
      { text: "bar", matched: true },
      { text: " ", matched: false },
      { text: "foo", matched: true },
    ]);
    expect(res.map((s) => s.text).join("")).toBe("hello (foo) bar foo");
  });

  it("handles zero-length regex patterns safely without infinite loops", () => {
    expect(splitHighlightMatches("abc", /^/g)).toEqual([{ text: "abc", matched: false }]);
    expect(splitHighlightMatches("ab", /a*/g)).toEqual([
      { text: "a", matched: true },
      { text: "b", matched: false },
    ]);
  });

  it("caps match count on dense patterns", () => {
    const input = "a".repeat(50);
    const res = splitHighlightMatches(input, /a/g, 5);
    expect(res.filter((s) => s.matched)).toHaveLength(5);
    expect(res.map((s) => s.text).join("")).toBe(input);
  });
});
