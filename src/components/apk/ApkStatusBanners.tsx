/**
 * @file APK 检查器主区上下文状态横幅集合（ApkStatusBanners）
 * 统一渲染：后台整包反编译工作区状态条、另存 APK 成功条、整包源码导出进度/结果条与异常摘要条。
 */
import React from "react";
import { AlertTriangle, CheckCircle2, Loader2, X, XCircle } from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type { ApkExportProgressEvent, ApkWorkspaceDecompileStatus } from "../../types";

export interface ApkStatusBannersProps {
  sessionId: string | null;
  jadxAvailable: boolean;
  workspaceStatus: ApkWorkspaceDecompileStatus | null;
  workspaceMappingStale: boolean;
  workspaceElapsedSec: number;
  workspaceCancelling: boolean;
  onCancelWorkspace: () => void;
  onRebuildWorkspace: () => void;
  savedApkPath: string | null;
  onDismissSavedApk: () => void;
  exportJob: ApkExportProgressEvent | null;
  exportElapsedSec: number;
  exportCancelling: boolean;
  onCancelExport: () => void;
  onDismissExport: () => void;
  exceptionBanner: string | null;
  onDismissException: () => void;
  onRevealPath: (path: string) => void;
  onCopy: (text: string) => void;
  t: I18nMessages;
}

/** APK 检查器主区顶部上下文状态横幅组。 */
export const ApkStatusBanners: React.FC<ApkStatusBannersProps> = ({
  sessionId,
  jadxAvailable,
  workspaceStatus,
  workspaceMappingStale,
  workspaceElapsedSec,
  workspaceCancelling,
  onCancelWorkspace,
  onRebuildWorkspace,
  savedApkPath,
  onDismissSavedApk,
  exportJob,
  exportElapsedSec,
  exportCancelling,
  onCancelExport,
  onDismissExport,
  exceptionBanner,
  onDismissException,
  onRevealPath,
  onCopy,
  t,
}) => {
  return (
    <>
      {sessionId &&
        jadxAvailable &&
        workspaceStatus &&
        workspaceStatus.sessionId === sessionId && (
          <div
            className={`apk-ws-banner ${
              workspaceStatus.status === "ready" && workspaceMappingStale
                ? "stale"
                : workspaceStatus.status
            }`}
            role="status"
          >
            <div className="apk-export-banner-head">
              <div className="apk-export-banner-title">
                {workspaceStatus.status === "running" && (
                  <Loader2 size={13} className="spin-icon" aria-hidden="true" />
                )}
                {workspaceStatus.status === "ready" && !workspaceMappingStale && (
                  <CheckCircle2 size={13} strokeWidth={1.8} aria-hidden="true" />
                )}
                {((workspaceStatus.status === "ready" && workspaceMappingStale) ||
                  workspaceStatus.status === "cancelled") && (
                  <AlertTriangle size={13} strokeWidth={1.8} aria-hidden="true" />
                )}
                {workspaceStatus.status === "error" && (
                  <XCircle size={13} strokeWidth={1.8} aria-hidden="true" />
                )}
                <span className="apk-export-banner-label">
                  {workspaceStatus.status === "running"
                    ? t.apkWorkspaceRunningTitle
                    : workspaceStatus.status === "ready"
                      ? workspaceMappingStale
                        ? t.apkWorkspaceMappingStale
                        : t.apkWorkspaceReadyBadge
                      : workspaceStatus.status === "cancelled"
                        ? t.apkWorkspaceCancelledTitle
                        : t.apkWorkspaceFailedTitle}
                </span>
                {workspaceStatus.status === "running" && workspaceStatus.percent !== null && (
                  <span className="tw-badge accent mono apk-progress-pct">
                    {workspaceStatus.percent}%
                  </span>
                )}
                {workspaceStatus.status === "running" && (
                  <span className="apk-export-elapsed">
                    {t.apkExportElapsed(workspaceElapsedSec)}
                  </span>
                )}
                {workspaceStatus.status === "ready" &&
                  workspaceStatus.errorCount !== null &&
                  workspaceStatus.errorCount > 0 && (
                    <span className="tw-badge warn">
                      {t.apkExportDoneWithErrors(workspaceStatus.errorCount)}
                    </span>
                  )}
              </div>
              <div className="apk-action-banner-actions">
                {workspaceStatus.status === "running" ? (
                  <button
                    type="button"
                    className="ij-btn"
                    style={{ height: 21, fontSize: 11 }}
                    disabled={workspaceCancelling}
                    onClick={onCancelWorkspace}
                  >
                    {workspaceCancelling ? t.apkExportCancellingBtn : t.apkExportCancelBtn}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ij-btn"
                    style={{ height: 21, fontSize: 11 }}
                    onClick={onRebuildWorkspace}
                  >
                    {workspaceStatus.status === "ready"
                      ? t.apkWorkspaceRebuildBtn
                      : t.apkWorkspaceDecompileBtn}
                  </button>
                )}
              </div>
            </div>
            {workspaceStatus.status === "running" && (
              <div className="apk-export-progress-track" aria-hidden="true">
                <div
                  className={`apk-export-progress-fill ${workspaceStatus.percent === null ? "indeterminate" : ""}`}
                  style={
                    workspaceStatus.percent !== null
                      ? { width: `${workspaceStatus.percent}%` }
                      : undefined
                  }
                />
              </div>
            )}
            {workspaceStatus.status === "running" && (
              <div className="apk-export-banner-meta mono">
                <span
                  className="apk-export-stage"
                  title={workspaceStatus.stage || t.apkExportDefaultStage}
                >
                  {workspaceStatus.stage || t.apkExportDefaultStage}
                </span>
              </div>
            )}
            {workspaceStatus.status === "error" && workspaceStatus.error && (
              <div className="apk-export-banner-meta mono">
                <span className="apk-export-err-text" title={workspaceStatus.error}>
                  {workspaceStatus.error}
                </span>
              </div>
            )}
          </div>
        )}

      {savedApkPath && (
        <div className="apk-action-banner success" role="status">
          <div className="apk-action-banner-main">
            <CheckCircle2 size={14} strokeWidth={1.8} aria-hidden="true" />
            <span className="apk-action-banner-text mono" title={savedApkPath}>
              {t.apkSavedApkBanner(savedApkPath)}
            </span>
          </div>
          <div className="apk-action-banner-actions">
            <button
              type="button"
              className="ij-btn"
              style={{ height: 22, fontSize: 11 }}
              onClick={() => onRevealPath(savedApkPath)}
            >
              {t.apkRevealInFinderBtn}
            </button>
            <button
              type="button"
              className="ij-btn"
              style={{ height: 22, fontSize: 11 }}
              onClick={() => onCopy(savedApkPath)}
            >
              {t.apkCopyPathBtn}
            </button>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 20, height: 20 }}
              onClick={onDismissSavedApk}
              aria-label={t.close}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {exportJob &&
        (!sessionId || exportJob.sessionId === sessionId) &&
        !(exportJob.status === "cancelled" && !sessionId) && (
          <div className={`apk-export-banner ${exportJob.status}`} role="status">
          <div className="apk-export-banner-head">
            <div className="apk-export-banner-title">
              {exportJob.status === "running" && (
                <Loader2 size={14} className="spin-icon" aria-hidden="true" />
              )}
              {exportJob.status === "done" && (
                <CheckCircle2 size={14} strokeWidth={1.8} aria-hidden="true" />
              )}
              {exportJob.status === "cancelled" && (
                <AlertTriangle size={14} strokeWidth={1.8} aria-hidden="true" />
              )}
              {exportJob.status === "error" && (
                <XCircle size={14} strokeWidth={1.8} aria-hidden="true" />
              )}
              <span className="apk-export-banner-label">
                {exportJob.status === "running"
                  ? t.apkExportRunningTitle
                  : exportJob.status === "done"
                    ? t.apkExportDoneTitle(Math.max(0, Math.round(exportJob.elapsedMs / 1000)))
                    : exportJob.status === "cancelled"
                      ? t.apkExportCancelledTitle
                      : t.apkExportFailedTitle}
              </span>
              {exportJob.status === "running" && exportJob.percent !== null && (
                <span className="tw-badge accent mono apk-progress-pct">{exportJob.percent}%</span>
              )}
              {exportJob.status === "running" && (
                <span className="apk-export-elapsed">
                  {t.apkExportElapsed(exportElapsedSec)}
                </span>
              )}
              {exportJob.status === "done" &&
                exportJob.errorCount !== null &&
                exportJob.errorCount > 0 && (
                  <span className="tw-badge warn">
                    {t.apkExportDoneWithErrors(exportJob.errorCount)}
                  </span>
                )}
            </div>

            <div className="apk-action-banner-actions">
              {exportJob.status === "running" ? (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11 }}
                  disabled={exportCancelling}
                  onClick={onCancelExport}
                >
                  {exportCancelling ? t.apkExportCancellingBtn : t.apkExportCancelBtn}
                </button>
              ) : (
                <>
                  {exportJob.status === "done" && (
                    <>
                      <button
                        type="button"
                        className="ij-btn"
                        style={{ height: 22, fontSize: 11 }}
                        onClick={() => onRevealPath(exportJob.outputDir)}
                      >
                        {t.apkRevealInFinderBtn}
                      </button>
                      <button
                        type="button"
                        className="ij-btn"
                        style={{ height: 22, fontSize: 11 }}
                        onClick={() => onCopy(exportJob.outputDir)}
                      >
                        {t.apkCopyPathBtn}
                      </button>
                    </>
                  )}
                  {exportJob.status === "error" && exportJob.error && (
                    <button
                      type="button"
                      className="ij-btn"
                      style={{ height: 22, fontSize: 11 }}
                      onClick={() => onCopy(exportJob.error!)}
                    >
                      {t.apkCopyCodeBtn}
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 20, height: 20 }}
                    onClick={onDismissExport}
                    aria-label={t.close}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </>
              )}
            </div>
          </div>

          {exportJob.status === "running" && (
            <div className="apk-export-progress-track" aria-hidden="true">
              <div
                className={`apk-export-progress-fill ${exportJob.percent === null ? "indeterminate" : ""}`}
                style={
                  exportJob.percent !== null ? { width: `${exportJob.percent}%` } : undefined
                }
              />
            </div>
          )}

          <div className="apk-export-banner-meta mono">
            {exportJob.status === "running" && (
              <span className="apk-export-stage" title={exportJob.stage}>
                {exportJob.stage || t.apkExportDefaultStage}
              </span>
            )}
            {exportJob.status === "error" && exportJob.error && (
              <span className="apk-export-err-text" title={exportJob.error}>
                {exportJob.error}
              </span>
            )}
            {exportJob.note && <span className="apk-export-note">{exportJob.note}</span>}
            <span className="apk-export-path" title={exportJob.outputDir}>
              {exportJob.outputDir}
            </span>
          </div>
        </div>
      )}

      {exceptionBanner && (
        <div className="apk-exception-strip">
          <span className="mono">{exceptionBanner}</span>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 20, height: 20 }}
            onClick={onDismissException}
            aria-label={t.close}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}
    </>
  );
};
