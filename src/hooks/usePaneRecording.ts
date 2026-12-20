/**
 * @file 窗格设备录屏生命周期 Hook。
 * 管理 `screenrecord` 启停、设备掉线/切换/卸载自动清理、每秒计时与接近 3 分钟上限提醒。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { finishScreenRecord, startScreenRecord, stopScreenRecord } from "../api/tauri";
import type { I18nMessages } from "../i18n";
import type { AppSettings } from "../types";

export interface UsePaneRecordingParams {
  paneId: string;
  deviceSerial: string;
  isLiveDeviceOnline: boolean;
  settings: Pick<AppSettings, "recordSize" | "recordBitRateMb" | "recordShowTouches">;
  t: I18nMessages;
  showPaneToast: (msg: string) => void;
  onRecordingStatusChange?: (paneId: string, elapsedSec: number | null) => void;
}

export interface UsePaneRecordingResult {
  isRecording: boolean;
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
  const [isRecording, setIsRecording] = useState(false);
  const [isStoppingRecord, setIsStoppingRecord] = useState(false);
  const recordingSerialRef = useRef<string | null>(null);
  const [recordElapsedSec, setRecordElapsedSec] = useState(0);
  const [recordLimitWarned, setRecordLimitWarned] = useState(false);

  const showPaneToastRef = useRef(showPaneToast);
  showPaneToastRef.current = showPaneToast;

  // 主动中止当前录屏会话并清理设备端临时 MP4 与 show_touches 开关
  const abortActiveRecording = useCallback(() => {
    const recSerial = recordingSerialRef.current;
    if (!recSerial) return;
    recordingSerialRef.current = null;
    setIsRecording(false);
    stopScreenRecord(recSerial, null).catch(() => {});
  }, []);

  const abortRecordingIfSerialChanges = useCallback(
    (nextSerial: string) => {
      if (recordingSerialRef.current && nextSerial !== recordingSerialRef.current) {
        abortActiveRecording();
      }
    },
    [abortActiveRecording]
  );

  // 录屏设备掉线或切换时自动停录清理，防止泄漏
  useEffect(() => {
    if (
      recordingSerialRef.current &&
      (!isLiveDeviceOnline || deviceSerial !== recordingSerialRef.current)
    ) {
      abortActiveRecording();
    }
  }, [isLiveDeviceOnline, deviceSerial, abortActiveRecording]);

  // 窗格卸载时兜底清理
  useEffect(() => {
    return () => {
      const recSerial = recordingSerialRef.current;
      if (recSerial) {
        recordingSerialRef.current = null;
        stopScreenRecord(recSerial, null).catch(() => {});
      }
    };
  }, []);

  // 录屏期间每秒更新计时器
  useEffect(() => {
    if (!isRecording) {
      setRecordElapsedSec(0);
      setRecordLimitWarned(false);
      return;
    }
    const timer = window.setInterval(() => {
      setRecordElapsedSec((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isRecording]);

  // 接近 Android 默认 3 分钟上限（165s）时温和提醒
  useEffect(() => {
    if (isRecording && recordElapsedSec >= 165 && !recordLimitWarned) {
      setRecordLimitWarned(true);
      showPaneToastRef.current(t.recordNearLimit);
    }
  }, [isRecording, recordElapsedSec, recordLimitWarned, t.recordNearLimit]);

  useEffect(() => {
    if (onRecordingStatusChange) {
      onRecordingStatusChange(paneId, isRecording ? recordElapsedSec : null);
    }
  }, [isRecording, recordElapsedSec, paneId, onRecordingStatusChange]);

  const formattedRecordTimer = `${String(Math.floor(recordElapsedSec / 60)).padStart(2, "0")}:${String(
    recordElapsedSec % 60
  ).padStart(2, "0")}`;

  /** 开始或停止设备屏幕录制：停止时先终止设备端 screenrecord 并还原触摸点，再弹保存对话框 */
  const handleToggleRecord = async () => {
    if (isStoppingRecord) return;
    if (!isRecording) {
      if (!isLiveDeviceOnline || !deviceSerial) return;
      try {
        await startScreenRecord({
          serial: deviceSerial,
          size: settings.recordSize?.trim() || null,
          bitRate: settings.recordBitRateMb ? settings.recordBitRateMb * 1_000_000 : null,
          showTouches: Boolean(settings.recordShowTouches),
        });
        recordingSerialRef.current = deviceSerial;
        setIsRecording(true);
      } catch (e) {
        showPaneToastRef.current(t.toastActionFailed(`${t.errPrefixScreenrecord}: ${e}`));
      }
    } else {
      const serial = recordingSerialRef.current || deviceSerial;
      recordingSerialRef.current = null;
      setIsRecording(false);
      setIsStoppingRecord(true);
      let savePath: string | null = null;
      try {
        await finishScreenRecord(serial);
        savePath = await saveDialog({
          defaultPath: `recording-${Date.now()}.mp4`,
          filters: [{ name: "MP4 Video", extensions: ["mp4"] }],
        });
        await stopScreenRecord(serial, savePath || null);
        if (savePath) {
          showPaneToastRef.current(t.toastRecordingSaved);
        }
      } catch (e) {
        await stopScreenRecord(serial, null).catch(() => {});
        showPaneToastRef.current(t.toastActionFailed(`${t.errPrefixSaveRecording}: ${e}`));
      } finally {
        setIsStoppingRecord(false);
      }
    }
  };

  return {
    isRecording,
    isStoppingRecord,
    recordElapsedSec,
    formattedRecordTimer,
    handleToggleRecord,
    abortActiveRecording,
    abortRecordingIfSerialChanges,
  };
}
