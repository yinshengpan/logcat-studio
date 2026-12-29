/**
 * @file IntelliJ New UI 风格自绘设备选择器组件（DeviceSelector）
 * 替换原生 `<select>`，支持展示设备类型图标（USB/Wi-Fi/模拟器/离线文件）、
 * 在线状态色点、Android 版本与 API 副标题、离线文件一键移除以及键盘上下导航/Esc 关闭。
 */
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, FileText, Monitor, Smartphone, Wifi, X } from "lucide-react";
import { DeviceInfo } from "../types";
import { getModalStackSize } from "../hooks/useFocusTrap";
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
  if (dev.state === "unauthorized" || dev.state === "locked") return "warn";
  return "err";
}

export const DeviceSelector: React.FC<DeviceSelectorProps> = ({
  t,
  devices,
  value,
  onChange,
  onRemoveOffline,
}) => {
  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const activeIdxRef = useRef(0);
  activeIdxRef.current = activeIdx;
  const wrapRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [dropPos, setDropPos] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
  } | null>(null);

  const selected = devices.find((d) => d.serial === value);

  // 仅在下拉刚展开时初始化高亮索引到当前选中设备，避免键盘/悬停更新 activeIdx 后被重置弹回
  useEffect(() => {
    if (!open) return;
    const idx = devices.findIndex((d) => d.serial === value);
    setActiveIdx(idx >= 0 ? idx : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 设备列表缩短时钳制 activeIdx 防止越界（如移除离线文件）
  useEffect(() => {
    if (!open) return;
    setActiveIdx((idx) => (devices.length === 0 ? 0 : Math.min(idx, devices.length - 1)));
  }, [open, devices.length]);

  // 键盘导航时确保高亮设备滚入可视区域
  useEffect(() => {
    if (!open) return;
    dropdownRef.current
      ?.querySelector(".device-option.highlighted")
      ?.scrollIntoView({ block: "nearest" });
  }, [open, activeIdx]);

  // Portal 定位：避免在窄/矮分屏容器中被 overflow: hidden 或视口底部裁切，并忽略无关日志区滚动
  useLayoutEffect(() => {
    if (!open) {
      setDropPos(null);
      return;
    }
    const update = () => {
      const r = wrapRef.current?.getBoundingClientRect();
      if (!r) return;
      const width = 310;
      const spaceBelow = window.innerHeight - r.bottom - 14;
      const flipUp = spaceBelow < 140 && r.top > spaceBelow;
      const maxHeight = flipUp
        ? Math.max(120, Math.min(340, r.top - 14))
        : Math.max(120, Math.min(340, spaceBelow));
      const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
      const next = flipUp
        ? { left, bottom: Math.max(8, window.innerHeight - r.top + 4), maxHeight }
        : { left, top: Math.max(8, Math.min(r.bottom + 4, window.innerHeight - maxHeight - 8)), maxHeight };
      setDropPos((prev) =>
        prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.bottom === next.bottom &&
        prev.maxHeight === next.maxHeight
          ? prev
          : next
      );
    };
    const onScroll = (ev: Event) => {
      const anchor = wrapRef.current;
      if (anchor && ev.target instanceof Node && ev.target.contains(anchor)) {
        update();
      }
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, devices.length]);

  useEffect(() => {
    if (!open) return;

    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        wrapRef.current &&
        !wrapRef.current.contains(target) &&
        !(dropdownRef.current && dropdownRef.current.contains(target))
      ) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (getModalStackSize() > 0) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
      } else if (e.key === "Tab") {
        setOpen(false);
      } else if (e.key === "ArrowDown" && devices.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((i) => (i + 1) % devices.length);
      } else if (e.key === "ArrowUp" && devices.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((i) => (i - 1 + devices.length) % devices.length);
      } else if (e.key === "Home" && devices.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx(0);
      } else if (e.key === "End" && devices.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx(devices.length - 1);
      } else if ((e.key === "Enter" || e.key === " ") && devices[activeIdxRef.current]) {
        e.preventDefault();
        e.stopPropagation();
        onChange(devices[activeIdxRef.current].serial);
        setOpen(false);
        requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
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
  const triggerTitle = selected
    ? selected.platform === "ios" || selected.serial.startsWith("ios://")
      ? `${selected.model} (iOS · ${selected.serial.replace(/^ios:\/\//, "")})`
      : `${selected.model} (${selected.serial})`
    : t.noDevices;

  return (
    <div ref={wrapRef} className="device-selector-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`ij-select-trigger ${open ? "open" : ""}`}
        title={triggerTitle}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={
          open && devices[activeIdx] ? `${listboxId}-opt-${activeIdx}` : undefined
        }
        aria-label={triggerTitle}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {selected && (
          <>
            <span className="device-type-icon" aria-hidden="true">{renderDeviceIcon(selected)}</span>
            <span className={`status-dot ${statusDotClass(selected)}`} aria-hidden="true" style={{ marginRight: 0 }} />
          </>
        )}
        <span className="device-trigger-label">{triggerLabel}</span>
        <ChevronDown size={12} strokeWidth={1.5} aria-hidden="true" style={{ opacity: 0.7, flexShrink: 0 }} />
      </button>

      {open && dropPos && createPortal(
        <div
          ref={dropdownRef}
          id={listboxId}
          role="listbox"
          tabIndex={-1}
          aria-label={t.deviceListLabel}
          className="device-dropdown popup-menu"
          style={{
            position: "fixed",
            left: dropPos.left,
            top: dropPos.top,
            bottom: dropPos.bottom,
            maxHeight: dropPos.maxHeight,
            zIndex: 1050,
          }}
        >
          {devices.length === 0 ? (
            <div style={{ padding: "8px 10px", fontSize: 12, color: "var(--text-muted)" }}>
              {t.noDevices}
            </div>
          ) : (
            devices.map((d, idx) => {
              const isSelected = d.serial === value;
              const isHighlighted = idx === activeIdx;
              const isIos = d.platform === "ios" || d.serial.startsWith("ios://");
              const subtitle = d.isOfflineFile
                ? d.product
                : isIos
                  ? [
                      d.androidVersion ? `iOS ${d.androidVersion}` : "iOS",
                      d.serial.replace(/^ios:\/\//, ""),
                    ]
                      .filter(Boolean)
                      .join(" · ")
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
                  id={`${listboxId}-opt-${idx}`}
                  role="option"
                  aria-selected={isSelected}
                  className={`device-option ${isHighlighted ? "highlighted" : ""} ${isSelected ? "selected" : ""}`}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => {
                    onChange(d.serial);
                    setOpen(false);
                    requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
                  }}
                >
                  <span className="device-type-icon" aria-hidden="true">{renderDeviceIcon(d)}</span>
                  <div className="device-option-main">
                    <div className="device-option-title">
                      <span className={`status-dot ${statusDotClass(d)}`} aria-hidden="true" style={{ marginRight: 5 }} />
                      <span className="device-option-name">
                        {d.isOfflineFile ? d.model.replace(/^📄\s*/, "") : d.model}
                      </span>
                      {isIos && <span className="device-platform-pill">iOS</span>}
                      {!d.isOfflineFile && d.state !== "device" && (
                        <span className="device-state-pill">
                          {d.state === "offline"
                            ? t.deviceStateOffline
                            : d.state === "locked"
                              ? t.deviceStateLocked
                              : d.state === "unauthorized"
                                ? isIos
                                  ? t.deviceStateUntrusted
                                  : t.deviceStateUnauthorized
                                : d.state}
                        </span>
                      )}
                    </div>
                    <div className="device-option-sub mono">{subtitle}</div>
                  </div>
                  {d.isOfflineFile && onRemoveOffline && (
                    <button
                      type="button"
                      tabIndex={-1}
                      className="icon-btn"
                      style={{ width: 20, height: 20 }}
                      title={t.removeOfflineTitle}
                      aria-label={t.removeOfflineTitle}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveOffline(d.serial);
                      }}
                    >
                      <X size={12} strokeWidth={1.5} aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>,
        document.body
      )}
    </div>
  );
};
