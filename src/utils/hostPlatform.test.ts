/**
 * @file 宿主机操作系统检测与策略适配器单元测试
 */
import { describe, expect, it } from "vitest";
import { I18N } from "../i18n";
import { detectHostOs, getHostOsAdapter } from "./hostPlatform";

describe("hostPlatform", () => {
  it("detects macOS, Windows, and Linux from platform/UA strings", () => {
    expect(detectHostOs("MacIntel", "")).toBe("macos");
    expect(detectHostOs("Win32", "")).toBe("windows");
    expect(detectHostOs("Linux x86_64", "")).toBe("linux");
    expect(detectHostOs("", "Mozilla/5.0 (X11; Ubuntu; Linux x86_64)")).toBe("linux");
  });

  it("exposes tray/dock capabilities and trims search keywords per OS", () => {
    const mac = getHostOsAdapter("macos");
    expect(mac.supportsTray).toBe(true);
    expect(mac.supportsHideDock).toBe(true);
    expect(mac.getAppearanceSearchKeywords()).toContain("dock");
    expect(mac.getAppearanceSearchKeywords()).toContain("tray");

    const win = getHostOsAdapter("windows");
    expect(win.supportsTray).toBe(true);
    expect(win.supportsHideDock).toBe(false);
    expect(win.getAppearanceSearchKeywords()).toContain("tray");
    expect(win.getAppearanceSearchKeywords()).not.toContain("dock");

    const linux = getHostOsAdapter("linux");
    expect(linux.supportsTray).toBe(false);
    expect(linux.supportsHideDock).toBe(false);
    expect(linux.getAppearanceSearchKeywords()).not.toContain("tray");
    expect(linux.getAppearanceSearchKeywords()).not.toContain("dock");
  });

  it("dispatches OS-specific iOS backend unavailable messages", () => {
    expect(getHostOsAdapter("macos").getIosUnavailableMessage(I18N.zh)).toBe(
      I18N.zh.iosBackendUnavailable
    );
    expect(getHostOsAdapter("windows").getIosUnavailableMessage(I18N.zh)).toBe(
      I18N.zh.iosBackendUnavailableWin
    );
    expect(getHostOsAdapter("linux").getIosUnavailableMessage(I18N.zh)).toBe(
      I18N.zh.iosBackendUnavailableLinux
    );
  });
});
