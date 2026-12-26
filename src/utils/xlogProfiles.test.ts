/**
 * @file Xlog App 私钥校验、脱敏与旧版 localStorage 安全迁移单元测试
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { XlogAppProfile } from "../types";
import {
  clearLegacyXlogProfiles,
  extractLegacyXlogProfiles,
  loadAndMigrateXlogProfiles,
  maskPrivateKey,
  validateXlogProfileInput,
  XLOG_PROFILES_STORAGE_KEY,
} from "./xlogProfiles";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe("xlogProfiles", () => {
  const validKey = "a".repeat(64);

  beforeEach(() => {
    vi.stubGlobal("localStorage", createMemoryStorage());
  });

  it("rejects empty name and empty/whitespace privateKey when creating", () => {
    expect(validateXlogProfileInput("", validKey)).toBe("empty_name");
    expect(validateXlogProfileInput("   ", validKey)).toBe("empty_name");
    expect(validateXlogProfileInput("Main App", "")).toBe("empty_key");
    expect(validateXlogProfileInput("Main App", "   ")).toBe("empty_key");
  });

  it("allows blank privateKey when editing an existing profile to preserve stored key", () => {
    const existing: XlogAppProfile[] = [
      { id: "app-1", name: "Main App", keyPreview: maskPrivateKey(validKey), hasKey: true },
    ];
    expect(validateXlogProfileInput("Main App Renamed", "", existing, "app-1")).toBeNull();
    expect(validateXlogProfileInput("Main App Renamed", "bad", existing, "app-1")).toBe(
      "invalid_key_format"
    );
    expect(validateXlogProfileInput("Main App Renamed", validKey, existing, "app-1")).toBeNull();
  });

  it("rejects invalid hex length or non-hex privateKey", () => {
    expect(validateXlogProfileInput("Main App", "abcd1234")).toBe("invalid_key_format");
    expect(validateXlogProfileInput("Main App", "z".repeat(64))).toBe("invalid_key_format");
    expect(validateXlogProfileInput("Main App", "a".repeat(63))).toBe("invalid_key_format");
    expect(validateXlogProfileInput("Main App", "a".repeat(65))).toBe("invalid_key_format");
  });

  it("masks private key without exposing middle characters", () => {
    const key = "123456" + "a".repeat(52) + "fedcba";
    const masked = maskPrivateKey(key);
    expect(masked).toBe("123456••••••fedcba");
    expect(masked).not.toContain("aaaaaa");
    expect(maskPrivateKey("short")).toBe("••••••••");
  });

  it("rejects duplicate app names case-insensitively except when editing self", () => {
    const existing: XlogAppProfile[] = [
      { id: "app-1", name: "Main App", keyPreview: maskPrivateKey(validKey), hasKey: true },
    ];
    expect(validateXlogProfileInput("main app", validKey, existing, null)).toBe("duplicate_name");
    expect(validateXlogProfileInput("  MAIN APP  ", validKey, existing, "app-2")).toBe(
      "duplicate_name"
    );
    expect(validateXlogProfileInput("main app", validKey, existing, "app-1")).toBeNull();
    expect(validateXlogProfileInput("Other App", validKey, existing, null)).toBeNull();
  });

  it("migrates legacy plaintext profiles to backend vault and wipes localStorage", async () => {
    localStorage.setItem(
      XLOG_PROFILES_STORAGE_KEY,
      JSON.stringify([
        { id: "legacy-1", name: "Prod", privateKey: validKey },
        { id: "", name: "Invalid", privateKey: validKey },
      ])
    );

    expect(extractLegacyXlogProfiles()).toHaveLength(1);

    const migrateMock = vi.fn(async () => [
      { id: "legacy-1", name: "Prod", keyPreview: maskPrivateKey(validKey), hasKey: true },
    ]);
    const listMock = vi.fn(async () => []);

    const profiles = await loadAndMigrateXlogProfiles(migrateMock, listMock);
    expect(migrateMock).toHaveBeenCalledTimes(1);
    expect(listMock).not.toHaveBeenCalled();
    expect(profiles).toHaveLength(1);
    expect(profiles[0].keyPreview).toBe(maskPrivateKey(validKey));
    // 明文私钥必须已从 localStorage 彻底清除
    expect(localStorage.getItem(XLOG_PROFILES_STORAGE_KEY)).toBeNull();
    clearLegacyXlogProfiles();
  });

  it("keeps legacy localStorage intact if backend migration fails so user does not lose keys", async () => {
    localStorage.setItem(
      XLOG_PROFILES_STORAGE_KEY,
      JSON.stringify([{ id: "legacy-1", name: "Prod", privateKey: validKey }])
    );

    const migrateMock = vi.fn(async () => {
      throw new Error("disk full");
    });
    const listMock = vi.fn(async () => []);

    await expect(loadAndMigrateXlogProfiles(migrateMock, listMock)).rejects.toThrow("disk full");
    expect(localStorage.getItem(XLOG_PROFILES_STORAGE_KEY)).not.toBeNull();
  });

  it("coalesces concurrent StrictMode loadAndMigrateXlogProfiles calls into a single migration IPC", async () => {
    localStorage.setItem(
      XLOG_PROFILES_STORAGE_KEY,
      JSON.stringify([{ id: "legacy-1", name: "Prod", privateKey: validKey }])
    );

    let resolveMigrate!: (v: XlogAppProfile[]) => void;
    const migrateMock = vi.fn(
      () =>
        new Promise<XlogAppProfile[]>((resolve) => {
          resolveMigrate = resolve;
        })
    );
    const listMock = vi.fn(async () => []);

    const p1 = loadAndMigrateXlogProfiles(migrateMock, listMock);
    const p2 = loadAndMigrateXlogProfiles(migrateMock, listMock);
    expect(migrateMock).toHaveBeenCalledTimes(1);

    resolveMigrate([
      { id: "legacy-1", name: "Prod", keyPreview: maskPrivateKey(validKey), hasKey: true },
    ]);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(localStorage.getItem(XLOG_PROFILES_STORAGE_KEY)).toBeNull();
  });
});
