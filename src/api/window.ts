/**
 * @file 窗口、系统托盘、外链与更新检查 IPC 子模块
 * 对应后端 `src-tauri/src/lib.rs`、`tray.rs`、`splash.rs`、`update.rs`。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import type { ThemeMode } from "../types";

/** `set_app_tray_mode` 参数对象 */
export interface AppTrayModeParams {
  showTrayIcon: boolean;
  hideDockIcon: boolean;
  closeToTray: boolean;
  lang: "zh" | "en";
}

/** 上报前端未捕获异常到后端标准错误输出（stderr） */
export function reportFrontendError(message: string): Promise<void> {
  return invoke<void>("report_frontend_error", { message });
}

/** 同步顶部菜单栏（macOS）/ 系统托盘（Windows）与隐藏 Dock 模式 */
export function setAppTrayMode(params: AppTrayModeParams): Promise<void> {
  return invoke<void>("set_app_tray_mode", {
    showTrayIcon: params.showTrayIcon,
    hideDockIcon: params.hideDockIcon,
    closeToTray: params.closeToTray,
    lang: params.lang,
  });
}

/** 同步原生窗口标题栏主题 */
export function setWindowTheme(theme: ThemeMode): Promise<void> {
  return invoke<void>("set_window_theme", { theme });
}

/** 首帧绘制完成后显式展示主窗口（消除冷启动黑/白闪） */
export function showMainWindow(): Promise<void> {
  return invoke<void>("show_main_window");
}

/** 关闭或淡出主窗口小屏启动卡（macOS / Windows） */
export function dismissStartupSplash(immediate = false): Promise<void> {
  return invoke<void>("dismiss_startup_splash", { immediate });
}

/** 使用系统默认浏览器打开受白名单约束的外部链接（Linux 便携模式下自动还原宿主 XDG 环境） */
export function openExternalUrl(url: string): Promise<void> {
  return invoke<void>("open_external_url", { url });
}

/** 使用系统默认浏览器打开日志正文中的 `http` / `https` 链接（与官方白名单通道隔离） */
export function openLogUrl(url: string): Promise<void> {
  return invoke<void>("open_log_url", { url });
}

/** 获取 GitHub 最新正式版 Release tag（无 Release 时返回 `null`） */
export function fetchLatestReleaseTag(): Promise<string | null> {
  return invoke<string | null>("fetch_latest_release_tag");
}

/** 监听菜单栏/系统托盘右键触发的「设置...」入口事件 */
export function onTrayOpenSettings(handler: () => void): Promise<UnlistenFn> {
  return listen("tray-open-settings", () => handler());
}

/** 监听后端在活跃任务/运行中代理状态下拦截原生关窗后下发的确认事件 */
export function onToolWindowCloseRequested(handler: () => void): Promise<UnlistenFn> {
  return listen("tool-window-close-requested", () => handler());
}

/** 切换当前独立窗口的「窗口置顶」状态 */
export function setCurrentWindowAlwaysOnTop(alwaysOnTop: boolean): Promise<void> {
  return getCurrentWindow().setAlwaysOnTop(alwaysOnTop);
}

/** 按逻辑像素调整当前独立窗口尺寸（例如按投屏分辨率比例自适应窗口） */
export function resizeCurrentWindowLogical(width: number, height: number): Promise<void> {
  return getCurrentWindow().setSize(new LogicalSize(Math.round(width), Math.round(height)));
}
