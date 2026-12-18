import { describe, expect, it } from "vitest";
import {
  extractFirstJsonPayload,
  formatBytes,
  formatLogEntryAsText,
  levelShort,
  matchesFoldRules,
  padOrTruncate,
} from "./formatters";
import { FoldRule, LogEntry, STANDARD_FORMATTING } from "../types";

function entry(over: Partial<LogEntry> = {}): LogEntry {
  return {
    id: 1,
    entryType: "log",
    timestampSec: 1_700_000_000,
    timestampNanos: 0,
    pid: 10,
    tid: 11,
    level: "INFO",
    tag: "Net",
    packageName: "com.demo",
    processName: "com.demo",
    message: "hello",
    isCrash: false,
    isStacktrace: false,
    lineCount: 1,
    ...over,
  };
}

describe("formatters", () => {
  it("formats bytes with units", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.00 MB");
  });

  it("maps levels to a single letter", () => {
    expect(levelShort("WARN")).toBe("W");
    expect(levelShort("ASSERT")).toBe("A");
  });

  it("pads and truncates to a fixed width", () => {
    expect(padOrTruncate("ab", 4)).toBe("ab  ");
    expect(padOrTruncate("abcdef", 4)).toBe("abc…");
    expect(padOrTruncate("abcdef", 2)).toBe("ab");
  });

  it("extracts and pretty-prints the first JSON payload", () => {
    expect(extractFirstJsonPayload('resp: {"a":1,"b":[2]} tail')).toBe(
      JSON.stringify({ a: 1, b: [2] }, null, 2)
    );
    expect(extractFirstJsonPayload('x [1,2] y')).toBe(JSON.stringify([1, 2], null, 2));
    expect(extractFirstJsonPayload('braces in "{str}" only')).toBeNull();
    expect(extractFirstJsonPayload("no json here")).toBeNull();
    expect(extractFirstJsonPayload('{"broken": ')).toBeNull();
  });

  it("handles braces inside JSON strings", () => {
    const out = extractFirstJsonPayload('{"k":"a}b"}');
    expect(out).toBe(JSON.stringify({ k: "a}b" }, null, 2));
  });

  it("formats a log line according to formatting options", () => {
    const text = formatLogEntryAsText(entry(), {
      ...STANDARD_FORMATTING,
      showTimestamp: false,
      showPid: true,
      showTid: true,
      showTag: true,
      showPackage: false,
    });
    expect(text).toBe("10-11  Net  I  hello");
  });

  it("returns non-log entries verbatim", () => {
    expect(formatLogEntryAsText(entry({ entryType: "marker" as LogEntry["entryType"], message: "--- x ---" }), STANDARD_FORMATTING)).toBe("--- x ---");
  });
});

describe("matchesFoldRules", () => {
  const rule = (over: Partial<FoldRule>): FoldRule => ({
    id: "r",
    kind: "tag",
    pattern: "",
    enabled: true,
    ...over,
  });

  it("matches by tag, substring and regex", () => {
    expect(matchesFoldRules(entry(), [rule({ pattern: "net" })])).toBe("Tag: net");
    expect(matchesFoldRules(entry(), [rule({ kind: "message_contains", pattern: "ELL" })])).toBe("Contains: ELL");
    expect(matchesFoldRules(entry(), [rule({ kind: "regex", pattern: "^he.+o$" })])).toBe("Regex: ^he.+o$");
  });

  it("ignores disabled rules, empty patterns and invalid regex", () => {
    expect(matchesFoldRules(entry(), [rule({ pattern: "Net", enabled: false })])).toBeNull();
    expect(matchesFoldRules(entry(), [rule({ pattern: "  " })])).toBeNull();
    expect(matchesFoldRules(entry(), [rule({ kind: "regex", pattern: "(" })])).toBeNull();
  });
});
