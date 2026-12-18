/**
 * @file Wi-Fi ADB 无线连接与配对弹窗组件。
 * 支持通过 `adb connect` 直接连接已开启无线调试端口的设备，以及 Android 11+ 的 `adb pair` 配对码配对流程。
 */
import React, { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { X } from "lucide-react";
import { I18nMessages } from "../../i18n";

/** WifiAdbModal 组件的入参定义。 */
interface WifiAdbModalProps {
  /** 国际化文案字典对象。 */
  t: I18nMessages;
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
}

/**
 * Wi-Fi 无线调试连接与配对弹窗组件。
 * @param props 组件属性
 * @param props.t 国际化文案对象
 * @param props.onClose 关闭弹窗回调
 */
export const WifiAdbModal: React.FC<WifiAdbModalProps> = ({ t, onClose }) => {
  // 默认预填常见局域网网段前缀，减少用户手动输入 IP 时的击键次数
  const [connectAddr, setConnectAddr] = useState("192.168.1.");
  // Android 11+ 无线调试配对地址（IP:配对端口，通常与连接端口不同）
  const [pairAddr, setPairAddr] = useState("");
  // 设备开发者选项中生成的 6 位无线配对码
  const [pairCode, setPairCode] = useState("");
  // 最近一次 connect/pair 命令返回的标准输出或错误信息
  const [status, setStatus] = useState("");
  // 防止命令执行期间重复触发并发 ADB 调用
  const [busy, setBusy] = useState(false);

  // 执行 `adb connect <address>` 建立无线调试连接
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

  // 执行 `adb pair <address> <code>` 完成首次无线配对（配对完成后仍需使用设备展示的调试端口执行 connect）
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
        {/* 弹窗标题栏 */}
        <div className="modal-header">
          <span>{t.wifiModalTitle}</span>
          <button className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body">
          {/* 无线连接区块（adb connect） */}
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

          {/* Android 11+ 无线配对区块（adb pair） */}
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

          {/* 命令执行回显状态框 */}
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
