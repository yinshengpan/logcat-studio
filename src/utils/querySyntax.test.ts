import { describe, expect, it } from "vitest";
import { computeAutocomplete, tokenizeQueryForHighlight } from "./querySyntax";

describe("querySyntax", () => {
  const aliases = {
    mine: ["com.demo.app"],
    eu: ["com.demo.app.eu"],
    us: ["com.demo.app.us"],
  };

  it("highlights keys, modifiers, operators, and custom package aliases", () => {
    const tokens = tokenizeQueryForHighlight(
      '(package:eu | package:us) & -tag~:"^Http.*" level:error',
      aliases
    );
    expect(tokens.some((t) => t.kind === "alias" && t.text === "eu")).toBe(true);
    expect(tokens.some((t) => t.kind === "alias" && t.text === "us")).toBe(true);
    expect(tokens.some((t) => t.kind === "key" && t.text === "tag")).toBe(true);
    expect(tokens.some((t) => t.kind === "regex")).toBe(true);
    expect(tokens.some((t) => t.kind === "operator" && t.text === "|")).toBe(true);
  });

  it("suggests configured aliases for package: prefix", () => {
    const suggestions = {
      tags: ["OkHttp"],
      packages: ["com.demo.app.eu", "com.android.systemui"],
      processes: [],
    };
    const items = computeAutocomplete("package:e", 9, suggestions, aliases);
    expect(items[0].kind).toBe("alias");
    expect(items[0].label).toBe("eu");
    expect(items[0].detail).toContain("com.demo.app.eu");
  });
});

describe("querySyntax: pid / tid / buffer", () => {
  const suggestions = { tags: [], packages: [], processes: [] };

  it("highlights pid, tid, buffer and buf as keys", () => {
    for (const key of ["pid", "tid", "buffer", "buf"]) {
      const tokens = tokenizeQueryForHighlight(`${key}:1`, {});
      expect(tokens.some((t) => t.kind === "key" && t.text === key)).toBe(true);
    }
  });

  it("suggests the new keys when typing a key prefix", () => {
    const labels = computeAutocomplete("p", 1, suggestions, {}).map((i) => i.label);
    expect(labels).toContain("pid:");
    expect(computeAutocomplete("t", 1, suggestions, {}).map((i) => i.label)).toContain("tid:");
    expect(computeAutocomplete("b", 1, suggestions, {}).map((i) => i.label)).toContain("buffer:");
  });

  it("suggests log buffers for buffer: and buf:", () => {
    const all = computeAutocomplete("buffer:", 7, suggestions, {});
    expect(all.map((i) => i.label)).toEqual(["main", "system", "crash", "events", "radio"]);
    expect(all.every((i) => i.kind === "buffer")).toBe(true);

    const filtered = computeAutocomplete("buf:c", 5, suggestions, {});
    expect(filtered.map((i) => i.label)).toEqual(["crash"]);
  });

  it("supports negation with the new keys", () => {
    const items = computeAutocomplete("-buffer:r", 9, suggestions, {});
    expect(items.map((i) => i.label)).toEqual(["radio"]);
    expect(items[0].replaceStart).toBe("-buffer:".length);
  });
});
