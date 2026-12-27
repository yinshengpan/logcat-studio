/**
 * @file ADB 工具箱 - 设备概览与开发者调试开关分区组件
 * 采用统一吸顶主头部与 IDEA Switch 拨动开关；HTTP 代理配置已拆分为独立 `AdbProxySection`。
 */
import React, { useEffect, useRef, useState } from "react";
import { Copy, ExternalLink, RefreshCw, SlidersHorizontal } from "lucide-react";
import { adbQuickAction, adbSetDevToggle } from "../../../api/tauri";
import type { AdbDeviceOverview, AdbDevToggleKind } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import { copyText } from "../../../utils/clipboard";

export interface AdbDeviceSectionProps {
  t: I18nMessages;
  serial: string;
  overview: AdbDeviceOverview | null;
  isLoading: boolean;
  onRefreshOverview: () => Promise<void>;
  onPatchOverview: (updater: (prev: AdbDeviceOverview) => AdbDeviceOverview) => boolean;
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
  overview,
  isLoading,
  onRefreshOverview,
  onPatchOverview,
  onFeedback,
}) => {
  const [isUpdating, setIsUpdating] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const serialRef = useRef(serial);
  serialRef.current = serial;
  const serialEpochRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 切换设备时递增世代号并重置更新态（防 A→B→A ABA 竞态）
  useEffect(() => {
    serialEpochRef.current += 1;
    setIsUpdating(null);
  }, [serial]);

  const applyToggle = async (toggle: AdbDevToggleKind, value: string, successMsg?: string) => {
    if (!serial || isUpdating !== null) return;
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    setIsUpdating(toggle);
    try {
      await adbSetDevToggle(activeSerial, toggle, value);
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(successMsg ?? t.adbToolsDone, false);
      const patched = onPatchOverview((prev) => patchOverviewToggle(prev, toggle, value));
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

  return (
    <main className="tw-main">
      {/* 吸顶主头部 */}
      <div className="tw-main-header">
        <div className="tw-main-title">
          <SlidersHorizontal size={14} strokeWidth={1.6} aria-hidden="true" />
          <span className="tw-main-title-text">{t.adbToolsNavDevice}</span>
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
            <ExternalLink size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.adbToolsKeyDevSettings}</span>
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
      </div>
    </main>
  );
};
