/**
 * @file 宿主机操作系统（macOS / Windows / Linux）抽象与策略适配器模块
 * 集中收敛前端与运行 OS 相关的平台检测、托盘/Dock 能力、设置搜索关键词及 iOS 连接提示，
 * 避免各 UI 组件散落 `!IS_MAC && !IS_WINDOWS` 反推逻辑。
 */
import type { I18nMessages } from "../i18n";

/** 受支持的宿主机操作系统标识（可扩展新系统） */
export type HostOs = "macos" | "windows" | "linux";

/**
 * 根据 navigator 平台与 UA 字符串检测宿主机 OS（纯函数，便于单测）。
 */
export function detectHostOs(
  platformStr = typeof navigator !== "undefined" ? navigator.platform || "" : "",
  userAgent = typeof navigator !== "undefined" ? navigator.userAgent || "" : ""
): HostOs {
  const hint = `${platformStr} ${userAgent}`;
  if (/Win/i.test(hint)) return "windows";
  if (/Mac/i.test(hint)) return "macos";
  return "linux";
}

/** 当前运行宿主机操作系统 */
export const HOST_OS: HostOs = detectHostOs();

/** 当前是否运行在 macOS 平台 */
export const IS_MAC: boolean = HOST_OS === "macos";

/** 当前是否运行在 Windows 平台 */
export const IS_WINDOWS: boolean = HOST_OS === "windows";

/** 当前是否运行在 Linux 平台 */
export const IS_LINUX: boolean = HOST_OS === "linux";

/** 当前平台的修饰键文字名称（macOS 为 "Cmd"，Windows/Linux 为 "Ctrl"） */
export const MOD_KEY_LABEL: string = IS_MAC ? "Cmd" : "Ctrl";

/** 宿主机平台策略适配器契约 */
export interface HostOsAdapter {
  readonly os: HostOs;
  readonly supportsTray: boolean;
  readonly supportsHideDock: boolean;
  /** 返回当前 OS 下「设置 → 外观」分区实际展示项对应的检索关键词 */
  getAppearanceSearchKeywords(): string;
  /** 返回当前 OS 下未检测到 iOS 连接服务时的提示文案 */
  getIosUnavailableMessage(t: I18nMessages): string;
}

const BASE_APPEARANCE_KEYWORDS =
  "appearance general theme 主题 dark light system language 语言 auto zh en font 字号 size buffer 缓存 缓冲 default filter tab";

const HOST_OS_ADAPTERS: Record<HostOs, HostOsAdapter> = {
  macos: {
    os: "macos",
    supportsTray: true,
    supportsHideDock: true,
    getAppearanceSearchKeywords: () =>
      `${BASE_APPEARANCE_KEYWORDS} tray 托盘 dock menu menubar 菜单栏 close minimize 驻留`,
    getIosUnavailableMessage: (t) => t.iosBackendUnavailable,
  },
  windows: {
    os: "windows",
    supportsTray: true,
    supportsHideDock: false,
    getAppearanceSearchKeywords: () =>
      `${BASE_APPEARANCE_KEYWORDS} tray 托盘 close minimize 驻留`,
    getIosUnavailableMessage: (t) => t.iosBackendUnavailableWin,
  },
  linux: {
    os: "linux",
    supportsTray: false,
    supportsHideDock: false,
    getAppearanceSearchKeywords: () => BASE_APPEARANCE_KEYWORDS,
    getIosUnavailableMessage: (t) => t.iosBackendUnavailableLinux,
  },
};

/**
 * 获取指定（或当前）宿主机的策略适配器。
 */
export function getHostOsAdapter(os: HostOs = HOST_OS): HostOsAdapter {
  return HOST_OS_ADAPTERS[os];
}
