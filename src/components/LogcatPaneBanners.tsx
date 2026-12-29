/**
 * @file 日志窗格顶部状态横幅组组件（LogcatPaneBanners）
 * 统一承载设备未授权/锁屏/离线警告、离线文件截断提示、软清屏可恢复提示与流断线重连/错误横幅，
 * 保持 `LogcatPane.tsx` 职责精简且不改变既有 DOM 类名与无障碍语义。
 */
import React from "react";
import { X } from "lucide-react";
import type { I18nMessages } from "../i18n";
import type { DeviceInfo } from "../types";
import type { DevicePlatformDescriptor } from "../utils/devicePlatform";
import { formatBackendError } from "../utils/errorMessages";

export interface StreamBannerStatus {
  state: string;
  attempt: number;
  message?: string | null;
}

export interface LogcatPaneBannersProps {
  t: I18nMessages;
  selectedDevice?: DeviceInfo;
  platformDescriptor: DevicePlatformDescriptor;
  supportsDevicePair: boolean;
  isPairingDevice: boolean;
  isLiveDeviceOnline: boolean;
  minEntryId: number;
  bufferFirstEntryId: number;
  truncatedDismissed: boolean;
  streamStatus: StreamBannerStatus | null;
  onPairDevice: () => void;
  onRefreshDevices: () => void;
  onDismissTruncated: (serial: string) => void;
  onRestoreCleared: () => void;
  onRestartStream: () => void;
}

export const LogcatPaneBanners: React.FC<LogcatPaneBannersProps> = React.memo(
  ({
    t,
    selectedDevice,
    platformDescriptor,
    supportsDevicePair,
    isPairingDevice,
    isLiveDeviceOnline,
    minEntryId,
    bufferFirstEntryId,
    truncatedDismissed,
    streamStatus,
    onPairDevice,
    onRefreshDevices,
    onDismissTruncated,
    onRestoreCleared,
    onRestartStream,
  }) => {
    const hasDeviceStateWarning = Boolean(
      selectedDevice &&
        !selectedDevice.isOfflineFile &&
        (selectedDevice.state === "unauthorized" ||
          selectedDevice.state === "locked" ||
          selectedDevice.state === "offline")
    );

    return (
      <>
        {/* USB 设备未授权、已锁屏或离线提示横幅 */}
        {hasDeviceStateWarning && selectedDevice && (
          <div className="device-warning-banner">
            <span>
              {selectedDevice.state === "locked"
                ? t.iosLockedBanner
                : selectedDevice.state === "unauthorized"
                  ? platformDescriptor.formatUnauthorizedBanner(t)
                  : t.deviceOfflineBanner}
            </span>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              {selectedDevice.state === "unauthorized" && supportsDevicePair && (
                <button
                  type="button"
                  className="ij-btn primary"
                  style={{ height: 22, fontSize: 11 }}
                  disabled={isPairingDevice}
                  onClick={onPairDevice}
                >
                  {isPairingDevice ? t.iosPairingBtn : t.iosPairBtn}
                </button>
              )}
              <button
                type="button"
                className="ij-btn"
                style={{ height: 22, fontSize: 11 }}
                onClick={onRefreshDevices}
              >
                {t.retryBtn}
              </button>
            </div>
          </div>
        )}

        {/* 离线文件超出缓冲上限提示横幅 */}
        {selectedDevice?.isOfflineFile &&
          (selectedDevice.offlineTruncatedCount ?? 0) > 0 &&
          !truncatedDismissed && (
            <div className="device-warning-banner">
              <span>{t.offlineTruncatedBanner(selectedDevice.offlineTruncatedCount!)}</span>
              <button
                type="button"
                className="icon-btn"
                style={{ width: 20, height: 20 }}
                title={t.close}
                aria-label={t.close}
                onClick={() => onDismissTruncated(selectedDevice.serial)}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          )}

        {/* 仅当缓冲区确实仍保留早于软清屏水位线的条目时才显示一键恢复历史提示条 */}
        {minEntryId > 0 && bufferFirstEntryId > 0 && bufferFirstEntryId < minEntryId && (
          <div
            className="device-warning-banner"
            style={{
              background: "var(--bg-surface)",
              color: "var(--text-secondary)",
              borderBottomColor: "var(--border-subtle)",
            }}
          >
            <span>{t.softClearedBanner}</span>
            <button
              type="button"
              className="ij-btn"
              style={{ height: 22, fontSize: 11 }}
              onClick={onRestoreCleared}
            >
              {t.softClearedRestoreBtn}
            </button>
          </div>
        )}

        {/* 日志流断线重连或错误横幅（顶部已有设备状态警告横幅时去重，避免双横幅重叠） */}
        {streamStatus && !hasDeviceStateWarning && (
          <div className="device-warning-banner">
            <span>
              {streamStatus.state === "error"
                ? t.streamErrorBanner(streamStatus.attempt)
                : t.streamReconnectingBanner(streamStatus.attempt)}
              {streamStatus.message ? ` — ${formatBackendError(streamStatus.message, t)}` : ""}
            </span>
            {isLiveDeviceOnline && (
              <button
                type="button"
                className="ij-btn"
                style={{ height: 22, fontSize: 11 }}
                onClick={onRestartStream}
              >
                {t.streamRestartBtn}
              </button>
            )}
          </div>
        )}
      </>
    );
  }
);

LogcatPaneBanners.displayName = "LogcatPaneBanners";
