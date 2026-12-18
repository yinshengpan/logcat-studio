import React, { useState } from "react";
import { Copy, X } from "lucide-react";
import { I18nMessages } from "../../i18n";

interface JsonViewerModalProps {
  t: I18nMessages;
  jsonText: string;
  title?: string;
  onClose: () => void;
}

export const JsonViewerModal: React.FC<JsonViewerModalProps> = ({
  t,
  jsonText,
  title,
  onClose,
}) => {
  const [copied, setCopied] = useState(false);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card wide" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{title ?? t.jsonModalTitle}</span>
          <button className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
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
        <div className="modal-footer">
          <button
            className="ij-btn primary"
            onClick={() => {
              navigator.clipboard.writeText(jsonText);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            <Copy size={13} /> {copied ? t.copiedBtn : t.copyJson}
          </button>
          <button className="ij-btn" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
};
