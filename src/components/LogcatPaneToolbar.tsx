/**
 * @file 窗格左侧垂直工具栏与弹出菜单组件
 * 收敛查找、清屏、暂停、重启、自动贴底、软换行、格式化预设、崩溃/详情/Mapping/书签、
 * 截屏、录屏、scrcpy（支持右键菜单置顶启动）、剪贴板同步与导入/导出全部图标按钮及四套锚点菜单（`fmt`/`io`/`mapping`/`scrcpy`）。
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatBackendError } from "../utils/errorMessages";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  Bookmark,
  ClipboardCopy,
  ClipboardPaste,
  FileCode2,
  FileText,
  Loader2,
  MonitorSmartphone,
  Pin,
  Search,
} from "lucide-react";
import type { ScrcpyStatus } from "../api/tauri";
import type { I18nMessages } from "../i18n";
import {
  COMPACT_FORMATTING,
  STANDARD_FORMATTING,
  type DeviceCapabilities,
  type FormattingOptions,
} from "../types";
import { formatMappingDisplayLabel } from "../utils/mappingHistory";
import { getModalStackSize } from "../hooks/useFocusTrap";
import type { BottomToolTab } from "./BottomToolWindow";
import {
  ClearIcon,
  CrashSummaryIcon,
  ExportImportIcon,
  FormattingIcon,
  PauseIcon,
  RecordIcon,
  RestartIcon,
  ResumeIcon,
  ScreenshotIcon,
  ScrollEndIcon,
  SoftWrapIcon,
} from "./Icons";

export interface LogcatPaneToolbarProps {
  t: I18nMessages;
  findOpen: boolean;
  findBtnTooltip: string;
  clearBtnTooltip: string;
  hasActiveStream: boolean;
  clearDeviceOnClear: boolean;
  isLiveDeviceOnline: boolean;
  isPaused: boolean;
  autoScroll: boolean;
  hasFilteredLogs: boolean;
  crashCount: number;
  formatting: FormattingOptions;
  bottomTab: BottomToolTab | null;
  bookmarkedCount: number;
  visibleBookmarkCount: number;
  deviceModel: string;
  deviceSerial: string;
  deviceCapabilities: DeviceCapabilities;
  mappingPath: string;
  mappingInfo: { classes: number; methods: number } | null;
  recentMappings: string[];
  isTakingScreenshot: boolean;
  isRecording: boolean;
  isStartingRecord: boolean;
  isStoppingRecord: boolean;
  formattedRecordTimer: string;
  scrcpyStatus: ScrcpyStatus | null;
  isLaunchingScrcpy: boolean;
  isScrcpyRunning: boolean;
  isOpeningMirror: boolean;
  isMirrorRunning: boolean;
  clipboardSyncing: "pull" | "push" | null;
  pickingDialogRef: React.MutableRefObject<boolean>;
  paneMountedRef: React.MutableRefObject<boolean>;
  showIoMenu: boolean;
  setShowIoMenu: React.Dispatch<React.SetStateAction<boolean>>;
  needOnline: (label: string) => string;
  onToggleFind: () => void;
  onClear: () => void;
  onTogglePause: () => void;
  onRestart: () => void;
  onJumpToLatest: () => void;
  onUpdateFormatting: (next: FormattingOptions) => void;
  onOpenModifyViews: () => void;
  onToggleBottomTab: (tab: BottomToolTab) => void;
  onChangeMappingPath?: (nextPath: string) => void;
  onReloadMapping?: () => void;
  onClearRecentMappings?: () => void;
  onScreenshot: () => void;
  onToggleRecord: () => void;
  onLaunchScrcpy: (alwaysOnTop?: boolean) => void;
  onOpenMirror: () => void;
  onPullClipboard: () => void;
  onPushClipboard: () => void;
  onExport: (format: "logcat" | "txt") => void;
  onImport: () => void;
  onShowToast: (msg: string) => void;
}

/** 计算工具栏锚点弹出菜单在视口内的安全初始坐标（统一 3 套工具栏浮层定位）。 */
function computeAnchoredPopupPos(
  anchor: HTMLElement,
  menuWidth: number,
  menuHeight: number,
  minTop = 0
): { left: number; top: number } {
  const rect = anchor.getBoundingClientRect();
  return {
    left: Math.min(rect.right + 4, window.innerWidth - menuWidth),
    top: Math.max(minTop, Math.min(rect.top, window.innerHeight - menuHeight)),
  };
}

/** 菜单初次打开时基于整数 offsetWidth/offsetHeight 夹逼至视口（1px 容差防震荡） */
function clampToolbarMenuToViewport(
  el: HTMLDivElement | null,
  pos: { left: number; top: number } | null,
  setPos: React.Dispatch<React.SetStateAction<{ left: number; top: number } | null>>
) {
  if (!el || !pos) return;
  const pad = 8;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const nextLeft = Math.round(Math.max(pad, Math.min(pos.left, window.innerWidth - w - pad)));
  const nextTop = Math.round(Math.max(pad, Math.min(pos.top, window.innerHeight - h - pad)));
  if (Math.abs(nextLeft - pos.left) > 1 || Math.abs(nextTop - pos.top) > 1) {
    setPos({ left: nextLeft, top: nextTop });
  }
}

/** 窗格左侧垂直操作工具栏组件。 */
export const LogcatPaneToolbar: React.FC<LogcatPaneToolbarProps> = React.memo(
  ({
    t,
    findOpen,
    findBtnTooltip,
    clearBtnTooltip,
    hasActiveStream,
    clearDeviceOnClear,
    isLiveDeviceOnline,
    isPaused,
    autoScroll,
    hasFilteredLogs,
    crashCount,
    formatting,
    bottomTab,
    bookmarkedCount,
    visibleBookmarkCount,
    deviceModel,
    deviceSerial,
    deviceCapabilities,
    mappingPath,
    mappingInfo,
    recentMappings,
    isTakingScreenshot,
    isRecording,
    isStartingRecord,
    isStoppingRecord,
    formattedRecordTimer,
    scrcpyStatus,
    isLaunchingScrcpy,
    isScrcpyRunning,
    isOpeningMirror,
    isMirrorRunning,
    clipboardSyncing,
    pickingDialogRef,
    paneMountedRef,
    showIoMenu,
    setShowIoMenu,
    needOnline,
    onToggleFind,
    onClear,
    onTogglePause,
    onRestart,
    onJumpToLatest,
    onUpdateFormatting,
    onOpenModifyViews,
    onToggleBottomTab,
    onChangeMappingPath,
    onReloadMapping,
    onClearRecentMappings,
    onScreenshot,
    onToggleRecord,
    onLaunchScrcpy,
    onOpenMirror,
    onPullClipboard,
    onPushClipboard,
    onExport,
    onImport,
    onShowToast,
  }) => {
    const [showFmtMenu, setShowFmtMenu] = useState(false);
    const [fmtMenuPos, setFmtMenuPos] = useState<{ left: number; top: number } | null>(null);
    const [ioMenuPos, setIoMenuPos] = useState<{ left: number; top: number } | null>(null);
    const [showMappingMenu, setShowMappingMenu] = useState(false);
    const [mappingMenuPos, setMappingMenuPos] = useState<{ left: number; top: number } | null>(
      null
    );
    const [showScrcpyMenu, setShowScrcpyMenu] = useState(false);
    const [scrcpyMenuPos, setScrcpyMenuPos] = useState<{ left: number; top: number } | null>(null);
    const fmtMenuWrapRef = useRef<HTMLDivElement>(null);
    const ioMenuWrapRef = useRef<HTMLDivElement>(null);
    const mappingMenuWrapRef = useRef<HTMLDivElement>(null);
    const scrcpyMenuWrapRef = useRef<HTMLDivElement>(null);
    const fmtBtnRef = useRef<HTMLButtonElement>(null);
    const ioBtnRef = useRef<HTMLButtonElement>(null);
    const mappingBtnRef = useRef<HTMLButtonElement>(null);
    const scrcpyBtnRef = useRef<HTMLButtonElement>(null);
    const fmtMenuRef = useRef<HTMLDivElement>(null);
    const ioMenuRef = useRef<HTMLDivElement>(null);
    const mappingMenuRef = useRef<HTMLDivElement>(null);
    const scrcpyMenuRef = useRef<HTMLDivElement>(null);

    // 点击外部区域、按 Esc 或 Tab 时自动关闭工具栏的格式化 / 导入导出 / Mapping / scrcpy 菜单并归还焦点
    useEffect(() => {
      if (!showFmtMenu && !showIoMenu && !showMappingMenu && !showScrcpyMenu) return;
      const onDocDown = (e: MouseEvent) => {
        const target = e.target as Node;
        if (
          showFmtMenu &&
          fmtMenuWrapRef.current &&
          !fmtMenuWrapRef.current.contains(target) &&
          !(fmtMenuRef.current && fmtMenuRef.current.contains(target))
        ) {
          setShowFmtMenu(false);
        }
        if (
          showIoMenu &&
          ioMenuWrapRef.current &&
          !ioMenuWrapRef.current.contains(target) &&
          !(ioMenuRef.current && ioMenuRef.current.contains(target))
        ) {
          setShowIoMenu(false);
        }
        if (
          showMappingMenu &&
          mappingMenuWrapRef.current &&
          !mappingMenuWrapRef.current.contains(target) &&
          !(mappingMenuRef.current && mappingMenuRef.current.contains(target))
        ) {
          setShowMappingMenu(false);
        }
        if (
          showScrcpyMenu &&
          scrcpyMenuWrapRef.current &&
          !scrcpyMenuWrapRef.current.contains(target) &&
          !(scrcpyMenuRef.current && scrcpyMenuRef.current.contains(target))
        ) {
          setShowScrcpyMenu(false);
        }
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.isComposing || e.keyCode === 229 || getModalStackSize() > 0) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          const restoreBtn = showFmtMenu
            ? fmtBtnRef.current
            : showIoMenu
              ? ioBtnRef.current
              : showMappingMenu
                ? mappingBtnRef.current
                : scrcpyBtnRef.current;
          setShowFmtMenu(false);
          setShowIoMenu(false);
          setShowMappingMenu(false);
          setShowScrcpyMenu(false);
          requestAnimationFrame(() => restoreBtn?.focus({ preventScroll: true }));
        } else if (e.key === "Tab") {
          setShowFmtMenu(false);
          setShowIoMenu(false);
          setShowMappingMenu(false);
          setShowScrcpyMenu(false);
        }
      };
      const closeAllMenus = () => {
        setShowFmtMenu(false);
        setShowIoMenu(false);
        setShowMappingMenu(false);
        setShowScrcpyMenu(false);
      };
      const toolbarEl = fmtMenuWrapRef.current?.closest(".left-toolbar");
      document.addEventListener("mousedown", onDocDown);
      window.addEventListener("keydown", onKey, true);
      window.addEventListener("resize", closeAllMenus);
      toolbarEl?.addEventListener("scroll", closeAllMenus, { passive: true });
      return () => {
        document.removeEventListener("mousedown", onDocDown);
        window.removeEventListener("keydown", onKey, true);
        window.removeEventListener("resize", closeAllMenus);
        toolbarEl?.removeEventListener("scroll", closeAllMenus);
      };
    }, [showFmtMenu, showIoMenu, showMappingMenu, showScrcpyMenu, setShowIoMenu]);

    useLayoutEffect(() => {
      if (!showFmtMenu) return;
      clampToolbarMenuToViewport(fmtMenuRef.current, fmtMenuPos, setFmtMenuPos);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [showFmtMenu]);
    useLayoutEffect(() => {
      if (!showIoMenu) return;
      clampToolbarMenuToViewport(ioMenuRef.current, ioMenuPos, setIoMenuPos);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [showIoMenu]);
    useLayoutEffect(() => {
      if (!showMappingMenu) return;
      clampToolbarMenuToViewport(mappingMenuRef.current, mappingMenuPos, setMappingMenuPos);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [showMappingMenu]);
    useLayoutEffect(() => {
      if (!showScrcpyMenu) return;
      clampToolbarMenuToViewport(scrcpyMenuRef.current, scrcpyMenuPos, setScrcpyMenuPos);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [showScrcpyMenu]);

    useEffect(() => {
      if (showFmtMenu) fmtMenuRef.current?.focus({ preventScroll: true });
    }, [showFmtMenu]);
    useEffect(() => {
      if (showIoMenu) ioMenuRef.current?.focus({ preventScroll: true });
    }, [showIoMenu]);
    useEffect(() => {
      if (showMappingMenu) mappingMenuRef.current?.focus({ preventScroll: true });
    }, [showMappingMenu]);
    useEffect(() => {
      if (showScrcpyMenu) scrcpyMenuRef.current?.focus({ preventScroll: true });
    }, [showScrcpyMenu]);

    const handleToolbarMenuKeyDown = (
      e: React.KeyboardEvent<HTMLDivElement>,
      container: HTMLDivElement | null
    ) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229 || !container) return;
      const items = Array.from(
        container.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
      );
      if (items.length === 0) return;
      const currentIdx = items.indexOf(document.activeElement as HTMLElement);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        items[currentIdx < 0 ? 0 : (currentIdx + 1) % items.length].focus({
          preventScroll: true,
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        items[currentIdx <= 0 ? items.length - 1 : currentIdx - 1].focus({
          preventScroll: true,
        });
      } else if (e.key === "Home") {
        e.preventDefault();
        e.stopPropagation();
        items[0].focus({ preventScroll: true });
      } else if (e.key === "End") {
        e.preventDefault();
        e.stopPropagation();
        items[items.length - 1].focus({ preventScroll: true });
      } else if ((e.key === "Enter" || e.key === " ") && currentIdx >= 0) {
        e.preventDefault();
        e.stopPropagation();
        items[currentIdx].click();
      }
    };

    const handleToolbarMenuMouseMove = (
      e: React.MouseEvent<HTMLDivElement>,
      container: HTMLDivElement | null
    ) => {
      if (!container) return;
      const target = (e.target as HTMLElement | null)?.closest<HTMLElement>(
        '[role="menuitem"]:not([aria-disabled="true"])'
      );
      if (target && target !== document.activeElement && container.contains(target)) {
        target.focus({ preventScroll: true });
      }
    };

    const setFormatting = (opts: FormattingOptions) => {
      onUpdateFormatting(opts);
      setShowFmtMenu(false);
    };

    const hasHiddenBookmarks = bookmarkedCount > 0 && visibleBookmarkCount < bookmarkedCount;
    const bookmarkTip = hasHiddenBookmarks
      ? t.bookmarkBtnHiddenTip(visibleBookmarkCount, bookmarkedCount)
      : t.bookmarksTabTitle;
    const bookmarkBadgeText = hasHiddenBookmarks
      ? `${visibleBookmarkCount}/${bookmarkedCount}`
      : bookmarkedCount > 99
        ? "99+"
        : String(bookmarkedCount);

    const devModel = deviceModel || deviceSerial;
    const scrcpyTitle = isLaunchingScrcpy
      ? t.scrcpyLaunching
      : isScrcpyRunning
        ? t.scrcpyRunningTip(devModel)
        : !isLiveDeviceOnline
          ? needOnline(t.scrcpyBtnTitle)
          : t.scrcpyBtnTitleWithDevice(devModel, scrcpyStatus?.version ?? "");

    const mirrorTitle = isOpeningMirror
      ? t.iosMirrorLaunching
      : isMirrorRunning
        ? t.iosMirrorRunningTip(devModel)
        : !isLiveDeviceOnline
          ? needOnline(t.iosMirrorBtnTitle)
          : t.iosMirrorBtnTitleWithDevice(devModel);

    return (
      <div className="left-toolbar">
        <button
          type="button"
          className={`icon-btn ${findOpen ? "active" : ""}`}
          title={findBtnTooltip}
          aria-label={findBtnTooltip}
          aria-pressed={findOpen}
          aria-disabled={!hasActiveStream}
          onClick={() => {
            if (!hasActiveStream) return;
            onToggleFind();
          }}
        >
          <Search size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="icon-btn"
          title={clearBtnTooltip}
          aria-label={clearBtnTooltip}
          aria-disabled={!hasActiveStream || (clearDeviceOnClear && !isLiveDeviceOnline)}
          onClick={() => {
            if (!hasActiveStream || (clearDeviceOnClear && !isLiveDeviceOnline)) return;
            onClear();
          }}
        >
          <ClearIcon />
        </button>

        <button
          type="button"
          className={`icon-btn ${isPaused ? "active" : ""}`}
          title={needOnline(isPaused ? t.resumeLogcat : t.pauseLogcat)}
          aria-label={needOnline(isPaused ? t.resumeLogcat : t.pauseLogcat)}
          aria-pressed={isPaused}
          aria-disabled={!isLiveDeviceOnline}
          onClick={() => {
            if (!isLiveDeviceOnline) return;
            onTogglePause();
          }}
        >
          {isPaused ? <ResumeIcon /> : <PauseIcon />}
        </button>

        <button
          type="button"
          className="icon-btn"
          title={needOnline(t.restartLogcat)}
          aria-label={needOnline(t.restartLogcat)}
          aria-disabled={!isLiveDeviceOnline}
          onClick={() => {
            if (!isLiveDeviceOnline) return;
            onRestart();
          }}
        >
          <RestartIcon />
        </button>

        <button
          type="button"
          className={`icon-btn ${autoScroll ? "active" : ""}`}
          title={autoScroll ? t.scrollToEndAutoOn : t.scrollToEndAutoOff}
          aria-label={autoScroll ? t.scrollToEndAutoOn : t.scrollToEndAutoOff}
          aria-pressed={autoScroll}
          aria-disabled={!hasActiveStream || !hasFilteredLogs}
          onClick={() => {
            if (!hasActiveStream || !hasFilteredLogs) return;
            onJumpToLatest();
          }}
        >
          <ScrollEndIcon />
        </button>

        <div className="toolbar-sep" />

        <button
          type="button"
          className={`icon-btn ${formatting.softWrap ? "active" : ""}`}
          title={t.softWrap}
          aria-label={t.softWrap}
          aria-pressed={formatting.softWrap}
          onClick={() => onUpdateFormatting({ ...formatting, softWrap: !formatting.softWrap })}
        >
          <SoftWrapIcon />
        </button>

        <div ref={fmtMenuWrapRef} style={{ position: "relative" }}>
          <button
            ref={fmtBtnRef}
            type="button"
            className={`icon-btn ${showFmtMenu ? "active" : ""}`}
            title={t.formattingOptions}
            aria-label={t.formattingOptions}
            aria-haspopup="menu"
            aria-expanded={showFmtMenu}
            onClick={(e) => {
              setFmtMenuPos(computeAnchoredPopupPos(e.currentTarget, 220, 130));
              setShowFmtMenu((v) => !v);
              setShowIoMenu(false);
              setShowMappingMenu(false);
              setShowScrcpyMenu(false);
            }}
          >
            <FormattingIcon />
          </button>
          {showFmtMenu && fmtMenuPos && createPortal(
            <div
              ref={fmtMenuRef}
              role="menu"
              tabIndex={-1}
              aria-label={t.formattingOptions}
              className="popup-menu"
              style={{
                position: "fixed",
                left: fmtMenuPos.left,
                top: fmtMenuPos.top,
                width: 210,
                zIndex: 1050,
              }}
              onMouseMove={(e) => handleToolbarMenuMouseMove(e, fmtMenuRef.current)}
              onKeyDown={(e) => handleToolbarMenuKeyDown(e, fmtMenuRef.current)}
            >
              <div
                role="menuitem"
                tabIndex={-1}
                className="popup-item"
                onClick={() =>
                  setFormatting({
                    ...STANDARD_FORMATTING,
                    softWrap: formatting.softWrap,
                  })
                }
              >
                <span>{t.standardView}</span>
                {formatting.preset === "standard" && <span aria-hidden="true">✓</span>}
              </div>
              <div
                role="menuitem"
                tabIndex={-1}
                className="popup-item"
                onClick={() =>
                  setFormatting({
                    ...COMPACT_FORMATTING,
                    softWrap: formatting.softWrap,
                  })
                }
              >
                <span>{t.compactView}</span>
                {formatting.preset === "compact" && <span aria-hidden="true">✓</span>}
              </div>
              <div role="separator" className="popup-divider" />
              <div
                role="menuitem"
                tabIndex={-1}
                className="popup-item"
                onClick={() => {
                  setShowFmtMenu(false);
                  onOpenModifyViews();
                }}
              >
                <span>{t.modifyViews}</span>
              </div>
            </div>,
            document.body
          )}
        </div>

        <div className="toolbar-sep" />

        <button
          type="button"
          className={`icon-btn ${bottomTab === "crash" ? "active" : ""}`}
          style={{ position: "relative" }}
          title={t.crashSummaryBtn}
          aria-label={t.crashSummaryBtn}
          aria-pressed={bottomTab === "crash"}
          aria-disabled={!hasActiveStream}
          onClick={() => {
            if (!hasActiveStream) return;
            onToggleBottomTab("crash");
          }}
        >
          <CrashSummaryIcon />
          {crashCount > 0 && (
            <span className="toolbar-badge">{crashCount > 99 ? "99+" : crashCount}</span>
          )}
        </button>

        <button
          type="button"
          className={`icon-btn ${bottomTab === "detail" ? "active" : ""}`}
          title={t.detailInspectorBtn}
          aria-label={t.detailInspectorBtn}
          aria-pressed={bottomTab === "detail"}
          onClick={() => onToggleBottomTab("detail")}
        >
          <FileText size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>

        {deviceCapabilities.mapping && onChangeMappingPath && (
          <div ref={mappingMenuWrapRef} style={{ position: "relative" }}>
            <button
              ref={mappingBtnRef}
              type="button"
              className={`icon-btn ${showMappingMenu || mappingInfo ? "active" : ""}`}
              style={{ position: "relative" }}
              title={
                mappingInfo
                  ? `${t.mappingToolbarBtn} — ${formatMappingDisplayLabel(mappingPath).fileName || mappingPath}`
                  : t.mappingToolbarBtn
              }
              aria-label={t.mappingToolbarBtn}
              aria-haspopup="menu"
              aria-expanded={showMappingMenu}
              onClick={(e) => {
                setMappingMenuPos(computeAnchoredPopupPos(e.currentTarget, 300, 320, 8));
                setShowMappingMenu((v) => !v);
                setShowFmtMenu(false);
                setShowIoMenu(false);
                setShowScrcpyMenu(false);
              }}
            >
              <FileCode2 size={14} strokeWidth={1.5} aria-hidden="true" />
              {mappingInfo && <span className="toolbar-dot-ok" aria-hidden="true" />}
            </button>
            {showMappingMenu && mappingMenuPos && createPortal(
              <div
                ref={mappingMenuRef}
                role="menu"
                tabIndex={-1}
                aria-label={t.mappingToolbarBtn}
                className="popup-menu"
                style={{
                  position: "fixed",
                  left: mappingMenuPos.left,
                  top: mappingMenuPos.top,
                  width: 290,
                  zIndex: 1050,
                }}
                onMouseMove={(e) => handleToolbarMenuMouseMove(e, mappingMenuRef.current)}
                onKeyDown={(e) => handleToolbarMenuKeyDown(e, mappingMenuRef.current)}
              >
                <div className="mapping-menu-header">
                  <span className="mapping-menu-title" title={mappingPath || undefined}>
                    {mappingPath
                      ? formatMappingDisplayLabel(mappingPath).fileName || mappingPath
                      : t.mappingToolbarBtn}
                  </span>
                  <span className="mapping-menu-meta">
                    {mappingInfo
                      ? t.mappingMenuLoaded(mappingInfo.classes, mappingInfo.methods)
                      : t.mappingMenuEmpty}
                  </span>
                </div>
                <div role="separator" className="popup-divider" />
                <div
                  role="menuitem"
                  tabIndex={-1}
                  className="popup-item"
                  onClick={async () => {
                    setShowMappingMenu(false);
                    if (pickingDialogRef.current) return;
                    pickingDialogRef.current = true;
                    try {
                      const picked = await openDialog({
                        multiple: false,
                        title: t.selectMappingDialogTitle,
                        filters: [{ name: "Mapping", extensions: ["txt", "map"] }],
                      });
                      if (typeof picked === "string" && paneMountedRef.current) {
                        onChangeMappingPath(picked);
                      }
                    } catch (e) {
                      if (paneMountedRef.current) {
                        onShowToast(t.toastActionFailed(formatBackendError(e, t)));
                      }
                    } finally {
                      pickingDialogRef.current = false;
                    }
                  }}
                >
                  {t.mappingMenuSelect}
                </div>
                {mappingPath && (
                  <>
                    {onReloadMapping && (
                      <div
                        role="menuitem"
                        tabIndex={-1}
                        className="popup-item"
                        onClick={() => {
                          setShowMappingMenu(false);
                          onReloadMapping();
                        }}
                      >
                        {t.mappingMenuReload}
                      </div>
                    )}
                    <div
                      role="menuitem"
                      tabIndex={-1}
                      className="popup-item danger"
                      onClick={() => {
                        setShowMappingMenu(false);
                        onChangeMappingPath("");
                      }}
                    >
                      {t.mappingMenuClear}
                    </div>
                  </>
                )}
                {recentMappings.length > 0 && (
                  <>
                    <div role="separator" className="popup-divider" />
                    <div className="mapping-menu-section-label">{t.mappingMenuRecent}</div>
                    {recentMappings.map((p) => {
                      const { fileName, parentDir } = formatMappingDisplayLabel(p);
                      const isActive = p === mappingPath;
                      return (
                        <div
                          key={p}
                          role="menuitem"
                          tabIndex={-1}
                          className="popup-item"
                          title={p}
                          onClick={() => {
                            setShowMappingMenu(false);
                            onChangeMappingPath(p);
                          }}
                        >
                          <span className="mapping-menu-item-main">
                            <span
                              className="mono"
                              style={{
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {fileName}
                            </span>
                            {parentDir && <span className="mapping-menu-parent">{parentDir}</span>}
                          </span>
                          {isActive && <span aria-hidden="true">✓</span>}
                        </div>
                      );
                    })}
                    {onClearRecentMappings && (
                      <>
                        <div role="separator" className="popup-divider" />
                        <div
                          role="menuitem"
                          tabIndex={-1}
                          className="popup-item"
                          onClick={() => {
                            setShowMappingMenu(false);
                            onClearRecentMappings();
                          }}
                        >
                          {t.mappingMenuClearRecent}
                        </div>
                      </>
                    )}
                  </>
                )}
              </div>,
              document.body
            )}
          </div>
        )}

        <button
          type="button"
          className={`icon-btn ${bottomTab === "bookmarks" ? "active" : ""}`}
          style={{ position: "relative" }}
          title={bookmarkTip}
          aria-label={bookmarkTip}
          aria-pressed={bottomTab === "bookmarks"}
          onClick={() => onToggleBottomTab("bookmarks")}
        >
          <Bookmark size={14} strokeWidth={1.5} aria-hidden="true" />
          {bookmarkedCount > 0 && (
            <span
              className="toolbar-badge"
              style={{
                background: hasHiddenBookmarks ? "var(--marker-warn)" : "var(--marker-bookmark)",
              }}
            >
              {bookmarkBadgeText}
            </span>
          )}
        </button>

        {(deviceCapabilities.screenshot ||
          deviceCapabilities.screenRecord ||
          (deviceCapabilities.scrcpy && scrcpyStatus?.path) ||
          deviceCapabilities.screenMirror ||
          deviceCapabilities.clipboardPull ||
          deviceCapabilities.clipboardPush) && <div className="toolbar-sep" />}

        {deviceCapabilities.screenshot && (
          <button
            type="button"
            className="icon-btn"
            title={isTakingScreenshot ? t.takingScreenshot : needOnline(t.takeScreenshot)}
            aria-label={isTakingScreenshot ? t.takingScreenshot : needOnline(t.takeScreenshot)}
            aria-disabled={!isLiveDeviceOnline || isTakingScreenshot}
            onClick={() => {
              if (!isLiveDeviceOnline || isTakingScreenshot) return;
              onScreenshot();
            }}
          >
            {isTakingScreenshot ? (
              <Loader2 size={14} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
            ) : (
              <ScreenshotIcon />
            )}
          </button>
        )}

        {deviceCapabilities.screenRecord && (
          <button
            type="button"
            className={`icon-btn ${isRecording ? "active" : ""}`}
            title={
              isRecording
                ? `${t.stopRecordScreen} (${formattedRecordTimer})`
                : needOnline(t.recordScreen)
            }
            aria-label={
              isRecording
                ? `${t.stopRecordScreen} (${formattedRecordTimer})`
                : needOnline(t.recordScreen)
            }
            aria-pressed={isRecording}
            aria-disabled={(!isLiveDeviceOnline && !isRecording) || isStartingRecord || isStoppingRecord}
            onClick={() => {
              if ((!isLiveDeviceOnline && !isRecording) || isStartingRecord || isStoppingRecord) return;
              onToggleRecord();
            }}
          >
            <RecordIcon recording={isRecording} />
          </button>
        )}

        {deviceCapabilities.scrcpy && scrcpyStatus?.path && (() => {
          const scrcpyDisabled = !isLiveDeviceOnline || isLaunchingScrcpy || isScrcpyRunning;
          return (
            <div ref={scrcpyMenuWrapRef} style={{ position: "relative" }}>
              <button
                ref={scrcpyBtnRef}
                type="button"
                className={`icon-btn ${isScrcpyRunning || showScrcpyMenu ? "active" : ""}`}
                title={scrcpyTitle}
                aria-label={scrcpyTitle}
                aria-haspopup="menu"
                aria-expanded={showScrcpyMenu}
                aria-disabled={scrcpyDisabled}
                onClick={() => {
                  setShowScrcpyMenu(false);
                  if (scrcpyDisabled) return;
                  onLaunchScrcpy(false);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setScrcpyMenuPos(computeAnchoredPopupPos(e.currentTarget, 190, 80));
                  setShowScrcpyMenu(true);
                  setShowFmtMenu(false);
                  setShowIoMenu(false);
                  setShowMappingMenu(false);
                }}
              >
                {isLaunchingScrcpy ? (
                  <Loader2 size={14} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
                ) : (
                  <MonitorSmartphone size={14} strokeWidth={1.5} aria-hidden="true" />
                )}
              </button>
              {showScrcpyMenu && scrcpyMenuPos && createPortal(
                <div
                  ref={scrcpyMenuRef}
                  role="menu"
                  tabIndex={-1}
                  aria-label={t.scrcpyBtnTitle}
                  className="popup-menu"
                  style={{
                    position: "fixed",
                    left: scrcpyMenuPos.left,
                    top: scrcpyMenuPos.top,
                    width: 190,
                    zIndex: 1050,
                  }}
                  onMouseMove={(e) => handleToolbarMenuMouseMove(e, scrcpyMenuRef.current)}
                  onKeyDown={(e) => handleToolbarMenuKeyDown(e, scrcpyMenuRef.current)}
                >
                  <div
                    role="menuitem"
                    tabIndex={-1}
                    aria-disabled={scrcpyDisabled}
                    className={`popup-item ${scrcpyDisabled ? "disabled" : ""}`}
                    onClick={() => {
                      if (scrcpyDisabled) return;
                      setShowScrcpyMenu(false);
                      onLaunchScrcpy(false);
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <MonitorSmartphone size={13} strokeWidth={1.6} aria-hidden="true" />
                      <span>{t.scrcpyMenuLaunchNormal}</span>
                    </span>
                  </div>
                  <div
                    role="menuitem"
                    tabIndex={-1}
                    aria-disabled={scrcpyDisabled}
                    className={`popup-item ${scrcpyDisabled ? "disabled" : ""}`}
                    onClick={() => {
                      if (scrcpyDisabled) return;
                      setShowScrcpyMenu(false);
                      onLaunchScrcpy(true);
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <Pin size={13} strokeWidth={1.6} aria-hidden="true" />
                      <span>{t.scrcpyMenuLaunchPinned}</span>
                    </span>
                  </div>
                </div>,
                document.body
              )}
            </div>
          );
        })()}

        {deviceCapabilities.screenMirror && (
          <button
            type="button"
            className={`icon-btn ${isMirrorRunning ? "active" : ""}`}
            title={mirrorTitle}
            aria-label={mirrorTitle}
            aria-disabled={!isLiveDeviceOnline || isOpeningMirror}
            onClick={() => {
              if (!isLiveDeviceOnline || isOpeningMirror) return;
              onOpenMirror();
            }}
          >
            {isOpeningMirror ? (
              <Loader2 size={14} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
            ) : (
              <MonitorSmartphone size={14} strokeWidth={1.5} aria-hidden="true" />
            )}
          </button>
        )}

        {deviceCapabilities.clipboardPull && (
          <button
            type="button"
            className="icon-btn"
            title={clipboardSyncing === "pull" ? t.syncingClipboard : needOnline(t.pullDeviceClipboard)}
            aria-label={
              clipboardSyncing === "pull" ? t.syncingClipboard : needOnline(t.pullDeviceClipboard)
            }
            aria-disabled={!isLiveDeviceOnline || clipboardSyncing !== null}
            onClick={() => {
              if (!isLiveDeviceOnline || clipboardSyncing !== null) return;
              onPullClipboard();
            }}
          >
            {clipboardSyncing === "pull" ? (
              <Loader2 size={14} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
            ) : (
              <ClipboardCopy size={14} strokeWidth={1.5} aria-hidden="true" />
            )}
          </button>
        )}

        {deviceCapabilities.clipboardPush && (
          <button
            type="button"
            className="icon-btn"
            title={clipboardSyncing === "push" ? t.syncingClipboard : needOnline(t.pushDeviceClipboard)}
            aria-label={
              clipboardSyncing === "push" ? t.syncingClipboard : needOnline(t.pushDeviceClipboard)
            }
            aria-disabled={!isLiveDeviceOnline || clipboardSyncing !== null}
            onClick={() => {
              if (!isLiveDeviceOnline || clipboardSyncing !== null) return;
              onPushClipboard();
            }}
          >
            {clipboardSyncing === "push" ? (
              <Loader2 size={14} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
            ) : (
              <ClipboardPaste size={14} strokeWidth={1.5} aria-hidden="true" />
            )}
          </button>
        )}

        <div ref={ioMenuWrapRef} style={{ position: "relative" }}>
          <button
            ref={ioBtnRef}
            type="button"
            className={`icon-btn ${showIoMenu ? "active" : ""}`}
            title={t.exportImport}
            aria-label={t.exportImport}
            aria-haspopup="menu"
            aria-expanded={showIoMenu}
            onClick={(e) => {
              setIoMenuPos(computeAnchoredPopupPos(e.currentTarget, 250, 140));
              setShowIoMenu((v) => !v);
              setShowFmtMenu(false);
              setShowMappingMenu(false);
              setShowScrcpyMenu(false);
            }}
          >
            <ExportImportIcon />
          </button>
          {showIoMenu && ioMenuPos && createPortal(
            <div
              ref={ioMenuRef}
              role="menu"
              tabIndex={-1}
              aria-label={t.exportImport}
              className="popup-menu"
              style={{
                position: "fixed",
                left: ioMenuPos.left,
                top: ioMenuPos.top,
                width: 240,
                zIndex: 1050,
              }}
              onMouseMove={(e) => handleToolbarMenuMouseMove(e, ioMenuRef.current)}
              onKeyDown={(e) => handleToolbarMenuKeyDown(e, ioMenuRef.current)}
            >
              <div
                role="menuitem"
                tabIndex={-1}
                aria-disabled={!hasActiveStream || !hasFilteredLogs}
                className={`popup-item ${
                  !hasActiveStream || !hasFilteredLogs ? "disabled" : ""
                }`}
                onClick={() => hasActiveStream && hasFilteredLogs && onExport("logcat")}
              >
                {t.exportLogcat}
              </div>
              <div
                role="menuitem"
                tabIndex={-1}
                aria-disabled={!hasActiveStream || !hasFilteredLogs}
                className={`popup-item ${
                  !hasActiveStream || !hasFilteredLogs ? "disabled" : ""
                }`}
                onClick={() => hasActiveStream && hasFilteredLogs && onExport("txt")}
              >
                {t.exportTxt}
              </div>
              <div role="separator" className="popup-divider" />
              <div role="menuitem" tabIndex={-1} className="popup-item" onClick={onImport}>
                {t.importLogcat}
              </div>
            </div>,
            document.body
          )}
        </div>
      </div>
    );
  }
);
LogcatPaneToolbar.displayName = "LogcatPaneToolbar";
