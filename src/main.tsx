/**
 * @file 应用前端入口模块
 * 负责注册全局未捕获异常上报、提供根级 React 错误边界兜底渲染，并挂载主应用组件。
 */

import React from "react";
import ReactDOM from "react-dom/client";
import { reportFrontendError } from "./api/tauri";
import { recordClientDiagnosticError } from "./utils/diagnostics";
import { STORAGE_KEYS } from "./utils/storageKeys";
import {
  dismissAppSplash,
  hasNativeStartupSplash,
  removeHtmlSplashImmediately,
  revealMainWindowOnce,
  revealMainWindowWithSplash,
} from "./utils/startupSplash";
import "./styles/intellij-new-ui.css";

// 首帧挂载前同步读取本地主题偏好并写入 data-theme，消除冷启亮暗闪烁
try {
  const raw = localStorage.getItem(STORAGE_KEYS.WORKSPACE);
  const parsed = raw ? (JSON.parse(raw) as { settings?: { themeMode?: string } }) : null;
  const mode = parsed?.settings?.themeMode;
  const resolved =
    mode === "dark" || mode === "light"
      ? mode
      : window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  document.documentElement.setAttribute("data-theme", resolved);
} catch {
  // 忽略本地存储读取异常
}

const windowKind = new URLSearchParams(window.location.search).get("window");

// 独立工具窗口或 macOS / Windows 小屏启动卡环境下移除 HTML `#app-splash`（避免双重叠加）；
// 主窗口在有小屏启动卡时直接并行加载挂载，Linux / 预览先显窗让出首帧绘制时机再挂载主界面。
const nativeSplashActive = !windowKind && hasNativeStartupSplash();
let mainAppModulePromise: Promise<typeof import("./App")> | null = null;
if (windowKind) {
  removeHtmlSplashImmediately();
} else if (nativeSplashActive) {
  removeHtmlSplashImmediately();
  mainAppModulePromise = import("./App");
} else {
  revealMainWindowWithSplash();
}

// 主窗口与各独立工具窗口均按需懒加载，避免副窗口下载/解析主界面模块树
const App = React.lazy(() => mainAppModulePromise ?? import("./App"));
const StorageInspectorApp = React.lazy(
  () => import("./components/storage/StorageInspectorApp")
);
const AdbToolsApp = React.lazy(
  () => import("./components/modals/adb/AdbToolsApp")
);
const XlogDecodeApp = React.lazy(
  () => import("./components/modals/XlogDecodeApp")
);
const ApkInspectorApp = React.lazy(
  () => import("./components/apk/ApkInspectorApp")
);
const NetworkProxyApp = React.lazy(
  () => import("./components/proxy/NetworkProxyApp")
);
const IosMirrorApp = React.lazy(
  () => import("./components/ios/IosMirrorApp")
);

/**
 * 将前端运行时错误信息上报给 Tauri Rust 后端记录日志。
 * @param msg 需要记录的错误描述信息
 * @returns 无返回值
 */
function reportError(msg: string) {
  recordClientDiagnosticError("frontend", msg);
  try {
    reportFrontendError(msg).catch(() => {});
  } catch {
    // 在非 Tauri 运行环境（如纯浏览器预览）下忽略调用异常
  }
}

// 捕获 React 渲染树之外的同步脚本错误与资源加载异常
window.addEventListener("error", (ev) => {
  reportError(`window.error: ${ev.message} at ${ev.filename}:${ev.lineno}:${ev.colno}`);
});

// 捕获未处理的 Promise 拒绝异常，防止异步错误静默丢失
window.addEventListener("unhandledrejection", (ev) => {
  reportError(`unhandledrejection: ${String(ev.reason)}`);
});

// 全局屏蔽 WebView 原生右键菜单（Reload / Back / Forward），仅在编辑框或选中文本上放行原生复制/粘贴
window.addEventListener("contextmenu", (ev) => {
  if (ev.defaultPrevented) return;
  const target = ev.target;
  if (
    target instanceof Element &&
    target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')
  ) {
    return;
  }
  const sel = window.getSelection();
  if (
    sel &&
    !sel.isCollapsed &&
    sel.toString().length > 0 &&
    target instanceof Node &&
    sel.containsNode(target, true)
  ) {
    return;
  }
  ev.preventDefault();
});

// 冒泡阶段兜底拦截未消费的拖放事件，防止浏览器默认导航跳转（保留 Tab 拖拽排序与 Tauri 原生文件拖入）
window.addEventListener("dragover", (ev) => {
  if (ev.defaultPrevented) return;
  ev.preventDefault();
  if (ev.dataTransfer) {
    ev.dataTransfer.dropEffect = "none";
  }
});
window.addEventListener("drop", (ev) => {
  if (ev.defaultPrevented) return;
  ev.preventDefault();
});

/**
 * 根级 React 错误边界组件。
 * 当子组件树发生未捕获的渲染异常时展示可读的错误堆栈页面，避免整个窗口白屏。
 */
class RootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  /** 将子组件抛出的异常转换为错误状态以触发降级界面渲染 */
  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  /** 捕获渲染异常详情并同步上报至后端日志文件 */
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    reportError(`ReactError: ${error.message}\n${error.stack || ""}\n${info.componentStack || ""}`);
    // 首帧渲染崩溃时立即移除启动层并展示窗口，确保错误兜底页可见
    dismissAppSplash(true);
    revealMainWindowOnce();
  }

  render() {
    if (this.state.error) {
      const isZh = (navigator.language || "").toLowerCase().startsWith("zh");
      return (
        <div
          style={{
            padding: 24,
            background: "var(--bg-editor, #1e1f22)",
            color: "var(--marker-error, #f75464)",
            fontFamily: "var(--font-mono, monospace)",
            height: "100vh",
            overflow: "auto",
            userSelect: "text",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <h3 style={{ margin: 0 }}>
              {isZh ? "Logcat Studio 渲染错误" : "Logcat Studio Render Error"}
            </h3>
            <div style={{ display: "flex", gap: 8 }}>
              {windowKind === null && (
                <button
                  type="button"
                  onClick={() => {
                    try {
                      localStorage.removeItem(STORAGE_KEYS.WORKSPACE);
                    } catch {
                      // ignore
                    }
                    window.location.reload();
                  }}
                  style={{
                    padding: "4px 12px",
                    borderRadius: 5,
                    border: "1px solid var(--border-error, #6b3438)",
                    background: "var(--error-surface, #3c2326)",
                    color: "var(--error-text, #f75464)",
                    cursor: "pointer",
                    fontSize: 12,
                  }}
                >
                  {isZh ? "重置工作区并重载" : "Reset Workspace & Reload"}
                </button>
              )}
              <button
                type="button"
                onClick={() => window.location.reload()}
                style={{
                  padding: "4px 12px",
                  borderRadius: 5,
                  border: "1px solid var(--border-strong, #43454a)",
                  background: "var(--bg-elevated, #2b2d30)",
                  color: "var(--text-primary, #bcbec4)",
                  cursor: "pointer",
                  fontSize: 12,
                }}
              >
                {isZh ? "重新加载" : "Reload"}
              </button>
            </div>
          </div>
          <pre style={{ whiteSpace: "pre-wrap" }}>
            {this.state.error.message}
            {"\n"}
            {this.state.error.stack}
          </pre>
        </div>
      );
    }
    return this.props.children;
  }
}

// 初始化 React 19 根节点并启用严格模式挂载应用
const mountRoot = () => {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <RootErrorBoundary>
        <React.Suspense
          fallback={<div style={{ width: "100%", height: "100%", background: "var(--bg-window)" }} />}
        >
          {windowKind === "storage" ? (
            <StorageInspectorApp />
          ) : windowKind === "adb-tools" ? (
            <AdbToolsApp />
          ) : windowKind === "xlog" ? (
            <XlogDecodeApp />
          ) : windowKind === "apk-inspector" ? (
            <ApkInspectorApp />
          ) : windowKind === "network-proxy" ? (
            <NetworkProxyApp />
          ) : windowKind === "ios-mirror" ? (
            <IosMirrorApp />
          ) : (
            <App />
          )}
        </React.Suspense>
      </RootErrorBoundary>
    </React.StrictMode>
  );
};

// Linux / 预览主窗口先让出首帧绘制时机，确保 HTML 启动层立即可见；附 50ms 兜底防隐藏窗口 rAF 被节流
if (!windowKind && !nativeSplashActive) {
  let mounted = false;
  let fallbackTimer = 0;
  const runMount = () => {
    if (mounted) return;
    mounted = true;
    window.clearTimeout(fallbackTimer);
    mountRoot();
  };
  window.requestAnimationFrame(() => {
    window.setTimeout(runMount, 0);
  });
  fallbackTimer = window.setTimeout(runMount, 50);
} else {
  mountRoot();
}
