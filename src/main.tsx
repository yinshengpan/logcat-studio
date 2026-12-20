/**
 * @file 应用前端入口模块
 * 负责注册全局未捕获异常上报、提供根级 React 错误边界兜底渲染，并挂载主应用组件。
 */

import React from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import "./styles/intellij-new-ui.css";
import App from "./App";

/**
 * 将前端运行时错误信息上报给 Tauri Rust 后端记录日志。
 * @param msg 需要记录的错误描述信息
 * @returns 无返回值
 */
function reportError(msg: string) {
  try {
    invoke("report_frontend_error", { message: msg }).catch(() => {});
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
  }

  render() {
    if (this.state.error) {
      return (
        <div
          style={{
            padding: 24,
            background: "#1e1f22",
            color: "#f75464",
            fontFamily: "monospace",
            height: "100vh",
            overflow: "auto",
            userSelect: "text",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <h3 style={{ margin: 0 }}>Logcat Studio Render Error</h3>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                padding: "4px 12px",
                borderRadius: 5,
                border: "1px solid #43454a",
                background: "#2b2d30",
                color: "#bcbec4",
                cursor: "pointer",
                fontSize: 12,
              }}
            >
              重新加载 / Reload
            </button>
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

// 初始化 React 18 根节点并启用严格模式挂载应用
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </React.StrictMode>
);
