/**
 * @file 独立工具窗口环境偏好读取与快捷键守卫单元测试
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  readToolWindowPrefs,
  shouldTriggerToolWindowClose,
  WORKSPACE_STORAGE_KEY,
} from "./useToolWindowEnv";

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

describe("readToolWindowPrefs", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createMemoryStorage());
  });

  it("clamps fontSize to 10-22, deduplicates non-wildcard alias packages, and preserves unbound shortcuts", () => {
    localStorage.setItem(
      WORKSPACE_STORAGE_KEY,
      JSON.stringify({
        settings: {
          themeMode: "dark",
          language: "zh",
          fontSize: 48,
          keymap: { closePaneOrTab: "" },
        },
        aliases: {
          mine: ["com.demo.b", "com.demo.*", "com.demo.a", "com.demo.a"],
          extra: ["com.other.app", "  "],
        },
      })
    );

    const prefs = readToolWindowPrefs();
    expect(prefs.themeMode).toBe("dark");
    expect(prefs.language).toBe("zh");
    expect(prefs.fontSize).toBe(22);
    expect(prefs.keymap.closePaneOrTab).toBe("");
    expect(prefs.aliasPackages).toEqual(["com.demo.a", "com.demo.b", "com.other.app"]);

    localStorage.setItem(
      WORKSPACE_STORAGE_KEY,
      JSON.stringify({ settings: { fontSize: 4 } })
    );
    expect(readToolWindowPrefs().fontSize).toBe(10);
  });

  it("falls back safely on corrupted localStorage JSON", () => {
    localStorage.setItem(WORKSPACE_STORAGE_KEY, "{broken json");
    const prefs = readToolWindowPrefs();
    expect(prefs.themeMode).toBe("system");
    expect(prefs.language).toBe("auto");
    expect(prefs.fontSize).toBe(12);
    expect(prefs.aliasPackages).toEqual([]);
  });
});

describe("shouldTriggerToolWindowClose", () => {
  const baseEv = {
    key: "w",
    code: "KeyW",
    metaKey: false,
    ctrlKey: true,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 87,
  };

  it("respects unbound shortcut, IME composing, open modal, and AltGr/Option inside editable inputs", () => {
    expect(
      shouldTriggerToolWindowClose({
        event: baseEv,
        closeBinding: "",
        isEditable: false,
        hasOpenModal: false,
        isMac: false,
      })
    ).toBe(false);

    expect(
      shouldTriggerToolWindowClose({
        event: { ...baseEv, isComposing: true },
        closeBinding: "Mod+W",
        isEditable: false,
        hasOpenModal: false,
        isMac: false,
      })
    ).toBe(false);

    expect(
      shouldTriggerToolWindowClose({
        event: baseEv,
        closeBinding: "Mod+W",
        isEditable: false,
        hasOpenModal: true,
        isMac: false,
      })
    ).toBe(false);

    // Windows AltGr (Ctrl+Alt+Key) 在输入框内不得误触发关窗
    expect(
      shouldTriggerToolWindowClose({
        event: {
          ...baseEv,
          altKey: true,
          getModifierState: (k: string) => k === "AltGraph",
        },
        closeBinding: "Ctrl+Alt+W",
        isEditable: true,
        hasOpenModal: false,
        isMac: false,
      })
    ).toBe(false);

    // macOS Option+W 在输入框内不得误触发关窗
    expect(
      shouldTriggerToolWindowClose({
        event: { ...baseEv, ctrlKey: false, altKey: true },
        closeBinding: "Alt+W",
        isEditable: true,
        hasOpenModal: false,
        isMac: true,
      })
    ).toBe(false);
  });
});
