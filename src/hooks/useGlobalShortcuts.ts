/**
 * @file 应用级全局快捷键 Hook（macOS Cmd / Windows·Linux Ctrl）。
 * 统一隔离模态框与标签重命名态，支持 Escape 关闭业务弹窗、新建/关闭、查找带入选区、清屏、分屏、缩放与设置。
 */
import { useEffect } from "react";
import type { AppSettings, LogcatTab, PaneState } from "../types";
import { IS_MAC } from "../utils/platform";
import { collectPaneIds } from "../utils/splitTree";

export interface UseGlobalShortcutsParams {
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

export function useGlobalShortcuts({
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

      // macOS 使用 Cmd（不劫持 Ctrl+K/D/F/W/T 等系统文本编辑快捷键）；Windows/Linux 使用 Ctrl
      const meta = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!meta) return;

      const key = e.key.toLowerCase();
      if (key === "r" || key === "p") {
        e.preventDefault();
        return;
      }
      if (key === "t") {
        e.preventDefault();
        createNewTab();
      } else if (key === "w") {
        e.preventDefault();
        if (activeTab) {
          const paneIds = collectPaneIds(activeTab.root);
          if (paneIds.length > 1) {
            closeSplitPane(activeTab.id, activeTab.activePaneId);
          } else {
            closeTab(activeTab.id);
          }
        }
      } else if (key === "f") {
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
      } else if (key === "l") {
        e.preventDefault();
        if (activePane) {
          window.dispatchEvent(
            new CustomEvent("logcat-focus-query", { detail: activePane.id })
          );
        }
      } else if (key === "k") {
        e.preventDefault();
        if (activePane) {
          window.dispatchEvent(
            new CustomEvent("logcat-clear-pane", { detail: activePane.id })
          );
        }
      } else if (key === "d") {
        e.preventDefault();
        if (activeTab) {
          splitPane(
            activeTab.id,
            activeTab.activePaneId,
            e.shiftKey ? "vertical" : "horizontal"
          );
        }
      } else if (key === "=" || key === "+") {
        e.preventDefault();
        setSettings((s) => ({ ...s, fontSize: Math.min(22, s.fontSize + 1) }));
      } else if (key === "-") {
        e.preventDefault();
        setSettings((s) => ({ ...s, fontSize: Math.max(10, s.fontSize - 1) }));
      } else if (key === "0") {
        e.preventDefault();
        setSettings((s) => ({ ...s, fontSize: 12 }));
      } else if (/^[1-9]$/.test(key)) {
        const idx = parseInt(key, 10) - 1;
        if (idx < tabs.length) {
          e.preventDefault();
          setActiveTabId(tabs[idx].id);
        }
      } else if (key === ",") {
        e.preventDefault();
        onOpenSettings();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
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
