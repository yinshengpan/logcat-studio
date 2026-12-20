/**
 * @file 主题化确认对话框组件（ConfirmModal）
 * 替代浏览器原生 `window.confirm()`，支持 IntelliJ New UI 深/浅主题、危险按钮高亮与 `Esc` 关闭。
 */
import React, { useEffect, useId, useRef } from "react";
import { AlertTriangle, X } from "lucide-react";
import { isTopMostModal, useFocusTrap } from "../../hooks/useFocusTrap";

interface ConfirmModalProps {
  /** 弹窗标题 */
  title: string;
  /** 确认提示正文 */
  message: string;
  /** 确认按钮文案 */
  confirmLabel: string;
  /** 取消按钮文案 */
  cancelLabel: string;
  /** 是否为高危操作（确认按钮标红） */
  danger?: boolean;
  /** 用户点击确认回调 */
  onConfirm: () => void;
  /** 用户点击取消或按 Esc 回调 */
  onCancel: () => void;
}

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  title,
  message,
  confirmLabel,
  cancelLabel,
  danger = false,
  onConfirm,
  onCancel,
}) => {
  const titleId = useId();
  const descId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  useFocusTrap(cardRef, true);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (!isTopMostModal(cardRef.current)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div
        ref={cardRef}
        tabIndex={-1}
        className="modal-card"
        style={{ width: 420 }}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span id={titleId} style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
            {danger && <AlertTriangle size={15} strokeWidth={1.5} color="#f75464" aria-hidden="true" />}
            {title}
          </span>
          <button
            type="button"
            className="icon-btn"
            title={cancelLabel}
            aria-label={cancelLabel}
            onClick={onCancel}
          >
            <X size={15} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
        <div id={descId} className="modal-body" style={{ fontSize: 12.5, lineHeight: 1.6, whiteSpace: "pre-line" }}>
          {message}
        </div>
        <div className="modal-footer">
          <button type="button" className="ij-btn" autoFocus={danger} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`ij-btn ${danger ? "danger" : "primary"}`}
            autoFocus={!danger}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
