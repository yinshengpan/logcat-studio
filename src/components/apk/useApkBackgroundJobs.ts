/**
 * @file APK 后台任务与工作区全文检索状态 Hook（useApkBackgroundJobs）
 * 统一管理全量导出任务、后台整包 `jadx` 反编译工作区进度与工作区全文检索状态机，
 * 过滤跨会话推送事件并维护稳定的已耗时计时锚点。
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import {
  apkCancelFullExport,
  apkCancelWorkspaceDecompile,
  apkGetFullExportStatus,
  apkGetWorkspaceDecompileStatus,
  apkSearchWorkspace,
  apkStartFullExport,
  apkStartWorkspaceDecompile,
  onApkExportProgress,
  onApkWorkspaceDecompileProgress,
} from "../../api/tauri";
import type { I18nMessages } from "../../i18n";
import type {
  ApkExportProgressEvent,
  ApkFullExportOptions,
  ApkSessionSummary,
  ApkWorkspaceDecompileStatus,
  ApkWorkspaceSearchResult,
} from "../../types";
import { formatBackendError } from "../../utils/errorMessages";
import { STORAGE_KEYS } from "../../utils/storageKeys";

const AUTO_DECOMPILE_KEY = STORAGE_KEYS.APK_AUTO_DECOMPILE;

/** 读取用户持久化的「自动整包反编译」偏好（默认关闭，仅用户显式勾选后才自动启动）。 */
function readInitialAutoDecompile(): boolean {
  try {
    const raw = localStorage.getItem(AUTO_DECOMPILE_KEY);
    return raw === "1" || raw === "true";
  } catch {
    return false;
  }
}

/** useApkBackgroundJobs 输入参数 */
export interface UseApkBackgroundJobsParams {
  session: ApkSessionSummary | null;
  sessionIdRef: MutableRefObject<string | null>;
  mountedRef: MutableRefObject<boolean>;
  mode: "analyze" | "decompile";
  jadxAvailable: boolean;
  mappingLoaded: boolean;
  showToast: (msg: string) => void;
  t: I18nMessages;
}

/** 管理 APK 整包导出、后台反编译工作区缓存与全文检索状态。 */
export function useApkBackgroundJobs({
  session,
  sessionIdRef,
  mountedRef,
  mode,
  jadxAvailable,
  mappingLoaded,
  showToast,
  t,
}: UseApkBackgroundJobsParams) {
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportJob, setExportJob] = useState<ApkExportProgressEvent | null>(null);
  const [exportCancelling, setExportCancelling] = useState(false);
  const [exportElapsedSec, setExportElapsedSec] = useState(0);

  const [autoDecompile, setAutoDecompile] = useState<boolean>(readInitialAutoDecompile);
  const [workspaceStatus, setWorkspaceStatus] = useState<ApkWorkspaceDecompileStatus | null>(null);
  const [workspaceCancelling, setWorkspaceCancelling] = useState(false);
  const [workspaceElapsedSec, setWorkspaceElapsedSec] = useState(0);
  const [workspaceMappingStale, setWorkspaceMappingStale] = useState(false);

  const [sidebarSearchMode, setSidebarSearchMode] = useState<"classes" | "workspace">("classes");
  const [wsQuery, setWsQuery] = useState("");
  const [wsCaseSensitive, setWsCaseSensitive] = useState(false);
  const [wsSearching, setWsSearching] = useState(false);
  const [wsSearchError, setWsSearchError] = useState<string | null>(null);
  const [wsSearchResult, setWsSearchResult] = useState<ApkWorkspaceSearchResult | null>(null);

  const wsAutoStartedForRef = useRef<string | null>(null);
  const exportTimerAnchorRef = useRef<number>(Date.now());
  const wsTimerAnchorRef = useRef<number>(Date.now());
  const exportJobIdRef = useRef<string | null>(null);
  const wsJobIdRef = useRef<string | null>(null);
  const exportLiveReceivedRef = useRef(false);
  const wsLiveReceivedRef = useRef(false);
  const wsSearchSeqRef = useRef(0);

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
  }, [mountedRef, sessionIdRef]);

  // 整包导出运行中按秒刷新已耗时（锚定起始时间戳，避免每次进度事件重置定时器）
  useEffect(() => {
    if (exportJob?.status !== "running") return;
    const timer = window.setInterval(() => {
      setExportElapsedSec(
        Math.max(0, Math.floor((Date.now() - exportTimerAnchorRef.current) / 1000))
      );
    }, 500);
    return () => window.clearInterval(timer);
  }, [exportJob?.jobId, exportJob?.status]);

  // 后台工作区反编译运行中按秒刷新已耗时
  useEffect(() => {
    if (workspaceStatus?.status !== "running") return;
    const timer = window.setInterval(() => {
      setWorkspaceElapsedSec(
        Math.max(0, Math.floor((Date.now() - wsTimerAnchorRef.current) / 1000))
      );
    }, 500);
    return () => window.clearInterval(timer);
  }, [workspaceStatus?.jobId, workspaceStatus?.status]);

  // 默认关闭；仅在「代码反编译」模式下且用户显式勾选「自动整包反编译」后才自动触发后台整包工作区缓存
  useEffect(() => {
    if (mode !== "decompile" || !session || !jadxAvailable || !autoDecompile) return;
    if (wsAutoStartedForRef.current === session.sessionId) return;
    wsAutoStartedForRef.current = session.sessionId;
    setWorkspaceMappingStale(false);
    setWorkspaceCancelling(false);
    apkStartWorkspaceDecompile(session.sessionId, mappingLoaded, false).catch((e) => {
      if (mountedRef.current) showToast(formatBackendError(e, t));
    });
  }, [autoDecompile, jadxAvailable, mappingLoaded, mode, mountedRef, session, showToast, t]);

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
        await apkStartWorkspaceDecompile(session.sessionId, mappingLoaded, forceRebuild);
      } catch (e) {
        if (mountedRef.current) showToast(formatBackendError(e, t));
      }
    },
    [mappingLoaded, mountedRef, session, showToast, t]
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
  }, [mountedRef, showToast, t]);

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
  }, [mountedRef, showToast, t]);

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
  }, [mountedRef, session, t, workspaceReadyForSession, wsCaseSensitive, wsQuery]);

  /** 切换或关闭 APK 会话时原子复位全部后台任务与工作区检索状态。 */
  const resetJobsForSession = useCallback((keepSessionId: string | null) => {
    exportJobIdRef.current = null;
    wsJobIdRef.current = null;
    wsSearchSeqRef.current += 1;
    setExportCancelling(false);
    setWorkspaceCancelling(false);
    setExportModalOpen(false);
    setWorkspaceMappingStale(false);
    setSidebarSearchMode("classes");
    setWsQuery("");
    setWsSearchResult(null);
    setWsSearchError(null);
    setWsSearching(false);
    if (keepSessionId) {
      setWorkspaceStatus((prev) => (prev && prev.sessionId === keepSessionId ? prev : null));
      setExportJob((prev) => (prev && prev.sessionId === keepSessionId ? prev : null));
    } else {
      setWorkspaceStatus(null);
      setExportJob(null);
      wsAutoStartedForRef.current = null;
    }
  }, []);

  return {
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
  };
}
