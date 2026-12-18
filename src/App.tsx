import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { BookOpen, Languages, Link2, Moon, Plus, Settings, Sun, X } from "lucide-react";
import {
  AppSettings,
  DEFAULT_SETTINGS,
  DeviceInfo,
  FilterHistoryItem,
  FoldRule,
  LogcatTab,
  PackageAliases,
  PaneState,
  QueryEvalResult,
  SplitNode,
  STANDARD_FORMATTING,
} from "./types";
import { LogcatPane } from "./components/LogcatPane";
import { SplitView } from "./components/SplitView";
import {
  GuideModal,
  JsonViewerModal,
  ModifyViewsModal,
  PackageAliasesModal,
  ScreenshotModal,
  SettingsModal,
  WifiAdbModal,
} from "./components/Modals";
import { formatBytes } from "./utils/formatters";
import { I18N, resolveLanguage } from "./i18n";

const STORAGE_KEY = "logcat_studio_workspace_v1";

interface PersistedState {
  settings: AppSettings;
  aliases: PackageAliases;
  history: FilterHistoryItem[];
  foldRules: FoldRule[];
  tabs: LogcatTab[];
  panes: Record<string, PaneState>;
  activeTabId: string;
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function createInitialWorkspace(): PersistedState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as PersistedState;
      if (parsed.tabs?.length > 0 && parsed.panes && parsed.activeTabId) {
        const migratedPanes: Record<string, PaneState> = {};
        for (const [id, pane] of Object.entries(parsed.panes)) {
          const basePane: PaneState = {
            ...pane,
            minEntryId: 0,
            isPaused: false,
            pausedMaxId: null,
          };
          migratedPanes[id] =
            basePane.formatting?.preset === "standard"
              ? {
                  ...basePane,
                  formatting: {
                    ...STANDARD_FORMATTING,
                    softWrap: basePane.formatting.softWrap,
                  },
                }
              : basePane;
        }
        const prevVer = parsed.settings?.settingsVersion ?? 1;
        const migratedSettings: AppSettings = {
          ...DEFAULT_SETTINGS,
          ...parsed.settings,
          clearDeviceOnClear:
            prevVer < 2
              ? true
              : parsed.settings?.clearDeviceOnClear ?? true,
          settingsVersion: 3,
        };
        const rawAliases: PackageAliases = { mine: [], ...parsed.aliases };
        if (prevVer < 3) {
          if (rawAliases.eu && rawAliases.eu.length === 0) delete rawAliases.eu;
          if (rawAliases.us && rawAliases.us.length === 0) delete rawAliases.us;
        }
        return {
          ...parsed,
          panes: migratedPanes,
          settings: migratedSettings,
          aliases: rawAliases,
          history: parsed.history || [],
          foldRules: parsed.foldRules || [],
        };
      }
    }
  } catch {
    // ignore corrupt localStorage
  }

  const firstPaneId = makeId("pane");
  const firstTabId = makeId("tab");
  return {
    settings: DEFAULT_SETTINGS,
    aliases: { mine: [] },
    history: [],
    foldRules: [],
    tabs: [
      {
        id: firstTabId,
        title: "Logcat",
        root: { type: "leaf", paneId: firstPaneId },
        activePaneId: firstPaneId,
      },
    ],
    panes: {
      [firstPaneId]: {
        id: firstPaneId,
        deviceSerial: "",
        query: "",
        caseSensitive: false,
        minEntryId: 0,
        isPaused: false,
        pausedMaxId: null,
        autoScroll: true,
        formatting: STANDARD_FORMATTING,
        findOpen: false,
        findQuery: "",
        findRegex: false,
        findCaseSensitive: false,
      },
    },
    activeTabId: firstTabId,
  };
}

function splitTreeInsert(
  node: SplitNode,
  targetPaneId: string,
  newPaneId: string,
  direction: "horizontal" | "vertical"
): SplitNode {
  if (node.type === "leaf") {
    if (node.paneId !== targetPaneId) return node;
    return {
      type: "split",
      id: makeId("split"),
      direction,
      ratio: 0.5,
      first: node,
      second: { type: "leaf", paneId: newPaneId },
    };
  }
  return {
    ...node,
    first: splitTreeInsert(node.first, targetPaneId, newPaneId, direction),
    second: splitTreeInsert(node.second, targetPaneId, newPaneId, direction),
  };
}

function splitTreeRemove(node: SplitNode, targetPaneId: string): SplitNode | null {
  if (node.type === "leaf") {
    return node.paneId === targetPaneId ? null : node;
  }
  const first = splitTreeRemove(node.first, targetPaneId);
  const second = splitTreeRemove(node.second, targetPaneId);
  if (!first) return second;
  if (!second) return first;
  return { ...node, first, second };
}

function splitTreeUpdateRatio(node: SplitNode, splitId: string, ratio: number): SplitNode {
  if (node.type === "leaf") return node;
  if (node.id === splitId) return { ...node, ratio };
  return {
    ...node,
    first: splitTreeUpdateRatio(node.first, splitId, ratio),
    second: splitTreeUpdateRatio(node.second, splitId, ratio),
  };
}

function collectPaneIds(node: SplitNode): string[] {
  if (node.type === "leaf") return [node.paneId];
  return [...collectPaneIds(node.first), ...collectPaneIds(node.second)];
}

export function App() {
  const initial = useMemo(() => createInitialWorkspace(), []);
  const [settings, setSettings] = useState<AppSettings>(initial.settings);
  const [aliases, setAliases] = useState<PackageAliases>(initial.aliases);
  const [history, setHistory] = useState<FilterHistoryItem[]>(initial.history);
  const [foldRules, setFoldRules] = useState<FoldRule[]>(initial.foldRules);
  const [tabs, setTabs] = useState<LogcatTab[]>(initial.tabs);
  const [panes, setPanes] = useState<Record<string, PaneState>>(initial.panes);
  const [activeTabId, setActiveTabId] = useState<string>(initial.activeTabId);

  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [adbPathResolved, setAdbPathResolved] = useState<string | null>(null);
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
  const [paneStats, setPaneStats] = useState<
    Record<string, { evalRes: QueryEvalResult; streamKey: string }>
  >({});
  const [seenPackages, setSeenPackages] = useState<string[]>([]);
  const [timelineSyncEnabled, setTimelineSyncEnabled] = useState(false);
  const [timelineSyncTarget, setTimelineSyncTarget] = useState<{
    sourcePaneId: string;
    timestampSec: number;
    timestampNanos: number;
    nonce: number;
  } | null>(null);
  const [aliasesSyncedTick, setAliasesSyncedTick] = useState(0);

  // Modal states
  const [modifyViewsPaneId, setModifyViewsPaneId] = useState<string | null>(null);
  const [showAliasesModal, setShowAliasesModal] = useState(false);
  const [showGuideModal, setShowGuideModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showWifiModal, setShowWifiModal] = useState(false);
  const [screenshotData, setScreenshotData] = useState<{
    dataUrl: string;
    model: string;
  } | null>(null);
  const [jsonModalText, setJsonModalText] = useState<string | null>(null);
  const [retraceModalText, setRetraceModalText] = useState<string | null>(null);
  const [mappingInfo, setMappingInfo] = useState<{ classes: number; methods: number } | null>(
    null
  );

  // Auto-generate `mine` alias from project's applicationId
  useEffect(() => {
    const root = settings.projectRoot;
    if (!root) return;
    if (localStorage.getItem("logcat_studio_mine_root") === root) return;
    let cancelled = false;
    invoke<string[]>("detect_project_packages", { projectRoot: root })
      .then((ids) => {
        if (cancelled) return;
        if (ids.length > 0) {
          setAliases((prev) => ({
            ...prev,
            mine: Array.from(new Set([...(prev.mine ?? []), ...ids])),
          }));
        }
        localStorage.setItem("logcat_studio_mine_root", root);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [settings.projectRoot]);

  // Load R8 mapping
  useEffect(() => {
    const path = settings.mappingPath;
    if (!path) {
      setMappingInfo(null);
      return;
    }
    let cancelled = false;
    invoke<{ classes: number; methods: number }>("load_mapping_file", { path })
      .then((info) => !cancelled && setMappingInfo(info))
      .catch((e) => {
        if (!cancelled) {
          setMappingInfo(null);
          console.error("load_mapping_file failed", e);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [settings.mappingPath]);
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTabTitle, setEditingTabTitle] = useState("");

  // System dark/light listener
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, []);

  const resolvedLang = resolveLanguage(settings.language);
  const t = I18N[resolvedLang];

  const resolvedTheme: "dark" | "light" =
    settings.themeMode === "system"
      ? systemDark
        ? "dark"
        : "light"
      : settings.themeMode;

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", resolvedTheme);
  }, [resolvedTheme]);

  // Persist workspace to localStorage
  useEffect(() => {
    try {
      const payload: PersistedState = {
        settings,
        aliases,
        history,
        foldRules,
        tabs,
        panes,
        activeTabId,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // ignore storage quota errors
    }
  }, [settings, aliases, history, foldRules, tabs, panes, activeTabId]);

  // Sync backend config & device list
  useEffect(() => {
    invoke<string | null>("set_adb_path", {
      path: settings.adbPath || null,
    })
      .then(setAdbPathResolved)
      .catch(() => {});
  }, [settings.adbPath]);

  useEffect(() => {
    invoke("set_max_buffer_mb", { mb: settings.maxBufferMb }).catch(() => {});
  }, [settings.maxBufferMb]);

  useEffect(() => {
    invoke("set_package_aliases", { aliases })
      .then(() => setAliasesSyncedTick((v) => v + 1))
      .catch(() => {});
  }, [aliases]);

  useEffect(() => {
    invoke<DeviceInfo[]>("list_connected_devices")
      .then(setDevices)
      .catch(() => {});
    const unlisten = listen<DeviceInfo[]>("devices-changed", (ev) => {
      setDevices(ev.payload);
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) || tabs[0],
    [tabs, activeTabId]
  );

  const activePane = panes[activeTab?.activePaneId];

  const updatePane = useCallback((paneId: string, patch: Partial<PaneState>) => {
    setPanes((prev) => {
      const cur = prev[paneId];
      if (!cur) return prev;
      return { ...prev, [paneId]: { ...cur, ...patch } };
    });
  }, []);

  const createNewTab = useCallback(
    (overrideDevice?: string, overrideQuery?: string, overrideTitle?: string) => {
      const paneId = makeId("pane");
      const tabId = makeId("tab");
      const baseSerial =
        overrideDevice ??
        activePane?.deviceSerial ??
        devices.find((d) => d.state === "device")?.serial ??
        "";
      const newPane: PaneState = {
        id: paneId,
        deviceSerial: baseSerial,
        query: overrideQuery ?? settings.defaultNewTabQuery,
        caseSensitive: false,
        minEntryId: 0,
        isPaused: false,
        pausedMaxId: null,
        autoScroll: true,
        formatting: activePane?.formatting
          ? { ...activePane.formatting }
          : { ...STANDARD_FORMATTING },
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
    [activePane, devices, settings.defaultNewTabQuery]
  );

  const closeTab = useCallback(
    (tabId: string) => {
      if (tabs.length <= 1) return;
      const target = tabs.find((t) => t.id === tabId);
      const nextTabs = tabs.filter((t) => t.id !== tabId);
      setTabs(nextTabs);
      if (target) {
        const idsToRemove = collectPaneIds(target.root);
        invoke("dispose_panes", { paneIds: idsToRemove }).catch(() => {});
        setPanes((prev) => {
          const copy = { ...prev };
          for (const pid of idsToRemove) delete copy[pid];
          return copy;
        });
      }
      if (activeTabId === tabId) {
        setActiveTabId(nextTabs[nextTabs.length - 1].id);
      }
    },
    [tabs, activeTabId]
  );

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
    [panes]
  );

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
      invoke("dispose_panes", { paneIds: [targetPaneId] }).catch(() => {});
      setPanes((prev) => {
        const copy = { ...prev };
        delete copy[targetPaneId];
        return copy;
      });
    },
    [tabs]
  );

  // Global macOS keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const meta = e.metaKey || e.ctrlKey;
      if (!meta) return;

      const key = e.key.toLowerCase();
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
          updatePane(activePane.id, { findOpen: true });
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
      } else if (key === ",") {
        e.preventDefault();
        setShowSettingsModal(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeTab,
    activePane,
    paneStats,
    settings.clearDeviceOnClear,
    createNewTab,
    closeTab,
    closeSplitPane,
    splitPane,
    updatePane,
  ]);

  const handleSaveHistory = (query: string, toggleStar?: boolean) => {
    const trimmed = query.trim();
    if (!trimmed) return;
    const nameMatch = trimmed.match(/name:(?:"([^"]+)"|(\S+))/i);
    const extractedName = nameMatch ? nameMatch[1] || nameMatch[2] : undefined;

    setHistory((prev) => {
      const existing = prev.find((h) => h.query === trimmed);
      if (existing) {
        return prev.map((h) =>
          h.id === existing.id
            ? {
                ...h,
                name: extractedName || h.name,
                starred: toggleStar ? !h.starred : h.starred,
                lastUsedAt: Date.now(),
              }
            : h
        );
      }
      return [
        {
          id: makeId("hist"),
          query: trimmed,
          name: extractedName,
          starred: Boolean(toggleStar),
          lastUsedAt: Date.now(),
        },
        ...prev.slice(0, 49),
      ];
    });
  };

  const handleBindPackageToAlias = (aliasKey: string, pkg: string) => {
    setAliases((prev) => {
      const cur = prev[aliasKey] || [];
      if (cur.includes(pkg)) return prev;
      return { ...prev, [aliasKey]: [...cur, pkg] };
    });
  };

  const activeStats = activePane ? paneStats[activePane.id]?.evalRes : undefined;
  const activeColors =
    resolvedTheme === "dark" ? settings.darkColors : settings.lightColors;

  const getTabDisplayTitle = (tab: LogcatTab) => {
    if (tab.customTitle) return tab.title;
    const firstPaneId = collectPaneIds(tab.root)[0];
    const p = panes[firstPaneId];
    if (!p) return tab.title;
    const statsName = paneStats[firstPaneId]?.evalRes.queryName;
    if (statsName) return statsName;
    const dev = devices.find((d) => d.serial === p.deviceSerial);
    return dev ? dev.model : tab.title;
  };

  return (
    <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column" }}>
      {/* Top Tab Bar (Unified Titlebar on macOS, compact on Windows/Linux) */}
      <div
        className={`app-tabbar ${
          typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent)
            ? "is-macos"
            : ""
        }`}
        data-tauri-drag-region
      >
        <div className="tabs-scroll">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTab?.id;
            const label = getTabDisplayTitle(tab);
            return (
              <div
                key={tab.id}
                className={`tab-item ${isActive ? "active" : ""}`}
                onClick={() => setActiveTabId(tab.id)}
                onDoubleClick={() => {
                  setEditingTabId(tab.id);
                  setEditingTabTitle(label);
                }}
              >
                {editingTabId === tab.id ? (
                  <input
                    className="ij-input"
                    style={{ height: 20, width: 120, padding: "0 4px" }}
                    autoFocus
                    value={editingTabTitle}
                    onChange={(e) => setEditingTabTitle(e.target.value)}
                    onBlur={() => {
                      if (editingTabTitle.trim()) {
                        setTabs((prev) =>
                          prev.map((t) =>
                            t.id === tab.id
                              ? { ...t, title: editingTabTitle.trim(), customTitle: true }
                              : t
                          )
                        );
                      }
                      setEditingTabId(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                      if (e.key === "Escape") setEditingTabId(null);
                    }}
                  />
                ) : (
                  <span className="tab-title">{label}</span>
                )}
                {tabs.length > 1 && (
                  <button
                    className="tab-close"
                    title={t.closeTabTitle}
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
          <button
            className="icon-btn"
            title={t.newTabTitle}
            onClick={() => createNewTab()}
          >
            <Plus size={15} />
          </button>
        </div>

        {/* Right Header Controls */}
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          {activeTab && collectPaneIds(activeTab.root).length > 1 && (
            <button
              className={`ij-btn ${timelineSyncEnabled ? "primary" : ""}`}
              style={{ height: 24, fontSize: 11, padding: "0 8px", display: "inline-flex", alignItems: "center", gap: 4 }}
              title={t.timelineSyncTitle}
              onClick={() => setTimelineSyncEnabled((v) => !v)}
            >
              <Link2 size={13} />
              <span>{t.timelineSyncLabel}</span>
            </button>
          )}
          <button
            className="icon-btn"
            title={t.guideBtnTitle}
            onClick={() => setShowGuideModal(true)}
          >
            <BookOpen size={14} />
          </button>

          <button
            className="icon-btn"
            title={t.langToggleTitle}
            onClick={() =>
              setSettings((s) => ({
                ...s,
                language: resolvedLang === "zh" ? "en" : "zh",
              }))
            }
          >
            <Languages size={14} />
          </button>

          <button
            className="icon-btn"
            title={t.themeToggleTitle(settings.themeMode)}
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
            {resolvedTheme === "dark" ? <Moon size={14} /> : <Sun size={14} />}
          </button>

          <button
            className="icon-btn"
            title={t.settingsTitle}
            onClick={() => setShowSettingsModal(true)}
          >
            <Settings size={14} />
          </button>
        </div>
      </div>

      {/* Main Split Workspace */}
      <div className="workspace-root">
        {activeTab && (
          <SplitView
            node={activeTab.root}
            onUpdateRatio={(splitId, ratio) =>
              setTabs((prev) =>
                prev.map((t) =>
                  t.id === activeTab.id
                    ? { ...t, root: splitTreeUpdateRatio(t.root, splitId, ratio) }
                    : t
                )
              )
            }
            renderPane={(paneId) => {
              const p = panes[paneId];
              if (!p) return null;
              const paneCount = collectPaneIds(activeTab.root).length;
              return (
                <LogcatPane
                  key={paneId}
                  t={t}
                  pane={p}
                  aliasesSyncedTick={aliasesSyncedTick}
                  isFocused={activeTab.activePaneId === paneId}
                  canCloseSplit={paneCount > 1}
                  devices={devices}
                  settings={settings}
                  colors={activeColors}
                  aliases={aliases}
                  history={history}
                  foldRules={foldRules}
                  onFocus={() =>
                    setTabs((prev) =>
                      prev.map((t) =>
                        t.id === activeTab.id ? { ...t, activePaneId: paneId } : t
                      )
                    )
                  }
                  onUpdatePane={(patch) => updatePane(paneId, patch)}
                  onSplit={(dir) => splitPane(activeTab.id, paneId, dir)}
                  onClosePane={() => closeSplitPane(activeTab.id, paneId)}
                  onOpenModifyViews={() => setModifyViewsPaneId(paneId)}
                  onOpenAliasesModal={() => setShowAliasesModal(true)}
                  onOpenWifiModal={() => setShowWifiModal(true)}
                  onOpenScreenshot={(dataUrl, model) =>
                    setScreenshotData({ dataUrl, model })
                  }
                  onOpenJsonModal={(jsonText) => setJsonModalText(jsonText)}
                  onOpenRetraceModal={(text) => setRetraceModalText(text)}
                  onSaveHistory={handleSaveHistory}
                  onToggleStarHistory={(id) =>
                    setHistory((prev) =>
                      prev.map((h) => (h.id === id ? { ...h, starred: !h.starred } : h))
                    )
                  }
                  onDeleteHistory={(id) =>
                    setHistory((prev) => prev.filter((h) => h.id !== id))
                  }
                  onBindPackageToAlias={handleBindPackageToAlias}
                  onAddFoldRule={(rule) => setFoldRules((prev) => [...prev, rule])}
                  onImportedFileDevice={(serial, filterHint) =>
                    createNewTab(serial, filterHint || "", undefined)
                  }
                  onReportStats={(pid, evalRes, sk) =>
                    setPaneStats((prev) => ({
                      ...prev,
                      [pid]: { evalRes, streamKey: sk },
                    }))
                  }
                  timelineSyncEnabled={timelineSyncEnabled}
                  timelineSyncTarget={timelineSyncTarget}
                  onEmitTimelineAnchor={(timestampSec, timestampNanos) =>
                    setTimelineSyncTarget({
                      sourcePaneId: paneId,
                      timestampSec,
                      timestampNanos,
                      nonce: Date.now(),
                    })
                  }
                  onSuggestionsUpdated={(pkgs) =>
                    setSeenPackages((prev) =>
                      Array.from(new Set([...prev, ...pkgs])).sort()
                    )
                  }
                />
              );
            }}
          />
        )}
      </div>

      {/* Bottom Status Bar */}
      <div className="app-statusbar">
        <div className="status-group">
          <span>
            <span className={`status-dot ${adbPathResolved ? "ok" : "err"}`} />
            {adbPathResolved ? t.adbReady : t.adbNotFound}
          </span>
          <span>
            {t.devicesOnline(devices.filter((d) => !d.isOfflineFile && d.state === "device").length)}
          </span>
          {mappingInfo && <span>{t.mappingStatus(mappingInfo.classes)}</span>}
          {activePane?.isPaused && (
            <span style={{ color: "var(--syn-name)", fontWeight: 600 }}>{t.pausedBadge}</span>
          )}
        </div>

        <div className="status-group">
          {activeStats && (
            <>
              <span>
                {t.filteredStats(
                  activeStats.filteredCount.toLocaleString(),
                  activeStats.totalBuffered.toLocaleString()
                )}
              </span>
              <span style={{ color: "#f75464" }}>E: {activeStats.errorCount}</span>
              <span style={{ color: "#e2a83b" }}>W: {activeStats.warnCount}</span>
              <span>
                {t.bufferStats(formatBytes(activeStats.bufferBytes), settings.maxBufferMb)}
              </span>
            </>
          )}
          <span>{t.themeStatus(settings.themeMode)}</span>
          <span
            title={t.langToggleTitle}
            onClick={() =>
              setSettings((s) => ({
                ...s,
                language: resolvedLang === "zh" ? "en" : "zh",
              }))
            }
            style={{
              cursor: "pointer",
              padding: "1px 6px",
              borderRadius: 4,
              background: "var(--bg-pill)",
              color: "var(--text-primary)",
              fontSize: 11,
              fontWeight: 600,
            }}
          >
            {resolvedLang === "zh" ? "中文" : "EN"}
          </span>
        </div>
      </div>

      {/* Modals */}
      {modifyViewsPaneId && panes[modifyViewsPaneId] && (
        <ModifyViewsModal
          t={t}
          formatting={panes[modifyViewsPaneId].formatting}
          onApply={(fmt) => updatePane(modifyViewsPaneId, { formatting: fmt })}
          onClose={() => setModifyViewsPaneId(null)}
        />
      )}

      {showAliasesModal && (
        <PackageAliasesModal
          t={t}
          aliases={aliases}
          activeDevice={devices.find((d) => d.serial === activePane?.deviceSerial)}
          seenPackages={seenPackages}
          onSave={setAliases}
          onApplyAliasFilter={(aliasKey) => {
            if (!activePane) return;
            updatePane(activePane.id, { query: `package:${aliasKey}` });
          }}
          onClose={() => setShowAliasesModal(false)}
        />
      )}

      {showSettingsModal && (
        <SettingsModal
          t={t}
          settings={settings}
          foldRules={foldRules}
          onSaveSettings={setSettings}
          onSaveFoldRules={setFoldRules}
          onClose={() => setShowSettingsModal(false)}
        />
      )}

      {showWifiModal && <WifiAdbModal t={t} onClose={() => setShowWifiModal(false)} />}

      {screenshotData && (
        <ScreenshotModal
          t={t}
          dataUrl={screenshotData.dataUrl}
          deviceModel={screenshotData.model}
          onClose={() => setScreenshotData(null)}
        />
      )}

      {jsonModalText && (
        <JsonViewerModal t={t} jsonText={jsonModalText} onClose={() => setJsonModalText(null)} />
      )}

      {retraceModalText !== null && (
        <JsonViewerModal
          t={t}
          jsonText={retraceModalText}
          title={t.retraceModalTitle}
          onClose={() => setRetraceModalText(null)}
        />
      )}

      {showGuideModal && (
        <GuideModal t={t} lang={resolvedLang} onClose={() => setShowGuideModal(false)} />
      )}
    </div>
  );
}

export default App;
