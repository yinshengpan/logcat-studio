/**
 * @file ADB 工具箱 - 设备概览、开发者开关与 HTTP 代理分区组件
 */
import React, { useCallback, useEffect, useState } from "react";
import { Copy, RefreshCw } from "lucide-react";
import { adbGetDeviceOverview, adbSetDevToggle } from "../../../api/tauri";
import type { AdbDeviceOverview, AdbDevToggleKind } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import { copyText } from "../../../utils/clipboard";

export interface AdbDeviceSectionProps {
  t: I18nMessages;
  serial: string;
  onFeedback: (msg: string, isError?: boolean) => void;
}

export const AdbDeviceSection: React.FC<AdbDeviceSectionProps> = ({
  t,
  serial,
  onFeedback,
}) => {
  const [overview, setOverview] = useState<AdbDeviceOverview | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [proxyInput, setProxyInput] = useState("");
  const [isUpdating, setIsUpdating] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    if (!serial) return;
    setIsLoading(true);
    try {
      const data = await adbGetDeviceOverview(serial);
      setOverview(data);
      setProxyInput(data.httpProxy);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsLoading(false);
    }
  }, [serial, onFeedback]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const applyToggle = async (toggle: AdbDevToggleKind, value: string, successMsg?: string) => {
    if (!serial) return;
    setIsUpdating(toggle);
    try {
      await adbSetDevToggle(serial, toggle, value);
      onFeedback(successMsg ?? t.adbToolsDone, false);
      await loadOverview();
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsUpdating(null);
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
      `${t.adbToolsFieldIp}: ${overview.ipAddress || "-"}`,
      `${t.adbToolsFieldBattery}: ${battery}`,
      `${t.adbToolsFieldStorage}: ${overview.storageSummary || "-"}`,
    ];
    await copyText(lines.join("\n"));
    onFeedback(t.copiedBtn, false);
  };

  const batteryText = overview
    ? overview.batteryLevel !== null
      ? `${overview.batteryLevel}%${overview.batteryTempC !== null ? ` · ${overview.batteryTempC.toFixed(1)}°C` : ""}${overview.isCharging ? ` (${t.adbToolsCharging})` : ""}`
      : "-"
    : "-";

  return (
    <>
      <div className="settings-page-title">{t.adbToolsNavDevice}</div>

      {/* 设备信息概览卡片 */}
      <div className="adb-tools-card">
        <div className="adb-tools-card-header">
          <span className="adb-tools-card-title">{t.adbToolsOverviewTitle}</span>
          <div style={{ display: "inline-flex", gap: 6 }}>
            <button
              type="button"
              className="ij-btn"
              disabled={!overview}
              onClick={() => void handleCopyOverview()}
            >
              <Copy size={12} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.adbToolsCopyOverview}</span>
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

        <div className="adb-tools-overview-grid">
          <span className="adb-tools-kv-label">{t.adbToolsFieldModel}</span>
          <span className="adb-tools-kv-val">
            {overview ? `${overview.manufacturer ? `${overview.manufacturer} ` : ""}${overview.model || serial}` : "..."}
          </span>
          <span className="adb-tools-kv-label">{t.adbToolsFieldAndroid}</span>
          <span className="mono adb-tools-kv-val">
            {overview ? `${overview.androidVersion || "-"} (API ${overview.apiLevel || "-"})` : "..."}
          </span>
          <span className="adb-tools-kv-label">{t.adbToolsFieldAbi}</span>
          <span className="mono adb-tools-kv-val">{overview?.abi || "-"}</span>
          <span className="adb-tools-kv-label">{t.adbToolsFieldDisplay}</span>
          <span className="mono adb-tools-kv-val">
            {overview ? `${overview.resolution || "-"} / ${overview.density || "-"} dpi` : "..."}
          </span>
          <span className="adb-tools-kv-label">{t.adbToolsFieldIp}</span>
          <span className="mono adb-tools-kv-val">{overview?.ipAddress || "-"}</span>
          <span className="adb-tools-kv-label">{t.adbToolsFieldBattery}</span>
          <span className="mono adb-tools-kv-val">{batteryText}</span>
          <span className="adb-tools-kv-label">{t.adbToolsFieldStorage}</span>
          <span className="mono adb-tools-kv-val">{overview?.storageSummary || "-"}</span>
        </div>
      </div>

      {/* 高频开发者开关 */}
      <div className="adb-tools-card">
        <div className="adb-tools-card-title">{t.adbToolsTogglesTitle}</div>
        <div className="adb-tools-toggle-list">
          <label className="adb-tools-toggle-row">
            <span>{t.adbToolsToggleLayout}</span>
            <input
              type="checkbox"
              checked={Boolean(overview?.showLayoutBounds)}
              disabled={isUpdating !== null || !overview}
              onChange={(e) =>
                void applyToggle("layout_bounds", e.target.checked ? "true" : "false")
              }
            />
          </label>
          <label className="adb-tools-toggle-row">
            <span>{t.adbToolsToggleTouches}</span>
            <input
              type="checkbox"
              checked={Boolean(overview?.showTouches)}
              disabled={isUpdating !== null || !overview}
              onChange={(e) =>
                void applyToggle("show_touches", e.target.checked ? "1" : "0")
              }
            />
          </label>
          <label className="adb-tools-toggle-row">
            <span>{t.adbToolsTogglePointer}</span>
            <input
              type="checkbox"
              checked={Boolean(overview?.pointerLocation)}
              disabled={isUpdating !== null || !overview}
              onChange={(e) =>
                void applyToggle("pointer_location", e.target.checked ? "1" : "0")
              }
            />
          </label>
          <label className="adb-tools-toggle-row">
            <span>{t.adbToolsToggleStayAwake}</span>
            <input
              type="checkbox"
              checked={Boolean(overview?.stayAwake)}
              disabled={isUpdating !== null || !overview}
              onChange={(e) =>
                void applyToggle("stay_awake", e.target.checked ? "1" : "0")
              }
            />
          </label>
          <div className="adb-tools-toggle-row">
            <span>{t.adbToolsToggleOverdraw}</span>
            <div className="ij-segmented" role="radiogroup" aria-label={t.adbToolsToggleOverdraw}>
              {(
                [
                  { id: "", label: t.adbToolsOverdrawOff },
                  { id: "show", label: t.adbToolsOverdrawShow },
                  { id: "show_deuteranomaly", label: t.adbToolsOverdrawDeut },
                ] as const
              ).map((opt) => {
                const active = (overview?.overdrawMode || "") === opt.id;
                return (
                  <button
                    key={opt.id || "off"}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`ij-segmented-btn ${active ? "active" : ""}`}
                    style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                    disabled={isUpdating !== null || !overview}
                    onClick={() => void applyToggle("overdraw", opt.id)}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="adb-tools-toggle-row">
            <span>{t.adbToolsToggleAnim}</span>
            <div className="ij-segmented" role="radiogroup" aria-label={t.adbToolsToggleAnim}>
              {(["0", "0.5", "1"] as const).map((scale) => {
                const cur = overview?.animatorScale || "1";
                const active = Number(cur) === Number(scale);
                return (
                  <button
                    key={scale}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`ij-segmented-btn ${active ? "active" : ""}`}
                    style={{ height: 22, fontSize: 11, padding: "0 10px" }}
                    disabled={isUpdating !== null || !overview}
                    onClick={() => void applyToggle("animator_scale", scale)}
                  >
                    {scale}x
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* HTTP 代理设置 */}
      <div className="adb-tools-card">
        <div className="adb-tools-card-title">{t.adbToolsProxyTitle}</div>
        <div style={{ display: "flex", gap: 6 }}>
          <input
            type="text"
            className="ij-input mono"
            style={{ flex: 1, minWidth: 0 }}
            placeholder={t.adbToolsProxyPlaceholder}
            value={proxyInput}
            onChange={(e) => setProxyInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                void applyToggle("http_proxy", proxyInput.trim(), t.adbToolsProxyUpdated(proxyInput.trim()));
              }
            }}
          />
          <button
            type="button"
            className="ij-btn primary"
            disabled={isUpdating !== null}
            onClick={() =>
              void applyToggle("http_proxy", proxyInput.trim(), t.adbToolsProxyUpdated(proxyInput.trim()))
            }
          >
            {t.adbToolsProxySet}
          </button>
          <button
            type="button"
            className="ij-btn"
            disabled={isUpdating !== null}
            onClick={() => {
              setProxyInput("");
              void applyToggle("http_proxy", "", t.adbToolsProxyUpdated(""));
            }}
          >
            {t.adbToolsProxyClear}
          </button>
        </div>
        <div className="settings-field-hint">{t.adbToolsProxyHint}</div>
      </div>
    </>
  );
};
