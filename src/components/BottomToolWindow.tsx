/**
 * @file 底部统一 Tool Window 容器组件（BottomToolWindow）
 * 对标 IntelliJ / Android Studio 底部面板设计：
 * - 单一容器内通过 Tab 切换 `Crash / ANR`、`Log Detail` 与 `Bookmarks`，避免多抽屉叠加挤压日志区；
 * - 顶部提供 4px 可拖拽调高分隔把手（130px ~ 520px）。
 */
import React, { useEffect, useRef } from "react";
import { Bookmark, FileText, X } from "lucide-react";
import { CrashSummaryIcon } from "./Icons";
import { I18nMessages } from "../i18n";

export type BottomToolTab = "crash" | "detail" | "bookmarks";

interface BottomToolWindowProps {
  /** 国际化文案 */
  t: I18nMessages;
  /** 当前激活的 Tab */
  activeTab: BottomToolTab;
  /** 当前高度（px） */
  height: number;
  /** 崩溃/ANR 数量（用于 Tab 角标） */
  crashCount: number;
  /** 书签数量（用于 Tab 角标） */
  bookmarkCount: number;
  /** 切换 Tab 回调 */
  onChangeTab: (tab: BottomToolTab) => void;
  /** 拖拽调整高度回调 */
  onChangeHeight: (height: number) => void;
  /** 关闭底部面板回调 */
  onClose: () => void;
  /** 当前激活 Tab 的内容主体 */
  children: React.ReactNode;
}

export const BottomToolWindow: React.FC<BottomToolWindowProps> = ({
  t,
  activeTab,
  height,
  crashCount,
  bookmarkCount,
  onChangeTab,
  onChangeHeight,
  onClose,
  children,
}) => {
  const startYRef = useRef(0);
  const startHeightRef = useRef(height);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => resizeCleanupRef.current?.(), []);

  const handleResizeMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    startYRef.current = e.clientY;
    startHeightRef.current = height;
    const onMove = (ev: MouseEvent) => {
      const delta = startYRef.current - ev.clientY;
      const next = Math.max(130, Math.min(520, startHeightRef.current + delta));
      onChangeHeight(next);
    };
    resizeCleanupRef.current?.();
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", onUp);
      resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current = onUp;
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("blur", onUp);
  };

  return (
    <div
      className="bottom-tool-window"
      style={{ height }}
    >
      <div
        className="drawer-resizer"
        title={t.dragResizeTip}
        onMouseDown={handleResizeMouseDown}
      />
      <div className="tool-window-tabbar">
        <div className="tool-window-tabs">
          <button
            type="button"
            className={`tool-window-tab ${activeTab === "crash" ? "active" : ""}`}
            onClick={() => onChangeTab("crash")}
          >
            <CrashSummaryIcon size={13} />
            <span>{t.crashSummaryBtn}</span>
            {crashCount > 0 && <span className="tool-window-count">{crashCount}</span>}
          </button>
          <button
            type="button"
            className={`tool-window-tab ${activeTab === "detail" ? "active" : ""}`}
            onClick={() => onChangeTab("detail")}
          >
            <FileText size={13} strokeWidth={1.5} />
            <span>{t.detailInspectorTitle}</span>
          </button>
          <button
            type="button"
            className={`tool-window-tab ${activeTab === "bookmarks" ? "active" : ""}`}
            onClick={() => onChangeTab("bookmarks")}
          >
            <Bookmark size={13} strokeWidth={1.5} />
            <span>{t.bookmarksTabTitle}</span>
            {bookmarkCount > 0 && <span className="tool-window-count">{bookmarkCount}</span>}
          </button>
        </div>
        <button
          type="button"
          className="icon-btn"
          title={t.close}
          aria-label={t.close}
          onClick={onClose}
        >
          <X size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>
      <div className="tool-window-content">{children}</div>
    </div>
  );
};
