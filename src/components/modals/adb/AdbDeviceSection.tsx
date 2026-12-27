/**
 * @file ADB 工具箱 - 调试开关、设备概览与 HTTP 代理分区组件
 * 采用统一吸顶主头部、IDEA Switch 拨动开关以及可复用历史记录的 HTTP 抓包代理卡片。
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Copy, Cpu, RefreshCw, SlidersHorizontal, X } from "lucide-react";
import {
  adbDetectHostProxy,
  adbGetDeviceOverview,
  adbQuickAction,
  adbSetDevToggle,
} from "../../../api/tauri";
import type { AdbDeviceOverview, AdbDevToggleKind } from "../../../types";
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

export interface AdbDeviceSectionProps {
  t: I18nMessages;
  serial: string;
  /** 当前是否处于可见激活 Tab（保活挂载下仅首次切入或切设备时按需加载） */
  isActive?: boolean;
  onOverviewChange?: (overview: AdbDeviceOverview | null) => void;
  onFeedback: (msg: string, isError?: boolean) => void;
}

interface SwitchRowProps {
  label: string;
  desc: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}

const SwitchRow: React.FC<SwitchRowProps> = ({ label, desc, checked, disabled, onChange }) => (
  <label className="adb-tools-toggle-row">
    <div className="adb-tools-toggle-info">
      <span className="adb-tools-toggle-label">{label}</span>
      <span className="adb-tools-toggle-desc">{desc}</span>
    </div>
    <span className="ij-switch">
      <input
        type="checkbox"
        role="switch"
        aria-checked={checked}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="ij-switch-track" aria-hidden="true" />
    </span>
  </label>
);

interface SegmentedRowOption {
  value: string;
  label: string;
}

interface SegmentedRowProps {
  label: string;
  desc: string;
  options: readonly SegmentedRowOption[];
  selectedValue: string;
  disabled: boolean;
  numericCompare?: boolean;
  paddingX?: number;
  onSelect: (value: string) => void;
}

const SegmentedRow: React.FC<SegmentedRowProps> = ({
  label,
  desc,
  options,
  selectedValue,
  disabled,
  numericCompare = false,
  paddingX = 8,
  onSelect,
}) => (
  <div className="adb-tools-toggle-row">
    <div className="adb-tools-toggle-info">
      <span className="adb-tools-toggle-label">{label}</span>
      <span className="adb-tools-toggle-desc">{desc}</span>
    </div>
    <div className="ij-segmented" role="radiogroup" aria-label={label}>
      {options.map((opt) => {
        const active = numericCompare
          ? Number(selectedValue) === Number(opt.value)
          : selectedValue === opt.value;
        return (
          <button
            key={opt.value || "off"}
            type="button"
            role="radio"
            aria-checked={active}
            className={`ij-segmented-btn ${active ? "active" : ""}`}
            style={{ height: 22, fontSize: 11, padding: `0 ${paddingX}px` }}
            disabled={disabled}
            onClick={() => onSelect(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  </div>
);

/**
 * 根据已成功下发的调试开关值局部修补设备概览快照，避免每次切换触发全量 ADB 重新拉取。
 * - `http_proxy` 传入 `":0"` 时归一化为空字符串以与后端清除语义一致。
 */
function patchOverviewToggle(
  prev: AdbDeviceOverview,
  toggle: AdbDevToggleKind,
  value: string
): AdbDeviceOverview {
  switch (toggle) {
    case "layout_bounds":
      return { ...prev, showLayoutBounds: value === "true" || value === "1" };
    case "show_touches":
      return { ...prev, showTouches: value === "true" || value === "1" };
    case "pointer_location":
      return { ...prev, pointerLocation: value === "true" || value === "1" };
    case "overdraw":
      return {
        ...prev,
        overdrawMode: value === "show" || value === "show_deuteranomaly" ? value : "",
      };
    case "stay_awake":
      return { ...prev, stayAwake: value === "true" || value === "1" };
    case "animator_scale":
      return { ...prev, animatorScale: value };
    case "http_proxy":
      return { ...prev, httpProxy: value === ":0" ? "" : value };
    case "night_mode":
      return { ...prev, nightMode: value };
    case "font_scale":
      return { ...prev, fontScale: value };
    default:
      return prev;
  }
}

export const AdbDeviceSection: React.FC<AdbDeviceSectionProps> = ({
  t,
  serial,
  isActive = true,
  onOverviewChange,
  onFeedback,
}) => {
  const [overview, setOverview] = useState<AdbDeviceOverview | null>(null);
  const overviewRef = useRef<AdbDeviceOverview | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [proxyInput, setProxyInput] = useState("");
  const [recentProxies, setRecentProxies] = useState<string[]>(() => loadRecentProxies());
  const [isUpdating, setIsUpdating] = useState<string | null>(null);
  const [isDetectingHostProxy, setIsDetectingHostProxy] = useState(false);
  const mountedRef = useRef(true);
  const serialRef = useRef(serial);
  serialRef.current = serial;
  const serialEpochRef = useRef(0);
  const overviewSeqRef = useRef(0);
  const hostProxySeqRef = useRef(0);
  const loadedSerialRef = useRef("");
  const isProxyEditingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      overviewSeqRef.current += 1;
    };
  }, []);

  const loadOverview = useCallback(async () => {
    if (!serial) return;
    const activeSerial = serial;
    const seq = overviewSeqRef.current + 1;
    overviewSeqRef.current = seq;
    setIsLoading(true);
    try {
      const data = await adbGetDeviceOverview(activeSerial);
      if (!mountedRef.current || serialRef.current !== activeSerial || overviewSeqRef.current !== seq) {
        return;
      }
      overviewRef.current = data;
      setOverview(data);
      loadedSerialRef.current = activeSerial;
      onOverviewChange?.(data);
      if (!isProxyEditingRef.current) {
        setProxyInput(data.httpProxy);
      }
    } catch (e) {
      if (!mountedRef.current || serialRef.current !== activeSerial || overviewSeqRef.current !== seq) {
        return;
      }
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialRef.current === activeSerial && overviewSeqRef.current === seq) {
        setIsLoading(false);
      }
    }
  }, [serial, onFeedback, onOverviewChange]);

  // 切换设备时递增世代号并清空旧概览与编辑态（防 A→B→A ABA 竞态，不清空父级缓存避免切 Tab 闪烁）
  useEffect(() => {
    serialEpochRef.current += 1;
    overviewSeqRef.current += 1;
    hostProxySeqRef.current += 1;
    loadedSerialRef.current = "";
    isProxyEditingRef.current = false;
    overviewRef.current = null;
    setOverview(null);
    setProxyInput("");
    setIsUpdating(null);
    setIsLoading(false);
    setIsDetectingHostProxy(false);
  }, [serial]);

  // 仅当本分区处于激活态且当前设备尚未加载过概览时按需发起 ADB 请求
  useEffect(() => {
    if (!isActive || !serial || loadedSerialRef.current === serial) return;
    void loadOverview();
  }, [isActive, serial, loadOverview]);

  const applyToggle = async (toggle: AdbDevToggleKind, value: string, successMsg?: string) => {
    if (!serial || isUpdating !== null) return;
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    setIsUpdating(toggle);
    try {
      await adbSetDevToggle(activeSerial, toggle, value);
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      if (toggle === "http_proxy") {
        const normalizedProxy = value === ":0" ? "" : value;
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
      }
      onFeedback(successMsg ?? t.adbToolsDone, false);
      // 递增概览请求序号以作废在途旧 loadOverview 回包，防止覆盖刚修补的开关状态
      overviewSeqRef.current += 1;
      setIsLoading(false);
      if (overviewRef.current) {
        const nextOverview = patchOverviewToggle(overviewRef.current, toggle, value);
        overviewRef.current = nextOverview;
        setOverview(nextOverview);
        onOverviewChange?.(nextOverview);
      } else {
        await loadOverview();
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
      if (!mountedRef.current || serialEpochRef.current !== epoch || hostProxySeqRef.current !== seq) {
        return;
      }
      if (overviewRef.current) {
        const nextOverview: AdbDeviceOverview = {
          ...overviewRef.current,
          hostLanIp: snap.hostLanIp || overviewRef.current.hostLanIp,
          hostProxy: snap.hostProxy,
        };
        overviewRef.current = nextOverview;
        setOverview(nextOverview);
        onOverviewChange?.(nextOverview);
      }
    } catch (e) {
      if (!mountedRef.current || serialEpochRef.current !== epoch || hostProxySeqRef.current !== seq) {
        return;
      }
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialEpochRef.current === epoch && hostProxySeqRef.current === seq) {
        setIsDetectingHostProxy(false);
      }
    }
  };

  const handleOpenDevSettings = async () => {
    if (!serial || isUpdating !== null) return;
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    setIsUpdating("dev_settings");
    try {
      await adbQuickAction(activeSerial, "open_dev_settings");
      if (!mountedRef.current || serialEpochRef.current !== epoch || serialRef.current !== activeSerial) {
        return;
      }
      onFeedback(t.adbToolsDone, false);
    } catch (e) {
      if (!mountedRef.current || serialEpochRef.current !== epoch || serialRef.current !== activeSerial) {
        return;
      }
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialEpochRef.current === epoch && serialRef.current === activeSerial) {
        setIsUpdating(null);
      }
    }
  };

  const handleCopyOverview = async () => {
    if (!overview) return;
    const battery =
      overview.batteryLevel !== null
        ? `${overview.batteryLevel}%${overview.batteryTempC !== null ? ` (${overview.batteryTempC.toFixed(1)}°C)` : ""}${overview.isCharging ? ` · ${t.adbToolsCharging}` : ""}`
        : "-";
    const lines = [
      `${t.adbToolsFieldModel}: ${overview.manufacturer ? `${overview.manufacturer} ` : ""}${overview.model || serial}`,
      `${t.adbToolsFieldAndroid}: ${overview.androidVersion || "-"} (API ${overview.apiLevel || "-"})`,
      `${t.adbToolsFieldAbi}: ${overview.abi || "-"}`,
      `${t.adbToolsFieldDisplay}: ${overview.resolution || "-"} / ${overview.density || "-"} dpi`,
      `${t.adbToolsFieldWifi}: ${overview.wifiSsid || "-"}`,
      `${t.adbToolsFieldIp}: ${overview.ipAddress || "-"}`,
      `${t.adbToolsFieldBattery}: ${battery}`,
      `${t.adbToolsFieldStorage}: ${overview.storageSummary || "-"}`,
    ];
    try {
      await copyText(lines.join("\n"));
      onFeedback(t.copiedBtn, false);
    } catch (e) {
      onFeedback(String(e), true);
    }
  };

  const batteryText = overview
    ? overview.batteryLevel !== null
      ? `${overview.batteryLevel}%${overview.batteryTempC !== null ? ` · ${overview.batteryTempC.toFixed(1)}°C` : ""}${overview.isCharging ? ` (${t.adbToolsCharging})` : ""}`
      : "-"
    : "-";

  const activeProxy = overview?.httpProxy || "";

  return (
    <main className="tw-main">
      {/* 吸顶主头部 */}
      <div className="tw-main-header">
        <div className="tw-main-title">
          <Cpu size={14} strokeWidth={1.6} aria-hidden="true" />
          <span className="tw-main-title-text">{t.adbToolsNavDevice}</span>
          <span className={`adb-tools-status-pill ${activeProxy ? "active" : ""}`}>
            {activeProxy ? t.adbToolsProxyActive(activeProxy) : t.adbToolsProxyOff}
          </span>
        </div>
        <div className="tw-main-actions">
          <button
            type="button"
            className="ij-btn"
            style={{ height: 24, fontSize: 11, padding: "0 9px" }}
            disabled={!overview}
            onClick={() => void handleCopyOverview()}
          >
            <Copy size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.adbToolsCopyOverview}</span>
          </button>
          <button
            type="button"
            className="ij-btn"
            style={{ height: 24, fontSize: 11, padding: "0 9px" }}
            disabled={isUpdating !== null}
            onClick={() => void handleOpenDevSettings()}
          >
            <SlidersHorizontal size={12} strokeWidth={1.6} aria-hidden="true" />
            <span>{t.adbToolsKeyDevSettings}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t.refresh}
            aria-label={t.refresh}
            disabled={isLoading}
            onClick={() => void loadOverview()}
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
        {/* 设备信息紧凑概览卡片 */}
        <div className="adb-tools-card">
          <div className="adb-tools-card-title">{t.adbToolsOverviewTitle}</div>
          <div className="adb-tools-overview-two-col">
            <div className="adb-tools-kv-pair">
              <span className="adb-tools-kv-label">{t.adbToolsFieldModel}</span>
              <span className="adb-tools-kv-val">
                {overview
                  ? `${overview.manufacturer ? `${overview.manufacturer} ` : ""}${overview.model || serial}`
                  : "..."}
              </span>
            </div>
            <div className="adb-tools-kv-pair">
              <span className="adb-tools-kv-label">{t.adbToolsFieldAndroid}</span>
              <span className="mono adb-tools-kv-val">
                {overview
                  ? `${overview.androidVersion || "-"} (API ${overview.apiLevel || "-"})`
                  : "..."}
              </span>
            </div>
            <div className="adb-tools-kv-pair">
              <span className="adb-tools-kv-label">{t.adbToolsFieldDisplay}</span>
              <span className="mono adb-tools-kv-val">
                {overview ? `${overview.resolution || "-"} / ${overview.density || "-"} dpi` : "..."}
              </span>
            </div>
            <div className="adb-tools-kv-pair">
              <span className="adb-tools-kv-label">{t.adbToolsFieldAbi}</span>
              <span className="mono adb-tools-kv-val">{overview?.abi || "-"}</span>
            </div>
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
            <div className="adb-tools-kv-pair">
              <span className="adb-tools-kv-label">{t.adbToolsFieldBattery}</span>
              <span className="mono adb-tools-kv-val">{batteryText}</span>
            </div>
            <div className="adb-tools-kv-pair">
              <span className="adb-tools-kv-label">{t.adbToolsFieldStorage}</span>
              <span
                className="mono adb-tools-kv-val"
                title={overview?.storageSummary || undefined}
              >
                {overview?.storageSummary || "-"}
              </span>
            </div>
          </div>
        </div>

        {/* 开发者调试开关 */}
        <div className="adb-tools-card">
          <div className="adb-tools-card-title">{t.adbToolsTogglesTitle}</div>
          <div className="adb-tools-toggle-list">
            <SwitchRow
              label={t.adbToolsToggleLayout}
              desc={t.adbToolsToggleLayoutDesc}
              checked={Boolean(overview?.showLayoutBounds)}
              disabled={isUpdating !== null || !overview}
              onChange={(on) => void applyToggle("layout_bounds", on ? "true" : "false")}
            />
            <SwitchRow
              label={t.adbToolsToggleTouches}
              desc={t.adbToolsToggleTouchesDesc}
              checked={Boolean(overview?.showTouches)}
              disabled={isUpdating !== null || !overview}
              onChange={(on) => void applyToggle("show_touches", on ? "1" : "0")}
            />
            <SwitchRow
              label={t.adbToolsTogglePointer}
              desc={t.adbToolsTogglePointerDesc}
              checked={Boolean(overview?.pointerLocation)}
              disabled={isUpdating !== null || !overview}
              onChange={(on) => void applyToggle("pointer_location", on ? "1" : "0")}
            />
            <SwitchRow
              label={t.adbToolsToggleStayAwake}
              desc={t.adbToolsToggleStayAwakeDesc}
              checked={Boolean(overview?.stayAwake)}
              disabled={isUpdating !== null || !overview}
              onChange={(on) => void applyToggle("stay_awake", on ? "1" : "0")}
            />

            <SegmentedRow
              label={t.adbToolsToggleOverdraw}
              desc={t.adbToolsToggleOverdrawDesc}
              options={[
                { value: "", label: t.adbToolsOverdrawOff },
                { value: "show", label: t.adbToolsOverdrawShow },
                { value: "show_deuteranomaly", label: t.adbToolsOverdrawDeut },
              ]}
              selectedValue={overview?.overdrawMode || ""}
              disabled={isUpdating !== null || !overview}
              onSelect={(v) => void applyToggle("overdraw", v)}
            />

            <SegmentedRow
              label={t.adbToolsToggleAnim}
              desc={t.adbToolsToggleAnimDesc}
              options={[
                { value: "0", label: "0x" },
                { value: "0.5", label: "0.5x" },
                { value: "1", label: "1x" },
              ]}
              selectedValue={overview?.animatorScale || "1"}
              numericCompare
              paddingX={10}
              disabled={isUpdating !== null || !overview}
              onSelect={(v) => void applyToggle("animator_scale", v)}
            />

            <SegmentedRow
              label={t.adbToolsToggleNight}
              desc={t.adbToolsToggleNightDesc}
              options={[
                { value: "auto", label: t.adbToolsNightAuto },
                { value: "no", label: t.adbToolsNightLight },
                { value: "yes", label: t.adbToolsNightDark },
              ]}
              selectedValue={overview?.nightMode || ""}
              disabled={isUpdating !== null || !overview}
              onSelect={(v) => void applyToggle("night_mode", v)}
            />

            <SegmentedRow
              label={t.adbToolsToggleFontScale}
              desc={t.adbToolsToggleFontScaleDesc}
              options={[
                { value: "0.85", label: "0.85x" },
                { value: "1", label: "1x" },
                { value: "1.15", label: "1.15x" },
                { value: "1.3", label: "1.3x" },
              ]}
              selectedValue={overview?.fontScale || "1"}
              numericCompare
              disabled={isUpdating !== null || !overview}
              onSelect={(v) => void applyToggle("font_scale", v)}
            />
          </div>
        </div>

        {/* HTTP 抓包代理设置（含最近代理快捷 Chips） */}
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
                  const trimmed = proxyInput.trim();
                  void applyToggle("http_proxy", trimmed, t.adbToolsProxyUpdated(trimmed));
                }
              }}
            />
            <button
              type="button"
              className="ij-btn primary"
              disabled={isUpdating !== null}
              onClick={() => {
                const trimmed = proxyInput.trim();
                void applyToggle("http_proxy", trimmed, t.adbToolsProxyUpdated(trimmed));
              }}
            >
              {t.adbToolsProxySet}
            </button>
            <button
              type="button"
              className="ij-btn"
              disabled={isUpdating !== null || !activeProxy}
              onClick={() => void applyToggle("http_proxy", "", t.adbToolsProxyUpdated(""))}
            >
              {t.adbToolsProxyClear}
            </button>
          </div>

          {overview && (
            <div className="adb-tools-host-proxy-box">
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
              <div className="adb-tools-host-proxy-actions">
                {overview.hostProxy?.deviceProxy &&
                  (activeProxy === overview.hostProxy.deviceProxy ? (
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
                        void applyToggle(
                          "http_proxy",
                          target,
                          t.adbToolsProxyUpdated(target)
                        );
                      }}
                    >
                      {t.adbToolsProxyHostSyncBtn}
                    </button>
                  ))}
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
            </div>
          )}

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
                        void applyToggle(
                          "http_proxy",
                          candidate,
                          t.adbToolsProxyUpdated(candidate)
                        );
                      }}
                    >
                      :{port}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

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
                        void applyToggle("http_proxy", p, t.adbToolsProxyUpdated(p));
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
      </div>
    </main>
  );
};
