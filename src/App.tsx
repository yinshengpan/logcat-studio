/**
 * @file 应用主容器组件模块
 * 负责多标签页与二叉分屏树状态管理、工作区持久化与版本迁移、全局快捷键响应、
 * Rust 后端配置与设备列表同步、分屏时间轴联动以及各类全局弹窗编排。
 */

import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { BookOpen, CircleArrowUp, KeyRound, Languages, Link2, Moon, Plus, Settings, Sun, X } from "lucide-react";
import {
  AppSettings,
  DEFAULT_SETTINGS,
  DeviceInfo,
  FilterHistoryItem,
  FoldRule,
  HighlightRule,
  LogcatTab,
  PackageAliases,
  PaneState,
  QueryEvalResult,
  SelectionInfo,
  STANDARD_FORMATTING,
  XlogScanResult,
} from "./types";
import { LogcatPane } from "./components/LogcatPane";
import { SplitView } from "./components/SplitView";
import { GlobalTooltip } from "./components/GlobalTooltip";
import { ConfirmModal } from "./components/modals/ConfirmModal";
import { checkForUpdate, type UpdateCheckResult } from "./utils/updateCheck";
import { formatBytes } from "./utils/formatters";
import { MINE_ROOT_STORAGE_KEY, mergeMineAlias, shouldDetectMine } from "./utils/aliases";
import { IS_MAC } from "./utils/platform";
import { sanitizeImportedConfig } from "./utils/configBackup";
import { applyQuickLevelQuery, setPackageFilterQuery } from "./utils/querySyntax";
import {
  collectPaneIds,
  makeLocalId as makeId,
  splitTreeInsert,
  splitTreeRemove,
  splitTreeUpdateRatio,
} from "./utils/splitTree";
import { I18N, resolveLanguage } from "./i18n";

// 全局业务弹窗按需懒加载：拆分主包体积，首次打开对应弹窗时才下载其代码块
const SettingsModal = lazy(() =>
  import("./components/modals/SettingsModal").then((m) => ({ default: m.SettingsModal }))
);
const XlogDecodeModal = lazy(() =>
  import("./components/modals/XlogDecodeModal").then((m) => ({ default: m.XlogDecodeModal }))
);
const GuideModal = lazy(() =>
  import("./components/modals/GuideModal").then((m) => ({ default: m.GuideModal }))
);
const PackageAliasesModal = lazy(() =>
  import("./components/modals/PackageAliasesModal").then((m) => ({
    default: m.PackageAliasesModal,
  }))
);
const WifiAdbModal = lazy(() =>
  import("./components/modals/WifiAdbModal").then((m) => ({ default: m.WifiAdbModal }))
);
const ModifyViewsModal = lazy(() =>
  import("./components/modals/ModifyViewsModal").then((m) => ({ default: m.ModifyViewsModal }))
);
const ScreenshotModal = lazy(() =>
  import("./components/modals/ScreenshotModal").then((m) => ({ default: m.ScreenshotModal }))
);
const JsonViewerModal = lazy(() =>
  import("./components/modals/JsonViewerModal").then((m) => ({ default: m.JsonViewerModal }))
);

/** 工作区持久化在 localStorage 中的存储键名 */
const STORAGE_KEY = "logcat_studio_workspace_v1";

/** 持久化到本地存储的完整工作区快照结构 */
interface PersistedState {
  /** 全局应用设置 */
  settings: AppSettings;
  /** 包名别名映射表 */
  aliases: PackageAliases;
  /** 筛选历史与收藏列表 */
  history: FilterHistoryItem[];
  /** 日志自动折叠规则列表 */
  foldRules: FoldRule[];
  /** 关键词高亮规则列表 */
  highlightRules?: HighlightRule[];
  /** 已打开的标签页列表 */
  tabs: LogcatTab[];
  /** 所有分屏窗格的状态映射表（以 paneId 为键） */
  panes: Record<string, PaneState>;
  /** 当前处于激活状态的标签页 ID */
  activeTabId: string;
}

/**
 * 从 localStorage 恢复工作区状态并执行跨版本数据结构迁移；若无缓存或数据损坏则初始化默认单窗格工作区。
 * @returns 初始化完成的工作区完整状态对象
 */
function createInitialWorkspace(): PersistedState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as PersistedState;
      if (parsed.tabs?.length > 0 && parsed.panes && parsed.activeTabId) {
        const migratedPanes: Record<string, PaneState> = {};
        for (const [id, pane] of Object.entries(parsed.panes)) {
          // 每次重启后重置运行期临时状态（清屏水位线与暂停标记），避免残留上次会话的条目 ID 导致日志不可见
          const basePane: PaneState = {
            ...pane,
            minEntryId: 0,
            isPaused: false,
            pausedMaxId: null,
          };
          // 若窗格采用 standard 预设，同步合入最新标准列宽配置并保留用户单独切换的 softWrap 状态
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
        // 根据 settingsVersion 执行渐进式配置迁移，兼容旧版本工作区缓存
        const prevVer = parsed.settings?.settingsVersion ?? 1;
        const migratedSettings: AppSettings = {
          ...DEFAULT_SETTINGS,
          ...parsed.settings,
          // v2 起默认开启清屏时同步清空设备缓冲区
          clearDeviceOnClear:
            prevVer < 2
              ? true
              : parsed.settings?.clearDeviceOnClear ?? true,
          settingsVersion: 3,
        };
        const rawAliases: PackageAliases = { mine: [], ...parsed.aliases };
        // v3 起移除默认预置但为空的 eu/us 占位别名，避免筛选栏出现无效预设按钮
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

/**
 * Logcat Studio 根应用组件。
 * 维护全局配置、设备列表、多标签分屏工作区以及前后端 IPC 同步状态。
 * @returns 应用主界面 JSX 元素
 */
export function App() {
  // 仅在首次挂载时同步读取并迁移本地工作区状态，避免后续重渲染重复反序列化
  const initial = useMemo(() => createInitialWorkspace(), []);
  const [settings, setSettings] = useState<AppSettings>(initial.settings);
  const [aliases, setAliases] = useState<PackageAliases>(initial.aliases);
  const [history, setHistory] = useState<FilterHistoryItem[]>(initial.history);
  const [foldRules, setFoldRules] = useState<FoldRule[]>(initial.foldRules);
  const [highlightRules, setHighlightRules] = useState<HighlightRule[]>(initial.highlightRules || []);
  const [paneSelections, setPaneSelections] = useState<Record<string, SelectionInfo | null>>({});
  const [paneRecordings, setPaneRecordings] = useState<Record<string, number | null>>({});
  const [tabCtxMenu, setTabCtxMenu] = useState<{ x: number; y: number; tabId: string } | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [appToast, setAppToast] = useState<string | null>(null);
  const appToastTimerRef = useRef<number | null>(null);
  const showAppToast = useCallback((msg: string, ms = 3000) => {
    setAppToast(msg);
    if (appToastTimerRef.current !== null) window.clearTimeout(appToastTimerRef.current);
    appToastTimerRef.current = window.setTimeout(() => {
      appToastTimerRef.current = null;
      setAppToast(null);
    }, ms);
  }, []);
  useEffect(
    () => () => {
      if (appToastTimerRef.current !== null) window.clearTimeout(appToastTimerRef.current);
    },
    []
  );
  const [configImportRevision, setConfigImportRevision] = useState(0);
  const [devicesLoaded, setDevicesLoaded] = useState(false);
  const [tabs, setTabs] = useState<LogcatTab[]>(initial.tabs);
  const [panes, setPanes] = useState<Record<string, PaneState>>(initial.panes);
  const [activeTabId, setActiveTabId] = useState<string>(initial.activeTabId);

  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [adbPathResolved, setAdbPathResolved] = useState<string | null>(null);
  const [adbSourceResolved, setAdbSourceResolved] = useState<"custom" | "system" | "bundled" | null>(null);
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
  const [paneStats, setPaneStats] = useState<
    Record<string, { evalRes: QueryEvalResult; streamKey: string }>
  >({});
  const [seenPackages, setSeenPackages] = useState<string[]>([]);
  // 多分屏时间轴同步开关及锚点消息；附加 nonce 确保重复点击相同时间戳日志也能再次触发同步
  const [timelineSyncEnabled, setTimelineSyncEnabled] = useState(false);
  const [timelineSyncTarget, setTimelineSyncTarget] = useState<{
    sourcePaneId: string;
    timestampSec: number;
    timestampNanos: number;
    nonce: number;
  } | null>(null);
  // 后端完成包名别名同步后的递增版本号，用于通知各窗格立即重新评估当前查询
  const [aliasesSyncedTick, setAliasesSyncedTick] = useState(0);

  // 各类弹窗显隐与上下文状态
  const [modifyViewsPaneId, setModifyViewsPaneId] = useState<string | null>(null);
  const [showAliasesModal, setShowAliasesModal] = useState(false);
  const [showGuideModal, setShowGuideModal] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  /** 是否已发现新版本（用于让工具栏更新按钮高亮为强调色） */
  const [hasNewVersion, setHasNewVersion] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showWifiModal, setShowWifiModal] = useState(false);
  const [showXlogModal, setShowXlogModal] = useState(false);
  const [xlogInitialTarget, setXlogInitialTarget] = useState<{ path: string; nonce: number } | null>(null);
  const [screenshotData, setScreenshotData] = useState<{
    dataUrl: string;
    model: string;
  } | null>(null);
  const [jsonModalText, setJsonModalText] = useState<string | null>(null);
  const [retraceModalText, setRetraceModalText] = useState<string | null>(null);
  const [mappingInfo, setMappingInfo] = useState<{ classes: number; methods: number } | null>(
    null
  );

  // 根据配置的源码根目录自动识别项目 applicationId，并合入 package:mine 别名
  useEffect(() => {
    const root = settings.projectRoot;
    // 同一项目根目录仅自动探测一次，防止用户手动删除 mine 条目后被反复自动加回
    if (!shouldDetectMine(root, localStorage.getItem(MINE_ROOT_STORAGE_KEY))) return;
    let cancelled = false;
    invoke<string[]>("detect_project_packages", { projectRoot: root })
      .then((ids) => {
        if (cancelled) return;
        if (ids.length > 0) {
          setAliases((prev) => mergeMineAlias(prev, ids));
        }
        localStorage.setItem(MINE_ROOT_STORAGE_KEY, root);
      })
      .catch(() => {});
    return () => {
      // 防止 projectRoot 快速切换时旧异步结果覆盖新状态
      cancelled = true;
    };
  }, [settings.projectRoot]);

  // 当配置了 R8/ProGuard mapping.txt 路径时通知后端加载映射表；清空时同步清除后端已加载映射
  useEffect(() => {
    const path = settings.mappingPath;
    if (!path) {
      setMappingInfo(null);
      invoke("load_mapping_file", { path: "" }).catch(() => {});
      return;
    }
    let cancelled = false;
    invoke<{ classes: number; methods: number }>("load_mapping_file", { path })
      .then((info) => !cancelled && setMappingInfo(info))
      .catch((e) => {
        if (!cancelled) {
          setMappingInfo(null);
          showAppToast(tRef.current.toastActionFailed(`mapping.txt: ${String(e)}`), 4000);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [settings.mappingPath, showAppToast]);
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTabTitle, setEditingTabTitle] = useState("");
  const draggingTabIdRef = useRef<string | null>(null);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [dragOverTabId, setDragOverTabId] = useState<string | null>(null);

  const hasOpenModal =
    Boolean(modifyViewsPaneId) ||
    showAliasesModal ||
    showGuideModal ||
    showSettingsModal ||
    showWifiModal ||
    showXlogModal ||
    Boolean(screenshotData) ||
    Boolean(jsonModalText) ||
    retraceModalText !== null;

  // 点击外部或按 Esc 关闭标签页右键菜单
  useEffect(() => {
    if (!tabCtxMenu) return;
    const close = () => setTabCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setTabCtxMenu(null);
      }
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [tabCtxMenu]);

  // 监听操作系统浅色/深色主题变化，以支持 themeMode === "system" 自动切换
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, []);

  const resolvedLang = resolveLanguage(settings.language);
  const t = I18N[resolvedLang];

  /** 查询 GitHub 最新 Release；`silent` 为启动时的静默检查（仅在有新版本时弹窗，失败不打扰） */
  const runUpdateCheck = useCallback(
    async (silent: boolean) => {
      try {
        const res = await checkForUpdate(await getVersion());
        setHasNewVersion(res.hasUpdate);
        if (res.hasUpdate) setUpdateInfo(res);
        else if (!silent) showAppToast(t.updateUpToDate(res.current));
      } catch {
        if (!silent) showAppToast(t.updateCheckFailed, 4000);
      }
    },
    [showAppToast, t]
  );
  const runUpdateCheckRef = useRef(runUpdateCheck);
  runUpdateCheckRef.current = runUpdateCheck;
  useEffect(() => {
    const timer = window.setTimeout(() => void runUpdateCheckRef.current(true), 3000);
    return () => window.clearTimeout(timer);
  }, []);

  const resolvedTheme: "dark" | "light" =
    settings.themeMode === "system"
      ? systemDark
        ? "dark"
        : "light"
      : settings.themeMode;

  const themeModeLabel =
    settings.themeMode === "dark"
      ? t.themeDark
      : settings.themeMode === "light"
      ? t.themeLight
      : t.themeAuto;

  // 同步 HTML 根节点的 data-theme 属性必须在 useLayoutEffect 中先于子组件 useEffect 执行，
  // 确保 LogViewport 的标记轨道 Canvas 读取到切换后的最新 CSS 变量
  useLayoutEffect(() => {
    document.documentElement.setAttribute("data-theme", resolvedTheme);
    document.documentElement.lang = resolvedLang === "zh" ? "zh-CN" : "en";
  }, [resolvedTheme, resolvedLang]);
  useEffect(() => {
    invoke("set_window_theme", { theme: settings.themeMode }).catch(() => {});
  }, [settings.themeMode]);

  // 将工作区状态防抖（400ms）持久化到 localStorage，并在窗口关闭前兜底刷盘，避免拖拽分屏/列宽时高频同步序列化
  useEffect(() => {
    const persist = () => {
      try {
        const payload: PersistedState = {
          settings,
          aliases,
          history,
          foldRules,
          highlightRules,
          tabs,
          panes,
          activeTabId,
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
      } catch {
        // 忽略浏览器本地存储配额超限等写入异常
      }
    };
    const timer = window.setTimeout(persist, 400);
    window.addEventListener("beforeunload", persist);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("beforeunload", persist);
    };
  }, [settings, aliases, history, foldRules, highlightRules, tabs, panes, activeTabId]);

  // 同步前端配置至 Rust 后端并订阅 ADB 设备列表实时变更事件
  useEffect(() => {
    invoke<{ path: string | null; source: "custom" | "system" | "bundled" | null }>("set_adb_path", {
      path: settings.adbPath || null,
    })
      .then((res) => {
        setAdbPathResolved(res.path);
        setAdbSourceResolved(res.source);
      })
      .catch(() => {});
  }, [settings.adbPath]);

  // 同步单设备环形缓冲区容量上限至后端
  useEffect(() => {
    invoke("set_max_buffer_mb", { mb: settings.maxBufferMb }).catch(() => {});
  }, [settings.maxBufferMb]);

  // 同步包名别名至后端，并在成功后递增 aliasesSyncedTick 触发各窗格重新执行过滤
  useEffect(() => {
    invoke("set_package_aliases", { aliases })
      .then(() => setAliasesSyncedTick((v) => v + 1))
      .catch(() => {});
  }, [aliases]);

  // 启动时主动拉取一次已连接设备，并监听后端推送的 devices-changed 事件保持列表实时更新
  useEffect(() => {
    invoke<DeviceInfo[]>("list_connected_devices")
      .then((list) => {
        setDevices(list);
        setDevicesLoaded(true);
      })
      .catch(() => {
        setDevicesLoaded(true);
      });
    const unlisten = listen<DeviceInfo[]>("devices-changed", (ev) => {
      setDevices(ev.payload);
      setDevicesLoaded(true);
    });
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, []);

  // 当设备列表变化（如移除离线文件）后，同步复位所有引用失效 offline://N 的窗格
  const panesRef = useRef(panes);
  panesRef.current = panes;
  useEffect(() => {
    if (!devicesLoaded) return;
    const validSet = new Set(devices.map((d) => d.serial));
    const fallback = devices.find((d) => d.state === "device")?.serial || devices[0]?.serial || "";
    const resetToEmptyIds = Object.values(panesRef.current)
      .filter((p) => p.deviceSerial.startsWith("offline://") && !validSet.has(p.deviceSerial))
      .map((p) => p.id);
    if (resetToEmptyIds.length === 0) return;

    setPanes((prev) => {
      let changed = false;
      const next: Record<string, PaneState> = {};
      for (const [id, p] of Object.entries(prev)) {
        if (p.deviceSerial.startsWith("offline://") && !validSet.has(p.deviceSerial)) {
          changed = true;
          next[id] = {
            ...p,
            deviceSerial: fallback,
            minEntryId: 0,
            isPaused: false,
            pausedMaxId: null,
          };
        } else {
          next[id] = p;
        }
      }
      return changed ? next : prev;
    });
    if (!fallback) {
      setPaneStats((prev) => {
        const copy = { ...prev };
        for (const id of resetToEmptyIds) delete copy[id];
        return copy;
      });
    }
  }, [devices, devicesLoaded]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) || tabs[0],
    [tabs, activeTabId]
  );

  const activePane = panes[activeTab?.activePaneId];

  /** 局部更新指定窗格的状态字段 */
  const updatePane = useCallback((paneId: string, patch: Partial<PaneState>) => {
    setPanes((prev) => {
      const cur = prev[paneId];
      if (!cur) return prev;
      return { ...prev, [paneId]: { ...cur, ...patch } };
    });
  }, []);

  /** 新建标签页并自动继承当前活动窗格设备/格式或回退至首台在线设备 */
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

  // 按 paneId 缓存稳定的分屏回调集合（声明在 cleanupRemovedPanes 之前以便关闭窗格时同步释放引用）
  const paneCallbacksCacheRef = useRef<
    Map<
      string,
      {
        onFocus: () => void;
        onUpdatePane: (patch: Partial<PaneState>) => void;
        onSplit: (dir: "horizontal" | "vertical") => void;
        onClosePane: () => void;
        onOpenModifyViews: () => void;
        onEmitTimelineAnchor: (timestampSec: number, timestampNanos: number) => void;
      }
    >
  >(new Map());

  /** 统一释放被关闭窗格的后端缓存与前端映射状态，防止内存泄漏 */
  const cleanupRemovedPanes = useCallback((idsToRemove: string[]) => {
    if (idsToRemove.length === 0) return;
    for (const pid of idsToRemove) paneCallbacksCacheRef.current.delete(pid);
    invoke("dispose_panes", { paneIds: idsToRemove }).catch(() => {});
    setPanes((prev) => {
      const copy = { ...prev };
      for (const pid of idsToRemove) delete copy[pid];
      return copy;
    });
    setPaneStats((prev) => {
      const copy = { ...prev };
      for (const pid of idsToRemove) delete copy[pid];
      return copy;
    });
    setPaneSelections((prev) => {
      const copy = { ...prev };
      for (const pid of idsToRemove) delete copy[pid];
      return copy;
    });
    setPaneRecordings((prev) => {
      const copy = { ...prev };
      for (const pid of idsToRemove) delete copy[pid];
      return copy;
    });
  }, []);

  /** 关闭指定标签页（至少保留一个标签页），并通知后端释放其关联的所有窗格资源 */
  const closeTab = useCallback(
    (tabId: string) => {
      if (tabs.length <= 1) return;
      const target = tabs.find((t) => t.id === tabId);
      const nextTabs = tabs.filter((t) => t.id !== tabId);
      setTabs(nextTabs);
      if (target) {
        cleanupRemovedPanes(collectPaneIds(target.root));
      }
      if (activeTabId === tabId) {
        setActiveTabId(nextTabs[nextTabs.length - 1].id);
      }
    },
    [tabs, activeTabId, cleanupRemovedPanes]
  );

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
    [panes]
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
    [tabs, cleanupRemovedPanes]
  );

  /** 关闭除指定标签页外的所有其他标签页，并释放其关联窗格资源 */
  const closeOtherTabs = useCallback(
    (keepTabId: string) => {
      const removed = tabs.filter((t) => t.id !== keepTabId);
      if (removed.length === 0) return;
      cleanupRemovedPanes(removed.flatMap((t) => collectPaneIds(t.root)));
      setTabs(tabs.filter((t) => t.id === keepTabId));
      setActiveTabId(keepTabId);
    },
    [tabs, cleanupRemovedPanes]
  );

  /** 关闭指定标签页右侧的所有标签页 */
  const closeTabsToRight = useCallback(
    (tabId: string) => {
      const idx = tabs.findIndex((t) => t.id === tabId);
      if (idx === -1 || idx === tabs.length - 1) return;
      const removed = tabs.slice(idx + 1);
      cleanupRemovedPanes(removed.flatMap((t) => collectPaneIds(t.root)));
      const kept = tabs.slice(0, idx + 1);
      setTabs(kept);
      if (!kept.some((t) => t.id === activeTabId)) {
        setActiveTabId(kept[kept.length - 1].id);
      }
    },
    [tabs, activeTabId, cleanupRemovedPanes]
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

  // 注册全局快捷键（macOS Cmd / Windows·Linux Ctrl）：支持弹窗 Esc 关闭与快捷键隔离、新建/关闭、查找带入选区、聚焦筛选框、清屏、分屏、字号缩放与设置
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // 拦截 WebView2 / 浏览器默认 F5 刷新，避免误触丢失日志流与运行状态
      if (e.key === "F5") {
        e.preventDefault();
        return;
      }

      // 若当前存在打开的模态弹窗（含子组件渲染的 ConfirmModal 等 aria-modal 对话框）：
      // 顶层业务弹窗由 Escape 关闭（若弹窗自身捕获监听器已处理则跳过），其余工作区全局快捷键一律禁止穿透触发
      if (hasOpenModal) {
        if (e.key === "Escape" && !e.defaultPrevented) {
          e.preventDefault();
          setModifyViewsPaneId(null);
          setShowAliasesModal(false);
          setShowGuideModal(false);
          setShowSettingsModal(false);
          setShowWifiModal(false);
          setShowXlogModal(false);
          setXlogInitialTarget(null);
          setScreenshotData(null);
          setJsonModalText(null);
          setRetraceModalText(null);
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
        // 拦截 Ctrl/Cmd+R 页面刷新与 Ctrl/Cmd+P 打印弹窗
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
          // 存在分屏时 Cmd+W 优先关闭当前分屏窗格，单窗格时再关闭整个标签页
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
          // 通过自定义事件通知目标 LogcatPane 执行清屏，确保触发其内部的逻辑水位线与设备清屏逻辑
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
        setShowSettingsModal(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    hasOpenModal,
    tabs,
    activeTab,
    activePane,
    editingTabId,
    createNewTab,
    closeTab,
    closeSplitPane,
    splitPane,
    updatePane,
  ]);

  /** 将查询语句写入最近历史（最多保留 50 条），并支持从 `name:` 提取展示名称或切换收藏星标 */
  const handleSaveHistory = useCallback((query: string, toggleStar?: boolean) => {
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
  }, []);

  /** 将指定包名去重追加到对应别名组下 */
  const handleBindPackageToAlias = useCallback((aliasKey: string, pkg: string) => {
    setAliases((prev) => {
      const cur = prev[aliasKey] || [];
      if (cur.includes(pkg)) return prev;
      return { ...prev, [aliasKey]: [...cur, pkg] };
    });
  }, []);

  const handleToggleStarHistory = useCallback((id: string) => {
    setHistory((prev) => prev.map((h) => (h.id === id ? { ...h, starred: !h.starred } : h)));
  }, []);
  const handleDeleteHistory = useCallback((id: string) => {
    setHistory((prev) => prev.filter((h) => h.id !== id));
  }, []);
  const handleAddFoldRule = useCallback((rule: FoldRule) => {
    setFoldRules((prev) => [...prev, rule]);
  }, []);
  const handleOpenSettings = useCallback(() => setShowSettingsModal(true), []);
  const handleOpenAliasesModal = useCallback(() => setShowAliasesModal(true), []);
  const handleOpenWifiModal = useCallback(() => setShowWifiModal(true), []);
  const handleOpenScreenshot = useCallback((dataUrl: string, model: string) => {
    setScreenshotData({ dataUrl, model });
  }, []);
  const handleOpenJsonModal = useCallback((jsonText: string) => setJsonModalText(jsonText), []);
  const handleOpenRetraceModal = useCallback((text: string) => setRetraceModalText(text), []);
  const handleCloseScreenshot = useCallback(() => setScreenshotData(null), []);
  const handleCloseJson = useCallback(() => setJsonModalText(null), []);
  const handleCloseRetrace = useCallback(() => setRetraceModalText(null), []);
  const handleCloseGuide = useCallback(() => setShowGuideModal(false), []);
  const handleSelectionInfoChange = useCallback((pid: string, info: SelectionInfo | null) => {
    setPaneSelections((prev) => {
      const old = prev[pid];
      if (old?.count === info?.count && old?.deltaMs === info?.deltaMs) return prev;
      return { ...prev, [pid]: info };
    });
  }, []);
  const handleRecordingStatusChange = useCallback((pid: string, sec: number | null) => {
    setPaneRecordings((prev) => (prev[pid] === sec ? prev : { ...prev, [pid]: sec }));
  }, []);
  const handleSuggestionsUpdated = useCallback((pkgs: string[]) => {
    setSeenPackages((prev) => {
      let hasNew = false;
      for (const pkg of pkgs) {
        if (!prev.includes(pkg)) {
          hasNew = true;
          break;
        }
      }
      if (!hasNew) return prev;
      return Array.from(new Set([...prev, ...pkgs])).sort();
    });
  }, []);
  const handleImportedFileDevice = useCallback(
    (serial: string, filterHint?: string | null) => {
      createNewTabRef.current(serial, filterHint || "", undefined);
    },
    []
  );

  // 监听窗口文件拖放事件：仅挂载一次并通过 refs 访问最新回调，避免每次输入重绑与异步卸载泄漏
  const createNewTabRef = useRef(createNewTab);
  createNewTabRef.current = createNewTab;
  const showAppToastRef = useRef(showAppToast);
  showAppToastRef.current = showAppToast;
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent(async (ev) => {
        if (ev.payload.type === "over") {
          setIsDraggingFile(true);
        } else if (ev.payload.type === "leave") {
          setIsDraggingFile(false);
        } else if (ev.payload.type === "drop") {
          setIsDraggingFile(false);
          const droppedPaths = ev.payload.paths;
          const xlogPaths: string[] = [];
          const logcatPaths: string[] = [];
          const unknownPaths: string[] = [];
          for (const p of droppedPaths) {
            if (/\.xlog$/i.test(p)) {
              xlogPaths.push(p);
            } else if (/\.(logcat|json|txt|log)$/i.test(p)) {
              logcatPaths.push(p);
            } else {
              unknownPaths.push(p);
            }
          }
          let openedXlog = false;
          if (xlogPaths.length > 0) {
            setXlogInitialTarget({ path: xlogPaths[0], nonce: Date.now() });
            setShowXlogModal(true);
            openedXlog = true;
          }
          // 探测未知拖入项（支持直接拖入含 .xlog 的目录或无后缀/自定义后缀 xlog 文件）
          let hasUnsupported = false;
          for (const p of unknownPaths) {
            try {
              const probe = await invoke<XlogScanResult>("scan_xlog_target", {
                path: p,
                recursive: true,
              });
              if ((probe.isDir && probe.fileCount > 0) || (!probe.isDir && probe.isLikelyXlog)) {
                if (!openedXlog) {
                  setXlogInitialTarget({ path: p, nonce: Date.now() });
                  setShowXlogModal(true);
                  openedXlog = true;
                }
              } else {
                hasUnsupported = true;
              }
            } catch {
              hasUnsupported = true;
            }
          }
          if (hasUnsupported) {
            showAppToastRef.current(tRef.current.toastUnsupportedDropFile, 3500);
          }
          for (const p of logcatPaths) {
            try {
              const [, serial, filterHint] = await invoke<[DeviceInfo, string, string | null]>(
                "import_logcat_file",
                { filePath: p }
              );
              createNewTabRef.current(serial, filterHint || "", undefined);
            } catch (e) {
              showAppToastRef.current(tRef.current.toastActionFailed(String(e)), 3500);
            }
          }
        }
      })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);

  // 快捷导出/导入 JSON 配置备份（别名、折叠规则、高亮规则、收藏筛选与设置）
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
      await invoke("write_text_file", { filePath: path, content });
      showAppToast(t.configExportedToast, 2500);
    } catch (e) {
      showAppToast(t.toastActionFailed(String(e)), 3500);
    }
  };

  const handleImportConfig = async () => {
    const picked = await openDialog({
      multiple: false,
      filters: [{ name: "JSON Config", extensions: ["json"] }],
    });
    if (typeof picked !== "string") return;
    try {
      const raw = await invoke<string>("read_text_file", { filePath: picked });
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
          for (const fav of parsed.favorites ?? []) {
            map.set(fav.query, fav);
          }
          return Array.from(map.values()).slice(0, 60);
        });
      }
      setConfigImportRevision((v) => v + 1);
      const notice =
        parsed.skippedSensitiveKeys.length > 0
          ? t.configSkippedSensitiveNotice(parsed.skippedSensitiveKeys.join(", "))
          : t.configImportedToast;
      showAppToast(notice, 3500);
    } catch (e) {
      showAppToast(t.toastActionFailed(String(e)), 3500);
    }
  };

  // 通过 ref + 稳定回调包裹弹窗入参，避免日志实时流触发 App 高频重渲染时穿透至 memo 弹窗
  const configActionsRef = useRef({
    exportConfig: handleExportConfig,
    importConfig: handleImportConfig,
  });
  configActionsRef.current = {
    exportConfig: handleExportConfig,
    importConfig: handleImportConfig,
  };
  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const activePaneIdRef = useRef<string | undefined>(activePane?.id);
  activePaneIdRef.current = activePane?.id;
  const modifyViewsPaneIdRef = useRef<string | null>(modifyViewsPaneId);
  modifyViewsPaneIdRef.current = modifyViewsPaneId;
  const tRef = useRef(t);
  tRef.current = t;

  const handleExportConfigStable = useCallback(() => configActionsRef.current.exportConfig(), []);
  const handleImportConfigStable = useCallback(() => configActionsRef.current.importConfig(), []);
  const handleCloseSettings = useCallback(() => setShowSettingsModal(false), []);
  const handleCloseAliases = useCallback(() => setShowAliasesModal(false), []);
  const handleCloseWifi = useCallback(() => setShowWifiModal(false), []);
  const handleCloseXlog = useCallback(() => {
    setShowXlogModal(false);
    setXlogInitialTarget(null);
  }, []);
  const handleOpenDecodedXlog = useCallback(
    async (filePath: string) => {
      try {
        const [, serial, filterHint] = await invoke<[DeviceInfo, string, string | null]>(
          "import_logcat_file",
          { filePath }
        );
        createNewTab(serial, filterHint || "", undefined);
        setShowXlogModal(false);
        setXlogInitialTarget(null);
      } catch (e) {
        showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
      }
    },
    [createNewTab, showAppToast]
  );
  const handleCloseModifyViews = useCallback(() => setModifyViewsPaneId(null), []);
  const handleApplyModifyViews = useCallback(
    (fmt: PaneState["formatting"]) => {
      const pid = modifyViewsPaneIdRef.current;
      if (pid) updatePane(pid, { formatting: fmt });
    },
    [updatePane]
  );
  const handleApplyAliasFilter = useCallback(
    (aliasKey: string) => {
      const pid = activePaneIdRef.current;
      if (!pid) return;
      setPanes((prev) => {
        const cur = prev[pid];
        if (!cur) return prev;
        return {
          ...prev,
          [pid]: { ...cur, query: setPackageFilterQuery(cur.query, aliasKey) },
        };
      });
    },
    []
  );
  const handleRefreshDevices = useCallback(async () => {
    try {
      const list = await invoke<DeviceInfo[]>("list_connected_devices");
      setDevices(list);
      setDevicesLoaded(true);
      return list;
    } catch {
      return devicesRef.current;
    }
  }, []);
  const handleSelectWifiDevice = useCallback(
    async (serial: string) => {
      try {
        const list = await invoke<DeviceInfo[]>("list_connected_devices");
        setDevices(list);
        setDevicesLoaded(true);
      } catch {
        // 忽略刷新异常，仍尝试切换目标序列号
      }
      const pid = activePaneIdRef.current;
      if (pid) {
        updatePane(pid, {
          deviceSerial: serial,
          minEntryId: 0,
          isPaused: false,
          pausedMaxId: null,
        });
      }
      setShowWifiModal(false);
    },
    [updatePane]
  );
  const handleRemoveOfflineDevice = useCallback(
    async (serialToRemove: string) => {
      try {
        await invoke("remove_offline_device", { serial: serialToRemove });
        const remaining = devicesRef.current.filter((d) => d.serial !== serialToRemove);
        const fallback =
          remaining.find((d) => d.state === "device")?.serial || remaining[0]?.serial || "";
        const affectedIds = Object.values(panesRef.current)
          .filter((p) => p.deviceSerial === serialToRemove)
          .map((p) => p.id);
        setPanes((prev) => {
          let changed = false;
          const next: Record<string, PaneState> = {};
          for (const [id, p] of Object.entries(prev)) {
            if (p.deviceSerial === serialToRemove) {
              changed = true;
              next[id] = {
                ...p,
                deviceSerial: fallback,
                minEntryId: 0,
                isPaused: false,
                pausedMaxId: null,
              };
            } else {
              next[id] = p;
            }
          }
          return changed ? next : prev;
        });
        if (!fallback && affectedIds.length > 0) {
          setPaneStats((prev) => {
            const copy = { ...prev };
            for (const id of affectedIds) delete copy[id];
            return copy;
          });
        }
      } catch (e) {
        showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
      }
    },
    [showAppToast]
  );
  const handleReportStats = useCallback(
    (paneId: string, evalRes: QueryEvalResult, sk: string) => {
      setPaneStats((prev) => {
        const cur = prev[paneId];
        if (
          cur &&
          cur.streamKey === sk &&
          cur.evalRes.filteredCount === evalRes.filteredCount &&
          cur.evalRes.totalBuffered === evalRes.totalBuffered &&
          cur.evalRes.errorCount === evalRes.errorCount &&
          cur.evalRes.warnCount === evalRes.warnCount &&
          cur.evalRes.bufferBytes === evalRes.bufferBytes &&
          cur.evalRes.queryName === evalRes.queryName
        ) {
          return prev;
        }
        return { ...prev, [paneId]: { evalRes, streamKey: sk } };
      });
    },
    []
  );
  const aliasesActiveDevice = useMemo(
    () => devices.find((d) => d.serial === activePane?.deviceSerial),
    [devices, activePane?.deviceSerial]
  );

  const paneActionsRef = useRef<{
    activeTabId: string;
    splitPane: typeof splitPane;
    closeSplitPane: typeof closeSplitPane;
    updatePane: typeof updatePane;
  }>({ activeTabId: activeTab?.id || "", splitPane, closeSplitPane, updatePane });
  paneActionsRef.current = { activeTabId: activeTab?.id || "", splitPane, closeSplitPane, updatePane };
  const getPaneCallbacks = useCallback((paneId: string) => {
    let entry = paneCallbacksCacheRef.current.get(paneId);
    if (!entry) {
      entry = {
        onFocus: () => {
          const tid = paneActionsRef.current.activeTabId;
          setTabs((prev) => prev.map((t) => (t.id === tid ? { ...t, activePaneId: paneId } : t)));
        },
        onUpdatePane: (patch) => paneActionsRef.current.updatePane(paneId, patch),
        onSplit: (dir) => paneActionsRef.current.splitPane(paneActionsRef.current.activeTabId, paneId, dir),
        onClosePane: () => paneActionsRef.current.closeSplitPane(paneActionsRef.current.activeTabId, paneId),
        onOpenModifyViews: () => setModifyViewsPaneId(paneId),
        onEmitTimelineAnchor: (timestampSec, timestampNanos) =>
          setTimelineSyncTarget({
            sourcePaneId: paneId,
            timestampSec,
            timestampNanos,
            nonce: Date.now(),
          }),
      };
      paneCallbacksCacheRef.current.set(paneId, entry);
    }
    return entry;
  }, []);

  const activeStats = activePane ? paneStats[activePane.id]?.evalRes : undefined;
  const activeSelInfo = activePane ? paneSelections[activePane.id] : null;
  const formatDeltaTime = (ms: number) =>
    ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
  const activeColors =
    resolvedTheme === "dark" ? settings.darkColors : settings.lightColors;

  /** 计算标签页展示标题，优先级：用户自定义重命名 > 查询中的 name: 命名 > 已选设备型号 > 默认标题 */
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
      {/* 顶部标签栏（在 macOS 上仅空白占位区域挂载拖拽属性，避免 WKWebView 拦截标签页拖拽排序） */}
      <div className={`app-tabbar ${IS_MAC ? "is-macos" : ""}`}>
        {IS_MAC && (
          <div className="tabbar-drag-region tabbar-traffic-spacer" data-tauri-drag-region="" />
        )}
        <div className="tabs-scroll">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTab?.id;
            const label = getTabDisplayTitle(tab);
            return (
              <div
                key={tab.id}
                className={`tab-item ${isActive ? "active" : ""}`}
                draggable={editingTabId !== tab.id}
                style={
                  draggingTabId === tab.id
                    ? { opacity: 0.5 }
                    : dragOverTabId === tab.id && draggingTabId && draggingTabId !== tab.id
                      ? { boxShadow: "inset 2px 0 0 var(--accent)" }
                      : undefined
                }
                onClick={() => setActiveTabId(tab.id)}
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
          {/* 顶栏剩余空白区单独挂载拖拽属性并撑满高度；非 macOS 下双击空白处新建标签页（macOS 保留原生双击缩放窗口语义） */}
          <div
            style={{ flex: 1, height: "100%", alignSelf: "stretch", minWidth: IS_MAC ? 0 : 16 }}
            {...(!IS_MAC ? { onDoubleClick: () => createNewTab() } : {})}
            {...(IS_MAC ? { "data-tauri-drag-region": "" } : {})}
          />
        </div>

        {/* macOS 下在滚动区外固定保留一段拖拽区，避免标签页溢出滚动后无处可拖 */}
        {IS_MAC && (
          <div className="tabbar-drag-region tabbar-drag-handle" data-tauri-drag-region="" />
        )}

        {/* 右侧全局控制按钮组（时间轴联动、使用指南、语言、主题、设置） */}
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {/* 仅当前标签页存在多个分屏窗格时展示时间轴同步开关 */}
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
            title={t.xlogBtnTitle}
            onClick={() => {
              setXlogInitialTarget(null);
              setShowXlogModal(true);
            }}
          >
            <KeyRound size={14} strokeWidth={1.5} />
          </button>

          <button
            className="icon-btn"
            title={t.updateBtnTitle}
            onClick={() => void runUpdateCheck(false)}
          >
            <CircleArrowUp size={14} style={hasNewVersion ? { color: "var(--accent)" } : undefined} />
          </button>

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
            title={t.themeToggleTitle(themeModeLabel)}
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
        {IS_MAC && (
          <div className="tabbar-drag-region tabbar-right-pad" data-tauri-drag-region="" />
        )}
      </div>

      {/* 主分屏工作区 */}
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
              const pcb = getPaneCallbacks(paneId);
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
                  highlightRules={highlightRules}
                  onSelectionInfoChange={handleSelectionInfoChange}
                  onRecordingStatusChange={handleRecordingStatusChange}
                  adbReady={Boolean(adbPathResolved)}
                  onOpenSettings={handleOpenSettings}
                  onFocus={pcb.onFocus}
                  onUpdatePane={pcb.onUpdatePane}
                  onSplit={pcb.onSplit}
                  onClosePane={pcb.onClosePane}
                  onOpenModifyViews={pcb.onOpenModifyViews}
                  onOpenAliasesModal={handleOpenAliasesModal}
                  onOpenWifiModal={handleOpenWifiModal}
                  onOpenScreenshot={handleOpenScreenshot}
                  onOpenJsonModal={handleOpenJsonModal}
                  onOpenRetraceModal={handleOpenRetraceModal}
                  onSaveHistory={handleSaveHistory}
                  onToggleStarHistory={handleToggleStarHistory}
                  onDeleteHistory={handleDeleteHistory}
                  onBindPackageToAlias={handleBindPackageToAlias}
                  onAddFoldRule={handleAddFoldRule}
                  onImportedFileDevice={handleImportedFileDevice}
                  onRemoveOfflineDevice={handleRemoveOfflineDevice}
                  onRefreshDevices={handleRefreshDevices}
                  onReportStats={handleReportStats}
                  timelineSyncEnabled={timelineSyncEnabled}
                  timelineSyncTarget={timelineSyncTarget}
                  onEmitTimelineAnchor={pcb.onEmitTimelineAnchor}
                  onSuggestionsUpdated={handleSuggestionsUpdated}
                />
              );
            }}
          />
        )}
      </div>

      {/* 底部状态栏（显示 ADB 状态、在线设备数、R8 Mapping 及当前聚焦窗格日志统计） */}
      <div className="app-statusbar">
        <div className="status-group">
          <span
            className="status-action"
            title={t.settingsTitle}
            onClick={() => setShowSettingsModal(true)}
          >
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
          {(() => {
            const recSec = activePane ? paneRecordings[activePane.id] : null;
            if (recSec === null || recSec === undefined) return null;
            const mm = String(Math.floor(recSec / 60)).padStart(2, "0");
            const ss = String(recSec % 60).padStart(2, "0");
            return (
              <span style={{ color: "#f75464", fontWeight: 600 }} className="mono">
                ● {t.recordingBadge(`${mm}:${ss}`)}
              </span>
            );
          })()}
        </div>

        <div className="status-group">
          {activeSelInfo && activeSelInfo.count >= 2 && (
            <span style={{ color: "var(--accent)", fontWeight: 600 }}>
              {t.selectionDeltaStats(activeSelInfo.count, formatDeltaTime(activeSelInfo.deltaMs))}
            </span>
          )}
          {activeStats && (
            <>
              <span>
                {t.filteredStats(
                  activeStats.filteredCount.toLocaleString(),
                  activeStats.totalBuffered.toLocaleString()
                )}
              </span>
              <span
                className="status-action"
                style={{ color: "#f75464" }}
                title={t.statusClickFilterTip("E+")}
                onClick={() =>
                  activePane &&
                  updatePane(activePane.id, {
                    query: applyQuickLevelQuery(activePane.query, "error", true),
                  })
                }
              >
                E: {activeStats.errorCount}
              </span>
              <span
                className="status-action"
                style={{ color: "var(--marker-warn)" }}
                title={t.statusClickFilterTip("W+")}
                onClick={() =>
                  activePane &&
                  updatePane(activePane.id, {
                    query: applyQuickLevelQuery(activePane.query, "warn", true),
                  })
                }
              >
                W: {activeStats.warnCount}
              </span>
              <span>
                {t.bufferStats(formatBytes(activeStats.bufferBytes), settings.maxBufferMb)}
              </span>
            </>
          )}
          <span>{t.themeStatus(themeModeLabel)}</span>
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

      {/* 全局业务弹窗（视图格式、包名别名、应用设置、Wi-Fi ADB、截屏、JSON/R8 堆栈还原、使用指南） */}
      <Suspense fallback={null}>
        {modifyViewsPaneId && panes[modifyViewsPaneId] && (
          <ModifyViewsModal
            t={t}
            formatting={panes[modifyViewsPaneId].formatting}
            onApply={handleApplyModifyViews}
            onClose={handleCloseModifyViews}
          />
        )}

        {showAliasesModal && (
          <PackageAliasesModal
            t={t}
            aliases={aliases}
            activeDevice={aliasesActiveDevice}
            seenPackages={seenPackages}
            onSave={setAliases}
            onApplyAliasFilter={handleApplyAliasFilter}
            onClose={handleCloseAliases}
          />
        )}

        {showSettingsModal && (
          <SettingsModal
            t={t}
            settings={settings}
            foldRules={foldRules}
            highlightRules={highlightRules}
            adbPathResolved={adbPathResolved}
            adbSourceResolved={adbSourceResolved}
            importRevision={configImportRevision}
            onSaveSettings={setSettings}
            onSaveFoldRules={setFoldRules}
            onSaveHighlightRules={setHighlightRules}
            onExportConfig={handleExportConfigStable}
            onImportConfig={handleImportConfigStable}
            onClose={handleCloseSettings}
          />
        )}

        {showWifiModal && (
          <WifiAdbModal
            t={t}
            devices={devices}
            onRefreshDevices={handleRefreshDevices}
            onSelectDevice={handleSelectWifiDevice}
            onClose={handleCloseWifi}
          />
        )}

        {showXlogModal && (
          <XlogDecodeModal
            t={t}
            initialTarget={xlogInitialTarget}
            onOpenDecodedFile={handleOpenDecodedXlog}
            onClose={handleCloseXlog}
          />
        )}

        {screenshotData && (
          <ScreenshotModal
            t={t}
            dataUrl={screenshotData.dataUrl}
            deviceModel={screenshotData.model}
            onClose={handleCloseScreenshot}
          />
        )}

        {jsonModalText && (
          <JsonViewerModal t={t} jsonText={jsonModalText} onClose={handleCloseJson} />
        )}

        {retraceModalText !== null && (
          <JsonViewerModal
            t={t}
            jsonText={retraceModalText}
            title={t.retraceModalTitle}
            onClose={handleCloseRetrace}
          />
        )}

        {showGuideModal && (
          <GuideModal t={t} lang={resolvedLang} onClose={handleCloseGuide} />
        )}
      </Suspense>

      {updateInfo && (
        <ConfirmModal
          title={t.updateAvailableTitle}
          message={t.updateAvailableMessage(updateInfo.latest, updateInfo.current)}
          confirmLabel={t.updateOpenPage}
          cancelLabel={t.updateLater}
          onConfirm={() => {
            void openUrl(updateInfo.url).catch((e) => showAppToast(t.toastActionFailed(String(e)), 4000));
            setUpdateInfo(null);
          }}
          onCancel={() => setUpdateInfo(null)}
        />
      )}

      {isDraggingFile && <div className="drop-overlay">{t.dropFileHint}</div>}

      {tabCtxMenu && (() => {
        const idx = tabs.findIndex((x) => x.id === tabCtxMenu.tabId);
        const targetTab = tabs[idx];
        if (!targetTab) return null;
        return (
          <div
            className="popup-menu"
            style={{
              left: Math.min(tabCtxMenu.x, window.innerWidth - 200),
              top: Math.min(tabCtxMenu.y, window.innerHeight - 190),
              width: 190,
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div
              className="popup-item"
              onClick={() => {
                setEditingTabId(targetTab.id);
                setEditingTabTitle(getTabDisplayTitle(targetTab));
                setTabCtxMenu(null);
              }}
            >
              {t.tabCtxRename}
            </div>
            <div
              className="popup-item"
              onClick={() => {
                duplicateTab(targetTab.id);
                setTabCtxMenu(null);
              }}
            >
              {t.tabCtxDuplicate}
            </div>
            <div className="popup-divider" />
            <div
              className={`popup-item ${tabs.length <= 1 ? "disabled" : ""}`}
              onClick={() => {
                closeTab(targetTab.id);
                setTabCtxMenu(null);
              }}
            >
              {t.tabCtxClose}
            </div>
            <div
              className={`popup-item ${tabs.length <= 1 ? "disabled" : ""}`}
              onClick={() => {
                closeOtherTabs(targetTab.id);
                setTabCtxMenu(null);
              }}
            >
              {t.tabCtxCloseOthers}
            </div>
            <div
              className={`popup-item ${idx >= tabs.length - 1 ? "disabled" : ""}`}
              onClick={() => {
                closeTabsToRight(targetTab.id);
                setTabCtxMenu(null);
              }}
            >
              {t.tabCtxCloseRight}
            </div>
          </div>
        );
      })()}

      {appToast && (
        <div
          role="status"
          className="ij-balloon"
          style={{
            position: "fixed",
            bottom: 34,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 1500,
          }}
        >
          <span>{appToast}</span>
          <button
            className="icon-btn"
            style={{ width: 18, height: 18 }}
            onClick={() => setAppToast(null)}
          >
            <X size={12} strokeWidth={1.5} />
          </button>
        </div>
      )}

      {/* 全局悬停功能提示气泡（IntelliJ New UI 风格，支持快捷键徽章与热启动切换） */}
      <GlobalTooltip />
    </div>
  );
}

export default App;
