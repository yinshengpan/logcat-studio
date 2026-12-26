/**
 * @file 主题化确认对话框组件（ConfirmModal）
 * 替代浏览器原生 `window.confirm()`，支持 IntelliJ New UI 深/浅主题、危险按钮高亮与 `Esc` 关闭。
 */
import React, { useId, useRef } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, X } from "lucide-react";
import { useFocusTrap } from "../../hooks/useFocusTrap";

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
  /** 可选附加复选框（如「保留数据」「完成后重启」） */
  checkbox?: {
    label: string;
    checked: boolean;
    onChange: (checked: boolean) => void;
  };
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
  checkbox,
  onConfirm,
  onCancel,
}) => {
  const titleId = useId();
  const descId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  useFocusTrap(cardRef, true, {
    initialFocusRef: danger ? cancelBtnRef : confirmBtnRef,
    onEscape: onCancel,
  });

  // 通过 Portal 挂载到 document.body，防止嵌套在含 transform/overflow 的弹窗内被裁切或误触外层遮罩
  return createPortal(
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
            {danger && <AlertTriangle size={15} strokeWidth={1.5} color="var(--marker-error)" aria-hidden="true" />}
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
          <div>{message}</div>
          {checkbox && (
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                marginTop: 12,
                fontSize: 12,
                color: "var(--text-secondary)",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={checkbox.checked}
                onChange={(e) => checkbox.onChange(e.target.checked)}
              />
              <span>{checkbox.label}</span>
            </label>
          )}
        </div>
        <div className="modal-footer">
          <button ref={cancelBtnRef} type="button" className="ij-btn" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            className={`ij-btn ${danger ? "danger" : "primary"}`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
