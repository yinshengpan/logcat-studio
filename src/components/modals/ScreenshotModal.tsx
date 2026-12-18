import React, { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Copy, Download, X } from "lucide-react";
import { I18nMessages } from "../../i18n";

interface ScreenshotModalProps {
  t: I18nMessages;
  dataUrl: string;
  deviceModel: string;
  onClose: () => void;
}

export const ScreenshotModal: React.FC<ScreenshotModalProps> = ({
  t,
  dataUrl,
  deviceModel,
  onClose,
}) => {
  const [notice, setNotice] = useState("");

  const copyImage = async () => {
    try {
      await invoke("copy_base64_png_to_clipboard", { dataUrl });
      setNotice(t.copiedImageNotice);
    } catch (e) {
      setNotice(String(e));
    }
  };

  const savePng = async () => {
    const path = await saveDialog({
      defaultPath: `screenshot-${Date.now()}.png`,
      filters: [{ name: "PNG Image", extensions: ["png"] }],
    });
    if (path) {
      await invoke("save_base64_png", { dataUrl, filePath: path });
      setNotice(t.savedPngNotice);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card" style={{ width: 520 }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{t.screenshotTitle(deviceModel)}</span>
          <button className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body" style={{ alignItems: "center" }}>
          <img
            src={dataUrl}
            alt="Device Screenshot"
            style={{
              maxHeight: "62vh",
              maxWidth: "100%",
              borderRadius: 6,
              border: "1px solid var(--border-subtle)",
            }}
          />
          {notice && <span style={{ color: "var(--accent)", fontSize: 12 }}>{notice}</span>}
        </div>
        <div className="modal-footer">
          <button className="ij-btn" onClick={copyImage}>
            <Copy size={13} /> {t.copyClipboard}
          </button>
          <button className="ij-btn primary" onClick={savePng}>
            <Download size={13} /> {t.savePng}
          </button>
        </div>
      </div>
    </div>
  );
};
