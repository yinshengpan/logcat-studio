/**
 * @file 网络抓包 CA 证书一键安装、应用信任检测与 SSL 策略弹窗（ProxyCaModal）
 * 提供：
 * - 自动检测当前设备上本机 CA 安装状态（用户区 / 系统区 / root 能力）；
 * - 非 Root 真机一键推送并唤起安装器，Root/模拟器一键无损 `tmpfs` overlay 注入系统 CA；
 * - 目标应用 `debuggable` / `networkSecurityConfig` 探测及一键复制 XML 配置片段；
 * - HTTPS 透传域名与白名单域名规则编辑（实时热生效）。
 */
import React, { useEffect, useRef, useState } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  ShieldPlus,
  Smartphone,
  X,
} from "lucide-react";
import {
  getForegroundPackage,
  proxyCheckAppTrust,
  proxyCheckDeviceCa,
  proxyExportCa,
  proxyInstallDeviceCa,
  proxyResetCa,
} from "../../api/tauri";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import type { I18nMessages } from "../../i18n";
import type {
  ProxyAppTrustCheck,
  ProxyDeviceCaStatus,
  ProxySslPolicy,
  ProxyStatusSnapshot,
} from "../../types";
import { formatBackendError } from "../../utils/errorMessages";

const NSC_SNIPPET = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <debug-overrides>
    <trust-anchors>
      <certificates src="system" />
      <certificates src="user" />
    </trust-anchors>
  </debug-overrides>
  <base-config cleartextTrafficPermitted="true">
    <trust-anchors>
      <certificates src="system" />
    </trust-anchors>
  </base-config>
</network-security-config>`;

export interface ProxyCaModalProps {
  open: boolean;
  status: ProxyStatusSnapshot | null;
  sslPolicy: ProxySslPolicy;
  serial: string;
  initialPackage?: string;
  deviceCa: ProxyDeviceCaStatus | null;
  onDeviceCaChange: (st: ProxyDeviceCaStatus | null) => void;
  onStatusChange: (st: ProxyStatusSnapshot) => void;
  onSaveSslPolicy: (policy: ProxySslPolicy) => Promise<void>;
  onCopy: (text: string) => void;
  onToast: (msg: string) => void;
  onClose: () => void;
  t: I18nMessages;
}

/** 将多行/逗号/分号分隔的域名文本规整为去重小写数组。 */
function parseHostList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,;]+/)) {
    const clean = part.trim().toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/** 合并两组域名列表并保持去重与顺序。 */
function mergeHostLists(base: string[], incoming: string[]): string[] {
  if (incoming.length === 0) return base;
  const seen = new Set(base);
  const next = [...base];
  for (const h of incoming) {
    if (h && !seen.has(h)) {
      seen.add(h);
      next.push(h);
    }
  }
  return next;
}

/** 域名标签输入编辑器：支持回车/逗号提交、多行粘贴自动拆分与单条删除。 */
const HostChipInput: React.FC<{
  label: string;
  hosts: string[];
  draft: string;
  placeholder: string;
  dimmed?: boolean;
  onHostsChange: (next: string[]) => void;
  onDraftChange: (next: string) => void;
  t: I18nMessages;
}> = ({
  label,
  hosts,
  draft,
  placeholder,
  dimmed = false,
  onHostsChange,
  onDraftChange,
  t,
}) => {
  const commitRaw = (raw: string) => {
    const parsed = parseHostList(raw);
    if (parsed.length > 0) {
      onHostsChange(mergeHostLists(hosts, parsed));
    }
    onDraftChange("");
  };

  return (
    <div className="proxy-field-label">
      <div className="proxy-field-head">
        <span>{label}</span>
        {hosts.length > 0 && (
          <button
            type="button"
            className="ij-btn proxy-mini-toggle"
            onClick={() => onHostsChange([])}
          >
            {t.proxySslClearHostsBtn}
          </button>
        )}
      </div>
      <div className={`proxy-host-editor ${dimmed ? "is-dimmed" : ""}`}>
        <div className="proxy-host-input-row">
          <input
            type="text"
            className="ij-input mono"
            aria-label={label}
            value={draft}
            placeholder={placeholder}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter" || e.key === "," || e.key === ";") {
                e.preventDefault();
                if (draft.trim()) commitRaw(draft);
              } else if (e.key === "Backspace" && !draft && hosts.length > 0) {
                onHostsChange(hosts.slice(0, -1));
              }
            }}
            onPaste={(e) => {
              const text = e.clipboardData.getData("text");
              if (/[\n,;]/.test(text)) {
                e.preventDefault();
                commitRaw(draft ? `${draft}\n${text}` : text);
              }
            }}
          />
          <button
            type="button"
            className="ij-btn"
            style={{ height: 26, fontSize: 11 }}
            disabled={!draft.trim()}
            onClick={() => commitRaw(draft)}
          >
            <Plus size={11} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxySslAddHostBtn}</span>
          </button>
        </div>
        {hosts.length === 0 ? (
          <div className="proxy-host-empty">{t.proxySslHostEmpty}</div>
        ) : (
          <div className="proxy-host-chips">
            {hosts.map((host) => (
              <span key={host} className="proxy-host-chip mono">
                <span className="proxy-host-chip-text" title={host}>
                  {host}
                </span>
                <button
                  type="button"
                  className="proxy-host-chip-del"
                  aria-label={`${t.close}: ${host}`}
                  onClick={() => onHostsChange(hosts.filter((h) => h !== host))}
                >
                  <X size={10} strokeWidth={1.5} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

/** 网络抓包 CA 证书与 SSL 规则弹窗组件。 */
export const ProxyCaModal: React.FC<ProxyCaModalProps> = ({
  open,
  status,
  sslPolicy,
  serial,
  initialPackage,
  deviceCa,
  onDeviceCaChange,
  onStatusChange,
  onSaveSslPolicy,
  onCopy,
  onToast,
  onClose,
  t,
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(cardRef, open, { onEscape: onClose });

  const [checkingCa, setCheckingCa] = useState(false);
  const [installingMode, setInstallingMode] = useState<"user" | "system" | null>(null);
  const [resettingCa, setResettingCa] = useState(false);

  const [pkgInput, setPkgInput] = useState(initialPackage ?? "");
  const [checkingApp, setCheckingApp] = useState(false);
  const [appTrust, setAppTrust] = useState<ProxyAppTrustCheck | null>(null);

  const [sslMode, setSslMode] = useState<ProxySslPolicy["mode"]>("all");
  const [passthroughHosts, setPassthroughHosts] = useState<string[]>([]);
  const [passthroughDraft, setPassthroughDraft] = useState("");
  const [decryptHosts, setDecryptHosts] = useState<string[]>([]);
  const [decryptDraft, setDecryptDraft] = useState("");
  const [savingRules, setSavingRules] = useState(false);

  const mountedRef = useRef(true);
  const wasOpenRef = useRef(false);
  const serialRef = useRef(serial);
  serialRef.current = serial;
  const caOpSeqRef = useRef(0);
  const appCheckSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      caOpSeqRef.current += 1;
      appCheckSeqRef.current += 1;
    };
  }, []);

  // 仅在弹窗由关闭变为打开时同步草稿，避免打开期间状态刷新覆盖未保存编辑
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setSslMode(sslPolicy.mode);
      setPassthroughHosts(parseHostList(sslPolicy.passthroughHosts.join("\n")));
      setPassthroughDraft("");
      setDecryptHosts(parseHostList(sslPolicy.decryptHosts.join("\n")));
      setDecryptDraft("");
    }
    wasOpenRef.current = open;
  }, [open, sslPolicy]);

  useEffect(() => {
    if (open && initialPackage) {
      setPkgInput((prev) => prev || initialPackage);
    }
  }, [initialPackage, open]);

  // 切换设备时递增序列号并清空旧应用信任探测结果
  useEffect(() => {
    caOpSeqRef.current += 1;
    appCheckSeqRef.current += 1;
    setAppTrust(null);
    setCheckingCa(false);
    setCheckingApp(false);
    setInstallingMode(null);
  }, [serial]);

  if (!open) return null;

  const handleRefreshCa = async () => {
    if (!serial) return;
    const activeSerial = serial;
    const seq = caOpSeqRef.current + 1;
    caOpSeqRef.current = seq;
    setCheckingCa(true);
    try {
      const res = await proxyCheckDeviceCa(activeSerial);
      if (mountedRef.current && serialRef.current === activeSerial && caOpSeqRef.current === seq) {
        onDeviceCaChange(res);
      }
    } catch (e) {
      if (mountedRef.current && serialRef.current === activeSerial && caOpSeqRef.current === seq) {
        onToast(formatBackendError(e, t));
      }
    } finally {
      if (mountedRef.current && serialRef.current === activeSerial && caOpSeqRef.current === seq) {
        setCheckingCa(false);
      }
    }
  };

  const handleInstallCa = async (mode: "user" | "system") => {
    if (!serial) return;
    const activeSerial = serial;
    const seq = caOpSeqRef.current + 1;
    caOpSeqRef.current = seq;
    setInstallingMode(mode);
    try {
      const msg = await proxyInstallDeviceCa(activeSerial, mode);
      if (!mountedRef.current || serialRef.current !== activeSerial || caOpSeqRef.current !== seq) {
        return;
      }
      onToast(msg);
      const res = await proxyCheckDeviceCa(activeSerial);
      if (mountedRef.current && serialRef.current === activeSerial && caOpSeqRef.current === seq) {
        onDeviceCaChange(res);
      }
    } catch (e) {
      if (mountedRef.current && serialRef.current === activeSerial && caOpSeqRef.current === seq) {
        onToast(formatBackendError(e, t));
      }
    } finally {
      if (mountedRef.current && serialRef.current === activeSerial && caOpSeqRef.current === seq) {
        setInstallingMode(null);
      }
    }
  };

  const handleSaveCertLocal = async () => {
    if (!status?.caCertPath) return;
    try {
      const dest = await saveDialog({
        defaultPath: "LogcatStudioCA.crt",
        filters: [{ name: "X.509 Certificate", extensions: ["crt", "pem"] }],
      });
      if (!dest || !mountedRef.current) return;
      await proxyExportCa(dest);
      if (mountedRef.current) onToast(dest);
    } catch (e) {
      if (mountedRef.current) onToast(formatBackendError(e, t));
    }
  };

  const handleResetCa = async () => {
    caOpSeqRef.current += 1;
    setResettingCa(true);
    try {
      const next = await proxyResetCa();
      if (!mountedRef.current) return;
      onStatusChange(next);
      onDeviceCaChange(null);
      onToast(t.proxyModalResetCaHint);
    } catch (e) {
      if (mountedRef.current) onToast(formatBackendError(e, t));
    } finally {
      if (mountedRef.current) setResettingCa(false);
    }
  };

  const handleCheckApp = async () => {
    if (!serial) return;
    const activeSerial = serial;
    const seq = appCheckSeqRef.current + 1;
    appCheckSeqRef.current = seq;
    setCheckingApp(true);
    try {
      let pkg = pkgInput.trim();
      if (!pkg) {
        const fg = await getForegroundPackage(activeSerial);
        if (!mountedRef.current || serialRef.current !== activeSerial || appCheckSeqRef.current !== seq) {
          return;
        }
        if (fg) {
          pkg = fg;
          setPkgInput(fg);
        }
      }
      if (!pkg) return;
      const res = await proxyCheckAppTrust(activeSerial, pkg);
      if (mountedRef.current && serialRef.current === activeSerial && appCheckSeqRef.current === seq) {
        setAppTrust(res);
      }
    } catch (e) {
      if (mountedRef.current && serialRef.current === activeSerial && appCheckSeqRef.current === seq) {
        onToast(formatBackendError(e, t));
      }
    } finally {
      if (mountedRef.current && serialRef.current === activeSerial && appCheckSeqRef.current === seq) {
        setCheckingApp(false);
      }
    }
  };

  const handleSaveRules = async () => {
    setSavingRules(true);
    try {
      await onSaveSslPolicy({
        mode: sslMode,
        passthroughHosts: mergeHostLists(passthroughHosts, parseHostList(passthroughDraft)),
        decryptHosts: mergeHostLists(decryptHosts, parseHostList(decryptDraft)),
      });
      onClose();
    } catch (e) {
      onToast(formatBackendError(e, t));
    } finally {
      if (mountedRef.current) setSavingRules(false);
    }
  };

  const browserUrl = "http://logcat.proxy/ca.crt";

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={cardRef}
        className="modal-card proxy-ca-modal"
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="proxy-ca-modal-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div id="proxy-ca-modal-title" className="proxy-modal-title">
            <ShieldCheck size={15} strokeWidth={1.6} aria-hidden="true" />
            <span>{t.proxyModalTitle}</span>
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

        <div className="modal-body proxy-ca-modal-body">
          {/* 1. CA 证书状态与一键安装 */}
          <section className="proxy-modal-section">
            <div className="proxy-modal-sec-head">
              <strong>{t.proxyModalCaSection}</strong>
              {serial && (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11 }}
                  disabled={checkingCa}
                  onClick={() => void handleRefreshCa()}
                >
                  <RefreshCw
                    size={11}
                    strokeWidth={1.5}
                    className={checkingCa ? "spin-icon" : undefined}
                    aria-hidden="true"
                  />
                  <span>{t.proxyModalRefreshCaBtn}</span>
                </button>
              )}
            </div>

            {status && (
              <div className="proxy-ca-meta mono">
                <span>Hash: {status.caSubjectHash}.0</span>
                <span>FP: {status.caFingerprint}</span>
              </div>
            )}

            {deviceCa && (
              <div
                className={`proxy-ca-status-box ${
                  deviceCa.systemInstalled
                    ? "is-ok"
                    : deviceCa.userInstalled || deviceCa.userCheckRestricted
                      ? "is-info"
                      : "is-warn"
                }`}
              >
                {deviceCa.systemInstalled || deviceCa.userInstalled || deviceCa.userCheckRestricted ? (
                  <CheckCircle2 size={14} strokeWidth={1.5} aria-hidden="true" />
                ) : (
                  <AlertTriangle size={14} strokeWidth={1.5} aria-hidden="true" />
                )}
                <div className="proxy-ca-status-text">
                  <div>
                    API {deviceCa.sdkInt}
                    {deviceCa.isEmulator ? " · Emulator" : ""} ·{" "}
                    {deviceCa.systemInstalled
                      ? t.proxyCaInstalledSystem
                      : deviceCa.userInstalled
                        ? t.proxyCaInstalledUser
                        : deviceCa.userCheckRestricted
                          ? t.proxyCaUnverifiable
                          : t.proxyCaMissing}
                  </div>
                  <div className="proxy-ca-detail">
                    {!deviceCa.systemInstalled &&
                    !deviceCa.userInstalled &&
                    deviceCa.userCheckRestricted &&
                    !deviceCa.canInstallSystem
                      ? t.proxyCaRestrictedHint
                      : deviceCa.detail}
                  </div>
                </div>
              </div>
            )}

            <div className="proxy-ca-actions">
              <button
                type="button"
                className="ij-btn primary"
                disabled={!serial || installingMode !== null || !deviceCa?.canInstallSystem}
                onClick={() => void handleInstallCa("system")}
              >
                {installingMode === "system" ? (
                  <Loader2 size={13} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
                ) : (
                  <ShieldPlus size={13} strokeWidth={1.5} aria-hidden="true" />
                )}
                <span>{t.proxyModalInstallSystemBtn}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                disabled={!serial || installingMode !== null}
                onClick={() => void handleInstallCa("user")}
              >
                {installingMode === "user" ? (
                  <Loader2 size={13} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
                ) : (
                  <Smartphone size={13} strokeWidth={1.5} aria-hidden="true" />
                )}
                <span>{t.proxyModalInstallUserBtn}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                disabled={!status?.caCertPath}
                onClick={() => void handleSaveCertLocal()}
              >
                <Download size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.proxyModalSaveCertBtn}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                disabled={resettingCa}
                onClick={() => void handleResetCa()}
              >
                <RotateCcw
                  size={12}
                  strokeWidth={1.5}
                  className={resettingCa ? "spin-icon" : undefined}
                  aria-hidden="true"
                />
                <span>{t.proxyModalResetCaBtn}</span>
              </button>
            </div>

            {!deviceCa?.systemInstalled && (
              <div className="proxy-muted" style={{ fontSize: 11, lineHeight: 1.5 }}>
                {t.proxyModalUserCaHint}
              </div>
            )}

            <div className="proxy-ca-browser-row">
              <span className="proxy-muted">{t.proxyModalBrowserUrlLabel}:</span>
              <code className="mono">{browserUrl}</code>
              <button
                type="button"
                className="icon-btn"
                style={{ width: 20, height: 20 }}
                aria-label={t.proxyCopyUrlBtn}
                onClick={() => onCopy(browserUrl)}
              >
                <Copy size={11} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>
          </section>

          {/* 2. 目标应用证书信任检测 */}
          <section className="proxy-modal-section">
            <div className="proxy-modal-sec-head">
              <strong>{t.proxyModalAppTrustSection}</strong>
              <button
                type="button"
                className="ij-btn"
                style={{ height: 22, fontSize: 11 }}
                onClick={() => onCopy(NSC_SNIPPET)}
              >
                <Copy size={11} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.proxyModalCopyNscBtn}</span>
              </button>
            </div>
            <div className="proxy-app-check-row">
              <input
                type="text"
                className="ij-input mono"
                style={{ flex: 1, height: 26, fontSize: 11.5 }}
                aria-label={t.proxyModalAppTrustSection}
                placeholder={t.proxyModalAppPkgPlaceholder}
                value={pkgInput}
                onChange={(e) => setPkgInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    if (serial && !checkingApp) {
                      void handleCheckApp();
                    }
                  }
                }}
              />
              <button
                type="button"
                className="ij-btn"
                disabled={!serial || checkingApp}
                onClick={() => void handleCheckApp()}
              >
                {checkingApp && (
                  <Loader2 size={12} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
                )}
                <span>{t.proxyModalCheckAppBtn}</span>
              </button>
            </div>
            {appTrust && (
              <div
                className={`proxy-ca-status-box ${
                  appTrust.status === "release_restricted" ? "is-warn" : "is-info"
                }`}
              >
                <div className="proxy-ca-status-text">
                  <div className="mono">
                    {appTrust.packageName} · debuggable={String(appTrust.debuggable)} · nsc=
                    {String(appTrust.hasNetworkSecurityConfig)}
                  </div>
                  <div className="proxy-ca-detail">{appTrust.detail}</div>
                </div>
              </div>
            )}
          </section>

          {/* 3. SSL 解密域名规则 */}
          <section className="proxy-modal-section">
            <div className="proxy-modal-sec-head">
              <strong>{t.proxyModalSslSection}</strong>
              <select
                className="ij-input"
                style={{ height: 24, fontSize: 11.5 }}
                aria-label={t.proxyModalSslSection}
                value={sslMode}
                onChange={(e) => setSslMode(e.target.value as ProxySslPolicy["mode"])}
              >
                <option value="all">{t.proxySslModeAll}</option>
                <option value="allowlist">{t.proxySslModeAllow}</option>
                <option value="passthrough_all">{t.proxySslModePass}</option>
              </select>
            </div>
            <HostChipInput
              label={t.proxyModalPassthroughLabel}
              hosts={passthroughHosts}
              draft={passthroughDraft}
              placeholder={t.proxySslHostPlaceholder}
              dimmed={sslMode === "passthrough_all"}
              onHostsChange={setPassthroughHosts}
              onDraftChange={setPassthroughDraft}
              t={t}
            />
            <HostChipInput
              label={t.proxyModalAllowlistLabel}
              hosts={decryptHosts}
              draft={decryptDraft}
              placeholder={t.proxySslHostPlaceholder}
              dimmed={sslMode !== "allowlist"}
              onHostsChange={setDecryptHosts}
              onDraftChange={setDecryptDraft}
              t={t}
            />
          </section>
        </div>

        <div className="modal-footer">
          <button type="button" className="ij-btn" onClick={onClose}>
            {t.close}
          </button>
          <button
            type="button"
            className="ij-btn primary"
            disabled={savingRules}
            onClick={() => void handleSaveRules()}
          >
            {savingRules && (
              <Loader2 size={12} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
            )}
            <span>{t.proxyModalSaveRulesBtn}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
