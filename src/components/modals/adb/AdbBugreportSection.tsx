/**
 * @file ADB 工具箱 - 诊断与 Bugreport 采集分区组件
 * 提供 `.zip` 保存位置选择、实时进度条与耗时展示、取消抓取，以及完成后的「打开所在目录 / 复制路径」快捷操作；
 * 采集任务由后端 `AppState` 托管并跨主窗口与独立 ADB 工具箱同步，切 Tab 或关闭窗口均不会中断后台抓取。
 */
import React, { useEffect, useRef, useState } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Copy, FileArchive, FolderOpen, Square } from "lucide-react";
import {
  adbCancelBugreport,
  adbStartBugreport,
  revealInFileManager,
} from "../../../api/tauri";
import type { BugreportProgressEvent } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import { copyText } from "../../../utils/clipboard";
import { formatBytes } from "../../../utils/formatters";

export interface AdbBugreportSectionProps {
  t: I18nMessages;
  serial: string;
  deviceModel: string;
  job: BugreportProgressEvent | null;
  startedAt: number | null;
  onFeedback: (msg: string, isError?: boolean) => void;
}

/** 生成默认的 Bugreport 文件名：`bugreport-<model>-<YYYYMMDD-HHmmss>.zip` */
function formatDefaultBugreportName(model: string): string {
  const safeModel =
    model
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "device";
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `bugreport-${safeModel}-${stamp}.zip`;
}

export const AdbBugreportSection: React.FC<AdbBugreportSectionProps> = ({
  t,
  serial,
  deviceModel,
  job,
  startedAt,
  onFeedback,
}) => {
  const [isStarting, setIsStarting] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const mountedRef = useRef(true);
  const pickingDialogRef = useRef(false);
  const serialRef = useRef(serial);
  serialRef.current = serial;
  const serialEpochRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    serialEpochRef.current += 1;
    setIsCancelling(false);
    setIsStarting(false);
  }, [serial]);

  const isRunning = job?.status === "running";

  useEffect(() => {
    if (!isRunning || !startedAt) {
      setElapsedSec(0);
      return;
    }
    const update = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [isRunning, startedAt]);

  useEffect(() => {
    if (!isRunning) {
      setIsCancelling(false);
    }
  }, [isRunning]);

  const handleStart = async () => {
    if (!serial || isRunning || isStarting || pickingDialogRef.current) return;
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    pickingDialogRef.current = true;
    let dst: string | null = null;
    try {
      dst = await saveDialog({
        title: t.adbToolsBugreportSaveTitle,
        defaultPath: formatDefaultBugreportName(deviceModel || activeSerial),
        filters: [{ name: "Bugreport Archive", extensions: ["zip"] }],
      });
    } catch (e) {
      if (mountedRef.current && serialEpochRef.current === epoch) onFeedback(String(e), true);
      return;
    } finally {
      pickingDialogRef.current = false;
    }
    if (!dst || !mountedRef.current || serialEpochRef.current !== epoch || serialRef.current !== activeSerial) {
      return;
    }

    setIsStarting(true);
    try {
      await adbStartBugreport(activeSerial, dst);
    } catch (e) {
      if (mountedRef.current && serialEpochRef.current === epoch) onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialEpochRef.current === epoch) setIsStarting(false);
    }
  };

  const handleCancel = async () => {
    if (!serial || !isRunning || isCancelling) return;
    setIsCancelling(true);
    try {
      await adbCancelBugreport(serial);
    } catch (e) {
      if (mountedRef.current) {
        setIsCancelling(false);
        onFeedback(String(e), true);
      }
    }
  };

  const handleReveal = async (targetPath: string) => {
    try {
      await revealInFileManager(targetPath);
    } catch (e) {
      if (mountedRef.current) onFeedback(String(e), true);
    }
  };

  const handleCopyPath = async (targetPath: string) => {
    try {
      await copyText(targetPath);
      if (mountedRef.current) onFeedback(t.copiedBtn, false);
    } catch (e) {
      if (mountedRef.current) onFeedback(String(e), true);
    }
  };

  return (
    <>
      <div className="settings-page-title">{t.adbToolsNavBugreport}</div>

      <div className="adb-tools-card">
        <div className="adb-tools-card-header">
          <span className="adb-tools-card-title">{t.adbToolsBugreportTitle}</span>
          {isRunning && (
            <span className="adb-tools-status-pill active">
              {t.adbToolsBugreportRunningBadge}
            </span>
          )}
        </div>
        <div className="settings-field-hint" style={{ fontSize: 12, lineHeight: 1.5 }}>
          {t.adbToolsBugreportDesc}
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className="ij-btn primary"
            disabled={isRunning || isStarting}
            onClick={() => void handleStart()}
          >
            <FileArchive size={13} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.adbToolsBugreportCaptureBtn}</span>
          </button>
          {isRunning && (
            <button
              type="button"
              className="ij-btn danger"
              disabled={isCancelling}
              onClick={() => void handleCancel()}
            >
              <Square size={11} strokeWidth={1.6} aria-hidden="true" />
              <span>{t.adbToolsBugreportCancelBtn}</span>
            </button>
          )}
        </div>
      </div>

      {job && (
        <div className="adb-tools-card">
          {job.status === "running" && (
            <>
              <div className="adb-tools-bugreport-meta">
                <span className="mono">
                  {job.percent !== null ? `${job.percent}%` : "..."}
                </span>
                <span>{t.adbToolsBugreportElapsed(elapsedSec)}</span>
              </div>
              <div className="adb-tools-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={job.percent ?? undefined}>
                <div
                  className={`adb-tools-progress-bar ${job.percent === null ? "indeterminate" : ""}`}
                  style={job.percent !== null ? { width: `${job.percent}%` } : undefined}
                />
              </div>
              <div
                className="adb-tools-bugreport-stage mono"
                title={job.stage || t.adbToolsBugreportStageDefault}
              >
                {job.stage || t.adbToolsBugreportStageDefault}
              </div>
              <div className="adb-tools-kv-grid">
                <span className="adb-tools-kv-label">{t.adbToolsBugreportOutputPath}</span>
                <span className="mono adb-tools-kv-val" title={job.outputPath}>
                  {job.outputPath}
                </span>
              </div>
            </>
          )}

          {job.status === "done" && (
            <>
              <div className="adb-tools-card-title" style={{ color: "var(--status-ok)" }}>
                {t.adbToolsBugreportDone}
              </div>
              <div className="adb-tools-kv-grid">
                <span className="adb-tools-kv-label">{t.adbToolsBugreportOutputPath}</span>
                <button
                  type="button"
                  className="mono adb-tools-kv-copy"
                  title={job.outputPath}
                  onClick={() => void handleCopyPath(job.outputPath)}
                >
                  {job.outputPath}
                </button>
                <span className="adb-tools-kv-label">{t.adbToolsBugreportFileSize}</span>
                <span className="mono adb-tools-kv-val">
                  {job.fileSizeBytes !== null ? formatBytes(job.fileSizeBytes) : "-"}
                </span>
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="ij-btn primary"
                  onClick={() => void handleReveal(job.outputPath)}
                >
                  <FolderOpen size={13} strokeWidth={1.5} aria-hidden="true" />
                  <span>{t.adbToolsBugreportRevealBtn}</span>
                </button>
                <button
                  type="button"
                  className="ij-btn"
                  onClick={() => void handleCopyPath(job.outputPath)}
                >
                  <Copy size={12} strokeWidth={1.5} aria-hidden="true" />
                  <span>{t.adbToolsBugreportCopyPathBtn}</span>
                </button>
              </div>
            </>
          )}

          {job.status === "cancelled" && (
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              {t.adbToolsBugreportCancelled}
            </div>
          )}

          {job.status === "error" && (
            <div className="adb-tools-bugreport-error" role="alert">
              {job.error || "Unknown error"}
            </div>
          )}
        </div>
      )}
    </>
  );
};
