/**
 * @file 单行日志详情检查器抽屉（LogDetailDrawer）
 * 展示选中日志条目的完整元信息与正文，支持原文 / 美化 JSON / R8 还原多视图切换与一键复制。
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { isNoMappingError, retraceText } from "../api/tauri";
import { Copy, Sparkles, X } from "lucide-react";
import { LogEntry } from "../types";
import { extractFirstJsonPayload, formatTimestamp } from "../utils/formatters";
import { copyText } from "../utils/clipboard";
import { extractPackageHint, openStackLocation, STACK_LINK_RE } from "../utils/stackLink";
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
  const retraceSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
    const seq = ++retraceSeqRef.current;
    const targetId = entry.id;
    try {
      const res = await retraceText(entry.message);
      if (!mountedRef.current || retraceSeqRef.current !== seq) return;
      setRetracedText(res);
      setRetraceEntryId(targetId);
      setTab("retrace");
    } catch (err) {
      if (!mountedRef.current || retraceSeqRef.current !== seq) return;
      onShowToast(
        isNoMappingError(err)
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
    const res = await openStackLocation(rawParen, externalEditorCmd, projectRoot, pkgHint);
    onShowToast(res.status === "opened" ? t.toastOpenedEditor(res.label) : t.toastCopied(res.label));
  };

  const renderWithStackLinks = (text: string) => {
    const parts = text.split(STACK_LINK_RE);
    if (parts.length === 1) return text;
    return parts.map((p, idx) => {
      if (idx % 2 === 1) {
        const packageHint = extractPackageHint(parts[idx - 1] ?? "");
        return (
          <span
            key={idx}
            role="link"
            tabIndex={0}
            className="stack-link"
            title={t.clickCopySource}
            onClick={() => handleStackLink(p, packageHint)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                handleStackLink(p, packageHint);
              }
            }}
          >
            {p}
          </span>
        );
      }
      return p;
    });
  };

  return (
    <div className={`crash-drawer detail-drawer ${embedded ? "embedded" : ""}`}>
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
              type="button"
              className="icon-btn"
              title={t.ctxCopyMsg}
              aria-label={t.ctxCopyMsg}
              onClick={async () => {
                try {
                  await copyText(displayContent);
                  onShowToast(t.toastCopiedMsg);
                } catch (e) {
                  onShowToast(t.toastActionFailed(String(e)));
                }
              }}
            >
              <Copy size={13} />
            </button>
          )}
          {!embedded && (
            <button type="button" className="icon-btn" title={t.close} aria-label={t.close} onClick={onClose}>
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
            <span>{t.detailMetaLevel}: {entry.level}</span>
            {entry.tag && <span>Tag: {entry.tag}</span>}
            {(entry.packageName || entry.processName) && (
              <span>{t.detailMetaPkg}: {entry.packageName || entry.processName}</span>
            )}
          </div>
          <pre className="detail-content mono">{renderWithStackLinks(displayContent)}</pre>
        </div>
      )}
    </div>
  );
};
