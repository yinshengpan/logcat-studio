/**
 * @file 抓包断点拦截实时编辑弹窗（ProxyBreakpointModal）
 * 展示挂起中的请求/响应断点队列，支持实时修改 Method/URL/Status/Headers/Body 后应用继续、原样放行或中止返回 502。
 */
import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Copy, FastForward, OctagonPause, Play, Sparkles, X, XOctagon } from "lucide-react";
import { copyText } from "../../utils/clipboard";
import { IS_MAC } from "../../utils/hostPlatform";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import type { I18nMessages } from "../../i18n";
import type {
  ProxyBreakpointHit,
  ProxyBreakpointResolution,
} from "../../types";
import { formatBackendError } from "../../utils/errorMessages";
import { parseJsonView } from "../../utils/jsonHighlight";
import { clampHttpStatus, parseHeadersText } from "./proxyHelpers";

export interface ProxyBreakpointModalProps {
  open: boolean;
  hits: ProxyBreakpointHit[];
  onResolve: (id: string, resolution: ProxyBreakpointResolution) => Promise<void>;
  onToast?: (msg: string) => void;
  onClose: () => void;
  t: I18nMessages;
}

/** 实时断点拦截检查与编辑弹窗组件。 */
export const ProxyBreakpointModal: React.FC<ProxyBreakpointModalProps> = ({
  open,
  hits,
  onResolve,
  onToast,
  onClose,
  t,
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(cardRef, open && hits.length > 0, { onEscape: onClose });

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [method, setMethod] = useState("");
  const [url, setUrl] = useState("");
  const [status, setStatus] = useState("200");
  const [headersText, setHeadersText] = useState("");
  const [bodyText, setBodyText] = useState("");
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const activeHit = hits.find((h) => h.id === selectedId) ?? hits[0] ?? null;

  useEffect(() => {
    if (!activeHit) return;
    setSelectedId(activeHit.id);
    setMethod(activeHit.method);
    setUrl(activeHit.url);
    setStatus(String(activeHit.status ?? 200));
    setHeadersText(activeHit.headers.map((h) => `${h.name}: ${h.value}`).join("\n"));
    setBodyText(activeHit.bodyText);
    setModalError(null);
  }, [activeHit?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!open || !activeHit) return null;

  const isReq = activeHit.phase === "request";

  const canContinue = !isReq || (Boolean(method.trim()) && Boolean(url.trim()));

  const submit = async (action: ProxyBreakpointResolution["action"]) => {
    if (busy || (action === "continue" && !canContinue)) return;
    setBusy(true);
    setModalError(null);
    try {
      if (action === "continue") {
        await onResolve(activeHit.id, {
          action: "continue",
          ...(isReq
            ? { method: method.trim(), url: url.trim() }
            : { status: clampHttpStatus(status, 200) }),
          headers: parseHeadersText(headersText),
          bodyText,
        });
      } else {
        await onResolve(activeHit.id, { action });
      }
    } catch (e) {
      const msg = formatBackendError(e, t);
      setModalError(msg);
      onToast?.(msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div
        ref={cardRef}
        className="modal-card proxy-bp-modal"
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="proxy-bp-modal-title"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (
            (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
            !e.altKey &&
            e.key === "Enter" &&
            !e.nativeEvent.isComposing &&
            e.keyCode !== 229
          ) {
            e.preventDefault();
            void submit("continue");
          }
        }}
      >
        <div className="modal-header">
          <div id="proxy-bp-modal-title" className="proxy-modal-title">
            <OctagonPause size={15} strokeWidth={1.6} aria-hidden="true" />
            <span>{t.proxyBpModalTitle}</span>
            <span className={`tw-badge mono ${isReq ? "accent" : "warn"}`}>
              {isReq ? t.proxyBpPhaseReq : t.proxyBpPhaseRes}
            </span>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={t.close}
            onClick={onClose}
          >
            <X size={14} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </div>

        {hits.length > 1 && (
          <div className="proxy-bp-queue" role="tablist">
            {hits.map((h) => (
              <button
                key={h.id}
                type="button"
                role="tab"
                aria-selected={h.id === activeHit.id}
                className={`proxy-filter-pill mono ${
                  h.id === activeHit.id ? "is-active" : ""
                }`}
                onClick={() => setSelectedId(h.id)}
              >
                {h.phase === "request" ? "REQ" : "RES"} #{h.flowId} {h.method}
              </button>
            ))}
          </div>
        )}

        <div className="modal-body proxy-rules-body">
          {modalError && (
            <div className="tw-error-banner" role="alert" style={{ borderRadius: 6, marginBottom: 4 }}>
              <AlertTriangle size={13} strokeWidth={1.6} aria-hidden="true" />
              <span style={{ flex: 1, minWidth: 0, wordBreak: "break-word" }}>{modalError}</span>
              <button
                type="button"
                className="icon-btn"
                style={{ width: 20, height: 20 }}
                title={t.copyContent}
                aria-label={t.copyContent}
                onClick={() => void copyText(modalError).then(() => onToast?.(t.copiedBtn))}
              >
                <Copy size={12} strokeWidth={1.6} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                style={{ width: 20, height: 20 }}
                title={t.close}
                aria-label={t.close}
                onClick={() => setModalError(null)}
              >
                <X size={12} strokeWidth={1.6} aria-hidden="true" />
              </button>
            </div>
          )}
          {isReq ? (
            <div className="proxy-app-check-row">
              <input
                type="text"
                className="ij-input mono"
                style={{ width: 84 }}
                aria-label={t.proxyColMethod}
                value={method}
                onChange={(e) => setMethod(e.target.value)}
              />
              <input
                type="text"
                className="ij-input mono"
                style={{ flex: 1 }}
                aria-label="URL"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </div>
          ) : (
            <div className="proxy-app-check-row">
              <span className="proxy-muted mono">{activeHit.method}</span>
              <span className="mono proxy-detail-url" title={activeHit.url}>
                {activeHit.url}
              </span>
              <input
                type="number"
                className="ij-input mono"
                style={{ width: 78 }}
                aria-label={t.proxyColStatus}
                min={100}
                max={599}
                value={status}
                onChange={(e) => setStatus(e.target.value)}
              />
            </div>
          )}

          {activeHit.bodyTruncated && (
            <div className="proxy-inline-note is-warn">
              <AlertTriangle size={12} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.proxyBpTruncatedHint}</span>
            </div>
          )}

          <label className="proxy-field-label">
            <span>{t.proxyReplayHeadersLabel}</span>
            <textarea
              className="ij-input mono proxy-textarea"
              rows={5}
              value={headersText}
              onChange={(e) => setHeadersText(e.target.value)}
            />
          </label>

          <div className="proxy-field-label">
            <div className="proxy-field-head">
              <span>{t.proxyReplayBodyLabel}</span>
              <button
                type="button"
                className="ij-btn"
                style={{ height: 20, fontSize: 10.5 }}
                onClick={() => {
                  const parsed = parseJsonView(bodyText);
                  if (parsed.isValidJson) setBodyText(parsed.pretty);
                }}
              >
                <Sparkles size={10} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.proxyFormatJsonBtn}</span>
              </button>
            </div>
            <textarea
              className="ij-input mono proxy-textarea is-body"
              rows={8}
              value={bodyText}
              onChange={(e) => setBodyText(e.target.value)}
            />
          </div>
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="ij-btn proxy-stop-btn"
            style={{ marginRight: "auto" }}
            disabled={busy}
            onClick={() => void submit("abort")}
          >
            <XOctagon size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyBpAbortBtn}</span>
          </button>
          <button
            type="button"
            className="ij-btn"
            disabled={busy}
            onClick={() => void submit("passthrough")}
          >
            <FastForward size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyBpPassthroughBtn}</span>
          </button>
          <button
            type="button"
            className="ij-btn primary"
            disabled={busy || !canContinue}
            onClick={() => void submit("continue")}
          >
            <Play size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyBpContinueBtn}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
