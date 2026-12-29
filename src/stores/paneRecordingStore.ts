/**
 * @file 应用级设备录屏外部 Store（按 `paneId` 保活录屏任务与计时器）
 * 切换标签页卸载 `LogcatPane` 时不会中止录屏，让顶部 `TabRecordingDot` 在非活跃标签页上同样实时生效；
 * 仅在窗格/标签页被关闭、切换设备、设备断连或用户主动停录时清理后端录屏会话。
 */
import { useCallback, useSyncExternalStore } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { finishScreenRecord, startScreenRecord, stopScreenRecord } from "../api/tauri";
import type { I18nMessages } from "../i18n";
import type { AppSettings, DeviceInfo } from "../types";
import { getDevicePlatformDescriptor } from "../utils/devicePlatform";
import { formatBackendError } from "../utils/errorMessages";
import { setPaneRuntimeRecording } from "./paneRuntimeStore";

export interface PaneRecordingSnapshot {
  paneId: string;
  serial: string;
  isRecording: boolean;
  isStarting: boolean;
  isStopping: boolean;
  elapsedSec: number;
  limitWarned: boolean;
}

const IDLE_SNAPSHOT: PaneRecordingSnapshot = {
  paneId: "",
  serial: "",
  isRecording: false,
  isStarting: false,
  isStopping: false,
  elapsedSec: 0,
  limitWarned: false,
};

type Listener = () => void;

const entries = new Map<string, PaneRecordingSnapshot>();
const listeners = new Map<string, Set<Listener>>();
const activePaneIds = new Set<string>();
let globalTickTimer: number | null = null;

function notify(paneId: string): void {
  const bucket = listeners.get(paneId);
  if (!bucket) return;
  for (const fn of bucket) fn();
}

function stopTimerIfIdle(): void {
  if (globalTickTimer === null) return;
  for (const snap of entries.values()) {
    if (snap.isRecording) return;
  }
  window.clearInterval(globalTickTimer);
  globalTickTimer = null;
}

function ensureGlobalTimer(): void {
  if (globalTickTimer !== null) return;
  globalTickTimer = window.setInterval(() => {
    let anyRecording = false;
    for (const [paneId, snap] of entries.entries()) {
      if (!snap.isRecording) continue;
      anyRecording = true;
      const next: PaneRecordingSnapshot = { ...snap, elapsedSec: snap.elapsedSec + 1 };
      entries.set(paneId, next);
      setPaneRuntimeRecording(paneId, next.elapsedSec);
      notify(paneId);
    }
    if (!anyRecording) {
      stopTimerIfIdle();
    }
  }, 1000);
}

/** 订阅指定窗格的录屏状态快照。 */
export function usePaneRecordingState(paneId: string): PaneRecordingSnapshot {
  const subscribe = useCallback(
    (listener: Listener) => {
      if (!paneId) return () => {};
      let bucket = listeners.get(paneId);
      if (!bucket) {
        bucket = new Set();
        listeners.set(paneId, bucket);
      }
      bucket.add(listener);
      return () => {
        const cur = listeners.get(paneId);
        if (!cur) return;
        cur.delete(listener);
        if (cur.size === 0) listeners.delete(paneId);
      };
    },
    [paneId]
  );
  const getSnapshot = useCallback(
    () => entries.get(paneId) ?? IDLE_SNAPSHOT,
    [paneId]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 标记指定窗格正在渲染/存活（不因切换标签页而被删除；仅由 `removePane` / `abortRecordingsForPanes` 清除）。 */
export function registerPaneForRecording(paneId: string): void {
  activePaneIds.add(paneId);
}

/** 标记接近 Android 3 分钟上限提醒已触发，避免重挂载重复弹 Toast。 */
export function markRecordingLimitWarned(paneId: string): void {
  const cur = entries.get(paneId);
  if (!cur || cur.limitWarned) return;
  entries.set(paneId, { ...cur, limitWarned: true });
}

/** 主动中止指定窗格的录屏会话并通知后端丢弃临时文件。 */
export function abortRecordingForPane(paneId: string): void {
  const cur = entries.get(paneId);
  if (!cur) return;
  const serial = cur.serial;
  const wasActive = cur.isRecording || cur.isStarting || cur.isStopping;
  entries.delete(paneId);
  setPaneRuntimeRecording(paneId, null);
  notify(paneId);
  stopTimerIfIdle();
  if (wasActive && serial && !cur.isStopping) {
    stopScreenRecord(serial, null).catch(() => {});
  }
}

/** 若窗格切换到不同设备且当前正在录制旧设备，立即中止旧设备录屏。 */
export function abortRecordingIfSerialChangesForPane(paneId: string, nextSerial: string): void {
  const cur = entries.get(paneId);
  if (cur && cur.serial && nextSerial !== cur.serial && (cur.isRecording || cur.isStarting)) {
    abortRecordingForPane(paneId);
  }
}

/** 关闭标签页或分屏时批量中止并移除对应窗格录屏会话。 */
export function abortRecordingsForPanes(paneIds: Iterable<string>): void {
  for (const paneId of paneIds) {
    activePaneIds.delete(paneId);
    abortRecordingForPane(paneId);
  }
}

/** 在全局设备列表刷新时清理已掉线设备的活跃录屏（即使对应窗格位于非活跃标签页）。 */
export function reconcileRecordingsWithDevices(devices: DeviceInfo[]): void {
  if (entries.size === 0) return;
  const onlineSerials = new Set(
    devices
      .filter((d) => !d.isOfflineFile && d.state === "device")
      .map((d) => d.serial)
  );
  for (const [paneId, snap] of Array.from(entries.entries())) {
    if ((snap.isRecording || snap.isStarting) && !onlineSerials.has(snap.serial)) {
      abortRecordingForPane(paneId);
    }
  }
}

/** 启动指定窗格的设备录屏（切 Tab 卸载组件后仍继续保持录制与计时）。 */
export async function startRecordingForPane(params: {
  paneId: string;
  serial: string;
  settings: Pick<
    AppSettings,
    "recordSize" | "recordBitRateMb" | "recordShowTouches" | "recordIosAudio"
  >;
  t: I18nMessages;
  showToast: (msg: string) => void;
}): Promise<void> {
  const { paneId, serial, settings, t, showToast } = params;
  const existing = entries.get(paneId);
  if (existing && (existing.isRecording || existing.isStarting || existing.isStopping)) return;
  if (!serial) return;

  activePaneIds.add(paneId);
  entries.set(paneId, {
    paneId,
    serial,
    isRecording: false,
    isStarting: true,
    isStopping: false,
    elapsedSec: 0,
    limitWarned: false,
  });
  notify(paneId);

  try {
    await startScreenRecord({
      serial,
      size: settings.recordSize?.trim() || null,
      bitRate: settings.recordBitRateMb
        ? Math.round(settings.recordBitRateMb * 1_000_000)
        : null,
      showTouches: Boolean(settings.recordShowTouches),
      recordAudio: Boolean(settings.recordIosAudio),
    });
    const cur = entries.get(paneId);
    if (!cur || !activePaneIds.has(paneId) || cur.serial !== serial) {
      // 启动期间窗格被彻底关闭或设备已切换，立即补停防止泄漏
      stopScreenRecord(serial, null).catch(() => {});
      return;
    }
    entries.set(paneId, {
      ...cur,
      isStarting: false,
      isRecording: true,
      elapsedSec: 0,
      limitWarned: false,
    });
    setPaneRuntimeRecording(paneId, 0);
    ensureGlobalTimer();
    notify(paneId);
  } catch (e) {
    const cur = entries.get(paneId);
    if (cur && cur.serial === serial) {
      entries.delete(paneId);
      setPaneRuntimeRecording(paneId, null);
      notify(paneId);
      showToast(t.toastActionFailed(`${t.errPrefixScreenrecord}: ${formatBackendError(e, t)}`));
    }
  }
}

/** 停止指定窗格的录屏并弹出保存对话框（若封尾期间窗格已被关闭则静默清理临时文件）。 */
export async function stopOrSaveRecordingForPane(params: {
  paneId: string;
  fallbackSerial: string;
  t: I18nMessages;
  showToast: (msg: string) => void;
}): Promise<void> {
  const { paneId, fallbackSerial, t, showToast } = params;
  const cur = entries.get(paneId);
  if (!cur || cur.isStarting || cur.isStopping || !cur.isRecording) return;
  const serial = cur.serial || fallbackSerial;
  if (!serial) return;

  entries.set(paneId, { ...cur, isRecording: false, isStopping: true });
  setPaneRuntimeRecording(paneId, null);
  stopTimerIfIdle();
  notify(paneId);

  try {
    await finishScreenRecord(serial);
    // 封尾期间若窗格已被彻底关闭，静默清理且绝不弹幽灵保存弹窗
    if (!activePaneIds.has(paneId) || !entries.has(paneId)) {
      entries.delete(paneId);
      await stopScreenRecord(serial, null).catch(() => {});
      return;
    }
    const savePath = await saveDialog({
      defaultPath: `recording-${Date.now()}.mp4`,
      filters: [{ name: "MP4 Video", extensions: ["mp4"] }],
    });
    await stopScreenRecord(serial, savePath || null);
    const latestAfterSave = entries.get(paneId);
    // 保存对话框期间若窗格被关闭后又被恢复并重开新录屏，严禁误删新会话条目
    if (latestAfterSave && latestAfterSave.isStopping && latestAfterSave.serial === serial) {
      entries.delete(paneId);
      notify(paneId);
    }
    if (savePath && activePaneIds.has(paneId)) {
      showToast(t.toastRecordingSaved);
    }
  } catch (e) {
    const preserved = String(e).includes("remote file preserved");
    if (preserved && activePaneIds.has(paneId) && entries.has(paneId)) {
      // 后端校验超时特意保留了会话与远端 MP4，禁止误删
      const latest = entries.get(paneId)!;
      entries.set(paneId, { ...latest, isRecording: true, isStopping: false });
      setPaneRuntimeRecording(paneId, latest.elapsedSec);
      ensureGlobalTimer();
      notify(paneId);
    } else {
      entries.delete(paneId);
      setPaneRuntimeRecording(paneId, null);
      notify(paneId);
      await stopScreenRecord(serial, null).catch(() => {});
    }
    if (activePaneIds.has(paneId)) {
      showToast(t.toastActionFailed(`${t.errPrefixSaveRecording}: ${formatBackendError(e, t)}`));
    }
  }
}

/** 判定当前活跃录屏设备是否接近 Android 3 分钟默认上限（165s）。 */
export function shouldWarnRecordingNearLimit(snap: PaneRecordingSnapshot): boolean {
  if (!snap.isRecording || snap.limitWarned || !snap.serial) return false;
  const hasLimit = getDevicePlatformDescriptor(undefined, snap.serial).hasRecordingTimeLimit;
  return hasLimit && snap.elapsedSec >= 165;
}
