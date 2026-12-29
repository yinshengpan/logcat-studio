import { describe, expect, it } from "vitest";
import { I18N } from "../i18n";
import type { DeviceInfo } from "../types";
import {
  DEVICE_PLATFORM_REGISTRY,
  getActiveAndroidSerial,
  getDevicePlatformDescriptor,
  isAndroidToolEligible,
  isIosLikeDevice,
  isLivePlatformSerial,
  isOnlineExplorerDevice,
  resolveDeviceCapabilities,
  resolveDevicePlatform,
} from "./devicePlatform";
import { adjustQueryForDeviceSwitch } from "./querySyntax";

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

describe("devicePlatform polymorphic registry", () => {
  it("dispatches android, live ios, offline android, and offline ios descriptors correctly", () => {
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
    const offlineAndroid = makeDevice({
      serial: "offline://0",
      model: "📄 app.logcat",
      connectionType: "file",
      isOfflineFile: true,
      platform: "android",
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
    expect(resolveDevicePlatform(offlineAndroid)).toBe("offline");
    expect(resolveDevicePlatform(offlineIos)).toBe("offline");

    expect(isIosLikeDevice(android)).toBe(false);
    expect(isIosLikeDevice(ios)).toBe(true);
    expect(isIosLikeDevice(offlineIos)).toBe(true);
    expect(isIosLikeDevice(offlineAndroid)).toBe(false);

    expect(isAndroidToolEligible(android)).toBe(true);
    expect(isAndroidToolEligible(ios)).toBe(false);
    expect(isAndroidToolEligible(offlineIos)).toBe(false);

    expect(isOnlineExplorerDevice(android)).toBe(true);
    expect(isOnlineExplorerDevice(ios)).toBe(true);
    expect(isOnlineExplorerDevice(offlineIos)).toBe(false);

    expect(getActiveAndroidSerial("emulator-5554")).toBe("emulator-5554");
    expect(getActiveAndroidSerial("ios://00008110-00123456")).toBeUndefined();
    expect(getActiveAndroidSerial("offline://1")).toBeUndefined();
    expect(isLivePlatformSerial("emulator-5554", "android")).toBe(true);
    expect(isLivePlatformSerial("ios://00008110-00123456", "ios")).toBe(true);

    const aDesc = getDevicePlatformDescriptor(android);
    const iDesc = getDevicePlatformDescriptor(ios);
    const oDesc = getDevicePlatformDescriptor(offlineIos);

    expect(aDesc.pidColumnWidth(true)).toBe(13);
    expect(iDesc.pidColumnWidth(true)).toBe(15);
    expect(oDesc.pidColumnWidth(true)).toBe(15);

    expect(aDesc.supportsStorageKind("shared_prefs")).toBe(true);
    expect(aDesc.supportsStorageKind("sqlite")).toBe(true);
    expect(iDesc.supportsStorageKind("shared_prefs")).toBe(false);
    expect(iDesc.supportsStorageKind("sqlite")).toBe(true);
    expect(oDesc.supportsStorageKind("sqlite")).toBe(false);

    expect(aDesc.storageOpenMode).toBe("direct");
    expect(iDesc.storageOpenMode).toBe("pull_with_sidecars");
    expect(oDesc.storageOpenMode).toBe("none");

    expect(aDesc.streamBuffersKey(["main", "crash"])).toBe("main,crash");
    expect(iDesc.streamBuffersKey(["main", "crash"])).toBe("os_log");
    expect(aDesc.matchesStreamKey("live:emulator-5554:main")).toBe(true);
    expect(aDesc.matchesStreamKey("live:ios://123:os_log")).toBe(false);
    expect(iDesc.matchesStreamKey("live:ios://123:os_log")).toBe(true);

    expect(aDesc.explorer.supportsJumpForeground).toBe(true);
    expect(iDesc.explorer.supportsJumpForeground).toBe(false);
    expect(iDesc.explorer.isProtectedPath("/Apps/com.example.app")).toBe(true);
    expect(iDesc.explorer.isProtectedPath("/Apps/com.example.app/Documents/a.db")).toBe(false);
    expect(iDesc.explorer.isNoCreateDirPath("/Apps")).toBe(true);

    expect(aDesc.processActions.length).toBe(7);
    expect(iDesc.processActions).toEqual(["force_stop", "restart"]);
    expect(iDesc.formatProcessActionLabel("restart", I18N.en)).toBe(I18N.en.actRestartIos);

    expect(aDesc.formatTriggerTitle(android, I18N.en)).toBe("Pixel 8 (emulator-5554)");
    expect(iDesc.formatTriggerTitle(ios, I18N.en)).toBe("iPhone 15 Pro (iOS · 00008110-00123456)");
    expect(oDesc.formatTriggerTitle(offlineIos, I18N.en)).toBe("crash.logcat (iOS · offline://1)");
    expect(oDesc.badgeLabel).toBe("iOS");
    expect(oDesc.formatDiagnosticModel(offlineIos)).toBe("Offline File");
    expect(iDesc.formatDiagnosticModel(ios)).toBe("iPhone16,1");

    expect(resolveDeviceCapabilities(offlineIos).mapping).toBe(false);
    expect(resolveDeviceCapabilities(offlineAndroid).mapping).toBe(true);
    expect(resolveDeviceCapabilities(ios).devicePair).toBe(true);
    expect(resolveDeviceCapabilities(android).devicePair).toBe(false);
  });

  it("drives query switch adjustments through descriptor hooks", () => {
    const { android, ios, offline } = DEVICE_PLATFORM_REGISTRY;
    const offlineIos = getDevicePlatformDescriptor({
      serial: "offline://1",
      platform: "ios",
      isOfflineFile: true,
    });

    expect(adjustQueryForDeviceSwitch(android, ios, "")).toBe("-buffer:system");
    expect(adjustQueryForDeviceSwitch(android, ios, "buffer:app")).toBeUndefined();
    expect(adjustQueryForDeviceSwitch(ios, android, "package:mine -buffer:system")).toBe(
      "package:mine"
    );
    expect(adjustQueryForDeviceSwitch(ios, offline, "-buffer:system")).toBeUndefined();
    expect(
      adjustQueryForDeviceSwitch(ios, android, 'message:"-buffer:system"')
    ).toBeUndefined();
    expect(
      adjustQueryForDeviceSwitch(offlineIos, android, "level:error -buffer:system")
    ).toBe("level:error");
  });
});
