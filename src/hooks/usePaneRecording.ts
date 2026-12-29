/**
 * @file 窗格设备录屏生命周期 Hook（代理至应用级 `paneRecordingStore`）
 * 切换标签页卸载 `LogcatPane` 时不会中止录屏；仅在关闭窗格/标签页、切换设备或设备掉线时清理。
 */
import { useCallback, useEffect, useRef } from "react";
import type { I18nMessages } from "../i18n";
import {
  abortRecordingForPane,
  abortRecordingIfSerialChangesForPane,
  markRecordingLimitWarned,
  registerPaneForRecording,
  shouldWarnRecordingNearLimit,
  startRecordingForPane,
  stopOrSaveRecordingForPane,
  usePaneRecordingState,
} from "../stores/paneRecordingStore";
import type { AppSettings } from "../types";

export interface UsePaneRecordingParams {
  paneId: string;
  deviceSerial: string;
  isLiveDeviceOnline: boolean;
  settings: Pick<
    AppSettings,
    "recordSize" | "recordBitRateMb" | "recordShowTouches" | "recordIosAudio"
  >;
  t: I18nMessages;
  showPaneToast: (msg: string) => void;
  onRecordingStatusChange?: (paneId: string, elapsedSec: number | null) => void;
}

export interface UsePaneRecordingResult {
  isRecording: boolean;
  isStartingRecord: boolean;
  isStoppingRecord: boolean;
  recordElapsedSec: number;
  formattedRecordTimer: string;
  handleToggleRecord: () => Promise<void>;
  abortActiveRecording: () => void;
  abortRecordingIfSerialChanges: (nextSerial: string) => void;
}

export function usePaneRecording({
  paneId,
  deviceSerial,
  isLiveDeviceOnline,
  settings,
  t,
  showPaneToast,
  onRecordingStatusChange,
}: UsePaneRecordingParams): UsePaneRecordingResult {
  const snap = usePaneRecordingState(paneId);
  const showPaneToastRef = useRef(showPaneToast);
  showPaneToastRef.current = showPaneToast;

  useEffect(() => {
    registerPaneForRecording(paneId);
  }, [paneId]);

  // 录屏设备掉线或切换时自动停录清理，防止泄漏（切 Tab 卸载组件不触发此逻辑）
  useEffect(() => {
    if (
      (snap.isRecording || snap.isStarting) &&
      (!isLiveDeviceOnline || deviceSerial !== snap.serial)
    ) {
      abortRecordingForPane(paneId);
    }
  }, [isLiveDeviceOnline, deviceSerial, paneId, snap.isRecording, snap.isStarting, snap.serial]);

  // 接近 Android 默认 3 分钟上限（165s）时温和提醒
  useEffect(() => {
    if (shouldWarnRecordingNearLimit(snap)) {
      markRecordingLimitWarned(paneId);
      showPaneToastRef.current(t.recordNearLimit);
    }
  }, [paneId, snap, t.recordNearLimit]);

  useEffect(() => {
    if (onRecordingStatusChange) {
      onRecordingStatusChange(paneId, snap.isRecording ? snap.elapsedSec : null);
    }
  }, [snap.isRecording, snap.elapsedSec, paneId, onRecordingStatusChange]);

  const abortActiveRecording = useCallback(() => {
    abortRecordingForPane(paneId);
  }, [paneId]);

  const abortRecordingIfSerialChanges = useCallback(
    (nextSerial: string) => {
      abortRecordingIfSerialChangesForPane(paneId, nextSerial);
    },
    [paneId]
  );

  const formattedRecordTimer = `${String(Math.floor(snap.elapsedSec / 60)).padStart(2, "0")}:${String(
    snap.elapsedSec % 60
  ).padStart(2, "0")}`;

  const handleToggleRecord = useCallback(async () => {
    if (!snap.isRecording) {
      if (!isLiveDeviceOnline || !deviceSerial) return;
      await startRecordingForPane({
        paneId,
        serial: deviceSerial,
        settings,
        t,
        showToast: (msg) => showPaneToastRef.current(msg),
      });
    } else {
      await stopOrSaveRecordingForPane({
        paneId,
        fallbackSerial: deviceSerial,
        t,
        showToast: (msg) => showPaneToastRef.current(msg),
      });
    }
  }, [paneId, deviceSerial, isLiveDeviceOnline, settings, t, snap.isRecording]);

  return {
    isRecording: snap.isRecording,
    isStartingRecord: snap.isStarting,
    isStoppingRecord: snap.isStopping,
    recordElapsedSec: snap.elapsedSec,
    formattedRecordTimer,
    handleToggleRecord,
    abortActiveRecording,
    abortRecordingIfSerialChanges,
  };
}
