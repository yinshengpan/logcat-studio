/**
 * @file 应用主容器组件模块
 * 负责多标签页与二叉分屏树状态管理、工作区持久化与版本迁移、全局快捷键响应、
 * Rust 后端配置与设备列表同步、分屏时间轴联动以及各类全局弹窗编排。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { BookOpen, Languages, Link2, Moon, Plus, Settings, Sun, X } from "lucide-react";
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
import { MINE_ROOT_STORAGE_KEY, mergeMineAlias, shouldDetectMine } from "./utils/aliases";
import { IS_MAC } from "./utils/platform";
import { I18N, resolveLanguage } from "./i18n";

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
 * 生成带语义前缀的局部唯一标识符（用于标签页、窗格、分屏节点及历史记录）。
 * 结合毫秒时间戳与随机后缀，避免同一毫秒内连续创建多个节点发生冲突。
 * @param prefix ID 前缀（如 `"pane"`、`"tab"`、`"split"`）
 * @returns 生成的唯一 ID 字符串
 */
function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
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
 * 在二叉分屏树中定位目标窗格节点，并将其替换为包含原窗格与新窗格的 50/50 拆分容器。
 * @param node 当前遍历到的分屏树节点
 * @param targetPaneId 被拆分的源窗格 ID
 * @param newPaneId 新建窗格的 ID
 * @param direction 拆分方向（horizontal 左右分屏 / vertical 上下分屏）
 * @returns 更新后的不可变分屏树节点
 */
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

/**
 * 从二叉分屏树中移除指定窗格，并将存活的兄弟子树直接上提替换原拆分容器（避免产生单分支冗余节点）。
 * @param node 当前遍历到的分屏树节点
 * @param targetPaneId 要关闭移除的窗格 ID
 * @returns 移除后的子树节点；若整棵树仅剩该目标窗格则返回 null
 */
function splitTreeRemove(node: SplitNode, targetPaneId: string): SplitNode | null {
  if (node.type === "leaf") {
    return node.paneId === targetPaneId ? null : node;
  }
  const first = splitTreeRemove(node.first, targetPaneId);
  const second = splitTreeRemove(node.second, targetPaneId);
  // 任一分支被移除后，直接由另一分支顶替当前拆分容器位置
  if (!first) return second;
  if (!second) return first;
  return { ...node, first, second };
}

/**
 * 不可变更新分屏树中指定拆分节点的分割比例（拖拽分割条时调用）。
 * @param node 当前遍历到的分屏树节点
 * @param splitId 目标拆分容器 ID
 * @param ratio 新的第一分支占比（0 ~ 1）
 * @returns 更新后的分屏树节点
 */
function splitTreeUpdateRatio(node: SplitNode, splitId: string, ratio: number): SplitNode {
  if (node.type === "leaf") return node;
  if (node.id === splitId) return { ...node, ratio };
  return {
    ...node,
    first: splitTreeUpdateRatio(node.first, splitId, ratio),
    second: splitTreeUpdateRatio(node.second, splitId, ratio),
  };
}

/**
 * 按从左到右、从上到下的先序收集分屏树内所有叶子窗格的 ID 列表。
 * @param node 分屏树根节点或子树节点
 * @returns 有序的窗格 ID 数组
 */
function collectPaneIds(node: SplitNode): string[] {
  if (node.type === "leaf") return [node.paneId];
  return [...collectPaneIds(node.first), ...collectPaneIds(node.second)];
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
          console.error("load_mapping_file failed", e);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [settings.mappingPath]);
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTabTitle, setEditingTabTitle] = useState("");

  const hasOpenModal =
    Boolean(modifyViewsPaneId) ||
    showAliasesModal ||
    showGuideModal ||
    showSettingsModal ||
    showWifiModal ||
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

  const resolvedTheme: "dark" | "light" =
    settings.themeMode === "system"
      ? systemDark
        ? "dark"
        : "light"
      : settings.themeMode;

  // 将最终解析的主题写入 HTML 根节点的 data-theme 属性，并同步原生窗口主题（使 Windows 标题栏跟随深/浅色）
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", resolvedTheme);
    invoke("set_window_theme", { theme: settings.themeMode }).catch(() => {});
  }, [resolvedTheme, settings.themeMode]);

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
    invoke<string | null>("set_adb_path", {
      path: settings.adbPath || null,
    })
      .then(setAdbPathResolved)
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

  /** 关闭指定标签页（至少保留一个标签页），并通知后端释放其关联的所有窗格资源 */
  const closeTab = useCallback(
    (tabId: string) => {
      if (tabs.length <= 1) return;
      const target = tabs.find((t) => t.id === tabId);
      const nextTabs = tabs.filter((t) => t.id !== tabId);
      setTabs(nextTabs);
      if (target) {
        const idsToRemove = collectPaneIds(target.root);
        // 清理 Rust 侧为这些窗格缓存的查询状态，防止内存泄露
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
      invoke("dispose_panes", { paneIds: [targetPaneId] }).catch(() => {});
      setPanes((prev) => {
        const copy = { ...prev };
        delete copy[targetPaneId];
        return copy;
      });
    },
    [tabs]
  );

  /** 关闭除指定标签页外的所有其他标签页，并释放其关联窗格资源 */
  const closeOtherTabs = useCallback(
    (keepTabId: string) => {
      const removed = tabs.filter((t) => t.id !== keepTabId);
      if (removed.length === 0) return;
      const idsToRemove = removed.flatMap((t) => collectPaneIds(t.root));
      invoke("dispose_panes", { paneIds: idsToRemove }).catch(() => {});
      setPanes((prev) => {
        const copy = { ...prev };
        for (const pid of idsToRemove) delete copy[pid];
        return copy;
      });
      setTabs(tabs.filter((t) => t.id === keepTabId));
      setActiveTabId(keepTabId);
    },
    [tabs]
  );

  /** 关闭指定标签页右侧的所有标签页 */
  const closeTabsToRight = useCallback(
    (tabId: string) => {
      const idx = tabs.findIndex((t) => t.id === tabId);
      if (idx === -1 || idx === tabs.length - 1) return;
      const removed = tabs.slice(idx + 1);
      const idsToRemove = removed.flatMap((t) => collectPaneIds(t.root));
      invoke("dispose_panes", { paneIds: idsToRemove }).catch(() => {});
      setPanes((prev) => {
        const copy = { ...prev };
        for (const pid of idsToRemove) delete copy[pid];
        return copy;
      });
      const kept = tabs.slice(0, idx + 1);
      setTabs(kept);
      if (!kept.some((t) => t.id === activeTabId)) {
        setActiveTabId(kept[kept.length - 1].id);
      }
    },
    [tabs, activeTabId]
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

      // 若当前存在打开的模态弹窗：Escape 直接关闭弹窗，其余工作区全局快捷键不再穿透触发
      if (hasOpenModal) {
        if (e.key === "Escape") {
          e.preventDefault();
          setModifyViewsPaneId(null);
          setShowAliasesModal(false);
          setShowGuideModal(false);
          setShowSettingsModal(false);
          setShowWifiModal(false);
          setScreenshotData(null);
          setJsonModalText(null);
          setRetraceModalText(null);
        }
        return;
      }

      const meta = e.metaKey || e.ctrlKey;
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
    paneStats,
    settings.clearDeviceOnClear,
    createNewTab,
    closeTab,
    closeSplitPane,
    splitPane,
    updatePane,
  ]);

  /** 将查询语句写入最近历史（最多保留 50 条），并支持从 `name:` 提取展示名称或切换收藏星标 */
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

  /** 将指定包名去重追加到对应别名组下 */
  const handleBindPackageToAlias = (aliasKey: string, pkg: string) => {
    setAliases((prev) => {
      const cur = prev[aliasKey] || [];
      if (cur.includes(pkg)) return prev;
      return { ...prev, [aliasKey]: [...cur, pkg] };
    });
  };

  // 监听窗口文件拖放事件：拖入 `.logcat`/`.json`/`.txt`/`.log` 文件直接导入并在新标签打开
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent(async (ev) => {
        if (ev.payload.type === "over") {
          setIsDraggingFile(true);
        } else if (ev.payload.type === "leave") {
          setIsDraggingFile(false);
        } else if (ev.payload.type === "drop") {
          setIsDraggingFile(false);
          const paths = ev.payload.paths.filter((p) =>
            /\.(logcat|json|txt|log)$/i.test(p)
          );
          for (const p of paths) {
            try {
              const [, serial, filterHint] = await invoke<[DeviceInfo, string, string | null]>(
                "import_logcat_file",
                { filePath: p }
              );
              createNewTab(serial, filterHint || "", undefined);
            } catch (e) {
              setAppToast(t.toastActionFailed(String(e)));
              window.setTimeout(() => setAppToast(null), 3500);
            }
          }
        }
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, [createNewTab, t]);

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
      setAppToast(t.configExportedToast);
      window.setTimeout(() => setAppToast(null), 2500);
    } catch (e) {
      setAppToast(t.toastActionFailed(String(e)));
      window.setTimeout(() => setAppToast(null), 3500);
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
      const data = JSON.parse(raw);
      if (data.settings && typeof data.settings === "object") {
        setSettings((prev) => ({ ...prev, ...data.settings }));
      }
      if (data.aliases && typeof data.aliases === "object") {
        setAliases((prev) => ({ ...prev, ...data.aliases }));
      }
      if (Array.isArray(data.foldRules)) {
        setFoldRules(data.foldRules);
      }
      if (Array.isArray(data.highlightRules)) {
        setHighlightRules(data.highlightRules);
      }
      if (Array.isArray(data.favorites)) {
        setHistory((prev) => {
          const map = new Map(prev.map((h) => [h.query, h]));
          for (const fav of data.favorites) {
            if (fav?.query && typeof fav.query === "string") {
              map.set(fav.query, { ...fav, starred: true });
            }
          }
          return Array.from(map.values()).slice(0, 60);
        });
      }
      setAppToast(t.configImportedToast);
      window.setTimeout(() => setAppToast(null), 2500);
    } catch (e) {
      setAppToast(t.toastActionFailed(String(e)));
      window.setTimeout(() => setAppToast(null), 3500);
    }
  };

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
      {/* 顶部标签栏（在 macOS 上融为一体化标题栏并挂载拖拽区，Windows/Linux 上保留原生标题栏避免冲突） */}
      <div
        className={`app-tabbar ${IS_MAC ? "is-macos" : ""}`}
        {...(IS_MAC ? { "data-tauri-drag-region": "" } : {})}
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
                onAuxClick={(e) => {
                  // 鼠标中键点击关闭标签页（保留至少 1 个标签页）
                  if (e.button === 1 && tabs.length > 1) {
                    e.preventDefault();
                    closeTab(tab.id);
                  }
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
        </div>

        {/* 右侧全局控制按钮组（时间轴联动、使用指南、语言、主题、设置） */}
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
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
                  onSelectionInfoChange={(pid, info) =>
                    setPaneSelections((prev) => {
                      const old = prev[pid];
                      if (
                        old?.count === info?.count &&
                        old?.deltaMs === info?.deltaMs
                      ) {
                        return prev;
                      }
                      return { ...prev, [pid]: info };
                    })
                  }
                  onRecordingStatusChange={(pid, sec) =>
                    setPaneRecordings((prev) =>
                      prev[pid] === sec ? prev : { ...prev, [pid]: sec }
                    )
                  }
                  adbReady={Boolean(adbPathResolved)}
                  onOpenSettings={() => setShowSettingsModal(true)}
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
                    })
                  }
                />
              );
            }}
          />
        )}
      </div>

      {/* 底部状态栏（显示 ADB 状态、在线设备数、R8 Mapping 及当前聚焦窗格日志统计） */}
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

      {/* 全局业务弹窗（视图格式、包名别名、应用设置、Wi-Fi ADB、截屏、JSON/R8 堆栈还原、使用指南） */}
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
          highlightRules={highlightRules}
          onSaveSettings={setSettings}
          onSaveFoldRules={setFoldRules}
          onSaveHighlightRules={setHighlightRules}
          onExportConfig={handleExportConfig}
          onImportConfig={handleImportConfig}
          onClose={() => setShowSettingsModal(false)}
        />
      )}

      {showWifiModal && (
        <WifiAdbModal t={t} devices={devices} onClose={() => setShowWifiModal(false)} />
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
