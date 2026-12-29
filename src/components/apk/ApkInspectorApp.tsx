/**
 * @file 独立「APK 检查器 / 包体分析 / 反编译」双模式窗口组件（ApkInspectorApp）
 * 提供：
 * 1. 包体分析（纯 Rust 零外部依赖）：分类体积占比、虚拟化文件树、大文件排行、Native `.so` 16 KB 页对齐检查、
 *    DEX 64K 统计与包体积估算、CRC-32 重复文件检测、核心 Manifest 摘要、`resources.arsc` 浏览器、单文件预览与双 APK 对比；
 * 2. 代码反编译：DEX 符号索引、联动全局 R8/ProGuard `mapping.txt` 的四态诊断与 `-keep` 规则建议、
 *    按需后台整包 `jadx` 反编译工作区缓存（默认关闭自动触发）、另存 APK 与复用缓存直拷导出文件夹。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  Crosshair,
  Download,
  ExternalLink,
  FolderOpen,
  FolderOutput,
  GitCompare,
  Loader2,
  PackageSearch,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import {
  adbListPackages,
  apkAnalyzePackage,
  apkCloseSession,
  apkCompareWithFile,
  apkDecompileClass,
  apkDiagnoseSymbol,
  apkGetClassDetail,
  apkGetMappingStatus,
  apkOpenInJadxGui,
  apkOpenLocal,
  apkPullFromDevice,
  apkSaveApk,
  apkSearchClasses,
  closeApkInspectorWindow,
  detectJadx,
  getForegroundPackage,
  loadMappingFile,
  onApkInspectorOpenTarget,
  onMappingStatusChanged,
  revealInFileManager,
  takePendingApkInspectorLaunch,
} from "../../api/tauri";
import { useSingleFlightLaunch } from "../../hooks/useSingleFlightLaunch";
import { useTauriFileDrop } from "../../hooks/useTauriFileDrop";
import { useToolWindowDevices } from "../../hooks/useToolWindowDevices";
import { useToolWindowEnv } from "../../hooks/useToolWindowEnv";
import { ConfirmModal } from "../modals/ConfirmModal";
import type {
  ApkAnalysisReport,
  ApkClassDetail,
  ApkClassSummary,
  ApkCompareReport,
  ApkDecompileResult,
  ApkInspectorWindowLaunch,
  ApkMappingStatus,
  ApkSessionSummary,
  JadxStatus,
  SymbolDiagnostic,
} from "../../types";
import { parseDiagnosticQuery } from "../../utils/crashSymbol";
import { formatBackendError } from "../../utils/errorMessages";
import { extractBaseName } from "../../utils/formatters";
import { IS_MAC } from "../../utils/hostPlatform";
import { STORAGE_KEYS } from "../../utils/storageKeys";
import { StoragePackageCombobox } from "../storage/StoragePackageCombobox";
import { ToolWindowShell } from "../window/ToolWindowShell";
import { ToolWindowDeviceSelect } from "../window/ToolWindowDeviceSelect";
import { matchesFindShortcut } from "../../utils/keymap";
import { ApkAnalyzerPanel, type AnalyzerTab } from "./ApkAnalyzerPanel";
import { ApkClassSidebar } from "./ApkClassSidebar";
import { ApkCodePanel } from "./ApkCodePanel";
import { ApkDiagCard } from "./ApkDiagCard";
import { ApkExportModal } from "./ApkExportModal";
import { ApkStatusBanners } from "./ApkStatusBanners";
import { useApkBackgroundJobs } from "./useApkBackgroundJobs";
import { useApkCodeNavigation } from "./useApkCodeNavigation";

type CodeTab = "decompiled" | "structure";
type InspectorMode = "analyze" | "decompile";

const SIDEBAR_WIDTH_KEY = STORAGE_KEYS.APK_SIDEBAR_WIDTH;
const DEFAULT_SIDEBAR_W = 310;
const MIN_SIDEBAR_W = 220;
const MAX_SIDEBAR_W = 560;

/** 读取并钳制本地保存的左侧栏宽度。 */
function readInitialSidebarWidth(): number {
  try {
    const raw = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= MIN_SIDEBAR_W && raw <= MAX_SIDEBAR_W) {
      return Math.round(raw);
    }
  } catch {
    // 忽略受限存储异常
  }
  return DEFAULT_SIDEBAR_W;
}

/**
 * 独立「APK 检查器 / 反编译」窗口根组件。
 */
export const ApkInspectorApp: React.FC = () => {
  const closeGuardRef = useRef<() => boolean>(() => true);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const { prefs, t, toast, showToast, copyErrorText } = useToolWindowEnv({
    getWindowTitle: (msg) => msg.apkInspectorWindowTitle,
    onCloseWindow: closeApkInspectorWindow,
    onBeforeCloseWindow: () => closeGuardRef.current(),
  });

  const {
    onlineDevices,
    selectedSerial: serial,
    setSelectedSerial: setSerial,
    selectLaunchedSerial,
  } = useToolWindowDevices();

  const [jadxStatus, setJadxStatus] = useState<JadxStatus | null>(null);
  const [mappingStatus, setMappingStatus] = useState<ApkMappingStatus>({
    loaded: false,
    path: null,
    classes: 0,
    methods: 0,
  });
  const [packageName, setPackageName] = useState("");
  const fgSeqRef = useRef(0);
  const serialRef = useRef(serial);
  serialRef.current = serial;
  useEffect(() => {
    fgSeqRef.current += 1;
  }, [serial]);
  const [installedPackages, setInstalledPackages] = useState<string[]>([]);
  const [diagInput, setDiagInput] = useState("");
  const [diagResult, setDiagResult] = useState<SymbolDiagnostic | null>(null);
  const [exceptionBanner, setExceptionBanner] = useState<string | null>(null);

  const [session, setSession] = useState<ApkSessionSummary | null>(null);
  const [mode, setMode] = useState<InspectorMode>("analyze");
  const [analyzerTab, setAnalyzerTab] = useState<AnalyzerTab>("files");
  const [analysisReport, setAnalysisReport] = useState<ApkAnalysisReport | null>(null);
  const [analysisLoading, setAnalysisLoading] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [compareReport, setCompareReport] = useState<ApkCompareReport | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [dexFilter, setDexFilter] = useState<string | null>(null);
  const analysisSeqRef = useRef(0);
  const compareSeqRef = useRef(0);
  const pickingCompareRef = useRef(false);
  const [loadingKind, setLoadingKind] = useState<"pull" | "index" | null>(null);
  const [savingApk, setSavingApk] = useState(false);
  const [savedApkPath, setSavedApkPath] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const pickingSaveRef = useRef(false);
  const pickingDialogRef = useRef(false);
  const skipNextMappingRefreshRef = useRef(false);

  const [searchQuery, setSearchQuery] = useState("");
  const [packagePrefix, setPackagePrefix] = useState<string | null>(null);
  const [hideFramework, setHideFramework] = useState(true);
  const [hideInner, setHideInner] = useState(false);
  const [searchLimit, setSearchLimit] = useState(250);
  const [searchResult, setSearchResult] = useState<{
    totalMatched: number;
    items: ApkClassSummary[];
  }>({ totalMatched: 0, items: [] });

  const [selectedClass, setSelectedClass] = useState<string | null>(null);
  const [classDetail, setClassDetail] = useState<ApkClassDetail | null>(null);
  const [codeTab, setCodeTab] = useState<CodeTab>("structure");
  const [useMappingForDecompile, setUseMappingForDecompile] = useState(true);
  const [decompileResult, setDecompileResult] = useState<ApkDecompileResult | null>(null);
  const [isDecompiling, setIsDecompiling] = useState(false);
  const [decompileError, setDecompileError] = useState<string | null>(null);

  const classSearchInputRef = useRef<HTMLInputElement | null>(null);
  const analyzeSearchInputRef = useRef<HTMLInputElement | null>(null);
  const selectedClassRef = useRef<string | null>(null);
  selectedClassRef.current = selectedClass;
  const sessionIdRef = useRef<string | null>(null);
  sessionIdRef.current = session?.sessionId ?? null;
  const pulledSourceRef = useRef<{ serial: string; packageName: string } | null>(null);
  const decompileSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const searchSeqRef = useRef(0);
  const diagSeqRef = useRef(0);
  const loadSeqRef = useRef(0);
  const hasInitTabRef = useRef(false);
  const mountedRef = useRef(true);
  const classListRef = useRef<HTMLDivElement | null>(null);

  const activeCode = useMemo(() => {
    if (codeTab === "decompiled") return decompileResult?.code ?? "";
    return classDetail?.stubCode ?? "";
  }, [classDetail?.stubCode, codeTab, decompileResult]);

  const {
    exportModalOpen,
    setExportModalOpen,
    exportJob,
    setExportJob,
    exportCancelling,
    exportElapsedSec,
    autoDecompile,
    workspaceStatus,
    workspaceCancelling,
    workspaceElapsedSec,
    workspaceMappingStale,
    setWorkspaceMappingStale,
    workspaceReadyForSession,
    sidebarSearchMode,
    setSidebarSearchMode,
    wsQuery,
    setWsQuery,
    wsCaseSensitive,
    setWsCaseSensitive,
    wsSearching,
    wsSearchError,
    setWsSearchError,
    wsSearchResult,
    setWsSearchResult,
    handleToggleAutoDecompile,
    handleStartWorkspaceDecompile,
    handleCancelWorkspaceDecompile,
    handleStartFullExport,
    handleCancelFullExport,
    handleRunWorkspaceSearch,
    resetJobsForSession,
  } = useApkBackgroundJobs({
    session,
    sessionIdRef,
    mountedRef,
    mode,
    jadxAvailable: Boolean(jadxStatus?.available),
    mappingLoaded: mappingStatus.loaded,
    showToast,
    t,
  });
  closeGuardRef.current = () => {
    if (exportJob?.status === "running" || workspaceStatus?.status === "running") {
      setConfirmCloseOpen(true);
      return false;
    }
    return true;
  };

  const {
    codeSearch,
    setCodeSearch,
    activeHitIdx,
    setActiveHitIdx,
    wordWrap,
    setWordWrap,
    collapseImports,
    setCollapseImports,
    highlightLine,
    setHighlightLine,
    showGoToLine,
    setShowGoToLine,
    goToLineInput,
    setGoToLineInput,
    openTabs,
    classHistory,
    historyIndex,
    codePreRef,
    codeSearchInputRef,
    goToLineInputRef,
    pendingJumpLineRef,
    activeCodeLines,
    codeHitLines,
    stepCodeHit,
    handleConfirmGoToLine,
    prepareClassTransition,
    stepHistoryTarget,
    removeClassTab,
    resetNavigationForSession,
    handleCopy,
    handleSaveJavaFile,
  } = useApkCodeNavigation({
    activeCode,
    selectedClass,
    codeTab,
    hasDecompileResult: Boolean(decompileResult),
    classSimpleNameFallback: classDetail?.className ?? null,
    mountedRef,
    showToast,
    setErrorMsg,
    t,
  });
  const [sidebarWidth, setSidebarWidth] = useState<number>(readInitialSidebarWidth);
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resizeCleanupRef.current?.();
    };
  }, []);

  const handleSidebarResizeDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = sidebarWidth;
      let latestW = startW;
      setIsResizingSidebar(true);
      document.body.classList.add("resizing-apk-sidebar");

      const onMove = (ev: MouseEvent) => {
        const maxAllowed = Math.min(MAX_SIDEBAR_W, Math.max(MIN_SIDEBAR_W, Math.floor(window.innerWidth * 0.6)));
        latestW = Math.max(MIN_SIDEBAR_W, Math.min(maxAllowed, startW + (ev.clientX - startX)));
        setSidebarWidth(latestW);
      };

      resizeCleanupRef.current?.();
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onUp);
        document.body.classList.remove("resizing-apk-sidebar");
        setIsResizingSidebar(false);
        resizeCleanupRef.current = null;
        try {
          localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(latestW)));
        } catch {
          // 忽略受限存储异常
        }
      };
      resizeCleanupRef.current = onUp;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onUp);
    },
    [sidebarWidth]
  );

  const handleSidebarReset = useCallback(() => {
    setSidebarWidth(DEFAULT_SIDEBAR_W);
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(DEFAULT_SIDEBAR_W));
    } catch {
      // 忽略受限存储异常
    }
  }, []);

  const refreshEnvStatus = useCallback(async () => {
    const [jadxRes, mapRes] = await Promise.allSettled([detectJadx(false), apkGetMappingStatus()]);
    if (!mountedRef.current) return;
    if (jadxRes.status === "fulfilled") {
      setJadxStatus(jadxRes.value);
      if (!hasInitTabRef.current) {
        hasInitTabRef.current = true;
        if (jadxRes.value.available) {
          setCodeTab("decompiled");
        }
      }
    }
    if (mapRes.status === "fulfilled") {
      setMappingStatus(mapRes.value);
    }
  }, []);

  useEffect(() => {
    void refreshEnvStatus();
  }, [refreshEnvStatus]);

  // 合并别名包名与设备已安装包名作为组合框候选列表
  const packageCandidates = useMemo(
    () => Array.from(new Set([...prefs.aliasPackages, ...installedPackages])),
    [prefs.aliasPackages, installedPackages]
  );

  // 切换在线设备时刷新已安装包名清单
  useEffect(() => {
    if (!serial) {
      setInstalledPackages([]);
      return;
    }
    let cancelled = false;
    adbListPackages(serial, false)
      .then((pkgs) => {
        if (!cancelled) setInstalledPackages(pkgs);
      })
      .catch(() => {
        if (!cancelled) setInstalledPackages([]);
      });
    return () => {
      cancelled = true;
    };
  }, [serial]);

  const runSearch = useCallback(
    async (
      sid: string,
      q: string,
      prefix: string | null,
      dex: string | null,
      hideFw: boolean,
      hideIn: boolean,
      lim: number
    ) => {
      const seq = ++searchSeqRef.current;
      try {
        const res = await apkSearchClasses({
          sessionId: sid,
          query: q,
          packagePrefix: prefix,
          dexName: dex,
          hideFramework: hideFw,
          hideInner: hideIn,
          limit: lim,
        });
        if (!mountedRef.current || seq !== searchSeqRef.current) return;
        setSearchResult(res);
      } catch (e) {
        if (!mountedRef.current || seq !== searchSeqRef.current) return;
        setErrorMsg(formatBackendError(e, t));
      }
    },
    [t]
  );

  // 搜索条件变化时重置分页条数上限至 250
  useEffect(() => {
    setSearchLimit(250);
  }, [session, searchQuery, packagePrefix, dexFilter, hideFramework, hideInner]);

  // 搜索防抖（仅在代码反编译模式执行检索，避免包体分析模式下无效 IPC）
  useEffect(() => {
    if (!session || mode !== "decompile") {
      if (!session) setSearchResult({ totalMatched: 0, items: [] });
      return;
    }
    const timer = window.setTimeout(() => {
      void runSearch(
        session.sessionId,
        searchQuery,
        packagePrefix,
        dexFilter,
        hideFramework,
        hideInner,
        searchLimit
      );
    }, 120);
    return () => window.clearTimeout(timer);
  }, [
    session,
    mode,
    searchQuery,
    packagePrefix,
    dexFilter,
    hideFramework,
    hideInner,
    searchLimit,
    runSearch,
  ]);

  const runAnalyze = useCallback(
    async (sid: string, forceRefresh = false) => {
      const seq = ++analysisSeqRef.current;
      setAnalysisLoading(true);
      setAnalysisError(null);
      try {
        const res = await apkAnalyzePackage(sid, forceRefresh);
        if (!mountedRef.current || seq !== analysisSeqRef.current || sessionIdRef.current !== sid) {
          return;
        }
        setAnalysisReport(res);
      } catch (e) {
        if (!mountedRef.current || seq !== analysisSeqRef.current) return;
        setAnalysisError(formatBackendError(e, t));
      } finally {
        if (mountedRef.current && seq === analysisSeqRef.current) {
          setAnalysisLoading(false);
        }
      }
    },
    [t]
  );

  // 进入「包体分析」模式且尚未生成当前会话报告时自动分析
  useEffect(() => {
    if (!session || mode !== "analyze") return;
    if (analysisReport?.sessionId === session.sessionId) return;
    if (analysisLoading || analysisError) return;
    void runAnalyze(session.sessionId, false);
  }, [analysisError, analysisLoading, analysisReport?.sessionId, mode, runAnalyze, session]);

  const handlePickBaselineApk = useCallback(async () => {
    if (!session || compareLoading || pickingCompareRef.current) return;
    const sid = session.sessionId;
    pickingCompareRef.current = true;
    try {
      const picked = await openDialog({
        multiple: false,
        title: t.apkCompareDialogTitle,
        filters: [{ name: "Android Package", extensions: ["apk", "aab"] }],
      });
      if (typeof picked !== "string" || !picked.trim()) return;
      if (!mountedRef.current || sessionIdRef.current !== sid) return;
      const seq = ++compareSeqRef.current;
      setMode("analyze");
      setAnalyzerTab("compare");
      setCompareLoading(true);
      try {
        const res = await apkCompareWithFile(sid, picked);
        if (!mountedRef.current || seq !== compareSeqRef.current || sessionIdRef.current !== sid) {
          return;
        }
        setCompareReport(res);
      } catch (e) {
        if (!mountedRef.current || seq !== compareSeqRef.current || sessionIdRef.current !== sid) {
          return;
        }
        setErrorMsg(formatBackendError(e, t));
      } finally {
        if (mountedRef.current && seq === compareSeqRef.current) {
          setCompareLoading(false);
        }
      }
    } catch {
      // 忽略取消
    } finally {
      pickingCompareRef.current = false;
    }
  }, [compareLoading, session, t]);

  const handleJumpToDex = useCallback((dexName: string) => {
    setPackagePrefix(null);
    setDexFilter(dexName);
    setSearchQuery("");
    setMode("decompile");
  }, []);

  const handleJumpToPackage = useCallback((prefix: string) => {
    setDexFilter(null);
    setPackagePrefix(prefix);
    setSearchQuery("");
    const fwPrefixes = [
      "android.",
      "androidx.",
      "kotlin.",
      "kotlinx.",
      "java.",
      "javax.",
      "dalvik.",
      "sun.",
      "org.json",
      "org.w3c.",
      "org.xml.",
      "org.apache.",
    ];
    if (fwPrefixes.some((fp) => prefix.startsWith(fp) || prefix === fp.replace(/\.$/, ""))) {
      setHideFramework(false);
    }
    setMode("decompile");
  }, []);

  const handleJumpToClass = useCallback(
    (className: string) => {
      if (!session) return;
      setDexFilter(null);
      setPackagePrefix(null);
      const fwPrefixes = [
        "android.",
        "androidx.",
        "kotlin.",
        "kotlinx.",
        "java.",
        "javax.",
        "dalvik.",
        "sun.",
        "org.json",
        "org.w3c.",
        "org.xml.",
        "org.apache.",
      ];
      if (fwPrefixes.some((fp) => className.startsWith(fp))) {
        setHideFramework(false);
      }
      setMode("decompile");
      void openClassRef.current?.(session.sessionId, className);
    },
    [session]
  );

  // 订阅跨窗口 Mapping 状态变更事件（统一刷新检索、诊断与当前类，避免重复触发）
  const latestContextRef = useRef({
    sessionId: session?.sessionId ?? null,
    mode,
    searchQuery,
    packagePrefix,
    dexFilter,
    hideFramework,
    hideInner,
    searchLimit,
    diagInput,
    selectedClass,
    workspaceStatus,
    hasAnalysisForSession: analysisReport?.sessionId === session?.sessionId,
  });
  latestContextRef.current = {
    sessionId: session?.sessionId ?? null,
    mode,
    searchQuery,
    packagePrefix,
    dexFilter,
    hideFramework,
    hideInner,
    searchLimit,
    diagInput,
    selectedClass,
    workspaceStatus,
    hasAnalysisForSession: analysisReport?.sessionId === session?.sessionId,
  };
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    onMappingStatusChanged((status) => {
      if (disposed || !mountedRef.current) return;
      setMappingStatus(status);
      const cur = latestContextRef.current;
      if (
        cur.sessionId &&
        cur.workspaceStatus?.sessionId === cur.sessionId &&
        (cur.workspaceStatus.usedMapping || status.loaded)
      ) {
        setWorkspaceMappingStale(true);
      }
      if (skipNextMappingRefreshRef.current) {
        skipNextMappingRefreshRef.current = false;
        return;
      }
      if (cur.sessionId) {
        if (cur.mode === "decompile") {
          void runSearch(
            cur.sessionId,
            cur.searchQuery,
            cur.packagePrefix,
            cur.dexFilter,
            cur.hideFramework,
            cur.hideInner,
            cur.searchLimit
          );
          if (cur.diagInput.trim()) {
            void runDiagnoseRef.current?.(cur.sessionId, cur.diagInput);
          } else if (cur.selectedClass) {
            void openClassRef.current?.(cur.sessionId, cur.selectedClass);
          }
        }
        if (cur.hasAnalysisForSession) {
          void runAnalyze(cur.sessionId, false);
        }
      }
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
  }, [runAnalyze, runSearch, setWorkspaceMappingStale]);

  const runDiagnoseRef = useRef<((sid: string, raw: string) => Promise<void>) | null>(null);
  const openClassRef = useRef<((sid: string, cls: string) => Promise<void>) | null>(null);

  const triggerDecompile = useCallback(
    async (sid: string, cls: string, applyMap: boolean, forceSingle = false) => {
      const seq = ++decompileSeqRef.current;
      setIsDecompiling(true);
      setDecompileError(null);
      try {
        const res = await apkDecompileClass({
          sessionId: sid,
          className: cls,
          useMapping: applyMap,
          forceSingle,
        });
        if (!mountedRef.current || seq !== decompileSeqRef.current) return;
        setDecompileResult(res);
      } catch (e) {
        if (!mountedRef.current || seq !== decompileSeqRef.current) return;
        const msg = String(e);
        if (msg.includes("DECOMPILE_CANCELLED")) return;
        setDecompileResult(null);
        if (msg.includes("APK_WORKSPACE_DECOMPILING")) {
          setDecompileError("WORKSPACE_DECOMPILING");
        } else {
          setDecompileError(
            msg.includes("JADX_NOT_FOUND") ? "JADX_NOT_FOUND" : formatBackendError(e, t)
          );
        }
      } finally {
        if (mountedRef.current && seq === decompileSeqRef.current) {
          setIsDecompiling(false);
        }
      }
    },
    [t]
  );

  // 工作区后台反编译状态变化：就绪时立即读盘刷新；取消或失败时及时解除等待态，防止代码区卡死
  useEffect(() => {
    if (mode !== "decompile") return;
    if (!session || !workspaceStatus || workspaceStatus.sessionId !== session.sessionId) return;
    if (codeTab !== "decompiled" || !classDetail) return;

    if (
      workspaceStatus.status === "ready" &&
      (decompileError === "WORKSPACE_DECOMPILING" || (!decompileResult && !isDecompiling))
    ) {
      void triggerDecompile(session.sessionId, classDetail.className, useMappingForDecompile);
    } else if (
      workspaceStatus.status === "cancelled" &&
      decompileError === "WORKSPACE_DECOMPILING"
    ) {
      setDecompileError(null);
    } else if (
      workspaceStatus.status === "error" &&
      decompileError === "WORKSPACE_DECOMPILING"
    ) {
      setDecompileError(workspaceStatus.error || t.apkWorkspaceFailedTitle);
    }
  }, [
    classDetail,
    codeTab,
    decompileError,
    decompileResult,
    isDecompiling,
    mode,
    session,
    t.apkWorkspaceFailedTitle,
    triggerDecompile,
    useMappingForDecompile,
    workspaceStatus,
  ]);

  const openClass = useCallback(
    async (
      sid: string,
      className: string,
      preloadedDetail?: ApkClassDetail,
      opts?: { skipHistory?: boolean }
    ) => {
      // 离开当前类前保存滚动位置与检索状态，切回 Tab 时无损还原并更新 Tab 与历史栈
      const prevClass = selectedClassRef.current;
      const seq = ++detailSeqRef.current;
      decompileSeqRef.current += 1;
      setSelectedClass(className);
      prepareClassTransition(prevClass, className, opts?.skipHistory);

      setIsDecompiling(false);
      setDecompileResult(null);
      setDecompileError(null);
      if (preloadedDetail) {
        setClassDetail(preloadedDetail);
        return;
      }
      try {
        const detail = await apkGetClassDetail(sid, className);
        if (!mountedRef.current || seq !== detailSeqRef.current || sessionIdRef.current !== sid) {
          return;
        }
        setClassDetail(detail);
      } catch (e) {
        if (!mountedRef.current || seq !== detailSeqRef.current || sessionIdRef.current !== sid) {
          return;
        }
        setClassDetail(null);
        setErrorMsg(formatBackendError(e, t));
      }
    },
    [prepareClassTransition, t]
  );

  const handleHistoryStep = useCallback(
    (delta: -1 | 1) => {
      if (!session) return;
      const target = stepHistoryTarget(delta);
      if (!target) return;
      void openClass(session.sessionId, target, undefined, { skipHistory: true });
    },
    [openClass, session, stepHistoryTarget]
  );

  const handleCloseClassTab = useCallback(
    (targetClass: string) => {
      const { removed, fallback } = removeClassTab(targetClass);
      if (!removed) return;
      if (selectedClassRef.current === targetClass) {
        if (fallback && session) {
          void openClass(session.sessionId, fallback, undefined, { skipHistory: true });
        } else {
          decompileSeqRef.current += 1;
          detailSeqRef.current += 1;
          setSelectedClass(null);
          setClassDetail(null);
          setDecompileResult(null);
          setDecompileError(null);
          setIsDecompiling(false);
        }
      }
    },
    [openClass, removeClassTab, session]
  );

  // 处于「代码反编译 → 反编译源码」标签且 jadx 就绪时防抖 200ms 自动触发当前类的单类反编译
  useEffect(() => {
    if (
      mode === "decompile" &&
      codeTab === "decompiled" &&
      jadxStatus?.available &&
      session &&
      classDetail &&
      !decompileResult &&
      !isDecompiling &&
      !decompileError
    ) {
      const timer = window.setTimeout(() => {
        if (!mountedRef.current) return;
        void triggerDecompile(session.sessionId, classDetail.className, useMappingForDecompile);
      }, 200);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [
    classDetail,
    codeTab,
    decompileError,
    decompileResult,
    isDecompiling,
    jadxStatus?.available,
    mode,
    session,
    triggerDecompile,
    useMappingForDecompile,
  ]);

  const runDiagnose = useCallback(
    async (sid: string, rawQuery: string) => {
      const parsed = parseDiagnosticQuery(rawQuery);
      if (!parsed) return;
      const seq = ++diagSeqRef.current;
      setErrorMsg(null);
      try {
        const diag = await apkDiagnoseSymbol({
          sessionId: sid,
          className: parsed.className,
          memberName: parsed.memberName,
        });
        if (!mountedRef.current || seq !== diagSeqRef.current || sessionIdRef.current !== sid) {
          return;
        }
        setDiagResult(diag);
        if (diag.resolvedDexClass) {
          await openClass(sid, diag.resolvedDexClass);
        }
      } catch (e) {
        if (!mountedRef.current || seq !== diagSeqRef.current) return;
        setErrorMsg(formatBackendError(e, t));
      }
    },
    [openClass, t]
  );

  const applyNewSession = useCallback(
    async (next: ApkSessionSummary, pendingDiag?: string | null) => {
      const prevId = sessionIdRef.current;
      if (prevId && prevId !== next.sessionId) {
        void apkCloseSession(prevId).catch(() => {});
      }
      searchSeqRef.current += 1;
      detailSeqRef.current += 1;
      decompileSeqRef.current += 1;
      diagSeqRef.current += 1;
      analysisSeqRef.current += 1;
      compareSeqRef.current += 1;
      sessionIdRef.current = next.sessionId;
      setSearchQuery("");
      setPackagePrefix(null);
      setDexFilter(null);
      setAnalyzerTab("files");
      setAnalysisReport(null);
      setAnalysisError(null);
      setAnalysisLoading(false);
      setCompareReport(null);
      setCompareLoading(false);
      setSession(next);
      setSelectedClass(null);
      setClassDetail(null);
      resetNavigationForSession();
      resetJobsForSession(next.sessionId);
      setIsDecompiling(false);
      setDecompileResult(null);
      setDecompileError(null);
      setDiagResult(null);
      setSavedApkPath(null);
      setErrorMsg(null);
      if (pendingDiag && pendingDiag.trim()) {
        setDiagInput(pendingDiag.trim());
        await runDiagnose(next.sessionId, pendingDiag.trim());
      }
    },
    [resetJobsForSession, resetNavigationForSession, runDiagnose]
  );

  openClassRef.current = openClass;
  runDiagnoseRef.current = runDiagnose;

  const handleOpenLocalFile = useCallback(
    async (filePath: string, pendingDiag?: string | null) => {
      const seq = ++loadSeqRef.current;
      setLoadingKind("index");
      setErrorMsg(null);
      try {
        const next = await apkOpenLocal(filePath);
        if (!mountedRef.current || seq !== loadSeqRef.current) {
          void apkCloseSession(next.sessionId).catch(() => {});
          return;
        }
        pulledSourceRef.current = null;
        await applyNewSession(next, pendingDiag);
      } catch (e) {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setErrorMsg(formatBackendError(e, t));
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current) setLoadingKind(null);
      }
    },
    [applyNewSession, t]
  );

  const handlePullFromDevice = useCallback(
    async (targetSerial: string, pkg: string, pendingDiag?: string | null) => {
      const cleanPkg = pkg.trim();
      if (!targetSerial || !cleanPkg) return;
      const seq = ++loadSeqRef.current;
      setLoadingKind("pull");
      setErrorMsg(null);
      try {
        const next = await apkPullFromDevice(targetSerial, cleanPkg);
        if (!mountedRef.current || seq !== loadSeqRef.current) {
          void apkCloseSession(next.sessionId).catch(() => {});
          return;
        }
        pulledSourceRef.current = { serial: targetSerial, packageName: cleanPkg };
        await applyNewSession(next, pendingDiag);
      } catch (e) {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setErrorMsg(formatBackendError(e, t));
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current) setLoadingKind(null);
      }
    },
    [applyNewSession, t]
  );

  const handleBrowseApk = useCallback(async () => {
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      const picked = await openDialog({
        multiple: false,
        title: t.apkSelectFileDialogTitle,
        filters: [{ name: "Android Package", extensions: ["apk", "aab", "dex"] }],
      });
      if (typeof picked === "string" && picked.trim()) {
        await handleOpenLocalFile(picked);
      }
    } catch {
      // 忽略取消或对话框异常
    } finally {
      pickingDialogRef.current = false;
    }
  }, [handleOpenLocalFile, t.apkSelectFileDialogTitle]);

  const handleLoadMappingFile = useCallback(
    async (filePath: string, skipSessionRefresh = false) => {
      setErrorMsg(null);
      if (skipSessionRefresh) {
        skipNextMappingRefreshRef.current = true;
      }
      try {
        const stats = await loadMappingFile(filePath);
        if (!mountedRef.current) return;
        setMappingStatus({
          loaded: stats.classes > 0,
          path: filePath,
          classes: stats.classes,
          methods: stats.methods,
        });
        showToast(t.apkMappingLoaded(stats.classes));
      } catch (e) {
        skipNextMappingRefreshRef.current = false;
        if (!mountedRef.current) return;
        setErrorMsg(formatBackendError(e, t));
      }
    },
    [showToast, t]
  );

  const handleBrowseMapping = useCallback(async () => {
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      const picked = await openDialog({
        multiple: false,
        title: t.selectMappingDialogTitle,
        filters: [{ name: "ProGuard Mapping", extensions: ["txt", "map"] }],
      });
      if (typeof picked === "string" && picked.trim()) {
        await handleLoadMappingFile(picked);
      }
    } catch {
      // ignore
    } finally {
      pickingDialogRef.current = false;
    }
  }, [handleLoadMappingFile, t.selectMappingDialogTitle]);

  const handleForegroundPackage = useCallback(async () => {
    if (!serial) return;
    const seq = ++fgSeqRef.current;
    const capturedSerial = serial;
    try {
      const pkg = await getForegroundPackage(capturedSerial);
      if (
        mountedRef.current &&
        pkg &&
        fgSeqRef.current === seq &&
        serialRef.current === capturedSerial
      ) {
        setPackageName(pkg);
      }
    } catch (e) {
      if (
        mountedRef.current &&
        fgSeqRef.current === seq &&
        serialRef.current === capturedSerial
      ) {
        showToast(formatBackendError(e, t));
      }
    }
  }, [serial, showToast, t]);

  const handleOpenJadxGui = useCallback(async () => {
    if (!session) return;
    try {
      await apkOpenInJadxGui(session.sessionId);
    } catch (e) {
      if (mountedRef.current) showToast(formatBackendError(e, t));
    }
  }, [session, showToast, t]);

  const handleSaveApk = useCallback(async () => {
    if (!session || savingApk || pickingSaveRef.current) return;
    const sid = session.sessionId;
    const extMatch = /\.(apk|aab|dex)$/i.exec(session.sourceLabel);
    const ext = extMatch ? extMatch[1].toLowerCase() : "apk";
    pickingSaveRef.current = true;
    try {
      const picked = await saveDialog({
        title: t.apkSaveApkDialogTitle,
        defaultPath: session.sourceLabel || `app.${ext}`,
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
      });
      if (!picked || !picked.trim()) return;
      if (!mountedRef.current || sessionIdRef.current !== sid) return;
      setSavingApk(true);
      const saved = await apkSaveApk(sid, picked);
      if (!mountedRef.current || sessionIdRef.current !== sid) return;
      setSavedApkPath(saved);
      showToast(t.apkSavedApkBanner(extractBaseName(saved)));
    } catch (e) {
      if (mountedRef.current && sessionIdRef.current === sid) {
        setErrorMsg(formatBackendError(e, t));
      }
    } finally {
      pickingSaveRef.current = false;
      if (mountedRef.current) setSavingApk(false);
    }
  }, [savingApk, session, showToast, t]);

  const handleRevealPath = useCallback(
    async (targetPath: string) => {
      try {
        await revealInFileManager(targetPath);
      } catch (e) {
        if (mountedRef.current) showToast(formatBackendError(e, t));
      }
    },
    [showToast, t]
  );

  const handleCloseSession = useCallback(async () => {
    if (!session) return;
    const sid = session.sessionId;
    sessionIdRef.current = null;
    loadSeqRef.current += 1;
    searchSeqRef.current += 1;
    detailSeqRef.current += 1;
    decompileSeqRef.current += 1;
    diagSeqRef.current += 1;
    analysisSeqRef.current += 1;
    compareSeqRef.current += 1;
    pulledSourceRef.current = null;
    setLoadingKind(null);
    setSession(null);
    setAnalyzerTab("files");
    setAnalysisReport(null);
    setAnalysisError(null);
    setAnalysisLoading(false);
    setCompareReport(null);
    setCompareLoading(false);
    setDexFilter(null);
    setSelectedClass(null);
    setClassDetail(null);
    setIsDecompiling(false);
    setDecompileResult(null);
    setDecompileError(null);
    setDiagResult(null);
    setSavedApkPath(null);
    resetJobsForSession(null);
    resetNavigationForSession();
    setSearchResult({ totalMatched: 0, items: [] });
    await apkCloseSession(sid).catch(() => {});
  }, [resetJobsForSession, resetNavigationForSession, session]);

  const handleLaunch = useCallback(
    (payload: ApkInspectorWindowLaunch) => {
      void refreshEnvStatus();
      if (payload.exceptionSummary) {
        setExceptionBanner(payload.exceptionSummary);
      }
      const diagQuery = payload.targetClass
        ? payload.targetMember
          ? `${payload.targetClass}#${payload.targetMember}`
          : payload.targetClass
        : null;
      if (diagQuery || payload.exceptionSummary) {
        setMode("decompile");
      }
      if (diagQuery) {
        setDiagInput(diagQuery);
      }
      if (payload.serial) {
        selectLaunchedSerial(payload.serial);
      }
      if (payload.packageName) {
        setPackageName(payload.packageName);
      }
      if (payload.apkPath) {
        void handleOpenLocalFile(payload.apkPath, diagQuery);
      } else if (diagQuery && sessionIdRef.current) {
        void runDiagnose(sessionIdRef.current, diagQuery);
      }
      // 打开窗口时不自动拉取设备 APK，仅预填设备序列号与包名，由用户按需点击「拉取 APK」
    },
    [handleOpenLocalFile, refreshEnvStatus, runDiagnose, selectLaunchedSerial]
  );

  useSingleFlightLaunch<ApkInspectorWindowLaunch>({
    key: "apk-inspector",
    takePending: takePendingApkInspectorLaunch,
    onHotTarget: onApkInspectorOpenTarget,
    onLaunch: handleLaunch,
  });

  const isDragging = useTauriFileDrop(async (paths) => {
    const apk = paths.find((p) => /\.(apk|aab|dex)$/i.test(p));
    const map = paths.find((p) => /(?:mapping|proguard)[^/\\]*\.txt$|\.map$/i.test(p));
    if (map) {
      await handleLoadMappingFile(map, Boolean(apk));
    }
    if (apk) {
      await handleOpenLocalFile(apk, diagInput || null);
    }
  });

  // 窗口内 IDE 快捷键：Cmd/Ctrl+F 搜代码、Cmd/Ctrl+K/P 搜类、Cmd/Ctrl+G 跳行、Cmd/Ctrl+[/] 历史前进后退、Escape 清空
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (exportModalOpen || document.querySelector('[aria-modal="true"]')) return;
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const keyLower = e.key.toLowerCase();
      if (
        mode === "decompile" &&
        matchesFindShortcut(e, prefs.keymap.findInPane) &&
        classDetail
      ) {
        e.preventDefault();
        codeSearchInputRef.current?.focus();
        codeSearchInputRef.current?.select();
      } else if (
        mode === "analyze" &&
        matchesFindShortcut(e, prefs.keymap.findInPane) &&
        session
      ) {
        e.preventDefault();
        analyzeSearchInputRef.current?.focus();
        analyzeSearchInputRef.current?.select();
      } else if (
        mode === "decompile" &&
        mod &&
        !e.altKey &&
        !e.shiftKey &&
        keyLower === "g" &&
        classDetail &&
        activeCodeLines.length > 0
      ) {
        e.preventDefault();
        setShowGoToLine(true);
        window.requestAnimationFrame(() => {
          goToLineInputRef.current?.focus();
          goToLineInputRef.current?.select();
        });
      } else if (
        mode === "decompile" &&
        mod &&
        !e.altKey &&
        !e.shiftKey &&
        e.key === "[" &&
        session
      ) {
        e.preventDefault();
        handleHistoryStep(-1);
      } else if (
        mode === "decompile" &&
        mod &&
        !e.altKey &&
        !e.shiftKey &&
        e.key === "]" &&
        session
      ) {
        e.preventDefault();
        handleHistoryStep(1);
      } else if (
        mode === "decompile" &&
        mod &&
        !e.altKey &&
        !e.shiftKey &&
        (keyLower === "k" || keyLower === "p") &&
        session
      ) {
        e.preventDefault();
        classSearchInputRef.current?.focus();
        classSearchInputRef.current?.select();
      } else if (e.key === "Escape") {
        if (showGoToLine) {
          e.preventDefault();
          setShowGoToLine(false);
          setGoToLineInput("");
        } else if (document.activeElement === codeSearchInputRef.current && codeSearch) {
          e.preventDefault();
          setCodeSearch("");
          setActiveHitIdx(0);
        } else if (document.activeElement === classSearchInputRef.current && searchQuery) {
          e.preventDefault();
          setSearchQuery("");
        }
      }
    };
    const onMouseUp = (e: MouseEvent) => {
      if (mode !== "decompile" || !session) return;
      if (exportModalOpen || document.querySelector('[aria-modal="true"]')) return;
      if (e.button === 3) {
        e.preventDefault();
        handleHistoryStep(-1);
      } else if (e.button === 4) {
        e.preventDefault();
        handleHistoryStep(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [
    activeCodeLines.length,
    classDetail,
    codeSearch,
    codeSearchInputRef,
    exportModalOpen,
    goToLineInputRef,
    handleHistoryStep,
    mode,
    prefs.keymap.findInPane,
    searchQuery,
    session,
    setActiveHitIdx,
    setCodeSearch,
    setGoToLineInput,
    setShowGoToLine,
    showGoToLine,
  ]);

  const handleJumpToType = useCallback(
    async (rawType: string) => {
      if (!session) return;
      const sid = session.sessionId;
      const base = rawType.replace(/\[\]/g, "").trim();
      if (!base || !base.includes(".")) return;
      try {
        const detail = await apkGetClassDetail(sid, base);
        if (!mountedRef.current || sessionIdRef.current !== sid) return;
        await openClass(sid, base, detail);
      } catch {
        if (mountedRef.current && sessionIdRef.current === sid) {
          showToast(t.apkJumpClassNotFound(base));
        }
      }
    },
    [openClass, session, showToast, t]
  );

  const suggestedEntryClasses = useMemo(() => {
    const out: string[] = [];
    const push = (cls: string) => {
      if (!cls || out.includes(cls) || out.length >= 6) return;
      out.push(cls);
    };
    for (let i = classHistory.length - 1; i >= 0; i -= 1) {
      push(classHistory[i]);
    }
    for (const item of searchResult.items) {
      const simple = item.simpleName.toLowerCase();
      if (
        simple.endsWith("application") ||
        simple.includes("mainactivity") ||
        simple.includes("launcher") ||
        simple.includes("splash")
      ) {
        push(item.className);
      }
    }
    if (out.length === 0) {
      for (const item of searchResult.items.slice(0, 6)) {
        push(item.className);
      }
    }
    return out;
  }, [classHistory, searchResult.items]);

  const handleStepClassList = useCallback(
    (delta: number) => {
      if (!session || searchResult.items.length === 0) return;
      const curIdx = selectedClass
        ? searchResult.items.findIndex((c) => c.className === selectedClass)
        : -1;
      const nextIdx =
        curIdx < 0
          ? delta > 0
            ? 0
            : searchResult.items.length - 1
          : Math.max(0, Math.min(searchResult.items.length - 1, curIdx + delta));
      const target = searchResult.items[nextIdx];
      if (!target || target.className === selectedClass) return;
      void openClass(session.sessionId, target.className);
      window.requestAnimationFrame(() => {
        classListRef.current
          ?.querySelectorAll<HTMLElement>('[role="option"]')
          ?.[nextIdx]?.scrollIntoView({ block: "nearest" });
      });
    },
    [openClass, searchResult.items, selectedClass, session]
  );

  const handleRetryDetectJadx = useCallback(async () => {
    try {
      const res = await detectJadx(true);
      if (!mountedRef.current) return;
      setJadxStatus(res);
      if (res.available) {
        showToast(t.apkJadxReady(res.version ?? ""));
      }
    } catch (e) {
      if (mountedRef.current) showToast(formatBackendError(e, t));
    }
  }, [showToast, t]);

  return (
    <ToolWindowShell
      icon={<PackageSearch size={15} strokeWidth={1.7} aria-hidden="true" />}
      title={t.apkInspectorWindowTitle}
      badge={
        jadxStatus ? (
          <span className={`tw-badge ${jadxStatus.available ? "ok" : "muted"}`}>
            {jadxStatus.available
              ? t.apkJadxReady(jadxStatus.version ?? "")
              : t.apkJadxMissing}
          </span>
        ) : undefined
      }
      topbarRight={
        <div className="apk-topbar-actions">
          <div className="apk-mode-switch" role="tablist" aria-label={t.apkInspectorWindowTitle}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "analyze"}
              className={`apk-mode-btn ${mode === "analyze" ? "active" : ""}`}
              onClick={() => setMode("analyze")}
            >
              {t.apkModeAnalyze}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "decompile"}
              className={`apk-mode-btn ${mode === "decompile" ? "active" : ""}`}
              onClick={() => setMode("decompile")}
            >
              {t.apkModeDecompile}
            </button>
          </div>
          <button
            type="button"
            className="ij-btn"
            style={{ height: 24, fontSize: 11.5 }}
            onClick={() => void handleBrowseApk()}
            disabled={loadingKind !== null}
          >
            <FolderOpen size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.apkOpenFileBtn}</span>
          </button>
        </div>
      }
      toolbar={
        <div className="apk-toolbar-row">
          <div className="apk-toolbar-group source">
            <ToolWindowDeviceSelect
              devices={onlineDevices}
              value={serial}
              ariaLabel={t.deviceListLabel}
              emptyLabel={t.noDevices}
              style={{ maxWidth: 165, height: 25 }}
              onChange={setSerial}
            />

            <div className="apk-pkg-box">
              <StoragePackageCombobox
                value={packageName}
                candidates={packageCandidates}
                placeholder={t.apkPkgPlaceholder}
                onChange={(val) => {
                  fgSeqRef.current += 1;
                  setPackageName(val);
                }}
                onSubmit={(pkg) => {
                  if (serial && pkg.trim()) {
                    void handlePullFromDevice(serial, pkg, diagInput || null);
                  }
                }}
              />
              <button
                type="button"
                className="icon-btn"
                style={{ width: 24, height: 24 }}
                title={t.foregroundAppTip}
                aria-label={t.foregroundAppTip}
                disabled={!serial}
                onClick={() => void handleForegroundPackage()}
              >
                <Crosshair size={13} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>

            <button
              type="button"
              className="ij-btn primary"
              style={{ height: 25, fontSize: 11.5 }}
              disabled={!serial || !packageName.trim() || loadingKind !== null}
              onClick={() => void handlePullFromDevice(serial, packageName, diagInput || null)}
            >
              {loadingKind === "pull" ? (
                <Loader2 size={12} className="spin-icon" aria-hidden="true" />
              ) : (
                <Download size={12} strokeWidth={1.5} aria-hidden="true" />
              )}
              <span>{loadingKind === "pull" ? t.apkPulling : t.apkPullBtn}</span>
            </button>
          </div>

          <div className="apk-toolbar-sep" aria-hidden="true" />

          {mode === "analyze" ? (
            <div className="apk-toolbar-group analyze-actions">
              {session && (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 25, fontSize: 11.5 }}
                  onClick={() => void handleSaveApk()}
                  disabled={savingApk}
                >
                  {savingApk ? (
                    <Loader2 size={12} className="spin-icon" aria-hidden="true" />
                  ) : (
                    <Save size={12} strokeWidth={1.5} aria-hidden="true" />
                  )}
                  <span>
                    {savingApk
                      ? t.apkSavingApk
                      : session.isPulledFromDevice
                        ? t.apkSaveApkBtn
                        : t.apkSaveCopyBtn}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="ij-btn"
                style={{ height: 25, fontSize: 11.5 }}
                disabled={!session || compareLoading}
                onClick={() => void handlePickBaselineApk()}
              >
                <GitCompare size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.apkAnalyzeCompareBtn}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                style={{ height: 25, fontSize: 11.5 }}
                disabled={!session || analysisLoading}
                onClick={() => session && void runAnalyze(session.sessionId, true)}
              >
                <RefreshCw
                  size={12}
                  strokeWidth={1.5}
                  className={analysisLoading ? "spin-icon" : ""}
                  aria-hidden="true"
                />
                <span>{t.apkAnalyzeReanalyzeBtn}</span>
              </button>
            </div>
          ) : (
            <>
              <div className="apk-toolbar-group diag">
                <div className="apk-diag-input-wrap">
                  <Search size={12} className="tw-search-icon" aria-hidden="true" />
                  <input
                    type="text"
                    className="ij-input tw-search-input mono"
                    style={{ height: 25, fontSize: 11.5, paddingLeft: 26, paddingRight: 24 }}
                    placeholder={t.apkDiagPlaceholder}
                    aria-label={t.apkDiagPlaceholder}
                    value={diagInput}
                    onChange={(e) => setDiagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter" && session && diagInput.trim()) {
                        void runDiagnose(session.sessionId, diagInput);
                      }
                    }}
                  />
                  {diagInput && (
                    <button
                      type="button"
                      className="tw-search-clear"
                      aria-label={t.close}
                      onClick={() => setDiagInput("")}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 25, fontSize: 11.5 }}
                  disabled={!session || !diagInput.trim()}
                  onClick={() => session && void runDiagnose(session.sessionId, diagInput)}
                >
                  <span>{t.apkDiagBtn}</span>
                </button>
              </div>
              <div className="apk-decompile-actions-bar">
                <label
                  className="apk-checkbox-label apk-auto-decompile-toggle"
                  title={t.apkAutoDecompileTip}
                >
                  <input
                    type="checkbox"
                    checked={autoDecompile}
                    onChange={(e) => handleToggleAutoDecompile(e.target.checked)}
                  />
                  <span>{t.apkAutoDecompileLabel}</span>
                </label>
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 23, fontSize: 11 }}
                  onClick={() => void handleBrowseMapping()}
                  title={mappingStatus.path || t.apkMappingNone}
                >
                  <Sparkles size={12} strokeWidth={1.5} aria-hidden="true" />
                  <span>
                    {mappingStatus.loaded
                      ? t.apkMappingLoaded(mappingStatus.classes)
                      : t.apkLoadMappingBtn}
                  </span>
                </button>
                {session && (
                  <button
                    type="button"
                    className="ij-btn"
                    style={{ height: 23, fontSize: 11 }}
                    onClick={() => void handleSaveApk()}
                    disabled={savingApk}
                  >
                    {savingApk ? (
                      <Loader2 size={12} className="spin-icon" aria-hidden="true" />
                    ) : (
                      <Save size={12} strokeWidth={1.5} aria-hidden="true" />
                    )}
                    <span>
                      {savingApk
                        ? t.apkSavingApk
                        : session.isPulledFromDevice
                          ? t.apkSaveApkBtn
                          : t.apkSaveCopyBtn}
                    </span>
                  </button>
                )}
                {session &&
                  jadxStatus?.available &&
                  (!workspaceStatus || workspaceStatus.sessionId !== session.sessionId) && (
                    <button
                      type="button"
                      className="ij-btn"
                      style={{ height: 23, fontSize: 11 }}
                      onClick={() => void handleStartWorkspaceDecompile(false)}
                    >
                      <Sparkles size={12} strokeWidth={1.5} aria-hidden="true" />
                      <span>{t.apkWorkspaceDecompileBtn}</span>
                    </button>
                  )}
                {session && (
                  <button
                    type="button"
                    className={`ij-btn apk-export-topbar-btn ${exportJob?.status === "running" ? "is-running" : ""}`}
                    style={{ height: 23, fontSize: 11 }}
                    disabled={!jadxStatus?.available || exportJob?.status === "running"}
                    title={jadxStatus?.available ? undefined : t.apkJadxMissing}
                    onClick={() => setExportModalOpen(true)}
                  >
                    {exportJob?.status === "running" ? (
                      <Loader2 size={12} className="spin-icon" aria-hidden="true" />
                    ) : (
                      <FolderOutput size={12} strokeWidth={1.5} aria-hidden="true" />
                    )}
                    <span>
                      {exportJob?.status === "running"
                        ? t.apkExportingBtn(exportJob.percent)
                        : t.apkExportSourceBtn}
                    </span>
                  </button>
                )}
                {session && jadxStatus?.guiPath && (
                  <button
                    type="button"
                    className="ij-btn"
                    style={{ height: 23, fontSize: 11 }}
                    onClick={() => void handleOpenJadxGui()}
                  >
                    <ExternalLink size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.apkOpenJadxGuiBtn}</span>
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      }
      errorMsg={errorMsg}
      onDismissError={() => setErrorMsg(null)}
      onCopyError={copyErrorText}
      closeLabel={t.close}
      copyLabel={t.apkCopyCodeBtn}
      sidebar={
        session && mode === "decompile" ? (
          <ApkClassSidebar
            t={t}
            session={session}
            sidebarWidth={sidebarWidth}
            isResizingSidebar={isResizingSidebar}
            sidebarSearchMode={sidebarSearchMode}
            workspaceReadyForSession={workspaceReadyForSession}
            searchQuery={searchQuery}
            hideFramework={hideFramework}
            hideInner={hideInner}
            dexFilter={dexFilter}
            packagePrefix={packagePrefix}
            searchResult={searchResult}
            searchLimit={searchLimit}
            selectedClass={selectedClass}
            wsQuery={wsQuery}
            wsCaseSensitive={wsCaseSensitive}
            wsSearching={wsSearching}
            wsSearchResult={wsSearchResult}
            wsSearchError={wsSearchError}
            classSearchInputRef={classSearchInputRef}
            classListRef={classListRef}
            onChangeSidebarSearchMode={setSidebarSearchMode}
            onChangeSearchQuery={setSearchQuery}
            onToggleHideFramework={setHideFramework}
            onToggleHideInner={setHideInner}
            onClearDexFilter={() => setDexFilter(null)}
            onChangePackagePrefix={setPackagePrefix}
            onStepClassList={handleStepClassList}
            onOpenClass={(sid, cls) => void openClass(sid, cls)}
            onLoadMoreClasses={() => setSearchLimit((prev) => Math.min(2000, prev + 250))}
            onChangeWsQuery={setWsQuery}
            onClearWsSearch={() => {
              setWsQuery("");
              setWsSearchResult(null);
              setWsSearchError(null);
            }}
            onToggleWsCaseSensitive={setWsCaseSensitive}
            onRunWorkspaceSearch={() => void handleRunWorkspaceSearch()}
            onOpenWorkspaceHit={(sid, cls, lineNo) => {
              setCodeTab("decompiled");
              pendingJumpLineRef.current = {
                className: cls,
                lineNo: Math.max(0, lineNo - 1),
              };
              void openClass(sid, cls);
            }}
            onSidebarResizeDown={handleSidebarResizeDown}
            onSidebarReset={handleSidebarReset}
          />
        ) : undefined
      }
      statusLeft={
        session ? (
          <span className="apk-status-summary">
            <strong>{session.sourceLabel}</strong>
            <span>·</span>
            <span>{t.apkDexSummary(session.dexCount, session.classCount, session.methodCount)}</span>
            {session.splitApkCount > 0 && (
              <span className="tw-badge muted" title={t.apkSplitApkTip(session.splitApkCount)}>
                {t.apkSplitApkBadge(session.splitApkCount)}
              </span>
            )}
            <button
              type="button"
              className="status-action"
              title={t.apkCloseSessionTip}
              onClick={() => void handleCloseSession()}
            >
              <X size={11} aria-hidden="true" />
            </button>
          </span>
        ) : (
          <span>{t.apkNoSessionTitle}</span>
        )
      }
      statusRight={
        <button
          type="button"
          className="apk-status-map-btn mono"
          title={mappingStatus.path || t.apkLoadMappingBtn}
          onClick={() => void handleBrowseMapping()}
        >
          {mappingStatus.path ? extractBaseName(mappingStatus.path) : t.apkMappingNone}
        </button>
      }
      toast={toast}
      dropOverlay={{
        visible: isDragging,
        icon: <PackageSearch size={28} strokeWidth={1.4} aria-hidden="true" />,
        label: t.apkDropOverlay,
      }}
    >
      <main className="tw-main apk-main">
        <ApkStatusBanners
          sessionId={session?.sessionId ?? null}
          jadxAvailable={Boolean(jadxStatus?.available)}
          workspaceStatus={workspaceStatus}
          workspaceMappingStale={workspaceMappingStale}
          workspaceElapsedSec={workspaceElapsedSec}
          workspaceCancelling={workspaceCancelling}
          onCancelWorkspace={() => void handleCancelWorkspaceDecompile()}
          onRebuildWorkspace={() => void handleStartWorkspaceDecompile(true)}
          savedApkPath={savedApkPath}
          onDismissSavedApk={() => setSavedApkPath(null)}
          exportJob={exportJob}
          exportElapsedSec={exportElapsedSec}
          exportCancelling={exportCancelling}
          onCancelExport={() => void handleCancelFullExport()}
          onDismissExport={() => setExportJob(null)}
          exceptionBanner={exceptionBanner}
          onDismissException={() => setExceptionBanner(null)}
          onRevealPath={(p) => void handleRevealPath(p)}
          onCopy={(text) => void handleCopy(text)}
          t={t}
        />

        {mode === "decompile" && diagResult && (
          <ApkDiagCard
            diagResult={diagResult}
            sessionId={session?.sessionId ?? null}
            t={t}
            onInspectClass={(sid, cls) => void openClass(sid, cls)}
            onCopy={(text) => void handleCopy(text)}
            onClose={() => setDiagResult(null)}
          />
        )}

        {!session ? (
          <div className="apk-empty-state">
            {loadingKind ? (
              <>
                <Loader2 size={28} className="spin-icon" aria-hidden="true" />
                <div className="apk-empty-title">
                  {loadingKind === "pull" ? t.apkPulling : t.apkIndexing}
                </div>
              </>
            ) : (
              <>
                <PackageSearch size={32} strokeWidth={1.3} aria-hidden="true" />
                <div className="apk-empty-title">{t.apkNoSessionTitle}</div>
                <p className="apk-empty-hint">{t.apkNoSessionHint}</p>
                <div className="apk-empty-actions">
                  <button
                    type="button"
                    className="ij-btn primary"
                    onClick={() => void handleBrowseApk()}
                  >
                    <FolderOpen size={13} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.apkOpenFileBtn}</span>
                  </button>
                  {mode === "decompile" && (
                    <button
                      type="button"
                      className="ij-btn"
                      onClick={() => void handleBrowseMapping()}
                    >
                      <Sparkles size={13} strokeWidth={1.5} aria-hidden="true" />
                      <span>{t.apkLoadMappingBtn}</span>
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        ) : mode === "analyze" ? (
          <ApkAnalyzerPanel
            activeTab={analyzerTab}
            onChangeTab={setAnalyzerTab}
            searchInputRef={analyzeSearchInputRef}
            report={analysisReport?.sessionId === session.sessionId ? analysisReport : null}
            loading={analysisLoading}
            error={analysisError}
            mappingLoaded={mappingStatus.loaded}
            compareReport={compareReport}
            compareLoading={compareLoading}
            onRetryAnalyze={() => void runAnalyze(session.sessionId, true)}
            onPickBaselineApk={() => void handlePickBaselineApk()}
            onJumpToDex={handleJumpToDex}
            onJumpToPackage={handleJumpToPackage}
            onJumpToClass={handleJumpToClass}
            onCopy={(text) => void handleCopy(text)}
            t={t}
          />
        ) : !classDetail ? (
          <div className="apk-empty-state">
            <div className="apk-empty-hint">{t.apkNoClassSelected}</div>
            {suggestedEntryClasses.length > 0 && (
              <div className="apk-entry-suggestions">
                <div className="apk-entry-suggestions-title">{t.apkSuggestedClassesTitle}</div>
                <div className="apk-entry-suggestions-grid">
                  {suggestedEntryClasses.map((cls) => {
                    const shortName = cls.split(".").pop() || cls;
                    return (
                      <button
                        key={cls}
                        type="button"
                        className="apk-entry-chip mono"
                        title={cls}
                        onClick={() => void openClass(session.sessionId, cls)}
                      >
                        <span className="apk-entry-chip-name">{shortName}</span>
                        <span className="apk-entry-chip-pkg">{cls}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        ) : (
          <ApkCodePanel
            t={t}
            session={session}
            classDetail={classDetail}
            openTabs={openTabs}
            classHistory={classHistory}
            historyIndex={historyIndex}
            codeTab={codeTab}
            mappingStatus={mappingStatus}
            useMappingForDecompile={useMappingForDecompile}
            jadxStatus={jadxStatus}
            isDecompiling={isDecompiling}
            decompileResult={decompileResult}
            decompileError={decompileError}
            workspaceStatus={workspaceStatus}
            activeCode={activeCode}
            activeCodeLines={activeCodeLines}
            codeSearch={codeSearch}
            codeHitLines={codeHitLines}
            activeHitIdx={activeHitIdx}
            highlightLine={highlightLine}
            wordWrap={wordWrap}
            collapseImports={collapseImports}
            showGoToLine={showGoToLine}
            goToLineInput={goToLineInput}
            codeSearchInputRef={codeSearchInputRef}
            goToLineInputRef={goToLineInputRef}
            codePreRef={codePreRef}
            onOpenClass={(sid, cls, opts) => void openClass(sid, cls, undefined, opts)}
            onCloseClassTab={handleCloseClassTab}
            onHistoryStep={handleHistoryStep}
            onChangeCodeTab={setCodeTab}
            onToggleUseMapping={(checked) => {
              setUseMappingForDecompile(checked);
              if (jadxStatus?.available) {
                void triggerDecompile(session.sessionId, classDetail.className, checked);
              }
            }}
            onTriggerDecompile={(sid, cls, useMap, forceSingle) =>
              void triggerDecompile(sid, cls, useMap, forceSingle)
            }
            onRetryDetectJadx={() => void handleRetryDetectJadx()}
            onJumpToType={(ty) => void handleJumpToType(ty)}
            onChangeCodeSearch={(q) => {
              setCodeSearch(q);
              setActiveHitIdx(0);
            }}
            onStepCodeHit={stepCodeHit}
            onToggleWordWrap={() => setWordWrap((v) => !v)}
            onToggleCollapseImports={() => setCollapseImports((v) => !v)}
            onSetShowGoToLine={setShowGoToLine}
            onChangeGoToLineInput={setGoToLineInput}
            onConfirmGoToLine={handleConfirmGoToLine}
            onSaveJavaFile={() => void handleSaveJavaFile()}
            onCopy={(text) => void handleCopy(text)}
            onToggleHighlightLine={(idx) =>
              setHighlightLine((prev) => (prev === idx ? -1 : idx))
            }
          />
        )}
      </main>
      {exportModalOpen && session && (
        <ApkExportModal
          session={session}
          mappingStatus={mappingStatus}
          workspaceStatus={workspaceStatus}
          workspaceMappingStale={workspaceMappingStale}
          t={t}
          onClose={() => setExportModalOpen(false)}
          onConfirm={handleStartFullExport}
        />
      )}
      {confirmCloseOpen && (
        <ConfirmModal
          danger
          title={t.toolWinCloseActiveTitle}
          message={t.toolWinCloseApkMsg}
          confirmLabel={t.toolWinCloseConfirm}
          cancelLabel={t.cancel}
          onConfirm={() => {
            setConfirmCloseOpen(false);
            void closeApkInspectorWindow();
          }}
          onCancel={() => setConfirmCloseOpen(false)}
        />
      )}
    </ToolWindowShell>
  );
};

export default ApkInspectorApp;
