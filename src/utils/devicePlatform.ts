/**
 * @file 跨平台设备策略注册表（唯一前端多态真相源）
 * 统一收敛 Android、iOS 与离线日志会话的能力默认值、列宽、流键/缓冲区策略、
 * 文件浏览器规则、进程调试菜单、展示文案及查询切换钩子，消除组件层的平台硬编码判断。
 */
import type { ProcessDebugAction } from "../api/tauri";
import type { I18nMessages } from "../i18n";
import type { DeviceCapabilities, DeviceInfo, StorageKind } from "../types";
import {
  hasBufferFilter,
  isHideSystemBufferActive,
  toggleHideSystemBufferQuery,
  type QuerySwitchPolicy,
} from "./querySyntax";

/** 设备平台分类（离线虚拟文件单独建模，内部通过 `device.platform` 保留原始来源） */
export type DevicePlatformKind = "android" | "ios" | "offline";

/** 设备文件浏览器平台策略 */
export interface ExplorerPlatformPolicy {
  /** 判断路径是否禁止重命名/删除 */
  isProtectedPath(path: string): boolean;
  /** 判断路径是否禁止新建目录、上传或直接下载 */
  isNoCreateDirPath(path: string): boolean;
  /** 返回当前平台的快捷跳转芯片定义 */
  getQuickShortcuts(t: I18nMessages): Array<{ label: string; path: string; mono?: boolean }>;
  /** 是否支持一键跳转前台应用数据目录 */
  readonly supportsJumpForeground: boolean;
  /** 是否支持 `run-as <package>` 上下文 */
  readonly supportsRunAsPackage: boolean;
}

/** 跨平台设备策略描述符契约 */
export interface DevicePlatformDescriptor extends QuerySwitchPolicy {
  readonly kind: DevicePlatformKind;
  /** 设备选择器中显示的可选平台徽章文案（如 `"iOS"`） */
  readonly badgeLabel?: string;
  /** 当后端未显式下发 `capabilities` 时的默认能力声明 */
  readonly defaultCaps: DeviceCapabilities;
  /** 该平台日志流是否依赖本地 ADB 服务就绪 */
  readonly requiresAdb: boolean;
  /** 窗格顶栏是否展示快捷 `-buffer:system` 去噪芯片 */
  readonly supportsHideSystemBufferChip: boolean;
  /** 设备端录屏是否有系统硬时长上限提醒（Android `screenrecord` 为 3 分钟，macOS iOS 无硬上限） */
  readonly hasRecordingTimeLimit: boolean;
  /** 从设备文件浏览器打开存储文件的方式 */
  readonly storageOpenMode: "direct" | "pull_with_sidecars" | "none";
  /** 右键菜单允许展示的应用进程调试动作列表 */
  readonly processActions: readonly ProcessDebugAction[];
  /** 设备文件浏览器策略 */
  readonly explorer: ExplorerPlatformPolicy;
  /** 判定原始设备序列号是否归属此平台 */
  matchesSerial(serial: string): boolean;
  /** 判定后端 `streamKey` 是否归属此平台 */
  matchesStreamKey(streamKey: string): boolean;
  /** 返回用于触发流重启/复用的缓冲区键 */
  streamBuffersKey(settingsBuffers: string[]): string;
  /** 返回日志视口 PID/PID-TID 列的推荐字符宽度 */
  pidColumnWidth(showTid: boolean): number;
  /** 判断该设备在设备文件浏览器中是否支持打开指定类型的 Storage 检查器 */
  supportsStorageKind(storageKind: StorageKind): boolean;
  /** 生成设备选择器的悬停完整提示文本 */
  formatTriggerTitle(device: DeviceInfo, t: I18nMessages): string;
  /** 生成停靠式文件浏览器设备下拉项文本 */
  formatExplorerOptionLabel(device: DeviceInfo, t: I18nMessages): string;
  /** 生成设备选择器下拉项副标题 */
  formatSubtitle(device: DeviceInfo): string;
  /** 生成 `unauthorized` 状态徽章文本 */
  formatUnauthorizedStateLabel(t: I18nMessages): string;
  /** 生成 `unauthorized` 横幅提示文本 */
  formatUnauthorizedBanner(t: I18nMessages): string;
  /** 生成进程调试动作的显示文案 */
  formatProcessActionLabel(action: ProcessDebugAction, t: I18nMessages): string;
  /** 生成诊断包中的脱敏设备模型字段 */
  formatDiagnosticModel(device: DeviceInfo): string;
}

/** 兼容旧引用的类型别名 */
export type DevicePlatformAdapter = DevicePlatformDescriptor;

const DEFAULT_ANDROID_CAPS: DeviceCapabilities = {
  logs: true,
  screenshot: true,
  screenRecord: true,
  clipboardPull: true,
  clipboardPush: true,
  clearDeviceBuffer: true,
  scrcpy: true,
  screenMirror: false,
  foregroundApp: true,
  processActions: true,
  storageInspector: true,
  apkInspector: true,
  mapping: true,
  buffers: true,
  deviceExplorer: true,
  devicePair: false,
  bugreport: true,
  networkProxy: true,
};

const DEFAULT_IOS_ONLINE_CAPS: DeviceCapabilities = {
  logs: true,
  screenshot: true,
  screenRecord: false,
  clipboardPull: true,
  clipboardPush: true,
  clearDeviceBuffer: false,
  scrcpy: false,
  screenMirror: false,
  foregroundApp: false,
  processActions: true,
  storageInspector: false,
  apkInspector: false,
  mapping: false,
  buffers: false,
  deviceExplorer: true,
  devicePair: true,
  bugreport: false,
  networkProxy: false,
};

const DEFAULT_OFFLINE_CAPS: DeviceCapabilities = {
  logs: false,
  screenshot: false,
  screenRecord: false,
  clipboardPull: false,
  clipboardPush: false,
  clearDeviceBuffer: false,
  scrcpy: false,
  screenMirror: false,
  foregroundApp: false,
  processActions: false,
  storageInspector: false,
  apkInspector: false,
  mapping: true,
  buffers: false,
  deviceExplorer: false,
  devicePair: false,
  bugreport: false,
  networkProxy: false,
};

const DEFAULT_OFFLINE_IOS_CAPS: DeviceCapabilities = {
  ...DEFAULT_OFFLINE_CAPS,
  mapping: false,
};

const ANDROID_PROCESS_ACTIONS: readonly ProcessDebugAction[] = [
  "force_stop",
  "restart",
  "clear_data",
  "clear_data_restart",
  "grant_permissions",
  "revoke_permissions",
  "revoke_permissions_restart",
];

const IOS_PROCESS_ACTIONS: readonly ProcessDebugAction[] = ["force_stop", "restart"];

function formatDefaultProcessActionLabel(action: ProcessDebugAction, t: I18nMessages): string {
  switch (action) {
    case "force_stop":
      return t.actForceStop;
    case "restart":
      return t.actRestart;
    case "clear_data":
      return t.actClearData;
    case "clear_data_restart":
      return t.actClearDataRestart;
    case "grant_permissions":
      return t.actGrantPerms;
    case "revoke_permissions":
      return t.actRevokePerms;
    case "revoke_permissions_restart":
      return t.actRevokePermsRestart;
  }
}

const IOS_PROTECTED_ROOTS = new Set(["/", "/Apps", "/CrashReports", "/Media"]);

const ANDROID_DESCRIPTOR: DevicePlatformDescriptor = {
  kind: "android",
  defaultCaps: DEFAULT_ANDROID_CAPS,
  requiresAdb: true,
  supportsHideSystemBufferChip: false,
  hasRecordingTimeLimit: true,
  storageOpenMode: "direct",
  processActions: ANDROID_PROCESS_ACTIONS,
  explorer: {
    isProtectedPath: (path) => path === "/",
    isNoCreateDirPath: () => false,
    getQuickShortcuts: () => [
      { path: "/sdcard", label: "/sdcard", mono: true },
      { path: "/sdcard/Download", label: "/sdcard/Download", mono: true },
      { path: "/data/local/tmp", label: "/data/local/tmp", mono: true },
    ],
    supportsJumpForeground: true,
    supportsRunAsPackage: true,
  },
  matchesSerial: (serial) =>
    Boolean(serial) && !serial.startsWith("ios://") && !serial.startsWith("offline://"),
  matchesStreamKey: (streamKey) =>
    Boolean(streamKey) &&
    !streamKey.startsWith("live:ios://") &&
    !streamKey.startsWith("offline://"),
  streamBuffersKey: (settingsBuffers) => settingsBuffers.join(","),
  pidColumnWidth: (showTid) => (showTid ? 13 : 5),
  supportsStorageKind: () => true,
  formatTriggerTitle: (device) => `${device.model} (${device.serial})`,
  formatExplorerOptionLabel: (device) =>
    device.model ? `${device.model} (${device.serial})` : device.serial,
  formatSubtitle: (device) =>
    [
      device.androidVersion ? `Android ${device.androidVersion}` : null,
      device.apiLevel ? `API ${device.apiLevel}` : null,
      device.serial,
    ]
      .filter(Boolean)
      .join(" · "),
  formatUnauthorizedStateLabel: (t) => t.deviceStateUnauthorized,
  formatUnauthorizedBanner: (t) => t.deviceUnauthorizedBanner,
  formatProcessActionLabel: formatDefaultProcessActionLabel,
  formatDiagnosticModel: (device) => device.model,
};

const IOS_DESCRIPTOR: DevicePlatformDescriptor = {
  kind: "ios",
  badgeLabel: "iOS",
  defaultCaps: DEFAULT_IOS_ONLINE_CAPS,
  requiresAdb: false,
  supportsHideSystemBufferChip: true,
  hasRecordingTimeLimit: false,
  storageOpenMode: "pull_with_sidecars",
  processActions: IOS_PROCESS_ACTIONS,
  explorer: {
    isProtectedPath: (path) =>
      IOS_PROTECTED_ROOTS.has(path) || /^\/Apps\/[^/]+$/.test(path),
    isNoCreateDirPath: (path) => path === "/" || path === "/Apps",
    getQuickShortcuts: (t) => [
      { path: "/CrashReports", label: t.explorerIosQuickCrash },
      { path: "/Apps", label: t.explorerIosQuickApps },
      { path: "/Media", label: t.explorerIosQuickMedia },
    ],
    supportsJumpForeground: false,
    supportsRunAsPackage: false,
  },
  matchesSerial: (serial) => serial.startsWith("ios://"),
  matchesStreamKey: (streamKey) => streamKey.startsWith("live:ios://"),
  streamBuffersKey: () => "os_log",
  // Darwin Mach thread_id 通常为 7~9 位数字，PID-TID 需 15ch 避免压盖 Tag 列
  pidColumnWidth: (showTid) => (showTid ? 15 : 6),
  // iOS 沙盒侧目前支持伴随拉取 WAL/journal 的 SQLite 只读检视
  supportsStorageKind: (storageKind) => storageKind === "sqlite",
  formatTriggerTitle: (device) =>
    `${device.model} (iOS · ${device.serial.replace(/^ios:\/\//, "")})`,
  formatExplorerOptionLabel: (device) =>
    `${device.model} (iOS · ${device.serial.replace(/^ios:\/\//, "")})`,
  formatSubtitle: (device) =>
    [
      device.androidVersion ? `iOS ${device.androidVersion}` : "iOS",
      device.serial.replace(/^ios:\/\//, ""),
    ]
      .filter(Boolean)
      .join(" · "),
  formatUnauthorizedStateLabel: (t) => t.deviceStateUntrusted,
  formatUnauthorizedBanner: (t) => t.iosUnauthorizedBanner,
  formatProcessActionLabel: (action, t) =>
    action === "restart" ? t.actRestartIos : formatDefaultProcessActionLabel(action, t),
  // 对 iOS 设备仅保留硬件 ProductType，避免导出用户个人命名的 DeviceName
  formatDiagnosticModel: (device) => device.product || "iOS Device",
  adjustQueryOnEnter: (query, prevKind) =>
    prevKind !== "ios" && !hasBufferFilter(query)
      ? toggleHideSystemBufferQuery(query)
      : undefined,
  adjustQueryOnLeave: (query, nextKind) =>
    nextKind !== "ios" && nextKind !== "offline" && isHideSystemBufferActive(query)
      ? toggleHideSystemBufferQuery(query)
      : undefined,
};

const OFFLINE_DESCRIPTOR: DevicePlatformDescriptor = {
  kind: "offline",
  defaultCaps: DEFAULT_OFFLINE_CAPS,
  requiresAdb: false,
  supportsHideSystemBufferChip: false,
  hasRecordingTimeLimit: false,
  storageOpenMode: "none",
  processActions: [],
  explorer: {
    isProtectedPath: () => true,
    isNoCreateDirPath: () => true,
    getQuickShortcuts: () => [],
    supportsJumpForeground: false,
    supportsRunAsPackage: false,
  },
  matchesSerial: (serial) => serial.startsWith("offline://"),
  matchesStreamKey: (streamKey) => streamKey.startsWith("offline://"),
  streamBuffersKey: () => "offline",
  pidColumnWidth: (showTid) => (showTid ? 13 : 5),
  supportsStorageKind: () => false,
  formatTriggerTitle: (device) => {
    const cleanModel = device.model.replace(/^📄\s*/, "");
    return device.platform === "ios"
      ? `${cleanModel} (iOS · ${device.serial})`
      : `${cleanModel} (${device.serial})`;
  },
  formatExplorerOptionLabel: (device) => device.model.replace(/^📄\s*/, ""),
  formatSubtitle: (device) => device.product,
  formatUnauthorizedStateLabel: (t) => t.deviceStateUnauthorized,
  formatUnauthorizedBanner: (t) => t.deviceUnauthorizedBanner,
  formatProcessActionLabel: formatDefaultProcessActionLabel,
  formatDiagnosticModel: () => "Offline File",
};

const OFFLINE_IOS_DESCRIPTOR: DevicePlatformDescriptor = {
  ...OFFLINE_DESCRIPTOR,
  badgeLabel: IOS_DESCRIPTOR.badgeLabel,
  defaultCaps: DEFAULT_OFFLINE_IOS_CAPS,
  supportsHideSystemBufferChip: true,
  pidColumnWidth: IOS_DESCRIPTOR.pidColumnWidth,
  adjustQueryOnLeave: IOS_DESCRIPTOR.adjustQueryOnLeave,
};

/** 唯一设备平台策略注册表 */
export const DEVICE_PLATFORM_REGISTRY: Record<DevicePlatformKind, DevicePlatformDescriptor> = {
  android: ANDROID_DESCRIPTOR,
  ios: IOS_DESCRIPTOR,
  offline: OFFLINE_DESCRIPTOR,
};

/** 注册或覆盖指定设备平台策略描述符（用于未来扩展新平台） */
export function registerDevicePlatform(descriptor: DevicePlatformDescriptor): void {
  DEVICE_PLATFORM_REGISTRY[descriptor.kind] = descriptor;
}

/** 判定序列号是否属于实时 iOS 虚拟命名空间（`ios://...`） */
export function isLiveIosSerial(serial: string): boolean {
  return DEVICE_PLATFORM_REGISTRY.ios.matchesSerial(serial);
}

/** 判定序列号是否属于离线虚拟日志文件（`offline://...`） */
export function isOfflineSerial(serial: string): boolean {
  return DEVICE_PLATFORM_REGISTRY.offline.matchesSerial(serial);
}

/** 判定序列号是否属于指定平台的实时设备流 */
export function isLivePlatformSerial(serial: string, kind: "android" | "ios"): boolean {
  return DEVICE_PLATFORM_REGISTRY[kind].matchesSerial(serial);
}

/** 若序列号属于在线/实时 Android 命名空间则返回原值，否则返回 `undefined` */
export function getActiveAndroidSerial(serial?: string | null): string | undefined {
  if (!serial) return undefined;
  return DEVICE_PLATFORM_REGISTRY.android.matchesSerial(serial) ? serial : undefined;
}

/** 判定设备（含离线导入的 iOS `.logcat` 文件）是否源于 iOS 平台 */
export function isIosLikeDevice(
  device?: Pick<DeviceInfo, "platform" | "serial"> | null,
  serial = ""
): boolean {
  if (device?.platform === "ios") return true;
  const effectiveSerial = serial || device?.serial || "";
  return DEVICE_PLATFORM_REGISTRY.ios.matchesSerial(effectiveSerial);
}

/** 解析设备所属的顶层平台分类（优先离线文件，再 iOS，其余为 Android） */
export function resolveDevicePlatform(
  device?: Pick<DeviceInfo, "platform" | "serial" | "isOfflineFile"> | null,
  serial = ""
): DevicePlatformKind {
  const effectiveSerial = serial || device?.serial || "";
  if (device?.isOfflineFile || DEVICE_PLATFORM_REGISTRY.offline.matchesSerial(effectiveSerial)) {
    return "offline";
  }
  if (device?.platform === "ios" || DEVICE_PLATFORM_REGISTRY.ios.matchesSerial(effectiveSerial)) {
    return "ios";
  }
  return "android";
}

/**
 * 获取设备对应的唯一多态策略描述符。
 * 对离线导入的 iOS `.logcat` 文件自动复用 iOS 的列宽、徽章与去噪钩子，同时保留离线文件标题与只读能力。
 */
export function getDevicePlatformDescriptor(
  device?: Pick<DeviceInfo, "platform" | "serial" | "isOfflineFile"> | null,
  serial = ""
): DevicePlatformDescriptor {
  const kind = resolveDevicePlatform(device, serial);
  if (kind === "offline" && device?.platform === "ios") {
    return OFFLINE_IOS_DESCRIPTOR;
  }
  return DEVICE_PLATFORM_REGISTRY[kind];
}

/** 兼容别名：等价于 `getDevicePlatformDescriptor` */
export const getDevicePlatformAdapter = getDevicePlatformDescriptor;

/**
 * 解析当前设备生效的能力集合（优先使用后端下发的 `capabilities`，缺省时取策略描述符默认能力）。
 */
export function resolveDeviceCapabilities(device?: DeviceInfo | null): DeviceCapabilities {
  if (device?.capabilities) return device.capabilities;
  if (!device) return DEVICE_PLATFORM_REGISTRY.android.defaultCaps;
  return getDevicePlatformDescriptor(device).defaultCaps;
}

/** 判断设备是否为指定平台的在线（`device`）设备 */
export function isOnlinePlatformDevice(
  device: DeviceInfo | null | undefined,
  kind: "android" | "ios"
): boolean {
  return Boolean(
    device &&
      !device.isOfflineFile &&
      device.state === "device" &&
      resolveDevicePlatform(device) === kind
  );
}

/** 判断设备是否可用于 Android 专属工具窗口（ADB 工具箱 / 存储检查器 / APK 检查器 / 抓包代理 / Wi-Fi 转连） */
export function isAndroidToolEligible(device?: DeviceInfo | null): boolean {
  return isOnlinePlatformDevice(device, "android");
}

/** 判断设备是否可在设备文件浏览器中被列为在线可浏览目标 */
export function isOnlineExplorerDevice(device?: DeviceInfo | null): boolean {
  return Boolean(
    device &&
      !device.isOfflineFile &&
      device.state === "device" &&
      resolveDeviceCapabilities(device).deviceExplorer
  );
}
