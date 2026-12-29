/**
 * @file 脱敏诊断信息包采集、错误环形缓冲与隐私脱敏工具模块。
 * 严格遵循安全边界：仅汇总非敏感运行态摘要，绝不读取/包含任何凭据、私钥、本机工程路径、查询正文或包别名值。
 */
import type { DiagnosticsInfo, IosBackendStatus, ScrcpyStatus } from "../api/tauri";
import type { DeviceInfo, LanguageMode, ThemeMode } from "../types";

const MAX_CLIENT_ERRORS = 64;
const clientErrors: string[] = [];

/**
 * 脱敏文本中的用户主目录、IPv4 地址、疑似凭据键值对与长十六进制密钥/Token。
 */
export function redactSensitiveText(input: string): string {
  const s = input
    .trim()
    .replace(/\/(Users|home)\/[^/\s\\:]+/g, "/$1/<user>")
    .replace(/([A-Za-z]:[/\\]Users[/\\])[^\\\s/:]+/gi, "$1<user>")
    .replace(/\[[0-9a-fA-F:]*:[0-9a-fA-F:]+\]/g, "[<ipv6>]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<ip>")
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer <redacted>")
    .replace(
      /\b(token|secret|password|apikey|api_key|private_key)\s*([:=])\s*[^\s,;]+/gi,
      "$1$2<redacted>"
    )
    .replace(/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{16}\b/g, "<redacted-udid>")
    .replace(/\b[0-9a-fA-F]{32,}\b/g, "<redacted-hex>");
  return s.length > 512 ? `${s.slice(0, 512)}…` : s;
}

/**
 * 脱敏设备序列号（保留形态特征以便排障，但不暴露真实硬件序列号、iOS UDID、IP 或离线文件名）。
 */
export function maskDeviceSerial(serial: string): string {
  if (!serial) return "";
  if (serial.startsWith("offline://")) return "offline://<file>";
  if (serial.startsWith("ios://")) {
    const udid = serial.slice(6);
    if (udid.length <= 4) return "ios://****";
    return `ios://${udid.slice(0, 2)}***${udid.slice(-2)}`;
  }
  if (serial.startsWith("emulator-")) return "emulator-****";
  if (serial.includes(":") && (serial.includes(".") || serial.includes("["))) {
    return "<wifi-device>";
  }
  if (serial.length <= 4) return "****";
  return `${serial.slice(0, 2)}***${serial.slice(-2)}`;
}

/**
 * 向前端有界环形缓冲追加一条已脱敏错误摘要（最多保留 64 条）。
 */
export function recordClientDiagnosticError(source: string, message: string): void {
  const stamped = `${new Date().toISOString()} [${source}] ${message}`;
  const entry = redactSensitiveText(stamped);
  if (!entry) return;
  if (clientErrors.length >= MAX_CLIENT_ERRORS) {
    clientErrors.shift();
  }
  clientErrors.push(entry);
}

/**
 * 获取当前已记录的前端脱敏错误摘要副本。
 */
export function getClientDiagnosticErrors(): string[] {
  return [...clientErrors];
}

export interface BuildDiagnosticsBundleParams {
  appVersion: string;
  language: LanguageMode;
  themeMode: ThemeMode;
  backend: DiagnosticsInfo;
  scrcpyStatus: ScrcpyStatus | null;
  iosBackendStatus?: IosBackendStatus | null;
  iosEnabled?: boolean;
  devices: DeviceInfo[];
  tabCount: number;
  paneCount: number;
  buffers: string[];
  foldRuleCount: number;
  highlightRuleCount: number;
  aliasGroupCount: number;
  generatedAt?: string;
}

/**
 * 组装脱敏诊断信息包 JSON 对象（不包含任何本机敏感路径、查询内容、命令模板或凭据）。
 */
export function buildDiagnosticsBundle(params: BuildDiagnosticsBundleParams) {
  const { backend } = params;
  const recentErrors = [
    ...backend.recentBackendErrors.map((e) => redactSensitiveText(`[backend] ${e}`)),
    ...getClientDiagnosticErrors(),
  ];

  return {
    schemaVersion: 1,
    generatedAt: params.generatedAt ?? new Date().toISOString(),
    app: {
      version: params.appVersion || backend.appVersion,
      language: params.language,
      themeMode: params.themeMode,
    },
    runtime: {
      os: backend.os,
      arch: backend.arch,
      portableMode: backend.portableMode,
      activeStreamCount: backend.activeStreamCount,
      activePaneCacheCount: backend.activePaneCacheCount,
      maxBufferMb: backend.maxBufferMb,
      totalBufferedBytes: backend.totalBufferedBytes,
      activeRecordingCount: backend.activeRecordingCount,
      activeScrcpyCount: backend.activeScrcpyCount,
      mappingLoaded: backend.mappingLoaded,
    },
    adb: {
      ready: backend.adbReady,
      source: backend.adbSource,
      pathRedacted: backend.adbPathRedacted ? redactSensitiveText(backend.adbPathRedacted) : null,
    },
    scrcpy: {
      detected: Boolean(params.scrcpyStatus?.path),
      version: params.scrcpyStatus?.version ?? null,
    },
    ios: {
      supported: params.iosBackendStatus?.supported !== false,
      enabled: params.iosEnabled ?? true,
      restrictedReason: params.iosBackendStatus?.restrictedReason ?? null,
      available: Boolean(params.iosBackendStatus?.available),
      detail: params.iosBackendStatus?.detail
        ? redactSensitiveText(params.iosBackendStatus.detail)
        : null,
    },
    devices: params.devices.map((d) => {
      const isIos = d.platform === "ios" || d.serial.startsWith("ios://");
      return {
        serialMasked: maskDeviceSerial(d.serial),
        platform: isIos ? "ios" : "android",
        state: d.state,
        // 对 iOS 设备仅保留硬件 ProductType，避免导出用户个人命名的 DeviceName
        model:
          d.isOfflineFile || d.serial.startsWith("offline://")
            ? "Offline File"
            : isIos
              ? d.product || "iOS Device"
              : d.model,
        androidVersion: d.androidVersion,
        apiLevel: d.apiLevel ?? null,
        connectionType: d.connectionType,
        isOfflineFile: d.isOfflineFile,
      };
    }),
    workspace: {
      tabCount: params.tabCount,
      paneCount: params.paneCount,
      buffers: [...params.buffers],
      foldRuleCount: params.foldRuleCount,
      highlightRuleCount: params.highlightRuleCount,
      aliasGroupCount: params.aliasGroupCount,
    },
    recentErrors,
  };
}
