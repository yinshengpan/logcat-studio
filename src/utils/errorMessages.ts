/**
 * @file 后端 IPC 错误码标准化翻译工具
 * 统一解析 Rust 后端返回的结构化错误码（`ERR_CODE:<CODE>[|<detail>]`）及既有兼容前缀
 * （`ENCRYPTED_OR_INVALID_SQLITE:`、`ENTRY_EVICTED:`、`NOT_CHUNKED:`、`NO_MAPPING`），
 * 按当前前端国际化字典转换为用户可读提示；对未知错误保持原样降级展示。
 */
import type { I18nMessages } from "../i18n";

const ERR_CODE_RE = /ERR_CODE:([A-Z0-9_]+)(?:\|([\s\S]*))?$/;

/** 将任意捕获的异常对象标准化为字符串文本 */
export function extractErrorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message || String(err);
  return String(err ?? "");
}

/**
 * 将后端返回的错误对象/字符串翻译为当前界面语言文案。
 * 支持 `ERR_CODE:<CODE>[|<detail>]` 协议及历史错误前缀；未识别的错误原样返回。
 */
export function formatBackendError(err: unknown, t: I18nMessages): string {
  const raw = extractErrorMessage(err).trim();
  if (!raw) return "";

  const match = ERR_CODE_RE.exec(raw);
  if (match) {
    const code = match[1];
    const detail = (match[2] ?? "").trim();
    const withOutput = (base: string) =>
      detail ? `${base}${t.errDeviceOutputSuffix(detail)}` : base;

    switch (code) {
      case "CLIPBOARD_TOO_LARGE":
        return t.errClipboardTooLarge;
      case "CLIPBOARD_ACCESS_DENIED":
        return t.errClipboardAccessDenied;
      case "CLIPBOARD_IMAGE_TOO_LARGE":
        return t.errClipboardImageTooLarge;
      case "CLIPBOARD_IMAGE_ACCESS_DENIED":
        return t.errClipboardImageAccessDenied;
      case "CLIPBOARD_IMAGE_UNSUPPORTED":
        return t.errClipboardImageUnsupported;
      case "CLIPBOARD_IMAGE_READ_FAILED":
        return t.errClipboardImageReadFailed(detail);
      case "RUN_AS_NOT_DEBUGGABLE":
        return t.errRunAsNotDebuggable(detail);
      case "RUN_AS_PACKAGE_UNKNOWN":
        return t.errRunAsPackageUnknown(detail);
      case "RUN_AS_DIR_PULL_UNSUPPORTED":
        return t.errRunAsDirPullUnsupported;
      case "RUN_AS_SHELL_T_UNSUPPORTED":
        return t.errRunAsShellTUnsupported;
      case "XLOG_VAULT_KEYCHAIN_UNAVAILABLE":
        return t.errXlogVaultKeychainUnavailable(detail);
      case "XLOG_VAULT_DECRYPT_FAILED":
        return t.errXlogVaultDecryptFailed;
      case "SCREEN_RECORD_EMPTY":
        return withOutput(t.errScreenRecordEmpty);
      case "SCREEN_RECORD_FINALIZE_TIMEOUT":
        return withOutput(t.errScreenRecordFinalizeTimeout);
      case "SCREEN_RECORD_INTERRUPTED":
        return withOutput(t.errScreenRecordInterrupted);
      case "SCREEN_RECORD_MISSING_MOOV":
        return withOutput(t.errScreenRecordMissingMoov);
      case "SCREEN_RECORD_ZERO_DURATION":
        return withOutput(t.errScreenRecordZeroDuration);
      case "SCREEN_RECORD_ABNORMAL":
        return withOutput(t.errScreenRecordAbnormal);
      case "APK_EXPORT_DIR_NOT_EMPTY":
        return t.errApkExportDirNotEmpty;
      case "APK_EXPORT_ALREADY_RUNNING":
        return t.errApkExportAlreadyRunning;
      case "APK_SAVE_SAME_PATH":
        return t.errApkSaveSamePath;
      case "APK_WORKSPACE_DECOMPILING":
        return t.errApkWorkspaceDecompiling;
      case "IOS_UNTRUSTED":
        return t.iosUnauthorizedBanner;
      case "IOS_LOCKED":
        return t.iosLockedBanner;
      case "IOS_DISABLED":
        return t.errIosDisabled;
      case "IOS_WINDOWS_ADMIN_REQUIRED":
        return t.errIosWindowsAdminRequired;
      case "IOS_PAIR_LOCKED":
        return t.errIosPairLocked;
      case "IOS_PAIR_DENIED":
        return t.errIosPairDenied;
      case "IOS_PAIR_TIMEOUT":
        return t.errIosPairTimeout;
      case "IOS_SANDBOX_UNAVAILABLE":
        return t.errIosSandboxUnavailable(detail);
      case "IOS_DEV_MODE_OFF":
        return t.errIosDevModeOff;
      case "IOS_DDI_REQUIRED":
        return t.errIosDdiRequired;
      case "IOS_DDI_MOUNT_FAILED":
        return t.errIosDdiMountFailed(detail);
      case "IOS_MACOS_CAMERA_PERMISSION":
        return t.errIosMacosCameraPermission;
      case "IOS_CAPTURE_DEVICE_NOT_FOUND":
        return t.errIosCaptureDeviceNotFound;
      case "IOS_REQUIRES_IOS17":
        return t.errIosRequiresIos17;
      case "IOS_REQUIRES_USB":
        return t.errIosRequiresUsb;
      case "IOS_SERVICE_UNSUPPORTED":
        return t.errIosServiceUnsupported(detail);
      case "NO_MAPPING":
        return t.errNoMapping;
      case "IOS_ACTION_UNSUPPORTED":
        return t.errIosActionUnsupported(detail);
      case "PLATFORM_ACTION_UNSUPPORTED":
        return t.errPlatformActionUnsupported(detail);
      case "IOS_USBMUXD_UNAVAILABLE":
        return t.errIosUsbmuxdUnavailable(detail);
      case "IOS_DEVICE_NOT_CONNECTED":
        return t.errIosDeviceNotConnected;
      case "IOS_OPERATION_TIMEOUT":
        return t.errIosOperationTimeout(detail);
      case "IOS_TRANSFER_TOO_LARGE":
        return t.errIosTransferTooLarge;
      case "IOS_SCREENSHOT_INVALID":
        return t.errIosScreenshotInvalid;
      case "IOS_INVALID_PATH":
        return t.errIosInvalidPath(detail);
      case "IOS_PATH_TRAVERSAL":
        return t.errIosPathTraversal(detail);
      case "IOS_NOT_A_DIRECTORY":
        return t.errIosNotADirectory(detail);
      case "IOS_IS_A_DIRECTORY":
        return t.errIosIsADirectory;
      case "IOS_INVALID_BUNDLE_ID":
        return t.errIosInvalidBundleId(detail);
      case "IOS_INVALID_UDID":
        return t.errIosInvalidUdid(detail);
      case "IOS_TUNNEL_UNAVAILABLE":
        return t.errIosTunnelUnavailable(detail);
      case "IOS_DISPLAY_STREAM_BUSY":
        return t.errIosDisplayStreamBusy;
      case "ENCRYPTED_OR_INVALID_SQLITE":
        return t.errEncryptedOrInvalidSqlite;
      case "ENTRY_EVICTED":
        return t.errEntryEvicted;
      case "NOT_CHUNKED":
        return t.errNotChunked;
      case "JADX_NOT_FOUND":
        return t.apkJadxMissingTitle;
      default:
        return raw;
    }
  }

  if (raw.includes("ENCRYPTED_OR_INVALID_SQLITE:")) {
    return t.errEncryptedOrInvalidSqlite;
  }
  if (raw.includes("ENTRY_EVICTED:")) {
    return t.errEntryEvicted;
  }
  if (raw.includes("NOT_CHUNKED:")) {
    return t.errNotChunked;
  }
  if (raw === "NO_MAPPING" || /\bNO_MAPPING\b/.test(raw)) {
    return t.errNoMapping;
  }
  if (raw === "JADX_NOT_FOUND") {
    return t.apkJadxMissingTitle;
  }

  return raw;
}
