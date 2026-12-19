/**
 * @file 单行日志详情检查器抽屉（LogDetailDrawer）
 * 展示选中日志条目的完整元信息与正文，支持原文 / 美化 JSON / R8 还原多视图切换与一键复制。
 */
import React, { useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Copy, Sparkles, X } from "lucide-react";
import { LogEntry } from "../types";
import { extractFirstJsonPayload, formatTimestamp } from "../utils/formatters";
import { copyText } from "../utils/clipboard";
import { I18nMessages } from "../i18n";

interface LogDetailDrawerProps {
  /** 国际化文案 */
  t: I18nMessages;
  /** 当前选中的日志条目 */
  entry: LogEntry | null;
  /** 时间戳格式 */
  timestampFormat: "datetime" | "time";
  /** 点击堆栈行跳转外部编辑器 */
  externalEditorCmd: string;
  /** 本地源码根目录 */
  projectRoot: string;
  /** 提示信息回调 */
  onShowToast: (msg: string) => void;
  /** 关闭抽屉回调 */
  onClose: () => void;
  /** 是否嵌入统一 BottomToolWindow 容器 */
  embedded?: boolean;
}

type DetailTab = "raw" | "json" | "retrace";

/**
 * 非模态单行日志详情检查器组件。
 */
export const LogDetailDrawer: React.FC<LogDetailDrawerProps> = ({
  t,
  entry,
  timestampFormat,
  externalEditorCmd,
  projectRoot,
  onShowToast,
  onClose,
  embedded = false,
}) => {
  const [tab, setTab] = useState<DetailTab>("raw");
  const [retracedText, setRetracedText] = useState<string | null>(null);
  const [retraceEntryId, setRetraceEntryId] = useState<number | null>(null);

  const jsonPayload = useMemo(
    () => (entry ? extractFirstJsonPayload(entry.message) : null),
    [entry?.id, entry?.message]
  );

  // 切换日志行时自动重置 Retrace 结果缓存与失效的 JSON Tab
  const activeTab: DetailTab =
    tab === "json" && !jsonPayload
      ? "raw"
      : tab === "retrace" && (!entry || retraceEntryId !== entry.id)
        ? "raw"
        : tab;

  const handleRetrace = async () => {
    if (!entry) return;
    try {
      const res = await invoke<string>("retrace_text", { text: entry.message });
      setRetracedText(res);
      setRetraceEntryId(entry.id);
      setTab("retrace");
    } catch (err) {
      onShowToast(
        String(err).includes("NO_MAPPING")
          ? t.retraceNoMapping
          : t.toastActionFailed(String(err))
      );
    }
  };

  const displayContent =
    !entry
      ? ""
      : activeTab === "json" && jsonPayload
        ? jsonPayload
        : activeTab === "retrace" && retraceEntryId === entry.id && retracedText !== null
          ? retracedText
          : entry.message;

  const handleStackLink = async (rawParen: string, pkgHint?: string) => {
    const clean = rawParen.slice(1, -1);
    const colon = clean.lastIndexOf(":");
    if (colon > 0) {
      const fileName = clean.slice(0, colon);
      const line = parseInt(clean.slice(colon + 1), 10) || 1;
      try {
        const ok = await invoke<boolean>("open_in_external_editor", {
          commandTemplate: externalEditorCmd,
          projectRoot: projectRoot || null,
          fileName,
          line,
          packageHint: pkgHint || null,
        });
        if (ok) {
          onShowToast(t.toastOpenedEditor(clean));
          return;
        }
      } catch {
        // 打开失败回退复制
      }
    }
    await copyText(clean).catch(() => {});
    onShowToast(t.toastCopied(clean));
  };

  const renderWithStackLinks = (text: string) => {
    const stackRe = /(\([A-Za-z0-9_.$]+\.(?:kt|java|cpp|c|h):\d+\))/g;
    const parts = text.split(stackRe);
    if (parts.length === 1) return text;
    return parts.map((p, idx) => {
      if (idx % 2 === 1) {
        const prevText = parts[idx - 1] ?? "";
        const pkgMatch = prevText.match(/([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+)\.[A-Za-z0-9_$]+\.[A-Za-z0-9_$<>]+\s*$/);
        return (
          <span
            key={idx}
            className="stack-link"
            title={t.clickCopySource}
            onClick={() => handleStackLink(p, pkgMatch?.[1])}
          >
            {p}
          </span>
        );
      }
      return p;
    });
  };

  return (
    <div className={`crash-drawer detail-drawer ${embedded ? "embedded" : ""}`} onMouseDown={(e) => e.stopPropagation()}>
      <div className="crash-drawer-header">
        <div className="crash-drawer-title-group">
          {!embedded && <span className="crash-drawer-title">{t.detailInspectorTitle}</span>}
          {entry && (
            <div className="crash-filter-tabs">
              <button
                className={`crash-filter-tab ${activeTab === "raw" ? "active" : ""}`}
                onClick={() => setTab("raw")}
              >
                {t.detailTabRaw}
              </button>
              {jsonPayload && (
                <button
                  className={`crash-filter-tab ${activeTab === "json" ? "active" : ""}`}
                  onClick={() => setTab("json")}
                >
                  JSON
                </button>
              )}
              <button
                className={`crash-filter-tab ${activeTab === "retrace" ? "active" : ""}`}
                onClick={handleRetrace}
              >
                <Sparkles size={11} style={{ marginRight: 3, verticalAlign: "-1px" }} />
                {t.detailTabRetrace}
              </button>
            </div>
          )}
        </div>
        <div className="crash-drawer-actions">
          {entry && (
            <button
              className="icon-btn"
              title={t.ctxCopyMsg}
              onClick={async () => {
                await copyText(displayContent).catch(() => {});
                onShowToast(t.toastCopiedMsg);
              }}
            >
              <Copy size={13} />
            </button>
          )}
          {!embedded && (
            <button className="icon-btn" title={t.close} onClick={onClose}>
              <X size={14} strokeWidth={1.5} />
            </button>
          )}
        </div>
      </div>

      {!entry ? (
        <div className="crash-drawer-empty">{t.detailEmpty}</div>
      ) : (
        <div className="detail-drawer-body">
          <div className="detail-meta-bar mono">
            <span>{formatTimestamp(entry.timestampSec, entry.timestampNanos, timestampFormat)}</span>
            <span>PID: {entry.pid}</span>
            <span>TID: {entry.tid}</span>
            <span>LVL: {entry.level}</span>
            {entry.tag && <span>TAG: {entry.tag}</span>}
            {(entry.packageName || entry.processName) && (
              <span>PKG: {entry.packageName || entry.processName}</span>
            )}
          </div>
          <pre className="detail-content mono">{renderWithStackLinks(displayContent)}</pre>
        </div>
      )}
    </div>
  );
};
