import { describe, expect, it } from "vitest";
import type { FoldRule } from "../types";
import { dedupeFoldRules, foldRuleDedupKey, upsertFoldRule } from "./foldRules";

describe("foldRules deduplication", () => {
  it("computes case-insensitive keys for tag/message_contains and preserves case for regex", () => {
    expect(foldRuleDedupKey({ kind: "tag", pattern: "  OkHttp " })).toBe(
      foldRuleDedupKey({ kind: "tag", pattern: "okhttp" })
    );
    expect(foldRuleDedupKey({ kind: "message_contains", pattern: "FooBar" })).toBe(
      foldRuleDedupKey({ kind: "message_contains", pattern: "foobar" })
    );
    expect(foldRuleDedupKey({ kind: "regex", pattern: "\\d+" })).not.toBe(
      foldRuleDedupKey({ kind: "regex", pattern: "\\D+" })
    );
    expect(foldRuleDedupKey({ kind: "regex", pattern: "  ^Net  " })).toBe("regex:^Net");
  });

  it("deduplicates while preserving order, trimming patterns, and promoting enabled duplicates", () => {
    const input: FoldRule[] = [
      { id: "1", kind: "tag", pattern: "  Chatty ", enabled: false },
      { id: "2", kind: "tag", pattern: "   ", enabled: true },
      { id: "3", kind: "tag", pattern: "chatty", enabled: true },
      { id: "4", kind: "regex", pattern: "\\d+", enabled: true },
      { id: "5", kind: "regex", pattern: "\\D+", enabled: true },
      { id: "6", kind: "regex", pattern: "\\d+", enabled: false },
    ];
    expect(dedupeFoldRules(input)).toEqual([
      { id: "1", kind: "tag", pattern: "Chatty", enabled: true },
      { id: "4", kind: "regex", pattern: "\\d+", enabled: true },
      { id: "5", kind: "regex", pattern: "\\D+", enabled: true },
    ]);
  });

  it("upserts rules with added / enabled / exists statuses", () => {
    const base: FoldRule[] = [
      { id: "1", kind: "tag", pattern: "Sensor", enabled: false },
    ];
    const reEnabled = upsertFoldRule(base, {
      id: "2",
      kind: "tag",
      pattern: "sensor",
      enabled: true,
    });
    expect(reEnabled.status).toBe("enabled");
    expect(reEnabled.rules).toEqual([{ id: "1", kind: "tag", pattern: "Sensor", enabled: true }]);

    const dup = upsertFoldRule(reEnabled.rules, {
      id: "3",
      kind: "tag",
      pattern: " SENSOR ",
      enabled: true,
    });
    expect(dup.status).toBe("exists");
    expect(dup.rules).toBe(reEnabled.rules);

    const added = upsertFoldRule(reEnabled.rules, {
      id: "4",
      kind: "message_contains",
      pattern: " keepalive ",
      enabled: true,
    });
    expect(added.status).toBe("added");
    expect(added.rules).toHaveLength(2);
    expect(added.rules[1].pattern).toBe("keepalive");
  });
});
