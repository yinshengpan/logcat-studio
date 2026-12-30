/**
 * @file 编辑并重放 HTTP/HTTPS 请求弹窗（ProxyReplayModal）
 */
import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Copy, Loader2, Send, Sparkles, X } from "lucide-react";
import { copyText } from "../../utils/clipboard";
import { IS_MAC } from "../../utils/hostPlatform";
import { proxyReplayRequest } from "../../api/tauri";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import type { I18nMessages } from "../../i18n";
import type { ProxyFlowDetail } from "../../types";
import { formatBackendError } from "../../utils/errorMessages";
import { parseJsonView } from "../../utils/jsonHighlight";
import { filterReplayHeaders, parseHeadersText } from "./proxyHelpers";

const METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"];

export interface ProxyReplayModalProps {
  open: boolean;
  source: ProxyFlowDetail | null;
  onReplayed: (newFlowId: number) => void;
  onToast: (msg: string) => void;
  onClose: () => void;
  t: I18nMessages;
}

/** 编辑并重放 HTTP/HTTPS 请求弹窗组件。 */
export const ProxyReplayModal: React.FC<ProxyReplayModalProps> = ({
  open,
  source,
  onReplayed,
  onToast,
  onClose,
  t,
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(cardRef, open, { onEscape: onClose });

  const [method, setMethod] = useState("GET");
  const [url, setUrl] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const openSeqRef = useRef(0);

  useEffect(() => {
    openSeqRef.current += 1;
    if (!open || !source) return;
    setMethod(source.summary.method || "GET");
    setUrl(source.summary.url || "");
    const filtered = filterReplayHeaders(source.reqHeaders);
    setHeadersText(filtered.map((h) => `${h.name}: ${h.value}`).join("\n"));
    setBody(source.reqBody.kind === "empty" ? "" : (source.reqBody.text ?? ""));
    setSending(false);
    setModalError(null);
  }, [open, source]);

  useEffect(() => {
    return () => {
      openSeqRef.current += 1;
    };
  }, []);

  if (!open) return null;

  const methodOptions = METHODS.includes(method) ? METHODS : [method, ...METHODS];

  const handleSend = async () => {
    if (!url.trim() || sending) return;
    const seq = openSeqRef.current;
    setSending(true);
    setModalError(null);
    try {
      const flowId = await proxyReplayRequest({
        method,
        url: url.trim(),
        headers: parseHeadersText(headersText),
        body,
      });
      if (openSeqRef.current !== seq) return;
      onReplayed(flowId);
      onClose();
    } catch (e) {
      if (openSeqRef.current === seq) {
        const msg = formatBackendError(e, t);
        setModalError(msg);
        onToast(msg);
      }
    } finally {
      if (openSeqRef.current === seq) {
        setSending(false);
      }
    }
  };

  return (
    <div className="modal-backdrop">
      <div
        ref={cardRef}
        className="modal-card proxy-replay-modal"
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="proxy-replay-modal-title"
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
            void handleSend();
          }
        }}
      >
        <div className="modal-header">
          <div id="proxy-replay-modal-title" className="proxy-modal-title">
            <Send size={15} strokeWidth={1.6} aria-hidden="true" />
            <span>{t.proxyReplayModalTitle}</span>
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
                onClick={() => void copyText(modalError).then(() => onToast(t.copiedBtn))}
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
          <div className="proxy-app-check-row">
            <select
              className="ij-input mono"
              style={{ width: 92 }}
              aria-label={t.proxyColMethod}
              value={method}
              onChange={(e) => setMethod(e.target.value)}
            >
              {methodOptions.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
            <input
              type="text"
              className="ij-input mono"
              style={{ flex: 1 }}
              aria-label="URL"
              value={url}
              placeholder="https://api.example.com/..."
              onChange={(e) => setUrl(e.target.value)}
            />
          </div>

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
                  const parsed = parseJsonView(body);
                  if (parsed.isValidJson) setBody(parsed.pretty);
                }}
              >
                <Sparkles size={10} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.proxyFormatJsonBtn}</span>
              </button>
            </div>
            <textarea
              className="ij-input mono proxy-textarea is-body"
              rows={8}
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="ij-btn" onClick={onClose}>
            {t.close}
          </button>
          <button
            type="button"
            className="ij-btn primary"
            disabled={!url.trim() || sending}
            onClick={() => void handleSend()}
          >
            {sending ? (
              <Loader2 size={12} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
            ) : (
              <Send size={12} strokeWidth={1.5} aria-hidden="true" />
            )}
            <span>{t.proxyReplaySendBtn}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
