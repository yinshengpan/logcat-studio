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
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Copy,
  Crosshair,
  Download,
  ExternalLink,
  FoldVertical,
  FolderOpen,
  FolderOutput,
  GitCompare,
  Hash,
  Loader2,
  PackageSearch,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  WrapText,
  X,
} from "lucide-react";
import {
  adbListPackages,
  apkAnalyzePackage,
  apkCancelFullExport,
  apkCancelWorkspaceDecompile,
  apkCloseSession,
  apkCompareWithFile,
  apkDecompileClass,
  apkDiagnoseSymbol,
  apkGetClassDetail,
  apkGetFullExportStatus,
  apkGetMappingStatus,
  apkGetWorkspaceDecompileStatus,
  apkOpenInJadxGui,
  apkOpenLocal,
  apkPullFromDevice,
  apkSaveApk,
  apkSearchClasses,
  apkSearchWorkspace,
  apkStartFullExport,
  apkStartWorkspaceDecompile,
  closeApkInspectorWindow,
  detectJadx,
  getForegroundPackage,
  loadMappingFile,
  onApkExportProgress,
  onApkInspectorOpenTarget,
  onApkWorkspaceDecompileProgress,
  onMappingStatusChanged,
  revealInFileManager,
  takePendingApkInspectorLaunch,
  writeExportTextFile,
} from "../../api/tauri";
import { useSingleFlightLaunch } from "../../hooks/useSingleFlightLaunch";
import { useTauriFileDrop } from "../../hooks/useTauriFileDrop";
import { useToolWindowDevices } from "../../hooks/useToolWindowDevices";
import { useToolWindowEnv } from "../../hooks/useToolWindowEnv";
import type {
  ApkAnalysisReport,
  ApkClassDetail,
  ApkClassSummary,
  ApkCompareReport,
  ApkDecompileResult,
  ApkExportProgressEvent,
  ApkFullExportOptions,
  ApkInspectorWindowLaunch,
  ApkMappingStatus,
  ApkSessionSummary,
  ApkWorkspaceDecompileStatus,
  ApkWorkspaceSearchResult,
  JadxStatus,
  SymbolDiagnostic,
} from "../../types";
import { copyText } from "../../utils/clipboard";
import { parseDiagnosticQuery } from "../../utils/crashSymbol";
import { formatBackendError } from "../../utils/errorMessages";
import { extractBaseName } from "../../utils/formatters";
import { IS_MAC } from "../../utils/platform";
import { STORAGE_KEYS } from "../../utils/storageKeys";
import { StoragePackageCombobox } from "../storage/StoragePackageCombobox";
import { ToolWindowShell } from "../window/ToolWindowShell";
import { ApkAnalyzerPanel, type AnalyzerTab } from "./ApkAnalyzerPanel";
import { ApkDiagCard } from "./ApkDiagCard";
import { ApkExportModal } from "./ApkExportModal";
import { ApkStatusBanners } from "./ApkStatusBanners";
import { ApkStructurePanel } from "./ApkStructurePanel";
import {
  CODE_LINE_HEIGHT,
  HighlightedJavaCode,
  shortenJavaType,
  splitCodeLines,
  VIRTUAL_CODE_THRESHOLD,
  type CodeLineEntry,
} from "./HighlightedJavaCode";

type CodeTab = "decompiled" | "structure";
type InspectorMode = "analyze" | "decompile";

const SIDEBAR_WIDTH_KEY = STORAGE_KEYS.APK_SIDEBAR_WIDTH;
const AUTO_DECOMPILE_KEY = STORAGE_KEYS.APK_AUTO_DECOMPILE;
const DEFAULT_SIDEBAR_W = 310;
const MIN_SIDEBAR_W = 220;
const MAX_SIDEBAR_W = 560;

/** 读取用户持久化的「自动整包反编译」偏好（默认关闭，仅用户显式勾选后才自动启动）。 */
function readInitialAutoDecompile(): boolean {
  try {
    const raw = localStorage.getItem(AUTO_DECOMPILE_KEY);
    return raw === "1" || raw === "true";
  } catch {
    return false;
  }
}

/** 根据 DEX 类修饰符字符串映射 IntelliJ 风格的类型角标。 */
function getClassKindBadge(accessFlags: string): { letter: string; cls: string } {
  if (accessFlags.includes("@interface")) return { letter: "@", cls: "kind-ann" };
  if (accessFlags.includes("interface")) return { letter: "I", cls: "kind-iface" };
  if (accessFlags.includes("enum")) return { letter: "E", cls: "kind-enum" };
  return { letter: "C", cls: "kind-class" };
}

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
  const { prefs, t, toast, showToast, copyErrorText } = useToolWindowEnv({
    getWindowTitle: (msg) => msg.apkInspectorWindowTitle,
    onCloseWindow: closeApkInspectorWindow,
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
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportJob, setExportJob] = useState<ApkExportProgressEvent | null>(null);
  const [exportCancelling, setExportCancelling] = useState(false);
  const [exportElapsedSec, setExportElapsedSec] = useState(0);
  const [autoDecompile, setAutoDecompile] = useState<boolean>(readInitialAutoDecompile);
  const [workspaceStatus, setWorkspaceStatus] = useState<ApkWorkspaceDecompileStatus | null>(null);
  const [workspaceCancelling, setWorkspaceCancelling] = useState(false);
  const [workspaceElapsedSec, setWorkspaceElapsedSec] = useState(0);
  const [workspaceMappingStale, setWorkspaceMappingStale] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const pickingSaveRef = useRef(false);
  const pickingDialogRef = useRef(false);
  const wsAutoStartedForRef = useRef<string | null>(null);
  const exportTimerAnchorRef = useRef<number>(Date.now());
  const wsTimerAnchorRef = useRef<number>(Date.now());
  const exportJobIdRef = useRef<string | null>(null);
  const wsJobIdRef = useRef<string | null>(null);
  const exportLiveReceivedRef = useRef(false);
  const wsLiveReceivedRef = useRef(false);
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
  const [codeSearch, setCodeSearch] = useState("");
  const [activeHitIdx, setActiveHitIdx] = useState(0);
  const [wordWrap, setWordWrap] = useState(false);
  const [collapseImports, setCollapseImports] = useState(false);
  const [highlightLine, setHighlightLine] = useState(-1);
  const [showGoToLine, setShowGoToLine] = useState(false);
  const [goToLineInput, setGoToLineInput] = useState("");
  const [openTabs, setOpenTabs] = useState<string[]>([]);
  const [classHistory, setClassHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [sidebarSearchMode, setSidebarSearchMode] = useState<"classes" | "workspace">("classes");
  const [wsQuery, setWsQuery] = useState("");
  const [wsCaseSensitive, setWsCaseSensitive] = useState(false);
  const [wsSearching, setWsSearching] = useState(false);
  const [wsSearchError, setWsSearchError] = useState<string | null>(null);
  const [wsSearchResult, setWsSearchResult] = useState<ApkWorkspaceSearchResult | null>(null);
  const wsSearchSeqRef = useRef(0);
  const pendingJumpLineRef = useRef<{ className: string; lineNo: number } | null>(null);

  const codePreRef = useRef<HTMLPreElement | null>(null);
  const classSearchInputRef = useRef<HTMLInputElement | null>(null);
  const codeSearchInputRef = useRef<HTMLInputElement | null>(null);
  const goToLineInputRef = useRef<HTMLInputElement | null>(null);
  const selectedClassRef = useRef<string | null>(null);
  selectedClassRef.current = selectedClass;
  const codeSearchRef = useRef("");
  codeSearchRef.current = codeSearch;
  const prevCodeSearchRef = useRef("");
  const activeHitIdxRef = useRef(0);
  activeHitIdxRef.current = activeHitIdx;
  const highlightLineRef = useRef(-1);
  highlightLineRef.current = highlightLine;
  const classHistoryRef = useRef<string[]>([]);
  classHistoryRef.current = classHistory;
  const historyIndexRef = useRef(-1);
  historyIndexRef.current = historyIndex;
  const openTabsRef = useRef<string[]>([]);
  openTabsRef.current = openTabs;
  const tabViewStateRef = useRef<
    Map<
      string,
      { scrollTop: number; codeSearch: string; activeHitIdx: number; highlightLine: number }
    >
  >(new Map());
  const pendingScrollRestoreRef = useRef<{ className: string; scrollTop: number } | null>(null);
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
  }, [runAnalyze, runSearch]);

  // 订阅整包反编译导出进度与后台工作区反编译进度，过滤跨会话事件并避免不纯 updater
  useEffect(() => {
    let disposed = false;
    let unlistenExport: (() => void) | undefined;
    let unlistenWs: (() => void) | undefined;
    apkGetFullExportStatus()
      .then((snapshot) => {
        if (disposed || !mountedRef.current || !snapshot || exportLiveReceivedRef.current) return;
        if (sessionIdRef.current && snapshot.sessionId !== sessionIdRef.current) return;
        exportJobIdRef.current = snapshot.jobId;
        exportTimerAnchorRef.current = Date.now() - snapshot.elapsedMs;
        setExportElapsedSec(Math.max(0, Math.floor(snapshot.elapsedMs / 1000)));
        setExportJob(snapshot);
      })
      .catch(() => {});
    onApkExportProgress((ev) => {
      if (disposed || !mountedRef.current) return;
      if (ev.sessionId !== sessionIdRef.current) return;
      exportLiveReceivedRef.current = true;
      const sameRunningJob = ev.status === "running" && exportJobIdRef.current === ev.jobId;
      exportJobIdRef.current = ev.jobId;
      setExportJob(ev);
      const sec = Math.max(0, Math.floor(ev.elapsedMs / 1000));
      if (ev.status === "running") {
        const nextAnchor = Date.now() - ev.elapsedMs;
        exportTimerAnchorRef.current = sameRunningJob
          ? Math.min(exportTimerAnchorRef.current, nextAnchor)
          : nextAnchor;
        setExportElapsedSec((prev) => (sameRunningJob ? Math.max(prev, sec) : sec));
      } else {
        setExportCancelling(false);
        setExportElapsedSec(sec);
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlistenExport = fn;
      })
      .catch(() => {});

    apkGetWorkspaceDecompileStatus()
      .then((snapshot) => {
        if (disposed || !mountedRef.current || !snapshot || wsLiveReceivedRef.current) return;
        if (sessionIdRef.current && snapshot.sessionId !== sessionIdRef.current) return;
        wsJobIdRef.current = snapshot.jobId;
        wsTimerAnchorRef.current = Date.now() - snapshot.elapsedMs;
        setWorkspaceElapsedSec(Math.max(0, Math.floor(snapshot.elapsedMs / 1000)));
        setWorkspaceStatus(snapshot);
      })
      .catch(() => {});
    onApkWorkspaceDecompileProgress((ev) => {
      if (disposed || !mountedRef.current) return;
      if (ev.sessionId !== sessionIdRef.current) return;
      wsLiveReceivedRef.current = true;
      const sameRunningJob = ev.status === "running" && wsJobIdRef.current === ev.jobId;
      wsJobIdRef.current = ev.jobId;
      setWorkspaceStatus(ev);
      const sec = Math.max(0, Math.floor(ev.elapsedMs / 1000));
      if (ev.status === "running") {
        const nextAnchor = Date.now() - ev.elapsedMs;
        wsTimerAnchorRef.current = sameRunningJob
          ? Math.min(wsTimerAnchorRef.current, nextAnchor)
          : nextAnchor;
        setWorkspaceElapsedSec((prev) => (sameRunningJob ? Math.max(prev, sec) : sec));
      } else {
        setWorkspaceCancelling(false);
        setWorkspaceElapsedSec(sec);
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlistenWs = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlistenExport?.();
      unlistenWs?.();
    };
  }, []);

  // 整包导出运行中按秒刷新已耗时（锚定起始时间戳，避免每次进度事件重置定时器）
  useEffect(() => {
    if (exportJob?.status !== "running") return;
    const timer = window.setInterval(() => {
      setExportElapsedSec(Math.max(0, Math.floor((Date.now() - exportTimerAnchorRef.current) / 1000)));
    }, 500);
    return () => window.clearInterval(timer);
  }, [exportJob?.jobId, exportJob?.status]);

  // 后台工作区反编译运行中按秒刷新已耗时
  useEffect(() => {
    if (workspaceStatus?.status !== "running") return;
    const timer = window.setInterval(() => {
      setWorkspaceElapsedSec(Math.max(0, Math.floor((Date.now() - wsTimerAnchorRef.current) / 1000)));
    }, 500);
    return () => window.clearInterval(timer);
  }, [workspaceStatus?.jobId, workspaceStatus?.status]);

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
      // 离开当前类前保存滚动位置与检索状态，切回 Tab 时无损还原
      const prevClass = selectedClassRef.current;
      if (prevClass && prevClass !== className) {
        const host = codePreRef.current?.parentElement;
        tabViewStateRef.current.set(prevClass, {
          scrollTop: host?.scrollTop ?? 0,
          codeSearch: codeSearchRef.current,
          activeHitIdx: activeHitIdxRef.current,
          highlightLine: highlightLineRef.current,
        });
      }

      const seq = ++detailSeqRef.current;
      decompileSeqRef.current += 1;
      const saved = tabViewStateRef.current.get(className);
      const nextCodeSearch = saved?.codeSearch ?? "";
      prevCodeSearchRef.current = nextCodeSearch;
      setSelectedClass(className);
      setCodeSearch(nextCodeSearch);
      setActiveHitIdx(saved?.activeHitIdx ?? 0);
      setHighlightLine(saved?.highlightLine ?? -1);
      setShowGoToLine(false);
      setGoToLineInput("");
      pendingScrollRestoreRef.current =
        saved && saved.scrollTop > 0 ? { className, scrollTop: saved.scrollTop } : null;

      // 更新多类 Tab 栏（最多保留 10 个，超出时淘汰最左侧非当前项）
      const prevTabs = openTabsRef.current;
      let nextTabs = prevTabs.includes(className) ? prevTabs : [...prevTabs, className];
      if (nextTabs.length > 10) {
        const dropIdx = nextTabs.findIndex((t) => t !== className);
        if (dropIdx >= 0) {
          nextTabs = nextTabs.filter((_, i) => i !== dropIdx);
        }
      }
      openTabsRef.current = nextTabs;
      setOpenTabs(nextTabs);

      // 更新前进/后退浏览历史栈（最多保留 50 条）
      if (!opts?.skipHistory) {
        const curHist = classHistoryRef.current;
        const curIdx = historyIndexRef.current;
        if (curHist[curIdx] !== className) {
          let nextHist = [...curHist.slice(0, curIdx + 1), className];
          if (nextHist.length > 50) {
            nextHist = nextHist.slice(nextHist.length - 50);
          }
          const nextIdx = nextHist.length - 1;
          classHistoryRef.current = nextHist;
          historyIndexRef.current = nextIdx;
          setClassHistory(nextHist);
          setHistoryIndex(nextIdx);
        }
      }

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
    [t]
  );

  const handleHistoryStep = useCallback(
    (delta: -1 | 1) => {
      if (!session) return;
      const curHist = classHistoryRef.current;
      const nextIdx = historyIndexRef.current + delta;
      if (nextIdx < 0 || nextIdx >= curHist.length) return;
      const target = curHist[nextIdx];
      historyIndexRef.current = nextIdx;
      setHistoryIndex(nextIdx);
      void openClass(session.sessionId, target, undefined, { skipHistory: true });
    },
    [openClass, session]
  );

  const handleCloseClassTab = useCallback(
    (targetClass: string) => {
      const prevTabs = openTabsRef.current;
      const idx = prevTabs.indexOf(targetClass);
      if (idx < 0) return;
      const nextTabs = prevTabs.filter((item) => item !== targetClass);
      openTabsRef.current = nextTabs;
      setOpenTabs(nextTabs);
      tabViewStateRef.current.delete(targetClass);
      if (selectedClassRef.current === targetClass) {
        const fallback = nextTabs[Math.min(idx, nextTabs.length - 1)] ?? null;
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
    [openClass, session]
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
      exportJobIdRef.current = null;
      wsJobIdRef.current = null;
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
      setExportCancelling(false);
      setWorkspaceCancelling(false);
      setSession(next);
      setSelectedClass(null);
      setClassDetail(null);
      setOpenTabs([]);
      setClassHistory([]);
      setHistoryIndex(-1);
      openTabsRef.current = [];
      classHistoryRef.current = [];
      historyIndexRef.current = -1;
      tabViewStateRef.current.clear();
      pendingScrollRestoreRef.current = null;
      pendingJumpLineRef.current = null;
      prevCodeSearchRef.current = "";
      wsSearchSeqRef.current += 1;
      setSidebarSearchMode("classes");
      setWsQuery("");
      setWsSearchResult(null);
      setWsSearchError(null);
      setWsSearching(false);
      setHighlightLine(-1);
      setShowGoToLine(false);
      setGoToLineInput("");
      setIsDecompiling(false);
      setDecompileResult(null);
      setDecompileError(null);
      setDiagResult(null);
      setSavedApkPath(null);
      setExportModalOpen(false);
      setWorkspaceMappingStale(false);
      setWorkspaceStatus((prev) => (prev && prev.sessionId === next.sessionId ? prev : null));
      setExportJob((prev) => (prev && prev.sessionId === next.sessionId ? prev : null));
      setErrorMsg(null);
      if (pendingDiag && pendingDiag.trim()) {
        setDiagInput(pendingDiag.trim());
        await runDiagnose(next.sessionId, pendingDiag.trim());
      }
    },
    [runDiagnose]
  );

  openClassRef.current = openClass;
  runDiagnoseRef.current = runDiagnose;

  // 默认关闭；仅在「代码反编译」模式下且用户显式勾选「自动整包反编译」后才自动触发后台整包工作区缓存
  useEffect(() => {
    if (mode !== "decompile" || !session || !jadxStatus?.available || !autoDecompile) return;
    if (wsAutoStartedForRef.current === session.sessionId) return;
    wsAutoStartedForRef.current = session.sessionId;
    setWorkspaceMappingStale(false);
    setWorkspaceCancelling(false);
    apkStartWorkspaceDecompile(session.sessionId, mappingStatus.loaded, false).catch((e) => {
      if (mountedRef.current) showToast(formatBackendError(e, t));
    });
  }, [autoDecompile, jadxStatus?.available, mappingStatus.loaded, mode, session, showToast, t]);

  const handleToggleAutoDecompile = useCallback((checked: boolean) => {
    setAutoDecompile(checked);
    try {
      localStorage.setItem(AUTO_DECOMPILE_KEY, checked ? "1" : "0");
    } catch {
      // 忽略受限存储异常
    }
  }, []);

  const handleStartWorkspaceDecompile = useCallback(
    async (forceRebuild = false) => {
      if (!session) return;
      wsAutoStartedForRef.current = session.sessionId;
      setWorkspaceMappingStale(false);
      setWorkspaceCancelling(false);
      try {
        await apkStartWorkspaceDecompile(session.sessionId, mappingStatus.loaded, forceRebuild);
      } catch (e) {
        if (mountedRef.current) showToast(formatBackendError(e, t));
      }
    },
    [mappingStatus.loaded, session, showToast, t]
  );

  const handleCancelWorkspaceDecompile = useCallback(async () => {
    setWorkspaceCancelling(true);
    try {
      await apkCancelWorkspaceDecompile();
    } catch (e) {
      if (mountedRef.current) {
        setWorkspaceCancelling(false);
        showToast(formatBackendError(e, t));
      }
    }
  }, [showToast, t]);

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

  const handleStartFullExport = useCallback(
    async (outputDir: string, options: ApkFullExportOptions) => {
      if (!session) return;
      setExportCancelling(false);
      await apkStartFullExport(session.sessionId, outputDir, options);
    },
    [session]
  );

  const handleCancelFullExport = useCallback(async () => {
    setExportCancelling(true);
    try {
      await apkCancelFullExport();
    } catch (e) {
      if (mountedRef.current) {
        setExportCancelling(false);
        showToast(formatBackendError(e, t));
      }
    }
  }, [showToast, t]);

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
    exportJobIdRef.current = null;
    wsJobIdRef.current = null;
    pulledSourceRef.current = null;
    setLoadingKind(null);
    setSession(null);
    setAnalyzerTab("files");
    setAnalysisReport(null);
    setAnalysisError(null);
    setAnalysisLoading(false);
    setCompareReport(null);
    setCompareLoading(false);
    setExportCancelling(false);
    setWorkspaceCancelling(false);
    setDexFilter(null);
    setSelectedClass(null);
    setClassDetail(null);
    setIsDecompiling(false);
    setDecompileResult(null);
    setDecompileError(null);
    setDiagResult(null);
    setSavedApkPath(null);
    setExportModalOpen(false);
    setWorkspaceStatus(null);
    setWorkspaceMappingStale(false);
    setExportJob(null);
    wsAutoStartedForRef.current = null;
    setSearchResult({ totalMatched: 0, items: [] });
    await apkCloseSession(sid).catch(() => {});
  }, [session]);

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

  const activeCode = useMemo(() => {
    if (codeTab === "decompiled") return decompileResult?.code ?? "";
    return classDetail?.stubCode ?? "";
  }, [classDetail?.stubCode, codeTab, decompileResult]);

  const activeCodeLines = useMemo<CodeLineEntry[]>(
    () =>
      splitCodeLines(activeCode).map((raw) => ({
        raw,
        lower: raw.toLowerCase(),
      })),
    [activeCode]
  );

  const codeHitLines = useMemo(() => {
    const q = codeSearch.trim().toLowerCase();
    if (!q || activeCodeLines.length === 0) return [];
    const hits: number[] = [];
    for (let i = 0; i < activeCodeLines.length; i += 1) {
      if (activeCodeLines[i].lower.includes(q)) hits.push(i);
    }
    return hits;
  }, [activeCodeLines, codeSearch]);

  const scrollToCodeLine = useCallback(
    (lineNo: number) => {
      const preEl = codePreRef.current;
      if (!preEl) return;
      if (!wordWrap && activeCodeLines.length > VIRTUAL_CODE_THRESHOLD) {
        const host = preEl.parentElement;
        if (host) {
          host.scrollTop = Math.max(
            0,
            lineNo * CODE_LINE_HEIGHT - Math.floor(host.clientHeight / 2)
          );
          return;
        }
      }
      const el = preEl.querySelector(`[data-line="${lineNo}"]`);
      el?.scrollIntoView({ block: "center" });
    },
    [activeCodeLines.length, wordWrap]
  );

  // 切回已打开的 Tab 或从全文检索跳转且代码渲染就绪后，定位至目标行或恢复上次滚动位置
  useEffect(() => {
    const jump = pendingJumpLineRef.current;
    if (jump && jump.className === selectedClass && activeCodeLines.length > 0) {
      if (codeTab === "decompiled" && !decompileResult) return;
      pendingJumpLineRef.current = null;
      pendingScrollRestoreRef.current = null;
      const clamped = Math.max(0, Math.min(activeCodeLines.length - 1, jump.lineNo));
      setHighlightLine(clamped);
      window.requestAnimationFrame(() => scrollToCodeLine(clamped));
      return;
    }
    const pending = pendingScrollRestoreRef.current;
    if (!pending || pending.className !== selectedClass || activeCodeLines.length === 0) return;
    if (codeTab === "decompiled" && !decompileResult) return;
    pendingScrollRestoreRef.current = null;
    window.requestAnimationFrame(() => {
      const host = codePreRef.current?.parentElement;
      if (host) host.scrollTop = pending.scrollTop;
    });
  }, [activeCodeLines.length, codeTab, decompileResult, scrollToCodeLine, selectedClass]);

  const workspaceReadyForSession =
    Boolean(session) &&
    workspaceStatus?.sessionId === session?.sessionId &&
    workspaceStatus?.status === "ready";

  const handleRunWorkspaceSearch = useCallback(async () => {
    if (!session || !workspaceReadyForSession) return;
    const q = wsQuery.trim();
    if (!q) {
      setWsSearchResult(null);
      setWsSearchError(null);
      return;
    }
    const seq = ++wsSearchSeqRef.current;
    setWsSearching(true);
    setWsSearchError(null);
    try {
      const res = await apkSearchWorkspace({
        sessionId: session.sessionId,
        query: q,
        caseSensitive: wsCaseSensitive,
        limit: 120,
      });
      if (!mountedRef.current || seq !== wsSearchSeqRef.current) return;
      setWsSearchResult(res);
    } catch (e) {
      if (!mountedRef.current || seq !== wsSearchSeqRef.current) return;
      setWsSearchResult(null);
      setWsSearchError(formatBackendError(e, t));
    } finally {
      if (mountedRef.current && seq === wsSearchSeqRef.current) {
        setWsSearching(false);
      }
    }
  }, [session, t, workspaceReadyForSession, wsCaseSensitive, wsQuery]);

  const handleConfirmGoToLine = useCallback(() => {
    const num = Number.parseInt(goToLineInput.trim(), 10);
    if (!Number.isInteger(num) || activeCodeLines.length === 0) return;
    const clamped = Math.max(0, Math.min(activeCodeLines.length - 1, num - 1));
    setHighlightLine(clamped);
    setShowGoToLine(false);
    setGoToLineInput("");
    window.requestAnimationFrame(() => scrollToCodeLine(clamped));
  }, [activeCodeLines.length, goToLineInput, scrollToCodeLine]);

  // 仅在搜索词本身变化时复位命中序号并滚至首个命中行（避免 stepCodeHit 推进或切回 Tab 恢复状态时跳回第 1 项）
  useEffect(() => {
    if (prevCodeSearchRef.current === codeSearch) return;
    prevCodeSearchRef.current = codeSearch;
    if (!codeSearch.trim() || codeHitLines.length === 0) return;
    setActiveHitIdx(0);
    scrollToCodeLine(codeHitLines[0]);
  }, [codeSearch, codeHitLines, scrollToCodeLine]);

  const stepCodeHit = useCallback(
    (delta: number) => {
      if (codeHitLines.length === 0) return;
      const next = (activeHitIdx + delta + codeHitLines.length) % codeHitLines.length;
      setActiveHitIdx(next);
      scrollToCodeLine(codeHitLines[next]);
    },
    [activeHitIdx, codeHitLines, scrollToCodeLine]
  );

  // 窗口内 IDE 快捷键：Cmd/Ctrl+F 搜代码、Cmd/Ctrl+K/P 搜类、Cmd/Ctrl+G 跳行、Cmd/Ctrl+[/] 历史前进后退、Escape 清空
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (exportModalOpen || document.querySelector('[aria-modal="true"]')) return;
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const keyLower = e.key.toLowerCase();
      if (
        mode === "decompile" &&
        mod &&
        !e.altKey &&
        !e.shiftKey &&
        keyLower === "f" &&
        classDetail
      ) {
        e.preventDefault();
        codeSearchInputRef.current?.focus();
        codeSearchInputRef.current?.select();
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
    exportModalOpen,
    handleHistoryStep,
    mode,
    searchQuery,
    session,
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

  const handleCopy = useCallback(
    async (text: string) => {
      try {
        await copyText(text);
        if (mountedRef.current) showToast(t.toastCopiedMsg);
      } catch (e) {
        if (mountedRef.current) showToast(t.toastActionFailed(String(e)));
      }
    },
    [showToast, t]
  );

  const handleSaveJavaFile = useCallback(async () => {
    if (!classDetail || !activeCode) return;
    const rawSimple = classDetail.className.split(".").pop()?.split("$")[0] || "Class";
    const safeName = rawSimple.replace(/[^a-zA-Z0-9_-]/g, "_") || "Class";
    try {
      const dest = await saveDialog({
        defaultPath: `${safeName}.java`,
        filters: [{ name: "Java Source", extensions: ["java"] }],
      });
      if (!dest) return;
      await writeExportTextFile(dest, activeCode);
      if (mountedRef.current) showToast(t.apkSavedJavaToast(safeName));
    } catch (e) {
      if (mountedRef.current) setErrorMsg(formatBackendError(e, t));
    }
  }, [activeCode, classDetail, showToast, t]);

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
            <select
              className="ij-select"
              style={{ maxWidth: 165, height: 25 }}
              value={serial}
              onChange={(e) => setSerial(e.target.value)}
              aria-label={t.deviceListLabel}
            >
              {onlineDevices.length === 0 ? (
                <option value="">{t.noDevices}</option>
              ) : (
                onlineDevices.map((d) => (
                  <option key={d.serial} value={d.serial}>
                    {d.model || d.serial}
                  </option>
                ))
              )}
            </select>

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
          <>
            <aside className="tw-sidebar apk-sidebar" style={{ width: sidebarWidth }}>
              <div className="apk-sidebar-controls">
                <div className="apk-sidebar-mode-row" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={sidebarSearchMode === "classes"}
                    className={`apk-sidebar-mode-btn ${sidebarSearchMode === "classes" ? "active" : ""}`}
                    onClick={() => setSidebarSearchMode("classes")}
                  >
                    {t.apkSidebarModeClasses}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={sidebarSearchMode === "workspace"}
                    disabled={!workspaceReadyForSession}
                    title={
                      workspaceReadyForSession
                        ? t.apkSidebarModeWorkspace
                        : t.apkWsSearchNeedReadyTip
                    }
                    className={`apk-sidebar-mode-btn ${sidebarSearchMode === "workspace" ? "active" : ""}`}
                    onClick={() => setSidebarSearchMode("workspace")}
                  >
                    {t.apkSidebarModeWorkspace}
                  </button>
                </div>
                {sidebarSearchMode === "classes" ? (
                  <>
                <div className="tw-search-wrap">
                  <Search size={12} strokeWidth={1.5} className="tw-search-icon" aria-hidden="true" />
                  <input
                    ref={classSearchInputRef}
                    type="text"
                    className="ij-input tw-search-input"
                    style={{ height: 25, fontSize: 11.5 }}
                    placeholder={t.apkSearchPlaceholder}
                    aria-label={t.apkSearchPlaceholder}
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        handleStepClassList(1);
                      } else if (e.key === "ArrowUp") {
                        e.preventDefault();
                        handleStepClassList(-1);
                      }
                    }}
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      className="tw-search-clear"
                      aria-label={t.close}
                      onClick={() => setSearchQuery("")}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>
                <div className="apk-filter-row">
                  <div className="apk-filter-toggles">
                    <label className="apk-checkbox-label">
                      <input
                        type="checkbox"
                        checked={hideFramework}
                        onChange={(e) => setHideFramework(e.target.checked)}
                      />
                      <span>{t.apkHideFramework}</span>
                    </label>
                    <label className="apk-checkbox-label">
                      <input
                        type="checkbox"
                        checked={hideInner}
                        onChange={(e) => setHideInner(e.target.checked)}
                      />
                      <span>{t.apkHideInner}</span>
                    </label>
                  </div>
                  <span className="apk-match-count">
                    {t.apkClassesCount(searchResult.totalMatched)}
                  </span>
                </div>
                {dexFilter && (
                  <div className="apk-dex-filter-row">
                    <span className="tw-badge accent mono">
                      {t.apkDexFilterPill(dexFilter)}
                    </span>
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ width: 18, height: 18 }}
                      aria-label={t.close}
                      onClick={() => setDexFilter(null)}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </div>
                )}
                {(session.topPackages.length > 0 || packagePrefix) && (
                  <select
                    className="ij-select mono apk-pkg-select"
                    value={packagePrefix ?? ""}
                    aria-label={t.apkAllPackagesOption}
                    onChange={(e) => setPackagePrefix(e.target.value || null)}
                  >
                    <option value="">{t.apkAllPackagesOption}</option>
                    {packagePrefix &&
                      !session.topPackages.some((pg) => pg.prefix === packagePrefix) && (
                        <option value={packagePrefix}>{packagePrefix}</option>
                      )}
                    {session.topPackages.map((pg) => (
                      <option key={pg.prefix} value={pg.prefix}>
                        {pg.prefix} ({pg.classCount.toLocaleString()})
                      </option>
                    ))}
                  </select>
                )}
                  </>
                ) : (
                  <>
                    <div className="tw-search-wrap">
                      <Search size={12} strokeWidth={1.5} className="tw-search-icon" aria-hidden="true" />
                      <input
                        type="text"
                        className="ij-input tw-search-input mono"
                        style={{ height: 25, fontSize: 11.5 }}
                        placeholder={t.apkWsSearchPlaceholder}
                        aria-label={t.apkWsSearchPlaceholder}
                        value={wsQuery}
                        onChange={(e) => setWsQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleRunWorkspaceSearch();
                          }
                        }}
                      />
                      {wsQuery && (
                        <button
                          type="button"
                          className="tw-search-clear"
                          aria-label={t.close}
                          onClick={() => {
                            setWsQuery("");
                            setWsSearchResult(null);
                            setWsSearchError(null);
                          }}
                        >
                          <X size={11} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    <div className="apk-filter-row">
                      <label className="apk-checkbox-label">
                        <input
                          type="checkbox"
                          checked={wsCaseSensitive}
                          onChange={(e) => setWsCaseSensitive(e.target.checked)}
                        />
                        <span>{t.apkWsSearchCaseLabel}</span>
                      </label>
                      <button
                        type="button"
                        className="ij-btn"
                        style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                        disabled={wsSearching || !wsQuery.trim() || !workspaceReadyForSession}
                        onClick={() => void handleRunWorkspaceSearch()}
                      >
                        {wsSearching ? (
                          <Loader2 size={11} className="spin-icon" aria-hidden="true" />
                        ) : (
                          <span>{t.apkWsSearchBtn}</span>
                        )}
                      </button>
                    </div>
                    {wsSearchResult && (
                      <div className="apk-match-count">
                        {t.apkWsSearchSummary(
                          wsSearchResult.hits.length,
                          wsSearchResult.scannedFiles,
                          wsSearchResult.truncated
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>

              {sidebarSearchMode === "workspace" ? (
                <div className="apk-class-list" role="list">
                  {wsSearchError && (
                    <div className="apk-ws-empty mono">{wsSearchError}</div>
                  )}
                  {!wsSearchError && !wsSearching && wsSearchResult && wsSearchResult.hits.length === 0 && (
                    <div className="apk-ws-empty">{t.apkWsSearchNoHits}</div>
                  )}
                  {!wsSearchError && !wsSearchResult && !wsSearching && (
                    <div className="apk-ws-empty">{t.apkWsSearchIdleHint}</div>
                  )}
                  {wsSearchResult?.hits.map((hit, idx) => (
                    <button
                      key={`${hit.relPath}:${hit.lineNo}:${idx}`}
                      type="button"
                      className="apk-class-item apk-ws-hit-item"
                      title={`${hit.className}:${hit.lineNo}`}
                      onClick={() => {
                        setCodeTab("decompiled");
                        pendingJumpLineRef.current = {
                          className: hit.className,
                          lineNo: Math.max(0, hit.lineNo - 1),
                        };
                        void openClass(session.sessionId, hit.className);
                      }}
                    >
                      <div className="apk-class-item-top">
                        <span className="apk-class-simple mono">
                          {hit.className.split(".").pop() || hit.className}
                        </span>
                        <span className="apk-class-meta mono">:{hit.lineNo}</span>
                      </div>
                      <div className="apk-ws-hit-preview mono">{hit.preview}</div>
                    </button>
                  ))}
                </div>
              ) : (
              <div
                ref={classListRef}
                className="apk-class-list"
                role="listbox"
                tabIndex={0}
                aria-label={t.apkSearchPlaceholder}
                aria-activedescendant={(() => {
                  if (!selectedClass) return undefined;
                  const idx = searchResult.items.findIndex(
                    (c) => c.className === selectedClass
                  );
                  return idx >= 0 ? `apk-class-opt-${idx}` : undefined;
                })()}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    handleStepClassList(1);
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    handleStepClassList(-1);
                  }
                }}
              >
                {searchResult.items.map((cls, idx) => {
                  const active = selectedClass === cls.className;
                  const kind = getClassKindBadge(cls.accessFlags);
                  const displaySimple = cls.mappedOriginal
                    ? cls.mappedOriginal.split(".").pop()
                    : cls.simpleName;
                  return (
                    <button
                      key={cls.className}
                      id={`apk-class-opt-${idx}`}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={active}
                      className={`apk-class-item ${active ? "active" : ""}`}
                      title={cls.className}
                      onClick={() => void openClass(session.sessionId, cls.className)}
                    >
                      <div className="apk-class-item-top">
                        <span className="apk-class-name-wrap">
                          <span className={`apk-kind-badge ${kind.cls}`} aria-hidden="true">
                            {kind.letter}
                          </span>
                          <span className="apk-class-simple mono">{displaySimple}</span>
                        </span>
                        <span className="apk-class-meta">
                          {cls.fieldCount}F/{cls.methodCount}M
                        </span>
                      </div>
                      <div className="apk-class-sub mono">
                        {cls.mappedOriginal && cls.mappedOriginal !== cls.className
                          ? `${cls.className} ← ${cls.mappedOriginal}`
                          : cls.packageName || cls.dexName}
                      </div>
                    </button>
                  );
                })}
                {searchResult.totalMatched > searchResult.items.length && (
                  <div className="apk-list-truncation">
                    <span>
                      {t.apkListTruncatedHint(searchResult.items.length, searchResult.totalMatched)}
                    </span>
                    {searchLimit < 2000 && (
                      <button
                        type="button"
                        className="ij-btn"
                        style={{ height: 22, fontSize: 11, padding: "0 10px" }}
                        onClick={() => setSearchLimit((prev) => Math.min(2000, prev + 250))}
                      >
                        {t.apkLoadMoreBtn(Math.min(2000, searchLimit + 250))}
                      </button>
                    )}
                  </div>
                )}
              </div>
              )}
            </aside>
            <div
              className={`apk-sidebar-resizer ${isResizingSidebar ? "dragging" : ""}`}
              role="separator"
              aria-orientation="vertical"
              title={t.apkResizeSidebarTip}
              onMouseDown={handleSidebarResizeDown}
              onDoubleClick={handleSidebarReset}
            />
          </>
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
          <div className="apk-viewer">
            {openTabs.length > 0 && (
              <div className="apk-class-tabs" role="tablist" aria-label={t.apkModeDecompile}>
                {openTabs.map((tabClass) => {
                  const active = tabClass === classDetail.className;
                  const shortName = tabClass.split(".").pop() || tabClass;
                  return (
                    <div
                      key={tabClass}
                      className={`apk-class-tab ${active ? "active" : ""}`}
                      title={tabClass}
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className="apk-class-tab-btn mono"
                        onClick={() => {
                          if (!active) {
                            void openClass(session.sessionId, tabClass, undefined, {
                              skipHistory: true,
                            });
                          }
                        }}
                      >
                        {shortName}
                      </button>
                      <button
                        type="button"
                        className="apk-class-tab-close"
                        aria-label={t.close}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleCloseClassTab(tabClass);
                        }}
                      >
                        <X size={10} strokeWidth={1.6} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="apk-viewer-header">
              <div className="apk-viewer-title-group">
                <div className="apk-viewer-fqcn-row">
                  <div className="apk-history-nav">
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ width: 20, height: 20 }}
                      disabled={historyIndex <= 0}
                      title={t.apkNavBackTip}
                      aria-label={t.apkNavBackTip}
                      onClick={() => handleHistoryStep(-1)}
                    >
                      <ArrowLeft size={12} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ width: 20, height: 20 }}
                      disabled={historyIndex < 0 || historyIndex >= classHistory.length - 1}
                      title={t.apkNavForwardTip}
                      aria-label={t.apkNavForwardTip}
                      onClick={() => handleHistoryStep(1)}
                    >
                      <ArrowRight size={12} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                  </div>
                  <div className="apk-viewer-fqcn mono" title={classDetail.className}>
                    {classDetail.className}
                  </div>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 20, height: 20, flexShrink: 0 }}
                    title={t.apkCopyClassNameTip}
                    aria-label={t.apkCopyClassNameTip}
                    onClick={() => void handleCopy(classDetail.className)}
                  >
                    <Copy size={11} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                </div>
                <div className="apk-viewer-badges">
                  {classDetail.modifiers && (
                    <span className="tw-badge muted mono">{classDetail.modifiers}</span>
                  )}
                  {classDetail.mappedOriginal &&
                    classDetail.mappedOriginal !== classDetail.className && (
                      <span className="tw-badge accent mono">
                        ← {classDetail.mappedOriginal}
                      </span>
                    )}
                  <span className="tw-badge muted mono">{classDetail.dexName}</span>
                  {classDetail.sourceFile && (
                    <span className="tw-badge muted mono">{classDetail.sourceFile}</span>
                  )}
                </div>
              </div>
              <div
                className="apk-viewer-tabs"
                role="tablist"
                aria-label={t.apkModeDecompile}
                onKeyDown={(e) => {
                  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                    e.preventDefault();
                    const nextIdx = codeTab === "decompiled" ? 1 : 0;
                    setCodeTab(nextIdx === 0 ? "decompiled" : "structure");
                    const tabs = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                    tabs[nextIdx]?.focus();
                  }
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={codeTab === "decompiled"}
                  tabIndex={codeTab === "decompiled" ? 0 : -1}
                  className={`crash-filter-tab ${codeTab === "decompiled" ? "active" : ""}`}
                  onClick={() => setCodeTab("decompiled")}
                >
                  {t.apkTabDecompiled}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={codeTab === "structure"}
                  tabIndex={codeTab === "structure" ? 0 : -1}
                  className={`crash-filter-tab ${codeTab === "structure" ? "active" : ""}`}
                  onClick={() => setCodeTab("structure")}
                >
                  {t.apkTabStructure}
                </button>
              </div>
            </div>

            <div className="apk-viewer-subbar">
              {codeTab === "decompiled" ? (
                <>
                  <label className="apk-checkbox-label">
                    <input
                      type="checkbox"
                      checked={mappingStatus.loaded && useMappingForDecompile}
                      disabled={!mappingStatus.loaded}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setUseMappingForDecompile(checked);
                        if (jadxStatus?.available) {
                          void triggerDecompile(session.sessionId, classDetail.className, checked);
                        }
                      }}
                    />
                    <span>{t.apkApplyMapping}</span>
                  </label>
                  <button
                    type="button"
                    className="ij-btn"
                    style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                    disabled={isDecompiling || !jadxStatus?.available}
                    onClick={() =>
                      void triggerDecompile(
                        session.sessionId,
                        classDetail.className,
                        useMappingForDecompile
                      )
                    }
                  >
                    {t.apkDecompileBtn}
                  </button>
                  {decompileResult?.fromWorkspace ? (
                    <span className="tw-badge ok" title={t.apkWorkspaceReadyTip}>
                      {t.apkWorkspaceBadge}
                    </span>
                  ) : (
                    decompileResult?.cached && (
                      <span className="tw-badge muted">{t.apkCachedBadge}</span>
                    )
                  )}
                  {decompileResult?.usedMapping && (
                    <span className="tw-badge ok">{t.apkMappingAppliedBadge}</span>
                  )}
                  {decompileResult?.fallbackNote && (
                    <span className="apk-fallback-note">{decompileResult.fallbackNote}</span>
                  )}
                </>
              ) : (
                <div className="apk-structure-summary">
                  <span className="tw-badge muted">{t.apkFieldsSection(classDetail.fields.length)}</span>
                  <span className="tw-badge muted">{t.apkMethodsSection(classDetail.methods.length)}</span>
                  {classDetail.superclass && classDetail.superclass !== "java.lang.Object" && (
                    <button
                      type="button"
                      className="apk-extends-btn mono"
                      title={`${classDetail.superclass} — ${t.apkJumpClassTip}`}
                      onClick={() => void handleJumpToType(classDetail.superclass!)}
                    >
                      extends {shortenJavaType(classDetail.superclass)}
                    </button>
                  )}
                </div>
              )}
              <div className="apk-code-tools">
                <div className="tw-search-wrap" style={{ width: 170 }}>
                  <Search size={11} className="tw-search-icon" aria-hidden="true" />
                  <input
                    ref={codeSearchInputRef}
                    type="text"
                    className="ij-input tw-search-input"
                    style={{ height: 22, fontSize: 11 }}
                    placeholder={t.apkCodeSearchPlaceholder}
                    aria-label={t.apkCodeSearchPlaceholder}
                    value={codeSearch}
                    onChange={(e) => {
                      setCodeSearch(e.target.value);
                      setActiveHitIdx(0);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        stepCodeHit(e.shiftKey ? -1 : 1);
                      }
                    }}
                  />
                  {codeSearch && (
                    <button
                      type="button"
                      className="tw-search-clear"
                      aria-label={t.close}
                      onClick={() => {
                        setCodeSearch("");
                        setActiveHitIdx(0);
                      }}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>
                {codeSearch.trim() && (
                  <>
                    <span className="mono apk-hit-count">
                      {codeHitLines.length > 0 ? `${activeHitIdx + 1}/${codeHitLines.length}` : "0"}
                    </span>
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ width: 20, height: 20 }}
                      onClick={() => stepCodeHit(-1)}
                      aria-label={t.prevMatch}
                    >
                      <ChevronUp size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ width: 20, height: 20 }}
                      onClick={() => stepCodeHit(1)}
                      aria-label={t.nextMatch}
                    >
                      <ChevronDown size={12} aria-hidden="true" />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className={`icon-btn apk-tool-toggle ${wordWrap ? "is-active" : ""}`}
                  style={{ width: 22, height: 22 }}
                  title={t.apkWordWrapTip}
                  aria-label={t.apkWordWrapTip}
                  aria-pressed={wordWrap}
                  onClick={() => setWordWrap((v) => !v)}
                >
                  <WrapText size={12} strokeWidth={1.5} aria-hidden="true" />
                </button>
                {codeTab === "decompiled" && (
                  <button
                    type="button"
                    className={`icon-btn apk-tool-toggle ${collapseImports ? "is-active" : ""}`}
                    style={{ width: 22, height: 22 }}
                    title={t.apkCollapseImportsTip}
                    aria-label={t.apkCollapseImportsTip}
                    aria-pressed={collapseImports}
                    onClick={() => setCollapseImports((v) => !v)}
                  >
                    <FoldVertical size={12} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                )}
                {showGoToLine ? (
                  <input
                    ref={goToLineInputRef}
                    type="text"
                    className="ij-input mono apk-goto-input"
                    placeholder={`1-${Math.max(1, activeCodeLines.length)}`}
                    aria-label={t.apkGoToLineTip}
                    value={goToLineInput}
                    onChange={(e) => setGoToLineInput(e.target.value.replace(/[^\d]/g, ""))}
                    onBlur={() => setShowGoToLine(false)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleConfirmGoToLine();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        setShowGoToLine(false);
                        setGoToLineInput("");
                      }
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 22, height: 22 }}
                    disabled={activeCodeLines.length === 0}
                    title={t.apkGoToLineTip}
                    aria-label={t.apkGoToLineTip}
                    onClick={() => {
                      setShowGoToLine(true);
                      window.requestAnimationFrame(() => goToLineInputRef.current?.focus());
                    }}
                  >
                    <Hash size={12} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                  disabled={!activeCode}
                  onClick={() => void handleSaveJavaFile()}
                >
                  <Save size={11} aria-hidden="true" />
                  <span>{t.apkSaveJavaBtn}</span>
                </button>
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                  disabled={!activeCode}
                  onClick={() => void handleCopy(activeCode)}
                >
                  <Copy size={11} aria-hidden="true" />
                  <span>{t.apkCopyCodeBtn}</span>
                </button>
              </div>
            </div>

            <div className={`apk-viewer-body ${codeTab === "structure" ? "is-structure" : ""}`}>
              {codeTab === "decompiled" && !jadxStatus?.available ? (
                <div className="apk-jadx-hint">
                  <div className="apk-jadx-hint-title">
                    {jadxStatus?.path ? t.apkJadxErrorTitle : t.apkJadxMissingTitle}
                  </div>
                  <p>{t.apkJadxMissingDesc}</p>
                  {!jadxStatus?.path && (
                    <pre className="apk-diag-keep-pre mono">
                      {"# macOS (Homebrew)\nbrew install jadx\n\n# Windows (Scoop / Winget)\nscoop install jadx\nwinget install Skylot.jadx"}
                    </pre>
                  )}
                  {jadxStatus?.error && (
                    <pre className="apk-diag-keep-pre apk-fallback-note mono">{jadxStatus.error}</pre>
                  )}
                  <div className="apk-jadx-hint-actions">
                    <button
                      type="button"
                      className="ij-btn primary"
                      onClick={() => void handleRetryDetectJadx()}
                    >
                      <span>{t.apkRetryDetectBtn}</span>
                    </button>
                    <button
                      type="button"
                      className="ij-btn"
                      onClick={() => setCodeTab("structure")}
                    >
                      <span>{t.apkSwitchToStructureBtn}</span>
                    </button>
                  </div>
                </div>
              ) : codeTab === "decompiled" && isDecompiling ? (
                <div className="apk-empty-state">
                  <Loader2 size={22} className="spin-icon" aria-hidden="true" />
                  <div className="apk-empty-hint">{t.apkDecompiling}</div>
                  <button
                    type="button"
                    className="ij-btn"
                    onClick={() => setCodeTab("structure")}
                  >
                    <span>{t.apkSwitchToStructureBtn}</span>
                  </button>
                </div>
              ) : codeTab === "decompiled" && decompileError === "WORKSPACE_DECOMPILING" ? (
                <div className="apk-jadx-hint">
                  <div className="apk-jadx-hint-title">{t.apkWorkspaceWaitingTitle}</div>
                  <p>{t.apkWorkspaceWaitingDesc}</p>
                  {workspaceStatus?.status === "running" && (
                    <div className="apk-export-banner-meta mono">
                      <span className="apk-export-stage" title={workspaceStatus.stage}>
                        {workspaceStatus.percent !== null ? `${workspaceStatus.percent}% · ` : ""}
                        {workspaceStatus.stage}
                      </span>
                    </div>
                  )}
                  <div className="apk-jadx-hint-actions">
                    <button
                      type="button"
                      className="ij-btn"
                      onClick={() => setCodeTab("structure")}
                    >
                      <span>{t.apkSwitchToStructureBtn}</span>
                    </button>
                    <button
                      type="button"
                      className="ij-btn primary"
                      onClick={() =>
                        void triggerDecompile(
                          session.sessionId,
                          classDetail.className,
                          useMappingForDecompile,
                          true
                        )
                      }
                    >
                      <span>{t.apkForceSingleDecompileBtn}</span>
                    </button>
                  </div>
                </div>
              ) : codeTab === "decompiled" && decompileError ? (
                <div className="apk-jadx-hint">
                  <div className="apk-jadx-hint-title">
                    {decompileError === "JADX_NOT_FOUND"
                      ? t.apkJadxMissingTitle
                      : t.apkDecompileFailedTitle}
                  </div>
                  {decompileError !== "JADX_NOT_FOUND" && (
                    <pre className="apk-diag-keep-pre apk-error-pre mono">{decompileError}</pre>
                  )}
                  <div className="apk-jadx-hint-actions">
                    {jadxStatus?.available && (
                      <button
                        type="button"
                        className="ij-btn primary"
                        onClick={() =>
                          void triggerDecompile(
                            session.sessionId,
                            classDetail.className,
                            useMappingForDecompile
                          )
                        }
                      >
                        <span>{t.apkDecompileBtn}</span>
                      </button>
                    )}
                    {decompileError !== "JADX_NOT_FOUND" && (
                      <button
                        type="button"
                        className="ij-btn"
                        onClick={() => void handleCopy(decompileError)}
                      >
                        <Copy size={11} aria-hidden="true" />
                        <span>{t.apkCopyErrorBtn}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="ij-btn"
                      onClick={() => setCodeTab("structure")}
                    >
                      <span>{t.apkSwitchToStructureBtn}</span>
                    </button>
                  </div>
                </div>
              ) : codeTab === "decompiled" ? (
                <HighlightedJavaCode
                  lines={activeCodeLines}
                  findQuery={codeSearch}
                  activeLine={codeHitLines[activeHitIdx] ?? -1}
                  highlightLine={highlightLine}
                  wordWrap={wordWrap}
                  collapseImports={collapseImports}
                  collapsedFoldLabel={t.apkImportsFoldLabel}
                  onToggleImports={() => setCollapseImports((v) => !v)}
                  onLineNumberClick={(idx) =>
                    setHighlightLine((prev) => (prev === idx ? -1 : idx))
                  }
                  onJumpToClass={(fqcn) => void handleJumpToType(fqcn)}
                  containerRef={codePreRef}
                />
              ) : (
                <ApkStructurePanel
                  classDetail={classDetail}
                  lines={activeCodeLines}
                  findQuery={codeSearch}
                  activeLine={codeHitLines[activeHitIdx] ?? -1}
                  containerRef={codePreRef}
                  t={t}
                  onSelectSearch={setCodeSearch}
                  onJumpToType={(ty) => void handleJumpToType(ty)}
                />
              )}
            </div>
          </div>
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
    </ToolWindowShell>
  );
};

export default ApkInspectorApp;
