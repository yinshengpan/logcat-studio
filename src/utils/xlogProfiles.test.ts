import { describe, expect, it } from "vitest";
import { maskPrivateKey, validateXlogProfileInput } from "./xlogProfiles";

describe("xlogProfiles", () => {
  const validKey = "a".repeat(64);

  it("rejects empty name and empty/whitespace privateKey", () => {
    expect(validateXlogProfileInput("", validKey)).toBe("empty_name");
    expect(validateXlogProfileInput("   ", validKey)).toBe("empty_name");
    expect(validateXlogProfileInput("Main App", "")).toBe("empty_key");
    expect(validateXlogProfileInput("Main App", "   ")).toBe("empty_key");
  });

  it("rejects invalid hex length or non-hex privateKey", () => {
    expect(validateXlogProfileInput("Main App", "abcd1234")).toBe("invalid_key_format");
    expect(validateXlogProfileInput("Main App", "z".repeat(64))).toBe("invalid_key_format");
    expect(validateXlogProfileInput("Main App", "a".repeat(63))).toBe("invalid_key_format");
    expect(validateXlogProfileInput("Main App", "a".repeat(65))).toBe("invalid_key_format");
  });

  it("accepts valid app name and 64-hex privateKey", () => {
    expect(validateXlogProfileInput("Main App (EU)", validKey)).toBeNull();
    expect(validateXlogProfileInput("  Prod  ", `  ${"0123456789abcdef".repeat(4)}  `)).toBeNull();
  });

  it("masks private key without exposing middle characters", () => {
    const key = "123456" + "a".repeat(52) + "fedcba";
    const masked = maskPrivateKey(key);
    expect(masked).toBe("123456••••••fedcba");
    expect(masked).not.toContain("aaaaaa");
    expect(maskPrivateKey("short")).toBe("••••••••");
  });

  it("rejects duplicate app names case-insensitively except when editing self", () => {
    const existing = [{ id: "app-1", name: "Main App", privateKey: validKey }];
    expect(validateXlogProfileInput("main app", validKey, existing, null)).toBe("duplicate_name");
    expect(validateXlogProfileInput("  MAIN APP  ", validKey, existing, "app-2")).toBe("duplicate_name");
    expect(validateXlogProfileInput("main app", validKey, existing, "app-1")).toBeNull();
    expect(validateXlogProfileInput("Other App", validKey, existing, null)).toBeNull();
  });
});
