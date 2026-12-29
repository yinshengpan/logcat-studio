/**
 * @file 独立工具窗口共享在线设备选择器组件（ToolWindowDeviceSelect）
 * 统一「应用存储」「ADB 工具箱」「APK 检查器」「网络抓包」顶栏设备下拉的样式、文案格式（`${model} (${serial})`）与无障碍属性。
 */
import React from "react";
import type { DeviceInfo } from "../../types";

export interface ToolWindowDeviceSelectProps {
  /** 在线设备列表 */
  devices: DeviceInfo[];
  /** 当前选中的设备序列号 */
  value: string;
  /** 切换设备回调 */
  onChange: (serial: string) => void;
  /** 无障碍标签 */
  ariaLabel: string;
  /** 无在线设备时的占位文案 */
  emptyLabel: string;
  /** 可选：允许空值（如网络抓包「仅本机」模式）时的选项文案 */
  localOptionLabel?: string;
  /** 是否禁用 */
  disabled?: boolean;
  /** 附加样式类 */
  className?: string;
  /** 内联尺寸微调 */
  style?: React.CSSProperties;
}

/** 渲染独立工具窗口统一的在线设备下拉选择框。 */
export const ToolWindowDeviceSelect: React.FC<ToolWindowDeviceSelectProps> = ({
  devices,
  value,
  onChange,
  ariaLabel,
  emptyLabel,
  localOptionLabel,
  disabled = false,
  className = "ij-select mono",
  style,
}) => (
  <select
    className={className}
    style={style}
    aria-label={ariaLabel}
    disabled={disabled || (!localOptionLabel && devices.length === 0)}
    value={localOptionLabel ? value : devices.length === 0 ? "" : value}
    onChange={(e) => onChange(e.target.value)}
  >
    {localOptionLabel ? (
      <option value="">{devices.length === 0 ? emptyLabel : localOptionLabel}</option>
    ) : devices.length === 0 ? (
      <option value="">{emptyLabel}</option>
    ) : null}
    {devices.map((d) => (
      <option key={d.serial} value={d.serial}>
        {d.model ? `${d.model} (${d.serial})` : d.serial}
      </option>
    ))}
  </select>
);
