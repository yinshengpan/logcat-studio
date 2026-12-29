import { describe, expect, it } from "vitest";
import { normalizeTraySettings, sanitizeImportedConfig } from "./configBackup";

describe("sanitizeImportedConfig", () => {
  it("strips local paths and externalEditorCmd while keeping safe settings", () => {
    const out = sanitizeImportedConfig({
      settings: {
        themeMode: "dark",
        fontSize: 99,
        maxBufferMb: 0,
        buffers: ["main", "invalid_buf", "crash"],
        recordSize: "bad;size",
        iosEnabled: false,
        adbPath: "/evil/adb",
        projectRoot: "/someone/else/repo",
        mappingPath: "/tmp/mapping.txt",
        jadxPath: "/tmp/jadx",
        iosDdiDir: "/tmp/ios-ddi",
        externalEditorCmd: "sh -c 'whoami'",
        darkColors: null,
      },
    });
    expect(out.settings?.themeMode).toBe("dark");
    expect(out.settings?.fontSize).toBe(22);
    expect(out.settings?.maxBufferMb).toBe(1);
    expect(out.settings?.buffers).toEqual(["main", "crash"]);
    expect(out.settings?.recordSize).toBeUndefined();
    expect(out.settings?.iosEnabled).toBe(false);
    expect(out.settings?.darkColors).toBeUndefined();
    expect("adbPath" in (out.settings ?? {})).toBe(false);
    expect("externalEditorCmd" in (out.settings ?? {})).toBe(false);
    expect(out.skippedSensitiveKeys).toEqual([
      "adbPath",
      "projectRoot",
      "mappingPath",
      "jadxPath",
      "iosDdiDir",
      "externalEditorCmd",
    ]);
  });

  it("filters invalid rules, aliases, and favorites", () => {
    const out = sanitizeImportedConfig({
      aliases: {
        mine: ["com.demo.app", 123],
        "bad alias!": ["com.x"],
      },
      foldRules: [
        { id: "1", kind: "tag", pattern: "Chatty", enabled: true },
        { id: "2", kind: "unknown", pattern: "X", enabled: true },
      ],
      highlightRules: [
        { id: "h1", kind: "message_contains", pattern: "PAY", bgColor: "#ff0000", enabled: true },
        { id: "h2", kind: "tag", pattern: "Net", bgColor: "javascript:alert(1)", enabled: true },
      ],
      favorites: [{ query: "level:error" }, { bad: true }],
    });
    expect(out.aliases).toEqual({ mine: ["com.demo.app"] });
    expect(out.foldRules).toHaveLength(1);
    expect(out.highlightRules?.[0].bgColor).toBe("#ff0000");
    expect(out.highlightRules?.[1].bgColor).toBe("#3b82f6");
    expect(out.favorites).toHaveLength(1);
  });

  it("sanitizes settings.keymap by normalizing valid bindings and dropping invalid entries", () => {
    const out = sanitizeImportedConfig({
      settings: {
        keymap: {
          newTab: "shift+cmd+n",
          clearLogcat: "",
          openSettings: "Escape",
          unknownAction: "Mod+K",
          findInPane: 123,
        },
      },
    });
    expect(out.settings?.keymap).toEqual({
      newTab: "Mod+Shift+N",
      clearLogcat: "",
    });
  });

  it("ignores non-boolean iosEnabled values", () => {
    const out = sanitizeImportedConfig({
      settings: {
        iosEnabled: "false",
        recordIosAudio: "true",
      },
    });
    expect("iosEnabled" in (out.settings ?? {})).toBe(false);
    expect("recordIosAudio" in (out.settings ?? {})).toBe(false);

    const valid = sanitizeImportedConfig({
      settings: {
        recordIosAudio: true,
      },
    });
    expect(valid.settings?.recordIosAudio).toBe(true);
  });

  it("deduplicates fold rules case-insensitively for tag/contains and promotes enabled duplicates", () => {
    const out = sanitizeImportedConfig({
      foldRules: [
        { id: "1", kind: "tag", pattern: "  OkHttp ", enabled: false },
        { id: "2", kind: "tag", pattern: "okhttp", enabled: true },
        { id: "3", kind: "message_contains", pattern: "ping", enabled: true },
        { id: "4", kind: "message_contains", pattern: "PING", enabled: true },
        { id: "5", kind: "regex", pattern: "\\d+", enabled: true },
        { id: "6", kind: "regex", pattern: "\\D+", enabled: true },
      ],
    });
    expect(out.foldRules).toEqual([
      { id: "1", kind: "tag", pattern: "OkHttp", enabled: true },
      { id: "3", kind: "message_contains", pattern: "ping", enabled: true },
      { id: "5", kind: "regex", pattern: "\\d+", enabled: true },
      { id: "6", kind: "regex", pattern: "\\D+", enabled: true },
    ]);
  });

  it("preserves valid Rust fold regex syntax and rejects lookaround during sanitization", () => {
    const out = sanitizeImportedConfig({
      foldRules: [
        { id: "r1", kind: "regex", pattern: "(?-i)Foo", enabled: true },
        { id: "r2", kind: "regex", pattern: "(?P<tag>\\w+)", enabled: true },
        { id: "r3", kind: "regex", pattern: "(?=foo)", enabled: true },
      ],
    });
    expect(out.foldRules).toEqual([
      { id: "r1", kind: "regex", pattern: "(?-i)Foo", enabled: true },
      { id: "r2", kind: "regex", pattern: "(?P<tag>\\w+)", enabled: true },
    ]);
  });

  it("rejects prototype pollution keys in aliases and validates color scheme hex values", () => {
    const polluted = JSON.parse(
      '{"aliases":{"__proto__":["com.evil"],"constructor":["com.evil"],"toString":["com.evil"],"safe":["com.ok"]},"settings":{"darkColors":{"VERBOSE":{"fg":"javascript:alert(1)","badgeBg":"#111","badgeFg":"#fff"},"DEBUG":{"fg":"#222","badgeBg":"#111","badgeFg":"#fff"},"INFO":{"fg":"#333","badgeBg":"#111","badgeFg":"#fff"},"WARN":{"fg":"#444","badgeBg":"#111","badgeFg":"#fff"},"ERROR":{"fg":"#555","badgeBg":"#111","badgeFg":"#fff"},"ASSERT":{"fg":"#666","badgeBg":"#111","badgeFg":"#fff"}}}}'
    );
    const out = sanitizeImportedConfig(polluted);
    expect(out.aliases).toEqual({ safe: ["com.ok"] });
    expect(Object.getPrototypeOf(out.aliases)).toBe(Object.prototype);
    expect(out.settings?.darkColors).toBeUndefined();
  });

  it("rejects non-object roots", () => {
    expect(() => sanitizeImportedConfig(null)).toThrow();
    expect(() => sanitizeImportedConfig([])).toThrow();
  });

  it("filters conflicting keymap overrides and preserves explicit empty keymap", () => {
    // 尝试将两个不同动作绑定到同一快捷键，冲突项应被剔除
    const conflictOut = sanitizeImportedConfig({
      settings: {
        keymap: {
          clearLogcat: "Mod+Shift+Y",
          findInPane: "Mod+Shift+Y",
        },
      },
    });
    expect(conflictOut.settings?.keymap).toEqual({
      clearLogcat: "Mod+Shift+Y",
    });

    // 显式导入空 keymap 应保留空对象 `{}`，以便调用方清空本机旧自定义快捷键
    const resetOut = sanitizeImportedConfig({
      settings: {
        keymap: {},
      },
    });
    expect(resetOut.settings?.keymap).toEqual({});

    // 互换快捷键或前项占用后项已清空的默认键位时，两遍校验均应完整接纳
    const swappedOut = sanitizeImportedConfig({
      settings: {
        keymap: {
          newTab: "Mod+W",
          closePaneOrTab: "Mod+T",
        },
      },
    });
    expect(swappedOut.settings?.keymap).toEqual({
      newTab: "Mod+W",
      closePaneOrTab: "Mod+T",
    });

    const replacedOut = sanitizeImportedConfig({
      settings: {
        keymap: {
          clearLogcat: "Mod+F",
          findInPane: "",
        },
      },
    });
    expect(replacedOut.settings?.keymap).toEqual({
      clearLogcat: "Mod+F",
      findInPane: "",
    });
  });

  it("sanitizes tray and dock mode settings with safe visibility invariants", () => {
    const noTray = sanitizeImportedConfig({
      settings: {
        showTrayIcon: false,
        hideDockIcon: true,
        closeToTray: true,
      },
    });
    expect(noTray.settings?.showTrayIcon).toBe(false);
    expect(noTray.settings?.hideDockIcon).toBe(false);
    expect(noTray.settings?.closeToTray).toBe(false);

    const dockHidden = sanitizeImportedConfig(
      {
        settings: {
          showTrayIcon: true,
          hideDockIcon: true,
          closeToTray: false,
        },
      },
      true
    );
    expect(dockHidden.settings?.showTrayIcon).toBe(true);
    expect(dockHidden.settings?.hideDockIcon).toBe(true);
    expect(dockHidden.settings?.closeToTray).toBe(true);

    // 非 macOS（Windows / Linux）导入开启了 hideDockIcon 的配置时必须剥离，防止强制锁定 closeToTray
    const winImported = sanitizeImportedConfig(
      {
        settings: {
          showTrayIcon: true,
          hideDockIcon: true,
          closeToTray: false,
        },
      },
      false
    );
    expect(winImported.settings?.hideDockIcon).toBe(false);
    expect(winImported.settings?.closeToTray).toBe(false);
  });

  it("prevents duplicate keymap bindings on cross-platform conflict fallback", () => {
    // 模拟 macOS 导出的配置在 Windows/Linux（Ctrl === Mod）导入：
    // triggerAutocomplete: Ctrl+T 与 newTab: Mod+T 冲突被拒并回退默认值 Ctrl+Space，
    // 此时后续 splitRight: Ctrl+Space 也不得抢占导致重复绑定。
    const out = sanitizeImportedConfig(
      {
        settings: {
          keymap: {
            triggerAutocomplete: "Ctrl+T",
            splitRight: "Ctrl+Space",
          },
        },
      },
      false
    );
    expect(out.settings?.keymap?.triggerAutocomplete).toBeUndefined();
    expect(out.settings?.keymap?.splitRight).toBeUndefined();
  });

  it("normalizes merged tray settings against partial imports and stale caches", () => {
    const partialNoTray = sanitizeImportedConfig({
      settings: { hideDockIcon: true },
    });
    const mergedOff = normalizeTraySettings(
      {
        showTrayIcon: false,
        hideDockIcon: false,
        closeToTray: false,
        ...partialNoTray.settings,
      },
      true
    );
    expect(mergedOff).toEqual({
      showTrayIcon: false,
      hideDockIcon: false,
      closeToTray: false,
    });

    const partialDock = sanitizeImportedConfig(
      {
        settings: { hideDockIcon: true, closeToTray: false },
      },
      true
    );
    const mergedOn = normalizeTraySettings(
      {
        showTrayIcon: true,
        hideDockIcon: false,
        closeToTray: false,
        ...partialDock.settings,
      },
      true
    );
    expect(mergedOn).toEqual({
      showTrayIcon: true,
      hideDockIcon: true,
      closeToTray: true,
    });

    expect(normalizeTraySettings(mergedOn, true)).toBe(mergedOn);
    expect(normalizeTraySettings(mergedOn, false)).toEqual({
      showTrayIcon: true,
      hideDockIcon: false,
      closeToTray: true,
    });
  });

  it("forwards isMac to keymap reserved-shortcut validation and normalizes bgColor strictly", () => {
    const macImport = sanitizeImportedConfig(
      {
        settings: {
          keymap: {
            newTab: "Mod+H",
            closePaneOrTab: "Alt+F4",
          },
        },
        highlightRules: [
          { id: "h1", kind: "tag", pattern: "Short", enabled: true, bgColor: "#abc" },
          { id: "h2", kind: "tag", pattern: "Full", enabled: true, bgColor: "#1a2B3c" },
          { id: "h3", kind: "tag", pattern: "Alpha8", enabled: true, bgColor: "#11223344" },
        ],
      },
      true
    );
    expect(macImport.settings?.keymap?.newTab).toBeUndefined();
    expect(macImport.settings?.keymap?.closePaneOrTab).toBe("Alt+F4");
    expect(macImport.highlightRules?.map((r) => r.bgColor)).toEqual([
      "#aabbcc",
      "#1a2b3c",
      "#3b82f6",
    ]);

    const winImport = sanitizeImportedConfig(
      {
        settings: {
          keymap: {
            newTab: "Mod+H",
            closePaneOrTab: "Alt+F4",
          },
        },
      },
      false
    );
    expect(winImport.settings?.keymap?.newTab).toBe("Mod+H");
    expect(winImport.settings?.keymap?.closePaneOrTab).toBeUndefined();
  });

  it("drops fold and highlight rules with invalid regex syntax", () => {
    const out = sanitizeImportedConfig({
      foldRules: [
        { id: "f1", kind: "regex", pattern: "[unclosed", enabled: true },
        { id: "f2", kind: "regex", pattern: "^Net\\d+$", enabled: true },
        { id: "f3", kind: "tag", pattern: "[literal-tag", enabled: true },
      ],
      highlightRules: [
        { id: "h1", kind: "regex", pattern: "(broken", enabled: true, bgColor: "#ff0000" },
        { id: "h2", kind: "regex", pattern: "ERROR|FATAL", enabled: true, bgColor: "#ff0000" },
      ],
    });
    expect(out.foldRules?.map((r) => r.id)).toEqual(["f2", "f3"]);
    expect(out.highlightRules?.map((r) => r.id)).toEqual(["h2"]);
  });
});
