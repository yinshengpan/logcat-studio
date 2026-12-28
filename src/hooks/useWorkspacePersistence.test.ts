/**
 * @file 工作区持久化反序列化防卫单元测试。
 * 验证损坏的 localStorage 字段不会导致首帧崩溃，并保证数值边界与跨版本迁移语义稳定。
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, STANDARD_FORMATTING } from "../types";
import { sanitizePersistedPane, sanitizePersistedSettings } from "./useWorkspacePersistence";

describe("sanitizePersistedPane", () => {
  it("sanitizes corrupted primitive fields and resets transient runtime state", () => {
    const pane = sanitizePersistedPane("pane-1", {
      id: 123,
      deviceSerial: null,
      query: null,
      caseSensitive: "yes",
      autoScroll: "invalid",
      isPaused: true,
      pausedMaxId: 999,
      minEntryId: 500,
      findOpen: 1,
      findQuery: 42,
      formatting: {
        preset: "custom",
        tagWidth: 9999,
        packageWidth: -5,
        timestampFormat: "broken",
        softWrap: true,
      },
    });
    expect(pane).not.toBeNull();
    expect(pane!.id).toBe("pane-1");
    expect(pane!.deviceSerial).toBe("");
    expect(pane!.query).toBe("");
    expect(pane!.autoScroll).toBe(true);
    expect(pane!.isPaused).toBe(false);
    expect(pane!.pausedMaxId).toBeNull();
    expect(pane!.minEntryId).toBe(0);
    expect(pane!.findQuery).toBe("");
    expect(pane!.formatting.tagWidth).toBe(60);
    expect(pane!.formatting.packageWidth).toBe(10);
    expect(pane!.formatting.timestampFormat).toBe(STANDARD_FORMATTING.timestampFormat);
    expect(pane!.formatting.softWrap).toBe(true);

    const widePkgPane = sanitizePersistedPane("p-wide", {
      formatting: { preset: "custom", packageWidth: 75 },
    });
    expect(widePkgPane!.formatting.packageWidth).toBe(75);
  });

  it("returns null for non-object payloads", () => {
    expect(sanitizePersistedPane("p", null)).toBeNull();
    expect(sanitizePersistedPane("p", "corrupt")).toBeNull();
  });

  it("forces showDeltaTime=false when restoring compact preset", () => {
    const pane = sanitizePersistedPane("p-compact", {
      formatting: {
        preset: "compact",
        showDeltaTime: true,
      },
    });
    expect(pane).not.toBeNull();
    expect(pane!.formatting.preset).toBe("compact");
    expect(pane!.formatting.showDeltaTime).toBe(false);
  });
});

describe("sanitizePersistedSettings", () => {
  it("clamps numeric bounds, rejects invalid enums, and migrates v1 clearDeviceOnClear", () => {
    const res = sanitizePersistedSettings({
      settingsVersion: 1,
      themeMode: "neon",
      language: "jp",
      fontSize: 999,
      maxBufferMb: 0,
      recordBitRateMb: -10,
      buffers: ["", 123, null],
      clearDeviceOnClear: false,
      darkColors: {
        ERROR: { fg: 42, badgeBg: "#111111", badgeFg: "#ffffff" },
        WARN: { fg: "#ffaa00", badgeBg: "#222222", badgeFg: "#000000" },
      },
    });
    expect(res.themeMode).toBe(DEFAULT_SETTINGS.themeMode);
    expect(res.language).toBe(DEFAULT_SETTINGS.language);
    expect(res.fontSize).toBe(22);
    expect(res.maxBufferMb).toBe(1);
    expect(res.recordBitRateMb).toBe(1);
    expect(res.buffers).toEqual(DEFAULT_SETTINGS.buffers);
    expect(res.clearDeviceOnClear).toBe(true);
    expect(res.settingsVersion).toBe(3);
    expect(res.darkColors.ERROR.fg).toBe(DEFAULT_SETTINGS.darkColors.ERROR.fg);
    expect(res.darkColors.WARN.fg).toBe("#ffaa00");
  });

  it("preserves explicit v2 clearDeviceOnClear=false during v2 -> v3 migration", () => {
    const res = sanitizePersistedSettings({
      settingsVersion: 2,
      clearDeviceOnClear: false,
      defaultNewTabQuery: "package:mine",
      jadxPath: "/opt/homebrew/bin/jadx",
    });
    expect(res.settingsVersion).toBe(3);
    expect(res.clearDeviceOnClear).toBe(false);
    expect(res.defaultNewTabQuery).toBe("package:mine");
    expect(res.jadxPath).toBe("/opt/homebrew/bin/jadx");
  });

  it("falls back non-string jadxPath to empty string", () => {
    const res = sanitizePersistedSettings({ jadxPath: 12345 });
    expect(res.jadxPath).toBe("");
  });
});
