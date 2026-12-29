/**
 * @file 跨平台设备策略适配器（多态抽象层）
 * 将 Android、iOS 与离线日志会话的差异（列宽、存储检查器兼容类型、工具窗口资格、标题格式等）
 * 收敛到统一的 [`DevicePlatformAdapter`] 策略对象中，避免 UI 组件散落手写 `serial.startsWith("ios://")`。
 */
import type { I18nMessages } from "../i18n";
import type { DeviceInfo, StorageKind } from "../types";

/** 设备平台分类（离线虚拟文件单独建模，内部通过 `device.platform` 保留原始来源） */
export type DevicePlatformKind = "android" | "ios" | "offline";

/** 跨平台设备策略契约 */
export interface DevicePlatformAdapter {
  readonly kind: DevicePlatformKind;
  /** 返回日志视口 PID/PID-TID 列的推荐字符宽度 */
  pidColumnWidth(showTid: boolean): number;
  /** 判断该设备在设备文件浏览器中是否支持直接打开指定类型的 Storage 检查器 */
  supportsStorageKind(storageKind: StorageKind): boolean;
  /** 生成设备选择器的悬停完整提示文本 */
  formatTriggerTitle(device: DeviceInfo, t: I18nMessages): string;
}

/** 判定序列号是否属于实时 iOS 虚拟命名空间（`ios://...`） */
export function isLiveIosSerial(serial: string): boolean {
  return serial.startsWith("ios://");
}

/** 判定序列号是否属于离线虚拟日志文件（`offline://...`） */
export function isOfflineSerial(serial: string): boolean {
  return serial.startsWith("offline://");
}

/** 判定设备（含离线导入的 iOS `.logcat` 文件）是否源于 iOS 平台 */
export function isIosLikeDevice(device?: Pick<DeviceInfo, "platform" | "serial"> | null, serial = ""): boolean {
  if (device?.platform === "ios") return true;
  const effectiveSerial = serial || device?.serial || "";
  return isLiveIosSerial(effectiveSerial);
}

/** 解析设备所属的顶层平台分类（优先离线文件，再 iOS，其余为 Android） */
export function resolveDevicePlatform(
  device?: Pick<DeviceInfo, "platform" | "serial" | "isOfflineFile"> | null,
  serial = ""
): DevicePlatformKind {
  const effectiveSerial = serial || device?.serial || "";
  if (device?.isOfflineFile || isOfflineSerial(effectiveSerial)) {
    return "offline";
  }
  if (device?.platform === "ios" || isLiveIosSerial(effectiveSerial)) {
    return "ios";
  }
  return "android";
}

/** 判断设备是否为可用于 Android 专属工具窗口（ADB 工具箱 / 存储检查器 / APK 检查器 / 抓包代理）的在线设备 */
export function isAndroidToolEligible(device: DeviceInfo): boolean {
  return (
    !device.isOfflineFile &&
    resolveDevicePlatform(device) === "android" &&
    device.state === "device"
  );
}

const ANDROID_ADAPTER: DevicePlatformAdapter = {
  kind: "android",
  pidColumnWidth: (showTid) => (showTid ? 13 : 5),
  supportsStorageKind: () => true,
  formatTriggerTitle: (device) => `${device.model} (${device.serial})`,
};

const IOS_ADAPTER: DevicePlatformAdapter = {
  kind: "ios",
  // Darwin Mach thread_id 通常为 7~9 位数字，PID-TID 需 15ch 避免压盖 Tag 列
  pidColumnWidth: (showTid) => (showTid ? 15 : 6),
  // iOS 沙盒侧目前支持伴随拉取 WAL/journal 的 SQLite 只读检视
  supportsStorageKind: (storageKind) => storageKind === "sqlite",
  formatTriggerTitle: (device) =>
    `${device.model} (iOS · ${device.serial.replace(/^ios:\/\//, "")})`,
};

const OFFLINE_ADAPTER: DevicePlatformAdapter = {
  kind: "offline",
  pidColumnWidth: (showTid) => (showTid ? 13 : 5),
  supportsStorageKind: () => false,
  formatTriggerTitle: (device) => {
    const cleanModel = device.model.replace(/^📄\s*/, "");
    return device.platform === "ios"
      ? `${cleanModel} (iOS · ${device.serial})`
      : `${cleanModel} (${device.serial})`;
  },
};

/**
 * 获取设备对应的多态策略适配器。
 * 对离线导入的 iOS `.logcat` 文件自动复用 iOS 的 PID-TID 列宽，但标题仍按离线文件格式呈现。
 */
export function getDevicePlatformAdapter(
  device?: Pick<DeviceInfo, "platform" | "serial" | "isOfflineFile"> | null,
  serial = ""
): DevicePlatformAdapter {
  const kind = resolveDevicePlatform(device, serial);
  if (kind === "ios") return IOS_ADAPTER;
  if (kind === "offline") {
    if (device?.platform === "ios") {
      return {
        ...OFFLINE_ADAPTER,
        pidColumnWidth: IOS_ADAPTER.pidColumnWidth,
      };
    }
    return OFFLINE_ADAPTER;
  }
  return ANDROID_ADAPTER;
}
