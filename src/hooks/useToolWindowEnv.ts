/**
 * @file 独立工具窗口公共环境 Hook
 * 统一收敛「ADB 工具箱 / Xlog 解密 / 应用存储检查器」三个独立窗口的主题与语言实时同步、
 * 别名读取、无延迟显窗、浏览器快捷键拦截、`Cmd/Ctrl+W` 关窗与右下角 Toast 通知。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { showMainWindow } from "../api/tauri";
import { I18N, resolveLanguage, type I18nMessages } from "../i18n";
import type { LanguageMode, PackageAliases, ThemeMode } from "../types";
import { IS_MAC } from "../utils/platform";

export const WORKSPACE_STORAGE_KEY = "logcat_studio_workspace_v1";

export interface ToolWindowPrefs {
  themeMode: ThemeMode;
  language: LanguageMode;
  aliases: PackageAliases;
  /** 由非通配符别名提取并去重排序的包名候选列表 */
  aliasPackages: string[];
}

/**
 * 从 localStorage 读取主窗口保存的主题、语言与包名别名偏好。
 */
export function readToolWindowPrefs(): ToolWindowPrefs {
  try {
    const raw = localStorage.getItem(WORKSPACE_STORAGE_KEY);
    if (!raw) {
      return { themeMode: "system", language: "auto", aliases: { mine: [] }, aliasPackages: [] };
    }
    const parsed = JSON.parse(raw) as {
      settings?: { themeMode?: ThemeMode; language?: LanguageMode };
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
    };
  } catch {
    return { themeMode: "system", language: "auto", aliases: { mine: [] }, aliasPackages: [] };
  }
}

export interface UseToolWindowEnvOptions {
  /** 根据当前语言包返回原生窗口标题（会自动附加 ` — Logcat Studio`） */
  getWindowTitle: (t: I18nMessages) => string;
  /** 用户按下 `Cmd/Ctrl+W`（且无模态弹窗）时关闭当前独立窗口 */
  onCloseWindow: () => Promise<unknown> | void;
}

export interface ToolWindowEnv {
  prefs: ToolWindowPrefs;
  resolvedTheme: "dark" | "light";
  resolvedLang: "zh" | "en";
  t: I18nMessages;
  toast: string | null;
  showToast: (msg: string) => void;
}

/**
 * 统一管理独立工具窗口的跨窗口偏好同步、文档主题、显窗、快捷键守卫与 Toast。
 * 刻意不调用 `setWindowTheme`，避免覆盖主窗口或引发额外原生主题回写竞态。
 */
export function useToolWindowEnv({
  getWindowTitle,
  onCloseWindow,
}: UseToolWindowEnvOptions): ToolWindowEnv {
  const [prefs, setPrefs] = useState<ToolWindowPrefs>(readToolWindowPrefs);
  const [systemDark, setSystemDark] = useState(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onCloseWindow);
  onCloseRef.current = onCloseWindow;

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
  const windowTitle = getWindowTitle(t);

  useLayoutEffect(() => {
    document.documentElement.setAttribute("data-theme", resolvedTheme);
    document.documentElement.lang = resolvedLang === "zh" ? "zh-CN" : "en";
    document.title = `${windowTitle} — Logcat Studio`;
  }, [resolvedTheme, resolvedLang, windowTitle]);

  // 下一宏任务立即显窗（不依赖隐藏 WebView 容易被节流的双 rAF）
  useEffect(() => {
    const timer = window.setTimeout(() => {
      showMainWindow().catch(() => {});
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  // 独立窗口快捷键守卫：拦截刷新/打印/导航/生产 DevTools，支持 Cmd/Ctrl+W 关闭当前窗口
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const keyLower = e.key.toLowerCase();
      const meta = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const isReloadOrPrint =
        e.key === "F5" ||
        (meta && !e.altKey && (keyLower === "r" || keyLower === "p" || keyLower === "u"));
      const isFindOrCaret =
        (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "F3" || e.key === "F7")) ||
        (meta && !e.altKey && keyLower === "g");
      const isHistoryNav =
        (e.altKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          (e.key === "ArrowLeft" || e.key === "ArrowRight")) ||
        (IS_MAC && meta && !e.altKey && !e.shiftKey && (e.key === "[" || e.key === "]"));
      const isProdDevtools =
        import.meta.env.PROD &&
        e.key === "F12" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey;
      if (isReloadOrPrint || isFindOrCaret || isHistoryNav || isProdDevtools) {
        e.preventDefault();
        return;
      }
      if (
        meta &&
        !e.altKey &&
        !e.shiftKey &&
        keyLower === "w" &&
        !document.querySelector('[aria-modal="true"]')
      ) {
        e.preventDefault();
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

  return { prefs, resolvedTheme, resolvedLang, t, toast, showToast };
}
