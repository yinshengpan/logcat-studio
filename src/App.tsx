/**
 * @file 应用主容器组件模块
 * 负责多标签页与二叉分屏树状态管理、工作区持久化与版本迁移、全局快捷键响应、
 * Rust 后端配置与设备列表同步、分屏时间轴联动以及各类全局弹窗编排。
 */

import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getModalStackSize } from "./hooks/useFocusTrap";
import { getPaneQueryName } from "./stores/paneRuntimeStore";
import { STORAGE_KEYS } from "./utils/storageKeys";
import {
  StatusBarStatsGroup,
  StatusBarStreamBadges,
  TabTitleLabel,
} from "./components/AppStatusBar";
import { AppModals, ModalErrorBoundary } from "./components/AppModals";
import { useWorkspaceTabs } from "./hooks/useWorkspaceTabs";
import {
  adbFsPull,
  collectDiagnosticsInfo,
  detectJadx,
  importLogcatFile,
  loadMappingFile,
  onAdbToolsFilterPackage,
  onBugreportProgress,
  onMappingStatusChanged,
  onProxyJumpLogcat,
  onTrayOpenSettings,
  onXlogOpenDecodedFile,
  openAdbToolsWindow,
  openApkInspectorWindow,
  openExternalUrl,
  openNetworkProxyWindow,
  openStorageWindow,
  openXlogWindow,
  scanXlogTarget,
  setAppTrayMode,
  setJadxPath,
  setMaxBufferMb,
  setPackageAliases,
  setWindowTheme,
  writeTextFile,
} from "./api/tauri";
import {
  buildDiagnosticsBundle,
  recordClientDiagnosticError,
} from "./utils/diagnostics";
import { dismissAppSplash, revealMainWindowOnce } from "./utils/startupSplash";
import { useWorkspacePersistence } from "./hooks/useWorkspacePersistence";
import { useDeviceEvents } from "./hooks/useDeviceEvents";
import { useGlobalShortcuts } from "./hooks/useGlobalShortcuts";
import { useTauriFileDrop } from "./hooks/useTauriFileDrop";
import { onAppEvent } from "./utils/appEvents";
import { getVersion } from "@tauri-apps/api/app";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { BookOpen, CircleArrowUp, Database, FileKey2, FolderTree, Languages, Link2, Moon, PackageSearch, Plus, Radio, Settings, Sun, Wrench, X } from "lucide-react";
import {
  type BugreportProgressEvent,
  type DeviceInfo,
  FoldRule,
  type JadxStatus,
  LogcatTab,
  PaneState,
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
import { isLiveIosSerial } from "./utils/devicePlatform";
import { formatBackendError } from "./utils/errorMessages";
import { extractSinglePackageFromQuery } from "./utils/querySyntax";
import type { SettingsSectionId } from "./components/modals/SettingsModal";
import type { GuideToolWindowId } from "./components/modals/GuideModal";
import { checkForUpdate, GITHUB_REPO_URL, type UpdateCheckResult } from "./utils/updateCheck";
import { IS_MAC } from "./utils/platform";
import { applyQuickLevelQuery, setPackageFilterQuery, setTimeBoundsQuery } from "./utils/querySyntax";
import {
  collectPaneIds,
  makeLocalId as makeId,
  splitTreeUpdateRatio,
} from "./utils/splitTree";
import { I18N, resolveLanguage } from "./i18n";

// 设备文件浏览器停靠面板按需懒加载：首次打开时才下载其代码块
const DeviceExplorerDock = lazy(() =>
  import("./components/DeviceExplorerDock").then((m) => ({ default: m.DeviceExplorerDock }))
);

/** 从后端流键 `live:<serial>:<buffers>` 解析设备序列号（兼容 Wi-Fi / IPv6 `:`，离线流返回 `null`）。 */
function extractLiveStreamSerial(streamKey: string): string | null {
  if (!streamKey.startsWith("live:")) return null;
  const body = streamKey.slice(5);
  const idx = body.lastIndexOf(":");
  return idx > 0 ? body.slice(0, idx) : null;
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

  const [tabCtxMenu, setTabCtxMenu] = useState<{ x: number; y: number; tabId: string } | null>(null);
  const tabCtxMenuRef = useRef<HTMLDivElement>(null);
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
  const [seenPackages, setSeenPackages] = useState<string[]>([]);
  // 多分屏时间轴同步开关及锚点消息；绑定 tabId 并使用单调递增 nonce 隔离跨标签页/切流重放
  const [timelineSyncEnabled, setTimelineSyncEnabled] = useState(false);
  const timelineSyncNonceRef = useRef(0);
  const [timelineSyncTarget, setTimelineSyncTarget] = useState<{
    tabId: string;
    sourcePaneId: string;
    timestampSec: number;
    timestampNanos: number;
    nonce: number;
  } | null>(null);
  // 切换标签页或关闭同步时立即清空历史锚点，避免重新挂载的窗格误跳转
  useEffect(() => {
    setTimelineSyncTarget(null);
  }, [activeTabId, timelineSyncEnabled]);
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
      const saved = Number(localStorage.getItem(STORAGE_KEYS.EXPLORER_DOCK_WIDTH));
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
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  /** 由 APK 检查器跨窗口写入的 mapping 路径（后端已加载），用于跳过重复的 `loadMappingFile` 反向触发 */
  const externalMappingPathRef = useRef<string | null>(null);
  const activePaneSerialRef = useRef<string | undefined>(activePane?.deviceSerial);
  activePaneSerialRef.current = activePane?.deviceSerial;
  const panesRef = useRef(panes);
  panesRef.current = panes;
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
    iosBackendStatus,
    iosSupported,
    activeScrcpySerials,
    refreshScrcpy,
    registerOfflineDevice,
    handleRefreshDevices,
    handleSelectWifiDevice,
    handleRemoveOfflineDevice,
  } = useDeviceEvents({
    adbPath: settings.adbPath,
    iosEnabled: settings.iosEnabled,
    iosDdiDir: settings.iosDdiDir,
    panes,
    setPanes,
    activePaneIdRef,
    updatePane,
    onCloseWifiModal: handleCloseWifi,
    showAppToast,
    tRef,
  });
  const iosEffectiveEnabled = iosSupported === true && settings.iosEnabled;

  // 当配置了 R8/ProGuard mapping.txt 路径时通知后端加载映射表；清空时同步清除后端已加载映射
  useEffect(() => {
    const path = settings.mappingPath;
    let cancelled = false;
    if (path && externalMappingPathRef.current === path) {
      externalMappingPathRef.current = null;
      return;
    }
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
          // 同步清空后端旧映射，避免 UI 显示无映射而 Retrace 仍静默沿用旧版本
          loadMappingFile("")
            .catch(() => {})
            .finally(() => {
              if (!cancelled) {
                setMappingAppliedTick((n) => n + 1);
              }
            });
          showAppToast(tRef.current.toastActionFailed(`mapping.txt: ${String(e)}`), 4000);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [settings.mappingPath, mappingReloadTick, showAppToast]);

  // 监听跨窗口全局 Mapping 变更事件（如从 APK 检查器加载/清空 mapping.txt），实时同步主窗口状态栏
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    onMappingStatusChanged((status) => {
      if (disposed) return;
      setMappingInfo(status.loaded ? { classes: status.classes, methods: status.methods } : null);
      const nextPath = status.loaded ? (status.path ?? "") : "";
      setSettings((s) => {
        if (s.mappingPath === nextPath) return s;
        if (nextPath) externalMappingPathRef.current = nextPath;
        return { ...s, mappingPath: nextPath };
      });
      setMappingAppliedTick((n) => n + 1);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [setSettings]);

  const [jadxStatus, setJadxStatus] = useState<JadxStatus | null>(null);
  const showSettingsModalRef = useRef(showSettingsModal);
  showSettingsModalRef.current = showSettingsModal;
  // 同步用户自定义 jadx 路径至后端探测缓存（留空时自动回退系统 PATH）；冷启动仅同步路径不拉起 JVM
  useEffect(() => {
    let cancelled = false;
    const shouldProbe = showSettingsModalRef.current;
    if (!shouldProbe) {
      setJadxStatus(null);
      setJadxPath(settings.jadxPath || "", false).catch(() => {});
      return () => {
        cancelled = true;
      };
    }
    setJadxPath(settings.jadxPath || "", true)
      .then((res) => {
        if (!cancelled) setJadxStatus(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [settings.jadxPath]);

  // 仅当打开全局设置且当前尚无探测结果时按需执行一次 jadx 探测（复用后端缓存）
  useEffect(() => {
    if (!showSettingsModal || jadxStatus !== null) return;
    let cancelled = false;
    detectJadx(false)
      .then((res) => {
        if (!cancelled) setJadxStatus(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showSettingsModal, jadxStatus]);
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

  // 监听独立「网络抓包」窗口回传的时间段跳转 Logcat 指令
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onProxyJumpLogcat((ev) => {
      if (disposed || !ev.fromTime || !ev.toTime) return;
      const curPanes = panesRef.current;
      const matchedPid = ev.serial
        ? Object.keys(curPanes).find((id) => curPanes[id]?.deviceSerial === ev.serial)
        : undefined;
      const pid = matchedPid ?? activePaneIdRef.current;
      if (!pid) return;
      // 目标窗格位于后台标签页时同步切换标签页与活动窗格
      const ownerTab = tabsRef.current.find((tb) => collectPaneIds(tb.root).includes(pid));
      if (ownerTab) {
        setActiveTabId(ownerTab.id);
        if (ownerTab.activePaneId !== pid) {
          setTabs((prev) =>
            prev.map((tb) => (tb.id === ownerTab.id ? { ...tb, activePaneId: pid } : tb))
          );
        }
      }
      setPanes((prev) => {
        const cur = prev[pid];
        if (!cur) return prev;
        return {
          ...prev,
          [pid]: {
            ...cur,
            query: setTimeBoundsQuery(cur.query, { from: ev.fromTime, to: ev.toTime }),
          },
        };
      });
      showAppToastRef.current(tRef.current.proxyJumpLogcatToast(ev.fromTime, ev.toTime), 3200);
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
  }, [setPanes, setTabs, setActiveTabId]);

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

  // 按 paneId 缓存稳定的分屏回调集合（声明在 useWorkspaceTabs 之前以便关闭窗格时同步释放引用）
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

  const handleRemovePaneCallbacks = useCallback((idsToRemove: string[]) => {
    for (const pid of idsToRemove) paneCallbacksCacheRef.current.delete(pid);
  }, []);

  const {
    createNewTab,
    closeTab,
    reopenClosedTab,
    splitPane,
    closeSplitPane,
    closeOtherTabs,
    closeTabsToRight,
    duplicateTab,
  } = useWorkspaceTabs({
    tabs,
    panes,
    activeTabId,
    activePane,
    devices,
    iosEffectiveEnabled,
    defaultNewTabQuery: settings.defaultNewTabQuery,
    setTabs,
    setPanes,
    setActiveTabId,
    onRemovePaneCallbacks: handleRemovePaneCallbacks,
    showAppToast,
    tRef,
  });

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
  }, [setHistory]);

  /** 将指定包名去重追加到对应别名组下 */
  const handleBindPackageToAlias = useCallback((aliasKey: string, pkg: string) => {
    setAliases((prev) => {
      const cur = prev[aliasKey] || [];
      if (cur.includes(pkg)) return prev;
      return { ...prev, [aliasKey]: [...cur, pkg] };
    });
  }, [setAliases]);

  const handleToggleStarHistory = useCallback((id: string) => {
    setHistory((prev) => toggleStarFilterHistory(prev, id));
  }, [setHistory]);
  const handleDeleteHistory = useCallback((id: string) => {
    setHistory((prev) => prev.filter((h) => h.id !== id));
  }, [setHistory]);
  const handleAddFoldRule = useCallback((rule: FoldRule) => {
    setFoldRules((prev) => upsertFoldRule(prev, rule).rules);
  }, [setFoldRules]);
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
    recordClientDiagnosticError("modal", msg);
    closeAllModalsRef.current();
    showAppToastRef.current(tRef.current.toastActionFailed(msg), 4000);
  }, []);
  const handleExplorerDockError = useCallback((msg: string) => {
    recordClientDiagnosticError("explorer", msg);
    setShowExplorerDock(false);
    setHasOpenedExplorerDock(false);
    showAppToastRef.current(tRef.current.toastActionFailed(msg), 4000);
  }, []);
  const diagnosticsCtxRef = useRef({
    aliases,
    devices,
    foldRulesLen: foldRules.length,
    highlightRulesLen: highlightRules.length,
    panes,
    scrcpyStatus,
    iosBackendStatus,
    iosEnabled: iosEffectiveEnabled,
    buffers: settings.buffers,
    language: settings.language,
    themeMode: settings.themeMode,
    tabsLen: tabs.length,
  });
  diagnosticsCtxRef.current = {
    aliases,
    devices,
    foldRulesLen: foldRules.length,
    highlightRulesLen: highlightRules.length,
    panes,
    scrcpyStatus,
    iosBackendStatus,
    iosEnabled: iosEffectiveEnabled,
    buffers: settings.buffers,
    language: settings.language,
    themeMode: settings.themeMode,
    tabsLen: tabs.length,
  };
  const exportingDiagnosticsRef = useRef(false);
  const handleExportDiagnosticsStable = useCallback(async () => {
    if (exportingDiagnosticsRef.current) return;
    exportingDiagnosticsRef.current = true;
    try {
      const filePath = await saveDialog({
        defaultPath: `logcat-studio-diagnostics-${Date.now()}.json`,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!filePath) return;
      const [backend, appVersion] = await Promise.all([
        collectDiagnosticsInfo(),
        getVersion().catch(() => ""),
      ]);
      const ctx = diagnosticsCtxRef.current;
      const bundle = buildDiagnosticsBundle({
        appVersion,
        language: ctx.language,
        themeMode: ctx.themeMode,
        backend,
        scrcpyStatus: ctx.scrcpyStatus,
        iosBackendStatus: ctx.iosBackendStatus,
        iosEnabled: ctx.iosEnabled,
        devices: ctx.devices,
        tabCount: ctx.tabsLen,
        paneCount: Object.keys(ctx.panes).length,
        buffers: ctx.buffers,
        foldRuleCount: ctx.foldRulesLen,
        highlightRuleCount: ctx.highlightRulesLen,
        aliasGroupCount: Object.keys(ctx.aliases).length,
      });
      await writeTextFile(filePath, JSON.stringify(bundle, null, 2));
      showAppToastRef.current(tRef.current.diagnosticsExported, 3000);
    } catch (e) {
      showAppToastRef.current(tRef.current.toastActionFailed(String(e)), 4000);
    } finally {
      exportingDiagnosticsRef.current = false;
    }
  }, []);
  const handleClearUpdateInfo = useCallback(() => setUpdateInfo(null), []);
  const handleOpenSettingsFromGuide = useCallback((section: SettingsSectionId) => {
    setShowGuideModal(false);
    setSettingsInitialSection(section);
    setShowSettingsModal(true);
  }, []);
  const handleOpenKeymapFromGuide = useCallback(
    () => handleOpenSettingsFromGuide("keymap"),
    [handleOpenSettingsFromGuide]
  );
  const handleOpenAliasesFromGuide = useCallback(() => {
    setShowGuideModal(false);
    setShowAliasesModal(true);
  }, []);
  const handleOpenToolWindowFromGuide = useCallback(
    (tool: GuideToolWindowId) => {
      setShowGuideModal(false);
      const pid = activePaneIdRef.current;
      const pane = pid ? panesRef.current[pid] : undefined;
      const s = pane?.deviceSerial;
      const liveSerial =
        s && !s.startsWith("offline://") && !s.startsWith("ios://") ? s : undefined;
      const detectedPkg =
        liveSerial && pane
          ? extractSinglePackageFromQuery(pane.query, aliases)
          : null;
      const launchWithPkg = liveSerial
        ? { serial: liveSerial, ...(detectedPkg ? { packageName: detectedPkg } : {}) }
        : undefined;
      const task =
        tool === "proxy"
          ? openNetworkProxyWindow(launchWithPkg)
          : tool === "apk"
            ? openApkInspectorWindow(launchWithPkg)
            : tool === "storage"
              ? openStorageWindow(launchWithPkg)
              : tool === "adb"
                ? openAdbToolsWindow(liveSerial ? { serial: liveSerial } : undefined)
                : openXlogWindow();
      task.catch((e) => {
        showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
      });
    },
    [aliases, showAppToast]
  );
  const handleApplyQueryFromGuide = useCallback(
    (expr: string) => {
      const pid = activePaneIdRef.current;
      if (pid) {
        updatePane(pid, { query: expr });
      }
      setShowGuideModal(false);
      showAppToast(tRef.current.guideAppliedQueryToast(expr), 2200);
    },
    [updatePane, showAppToast]
  );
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
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 全局监听流重启 / ADB 路径变更 / 跨窗格硬清屏，确保后台未挂载标签页也能及时复位 minEntryId / pausedMaxId
  useEffect(() => {
    const resetMatchingPanes = (
      match: (pane: PaneState) => boolean,
      nextMinEntryId: number
    ) => {
      setPanes((prev) => {
        let changed = false;
        const next: Record<string, PaneState> = {};
        for (const [id, p] of Object.entries(prev)) {
          if (
            match(p) &&
            (p.minEntryId !== nextMinEntryId ||
              p.pausedMaxId !== null ||
              p.isPaused ||
              !p.autoScroll)
          ) {
            changed = true;
            next[id] = {
              ...p,
              minEntryId: nextMinEntryId,
              pausedMaxId: null,
              isPaused: false,
              autoScroll: true,
            };
          } else {
            next[id] = p;
          }
        }
        return changed ? next : prev;
      });
    };
    const offAdb = onAppEvent("logcat-adb-restarted", () => {
      resetMatchingPanes(
        (p) =>
          Boolean(p.deviceSerial) &&
          !p.deviceSerial.startsWith("offline://") &&
          !p.deviceSerial.startsWith("ios://"),
        0
      );
    });
    const offRestart = onAppEvent("logcat-stream-restarted", (detail) => {
      if (!detail) return;
      const serial = extractLiveStreamSerial(detail.streamKey);
      if (!serial) return;
      resetMatchingPanes(
        (p) => p.deviceSerial === serial && p.id !== detail.sourcePaneId,
        0
      );
    });
    const offCleared = onAppEvent("logcat-stream-cleared", (detail) => {
      if (!detail) return;
      const serial = extractLiveStreamSerial(detail.streamKey);
      if (!serial) return;
      resetMatchingPanes(
        (p) => p.deviceSerial === serial && p.id !== detail.sourcePaneId,
        detail.nextId
      );
    });
    return () => {
      offAdb();
      offRestart();
      offCleared();
    };
  }, [setPanes]);

  // 切换 settings.buffers 会让后端创建全新 StreamStore（next_id 从 1 重计），同步复位全部在线窗格的过滤游标
  const buffersResetKey = useMemo(() => [...settings.buffers].sort().join(","), [settings.buffers]);
  const prevBuffersResetKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevBuffersResetKeyRef.current === null) {
      prevBuffersResetKeyRef.current = buffersResetKey;
      return;
    }
    if (prevBuffersResetKeyRef.current === buffersResetKey) return;
    prevBuffersResetKeyRef.current = buffersResetKey;
    setPanes((prev) => {
      let changed = false;
      const next: Record<string, PaneState> = {};
      for (const [id, p] of Object.entries(prev)) {
        if (
          p.deviceSerial &&
          !p.deviceSerial.startsWith("offline://") &&
          !p.deviceSerial.startsWith("ios://") &&
          (p.minEntryId !== 0 || p.pausedMaxId !== null || p.isPaused || !p.autoScroll)
        ) {
          changed = true;
          next[id] = {
            ...p,
            minEntryId: 0,
            pausedMaxId: null,
            isPaused: false,
            autoScroll: true,
          };
        } else {
          next[id] = p;
        }
      }
      return changed ? next : prev;
    });
  }, [buffersResetKey, setPanes]);

  const handleMainWindowFileDrop = useCallback(async (droppedPaths: string[]) => {
    const xlogPaths: string[] = [];
    const apkPaths: string[] = [];
    const aabPaths: string[] = [];
    const storagePaths: string[] = [];
    const logcatPaths: string[] = [];
    const unknownPaths: string[] = [];
    for (const p of droppedPaths) {
      if (/\.xlog$/i.test(p)) {
        xlogPaths.push(p);
      } else if (/\.apk$/i.test(p)) {
        apkPaths.push(p);
      } else if (/\.aab$/i.test(p)) {
        aabPaths.push(p);
      } else if (/\.(db|sqlite|sqlite3|db3|xml|preferences_pb|pb)$/i.test(p)) {
        storagePaths.push(p);
      } else if (/\.(logcat|json|txt|log)$/i.test(p)) {
        logcatPaths.push(p);
      } else {
        unknownPaths.push(p);
      }
    }
    if (aabPaths.length > 0) {
      openApkInspectorWindow({ apkPath: aabPaths[0] }).catch((e) => {
        showAppToastRef.current(tRef.current.toastActionFailed(String(e)), 3500);
      });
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
        serial:
          curSerial && !curSerial.startsWith("offline://") && !curSerial.startsWith("ios://")
            ? curSerial
            : null,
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
      if (!mountedRef.current) return;
      try {
        const probe = await scanXlogTarget(p, true);
        if (!mountedRef.current) return;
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
    if (!mountedRef.current) return;
    if (hasUnsupported) {
      showAppToastRef.current(tRef.current.toastUnsupportedDropFile, 3500);
    }
    for (const p of logcatPaths) {
      if (!mountedRef.current) return;
      try {
        const [devInfo, serial, filterHint] = await importLogcatFile(p);
        if (!mountedRef.current) return;
        registerOfflineDeviceRef.current(devInfo);
        createNewTabRef.current(serial, filterHint || "", undefined);
      } catch (e) {
        if (mountedRef.current) {
          showAppToastRef.current(tRef.current.toastActionFailed(String(e)), 3500);
        }
      }
    }
  }, []);
  const isDraggingFile = useTauriFileDrop(handleMainWindowFileDrop);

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
      let rafId = 0;
      setIsDraggingExplorerDock(true);
      document.body.classList.add("resizing-explorer-dock");
      const onMove = (ev: MouseEvent) => {
        latestWidth = clampExplorerDockWidth(startWidth + (startX - ev.clientX), window.innerWidth);
        if (rafId === 0) {
          rafId = window.requestAnimationFrame(() => {
            rafId = 0;
            setExplorerDockWidth(latestWidth);
          });
        }
      };
      const finish = (persist: boolean) => {
        if (rafId !== 0) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
        explorerDragCleanupRef.current = null;
        setExplorerDockWidth(latestWidth);
        setIsDraggingExplorerDock(false);
        document.body.classList.remove("resizing-explorer-dock");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onBlur);
        if (persist) {
          try {
            localStorage.setItem(STORAGE_KEYS.EXPLORER_DOCK_WIDTH, String(Math.round(latestWidth)));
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
  const openingIosStorageRef = useRef(false);
  const handleOpenDeviceStorageFile = useCallback(
    (serial: string, remotePath: string, kind: StorageKind) => {
      if (isLiveIosSerial(serial)) {
        if (openingIosStorageRef.current) return;
        openingIosStorageRef.current = true;
        showAppToast(tRef.current.toastOpeningIosStorage, 2000);
        void (async () => {
          const localPath = await adbFsPull({ serial, remotePath, isDir: false });
          if (kind === "sqlite") {
            // 伴随尽力拉取 WAL/journal 附属文件，避免 iOS CoreData/GRDB WAL 模式丢失最新事务
            await Promise.allSettled([
              adbFsPull({
                serial,
                remotePath: `${remotePath}-wal`,
                localPath: `${localPath}-wal`,
                isDir: false,
              }),
              adbFsPull({
                serial,
                remotePath: `${remotePath}-journal`,
                localPath: `${localPath}-journal`,
                isDir: false,
              }),
            ]);
          }
          await openStorageWindow({ localPath, kind });
        })()
          .catch((e) => {
            showAppToast(formatBackendError(e, tRef.current), 3500);
          })
          .finally(() => {
            openingIosStorageRef.current = false;
          });
        return;
      }
      openStorageWindow({ serial, remotePath, kind }).catch((e) => {
        showAppToast(formatBackendError(e, tRef.current), 3500);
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
    [setPanes]
  );
  const handleQuickLevelFilter = useCallback(
    (level: "error" | "warn") => {
      const pid = activePaneIdRef.current;
      if (!pid) return;
      setPanes((prev) => {
        const cur = prev[pid];
        if (!cur) return prev;
        return {
          ...prev,
          [pid]: { ...cur, query: applyQuickLevelQuery(cur.query, level, true) },
        };
      });
    },
    [setPanes]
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
            tabId: paneActionsRef.current.activeTabId,
            sourcePaneId: paneId,
            timestampSec,
            timestampNanos,
            nonce: ++timelineSyncNonceRef.current,
          }),
      };
      paneCallbacksCacheRef.current.set(paneId, entry);
    }
    return entry;
  }, [setTabs]);

  const activeColors =
    resolvedTheme === "dark" ? settings.darkColors : settings.lightColors;

  /** 计算标签页展示标题兜底值（优先级：自定义重命名 > 设备型号 > 默认标题；`queryName` 由 `TabTitleLabel` 细粒度订阅） */
  const getTabFallbackTitle = (tab: LogcatTab) => {
    if (tab.customTitle) return tab.title;
    const firstPaneId = collectPaneIds(tab.root)[0];
    const p = panes[firstPaneId];
    if (!p) return tab.title;
    const dev = devices.find((d) => d.serial === p.deviceSerial);
    return dev ? dev.model : tab.title;
  };

  /** 双击重命名时按需读取包含 `queryName` 的完整展示标题 */
  const getTabDisplayTitle = (tab: LogcatTab) => {
    if (tab.customTitle) return tab.title;
    const firstPaneId = collectPaneIds(tab.root)[0];
    const statsName = getPaneQueryName(firstPaneId);
    if (statsName) return statsName;
    return getTabFallbackTitle(tab);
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
            const firstPaneId = collectPaneIds(tab.root)[0];
            const fallbackLabel = getTabFallbackTitle(tab);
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
                  setEditingTabTitle(getTabDisplayTitle(tab));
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
                  <TabTitleLabel
                    paneId={firstPaneId}
                    customTitle={tab.customTitle}
                    fallbackTitle={fallbackLabel}
                  />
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
                s && !s.startsWith("offline://") && !s.startsWith("ios://") ? { serial: s } : undefined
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
            <FileKey2 size={14} strokeWidth={1.5} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="icon-btn"
            title={t.storageBtnTitle}
            aria-label={t.storageBtnTitle}
            onClick={() => {
              const s = activePane?.deviceSerial;
              const liveSerial =
                s && !s.startsWith("offline://") && !s.startsWith("ios://") ? s : undefined;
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

          <button
            type="button"
            className="icon-btn"
            title={t.apkInspectorBtnTitle}
            aria-label={t.apkInspectorBtnTitle}
            onClick={() => {
              const s = activePane?.deviceSerial;
              const liveSerial =
                s && !s.startsWith("offline://") && !s.startsWith("ios://") ? s : undefined;
              const detectedPkg =
                liveSerial && activePane
                  ? extractSinglePackageFromQuery(activePane.query, aliases)
                  : null;
              openApkInspectorWindow(
                liveSerial
                  ? { serial: liveSerial, ...(detectedPkg ? { packageName: detectedPkg } : {}) }
                  : undefined
              ).catch((e) => {
                showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
              });
            }}
          >
            <PackageSearch size={14} strokeWidth={1.5} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="icon-btn"
            title={t.proxyBtnTitle}
            aria-label={t.proxyBtnTitle}
            onClick={() => {
              const s = activePane?.deviceSerial;
              const liveSerial =
                s && !s.startsWith("offline://") && !s.startsWith("ios://") ? s : undefined;
              const detectedPkg =
                liveSerial && activePane
                  ? extractSinglePackageFromQuery(activePane.query, aliases)
                  : null;
              openNetworkProxyWindow(
                liveSerial
                  ? { serial: liveSerial, ...(detectedPkg ? { packageName: detectedPkg } : {}) }
                  : undefined
              ).catch((e) => {
                showAppToast(tRef.current.toastActionFailed(String(e)), 3500);
              });
            }}
          >
            <Radio size={14} strokeWidth={1.5} aria-hidden="true" />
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
                    resolvedKeymap={resolvedKeymap}
                    colors={activeColors}
                    aliases={aliases}
                    history={history}
                    foldRules={foldRules}
                    highlightRules={highlightRules}
                    scrcpyStatus={scrcpyStatus}
                    activeScrcpySerials={activeScrcpySerials}
                    onRefreshScrcpy={refreshScrcpy}
                    adbReady={Boolean(
                      adbPathResolved || (iosEffectiveEnabled && iosBackendStatus?.available)
                    )}
                    iosEffectiveEnabled={iosEffectiveEnabled}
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
                    timelineSyncEnabled={timelineSyncEnabled}
                    timelineSyncTarget={
                      timelineSyncTarget && timelineSyncTarget.tabId === activeTabId
                        ? timelineSyncTarget
                        : null
                    }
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
            <span
              className={`status-dot ${adbPathResolved || (iosEffectiveEnabled && iosBackendStatus?.available) ? "ok" : "err"}`}
              aria-hidden="true"
            />
            {adbPathResolved
              ? t.adbReady
              : iosEffectiveEnabled && iosBackendStatus?.available
                ? t.iosOnlyStatusReady
                : t.adbNotFound}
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
          <StatusBarStreamBadges paneId={activePane?.id} t={t} />
        </div>

        <div className="status-group">
          <StatusBarStatsGroup
            paneId={activePane?.id}
            maxBufferMb={settings.maxBufferMb}
            t={t}
            onQuickLevelFilter={handleQuickLevelFilter}
          />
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

      {/* 全局业务弹窗（视图格式、包名别名、应用设置、Wi-Fi ADB、截屏、JSON/R8 堆栈还原、使用指南、更新确认） */}
      <AppModals
        t={t}
        resolvedLang={resolvedLang}
        resolvedKeymap={resolvedKeymap}
        modifyViewsPaneId={modifyViewsPaneId}
        panes={panes}
        showAliasesModal={showAliasesModal}
        aliases={aliases}
        aliasesActiveDevice={aliasesActiveDevice}
        seenPackages={seenPackages}
        showSettingsModal={showSettingsModal}
        settings={settings}
        foldRules={foldRules}
        highlightRules={highlightRules}
        adbPathResolved={adbPathResolved}
        adbSourceResolved={adbSourceResolved}
        iosBackendStatus={iosBackendStatus}
        iosSupported={iosSupported === true}
        jadxStatus={jadxStatus}
        configImportRevision={configImportRevision}
        settingsInitialSection={settingsInitialSection}
        showWifiModal={showWifiModal}
        devices={devices}
        screenshotData={screenshotData}
        jsonModal={jsonModal}
        retraceModalText={retraceModalText}
        showGuideModal={showGuideModal}
        updateInfo={updateInfo}
        onModalBoundaryError={handleModalBoundaryError}
        onApplyModifyViews={handleApplyModifyViews}
        onCloseModifyViews={handleCloseModifyViews}
        onSaveAliases={setAliases}
        onApplyAliasFilter={handleApplyAliasFilter}
        onCloseAliases={handleCloseAliases}
        onSaveSettings={setSettings}
        onSaveFoldRules={setFoldRules}
        onSaveHighlightRules={setHighlightRules}
        onExportConfig={handleExportConfigStable}
        onImportConfig={handleImportConfigStable}
        onExportDiagnostics={handleExportDiagnosticsStable}
        onCloseSettings={handleCloseSettings}
        onRefreshDevices={handleRefreshDevices}
        onSelectWifiDevice={handleSelectWifiDevice}
        onCloseWifi={handleCloseWifi}
        onCloseScreenshot={handleCloseScreenshot}
        onCloseJson={handleCloseJson}
        onCloseRetrace={handleCloseRetrace}
        onOpenKeymapFromGuide={handleOpenKeymapFromGuide}
        onOpenSettingsFromGuide={handleOpenSettingsFromGuide}
        onOpenAliasesFromGuide={handleOpenAliasesFromGuide}
        onApplyQueryFromGuide={handleApplyQueryFromGuide}
        onOpenToolWindowFromGuide={handleOpenToolWindowFromGuide}
        onCloseGuide={handleCloseGuide}
        onClearUpdateInfo={handleClearUpdateInfo}
        showAppToast={showAppToast}
      />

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
