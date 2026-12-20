import { describe, expect, it } from "vitest";
import { extractPackageHint, STACK_LINK_RE } from "./stackLink";

describe("stackLink utilities", () => {
  it("matches standard Java, Kotlin, and native source locations", () => {
    const line = "at com.example.ui.MainActivity.onCreate(MainActivity.kt:42)";
    expect(line.match(STACK_LINK_RE)).toEqual(["(MainActivity.kt:42)"]);
    expect(extractPackageHint(line.split(STACK_LINK_RE)[0])).toBe("com.example.ui");
  });

  it("extracts package hint from Kotlin inline/value-class mangled method names", () => {
    const prev = "    at com.example.domain.UserIdKt.format-impl";
    expect(extractPackageHint(prev)).toBe("com.example.domain");
  });

  it("handles inner classes and constructors", () => {
    expect(extractPackageHint("at com.acme.app.Foo$Bar.<init>")).toBe("com.acme.app");
    expect(extractPackageHint("plain text without stack")).toBeUndefined();
  });
});
