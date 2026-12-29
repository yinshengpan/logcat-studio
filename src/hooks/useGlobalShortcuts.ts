/**
 * @file 应用级全局快捷键 Hook（macOS Cmd / Windows·Linux Ctrl）。
 * 统一隔离模态框与标签重命名态，支持 Escape 关闭业务弹窗、新建/关闭、查找带入选区、清屏、分屏、缩放与设置。
 */
import { useEffect } from "react";
import type { AppSettings, LogcatTab, PaneState, ShortcutActionId } from "../types";
import { emitAppEvent } from "../utils/appEvents";
import { isBrowserDefaultShortcut, matchesShortcut } from "../utils/keymap";
import { IS_MAC } from "../utils/hostPlatform";
import { collectPaneIds } from "../utils/splitTree";

export interface UseGlobalShortcutsParams {
  keymap: Record<ShortcutActionId, string>;
  hasOpenModal: boolean;
  onCloseAllModals: () => void;
  editingTabId: string | null;
  tabs: LogcatTab[];
  activeTab: LogcatTab | undefined;
  activePane: PaneState | undefined;
  setActiveTabId: (id: string) => void;
  setSettings: React.Dispatch<React.SetStateAction<AppSettings>>;
  createNewTab: () => void;
  closeTab: (tabId: string) => void;
  closeSplitPane: (tabId: string, paneId: string) => void;
  splitPane: (tabId: string, paneId: string, dir: "horizontal" | "vertical") => void;
  updatePane: (paneId: string, patch: Partial<PaneState>) => void;
  onOpenSettings: () => void;
  onReopenClosedTab?: () => void;
  showExplorerDock?: boolean;
  onCloseExplorerDock?: () => void;
  onCycleSplitPane?: (delta: 1 | -1) => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

export function useGlobalShortcuts({
  keymap,
  hasOpenModal,
  onCloseAllModals,
  editingTabId,
  tabs,
  activeTab,
  activePane,
  setActiveTabId,
  setSettings,
  createNewTab,
  closeTab,
  closeSplitPane,
  splitPane,
  updatePane,
  onOpenSettings,
  onReopenClosedTab,
  showExplorerDock = false,
  onCloseExplorerDock,
  onCycleSplitPane,
}: UseGlobalShortcutsParams): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // 在拦截浏览器默认键之前先保存上游是否已 preventDefault，避免误吞已合法绑定的自定义快捷键
      const alreadyPrevented = e.defaultPrevented;
      // 在弹窗/重命名早退守卫之前统一拦截 WebView2 / 浏览器默认刷新、打印、查找与光标浏览快捷键；
      // 主界面未打开弹窗/重命名时仅阻止默认行为而不提前 return，保持与 isReservedShortcut 的自定义绑定对称。
      const keyLower = e.key.toLowerCase();
      const meta = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (isBrowserDefaultShortcut(e, import.meta.env.PROD)) {
        e.preventDefault();
        // 仅裸 F5 早退，保留带修饰键的 F5 自定义绑定与 isReservedShortcut 对称
        if (e.key === "F5" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
          return;
        }
      }

      if (hasOpenModal) {
        if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          onCloseAllModals();
        }
        return;
      }
      if (document.querySelector('[aria-modal="true"]')) {
        return;
      }

      if (editingTabId !== null) return;
      if (alreadyPrevented || e.isComposing || e.keyCode === 229) return;
      // Shift+Escape 关闭右侧停靠的设备文件浏览器（若底部 Tool Window 已先行拦截则不再重复触发）
      if (
        e.key === "Escape" &&
        e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        showExplorerDock &&
        onCloseExplorerDock
      ) {
        e.preventDefault();
        onCloseExplorerDock();
        return;
      }
      // macOS 编辑框内跳过仅含 Alt 的快捷键，避免劫持 Option 符号输入；
      // Windows 国际键盘（DE/FR/PL/ES 等）输入 AltGr 符号（@ \ [ ] { }）时同样跳过
      if (
        isEditableTarget(e.target) &&
        ((IS_MAC && e.altKey && !e.metaKey && !e.ctrlKey) ||
          (typeof e.getModifierState === "function" && e.getModifierState("AltGraph")))
      ) {
        return;
      }

      // 先匹配可自定义全局快捷键（支持 macOS Ctrl/Option 等非 Mod 绑定）
      if (matchesShortcut(e, keymap.newTab)) {
        e.preventDefault();
        createNewTab();
        return;
      }
      if (matchesShortcut(e, keymap.closePaneOrTab)) {
        e.preventDefault();
        if (activeTab) {
          const paneIds = collectPaneIds(activeTab.root);
          if (paneIds.length > 1) {
            closeSplitPane(activeTab.id, activeTab.activePaneId);
          } else {
            closeTab(activeTab.id);
          }
        }
        return;
      }
      if (matchesShortcut(e, keymap.findInPane)) {
        e.preventDefault();
        if (activePane) {
          const selText = window.getSelection()?.toString().trim() || "";
          const canSeed = selText.length > 0 && selText.length <= 120 && !selText.includes("\n");
          updatePane(
            activePane.id,
            canSeed ? { findOpen: true, findQuery: selText } : { findOpen: true }
          );
          emitAppEvent("logcat-focus-find", activePane.id);
        }
        return;
      }
      if (matchesShortcut(e, keymap.focusQuery)) {
        e.preventDefault();
        if (activePane) {
          emitAppEvent("logcat-focus-query", activePane.id);
        }
        return;
      }
      if (matchesShortcut(e, keymap.clearLogcat)) {
        e.preventDefault();
        if (activePane) {
          emitAppEvent("logcat-clear-pane", activePane.id);
        }
        return;
      }
      if (matchesShortcut(e, keymap.splitRight)) {
        e.preventDefault();
        if (activeTab) {
          splitPane(activeTab.id, activeTab.activePaneId, "horizontal");
        }
        return;
      }
      if (matchesShortcut(e, keymap.splitDown)) {
        e.preventDefault();
        if (activeTab) {
          splitPane(activeTab.id, activeTab.activePaneId, "vertical");
        }
        return;
      }
      if (matchesShortcut(e, keymap.zoomIn)) {
        e.preventDefault();
        setSettings((s) => ({ ...s, fontSize: Math.min(22, s.fontSize + 1) }));
        return;
      }
      if (matchesShortcut(e, keymap.zoomOut)) {
        e.preventDefault();
        setSettings((s) => ({ ...s, fontSize: Math.max(10, s.fontSize - 1) }));
        return;
      }
      if (matchesShortcut(e, keymap.zoomReset)) {
        e.preventDefault();
        setSettings((s) => ({ ...s, fontSize: 12 }));
        return;
      }
      if (matchesShortcut(e, keymap.openSettings)) {
        e.preventDefault();
        onOpenSettings();
        return;
      }

      // 切换上/下标签页（Ctrl+Tab / Ctrl+Shift+Tab；Win/Linux 额外支持 Ctrl+PageDown/PageUp；macOS 额外支持 Cmd+Shift+[/]）
      if (tabs.length > 1) {
        const isCtrlTab = e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Tab";
        const isWinPageTab =
          !IS_MAC &&
          e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          !e.shiftKey &&
          (e.key === "PageDown" || e.key === "PageUp");
        const isMacBracketTab =
          IS_MAC &&
          meta &&
          e.shiftKey &&
          !e.altKey &&
          (e.code === "BracketRight" ||
            e.code === "BracketLeft" ||
            e.key === "]" ||
            e.key === "[" ||
            e.key === "}" ||
            e.key === "{");
        if (isCtrlTab || isWinPageTab || isMacBracketTab) {
          e.preventDefault();
          const curIdx = activeTab ? tabs.findIndex((tb) => tb.id === activeTab.id) : 0;
          const isPrev = isCtrlTab
            ? e.shiftKey
            : isWinPageTab
              ? e.key === "PageUp"
              : e.code === "BracketLeft" || e.key === "[" || e.key === "{";
          const nextIdx = (Math.max(0, curIdx) + (isPrev ? -1 : 1) + tabs.length) % tabs.length;
          setActiveTabId(tabs[nextIdx].id);
          return;
        }
      }

      // 分屏窗格循环切换（Mod+Alt+ArrowLeft/Right 与非编辑区 F6 / Shift+F6）
      if (onCycleSplitPane && activeTab && collectPaneIds(activeTab.root).length > 1) {
        if (meta && e.altKey && !e.shiftKey && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
          e.preventDefault();
          onCycleSplitPane(e.key === "ArrowRight" ? 1 : -1);
          return;
        }
        if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "F6" && !isEditableTarget(e.target)) {
          e.preventDefault();
          onCycleSplitPane(e.shiftKey ? -1 : 1);
          return;
        }
      }

      // macOS 使用 Cmd；Windows/Linux 使用 Ctrl 保留固定的标签页切换与撤销关闭快捷键（置于自定义 keymap 之后）
      if (!meta) return;

      if (e.shiftKey && !e.altKey && keyLower === "t" && onReopenClosedTab) {
        e.preventDefault();
        onReopenClosedTab();
        return;
      }

      if (/^[1-9]$/.test(keyLower) && !e.shiftKey && !e.altKey) {
        const idx = parseInt(keyLower, 10) - 1;
        if (idx < tabs.length) {
          e.preventDefault();
          setActiveTabId(tabs[idx].id);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    keymap,
    hasOpenModal,
    onCloseAllModals,
    editingTabId,
    tabs,
    activeTab,
    activePane,
    setActiveTabId,
    setSettings,
    createNewTab,
    closeTab,
    closeSplitPane,
    splitPane,
    updatePane,
    onOpenSettings,
    onReopenClosedTab,
    showExplorerDock,
    onCloseExplorerDock,
    onCycleSplitPane,
  ]);
}
