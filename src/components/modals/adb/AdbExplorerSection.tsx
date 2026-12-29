/**
 * @file ADB 工具箱 - 设备文件浏览器（Android Studio Device Explorer 风格 TreeTable）
 * 复用 `useDeviceExplorer` 承载树懒加载、传输与竞态守卫，本组件仅负责 TreeTable 渲染、
 * 响应式列宽测量、Portal 右键上下文菜单与完整键盘/A11y 导航。
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Copy,
  Crosshair,
  Database,
  File,
  FileCode2,
  FileKey2,
  FileText,
  Folder,
  Image,
  Loader2,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { DeviceFileEntry, StorageKind } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import { formatBytes } from "../../../utils/formatters";
import { getDevicePlatformAdapter, isLiveIosSerial } from "../../../utils/devicePlatform";
import { getModalStackSize } from "../../../hooks/useFocusTrap";
import {
  detectStorageFileKind,
  getFileExt,
  getParentPath,
  isExpandable,
  isLogFile,
  isStorageAutoOpenOnDblClick,
  isXlogFile,
  useDeviceExplorer,
} from "../../../hooks/useDeviceExplorer";
import { ConfirmModal } from "../ConfirmModal";

export interface AdbExplorerSectionProps {
  t: I18nMessages;
  serial: string;
  /** 停靠面板自带顶栏标题时隐藏内部标题文案 */
  hideHeader?: boolean;
  /** 当前面板是否可见（隐藏时自动收起 Portal 右键菜单，避免悬浮残留） */
  visible?: boolean;
  onFeedback: (msg: string, isError?: boolean) => void;
  onOpenLogFile: (localPath: string) => Promise<void> | void;
  onOpenXlogFile: (localPath: string) => void;
  onOpenStorageFile?: (serial: string, remotePath: string, kind: StorageKind) => void;
}

interface ContextMenuState {
  x: number;
  y: number;
  entry: DeviceFileEntry;
}

function renderEntryIcon(entry: DeviceFileEntry) {
  if (entry.isDir) {
    return (
      <Folder
        size={13}
        strokeWidth={1.6}
        style={{ color: "var(--syn-name)", flexShrink: 0 }}
        aria-hidden="true"
      />
    );
  }
  if (entry.isSymlink) {
    return (
      <Folder
        size={13}
        strokeWidth={1.6}
        style={{ color: "var(--syn-regex)", flexShrink: 0 }}
        aria-hidden="true"
      />
    );
  }
  const ext = getFileExt(entry.name);
  if (ext === "xlog") {
    return (
      <FileKey2
        size={13}
        strokeWidth={1.6}
        style={{ color: "var(--syn-alias)", flexShrink: 0 }}
        aria-hidden="true"
      />
    );
  }
  if (ext === "db" || ext === "sqlite" || ext === "sqlite3") {
    return (
      <Database
        size={13}
        strokeWidth={1.6}
        style={{ color: "var(--syn-regex)", flexShrink: 0 }}
        aria-hidden="true"
      />
    );
  }
  if (
    ext === "xml" ||
    ext === "plist" ||
    ext === "json" ||
    ext === "yaml" ||
    ext === "yml" ||
    ext === "properties"
  ) {
    return (
      <FileCode2
        size={13}
        strokeWidth={1.6}
        style={{ color: "var(--accent)", flexShrink: 0 }}
        aria-hidden="true"
      />
    );
  }
  if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp" || ext === "gif") {
    return (
      <Image
        size={13}
        strokeWidth={1.6}
        style={{ color: "var(--syn-val)", flexShrink: 0 }}
        aria-hidden="true"
      />
    );
  }
  if (
    ext === "log" ||
    ext === "txt" ||
    ext === "logcat" ||
    ext === "md" ||
    ext === "ips" ||
    ext === "crash" ||
    ext === "panic"
  ) {
    return (
      <FileText
        size={13}
        strokeWidth={1.6}
        style={{ color: "var(--text-secondary)", flexShrink: 0 }}
        aria-hidden="true"
      />
    );
  }
  return (
    <File
      size={13}
      strokeWidth={1.5}
      style={{ color: "var(--text-muted)", flexShrink: 0 }}
      aria-hidden="true"
    />
  );
}

export const AdbExplorerSection: React.FC<AdbExplorerSectionProps> = ({
  t,
  serial,
  hideHeader = false,
  visible = true,
  onFeedback,
  onOpenLogFile,
  onOpenXlogFile,
  onOpenStorageFile,
}) => {
  const isIos = isLiveIosSerial(serial);
  const platformAdapter = getDevicePlatformAdapter(undefined, serial);
  const isIosProtectedPath = (path: string) =>
    isIos &&
    (path === "/" ||
      path === "/Apps" ||
      /^\/Apps\/[^/]+$/.test(path) ||
      path === "/CrashReports" ||
      path === "/Media");
  const isIosNoCreateDir = (path: string) => isIos && (path === "/" || path === "/Apps");
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [ctxMenuPos, setCtxMenuPos] = useState<{ left: number; top: number } | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  const treeWrapRef = useRef<HTMLDivElement | null>(null);
  const flatRowsRef = useRef<{ kind: string; entry?: DeviceFileEntry }[]>([]);
  const rowVirtualizerRef = useRef<ReturnType<typeof useVirtualizer<HTMLDivElement, Element>> | null>(
    null
  );
  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState("");
  // 动态测量表格容器宽度以条件渲染列与匹配 colSpan，避免 table-layout: fixed 下 CSS display:none 生成幽灵列
  const [tableWidth, setTableWidth] = useState<number>(() => (hideHeader ? 384 : 600));

  const revealPath = useCallback((path: string) => {
    window.requestAnimationFrame(() => {
      const idx = flatRowsRef.current.findIndex(
        (row) => row.kind === "entry" && row.entry?.path === path
      );
      if (idx >= 0) {
        rowVirtualizerRef.current?.scrollToIndex(idx, { align: "auto" });
      }
    });
  }, []);

  const {
    expandedPaths,
    loadingPaths,
    selectedPath,
    setSelectedPath,
    filterText,
    setFilterText,
    isBusy,
    mkdirParent,
    mkdirName,
    setMkdirName,
    preview,
    isPreviewLoading,
    deleteTarget,
    setDeleteTarget,
    flatRows,
    refreshTarget,
    expandAndLoad,
    toggleExpand,
    collapseAll,
    refreshCurrent,
    handleCopy,
    handlePreview,
    closePreview,
    handleDownload,
    handleOpenInLogcat,
    handleOpenInXlog,
    handleUploadTo,
    openMkdir,
    cancelMkdir,
    handleCreateDir,
    renameTarget,
    renameName,
    setRenameName,
    openRename,
    cancelRename,
    handleRename,
    confirmDelete,
    jumpToPath,
    handleJumpForegroundApp,
  } = useDeviceExplorer({
    t,
    serial,
    visible,
    onFeedback,
    onOpenLogFile,
    onOpenXlogFile,
    onRevealPath: revealPath,
  });

  flatRowsRef.current = flatRows;

  const rowVirtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => treeWrapRef.current,
    estimateSize: () => 25,
    overscan: 12,
  });
  rowVirtualizerRef.current = rowVirtualizer;
  const virtualRows = rowVirtualizer.getVirtualItems();
  const topPad = virtualRows.length > 0 ? virtualRows[0].start : 0;
  const bottomPad =
    virtualRows.length > 0
      ? Math.max(0, rowVirtualizer.getTotalSize() - virtualRows[virtualRows.length - 1].end)
      : 0;

  const selectAndRevealPath = useCallback(
    (path: string) => {
      setSelectedPath(path);
      revealPath(path);
    },
    [setSelectedPath, revealPath]
  );

  // 切换设备或收起停靠面板时自动关闭 Portal 右键菜单与路径编辑态，避免悬浮残留
  useEffect(() => {
    setCtxMenu(null);
    setEditingPath(false);
  }, [serial, visible]);

  // 监听表格容器实际宽度（忽略隐藏态 0 宽），与列显示断点及 colSpan 保持严格同步
  useLayoutEffect(() => {
    const el = treeWrapRef.current;
    if (!el || !visible) return;
    const sync = (w: number) => {
      if (w > 0) setTableWidth(w);
    };
    sync(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const nextW = entries[0]?.contentRect.width ?? el.clientWidth;
      sync(nextW);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [visible]);

  // Portal 右键菜单渲染后按真实宽高夹逼至视口范围内
  useLayoutEffect(() => {
    if (!ctxMenu) {
      setCtxMenuPos(null);
      return;
    }
    const pad = 8;
    const initLeft = Math.max(pad, Math.min(ctxMenu.x, window.innerWidth - 220));
    const initTop = Math.max(pad, Math.min(ctxMenu.y, window.innerHeight - 280));
    const el = ctxMenuRef.current;
    if (!el) {
      setCtxMenuPos({ left: initLeft, top: initTop });
      return;
    }
    const rect = el.getBoundingClientRect();
    const clampedLeft = Math.max(pad, Math.min(ctxMenu.x, window.innerWidth - rect.width - pad));
    const clampedTop = Math.max(pad, Math.min(ctxMenu.y, window.innerHeight - rect.height - pad));
    setCtxMenuPos({ left: clampedLeft, top: clampedTop });
  }, [ctxMenu]);

  // 右键菜单外部点击、Escape 关闭与初始聚焦（非模态面板内独立消费 Esc）
  useEffect(() => {
    if (!ctxMenu) return;
    const raf = window.requestAnimationFrame(() => {
      ctxMenuRef.current
        ?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
        ?.focus({ preventScroll: true });
    });
    const close = (ev: MouseEvent) => {
      if (ctxMenuRef.current?.contains(ev.target as Node)) return;
      setCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      // 存在模态弹窗时让渡 Escape 给顶层弹窗，避免菜单抢占焦点
      if (getModalStackSize() > 0) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setCtxMenu(null);
        treeWrapRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [ctxMenu]);

  const handleCtxMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Tab") {
      e.preventDefault();
      setCtxMenu(null);
      treeWrapRef.current?.focus({ preventScroll: true });
      return;
    }
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
    );
    if (items.length === 0) return;
    const cur = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(cur + 1) % items.length].focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(cur - 1 + items.length) % items.length].focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1].focus();
    } else if (e.key === "Enter" || e.key === " ") {
      if (cur >= 0) {
        e.preventDefault();
        items[cur].click();
      }
    }
  };

  const openOrPreviewFile = (entry: DeviceFileEntry) => {
    if (onOpenStorageFile && serial && isStorageAutoOpenOnDblClick(entry.path, entry.name)) {
      const kind = detectStorageFileKind(entry.path, entry.name);
      if (kind && platformAdapter.supportsStorageKind(kind)) {
        onOpenStorageFile(serial, entry.path, kind);
        return;
      }
    }
    void handlePreview(entry);
  };

  const handleTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const entryRows = flatRows.filter((r) => r.kind === "entry" && r.entry);
    if (entryRows.length === 0) return;
    const curIdx = entryRows.findIndex((r) => r.entry!.path === selectedPath);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = entryRows[Math.min(entryRows.length - 1, curIdx + 1)];
      if (next?.entry) selectAndRevealPath(next.entry.path);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = entryRows[Math.max(0, curIdx <= 0 ? 0 : curIdx - 1)];
      if (prev?.entry) selectAndRevealPath(prev.entry.path);
    } else if (e.key === "ArrowRight" && curIdx >= 0) {
      const entry = entryRows[curIdx].entry!;
      if (isExpandable(entry) && !expandedPaths.has(entry.path)) {
        e.preventDefault();
        toggleExpand(entry);
      }
    } else if (e.key === "ArrowLeft" && curIdx >= 0) {
      const entry = entryRows[curIdx].entry!;
      if (isExpandable(entry) && expandedPaths.has(entry.path)) {
        e.preventDefault();
        toggleExpand(entry);
      } else {
        const parent = getParentPath(entry.path);
        // 仅当父节点存在于当前展开树中时才上移选区，避免 pinnedRoots 顶层节点按 ArrowLeft 丢失高亮
        if (parent && parent !== "/" && entryRows.some((r) => r.entry?.path === parent)) {
          e.preventDefault();
          selectAndRevealPath(parent);
        }
      }
    } else if (e.key === "Enter" && curIdx >= 0) {
      e.preventDefault();
      const entry = entryRows[curIdx].entry!;
      if (isExpandable(entry)) {
        toggleExpand(entry);
      } else {
        openOrPreviewFile(entry);
      }
    } else if (
      e.key === "F2" &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      curIdx >= 0
    ) {
      const entry = entryRows[curIdx].entry!;
      if (entry.path !== "/" && !isIosProtectedPath(entry.path)) {
        e.preventDefault();
        e.stopPropagation();
        openRename(entry);
      }
    } else if (
      (e.metaKey || e.ctrlKey) &&
      !e.altKey &&
      !e.shiftKey &&
      e.key.toLowerCase() === "l"
    ) {
      e.preventDefault();
      e.stopPropagation();
      setPathDraft(selectedPath);
      setEditingPath(true);
    }
  };

  const showModifiedCol = tableWidth > 320;
  const visibleColCount = 2 + (showModifiedCol ? 1 : 0);

  return (
    <div className="adb-explorer-root">
      {/* 极简单行工具栏（对齐 Android Studio Device Explorer） */}
      <div className="adb-tree-toolbar">
        {!hideHeader && (
          <span className="settings-page-title" style={{ marginBottom: 0 }}>
            {t.adbToolsNavExplorer}
          </span>
        )}

        <div className={`adb-tree-toolbar-actions ${hideHeader ? "fill" : ""}`}>
          <div className={`adb-explorer-filter-wrap ${hideHeader ? "fill" : ""}`}>
            <Search size={12} strokeWidth={1.5} className="settings-search-icon" aria-hidden="true" />
            <input
              type="text"
              className="ij-input settings-search-input"
              style={{ height: 24, fontSize: 11.5 }}
              placeholder={t.explorerFilterTreePlaceholder}
              aria-label={t.explorerFilterTreePlaceholder}
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="icon-btn"
            title={t.refresh}
            aria-label={t.refresh}
            disabled={loadingPaths.has(refreshTarget)}
            onClick={refreshCurrent}
          >
            <RefreshCw
              size={13}
              strokeWidth={1.5}
              className={loadingPaths.size > 0 ? "spin-icon" : undefined}
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t.explorerCollapseAllTip}
            aria-label={t.explorerCollapseAllTip}
            onClick={collapseAll}
          >
            <ChevronsDownUp size={13} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* 快捷路径跳转芯片 */}
      <div className="adb-explorer-quick-jumps" aria-label={t.explorerQuickJumpLabel}>
        {isIos ? (
          [
            { path: "/CrashReports", label: t.explorerIosQuickCrash },
            { path: "/Apps", label: t.explorerIosQuickApps },
            { path: "/Media", label: t.explorerIosQuickMedia },
          ].map((item) => (
            <button
              key={item.path}
              type="button"
              className="adb-quick-chip"
              disabled={!serial}
              title={item.path}
              onClick={() => void jumpToPath(item.path)}
            >
              {item.label}
            </button>
          ))
        ) : (
          <>
            {["/sdcard", "/sdcard/Download", "/data/local/tmp"].map((quickPath) => (
              <button
                key={quickPath}
                type="button"
                className="adb-quick-chip mono"
                disabled={!serial}
                onClick={() => void jumpToPath(quickPath)}
              >
                {quickPath}
              </button>
            ))}
            <button
              type="button"
              className="adb-quick-chip"
              disabled={!serial}
              onClick={() => void handleJumpForegroundApp()}
            >
              <Crosshair size={10} strokeWidth={1.6} aria-hidden="true" />
              <span>{t.explorerQuickFgApp}</span>
            </button>
          </>
        )}
      </div>

      {/* 内联新建文件夹输入条（两行布局避免深层路径撑爆停靠面板） */}
      {mkdirParent && (
        <div className="adb-explorer-mkdir-bar">
          <div
            className="mono adb-explorer-meta adb-explorer-mkdir-path"
            title={mkdirParent === "/" ? "/" : `${mkdirParent}/`}
          >
            {mkdirParent === "/" ? "/" : `${mkdirParent}/`}
          </div>
          <div className="adb-explorer-mkdir-row">
            <input
              type="text"
              autoFocus
              className="ij-input mono"
              style={{ flex: 1, minWidth: 0, height: 24, fontSize: 11.5 }}
              placeholder={t.explorerMkdirPlaceholder}
              aria-label={t.explorerMkdirPlaceholder}
              value={mkdirName}
              onChange={(e) => setMkdirName(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleCreateDir();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelMkdir();
                  treeWrapRef.current?.focus({ preventScroll: true });
                }
              }}
            />
            <button
              type="button"
              className="ij-btn primary"
              style={{ height: 24, fontSize: 11, padding: "0 10px", flexShrink: 0 }}
              disabled={!mkdirName.trim() || isBusy}
              onClick={() => void handleCreateDir()}
            >
              {t.explorerMkdirCreate}
            </button>
            <button
              type="button"
              className="ij-btn"
              style={{ height: 24, fontSize: 11, padding: "0 8px", flexShrink: 0 }}
              onClick={() => {
                cancelMkdir();
                treeWrapRef.current?.focus({ preventScroll: true });
              }}
            >
              {t.cancel}
            </button>
          </div>
        </div>
      )}

      {renameTarget && (
        <div className="adb-explorer-mkdir-bar">
          <div className="mono adb-explorer-meta adb-explorer-mkdir-path" title={renameTarget.path}>
            {renameTarget.path}
          </div>
          <div className="adb-explorer-mkdir-row">
            <input
              type="text"
              autoFocus
              className="ij-input mono"
              style={{ flex: 1, minWidth: 0, height: 24, fontSize: 11.5 }}
              placeholder={t.explorerRenamePlaceholder}
              aria-label={t.explorerRenamePlaceholder}
              value={renameName}
              onChange={(e) => setRenameName(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleRename();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelRename();
                  treeWrapRef.current?.focus({ preventScroll: true });
                }
              }}
            />
            <button
              type="button"
              className="ij-btn primary"
              style={{ height: 24, fontSize: 11, padding: "0 10px", flexShrink: 0 }}
              disabled={!renameName.trim() || isBusy}
              onClick={() => void handleRename()}
            >
              {t.explorerRenameConfirm}
            </button>
            <button
              type="button"
              className="ij-btn"
              style={{ height: 24, fontSize: 11, padding: "0 8px", flexShrink: 0 }}
              onClick={() => {
                cancelRename();
                treeWrapRef.current?.focus({ preventScroll: true });
              }}
            >
              {t.cancel}
            </button>
          </div>
        </div>
      )}

      {/* 核心 TreeTable */}
      <div
        ref={treeWrapRef}
        className="adb-tree-wrap"
        tabIndex={0}
        onKeyDown={handleTreeKeyDown}
      >
        <table className="adb-explorer-table" role="treegrid" aria-label={t.adbToolsNavExplorer}>
          <thead>
            <tr>
              <th>{t.explorerColName}</th>
              {showModifiedCol && (
                <th className="adb-explorer-col-modified" style={{ width: 124 }}>
                  {t.explorerColModified}
                </th>
              )}
              <th style={{ width: 72, textAlign: "right" }}>{t.explorerColSize}</th>
            </tr>
          </thead>
          <tbody>
            {flatRows.length === 0 ? (
              <tr>
                <td colSpan={visibleColCount} className="adb-tools-empty">
                  {loadingPaths.has("/") ? t.explorerLoadingNode : t.explorerEmptyTree}
                </td>
              </tr>
            ) : (
              <>
                {topPad > 0 && (
                  <tr aria-hidden="true">
                    <td
                      colSpan={visibleColCount}
                      style={{ height: topPad, padding: 0, border: "none" }}
                    />
                  </tr>
                )}
                {virtualRows.map((vRow) => {
                  const row = flatRows[vRow.index];
                  if (!row) return null;
                  if (row.kind === "status") {
                    return (
                      <tr
                        key={row.key}
                        data-index={vRow.index}
                        ref={rowVirtualizer.measureElement}
                        className="adb-tree-status-row"
                      >
                        <td colSpan={visibleColCount}>
                          <div
                            className={`adb-tree-status ${row.isError ? "error" : ""}`}
                            style={{ paddingLeft: 10 + row.depth * 16 + 16 }}
                          >
                            {row.statusText}
                          </div>
                        </td>
                      </tr>
                    );
                  }
                  const entry = row.entry!;
                  const canExpand = isExpandable(entry);
                  const expanded = expandedPaths.has(entry.path);
                  const isLoadingNode = loadingPaths.has(entry.path);
                  const isSelected = selectedPath === entry.path;

                  return (
                    <tr
                      key={row.key}
                      data-index={vRow.index}
                      ref={rowVirtualizer.measureElement}
                      role="row"
                      data-tree-path={entry.path}
                      aria-level={row.depth + 1}
                      aria-expanded={canExpand ? expanded : undefined}
                      aria-selected={isSelected}
                      className={`adb-explorer-row ${isSelected ? "selected" : ""}`}
                      onClick={() => setSelectedPath(entry.path)}
                      onDoubleClick={() => {
                        setSelectedPath(entry.path);
                        if (canExpand) {
                          toggleExpand(entry);
                        } else {
                          openOrPreviewFile(entry);
                        }
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setSelectedPath(entry.path);
                        setCtxMenu({ x: e.clientX, y: e.clientY, entry });
                      }}
                    >
                      <td>
                        <div
                          className="adb-tree-name-cell"
                          style={{ paddingLeft: 4 + row.depth * 16 }}
                        >
                          {canExpand ? (
                            <button
                              type="button"
                              className="adb-tree-chevron"
                              tabIndex={-1}
                              aria-label={entry.name}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedPath(entry.path);
                                toggleExpand(entry);
                              }}
                            >
                              {isLoadingNode ? (
                                <Loader2 size={11} className="spin-icon" aria-hidden="true" />
                              ) : expanded ? (
                                <ChevronDown size={13} strokeWidth={1.6} aria-hidden="true" />
                              ) : (
                                <ChevronRight size={13} strokeWidth={1.6} aria-hidden="true" />
                              )}
                            </button>
                          ) : (
                            <span className="adb-tree-chevron-spacer" />
                          )}
                          {renderEntryIcon(entry)}
                          <span
                            className="mono adb-explorer-name"
                            title={
                              [
                                entry.linkTarget
                                  ? `${entry.path} → ${entry.linkTarget}`
                                  : entry.path,
                                entry.permissions,
                                entry.modified || "",
                                entry.isDir || entry.isSymlink ? "" : formatBytes(entry.size),
                              ]
                                .filter(Boolean)
                                .join("  ·  ")
                            }
                          >
                            {entry.name}
                            {entry.linkTarget && (
                              <span className="adb-explorer-symlink"> → {entry.linkTarget}</span>
                            )}
                          </span>
                        </div>
                      </td>
                      {showModifiedCol && (
                        <td
                          className="mono adb-explorer-meta adb-explorer-col-modified"
                          title={entry.modified || undefined}
                        >
                          {entry.modified || "-"}
                        </td>
                      )}
                      <td className="mono adb-explorer-meta" style={{ textAlign: "right" }}>
                        {entry.isDir || entry.isSymlink ? "" : formatBytes(entry.size)}
                      </td>
                    </tr>
                  );
                })}
                {bottomPad > 0 && (
                  <tr aria-hidden="true">
                    <td
                      colSpan={visibleColCount}
                      style={{ height: bottomPad, padding: 0, border: "none" }}
                    />
                  </tr>
                )}
              </>
            )}
          </tbody>
        </table>
      </div>

      {/* 底部当前选中路径条（点击路径可编辑跳转，右侧图标一键复制） */}
      <div className="adb-tree-path-bar mono">
        {editingPath ? (
          <>
            <input
              type="text"
              autoFocus
              className="ij-input mono"
              style={{ flex: 1, minWidth: 0, height: 22, fontSize: 11 }}
              aria-label={t.explorerPathEditHint}
              value={pathDraft}
              onChange={(e) => setPathDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  const target = pathDraft.trim();
                  setEditingPath(false);
                  if (target) void jumpToPath(target);
                  treeWrapRef.current?.focus({ preventScroll: true });
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setEditingPath(false);
                  treeWrapRef.current?.focus({ preventScroll: true });
                }
              }}
            />
            <button
              type="button"
              className="ij-btn primary"
              style={{ height: 22, fontSize: 10.5, padding: "0 8px", flexShrink: 0 }}
              onClick={() => {
                const target = pathDraft.trim();
                setEditingPath(false);
                if (target) void jumpToPath(target);
                treeWrapRef.current?.focus({ preventScroll: true });
              }}
            >
              {t.explorerPathJumpBtn}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="adb-tree-path-btn"
              title={t.explorerPathEditHint}
              onClick={() => {
                setPathDraft(selectedPath);
                setEditingPath(true);
              }}
            >
              {selectedPath}
            </button>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 20, height: 20, flexShrink: 0 }}
              title={t.explorerCopyPathTip}
              aria-label={t.explorerCopyPathTip}
              onClick={() => void handleCopy(selectedPath)}
            >
              <Copy size={11} strokeWidth={1.5} aria-hidden="true" />
            </button>
          </>
        )}
      </div>

      {/* 内置受限文本预览区 */}
      {(preview || isPreviewLoading) && (
        <div className="adb-explorer-preview">
          <div className="adb-explorer-preview-header">
            <span className="mono adb-explorer-preview-title" title={preview?.path}>
              {t.explorerPreviewTitle}: {preview?.path ?? "..."}
              {preview?.truncated && (
                <span className="adb-tools-badge" style={{ marginLeft: 6 }}>
                  {t.explorerPreviewTruncated}
                </span>
              )}
            </span>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              {preview && !preview.isBinary && (
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 22, height: 22 }}
                  title={t.copyContent}
                  aria-label={t.copyContent}
                  onClick={() => void handleCopy(preview.content)}
                >
                  <Copy size={12} strokeWidth={1.5} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                className="icon-btn"
                style={{ width: 22, height: 22 }}
                title={t.close}
                aria-label={t.close}
                onClick={closePreview}
              >
                <X size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>
          </div>
          {isPreviewLoading ? (
            <div className="adb-tools-empty">{t.explorerLoadingNode}</div>
          ) : preview?.isBinary ? (
            <div className="adb-tools-empty">{t.explorerPreviewBinary}</div>
          ) : (
            <pre className="adb-explorer-preview-body mono">{preview?.content ?? ""}</pre>
          )}
        </div>
      )}

      {/* 右键上下文菜单：通过 Portal 挂载到 document.body，避开 .modal-card transform/overflow 裁切 */}
      {ctxMenu &&
        createPortal(
          (() => {
            const entry = ctxMenu.entry;
            const canExp = isExpandable(entry);
            const isFileLike = !entry.isDir;
            const left =
              ctxMenuPos?.left ?? Math.max(8, Math.min(ctxMenu.x, window.innerWidth - 220));
            const top =
              ctxMenuPos?.top ?? Math.max(8, Math.min(ctxMenu.y, window.innerHeight - 280));
            return (
              <div
                ref={ctxMenuRef}
                role="menu"
                tabIndex={-1}
                className="popup-menu adb-explorer-ctx-menu"
                style={{ left, top }}
                onMouseDown={(e) => e.stopPropagation()}
                onKeyDown={handleCtxMenuKeyDown}
              >
                {canExp && (
                  <>
                    <div
                      role="menuitem"
                      tabIndex={-1}
                      className="popup-item"
                      onClick={() => {
                        setCtxMenu(null);
                        expandAndLoad(entry.path);
                      }}
                    >
                      {t.refresh}
                    </div>
                    {!isIosNoCreateDir(entry.path) && (
                      <>
                        <div
                          role="menuitem"
                          tabIndex={-1}
                          className="popup-item"
                          onClick={() => {
                            setCtxMenu(null);
                            void handleUploadTo(entry.path);
                          }}
                        >
                          {t.explorerUploadHere}
                        </div>
                        <div
                          role="menuitem"
                          tabIndex={-1}
                          className="popup-item"
                          onClick={() => {
                            setCtxMenu(null);
                            openMkdir(entry.path);
                          }}
                        >
                          {t.explorerNewFolderHere}
                        </div>
                      </>
                    )}
                    <div role="separator" className="popup-divider" />
                  </>
                )}

                {isFileLike && (
                  <>
                    <div
                      role="menuitem"
                      tabIndex={-1}
                      className="popup-item"
                      onClick={() => {
                        setCtxMenu(null);
                        void handlePreview(entry);
                      }}
                    >
                      {t.explorerPreviewTip}
                    </div>
                    {isLogFile(entry.name) && (
                      <div
                        role="menuitem"
                        tabIndex={-1}
                        className="popup-item"
                        onClick={() => {
                          setCtxMenu(null);
                          void handleOpenInLogcat(entry);
                        }}
                      >
                        {t.explorerOpenLogTip}
                      </div>
                    )}
                    {isXlogFile(entry.name) && (
                      <div
                        role="menuitem"
                        tabIndex={-1}
                        className="popup-item"
                        onClick={() => {
                          setCtxMenu(null);
                          void handleOpenInXlog(entry);
                        }}
                      >
                        {t.explorerOpenXlogTip}
                      </div>
                    )}
                    {onOpenStorageFile &&
                      (() => {
                        const sKind = detectStorageFileKind(entry.path, entry.name);
                        if (!sKind || !platformAdapter.supportsStorageKind(sKind)) return null;
                        return (
                          <div
                            role="menuitem"
                            tabIndex={-1}
                            className="popup-item"
                            onClick={() => {
                              setCtxMenu(null);
                              if (serial) onOpenStorageFile(serial, entry.path, sKind);
                            }}
                          >
                            {t.explorerOpenStorageTip}
                          </div>
                        );
                      })()}
                    <div role="separator" className="popup-divider" />
                  </>
                )}

                {!isIosNoCreateDir(entry.path) && (
                  <div
                    role="menuitem"
                    tabIndex={-1}
                    className="popup-item"
                    onClick={() => {
                      setCtxMenu(null);
                      void handleDownload(entry);
                    }}
                  >
                    {t.explorerDownloadTip}
                  </div>
                )}
                <div
                  role="menuitem"
                  tabIndex={-1}
                  className="popup-item"
                  onClick={() => {
                    setCtxMenu(null);
                    void handleCopy(entry.path);
                  }}
                >
                  {t.explorerCopyPathTip}
                </div>
                {entry.path !== "/" && !isIosProtectedPath(entry.path) && (
                  <>
                    <div role="separator" className="popup-divider" />
                    <div
                      role="menuitem"
                      tabIndex={-1}
                      className="popup-item"
                      onClick={() => {
                        setCtxMenu(null);
                        openRename(entry);
                      }}
                    >
                      {t.explorerCtxRename}
                    </div>
                    <div
                      role="menuitem"
                      tabIndex={-1}
                      className="popup-item danger"
                      onClick={() => {
                        setCtxMenu(null);
                        setDeleteTarget(entry);
                      }}
                    >
                      {t.explorerDeleteTip}
                    </div>
                  </>
                )}
              </div>
            );
          })(),
          document.body
        )}

      {deleteTarget && (
        <ConfirmModal
          title={t.explorerDeleteTitle}
          message={t.explorerDeleteMsg(deleteTarget.path)}
          confirmLabel={t.explorerDeleteTip}
          cancelLabel={t.cancel}
          danger
          onCancel={() => setDeleteTarget(null)}
          onConfirm={confirmDelete}
        />
      )}
    </div>
  );
};
