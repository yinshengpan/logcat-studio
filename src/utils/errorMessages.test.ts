/**
 * @file 后端 IPC 错误码翻译工具单元测试
 */
import { describe, expect, it } from "vitest";
import { I18N } from "../i18n";
import { formatBackendError } from "./errorMessages";

describe("formatBackendError", () => {
  it("translates structured ERR_CODE errors in both English and Chinese", () => {
    expect(formatBackendError("ERR_CODE:CLIPBOARD_TOO_LARGE", I18N.en)).toBe(
      I18N.en.errClipboardTooLarge
    );
    expect(formatBackendError("ERR_CODE:CLIPBOARD_TOO_LARGE", I18N.zh)).toBe(
      I18N.zh.errClipboardTooLarge
    );

    expect(formatBackendError("ERR_CODE:CLIPBOARD_ACCESS_DENIED", I18N.en)).toContain(
      "USB debugging (Security settings)"
    );
    expect(formatBackendError("ERR_CODE:CLIPBOARD_ACCESS_DENIED", I18N.zh)).toContain(
      "USB 调试（安全设置）"
    );
    expect(formatBackendError("ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE", I18N.en)).toBe(
      I18N.en.errClipboardImageTooLarge
    );
    expect(formatBackendError("ERR_CODE:CLIPBOARD_IMAGE_TOO_LARGE", I18N.zh)).toBe(
      I18N.zh.errClipboardImageTooLarge
    );
    expect(formatBackendError("ERR_CODE:CLIPBOARD_IMAGE_ACCESS_DENIED", I18N.en)).toBe(
      I18N.en.errClipboardImageAccessDenied
    );
    expect(formatBackendError("ERR_CODE:CLIPBOARD_IMAGE_ACCESS_DENIED", I18N.zh)).toBe(
      I18N.zh.errClipboardImageAccessDenied
    );
    expect(formatBackendError("ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED", I18N.en)).toBe(
      I18N.en.errClipboardImageUnsupported
    );
    expect(formatBackendError("ERR_CODE:CLIPBOARD_IMAGE_UNSUPPORTED", I18N.zh)).toBe(
      I18N.zh.errClipboardImageUnsupported
    );
    expect(formatBackendError("ERR_CODE:CLIPBOARD_IMAGE_READ_FAILED|EACCES", I18N.en)).toContain(
      "EACCES"
    );
    expect(formatBackendError("ERR_CODE:CLIPBOARD_IMAGE_READ_FAILED|EACCES", I18N.zh)).toContain(
      "EACCES"
    );

    expect(
      formatBackendError("ERR_CODE:RUN_AS_NOT_DEBUGGABLE|com.demo.app", I18N.en)
    ).toContain("com.demo.app");
    expect(
      formatBackendError("ERR_CODE:RUN_AS_NOT_DEBUGGABLE|com.demo.app", I18N.zh)
    ).toBe("应用「com.demo.app」未开启 debuggable，系统禁止非 Root 访问其私有目录");

    expect(
      formatBackendError("ERR_CODE:RUN_AS_PACKAGE_UNKNOWN|com.missing.app", I18N.en)
    ).toContain("com.missing.app");
    expect(formatBackendError("ERR_CODE:RUN_AS_DIR_PULL_UNSUPPORTED", I18N.en)).toBe(
      I18N.en.errRunAsDirPullUnsupported
    );
    expect(formatBackendError("ERR_CODE:RUN_AS_SHELL_T_UNSUPPORTED", I18N.en)).toBe(
      I18N.en.errRunAsShellTUnsupported
    );
    expect(
      formatBackendError("ERR_CODE:XLOG_VAULT_KEYCHAIN_UNAVAILABLE|locked", I18N.en)
    ).toContain("locked");
    expect(
      formatBackendError("ERR_CODE:XLOG_VAULT_KEYCHAIN_UNAVAILABLE|locked", I18N.zh)
    ).toContain("locked");
    expect(formatBackendError("ERR_CODE:XLOG_VAULT_DECRYPT_FAILED", I18N.en)).toBe(
      I18N.en.errXlogVaultDecryptFailed
    );
    expect(formatBackendError("ERR_CODE:XLOG_VAULT_DECRYPT_FAILED", I18N.zh)).toBe(
      I18N.zh.errXlogVaultDecryptFailed
    );
    expect(formatBackendError("ERR_CODE:IOS_DEV_MODE_OFF", I18N.en)).toBe(
      I18N.en.errIosDevModeOff
    );
    expect(formatBackendError("ERR_CODE:IOS_DEV_MODE_OFF", I18N.zh)).toBe(
      I18N.zh.errIosDevModeOff
    );
    expect(formatBackendError("ERR_CODE:IOS_DDI_REQUIRED", I18N.en)).toBe(
      I18N.en.errIosDdiRequired
    );
    expect(formatBackendError("ERR_CODE:IOS_DDI_MOUNT_FAILED|tss error", I18N.zh)).toContain(
      "tss error"
    );
    expect(formatBackendError("ERR_CODE:IOS_REQUIRES_IOS17", I18N.en)).toBe(
      I18N.en.errIosRequiresIos17
    );
    expect(formatBackendError("ERR_CODE:IOS_SERVICE_UNSUPPORTED|pasteboardservice", I18N.zh)).toContain(
      "pasteboardservice"
    );
    expect(formatBackendError("ERR_CODE:IOS_ACTION_UNSUPPORTED|clear_data", I18N.en)).toContain(
      "clear_data"
    );
    expect(formatBackendError("ERR_CODE:PLATFORM_ACTION_UNSUPPORTED|android_only", I18N.zh)).toContain(
      "android_only"
    );
    expect(formatBackendError("ERR_CODE:IOS_USBMUXD_UNAVAILABLE|refused", I18N.en)).toContain(
      "refused"
    );
    expect(formatBackendError("ERR_CODE:IOS_DEVICE_NOT_CONNECTED", I18N.zh)).toBe(
      I18N.zh.errIosDeviceNotConnected
    );
    expect(formatBackendError("ERR_CODE:IOS_OPERATION_TIMEOUT|screenshot", I18N.en)).toContain(
      "screenshot"
    );
    expect(formatBackendError("ERR_CODE:IOS_TRANSFER_TOO_LARGE", I18N.zh)).toBe(
      I18N.zh.errIosTransferTooLarge
    );
    expect(formatBackendError("ERR_CODE:IOS_SCREENSHOT_INVALID", I18N.en)).toBe(
      I18N.en.errIosScreenshotInvalid
    );
    expect(formatBackendError("ERR_CODE:IOS_INVALID_PATH|/bad", I18N.zh)).toContain("/bad");
    expect(formatBackendError("ERR_CODE:IOS_PATH_TRAVERSAL|../etc", I18N.en)).toContain(
      "../etc"
    );
    expect(formatBackendError("ERR_CODE:IOS_NOT_A_DIRECTORY|/a/b", I18N.zh)).toContain("/a/b");
    expect(formatBackendError("ERR_CODE:IOS_IS_A_DIRECTORY", I18N.en)).toBe(
      I18N.en.errIosIsADirectory
    );
    expect(formatBackendError("ERR_CODE:IOS_INVALID_BUNDLE_ID|bad!", I18N.zh)).toContain("bad!");
    expect(formatBackendError("ERR_CODE:IOS_INVALID_UDID|123", I18N.en)).toContain("123");
    expect(formatBackendError("ERR_CODE:NO_MAPPING", I18N.zh)).toBe(I18N.zh.errNoMapping);
    expect(formatBackendError("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|timeout", I18N.zh)).toContain(
      "timeout"
    );
  });

  it("appends localized device output suffix for screenrecord error codes with detail", () => {
    const enMsg = formatBackendError(
      "ERR_CODE:SCREEN_RECORD_FINALIZE_TIMEOUT|encoder stalled",
      I18N.en
    );
    expect(enMsg).toContain(I18N.en.errScreenRecordFinalizeTimeout);
    expect(enMsg).toContain("Device output: encoder stalled");
    expect(enMsg).not.toMatch(/[\u4e00-\u9fff]/);

    const zhMsg = formatBackendError(
      new Error("ERR_CODE:SCREEN_RECORD_INTERRUPTED|rotation changed"),
      I18N.zh
    );
    expect(zhMsg).toContain(I18N.zh.errScreenRecordInterrupted);
    expect(zhMsg).toContain("设备输出：rotation changed");

    expect(formatBackendError("ERR_CODE:SCREEN_RECORD_EMPTY", I18N.en)).toBe(
      I18N.en.errScreenRecordEmpty
    );
    expect(formatBackendError("ERR_CODE:ENCRYPTED_OR_INVALID_SQLITE|invalid", I18N.zh)).toBe(
      I18N.zh.errEncryptedOrInvalidSqlite
    );
    expect(formatBackendError("ERR_CODE:ENTRY_EVICTED|gone", I18N.en)).toBe(
      I18N.en.errEntryEvicted
    );
    expect(formatBackendError("ERR_CODE:NOT_CHUNKED|nope", I18N.zh)).toBe(I18N.zh.errNotChunked);
    expect(formatBackendError("ERR_CODE:JADX_NOT_FOUND", I18N.en)).toBe(
      I18N.en.apkJadxMissingTitle
    );
  });

  it("handles legacy backend error prefixes and falls back for unknown messages", () => {
    expect(
      formatBackendError(
        "ENCRYPTED_OR_INVALID_SQLITE: File is encrypted or not a standard SQLite database",
        I18N.en
      )
    ).toBe(I18N.en.errEncryptedOrInvalidSqlite);
    expect(
      formatBackendError("ENCRYPTED_OR_INVALID_SQLITE: invalid", I18N.zh)
    ).toBe(I18N.zh.errEncryptedOrInvalidSqlite);
    expect(formatBackendError("ENTRY_EVICTED: gone", I18N.en)).toBe(I18N.en.errEntryEvicted);
    expect(formatBackendError("NOT_CHUNKED: nope", I18N.zh)).toBe(I18N.zh.errNotChunked);
    expect(formatBackendError("NO_MAPPING", I18N.en)).toBe(I18N.en.errNoMapping);
    expect(formatBackendError("adb: device offline", I18N.en)).toBe("adb: device offline");
    expect(formatBackendError("ERR_CODE:FUTURE_UNKNOWN|x", I18N.en)).toBe(
      "ERR_CODE:FUTURE_UNKNOWN|x"
    );
  });
});
