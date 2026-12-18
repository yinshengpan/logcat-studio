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
