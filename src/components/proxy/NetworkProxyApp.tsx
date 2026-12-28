/**
 * @file 独立「网络抓包」窗口主组件（NetworkProxyApp）
 * 提供：
 * - 两层清爽工具栏（顶栏核心控制 + 分组连接/主动调试控制条）；
 * - 智能 CA 状态感知胶囊、USB `adb reverse` / Wi-Fi LAN 抓包与上游二级代理配置；
 * - 多维筛选栏（`Cmd/Ctrl+F` 聚焦、内联清除、一键重置、自动滚动开关、左右/上下分栏切换）；
 * - `@tanstack/react-virtual` 虚拟化抓包流表格（耗时瀑布条、右键菜单、方向键导航、可操作空态）；
 * - 实时详情/WebSocket 检查器、HAR 1.2 导出与一键跳转主窗口 Logcat（±2s 时间窗）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  ArrowDownToLine,
  CheckCircle2,
  Columns2,
  Copy,
  Download,
  Filter,
  Loader2,
  OctagonPause,
  Play,
  Radio,
  RotateCcw,
  RotateCw,
  Route,
  Rows2,
  Search,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  closeNetworkProxyWindow,
  getForegroundPackage,
  onProxyBreakpointHit,
  onProxyFlowUpdated,
  onProxyOpenTarget,
  processDebugAction,
  proxyCheckDeviceCa,
  proxyClearFlows,
  proxyExportFlowBody,
  proxyExportHar,
  proxyGetFlowDetail,
  proxyGetStatus,
  proxyJumpToLogcat,
  proxyListBreakpoints,
  proxyListFlows,
  proxyReplayRequest,
  proxyResolveBreakpoint,
  proxyStart,
  proxyStop,
  proxyUpdateDebugConfig,
  proxyUpdatePolicy,
  takePendingProxyLaunch,
} from "../../api/tauri";
import { useSingleFlightLaunch } from "../../hooks/useSingleFlightLaunch";
import { useToolWindowDevices } from "../../hooks/useToolWindowDevices";
import { useToolWindowEnv } from "../../hooks/useToolWindowEnv";
import type {
  ProxyBreakpointHit,
  ProxyBreakpointResolution,
  ProxyBreakpointRule,
  ProxyDebugConfig,
  ProxyDecryptRule,
  ProxyDeviceCaStatus,
  ProxyFlowDetail,
  ProxyFlowFilter,
  ProxyFlowSummary,
  ProxyRewriteRule,
  ProxySslPolicy,
  ProxyStatusSnapshot,
  ProxyThrottleConfig,
  ProxyUpstreamConfig,
  ProxyWindowLaunch,
} from "../../types";
import { copyText } from "../../utils/clipboard";
import { formatBackendError } from "../../utils/errorMessages";
import { formatBytes } from "../../utils/formatters";
import { IS_MAC } from "../../utils/platform";
import { ToolWindowShell } from "../window/ToolWindowShell";
import { ProxyBreakpointModal } from "./ProxyBreakpointModal";
import { ProxyCaModal, type ProxyCaModalTab } from "./ProxyCaModal";
import { ProxyFlowContextMenu } from "./ProxyFlowContextMenu";
import {
  ProxyFlowDetailPane,
  type ProxyDetailSectionPrefs,
} from "./ProxyFlowDetailPane";
import { suggestBodyFileName } from "./proxyBodyParsers";
import type { SaveBodyOptions } from "./ProxyBodyViewer";
import { ProxyReplayModal } from "./ProxyReplayModal";
import { ProxyRulesModal } from "./ProxyRulesModal";
import { filterReplayHeaders, formatAndroidVersion } from "./proxyHelpers";
import {
  clampSplitRatio,
  DEFAULT_PORT,
  DEFAULT_SSL_POLICY,
  DEFAULT_SPLIT_RATIO,
  DEFAULT_VERTICAL_SPLIT_RATIO,
  loadSavedDebugConfig,
  loadSavedProxyPrefs,
  parseHostPatterns,
  saveDebugConfig,
  saveProxyPrefs,
  THROTTLE_PRESETS,
  type SavedProxyPrefs,
  type SplitLayout,
} from "./proxyStorage";

const WATERFALL_MAX_MS = 2000;
const AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 24;

/** 将状态值映射为徽标语义样式类。 */
function statusToneClass(s: ProxyFlowSummary): string {
  if (s.tlsHandshakeFailed || s.state === "error") return "err";
  if (s.scheme === "ws" || s.scheme === "wss") return s.state === "active" ? "info" : "ok";
  if (s.status === null) return "muted";
  if (s.status >= 500) return "err";
  if (s.status >= 400) return "warn";
  if (s.status >= 300) return "muted";
  return "ok";
}

/** 格式化单条流耗时显示。 */
function formatDuration(s: ProxyFlowSummary): string {
  if (s.state === "pending" || s.state === "active") return "…";
  if (s.durationMs >= 1000) return `${(s.durationMs / 1000).toFixed(2)}s`;
  return `${s.durationMs}ms`;
}

/** 判断事件目标是否为可编辑输入控件。 */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

/** 禁止由「重启前台应用」误重启的系统组件或桌面启动器包名集合。 */
const NON_RESTARTABLE_PACKAGES = new Set([
  "android",
  "com.android.systemui",
  "com.android.settings",
  "com.google.android.apps.nexuslauncher",
  "com.android.launcher",
  "com.android.launcher3",
  "com.miui.home",
  "com.sec.android.app.launcher",
  "com.huawei.android.launcher",
  "com.oppo.launcher",
  "com.bbk.launcher2",
]);

/** 独立「网络抓包」窗口主组件。 */
export const NetworkProxyApp: React.FC = () => {
  const { t, toast, showToast, copyErrorText } = useToolWindowEnv({
    getWindowTitle: (msgs) => msgs.proxyWindowTitle,
    onCloseWindow: closeNetworkProxyWindow,
  });
  const tRef = useRef(t);
  tRef.current = t;
  const { onlineDevices, devicesLoaded, selectedSerial, setSelectedSerial, selectLaunchedSerial } =
    useToolWindowDevices({ allowEmptySelection: true });

  const initialPrefs = useMemo(() => loadSavedProxyPrefs(), []);
  const [portInput, setPortInput] = useState(String(initialPrefs.port));
  const [bindMode, setBindMode] = useState<"usb" | "lan">(initialPrefs.bindMode);
  const [upstream, setUpstream] = useState<ProxyUpstreamConfig>(initialPrefs.upstream);
  const [upstreamHostDraft, setUpstreamHostDraft] = useState(initialPrefs.upstream.hostPort);
  const [sslPolicy, setSslPolicy] = useState<ProxySslPolicy>(DEFAULT_SSL_POLICY);

  const [status, setStatus] = useState<ProxyStatusSnapshot | null>(null);
  const [busyToggle, setBusyToggle] = useState(false);
  const [busyRestartApp, setBusyRestartApp] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [deviceCa, setDeviceCa] = useState<ProxyDeviceCaStatus | null>(null);
  const [checkingCa, setCheckingCa] = useState(false);
  const [caModalTab, setCaModalTab] = useState<ProxyCaModalTab | null>(null);
  const [tlsBannerDismissed, setTlsBannerDismissed] = useState(false);
  const [launchedPackage, setLaunchedPackage] = useState<string>("");

  const [debugConfig, setDebugConfig] = useState<ProxyDebugConfig>(() => loadSavedDebugConfig());
  const [showRulesModal, setShowRulesModal] = useState(false);
  const [mockPrefill, setMockPrefill] = useState<Partial<ProxyRewriteRule> | null>(null);
  const [bpPrefill, setBpPrefill] = useState<Partial<ProxyBreakpointRule> | null>(null);
  const [decryptPrefill, setDecryptPrefill] = useState<Partial<ProxyDecryptRule> | null>(null);
  const [replaySource, setReplaySource] = useState<ProxyFlowDetail | null>(null);
  const [pendingBreakpoints, setPendingBreakpoints] = useState<ProxyBreakpointHit[]>([]);
  const [showBpModal, setShowBpModal] = useState(false);

  const [queryText, setQueryText] = useState("");
  const [statusGroup, setStatusGroup] = useState<string>("all");
  const [methodFilter, setMethodFilter] = useState<string>("ALL");
  const [onlyJson, setOnlyJson] = useState(false);
  const [includeHosts, setIncludeHosts] = useState<string[]>(
    () => initialPrefs.includeHosts ?? []
  );
  const [excludeHosts, setExcludeHosts] = useState<string[]>(
    () => initialPrefs.excludeHosts ?? []
  );
  const [showHostFilterPopover, setShowHostFilterPopover] = useState(false);
  const [includeHostsDraft, setIncludeHostsDraft] = useState("");
  const [excludeHostsDraft, setExcludeHostsDraft] = useState("");
  const [hostPopoverPos, setHostPopoverPos] = useState<{ left: number; top: number }>({
    left: 12,
    top: 100,
  });
  const hostFilterBtnRef = useRef<HTMLButtonElement | null>(null);
  const hostFilterPopoverRef = useRef<HTMLDivElement | null>(null);

  const [flows, setFlows] = useState<ProxyFlowSummary[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [selectedFlowId, setSelectedFlowId] = useState<number | null>(null);
  const [detail, setDetail] = useState<ProxyFlowDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [splitLayout, setSplitLayout] = useState<SplitLayout>(initialPrefs.splitLayout);
  const [splitRatio, setSplitRatio] = useState(initialPrefs.splitRatio);
  const [sectionPrefs, setSectionPrefs] = useState<ProxyDetailSectionPrefs>({
    reqHeadersOpen: initialPrefs.reqHeadersOpen ?? true,
    resHeadersOpen: initialPrefs.resHeadersOpen ?? true,
    queryOpen: initialPrefs.queryOpen ?? true,
    bodyLineNumbers: initialPrefs.bodyLineNumbers ?? false,
  });
  const [autoScroll, setAutoScroll] = useState(true);
  const [ctxMenu, setCtxMenu] = useState<{
    row: ProxyFlowSummary;
    x: number;
    y: number;
  } | null>(null);

  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const caCheckSeqRef = useRef(0);
  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const receivedLiveBpRef = useRef(false);
  const listInFlightRef = useRef(false);
  const listDirtyRef = useRef(false);
  const detailInFlightIdRef = useRef<number | null>(null);
  const detailDirtyRef = useRef(false);
  const pendingBpCountRef = useRef(0);
  pendingBpCountRef.current = pendingBreakpoints.length;
  const selectedFlowIdRef = useRef<number | null>(null);
  selectedFlowIdRef.current = selectedFlowId;
  const detailRef = useRef<ProxyFlowDetail | null>(null);
  detailRef.current = detail;
  const flowsRef = useRef<ProxyFlowSummary[]>(flows);
  flowsRef.current = flows;
  const prevFlowCountRef = useRef(0);
  const isProgrammaticScrollRef = useRef(false);
  const scrollTimerRef = useRef<number | null>(null);
  const ctxMenuOpenRef = useRef(false);
  ctxMenuOpenRef.current = ctxMenu !== null;
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const debugConfigSeqRef = useRef(0);
  const committedDebugConfigSeqRef = useRef(0);
  const throttleDebounceRef = useRef<number | null>(null);
  /** 最近一次已被后端确认的调试配置，供 IPC 失败时回滚乐观更新 */
  const committedDebugConfigRef = useRef<ProxyDebugConfig>(debugConfig);
  /** 最新展示的调试配置，供防抖回调读取，避免闭包陈旧值 */
  const debugConfigRef = useRef<ProxyDebugConfig>(debugConfig);
  debugConfigRef.current = debugConfig;
  const splitRatioRef = useRef(splitRatio);
  splitRatioRef.current = splitRatio;
  const bindModeRef = useRef(bindMode);
  bindModeRef.current = bindMode;
  const portInputRef = useRef(portInput);
  portInputRef.current = portInput;
  const upstreamRef = useRef(upstream);
  upstreamRef.current = upstream;
  const splitLayoutRef = useRef(splitLayout);
  splitLayoutRef.current = splitLayout;
  const sectionPrefsRef = useRef(sectionPrefs);
  sectionPrefsRef.current = sectionPrefs;
  const includeHostsRef = useRef(includeHosts);
  includeHostsRef.current = includeHosts;
  const excludeHostsRef = useRef(excludeHosts);
  excludeHostsRef.current = excludeHosts;

  const persistPrefs = useCallback(
    (overrides?: Partial<SavedProxyPrefs>) => {
      const parsedPort = Number.parseInt(portInputRef.current, 10);
      const validPort =
        Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
          ? parsedPort
          : DEFAULT_PORT;
      saveProxyPrefs({
        port: validPort,
        bindMode: bindModeRef.current,
        upstream: upstreamRef.current,
        splitLayout: splitLayoutRef.current,
        splitRatio: splitRatioRef.current,
        includeHosts: includeHostsRef.current,
        excludeHosts: excludeHostsRef.current,
        ...sectionPrefsRef.current,
        ...overrides,
      });
    },
    []
  );

  const handleUpdateSectionPrefs = useCallback(
    (patch: Partial<ProxyDetailSectionPrefs>) => {
      setSectionPrefs((prev) => {
        const next = { ...prev, ...patch };
        sectionPrefsRef.current = next;
        persistPrefs(next);
        return next;
      });
    },
    [persistPrefs]
  );

  const handleSaveBody = useCallback(
    async (opts: SaveBodyOptions) => {
      try {
        const suggested = suggestBodyFileName(
          opts.flowId,
          opts.side,
          opts.mime,
          opts.kind
        );
        const dest = await saveDialog({
          defaultPath: suggested.filename,
          filters: [{ name: suggested.filterName, extensions: [suggested.ext] }],
        });
        if (!dest) return;
        const written = await proxyExportFlowBody({
          flowId: opts.flowId,
          side: opts.side,
          wsFrameId: opts.wsFrameId,
          decoded: true,
          destPath: dest,
        });
        showToast(t.proxyBodySavedToast(formatBytes(written)));
      } catch (e) {
        setErrorMsg(formatBackendError(e, t));
      }
    },
    [showToast, t]
  );

  // 组件卸载时清理拖拽监听与待触发定时器，避免光标卡死或内存泄漏
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      if (scrollTimerRef.current !== null) {
        window.clearTimeout(scrollTimerRef.current);
        scrollTimerRef.current = null;
      }
      if (throttleDebounceRef.current !== null) {
        window.clearTimeout(throttleDebounceRef.current);
        throttleDebounceRef.current = null;
      }
    };
  }, []);

  const filter: ProxyFlowFilter = useMemo(
    () => ({
      query: queryText.trim() || null,
      method: methodFilter === "ALL" ? null : methodFilter,
      statusGroup: statusGroup === "all" ? null : statusGroup,
      onlyJson,
      includeHosts,
      excludeHosts,
    }),
    [excludeHosts, includeHosts, methodFilter, onlyJson, queryText, statusGroup]
  );
  const filterRef = useRef<ProxyFlowFilter>(filter);
  filterRef.current = filter;

  const hostFilterCount = includeHosts.length + excludeHosts.length;

  const hasActiveFilters =
    queryText.trim().length > 0 ||
    statusGroup !== "all" ||
    methodFilter !== "ALL" ||
    onlyJson ||
    hostFilterCount > 0;

  const updateHostFilters = useCallback(
    (nextInclude: string[], nextExclude: string[]) => {
      includeHostsRef.current = nextInclude;
      excludeHostsRef.current = nextExclude;
      setIncludeHosts(nextInclude);
      setExcludeHosts(nextExclude);
      persistPrefs({ includeHosts: nextInclude, excludeHosts: nextExclude });
    },
    [persistPrefs]
  );

  const handleToggleHostFilterPopover = useCallback(() => {
    setShowHostFilterPopover((prev) => {
      if (prev) return false;
      setIncludeHostsDraft(includeHostsRef.current.join("\n"));
      setExcludeHostsDraft(excludeHostsRef.current.join("\n"));
      const rect = hostFilterBtnRef.current?.getBoundingClientRect();
      if (rect) {
        const width = 300;
        const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
        const top = Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 260));
        setHostPopoverPos({ left, top });
      }
      return true;
    });
  }, []);

  const handleApplyHostFilterPopover = useCallback(() => {
    updateHostFilters(
      parseHostPatterns(includeHostsDraft),
      parseHostPatterns(excludeHostsDraft)
    );
    setShowHostFilterPopover(false);
  }, [excludeHostsDraft, includeHostsDraft, updateHostFilters]);

  const handleClearHostFilterPopover = useCallback(() => {
    setIncludeHostsDraft("");
    setExcludeHostsDraft("");
    updateHostFilters([], []);
    setShowHostFilterPopover(false);
  }, [updateHostFilters]);

  const handleIncludeHost = useCallback(
    (host: string) => {
      const clean = host.trim().toLowerCase();
      if (!clean) return;
      const nextInc = includeHostsRef.current.includes(clean)
        ? includeHostsRef.current
        : [...includeHostsRef.current, clean];
      const nextExc = excludeHostsRef.current.filter((p) => p !== clean);
      updateHostFilters(nextInc, nextExc);
      showToast(tRef.current.proxyHostIncludedToast(clean));
    },
    [showToast, updateHostFilters]
  );

  const handleExcludeHost = useCallback(
    (host: string) => {
      const clean = host.trim().toLowerCase();
      if (!clean) return;
      const nextExc = excludeHostsRef.current.includes(clean)
        ? excludeHostsRef.current
        : [...excludeHostsRef.current, clean];
      const nextInc = includeHostsRef.current.filter((p) => p !== clean);
      updateHostFilters(nextInc, nextExc);
      showToast(tRef.current.proxyHostExcludedToast(clean));
    },
    [showToast, updateHostFilters]
  );

  useEffect(() => {
    if (!showHostFilterPopover) return;
    const onMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (
        hostFilterPopoverRef.current?.contains(target) ||
        hostFilterBtnRef.current?.contains(target)
      ) {
        return;
      }
      setShowHostFilterPopover(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        setShowHostFilterPopover(false);
        hostFilterBtnRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [showHostFilterPopover]);

  const handleResetFilters = useCallback(() => {
    setQueryText("");
    setStatusGroup("all");
    setMethodFilter("ALL");
    setOnlyJson(false);
    updateHostFilters([], []);
  }, [updateHostFilters]);

  // 持久化端口、监听模式、上游代理与分栏方向偏好（分栏比例在松手/重置时单独写入）
  useEffect(() => {
    persistPrefs();
  }, [bindMode, persistPrefs, portInput, splitLayout, upstream]);

  // 消费冷启动与热投递目标载荷（仅自动选定设备与包名提示，不擅自启动抓包）
  const handleLaunch = useCallback(
    (payload: ProxyWindowLaunch) => {
      if (payload.serial) {
        selectLaunchedSerial(payload.serial);
      }
      if (payload.packageName) {
        setLaunchedPackage(payload.packageName);
      }
    },
    [selectLaunchedSerial]
  );

  useSingleFlightLaunch<ProxyWindowLaunch>({
    key: "network-proxy",
    takePending: takePendingProxyLaunch,
    onHotTarget: onProxyOpenTarget,
    onLaunch: handleLaunch,
  });

  // 初始化拉取抓包引擎状态与挂起断点（不依赖 t，避免语言切换重载覆盖未保存状态）
  useEffect(() => {
    let cancelled = false;
    proxyGetStatus()
      .then((snap) => {
        if (cancelled) return;
        setStatus(snap);
        setSslPolicy(snap.sslPolicy);
        if (snap.running) {
          setPortInput(String(snap.port));
          setBindMode(snap.bindMode);
          setUpstream(snap.upstream);
          setUpstreamHostDraft(snap.upstream.hostPort);
          setDebugConfig(snap.debugConfig);
          committedDebugConfigRef.current = snap.debugConfig;
          if (snap.attachedSerial) {
            selectLaunchedSerial(snap.attachedSerial);
          }
        }
        if (!snap.running || (snap.pendingBreakpoints === 0 && !receivedLiveBpRef.current)) {
          setPendingBreakpoints([]);
          setShowBpModal(false);
        }
      })
      .catch((e) => {
        if (!cancelled) setErrorMsg(formatBackendError(e, tRef.current));
      });
    proxyListBreakpoints()
      .then((hits) => {
        if (!cancelled && hits.length > 0) {
          setPendingBreakpoints((prev) => {
            const seen = new Set(prev.map((x) => x.id));
            const merged = [...prev];
            for (const h of hits) {
              if (!seen.has(h.id)) merged.push(h);
            }
            return merged;
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectLaunchedSerial]);

  // 订阅实时断点命中推送并自动弹出检查器
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onProxyBreakpointHit((hit) => {
      if (disposed) return;
      receivedLiveBpRef.current = true;
      setPendingBreakpoints((prev) =>
        prev.some((x) => x.id === hit.id) ? prev : [...prev, hit]
      );
      setShowBpModal(true);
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

  // 持久化主动调试规则
  useEffect(() => {
    saveDebugConfig(debugConfig);
  }, [debugConfig]);

  // 设备切换时自动探测 CA 安装状态（使用序列号防竞态覆盖）
  useEffect(() => {
    const seq = caCheckSeqRef.current + 1;
    caCheckSeqRef.current = seq;
    if (!selectedSerial) {
      setDeviceCa(null);
      setCheckingCa(false);
      return;
    }
    setCheckingCa(true);
    proxyCheckDeviceCa(selectedSerial)
      .then((res) => {
        if (caCheckSeqRef.current === seq) {
          setDeviceCa(res);
        }
      })
      .catch(() => {
        if (caCheckSeqRef.current === seq) {
          setDeviceCa(null);
        }
      })
      .finally(() => {
        if (caCheckSeqRef.current === seq) {
          setCheckingCa(false);
        }
      });
  }, [selectedSerial]);

  const refreshFlowList = useCallback(async (activeFilter?: ProxyFlowFilter) => {
    if (activeFilter) {
      filterRef.current = activeFilter;
    }
    if (listInFlightRef.current) {
      listDirtyRef.current = true;
      return;
    }
    listInFlightRef.current = true;
    try {
      do {
        listDirtyRef.current = false;
        const seq = listSeqRef.current + 1;
        listSeqRef.current = seq;
        try {
          const page = await proxyListFlows(filterRef.current);
          if (!mountedRef.current || listSeqRef.current !== seq) continue;
          setFlows(page.items);
          setTotalCount(page.totalCount);
          setTotalBytes(page.totalBytes);
        } catch {
          // 忽略瞬时轮询/刷新失败
        }
      } while (mountedRef.current && listDirtyRef.current);
    } finally {
      listInFlightRef.current = false;
    }
  }, []);

  const fetchFlowDetail = useCallback(
    async (flowId: number, silent = false) => {
      if (silent && detailInFlightIdRef.current === flowId) {
        detailDirtyRef.current = true;
        return;
      }
      const seq = detailSeqRef.current + 1;
      detailSeqRef.current = seq;
      detailInFlightIdRef.current = flowId;
      detailDirtyRef.current = false;
      if (!silent) {
        setDetailLoading(true);
        setDetailError(null);
      }
      try {
        const res = await proxyGetFlowDetail(flowId);
        if (mountedRef.current && detailSeqRef.current === seq) {
          setDetail(res);
          const s = res.summary;
          if (s.decrypted || s.decryptStatus || s.decryptLabel) {
            setFlows((prev) => {
              const idx = prev.findIndex((item) => item.id === s.id);
              if (idx < 0) return prev;
              const cur = prev[idx];
              if (
                cur.decrypted === s.decrypted &&
                cur.decryptStatus === s.decryptStatus &&
                cur.decryptLabel === s.decryptLabel
              ) {
                return prev;
              }
              const next = prev.slice();
              next[idx] = {
                ...cur,
                decrypted: s.decrypted,
                decryptStatus: s.decryptStatus,
                decryptLabel: s.decryptLabel,
              };
              return next;
            });
          }
        }
      } catch (e) {
        if (mountedRef.current && detailSeqRef.current === seq && !silent) {
          setDetailError(formatBackendError(e, tRef.current));
        }
      } finally {
        if (detailSeqRef.current === seq) {
          detailInFlightIdRef.current = null;
          if (mountedRef.current && !silent) {
            setDetailLoading(false);
          }
          if (
            mountedRef.current &&
            detailDirtyRef.current &&
            selectedFlowIdRef.current === flowId
          ) {
            detailDirtyRef.current = false;
            void fetchFlowDetail(flowId, true);
          }
        }
      }
    },
    []
  );

  // 筛选条件变化时立即刷新列表
  useEffect(() => {
    void refreshFlowList(filter);
  }, [filter, refreshFlowList]);

  // 选中行变化时加载完整详情
  useEffect(() => {
    if (selectedFlowId === null) {
      detailSeqRef.current += 1;
      detailInFlightIdRef.current = null;
      detailDirtyRef.current = false;
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    void fetchFlowDetail(selectedFlowId, false);
  }, [fetchFlowDetail, selectedFlowId]);

  // 订阅后端节流推送的流量更新事件
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onProxyFlowUpdated((ev) => {
      if (disposed) return;
      setTotalCount(ev.flowCount);
      setTotalBytes(ev.totalBytes);
      if (typeof ev.pendingBreakpoints === "number") {
        if (ev.pendingBreakpoints === 0 && pendingBpCountRef.current > 0) {
          setPendingBreakpoints([]);
          setShowBpModal(false);
        } else if (ev.pendingBreakpoints !== pendingBpCountRef.current) {
          proxyListBreakpoints()
            .then((hits) => {
              if (!disposed) {
                setPendingBreakpoints(hits);
                if (hits.length === 0) setShowBpModal(false);
              }
            })
            .catch(() => {});
        }
      }
      void refreshFlowList();
      const selId = selectedFlowIdRef.current;
      const curDetail = detailRef.current;
      if (selId !== null) {
        if (detailInFlightIdRef.current === selId) {
          detailDirtyRef.current = true;
        } else if (
          curDetail &&
          curDetail.summary.id === selId &&
          (curDetail.summary.state === "active" ||
            curDetail.summary.state === "pending" ||
            curDetail.summary.state === "paused" ||
            curDetail.summary.scheme === "ws" ||
            curDetail.summary.scheme === "wss" ||
            curDetail.summary.isSse)
        ) {
          void fetchFlowDetail(selId, true);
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
      if (unlisten) unlisten();
    };
  }, [fetchFlowDetail, refreshFlowList]);

  const rowVirtualizer = useVirtualizer({
    count: flows.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => 28,
    overscan: 16,
    scrollPaddingStart: 24,
  });

  const scrollToBottom = useCallback(() => {
    const count = flowsRef.current.length;
    if (count === 0) return;
    isProgrammaticScrollRef.current = true;
    if (scrollTimerRef.current !== null) {
      window.clearTimeout(scrollTimerRef.current);
    }
    rowVirtualizer.scrollToIndex(count - 1, { align: "end" });
    scrollTimerRef.current = window.setTimeout(() => {
      isProgrammaticScrollRef.current = false;
      scrollTimerRef.current = null;
    }, 120);
  }, [rowVirtualizer]);

  // 自动滚动：新流量到达且用户处于贴底跟随状态时滚至底部
  useEffect(() => {
    const prevCount = prevFlowCountRef.current;
    prevFlowCountRef.current = flows.length;
    if (autoScroll && flows.length > prevCount && flows.length > 0) {
      scrollToBottom();
    }
  }, [autoScroll, flows.length, scrollToBottom]);

  // 监听列表手动滚动：向上滚离底部自动暂停跟随，回到底部自动恢复
  const handleListScroll = useCallback(() => {
    if (isProgrammaticScrollRef.current) return;
    const el = listScrollRef.current;
    if (!el || el.scrollHeight <= el.clientHeight) return;
    const distToBottom = el.scrollHeight - (el.scrollTop + el.clientHeight);
    if (distToBottom <= AUTO_SCROLL_BOTTOM_THRESHOLD_PX) {
      setAutoScroll((prev) => (prev ? prev : true));
    } else {
      setAutoScroll((prev) => (prev ? false : prev));
    }
  }, []);

  // 窗口级快捷键：`Cmd/Ctrl+F` 聚焦筛选框、`ArrowUp/Down` 切换流、`Escape` 关闭右键菜单或取消选中
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (document.querySelector('[aria-modal="true"]')) return;

      const mod = IS_MAC ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey;
      if (mod && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === "f") {
        ev.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if (ctxMenuOpenRef.current) {
        if (ev.key === "Escape") {
          ev.preventDefault();
          setCtxMenu(null);
        }
        return;
      }

      if (isEditableTarget(ev.target)) return;

      if (ev.key === "Escape") {
        if (selectedFlowIdRef.current !== null) {
          ev.preventDefault();
          setSelectedFlowId(null);
        }
        return;
      }

      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        const items = flowsRef.current;
        if (items.length === 0) return;
        ev.preventDefault();
        const curIdx =
          selectedFlowIdRef.current === null
            ? -1
            : items.findIndex((item) => item.id === selectedFlowIdRef.current);
        let nextIdx: number;
        if (ev.key === "ArrowDown") {
          nextIdx = curIdx < 0 ? 0 : Math.min(items.length - 1, curIdx + 1);
        } else {
          nextIdx = curIdx < 0 ? items.length - 1 : Math.max(0, curIdx - 1);
          setAutoScroll(false);
        }
        const nextRow = items[nextIdx];
        if (nextRow) {
          setSelectedFlowId(nextRow.id);
          isProgrammaticScrollRef.current = true;
          if (scrollTimerRef.current !== null) {
            window.clearTimeout(scrollTimerRef.current);
          }
          rowVirtualizer.scrollToIndex(nextIdx, { align: "auto" });
          scrollTimerRef.current = window.setTimeout(() => {
            isProgrammaticScrollRef.current = false;
            scrollTimerRef.current = null;
          }, 80);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [rowVirtualizer]);

  const handleCopy = useCallback(
    (text: string) => {
      void copyText(text)
        .then(() => {
          showToast(
            tRef.current.toastCopied(text.length > 40 ? `${text.slice(0, 40)}…` : text)
          );
        })
        .catch((e) => {
          setErrorMsg(formatBackendError(e, tRef.current));
        });
    },
    [showToast]
  );

  const handleCloseCtxMenu = useCallback(() => {
    setCtxMenu(null);
  }, []);

  const syncStatusSnapshot = useCallback((next: ProxyStatusSnapshot) => {
    setStatus(next);
    if (!next.running || next.pendingBreakpoints === 0) {
      setPendingBreakpoints([]);
      setShowBpModal(false);
    }
  }, []);

  const handleToggleCapture = useCallback(async () => {
    if (busyToggle) return;
    setBusyToggle(true);
    setErrorMsg(null);
    try {
      if (status?.running) {
        const next = await proxyStop();
        syncStatusSnapshot(next);
      } else {
        const parsed = Number.parseInt(portInput, 10);
        const port =
          Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535
            ? parsed
            : DEFAULT_PORT;
        setPortInput(String(port));
        const nextUpstream: ProxyUpstreamConfig = {
          mode: upstream.mode,
          hostPort: upstream.mode === "manual" ? upstreamHostDraft.trim() : "",
        };
        setUpstream(nextUpstream);
        const next = await proxyStart({
          port,
          bindMode,
          serial: selectedSerial || null,
          sslPolicy,
          upstream: nextUpstream,
          debugConfig,
        });
        syncStatusSnapshot(next);
        setSslPolicy(next.sslPolicy);
        setTlsBannerDismissed(false);
        if (!selectedSerial) {
          showToast(tRef.current.proxyNoDeviceWarn);
        }
      }
    } catch (e) {
      setErrorMsg(formatBackendError(e, tRef.current));
    } finally {
      setBusyToggle(false);
    }
  }, [
    bindMode,
    busyToggle,
    debugConfig,
    portInput,
    selectedSerial,
    showToast,
    sslPolicy,
    status?.running,
    syncStatusSnapshot,
    upstream.mode,
    upstreamHostDraft,
  ]);

  const handleRestartForegroundApp = useCallback(async () => {
    if (busyRestartApp) return;
    const targetSerial = status?.attachedSerial || selectedSerial;
    if (!targetSerial) return;
    setBusyRestartApp(true);
    setErrorMsg(null);
    try {
      let rawPkg = "";
      try {
        rawPkg = await getForegroundPackage(targetSerial);
      } catch {
        rawPkg = "";
      }
      const normalizePkg = (raw: string) => raw.trim().split(":")[0]?.trim() ?? "";
      let targetPkg = normalizePkg(rawPkg);
      if (!targetPkg || NON_RESTARTABLE_PACKAGES.has(targetPkg)) {
        const fallbackPkg = normalizePkg(launchedPackage);
        targetPkg = fallbackPkg && !NON_RESTARTABLE_PACKAGES.has(fallbackPkg) ? fallbackPkg : "";
      }
      if (!targetPkg) {
        if (mountedRef.current) showToast(tRef.current.proxyRestartNoAppErr);
        return;
      }
      await processDebugAction({
        serial: targetSerial,
        action: "restart",
        packageName: targetPkg,
      });
      if (mountedRef.current) {
        showToast(tRef.current.proxyRestartedAppToast(targetPkg));
      }
    } catch (e) {
      if (mountedRef.current) setErrorMsg(formatBackendError(e, tRef.current));
    } finally {
      if (mountedRef.current) setBusyRestartApp(false);
    }
  }, [busyRestartApp, launchedPackage, selectedSerial, showToast, status?.attachedSerial]);

  const applyDebugConfig = useCallback(
    async (next: ProxyDebugConfig) => {
      if (throttleDebounceRef.current !== null) {
        window.clearTimeout(throttleDebounceRef.current);
        throttleDebounceRef.current = null;
      }
      const seq = debugConfigSeqRef.current + 1;
      debugConfigSeqRef.current = seq;
      setDebugConfig(next);
      try {
        const snap = await proxyUpdateDebugConfig(next);
        if (seq >= committedDebugConfigSeqRef.current) {
          committedDebugConfigSeqRef.current = seq;
          committedDebugConfigRef.current = next;
        }
        if (debugConfigSeqRef.current === seq) {
          syncStatusSnapshot(snap);
          if (selectedFlowIdRef.current !== null) {
            void fetchFlowDetail(selectedFlowIdRef.current, true);
          }
        }
      } catch (e) {
        // 仅在没有更新的请求时回滚，避免覆盖后续成功的配置
        if (debugConfigSeqRef.current === seq) {
          setDebugConfig(committedDebugConfigRef.current);
        }
        const msg = formatBackendError(e, tRef.current);
        setErrorMsg(msg);
        throw e;
      }
    },
    [fetchFlowDetail, syncStatusSnapshot]
  );

  const scheduleCustomThrottleUpdate = useCallback(
    (nextThrottle: ProxyThrottleConfig) => {
      const nextCfg: ProxyDebugConfig = { ...debugConfig, throttle: nextThrottle };
      setDebugConfig(nextCfg);
      if (throttleDebounceRef.current !== null) {
        window.clearTimeout(throttleDebounceRef.current);
      }
      throttleDebounceRef.current = window.setTimeout(() => {
        throttleDebounceRef.current = null;
        void applyDebugConfig({ ...debugConfigRef.current, throttle: nextThrottle }).catch(() => {});
      }, 250);
    },
    [applyDebugConfig, debugConfig]
  );

  const handleResolveBreakpoint = useCallback(
    async (id: string, resolution: ProxyBreakpointResolution) => {
      await proxyResolveBreakpoint(id, resolution);
      setPendingBreakpoints((prev) => {
        const next = prev.filter((x) => x.id !== id);
        if (next.length === 0) setShowBpModal(false);
        return next;
      });
    },
    []
  );

  const handleRepeatFlow = useCallback(
    async (item: ProxyFlowDetail) => {
      try {
        const headers = filterReplayHeaders(item.reqHeaders);
        const newId = await proxyReplayRequest({
          method: item.summary.method,
          url: item.summary.url,
          headers,
          body: item.reqBody.kind === "empty" ? "" : (item.reqBody.text ?? ""),
        });
        showToast(t.proxyReplaySentToast(newId));
        setSelectedFlowId(newId);
        void refreshFlowList();
      } catch (e) {
        setErrorMsg(formatBackendError(e, t));
      }
    },
    [refreshFlowList, showToast, t]
  );

  const handleMockLocalFromFlow = useCallback(
    (item: ProxyFlowDetail) => {
      setBpPrefill(null);
      setDecryptPrefill(null);
      setMockPrefill({
        name: `${t.proxyRuleMockCreatedPrefix} ${item.summary.path.slice(0, 24)}`,
        kind: "map_local",
        matchPattern: `*${item.summary.host}${item.summary.path.split("?")[0]}*`,
        method: item.summary.method,
        localStatus: item.summary.status ?? 200,
        localContentType: item.summary.contentType || "application/json",
        localBodySource: "inline",
        localBody: item.resBody.kind === "empty" ? "" : (item.resBody.text ?? ""),
      });
      setShowRulesModal(true);
    },
    [t.proxyRuleMockCreatedPrefix]
  );

  /** 按需拉取指定行的完整详情，供右键菜单直接触发重放/编辑重放/Mock。 */
  const resolveFlowDetail = useCallback(
    async (row: ProxyFlowSummary): Promise<ProxyFlowDetail | null> => {
      if (detailRef.current?.summary.id === row.id) {
        return detailRef.current;
      }
      try {
        const loaded = await proxyGetFlowDetail(row.id);
        return loaded;
      } catch (e) {
        setErrorMsg(formatBackendError(e, t));
        return null;
      }
    },
    [t]
  );

  const handleAddBreakpointFromRow = useCallback((row: ProxyFlowSummary) => {
    setMockPrefill(null);
    setDecryptPrefill(null);
    setBpPrefill({
      name: row.path.split("?")[0].slice(0, 28) || row.host,
      matchPattern: `*${row.host}${row.path.split("?")[0]}*`,
      method: row.method,
      breakRequest: true,
      breakResponse: true,
    });
    setShowRulesModal(true);
  }, []);

  const handleAddDecryptRuleFromRow = useCallback((row: ProxyFlowSummary) => {
    setMockPrefill(null);
    setBpPrefill(null);
    const pathOnly = row.path.split("?")[0] || "";
    setDecryptPrefill({
      name: row.host,
      hostPattern: row.host,
      pathPattern: pathOnly === "/" ? "" : pathOnly,
      preset: "aes_gcm",
      keySource: "header",
      headerName: "X-Logcat-Studio-Decrypt-Key",
      stripHeader: true,
    });
    setShowRulesModal(true);
  }, []);

  const handleThrottlePresetChange = (preset: ProxyThrottleConfig["preset"]) => {
    const nextThrottle: ProxyThrottleConfig =
      preset === "custom"
        ? { ...debugConfig.throttle, enabled: true, preset: "custom" }
        : { ...THROTTLE_PRESETS[preset] };
    if (throttleDebounceRef.current !== null) {
      window.clearTimeout(throttleDebounceRef.current);
      throttleDebounceRef.current = null;
    }
    void applyDebugConfig({ ...debugConfig, throttle: nextThrottle }).catch(() => {});
  };

  const applyPolicyUpdate = useCallback(
    async (nextPolicy: ProxySslPolicy, nextUpstream: ProxyUpstreamConfig) => {
      const snap = await proxyUpdatePolicy(nextPolicy, nextUpstream);
      setSslPolicy(nextPolicy);
      setUpstream(nextUpstream);
      syncStatusSnapshot(snap);
    },
    [syncStatusSnapshot]
  );

  const handleSaveSslPolicy = useCallback(
    async (nextPolicy: ProxySslPolicy) => {
      await applyPolicyUpdate(nextPolicy, upstream);
    },
    [applyPolicyUpdate, upstream]
  );

  const handleAddPassthrough = useCallback(
    (host: string) => {
      const clean = host.trim().toLowerCase();
      if (!clean) return;
      const exists = sslPolicy.passthroughHosts.includes(clean);
      const nextPolicy: ProxySslPolicy = {
        ...sslPolicy,
        passthroughHosts: exists
          ? sslPolicy.passthroughHosts
          : [...sslPolicy.passthroughHosts, clean],
      };
      void applyPolicyUpdate(nextPolicy, upstream)
        .then(() => {
          showToast(tRef.current.proxyAddedPassthroughToast(clean));
        })
        .catch((e) => {
          setErrorMsg(formatBackendError(e, tRef.current));
        });
    },
    [applyPolicyUpdate, showToast, sslPolicy, upstream]
  );

  const handleUpstreamModeChange = (mode: ProxyUpstreamConfig["mode"]) => {
    const nextUpstream: ProxyUpstreamConfig = {
      mode,
      hostPort: mode === "manual" ? upstreamHostDraft.trim() : "",
    };
    void applyPolicyUpdate(sslPolicy, nextUpstream).catch((e) => {
      setErrorMsg(formatBackendError(e, tRef.current));
    });
  };

  const handleCommitManualUpstream = () => {
    if (upstream.mode !== "manual") return;
    const trimmed = upstreamHostDraft.trim();
    if (trimmed === upstream.hostPort) return;
    void applyPolicyUpdate(sslPolicy, { mode: "manual", hostPort: trimmed }).catch((e) => {
      setErrorMsg(formatBackendError(e, tRef.current));
    });
  };

  const handleClearFlows = async () => {
    listSeqRef.current += 1;
    listDirtyRef.current = false;
    detailSeqRef.current += 1;
    detailInFlightIdRef.current = null;
    detailDirtyRef.current = false;
    try {
      await proxyClearFlows();
      setFlows([]);
      setTotalCount(0);
      setTotalBytes(0);
      setSelectedFlowId(null);
      setDetail(null);
      setDetailError(null);
      setCtxMenu(null);
      setTlsBannerDismissed(false);
    } catch (e) {
      setErrorMsg(formatBackendError(e, t));
    }
  };

  const handleExportHar = async () => {
    try {
      const dest = await saveDialog({
        defaultPath: `logcat-capture-${Date.now()}.har`,
        filters: [{ name: "HTTP Archive (HAR 1.2)", extensions: ["har", "json"] }],
      });
      if (!dest) return;
      const count = await proxyExportHar(dest);
      showToast(t.proxyExportedHarToast(count));
    } catch (e) {
      setErrorMsg(formatBackendError(e, t));
    }
  };

  const jumpToLogcatBySummary = useCallback(
    (s: ProxyFlowSummary) => {
      const targetSerial = status?.attachedSerial || selectedSerial;
      if (!targetSerial) return;
      proxyJumpToLogcat({
        serial: targetSerial,
        startedAtMs: s.startedAtMs,
        durationMs: s.durationMs,
        host: s.host,
      }).catch((e) => {
        setErrorMsg(formatBackendError(e, t));
      });
    },
    [selectedSerial, status?.attachedSerial, t]
  );

  const handleJumpToLogcat = useCallback(
    (item: ProxyFlowDetail) => {
      jumpToLogcatBySummary(item.summary);
    },
    [jumpToLogcatBySummary]
  );

  // 拖拽调整左右/上下分栏比例（带 unmount 与 blur 清理，松手时持久化比例）
  const handleStartSplitResize = (ev: React.MouseEvent) => {
    ev.preventDefault();
    const root = workspaceRef.current;
    if (!root) return;
    dragCleanupRef.current?.();
    const rect = root.getBoundingClientRect();
    const isVertical = splitLayout === "vertical";
    const onMove = (m: MouseEvent) => {
      if (isVertical) {
        if (rect.height <= 0) return;
        setSplitRatio(clampSplitRatio((m.clientY - rect.top) / rect.height));
      } else {
        if (rect.width <= 0) return;
        setSplitRatio(clampSplitRatio((m.clientX - rect.left) / rect.width));
      }
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", onUp);
      document.body.style.cursor = "";
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };
    const onUp = () => {
      cleanup();
      persistPrefs({ splitRatio: splitRatioRef.current });
    };
    dragCleanupRef.current = cleanup;
    document.body.style.cursor = isVertical ? "row-resize" : "col-resize";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("blur", onUp);
  };

  const caPillInfo = useMemo(() => {
    if (!selectedSerial) {
      return { tone: "muted", label: t.proxyCaUnknown, icon: ShieldAlert };
    }
    if (checkingCa) {
      return { tone: "muted", label: t.proxyCaUnknown, icon: Loader2 };
    }
    if (deviceCa?.systemInstalled) {
      return { tone: "ok", label: t.proxyCaInstalledSystem, icon: CheckCircle2 };
    }
    if (deviceCa?.userInstalled) {
      return { tone: "info", label: t.proxyCaInstalledUser, icon: ShieldCheck };
    }
    if (deviceCa?.userCheckRestricted) {
      return { tone: "info", label: t.proxyCaUnverifiable, icon: ShieldAlert };
    }
    if (deviceCa) {
      return { tone: "warn", label: t.proxyCaMissing, icon: AlertTriangle };
    }
    return { tone: "muted", label: t.proxyCaUnknown, icon: ShieldAlert };
  }, [checkingCa, deviceCa, selectedSerial, t]);

  const tlsErrorCount = useMemo(
    () => flows.reduce((acc, f) => (f.tlsHandshakeFailed ? acc + 1 : acc), 0),
    [flows]
  );
  const caPillTitle = useMemo(() => {
    if (!deviceCa) return t.proxyModalTitle;
    const ver = formatAndroidVersion(deviceCa.sdkInt);
    const rootTag = deviceCa.isEmulator
      ? t.proxyCaDeviceEmulator
      : deviceCa.canInstallSystem
        ? t.proxyCaDeviceRoot
        : t.proxyCaDeviceNonRoot;
    return [ver, rootTag, caPillInfo.label].filter(Boolean).join(" · ");
  }, [caPillInfo.label, deviceCa, t]);

  const CaPillIcon = caPillInfo.icon;

  const activeRuleCount =
    debugConfig.rewriteRules.filter((r) => r.enabled).length +
    debugConfig.breakpointRules.filter((r) => r.enabled).length +
    debugConfig.decryptRules.filter((r) => r.enabled).length;

  const sslModeLabel =
    sslPolicy.mode === "allowlist"
      ? t.proxySslModeAllow
      : sslPolicy.mode === "passthrough_all"
        ? t.proxySslModePass
        : t.proxySslModeAll;

  const isRunning = Boolean(status?.running);
  const lanHint =
    isRunning && status?.bindMode === "lan" && status?.lanIp
      ? `${status.lanIp}:${status.port}`
      : null;
  const needsCaHint = Boolean(
    selectedSerial &&
      deviceCa &&
      !deviceCa.systemInstalled &&
      !deviceCa.userInstalled &&
      !deviceCa.userCheckRestricted
  );

  return (
    <ToolWindowShell
      icon={<Radio size={15} strokeWidth={1.6} aria-hidden="true" />}
      title={t.proxyWindowTitle}
      badge={
        <span className={`tw-badge mono proxy-status-badge ${isRunning ? "ok" : "muted"}`}>
          {isRunning && <span className="proxy-live-dot" aria-hidden="true" />}
          <span>
            {isRunning && status ? t.proxyRunningBadge(status.port) : t.proxyStoppedBadge}
          </span>
        </span>
      }
      topbarRight={
        <div className="proxy-topbar-actions">
          <button
            type="button"
            className={`ij-btn ${isRunning ? "proxy-stop-btn" : "primary"}`}
            disabled={busyToggle || (!isRunning && !devicesLoaded)}
            onClick={() => void handleToggleCapture()}
          >
            {busyToggle ? (
              <Loader2 size={12} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
            ) : isRunning ? (
              <Square size={11} fill="currentColor" aria-hidden="true" />
            ) : (
              <Play size={11} fill="currentColor" aria-hidden="true" />
            )}
            <span>{isRunning ? t.proxyStopBtn : t.proxyStartBtn}</span>
          </button>

          {isRunning && Boolean(status?.attachedSerial) && (
            <button
              type="button"
              className="ij-btn"
              disabled={busyRestartApp || busyToggle}
              title={t.proxyRestartAppTip}
              onClick={() => void handleRestartForegroundApp()}
            >
              <RotateCw
                size={12}
                strokeWidth={1.5}
                className={busyRestartApp ? "spin-icon" : undefined}
                aria-hidden="true"
              />
              <span>{t.proxyRestartAppBtn}</span>
            </button>
          )}

          {pendingBreakpoints.length > 0 && (
            <button
              type="button"
              className="ij-btn proxy-bp-paused-btn"
              onClick={() => setShowBpModal(true)}
            >
              <OctagonPause size={12} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.proxyBpPausedBtn(pendingBreakpoints.length)}</span>
            </button>
          )}

          <button
            type="button"
            className={`proxy-ca-pill is-${caPillInfo.tone}`}
            title={caPillTitle}
            onClick={() => setCaModalTab("ca")}
          >
            <CaPillIcon
              size={12}
              strokeWidth={1.5}
              className={checkingCa ? "spin-icon" : undefined}
              aria-hidden="true"
            />
            <span>{caPillInfo.label}</span>
          </button>

          <button
            type="button"
            className="ij-btn"
            disabled={totalCount === 0}
            onClick={() => void handleClearFlows()}
          >
            <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyClearBtn}</span>
          </button>

          <button
            type="button"
            className="ij-btn"
            disabled={totalCount === 0}
            onClick={() => void handleExportHar()}
          >
            <Download size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyExportHarBtn}</span>
          </button>
        </div>
      }
      toolbar={
        <div className="proxy-control-bar">
          {/* 连接配置组 */}
          <div className="proxy-toolbar-group">
            <select
              className="ij-input proxy-device-select"
              aria-label={t.proxyDeviceSelectLabel}
              disabled={isRunning}
              value={selectedSerial}
              onChange={(e) => setSelectedSerial(e.target.value)}
            >
              <option value="">
                {onlineDevices.length === 0 ? t.proxyDeviceNone : t.proxyDeviceLocalOnly}
              </option>
              {onlineDevices.map((d) => (
                <option key={d.serial} value={d.serial}>
                  {d.model ? `${d.model} (${d.serial})` : d.serial}
                </option>
              ))}
            </select>

            <div className="proxy-seg" role="group" aria-label={t.proxyModeGroupLabel}>
              <button
                type="button"
                className={`proxy-seg-btn ${bindMode === "usb" ? "is-active" : ""}`}
                disabled={isRunning}
                onClick={() => setBindMode("usb")}
              >
                {t.proxyModeUsb}
              </button>
              <button
                type="button"
                className={`proxy-seg-btn ${bindMode === "lan" ? "is-active" : ""}`}
                disabled={isRunning}
                onClick={() => setBindMode("lan")}
              >
                {t.proxyModeLan}
              </button>
            </div>

            <label className="proxy-inline-field">
              <span className="proxy-muted">{t.proxyPortLabel}</span>
              <input
                type="number"
                className="ij-input mono proxy-port-input"
                min={1024}
                max={65535}
                disabled={isRunning}
                value={portInput}
                onChange={(e) => setPortInput(e.target.value)}
              />
            </label>

            <label className="proxy-inline-field">
              <span className="proxy-muted">{t.proxyUpstreamLabel}</span>
              <select
                className="ij-input proxy-upstream-select"
                value={upstream.mode}
                onChange={(e) =>
                  handleUpstreamModeChange(e.target.value as ProxyUpstreamConfig["mode"])
                }
              >
                <option value="direct">{t.proxyUpstreamDirect}</option>
                <option value="system">{t.proxyUpstreamSystem}</option>
                <option value="manual">{t.proxyUpstreamManual}</option>
              </select>
            </label>

            {upstream.mode === "manual" && (
              <input
                type="text"
                className="ij-input mono proxy-upstream-input"
                placeholder={t.proxyUpstreamPlaceholder}
                value={upstreamHostDraft}
                onChange={(e) => setUpstreamHostDraft(e.target.value)}
                onBlur={handleCommitManualUpstream}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    handleCommitManualUpstream();
                  }
                }}
              />
            )}
          </div>

          <span className="proxy-toolbar-sep" aria-hidden="true" />

          {/* 主动调试组 */}
          <div className="proxy-toolbar-group">
            <button
              type="button"
              className={`ij-btn proxy-rules-btn ${activeRuleCount > 0 ? "is-active" : ""}`}
              style={{ height: 24, fontSize: 11 }}
              onClick={() => {
                setMockPrefill(null);
                setBpPrefill(null);
                setDecryptPrefill(null);
                setShowRulesModal(true);
              }}
            >
              <Route size={12} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.proxyRulesBtn}</span>
              {activeRuleCount > 0 && (
                <span className="proxy-count-pill mono">{activeRuleCount}</span>
              )}
            </button>

            <button
              type="button"
              className={`proxy-bp-toggle ${debugConfig.breakpointsEnabled ? "is-active" : ""}`}
              aria-pressed={debugConfig.breakpointsEnabled}
              onClick={() =>
                void applyDebugConfig({
                  ...debugConfig,
                  breakpointsEnabled: !debugConfig.breakpointsEnabled,
                }).catch(() => {})
              }
            >
              <OctagonPause size={12} strokeWidth={1.5} aria-hidden="true" />
              <span>
                {debugConfig.breakpointsEnabled ? t.proxyBpToggleOn : t.proxyBpToggleOff}
              </span>
            </button>

            <label className="proxy-inline-field">
              <span className="proxy-muted">{t.proxyThrottleLabel}</span>
              <select
                className={`ij-input proxy-upstream-select proxy-throttle-select ${
                  debugConfig.throttle.preset !== "off" ? "is-active" : ""
                }`}
                value={debugConfig.throttle.preset}
                onChange={(e) =>
                  handleThrottlePresetChange(
                    e.target.value as ProxyThrottleConfig["preset"]
                  )
                }
              >
                <option value="off">{t.proxyThrottleOff}</option>
                <option value="4g_lossy">{t.proxyThrottle4gLossy}</option>
                <option value="3g">{t.proxyThrottle3g}</option>
                <option value="edge">{t.proxyThrottleEdge}</option>
                <option value="offline">{t.proxyThrottleOffline}</option>
                <option value="custom">{t.proxyThrottleCustom}</option>
              </select>
            </label>

            {debugConfig.throttle.preset === "custom" && (
              <div className="proxy-throttle-custom">
                <input
                  type="number"
                  className="ij-input mono proxy-num-mini"
                  title={t.proxyThrottleLatency}
                  aria-label={t.proxyThrottleLatency}
                  placeholder="ms"
                  min={0}
                  max={30000}
                  value={debugConfig.throttle.latencyMs}
                  onChange={(e) =>
                    scheduleCustomThrottleUpdate({
                      ...debugConfig.throttle,
                      enabled: true,
                      latencyMs: Math.min(
                        30000,
                        Math.max(0, Number.parseInt(e.target.value, 10) || 0)
                      ),
                    })
                  }
                />
                <input
                  type="number"
                  className="ij-input mono proxy-num-mini"
                  title={t.proxyThrottleDown}
                  aria-label={t.proxyThrottleDown}
                  placeholder="↓KB/s"
                  min={0}
                  value={debugConfig.throttle.downKbps}
                  onChange={(e) =>
                    scheduleCustomThrottleUpdate({
                      ...debugConfig.throttle,
                      enabled: true,
                      downKbps: Math.max(0, Number.parseInt(e.target.value, 10) || 0),
                    })
                  }
                />
                <input
                  type="number"
                  className="ij-input mono proxy-num-mini"
                  title={t.proxyThrottleLoss}
                  aria-label={t.proxyThrottleLoss}
                  placeholder="%"
                  min={0}
                  max={100}
                  value={debugConfig.throttle.packetLossPct}
                  onChange={(e) =>
                    scheduleCustomThrottleUpdate({
                      ...debugConfig.throttle,
                      enabled: true,
                      packetLossPct: Math.max(
                        0,
                        Math.min(100, Number.parseInt(e.target.value, 10) || 0)
                      ),
                    })
                  }
                />
              </div>
            )}
          </div>
        </div>
      }
      errorMsg={errorMsg}
      onDismissError={() => setErrorMsg(null)}
      onCopyError={copyErrorText}
      closeLabel={t.close}
      copyLabel={t.copyContent}
      toast={toast}
      statusLeft={
        <span className="mono">
          {t.proxyStatusBarFlows(flows.length, totalCount, formatBytes(totalBytes))}
          {lanHint ? ` · LAN ${lanHint}` : ""}
        </span>
      }
      statusRight={<span className="proxy-muted">{t.proxyWindowSubtitle}</span>}
    >
      <main className="tw-main proxy-main">
        {/* 筛选条 */}
        <div className="proxy-filter-bar">
          <div className="proxy-search-wrap">
            <Search size={12} strokeWidth={1.5} className="proxy-search-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              className={`ij-input proxy-search-input mono ${queryText ? "has-clear" : ""}`}
              placeholder={t.proxyFilterPlaceholder}
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
            />
            {queryText && (
              <button
                type="button"
                className="proxy-search-clear"
                aria-label={t.close}
                onClick={() => {
                  setQueryText("");
                  searchInputRef.current?.focus();
                }}
              >
                <X size={11} strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
          </div>

          <div
            className="proxy-pill-group"
            role="tablist"
            aria-label={t.proxyStatusFilterLabel}
          >
            {(
              [
                ["all", t.proxyStatusAll],
                ["2xx", "2xx"],
                ["3xx", "3xx"],
                ["4xx", "4xx"],
                ["5xx", "5xx"],
                ["ws", t.proxyStatusWs],
                ["error", t.proxyStatusErr],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={statusGroup === key}
                className={`proxy-filter-pill ${statusGroup === key ? "is-active" : ""}`}
                onClick={() => setStatusGroup(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <select
            className="ij-input proxy-method-select mono"
            aria-label={t.proxyColMethod}
            value={methodFilter}
            onChange={(e) => setMethodFilter(e.target.value)}
          >
            <option value="ALL">ALL</option>
            {["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "CONNECT"].map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>

          <label className="proxy-check-label">
            <input
              type="checkbox"
              checked={onlyJson}
              onChange={(e) => setOnlyJson(e.target.checked)}
            />
            <span>{t.proxyJsonOnly}</span>
          </label>

          <button
            ref={hostFilterBtnRef}
            type="button"
            className={`ij-btn proxy-host-filter-btn ${hostFilterCount > 0 ? "is-active" : ""}`}
            aria-expanded={showHostFilterPopover}
            aria-haspopup="dialog"
            onClick={handleToggleHostFilterPopover}
          >
            <Filter size={11} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyHostFilterBtn}</span>
            {hostFilterCount > 0 && (
              <span className="proxy-host-filter-count mono">
                {includeHosts.length > 0 ? `+${includeHosts.length}` : ""}
                {includeHosts.length > 0 && excludeHosts.length > 0 ? "/" : ""}
                {excludeHosts.length > 0 ? `-${excludeHosts.length}` : ""}
              </span>
            )}
          </button>

          {hasActiveFilters && (
            <button
              type="button"
              className="ij-btn"
              style={{ height: 22, fontSize: 11, padding: "0 7px" }}
              onClick={handleResetFilters}
            >
              <RotateCcw size={11} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.proxyResetFiltersBtn}</span>
            </button>
          )}

          <div className="proxy-filter-right">
            <button
              type="button"
              className={`icon-btn proxy-tool-toggle ${autoScroll ? "is-active" : ""}`}
              title={t.proxyAutoScrollTip}
              aria-label={t.proxyAutoScrollTip}
              aria-pressed={autoScroll}
              onClick={() => {
                setAutoScroll((prev) => {
                  const next = !prev;
                  if (next) scrollToBottom();
                  return next;
                });
              }}
            >
              <ArrowDownToLine size={13} strokeWidth={1.5} aria-hidden="true" />
            </button>

            <button
              type="button"
              className="icon-btn proxy-tool-toggle"
              title={
                splitLayout === "horizontal"
                  ? t.proxyLayoutVerticalTip
                  : t.proxyLayoutHorizontalTip
              }
              aria-label={
                splitLayout === "horizontal"
                  ? t.proxyLayoutVerticalTip
                  : t.proxyLayoutHorizontalTip
              }
              onClick={() =>
                setSplitLayout((prev) => {
                  const next: SplitLayout =
                    prev === "horizontal" ? "vertical" : "horizontal";
                  const nextRatio =
                    next === "vertical" ? DEFAULT_VERTICAL_SPLIT_RATIO : DEFAULT_SPLIT_RATIO;
                  setSplitRatio(nextRatio);
                  persistPrefs({ splitLayout: next, splitRatio: nextRatio });
                  return next;
                })
              }
            >
              {splitLayout === "horizontal" ? (
                <Rows2 size={13} strokeWidth={1.5} aria-hidden="true" />
              ) : (
                <Columns2 size={13} strokeWidth={1.5} aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              className="tw-badge muted proxy-ssl-badge"
              onClick={() => setCaModalTab("ssl")}
            >
              SSL: {sslModeLabel}
            </button>
          </div>
        </div>

        {/* 实时 TLS 握手失败智能提示条 */}
        {tlsErrorCount > 0 && !tlsBannerDismissed && (
          <div className="proxy-tls-banner" role="status">
            <div className="proxy-tls-banner-main">
              <AlertTriangle size={13} strokeWidth={1.6} style={{ marginTop: 2, flexShrink: 0 }} aria-hidden="true" />
              <div>
                <strong>{t.proxyTlsBannerTitle(tlsErrorCount)}</strong>
                <span className="proxy-tls-banner-desc">{t.proxyTlsBannerDesc}</span>
              </div>
            </div>
            <div className="proxy-tls-banner-actions">
              <button
                type="button"
                className="ij-btn proxy-mini-toggle"
                onClick={() => setCaModalTab("app")}
              >
                {t.proxyTlsBannerCheckBtn}
              </button>
              <button
                type="button"
                className="ij-btn proxy-mini-toggle"
                onClick={() => setCaModalTab("ssl")}
              >
                {t.proxyTlsBannerSslBtn}
              </button>
              <button
                type="button"
                className="ij-btn proxy-mini-toggle"
                onClick={() => setCaModalTab("ca")}
              >
                {t.proxyTlsBannerCaBtn}
              </button>
              <button
                type="button"
                className="icon-btn proxy-mini-icon-btn"
                aria-label={t.close}
                onClick={() => setTlsBannerDismissed(true)}
              >
                <X size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

        {/* 可拖拽左右 / 上下分栏工作区 */}
        <div
          ref={workspaceRef}
          className={`proxy-split ${splitLayout === "vertical" ? "is-vertical" : ""}`}
        >
          <div
            className="proxy-list-pane"
            style={
              splitLayout === "vertical"
                ? { height: `${splitRatio * 100}%` }
                : { width: `${splitRatio * 100}%` }
            }
          >
            <div
              ref={listScrollRef}
              className="proxy-list-scroll"
              onScroll={handleListScroll}
            >
              <div className="proxy-table-head mono">
                <span className="col-method">{t.proxyColMethod}</span>
                <span className="col-status">{t.proxyColStatus}</span>
                <span className="col-host">{t.proxyColHost}</span>
                <span className="col-path">{t.proxyColPath}</span>
                <span className="col-type">{t.proxyColType}</span>
                <span className="col-size">{t.proxyColSize}</span>
                <span className="col-time">{t.proxyColTime}</span>
              </div>
              {flows.length === 0 ? (
                <div className="proxy-empty-state">
                  {totalCount === 0 ? (
                    <div className="proxy-empty-card">
                      <Radio
                        size={28}
                        strokeWidth={1.3}
                        className={isRunning ? "proxy-empty-radio is-live" : "proxy-muted"}
                        style={isRunning ? undefined : { opacity: 0.45 }}
                        aria-hidden="true"
                      />
                      <div className="proxy-empty-title">
                        {isRunning ? t.proxyWaitingTrafficTitle : t.proxyEmptyTitle}
                      </div>
                      <div className="proxy-empty-hint">
                        {isRunning ? t.proxyWaitingTrafficHint : t.proxyEmptyHint}
                      </div>
                      <div className="proxy-empty-compat">{t.proxyEmptyCompatSummary}</div>
                      <div className="proxy-empty-actions">
                        {!isRunning ? (
                          <button
                            type="button"
                            className="ij-btn primary"
                            disabled={busyToggle || !devicesLoaded}
                            onClick={() => void handleToggleCapture()}
                          >
                            <Play size={11} fill="currentColor" aria-hidden="true" />
                            <span>{t.proxyStartBtn}</span>
                          </button>
                        ) : (
                          Boolean(status?.attachedSerial) && (
                            <button
                              type="button"
                              className="ij-btn primary"
                              disabled={busyRestartApp || busyToggle}
                              title={t.proxyRestartAppTip}
                              onClick={() => void handleRestartForegroundApp()}
                            >
                              <RotateCw
                                size={12}
                                strokeWidth={1.5}
                                className={busyRestartApp ? "spin-icon" : undefined}
                                aria-hidden="true"
                              />
                              <span>{t.proxyRestartAppBtn}</span>
                            </button>
                          )
                        )}
                        <button
                          type="button"
                          className="ij-btn"
                          onClick={() => setCaModalTab("ca")}
                        >
                          <ShieldCheck size={12} strokeWidth={1.5} aria-hidden="true" />
                          <span>{needsCaHint ? t.proxyCaMissing : t.proxyEmptyOpenGuideBtn}</span>
                        </button>
                        <button
                          type="button"
                          className="ij-btn"
                          onClick={() => setCaModalTab("app")}
                        >
                          <span>{t.proxyEmptyOpenAppBtn}</span>
                        </button>
                      </div>
                      {lanHint && (
                        <button
                          type="button"
                          className="proxy-empty-lan mono"
                          title={t.copyContent}
                          onClick={() => handleCopy(lanHint)}
                        >
                          <span className="proxy-muted">{t.proxyLanAddressLabel}:</span>
                          <strong>{lanHint}</strong>
                          <Copy size={11} strokeWidth={1.5} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  ) : (
                    <>
                      <Search size={24} strokeWidth={1.4} className="proxy-muted" aria-hidden="true" />
                      <div className="proxy-empty-title">{t.proxyEmptyNoMatch}</div>
                      {hasActiveFilters && (
                        <button
                          type="button"
                          className="ij-btn"
                          onClick={handleResetFilters}
                        >
                          <RotateCcw size={11} strokeWidth={1.5} aria-hidden="true" />
                          <span>{t.proxyResetFiltersBtn}</span>
                        </button>
                      )}
                    </>
                  )}
                </div>
              ) : (
                <div
                  style={{
                    height: rowVirtualizer.getTotalSize(),
                    position: "relative",
                    width: "100%",
                    minWidth: 646,
                  }}
                >
                  {rowVirtualizer.getVirtualItems().map((vRow) => {
                    const row = flows[vRow.index];
                    if (!row) return null;
                    const isSelected = row.id === selectedFlowId;
                    const tone = statusToneClass(row);
                    const isInFlight = row.state === "pending" || row.state === "active";
                    const statusLabel =
                      row.state === "paused"
                        ? t.proxyTagPaused
                        : row.tlsHandshakeFailed
                          ? "TLS"
                          : row.state === "error"
                            ? "ERR"
                            : row.scheme === "ws" || row.scheme === "wss"
                              ? `WS(${row.wsFrameCount})`
                              : row.status !== null
                                ? String(row.status)
                                : "…";
                    const rowTag =
                      row.rewrittenBy === "map_local"
                        ? t.proxyTagMock
                        : row.rewrittenBy === "map_remote"
                          ? t.proxyTagMap
                          : row.rewrittenBy === "breakpoint"
                            ? t.proxyTagBp
                            : row.rewrittenBy === "replay"
                              ? t.proxyTagReplay
                              : null;
                    const durPct = isInFlight
                      ? 0
                      : Math.min(
                          100,
                          Math.max(4, Math.round((row.durationMs / WATERFALL_MAX_MS) * 100))
                        );
                    const durTone =
                      row.durationMs >= 1500
                        ? "is-err"
                        : row.durationMs >= 500
                          ? "is-warn"
                          : "";
                    return (
                      <button
                        key={row.id}
                        type="button"
                        className={`proxy-flow-row mono ${isSelected ? "is-selected" : ""} ${
                          row.tlsHandshakeFailed || row.state === "error"
                            ? "is-error"
                            : row.state === "paused"
                              ? "is-paused"
                              : ""
                        }`}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: vRow.size,
                          transform: `translateY(${vRow.start}px)`,
                        }}
                        onClick={() => setSelectedFlowId(row.id)}
                        onContextMenu={(ev) => {
                          ev.preventDefault();
                          setSelectedFlowId(row.id);
                          setCtxMenu({ row, x: ev.clientX, y: ev.clientY });
                        }}
                      >
                        <span
                          className={`col-method proxy-method-text is-${row.method.toLowerCase()}`}
                        >
                          {row.method}
                        </span>
                        <span
                          className={`col-status proxy-status-text is-${
                            row.state === "paused" ? "warn" : tone
                          }`}
                        >
                          {isInFlight && (
                            <span className="proxy-row-pulse" aria-hidden="true" />
                          )}
                          {statusLabel}
                        </span>
                        <span className="col-host" title={row.host}>
                          {rowTag && (
                            <span className={`proxy-row-tag is-${row.rewrittenBy}`}>
                              {rowTag}
                            </span>
                          )}
                          {row.decrypted && (
                            <span
                              className={`proxy-row-tag ${
                                row.decryptStatus === "error"
                                  ? "is-decrypt-err"
                                  : row.decryptStatus === "sign_fail"
                                    ? "is-decrypt-warn"
                                    : "is-decrypt"
                              }`}
                            >
                              {row.decryptStatus === "error"
                                ? t.proxyTagDecErr
                                : row.decryptStatus === "sign_fail"
                                  ? t.proxyTagDecSign
                                  : t.proxyTagDec}
                            </span>
                          )}
                          {row.host}
                        </span>
                        <span className="col-path" title={row.url}>
                          {row.decryptLabel && (
                            <span
                              className="proxy-decrypt-label-chip mono"
                              title={row.decryptLabel}
                            >
                              {row.decryptLabel}
                            </span>
                          )}
                          {row.path}
                        </span>
                        <span className="col-type" title={row.contentType}>
                          {row.isSse ? "SSE" : row.contentType || "—"}
                        </span>
                        <span className="col-size">{formatBytes(row.resSize)}</span>
                        <span className="col-time proxy-time-cell">
                          {!isInFlight && (
                            <span
                              className={`proxy-time-bar ${durTone}`}
                              style={{ width: `${durPct}%` }}
                              aria-hidden="true"
                            />
                          )}
                          <span className="proxy-time-text">{formatDuration(row)}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div
            className="proxy-split-handle"
            role="separator"
            aria-orientation={splitLayout === "vertical" ? "horizontal" : "vertical"}
            title={t.proxySplitResetTip}
            onMouseDown={handleStartSplitResize}
            onDoubleClick={() => {
              const resetVal =
                splitLayout === "vertical" ? DEFAULT_VERTICAL_SPLIT_RATIO : DEFAULT_SPLIT_RATIO;
              setSplitRatio(resetVal);
              persistPrefs({ splitRatio: resetVal });
            }}
          />

          <div className="proxy-detail-pane">
            <ProxyFlowDetailPane
              detail={detail}
              loading={detailLoading}
              error={detailError}
              attachedSerial={status?.attachedSerial || selectedSerial}
              sectionPrefs={sectionPrefs}
              onUpdateSectionPrefs={handleUpdateSectionPrefs}
              onSaveBody={(opts) => void handleSaveBody(opts)}
              onCopy={handleCopy}
              onAddPassthrough={handleAddPassthrough}
              onJumpToLogcat={handleJumpToLogcat}
              onRepeat={(item) => void handleRepeatFlow(item)}
              onEditReplay={(item) => setReplaySource(item)}
              onMockLocal={handleMockLocalFromFlow}
              onOpenCaGuide={(tab) => setCaModalTab(tab)}
              onClose={selectedFlowId !== null ? () => setSelectedFlowId(null) : undefined}
              t={t}
            />
          </div>
        </div>
      </main>

      {showHostFilterPopover &&
        createPortal(
          <div
            ref={hostFilterPopoverRef}
            role="dialog"
            aria-label={t.proxyHostFilterTitle}
            className="proxy-host-popover"
            style={{ left: hostPopoverPos.left, top: hostPopoverPos.top }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="proxy-host-popover-title">{t.proxyHostFilterTitle}</div>
            <label className="proxy-field-label">
              <span>{t.proxyHostIncludeLabel}</span>
              <textarea
                className="ij-input mono proxy-host-textarea"
                rows={3}
                placeholder="*.example.com"
                value={includeHostsDraft}
                onChange={(e) => setIncludeHostsDraft(e.target.value)}
              />
            </label>
            <label className="proxy-field-label">
              <span>{t.proxyHostExcludeLabel}</span>
              <textarea
                className="ij-input mono proxy-host-textarea"
                rows={3}
                placeholder="*.google.com"
                value={excludeHostsDraft}
                onChange={(e) => setExcludeHostsDraft(e.target.value)}
              />
            </label>
            <div className="proxy-muted proxy-host-hint">{t.proxyHostFilterHint}</div>
            <div className="proxy-host-popover-actions">
              <button
                type="button"
                className="ij-btn"
                onClick={handleClearHostFilterPopover}
              >
                {t.proxyHostFilterClearBtn}
              </button>
              <button
                type="button"
                className="ij-btn primary"
                onClick={handleApplyHostFilterPopover}
              >
                {t.proxyHostFilterApplyBtn}
              </button>
            </div>
          </div>,
          document.body
        )}

      {ctxMenu && (
        <ProxyFlowContextMenu
          row={ctxMenu.row}
          x={ctxMenu.x}
          y={ctxMenu.y}
          attachedSerial={status?.attachedSerial || selectedSerial}
          onCopyUrl={(row) => handleCopy(row.url)}
          onFilterHost={handleIncludeHost}
          onExcludeHost={handleExcludeHost}
          onRepeat={(row) => {
            void resolveFlowDetail(row).then((loaded) => {
              if (loaded) void handleRepeatFlow(loaded);
            });
          }}
          onEditReplay={(row) => {
            void resolveFlowDetail(row).then((loaded) => {
              if (loaded) setReplaySource(loaded);
            });
          }}
          onMockLocal={(row) => {
            void resolveFlowDetail(row).then((loaded) => {
              if (loaded) handleMockLocalFromFlow(loaded);
            });
          }}
          onAddBreakpoint={handleAddBreakpointFromRow}
          onAddDecryptRule={handleAddDecryptRuleFromRow}
          onJumpToLogcat={jumpToLogcatBySummary}
          onAddPassthrough={handleAddPassthrough}
          onClose={handleCloseCtxMenu}
          t={t}
        />
      )}

      <ProxyCaModal
        open={caModalTab !== null}
        initialTab={caModalTab ?? "ca"}
        status={status}
        sslPolicy={sslPolicy}
        serial={selectedSerial}
        initialPackage={launchedPackage}
        deviceCa={deviceCa}
        onDeviceCaChange={setDeviceCa}
        onStatusChange={(next) => {
          syncStatusSnapshot(next);
          setSslPolicy(next.sslPolicy);
        }}
        onSaveSslPolicy={handleSaveSslPolicy}
        onCopy={handleCopy}
        onToast={showToast}
        onClose={() => setCaModalTab(null)}
        t={t}
      />

      <ProxyRulesModal
        open={showRulesModal}
        debugConfig={debugConfig}
        prefillRule={mockPrefill}
        prefillBreakpoint={bpPrefill}
        prefillDecrypt={decryptPrefill}
        onSaveConfig={applyDebugConfig}
        onToast={showToast}
        onClose={() => {
          setShowRulesModal(false);
          setMockPrefill(null);
          setBpPrefill(null);
          setDecryptPrefill(null);
        }}
        t={t}
      />

      <ProxyReplayModal
        open={replaySource !== null}
        source={replaySource}
        onReplayed={(newFlowId) => {
          showToast(t.proxyReplaySentToast(newFlowId));
          setSelectedFlowId(newFlowId);
          void refreshFlowList();
        }}
        onToast={showToast}
        onClose={() => setReplaySource(null)}
        t={t}
      />

      <ProxyBreakpointModal
        open={showBpModal}
        hits={pendingBreakpoints}
        onResolve={handleResolveBreakpoint}
        onToast={showToast}
        onClose={() => setShowBpModal(false)}
        t={t}
      />
    </ToolWindowShell>
  );
};

export default NetworkProxyApp;
