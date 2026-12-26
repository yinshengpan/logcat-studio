/**
 * @file 应用主容器组件模块
 * 负责多标签页与二叉分屏树状态管理、工作区持久化与版本迁移、全局快捷键响应、
 * Rust 后端配置与设备列表同步、分屏时间轴联动以及各类全局弹窗编排。
 */

import { Component, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { getModalStackSize } from "./hooks/useFocusTrap";
import {
  disposePanes,
  importLogcatFile,
  loadMappingFile,
  onAdbToolsFilterPackage,
  onBugreportProgress,
  onTrayOpenSettings,
  onXlogOpenDecodedFile,
  openAdbToolsWindow,
  openExternalUrl,
  openStorageWindow,
  openXlogWindow,
  scanXlogTarget,
  setAppTrayMode,
  setMaxBufferMb,
  setPackageAliases,
  setWindowTheme,
} from "./api/tauri";
import { dismissAppSplash, revealMainWindowOnce } from "./utils/startupSplash";
import { useWorkspacePersistence } from "./hooks/useWorkspacePersistence";
import { useDeviceEvents } from "./hooks/useDeviceEvents";
import { useGlobalShortcuts } from "./hooks/useGlobalShortcuts";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getVersion } from "@tauri-apps/api/app";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { BookOpen, CircleArrowUp, Database, FolderTree, KeyRound, Languages, Link2, Moon, Plus, Settings, Sun, Wrench, X } from "lucide-react";
import {
  type BugreportProgressEvent,
  type DeviceInfo,
  FoldRule,
  LogcatTab,
  PaneState,
  QueryEvalResult,
  SelectionInfo,
  STANDARD_FORMATTING,
  type StorageKind,
} from "./types";
import { LogcatPane } from "./components/LogcatPane";
import { SplitView } from "./components/SplitView";
import { GlobalTooltip, parseTooltipContent } from "./components/GlobalTooltip";
import { GitHubIcon } from "./components/Icons";
import { upsertFoldRule } from "./utils/foldRules";
import { toggleStarFilterHistory, upsertFilterHistory } from "./utils/filterHistory";
import {
  formatMappingDisplayLabel,
  loadRecentMappingPaths,
  recordRecentMappingPath,
  saveRecentMappingPaths,
} from "./utils/mappingHistory";
import { formatShortcutForTooltip, resolveKeymap, withShortcutTooltip } from "./utils/keymap";
import { extractSinglePackageFromQuery } from "./utils/querySyntax";
import type { SettingsSectionId } from "./components/modals/SettingsModal";
import { ConfirmModal } from "./components/modals/ConfirmModal";
import { checkForUpdate, GITHUB_REPO_URL, type UpdateCheckResult } from "./utils/updateCheck";
import { formatBytes } from "./utils/formatters";
import { IS_MAC } from "./utils/platform";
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
const DeviceExplorerDock = lazy(() =>
  import("./components/DeviceExplorerDock").then((m) => ({ default: m.DeviceExplorerDock }))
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

/** 懒加载弹窗局部错误边界：任一弹窗 chunk 异常或渲染错误时安全收起并提示，避免击穿整站 */
class ModalErrorBoundary extends Component<
  { children: ReactNode; onError: (msg: string) => void },
  { hasError: boolean }
> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error: Error) {
    this.props.onError(error.message || String(error));
    // 下一拍自动复位，确保用户下次仍可重新打开弹窗
    window.setTimeout(() => this.setState({ hasError: false }), 0);
  }
  render() {
    return this.state.hasError ? null : this.props.children;
  }
}

/**
 * Logcat Studio 根应用组件。
 * 维护全局配置、设备列表、多标签分屏工作区以及前后端 IPC 同步状态。
 * @returns 应用主界面 JSX 元素
 */
export function App() {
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

  const {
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
  } = useWorkspacePersistence(showAppToast);

  const [paneSelections, setPaneSelections] = useState<Record<string, SelectionInfo | null>>({});
  const [paneRecordings, setPaneRecordings] = useState<Record<string, number | null>>({});
  const [paneStreamIssues, setPaneStreamIssues] = useState<
    Record<string, { state: string; attempt: number } | null>
  >({});
  const [tabCtxMenu, setTabCtxMenu] = useState<{ x: number; y: number; tabId: string } | null>(null);
  const tabCtxMenuRef = useRef<HTMLDivElement>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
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
  const [bugreportJobs, setBugreportJobs] = useState<Record<string, BugreportProgressEvent>>({});
  const [showExplorerDock, setShowExplorerDock] = useState(false);
  // 首次打开后保持右侧设备文件面板挂载，收起再打开完整保留目录树/过滤/预览状态
  const [hasOpenedExplorerDock, setHasOpenedExplorerDock] = useState(false);
  const EXPLORER_DOCK_MIN_WIDTH = 280;
  const EXPLORER_DOCK_MAIN_MIN_WIDTH = 320;
  const clampExplorerDockWidth = (width: number, viewportWidth: number) => {
    const maxW = Math.max(
      EXPLORER_DOCK_MIN_WIDTH,
      Math.min(
        Math.floor(viewportWidth * 0.65),
        Math.floor(viewportWidth - EXPLORER_DOCK_MAIN_MIN_WIDTH)
      )
    );
    return Math.max(EXPLORER_DOCK_MIN_WIDTH, Math.min(maxW, width));
  };
  const [explorerDockWidth, setExplorerDockWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("logcat_studio_explorer_width_v1"));
      if (Number.isFinite(saved) && saved >= EXPLORER_DOCK_MIN_WIDTH) {
        return clampExplorerDockWidth(saved, window.innerWidth);
      }
    } catch {
      // 忽略受限存储异常
    }
    return clampExplorerDockWidth(400, typeof window !== "undefined" ? window.innerWidth : 1360);
  });
  const [isDraggingExplorerDock, setIsDraggingExplorerDock] = useState(false);
  const explorerDragCleanupRef = useRef<(() => void) | null>(null);
  const [settingsInitialSection, setSettingsInitialSection] =
    useState<SettingsSectionId>("appearance");
  const [showWifiModal, setShowWifiModal] = useState(false);
  const [screenshotData, setScreenshotData] = useState<{
    dataUrl: string;
    model: string;
  } | null>(null);
  const [jsonModal, setJsonModal] = useState<{ text: string; title?: string } | null>(null);
  const [retraceModalText, setRetraceModalText] = useState<string | null>(null);
  const [mappingInfo, setMappingInfo] = useState<{ classes: number; methods: number } | null>(
    null
  );
  const [mappingReloadTick, setMappingReloadTick] = useState(0);
  /** 后端实际完成 Mapping 加载或卸载后递增，确保 LogDetailDrawer 在新映射落盘后立即刷新 Retrace 缓存 */
  const [mappingAppliedTick, setMappingAppliedTick] = useState(0);
  const [recentMappings, setRecentMappings] = useState<string[]>(() =>
    loadRecentMappingPaths()
  );
  const mappingActionToastRef = useRef(false);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) || tabs[0],
    [tabs, activeTabId]
  );
  const activePane = panes[activeTab?.activePaneId];
  const activePaneIdRef = useRef<string | undefined>(activePane?.id);
  activePaneIdRef.current = activePane?.id;
  const activePaneSerialRef = useRef<string | undefined>(activePane?.deviceSerial);
  activePaneSerialRef.current = activePane?.deviceSerial;
  const modifyViewsPaneIdRef = useRef<string | null>(modifyViewsPaneId);
  modifyViewsPaneIdRef.current = modifyViewsPaneId;
  const resolvedLang = resolveLanguage(settings.language);
  const t = I18N[resolvedLang];
  const resolvedKeymap = useMemo(() => resolveKeymap(settings.keymap), [settings.keymap]);
  const newTabTooltip = useMemo(
    () => withShortcutTooltip(parseTooltipContent(t.newTabTitle).label, resolvedKeymap.newTab),
    [t.newTabTitle, resolvedKeymap.newTab]
  );
  const closeTabTooltip = useMemo(
    () =>
      withShortcutTooltip(
        parseTooltipContent(t.closeTabTitle).label,
        resolvedKeymap.closePaneOrTab
      ),
    [t.closeTabTitle, resolvedKeymap.closePaneOrTab]
  );
  const settingsTooltip = useMemo(
    () =>
      withShortcutTooltip(parseTooltipContent(t.settingsTitle).label, resolvedKeymap.openSettings),
    [t.settingsTitle, resolvedKeymap.openSettings]
  );
  const tRef = useRef(t);
  tRef.current = t;

  /** 局部更新指定窗格的状态字段 */
  const updatePane = useCallback((paneId: string, patch: Partial<PaneState>) => {
    setPanes((prev) => {
      const cur = prev[paneId];
      if (!cur) return prev;
      return { ...prev, [paneId]: { ...cur, ...patch } };
    });
  }, [setPanes]);

  const handleCloseWifi = useCallback(() => setShowWifiModal(false), []);

  const {
    devices,
    adbPathResolved,
    adbSourceResolved,
    scrcpyStatus,
    activeScrcpySerials,
    refreshScrcpy,
    registerOfflineDevice,
    handleRefreshDevices,
    handleSelectWifiDevice,
    handleRemoveOfflineDevice,
  } = useDeviceEvents({
    adbPath: settings.adbPath,
    panes,
    setPanes,
    setPaneStats,
    activePaneIdRef,
    updatePane,
    onCloseWifiModal: handleCloseWifi,
    showAppToast,
    tRef,
  });

  // 当配置了 R8/ProGuard mapping.txt 路径时通知后端加载映射表；清空时同步清除后端已加载映射
  useEffect(() => {
    const path = settings.mappingPath;
    let cancelled = false;
    if (!path) {
      setMappingInfo(null);
      loadMappingFile("")
        .catch(() => {})
        .finally(() => {
          if (!cancelled) {
            setMappingAppliedTick((n) => n + 1);
          }
        });
      if (mappingActionToastRef.current) {
        mappingActionToastRef.current = false;
        showAppToast(tRef.current.mappingUnloadedToast, 2200);
      }
      return () => {
        cancelled = true;
      };
    }
    loadMappingFile(path)
      .then((info) => {
        if (cancelled) return;
        setMappingInfo(info);
        setMappingAppliedTick((n) => n + 1);
        setRecentMappings((prev) => {
          const next = recordRecentMappingPath(prev, path);
          saveRecentMappingPaths(next);
          return next;
        });
        if (mappingActionToastRef.current) {
          mappingActionToastRef.current = false;
          const { fileName } = formatMappingDisplayLabel(path);
          showAppToast(tRef.current.mappingLoadedToast(fileName || path, info.classes), 2600);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          mappingActionToastRef.current = false;
          setMappingInfo(null);
          setMappingAppliedTick((n) => n + 1);
          showAppToast(tRef.current.toastActionFailed(`mapping.txt: ${String(e)}`), 4000);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [settings.mappingPath, mappingReloadTick, showAppToast]);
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
    Boolean(updateInfo) ||
    Boolean(screenshotData) ||
    Boolean(jsonModal) ||
    retraceModalText !== null;

  // 点击外部或按 Esc 关闭标签页右键菜单，打开时自动聚焦首个可用菜单项
  useEffect(() => {
    if (!tabCtxMenu) return;
    const rafId = window.requestAnimationFrame(() => {
      const first = tabCtxMenuRef.current?.querySelector<HTMLElement>(
        '[role="menuitem"]:not([aria-disabled="true"])'
      );
      first?.focus({ preventScroll: true });
    });
    const close = () => setTabCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (getModalStackSize() > 0) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setTabCtxMenu(null);
      }
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [tabCtxMenu]);

  // 任一顶层模态框打开时自动收起可能残留的标签页右键菜单
  useEffect(() => {
    if (hasOpenModal) {
      setTabCtxMenu(null);
    }
  }, [hasOpenModal]);

  const handleTabCtxMenuKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Tab") {
      e.preventDefault();
      setTabCtxMenu(null);
      return;
    }
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([aria-disabled="true"])'
      )
    );
    if (items.length === 0) return;
    const cur = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(cur + 1) % items.length].focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(cur - 1 + items.length) % items.length].focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1].focus();
    } else if (e.key === "Enter" || e.key === " ") {
      if (cur >= 0) {
        e.preventDefault();
        items[cur].click();
      }
    }
  }, []);

  // 监听操作系统浅色/深色主题变化，以支持 themeMode === "system" 自动切换
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, []);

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
    setWindowTheme(settings.themeMode).catch(() => {});
  }, [settings.themeMode]);
  useEffect(() => {
    setAppTrayMode({
      showTrayIcon: Boolean(settings.showTrayIcon),
      hideDockIcon: Boolean(settings.hideDockIcon),
      closeToTray: Boolean(settings.closeToTray),
      lang: resolvedLang,
    }).catch(() => {});
  }, [settings.showTrayIcon, settings.hideDockIcon, settings.closeToTray, resolvedLang]);

  // 顶层订阅 Bugreport 后台采集进度（用于顶栏运行态微点与完成/失败 Toast 提醒）
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onBugreportProgress((ev) => {
      if (disposed) return;
      setBugreportJobs((prev) => ({ ...prev, [ev.serial]: ev }));
      if (ev.status === "done") {
        const name = ev.outputPath.split(/[\\/]/).pop() || ev.outputPath;
        showAppToastRef.current(tRef.current.adbToolsBugreportDoneToast(name), 4000);
      } else if (ev.status === "error" && ev.error) {
        showAppToastRef.current(tRef.current.toastActionFailed(ev.error), 4500);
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

  // 监听独立「Xlog 解密」窗口回传的打开已解密日志请求
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onXlogOpenDecodedFile((filePath) => {
      if (disposed || !filePath) return;
      importLogcatFile(filePath)
        .then(([devInfo, serial, filterHint]) => {
          if (!disposed) {
            registerOfflineDeviceRef.current(devInfo);
            createNewTabRef.current(serial, filterHint || "", undefined);
          }
        })
        .catch((e) => {
          if (!disposed) {
            showAppToastRef.current(tRef.current.toastActionFailed(String(e)), 3500);
          }
        });
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);

  // 监听菜单栏/系统托盘右键触发的「设置...」入口事件
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onTrayOpenSettings(() => {
      if (disposed) return;
      closeAllModalsRef.current();
      setSettingsInitialSection("appearance");
      setShowSettingsModal(true);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);

  // 监听独立「ADB 工具箱」窗口回传的包名筛选指令
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onAdbToolsFilterPackage((pkg) => {
      if (disposed || !pkg) return;
      const pid = activePaneIdRef.current;
      if (!pid) return;
      setPanes((prev) => {
        const cur = prev[pid];
        if (!cur) return prev;
        return {
          ...prev,
          [pid]: { ...cur, query: setPackageFilterQuery(cur.query, pkg) },
        };
      });
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [setPanes]);

  const hasRunningBugreport = useMemo(
    () => Object.values(bugreportJobs).some((j) => j.status === "running"),
    [bugreportJobs]
  );

  // 确保主窗口已显式展示，待首帧主题变量、布局与合成帧落盘后再交叉淡入大屏主窗口（320ms 兜底防 rAF 挂起）
  useEffect(() => {
    revealMainWindowOnce();
    let dismissed = false;
    const dismiss = () => {
      if (dismissed) return;
      dismissed = true;
      dismissAppSplash();
    };
    let raf2 = 0;
    let settleTimer = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        settleTimer = window.setTimeout(dismiss, 80);
      });
    });
    const fallbackTimer = window.setTimeout(dismiss, 320);
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
      if (settleTimer) window.clearTimeout(settleTimer);
      window.clearTimeout(fallbackTimer);
    };
  }, []);

  // 同步单设备环形缓冲区容量上限至后端
  useEffect(() => {
    setMaxBufferMb(settings.maxBufferMb).catch(() => {});
  }, [settings.maxBufferMb]);

  // 同步包名别名至后端，并在成功后递增 aliasesSyncedTick 触发各窗格重新执行过滤
  useEffect(() => {
    let cancelled = false;
    setPackageAliases(aliases)
      .then(() => {
        if (!cancelled) setAliasesSyncedTick((v) => v + 1);
      })
      .catch((e) => {
        if (!cancelled) showAppToastRef.current(tRef.current.toastActionFailed(String(e)), 3500);
      });
    return () => {
      cancelled = true;
    };
  }, [aliases]);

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
        onClosePane: () => void;
        onSplitHorizontal: () => void;
        onSplitVertical: () => void;
        onOpenModifyViews: () => void;
        onEmitTimelineAnchor: (timestampSec: number, timestampNanos: number) => void;
      }
    >
  >(new Map());

  /** 统一释放被关闭窗格的后端缓存与前端映射状态，防止内存泄漏 */
  const cleanupRemovedPanes = useCallback((idsToRemove: string[]) => {
    if (idsToRemove.length === 0) return;
    for (const pid of idsToRemove) paneCallbacksCacheRef.current.delete(pid);
    disposePanes(idsToRemove).catch(() => {});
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
    setPaneStreamIssues((prev) => {
      const copy = { ...prev };
      for (const pid of idsToRemove) delete copy[pid];
      return copy;
    });
  }, []);

  /** 最近关闭的标签页快照栈（最多保留 10 个，支持 Cmd/Ctrl+Shift+T 撤销关闭） */
  const closedTabsRef = useRef<
    Array<{ tab: LogcatTab; panes: Record<string, PaneState>; index: number }>
  >([]);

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
    [tabs, panes, activeTabId, cleanupRemovedPanes]
  );

  /** 恢复最近关闭的标签页（Cmd/Ctrl+Shift+T）：重置瞬态游标并清理已失效的离线文件引用 */
  const reopenClosedTab = useCallback(() => {
    const entry = closedTabsRef.current.pop();
    if (!entry) return;
    const offlineSet = new Set(
      devices.filter((d) => d.isOfflineFile).map((d) => d.serial)
    );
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
  }, [devices, setPanes, setTabs, setActiveTabId, showAppToast]);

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
    [tabs, panes, cleanupRemovedPanes]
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
    [tabs, panes, activeTabId, cleanupRemovedPanes]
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

  const handleCloseAllModals = useCallback(() => {
    setModifyViewsPaneId(null);
    setShowAliasesModal(false);
    setShowGuideModal(false);
    setShowSettingsModal(false);
    setShowWifiModal(false);
    setUpdateInfo(null);
    setScreenshotData(null);
    setJsonModal(null);
    setRetraceModalText(null);
  }, []);

  const handleOpenSettings = useCallback(() => {
    setSettingsInitialSection("appearance");
    setShowSettingsModal(true);
  }, []);

  useGlobalShortcuts({
    keymap: resolvedKeymap,
    hasOpenModal,
    onCloseAllModals: handleCloseAllModals,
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
    onOpenSettings: handleOpenSettings,
    onReopenClosedTab: reopenClosedTab,
  });

  /** 将查询语句写入最近历史（去重后最多保留 20 条，收藏项全量保留），并支持提取 `name:` 名称或切换收藏星标 */
  const handleSaveHistory = useCallback((query: string, toggleStar?: boolean) => {
    setHistory((prev) =>
      upsertFilterHistory(prev, {
        query,
        toggleStar,
        createId: () => makeId("hist"),
      })
    );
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
    setHistory((prev) => toggleStarFilterHistory(prev, id));
  }, []);
  const handleDeleteHistory = useCallback((id: string) => {
    setHistory((prev) => prev.filter((h) => h.id !== id));
  }, []);
  const handleAddFoldRule = useCallback((rule: FoldRule) => {
    setFoldRules((prev) => upsertFoldRule(prev, rule).rules);
  }, []);
  const handleChangeMappingPath = useCallback(
    (nextPath: string) => {
      const cleaned = nextPath.trim();
      mappingActionToastRef.current = true;
      setMappingReloadTick((n) => n + 1);
      if (cleaned && cleaned === settings.mappingPath) {
        return;
      }
      setSettings((s) => ({ ...s, mappingPath: cleaned }));
    },
    [settings.mappingPath, setSettings]
  );
  const handleReloadMapping = useCallback(() => {
    if (!settings.mappingPath) return;
    mappingActionToastRef.current = true;
    setMappingReloadTick((n) => n + 1);
  }, [settings.mappingPath]);
  const handleClearRecentMappings = useCallback(() => {
    setRecentMappings([]);
    saveRecentMappingPaths([]);
  }, []);
  const pickingMappingRef = useRef(false);
  const handlePickMappingFile = useCallback(async () => {
    if (pickingMappingRef.current) return;
    pickingMappingRef.current = true;
    try {
      const picked = await openDialog({
        multiple: false,
        title: tRef.current.selectMappingDialogTitle,
        filters: [{ name: "Mapping", extensions: ["txt", "map"] }],
      });
      if (typeof picked === "string") {
        handleChangeMappingPath(picked);
      }
    } catch (e) {
      showAppToastRef.current(tRef.current.toastActionFailed(String(e)), 3500);
    } finally {
      pickingMappingRef.current = false;
    }
  }, [handleChangeMappingPath]);
  const handleUpdateSplitRatio = useCallback(
    (splitId: string, ratio: number) => {
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === activeTabId
            ? { ...tab, root: splitTreeUpdateRatio(tab.root, splitId, ratio) }
            : tab
        )
      );
    },
    [activeTabId, setTabs]
  );
  const handleModalBoundaryError = useCallback((msg: string) => {
    closeAllModalsRef.current();
    showAppToastRef.current(tRef.current.toastActionFailed(msg), 4000);
  }, []);
  const handleExplorerDockError = useCallback((msg: string) => {
    setShowExplorerDock(false);
    setHasOpenedExplorerDock(false);
    showAppToastRef.current(tRef.current.toastActionFailed(msg), 4000);
  }, []);
  const handleOpenKeymapFromGuide = useCallback(() => {
    setShowGuideModal(false);
    setSettingsInitialSection("keymap");
    setShowSettingsModal(true);
  }, []);
  const handleOpenAliasesModal = useCallback(() => setShowAliasesModal(true), []);
  const handleOpenWifiModal = useCallback(() => setShowWifiModal(true), []);
  const handleOpenScreenshot = useCallback((dataUrl: string, model: string) => {
    setScreenshotData({ dataUrl, model });
  }, []);
  const handleOpenJsonModal = useCallback(
    (jsonText: string, title?: string) => setJsonModal({ text: jsonText, title }),
    []
  );
  const handleOpenRetraceModal = useCallback((text: string) => setRetraceModalText(text), []);
  const handleCloseScreenshot = useCallback(() => setScreenshotData(null), []);
  const handleCloseJson = useCallback(() => setJsonModal(null), []);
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
  const handleStreamStatusChange = useCallback(
    (pid: string, status: { state: string; attempt: number } | null) => {
      setPaneStreamIssues((prev) => {
        const cur = prev[pid] ?? null;
        if (cur?.state === status?.state && cur?.attempt === status?.attempt) return prev;
        return { ...prev, [pid]: status };
      });
    },
    []
  );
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
    (serial: string, filterHint?: string | null, devInfo?: DeviceInfo) => {
      if (devInfo) registerOfflineDeviceRef.current(devInfo);
      createNewTabRef.current(serial, filterHint || "", undefined);
    },
    []
  );

  // 监听窗口文件拖放事件：仅挂载一次并通过 refs 访问最新回调，避免每次输入重绑与异步卸载泄漏
  const createNewTabRef = useRef(createNewTab);
  createNewTabRef.current = createNewTab;
  const registerOfflineDeviceRef = useRef(registerOfflineDevice);
  registerOfflineDeviceRef.current = registerOfflineDevice;
  const showAppToastRef = useRef(showAppToast);
  showAppToastRef.current = showAppToast;
  const closeAllModalsRef = useRef(handleCloseAllModals);
  closeAllModalsRef.current = handleCloseAllModals;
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
          const apkPaths: string[] = [];
          const storagePaths: string[] = [];
          const logcatPaths: string[] = [];
          const unknownPaths: string[] = [];
          for (const p of droppedPaths) {
            if (/\.xlog$/i.test(p)) {
              xlogPaths.push(p);
            } else if (/\.apk$/i.test(p)) {
              apkPaths.push(p);
            } else if (/\.(db|sqlite|sqlite3|db3|xml|preferences_pb|pb)$/i.test(p)) {
              storagePaths.push(p);
            } else if (/\.(logcat|json|txt|log)$/i.test(p)) {
              logcatPaths.push(p);
            } else {
              unknownPaths.push(p);
            }
          }
          if (storagePaths.length > 0) {
            const first = storagePaths[0];
            const kind = /\.xml$/i.test(first)
              ? "shared_prefs"
              : /\.(preferences_pb|pb)$/i.test(first)
              ? "datastore"
              : "sqlite";
            openStorageWindow({
              localPath: first,
              localPaths: storagePaths,
              kind,
            }).catch((e) => {
              showAppToastRef.current(tRef.current.toastActionFailed(String(e)), 3500);
            });
          }
          if (apkPaths.length > 0) {
            const curSerial = activePaneSerialRef.current;
            openAdbToolsWindow({
              serial: curSerial && !curSerial.startsWith("offline://") ? curSerial : null,
              apkPath: apkPaths[0],
              tab: "apps",
            }).catch((e) => {
              showAppToastRef.current(tRef.current.toastActionFailed(String(e)), 3500);
            });
            if (apkPaths.length > 1) {
              const firstName = apkPaths[0].split(/[\\/]/).pop() || apkPaths[0];
              showAppToastRef.current(
                tRef.current.toastMultiApkDropped(firstName, apkPaths.length),
                3500
              );
            }
          }
          let openedXlog = false;
          if (xlogPaths.length > 0) {
            openXlogWindow({ path: xlogPaths[0] }).catch((e) => {
              showAppToastRef.current(tRef.current.toastActionFailed(String(e)), 3500);
            });
            if (xlogPaths.length > 1) {
              const firstName = xlogPaths[0].split(/[\\/]/).pop() || xlogPaths[0];
              showAppToastRef.current(
                tRef.current.toastMultiXlogDropped(firstName, xlogPaths.length),
                3500
              );
            }
            openedXlog = true;
          }
          // 探测未知拖入项（支持直接拖入含 .xlog 的目录或无后缀/自定义后缀 xlog 文件）
          let hasUnsupported = false;
          for (const p of unknownPaths) {
            if (disposed) return;
            try {
              const probe = await scanXlogTarget(p, true);
              if (disposed) return;
              if ((probe.isDir && probe.fileCount > 0) || (!probe.isDir && probe.isLikelyXlog)) {
                if (!openedXlog) {
                  openXlogWindow({ path: p }).catch((e) => {
                    showAppToastRef.current(tRef.current.toastActionFailed(String(e)), 3500);
                  });
                  openedXlog = true;
                }
              } else {
                hasUnsupported = true;
              }
            } catch {
              hasUnsupported = true;
            }
          }
          if (disposed) return;
          if (hasUnsupported) {
            showAppToastRef.current(tRef.current.toastUnsupportedDropFile, 3500);
          }
          for (const p of logcatPaths) {
            if (disposed) return;
            try {
              const [devInfo, serial, filterHint] = await importLogcatFile(p);
              if (disposed) return;
              registerOfflineDeviceRef.current(devInfo);
              createNewTabRef.current(serial, filterHint || "", undefined);
            } catch (e) {
              if (!disposed) {
                showAppToastRef.current(tRef.current.toastActionFailed(String(e)), 3500);
              }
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

  const handleCloseSettings = useCallback(() => {
    setShowSettingsModal(false);
    setSettingsInitialSection("appearance");
  }, []);
  const handleCloseAliases = useCallback(() => setShowAliasesModal(false), []);
  const handleToggleExplorerDock = useCallback(() => {
    setHasOpenedExplorerDock(true);
    setShowExplorerDock((prev) => !prev);
  }, []);
  const handleCloseExplorerDock = useCallback(() => {
    setShowExplorerDock(false);
  }, []);
  // 视口缩窄时将停靠面板宽度夹紧到合法范围，确保主日志区至少保留 320px；卸载时清理可能进行中的拖拽监听
  useEffect(() => {
    const onResize = () => {
      setExplorerDockWidth((prev) => clampExplorerDockWidth(prev, window.innerWidth));
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      explorerDragCleanupRef.current?.();
    };
  }, []);
  const handleStartResizeExplorerDock = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      explorerDragCleanupRef.current?.();
      const startX = e.clientX;
      const startWidth = explorerDockWidth;
      let latestWidth = startWidth;
      setIsDraggingExplorerDock(true);
      document.body.classList.add("resizing-explorer-dock");
      const onMove = (ev: MouseEvent) => {
        latestWidth = clampExplorerDockWidth(startWidth + (startX - ev.clientX), window.innerWidth);
        setExplorerDockWidth(latestWidth);
      };
      const finish = (persist: boolean) => {
        explorerDragCleanupRef.current = null;
        setIsDraggingExplorerDock(false);
        document.body.classList.remove("resizing-explorer-dock");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onBlur);
        if (persist) {
          try {
            localStorage.setItem("logcat_studio_explorer_width_v1", String(Math.round(latestWidth)));
          } catch {
            // 忽略受限存储异常
          }
        }
      };
      const onUp = () => finish(true);
      const onBlur = () => finish(true);
      explorerDragCleanupRef.current = () => finish(false);
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onBlur);
    },
    [explorerDockWidth]
  );
  const handleOpenDeviceLogFile = useCallback(
    async (localPath: string) => {
      try {
        const [devInfo, serial, filterHint] = await importLogcatFile(localPath);
        registerOfflineDeviceRef.current(devInfo);
        createNewTab(serial, filterHint || "", undefined);
      } catch (e) {
        showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
      }
    },
    [createNewTab, showAppToast]
  );
  const handleOpenDeviceXlogFile = useCallback(
    (localPath: string) => {
      openXlogWindow({ path: localPath }).catch((e) => {
        showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
      });
    },
    [showAppToast]
  );
  const handleOpenDeviceStorageFile = useCallback(
    (serial: string, remotePath: string, kind: StorageKind) => {
      openStorageWindow({ serial, remotePath, kind }).catch((e) => {
        showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
      });
    },
    [showAppToast]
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
    closeSplitPane: typeof closeSplitPane;
    splitPane: typeof splitPane;
    updatePane: typeof updatePane;
  }>({ activeTabId: activeTab?.id || "", closeSplitPane, splitPane, updatePane });
  paneActionsRef.current = { activeTabId: activeTab?.id || "", closeSplitPane, splitPane, updatePane };
  const getPaneCallbacks = useCallback((paneId: string) => {
    let entry = paneCallbacksCacheRef.current.get(paneId);
    if (!entry) {
      entry = {
        onFocus: () => {
          const tid = paneActionsRef.current.activeTabId;
          setTabs((prev) => {
            const cur = prev.find((t) => t.id === tid);
            if (!cur || cur.activePaneId === paneId) return prev;
            return prev.map((t) => (t.id === tid ? { ...t, activePaneId: paneId } : t));
          });
        },
        onUpdatePane: (patch) => paneActionsRef.current.updatePane(paneId, patch),
        onClosePane: () => paneActionsRef.current.closeSplitPane(paneActionsRef.current.activeTabId, paneId),
        onSplitHorizontal: () =>
          paneActionsRef.current.splitPane(paneActionsRef.current.activeTabId, paneId, "horizontal"),
        onSplitVertical: () =>
          paneActionsRef.current.splitPane(paneActionsRef.current.activeTabId, paneId, "vertical"),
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
        <div className="tabs-scroll" role="tablist">
          {tabs.map((tab, tabIdx) => {
            const isActive = tab.id === activeTab?.id;
            const label = getTabDisplayTitle(tab);
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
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
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setActiveTabId(tab.id);
                    return;
                  }
                  let nextIdx = -1;
                  if (e.key === "ArrowRight") nextIdx = (tabIdx + 1) % tabs.length;
                  else if (e.key === "ArrowLeft") nextIdx = (tabIdx - 1 + tabs.length) % tabs.length;
                  else if (e.key === "Home") nextIdx = 0;
                  else if (e.key === "End") nextIdx = tabs.length - 1;
                  if (nextIdx >= 0 && tabs[nextIdx]) {
                    e.preventDefault();
                    const nextTab = tabs[nextIdx];
                    setActiveTabId(nextTab.id);
                    const tablist = e.currentTarget.parentElement;
                    window.requestAnimationFrame(() => {
                      const nodes = tablist?.querySelectorAll<HTMLElement>('[role="tab"]');
                      nodes?.[nextIdx]?.focus({ preventScroll: true });
                    });
                  }
                }}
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
                    aria-label={t.tabCtxRename}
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
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                      if (e.key === "Escape") setEditingTabId(null);
                    }}
                  />
                ) : (
                  <span className="tab-title">{label}</span>
                )}
                {tabs.length > 1 && (
                  <button
                    type="button"
                    className="tab-close"
                    title={closeTabTooltip}
                    aria-label={closeTabTooltip}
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
            type="button"
            className="icon-btn"
            title={newTabTooltip}
            aria-label={newTabTooltip}
            onClick={() => createNewTab()}
          >
            <Plus size={15} aria-hidden="true" />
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
              type="button"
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
            type="button"
            className="icon-btn"
            style={{ position: "relative" }}
            title={
              hasRunningBugreport
                ? t.adbToolsBugreportToolbarRunningTip
                : t.adbToolsBtnTitle
            }
            aria-label={
              hasRunningBugreport
                ? t.adbToolsBugreportToolbarRunningTip
                : t.adbToolsBtnTitle
            }
            onClick={() => {
              const s = activePane?.deviceSerial;
              openAdbToolsWindow(
                s && !s.startsWith("offline://") ? { serial: s } : undefined
              ).catch((e) => {
                showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
              });
            }}
          >
            <Wrench size={14} strokeWidth={1.5} aria-hidden="true" />
            {hasRunningBugreport && (
              <span className="adb-tools-running-dot" aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            className="icon-btn"
            title={t.xlogBtnTitle}
            aria-label={t.xlogBtnTitle}
            onClick={() => {
              openXlogWindow().catch((e) => {
                showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
              });
            }}
          >
            <KeyRound size={14} strokeWidth={1.5} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="icon-btn"
            title={t.storageBtnTitle}
            aria-label={t.storageBtnTitle}
            onClick={() => {
              const s = activePane?.deviceSerial;
              const liveSerial = s && !s.startsWith("offline://") ? s : undefined;
              const detectedPkg =
                liveSerial && activePane
                  ? extractSinglePackageFromQuery(activePane.query, aliases)
                  : null;
              openStorageWindow(
                liveSerial
                  ? { serial: liveSerial, ...(detectedPkg ? { packageName: detectedPkg } : {}) }
                  : undefined
              ).catch((e) => {
                showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
              });
            }}
          >
            <Database size={14} strokeWidth={1.5} aria-hidden="true" />
          </button>

          <div className="tabbar-sep" aria-hidden="true" />

          <button
            type="button"
            className="icon-btn"
            title={t.langToggleTitle}
            aria-label={t.langToggleTitle}
            onClick={() =>
              setSettings((s) => ({
                ...s,
                language: resolvedLang === "zh" ? "en" : "zh",
              }))
            }
          >
            <Languages size={14} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="icon-btn"
            title={t.themeToggleTitle(themeModeLabel)}
            aria-label={t.themeToggleTitle(themeModeLabel)}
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
            {resolvedTheme === "dark" ? (
              <Moon size={14} aria-hidden="true" />
            ) : (
              <Sun size={14} aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            className="icon-btn"
            title={settingsTooltip}
            aria-label={settingsTooltip}
            onClick={handleOpenSettings}
          >
            <Settings size={14} aria-hidden="true" />
          </button>

          <div className="tabbar-sep" aria-hidden="true" />

          <button
            type="button"
            className="icon-btn"
            title={t.guideBtnTitle}
            aria-label={t.guideBtnTitle}
            onClick={() => setShowGuideModal(true)}
          >
            <BookOpen size={14} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="icon-btn"
            title={t.updateBtnTitle}
            aria-label={t.updateBtnTitle}
            onClick={() => void runUpdateCheck(false)}
          >
            <CircleArrowUp size={14} aria-hidden="true" style={hasNewVersion ? { color: "var(--accent)" } : undefined} />
          </button>

          <button
            type="button"
            className="icon-btn"
            title={t.githubBtnTitle}
            aria-label={t.githubBtnTitle}
            onClick={() => void openExternalUrl(GITHUB_REPO_URL).catch(() => {})}
          >
            <GitHubIcon size={14} />
          </button>

          <div className="tabbar-sep" aria-hidden="true" />

          <button
            type="button"
            className={`icon-btn ${showExplorerDock ? "active" : ""}`}
            title={t.explorerBtnTitle}
            aria-label={t.explorerBtnTitle}
            aria-pressed={showExplorerDock}
            onClick={handleToggleExplorerDock}
          >
            <FolderTree size={14} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
        {IS_MAC && (
          <div className="tabbar-drag-region tabbar-right-pad" data-tauri-drag-region="" />
        )}
      </div>

      {/* 主分屏工作区 + 右侧停靠式设备文件浏览器 */}
      <div className="workspace-root">
        <div className="workspace-main">
          {activeTab && (
            <SplitView
              node={activeTab.root}
              onUpdateRatio={handleUpdateSplitRatio}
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
                    onStreamStatusChange={handleStreamStatusChange}
                    scrcpyStatus={scrcpyStatus}
                    activeScrcpySerials={activeScrcpySerials}
                    onRefreshScrcpy={refreshScrcpy}
                    adbReady={Boolean(adbPathResolved)}
                    onOpenSettings={handleOpenSettings}
                    onFocus={pcb.onFocus}
                    onUpdatePane={pcb.onUpdatePane}
                    onClosePane={pcb.onClosePane}
                    onSplitHorizontal={pcb.onSplitHorizontal}
                    onSplitVertical={pcb.onSplitVertical}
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
                    mappingInfo={mappingInfo}
                    mappingReloadTick={mappingAppliedTick}
                    recentMappings={recentMappings}
                    onChangeMappingPath={handleChangeMappingPath}
                    onReloadMapping={handleReloadMapping}
                    onClearRecentMappings={handleClearRecentMappings}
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

        {hasOpenedExplorerDock && (
          <>
            {showExplorerDock && (
              <div
                role="separator"
                aria-orientation="vertical"
                className={`split-divider horizontal ${isDraggingExplorerDock ? "dragging" : ""}`}
                onMouseDown={handleStartResizeExplorerDock}
              />
            )}
            <ModalErrorBoundary onError={handleExplorerDockError}>
              <Suspense fallback={null}>
                <DeviceExplorerDock
                  t={t}
                  devices={devices}
                  preferredSerial={activePane?.deviceSerial || ""}
                  visible={showExplorerDock}
                  width={explorerDockWidth}
                  onOpenLogFile={handleOpenDeviceLogFile}
                  onOpenXlogFile={handleOpenDeviceXlogFile}
                  onOpenStorageFile={handleOpenDeviceStorageFile}
                  onClose={handleCloseExplorerDock}
                />
              </Suspense>
            </ModalErrorBoundary>
          </>
        )}
      </div>

      {/* 底部状态栏（显示 ADB 状态、在线设备数、R8 Mapping 及当前聚焦窗格日志统计） */}
      <div className="app-statusbar">
        <div className="status-group">
          <button
            type="button"
            className="status-action"
            title={settingsTooltip}
            aria-label={settingsTooltip}
            onClick={handleOpenSettings}
          >
            <span className={`status-dot ${adbPathResolved ? "ok" : "err"}`} aria-hidden="true" />
            {adbPathResolved ? t.adbReady : t.adbNotFound}
          </button>
          <span>
            {t.devicesOnline(devices.filter((d) => !d.isOfflineFile && d.state === "device").length)}
          </span>
          {mappingInfo && (
            <button
              type="button"
              className="status-action"
              title={`${settings.mappingPath}\n${t.mappingMenuSelect}`}
              aria-label={t.mappingMenuSelect}
              onClick={() => void handlePickMappingFile()}
            >
              {t.mappingStatus(mappingInfo.classes)}
            </button>
          )}
          {activePane?.isPaused && (
            <span style={{ color: "var(--syn-name)", fontWeight: 600 }}>{t.pausedBadge}</span>
          )}
          {(() => {
            const issue = activePane ? paneStreamIssues[activePane.id] : null;
            if (!issue) return null;
            const isError = issue.state === "error";
            return (
              <span
                style={{
                  color: isError ? "var(--marker-error)" : "var(--marker-warn)",
                  fontWeight: 600,
                }}
              >
                {isError
                  ? t.streamErrorBadge(issue.attempt)
                  : t.streamReconnectingBadge(issue.attempt)}
              </span>
            );
          })()}
          {(() => {
            const recSec = activePane ? paneRecordings[activePane.id] : null;
            if (recSec === null || recSec === undefined) return null;
            const mm = String(Math.floor(recSec / 60)).padStart(2, "0");
            const ss = String(recSec % 60).padStart(2, "0");
            return (
              <span style={{ color: "var(--marker-error)", fontWeight: 600 }} className="mono">
                ● {t.recordingBadge(`${mm}:${ss}`)}
              </span>
            );
          })()}
        </div>

        <div className="status-group">
          {activeSelInfo && activeSelInfo.count >= 2 && (
            <span style={{ color: "var(--accent)", fontWeight: 600 }}>
              {activeSelInfo.deltaMs !== null
                ? t.selectionDeltaStats(activeSelInfo.count, formatDeltaTime(activeSelInfo.deltaMs))
                : t.selectionCountOnly(activeSelInfo.count)}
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
              <button
                type="button"
                className="status-action"
                style={{ color: "var(--marker-error)" }}
                title={t.statusClickFilterTip("E+")}
                aria-label={t.statusClickFilterTip("E+")}
                onClick={() =>
                  activePane &&
                  updatePane(activePane.id, {
                    query: applyQuickLevelQuery(activePane.query, "error", true),
                  })
                }
              >
                E: {activeStats.errorCount}
              </button>
              <button
                type="button"
                className="status-action"
                style={{ color: "var(--marker-warn)" }}
                title={t.statusClickFilterTip("W+")}
                aria-label={t.statusClickFilterTip("W+")}
                onClick={() =>
                  activePane &&
                  updatePane(activePane.id, {
                    query: applyQuickLevelQuery(activePane.query, "warn", true),
                  })
                }
              >
                W: {activeStats.warnCount}
              </button>
              <span>
                {t.bufferStats(formatBytes(activeStats.bufferBytes), settings.maxBufferMb)}
              </span>
            </>
          )}
          <span>{t.themeStatus(themeModeLabel)}</span>
          <button
            type="button"
            className="status-action"
            title={t.langToggleTitle}
            aria-label={t.langToggleTitle}
            onClick={() =>
              setSettings((s) => ({
                ...s,
                language: resolvedLang === "zh" ? "en" : "zh",
              }))
            }
            style={{
              padding: "1px 6px",
              borderRadius: 4,
              background: "var(--bg-pill)",
              color: "var(--text-primary)",
              fontSize: 11,
              fontWeight: 600,
            }}
          >
            {resolvedLang === "zh" ? "中文" : "EN"}
          </button>
        </div>
      </div>

      {/* 全局业务弹窗（视图格式、包名别名、应用设置、Wi-Fi ADB、截屏、JSON/R8 堆栈还原、使用指南） */}
      <ModalErrorBoundary onError={handleModalBoundaryError}>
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
            initialSection={settingsInitialSection}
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

        {screenshotData && (
          <ScreenshotModal
            t={t}
            dataUrl={screenshotData.dataUrl}
            deviceModel={screenshotData.model}
            onClose={handleCloseScreenshot}
          />
        )}

        {jsonModal && (
          <JsonViewerModal
            t={t}
            jsonText={jsonModal.text}
            title={jsonModal.title}
            onClose={handleCloseJson}
          />
        )}

        {retraceModalText !== null && (
          <JsonViewerModal
            t={t}
            jsonText={retraceModalText}
            title={t.retraceModalTitle}
            enableStackLinks
            externalEditorCmd={settings.externalEditorCmd}
            projectRoot={settings.projectRoot || ""}
            onToast={showAppToast}
            onClose={handleCloseRetrace}
          />
        )}

        {showGuideModal && (
          <GuideModal
            t={t}
            lang={resolvedLang}
            keymap={resolvedKeymap}
            onOpenKeymapSettings={handleOpenKeymapFromGuide}
            onClose={handleCloseGuide}
          />
        )}
      </Suspense>
      </ModalErrorBoundary>

      {updateInfo && (
        <ConfirmModal
          title={t.updateAvailableTitle}
          message={t.updateAvailableMessage(updateInfo.latest, updateInfo.current)}
          confirmLabel={t.updateOpenPage}
          cancelLabel={t.updateLater}
          onConfirm={() => {
            void openExternalUrl(updateInfo.url).catch((e) => showAppToast(t.toastActionFailed(String(e)), 4000));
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
        const canCloseTab = tabs.length > 1;
        const canCloseRight = idx < tabs.length - 1;
        return (
          <div
            ref={tabCtxMenuRef}
            role="menu"
            tabIndex={-1}
            aria-label={getTabDisplayTitle(targetTab)}
            className="popup-menu"
            style={{
              left: Math.max(8, Math.min(tabCtxMenu.x, window.innerWidth - 220)),
              top: Math.max(8, Math.min(tabCtxMenu.y, window.innerHeight - 190)),
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={handleTabCtxMenuKeyDown}
          >
            <div
              role="menuitem"
              tabIndex={-1}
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
              role="menuitem"
              tabIndex={-1}
              className="popup-item"
              onClick={() => {
                duplicateTab(targetTab.id);
                setTabCtxMenu(null);
              }}
            >
              {t.tabCtxDuplicate}
            </div>
            <div role="separator" className="popup-divider" />
            <div
              role="menuitem"
              tabIndex={-1}
              className="popup-item"
              onClick={() => {
                splitPane(targetTab.id, targetTab.activePaneId, "horizontal");
                setTabCtxMenu(null);
              }}
            >
              <span>{t.tabCtxSplitRight}</span>
              {formatShortcutForTooltip(resolvedKeymap.splitRight, IS_MAC) && (
                <span className="popup-shortcut">
                  {formatShortcutForTooltip(resolvedKeymap.splitRight, IS_MAC)}
                </span>
              )}
            </div>
            <div
              role="menuitem"
              tabIndex={-1}
              className="popup-item"
              onClick={() => {
                splitPane(targetTab.id, targetTab.activePaneId, "vertical");
                setTabCtxMenu(null);
              }}
            >
              <span>{t.tabCtxSplitDown}</span>
              {formatShortcutForTooltip(resolvedKeymap.splitDown, IS_MAC) && (
                <span className="popup-shortcut">
                  {formatShortcutForTooltip(resolvedKeymap.splitDown, IS_MAC)}
                </span>
              )}
            </div>
            <div role="separator" className="popup-divider" />
            <div
              role="menuitem"
              tabIndex={-1}
              aria-disabled={!canCloseTab || undefined}
              className={`popup-item ${!canCloseTab ? "disabled" : ""}`}
              onClick={() => {
                if (!canCloseTab) return;
                closeTab(targetTab.id);
                setTabCtxMenu(null);
              }}
            >
              {t.tabCtxClose}
            </div>
            <div
              role="menuitem"
              tabIndex={-1}
              aria-disabled={!canCloseTab || undefined}
              className={`popup-item ${!canCloseTab ? "disabled" : ""}`}
              onClick={() => {
                if (!canCloseTab) return;
                closeOtherTabs(targetTab.id);
                setTabCtxMenu(null);
              }}
            >
              {t.tabCtxCloseOthers}
            </div>
            <div
              role="menuitem"
              tabIndex={-1}
              aria-disabled={!canCloseRight || undefined}
              className={`popup-item ${!canCloseRight ? "disabled" : ""}`}
              onClick={() => {
                if (!canCloseRight) return;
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
        <div className="app-toast-host">
          <div role="status" className="ij-balloon">
            <span>{appToast}</span>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 18, height: 18 }}
              aria-label={t.close}
              onClick={() => setAppToast(null)}
            >
              <X size={12} strokeWidth={1.5} />
            </button>
          </div>
        </div>
      )}

      {/* 全局悬停功能提示气泡（IntelliJ New UI 风格，支持快捷键徽章与热启动切换） */}
      <GlobalTooltip />
    </div>
  );
}

export default App;
