/**
 * @file 窗格日志流生命周期与单飞合并查询同步 Hook。
 * 管理 `streamKey`、`evalRes`、`evalVersion`、`unreadCount`、`streamStatus`、`restartNonce`、
 * leading+trailing 500ms `evictTick` 节流以及清屏/暂停/重启/回底等核心流控动作。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  clearStreamBuffer,
  getLatestEntryId,
  onStreamStatus,
  onStreamUpdated,
  restartDeviceStream,
  startDeviceStream,
  syncPaneQuery,
} from "../api/tauri";
import type { I18nMessages } from "../i18n";
import { clearPaneRuntimeStats } from "../stores/paneRuntimeStore";
import { emitAppEvent, onAppEvent } from "../utils/appEvents";
import {
  DEVICE_PLATFORM_REGISTRY,
  getDevicePlatformDescriptor,
  isLiveIosSerial,
} from "../utils/devicePlatform";
import { formatBackendError } from "../utils/errorMessages";
import { isEvalResultEquivalent } from "../utils/evalResult";
import type {
  DeviceInfo,
  FoldRule,
  PackageAliases,
  PaneState,
  QueryEvalResult,
} from "../types";

/**
 * 判断当前是否应进入单飞合并排队（已有同步在途或正在清屏时标记脏位并延迟补发）。
 */
export function shouldCoalesceSync(syncInflight: boolean, clearInflight: boolean): boolean {
  return syncInflight || clearInflight;
}

/**
 * 计算同步结束后若存在脏请求时的补发延迟：暂停/恢复紧急请求 0ms 立即补发，常规实时流按 110ms 节流（下限 20ms）。
 */
export function computeFollowupSyncDelayMs(urgent: boolean, elapsedMs: number): number {
  return urgent ? 0 : Math.max(20, 110 - elapsedMs);
}

/**
 * 构造清屏时的乐观展示结果：仅清视图时保留缓冲总量元数据，清空设备缓冲时同步归零缓冲统计。
 */
export function buildOptimisticClearedEval(
  latestEval: QueryEvalResult,
  clearDevice: boolean
): QueryEvalResult {
  return {
    totalBuffered: clearDevice ? 0 : latestEval.totalBuffered,
    filteredCount: 0,
    firstEntryId: 0,
    bufferFirstEntryId: clearDevice ? 0 : latestEval.bufferFirstEntryId,
    frontEvicted: 0,
    tailStartIndex: 0,
    tailEntries: [],
    errorCount: 0,
    warnCount: 0,
    crashCount: 0,
    bufferBytes: clearDevice ? 0 : latestEval.bufferBytes,
    markers: [],
    queryError: latestEval.queryError,
    queryName: latestEval.queryName,
  };
}

/**
 * 计算非贴底、非暂停状态下本次增量同步产生的新增未读匹配条数（遇到筛选重置或全量失效哨兵时返回 0）。
 */
export function computeSyncUnreadDelta(params: {
  prevResetKey: string;
  currentResetKey: string;
  prevCount: number;
  filteredCount: number;
  frontEvicted: number;
  autoScroll: boolean;
  isPaused: boolean;
}): number {
  if (
    params.prevResetKey !== params.currentResetKey ||
    params.frontEvicted > 1_000_000_000 ||
    params.autoScroll ||
    params.isPaused
  ) {
    return 0;
  }
  return Math.max(0, params.filteredCount - params.prevCount + params.frontEvicted);
}

/**
 * 校验异步清屏/重启/暂停响应是否因卸载、设备切换、流代次推进或新请求序号而过期，防乱序覆盖。
 */
export function isStaleStreamOp(params: {
  mounted: boolean;
  currentSerial: string;
  capturedSerial: string;
  currentEpoch: number;
  capturedEpoch: number;
  currentSeq: number;
  capturedSeq: number;
}): boolean {
  return (
    !params.mounted ||
    params.currentSerial !== params.capturedSerial ||
    params.currentEpoch !== params.capturedEpoch ||
    params.currentSeq !== params.capturedSeq
  );
}

const EMPTY_EVAL_RES: QueryEvalResult = {
  totalBuffered: 0,
  filteredCount: 0,
  firstEntryId: 0,
  bufferFirstEntryId: 0,
  frontEvicted: 0,
  tailStartIndex: 0,
  tailEntries: [],
  errorCount: 0,
  warnCount: 0,
  crashCount: 0,
  bufferBytes: 0,
  markers: [],
};

export interface UsePaneStreamSyncParams {
  pane: PaneState;
  devices: DeviceInfo[];
  selectedDevice: DeviceInfo | undefined;
  isLiveDeviceOnline: boolean;
  iosEffectiveEnabled?: boolean;
  settingsBuffers: string[];
  clearDeviceOnClear: boolean;
  aliases: PackageAliases;
  aliasesSyncedTick: number;
  foldRules: FoldRule[];
  expandedFoldIds: number[];
  t: I18nMessages;
  onUpdatePane: (patch: Partial<PaneState>) => void;
  onReportStats: (paneId: string, evalRes: QueryEvalResult, streamKey: string) => void;
  onScrollToIndex: (req: { index: number; nonce: number; alignEnd?: boolean }) => void;
  /** 设备流/缓冲区变化时重置窗格关联状态（expandedFoldIds / bookmarkedIds / selectedEntry / findHits / crashItems / bookmarkIndices） */
  onStreamReset: () => void;
  showPaneToast: (msg: string) => void;
}

export interface StreamStatusState {
  state: string;
  message?: string | null;
  attempt: number;
}

export interface UsePaneStreamSyncResult {
  streamKey: string;
  evalRes: QueryEvalResult;
  evalVersion: number;
  unreadCount: number;
  streamStatus: StreamStatusState | null;
  restartNonce: number;
  evictTick: number;
  cacheResetKey: string;
  handleClear: (clearDeviceOverride?: boolean) => Promise<void>;
  handleRestoreCleared: () => void;
  handleRestart: () => Promise<void>;
  handleTogglePause: () => Promise<void>;
  handleJumpToLatest: () => void;
  /** 当视口切片命中失效槽位时请求一次受控重同步（暂停态忽略） */
  requestResync: () => void;
  /** 日志流重启代次（即使 `streamKey` 字符串未变也会递增，供详情抽屉等子组件可靠清理缓存） */
  streamEpoch: number;
}

export function usePaneStreamSync({
  pane,
  devices,
  selectedDevice,
  isLiveDeviceOnline,
  iosEffectiveEnabled = true,
  settingsBuffers,
  clearDeviceOnClear,
  aliasesSyncedTick,
  foldRules,
  expandedFoldIds,
  t,
  onUpdatePane,
  onReportStats,
  onScrollToIndex,
  onStreamReset,
  showPaneToast,
}: UsePaneStreamSyncParams): UsePaneStreamSyncResult {
  const [streamKey, setStreamKey] = useState("");
  const streamKeyRef = useRef(streamKey);
  streamKeyRef.current = streamKey;
  const activeStreamSpecRef = useRef<{ serial: string; buffersKey: string } | null>(null);
  const [streamEpoch, setStreamEpoch] = useState(0);
  const [evalRes, setEvalRes] = useState<QueryEvalResult>(EMPTY_EVAL_RES);
  const [evalVersion, setEvalVersion] = useState(0);
  const [unreadCount, setUnreadCount] = useState(0);
  const [streamStatus, setStreamStatus] = useState<StreamStatusState | null>(null);
  const [restartNonce, setRestartNonce] = useState(0);
  const syncTimerRef = useRef<number | null>(null);

  const onStreamResetRef = useRef(onStreamReset);
  onStreamResetRef.current = onStreamReset;
  const showPaneToastRef = useRef(showPaneToast);
  showPaneToastRef.current = showPaneToast;
  const tRef = useRef(t);
  tRef.current = t;
  const evalResRef = useRef(evalRes);
  evalResRef.current = evalRes;
  const paneMinEntryIdRef = useRef(pane.minEntryId);
  paneMinEntryIdRef.current = pane.minEntryId;
  const onReportStatsRef = useRef(onReportStats);
  onReportStatsRef.current = onReportStats;

  /** 与 LogViewport 共享的缓存失效键：任一影响行集合或映射关系的条件变化时重置未读计数与前端缓存 */
  const cacheResetKey = useMemo(
    () =>
      `${streamKey}|${restartNonce}|${pane.id}|${pane.query}|${pane.caseSensitive}|${pane.minEntryId}|${aliasesSyncedTick}|${JSON.stringify(foldRules)}|${expandedFoldIds.join(",")}`,
    [
      streamKey,
      restartNonce,
      pane.id,
      pane.query,
      pane.caseSensitive,
      pane.minEntryId,
      aliasesSyncedTick,
      foldRules,
      expandedFoldIds,
    ]
  );
  const cacheResetKeyRef = useRef(cacheResetKey);
  cacheResetKeyRef.current = cacheResetKey;
  const autoScrollRef = useRef(pane.autoScroll);
  autoScrollRef.current = pane.autoScroll;
  const isPausedRef = useRef(pane.isPaused);
  isPausedRef.current = pane.isPaused;
  const pausedMaxIdRef = useRef<number | null>(pane.pausedMaxId ?? null);
  pausedMaxIdRef.current = pane.pausedMaxId ?? null;
  const prevIsPausedRef = useRef(pane.isPaused);
  const evalTotalBufferedRef = useRef(evalRes.totalBuffered);
  evalTotalBufferedRef.current = evalRes.totalBuffered;
  const prevFilteredRef = useRef<{ count: number; resetKey: string }>({
    count: 0,
    resetKey: "",
  });
  const prevPausedTotalRef = useRef<number | null>(null);

  // 恢复自动滚底（且未暂停）或流/查询/清屏/折叠条件变更时清零未读计数
  useEffect(() => {
    if (pane.autoScroll && !pane.isPaused) {
      setUnreadCount(0);
      prevPausedTotalRef.current = null;
    }
  }, [pane.autoScroll, pane.isPaused]);

  useEffect(() => {
    setUnreadCount(0);
    prevPausedTotalRef.current = null;
  }, [cacheResetKey]);

  /** 单飞合并控制标志：避免高吞吐日志下同时并发多个 sync_pane_query 请求 */
  const syncInflightRef = useRef(false);
  const syncDirtyRef = useRef(false);
  const syncUrgentRef = useRef(false);
  const lastSyncAtRef = useRef(0);
  const syncSeqRef = useRef(0);
  const streamEpochRef = useRef(0);
  const clearSeqRef = useRef(0);
  const pauseSeqRef = useRef(0);
  const restartSeqRef = useRef(0);
  const clearInflightRef = useRef(false);
  const buffersKeyRef = useRef("");
  const syncRetryTimerRef = useRef<number | null>(null);
  const restartSyncTimerRef = useRef<number | null>(null);
  const deviceSerialRef = useRef(pane.deviceSerial);
  deviceSerialRef.current = pane.deviceSerial;
  const mountedRef = useRef(true);
  const runSyncRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      streamEpochRef.current += 1;
      clearInflightRef.current = false;
      if (syncRetryTimerRef.current !== null) {
        window.clearTimeout(syncRetryTimerRef.current);
        syncRetryTimerRef.current = null;
      }
      if (restartSyncTimerRef.current !== null) {
        window.clearTimeout(restartSyncTimerRef.current);
        restartSyncTimerRef.current = null;
      }
    };
  }, []);

  // 1) streamKey 变化时递增 streamEpochRef 与 syncSeqRef，丢弃切换前的在途响应并解除清屏锁
  useEffect(() => {
    streamEpochRef.current += 1;
    syncSeqRef.current += 1;
    clearInflightRef.current = false;
    syncDirtyRef.current = false;
    syncUrgentRef.current = false;
    if (syncRetryTimerRef.current !== null) {
      window.clearTimeout(syncRetryTimerRef.current);
      syncRetryTimerRef.current = null;
    }
    if (restartSyncTimerRef.current !== null) {
      window.clearTimeout(restartSyncTimerRef.current);
      restartSyncTimerRef.current = null;
    }
  }, [streamKey]);

  /** 当选中设备或日志缓冲区配置变化时，启动或复用对应设备的后端日志流并重置折叠展开态（按平台描述符计算缓冲区键） */
  const buffersKey = getDevicePlatformDescriptor(selectedDevice, pane.deviceSerial).streamBuffersKey(
    settingsBuffers
  );
  buffersKeyRef.current = buffersKey;
  const prevStreamSerialRef = useRef<string>("");
  useEffect(() => {
    if (!pane.deviceSerial || (!iosEffectiveEnabled && isLiveIosSerial(pane.deviceSerial))) {
      prevStreamSerialRef.current = "";
      activeStreamSpecRef.current = null;
      onStreamResetRef.current();
      setStreamKey("");
      setEvalRes(EMPTY_EVAL_RES);
      setEvalVersion((v) => v + 1);
      clearPaneRuntimeStats([pane.id]);
      return;
    }
    if (pane.deviceSerial.startsWith("offline://")) {
      // 修改 ADB buffers 不影响离线文件，同 serial 跳过重置避免误清空书签/折叠/选中态
      if (prevStreamSerialRef.current === pane.deviceSerial) {
        return;
      }
      prevStreamSerialRef.current = pane.deviceSerial;
      activeStreamSpecRef.current = null;
      onStreamResetRef.current();
      setStreamKey(pane.deviceSerial);
      setEvalRes(EMPTY_EVAL_RES);
      setEvalVersion((v) => v + 1);
      clearPaneRuntimeStats([pane.id]);
      return;
    }
    const dev = devices.find((d) => d.serial === pane.deviceSerial);
    // 设备拔线/短暂掉线/未授权或冷启动设备列表尚未就绪时，保留当前屏幕日志、书签与详情抽屉，跳过重置与重复拉流
    if (!dev || dev.state !== "device") {
      if (prevStreamSerialRef.current !== pane.deviceSerial) {
        prevStreamSerialRef.current = pane.deviceSerial;
        activeStreamSpecRef.current = null;
        onStreamResetRef.current();
        setStreamKey("");
        setEvalRes(EMPTY_EVAL_RES);
        setEvalVersion((v) => v + 1);
        clearPaneRuntimeStats([pane.id]);
      }
      return;
    }
    // 设备状态在 offline -> device 间瞬态抖动但序列号与缓冲区配置未变时，静默保活视图不清空当前日志
    if (
      prevStreamSerialRef.current === pane.deviceSerial &&
      activeStreamSpecRef.current?.serial === pane.deviceSerial &&
      activeStreamSpecRef.current?.buffersKey === buffersKey &&
      streamKeyRef.current
    ) {
      let cancelled = false;
      startDeviceStream(pane.deviceSerial, settingsBuffers)
        .then((key) => {
          if (!cancelled && key !== streamKeyRef.current) {
            setStreamKey(key);
          }
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }
    prevStreamSerialRef.current = pane.deviceSerial;
    activeStreamSpecRef.current = { serial: pane.deviceSerial, buffersKey };
    onStreamResetRef.current();
    // 切换在线设备或缓冲配置时先清空旧 streamKey，避免窗口期内清屏/暂停误操作上一路流
    setStreamKey("");
    setEvalRes(EMPTY_EVAL_RES);
    setEvalVersion((v) => v + 1);
    clearPaneRuntimeStats([pane.id]);
    let cancelled = false;
    startDeviceStream(pane.deviceSerial, settingsBuffers)
      .then((key) => {
        if (!cancelled) setStreamKey(key);
      })
      .catch((e) => {
        if (!cancelled && mountedRef.current) {
          showPaneToastRef.current(formatBackendError(e, tRef.current));
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.deviceSerial, buffersKey, selectedDevice?.state, iosEffectiveEnabled]);

  // 监听兄弟窗格重启同一设备流事件或切换 ADB 路径全局重启事件：
  // 同步重置本窗格 minEntryId/paused 状态与 streamEpoch，避免 ID 归零后过滤掉新日志或串用旧缓存
  useEffect(() => {
    if (!streamKey || streamKey.startsWith("offline://")) return;
    const resetStreamView = () => {
      onStreamResetRef.current();
      streamEpochRef.current += 1;
      setStreamEpoch((e) => e + 1);
      syncSeqRef.current += 1;
      setUnreadCount(0);
      prevPausedTotalRef.current = null;
      setEvalRes(EMPTY_EVAL_RES);
      setEvalVersion((v) => v + 1);
      clearPaneRuntimeStats([pane.id]);
      setRestartNonce((n) => n + 1);
      onUpdatePane({
        minEntryId: 0,
        pausedMaxId: null,
        isPaused: false,
        autoScroll: true,
      });
    };
    const offRestarted = onAppEvent("logcat-stream-restarted", (detail) => {
      if (!detail || detail.streamKey !== streamKey || detail.sourcePaneId === pane.id) return;
      resetStreamView();
    });
    const offAdbRestarted = onAppEvent("logcat-adb-restarted", () => {
      if (!DEVICE_PLATFORM_REGISTRY.android.matchesStreamKey(streamKey)) return;
      resetStreamView();
    });
    const offStreamCleared = onAppEvent("logcat-stream-cleared", (detail) => {
      if (!detail || detail.streamKey !== streamKey || detail.sourcePaneId === pane.id) return;
      onStreamResetRef.current();
      syncSeqRef.current += 1;
      setUnreadCount(0);
      prevPausedTotalRef.current = null;
      setEvalRes(EMPTY_EVAL_RES);
      setEvalVersion((v) => v + 1);
      onReportStatsRef.current(pane.id, EMPTY_EVAL_RES, streamKey);
      onUpdatePane({
        minEntryId: detail.nextId,
        pausedMaxId: null,
        isPaused: false,
        autoScroll: true,
      });
    });
    return () => {
      offRestarted();
      offAdbRestarted();
      offStreamCleared();
    };
  }, [streamKey, pane.id, onUpdatePane]);

  // 监听后端流读取器推送的连接状态（对短暂 reconnecting 增加 400ms 防抖，硬错误立即显示）
  useEffect(() => {
    setStreamStatus(null);
    if (!streamKey || streamKey.startsWith("offline://")) return;
    let disposed = false;
    let reconnectTimer: number | null = null;
    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };
    const unlistenPromise = onStreamStatus((payload) => {
      if (disposed || payload.streamKey !== streamKey) return;
      const { state, message, attempt } = payload;
      if (state === "streaming" || state === "connecting") {
        clearReconnectTimer();
        setStreamStatus(null);
      } else if (state === "reconnecting") {
        clearReconnectTimer();
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          if (!disposed) {
            setStreamStatus({ state, message, attempt });
          }
        }, 400);
      } else {
        clearReconnectTimer();
        setStreamStatus({ state, message, attempt });
      }
    });
    return () => {
      disposed = true;
      clearReconnectTimer();
      unlistenPromise.then((fn) => fn()).catch(() => {});
    };
  }, [streamKey]);

  // 2) runSync 开始时递增 syncSeqRef
  const runSync = useCallback(async () => {
    if (!streamKey) return;
    if (shouldCoalesceSync(syncInflightRef.current, clearInflightRef.current)) {
      syncDirtyRef.current = true;
      return;
    }
    syncInflightRef.current = true;
    syncUrgentRef.current = false;
    lastSyncAtRef.current = Date.now();
    const seq = ++syncSeqRef.current;
    try {
      const res = await syncPaneQuery({
        paneId: pane.id,
        streamKey,
        query: pane.query,
        caseSensitive: pane.caseSensitive,
        minEntryId: pane.minEntryId,
        maxEntryId: pane.isPaused ? pane.pausedMaxId ?? null : null,
        foldRules,
        expandedFoldIds,
      });
      if (!mountedRef.current || seq !== syncSeqRef.current) return;
      const unchanged = isEvalResultEquivalent(evalResRef.current, res);
      // 视口可见内容无变化（仅被过滤掉的日志在增长）时不递增 evalVersion，避免贴底/查找/预取被无意义点火；
      // 缓冲区总量仍同步到 ref 供暂停未读计数使用，状态栏统计经 onReportStats 照常刷新。
      if (unchanged) {
        evalTotalBufferedRef.current = res.totalBuffered;
      } else {
        setEvalRes(res);
        setEvalVersion((v) => v + 1);
      }
      onReportStats(pane.id, res, streamKey);
      const evicted = res.frontEvicted ?? 0;
      const prev = prevFilteredRef.current;
      const currentResetKey = cacheResetKeyRef.current;
      const delta = computeSyncUnreadDelta({
        prevResetKey: prev.resetKey,
        currentResetKey,
        prevCount: prev.count,
        filteredCount: res.filteredCount,
        frontEvicted: evicted,
        autoScroll: autoScrollRef.current,
        isPaused: isPausedRef.current,
      });
      if (delta > 0) {
        setUnreadCount((c) => c + delta);
      }
      prevFilteredRef.current = { count: res.filteredCount, resetKey: currentResetKey };
    } catch (e) {
      if (!mountedRef.current || seq !== syncSeqRef.current) return;
      // 离线文件与暂停态窗格后续不会收到 stream-updated 自动恢复，必须显式提示同步异常避免永久白屏
      if (streamKey.startsWith("offline://") || isPausedRef.current) {
        showPaneToastRef.current(tRef.current.toastActionFailed(String(e)));
      }
    } finally {
      syncInflightRef.current = false;
      if (syncDirtyRef.current && mountedRef.current) {
        syncDirtyRef.current = false;
        const urgent = syncUrgentRef.current;
        syncUrgentRef.current = false;
        const elapsed = Date.now() - lastSyncAtRef.current;
        // 暂停 / 恢复触发的同步在上一轮在途请求结束后立即补发（0ms），尽量减少快照抓取前的淘汰窗口
        const delay = computeFollowupSyncDelayMs(urgent, elapsed);
        if (syncRetryTimerRef.current !== null) {
          window.clearTimeout(syncRetryTimerRef.current);
        }
        syncRetryTimerRef.current = window.setTimeout(() => {
          syncRetryTimerRef.current = null;
          runSyncRef.current();
        }, delay);
      }
    }
  }, [
    streamKey,
    pane.id,
    pane.query,
    pane.caseSensitive,
    pane.minEntryId,
    pane.isPaused,
    pane.pausedMaxId,
    foldRules,
    expandedFoldIds,
    onReportStats,
  ]);
  runSyncRef.current = runSync;

  // 查询语句、过滤选项、折叠规则或别名变更时，进行 50ms 防抖同步；
  // 暂停 / 恢复状态切换时立即执行 0ms 同步，确保冻结快照及时建立或释放。
  useEffect(() => {
    if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    const pauseChanged = prevIsPausedRef.current !== pane.isPaused;
    prevIsPausedRef.current = pane.isPaused;
    if (pauseChanged) {
      void runSyncRef.current();
      return;
    }
    syncTimerRef.current = window.setTimeout(() => {
      runSyncRef.current();
    }, 50);
    return () => {
      if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    };
  }, [runSync, pane.isPaused, aliasesSyncedTick]);

  // 监听后端流增量更新事件（stream-updated）：严格仅依赖 [streamKey]
  useEffect(() => {
    if (!streamKey) return;
    let disposed = false;
    let timer: number | null = null;
    const unlistenPromise = onStreamUpdated((payload) => {
      if (disposed || payload.streamKey !== streamKey) return;
      if (isPausedRef.current) {
        const pausedMax = pausedMaxIdRef.current;
        if (typeof payload.latestEntryId === "number" && typeof pausedMax === "number" && pausedMax >= 0) {
          // 优先使用单调递增的条目 ID 差值，避免环形缓存满载循环淘汰后 totalBuffered 横盘导致未读数停滞
          setUnreadCount(Math.max(0, payload.latestEntryId - pausedMax));
          return;
        }
        const tb = payload.totalBuffered;
        if (typeof tb === "number") {
          const prevTb = prevPausedTotalRef.current ?? evalTotalBufferedRef.current;
          const delta = Math.max(0, tb - prevTb);
          prevPausedTotalRef.current = tb;
          if (delta > 0) {
            setUnreadCount((c) => c + delta);
          }
        }
        return;
      }
      const elapsed = Date.now() - lastSyncAtRef.current;
      if (elapsed >= 110 && !syncInflightRef.current) {
        runSyncRef.current();
      } else if (timer === null) {
        timer = window.setTimeout(() => {
          timer = null;
          runSyncRef.current();
        }, Math.max(20, 110 - elapsed));
      }
    });
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      unlistenPromise.then((fn) => fn()).catch(() => {});
    };
  }, [streamKey]);

  // 当查询包含 age: 时间窗过滤且未暂停时，每秒驱动一次重算
  const hasAgeFilter = useMemo(
    () => /(?:^|[\s(|&-])age:/i.test(pane.query),
    [pane.query]
  );
  useEffect(() => {
    if (!streamKey || !hasAgeFilter || pane.isPaused) return;
    const timer = window.setInterval(() => {
      runSyncRef.current();
    }, 1000);
    return () => window.clearInterval(timer);
  }, [streamKey, hasAgeFilter, pane.isPaused]);

  // 淘汰事件 leading + trailing 500ms 节流（驱动崩溃列表与书签下标重算）
  const [evictTick, setEvictTick] = useState(0);
  const lastEvictBumpRef = useRef(0);
  const evictTrailTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (evictTrailTimerRef.current !== null) {
        window.clearTimeout(evictTrailTimerRef.current);
        evictTrailTimerRef.current = null;
      }
    },
    []
  );
  useEffect(() => {
    if ((evalRes.frontEvicted ?? 0) > 0) {
      const now = Date.now();
      const elapsed = now - lastEvictBumpRef.current;
      if (elapsed >= 500) {
        lastEvictBumpRef.current = now;
        if (evictTrailTimerRef.current !== null) {
          window.clearTimeout(evictTrailTimerRef.current);
          evictTrailTimerRef.current = null;
        }
        setEvictTick((v) => v + 1);
      } else if (evictTrailTimerRef.current === null) {
        evictTrailTimerRef.current = window.setTimeout(() => {
          evictTrailTimerRef.current = null;
          lastEvictBumpRef.current = Date.now();
          setEvictTick((v) => v + 1);
        }, 500 - elapsed);
      }
    }
  }, [evalVersion, evalRes.frontEvicted]);

  const handleJumpToLatest = useCallback(() => {
    setUnreadCount(0);
    prevPausedTotalRef.current = null;
    onUpdatePane({
      autoScroll: true,
      ...(pane.isPaused ? { isPaused: false, pausedMaxId: null } : {}),
    });
    if (evalRes.filteredCount > 0) {
      onScrollToIndex({
        index: evalRes.filteredCount - 1,
        nonce: Date.now(),
        alignEnd: true,
      });
    }
  }, [onUpdatePane, pane.isPaused, evalRes.filteredCount, onScrollToIndex]);

  // 3) handleClear 与高频 runSync 解耦：以 streamEpochRef + clearSeqRef 守卫跨流竞态，清屏期间暂缓后台 sync
  const handleClear = useCallback(async (clearDeviceOverride?: boolean) => {
    const shouldClearDevice = clearDeviceOverride ?? clearDeviceOnClear;
    if (!streamKey) return;
    if (shouldClearDevice && !isLiveDeviceOnline) return;
    const capturedSerial = deviceSerialRef.current;
    const capturedStreamKey = streamKey;
    const capturedEpoch = streamEpochRef.current;
    const capturedClearSeq = ++clearSeqRef.current;
    syncSeqRef.current += 1;
    clearInflightRef.current = true;
    setUnreadCount(0);
    prevPausedTotalRef.current = null;
    const optimisticCleared = buildOptimisticClearedEval(evalResRef.current, shouldClearDevice);
    setEvalRes(optimisticCleared);
    setEvalVersion((v) => v + 1);
    onReportStatsRef.current(pane.id, optimisticCleared, capturedStreamKey);
    let didAdvanceMinId = false;
    try {
      const nextId = await clearStreamBuffer({
        paneId: pane.id,
        streamKey: capturedStreamKey,
        clearDevice: shouldClearDevice,
      });
      if (
        isStaleStreamOp({
          mounted: mountedRef.current,
          currentSerial: deviceSerialRef.current,
          capturedSerial,
          currentEpoch: streamEpochRef.current,
          capturedEpoch,
          currentSeq: clearSeqRef.current,
          capturedSeq: capturedClearSeq,
        })
      ) {
        return;
      }
      didAdvanceMinId = nextId !== paneMinEntryIdRef.current;
      if (shouldClearDevice && !capturedStreamKey.startsWith("offline://")) {
        onStreamResetRef.current();
        emitAppEvent("logcat-stream-cleared", {
          streamKey: capturedStreamKey,
          sourcePaneId: pane.id,
          nextId,
        });
        showPaneToastRef.current(t.toastDeviceBufferCleared);
      }
      onUpdatePane({
        minEntryId: nextId,
        pausedMaxId: null,
        isPaused: false,
        autoScroll: true,
      });
    } catch (e) {
      if (
        isStaleStreamOp({
          mounted: mountedRef.current,
          currentSerial: deviceSerialRef.current,
          capturedSerial,
          currentEpoch: streamEpochRef.current,
          capturedEpoch,
          currentSeq: clearSeqRef.current,
          capturedSeq: capturedClearSeq,
        })
      ) {
        return;
      }
      showPaneToastRef.current(t.toastActionFailed(`${t.errPrefixClear}: ${e}`));
      // 清屏失败时重新同步一次以恢复被乐观清空的视口内容
      syncDirtyRef.current = true;
    } finally {
      if (clearSeqRef.current === capturedClearSeq) {
        clearInflightRef.current = false;
        // 若本次推进了 minEntryId，交由新 props 触发的防抖 effect 同步，防止旧闭包 runSyncRef 将旧日志闪回
        if (
          syncDirtyRef.current &&
          !didAdvanceMinId &&
          mountedRef.current &&
          streamEpochRef.current === capturedEpoch
        ) {
          syncDirtyRef.current = false;
          void runSyncRef.current();
        }
      }
    }
  }, [streamKey, isLiveDeviceOnline, pane.id, clearDeviceOnClear, onUpdatePane, t]);

  const handleRestoreCleared = useCallback(() => {
    onUpdatePane({ minEntryId: 0 });
  }, [onUpdatePane]);

  // 响应应用级全局快捷键派发的清屏事件
  useEffect(() => {
    return onAppEvent("logcat-clear-pane", (targetPaneId) => {
      if (targetPaneId === pane.id) {
        handleClear();
      }
    });
  }, [pane.id, handleClear]);

  const handleTogglePause = async () => {
    if (!pane.isPaused) {
      const capturedSerial = deviceSerialRef.current;
      const capturedEpoch = streamEpochRef.current;
      const capturedPauseSeq = ++pauseSeqRef.current;
      const capturedStreamKey = streamKey;
      try {
        const latest = capturedStreamKey ? await getLatestEntryId(capturedStreamKey) : 0;
        if (
          !mountedRef.current ||
          deviceSerialRef.current !== capturedSerial ||
          streamEpochRef.current !== capturedEpoch ||
          pauseSeqRef.current !== capturedPauseSeq
        ) {
          return;
        }
        // 立即丢弃切换前在途的未暂停 sync_pane_query 响应，避免越界日志闪回并加速冻结快照抓取
        syncSeqRef.current += 1;
        syncUrgentRef.current = true;
        onUpdatePane({ isPaused: true, pausedMaxId: latest, autoScroll: false });
      } catch (e) {
        if (
          !mountedRef.current ||
          deviceSerialRef.current !== capturedSerial ||
          streamEpochRef.current !== capturedEpoch ||
          pauseSeqRef.current !== capturedPauseSeq
        ) {
          return;
        }
        showPaneToastRef.current(t.toastActionFailed(`${t.errPrefixPause}: ${e}`));
      }
    } else {
      pauseSeqRef.current += 1;
      syncSeqRef.current += 1;
      syncUrgentRef.current = true;
      onUpdatePane({ isPaused: false, pausedMaxId: null });
    }
  };

  // 4) handleRestart 前置递增 streamEpochRef + syncSeqRef + restartSeqRef + restartNonce，防止残留旧行与过期响应覆盖
  const handleRestart = async () => {
    if (!isLiveDeviceOnline || !pane.deviceSerial) return;
    const capturedSerial = pane.deviceSerial;
    const capturedBuffersKey = buffersKeyRef.current;
    const capturedEpoch = ++streamEpochRef.current;
    const capturedRestartSeq = ++restartSeqRef.current;
    onStreamResetRef.current();
    setStreamEpoch((e) => e + 1);
    syncSeqRef.current += 1;
    clearInflightRef.current = false;
    setUnreadCount(0);
    prevPausedTotalRef.current = null;
    setEvalRes(EMPTY_EVAL_RES);
    setEvalVersion((v) => v + 1);
    clearPaneRuntimeStats([pane.id]);
    setRestartNonce((n) => n + 1);
    onUpdatePane({
      minEntryId: 0,
      pausedMaxId: null,
      isPaused: false,
      autoScroll: true,
    });
    try {
      const key = await restartDeviceStream(capturedSerial, settingsBuffers);
      if (
        !mountedRef.current ||
        deviceSerialRef.current !== capturedSerial ||
        streamEpochRef.current !== capturedEpoch ||
        restartSeqRef.current !== capturedRestartSeq ||
        buffersKeyRef.current !== capturedBuffersKey
      ) {
        return;
      }
      setStreamKey(key);
      // 通知绑定同一设备流的兄弟窗格同步重置 minEntryId，防止 ID 归零后兄弟窗格永久过滤新日志
      emitAppEvent("logcat-stream-restarted", {
        streamKey: key,
        sourcePaneId: pane.id,
      });
      showPaneToastRef.current(t.toastStreamRestarted);
      if (restartSyncTimerRef.current !== null) {
        window.clearTimeout(restartSyncTimerRef.current);
      }
      restartSyncTimerRef.current = window.setTimeout(() => {
        restartSyncTimerRef.current = null;
        runSyncRef.current();
      }, 60);
    } catch (e) {
      if (
        !mountedRef.current ||
        deviceSerialRef.current !== capturedSerial ||
        streamEpochRef.current !== capturedEpoch ||
        restartSeqRef.current !== capturedRestartSeq
      ) {
        return;
      }
      showPaneToastRef.current(t.toastActionFailed(`${t.errPrefixRestart}: ${formatBackendError(e, t)}`));
    }
  };

  const requestResync = useCallback(() => {
    if (!isPausedRef.current) {
      void runSyncRef.current();
    }
  }, []);

  return {
    streamKey,
    streamEpoch,
    evalRes,
    evalVersion,
    unreadCount,
    streamStatus,
    restartNonce,
    evictTick,
    cacheResetKey,
    handleClear,
    handleRestoreCleared,
    handleRestart,
    handleTogglePause,
    handleJumpToLatest,
    requestResync,
  };
}
