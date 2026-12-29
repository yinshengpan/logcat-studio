/**
 * @file 窗格设备录屏生命周期 Hook。
 * 管理 `screenrecord` 启停、设备掉线/切换/卸载自动清理、每秒计时与接近 3 分钟上限提醒。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { finishScreenRecord, startScreenRecord, stopScreenRecord } from "../api/tauri";
import type { I18nMessages } from "../i18n";
import type { AppSettings } from "../types";
import { formatBackendError } from "../utils/errorMessages";
import { getDevicePlatformDescriptor } from "../utils/devicePlatform";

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
  const [isRecording, setIsRecording] = useState(false);
  const [isStartingRecord, setIsStartingRecord] = useState(false);
  const [isStoppingRecord, setIsStoppingRecord] = useState(false);
  const startingRecordRef = useRef(false);
  const stoppingRecordRef = useRef(false);
  const mountedRef = useRef(true);
  const deviceSerialRef = useRef(deviceSerial);
  deviceSerialRef.current = deviceSerial;
  const isLiveOnlineRef = useRef(isLiveDeviceOnline);
  isLiveOnlineRef.current = isLiveDeviceOnline;
  const onRecordingStatusChangeRef = useRef(onRecordingStatusChange);
  onRecordingStatusChangeRef.current = onRecordingStatusChange;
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
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const recSerial = recordingSerialRef.current;
      if (recSerial) {
        recordingSerialRef.current = null;
        stopScreenRecord(recSerial, null).catch(() => {});
        onRecordingStatusChangeRef.current?.(paneId, null);
      }
    };
  }, [paneId]);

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

  // 接近 Android 默认 3 分钟上限（165s）时温和提醒（macOS 原生 iOS 录屏无硬上限）
  useEffect(() => {
    const hasLimit = getDevicePlatformDescriptor(undefined, deviceSerial).hasRecordingTimeLimit;
    if (hasLimit && isRecording && recordElapsedSec >= 165 && !recordLimitWarned) {
      setRecordLimitWarned(true);
      showPaneToastRef.current(t.recordNearLimit);
    }
  }, [deviceSerial, isRecording, recordElapsedSec, recordLimitWarned, t.recordNearLimit]);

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
    if (isStoppingRecord || startingRecordRef.current || stoppingRecordRef.current) return;
    if (!isRecording) {
      if (!isLiveDeviceOnline || !deviceSerial) return;
      const capturedSerial = deviceSerial;
      startingRecordRef.current = true;
      setIsStartingRecord(true);
      try {
        await startScreenRecord({
          serial: capturedSerial,
          size: settings.recordSize?.trim() || null,
          bitRate: settings.recordBitRateMb
            ? Math.round(settings.recordBitRateMb * 1_000_000)
            : null,
          showTouches: Boolean(settings.recordShowTouches),
          recordAudio: Boolean(settings.recordIosAudio),
        });
        if (
          !mountedRef.current ||
          deviceSerialRef.current !== capturedSerial ||
          !isLiveOnlineRef.current
        ) {
          // 启动期间窗格已卸载或设备已切换/离线，立即补停防止残留录屏与 show_touches=1
          stopScreenRecord(capturedSerial, null).catch(() => {});
          return;
        }
        recordingSerialRef.current = capturedSerial;
        setIsRecording(true);
      } catch (e) {
        if (mountedRef.current && deviceSerialRef.current === capturedSerial) {
          showPaneToastRef.current(
            t.toastActionFailed(`${t.errPrefixScreenrecord}: ${formatBackendError(e, t)}`)
          );
        }
      } finally {
        startingRecordRef.current = false;
        if (mountedRef.current) {
          setIsStartingRecord(false);
        }
      }
    } else {
      const serial = recordingSerialRef.current || deviceSerial;
      if (!serial) return;
      stoppingRecordRef.current = true;
      setIsRecording(false);
      setIsStoppingRecord(true);
      let savePath: string | null;
      try {
        await finishScreenRecord(serial);
        // 封尾期间若窗格已卸载，直接静默清理并退出，绝不弹出幽灵保存对话框
        if (!mountedRef.current) {
          recordingSerialRef.current = null;
          await stopScreenRecord(serial, null).catch(() => {});
          return;
        }
        recordingSerialRef.current = null;
        savePath = await saveDialog({
          defaultPath: `recording-${Date.now()}.mp4`,
          filters: [{ name: "MP4 Video", extensions: ["mp4"] }],
        });
        await stopScreenRecord(serial, savePath || null);
        if (savePath && mountedRef.current) {
          showPaneToastRef.current(t.toastRecordingSaved);
        }
      } catch (e) {
        const preserved = String(e).includes("remote file preserved");
        if (preserved) {
          // 后端因 4s 校验超时特意保留了会话与远端 MP4，禁止下发 stopScreenRecord(null) 误删文件
          recordingSerialRef.current = serial;
          if (mountedRef.current) {
            setIsRecording(true);
          }
        } else {
          recordingSerialRef.current = null;
          await stopScreenRecord(serial, null).catch(() => {});
        }
        if (mountedRef.current) {
          showPaneToastRef.current(
            t.toastActionFailed(`${t.errPrefixSaveRecording}: ${formatBackendError(e, t)}`)
          );
        }
      } finally {
        stoppingRecordRef.current = false;
        if (mountedRef.current) {
          setIsStoppingRecord(false);
        }
      }
    }
  };

  return {
    isRecording,
    isStartingRecord,
    isStoppingRecord,
    recordElapsedSec,
    formattedRecordTimer,
    handleToggleRecord,
    abortActiveRecording,
    abortRecordingIfSerialChanges,
  };
}
