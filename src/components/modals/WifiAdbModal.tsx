import React, { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { X } from "lucide-react";
import { I18nMessages } from "../../i18n";

interface WifiAdbModalProps {
  t: I18nMessages;
  onClose: () => void;
}

export const WifiAdbModal: React.FC<WifiAdbModalProps> = ({ t, onClose }) => {
  const [connectAddr, setConnectAddr] = useState("192.168.1.");
  const [pairAddr, setPairAddr] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  const handleConnect = async () => {
    setBusy(true);
    setStatus("");
    try {
      const res = await invoke<string>("wifi_adb_connect", { address: connectAddr });
      setStatus(res.trim() || "Connected");
    } catch (e) {
      setStatus(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handlePair = async () => {
    setBusy(true);
    setStatus("");
    try {
      const res = await invoke<string>("wifi_adb_pair", {
        address: pairAddr,
        code: pairCode,
      });
      setStatus(res.trim() || "Paired");
    } catch (e) {
      setStatus(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card" style={{ width: 440 }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{t.wifiModalTitle}</span>
          <button className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body">
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              {t.adbConnectLabel}
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                className="ij-input mono"
                style={{ flex: 1 }}
                placeholder="192.168.1.50:5555"
                value={connectAddr}
                onChange={(e) => setConnectAddr(e.target.value)}
              />
              <button className="ij-btn primary" disabled={busy} onClick={handleConnect}>
                {t.connectBtn}
              </button>
            </div>
          </div>

          <div className="popup-divider" />

          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              {t.wifiPairLabel}
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                className="ij-input mono"
                style={{ flex: 1 }}
                placeholder="IP:PairingPort"
                value={pairAddr}
                onChange={(e) => setPairAddr(e.target.value)}
              />
              <input
                className="ij-input mono"
                style={{ width: 100 }}
                placeholder={t.pairCodePlaceholder}
                value={pairCode}
                onChange={(e) => setPairCode(e.target.value)}
              />
              <button className="ij-btn" disabled={busy} onClick={handlePair}>
                {t.pairBtn}
              </button>
            </div>
          </div>

          {status && (
            <div
              className="mono"
              style={{
                padding: 8,
                borderRadius: 5,
                background: "var(--bg-editor)",
                border: "1px solid var(--border-subtle)",
                fontSize: 11.5,
              }}
            >
              {status}
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button className="ij-btn" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
};
