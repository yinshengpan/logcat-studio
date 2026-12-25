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

/** 当前平台的修饰键文字名称（macOS 为 "Cmd"，Windows/Linux 为 "Ctrl"） */
export const MOD_KEY_LABEL: string = IS_MAC ? "Cmd" : "Ctrl";
