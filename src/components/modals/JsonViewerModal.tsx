/**
 * @file 格式化 JSON 预览弹窗组件。
 * 用于展示从日志消息中提取并格式化后的 JSON 字符串或还原后的堆栈详情，支持一键复制。
 */
import React, { useEffect, useId, useRef, useState } from "react";
import { Copy, X } from "lucide-react";
import { I18nMessages } from "../../i18n";
import { copyText } from "../../utils/clipboard";
import { useFocusTrap } from "../../hooks/useFocusTrap";

/** JsonViewerModal 组件的入参定义。 */
interface JsonViewerModalProps {
  /** 国际化文案字典对象。 */
  t: I18nMessages;
  /** 待展示的格式化 JSON 文本（或其它等宽详情文本）。 */
  jsonText: string;
  /** 可选自定义弹窗标题，未传时默认使用国际化默认标题。 */
  title?: string;
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
}

/**
 * 格式化 JSON 内容预览弹窗。
 * @param props 组件属性
 * @param props.t 国际化文案对象
 * @param props.jsonText 格式化后的文本内容
 * @param props.title 可选弹窗标题
 * @param props.onClose 关闭弹窗回调
 */
export const JsonViewerModal: React.FC<JsonViewerModalProps> = ({
  t,
  jsonText,
  title,
  onClose,
}) => {
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  useFocusTrap(cardRef, true, { onEscape: onClose });
  // 标记是否刚刚完成复制，用于短暂切换按钮反馈文案（挂载生命周期内安全清理定时器）
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    []
  );

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={cardRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="modal-card wide"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* 弹窗标题栏 */}
        <div className="modal-header">
          <span id={titleId}>{title ?? t.jsonModalTitle}</span>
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
        {/* 等宽文本内容预览区 */}
        <div className="modal-body">
          <pre
            className="mono"
            style={{
              margin: 0,
              padding: 12,
              background: "var(--bg-editor)",
              border: "1px solid var(--border-subtle)",
              borderRadius: 6,
              fontSize: 12,
              maxHeight: "60vh",
              overflow: "auto",
              userSelect: "text",
            }}
          >
            {jsonText}
          </pre>
        </div>
        {/* 底部操作按钮：复制与关闭 */}
        <div className="modal-footer">
          <button
            type="button"
            className="ij-btn primary"
            onClick={async () => {
              try {
                await copyText(jsonText);
                setCopied(true);
                if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                copyTimerRef.current = window.setTimeout(() => {
                  copyTimerRef.current = null;
                  setCopied(false);
                }, 1500);
              } catch {
                // 复制失败时不误显示“已复制”
              }
            }}
          >
            <Copy size={13} /> {copied ? t.copiedBtn : t.copyContent}
          </button>
          <button type="button" className="ij-btn" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
};
