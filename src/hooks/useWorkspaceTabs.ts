/**
 * @file 工作区标签页与分屏树操作 Hook
 * 收敛新建/关闭/恢复/复制标签页、左右/上下分屏、关闭其他/右侧标签页及撤销栈管理，
 * 在关闭窗格时统一释放后端缓存、`paneRuntimeStore` 与回调引用缓存。
 */
import { useCallback, useRef, useState } from "react";
import { disposePanes } from "../api/tauri";
import type { I18nMessages } from "../i18n";
import { removePaneRuntime } from "../stores/paneRuntimeStore";
import { abortRecordingsForPanes } from "../stores/paneRecordingStore";
import { removePaneSessions } from "../stores/paneSessionStore";
import { isLiveIosSerial } from "../utils/devicePlatform";
import {
  STANDARD_FORMATTING,
  type DeviceInfo,
  type LogcatTab,
  type PaneState,
  type SplitNode,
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
  iosEffectiveEnabled?: boolean;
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
  iosEffectiveEnabled = true,
  defaultNewTabQuery,
  setTabs,
  setPanes,
  setActiveTabId,
  onRemovePaneCallbacks,
  showAppToast,
  tRef,
}: UseWorkspaceTabsParams) {
  /** 最近关闭的标签页或分屏窗格快照栈（最多保留 10 个，支持 Cmd/Ctrl+Shift+T 撤销关闭） */
  type ClosedEntry =
    | { kind: "tab"; tab: LogcatTab; panes: Record<string, PaneState>; index: number }
    | {
        kind: "split";
        tabId: string;
        paneId: string;
        pane: PaneState;
        prevRoot: SplitNode;
        prevActivePaneId: string;
      };
  const closedEntriesRef = useRef<ClosedEntry[]>([]);
  const [hasClosedTabs, setHasClosedTabs] = useState(false);
  const pushClosedEntries = useCallback((entries: ClosedEntry[]) => {
    if (entries.length === 0) return;
    closedEntriesRef.current = [...closedEntriesRef.current, ...entries].slice(-10);
    setHasClosedTabs(true);
  }, []);
  // 同步镜像 refs，避免同一渲染帧连续关标签/关分屏读取过期闭包导致幽灵标签页复活
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const panesRef = useRef(panes);
  panesRef.current = panes;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;

  /** 创建新标签页并激活（可选指定初始设备、筛选词与自定义标题） */
  const createNewTab = useCallback(
    (overrideDevice?: string, overrideQuery?: string, overrideTitle?: string) => {
      const tabId = makeId("tab");
      const paneId = makeId("pane");
      const curPanes = panesRef.current;
      const curTabs = tabsRef.current;
      const activeTab = curTabs.find((t) => t.id === activeTabIdRef.current);
      const refPane = activeTab ? curPanes[activeTab.activePaneId] : activePane;
      const candidateDevices = iosEffectiveEnabled
        ? devices
        : devices.filter((d) => !isLiveIosSerial(d.serial));
      const refSerial =
        refPane?.deviceSerial && (iosEffectiveEnabled || !isLiveIosSerial(refPane.deviceSerial))
          ? refPane.deviceSerial
          : "";
      const fallbackSerial =
        refSerial ||
        candidateDevices.find((d) => !d.isOfflineFile && d.state === "device")?.serial ||
        candidateDevices[0]?.serial ||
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
        formatting: refPane
          ? { ...refPane.formatting, showDeltaTime: false }
          : { ...STANDARD_FORMATTING },
        findOpen: false,
        findQuery: "",
        findRegex: false,
        findCaseSensitive: false,
      };
      const nextPanes = { ...curPanes, [paneId]: newPane };
      panesRef.current = nextPanes;
      setPanes(nextPanes);
      const nextTabs: LogcatTab[] = [
        ...curTabs,
        {
          id: tabId,
          title: overrideTitle || `Logcat ${curTabs.length + 1}`,
          customTitle: Boolean(overrideTitle),
          root: { type: "leaf", paneId },
          activePaneId: paneId,
        },
      ];
      tabsRef.current = nextTabs;
      setTabs(nextTabs);
      activeTabIdRef.current = tabId;
      setActiveTabId(tabId);
    },
    [activePane, devices, iosEffectiveEnabled, defaultNewTabQuery, setActiveTabId, setPanes, setTabs]
  );

  /** 统一释放被关闭窗格的后端缓存与前端映射状态，防止内存泄漏 */
  const cleanupRemovedPanes = useCallback(
    (idsToRemove: string[]) => {
      if (idsToRemove.length === 0) return;
      onRemovePaneCallbacks(idsToRemove);
      disposePanes(idsToRemove).catch(() => {});
      removePaneRuntime(idsToRemove);
      removePaneSessions(idsToRemove);
      abortRecordingsForPanes(idsToRemove);
      const nextPanes = { ...panesRef.current };
      for (const pid of idsToRemove) delete nextPanes[pid];
      panesRef.current = nextPanes;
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
      const curTabs = tabsRef.current;
      if (curTabs.length <= 1) return;
      const closedIdx = curTabs.findIndex((t) => t.id === tabId);
      if (closedIdx < 0) return;
      const target = curTabs[closedIdx];
      const paneIds = collectPaneIds(target.root);
      const savedPanes: Record<string, PaneState> = {};
      for (const pid of paneIds) {
        if (panesRef.current[pid]) savedPanes[pid] = { ...panesRef.current[pid] };
      }
      pushClosedEntries([{ kind: "tab", tab: target, panes: savedPanes, index: closedIdx }]);
      const nextTabs = curTabs.filter((t) => t.id !== tabId);
      tabsRef.current = nextTabs;
      setTabs(nextTabs);
      cleanupRemovedPanes(paneIds);
      if (activeTabIdRef.current === tabId) {
        const nextActive = nextTabs[Math.min(closedIdx, nextTabs.length - 1)];
        activeTabIdRef.current = nextActive.id;
        setActiveTabId(nextActive.id);
      }
    },
    [cleanupRemovedPanes, pushClosedEntries, setActiveTabId, setTabs]
  );

  /** 恢复最近关闭的标签页或分屏窗格（Cmd/Ctrl+Shift+T）：重置瞬态游标并清理已失效的离线文件引用 */
  const reopenClosedTab = useCallback(() => {
    const entry = closedEntriesRef.current.pop();
    setHasClosedTabs(closedEntriesRef.current.length > 0);
    if (!entry) return;
    const offlineSet = new Set(devices.filter((d) => d.isOfflineFile).map((d) => d.serial));
    const candidateDevices = iosEffectiveEnabled
      ? devices
      : devices.filter((d) => !isLiveIosSerial(d.serial));
    const fallbackSerial =
      candidateDevices.find((d) => !d.isOfflineFile && d.state === "device")?.serial ??
      candidateDevices.find((d) => !d.isOfflineFile)?.serial ??
      "";
    const sanitizePane = (p: PaneState): PaneState => {
      const staleOffline =
        p.deviceSerial.startsWith("offline://") && !offlineSet.has(p.deviceSerial);
      const staleIos = !iosEffectiveEnabled && isLiveIosSerial(p.deviceSerial);
      return {
        ...p,
        deviceSerial: staleOffline || staleIos ? fallbackSerial : p.deviceSerial,
        minEntryId: 0,
        pausedMaxId: null,
        isPaused: false,
        autoScroll: true,
      };
    };
    if (entry.kind === "split") {
      const restoredPane = sanitizePane(entry.pane);
      const nextPanes = { ...panesRef.current, [entry.paneId]: restoredPane };
      panesRef.current = nextPanes;
      setPanes(nextPanes);
      const targetTab = tabsRef.current.find((t) => t.id === entry.tabId);
      if (targetTab) {
        const curIds = collectPaneIds(targetTab.root);
        if (!curIds.includes(entry.paneId)) {
          const expectedIds = collectPaneIds(entry.prevRoot).filter((id) => id !== entry.paneId);
          const sameSet =
            expectedIds.length === curIds.length && expectedIds.every((id) => curIds.includes(id));
          const nextRoot = sameSet
            ? entry.prevRoot
            : splitTreeInsert(targetTab.root, targetTab.activePaneId, entry.paneId, "horizontal");
          const nextTabs = tabsRef.current.map((t) =>
            t.id === entry.tabId
              ? { ...t, root: nextRoot, activePaneId: entry.paneId }
              : t
          );
          tabsRef.current = nextTabs;
          setTabs(nextTabs);
        }
        activeTabIdRef.current = entry.tabId;
        setActiveTabId(entry.tabId);
      } else {
        const newTabId = makeId("tab");
        const nextTabs: LogcatTab[] = [
          ...tabsRef.current,
          {
            id: newTabId,
            title: `Logcat ${tabsRef.current.length + 1}`,
            customTitle: false,
            root: { type: "leaf", paneId: entry.paneId },
            activePaneId: entry.paneId,
          },
        ];
        tabsRef.current = nextTabs;
        setTabs(nextTabs);
        activeTabIdRef.current = newTabId;
        setActiveTabId(newTabId);
      }
      showAppToast(tRef.current.toastSplitRestored, 2200);
      return;
    }
    const restoredPanes: Record<string, PaneState> = {};
    for (const [id, p] of Object.entries(entry.panes)) {
      restoredPanes[id] = sanitizePane(p);
    }
    const nextPanes = { ...panesRef.current, ...restoredPanes };
    panesRef.current = nextPanes;
    setPanes(nextPanes);
    const nextTabs = [...tabsRef.current];
    const insertAt = Math.max(0, Math.min(entry.index, nextTabs.length));
    nextTabs.splice(insertAt, 0, entry.tab);
    tabsRef.current = nextTabs;
    setTabs(nextTabs);
    activeTabIdRef.current = entry.tab.id;
    setActiveTabId(entry.tab.id);
    showAppToast(tRef.current.toastTabRestored(entry.tab.title), 2200);
  }, [devices, iosEffectiveEnabled, setPanes, setTabs, setActiveTabId, showAppToast, tRef]);

  /** 沿指定方向拆分目标窗格，复制源窗格配置并将焦点切换至新窗格 */
  const splitPane = useCallback(
    (tabId: string, targetPaneId: string, direction: "horizontal" | "vertical") => {
      const src = panesRef.current[targetPaneId];
      if (!src) return;
      const newPaneId = makeId("pane");
      const newPane: PaneState = {
        ...src,
        id: newPaneId,
        findOpen: false,
        findQuery: "",
      };
      const nextPanes = { ...panesRef.current, [newPaneId]: newPane };
      panesRef.current = nextPanes;
      setPanes(nextPanes);
      const nextTabs = tabsRef.current.map((t) =>
        t.id === tabId
          ? {
              ...t,
              root: splitTreeInsert(t.root, targetPaneId, newPaneId, direction),
              activePaneId: newPaneId,
            }
          : t
      );
      tabsRef.current = nextTabs;
      setTabs(nextTabs);
    },
    [setPanes, setTabs]
  );

  /** 关闭指定分屏窗格，必要时回退焦点至首个剩余窗格，并通知后端释放资源 */
  const closeSplitPane = useCallback(
    (tabId: string, targetPaneId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) return;
      const nextRoot = splitTreeRemove(tab.root, targetPaneId);
      if (!nextRoot) return;
      const closedPane = panesRef.current[targetPaneId];
      if (closedPane) {
        pushClosedEntries([
          {
            kind: "split",
            tabId,
            paneId: targetPaneId,
            pane: { ...closedPane },
            prevRoot: tab.root,
            prevActivePaneId: tab.activePaneId,
          },
        ]);
      }
      const remainingIds = collectPaneIds(nextRoot);
      const nextTabs = tabsRef.current.map((t) =>
        t.id === tabId
          ? {
              ...t,
              root: nextRoot,
              activePaneId: remainingIds.includes(t.activePaneId)
                ? t.activePaneId
                : remainingIds[0],
            }
          : t
      );
      tabsRef.current = nextTabs;
      setTabs(nextTabs);
      cleanupRemovedPanes([targetPaneId]);
    },
    [cleanupRemovedPanes, pushClosedEntries, setTabs]
  );

  /** 关闭除指定标签页外的所有其他标签页，压入撤销栈并释放其关联窗格资源 */
  const closeOtherTabs = useCallback(
    (keepTabId: string) => {
      const curTabs = tabsRef.current;
      const removedWithIdx = curTabs
        .map((tab, index) => ({ tab, index }))
        .filter(({ tab }) => tab.id !== keepTabId);
      if (removedWithIdx.length === 0) return;
      const savedEntries = removedWithIdx.map(({ tab, index }) => {
        const savedPanes: Record<string, PaneState> = {};
        for (const pid of collectPaneIds(tab.root)) {
          if (panesRef.current[pid]) savedPanes[pid] = { ...panesRef.current[pid] };
        }
        return { kind: "tab" as const, tab, panes: savedPanes, index };
      });
      pushClosedEntries(savedEntries);
      const nextTabs = curTabs.filter((t) => t.id === keepTabId);
      tabsRef.current = nextTabs;
      setTabs(nextTabs);
      cleanupRemovedPanes(removedWithIdx.flatMap(({ tab }) => collectPaneIds(tab.root)));
      activeTabIdRef.current = keepTabId;
      setActiveTabId(keepTabId);
    },
    [cleanupRemovedPanes, pushClosedEntries, setActiveTabId, setTabs]
  );

  /** 关闭指定标签页右侧的所有标签页并压入撤销栈 */
  const closeTabsToRight = useCallback(
    (tabId: string) => {
      const curTabs = tabsRef.current;
      const idx = curTabs.findIndex((t) => t.id === tabId);
      if (idx === -1 || idx === curTabs.length - 1) return;
      const removed = curTabs.slice(idx + 1);
      const savedEntries = removed.map((tab, offset) => {
        const savedPanes: Record<string, PaneState> = {};
        for (const pid of collectPaneIds(tab.root)) {
          if (panesRef.current[pid]) savedPanes[pid] = { ...panesRef.current[pid] };
        }
        return { kind: "tab" as const, tab, panes: savedPanes, index: idx + 1 + offset };
      });
      pushClosedEntries(savedEntries);
      const kept = curTabs.slice(0, idx + 1);
      tabsRef.current = kept;
      setTabs(kept);
      cleanupRemovedPanes(removed.flatMap((t) => collectPaneIds(t.root)));
      if (!kept.some((t) => t.id === activeTabIdRef.current)) {
        const nextActiveId = kept[kept.length - 1].id;
        activeTabIdRef.current = nextActiveId;
        setActiveTabId(nextActiveId);
      }
    },
    [cleanupRemovedPanes, pushClosedEntries, setActiveTabId, setTabs]
  );

  /** 复制指定标签页（继承首窗格设备与查询条件） */
  const duplicateTab = useCallback(
    (tabId: string) => {
      const srcTab = tabsRef.current.find((t) => t.id === tabId);
      if (!srcTab) return;
      const srcPane = panesRef.current[collectPaneIds(srcTab.root)[0]];
      if (!srcPane) return;
      createNewTab(srcPane.deviceSerial, srcPane.query, undefined);
    },
    [createNewTab]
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
    hasClosedTabs,
  };
}
