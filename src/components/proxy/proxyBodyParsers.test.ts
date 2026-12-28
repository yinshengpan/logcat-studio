/**
 * @file 网络抓包 Body 解析与格式化核心工具单元测试
 */
import { describe, expect, it } from "vitest";
import {
  deepUnescapeJson,
  formatXmlHtml,
  hasUrlEncodedSequences,
  isFormUrlEncodedCandidate,
  isSvgCandidate,
  isXmlOrHtmlCandidate,
  parseFormUrlEncoded,
  safeUrlDecode,
  splitCodeTokensByLine,
  suggestBodyFileName,
  tokenizeXmlHtml,
  unwrapJsonp,
} from "./proxyBodyParsers";

describe("proxyBodyParsers", () => {
  it("decodes valid percent-encoded text and keeps malformed sequences intact", () => {
    expect(safeUrlDecode("Asia%2FShanghai", true)).toBe("Asia/Shanghai");
    expect(safeUrlDecode("hello+world+%E4%B8%AD%E6%96%87", true)).toBe("hello world 中文");
    expect(safeUrlDecode("bad%ZZvalue%20ok")).toBe("bad%ZZvalue ok");
    expect(hasUrlEncodedSequences("a=%7B%22k%22%3A1%7D")).toBe(true);
    expect(hasUrlEncodedSequences("plain=100%")).toBe(false);
  });

  it("parses x-www-form-urlencoded payloads and detects embedded JSON", () => {
    const inner = JSON.stringify({
      brand: "google",
      miniappVersion: JSON.stringify({ AIKit: "2.1.9", BaseKit: "3.40.11" }),
    });
    const raw = `appVersion=1.0.2&a=smartlife.m.miniprogram&bizData=${encodeURIComponent(inner)}`;

    expect(isFormUrlEncodedCandidate(raw, "application/x-www-form-urlencoded")).toBe(true);
    expect(isFormUrlEncodedCandidate('{"a":1}', "application/json")).toBe(false);

    const fields = parseFormUrlEncoded(raw);
    expect(fields).toHaveLength(3);
    expect(fields[0]).toMatchObject({ key: "appVersion", value: "1.0.2", embeddedJson: null });
    expect(fields[2].key).toBe("bizData");
    expect(fields[2].embeddedJson).not.toBeNull();
    expect(fields[2].embeddedJson?.isArray).toBe(false);
    expect(fields[2].embeddedJson?.itemCount).toBe(2);

    const expanded = deepUnescapeJson(fields[2].embeddedJson!.parsed);
    expect(expanded.unescapedCount).toBe(1);
    expect(expanded.value).toEqual({
      brand: "google",
      miniappVersion: { AIKit: "2.1.9", BaseKit: "3.40.11" },
    });
  });

  it("recursively unescapes nested JSON strings without altering primitives or exceeding limits", () => {
    const input = {
      countStr: "123",
      boolStr: "true",
      level1: JSON.stringify({
        level2: JSON.stringify([1, 2, 3]),
      }),
    };
    const res = deepUnescapeJson(input);
    expect(res.unescapedCount).toBe(2);
    expect(res.value).toEqual({
      countStr: "123",
      boolStr: "true",
      level1: { level2: [1, 2, 3] },
    });

    const limited = deepUnescapeJson(input, { maxDepth: 1 });
    expect(limited.unescapedCount).toBe(1);
    expect(
      (limited.value as { level1: { level2: unknown } }).level1.level2
    ).toBe("[1,2,3]");
  });

  it("unwraps valid JSONP callbacks and rejects non-JSONP inputs", () => {
    const p1 = unwrapJsonp('/**/jQuery.cb1({"ok":true,"n":1});');
    expect(p1).toEqual({
      callback: "jQuery.cb1",
      jsonText: '{"ok":true,"n":1}',
      parsed: { ok: true, n: 1 },
    });
    expect(unwrapJsonp('cb([1,2])')?.parsed).toEqual([1, 2]);
    expect(unwrapJsonp("function foo() { return 1; }")).toBeNull();
    expect(unwrapJsonp('cb("not-an-object")')).toBeNull();
  });

  it("formats and tokenizes XML/HTML/SVG with multiline comment support", () => {
    const xml = '<root><!--hi--><item id="1">val</item><br/><empty/></root>';
    expect(isXmlOrHtmlCandidate(xml, "application/xml")).toBe(true);
    expect(isSvgCandidate('<svg xmlns="http://www.w3.org/2000/svg"></svg>', null)).toBe(true);

    const formatted = formatXmlHtml(xml);
    expect(formatted).toBe(
      [
        "<root>",
        "  <!--hi-->",
        '  <item id="1">val</item>',
        "  <br/>",
        "  <empty/>",
        "</root>",
      ].join("\n")
    );

    const multi = "<root>\n<!-- line1\nline2 -->\n</root>";
    const tokens = tokenizeXmlHtml(multi);
    const lines = splitCodeTokensByLine(multi, tokens);
    expect(lines).toHaveLength(4);
    expect(lines[1].tokens.some((tk) => tk.kind === "comment")).toBe(true);
    expect(lines[2].tokens.some((tk) => tk.kind === "comment")).toBe(true);
    expect(lines[2].lineStart).toBe(multi.indexOf("line2"));
  });

  it("suggests sensible export filenames based on MIME and kind", () => {
    expect(suggestBodyFileName(12, "response", "application/json", "json")).toEqual({
      filename: "flow-12-response.json",
      ext: "json",
      filterName: "JSON",
    });
    expect(suggestBodyFileName(7, "response", "image/svg+xml", "text")).toEqual({
      filename: "flow-7-response.svg",
      ext: "svg",
      filterName: "SVG Image",
    });
    expect(suggestBodyFileName(3, "request", "application/octet-stream", "binary")).toEqual({
      filename: "flow-3-request.bin",
      ext: "bin",
      filterName: "Binary File",
    });
  });
});
