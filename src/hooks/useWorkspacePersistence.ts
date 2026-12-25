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
  COMPACT_FORMATTING,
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
import {
  SENSITIVE_SETTING_KEYS,
  normalizeTraySettings,
  sanitizeImportedConfig,
} from "../utils/configBackup";
import { dedupeFoldRules } from "../utils/foldRules";
import { mergeImportedFavorites, normalizeFilterHistory } from "../utils/filterHistory";
import { collectPaneIds, makeLocalId as makeId, pruneSplitTree } from "../utils/splitTree";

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
          if (!pane || typeof pane !== "object") continue;
          const baseFmt =
            pane.formatting?.preset === "compact" ? COMPACT_FORMATTING : STANDARD_FORMATTING;
          const mergedFmt =
            pane.formatting?.preset === "standard"
              ? {
                  ...STANDARD_FORMATTING,
                  softWrap: Boolean(pane.formatting.softWrap),
                }
              : {
                  ...baseFmt,
                  ...(pane.formatting && typeof pane.formatting === "object"
                    ? pane.formatting
                    : {}),
                };
          migratedPanes[id] = {
            ...pane,
            formatting: mergedFmt,
            minEntryId: 0,
            isPaused: false,
            pausedMaxId: null,
          };
        }
        const validPaneIdSet = new Set(Object.keys(migratedPanes));
        const validTabs: LogcatTab[] = [];
        for (const tb of parsed.tabs) {
          if (!tb || typeof tb.id !== "string") continue;
          const prunedRoot = pruneSplitTree(tb.root, validPaneIdSet);
          if (!prunedRoot) continue;
          const leafIds = collectPaneIds(prunedRoot);
          const safeActivePaneId =
            typeof tb.activePaneId === "string" && leafIds.includes(tb.activePaneId)
              ? tb.activePaneId
              : leafIds[0];
          validTabs.push({
            ...tb,
            root: prunedRoot,
            activePaneId: safeActivePaneId,
          });
        }
        if (validTabs.length === 0) {
          throw new Error("No valid tabs in persisted workspace");
        }
        // 清理不再被任何有效标签页引用的孤儿窗格，防止 localStorage 无界残留
        const referencedPaneIds = new Set(validTabs.flatMap((tb) => collectPaneIds(tb.root)));
        const cleanedPanes: Record<string, PaneState> = {};
        for (const pid of referencedPaneIds) {
          if (migratedPanes[pid]) cleanedPanes[pid] = migratedPanes[pid];
        }
        const rawSettings = parsed.settings ?? ({} as Partial<AppSettings>);
        const prevVer = rawSettings.settingsVersion ?? 1;
        const safeBuffers = Array.isArray(rawSettings.buffers)
          ? rawSettings.buffers.filter((b): b is string => typeof b === "string" && b.length > 0)
          : DEFAULT_SETTINGS.buffers;
        const migratedSettings: AppSettings = normalizeTraySettings({
          ...DEFAULT_SETTINGS,
          ...rawSettings,
          buffers: safeBuffers.length > 0 ? safeBuffers : DEFAULT_SETTINGS.buffers,
          darkColors: {
            ...DEFAULT_SETTINGS.darkColors,
            ...(rawSettings.darkColors && typeof rawSettings.darkColors === "object"
              ? rawSettings.darkColors
              : {}),
          },
          lightColors: {
            ...DEFAULT_SETTINGS.lightColors,
            ...(rawSettings.lightColors && typeof rawSettings.lightColors === "object"
              ? rawSettings.lightColors
              : {}),
          },
          clearDeviceOnClear:
            prevVer < 2 ? true : rawSettings.clearDeviceOnClear ?? true,
          settingsVersion: 3,
        });
        const rawAliases: PackageAliases = {
          mine: [],
          ...(parsed.aliases && typeof parsed.aliases === "object" ? parsed.aliases : {}),
        };
        if (prevVer < 3) {
          if (rawAliases.eu && rawAliases.eu.length === 0) delete rawAliases.eu;
          if (rawAliases.us && rawAliases.us.length === 0) delete rawAliases.us;
        }
        const activeTabId = validTabs.some((tb) => tb.id === parsed.activeTabId)
          ? parsed.activeTabId
          : validTabs[0].id;
        return {
          ...parsed,
          tabs: validTabs,
          activeTabId,
          panes: cleanedPanes,
          settings: migratedSettings,
          aliases: rawAliases,
          history: normalizeFilterHistory(parsed.history),
          foldRules: dedupeFoldRules(Array.isArray(parsed.foldRules) ? parsed.foldRules : []),
          highlightRules: Array.isArray(parsed.highlightRules) ? parsed.highlightRules : [],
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
    let storedRoot: string | null = null;
    try {
      storedRoot = localStorage.getItem(MINE_ROOT_STORAGE_KEY);
    } catch {
      return;
    }
    if (!shouldDetectMine(root, storedRoot)) return;
    let cancelled = false;
    detectProjectPackages(root)
      .then((ids) => {
        if (cancelled) return;
        if (ids.length > 0) {
          setAliases((prev) => mergeMineAlias(prev, ids));
        }
        try {
          localStorage.setItem(MINE_ROOT_STORAGE_KEY, root);
        } catch {
          // 忽略受限存储异常
        }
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
  const lastQuotaToastAtRef = useRef(0);

  const writeWorkspaceToStorage = (payload: PersistedState) => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // 若触发 QuotaExceededError，保留全部收藏并裁剪非收藏历史后重试一次
      try {
        const trimmed = {
          ...payload,
          history: payload.history.filter((h) => h.starred),
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
      } catch {
        // 二次降级仍失败时节流提示用户（每 30 秒最多提示一次），避免配置修改在重启后静默丢失
        const now = Date.now();
        if (now - lastQuotaToastAtRef.current >= 30_000) {
          lastQuotaToastAtRef.current = now;
          showAppToast(tRef.current.toastStorageQuotaExceeded, 4500);
        }
      }
    }
  };

  // 独立生命周期刷盘：仅在窗口关闭前或 Hook 卸载时兜底写入未落盘的脏快照
  useEffect(() => {
    const flushIfDirty = () => {
      if (!dirtyRef.current) return;
      dirtyRef.current = false;
      writeWorkspaceToStorage(latestPayloadRef.current);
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
      writeWorkspaceToStorage(latestPayloadRef.current);
    }, 400);
    return () => {
      window.clearTimeout(timer);
    };
  }, [settings, aliases, history, foldRules, highlightRules, tabs, panes, activeTabId]);

  const handleExportConfig = async () => {
    let path: string | null = null;
    try {
      path = await saveDialog({
        defaultPath: `logcat-studio-config-${Date.now()}.json`,
        filters: [{ name: "JSON Config", extensions: ["json"] }],
      });
    } catch (e) {
      showAppToast(tRef.current.toastActionFailed(String(e)), 3000);
      return;
    }
    if (!path) return;
    try {
      // 导出时同步剥离本机敏感路径与外部命令模板，与导入白名单保持对称；显式导出 keymap 以便还原全默认状态
      const exportSettings: Partial<AppSettings> = {
        ...settings,
        keymap: settings.keymap ?? {},
      };
      for (const k of SENSITIVE_SETTING_KEYS) {
        delete exportSettings[k];
      }
      const content = JSON.stringify(
        {
          version: 1,
          settings: exportSettings,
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
    let picked: string | string[] | null;
    try {
      picked = await openDialog({
        multiple: false,
        filters: [{ name: "JSON Config", extensions: ["json"] }],
      });
    } catch (e) {
      showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
      return;
    }
    if (typeof picked !== "string") return;
    try {
      const raw = await readTextFile(picked);
      const parsed = sanitizeImportedConfig(JSON.parse(raw));
      if (parsed.settings) {
        const importedSettings = parsed.settings;
        setSettings((prev) => {
          const next: AppSettings = { ...prev, ...importedSettings };
          if (
            "keymap" in importedSettings &&
            Object.keys(importedSettings.keymap ?? {}).length === 0
          ) {
            delete next.keymap;
          }
          return normalizeTraySettings(next);
        });
      }
      if (parsed.aliases) {
        const importedAliases = parsed.aliases;
        setAliases((prev) => {
          const next: PackageAliases = { ...prev };
          for (const [k, v] of Object.entries(importedAliases)) {
            // 团队模板中的空 `mine: []` 不覆盖本机已自动探测的工程包名
            if (k === "mine" && v.length === 0 && (prev.mine?.length ?? 0) > 0) {
              continue;
            }
            next[k] = v;
          }
          return next;
        });
      }
      if (parsed.foldRules) {
        setFoldRules(parsed.foldRules);
      }
      if (parsed.highlightRules) {
        setHighlightRules(parsed.highlightRules);
      }
      if (parsed.favorites && parsed.favorites.length > 0) {
        setHistory((prev) => mergeImportedFavorites(prev, parsed.favorites ?? []));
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
