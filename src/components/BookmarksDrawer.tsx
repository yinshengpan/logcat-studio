/**
 * @file 底部书签抽屉面板组件（BookmarksDrawer）。
 * 展示当前窗格已添加的书签列表、相邻书签间的时间间隔（Δ）、被当前过滤条件隐藏的数量提示，
 * 并支持一键跳转到目标行、上/下一个循环跳转、移除单条与清空全部书签。
 */
import React, { useEffect, useMemo, useState } from "react";
import { BookmarkX, ChevronDown, ChevronUp, LocateFixed, Trash2 } from "lucide-react";
import { getPaneSlice } from "../api/tauri";
import type { I18nMessages } from "../i18n";
import type { LogEntry } from "../types";
import { formatTimestamp } from "../utils/formatters";

interface BookmarksDrawerProps {
  /** 国际化文案字典 */
  t: I18nMessages;
  /** 所属窗格 ID */
  paneId: string;
  /** 当前日志流键 */
  streamKey: string;
  /** 视图缓存失效代次 */
  cacheResetKey: string;
  /** 当前窗格全部书签条目 ID（含被当前过滤隐藏的条目） */
  bookmarkedIds: number[];
  /** 当前过滤结果中可见书签的行下标列表 */
  bookmarkIndices: number[];
  /** 时间戳显示格式 */
  timestampFormat: "datetime" | "time";
  /** 跳转到指定过滤行下标 */
  onJumpToIndex: (filteredIndex: number) => void;
  /** 上/下一个书签循环跳转 */
  onJumpStep: (delta: number) => void;
  /** 移除单条书签 */
  onRemoveBookmark: (entryId: number) => void;
  /** 清空全部书签 */
  onClearBookmarks: () => void;
  /** 是否嵌入 BottomToolWindow 容器 */
  embedded?: boolean;
}

interface ResolvedBookmarkRow {
  filteredIndex: number;
  entry: LogEntry;
}

const MAX_FETCH_BOOKMARKS = 200;
const FETCH_BATCH_SIZE = 16;

function formatDeltaMs(ms: number): string {
  const abs = Math.abs(ms);
  const sign = ms < 0 ? "-" : "+";
  if (abs >= 60_000) return `${sign}${(abs / 1000).toFixed(1)} s`;
  if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(2)} s`;
  return `${sign}${Math.round(abs)} ms`;
}

function entryTimeMs(entry: LogEntry): number {
  return entry.timestampSec * 1000 + entry.timestampNanos / 1_000_000;
}

export const BookmarksDrawer: React.FC<BookmarksDrawerProps> = ({
  t,
  paneId,
  streamKey,
  cacheResetKey,
  bookmarkedIds,
  bookmarkIndices,
  timestampFormat,
  onJumpToIndex,
  onJumpStep,
  onRemoveBookmark,
  onClearBookmarks,
  embedded = false,
}) => {
  const [rows, setRows] = useState<ResolvedBookmarkRow[]>([]);
  const [loading, setLoading] = useState(false);

  const hiddenCount = Math.max(0, bookmarkedIds.length - bookmarkIndices.length);

  // 根据可见下标批量拉取书签对应的完整日志条目（带取消标志避免旧流结果覆盖）
  useEffect(() => {
    if (!streamKey || bookmarkIndices.length === 0) {
      setRows([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const targets = bookmarkIndices.slice(0, MAX_FETCH_BOOKMARKS);
    (async () => {
      const valid: ResolvedBookmarkRow[] = [];
      for (let start = 0; start < targets.length; start += FETCH_BATCH_SIZE) {
        if (cancelled) return;
        const batch = targets.slice(start, start + FETCH_BATCH_SIZE);
        const results = await Promise.all(
          batch.map(async (idx): Promise<ResolvedBookmarkRow | null> => {
            try {
              const slice = await getPaneSlice({
                paneId,
                streamKey,
                offset: idx,
                limit: 1,
              });
              const row = slice[0];
              if (!row?.entry) return null;
              return { filteredIndex: idx, entry: row.entry };
            } catch {
              return null;
            }
          })
        );
        if (cancelled) return;
        for (const r of results) {
          if (r !== null) valid.push(r);
        }
      }
      if (!cancelled) {
        setRows(valid);
      }
    })().finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [paneId, streamKey, cacheResetKey, bookmarkIndices]);

  const rowsWithDelta = useMemo(() => {
    return rows.map((row, i) => {
      const deltaMs = i > 0 ? entryTimeMs(row.entry) - entryTimeMs(rows[i - 1].entry) : null;
      return { ...row, deltaMs };
    });
  }, [rows]);

  return (
    <div className={`crash-drawer ${embedded ? "embedded" : ""}`}>
      <div className="crash-drawer-header">
        <div className="crash-drawer-title-group">
          {!embedded && (
            <span className="crash-drawer-title">
              {t.bookmarksTabTitle} ({bookmarkedIds.length})
            </span>
          )}
          {hiddenCount > 0 && (
            <span
              className="crash-item-meta"
              style={{ color: "var(--marker-warn)", fontWeight: 500 }}
            >
              {t.bookmarksHiddenNotice(hiddenCount, bookmarkedIds.length)}
            </span>
          )}
        </div>

        <div className="crash-drawer-actions">
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={t.prevBookmarkTip}
            aria-label={t.prevBookmarkTip}
            disabled={bookmarkIndices.length === 0}
            onClick={() => onJumpStep(-1)}
          >
            <ChevronUp size={13} strokeWidth={1.6} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={t.nextBookmarkTip}
            aria-label={t.nextBookmarkTip}
            disabled={bookmarkIndices.length === 0}
            onClick={() => onJumpStep(1)}
          >
            <ChevronDown size={13} strokeWidth={1.6} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={t.clearBookmarksTip}
            aria-label={t.clearBookmarksTip}
            disabled={bookmarkedIds.length === 0}
            onClick={onClearBookmarks}
          >
            <BookmarkX size={13} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="crash-drawer-body">
        {bookmarkedIds.length === 0 ? (
          <div className="crash-drawer-empty">{t.bookmarksEmpty}</div>
        ) : bookmarkIndices.length === 0 ? (
          <div className="crash-drawer-empty">
            {t.bookmarksHiddenNotice(hiddenCount, bookmarkedIds.length)}
          </div>
        ) : loading && rowsWithDelta.length === 0 ? (
          <div className="crash-drawer-empty">{t.storageLoading}</div>
        ) : (
          rowsWithDelta.map(({ filteredIndex, entry, deltaMs }) => (
            <div
              key={entry.id}
              role="button"
              tabIndex={0}
              className="crash-item"
              onClick={() => onJumpToIndex(filteredIndex)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onJumpToIndex(filteredIndex);
                }
              }}
            >
              <div className="crash-item-top">
                <span
                  className="crash-item-meta mono"
                  style={{ color: "var(--marker-bookmark)", fontWeight: 600, minWidth: 26 }}
                >
                  {entry.level}
                </span>
                <span className="crash-item-meta mono">
                  {formatTimestamp(entry.timestampSec, entry.timestampNanos, timestampFormat)}
                </span>
                {deltaMs !== null && (
                  <span
                    className="crash-item-meta mono"
                    style={{
                      color: "var(--accent)",
                      padding: "0 5px",
                      borderRadius: 3,
                      background: "var(--accent-soft)",
                    }}
                  >
                    Δ {formatDeltaMs(deltaMs)}
                  </span>
                )}
                {entry.tag && (
                  <span className="crash-item-pkg mono" title={entry.tag}>
                    {entry.tag}
                  </span>
                )}
                <span className="crash-item-summary mono" title={entry.message}>
                  {entry.message.split(/\r?\n/)[0]}
                </span>
                <div className="crash-item-btns">
                  <button
                    type="button"
                    className="icon-btn"
                    title={t.bookmarkJumpTip}
                    aria-label={t.bookmarkJumpTip}
                    onClick={(e) => {
                      e.stopPropagation();
                      onJumpToIndex(filteredIndex);
                    }}
                  >
                    <LocateFixed size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title={t.bookmarkRemoveTip}
                    aria-label={t.bookmarkRemoveTip}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemoveBookmark(entry.id);
                    }}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
