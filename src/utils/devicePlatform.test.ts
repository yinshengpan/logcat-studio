import { describe, expect, it } from "vitest";
import type { I18nMessages } from "../i18n";
import type { DeviceInfo } from "../types";
import {
  getDevicePlatformAdapter,
  isAndroidToolEligible,
  isIosLikeDevice,
  resolveDevicePlatform,
} from "./devicePlatform";

const dummyT = {} as I18nMessages;

function makeDevice(overrides: Partial<DeviceInfo>): DeviceInfo {
  return {
    serial: "emulator-5554",
    state: "device",
    model: "Pixel 8",
    product: "shiba",
    androidVersion: "14",
    apiLevel: 34,
    connectionType: "emulator",
    isOfflineFile: false,
    platform: "android",
    ...overrides,
  };
}

describe("devicePlatform polymorphic adapters", () => {
  it("dispatches android, live ios, and offline ios correctly", () => {
    const android = makeDevice({});
    const ios = makeDevice({
      serial: "ios://00008110-00123456",
      model: "iPhone 15 Pro",
      product: "iPhone16,1",
      androidVersion: "18.2",
      apiLevel: null,
      connectionType: "usb",
      platform: "ios",
    });
    const offlineIos = makeDevice({
      serial: "offline://1",
      model: "📄 crash.logcat",
      connectionType: "file",
      isOfflineFile: true,
      platform: "ios",
    });

    expect(resolveDevicePlatform(android)).toBe("android");
    expect(resolveDevicePlatform(ios)).toBe("ios");
    expect(resolveDevicePlatform(offlineIos)).toBe("offline");

    expect(isIosLikeDevice(android)).toBe(false);
    expect(isIosLikeDevice(ios)).toBe(true);
    expect(isIosLikeDevice(offlineIos)).toBe(true);

    expect(isAndroidToolEligible(android)).toBe(true);
    expect(isAndroidToolEligible(ios)).toBe(false);
    expect(isAndroidToolEligible(offlineIos)).toBe(false);

    const aAdapter = getDevicePlatformAdapter(android);
    const iAdapter = getDevicePlatformAdapter(ios);
    const oAdapter = getDevicePlatformAdapter(offlineIos);

    expect(aAdapter.pidColumnWidth(true)).toBe(13);
    expect(iAdapter.pidColumnWidth(true)).toBe(15);
    expect(oAdapter.pidColumnWidth(true)).toBe(15);

    expect(aAdapter.supportsStorageKind("shared_prefs")).toBe(true);
    expect(aAdapter.supportsStorageKind("sqlite")).toBe(true);
    expect(iAdapter.supportsStorageKind("shared_prefs")).toBe(false);
    expect(iAdapter.supportsStorageKind("sqlite")).toBe(true);
    expect(oAdapter.supportsStorageKind("sqlite")).toBe(false);

    expect(aAdapter.formatTriggerTitle(android, dummyT)).toBe("Pixel 8 (emulator-5554)");
    expect(iAdapter.formatTriggerTitle(ios, dummyT)).toBe("iPhone 15 Pro (iOS · 00008110-00123456)");
    expect(oAdapter.formatTriggerTitle(offlineIos, dummyT)).toBe("crash.logcat (iOS · offline://1)");
  });
});
