/**
 * @file 独立工具窗口公共环境 Hook
 * 统一收敛「ADB 工具箱 / Xlog 解密 / 应用存储检查器 / APK 检查器 / 网络抓包」五个独立窗口的主题与语言实时同步、
 * 别名读取、无延迟显窗、浏览器快捷键拦截、`Cmd/Ctrl+W` 关窗与右下角 Toast 通知。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { onToolWindowCloseRequested, showMainWindow } from "../api/tauri";
import { I18N, resolveLanguage, type I18nMessages } from "../i18n";
import type {
  AppSettings,
  LanguageMode,
  PackageAliases,
  ShortcutActionId,
  ThemeMode,
} from "../types";
import { copyText } from "../utils/clipboard";
import {
  DEFAULT_KEYMAP,
  isBrowserDefaultShortcut,
  matchesShortcut,
  resolveKeymap,
} from "../utils/keymap";
import { IS_MAC } from "../utils/hostPlatform";
import { STORAGE_KEYS } from "../utils/storageKeys";

export const WORKSPACE_STORAGE_KEY = STORAGE_KEYS.WORKSPACE;

export interface ToolWindowPrefs {
  themeMode: ThemeMode;
  language: LanguageMode;
  aliases: PackageAliases;
  /** 由非通配符别名提取并去重排序的包名候选列表 */
  aliasPackages: string[];
  /** 主窗口实时同步的快捷键映射表 */
  keymap: Record<ShortcutActionId, string>;
  /** 主窗口实时同步的等宽代码字号（10–22px） */
  fontSize: number;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

/**
 * 判断独立工具窗口中的键盘事件是否应触发关闭当前窗口（隔离 IME、已解绑快捷键、输入框内 Option/AltGr 与打开态模态弹窗）。
 */
export function shouldTriggerToolWindowClose(params: {
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "keyCode"> & {
    getModifierState?: (keyArg: string) => boolean;
  };
  closeBinding: string;
  isEditable: boolean;
  hasOpenModal: boolean;
  isMac?: boolean;
}): boolean {
  const { event, closeBinding, isEditable, hasOpenModal, isMac = IS_MAC } = params;
  if (event.isComposing || event.keyCode === 229) return false;
  if (!closeBinding || hasOpenModal) return false;
  if (
    isEditable &&
    ((isMac && event.altKey && !event.metaKey && !event.ctrlKey) ||
      (typeof event.getModifierState === "function" && event.getModifierState("AltGraph")))
  ) {
    return false;
  }
  return matchesShortcut(event as KeyboardEvent, closeBinding, isMac);
}

/**
 * 从 localStorage 读取主窗口保存的主题、语言、快捷键、字号与包名别名偏好。
 */
export function readToolWindowPrefs(): ToolWindowPrefs {
  try {
    const raw = localStorage.getItem(WORKSPACE_STORAGE_KEY);
    if (!raw) {
      return {
        themeMode: "system",
        language: "auto",
        aliases: { mine: [] },
        aliasPackages: [],
        keymap: { ...DEFAULT_KEYMAP },
        fontSize: 12,
      };
    }
    const parsed = JSON.parse(raw) as {
      settings?: {
        themeMode?: ThemeMode;
        language?: LanguageMode;
        keymap?: AppSettings["keymap"];
        fontSize?: number;
      };
      aliases?: Record<string, unknown>;
    };
    const themeMode: ThemeMode =
      parsed.settings?.themeMode === "dark" ||
      parsed.settings?.themeMode === "light" ||
      parsed.settings?.themeMode === "system"
        ? parsed.settings.themeMode
        : "system";
    const language: LanguageMode =
      parsed.settings?.language === "zh" ||
      parsed.settings?.language === "en" ||
      parsed.settings?.language === "auto"
        ? parsed.settings.language
        : "auto";
    const rawFontSize = parsed.settings?.fontSize;
    const fontSize =
      typeof rawFontSize === "number" && Number.isFinite(rawFontSize)
        ? Math.max(10, Math.min(22, Math.round(rawFontSize)))
        : 12;
    const keymap = resolveKeymap(parsed.settings?.keymap);
    const aliases: PackageAliases =
      parsed.aliases && typeof parsed.aliases === "object"
        ? (parsed.aliases as PackageAliases)
        : { mine: [] };
    const pkgs = new Set<string>();
    if (parsed.aliases && typeof parsed.aliases === "object") {
      for (const arr of Object.values(parsed.aliases)) {
        if (!Array.isArray(arr)) continue;
        for (const p of arr) {
          if (typeof p === "string" && p.trim() && !p.includes("*")) {
            pkgs.add(p.trim());
          }
        }
      }
    }
    return {
      themeMode,
      language,
      aliases,
      aliasPackages: Array.from(pkgs).sort(),
      keymap,
      fontSize,
    };
  } catch {
    return {
      themeMode: "system",
      language: "auto",
      aliases: { mine: [] },
      aliasPackages: [],
      keymap: { ...DEFAULT_KEYMAP },
      fontSize: 12,
    };
  }
}

export interface UseToolWindowEnvOptions {
  /** 根据当前语言包返回原生窗口标题（会自动附加 ` — Logcat Studio`） */
  getWindowTitle: (t: I18nMessages) => string;
  /** 用户按下 `Cmd/Ctrl+W`（且无模态弹窗）时关闭当前独立窗口 */
  onCloseWindow: () => Promise<unknown> | void;
  /** 可选：在 `Cmd/Ctrl+W` 关窗前拦截校验，返回 `false` 时阻止默认关窗 */
  onBeforeCloseWindow?: () => boolean;
}

export interface ToolWindowEnv {
  prefs: ToolWindowPrefs;
  resolvedTheme: "dark" | "light";
  resolvedLang: "zh" | "en";
  t: I18nMessages;
  toast: string | null;
  showToast: (msg: string) => void;
  copyErrorText: (msg: string) => void;
}

/**
 * 统一管理独立工具窗口的跨窗口偏好同步、文档主题、显窗、快捷键守卫与 Toast。
 * 刻意不调用 `setWindowTheme`，避免覆盖主窗口或引发额外原生主题回写竞态。
 */
export function useToolWindowEnv({
  getWindowTitle,
  onCloseWindow,
  onBeforeCloseWindow,
}: UseToolWindowEnvOptions): ToolWindowEnv {
  const [prefs, setPrefs] = useState<ToolWindowPrefs>(readToolWindowPrefs);
  const [systemDark, setSystemDark] = useState(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onCloseWindow);
  onCloseRef.current = onCloseWindow;
  const onBeforeCloseRef = useRef(onBeforeCloseWindow);
  onBeforeCloseRef.current = onBeforeCloseWindow;
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  // 实时同步主窗口主题、语言与包名别名变更
  useEffect(() => {
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === WORKSPACE_STORAGE_KEY) {
        setPrefs(readToolWindowPrefs());
      }
    };
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onMedia = (ev: MediaQueryListEvent) => setSystemDark(ev.matches);
    window.addEventListener("storage", onStorage);
    mq.addEventListener("change", onMedia);
    return () => {
      window.removeEventListener("storage", onStorage);
      mq.removeEventListener("change", onMedia);
    };
  }, []);

  const resolvedTheme: "dark" | "light" =
    prefs.themeMode === "system" ? (systemDark ? "dark" : "light") : prefs.themeMode;
  const resolvedLang = resolveLanguage(prefs.language);
  const t = I18N[resolvedLang];
  const tRef = useRef(t);
  tRef.current = t;
  const windowTitle = getWindowTitle(t);

  useLayoutEffect(() => {
    document.documentElement.setAttribute("data-theme", resolvedTheme);
    document.documentElement.lang = resolvedLang === "zh" ? "zh-CN" : "en";
    document.documentElement.style.setProperty("--tool-mono-font-size", `${prefs.fontSize}px`);
    document.title = `${windowTitle} — Logcat Studio`;
  }, [resolvedTheme, resolvedLang, windowTitle, prefs.fontSize]);

  // 下一宏任务立即显窗（不依赖隐藏 WebView 容易被节流的双 rAF）
  useEffect(() => {
    const timer = window.setTimeout(() => {
      showMainWindow().catch(() => {});
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  // 监听后端在有活跃任务/代理时拦截原生关窗按钮下发的事件，统一走 onBeforeCloseWindow 确认流
  useEffect(() => {
    let disposed = false;
    const unlistenPromise = onToolWindowCloseRequested(() => {
      if (disposed) return;
      if (onBeforeCloseRef.current && !onBeforeCloseRef.current()) {
        return;
      }
      Promise.resolve(onCloseRef.current()).catch(() => {});
    });
    return () => {
      disposed = true;
      unlistenPromise.then((fn) => fn()).catch(() => {});
    };
  }, []);

  // 独立窗口快捷键守卫：拦截刷新/打印/导航/生产 DevTools，并严格按用户配置的 `closePaneOrTab` 关闭当前窗口
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const alreadyPrevented = e.defaultPrevented;
      if (isBrowserDefaultShortcut(e, import.meta.env.PROD)) {
        e.preventDefault();
        // 仅对裸 F5 提前返回，允许绑定在 Mod+R / F3 等组合上的自定义关闭快捷键继续命中
        if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key === "F5") {
          return;
        }
      }
      if (alreadyPrevented) {
        return;
      }
      const closeBinding = prefsRef.current.keymap.closePaneOrTab;
      if (
        shouldTriggerToolWindowClose({
          event: e,
          closeBinding,
          isEditable: isEditableTarget(e.target),
          hasOpenModal: Boolean(document.querySelector('[aria-modal="true"]')),
        })
      ) {
        e.preventDefault();
        if (onBeforeCloseRef.current && !onBeforeCloseRef.current()) {
          return;
        }
        Promise.resolve(onCloseRef.current()).catch(() => {});
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2200);
  }, []);

  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    },
    []
  );

  const copyErrorText = useCallback(
    (msg: string) => {
      void copyText(msg)
        .then(() => showToast(tRef.current.copiedBtn))
        .catch(() => {});
    },
    [showToast]
  );

  return { prefs, resolvedTheme, resolvedLang, t, toast, showToast, copyErrorText };
}
