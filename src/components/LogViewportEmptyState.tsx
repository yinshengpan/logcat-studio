/**
 * @file 日志视口空状态引导组件（LogViewportEmptyState）
 * 根据 ADB 就绪态、设备连接态、平台开关与过滤条件展示对应的空状态提示及快捷操作按钮。
 */
import React from "react";
import { Loader2 } from "lucide-react";
import type { I18nMessages } from "../i18n";

/** LogViewportEmptyState 组件属性 */
export interface LogViewportEmptyStateProps {
  /** 当前语言的国际化文案表 */
  t: I18nMessages;
  /** 当前 ADB 是否就绪 */
  adbReady?: boolean;
  /** 当前是否存在可用设备 */
  hasDevices?: boolean;
  /** 当前是否启用且支持 iOS 设备发现 */
  iosActive?: boolean;
  /** 空列表原因（流启动中、设备未就绪或离线文件为空） */
  emptyKind?: "connecting" | "deviceNotReady" | "offlineEmpty";
  /** 当前是否处于暂停接收状态 */
  isPaused?: boolean;
  /** 恢复接收回调 */
  onResume?: () => void;
  /** 当前是否因软清屏隐藏了缓冲区内仍保留的历史日志 */
  canRestoreCleared?: boolean;
  /** 恢复被软清屏隐藏的日志回调 */
  onRestoreCleared?: () => void;
  /** 当前是否激活了过滤查询 */
  hasQuery?: boolean;
  /** 打开设置弹窗回调 */
  onOpenSettings?: () => void;
  /** 打开 Wi-Fi ADB 弹窗回调 */
  onOpenWifi?: () => void;
  /** 导入离线日志回调 */
  onImportFile?: () => void;
  /** 更新过滤查询回调（用于清空筛选条件） */
  onUpdateQuery: (fn: (prev: string) => string) => void;
}

/** 渲染日志视口无数据时的引导提示与快捷入口。 */
export const LogViewportEmptyState: React.FC<LogViewportEmptyStateProps> = ({
  t,
  adbReady,
  hasDevices,
  iosActive,
  emptyKind,
  isPaused = false,
  onResume,
  canRestoreCleared = false,
  onRestoreCleared,
  hasQuery,
  onOpenSettings,
  onOpenWifi,
  onImportFile,
  onUpdateQuery,
}) => (
  <div className="empty-state-box">
    {!adbReady && !hasDevices ? (
      <>
        <div>{t.emptyNoAdb}</div>
        {onOpenSettings && (
          <div className="empty-state-actions">
            <button type="button" className="ij-btn primary" onClick={onOpenSettings}>
              {t.emptyActionSettings}
            </button>
            {onImportFile && (
              <button type="button" className="ij-btn" onClick={onImportFile}>
                {t.emptyActionImport}
              </button>
            )}
          </div>
        )}
      </>
    ) : !hasDevices ? (
      <>
        <div>{iosActive ? t.emptyNoDevicesAny : t.emptyNoDevices}</div>
        <div className="empty-state-actions">
          {onOpenWifi && (
            <button type="button" className="ij-btn primary" onClick={onOpenWifi}>
              {t.emptyActionWifi}
            </button>
          )}
          {onImportFile && (
            <button type="button" className="ij-btn" onClick={onImportFile}>
              {t.emptyActionImport}
            </button>
          )}
        </div>
      </>
    ) : emptyKind ? (
      emptyKind === "connecting" ? (
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <Loader2 size={14} className="spin-icon" aria-hidden="true" />
          <span>{t.emptyConnecting}</span>
        </div>
      ) : (
        <div>
          {emptyKind === "offlineEmpty"
            ? t.emptyOfflineNoLogs
            : t.emptyDeviceNotReady}
        </div>
      )
    ) : isPaused ? (
      <>
        <div>{t.emptyPausedTitle}</div>
        <div className="empty-state-actions">
          {onResume && (
            <button type="button" className="ij-btn primary" onClick={onResume}>
              {t.emptyActionResume}
            </button>
          )}
          {hasQuery && (
            <button type="button" className="ij-btn" onClick={() => onUpdateQuery(() => "")}>
              {t.emptyActionClearFilter}
            </button>
          )}
        </div>
      </>
    ) : canRestoreCleared && onRestoreCleared ? (
      <>
        <div>{t.emptySoftCleared}</div>
        <div className="empty-state-actions">
          <button type="button" className="ij-btn primary" onClick={onRestoreCleared}>
            {t.softClearedRestoreBtn}
          </button>
          {hasQuery && (
            <button type="button" className="ij-btn" onClick={() => onUpdateQuery(() => "")}>
              {t.emptyActionClearFilter}
            </button>
          )}
        </div>
      </>
    ) : !hasQuery ? (
      <div>{t.emptyWaitingLogs}</div>
    ) : (
      <>
        <div>{t.noMatchingLogs}</div>
        {hasQuery && (
          <div className="empty-state-actions">
            <button type="button" className="ij-btn" onClick={() => onUpdateQuery(() => "")}>
              {t.emptyActionClearFilter}
            </button>
          </div>
        )}
      </>
    )}
  </div>
);
