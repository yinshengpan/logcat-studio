import { describe, expect, it } from "vitest";
import { parseTooltipContent } from "../components/GlobalTooltip";
import {
  DEFAULT_KEYMAP,
  eventToShortcutBinding,
  findShortcutConflict,
  formatShortcutCaps,
  formatShortcutForTooltip,
  isValidShortcutBinding,
  matchesShortcut,
  normalizeShortcutString,
  resolveKeymap,
  SHORTCUT_ACTION_IDS,
  withShortcutTooltip,
} from "./keymap";

describe("keymap engine", () => {
  it("normalizes aliases, modifier ordering, and empty string", () => {
    expect(normalizeShortcutString("")).toBe("");
    expect(normalizeShortcutString("shift+cmd+d")).toBe("Mod+Shift+D");
    expect(normalizeShortcutString("Option+/")).toBe("Alt+/");
    expect(normalizeShortcutString("Ctrl+Space")).toBe("Ctrl+Space");
    expect(normalizeShortcutString("Cmd++")).toBe("Mod+=");
    expect(normalizeShortcutString("F8")).toBe("F8");
    expect(normalizeShortcutString("a")).toBeNull();
    expect(normalizeShortcutString("Shift+K")).toBeNull();
    expect(normalizeShortcutString("Shift+Enter")).toBeNull();
    expect(normalizeShortcutString("Escape")).toBeNull();
    expect(normalizeShortcutString("F5")).toBeNull();
    expect(normalizeShortcutString("Mod+Q", true)).toBeNull();
    expect(normalizeShortcutString("Ctrl+Q", true)).toBeNull();
    expect(normalizeShortcutString("Mod+H", true)).toBeNull();
    expect(normalizeShortcutString("Mod+M", true)).toBeNull();
    expect(normalizeShortcutString("Mod+Alt+H", true)).toBeNull();
    expect(normalizeShortcutString("Alt+F4", true)).toBe("Alt+F4");
    // Windows 下不误封 Ctrl+H / Ctrl+M，仅保留系统不可拦截的 Alt+F4
    expect(normalizeShortcutString("Mod+H", false)).toBe("Mod+H");
    expect(normalizeShortcutString("Mod+M", false)).toBe("Mod+M");
    expect(normalizeShortcutString("Alt+F4", false)).toBeNull();
    expect(isValidShortcutBinding("Mod+K")).toBe(true);
    expect(isValidShortcutBinding("")).toBe(true);
    expect(isValidShortcutBinding("K")).toBe(false);
    expect(isValidShortcutBinding("Shift+K")).toBe(false);
  });

  it("resolves overrides while preserving disabled actions and dropping invalid entries", () => {
    const resolved = resolveKeymap({
      newTab: "shift+cmd+n",
      clearLogcat: "",
      openSettings: "Escape",
    });
    expect(resolved.newTab).toBe("Mod+Shift+N");
    expect(resolved.clearLogcat).toBe("");
    expect(resolved.openSettings).toBe(DEFAULT_KEYMAP.openSettings);
  });

  it("matches events across macOS and Windows including Option+/ and Mod+= with +", () => {
    // macOS: Cmd+D matches Mod+D, Ctrl+D does not
    expect(
      matchesShortcut(
        { key: "d", code: "KeyD", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
        "Mod+D",
        true
      )
    ).toBe(true);
    expect(
      matchesShortcut(
        { key: "d", code: "KeyD", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        "Mod+D",
        true
      )
    ).toBe(false);

    // macOS: Option+/ outputs "÷" in e.key, must still match via e.code === "Slash"
    expect(
      matchesShortcut(
        { key: "÷", code: "Slash", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
        "Alt+/",
        true
      )
    ).toBe(true);

    // Zoom in: Mod+= matches both Cmd+= and Cmd+Shift++
    expect(
      matchesShortcut(
        { key: "=", code: "Equal", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
        "Mod+=",
        true
      )
    ).toBe(true);
    expect(
      matchesShortcut(
        { key: "+", code: "Equal", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
        "Mod+=",
        true
      )
    ).toBe(true);

    // Windows: Ctrl and Mod are equivalent
    expect(
      matchesShortcut(
        { key: " ", code: "Space", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        "Ctrl+Space",
        false
      )
    ).toBe(true);
    expect(
      matchesShortcut(
        { key: " ", code: "Space", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        "Mod+Space",
        false
      )
    ).toBe(true);
  });

  it("captures keyboard events into canonical bindings and rejects reserved/bare keys", () => {
    expect(
      eventToShortcutBinding(
        { key: "÷", code: "Slash", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
        true
      )
    ).toEqual({ binding: "Alt+/" });

    expect(
      eventToShortcutBinding(
        { key: "Shift", code: "ShiftLeft", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true },
        true
      )
    ).toEqual({ binding: null });

    expect(
      eventToShortcutBinding(
        { key: "k", code: "KeyK", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
        true
      )
    ).toEqual({ binding: null, reason: "modifier" });

    // 纯 Shift 组合不得抢占文本框输入与查找栏上一项
    expect(
      eventToShortcutBinding(
        { key: "K", code: "KeyK", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true },
        true
      )
    ).toEqual({ binding: null, reason: "modifier" });
    expect(
      eventToShortcutBinding(
        { key: "Enter", code: "Enter", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true },
        false
      )
    ).toEqual({ binding: null, reason: "modifier" });

    // 保留键按平台对称判定：Windows 允许 Ctrl+H/M 但拒绝 Alt+F4；macOS 拒绝 Mod+H/M/Alt+H 与 Ctrl+Q
    expect(
      eventToShortcutBinding(
        { key: "h", code: "KeyH", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        false
      )
    ).toEqual({ binding: "Mod+H" });
    expect(
      eventToShortcutBinding(
        { key: "F4", code: "F4", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
        false
      )
    ).toEqual({ binding: null, reason: "reserved" });
    expect(
      eventToShortcutBinding(
        { key: "h", code: "KeyH", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false },
        true
      )
    ).toEqual({ binding: null, reason: "reserved" });
    expect(
      eventToShortcutBinding(
        { key: "q", code: "KeyQ", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        true
      )
    ).toEqual({ binding: null, reason: "reserved" });

    expect(
      eventToShortcutBinding(
        { key: "q", code: "KeyQ", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
        true
      )
    ).toEqual({ binding: null, reason: "reserved" });

    expect(
      eventToShortcutBinding(
        { key: "d", code: "KeyD", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
        false
      )
    ).toEqual({ binding: "Mod+Shift+D" });

    // 国际键盘布局：法语 AZERTY Ctrl+Z（物理 KeyW）不得误匹配 Mod+W；德语 QWERTZ Ctrl+-（物理 Slash）应匹配 Mod+-
    expect(
      matchesShortcut(
        { key: "z", code: "KeyW", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        "Mod+W",
        false
      )
    ).toBe(false);
    expect(
      matchesShortcut(
        { key: "-", code: "Slash", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        "Mod+-",
        false
      )
    ).toBe(true);
    // macOS Option+/ 输出 ÷ 时回退物理 code；非拉丁西里尔布局 Ctrl+Ф 回退 KeyA
    expect(
      matchesShortcut(
        { key: "÷", code: "Slash", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
        "Alt+/",
        true
      )
    ).toBe(true);
    expect(
      matchesShortcut(
        { key: "ф", code: "KeyA", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        "Mod+A",
        false
      )
    ).toBe(true);
  });

  it("detects conflicts with platform-aware Ctrl/Mod equivalence", () => {
    const macConflict = findShortcutConflict(DEFAULT_KEYMAP, "newTab", "Ctrl+Space", true);
    expect(macConflict).toBe("triggerAutocomplete");
    expect(findShortcutConflict(DEFAULT_KEYMAP, "newTab", "Mod+Space", true)).toBeNull();
    expect(findShortcutConflict(DEFAULT_KEYMAP, "newTab", "Mod+Space", false)).toBe(
      "triggerAutocomplete"
    );
    expect(findShortcutConflict(DEFAULT_KEYMAP, "newTab", DEFAULT_KEYMAP.newTab, true)).toBeNull();
  });

  it("formats keycaps and tooltip suffixes compatible with GlobalTooltip.parseTooltipContent", () => {
    expect(formatShortcutCaps("Mod+Shift+D", true)).toEqual(["⌘", "⇧", "D"]);
    expect(formatShortcutCaps("Mod+Shift+D", false)).toEqual(["Ctrl", "Shift", "D"]);
    expect(formatShortcutCaps("Mod+=", true)).toEqual(["⌘", "+"]);
    expect(formatShortcutCaps("", true)).toEqual([]);

    for (const id of SHORTCUT_ACTION_IDS) {
      for (const isMac of [true, false]) {
        const binding = DEFAULT_KEYMAP[id];
        const formatted = formatShortcutForTooltip(binding, isMac);
        const tooltip = withShortcutTooltip("Action", binding, isMac);
        const parsed = parseTooltipContent(tooltip);
        expect(parsed.label).toBe("Action");
        expect(parsed.shortcut).toBe(formatted);
      }
    }
    for (const punctBinding of ["Mod+[", "Mod+]", "Mod+;", "Mod+'", "Mod+\\", "Mod+`"]) {
      const tooltip = withShortcutTooltip("Custom", punctBinding, true);
      const parsed = parseTooltipContent(tooltip);
      expect(parsed.label).toBe("Custom");
      expect(parsed.shortcut).toBe(formatShortcutForTooltip(punctBinding, true));
    }
    expect(withShortcutTooltip("Action", "", true)).toBe("Action");
  });
});
