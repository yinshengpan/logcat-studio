/**
 * @file 跨平台操作系统检测与快捷键文案工具模块
 * 统一判断当前运行平台（macOS / Windows / Linux），用于标题栏拖拽区与快捷键标签动态适配。
 */

/** 当前是否运行在 macOS 平台 */
export const IS_MAC: boolean =
  typeof navigator !== "undefined" &&
  /Mac/i.test(navigator.platform || navigator.userAgent || "");

/** 当前是否运行在 Windows 平台 */
export const IS_WINDOWS: boolean =
  typeof navigator !== "undefined" &&
  /Win/i.test(navigator.platform || navigator.userAgent || "");

/** 当前是否运行在 Linux 平台（排除 Android） */
export const IS_LINUX: boolean =
  typeof navigator !== "undefined" &&
  /Linux/i.test(navigator.platform || navigator.userAgent || "") &&
  !/Android/i.test(navigator.userAgent || "");

/** 当前平台的修饰键文字名称（macOS 为 "Cmd"，Windows/Linux 为 "Ctrl"） */
export const MOD_KEY_LABEL: string = IS_MAC ? "Cmd" : "Ctrl";

/** 当前平台的快捷键前缀符号（macOS 为 "⌘"，Windows/Linux 为 "Ctrl+"） */
export const MOD_SYMBOL: string = IS_MAC ? "⌘" : "Ctrl+";

/** 当前平台名称文本（用于指南标题等展示） */
export const OS_NAME_LABEL: string = IS_MAC ? "macOS" : "Windows / Linux";
