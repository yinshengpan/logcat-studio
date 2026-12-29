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
  const containerRef = useRef<HTMLDivElement>(null);
  const startYRef = useRef(0);
  const startHeightRef = useRef(height);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => resizeCleanupRef.current?.(), []);

  const getMaxAllowedHeight = () => {
    const parentH = containerRef.current?.parentElement?.clientHeight || 640;
    return Math.min(520, Math.max(130, parentH - 120));
  };

  const handleResizeMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    startYRef.current = e.clientY;
    startHeightRef.current = height;
    const onMove = (ev: MouseEvent) => {
      const delta = startYRef.current - ev.clientY;
      const maxH = getMaxAllowedHeight();
      const next = Math.max(130, Math.min(maxH, startHeightRef.current + delta));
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

  const tabOrder: BottomToolTab[] = ["crash", "detail", "bookmarks"];
  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== "Home" && e.key !== "End") {
      return;
    }
    e.preventDefault();
    let nextIdx = idx;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabOrder.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabOrder.length) % tabOrder.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = tabOrder.length - 1;
    const nextTab = tabOrder[nextIdx];
    onChangeTab(nextTab);
    const tablist = e.currentTarget.parentElement;
    window.requestAnimationFrame(() => {
      const nodes = tablist?.querySelectorAll<HTMLElement>('[role="tab"]');
      nodes?.[nextIdx]?.focus({ preventScroll: true });
    });
  };

  return (
    <div
      ref={containerRef}
      className="bottom-tool-window"
      style={{ height, maxHeight: "max(130px, calc(100% - 120px))" }}
    >
      <div
        className="drawer-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label={t.dragResizeTip}
        aria-valuenow={Math.round(height)}
        aria-valuemin={130}
        aria-valuemax={520}
        tabIndex={0}
        title={t.dragResizeTip}
        onMouseDown={handleResizeMouseDown}
        onDoubleClick={() => onChangeHeight(240)}
        onKeyDown={(e) => {
          const maxH = getMaxAllowedHeight();
          if (e.key === "ArrowUp") {
            e.preventDefault();
            onChangeHeight(Math.min(maxH, height + 20));
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            onChangeHeight(Math.max(130, height - 20));
          } else if (e.key === "Home") {
            e.preventDefault();
            onChangeHeight(130);
          } else if (e.key === "End") {
            e.preventDefault();
            onChangeHeight(maxH);
          }
        }}
      />
      <div className="tool-window-tabbar">
        <div className="tool-window-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "crash"}
            tabIndex={activeTab === "crash" ? 0 : -1}
            className={`tool-window-tab ${activeTab === "crash" ? "active" : ""}`}
            onClick={() => onChangeTab("crash")}
            onKeyDown={(e) => handleTabKeyDown(e, 0)}
          >
            <CrashSummaryIcon size={13} />
            <span>{t.crashSummaryBtn}</span>
            {crashCount > 0 && <span className="tool-window-count">{crashCount}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "detail"}
            tabIndex={activeTab === "detail" ? 0 : -1}
            className={`tool-window-tab ${activeTab === "detail" ? "active" : ""}`}
            onClick={() => onChangeTab("detail")}
            onKeyDown={(e) => handleTabKeyDown(e, 1)}
          >
            <FileText size={13} strokeWidth={1.5} />
            <span>{t.detailInspectorTitle}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "bookmarks"}
            tabIndex={activeTab === "bookmarks" ? 0 : -1}
            className={`tool-window-tab ${activeTab === "bookmarks" ? "active" : ""}`}
            onClick={() => onChangeTab("bookmarks")}
            onKeyDown={(e) => handleTabKeyDown(e, 2)}
          >
            <Bookmark size={13} strokeWidth={1.5} />
            <span>{t.bookmarksTabTitle}</span>
            {bookmarkCount > 0 && (
              <span className="tool-window-count bookmark">{bookmarkCount}</span>
            )}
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
