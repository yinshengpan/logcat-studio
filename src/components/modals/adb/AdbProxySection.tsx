/**
 * @file ADB 工具箱 - 全局 HTTP 代理与电脑代理同步分区组件
 * 与「设备调试」共享同一份 `AdbDeviceOverview` 快照，集中提供代理开关、最近记录、
 * 宿主机系统代理探测与一键同步、局域网快捷端口、设备网络上下文及网络抓包窗口直达入口。
 */
import React, { useEffect, useRef, useState } from "react";
import { formatBackendError } from "../../../utils/errorMessages";
import { Globe, Radio, RefreshCw, X } from "lucide-react";
import {
  adbDetectHostProxy,
  adbSetDevToggle,
  openNetworkProxyWindow,
} from "../../../api/tauri";
import type { AdbDeviceOverview } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import { copyText } from "../../../utils/clipboard";
import { STORAGE_KEYS } from "../../../utils/storageKeys";

const RECENT_PROXIES_KEY = STORAGE_KEYS.RECENT_PROXIES;
const MAX_RECENT_PROXIES = 4;

function loadRecentProxies(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_PROXIES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .slice(0, MAX_RECENT_PROXIES)
      : [];
  } catch {
    return [];
  }
}

function saveRecentProxies(items: string[]) {
  try {
    localStorage.setItem(RECENT_PROXIES_KEY, JSON.stringify(items.slice(0, MAX_RECENT_PROXIES)));
  } catch {
    // 忽略受限存储异常
  }
}

export interface AdbProxySectionProps {
  t: I18nMessages;
  serial: string;
  overview: AdbDeviceOverview | null;
  isLoading: boolean;
  /** 每次共享概览成功拉取后递增，用于在非编辑态下于手动刷新后回填当前设备代理 */
  refreshCount: number;
  onRefreshOverview: () => Promise<void>;
  onPatchOverview: (updater: (prev: AdbDeviceOverview) => AdbDeviceOverview) => boolean;
  onFeedback: (msg: string, isError?: boolean) => void;
}

/**
 * 独立「HTTP 代理」分区组件。
 */
export const AdbProxySection: React.FC<AdbProxySectionProps> = ({
  t,
  serial,
  overview,
  isLoading,
  refreshCount,
  onRefreshOverview,
  onPatchOverview,
  onFeedback,
}) => {
  const [proxyInput, setProxyInput] = useState("");
  const [recentProxies, setRecentProxies] = useState<string[]>(() => loadRecentProxies());
  const [isUpdating, setIsUpdating] = useState<string | null>(null);
  const [isDetectingHostProxy, setIsDetectingHostProxy] = useState(false);

  const mountedRef = useRef(true);
  const overviewRef = useRef<AdbDeviceOverview | null>(overview);
  overviewRef.current = overview;
  const serialEpochRef = useRef(0);
  const hostProxySeqRef = useRef(0);
  const isProxyEditingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 切换设备时递增世代号并重置代理输入与异步状态（防 A→B→A ABA 竞态）
  useEffect(() => {
    serialEpochRef.current += 1;
    hostProxySeqRef.current += 1;
    isProxyEditingRef.current = false;
    setProxyInput("");
    setIsUpdating(null);
    setIsDetectingHostProxy(false);
  }, [serial]);

  // 在非焦点编辑态下跟随共享概览代理值与手动刷新同步输入框
  const overviewProxy = overview?.httpProxy ?? "";
  useEffect(() => {
    if (!isProxyEditingRef.current) {
      setProxyInput(overviewProxy);
    }
  }, [overviewProxy, refreshCount, serial]);

  const applyProxy = async (value: string) => {
    if (!serial || isUpdating !== null) return;
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    const normalizedProxy = value === ":0" ? "" : value;
    setIsUpdating("http_proxy");
    try {
      await adbSetDevToggle(activeSerial, "http_proxy", value);
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      isProxyEditingRef.current = false;
      setProxyInput(normalizedProxy);
      if (normalizedProxy) {
        setRecentProxies((prev) => {
          const next = [normalizedProxy, ...prev.filter((p) => p !== normalizedProxy)].slice(
            0,
            MAX_RECENT_PROXIES
          );
          saveRecentProxies(next);
          return next;
        });
      }
      onFeedback(t.adbToolsProxyUpdated(normalizedProxy), false);
      const patched = onPatchOverview((prev) => ({ ...prev, httpProxy: normalizedProxy }));
      if (!patched) {
        await onRefreshOverview();
      }
    } catch (e) {
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialEpochRef.current === epoch) setIsUpdating(null);
    }
  };

  const handleRemoveRecentProxy = (target: string) => {
    setRecentProxies((prev) => {
      const next = prev.filter((p) => p !== target);
      saveRecentProxies(next);
      return next;
    });
  };

  const handleRedetectHostProxy = async () => {
    if (isDetectingHostProxy) return;
    const epoch = serialEpochRef.current;
    const seq = hostProxySeqRef.current + 1;
    hostProxySeqRef.current = seq;
    setIsDetectingHostProxy(true);
    try {
      const snap = await adbDetectHostProxy(overviewRef.current?.ipAddress || undefined);
      if (
        !mountedRef.current ||
        serialEpochRef.current !== epoch ||
        hostProxySeqRef.current !== seq
      ) {
        return;
      }
      onPatchOverview((prev) => ({
        ...prev,
        hostLanIp: snap.hostLanIp || prev.hostLanIp,
        hostProxy: snap.hostProxy,
      }));
    } catch (e) {
      if (
        !mountedRef.current ||
        serialEpochRef.current !== epoch ||
        hostProxySeqRef.current !== seq
      ) {
        return;
      }
      onFeedback(String(e), true);
    } finally {
      if (
        mountedRef.current &&
        serialEpochRef.current === epoch &&
        hostProxySeqRef.current === seq
      ) {
        setIsDetectingHostProxy(false);
      }
    }
  };

  const activeProxy = overview?.httpProxy || "";

  return (
    <main className="tw-main">
      {/* 吸顶主头部 */}
      <div className="tw-main-header">
        <div className="tw-main-title">
          <Globe size={14} strokeWidth={1.6} aria-hidden="true" />
          <span className="tw-main-title-text">{t.adbToolsNavProxy}</span>
          <span className={`adb-tools-status-pill ${activeProxy ? "active" : ""}`}>
            {activeProxy ? t.adbToolsProxyActive(activeProxy) : t.adbToolsProxyOff}
          </span>
        </div>
        <div className="tw-main-actions">
          <button
            type="button"
            className="ij-btn"
            style={{ height: 24, fontSize: 11, padding: "0 9px" }}
            onClick={() => {
              void openNetworkProxyWindow(serial ? { serial } : undefined).catch((e) => {
                onFeedback(t.toastActionFailed(formatBackendError(e, t)), true);
              });
            }}
          >
            <Radio size={12} strokeWidth={1.6} aria-hidden="true" />
            <span>{t.proxyOpenFromAdbBtn}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t.refresh}
            aria-label={t.refresh}
            disabled={isLoading}
            onClick={() => void onRefreshOverview()}
          >
            <RefreshCw
              size={13}
              strokeWidth={1.5}
              className={isLoading ? "spin-icon" : undefined}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      <div className="tw-main-scroll">
        {/* 卡片 1：全局 HTTP 代理 */}
        <div className="adb-tools-card">
          <div className="adb-tools-card-title">{t.adbToolsProxyTitle}</div>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              type="text"
              className="ij-input mono"
              style={{ flex: 1, minWidth: 0 }}
              placeholder={t.adbToolsProxyPlaceholder}
              aria-label={t.adbToolsProxyTitle}
              value={proxyInput}
              onFocus={() => {
                isProxyEditingRef.current = true;
              }}
              onBlur={() => {
                isProxyEditingRef.current = false;
              }}
              onChange={(e) => {
                isProxyEditingRef.current = true;
                setProxyInput(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  if (isUpdating !== null) return;
                  void applyProxy(proxyInput.trim());
                }
              }}
            />
            <button
              type="button"
              className="ij-btn primary"
              disabled={isUpdating !== null}
              onClick={() => void applyProxy(proxyInput.trim())}
            >
              {t.adbToolsProxySet}
            </button>
            <button
              type="button"
              className="ij-btn"
              disabled={isUpdating !== null || !activeProxy}
              onClick={() => void applyProxy("")}
            >
              {t.adbToolsProxyClear}
            </button>
          </div>

          {recentProxies.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span className="mapping-menu-section-label" style={{ padding: 0 }}>
                {t.adbToolsProxyRecent}
              </span>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                {recentProxies.map((p) => (
                  <span key={p} className="adb-tools-recent-chip mono">
                    <button
                      type="button"
                      className="adb-tools-recent-main"
                      title={p}
                      disabled={isUpdating !== null}
                      onClick={() => {
                        setProxyInput(p);
                        void applyProxy(p);
                      }}
                    >
                      {p}
                    </button>
                    <button
                      type="button"
                      className="adb-tools-recent-del"
                      aria-label={t.close}
                      onClick={() => handleRemoveRecentProxy(p)}
                    >
                      <X size={10} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="settings-field-hint">{t.adbToolsProxyHint}</div>
        </div>

        {/* 卡片 2：电脑代理同步与局域网参考 */}
        <div className="adb-tools-card">
          <div className="adb-tools-card-header">
            <div className="adb-tools-card-title">{t.adbToolsProxyHostSyncTitle}</div>
            <button
              type="button"
              className="icon-btn"
              title={t.adbToolsProxyHostRedetect}
              aria-label={t.adbToolsProxyHostRedetect}
              disabled={isDetectingHostProxy}
              onClick={() => void handleRedetectHostProxy()}
            >
              <RefreshCw
                size={12}
                strokeWidth={1.5}
                className={isDetectingHostProxy ? "spin-icon" : undefined}
                aria-hidden="true"
              />
            </button>
          </div>

          <div className="adb-tools-host-proxy-box">
            {!overview ? (
              <span className="adb-tools-host-proxy-sub">...</span>
            ) : (
              <>
                <div className="adb-tools-host-proxy-info">
                  {overview.hostProxy?.deviceProxy ? (
                    <>
                      <span className="adb-tools-host-proxy-label">
                        {t.adbToolsProxyHostDetected}:
                      </span>
                      <span className="mono adb-tools-host-proxy-val">
                        {overview.hostProxy.deviceProxy}
                      </span>
                      {overview.hostProxy.rewrittenLoopback && (
                        <span className="adb-tools-host-proxy-sub">
                          ({t.adbToolsProxyHostMappedFrom(overview.hostProxy.rawProxy)})
                        </span>
                      )}
                    </>
                  ) : overview.hostProxy ? (
                    <>
                      <span className="adb-tools-host-proxy-label">
                        {t.adbToolsProxyHostDetected}:
                      </span>
                      <span className="mono adb-tools-host-proxy-val">
                        {overview.hostProxy.rawProxy}
                      </span>
                      <span className="adb-tools-host-proxy-sub">
                        {t.adbToolsProxyHostNoLanIp}
                      </span>
                    </>
                  ) : (
                    <span className="adb-tools-host-proxy-sub">{t.adbToolsProxyHostNone}</span>
                  )}
                </div>
                {overview.hostProxy?.deviceProxy && (
                  <div className="adb-tools-host-proxy-actions">
                    {activeProxy === overview.hostProxy.deviceProxy ? (
                      <span className="adb-tools-status-pill active">
                        {t.adbToolsProxyHostSyncedBadge}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="ij-btn primary"
                        style={{ height: 22, fontSize: 11, padding: "0 9px" }}
                        disabled={isUpdating !== null}
                        onClick={() => {
                          const target = overview.hostProxy?.deviceProxy;
                          if (!target) return;
                          setProxyInput(target);
                          void applyProxy(target);
                        }}
                      >
                        {t.adbToolsProxyHostSyncBtn}
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          {overview?.hostLanIp && (
            <div className="adb-tools-proxy-lan-row">
              <span className="mapping-menu-section-label" style={{ padding: 0 }}>
                {t.adbToolsProxyHostIpLabel}:{" "}
                <span className="mono">{overview.hostLanIp}</span>
              </span>
              <div style={{ display: "inline-flex", flexWrap: "wrap", gap: 4 }}>
                {["8888", "9090", "8080"].map((port) => {
                  const candidate = `${overview.hostLanIp}:${port}`;
                  return (
                    <button
                      key={port}
                      type="button"
                      className="adb-quick-chip mono"
                      title={candidate}
                      disabled={isUpdating !== null}
                      onClick={() => {
                        setProxyInput(candidate);
                        void applyProxy(candidate);
                      }}
                    >
                      :{port}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="adb-tools-overview-two-col">
            <div className="adb-tools-kv-pair">
              <span className="adb-tools-kv-label">{t.adbToolsFieldWifi}</span>
              <button
                type="button"
                className="adb-tools-kv-copy"
                title={overview?.wifiSsid ? t.copyContent : undefined}
                disabled={!overview?.wifiSsid}
                onClick={() => {
                  if (!overview?.wifiSsid) return;
                  void copyText(overview.wifiSsid)
                    .then(() => {
                      if (mountedRef.current) onFeedback(t.copiedBtn, false);
                    })
                    .catch((e) => {
                      if (mountedRef.current) onFeedback(String(e), true);
                    });
                }}
              >
                {overview?.wifiSsid || "-"}
              </button>
            </div>
            <div className="adb-tools-kv-pair">
              <span className="adb-tools-kv-label">{t.adbToolsFieldIp}</span>
              <button
                type="button"
                className="mono adb-tools-kv-copy"
                title={overview?.ipAddress ? t.copyContent : undefined}
                disabled={!overview?.ipAddress}
                onClick={() => {
                  if (!overview?.ipAddress) return;
                  void copyText(overview.ipAddress)
                    .then(() => {
                      if (mountedRef.current) onFeedback(t.copiedBtn, false);
                    })
                    .catch((e) => {
                      if (mountedRef.current) onFeedback(String(e), true);
                    });
                }}
              >
                {overview?.ipAddress || "-"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
};
