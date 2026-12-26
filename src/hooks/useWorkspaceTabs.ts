/**
 * @file 工作区标签页与分屏树操作 Hook
 * 收敛新建/关闭/恢复/复制标签页、左右/上下分屏、关闭其他/右侧标签页及撤销栈管理，
 * 在关闭窗格时统一释放后端缓存、`paneRuntimeStore` 与回调引用缓存。
 */
import { useCallback, useRef } from "react";
import { disposePanes } from "../api/tauri";
import type { I18nMessages } from "../i18n";
import { removePaneRuntime } from "../stores/paneRuntimeStore";
import {
  STANDARD_FORMATTING,
  type DeviceInfo,
  type LogcatTab,
  type PaneState,
} from "../types";
import {
  collectPaneIds,
  makeLocalId as makeId,
  splitTreeInsert,
  splitTreeRemove,
} from "../utils/splitTree";

export interface UseWorkspaceTabsParams {
  tabs: LogcatTab[];
  panes: Record<string, PaneState>;
  activeTabId: string;
  activePane: PaneState | undefined;
  devices: DeviceInfo[];
  defaultNewTabQuery: string;
  setTabs: React.Dispatch<React.SetStateAction<LogcatTab[]>>;
  setPanes: React.Dispatch<React.SetStateAction<Record<string, PaneState>>>;
  setActiveTabId: React.Dispatch<React.SetStateAction<string>>;
  onRemovePaneCallbacks: (paneIds: string[]) => void;
  showAppToast: (msg: string, ms?: number) => void;
  tRef: React.MutableRefObject<I18nMessages>;
}

/**
 * 提供多标签与分屏树的全部增删改及撤销关闭操作。
 */
export function useWorkspaceTabs({
  tabs,
  panes,
  activeTabId,
  activePane,
  devices,
  defaultNewTabQuery,
  setTabs,
  setPanes,
  setActiveTabId,
  onRemovePaneCallbacks,
  showAppToast,
  tRef,
}: UseWorkspaceTabsParams) {
  /** 最近关闭的标签页快照栈（最多保留 10 个，支持 Cmd/Ctrl+Shift+T 撤销关闭） */
  const closedTabsRef = useRef<
    Array<{ tab: LogcatTab; panes: Record<string, PaneState>; index: number }>
  >([]);

  /** 创建新标签页并激活（可选指定初始设备、筛选词与自定义标题） */
  const createNewTab = useCallback(
    (overrideDevice?: string, overrideQuery?: string, overrideTitle?: string) => {
      const tabId = makeId("tab");
      const paneId = makeId("pane");
      const fallbackSerial =
        activePane?.deviceSerial ||
        devices.find((d) => !d.isOfflineFile && d.state === "device")?.serial ||
        devices[0]?.serial ||
        "";
      const newPane: PaneState = {
        id: paneId,
        deviceSerial: overrideDevice !== undefined ? overrideDevice : fallbackSerial,
        query: overrideQuery !== undefined ? overrideQuery : defaultNewTabQuery,
        caseSensitive: false,
        minEntryId: 0,
        isPaused: false,
        pausedMaxId: null,
        autoScroll: true,
        formatting: activePane ? { ...activePane.formatting } : { ...STANDARD_FORMATTING },
        findOpen: false,
        findQuery: "",
        findRegex: false,
        findCaseSensitive: false,
      };
      setPanes((prev) => ({ ...prev, [paneId]: newPane }));
      setTabs((prev) => [
        ...prev,
        {
          id: tabId,
          title: overrideTitle || `Logcat ${prev.length + 1}`,
          customTitle: Boolean(overrideTitle),
          root: { type: "leaf", paneId },
          activePaneId: paneId,
        },
      ]);
      setActiveTabId(tabId);
    },
    [activePane, devices, defaultNewTabQuery, setActiveTabId, setPanes, setTabs]
  );

  /** 统一释放被关闭窗格的后端缓存与前端映射状态，防止内存泄漏 */
  const cleanupRemovedPanes = useCallback(
    (idsToRemove: string[]) => {
      if (idsToRemove.length === 0) return;
      onRemovePaneCallbacks(idsToRemove);
      disposePanes(idsToRemove).catch(() => {});
      removePaneRuntime(idsToRemove);
      setPanes((prev) => {
        const copy = { ...prev };
        for (const pid of idsToRemove) delete copy[pid];
        return copy;
      });
    },
    [onRemovePaneCallbacks, setPanes]
  );

  /** 关闭指定标签页（至少保留一个标签页），激活相邻标签页，并通知后端释放其关联的所有窗格资源 */
  const closeTab = useCallback(
    (tabId: string) => {
      if (tabs.length <= 1) return;
      const closedIdx = tabs.findIndex((t) => t.id === tabId);
      if (closedIdx < 0) return;
      const target = tabs[closedIdx];
      const paneIds = collectPaneIds(target.root);
      const savedPanes: Record<string, PaneState> = {};
      for (const pid of paneIds) {
        if (panes[pid]) savedPanes[pid] = { ...panes[pid] };
      }
      closedTabsRef.current = [
        ...closedTabsRef.current.slice(-9),
        { tab: target, panes: savedPanes, index: closedIdx },
      ];
      const nextTabs = tabs.filter((t) => t.id !== tabId);
      setTabs(nextTabs);
      cleanupRemovedPanes(paneIds);
      if (activeTabId === tabId) {
        const nextActive = nextTabs[Math.min(closedIdx, nextTabs.length - 1)];
        setActiveTabId(nextActive.id);
      }
    },
    [tabs, panes, activeTabId, cleanupRemovedPanes, setActiveTabId, setTabs]
  );

  /** 恢复最近关闭的标签页（Cmd/Ctrl+Shift+T）：重置瞬态游标并清理已失效的离线文件引用 */
  const reopenClosedTab = useCallback(() => {
    const entry = closedTabsRef.current.pop();
    if (!entry) return;
    const offlineSet = new Set(devices.filter((d) => d.isOfflineFile).map((d) => d.serial));
    const fallbackSerial =
      devices.find((d) => !d.isOfflineFile && d.state === "device")?.serial ??
      devices.find((d) => !d.isOfflineFile)?.serial ??
      "";
    const restoredPanes: Record<string, PaneState> = {};
    for (const [id, p] of Object.entries(entry.panes)) {
      const staleOffline =
        p.deviceSerial.startsWith("offline://") && !offlineSet.has(p.deviceSerial);
      restoredPanes[id] = {
        ...p,
        deviceSerial: staleOffline ? fallbackSerial : p.deviceSerial,
        minEntryId: 0,
        pausedMaxId: null,
        isPaused: false,
        autoScroll: true,
      };
    }
    setPanes((prev) => ({ ...prev, ...restoredPanes }));
    setTabs((prev) => {
      const next = [...prev];
      const insertAt = Math.max(0, Math.min(entry.index, next.length));
      next.splice(insertAt, 0, entry.tab);
      return next;
    });
    setActiveTabId(entry.tab.id);
    showAppToast(tRef.current.toastTabRestored(entry.tab.title), 2200);
  }, [devices, setPanes, setTabs, setActiveTabId, showAppToast, tRef]);

  /** 沿指定方向拆分目标窗格，复制源窗格配置并将焦点切换至新窗格 */
  const splitPane = useCallback(
    (tabId: string, targetPaneId: string, direction: "horizontal" | "vertical") => {
      const src = panes[targetPaneId];
      if (!src) return;
      const newPaneId = makeId("pane");
      const newPane: PaneState = {
        ...src,
        id: newPaneId,
        findOpen: false,
        findQuery: "",
      };
      setPanes((prev) => ({ ...prev, [newPaneId]: newPane }));
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                root: splitTreeInsert(t.root, targetPaneId, newPaneId, direction),
                activePaneId: newPaneId,
              }
            : t
        )
      );
    },
    [panes, setPanes, setTabs]
  );

  /** 关闭指定分屏窗格，必要时回退焦点至首个剩余窗格，并通知后端释放资源 */
  const closeSplitPane = useCallback(
    (tabId: string, targetPaneId: string) => {
      const tab = tabs.find((t) => t.id === tabId);
      if (!tab) return;
      const nextRoot = splitTreeRemove(tab.root, targetPaneId);
      if (!nextRoot) return;
      const remainingIds = collectPaneIds(nextRoot);
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                root: nextRoot,
                activePaneId: remainingIds.includes(t.activePaneId)
                  ? t.activePaneId
                  : remainingIds[0],
              }
            : t
        )
      );
      cleanupRemovedPanes([targetPaneId]);
    },
    [tabs, cleanupRemovedPanes, setTabs]
  );

  /** 关闭除指定标签页外的所有其他标签页，压入撤销栈并释放其关联窗格资源 */
  const closeOtherTabs = useCallback(
    (keepTabId: string) => {
      const removedWithIdx = tabs
        .map((tab, index) => ({ tab, index }))
        .filter(({ tab }) => tab.id !== keepTabId);
      if (removedWithIdx.length === 0) return;
      const savedEntries = removedWithIdx.map(({ tab, index }) => {
        const savedPanes: Record<string, PaneState> = {};
        for (const pid of collectPaneIds(tab.root)) {
          if (panes[pid]) savedPanes[pid] = { ...panes[pid] };
        }
        return { tab, panes: savedPanes, index };
      });
      closedTabsRef.current = [...closedTabsRef.current, ...savedEntries].slice(-10);
      cleanupRemovedPanes(removedWithIdx.flatMap(({ tab }) => collectPaneIds(tab.root)));
      setTabs(tabs.filter((t) => t.id === keepTabId));
      setActiveTabId(keepTabId);
    },
    [tabs, panes, cleanupRemovedPanes, setActiveTabId, setTabs]
  );

  /** 关闭指定标签页右侧的所有标签页并压入撤销栈 */
  const closeTabsToRight = useCallback(
    (tabId: string) => {
      const idx = tabs.findIndex((t) => t.id === tabId);
      if (idx === -1 || idx === tabs.length - 1) return;
      const removed = tabs.slice(idx + 1);
      const savedEntries = removed.map((tab, offset) => {
        const savedPanes: Record<string, PaneState> = {};
        for (const pid of collectPaneIds(tab.root)) {
          if (panes[pid]) savedPanes[pid] = { ...panes[pid] };
        }
        return { tab, panes: savedPanes, index: idx + 1 + offset };
      });
      closedTabsRef.current = [...closedTabsRef.current, ...savedEntries].slice(-10);
      cleanupRemovedPanes(removed.flatMap((t) => collectPaneIds(t.root)));
      const kept = tabs.slice(0, idx + 1);
      setTabs(kept);
      if (!kept.some((t) => t.id === activeTabId)) {
        setActiveTabId(kept[kept.length - 1].id);
      }
    },
    [tabs, panes, activeTabId, cleanupRemovedPanes, setActiveTabId, setTabs]
  );

  /** 复制指定标签页（继承首窗格设备与查询条件） */
  const duplicateTab = useCallback(
    (tabId: string) => {
      const srcTab = tabs.find((t) => t.id === tabId);
      if (!srcTab) return;
      const srcPane = panes[collectPaneIds(srcTab.root)[0]];
      if (!srcPane) return;
      createNewTab(srcPane.deviceSerial, srcPane.query, undefined);
    },
    [tabs, panes, createNewTab]
  );

  return {
    createNewTab,
    cleanupRemovedPanes,
    closeTab,
    reopenClosedTab,
    splitPane,
    closeSplitPane,
    closeOtherTabs,
    closeTabsToRight,
    duplicateTab,
  };
}
