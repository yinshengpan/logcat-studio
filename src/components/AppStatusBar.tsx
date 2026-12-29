/**
 * @file 主窗口细粒度运行态订阅组件（标签页标题、窗格缓冲水位线 & 底部状态栏运行态区段）
 * 通过 `paneRuntimeStore` 的 `useSyncExternalStore` 独立订阅当前聚焦窗格的高频统计、选区、录屏与流异常状态，
 * 使实时日志流每 ~110ms 的刷新仅重渲染对应局部节点，彻底消除 `App.tsx` / `LogcatPane.tsx` 整树重渲染。
 */
import React from "react";
import type { I18nMessages } from "../i18n";
import {
  useAnyPaneRecording,
  usePaneQueryName,
  usePaneRuntimeRecording,
  usePaneRuntimeSelection,
  usePaneRuntimeStats,
  usePaneRuntimeStreamIssue,
} from "../stores/paneRuntimeStore";
import { formatBytes } from "../utils/formatters";

function formatDeltaTime(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

/** 标签页录屏呼吸红点：仅订阅所属窗格集合是否正在录屏（布尔值，不随秒数跳动重渲染） */
export const TabRecordingDot: React.FC<{
  paneIds: readonly string[];
  title: string;
}> = React.memo(({ paneIds, title }) => {
  const isRecording = useAnyPaneRecording(paneIds);
  if (!isRecording) return null;
  return <span className="tab-recording-dot" title={title} aria-label={title} />;
});

/** 标签页标题节点：仅订阅首窗格的 `queryName`，不受统计计数高频变化影响 */
export const TabTitleLabel: React.FC<{
  paneId: string | undefined;
  customTitle?: boolean;
  fallbackTitle: string;
}> = React.memo(({ paneId, customTitle, fallbackTitle }) => {
  const queryName = usePaneQueryName(customTitle ? undefined : paneId);
  return <span className="tab-title">{customTitle ? fallbackTitle : queryName || fallbackTitle}</span>;
});

/** 状态栏左侧：当前聚焦窗格的流重连/异常徽章与录屏计时器 */
export const StatusBarStreamBadges: React.FC<{
  paneId: string | undefined;
  t: I18nMessages;
}> = React.memo(({ paneId, t }) => {
  const issue = usePaneRuntimeStreamIssue(paneId);
  const recSec = usePaneRuntimeRecording(paneId);
  return (
    <>
      {issue && (
        <span
          style={{
            color: issue.state === "error" ? "var(--marker-error)" : "var(--marker-warn)",
            fontWeight: 600,
          }}
        >
          {issue.state === "error"
            ? t.streamErrorBadge(issue.attempt)
            : t.streamReconnectingBadge(issue.attempt)}
        </span>
      )}
      {recSec !== null && (
        <span style={{ color: "var(--marker-error)", fontWeight: 600 }} className="mono">
          ●{" "}
          {t.recordingBadge(
            `${String(Math.floor(recSec / 60)).padStart(2, "0")}:${String(recSec % 60).padStart(2, "0")}`
          )}
        </span>
      )}
    </>
  );
});

/** 状态栏右侧：当前聚焦窗格的多选时间差、过滤条数、E/W 快捷筛选按钮与缓冲占用 */
export const StatusBarStatsGroup: React.FC<{
  paneId: string | undefined;
  maxBufferMb: number;
  t: I18nMessages;
  onQuickLevelFilter: (level: "error" | "warn") => void;
}> = React.memo(({ paneId, maxBufferMb, t, onQuickLevelFilter }) => {
  const activeSelInfo = usePaneRuntimeSelection(paneId);
  const activeStats = usePaneRuntimeStats(paneId);
  return (
    <>
      {activeSelInfo && activeSelInfo.count >= 2 && (
        <span style={{ color: "var(--accent)", fontWeight: 600 }}>
          {activeSelInfo.deltaMs !== null
            ? t.selectionDeltaStats(activeSelInfo.count, formatDeltaTime(activeSelInfo.deltaMs))
            : t.selectionCountOnly(activeSelInfo.count)}
        </span>
      )}
      {activeStats && (
        <>
          <span>
            {t.filteredStats(
              activeStats.filteredCount.toLocaleString(),
              activeStats.totalBuffered.toLocaleString()
            )}
          </span>
          <button
            type="button"
            className="status-action"
            style={{ color: "var(--marker-error)" }}
            title={t.statusClickFilterTip("E+")}
            aria-label={t.statusClickFilterTip("E+")}
            onClick={() => onQuickLevelFilter("error")}
          >
            E: {activeStats.errorCount}
          </button>
          <button
            type="button"
            className="status-action"
            style={{ color: "var(--marker-warn)" }}
            title={t.statusClickFilterTip("W+")}
            aria-label={t.statusClickFilterTip("W+")}
            onClick={() => onQuickLevelFilter("warn")}
          >
            W: {activeStats.warnCount}
          </button>
          <span>{t.bufferStats(formatBytes(activeStats.bufferBytes), maxBufferMb)}</span>
        </>
      )}
    </>
  );
});

/**
 * 窗格顶部栏底边的 1px 细水平缓冲水位线：
 * 仅订阅本窗格的 `bufferBytes` 避免高频刷新拖慢 `LogcatPane`；
 * 离线文件由后端按体积动态扩容（64–512 MB），跳过与全局 `maxBufferMb` 的百分比比较以免失真。
 */
export const PaneBufferBar: React.FC<{
  paneId: string;
  maxBufferMb: number;
  isOfflineFile: boolean;
  t: I18nMessages;
}> = React.memo(({ paneId, maxBufferMb, isOfflineFile, t }) => {
  const stats = usePaneRuntimeStats(paneId);
  if (isOfflineFile || !stats || stats.bufferBytes <= 0) return null;

  const maxBytes = Math.max(1, maxBufferMb) * 1024 * 1024;
  const rawRatio = stats.bufferBytes / maxBytes;
  const ratio = Math.max(0, Math.min(1, rawRatio));
  const percent = Math.min(100, Math.round(rawRatio * 100));
  const levelClass = rawRatio >= 0.95 ? "is-danger" : rawRatio >= 0.8 ? "is-warn" : "";
  const tip = `${t.bufferStats(formatBytes(stats.bufferBytes), maxBufferMb)} · ${percent}%`;

  return (
    <div
      className={`pane-buffer-bar ${levelClass}`}
      role="progressbar"
      aria-label={tip}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      title={tip}
    >
      <div
        className="pane-buffer-bar-fill"
        style={{ transform: `scaleX(${ratio})` }}
      />
    </div>
  );
});
