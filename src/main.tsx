import React from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import "./styles/intellij-new-ui.css";
import App from "./App";

function reportError(msg: string) {
  try {
    invoke("report_frontend_error", { message: msg }).catch(() => {});
  } catch {
    // ignore outside Tauri
  }
}

window.addEventListener("error", (ev) => {
  reportError(`window.error: ${ev.message} at ${ev.filename}:${ev.lineno}:${ev.colno}`);
});

window.addEventListener("unhandledrejection", (ev) => {
  reportError(`unhandledrejection: ${String(ev.reason)}`);
});

class RootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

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
          <h3>Logcat Studio Render Error</h3>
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

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </React.StrictMode>
);
