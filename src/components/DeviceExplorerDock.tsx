/**
 * @file 右侧停靠式设备文件浏览器（Android Studio Device Explorer 风格工具窗口）。
 *
 * 与主分屏工作区处于同一层级并排显示，支持拖拽调宽、设备切换与底部状态反馈；
 * 通过 `visible` 控制显隐而非卸载组件，确保收起再打开时完整保留已展开的目录树、过滤词与预览状态。
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { FolderTree, X } from "lucide-react";
import type { DeviceInfo, StorageKind } from "../types";
import type { I18nMessages } from "../i18n";
import { formatBackendError } from "../utils/errorMessages";
import { AdbExplorerSection } from "./modals/adb/AdbExplorerSection";

export interface DeviceExplorerDockProps {
  t: I18nMessages;
  devices: DeviceInfo[];
  /** 当前聚焦窗格关联的设备序列号（用户未手动锁定其他设备时默认跟随） */
  preferredSerial: string;
  /** 面板当前是否处于展开可见态（收起时保持挂载以保留目录树状态） */
  visible: boolean;
  /** 面板当前像素宽度 */
  width: number;
  onOpenLogFile: (localPath: string) => Promise<void> | void;
  onOpenXlogFile: (localPath: string) => void;
  onOpenStorageFile?: (serial: string, remotePath: string, kind: StorageKind) => void;
  onClose: () => void;
}

export const DeviceExplorerDock: React.FC<DeviceExplorerDockProps> = React.memo(({
  t,
  devices,
  preferredSerial,
  visible,
  width,
  onOpenLogFile,
  onOpenXlogFile,
  onOpenStorageFile,
  onClose,
}) => {
  const onlineDevices = useMemo(
    () => devices.filter((d) => !d.isOfflineFile && d.state === "device"),
    [devices]
  );

  const [selectedSerial, setSelectedSerial] = useState<string>(() => {
    if (onlineDevices.some((d) => d.serial === preferredSerial)) return preferredSerial;
    return onlineDevices[0]?.serial ?? "";
  });
  const [hasManualPick, setHasManualPick] = useState(false);
  const [feedback, setFeedback] = useState<{ msg: string; isError: boolean } | null>(null);

  // 仅在面板可见时跟随聚焦窗格或处理设备离线回退，避免收起期间后台刷新并清空已展开的目录树
  useEffect(() => {
    if (!visible) return;
    if (onlineDevices.length === 0) {
      if (selectedSerial !== "") {
        setSelectedSerial("");
        setFeedback(null);
      }
      setHasManualPick(false);
      return;
    }
    const preferredOnline = onlineDevices.some((d) => d.serial === preferredSerial);
    const currentOnline = onlineDevices.some((d) => d.serial === selectedSerial);
    if (!hasManualPick && preferredOnline && preferredSerial !== selectedSerial) {
      setSelectedSerial(preferredSerial);
      setFeedback(null);
    } else if (!currentOnline) {
      setSelectedSerial(preferredOnline ? preferredSerial : onlineDevices[0].serial);
      setHasManualPick(false);
      setFeedback(null);
    }
  }, [visible, onlineDevices, preferredSerial, selectedSerial, hasManualPick]);

  const handleFeedback = useCallback((msg: string, isError = false) => {
    setFeedback({ msg, isError });
  }, []);

  return (
    <aside
      className="device-explorer-dock"
      role="complementary"
      aria-label={t.explorerBtnTitle}
      style={{
        width,
        display: visible ? "flex" : "none",
      }}
    >
      <div className="device-explorer-dock-header">
        <span className="device-explorer-dock-title">
          <FolderTree size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>{t.adbToolsNavExplorer}</span>
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0 }}>
          {onlineDevices.length > 0 && (
            <select
              className="ij-select mono device-explorer-dock-select"
              aria-label={t.adbToolsDeviceLabel}
              value={selectedSerial}
              onChange={(e) => {
                setSelectedSerial(e.target.value);
                setHasManualPick(true);
                setFeedback(null);
              }}
            >
              {onlineDevices.map((d) => (
                <option key={d.serial} value={d.serial}>
                  {d.model ? `${d.model} (${d.serial})` : d.serial}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="icon-btn"
            title={t.close}
            aria-label={t.close}
            onClick={onClose}
          >
            <X size={14} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="device-explorer-dock-body">
        {onlineDevices.length === 0 || !selectedSerial ? (
          <div className="adb-tools-empty-state">{t.explorerNoOnlineDevice}</div>
        ) : (
          <AdbExplorerSection
            t={t}
            serial={selectedSerial}
            hideHeader
            visible={visible}
            onFeedback={handleFeedback}
            onOpenLogFile={onOpenLogFile}
            onOpenXlogFile={onOpenXlogFile}
            onOpenStorageFile={onOpenStorageFile}
          />
        )}
      </div>

      {feedback && (() => {
        const displayMsg = feedback.isError
          ? formatBackendError(feedback.msg, t)
          : feedback.msg;
        return (
          <div className="device-explorer-dock-footer">
            <span
              role={feedback.isError ? "alert" : "status"}
              className={`adb-tools-feedback ${feedback.isError ? "error" : "ok"}`}
              title={displayMsg}
            >
              <span
                className={`adb-tools-feedback-dot ${feedback.isError ? "error" : "ok"}`}
                aria-hidden="true"
              />
              <span className="adb-tools-feedback-text">{displayMsg}</span>
            </span>
          </div>
        );
      })()}
    </aside>
  );
});

DeviceExplorerDock.displayName = "DeviceExplorerDock";
