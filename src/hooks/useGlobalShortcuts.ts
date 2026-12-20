/**
 * @file 应用级全局快捷键 Hook（macOS Cmd / Windows·Linux Ctrl）。
 * 统一隔离模态框与标签重命名态，支持 Escape 关闭业务弹窗、新建/关闭、查找带入选区、清屏、分屏、缩放与设置。
 */
import { useEffect } from "react";
import type { AppSettings, LogcatTab, PaneState, ShortcutActionId } from "../types";
import { matchesShortcut } from "../utils/keymap";
import { IS_MAC } from "../utils/platform";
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
}: UseGlobalShortcutsParams): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // 拦截 WebView2 / 浏览器默认 F5 刷新，避免误触丢失日志流与运行状态
      if (e.key === "F5") {
        e.preventDefault();
        return;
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
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      // macOS 编辑框内跳过仅含 Alt 的快捷键，避免劫持 Option 符号输入；Win/Linux 保留 Alt 全局绑定
      if (IS_MAC && isEditableTarget(e.target) && e.altKey && !e.metaKey && !e.ctrlKey) return;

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
          window.dispatchEvent(
            new CustomEvent("logcat-focus-find", { detail: activePane.id })
          );
        }
        return;
      }
      if (matchesShortcut(e, keymap.focusQuery)) {
        e.preventDefault();
        if (activePane) {
          window.dispatchEvent(
            new CustomEvent("logcat-focus-query", { detail: activePane.id })
          );
        }
        return;
      }
      if (matchesShortcut(e, keymap.clearLogcat)) {
        e.preventDefault();
        if (activePane) {
          window.dispatchEvent(
            new CustomEvent("logcat-clear-pane", { detail: activePane.id })
          );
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

      // macOS 使用 Cmd；Windows/Linux 使用 Ctrl 保留固定的标签页切换与浏览器刷新/打印拦截
      const meta = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!meta) return;

      const key = e.key.toLowerCase();
      if ((key === "r" || key === "p") && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        return;
      }
      if (/^[1-9]$/.test(key) && !e.shiftKey && !e.altKey) {
        const idx = parseInt(key, 10) - 1;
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
  ]);
}
