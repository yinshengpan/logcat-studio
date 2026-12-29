/**
 * @file 抓包正文放大查看模态弹窗（ProxyBodyExpandModal）
 * 遵循 `useFocusTrap` 与 `Cmd/Ctrl+F` 快捷搜索聚焦规范。
 */
import React, { useEffect, useId, useRef } from "react";
import { X } from "lucide-react";
import { isTopMostModal, useFocusTrap } from "../../hooks/useFocusTrap";
import type { I18nMessages } from "../../i18n";
import type { ProxyDecodedBody } from "../../types";
import { IS_MAC } from "../../utils/hostPlatform";

export interface ProxyBodyExpandSaveOptions {
  flowId: number;
  side: "request" | "response" | "ws";
  wsFrameId?: number | null;
  mime: string | null;
  kind: ProxyDecodedBody["kind"];
}

export interface ProxyBodyExpandModalProps {
  title: string;
  body: ProxyDecodedBody;
  resetKey: string;
  flowId?: number;
  side?: "request" | "response" | "ws";
  wsFrameId?: number | null;
  lineNumbers?: boolean;
  onToggleLineNumbers?: (next: boolean) => void;
  onCopy: (text: string) => void;
  onSaveBody?: (opts: ProxyBodyExpandSaveOptions) => void;
  onClose: () => void;
  renderViewer: (props: {
    body: ProxyDecodedBody;
    resetKey: string;
    flowId?: number;
    side?: "request" | "response" | "ws";
    wsFrameId?: number | null;
    title: string;
    lineNumbers?: boolean;
    onToggleLineNumbers?: (next: boolean) => void;
    onCopy: (text: string) => void;
    onSaveBody?: (opts: ProxyBodyExpandSaveOptions) => void;
    isExpandedModal: boolean;
    t: I18nMessages;
  }) => React.ReactNode;
  t: I18nMessages;
}

/** 放大查看正文的模态弹窗。 */
export const ProxyBodyExpandModalShell: React.FC<ProxyBodyExpandModalProps> = ({
  title,
  body,
  resetKey,
  flowId,
  side,
  wsFrameId,
  lineNumbers,
  onToggleLineNumbers,
  onCopy,
  onSaveBody,
  onClose,
  renderViewer,
  t,
}) => {
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const backdropPressRef = useRef(false);

  useFocusTrap(cardRef, true, { onEscape: onClose });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (!isTopMostModal(cardRef.current)) return;
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        const input = cardRef.current?.querySelector<HTMLInputElement>(
          ".proxy-body-search-input"
        );
        if (input) {
          e.preventDefault();
          e.stopPropagation();
          input.focus();
          input.select();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        backdropPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropPressRef.current && e.target === e.currentTarget) onClose();
        backdropPressRef.current = false;
      }}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="modal-card proxy-body-expand-card"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span id={titleId} className="mono proxy-expand-title" title={title}>
            {title}
          </span>
          <button
            type="button"
            className="icon-btn"
            title={t.close}
            aria-label={t.close}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        <div className="modal-body proxy-body-expand-body">
          {renderViewer({
            body,
            resetKey: `${resetKey}-expanded`,
            flowId,
            side,
            wsFrameId,
            title,
            lineNumbers,
            onToggleLineNumbers,
            onCopy,
            onSaveBody,
            isExpandedModal: true,
            t,
          })}
        </div>
      </div>
    </div>
  );
};
