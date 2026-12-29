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
  sanitizeFoldRules,
  sanitizeHighlightRules,
  sanitizeImportedConfig,
  sanitizePackageAliases,
} from "../utils/configBackup";
import { mergeImportedFavorites, normalizeFilterHistory } from "../utils/filterHistory";
import { collectPaneIds, makeLocalId as makeId, pruneSplitTree } from "../utils/splitTree";
import { STORAGE_KEYS } from "../utils/storageKeys";

/** 工作区持久化在 localStorage 中的存储键名 */
const STORAGE_KEY = STORAGE_KEYS.WORKSPACE;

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

/** 对持久化恢复的单个窗格执行运行时类型防卫，防止损坏的 localStorage 字段触发首帧渲染异常。 */
export function sanitizePersistedPane(id: string, raw: unknown): PaneState | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const rawFmt =
    p.formatting && typeof p.formatting === "object"
      ? (p.formatting as Record<string, unknown>)
      : null;
  const preset: "standard" | "compact" | "custom" =
    rawFmt?.preset === "compact"
      ? "compact"
      : rawFmt?.preset === "custom"
        ? "custom"
        : "standard";
  const baseFmt = preset === "compact" ? COMPACT_FORMATTING : STANDARD_FORMATTING;
  const clampInt = (v: unknown, min: number, max: number, fallback: number) =>
    typeof v === "number" && Number.isFinite(v)
      ? Math.max(min, Math.min(max, Math.round(v)))
      : fallback;
  const mergedFmt =
    preset === "standard"
      ? {
          ...STANDARD_FORMATTING,
          showDeltaTime: false,
          softWrap: Boolean(rawFmt?.softWrap),
        }
      : {
          ...baseFmt,
          preset,
          showTimestamp:
            typeof rawFmt?.showTimestamp === "boolean"
              ? rawFmt.showTimestamp
              : baseFmt.showTimestamp,
          timestampFormat:
            rawFmt?.timestampFormat === "time" || rawFmt?.timestampFormat === "datetime"
              ? rawFmt.timestampFormat
              : baseFmt.timestampFormat,
          showDeltaTime:
            preset === "compact"
              ? false
              : typeof rawFmt?.showDeltaTime === "boolean"
                ? rawFmt.showDeltaTime
                : Boolean(baseFmt.showDeltaTime),
          showPid: typeof rawFmt?.showPid === "boolean" ? rawFmt.showPid : baseFmt.showPid,
          showTid: typeof rawFmt?.showTid === "boolean" ? rawFmt.showTid : baseFmt.showTid,
          showTag: typeof rawFmt?.showTag === "boolean" ? rawFmt.showTag : baseFmt.showTag,
          tagWidth: clampInt(rawFmt?.tagWidth, 8, 60, baseFmt.tagWidth),
          showRepeatedTags:
            typeof rawFmt?.showRepeatedTags === "boolean"
              ? rawFmt.showRepeatedTags
              : baseFmt.showRepeatedTags,
          showPackage:
            typeof rawFmt?.showPackage === "boolean" ? rawFmt.showPackage : baseFmt.showPackage,
          packageWidth: clampInt(rawFmt?.packageWidth, 10, 80, baseFmt.packageWidth),
          showRepeatedPackages:
            typeof rawFmt?.showRepeatedPackages === "boolean"
              ? rawFmt.showRepeatedPackages
              : baseFmt.showRepeatedPackages,
          softWrap:
            typeof rawFmt?.softWrap === "boolean" ? rawFmt.softWrap : baseFmt.softWrap,
        };
  return {
    id: typeof p.id === "string" && p.id.trim() ? p.id : id,
    deviceSerial: typeof p.deviceSerial === "string" ? p.deviceSerial : "",
    query: typeof p.query === "string" ? p.query : "",
    caseSensitive: Boolean(p.caseSensitive),
    autoScroll: typeof p.autoScroll === "boolean" ? p.autoScroll : true,
    isPaused: false,
    pausedMaxId: null,
    minEntryId: 0,
    findOpen: Boolean(p.findOpen),
    findQuery: typeof p.findQuery === "string" ? p.findQuery : "",
    findRegex: Boolean(p.findRegex),
    findCaseSensitive: Boolean(p.findCaseSensitive),
    formatting: mergedFmt,
  };
}

/** 对持久化恢复的全局设置执行运行时类型校验、数值夹紧与跨版本迁移。 */
export function sanitizePersistedSettings(raw: unknown): AppSettings {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const prevVer = typeof r.settingsVersion === "number" && Number.isFinite(r.settingsVersion) ? r.settingsVersion : 1;
  const clampInt = (v: unknown, min: number, max: number, fallback: number) =>
    typeof v === "number" && Number.isFinite(v)
      ? Math.max(min, Math.min(max, Math.round(v)))
      : fallback;
  const safeBuffers = Array.isArray(r.buffers)
    ? r.buffers.filter((b): b is string => typeof b === "string" && b.length > 0)
    : DEFAULT_SETTINGS.buffers;
  const safeLevelColor = (
    val: unknown,
    fallback: AppSettings["darkColors"]["INFO"]
  ) => {
    if (!val || typeof val !== "object") return { ...fallback };
    const src = val as Record<string, unknown>;
    return {
      fg: typeof src.fg === "string" && src.fg.trim() ? src.fg : fallback.fg,
      badgeBg:
        typeof src.badgeBg === "string" && src.badgeBg.trim() ? src.badgeBg : fallback.badgeBg,
      badgeFg:
        typeof src.badgeFg === "string" && src.badgeFg.trim() ? src.badgeFg : fallback.badgeFg,
    };
  };
  const safeColors = (val: unknown, fallback: AppSettings["darkColors"]): AppSettings["darkColors"] => {
    if (!val || typeof val !== "object") return { ...fallback };
    const src = val as Record<string, unknown>;
    return {
      VERBOSE: safeLevelColor(src.VERBOSE, fallback.VERBOSE),
      DEBUG: safeLevelColor(src.DEBUG, fallback.DEBUG),
      INFO: safeLevelColor(src.INFO, fallback.INFO),
      WARN: safeLevelColor(src.WARN, fallback.WARN),
      ERROR: safeLevelColor(src.ERROR, fallback.ERROR),
      ASSERT: safeLevelColor(src.ASSERT, fallback.ASSERT),
    };
  };
  const recordBitRateMb =
    typeof r.recordBitRateMb === "number" && Number.isFinite(r.recordBitRateMb)
      ? Math.max(1, Math.min(24, Math.round(r.recordBitRateMb)))
      : DEFAULT_SETTINGS.recordBitRateMb;
  return normalizeTraySettings({
    ...DEFAULT_SETTINGS,
    themeMode:
      r.themeMode === "dark" || r.themeMode === "light" || r.themeMode === "system"
        ? r.themeMode
        : DEFAULT_SETTINGS.themeMode,
    language:
      r.language === "zh" || r.language === "en" || r.language === "auto"
        ? r.language
        : DEFAULT_SETTINGS.language,
    fontSize: clampInt(r.fontSize, 10, 22, DEFAULT_SETTINGS.fontSize),
    maxBufferMb: clampInt(r.maxBufferMb, 1, 256, DEFAULT_SETTINGS.maxBufferMb),
    buffers: safeBuffers.length > 0 ? safeBuffers : DEFAULT_SETTINGS.buffers,
    defaultNewTabQuery:
      typeof r.defaultNewTabQuery === "string"
        ? r.defaultNewTabQuery
        : DEFAULT_SETTINGS.defaultNewTabQuery,
    adbPath: typeof r.adbPath === "string" ? r.adbPath : DEFAULT_SETTINGS.adbPath,
    projectRoot: typeof r.projectRoot === "string" ? r.projectRoot : DEFAULT_SETTINGS.projectRoot,
    mappingPath: typeof r.mappingPath === "string" ? r.mappingPath : DEFAULT_SETTINGS.mappingPath,
    jadxPath: typeof r.jadxPath === "string" ? r.jadxPath : DEFAULT_SETTINGS.jadxPath,
    iosEnabled: typeof r.iosEnabled === "boolean" ? r.iosEnabled : DEFAULT_SETTINGS.iosEnabled,
    iosDdiDir: typeof r.iosDdiDir === "string" ? r.iosDdiDir : DEFAULT_SETTINGS.iosDdiDir,
    externalEditorCmd:
      typeof r.externalEditorCmd === "string"
        ? r.externalEditorCmd
        : DEFAULT_SETTINGS.externalEditorCmd,
    clearDeviceOnClear:
      prevVer < 2
        ? true
        : typeof r.clearDeviceOnClear === "boolean"
          ? r.clearDeviceOnClear
          : true,
    recordSize: typeof r.recordSize === "string" ? r.recordSize : DEFAULT_SETTINGS.recordSize,
    recordBitRateMb,
    recordShowTouches:
      typeof r.recordShowTouches === "boolean"
        ? r.recordShowTouches
        : DEFAULT_SETTINGS.recordShowTouches,
    recordIosAudio:
      typeof r.recordIosAudio === "boolean"
        ? r.recordIosAudio
        : DEFAULT_SETTINGS.recordIosAudio,
    showTrayIcon:
      typeof r.showTrayIcon === "boolean" ? r.showTrayIcon : DEFAULT_SETTINGS.showTrayIcon,
    hideDockIcon:
      typeof r.hideDockIcon === "boolean" ? r.hideDockIcon : DEFAULT_SETTINGS.hideDockIcon,
    closeToTray:
      typeof r.closeToTray === "boolean" ? r.closeToTray : DEFAULT_SETTINGS.closeToTray,
    keymap:
      r.keymap && typeof r.keymap === "object"
        ? (r.keymap as AppSettings["keymap"])
        : undefined,
    darkColors: safeColors(r.darkColors, DEFAULT_SETTINGS.darkColors),
    lightColors: safeColors(r.lightColors, DEFAULT_SETTINGS.lightColors),
    settingsVersion: 3,
  });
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
          const safePane = sanitizePersistedPane(id, pane);
          if (safePane) migratedPanes[id] = safePane;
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
            title: typeof tb.title === "string" && tb.title.trim() ? tb.title : "Logcat",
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
        const prevVer =
          typeof rawSettings.settingsVersion === "number" &&
          Number.isFinite(rawSettings.settingsVersion)
            ? rawSettings.settingsVersion
            : 1;
        const migratedSettings = sanitizePersistedSettings(rawSettings);
        const rawAliases: PackageAliases = {
          mine: [],
          ...sanitizePackageAliases(parsed.aliases),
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
          foldRules: sanitizeFoldRules(parsed.foldRules),
          highlightRules: sanitizeHighlightRules(parsed.highlightRules),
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
    let storedRoot: string | null;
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

  const writeWorkspaceToStorage = useCallback(
    (payload: PersistedState) => {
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
    },
    [showAppToast]
  );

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
  }, [writeWorkspaceToStorage]);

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
  }, [
    settings,
    aliases,
    history,
    foldRules,
    highlightRules,
    tabs,
    panes,
    activeTabId,
    writeWorkspaceToStorage,
  ]);

  const pickingDialogRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleExportConfig = async () => {
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      let path: string | null = null;
      try {
        path = await saveDialog({
          defaultPath: `logcat-studio-config-${Date.now()}.json`,
          filters: [{ name: "JSON Config", extensions: ["json"] }],
        });
      } catch (e) {
        if (mountedRef.current) {
          showAppToast(tRef.current.toastActionFailed(String(e)), 3000);
        }
        return;
      }
      if (!path || !mountedRef.current) return;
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
        if (mountedRef.current) {
          showAppToast(tRef.current.configExportedToast, 2500);
        }
      } catch (e) {
        if (mountedRef.current) {
          showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
        }
      }
    } finally {
      pickingDialogRef.current = false;
    }
  };

  const handleImportConfig = async () => {
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      let picked: string | string[] | null;
      try {
        picked = await openDialog({
          multiple: false,
          filters: [{ name: "JSON Config", extensions: ["json"] }],
        });
      } catch (e) {
        if (mountedRef.current) {
          showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
        }
        return;
      }
      if (typeof picked !== "string" || !mountedRef.current) return;
      try {
        const raw = await readTextFile(picked);
        if (!mountedRef.current) return;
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
        if (mountedRef.current) {
          showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
        }
      }
    } finally {
      pickingDialogRef.current = false;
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
