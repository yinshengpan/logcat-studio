/**
 * @file 应用顶部标签栏与全局控制工具栏组件（AppTopBar）
 * 管理标签页切换、拖拽排序、内联重命名、中键/按钮关闭、macOS 窗口拖拽区域以及右侧全局工具窗口入口。
 */
import React, { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import {
  BookOpen,
  CircleArrowUp,
  Database,
  FileKey2,
  FolderTree,
  Languages,
  Link2,
  Moon,
  PackageSearch,
  Plus,
  Radio,
  Settings,
  Sun,
  Wrench,
  X,
} from "lucide-react";
import { openExternalUrl } from "../api/tauri";
import type { I18nMessages } from "../i18n";
import type { AppSettings, LogcatTab, PaneState } from "../types";
import { IS_MAC } from "../utils/hostPlatform";
import { collectPaneIds } from "../utils/splitTree";
import { GITHUB_REPO_URL } from "../utils/updateCheck";
import { TabRecordingDot, TabTitleLabel } from "./AppStatusBar";
import { GitHubIcon } from "./Icons";

/** 右侧工具窗口启动器种类 */
export type TopBarToolKind = "adb" | "xlog" | "storage" | "apk" | "proxy";

/** AppTopBar 组件属性 */
export interface AppTopBarProps {
  t: I18nMessages;
  tabs: LogcatTab[];
  activeTab: LogcatTab | undefined;
  activePane: PaneState | undefined;
  editingTabId: string | null;
  editingTabTitle: string;
  draggingTabId: string | null;
  dragOverTabId: string | null;
  draggingTabIdRef: MutableRefObject<string | null>;
  timelineSyncEnabled: boolean;
  hasRunningBugreport: boolean;
  resolvedLang: "en" | "zh";
  resolvedTheme: "dark" | "light";
  themeModeLabel: string;
  hasNewVersion: boolean;
  showExplorerDock: boolean;
  closeTabTooltip: string;
  newTabTooltip: string;
  settingsTooltip: string;
  getTabFallbackTitle: (tab: LogcatTab) => string;
  getTabDisplayTitle: (tab: LogcatTab) => string;
  setActiveTabId: (id: string) => void;
  setTabs: Dispatch<SetStateAction<LogcatTab[]>>;
  setEditingTabId: (id: string | null) => void;
  setEditingTabTitle: (title: string) => void;
  setDraggingTabId: (id: string | null) => void;
  setDragOverTabId: (id: string | null) => void;
  setTabCtxMenu: (menu: { x: number; y: number; tabId: string } | null) => void;
  closeTab: (tabId: string) => void;
  createNewTab: () => void;
  setTimelineSyncEnabled: Dispatch<SetStateAction<boolean>>;
  launchTool: (kind: TopBarToolKind, pane: PaneState | undefined) => void;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
  handleOpenSettings: () => void;
  setShowGuideModal: (open: boolean) => void;
  runUpdateCheck: (silent: boolean) => Promise<void>;
  handleToggleExplorerDock: () => void;
}

/** 渲染顶部标签栏及右侧全局操作按钮组（保留 macOS 专属拖拽区与双击窗口缩放语义）。 */
export const AppTopBar: React.FC<AppTopBarProps> = ({
  t,
  tabs,
  activeTab,
  activePane,
  editingTabId,
  editingTabTitle,
  draggingTabId,
  dragOverTabId,
  draggingTabIdRef,
  timelineSyncEnabled,
  hasRunningBugreport,
  resolvedLang,
  resolvedTheme,
  themeModeLabel,
  hasNewVersion,
  showExplorerDock,
  closeTabTooltip,
  newTabTooltip,
  settingsTooltip,
  getTabFallbackTitle,
  getTabDisplayTitle,
  setActiveTabId,
  setTabs,
  setEditingTabId,
  setEditingTabTitle,
  setDraggingTabId,
  setDragOverTabId,
  setTabCtxMenu,
  closeTab,
  createNewTab,
  setTimelineSyncEnabled,
  launchTool,
  setSettings,
  handleOpenSettings,
  setShowGuideModal,
  runUpdateCheck,
  handleToggleExplorerDock,
}) => {
  const tabsScrollRef = useRef<HTMLDivElement>(null);
  const cancelRenameRef = useRef(false);
  const dragFromIdx = draggingTabId ? tabs.findIndex((x) => x.id === draggingTabId) : -1;

  useEffect(() => {
    tabsScrollRef.current
      ?.querySelector<HTMLElement>(".tab-item.active")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab?.id]);

  return (
  /* 顶部标签栏（在 macOS 上仅空白占位区域挂载拖拽属性，避免 WKWebView 拦截标签页拖拽排序） */
  <div className={`app-tabbar ${IS_MAC ? "is-macos" : ""}`}>
    {IS_MAC && (
      <div className="tabbar-drag-region tabbar-traffic-spacer" data-tauri-drag-region="" />
    )}
    <div ref={tabsScrollRef} className="tabs-scroll" role="tablist">
      {tabs.map((tab, tabIdx) => {
        const isActive = tab.id === activeTab?.id;
        const paneIds = collectPaneIds(tab.root);
        const firstPaneId = paneIds[0];
        const fallbackLabel = getTabFallbackTitle(tab);
        return (
          <div
            key={tab.id}
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            className={`tab-item ${isActive ? "active" : ""}`}
            draggable={editingTabId !== tab.id}
            style={
              draggingTabId === tab.id
                ? { opacity: 0.5 }
                : dragOverTabId === tab.id && draggingTabId && draggingTabId !== tab.id
                  ? {
                      boxShadow:
                        dragFromIdx >= 0 && dragFromIdx < tabIdx
                          ? "inset -2px 0 0 var(--accent)"
                          : "inset 2px 0 0 var(--accent)",
                    }
                  : undefined
            }
            onClick={() => setActiveTabId(tab.id)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget || e.nativeEvent.isComposing || e.keyCode === 229) {
                return;
              }
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setActiveTabId(tab.id);
                return;
              }
              let nextIdx = -1;
              if (e.key === "ArrowRight") nextIdx = (tabIdx + 1) % tabs.length;
              else if (e.key === "ArrowLeft") nextIdx = (tabIdx - 1 + tabs.length) % tabs.length;
              else if (e.key === "Home") nextIdx = 0;
              else if (e.key === "End") nextIdx = tabs.length - 1;
              if (nextIdx >= 0 && tabs[nextIdx]) {
                e.preventDefault();
                const nextTab = tabs[nextIdx];
                setActiveTabId(nextTab.id);
                const tablist = e.currentTarget.parentElement;
                window.requestAnimationFrame(() => {
                  const nodes = tablist?.querySelectorAll<HTMLElement>('[role="tab"]');
                  nodes?.[nextIdx]?.focus({ preventScroll: true });
                });
              }
            }}
            onMouseDown={(e) => {
              if (e.button === 1) e.preventDefault();
            }}
            onAuxClick={(e) => {
              // 鼠标中键点击关闭标签页（保留至少 1 个标签页）
              if (e.button === 1) {
                e.preventDefault();
                e.stopPropagation();
                closeTab(tab.id);
              }
            }}
            onDragStart={(e) => {
              if (editingTabId === tab.id) {
                e.preventDefault();
                return;
              }
              draggingTabIdRef.current = tab.id;
              setDraggingTabId(tab.id);
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", tab.id);
            }}
            onDragOver={(e) => {
              if (!draggingTabIdRef.current) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (dragOverTabId !== tab.id) setDragOverTabId(tab.id);
            }}
            onDragLeave={() => {
              if (dragOverTabId === tab.id) setDragOverTabId(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              const fromId = draggingTabIdRef.current || e.dataTransfer.getData("text/plain");
              draggingTabIdRef.current = null;
              setDraggingTabId(null);
              setDragOverTabId(null);
              if (!fromId || fromId === tab.id) return;
              setTabs((prev) => {
                const fromIdx = prev.findIndex((x) => x.id === fromId);
                const toIdx = prev.findIndex((x) => x.id === tab.id);
                if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return prev;
                const next = [...prev];
                const [moved] = next.splice(fromIdx, 1);
                next.splice(toIdx, 0, moved);
                return next;
              });
            }}
            onDragEnd={() => {
              draggingTabIdRef.current = null;
              setDraggingTabId(null);
              setDragOverTabId(null);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setTabCtxMenu({ x: e.clientX, y: e.clientY, tabId: tab.id });
            }}
            onDoubleClick={() => {
              setEditingTabId(tab.id);
              setEditingTabTitle(getTabDisplayTitle(tab));
            }}
          >
            {editingTabId === tab.id ? (
              <input
                className="ij-input"
                style={{ height: 20, width: 120, padding: "0 4px" }}
                aria-label={t.tabCtxRename}
                autoFocus
                value={editingTabTitle}
                onFocus={(e) => {
                  cancelRenameRef.current = false;
                  e.currentTarget.select();
                }}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                onChange={(e) => setEditingTabTitle(e.target.value)}
                onBlur={() => {
                  if (cancelRenameRef.current) {
                    cancelRenameRef.current = false;
                    return;
                  }
                  const trimmed = editingTabTitle.trim();
                  if (trimmed) {
                    setTabs((prev) =>
                      prev.map((item) =>
                        item.id === tab.id
                          ? { ...item, title: trimmed, customTitle: true }
                          : item
                      )
                    );
                  } else {
                    setTabs((prev) =>
                      prev.map((item) =>
                        item.id === tab.id ? { ...item, customTitle: false } : item
                      )
                    );
                  }
                  setEditingTabId(null);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    e.stopPropagation();
                    (e.target as HTMLInputElement).blur();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    cancelRenameRef.current = true;
                    setEditingTabId(null);
                  }
                }}
              />
            ) : (
              <>
                <TabRecordingDot paneIds={paneIds} title={t.stopRecordScreen} />
                <TabTitleLabel
                  paneId={firstPaneId}
                  customTitle={tab.customTitle}
                  fallbackTitle={fallbackLabel}
                />
              </>
            )}
            {tabs.length > 1 && (
              <button
                type="button"
                className="tab-close"
                title={closeTabTooltip}
                aria-label={closeTabTooltip}
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(tab.id);
                }}
              >
                <X size={12} />
              </button>
            )}
          </div>
        );
      })}
      {/* 顶栏剩余空白区单独挂载拖拽属性并撑满高度；非 macOS 下双击空白处新建标签页（macOS 保留原生双击缩放窗口语义） */}
      <div
        style={{ flex: 1, height: "100%", alignSelf: "stretch", minWidth: IS_MAC ? 0 : 16 }}
        {...(!IS_MAC ? { onDoubleClick: () => createNewTab() } : {})}
        {...(IS_MAC ? { "data-tauri-drag-region": "" } : {})}
      />
    </div>

    <button
      type="button"
      className="icon-btn"
      title={newTabTooltip}
      aria-label={newTabTooltip}
      onClick={() => createNewTab()}
    >
      <Plus size={15} aria-hidden="true" />
    </button>

    {/* macOS 下在滚动区外固定保留一段拖拽区，避免标签页溢出滚动后无处可拖 */}
    {IS_MAC && (
      <div className="tabbar-drag-region tabbar-drag-handle" data-tauri-drag-region="" />
    )}

    {/* 右侧全局控制按钮组（时间轴联动、使用指南、语言、主题、设置） */}
    <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
      {/* 仅当前标签页存在多个分屏窗格时展示时间轴同步开关 */}
      {activeTab && collectPaneIds(activeTab.root).length > 1 && (
        <button
          type="button"
          className={`ij-btn ${timelineSyncEnabled ? "primary" : ""}`}
          style={{
            height: 24,
            fontSize: 11,
            padding: "0 8px",
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
          }}
          title={t.timelineSyncTitle}
          onClick={() => setTimelineSyncEnabled((v) => !v)}
        >
          <Link2 size={13} />
          <span>{t.timelineSyncLabel}</span>
        </button>
      )}
      <button
        type="button"
        className="icon-btn"
        style={{ position: "relative" }}
        title={
          hasRunningBugreport ? t.adbToolsBugreportToolbarRunningTip : t.adbToolsBtnTitle
        }
        aria-label={
          hasRunningBugreport ? t.adbToolsBugreportToolbarRunningTip : t.adbToolsBtnTitle
        }
        onClick={() => launchTool("adb", activePane)}
      >
        <Wrench size={14} strokeWidth={1.5} aria-hidden="true" />
        {hasRunningBugreport && (
          <span className="adb-tools-running-dot" aria-hidden="true" />
        )}
      </button>

      <button
        type="button"
        className="icon-btn"
        title={t.xlogBtnTitle}
        aria-label={t.xlogBtnTitle}
        onClick={() => launchTool("xlog", activePane)}
      >
        <FileKey2 size={14} strokeWidth={1.5} aria-hidden="true" />
      </button>

      <button
        type="button"
        className="icon-btn"
        title={t.storageBtnTitle}
        aria-label={t.storageBtnTitle}
        onClick={() => launchTool("storage", activePane)}
      >
        <Database size={14} strokeWidth={1.5} aria-hidden="true" />
      </button>

      <button
        type="button"
        className="icon-btn"
        title={t.apkInspectorBtnTitle}
        aria-label={t.apkInspectorBtnTitle}
        onClick={() => launchTool("apk", activePane)}
      >
        <PackageSearch size={14} strokeWidth={1.5} aria-hidden="true" />
      </button>

      <button
        type="button"
        className="icon-btn"
        title={t.proxyBtnTitle}
        aria-label={t.proxyBtnTitle}
        onClick={() => launchTool("proxy", activePane)}
      >
        <Radio size={14} strokeWidth={1.5} aria-hidden="true" />
      </button>

      <div className="tabbar-sep" aria-hidden="true" />

      <button
        type="button"
        className="icon-btn"
        title={t.langToggleTitle}
        aria-label={t.langToggleTitle}
        onClick={() =>
          setSettings((s) => ({
            ...s,
            language: resolvedLang === "zh" ? "en" : "zh",
          }))
        }
      >
        <Languages size={14} aria-hidden="true" />
      </button>

      <button
        type="button"
        className="icon-btn"
        title={t.themeToggleTitle(themeModeLabel)}
        aria-label={t.themeToggleTitle(themeModeLabel)}
        onClick={() =>
          setSettings((s) => ({
            ...s,
            themeMode:
              s.themeMode === "system"
                ? "dark"
                : s.themeMode === "dark"
                  ? "light"
                  : "system",
          }))
        }
      >
        {resolvedTheme === "dark" ? (
          <Moon size={14} aria-hidden="true" />
        ) : (
          <Sun size={14} aria-hidden="true" />
        )}
      </button>

      <button
        type="button"
        className="icon-btn"
        title={settingsTooltip}
        aria-label={settingsTooltip}
        onClick={handleOpenSettings}
      >
        <Settings size={14} aria-hidden="true" />
      </button>

      <div className="tabbar-sep" aria-hidden="true" />

      <button
        type="button"
        className="icon-btn"
        title={t.guideBtnTitle}
        aria-label={t.guideBtnTitle}
        onClick={() => setShowGuideModal(true)}
      >
        <BookOpen size={14} aria-hidden="true" />
      </button>

      <button
        type="button"
        className="icon-btn"
        title={t.updateBtnTitle}
        aria-label={t.updateBtnTitle}
        onClick={() => void runUpdateCheck(false)}
      >
        <CircleArrowUp
          size={14}
          aria-hidden="true"
          style={hasNewVersion ? { color: "var(--accent)" } : undefined}
        />
      </button>

      <button
        type="button"
        className="icon-btn"
        title={t.githubBtnTitle}
        aria-label={t.githubBtnTitle}
        onClick={() => void openExternalUrl(GITHUB_REPO_URL).catch(() => {})}
      >
        <GitHubIcon size={14} />
      </button>

      <div className="tabbar-sep" aria-hidden="true" />

      <button
        type="button"
        className={`icon-btn ${showExplorerDock ? "active" : ""}`}
        title={t.explorerBtnTitle}
        aria-label={t.explorerBtnTitle}
        aria-pressed={showExplorerDock}
        onClick={handleToggleExplorerDock}
      >
        <FolderTree size={14} strokeWidth={1.5} aria-hidden="true" />
      </button>
    </div>
    {IS_MAC && (
      <div className="tabbar-drag-region tabbar-right-pad" data-tauri-drag-region="" />
    )}
  </div>
  );
};
