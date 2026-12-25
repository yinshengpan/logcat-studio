import { describe, expect, it } from "vitest";
import { findSearchMatches, parseJsonView, tokenizeJson } from "./jsonHighlight";

describe("jsonHighlight", () => {
  it("parses valid JSON into pretty and minified forms and falls back on plain text", () => {
    const ok = parseJsonView('{"a":1,"b":[true,null]}');
    expect(ok.isValidJson).toBe(true);
    expect(ok.minified).toBe('{"a":1,"b":[true,null]}');
    expect(ok.pretty).toContain('\n  "a": 1');

    const plain = parseJsonView("not json {abc}");
    expect(plain.isValidJson).toBe(false);
    expect(plain.pretty).toBe("not json {abc}");
    expect(plain.minified).toBeNull();
  });

  it("tokenizes keys, strings, numbers, booleans, and null accurately", () => {
    const text = '{\n  "key": "val",\n  "n": -12.5,\n  "b": true,\n  "z": null\n}';
    const tokens = tokenizeJson(text);
    const pairs = tokens.map((t) => [t.kind, t.raw]);
    expect(pairs).toEqual([
      ["key", '"key":'],
      ["string", '"val"'],
      ["key", '"n":'],
      ["number", "-12.5"],
      ["key", '"b":'],
      ["boolean", "true"],
      ["key", '"z":'],
      ["null", "null"],
    ]);
  });

  it("finds case-insensitive non-overlapping search matches", () => {
    const matches = findSearchMatches("Hello hello HELLO", "hello");
    expect(matches).toEqual([
      { start: 0, end: 5 },
      { start: 6, end: 11 },
      { start: 12, end: 17 },
    ]);
    expect(findSearchMatches("abc", "   ")).toEqual([]);
  });
});
