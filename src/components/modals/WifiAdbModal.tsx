/**
 * @file Wi-Fi ADB 无线连接与配对弹窗组件。
 * 支持通过 `adb connect` 直接连接已开启无线调试端口的设备，以及 Android 11+ 的 `adb pair` 配对码配对流程。
 */
import React, { useEffect, useId, useRef, useState } from "react";
import {
  listMdnsDevices,
  switchUsbToWifi,
  wifiAdbConnect,
  wifiAdbPair,
  type MdnsService,
} from "../../api/tauri";
import { RefreshCw, X } from "lucide-react";
import { DeviceInfo } from "../../types";
import { isAndroidToolEligible } from "../../utils/devicePlatform";
import { I18nMessages } from "../../i18n";
import { extractConnectedWifiSerial } from "../../utils/querySyntax";
import { useFocusTrap } from "../../hooks/useFocusTrap";

/** WifiAdbModal 组件的入参定义。 */
interface WifiAdbModalProps {
  /** 国际化文案字典对象。 */
  t: I18nMessages;
  /** 当前已连接设备列表（用于展示一键 USB 转 Wi-Fi） */
  devices?: DeviceInfo[];
  /** 连接成功后请求刷新全局设备列表 */
  onRefreshDevices?: () => Promise<DeviceInfo[]> | void;
  /** 连接成功后一键切换当前窗格到目标无线设备 */
  onSelectDevice?: (serial: string) => Promise<void> | void;
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
}

export const WifiAdbModal: React.FC<WifiAdbModalProps> = React.memo(({
  t,
  devices = [],
  onRefreshDevices,
  onSelectDevice,
  onClose,
}) => {
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const backdropPressRef = useRef(false);
  useFocusTrap(cardRef, true, { onEscape: onClose });
  // 默认留空并展示示例 placeholder，避免用户误点连接无效前缀
  const [connectAddr, setConnectAddr] = useState("");
  // Android 11+ 无线调试配对地址（IP:配对端口，通常与连接端口不同）
  const [pairAddr, setPairAddr] = useState("");
  // 设备开发者选项中生成的 6 位无线配对码
  const [pairCode, setPairCode] = useState("");
  // 最近一次 connect/pair 命令返回的标准输出或错误信息
  const [status, setStatus] = useState("");
  // 最近一次成功连接的无线设备序列号（用于一键切换）
  const [connectedSerial, setConnectedSerial] = useState<string | null>(null);
  // 防止命令执行期间重复触发并发 ADB 调用
  const [busy, setBusy] = useState(false);
  // mDNS 自动发现的局域网无线调试设备
  const [mdnsList, setMdnsList] = useState<MdnsService[]>([]);
  const [scanningMdns, setScanningMdns] = useState(false);
  const connectInputRef = useRef<HTMLInputElement>(null);
  const pairCodeInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const mdnsSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    connectInputRef.current?.focus();
    return () => {
      mountedRef.current = false;
      mdnsSeqRef.current += 1;
    };
  }, []);

  const usbDevices = devices.filter(
    (d) => isAndroidToolEligible(d) && d.connectionType === "usb"
  );

  const scanMdns = async () => {
    const seq = ++mdnsSeqRef.current;
    setScanningMdns(true);
    try {
      const list = await listMdnsDevices();
      if (mountedRef.current && seq === mdnsSeqRef.current) {
        setMdnsList(list);
      }
    } catch {
      if (mountedRef.current && seq === mdnsSeqRef.current) {
        setMdnsList([]);
      }
    } finally {
      if (mountedRef.current && seq === mdnsSeqRef.current) {
        setScanningMdns(false);
      }
    }
  };

  useEffect(() => {
    scanMdns();
  }, []);

  const handleUsbToWifi = async (serial: string) => {
    setBusy(true);
    setStatus("");
    setConnectedSerial(null);
    try {
      const res = await switchUsbToWifi(serial);
      if (!mountedRef.current) return;
      setStatus(res || t.wifiStatusSwitched);
      const matched = extractConnectedWifiSerial(res);
      if (matched) {
        setConnectedSerial(matched);
        await onRefreshDevices?.();
      }
    } catch (e) {
      if (mountedRef.current) setStatus(String(e));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  // 执行 `adb connect <address>` 建立无线调试连接
  const handleConnect = async () => {
    setBusy(true);
    setStatus("");
    setConnectedSerial(null);
    try {
      const res = await wifiAdbConnect(connectAddr);
      if (!mountedRef.current) return;
      setStatus(res.trim() || t.wifiStatusConnected);
      const matched = extractConnectedWifiSerial(res);
      if (matched) {
        setConnectedSerial(matched);
        await onRefreshDevices?.();
      }
    } catch (e) {
      if (mountedRef.current) setStatus(String(e));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  // 执行 `adb pair <address> <code>` 完成首次无线配对（配对完成后仍需使用设备展示的调试端口执行 connect）
  const handlePair = async () => {
    setBusy(true);
    setStatus("");
    try {
      const res = await wifiAdbPair(pairAddr, pairCode);
      if (!mountedRef.current) return;
      setStatus(res.trim() || t.wifiStatusPaired);
    } catch (e) {
      if (mountedRef.current) setStatus(String(e));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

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
        className="modal-card"
        style={{ width: 480 }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* 弹窗标题栏 */}
        <div className="modal-header">
          <span id={titleId}>{t.wifiModalTitle}</span>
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
        <div className="modal-body">
          {/* 无线连接区块（adb connect） */}
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              {t.adbConnectLabel}
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                ref={connectInputRef}
                className="ij-input mono"
                style={{ flex: 1, minWidth: 0 }}
                placeholder="192.168.1.50:5555"
                value={connectAddr}
                onChange={(e) => setConnectAddr(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229 &&
                    !busy &&
                    connectAddr.trim()
                  ) {
                    e.preventDefault();
                    handleConnect();
                  }
                }}
              />
              <button
                type="button"
                className="ij-btn primary"
                disabled={busy || !connectAddr.trim()}
                onClick={handleConnect}
              >
                {t.connectBtn}
              </button>
            </div>
          </div>

          <div className="popup-divider" />

          {/* Android 11+ 无线配对区块（adb pair） */}
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              {t.wifiPairLabel}
              <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-muted)", marginLeft: 6 }}>
                {t.wifiPairBadge}
              </span>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                className="ij-input mono"
                style={{ flex: 1, minWidth: 0 }}
                placeholder={t.wifiPairAddrPlaceholder}
                value={pairAddr}
                onChange={(e) => setPairAddr(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229 &&
                    !busy &&
                    pairAddr.trim() &&
                    pairCode.trim()
                  ) {
                    e.preventDefault();
                    handlePair();
                  }
                }}
              />
              <input
                ref={pairCodeInputRef}
                className="ij-input mono"
                style={{ width: 100 }}
                placeholder={t.pairCodePlaceholder}
                value={pairCode}
                onChange={(e) => setPairCode(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229 &&
                    !busy &&
                    pairAddr.trim() &&
                    pairCode.trim()
                  ) {
                    e.preventDefault();
                    handlePair();
                  }
                }}
              />
              <button
                type="button"
                className="ij-btn"
                disabled={busy || !pairAddr.trim() || !pairCode.trim()}
                onClick={handlePair}
              >
                {t.pairBtn}
              </button>
            </div>
          </div>

          <div className="popup-divider" />

          {/* mDNS 自动发现局域网无线调试设备 */}
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <span style={{ fontSize: 12, fontWeight: 600 }}>{t.mdnsSectionLabel}</span>
              <button type="button" className="ij-btn" style={{ height: 22, fontSize: 11, padding: "0 8px" }} disabled={scanningMdns} onClick={scanMdns}>
                <RefreshCw size={11} /> {scanningMdns ? t.loading : t.refresh}
              </button>
            </div>
            {mdnsList.length === 0 ? (
              <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>{t.mdnsEmpty}</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 110, overflowY: "auto" }}>
                {mdnsList.map((svc) => {
                  const isPair = svc.serviceType.includes("pairing");
                  const mdnsTag = isPair ? t.wifiMdnsPairTag : t.wifiMdnsConnectTag;
                  return (
                    <div key={`${svc.serviceType}-${svc.address}`} className="popup-item" style={{ border: "1px solid var(--border-subtle)" }}>
                      <span
                        className="mono"
                        title={`${svc.address} (${mdnsTag})`}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: 11.5,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {svc.address} ({mdnsTag})
                      </span>
                      <button
                        type="button"
                        className="ij-btn"
                        style={{ height: 20, fontSize: 11, padding: "0 6px", flexShrink: 0, whiteSpace: "nowrap" }}
                        onClick={() => {
                          if (isPair) {
                            setPairAddr(svc.address);
                            requestAnimationFrame(() => pairCodeInputRef.current?.focus());
                          } else {
                            setConnectAddr(svc.address);
                            requestAnimationFrame(() => connectInputRef.current?.focus());
                          }
                        }}
                      >
                        {t.fillConnectBtn}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* USB 一键转 Wi-Fi (tcpip 5555) */}
          {usbDevices.length > 0 && (
            <>
              <div className="popup-divider" />
              <div>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>{t.usbToWifiLabel}</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {usbDevices.map((d) => (
                    <div key={d.serial} className="popup-item" style={{ border: "1px solid var(--border-subtle)" }}>
                      <span
                        title={`${d.model} (${d.serial})`}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: 11.5,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {d.model} <span className="mono" style={{ color: "var(--text-secondary)" }}>({d.serial})</span>
                      </span>
                      <button
                        type="button"
                        className="ij-btn"
                        style={{ height: 22, fontSize: 11, padding: "0 8px", flexShrink: 0, whiteSpace: "nowrap" }}
                        disabled={busy}
                        onClick={() => handleUsbToWifi(d.serial)}
                      >
                        {t.usbToWifiBtn}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}

          {/* 命令执行回显状态框 */}
          {status && (
            <div
              style={{
                padding: 8,
                borderRadius: 5,
                background: "var(--bg-editor)",
                border: "1px solid var(--border-subtle)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div className="mono" style={{ fontSize: 11.5, wordBreak: "break-word" }}>
                {status}
              </div>
              {connectedSerial && onSelectDevice && (
                <div>
                  <button
                    type="button"
                    className="ij-btn primary"
                    style={{ height: 24, fontSize: 11.5 }}
                    onClick={() => onSelectDevice(connectedSerial)}
                  >
                    {t.switchToDeviceBtn(connectedSerial)}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button type="button" className="ij-btn" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
});

WifiAdbModal.displayName = "WifiAdbModal";
