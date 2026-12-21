/**
 * @file 工作区状态持久化、版本迁移、工程包名自动探测与 JSON 配置导入导出 Hook。
 * 在首次挂载时单次执行 `createInitialWorkspace()`，确保随机初始 ID 在 `tabs`/`panes`/`activeTabId` 间一致；
 * 内部通过 `resolveLanguage` 读取 i18n 文案，避免与 `App.tsx` 产生循环依赖。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { detectProjectPackages, readTextFile, writeTextFile } from "../api/tauri";
import { I18N, resolveLanguage } from "../i18n";
import {
  DEFAULT_SETTINGS,
  STANDARD_FORMATTING,
  type AppSettings,
  type FilterHistoryItem,
  type FoldRule,
  type HighlightRule,
  type LogcatTab,
  type PackageAliases,
  type PaneState,
} from "../types";
import { MINE_ROOT_STORAGE_KEY, mergeMineAlias, shouldDetectMine } from "../utils/aliases";
import { sanitizeImportedConfig } from "../utils/configBackup";
import { dedupeFoldRules } from "../utils/foldRules";
import { makeLocalId as makeId } from "../utils/splitTree";

/** 工作区持久化在 localStorage 中的存储键名 */
const STORAGE_KEY = "logcat_studio_workspace_v1";

/** 持久化到本地存储的完整工作区快照结构 */
interface PersistedState {
  settings: AppSettings;
  aliases: PackageAliases;
  history: FilterHistoryItem[];
  foldRules: FoldRule[];
  highlightRules?: HighlightRule[];
  tabs: LogcatTab[];
  panes: Record<string, PaneState>;
  activeTabId: string;
}

/**
 * 从 localStorage 恢复工作区状态并执行跨版本数据结构迁移；若无缓存或数据损坏则初始化默认单窗格工作区。
 */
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
            prevVer < 2 ? true : parsed.settings?.clearDeviceOnClear ?? true,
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
          foldRules: dedupeFoldRules(parsed.foldRules || []),
          highlightRules: parsed.highlightRules || [],
        };
      }
    }
  } catch {
    // 忽略损坏的本地缓存数据，回退到默认工作区
  }

  const firstPaneId = makeId("pane");
  const firstTabId = makeId("tab");
  return {
    settings: DEFAULT_SETTINGS,
    aliases: { mine: [] },
    history: [],
    foldRules: [],
    highlightRules: [],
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

export function useWorkspacePersistence(showAppToast: (msg: string, ms?: number) => void) {
  const initial = useMemo(() => createInitialWorkspace(), []);
  const [settings, setSettings] = useState<AppSettings>(initial.settings);
  const [aliases, setAliases] = useState<PackageAliases>(initial.aliases);
  const [history, setHistory] = useState<FilterHistoryItem[]>(initial.history);
  const [foldRules, setFoldRules] = useState<FoldRule[]>(initial.foldRules);
  const [highlightRules, setHighlightRules] = useState<HighlightRule[]>(initial.highlightRules || []);
  const [tabs, setTabs] = useState<LogcatTab[]>(initial.tabs);
  const [panes, setPanes] = useState<Record<string, PaneState>>(initial.panes);
  const [activeTabId, setActiveTabId] = useState<string>(initial.activeTabId);
  const [configImportRevision, setConfigImportRevision] = useState(0);

  const tRef = useRef(I18N[resolveLanguage(settings.language)]);
  tRef.current = I18N[resolveLanguage(settings.language)];

  // 根据配置的源码根目录自动识别项目 applicationId，并合入 package:mine 别名
  useEffect(() => {
    const root = settings.projectRoot;
    if (!shouldDetectMine(root, localStorage.getItem(MINE_ROOT_STORAGE_KEY))) return;
    let cancelled = false;
    detectProjectPackages(root)
      .then((ids) => {
        if (cancelled) return;
        if (ids.length > 0) {
          setAliases((prev) => mergeMineAlias(prev, ids));
        }
        localStorage.setItem(MINE_ROOT_STORAGE_KEY, root);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [settings.projectRoot]);

  const latestPayloadRef = useRef<PersistedState>({
    settings,
    aliases,
    history,
    foldRules,
    highlightRules,
    tabs,
    panes,
    activeTabId,
  });
  latestPayloadRef.current = {
    settings,
    aliases,
    history,
    foldRules,
    highlightRules,
    tabs,
    panes,
    activeTabId,
  };
  const dirtyRef = useRef(false);

  // 独立生命周期刷盘：仅在窗口关闭前或 Hook 卸载时兜底写入未落盘的脏快照
  useEffect(() => {
    const flushIfDirty = () => {
      if (!dirtyRef.current) return;
      dirtyRef.current = false;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(latestPayloadRef.current));
      } catch {
        // 忽略本地存储写入异常
      }
    };
    window.addEventListener("beforeunload", flushIfDirty);
    return () => {
      window.removeEventListener("beforeunload", flushIfDirty);
      flushIfDirty();
    };
  }, []);

  // 防抖 400ms 持久化工作区状态到 localStorage；变更 cleanup 仅取消定时器，避免击键/拖拽每帧同步序列化
  useEffect(() => {
    dirtyRef.current = true;
    const timer = window.setTimeout(() => {
      dirtyRef.current = false;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(latestPayloadRef.current));
      } catch {
        // 忽略本地存储写入异常
      }
    }, 400);
    return () => {
      window.clearTimeout(timer);
    };
  }, [settings, aliases, history, foldRules, highlightRules, tabs, panes, activeTabId]);

  const handleExportConfig = async () => {
    const path = await saveDialog({
      defaultPath: `logcat-studio-config-${Date.now()}.json`,
      filters: [{ name: "JSON Config", extensions: ["json"] }],
    });
    if (!path) return;
    try {
      const content = JSON.stringify(
        {
          version: 1,
          settings,
          aliases,
          foldRules,
          highlightRules,
          favorites: history.filter((h) => h.starred),
        },
        null,
        2
      );
      await writeTextFile(path, content);
      showAppToast(tRef.current.configExportedToast, 2500);
    } catch (e) {
      showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
    }
  };

  const handleImportConfig = async () => {
    const picked = await openDialog({
      multiple: false,
      filters: [{ name: "JSON Config", extensions: ["json"] }],
    });
    if (typeof picked !== "string") return;
    try {
      const raw = await readTextFile(picked);
      const parsed = sanitizeImportedConfig(JSON.parse(raw));
      if (parsed.settings) {
        setSettings((prev) => ({ ...prev, ...parsed.settings }));
      }
      if (parsed.aliases) {
        setAliases((prev) => ({ ...prev, ...parsed.aliases }));
      }
      if (parsed.foldRules) {
        setFoldRules(parsed.foldRules);
      }
      if (parsed.highlightRules) {
        setHighlightRules(parsed.highlightRules);
      }
      if (parsed.favorites && parsed.favorites.length > 0) {
        setHistory((prev) => {
          const map = new Map(prev.map((h) => [h.query, h]));
          const usedIds = new Set(prev.map((h) => h.id));
          let seq = 0;
          for (const fav of parsed.favorites ?? []) {
            const existing = map.get(fav.query);
            if (existing) {
              map.set(fav.query, { ...existing, starred: fav.starred });
              continue;
            }
            let safeId = fav.id;
            while (!safeId || usedIds.has(safeId)) {
              safeId = `fav_${Date.now()}_${seq++}`;
            }
            usedIds.add(safeId);
            map.set(fav.query, { ...fav, id: safeId });
          }
          return Array.from(map.values()).slice(0, 60);
        });
      }
      setConfigImportRevision((v) => v + 1);
      const notice =
        parsed.skippedSensitiveKeys.length > 0
          ? tRef.current.configSkippedSensitiveNotice(parsed.skippedSensitiveKeys.join(", "))
          : tRef.current.configImportedToast;
      showAppToast(notice, 3500);
    } catch (e) {
      showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
    }
  };

  const configActionsRef = useRef({
    exportConfig: handleExportConfig,
    importConfig: handleImportConfig,
  });
  configActionsRef.current = {
    exportConfig: handleExportConfig,
    importConfig: handleImportConfig,
  };

  const handleExportConfigStable = useCallback(() => configActionsRef.current.exportConfig(), []);
  const handleImportConfigStable = useCallback(() => configActionsRef.current.importConfig(), []);

  return {
    settings,
    setSettings,
    aliases,
    setAliases,
    history,
    setHistory,
    foldRules,
    setFoldRules,
    highlightRules,
    setHighlightRules,
    tabs,
    setTabs,
    panes,
    setPanes,
    activeTabId,
    setActiveTabId,
    configImportRevision,
    handleExportConfigStable,
    handleImportConfigStable,
  };
}
