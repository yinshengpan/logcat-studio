/**
 * @file diagnostics 隐私脱敏与诊断信息包构建单测。
 */
import { describe, expect, it } from "vitest";
import {
  buildDiagnosticsBundle,
  getClientDiagnosticErrors,
  maskDeviceSerial,
  recordClientDiagnosticError,
  redactSensitiveText,
} from "./diagnostics";

describe("diagnostics redaction", () => {
  it("redacts user directories, IPs, tokens, iOS UDIDs, and long hex keys", () => {
    const raw =
      "err /Users/alice/work /home/bob/sdk C:\\Users\\Carol\\AppData C:/Users/dave/sdk 192.168.1.50:5555 [fe80::1]:5555 Bearer abc.def token=xyz123 udid=00008110-001234567890001E key=0123456789abcdef0123456789abcdef";
    const out = redactSensitiveText(raw);
    expect(out).not.toContain("alice");
    expect(out).not.toContain("bob");
    expect(out).not.toContain("Carol");
    expect(out).not.toContain("dave");
    expect(out).not.toContain("192.168.1.50");
    expect(out).not.toContain("fe80::1");
    expect(out).not.toContain("abc.def");
    expect(out).not.toContain("xyz123");
    expect(out).not.toContain("00008110-001234567890001E");
    expect(out).not.toContain("0123456789abcdef0123456789abcdef");
    expect(out).toContain("/Users/<user>/work");
    expect(out).toContain("/home/<user>/sdk");
    expect(out).toContain("C:\\Users\\<user>\\AppData");
    expect(out).toContain("C:/Users/<user>/sdk");
    expect(out).toContain("[<ipv6>]:5555");
    expect(out).toContain("<ip>");
    expect(out).toContain("Bearer <redacted>");
    expect(out).toContain("token=<redacted>");
    expect(out).toContain("udid=<redacted-udid>");
    expect(out).toContain("<redacted-hex>");
  });

  it("masks device serials without leaking raw identifiers", () => {
    expect(maskDeviceSerial("offline://12345")).toBe("offline://<file>");
    expect(maskDeviceSerial("ios://00008110-001234567890001E")).toBe("ios://00***1E");
    expect(maskDeviceSerial("emulator-5554")).toBe("emulator-****");
    expect(maskDeviceSerial("192.168.1.10:5555")).toBe("<wifi-device>");
    expect(maskDeviceSerial("R5CT1234XYZ")).toBe("R5***YZ");
  });

  it("timestamps and redacts recorded client diagnostic errors", () => {
    recordClientDiagnosticError("frontend", "boom at /Users/alice/app.tsx");
    const errs = getClientDiagnosticErrors();
    const last = errs[errs.length - 1] ?? "";
    expect(last).toMatch(/^\d{4}-\d{2}-\d{2}T.*\[frontend\] boom at \/Users\/<user>\/app\.tsx$/);
  });

  it("omits sensitive paths and redacts backend fields in diagnostics bundle", () => {
    const bundle = buildDiagnosticsBundle({
      appVersion: "0.8.0",
      language: "zh",
      themeMode: "dark",
      generatedAt: "2026-12-26T00:00:00.000Z",
      backend: {
        appVersion: "0.8.0",
        os: "macos",
        arch: "aarch64",
        portableMode: false,
        adbReady: true,
        adbSource: "system",
        adbPathRedacted: "/Users/secretuser/Library/Android/sdk/platform-tools/adb",
        activeStreamCount: 1,
        activePaneCacheCount: 2,
        maxBufferMb: 20,
        totalBufferedBytes: 1024,
        activeRecordingCount: 0,
        activeScrcpyCount: 0,
        mappingLoaded: true,
        recentBackendErrors: ["failed at /Users/secretuser/key.txt"],
      },
      scrcpyStatus: { path: "/opt/homebrew/bin/scrcpy", version: "3.1", activeSerials: [] },
      iosBackendStatus: { available: false, detail: "connect failed at /Users/secretuser/usbmuxd" },
      devices: [
        {
          serial: "R5CT9988ABC",
          state: "device",
          model: "SM-S9280",
          product: "e3q",
          androidVersion: "15",
          apiLevel: 35,
          connectionType: "USB",
          isOfflineFile: false,
        },
        {
          serial: "offline://42",
          state: "offline-file",
          model: "📄 secret_prod_crash.logcat",
          product: "",
          androidVersion: "",
          apiLevel: null,
          connectionType: "File",
          isOfflineFile: true,
        },
        {
          serial: "ios://00008110-001234567890001E",
          state: "device",
          model: "Alice's iPhone (iPhone 15 Pro)",
          product: "iPhone16,1",
          androidVersion: "18.2",
          apiLevel: null,
          connectionType: "usb",
          isOfflineFile: false,
          platform: "ios",
        },
      ],
      tabCount: 2,
      paneCount: 3,
      buffers: ["main", "crash"],
      foldRuleCount: 1,
      highlightRuleCount: 2,
      aliasGroupCount: 1,
    });

    const json = JSON.stringify(bundle);
    expect(json).not.toContain("secretuser");
    expect(json).not.toContain("R5CT9988ABC");
    expect(json).not.toContain("secret_prod_crash");
    expect(json).not.toContain("/opt/homebrew/bin/scrcpy");
    expect(json).not.toContain("00008110-001234567890001E");
    expect(json).not.toContain("Alice's iPhone");
    expect(bundle.devices[0].serialMasked).toBe("R5***BC");
    expect(bundle.devices[0].platform).toBe("android");
    expect(bundle.devices[1].serialMasked).toBe("offline://<file>");
    expect(bundle.devices[1].model).toBe("Offline File");
    expect(bundle.devices[2].serialMasked).toBe("ios://00***1E");
    expect(bundle.devices[2].platform).toBe("ios");
    expect(bundle.devices[2].model).toBe("iPhone16,1");
    expect(bundle.ios).toEqual({
      supported: true,
      enabled: true,
      restrictedReason: null,
      available: false,
      detail: "connect failed at /Users/<user>/usbmuxd",
    });
    expect(bundle.scrcpy).toEqual({ detected: true, version: "3.1" });
    expect(bundle.workspace.buffers).toEqual(["main", "crash"]);
  });
});
