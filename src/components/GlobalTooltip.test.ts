import { describe, expect, it } from "vitest";
import { parseTooltipContent, shouldHideTooltipOnScroll } from "./GlobalTooltip";

describe("parseTooltipContent", () => {
  it("extracts modifier-based keyboard shortcuts", () => {
    expect(parseTooltipContent("Clear Logcat (Cmd+K)")).toEqual({
      label: "Clear Logcat",
      shortcut: "Cmd+K",
    });
    expect(parseTooltipContent("Split Down (Ctrl+Shift+D)")).toEqual({
      label: "Split Down",
      shortcut: "Ctrl+Shift+D",
    });
    expect(parseTooltipContent("Previous Match (Shift+Enter)")).toEqual({
      label: "Previous Match",
      shortcut: "Shift+Enter",
    });
    expect(parseTooltipContent("Settings (Cmd+,)")).toEqual({
      label: "Settings",
      shortcut: "Cmd+,",
    });
    expect(parseTooltipContent("Toggle Wrap (Option+Z)")).toEqual({
      label: "Toggle Wrap",
      shortcut: "Option+Z",
    });
    expect(parseTooltipContent("Inspect (Alt+F4)")).toEqual({
      label: "Inspect",
      shortcut: "Alt+F4",
    });
  });

  it("extracts explicit standalone keyboard shortcuts", () => {
    expect(parseTooltipContent("Close Find (Esc)")).toEqual({
      label: "Close Find",
      shortcut: "Esc",
    });
    expect(parseTooltipContent("Close Find (Escape)")).toEqual({
      label: "Close Find",
      shortcut: "Escape",
    });
    expect(parseTooltipContent("Next Match (Enter)")).toEqual({
      label: "Next Match",
      shortcut: "Enter",
    });
    expect(parseTooltipContent("Focus Next (Tab)")).toEqual({
      label: "Focus Next",
      shortcut: "Tab",
    });
    expect(parseTooltipContent("Pause (Space)")).toEqual({
      label: "Pause",
      shortcut: "Space",
    });
    expect(parseTooltipContent("Refresh (F5)")).toEqual({
      label: "Refresh",
      shortcut: "F5",
    });
    expect(parseTooltipContent("DevTools (F12)")).toEqual({
      label: "DevTools",
      shortcut: "F12",
    });
  });

  it("does not misclassify non-shortcut parenthetical suffixes", () => {
    expect(parseTooltipContent("Toggle package:mine (com.example.app)")).toEqual({
      label: "Toggle package:mine (com.example.app)",
      shortcut: null,
    });
    expect(parseTooltipContent("Pixel 8 (R5CT12345AB)")).toEqual({
      label: "Pixel 8 (R5CT12345AB)",
      shortcut: null,
    });
    expect(parseTooltipContent("Pixel 8 (192.168.1.50)")).toEqual({
      label: "Pixel 8 (192.168.1.50)",
      shortcut: null,
    });
    expect(parseTooltipContent("Match Case (Aa)")).toEqual({
      label: "Match Case (Aa)",
      shortcut: null,
    });
    expect(parseTooltipContent("Clear All Bookmarks (3)")).toEqual({
      label: "Clear All Bookmarks (3)",
      shortcut: null,
    });
    expect(parseTooltipContent("Out of range (F0)")).toEqual({
      label: "Out of range (F0)",
      shortcut: null,
    });
    expect(parseTooltipContent("Out of range (F13)")).toEqual({
      label: "Out of range (F13)",
      shortcut: null,
    });
    expect(parseTooltipContent("(Cmd+K)")).toEqual({
      label: "(Cmd+K)",
      shortcut: null,
    });
  });
});

describe("shouldHideTooltipOnScroll", () => {
  it("hides only when scroll container contains the active tooltip target", () => {
    const activeTarget = {} as Node;
    const ancestor = { contains: (node: Node) => node === activeTarget } as unknown as EventTarget;
    const unrelated = { contains: () => false } as unknown as EventTarget;

    expect(shouldHideTooltipOnScroll(unrelated, activeTarget)).toBe(false);
    expect(shouldHideTooltipOnScroll(ancestor, activeTarget)).toBe(true);
    expect(shouldHideTooltipOnScroll(ancestor, null)).toBe(false);
    expect(shouldHideTooltipOnScroll(null, activeTarget)).toBe(false);
  });
});
