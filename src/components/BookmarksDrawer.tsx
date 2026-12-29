/**
 * @file 底部书签抽屉面板组件（BookmarksDrawer）。
 * 展示当前窗格已添加的书签列表、相邻书签间的时间间隔（Δ）、书签备注编辑、
 * 被当前过滤条件隐藏的数量提示，并支持一键跳转、移除/清空以及导出 Markdown / 纯文本排障时间线。
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { formatBackendError } from "../utils/errorMessages";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  BookmarkX,
  ChevronDown,
  ChevronUp,
  Download,
  LocateFixed,
  Pencil,
  Trash2,
} from "lucide-react";
import { getPaneSlice, writeExportTextFile } from "../api/tauri";
import type { I18nMessages } from "../i18n";
import type { LogEntry } from "../types";
import {
  formatBookmarkTimelineMarkdown,
  formatBookmarkTimelineText,
  type BookmarkTimelineItem,
} from "../utils/bookmarkTimeline";
import { formatDeltaTime, formatTimestamp } from "../utils/formatters";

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
  /** 各书签条目对应的可选备注文本 */
  bookmarkNotes?: Record<number, string>;
  /** 更新单条书签备注回调 */
  onUpdateNote?: (entryId: number, note: string) => void;
  /** 当前窗格设备显示名（导出时间线头信息） */
  deviceLabel?: string;
  /** 当前窗格过滤表达式（导出时间线头信息） */
  query?: string;
  /** 提示反馈回调 */
  onShowToast?: (msg: string) => void;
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
  /** 可选：所有书签均被过滤条件隐藏时点击「清空筛选条件」 */
  onClearFilter?: () => void;
  /** 是否嵌入 BottomToolWindow 容器 */
  embedded?: boolean;
}

interface ResolvedBookmarkRow {
  filteredIndex: number;
  entry: LogEntry;
}

const MAX_FETCH_BOOKMARKS = 200;
const FETCH_BATCH_SIZE = 16;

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
  bookmarkNotes = {},
  onUpdateNote,
  deviceLabel = "",
  query = "",
  onShowToast,
  timestampFormat,
  onJumpToIndex,
  onJumpStep,
  onRemoveBookmark,
  onClearBookmarks,
  onClearFilter,
  embedded = false,
}) => {
  const [rows, setRows] = useState<ResolvedBookmarkRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [editingEntryId, setEditingEntryId] = useState<number | null>(null);
  const [editingDraft, setEditingDraft] = useState("");
  const pickingDialogRef = useRef(false);
  const mountedRef = useRef(true);
  const cancelEditRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hiddenCount = Math.max(0, bookmarkedIds.length - bookmarkIndices.length);
  const truncatedCount = Math.max(0, bookmarkIndices.length - MAX_FETCH_BOOKMARKS);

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
    const bookmarkedIdSet = new Set(bookmarkedIds);
    const seenIds = new Set<number>();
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
              if (!row?.entry || !bookmarkedIdSet.has(row.entry.id)) return null;
              return { filteredIndex: idx, entry: row.entry };
            } catch {
              return null;
            }
          })
        );
        if (cancelled) return;
        for (const r of results) {
          if (r !== null && !seenIds.has(r.entry.id)) {
            seenIds.add(r.entry.id);
            valid.push(r);
          }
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
  }, [paneId, streamKey, cacheResetKey, bookmarkIndices, bookmarkedIds]);

  const rowsWithDelta = useMemo(() => {
    const firstMs = rows.length > 0 ? entryTimeMs(rows[0].entry) : 0;
    return rows.map((row, i) => {
      const curMs = entryTimeMs(row.entry);
      const deltaMs = i > 0 ? curMs - entryTimeMs(rows[i - 1].entry) : null;
      const deltaFromFirstMs = i > 0 ? curMs - firstMs : 0;
      return { ...row, deltaMs, deltaFromFirstMs };
    });
  }, [rows]);

  const commitNoteEdit = (entryId: number) => {
    if (cancelEditRef.current) {
      cancelEditRef.current = false;
      return;
    }
    onUpdateNote?.(entryId, editingDraft.trim());
    setEditingEntryId(null);
    setEditingDraft("");
  };

  const handleExportTimeline = async (format: "md" | "txt") => {
    if (rowsWithDelta.length === 0 || pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      const ext = format === "md" ? "md" : "txt";
      const filePath = await saveDialog({
        defaultPath: `logcat-timeline-${Date.now()}.${ext}`,
        filters: [
          {
            name: format === "md" ? "Markdown" : "Plain Text",
            extensions: [ext],
          },
        ],
      });
      if (!filePath || !mountedRef.current) return;
      const items: BookmarkTimelineItem[] = rowsWithDelta.map((r) => ({
        entry: r.entry,
        note: bookmarkNotes[r.entry.id],
        deltaFromPrevMs: r.deltaMs,
        deltaFromFirstMs: r.deltaFromFirstMs,
      }));
      const meta = {
        deviceLabel,
        query,
        exportedAt: new Date().toLocaleString(),
        totalBookmarks: bookmarkedIds.length,
        hiddenCount,
        truncatedCount,
        timestampFormat,
      };
      const content =
        format === "md"
          ? formatBookmarkTimelineMarkdown(items, meta)
          : formatBookmarkTimelineText(items, meta);
      await writeExportTextFile(filePath, content);
      if (mountedRef.current) {
        onShowToast?.(t.bookmarkTimelineExported(items.length));
      }
    } catch (e) {
      if (mountedRef.current) {
        onShowToast?.(t.toastActionFailed(formatBackendError(e, t)));
      }
    } finally {
      pickingDialogRef.current = false;
    }
  };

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
          {truncatedCount > 0 && (
            <span
              className="crash-item-meta"
              style={{ color: "var(--marker-warn)", fontWeight: 500 }}
            >
              {t.bookmarksTruncatedNotice(MAX_FETCH_BOOKMARKS, bookmarkIndices.length)}
            </span>
          )}
        </div>

        <div className="crash-drawer-actions">
          <button
            type="button"
            className="ij-btn"
            style={{ height: 22, fontSize: 10.5, padding: "0 6px" }}
            title={t.exportTimelineMdTip}
            aria-label={t.exportTimelineMdTip}
            aria-disabled={rowsWithDelta.length === 0}
            onClick={() => {
              if (rowsWithDelta.length === 0) return;
              void handleExportTimeline("md");
            }}
          >
            <Download size={11} strokeWidth={1.6} aria-hidden="true" />
            <span>MD</span>
          </button>
          <button
            type="button"
            className="ij-btn"
            style={{ height: 22, fontSize: 10.5, padding: "0 6px" }}
            title={t.exportTimelineTxtTip}
            aria-label={t.exportTimelineTxtTip}
            aria-disabled={rowsWithDelta.length === 0}
            onClick={() => {
              if (rowsWithDelta.length === 0) return;
              void handleExportTimeline("txt");
            }}
          >
            <Download size={11} strokeWidth={1.6} aria-hidden="true" />
            <span>TXT</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={t.prevBookmarkTip}
            aria-label={t.prevBookmarkTip}
            aria-disabled={bookmarkIndices.length === 0}
            onClick={() => {
              if (bookmarkIndices.length === 0) return;
              onJumpStep(-1);
            }}
          >
            <ChevronUp size={13} strokeWidth={1.6} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={t.nextBookmarkTip}
            aria-label={t.nextBookmarkTip}
            aria-disabled={bookmarkIndices.length === 0}
            onClick={() => {
              if (bookmarkIndices.length === 0) return;
              onJumpStep(1);
            }}
          >
            <ChevronDown size={13} strokeWidth={1.6} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={t.clearBookmarksTip}
            aria-label={t.clearBookmarksTip}
            aria-disabled={bookmarkedIds.length === 0}
            onClick={() => {
              if (bookmarkedIds.length === 0) return;
              onClearBookmarks();
            }}
          >
            <BookmarkX size={13} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="crash-drawer-body">
        {bookmarkedIds.length === 0 ? (
          <div className="crash-drawer-empty">{t.bookmarksEmpty}</div>
        ) : bookmarkIndices.length === 0 ? (
          <div className="crash-drawer-empty" style={{ flexDirection: "column", gap: 8 }}>
            <span>{t.bookmarksHiddenNotice(hiddenCount, bookmarkedIds.length)}</span>
            {onClearFilter && (
              <button type="button" className="ij-btn" onClick={onClearFilter}>
                {t.emptyActionClearFilter}
              </button>
            )}
          </div>
        ) : loading && rowsWithDelta.length === 0 ? (
          <div className="crash-drawer-empty">{t.storageLoading}</div>
        ) : (
          rowsWithDelta.map(({ filteredIndex, entry, deltaMs }) => {
            const noteText = bookmarkNotes[entry.id] ?? "";
            const isEditing = editingEntryId === entry.id;
            return (
              <div key={entry.id} className="crash-item">
                <div className="crash-item-top">
                  <button
                    type="button"
                    className="bookmark-item-main"
                    onClick={() => onJumpToIndex(filteredIndex)}
                  >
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
                        Δ {formatDeltaTime(deltaMs)}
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
                  </button>
                  <div className="crash-item-btns">
                    {onUpdateNote && (
                      <button
                        type="button"
                        className="icon-btn"
                        title={t.bookmarkEditNoteTip}
                        aria-label={t.bookmarkEditNoteTip}
                        onClick={(e) => {
                          e.stopPropagation();
                          cancelEditRef.current = false;
                          setEditingEntryId(entry.id);
                          setEditingDraft(noteText);
                        }}
                      >
                        <Pencil size={12} aria-hidden="true" />
                      </button>
                    )}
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

                {isEditing ? (
                  <div
                    className="bookmark-note-row"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    <input
                      type="text"
                      autoFocus
                      className="ij-input bookmark-note-input"
                      placeholder={t.bookmarkNotePlaceholder}
                      aria-label={t.bookmarkNotePlaceholder}
                      value={editingDraft}
                      onChange={(e) => setEditingDraft(e.target.value)}
                      onBlur={() => commitNoteEdit(entry.id)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitNoteEdit(entry.id);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          cancelEditRef.current = true;
                          setEditingEntryId(null);
                          setEditingDraft("");
                        }
                      }}
                    />
                  </div>
                ) : noteText ? (
                  <div className="bookmark-note-row">
                    <span className="bookmark-note-text">{noteText}</span>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
