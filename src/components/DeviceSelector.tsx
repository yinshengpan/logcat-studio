/**
 * @file IntelliJ New UI 风格自绘设备选择器组件（DeviceSelector）
 * 替换原生 `<select>`，支持展示设备类型图标（USB/Wi-Fi/模拟器/离线文件）、
 * 在线状态色点、Android 版本与 API 副标题、离线文件一键移除以及键盘上下导航/Esc 关闭。
 */
import React, { useEffect, useRef, useState } from "react";
import { ChevronDown, FileText, Monitor, Smartphone, Wifi, X } from "lucide-react";
import { DeviceInfo } from "../types";
import { I18nMessages } from "../i18n";

interface DeviceSelectorProps {
  /** 国际化文案 */
  t: I18nMessages;
  /** 设备及离线文件列表 */
  devices: DeviceInfo[];
  /** 当前选中的设备序列号 */
  value: string;
  /** 切换设备回调 */
  onChange: (serial: string) => void;
  /** 移除离线文件设备回调 */
  onRemoveOffline?: (serial: string) => void;
}

function renderDeviceIcon(dev: DeviceInfo) {
  if (dev.isOfflineFile) return <FileText size={13} strokeWidth={1.5} />;
  if (dev.connectionType === "emulator") return <Monitor size={13} strokeWidth={1.5} />;
  if (dev.connectionType === "wifi") return <Wifi size={13} strokeWidth={1.5} />;
  return <Smartphone size={13} strokeWidth={1.5} />;
}

function statusDotClass(dev: DeviceInfo): string {
  if (dev.isOfflineFile) return "file";
  if (dev.state === "device") return "ok";
  if (dev.state === "unauthorized") return "warn";
  return "err";
}

export const DeviceSelector: React.FC<DeviceSelectorProps> = ({
  t,
  devices,
  value,
  onChange,
  onRemoveOffline,
}) => {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const activeIdxRef = useRef(0);
  activeIdxRef.current = activeIdx;
  const wrapRef = useRef<HTMLDivElement>(null);

  const selected = devices.find((d) => d.serial === value);

  // 仅在下拉刚展开时初始化高亮索引到当前选中设备，避免键盘/悬停更新 activeIdx 后被重置弹回
  useEffect(() => {
    if (!open) return;
    const idx = devices.findIndex((d) => d.serial === value);
    setActiveIdx(idx >= 0 ? idx : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;

    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      } else if (e.key === "ArrowDown" && devices.length > 0) {
        e.preventDefault();
        setActiveIdx((i) => (i + 1) % devices.length);
      } else if (e.key === "ArrowUp" && devices.length > 0) {
        e.preventDefault();
        setActiveIdx((i) => (i - 1 + devices.length) % devices.length);
      } else if (e.key === "Enter" && devices[activeIdxRef.current]) {
        e.preventDefault();
        onChange(devices[activeIdxRef.current].serial);
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, devices, onChange]);

  const triggerLabel = selected
    ? selected.isOfflineFile
      ? selected.model.replace(/^📄\s*/, "")
      : selected.model
    : t.noDevices;

  return (
    <div ref={wrapRef} className="device-selector-wrap">
      <button
        type="button"
        className={`ij-select-trigger ${open ? "open" : ""}`}
        title={selected ? `${selected.model} (${selected.serial})` : t.noDevices}
        onClick={() => setOpen((v) => !v)}
      >
        {selected && (
          <>
            <span className={`device-type-icon`}>{renderDeviceIcon(selected)}</span>
            <span className={`status-dot ${statusDotClass(selected)}`} style={{ marginRight: 0 }} />
          </>
        )}
        <span className="device-trigger-label">{triggerLabel}</span>
        <ChevronDown size={12} strokeWidth={1.5} style={{ opacity: 0.7, flexShrink: 0 }} />
      </button>

      {open && (
        <div className="device-dropdown popup-menu">
          {devices.length === 0 ? (
            <div style={{ padding: "8px 10px", fontSize: 12, color: "var(--text-muted)" }}>
              {t.noDevices}
            </div>
          ) : (
            devices.map((d, idx) => {
              const isSelected = d.serial === value;
              const isHighlighted = idx === activeIdx;
              const subtitle = d.isOfflineFile
                ? d.product
                : [
                    d.androidVersion ? `Android ${d.androidVersion}` : null,
                    d.apiLevel ? `API ${d.apiLevel}` : null,
                    d.serial,
                  ]
                    .filter(Boolean)
                    .join(" · ");
              return (
                <div
                  key={d.serial}
                  className={`device-option ${isHighlighted ? "highlighted" : ""} ${isSelected ? "selected" : ""}`}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => {
                    onChange(d.serial);
                    setOpen(false);
                  }}
                >
                  <span className="device-type-icon">{renderDeviceIcon(d)}</span>
                  <div className="device-option-main">
                    <div className="device-option-title">
                      <span className={`status-dot ${statusDotClass(d)}`} style={{ marginRight: 5 }} />
                      <span className="device-option-name">
                        {d.isOfflineFile ? d.model.replace(/^📄\s*/, "") : d.model}
                      </span>
                      {!d.isOfflineFile && d.state !== "device" && (
                        <span className="device-state-pill">
                          {d.state === "offline"
                            ? t.deviceStateOffline
                            : d.state === "unauthorized"
                              ? t.deviceStateUnauthorized
                              : d.state}
                        </span>
                      )}
                    </div>
                    <div className="device-option-sub mono">{subtitle}</div>
                  </div>
                  {d.isOfflineFile && onRemoveOffline && (
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ width: 20, height: 20 }}
                      title={t.removeOfflineTitle}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveOffline(d.serial);
                      }}
                    >
                      <X size={12} strokeWidth={1.5} />
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
};
