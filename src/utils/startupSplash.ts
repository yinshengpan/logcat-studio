/**
 * @file 主窗口冷启动启动层（macOS / Windows 小屏启动卡 + Linux / 预览 HTML `#app-splash`）显窗与退场工具。
 * 无顶层 DOM 副作用，确保 Node 环境 Vitest 可安全导入。
 */
import { dismissStartupSplash, showMainWindow } from "../api/tauri";
import { IS_MAC, IS_WINDOWS } from "./hostPlatform";

/** HTML 启动层至少展示的最短时长（ms），确保启动卡片清晰可见且不拖慢冷启动体感 */
const MIN_SPLASH_VISIBLE_MS = 900;
/** 显窗前等待内联图标解码的最大超时（ms），防止极端环境下阻塞显窗 */
const ICON_DECODE_TIMEOUT_MS = 80;
/** 退场动画完成后强制移除 DOM 节点的兜底超时（ms） */
const SPLASH_REMOVE_FALLBACK_MS = 360;

let mainWindowRevealed = false;
let splashRevealedAt: number | null = null;
let splashDismissed = false;
let nativeSplashDismissed = false;
let revealScheduled = false;

/**
 * 判断当前是否由后端独立小屏启动卡（macOS 原生 AppKit 启动卡 / Windows 独立 `splash.html` 窗口）接管冷启动。
 * 仅在 macOS / Windows 的 Tauri 运行时返回 `true`（Linux 与纯浏览器预览返回 `false`）。
 */
export function hasNativeStartupSplash(): boolean {
  if (!(IS_MAC || IS_WINDOWS) || typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    return false;
  }
  return !new URLSearchParams(window.location.search).get("window");
}

/**
 * 同步移除前端 HTML 启动层 `#app-splash`，不影响 macOS / Windows 独立小屏启动卡。
 * 用于独立工具窗口，以及已挂载小屏启动卡的主窗口（避免双重叠加）。
 */
export function removeHtmlSplashImmediately(): void {
  if (typeof document === "undefined") return;
  const el = document.getElementById("app-splash");
  if (el) el.remove();
}

/**
 * 幂等地调用后端 `showMainWindow` 展示主窗口，并记录首次显窗时间戳。
 */
export function revealMainWindowOnce(): void {
  if (mainWindowRevealed) return;
  mainWindowRevealed = true;
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    splashRevealedAt = performance.now();
  }
  // macOS / Windows 主窗口由后端小屏启动卡接管，不额外调用 showMainWindow 抢焦
  if (hasNativeStartupSplash()) return;
  try {
    showMainWindow().catch(() => {});
  } catch {
    // 非 Tauri 预览环境忽略调用异常
  }
}

/**
 * 在主窗口启动层图标完成解码后（附 80ms 超时兜底），于下一宏任务立即显窗，
 * 确保 Linux / 预览主窗口出现瞬间居中图标、应用名称与主题背景已完整合成。
 */
export function revealMainWindowWithSplash(): void {
  if (mainWindowRevealed || revealScheduled) return;
  revealScheduled = true;

  const scheduleReveal = () => {
    window.setTimeout(revealMainWindowOnce, 0);
  };

  if (typeof document === "undefined" || typeof window === "undefined") {
    revealMainWindowOnce();
    return;
  }

  const iconEl = document.querySelector<HTMLImageElement>("#app-splash .app-splash-icon");
  if (!iconEl || typeof iconEl.decode !== "function") {
    scheduleReveal();
    return;
  }

  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    window.clearTimeout(timer);
    scheduleReveal();
  };
  const timer = window.setTimeout(finish, ICON_DECODE_TIMEOUT_MS);
  iconEl.decode().then(finish, finish);
}

/**
 * 幂等地通知后端关闭原生启动覆层，并移除前端 HTML 启动层 `#app-splash`。
 * - 当 `immediate` 为 `true` 或用户开启了系统「减少动态效果」时跳过过渡立即移除；
 * - 否则保证最短展示时长后平滑淡出并清理 DOM。
 * @param immediate 是否跳过最短展示与淡出过渡立即移除
 */
export function dismissAppSplash(immediate = false): void {
  const prefersReducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const skipMotion = immediate || prefersReducedMotion;

  if (!nativeSplashDismissed && hasNativeStartupSplash()) {
    nativeSplashDismissed = true;
    try {
      dismissStartupSplash(skipMotion).catch(() => {});
    } catch {
      // 非 Tauri 预览环境忽略调用异常
    }
  }

  if (splashDismissed) return;
  splashDismissed = true;

  if (typeof document === "undefined" || typeof window === "undefined") return;
  const el = document.getElementById("app-splash");
  if (!el) return;

  if (skipMotion) {
    el.remove();
    return;
  }

  const startLeaving = () => {
    if (!el.isConnected) return;
    let removed = false;
    const cleanup = () => {
      if (removed) return;
      removed = true;
      window.clearTimeout(fallbackTimer);
      el.removeEventListener("transitionend", onTransitionEnd);
      el.remove();
    };
    const onTransitionEnd = (ev: TransitionEvent) => {
      if (ev.target === el && ev.propertyName === "opacity") {
        cleanup();
      }
    };
    el.addEventListener("transitionend", onTransitionEnd);
    const fallbackTimer = window.setTimeout(cleanup, SPLASH_REMOVE_FALLBACK_MS);
    el.classList.add("is-leaving");
  };

  const now =
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : null;
  const elapsed =
    splashRevealedAt !== null && now !== null ? now - splashRevealedAt : MIN_SPLASH_VISIBLE_MS;
  const waitMs = Math.max(0, MIN_SPLASH_VISIBLE_MS - elapsed);

  if (waitMs > 0) {
    window.setTimeout(startLeaving, waitMs);
  } else {
    startLeaving();
  }
}
