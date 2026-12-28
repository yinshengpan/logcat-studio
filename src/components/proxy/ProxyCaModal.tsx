/**
 * @file 网络抓包 CA 证书一键安装、Android 版本兼容矩阵、应用信任检测与 SSL 策略弹窗（ProxyCaModal）
 * 采用三标签页分层布局：
 * 1. `ca`（证书与版本兼容）：实时设备 API / Root 状态、自适应主安装按钮、Debug 与非 Debug 版本支持矩阵；
 * 2. `app`（应用检测与 Debug 适配）：前台应用一键诊断（`debuggable` / `nsc` / `targetSdk`）与 Android 7–16+ 免 Root 2 步配置指引；
 * 3. `ssl`（SSL 解密规则）：动态模式说明与透传/白名单域名编辑器（实时热生效）。
 */
import React, { useEffect, useRef, useState } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Crosshair,
  Download,
  Info,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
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
import { formatAndroidVersion } from "./proxyHelpers";

export type ProxyCaModalTab = "ca" | "app" | "ssl";

const MODAL_TABS: readonly ProxyCaModalTab[] = ["ca", "app", "ssl"];

const NSC_SNIPPET = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="true">
    <trust-anchors>
      <certificates src="system" />
      <certificates src="user" />
    </trust-anchors>
  </base-config>
  <debug-overrides>
    <trust-anchors>
      <certificates src="system" />
      <certificates src="user" />
    </trust-anchors>
  </debug-overrides>
</network-security-config>`;

const MANIFEST_SNIPPET = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:tools="http://schemas.android.com/tools">
  <application
      android:networkSecurityConfig="@xml/network_security_config_debug"
      tools:replace="android:networkSecurityConfig" />
</manifest>`;

export interface ProxyCaModalProps {
  open: boolean;
  initialTab?: ProxyCaModalTab;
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

/** 网络抓包 CA 证书、版本兼容矩阵、应用信任检测与 SSL 规则弹窗组件。 */
export const ProxyCaModal: React.FC<ProxyCaModalProps> = ({
  open,
  initialTab = "ca",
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

  const [activeTab, setActiveTab] = useState<ProxyCaModalTab>(initialTab);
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
  const refreshSeqRef = useRef(0);
  const installSeqRef = useRef(0);
  const appCheckSeqRef = useRef(0);
  const lastAppliedInitialPkgRef = useRef("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshSeqRef.current += 1;
      installSeqRef.current += 1;
      appCheckSeqRef.current += 1;
    };
  }, []);

  // 仅在弹窗由关闭变为打开时同步标签页与 SSL 草稿，避免打开期间状态刷新覆盖未保存编辑
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setActiveTab(initialTab);
      setSslMode(sslPolicy.mode);
      setPassthroughHosts(parseHostList(sslPolicy.passthroughHosts.join("\n")));
      setPassthroughDraft("");
      setDecryptHosts(parseHostList(sslPolicy.decryptHosts.join("\n")));
      setDecryptDraft("");
    }
    wasOpenRef.current = open;
  }, [initialTab, open, sslPolicy]);

  useEffect(() => {
    if (open && initialPackage && initialPackage !== lastAppliedInitialPkgRef.current) {
      lastAppliedInitialPkgRef.current = initialPackage;
      setPkgInput(initialPackage);
    }
  }, [initialPackage, open]);

  // 切换设备时递增序列号并清空旧应用信任探测结果
  useEffect(() => {
    refreshSeqRef.current += 1;
    installSeqRef.current += 1;
    appCheckSeqRef.current += 1;
    setAppTrust(null);
    setCheckingCa(false);
    setCheckingApp(false);
    setInstallingMode(null);
  }, [serial]);

  if (!open) return null;

  const caBusy = checkingCa || installingMode !== null || resettingCa;

  const handleRefreshCa = async () => {
    if (!serial || caBusy) return;
    const activeSerial = serial;
    const seq = refreshSeqRef.current + 1;
    refreshSeqRef.current = seq;
    setCheckingCa(true);
    try {
      const res = await proxyCheckDeviceCa(activeSerial);
      if (mountedRef.current && serialRef.current === activeSerial && refreshSeqRef.current === seq) {
        onDeviceCaChange(res);
      }
    } catch (e) {
      if (mountedRef.current && serialRef.current === activeSerial && refreshSeqRef.current === seq) {
        onToast(formatBackendError(e, t));
      }
    } finally {
      if (mountedRef.current && serialRef.current === activeSerial && refreshSeqRef.current === seq) {
        setCheckingCa(false);
      }
    }
  };

  const handleInstallCa = async (mode: "user" | "system") => {
    if (!serial || caBusy) return;
    const activeSerial = serial;
    const seq = installSeqRef.current + 1;
    installSeqRef.current = seq;
    setInstallingMode(mode);
    try {
      const msg = await proxyInstallDeviceCa(activeSerial, mode);
      if (!mountedRef.current || serialRef.current !== activeSerial || installSeqRef.current !== seq) {
        return;
      }
      onToast(msg);
      const res = await proxyCheckDeviceCa(activeSerial);
      if (mountedRef.current && serialRef.current === activeSerial && installSeqRef.current === seq) {
        onDeviceCaChange(res);
      }
    } catch (e) {
      if (mountedRef.current && serialRef.current === activeSerial && installSeqRef.current === seq) {
        onToast(formatBackendError(e, t));
      }
    } finally {
      if (mountedRef.current && serialRef.current === activeSerial && installSeqRef.current === seq) {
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
    refreshSeqRef.current += 1;
    installSeqRef.current += 1;
    setCheckingCa(false);
    setInstallingMode(null);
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

  const handleCheckApp = async (forceForeground = false) => {
    if (!serial) return;
    const activeSerial = serial;
    const seq = appCheckSeqRef.current + 1;
    appCheckSeqRef.current = seq;
    setCheckingApp(true);
    try {
      let pkg = forceForeground ? "" : pkgInput.trim();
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

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const idx = MODAL_TABS.indexOf(activeTab);
    const nextIdx =
      e.key === "ArrowRight"
        ? (idx + 1) % MODAL_TABS.length
        : (idx - 1 + MODAL_TABS.length) % MODAL_TABS.length;
    setActiveTab(MODAL_TABS[nextIdx]);
    const tabButtons = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabButtons[nextIdx]?.focus();
  };

  const browserUrl = "http://logcat.proxy/ca.crt";
  const canSystemCa = Boolean(deviceCa?.canInstallSystem);
  const deviceVerLabel = deviceCa ? formatAndroidVersion(deviceCa.sdkInt) : "";
  const sslRuleCount = passthroughHosts.length + decryptHosts.length;
  const sslModeDesc =
    sslMode === "allowlist"
      ? t.proxySslModeAllowDesc
      : sslMode === "passthrough_all"
        ? t.proxySslModePassDesc
        : t.proxySslModeAllDesc;
  const isNonRootAndroid7Plus = Boolean(
    deviceCa && deviceCa.sdkInt >= 24 && !deviceCa.canInstallSystem
  );
  const appTrustTone =
    appTrust?.status === "release_restricted" || appTrust?.status === "debuggable_no_nsc"
      ? "is-warn"
      : appTrust?.status === "debuggable_has_nsc" || appTrust?.status === "release_legacy_target"
        ? "is-ok"
        : "is-info";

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

        <div
          className="proxy-ca-tabs"
          role="tablist"
          aria-label={t.proxyModalTitle}
          onKeyDown={handleTabKeyDown}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "ca"}
            tabIndex={activeTab === "ca" ? 0 : -1}
            className={`proxy-ca-tab ${activeTab === "ca" ? "is-active" : ""}`}
            onClick={() => setActiveTab("ca")}
          >
            <span>{t.proxyCaTabCert}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "app"}
            tabIndex={activeTab === "app" ? 0 : -1}
            className={`proxy-ca-tab ${activeTab === "app" ? "is-active" : ""}`}
            onClick={() => setActiveTab("app")}
          >
            <span>{t.proxyCaTabApp}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "ssl"}
            tabIndex={activeTab === "ssl" ? 0 : -1}
            className={`proxy-ca-tab ${activeTab === "ssl" ? "is-active" : ""}`}
            onClick={() => setActiveTab("ssl")}
          >
            <span>{t.proxyCaTabSsl}</span>
            {sslRuleCount > 0 && (
              <span className="proxy-count-pill mono">{sslRuleCount}</span>
            )}
          </button>
        </div>

        <div className="modal-body proxy-ca-modal-body">
          {activeTab === "ca" && (
            <>
              {/* 1. CA 证书状态与一键安装 */}
              <section className="proxy-modal-section">
                <div className="proxy-modal-sec-head">
                  <strong>{t.proxyModalCaSection}</strong>
                  {serial && (
                    <button
                      type="button"
                      className="ij-btn"
                      style={{ height: 22, fontSize: 11 }}
                      disabled={caBusy}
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
                    {deviceCa.systemInstalled || deviceCa.userInstalled ? (
                      <CheckCircle2 size={14} strokeWidth={1.5} aria-hidden="true" />
                    ) : deviceCa.userCheckRestricted ? (
                      <ShieldAlert size={14} strokeWidth={1.5} aria-hidden="true" />
                    ) : (
                      <AlertTriangle size={14} strokeWidth={1.5} aria-hidden="true" />
                    )}
                    <div className="proxy-ca-status-text">
                      <div>
                        {deviceVerLabel ? `${deviceVerLabel} · ` : ""}
                        {deviceCa.isEmulator
                          ? `${t.proxyCaDeviceEmulator} · `
                          : deviceCa.canInstallSystem
                            ? `${t.proxyCaDeviceRoot} · `
                            : `${t.proxyCaDeviceNonRoot} · `}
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
                    className={`ij-btn ${canSystemCa ? "primary" : ""}`}
                    disabled={!serial || caBusy || !canSystemCa}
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
                    className={`ij-btn ${!canSystemCa ? "primary" : ""}`}
                    disabled={!serial || caBusy}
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
                    disabled={caBusy}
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

                {isNonRootAndroid7Plus && (
                  <div className="proxy-ca-status-box is-info">
                    <Info size={13} strokeWidth={1.5} aria-hidden="true" />
                    <div className="proxy-ca-detail">{t.proxyCaInstallNextStepTip}</div>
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

              {/* 2. Android HTTPS 抓包版本支持矩阵 */}
              <section className="proxy-modal-section">
                <div className="proxy-modal-sec-head">
                  <strong>{t.proxyCaCompatTitle}</strong>
                </div>
                <div className="proxy-compat-table" role="table" aria-label={t.proxyCaCompatTitle}>
                  <div className="proxy-compat-row is-head" role="row">
                    <span role="columnheader">{t.proxyCaCompatColScenario}</span>
                    <span role="columnheader">{t.proxyCaCompatColRange}</span>
                    <span role="columnheader">{t.proxyCaCompatColMethod}</span>
                  </div>
                  <div
                    className={`proxy-compat-row ${isNonRootAndroid7Plus ? "is-highlight" : ""}`}
                    role="row"
                  >
                    <div className="proxy-compat-cell-title" role="cell">
                      <span>{t.proxyCaCompatDebugTitle}</span>
                      {isNonRootAndroid7Plus && (
                        <span className="tw-badge accent" style={{ width: "fit-content" }}>
                          {t.proxyCaCurrentDeviceTag}
                        </span>
                      )}
                    </div>
                    <span className="proxy-compat-range is-ok" role="cell">
                      {t.proxyCaCompatDebugRange}
                    </span>
                    <div className="proxy-compat-method" role="cell">
                      <span>{t.proxyCaCompatDebugDesc}</span>
                      <button
                        type="button"
                        className="proxy-link-btn"
                        onClick={() => setActiveTab("app")}
                      >
                        {t.proxyCaCompatDebugAction} →
                      </button>
                    </div>
                  </div>
                  <div
                    className={`proxy-compat-row ${
                      deviceCa && !deviceCa.canInstallSystem && deviceCa.sdkInt > 0 && deviceCa.sdkInt <= 23
                        ? "is-highlight"
                        : ""
                    }`}
                    role="row"
                  >
                    <div className="proxy-compat-cell-title" role="cell">
                      <span>{t.proxyCaCompatReleaseNonRootTitle}</span>
                      {deviceCa && !deviceCa.canInstallSystem && deviceCa.sdkInt > 0 && deviceCa.sdkInt <= 23 && (
                        <span className="tw-badge ok" style={{ width: "fit-content" }}>
                          {t.proxyCaCurrentDeviceTag}
                        </span>
                      )}
                    </div>
                    <span className="proxy-compat-range is-warn" role="cell">
                      {t.proxyCaCompatReleaseNonRootRange}
                    </span>
                    <div className="proxy-compat-method" role="cell">
                      <span>{t.proxyCaCompatReleaseNonRootDesc}</span>
                    </div>
                  </div>
                  <div
                    className={`proxy-compat-row ${canSystemCa ? "is-highlight" : ""}`}
                    role="row"
                  >
                    <div className="proxy-compat-cell-title" role="cell">
                      <span>{t.proxyCaCompatReleaseRootTitle}</span>
                      {canSystemCa && (
                        <span className="tw-badge ok" style={{ width: "fit-content" }}>
                          {t.proxyCaCurrentDeviceTag}
                        </span>
                      )}
                    </div>
                    <span className="proxy-compat-range is-ok" role="cell">
                      {t.proxyCaCompatReleaseRootRange}
                    </span>
                    <div className="proxy-compat-method" role="cell">
                      <span>{t.proxyCaCompatReleaseRootDesc}</span>
                    </div>
                  </div>
                </div>
              </section>
            </>
          )}

          {activeTab === "app" && (
            <>
              {/* 1. 目标应用证书信任检测 */}
              <section className="proxy-modal-section">
                <div className="proxy-modal-sec-head">
                  <strong>{t.proxyModalAppTrustSection}</strong>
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
                          void handleCheckApp(false);
                        }
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="ij-btn"
                    disabled={!serial || checkingApp}
                    onClick={() => void handleCheckApp(true)}
                  >
                    <Crosshair size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.proxyAppForegroundBtn}</span>
                  </button>
                  <button
                    type="button"
                    className="ij-btn primary"
                    disabled={!serial || checkingApp}
                    onClick={() => void handleCheckApp(false)}
                  >
                    {checkingApp && (
                      <Loader2 size={12} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
                    )}
                    <span>{t.proxyModalCheckAppBtn}</span>
                  </button>
                </div>
                {appTrust && (
                  <div className={`proxy-ca-status-box ${appTrustTone}`}>
                    {appTrust.status === "debuggable_has_nsc" ||
                    appTrust.status === "release_legacy_target" ? (
                      <CheckCircle2 size={14} strokeWidth={1.5} aria-hidden="true" />
                    ) : appTrust.status === "release_restricted" ||
                      appTrust.status === "debuggable_no_nsc" ? (
                      <AlertTriangle size={14} strokeWidth={1.5} aria-hidden="true" />
                    ) : (
                      <Info size={14} strokeWidth={1.5} aria-hidden="true" />
                    )}
                    <div className="proxy-ca-status-text">
                      <div className="mono">
                        {appTrust.packageName} ·{" "}
                        {t.proxyAppTrustSummary(
                          String(appTrust.debuggable ?? "unknown"),
                          String(appTrust.hasNetworkSecurityConfig),
                          appTrust.targetSdk != null ? String(appTrust.targetSdk) : "unknown"
                        )}
                      </div>
                      <div className="proxy-ca-detail">
                        {t.proxyAppTrustDetail(
                          appTrust.status,
                          appTrust.targetSdk,
                          deviceCa?.sdkInt
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </section>

              {/* 2. Debug 包高版本免 Root 抓包 2 步配置指引 */}
              <section className="proxy-modal-section">
                <div className="proxy-modal-sec-head">
                  <strong>{t.proxyDebugGuideTitle}</strong>
                  <span className="tw-badge ok">{t.proxyDebugGuideBadge}</span>
                </div>
                <div className="proxy-muted" style={{ fontSize: 11, lineHeight: 1.45 }}>
                  {t.proxyDebugGuideIntro}
                </div>
                <div className="proxy-step-list">
                  <div className="proxy-step-card">
                    <div className="proxy-step-head">
                      <span>{t.proxyDebugStep1Title}</span>
                      <button
                        type="button"
                        className="ij-btn proxy-mini-toggle"
                        onClick={() => onCopy(NSC_SNIPPET)}
                      >
                        <Copy size={10} strokeWidth={1.5} aria-hidden="true" />
                        <span>{t.proxyCopySnippetBtn}</span>
                      </button>
                    </div>
                    <pre className="proxy-code-snippet mono">{NSC_SNIPPET}</pre>
                  </div>
                  <div className="proxy-step-card">
                    <div className="proxy-step-head">
                      <span>{t.proxyDebugStep2Title}</span>
                      <button
                        type="button"
                        className="ij-btn proxy-mini-toggle"
                        onClick={() => onCopy(MANIFEST_SNIPPET)}
                      >
                        <Copy size={10} strokeWidth={1.5} aria-hidden="true" />
                        <span>{t.proxyCopySnippetBtn}</span>
                      </button>
                    </div>
                    <pre className="proxy-code-snippet mono">{MANIFEST_SNIPPET}</pre>
                  </div>
                  <div className="proxy-step-card">
                    <div className="proxy-step-head">
                      <span>{t.proxyDebugStep3Title}</span>
                      <span style={{ display: "inline-flex", gap: 6 }}>
                        <button
                          type="button"
                          className="proxy-link-btn"
                          onClick={() => setActiveTab("ca")}
                        >
                          {t.proxyDebugGoCaBtn}
                        </button>
                        <button
                          type="button"
                          className="proxy-link-btn"
                          onClick={() => setActiveTab("ssl")}
                        >
                          {t.proxyDebugGoSslBtn}
                        </button>
                      </span>
                    </div>
                    <div className="proxy-ca-detail">{t.proxyDebugStep3Desc}</div>
                  </div>
                </div>
              </section>

              {/* 3. 非 Debug 正式版版本边界说明 */}
              <div className="proxy-ca-status-box is-warn">
                <AlertTriangle size={14} strokeWidth={1.5} aria-hidden="true" />
                <div className="proxy-ca-detail">{t.proxyReleaseLimitNote}</div>
              </div>
            </>
          )}

          {activeTab === "ssl" && (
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
              <p className="proxy-ssl-mode-desc">{sslModeDesc}</p>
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
          )}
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
