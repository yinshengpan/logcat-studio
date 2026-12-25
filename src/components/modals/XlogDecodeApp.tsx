/**
 * @file 独立「Xlog 解密」窗口根组件
 * 提供与「应用存储检查器」「ADB 工具箱」一致的独立操作系统窗口体验，
 * 实时同步主题与语言偏好，支持直接拖入 `.xlog` 文件或目录，并将已解密日志一键回传主窗口打开。
 */
import React, { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  closeXlogWindow,
  onXlogOpenTarget,
  openLogFileInMain,
  showMainWindow,
  takePendingXlogLaunch,
} from "../../api/tauri";
import { I18N, resolveLanguage } from "../../i18n";
import type { LanguageMode, ThemeMode } from "../../types";
import { IS_MAC } from "../../utils/platform";
import { GlobalTooltip } from "../GlobalTooltip";
import { XlogDecodeModal } from "./XlogDecodeModal";

const WORKSPACE_STORAGE_KEY = "logcat_studio_workspace_v1";

/** 模块级单飞缓存，确保 React 19 StrictMode 双挂载共享同一次冷启动载荷拉取结果 */
let initialXlogLaunchPromise: ReturnType<typeof takePendingXlogLaunch> | null = null;
function getInitialXlogLaunch() {
  if (!initialXlogLaunchPromise) {
    initialXlogLaunchPromise = takePendingXlogLaunch().catch(() => null);
  }
  return initialXlogLaunchPromise;
}

function readWorkspacePrefs(): { themeMode: ThemeMode; language: LanguageMode } {
  try {
    const raw = localStorage.getItem(WORKSPACE_STORAGE_KEY);
    if (!raw) return { themeMode: "system", language: "auto" };
    const parsed = JSON.parse(raw) as {
      settings?: { themeMode?: ThemeMode; language?: LanguageMode };
    };
    const themeMode =
      parsed.settings?.themeMode === "dark" ||
      parsed.settings?.themeMode === "light" ||
      parsed.settings?.themeMode === "system"
        ? parsed.settings.themeMode
        : "system";
    const language =
      parsed.settings?.language === "zh" ||
      parsed.settings?.language === "en" ||
      parsed.settings?.language === "auto"
        ? parsed.settings.language
        : "auto";
    return { themeMode, language };
  } catch {
    return { themeMode: "system", language: "auto" };
  }
}

/**
 * 独立「Xlog 解密」窗口主组件。
 */
export const XlogDecodeApp: React.FC = () => {
  const [prefs, setPrefs] = useState(readWorkspacePrefs);
  const [systemDark, setSystemDark] = useState(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
  const [initialTarget, setInitialTarget] = useState<{ path: string; nonce: number } | null>(
    null
  );

  useEffect(() => {
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === WORKSPACE_STORAGE_KEY) {
        setPrefs(readWorkspacePrefs());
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

  useLayoutEffect(() => {
    document.documentElement.setAttribute("data-theme", resolvedTheme);
    document.documentElement.lang = resolvedLang === "zh" ? "zh-CN" : "en";
    document.title = `${t.xlogModalTitle} — Logcat Studio`;
  }, [resolvedTheme, resolvedLang, t.xlogModalTitle]);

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
        closeXlogWindow().catch(() => {});
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // 先订阅后续跨窗口投递事件，再通过模块级单飞消费初始启动载荷（兼容 React StrictMode 双挂载）
  useEffect(() => {
    let disposed = false;
    let receivedHotLaunch = false;
    const unlistenP = onXlogOpenTarget((payload) => {
      if (!disposed && payload?.path) {
        receivedHotLaunch = true;
        setInitialTarget({ path: payload.path, nonce: Date.now() });
      }
    });

    getInitialXlogLaunch().then((payload) => {
      if (!disposed && !receivedHotLaunch && payload?.path) {
        setInitialTarget({ path: payload.path, nonce: Date.now() });
      }
    });

    return () => {
      disposed = true;
      unlistenP.then((fn) => fn()).catch(() => {});
    };
  }, []);

  // 支持直接将本地 .xlog 文件或目录拖入独立 Xlog 窗口
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((ev) => {
        if (ev.payload.type !== "drop") return;
        const first = ev.payload.paths[0];
        if (!first || disposed) return;
        setInitialTarget({ path: first, nonce: Date.now() });
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);

  const handleOpenDecodedFile = useCallback(async (filePath: string) => {
    await openLogFileInMain(filePath);
  }, []);

  return (
    <>
      <GlobalTooltip />
      <XlogDecodeModal
        t={t}
        initialTarget={initialTarget}
        onOpenDecodedFile={handleOpenDecodedFile}
      />
    </>
  );
};

export default XlogDecodeApp;
