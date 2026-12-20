/**
 * 单个 Logcat 日志窗格组件（LogcatPane）
 *
 * 每个分屏窗格独立管理一条设备或离线日志流，核心职责包括：
 * 1. 顶部栏：设备选择器（支持在线 ADB 设备与离线 `.logcat`/`.json` 文件）、Wi-Fi ADB 入口、快捷包名别名芯片（mine 等）、查询过滤栏（`QueryBar`）与关闭分屏按钮；
 * 2. 左侧工具栏：清空、暂停/恢复、重启日志流、滚动到底部、上/下异常堆栈跳转、崩溃/ANR 汇总抽屉开关、软换行、列格式预设、向右/向下分屏、设备截图/录屏及导入导出；
 * 3. 状态横幅与查找：Cmd+F 页内查找栏、查询语法错误提示、USB 未授权/离线警告、流重连状态提示（`streamStatus`）；
 * 4. 查询同步与事件联动：采用单飞合并（single-flight coalescing）防抖/节流机制调用 `sync_pane_query`，并联动 `LogViewport` 与非模态 `CrashSummaryDrawer` 以及多窗格时间轴同步。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Bookmark, BookmarkX, ChevronDown, ChevronUp, Crosshair, FileText, Loader2, SlidersHorizontal, Wifi, X } from "lucide-react";
import {
  applyQuickLevelQuery,
  detectActiveQuickLevel,
  setPackageFilterQuery,
  togglePackageAliasQuery,
} from "../utils/querySyntax";
import {
  AppSettings,
  AutocompleteSuggestions,
  COMPACT_FORMATTING,
  CrashSummaryItem,
  DeviceInfo,
  FilterHistoryItem,
  FoldRule,
  FormattingOptions,
  HighlightRule,
  LogColorScheme,
  LogEntry,
  PackageAliases,
  PaneState,
  QueryEvalResult,
  SelectionInfo,
  STANDARD_FORMATTING,
} from "../types";
import { I18nMessages } from "../i18n";
import {
  ClearIcon,
  CrashSummaryIcon,
  ExportImportIcon,
  FormattingIcon,
  NextStackIcon,
  PauseIcon,
  PrevStackIcon,
  RecordIcon,
  RestartIcon,
  ResumeIcon,
  ScreenshotIcon,
  ScrollEndIcon,
  SoftWrapIcon,
  SplitDownIcon,
  SplitRightIcon,
} from "./Icons";
import { LogViewport } from "./LogViewport";
import { QueryBar } from "./QueryBar";
import { CrashSummaryDrawer } from "./CrashSummaryDrawer";
import { LogDetailDrawer } from "./LogDetailDrawer";
import { BottomToolTab, BottomToolWindow } from "./BottomToolWindow";
import { DeviceSelector } from "./DeviceSelector";

/** LogcatPane 组件属性 */
interface LogcatPaneProps {
  /** 当前语言的国际化文案表 */
  t: I18nMessages;
  /** 当前窗格的持久化状态（设备、查询语句、暂停状态、列格式化、查找栏状态等） */
  pane: PaneState;
  /** 全局别名配置同步版本号，用于触发重新向后端评估查询 */
  aliasesSyncedTick: number;
  /** 当前窗格是否处于焦点激活态（决定是否向外广播时间轴锚点以及显示聚焦边框） */
  isFocused: boolean;
  /** 是否允许关闭当前分屏（仅当存在多个分屏窗格时为 true） */
  canCloseSplit: boolean;
  /** 当前已连接设备及已导入离线文件的列表 */
  devices: DeviceInfo[];
  /** 全局应用设置（字号、ADB 缓冲区、外部编辑器、清空策略等） */
  settings: AppSettings;
  /** 当前主题的日志级别配色方案 */
  colors: LogColorScheme;
  /** 全局包名别名映射（如 `mine -> com.example.app`） */
  aliases: PackageAliases;
  /** 查询过滤历史与收藏记录 */
  history: FilterHistoryItem[];
  /** 全局日志折叠规则列表 */
  foldRules: FoldRule[];
  /** 全局关键词高亮规则列表 */
  highlightRules?: HighlightRule[];
  /** 向父组件上报当前窗格选区统计与时间差 */
  onSelectionInfoChange?: (paneId: string, info: SelectionInfo | null) => void;
  /** 向父组件上报当前窗格录屏秒数（未录制时为 null） */
  onRecordingStatusChange?: (paneId: string, elapsedSec: number | null) => void;
  /** 当前 ADB 是否已探测就绪 */
  adbReady?: boolean;
  /** 打开全局设置弹窗回调 */
  onOpenSettings?: () => void;
  /** 点击或交互当前窗格时设为焦点的回调 */
  onFocus: () => void;
  /** 更新当前窗格部分状态的回调 */
  onUpdatePane: (patch: Partial<PaneState>) => void;
  /** 向右（horizontal）或向下（vertical）拆分新窗格的回调 */
  onSplit: (direction: "horizontal" | "vertical") => void;
  /** 关闭当前窗格回调 */
  onClosePane: () => void;
  /** 打开“自定义视图列显示”弹窗回调 */
  onOpenModifyViews: () => void;
  /** 打开包名别名配置弹窗回调 */
  onOpenAliasesModal: () => void;
  /** 打开无线调试（Wi-Fi ADB）配对/连接弹窗回调 */
  onOpenWifiModal: () => void;
  /** 打开设备截图预览弹窗回调 */
  onOpenScreenshot: (dataUrl: string, model: string) => void;
  /** 打开 JSON 负载格式化预览弹窗回调 */
  onOpenJsonModal: (jsonText: string) => void;
  /** 打开 R8/ProGuard Retrace 反混淆弹窗回调 */
  onOpenRetraceModal: (text: string) => void;
  /** 保存查询到历史或切换收藏状态回调 */
  onSaveHistory: (query: string, toggleStar?: boolean) => void;
  /** 切换指定历史项收藏状态回调 */
  onToggleStarHistory: (id: string) => void;
  /** 删除指定查询历史回调 */
  onDeleteHistory: (id: string) => void;
  /** 右键绑定某包名到指定别名的回调 */
  onBindPackageToAlias: (alias: string, pkg: string) => void;
  /** 新增折叠规则回调 */
  onAddFoldRule: (rule: FoldRule) => void;
  /** 导入离线日志或文件后通知父组件注册虚拟设备并可选填充默认过滤条件 */
  onImportedFileDevice: (serial: string, filterHint?: string | null) => void;
  /** 移除离线日志设备回调（负责同步复位所有引用该设备的窗格） */
  onRemoveOfflineDevice?: (serial: string) => Promise<void> | void;
  /** 手动刷新在线设备列表（用于未授权/离线横幅重试按钮） */
  onRefreshDevices?: () => Promise<DeviceInfo[]> | void;
  /** 向主界面状态栏上报当前窗格的缓冲区统计信息与流标识 */
  onReportStats: (paneId: string, evalRes: QueryEvalResult, streamKey: string) => void;
  /** 更新全局可用包名补全列表回调 */
  onSuggestionsUpdated: (pkgs: string[]) => void;
  /** 是否开启多窗格时间轴联动同步 */
  timelineSyncEnabled?: boolean;
  /** 来自其他窗格的时间轴同步跳转目标（通过 `nonce` 识别新请求） */
  timelineSyncTarget?: {
    sourcePaneId: string;
    timestampSec: number;
    timestampNanos: number;
    nonce: number;
  } | null;
  /** 当前窗格滚动或点击时向外发送时间轴锚点的回调 */
  onEmitTimelineAnchor?: (timestampSec: number, timestampNanos: number) => void;
}

/** 单个 Logcat 分屏窗格容器组件 */

export const LogcatPane: React.FC<LogcatPaneProps> = React.memo(({
  t,
  pane,
  aliasesSyncedTick,
  isFocused,
  canCloseSplit,
  devices,
  settings,
  colors,
  aliases,
  history,
  foldRules,
  highlightRules = [],
  onSelectionInfoChange,
  onRecordingStatusChange,
  adbReady = true,
  onOpenSettings,
  onFocus,
  onUpdatePane,
  onSplit,
  onClosePane,
  onOpenModifyViews,
  onOpenAliasesModal,
  onOpenWifiModal,
  onOpenScreenshot,
  onOpenJsonModal,
  onOpenRetraceModal,
  onSaveHistory,
  onToggleStarHistory,
  onDeleteHistory,
  onBindPackageToAlias,
  onAddFoldRule,
  onImportedFileDevice,
  onRemoveOfflineDevice,
  onRefreshDevices,
  onReportStats,
  onSuggestionsUpdated,
  timelineSyncEnabled = false,
  timelineSyncTarget = null,
  onEmitTimelineAnchor,
}) => {
  /** 当前绑定的后端日志流唯一键（在线设备由 start_device_stream 返回，离线文件直接使用 offline:// 标识） */
  const [streamKey, setStreamKey] = useState("");
  /** 最近一次后端查询评估结果（包含过滤行数、尾部热数据、前部淘汰偏移、标记点与异常堆栈索引） */
  const [evalRes, setEvalRes] = useState<QueryEvalResult>({
    totalBuffered: 0,
    filteredCount: 0,
    firstEntryId: 0,
    frontEvicted: 0,
    tailStartIndex: 0,
    tailEntries: [],
    errorCount: 0,
    warnCount: 0,
    crashCount: 0,
    bufferBytes: 0,
    markers: [],
    stacktraceIndices: [],
  });
  /** 每次查询评估完成后递增的版本号，驱动视口更新缓存并触发关联面板刷新 */
  const [evalVersion, setEvalVersion] = useState(0);
  /** 查询栏自动补全候选词（Tag / 包名 / 进程名） */
  const [suggestions, setSuggestions] = useState<AutocompleteSuggestions>({
    tags: [],
    packages: [],
    processes: [],
  });
  /** 传递给 LogViewport 的目标行跳转请求 */
  const [scrollToReq, setScrollToReq] = useState<{
    index: number;
    nonce: number;
    alignEnd?: boolean;
  } | null>(null);
  /** 上滑浏览或暂停期间新到达的未读日志条数（用于悬浮「回到底部 / N 条新日志」胶囊） */
  const [unreadCount, setUnreadCount] = useState(0);
  /** 页内查找命中的所有过滤行索引及当前高亮游标位置 */
  const [findHits, setFindHits] = useState<number[]>([]);
  const [activeFindPos, setActiveFindPos] = useState(-1);
  const [findError, setFindError] = useState<string | null>(null);
  const lastFindSpecRef = useRef("");
  const [showFmtMenu, setShowFmtMenu] = useState(false);
  const [fmtMenuPos, setFmtMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [showIoMenu, setShowIoMenu] = useState(false);
  const [ioMenuPos, setIoMenuPos] = useState<{ left: number; top: number } | null>(null);
  const fmtMenuWrapRef = useRef<HTMLDivElement>(null);
  const ioMenuWrapRef = useRef<HTMLDivElement>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [isStoppingRecord, setIsStoppingRecord] = useState(false);
  const [isTakingScreenshot, setIsTakingScreenshot] = useState(false);
  const recordingSerialRef = useRef<string | null>(null);
  const [recordElapsedSec, setRecordElapsedSec] = useState(0);
  const [recordLimitWarned, setRecordLimitWarned] = useState(false);
  const [bookmarkedIds, setBookmarkedIds] = useState<number[]>([]);
  const [bookmarkIndices, setBookmarkIndices] = useState<number[]>([]);
  const [bookmarkCursor, setBookmarkCursor] = useState(-1);
  const [selectedEntry, setSelectedEntry] = useState<LogEntry | null>(null);
  const [paneToast, setPaneToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  /** 展示窗格级 Toast 提示，4 秒后自动消失，并清理上一次残留定时器 */
  const showPaneToast = (msg: string) => {
    setPaneToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setPaneToast(null), 4000);
  };
  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    },
    []
  );
  /** 上/下异常堆栈跳转的当前游标下标 */
  const [stackCursor, setStackCursor] = useState(-1);
  /** 底部统一 Tool Window 当前激活 Tab（crash / detail / null）与可拖拽高度 */
  const [bottomTab, setBottomTab] = useState<BottomToolTab | null>(null);
  const [bottomHeight, setBottomHeight] = useState(230);
  const [crashItems, setCrashItems] = useState<CrashSummaryItem[]>([]);
  /** 后端 ADB 读取器上报的非正常流连接状态（重连中或错误），正常流式传输时置为 null */
  const [streamStatus, setStreamStatus] = useState<{
    state: string;
    message?: string | null;
    attempt: number;
  } | null>(null);
  /** 用户在视口中手动点开展开的折叠分组首行 ID 集合 */
  const [expandedFoldIds, setExpandedFoldIds] = useState<number[]>([]);
  /** 重启日志流时递增以强制重置 LogViewport 缓存（streamKey 不变时防止残留旧行） */
  const [restartNonce, setRestartNonce] = useState(0);
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const findInputRef = useRef<HTMLInputElement>(null);
  const syncTimerRef = useRef<number | null>(null);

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

  const selectedDevice = useMemo(
    () => devices.find((d) => d.serial === pane.deviceSerial),
    [devices, pane.deviceSerial]
  );
  const isOfflineFile = Boolean(selectedDevice?.isOfflineFile);
  const isLiveDeviceOnline = Boolean(
    selectedDevice && !selectedDevice.isOfflineFile && selectedDevice.state === "device"
  );
  const hasActiveStream = isLiveDeviceOnline || (isOfflineFile && Boolean(streamKey));

  // 若当前未选中设备或已保存设备已断开/移除，自动回退选中首个在线设备（其次列表首项）；无设备时复位离线引用
  useEffect(() => {
    if (devices.length === 0) {
      if (pane.deviceSerial && pane.deviceSerial.startsWith("offline://")) {
        onUpdatePane({
          deviceSerial: "",
          minEntryId: 0,
          isPaused: false,
          pausedMaxId: null,
        });
      }
      return;
    }
    const stillExists =
      pane.deviceSerial && devices.some((d) => d.serial === pane.deviceSerial);
    if (!stillExists) {
      const preferred = devices.find((d) => d.state === "device") || devices[0];
      onUpdatePane({
        deviceSerial: preferred.serial,
        minEntryId: 0,
        isPaused: false,
        pausedMaxId: null,
      });
    }
  }, [devices, pane.deviceSerial]);

  // 主动中止当前录屏会话并清理设备端临时 MP4 与 show_touches 开关
  const abortActiveRecording = useCallback(() => {
    const recSerial = recordingSerialRef.current;
    if (!recSerial) return;
    recordingSerialRef.current = null;
    setIsRecording(false);
    invoke("stop_screen_record", { serial: recSerial, savePath: null }).catch(() => {});
  }, []);

  // 窗格卸载或录屏设备掉线/切换时自动停录清理，防止泄漏
  useEffect(() => {
    if (
      recordingSerialRef.current &&
      (!isLiveDeviceOnline || pane.deviceSerial !== recordingSerialRef.current)
    ) {
      abortActiveRecording();
    }
  }, [isLiveDeviceOnline, pane.deviceSerial, abortActiveRecording]);

  useEffect(() => {
    return () => {
      const recSerial = recordingSerialRef.current;
      if (recSerial) {
        recordingSerialRef.current = null;
        invoke("stop_screen_record", { serial: recSerial, savePath: null }).catch(() => {});
      }
    };
  }, []);

  // 录屏期间每秒更新计时器，并在接近 Android 默认 3 分钟上限（165s）时给出温和提醒
  useEffect(() => {
    if (!isRecording) {
      setRecordElapsedSec(0);
      setRecordLimitWarned(false);
      return;
    }
    const timer = window.setInterval(() => {
      setRecordElapsedSec((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isRecording]);

  useEffect(() => {
    if (isRecording && recordElapsedSec >= 165 && !recordLimitWarned) {
      setRecordLimitWarned(true);
      showPaneToast(t.recordNearLimit);
    }
  }, [isRecording, recordElapsedSec, recordLimitWarned, t]);

  useEffect(() => {
    if (onRecordingStatusChange) {
      onRecordingStatusChange(pane.id, isRecording ? recordElapsedSec : null);
    }
  }, [isRecording, recordElapsedSec, pane.id, onRecordingStatusChange]);

  const formatRecordTimer = (sec: number) => {
    const mm = String(Math.floor(sec / 60)).padStart(2, "0");
    const ss = String(sec % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  };

  /** 当选中设备或 ADB 日志缓冲区配置变化时，启动或复用对应设备的后端日志流并重置折叠展开态 */
  useEffect(() => {
    setExpandedFoldIds([]);
    setBookmarkedIds([]);
    setSelectedEntry(null);
    if (!pane.deviceSerial) {
      setStreamKey("");
      setEvalRes({
        totalBuffered: 0,
        filteredCount: 0,
        firstEntryId: 0,
        frontEvicted: 0,
        tailStartIndex: 0,
        tailEntries: [],
        errorCount: 0,
        warnCount: 0,
        crashCount: 0,
        bufferBytes: 0,
        markers: [],
        stacktraceIndices: [],
      });
      setEvalVersion((v) => v + 1);
      setCrashItems([]);
      setFindHits([]);
      setBookmarkIndices([]);
      return;
    }
    if (pane.deviceSerial.startsWith("offline://")) {
      // 离线导入文件无需启动 ADB 采集线程，直接将虚拟标识作为 streamKey
      setStreamKey(pane.deviceSerial);
      return;
    }
    const dev = devices.find((d) => d.serial === pane.deviceSerial);
    if (dev && dev.state !== "device") {
      return;
    }
    let cancelled = false;
    invoke<string>("start_device_stream", {
      serial: pane.deviceSerial,
      buffers: settings.buffers,
    })
      .then((key) => {
        if (!cancelled) setStreamKey(key);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pane.deviceSerial, settings.buffers.join(","), selectedDevice?.state]);

  // 监听后端流读取器推送的 ADB 连接状态（如正在重连 / 异常报错），用于在窗格顶部显示提示横幅
  useEffect(() => {
    setStreamStatus(null);
    if (!streamKey || streamKey.startsWith("offline://")) return;
    const unlistenPromise = listen<{
      streamKey: string;
      state: string;
      message?: string | null;
      attempt: number;
    }>("stream-status", (ev) => {
      if (ev.payload.streamKey !== streamKey) return;
      const { state, message, attempt } = ev.payload;
      if (state === "streaming" || state === "connecting") {
        setStreamStatus(null);
      } else {
        setStreamStatus({ state, message, attempt });
      }
    });
    return () => {
      unlistenPromise.then((fn) => fn()).catch(() => {});
    };
  }, [streamKey]);

  /** 单飞合并控制标志：避免高吞吐日志下同时并发多个 sync_pane_query 请求 */
  const syncInflightRef = useRef(false);
  /** 若在请求进行期间又有新变化或新日志到达，记为脏标记以便结束后补跑一次 */
  const syncDirtyRef = useRef(false);
  const lastSyncAtRef = useRef(0);
  const syncSeqRef = useRef(0);
  const syncRetryTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const runSyncRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (syncRetryTimerRef.current !== null) {
        window.clearTimeout(syncRetryTimerRef.current);
        syncRetryTimerRef.current = null;
      }
    };
  }, []);
  useEffect(() => {
    syncSeqRef.current += 1;
  }, [streamKey]);

  /** 向后端同步当前窗格的查询条件与折叠配置，获取最新评估结果与尾部热数据 */
  const runSync = useCallback(async () => {
    if (!streamKey) return;
    if (syncInflightRef.current) {
      syncDirtyRef.current = true;
      return;
    }
    syncInflightRef.current = true;
    lastSyncAtRef.current = Date.now();
    const seq = ++syncSeqRef.current;
    try {
      const res = await invoke<QueryEvalResult>("sync_pane_query", {
        paneId: pane.id,
        streamKey,
        query: pane.query,
        caseSensitive: pane.caseSensitive,
        minEntryId: pane.minEntryId,
        maxEntryId: pane.isPaused ? pane.pausedMaxId ?? null : null,
        foldRules,
        expandedFoldIds,
      });
      // 若期间切换了流或已发起更新的同步请求，丢弃过期响应防止跨设备覆盖
      if (!mountedRef.current || seq !== syncSeqRef.current) return;
      setEvalRes(res);
      setEvalVersion((v) => v + 1);
      onReportStats(pane.id, res, streamKey);
      const evicted = res.frontEvicted ?? 0;
      const prev = prevFilteredRef.current;
      const currentResetKey = cacheResetKeyRef.current;
      if (
        prev.resetKey === currentResetKey &&
        evicted <= 1_000_000_000 &&
        !autoScrollRef.current &&
        !isPausedRef.current
      ) {
        const delta = Math.max(0, res.filteredCount - prev.count + evicted);
        if (delta > 0) {
          setUnreadCount((c) => c + delta);
        }
      }
      prevFilteredRef.current = { count: res.filteredCount, resetKey: currentResetKey };
    } catch {
      // 忽略瞬时通信错误，等待下次流更新或防抖重算恢复
    } finally {
      syncInflightRef.current = false;
      if (syncDirtyRef.current && mountedRef.current) {
        syncDirtyRef.current = false;
        // 保证两次同步至少间隔 110ms（最小退避 20ms），并通过 runSyncRef 调用最新闭包
        const elapsed = Date.now() - lastSyncAtRef.current;
        const delay = Math.max(20, 110 - elapsed);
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

  // 查询语句、过滤选项、折叠规则或别名变更时，进行 50ms 防抖同步
  useEffect(() => {
    if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    syncTimerRef.current = window.setTimeout(() => {
      runSyncRef.current();
    }, 50);
    return () => {
      if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    };
  }, [runSync, aliases, aliasesSyncedTick]);

  // 监听后端流增量更新事件（stream-updated）：仅依赖 [streamKey]，通过 refs 读取最新回调避免输入时反复重绑 IPC
  useEffect(() => {
    if (!streamKey) return;
    let disposed = false;
    let timer: number | null = null;
    const unlistenPromise = listen<{ streamKey: string; totalBuffered?: number }>(
      "stream-updated",
      (ev) => {
        if (disposed || ev.payload.streamKey !== streamKey) return;
        if (isPausedRef.current) {
          const tb = ev.payload.totalBuffered;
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
      }
    );
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      unlistenPromise.then((fn) => fn()).catch(() => {});
    };
  }, [streamKey]);

  // 当查询包含 age: 时间窗过滤且未暂停时，每秒驱动一次重算，确保日志静默时过期条目也会自动移出视图
  const hasAgeFilter = useMemo(
    () => /(?:^|[\s(|&-])age:/i.test(pane.query),
    [pane.query]
  );
  useEffect(() => {
    if (!streamKey || !hasAgeFilter || pane.isPaused) return;
    const timer = window.setInterval(() => {
      runSync();
    }, 1000);
    return () => window.clearInterval(timer);
  }, [streamKey, hasAgeFilter, pane.isPaused, runSync]);

  // 点击外部区域时自动关闭工具栏的格式化 / 导入导出菜单
  useEffect(() => {
    if (!showFmtMenu && !showIoMenu) return;
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (showFmtMenu && fmtMenuWrapRef.current && !fmtMenuWrapRef.current.contains(target)) {
        setShowFmtMenu(false);
      }
      if (showIoMenu && ioMenuWrapRef.current && !ioMenuWrapRef.current.contains(target)) {
        setShowIoMenu(false);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    return () => document.removeEventListener("mousedown", onDocDown);
  }, [showFmtMenu, showIoMenu]);

  // 实时流定时（每 3.5 秒）拉取当前流的 Tag/包名/进程名自动补全候选词；静态离线文件仅拉取一次
  useEffect(() => {
    if (!streamKey) return;
    let cancelled = false;
    const fetchSug = () => {
      invoke<AutocompleteSuggestions>("get_autocomplete_suggestions", { streamKey })
        .then((sug) => {
          if (cancelled) return;
          setSuggestions(sug);
          onSuggestionsUpdated(sug.packages);
        })
        .catch(() => {});
    };
    fetchSug();
    if (streamKey.startsWith("offline://")) {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(fetchSug, 3500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [streamKey]);

  // 执行页内查找（Cmd/Ctrl+F）：仅在查找参数本身变化时重置光标并跳至首条匹配；
  // 实时日志（evalVersion）刷新时仅更新命中数与钳制游标，避免不断抢占用户滚动位置。
  useEffect(() => {
    if (!pane.findOpen || !pane.findQuery || !streamKey) {
      lastFindSpecRef.current = "";
      setFindHits([]);
      setActiveFindPos(-1);
      setFindError(null);
      return;
    }
    let cancelled = false;
    const spec = `${streamKey}|${pane.findQuery}|${pane.findRegex}|${pane.findCaseSensitive}`;
    const specChanged = spec !== lastFindSpecRef.current;
    const timer = window.setTimeout(() => {
      invoke<number[]>("find_in_pane", {
        paneId: pane.id,
        streamKey,
        pattern: pane.findQuery,
        isRegex: pane.findRegex,
        caseSensitive: pane.findCaseSensitive,
      })
        .then((hits) => {
          if (cancelled) return;
          setFindError(null);
          setFindHits(hits);
          if (specChanged) {
            lastFindSpecRef.current = spec;
            setActiveFindPos(hits.length > 0 ? 0 : -1);
            if (hits.length > 0) {
              setScrollToReq({ index: hits[0], nonce: Date.now() });
            }
          } else {
            setActiveFindPos((pos) => {
              if (hits.length === 0) return -1;
              if (pos < 0) return 0;
              return Math.min(pos, hits.length - 1);
            });
          }
        })
        .catch((err) => {
          if (cancelled) return;
          setFindHits([]);
          setActiveFindPos(-1);
          setFindError(String(err));
        });
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    pane.findOpen,
    pane.findQuery,
    pane.findRegex,
    pane.findCaseSensitive,
    evalVersion,
    streamKey,
  ]);

  // 打开页内查找栏时自动将焦点移入输入框；重复按 Cmd/Ctrl+F 时重新聚焦并全选
  useEffect(() => {
    if (pane.findOpen) {
      setTimeout(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      }, 30);
    }
  }, [pane.findOpen]);

  useEffect(() => {
    const onFocusFind = (ev: Event) => {
      if ((ev as CustomEvent<string>).detail === pane.id) {
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      }
    };
    window.addEventListener("logcat-focus-find", onFocusFind);
    return () => window.removeEventListener("logcat-focus-find", onFocusFind);
  }, [pane.id]);

  /** 在页内查找命中列表中循环跳转（delta 为 +1 下一个或 -1 上一个） */
  const jumpFindHit = (delta: number) => {
    if (findHits.length === 0) return;
    const nextPos = (activeFindPos + delta + findHits.length) % findHits.length;
    setActiveFindPos(nextPos);
    setScrollToReq({ index: findHits[nextPos], nonce: Date.now() });
  };

  // 汇总面板打开时仅在崩溃数量、过滤条件或淘汰发生（leading+trailing 500ms 节流）时刷新崩溃/ANR 列表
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
  const crashRefreshKey = `${bottomTab}|${streamKey}|${pane.id}|${cacheResetKey}|${evalRes.crashCount}|${evictTick}`;
  useEffect(() => {
    if (bottomTab !== "crash" || !streamKey) {
      if (!streamKey) setCrashItems([]);
      return;
    }
    let cancelled = false;
    invoke<CrashSummaryItem[]>("get_pane_crashes", {
      paneId: pane.id,
      streamKey,
    })
      .then((list) => {
        if (!cancelled) setCrashItems(list);
      })
      .catch(() => {
        if (!cancelled) setCrashItems([]);
      });
    return () => {
      cancelled = true;
    };
  }, [crashRefreshKey]);

  /** 在当前过滤结果中通过后端全量缓存循环跳转到上一条或下一条异常堆栈首行 */
  const jumpStackTrace = async (delta: number) => {
    if (!streamKey) return;
    try {
      const nextIdx = await invoke<number | null>("find_next_stacktrace", {
        paneId: pane.id,
        fromIndex: stackCursor,
        delta,
      });
      if (nextIdx !== null && nextIdx !== undefined) {
        setStackCursor(nextIdx);
        setScrollToReq({ index: nextIdx, nonce: Date.now() });
      }
    } catch {
      // 回退到局部缓存的 stacktraceIndices
      const list = evalRes.stacktraceIndices;
      if (list.length === 0) return;
      const idx =
        delta >= 0
          ? list.find((i) => i > stackCursor) ?? list[0]
          : [...list].reverse().find((i) => i < stackCursor) ?? list[list.length - 1];
      setStackCursor(idx);
      setScrollToReq({ index: idx, nonce: Date.now() });
    }
  };

  /** 一键跳回最新日志：清零未读计数、恢复自动滚底（若已暂停则同步恢复接收）并滚动至末尾 */
  const handleJumpToLatest = useCallback(() => {
    setUnreadCount(0);
    prevPausedTotalRef.current = null;
    onUpdatePane({
      autoScroll: true,
      ...(pane.isPaused ? { isPaused: false, pausedMaxId: null } : {}),
    });
    if (evalRes.filteredCount > 0) {
      setScrollToReq({
        index: evalRes.filteredCount - 1,
        nonce: Date.now(),
        alignEnd: true,
      });
    }
  }, [onUpdatePane, pane.isPaused, evalRes.filteredCount]);

  /** 清空当前窗格视图（同时根据全局设置决定是否执行 `adb logcat -c` 清除设备端环形日志） */
  const handleClear = useCallback(async () => {
    if (!streamKey || !isLiveDeviceOnline) return;
    // 提前递增请求序号，丢弃清屏前已发出的在途 sync_pane_query 响应
    syncSeqRef.current += 1;
    setUnreadCount(0);
    prevPausedTotalRef.current = null;
    // 立即乐观清零前端视图状态，未清设备端缓存时保留 totalBuffered 与 bufferBytes
    setEvalRes((prev) => ({
      totalBuffered: settings.clearDeviceOnClear ? 0 : prev.totalBuffered,
      filteredCount: 0,
      firstEntryId: 0,
      frontEvicted: 0,
      tailStartIndex: 0,
      tailEntries: [],
      errorCount: 0,
      warnCount: 0,
      crashCount: 0,
      bufferBytes: settings.clearDeviceOnClear ? 0 : prev.bufferBytes,
      markers: [],
      stacktraceIndices: [],
      queryError: prev.queryError,
      queryName: prev.queryName,
    }));
    setEvalVersion((v) => v + 1);
    try {
      const nextId = await invoke<number>("clear_stream_buffer", {
        paneId: pane.id,
        streamKey,
        clearDevice: settings.clearDeviceOnClear,
      });
      // 将 minEntryId 推进至后端返回的基准 ID，实现“仅隐藏清空前的旧日志”
      onUpdatePane({
        minEntryId: nextId,
        pausedMaxId: null,
        isPaused: false,
        autoScroll: true,
      });
    } catch (e) {
      showPaneToast(t.toastActionFailed(`${t.errPrefixClear}: ${e}`));
    }
  }, [streamKey, isLiveDeviceOnline, pane.id, settings.clearDeviceOnClear, onUpdatePane, t]);

  // 响应应用级全局快捷键派发的清屏事件（仅当目标 paneId 匹配当前窗格时执行）
  useEffect(() => {
    const onClearEv = (ev: Event) => {
      const detail = (ev as CustomEvent<string>).detail;
      if (detail === pane.id) {
        handleClear();
      }
    };
    window.addEventListener("logcat-clear-pane", onClearEv);
    return () => window.removeEventListener("logcat-clear-pane", onClearEv);
  }, [pane.id, handleClear]);

  // 监听来自其他分屏窗格的时间轴同步广播，查找最接近目标时间戳的日志行并滚动居中
  useEffect(() => {
    if (!timelineSyncTarget || !streamKey) return;
    // 跳过自己发出的同步事件，防止自身重复滚动
    if (timelineSyncTarget.sourcePaneId === pane.id) return;
    let cancelled = false;
    invoke<number | null>("find_index_by_timestamp", {
      paneId: pane.id,
      streamKey,
      targetSec: timelineSyncTarget.timestampSec,
      targetNanos: timelineSyncTarget.timestampNanos,
    })
      .then((idx) => {
        if (cancelled || idx === null || idx === undefined) return;
        setScrollToReq({ index: idx, nonce: timelineSyncTarget.nonce });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [timelineSyncTarget, pane.id, streamKey]);

  /** 切换暂停/恢复显示：暂停时锁定当前最新 entryId 为上限，后台流仍持续采集不丢日志 */
  const handleTogglePause = async () => {
    if (!pane.isPaused) {
      try {
        const latest = streamKey
          ? await invoke<number>("get_latest_entry_id", { streamKey })
          : 0;
        onUpdatePane({ isPaused: true, pausedMaxId: latest, autoScroll: false });
      } catch (e) {
        showPaneToast(t.toastActionFailed(`${t.errPrefixPause}: ${e}`));
      }
    } else {
      onUpdatePane({ isPaused: false, pausedMaxId: null });
    }
  };

  /** 重启当前设备的后端日志采集流，并重置窗格评估状态与游标 */
  const handleRestart = async () => {
    if (!isLiveDeviceOnline || !pane.deviceSerial) return;
    // 提前递增请求序号并强制更新 restartNonce，避免重启前旧同步覆盖及缓存残留“幽灵行”
    syncSeqRef.current += 1;
    setUnreadCount(0);
    prevPausedTotalRef.current = null;
    setEvalRes({
      totalBuffered: 0,
      filteredCount: 0,
      firstEntryId: 0,
      frontEvicted: 0,
      tailStartIndex: 0,
      tailEntries: [],
      errorCount: 0,
      warnCount: 0,
      crashCount: 0,
      bufferBytes: 0,
      markers: [],
      stacktraceIndices: [],
    });
    setEvalVersion((v) => v + 1);
    setRestartNonce((n) => n + 1);
    onUpdatePane({
      minEntryId: 0,
      pausedMaxId: null,
      isPaused: false,
      autoScroll: true,
    });
    try {
      const key = await invoke<string>("restart_device_stream", {
        serial: pane.deviceSerial,
        buffers: settings.buffers,
      });
      setStreamKey(key);
      window.setTimeout(() => {
        runSyncRef.current();
      }, 60);
    } catch (e) {
      showPaneToast(t.toastActionFailed(`${t.errPrefixRestart}: ${e}`));
    }
  };

  /** 抓取当前在线设备屏幕截图并打开预览弹窗（带防连点加载态） */
  const handleScreenshot = async () => {
    if (!isLiveDeviceOnline || !pane.deviceSerial || isTakingScreenshot) return;
    setIsTakingScreenshot(true);
    try {
      const dataUrl = await invoke<string>("take_device_screenshot", {
        serial: pane.deviceSerial,
      });
      onOpenScreenshot(dataUrl, selectedDevice?.model || pane.deviceSerial);
    } catch (e) {
      showPaneToast(t.toastActionFailed(`${t.errPrefixScreenshot}: ${e}`));
    } finally {
      setIsTakingScreenshot(false);
    }
  };

  /** 开始或停止设备屏幕录制：停止时先终止设备端 screenrecord 并还原触摸点，再弹保存对话框 */
  const handleToggleRecord = async () => {
    if (isStoppingRecord) return;
    if (!isRecording) {
      if (!isLiveDeviceOnline || !pane.deviceSerial) return;
      try {
        await invoke("start_screen_record", {
          serial: pane.deviceSerial,
          size: settings.recordSize?.trim() || null,
          bitRate: settings.recordBitRateMb ? settings.recordBitRateMb * 1_000_000 : null,
          showTouches: Boolean(settings.recordShowTouches),
        });
        recordingSerialRef.current = pane.deviceSerial;
        setIsRecording(true);
      } catch (e) {
        showPaneToast(t.toastActionFailed(`${t.errPrefixScreenrecord}: ${e}`));
      }
    } else {
      const serial = recordingSerialRef.current || pane.deviceSerial;
      recordingSerialRef.current = null;
      setIsRecording(false);
      setIsStoppingRecord(true);
      let savePath: string | null = null;
      try {
        await invoke("finish_screen_record", { serial });
        savePath = await saveDialog({
          defaultPath: `recording-${Date.now()}.mp4`,
          filters: [{ name: "MP4 Video", extensions: ["mp4"] }],
        });
        await invoke("stop_screen_record", {
          serial,
          savePath: savePath || null,
        });
        if (savePath) {
          showPaneToast(t.toastRecordingSaved);
        }
      } catch (e) {
        await invoke("stop_screen_record", { serial, savePath: null }).catch(() => {});
        showPaneToast(t.toastActionFailed(`${t.errPrefixSaveRecording}: ${e}`));
      } finally {
        setIsStoppingRecord(false);
      }
    }
  };

  /** 将当前窗格过滤后的日志导出为 Android Studio `.logcat` 格式或纯文本 `.txt` 文件 */
  const handleExport = async (format: "logcat" | "txt") => {
    setShowIoMenu(false);
    if (!streamKey) return;
    const ext = format === "logcat" ? "logcat" : "txt";
    const filePath = await saveDialog({
      defaultPath: `logcat-${Date.now()}.${ext}`,
      filters: [
        {
          name: format === "logcat" ? "Android Studio Logcat" : "Plain Text",
          extensions: [ext],
        },
      ],
    });
    if (!filePath) return;
    try {
      const count = await invoke<number>("export_pane_logs", {
        paneId: pane.id,
        streamKey,
        filePath,
        format,
        device: selectedDevice || null,
      });
      showPaneToast(t.toastExportedLines(count));
    } catch (e) {
      showPaneToast(t.toastActionFailed(`${t.errPrefixExport}: ${e}`));
    }
  };

  /** 导入外部 `.logcat` / `.json` / `.txt` / `.log` 日志文件作为离线设备流并切换当前窗格 */
  const handleImport = useCallback(async () => {
    setShowIoMenu(false);
    const picked = await openDialog({
      multiple: false,
      filters: [{ name: "Logcat Files", extensions: ["logcat", "json", "txt", "log"] }],
    });
    if (typeof picked !== "string") return;
    try {
      const [, serial, filterHint] = await invoke<[DeviceInfo, string, string | null]>(
        "import_logcat_file",
        { filePath: picked }
      );
      onImportedFileDevice(serial, filterHint);
    } catch (e) {
      showPaneToast(t.toastActionFailed(`${t.errPrefixImport}: ${e}`));
    }
  }, [onImportedFileDevice, t]);

  const handleViewportAutoScrollChange = useCallback(
    (enabled: boolean) => onUpdatePane({ autoScroll: enabled }),
    [onUpdatePane]
  );
  const handleViewportUpdateFormatting = useCallback(
    (patch: Partial<FormattingOptions>) =>
      onUpdatePane({ formatting: { ...paneRef.current.formatting, ...patch, preset: "custom" } }),
    [onUpdatePane]
  );
  const handleViewportToggleFoldGroup = useCallback((firstEntryId: number) => {
    setExpandedFoldIds((prev) =>
      prev.includes(firstEntryId)
        ? prev.filter((id) => id !== firstEntryId)
        : [...prev, firstEntryId]
    );
  }, []);
  const handleViewportUpdateQuery = useCallback(
    (fn: (prev: string) => string) => onUpdatePane({ query: fn(paneRef.current.query) }),
    [onUpdatePane]
  );
  const handleViewportSelectionChange = useCallback(
    (entry: LogEntry | null, info: SelectionInfo | null) => {
      setSelectedEntry(entry);
      if (onSelectionInfoChange) onSelectionInfoChange(paneRef.current.id, info);
    },
    [onSelectionInfoChange]
  );
  const handleViewportOpenDetail = useCallback((entry: LogEntry) => {
    setSelectedEntry(entry);
    setBottomTab("detail");
  }, []);

  /** 一键拉取当前设备前台焦点应用包名并应用为 `package:<pkg>` 过滤 */
  const handleFilterForegroundApp = async () => {
    if (!isLiveDeviceOnline || !pane.deviceSerial) return;
    try {
      const pkg = await invoke<string>("get_foreground_package", {
        serial: pane.deviceSerial,
      });
      onUpdatePane({ query: setPackageFilterQuery(pane.query, pkg) });
      showPaneToast(t.foregroundAppSet(pkg));
    } catch (e) {
      showPaneToast(t.toastActionFailed(String(e)));
    }
  };

  /** 切换当前窗格某条日志的书签状态 */
  const handleToggleBookmark = useCallback((entryId: number) => {
    setBookmarkedIds((prev) =>
      prev.includes(entryId) ? prev.filter((id) => id !== entryId) : [...prev, entryId].sort((a, b) => a - b)
    );
  }, []);

  /** 一键清空当前窗格全部书签 */
  const handleClearBookmarks = useCallback(() => {
    setBookmarkedIds([]);
    setBookmarkIndices([]);
    setBookmarkCursor(-1);
  }, []);

  // 仅在书签集合、过滤条件/流或发生淘汰（节流 evictTick）时重算书签下标，尾部追加不改变已有下标
  useEffect(() => {
    if (!streamKey || bookmarkedIds.length === 0) {
      setBookmarkIndices([]);
      return;
    }
    let cancelled = false;
    invoke<[number, number][]>("resolve_entry_indices", {
      paneId: pane.id,
      entryIds: bookmarkedIds,
    })
      .then((pairs) => {
        if (!cancelled) {
          setBookmarkIndices(pairs.map(([, idx]) => idx));
        }
      })
      .catch(() => {
        if (!cancelled) setBookmarkIndices([]);
      });
    return () => {
      cancelled = true;
    };
  }, [pane.id, streamKey, cacheResetKey, bookmarkedIds, evictTick]);

  /** 在已解析的 `bookmarkIndices` 中 O(1) 循环跳转到上/下一个书签行 */
  const jumpBookmark = (delta: number) => {
    if (bookmarkIndices.length === 0) return;
    let nextPos = bookmarkCursor + delta;
    if (nextPos < 0) nextPos = bookmarkIndices.length - 1;
    if (nextPos >= bookmarkIndices.length) nextPos = 0;
    setBookmarkCursor(nextPos);
    setScrollToReq({ index: bookmarkIndices[nextPos], nonce: Date.now() });
  };

  /** 快捷级别筛选芯片互斥切换：All / W+ / E+ / Crash */
  const applyQuickLevel = (mode: "all" | "warn" | "error" | "crash") => {
    onUpdatePane({ query: applyQuickLevelQuery(pane.query, mode) });
  };

  const activeQuickLevel = useMemo(() => detectActiveQuickLevel(pane.query), [pane.query]);

  // 检测当前查询语句中激活的包名别名，用于高亮顶部快捷别名芯片（转义正则特殊字符防崩溃）
  const activeAliasInQuery = useMemo(() => {
    for (const key of Object.keys(aliases)) {
      const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(^|\\s)package:${escaped}(\\s|$)`, "i").test(pane.query)) {
        return key;
      }
    }
    return null;
  }, [pane.query, aliases]);

  /** 点击快捷别名芯片：若已存在则移除；否则互斥替换掉所有既有正向 `package:` / `pkg:` 并在开头插入 `package:<alias>` */
  const toggleQuickAlias = (aliasKey: string) => {
    onUpdatePane({ query: togglePackageAliasQuery(pane.query, aliasKey) });
  };

  const setFormatting = (fmt: FormattingOptions) => {
    onUpdatePane({ formatting: fmt });
    setShowFmtMenu(false);
  };

  return (
    <div
      className={`logcat-pane ${canCloseSplit ? "split-pane" : ""} ${isFocused ? "focused-pane" : ""}`}
      onMouseDown={onFocus}
    >
      {paneToast && (
        <div
          role="status"
          className="ij-balloon"
          style={{
            position: "fixed",
            bottom: 36,
            right: 22,
            zIndex: 1000,
          }}
        >
          <span>{paneToast}</span>
          <button
            className="icon-btn"
            style={{ width: 18, height: 18 }}
            onClick={() => setPaneToast(null)}
          >
            <X size={12} strokeWidth={1.5} />
          </button>
        </div>
      )}
      {/* 窗格顶部栏：自绘设备选择器 + 快捷包名别名芯片 + 查询栏 + 关闭分屏 */}
      <div className="pane-header">
        <div className="device-select-wrap">
          <DeviceSelector
            t={t}
            devices={devices}
            value={pane.deviceSerial}
            onChange={(serial) => {
              if (recordingSerialRef.current && serial !== recordingSerialRef.current) {
                abortActiveRecording();
              }
              setExpandedFoldIds([]);
              onUpdatePane({
                deviceSerial: serial,
                minEntryId: 0,
                isPaused: false,
                pausedMaxId: null,
              });
            }}
            onRemoveOffline={async (serialToRemove) => {
              if (onRemoveOfflineDevice) {
                await onRemoveOfflineDevice(serialToRemove);
                return;
              }
              try {
                await invoke("remove_offline_device", { serial: serialToRemove });
              } catch (e) {
                showPaneToast(t.toastActionFailed(String(e)));
              }
            }}
          />

          <button
            className="icon-btn"
            title={t.wifiAdbTitle}
            onClick={onOpenWifiModal}
          >
            <Wifi size={14} strokeWidth={1.5} />
          </button>
        </div>

        {/* 快捷包名别名芯片组（默认仅预置 mine，可自定义新增） */}
        <div className="alias-pill-group" title={t.aliasGroupTitle}>
          {Object.keys(aliases).map((aliasKey) => {
            const configured = (aliases[aliasKey] || []).length > 0;
            const isActive = activeAliasInQuery === aliasKey;
            return (
              <button
                key={aliasKey}
                className={`alias-chip ${isActive ? "active" : ""}`}
                title={
                  configured
                    ? t.aliasConfiguredTip(aliasKey, aliases[aliasKey].join(", "))
                    : t.aliasUnboundTip(aliasKey)
                }
                onClick={() => {
                  if (!configured) {
                    onOpenAliasesModal();
                  } else {
                    toggleQuickAlias(aliasKey);
                  }
                }}
              >
                <span>{aliasKey}</span>
                {!configured && <span style={{ opacity: 0.55 }}>?</span>}
              </button>
            );
          })}
          <button
            className="icon-btn"
            style={{ width: 20, height: 20 }}
            title={t.foregroundAppTip}
            disabled={!isLiveDeviceOnline}
            onClick={handleFilterForegroundApp}
          >
            <Crosshair size={12} strokeWidth={1.5} />
          </button>

          <button
            className="icon-btn"
            style={{ width: 20, height: 20 }}
            title={t.configureAliasesTip}
            onClick={onOpenAliasesModal}
          >
            <SlidersHorizontal size={12} strokeWidth={1.5} />
          </button>
        </div>

        {/* 快捷级别芯片条：All / W+ / E+ / Crash */}
        <div className="quick-level-group">
          {(
            [
              { id: "all", label: t.quickAll, tip: t.quickLevelTipAll },
              { id: "warn", label: "W+", tip: t.quickLevelTipWarn },
              { id: "error", label: "E+", tip: t.quickLevelTipError },
              { id: "crash", label: t.quickCrash, tip: t.quickLevelTipCrash },
            ] as const
          ).map((lv) => (
            <button
              key={lv.id}
              className={`alias-chip ${activeQuickLevel === lv.id ? "active" : ""}`}
              style={{ padding: "0 5px", fontSize: 11 }}
              title={lv.tip}
              onClick={() => applyQuickLevel(lv.id)}
            >
              {lv.label}
            </button>
          ))}
        </div>

        <QueryBar
          paneId={pane.id}
          t={t}
          query={pane.query}
          onChangeQuery={(q) => onUpdatePane({ query: q })}
          caseSensitive={pane.caseSensitive}
          onToggleCaseSensitive={() => onUpdatePane({ caseSensitive: !pane.caseSensitive })}
          queryError={evalRes.queryError}
          filteredCount={evalRes.filteredCount}
          aliases={aliases}
          suggestions={suggestions}
          history={history}
          onSaveHistory={onSaveHistory}
          onToggleStarHistory={onToggleStarHistory}
          onDeleteHistory={onDeleteHistory}
          onOpenAliasesModal={onOpenAliasesModal}
        />

        {canCloseSplit && (
          <button
            className="icon-btn"
            title={t.closeSplitTitle}
            onClick={onClosePane}
          >
            <X size={14} />
          </button>
        )}
      </div>

      {/* 窗格主体：左侧垂直操作工具栏 + 右侧查找栏/状态横幅/日志视口/崩溃抽屉 */}
      <div className="pane-body">
        <div className="left-toolbar">
          <button
            className="icon-btn"
            title={t.clearLogcat}
            disabled={!isLiveDeviceOnline}
            onClick={handleClear}
          >
            <ClearIcon />
          </button>

          <button
            className={`icon-btn ${pane.isPaused ? "active" : ""}`}
            title={pane.isPaused ? t.resumeLogcat : t.pauseLogcat}
            disabled={!isLiveDeviceOnline}
            onClick={handleTogglePause}
          >
            {pane.isPaused ? <ResumeIcon /> : <PauseIcon />}
          </button>

          <button
            className="icon-btn"
            title={t.restartLogcat}
            disabled={!isLiveDeviceOnline}
            onClick={handleRestart}
          >
            <RestartIcon />
          </button>

          <button
            className={`icon-btn ${pane.autoScroll ? "active" : ""}`}
            title={t.scrollToEnd}
            disabled={!hasActiveStream || evalRes.filteredCount === 0}
            onClick={handleJumpToLatest}
          >
            <ScrollEndIcon />
          </button>

          <div className="toolbar-sep" />

          <button
            className="icon-btn"
            title={t.prevStack}
            disabled={!hasActiveStream || evalRes.stacktraceIndices.length === 0}
            onClick={() => jumpStackTrace(-1)}
          >
            <PrevStackIcon />
          </button>

          <button
            className="icon-btn"
            title={t.nextStack}
            disabled={!hasActiveStream || evalRes.stacktraceIndices.length === 0}
            onClick={() => jumpStackTrace(1)}
          >
            <NextStackIcon />
          </button>

          <button
            className={`icon-btn ${bottomTab === "crash" ? "active" : ""}`}
            style={{ position: "relative" }}
            title={t.crashSummaryBtn}
            disabled={!hasActiveStream}
            onClick={() => setBottomTab((cur) => (cur === "crash" ? null : "crash"))}
          >
            <CrashSummaryIcon />
            {evalRes.crashCount > 0 && (
              <span className="toolbar-badge">
                {evalRes.crashCount > 99 ? "99+" : evalRes.crashCount}
              </span>
            )}
          </button>

          <button
            className={`icon-btn ${bottomTab === "detail" ? "active" : ""}`}
            title={t.detailInspectorBtn}
            onClick={() => setBottomTab((cur) => (cur === "detail" ? null : "detail"))}
          >
            <FileText size={14} strokeWidth={1.5} />
          </button>

          <button
            className="icon-btn"
            style={{ position: "relative" }}
            title={t.nextBookmarkTip}
            disabled={bookmarkedIds.length === 0}
            onClick={() => jumpBookmark(1)}
          >
            <Bookmark size={14} strokeWidth={1.5} />
            {bookmarkedIds.length > 0 && (
              <span className="toolbar-badge" style={{ background: "#0284c7" }}>
                {bookmarkedIds.length > 99 ? "99+" : bookmarkedIds.length}
              </span>
            )}
          </button>

          {bookmarkedIds.length > 0 && (
            <button
              className="icon-btn"
              title={t.clearBookmarksTip}
              onClick={handleClearBookmarks}
            >
              <BookmarkX size={14} strokeWidth={1.5} />
            </button>
          )}

          <div className="toolbar-sep" />

          <button
            className={`icon-btn ${pane.formatting.softWrap ? "active" : ""}`}
            title={t.softWrap}
            onClick={() =>
              onUpdatePane({
                formatting: {
                  ...pane.formatting,
                  softWrap: !pane.formatting.softWrap,
                },
              })
            }
          >
            <SoftWrapIcon />
          </button>

          <div ref={fmtMenuWrapRef} style={{ position: "relative" }}>
            <button
              className={`icon-btn ${showFmtMenu ? "active" : ""}`}
              title={t.formattingOptions}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                setFmtMenuPos({
                  left: Math.min(rect.right + 4, window.innerWidth - 220),
                  top: Math.min(rect.top, window.innerHeight - 130),
                });
                setShowFmtMenu((v) => !v);
                setShowIoMenu(false);
              }}
            >
              <FormattingIcon />
            </button>
            {showFmtMenu && fmtMenuPos && (
              <div
                className="popup-menu"
                style={{ position: "fixed", left: fmtMenuPos.left, top: fmtMenuPos.top, width: 210 }}
              >
                <div
                  className="popup-item"
                  onClick={() =>
                    setFormatting({
                      ...STANDARD_FORMATTING,
                      softWrap: pane.formatting.softWrap,
                    })
                  }
                >
                  <span>{t.standardView}</span>
                  {pane.formatting.preset === "standard" && <span>✓</span>}
                </div>
                <div
                  className="popup-item"
                  onClick={() =>
                    setFormatting({
                      ...COMPACT_FORMATTING,
                      softWrap: pane.formatting.softWrap,
                    })
                  }
                >
                  <span>{t.compactView}</span>
                  {pane.formatting.preset === "compact" && <span>✓</span>}
                </div>
                <div className="popup-divider" />
                <div
                  className="popup-item"
                  onClick={() => {
                    setShowFmtMenu(false);
                    onOpenModifyViews();
                  }}
                >
                  <span>{t.modifyViews}</span>
                </div>
              </div>
            )}
          </div>

          <div className="toolbar-sep" />

          <button
            className="icon-btn"
            title={t.splitRight}
            onClick={() => onSplit("horizontal")}
          >
            <SplitRightIcon />
          </button>

          <button
            className="icon-btn"
            title={t.splitDown}
            onClick={() => onSplit("vertical")}
          >
            <SplitDownIcon />
          </button>

          <div className="toolbar-sep" />

          <button
            className="icon-btn"
            title={isTakingScreenshot ? t.takingScreenshot : t.takeScreenshot}
            disabled={!isLiveDeviceOnline || isTakingScreenshot}
            onClick={handleScreenshot}
          >
            {isTakingScreenshot ? (
              <Loader2 size={14} strokeWidth={1.5} className="spin-icon" />
            ) : (
              <ScreenshotIcon />
            )}
          </button>

          <button
            className={`icon-btn ${isRecording ? "active" : ""}`}
            title={isRecording ? `${t.stopRecordScreen} (${formatRecordTimer(recordElapsedSec)})` : t.recordScreen}
            disabled={(!isLiveDeviceOnline && !isRecording) || isStoppingRecord}
            onClick={handleToggleRecord}
          >
            <RecordIcon recording={isRecording} />
          </button>

          <div ref={ioMenuWrapRef} style={{ position: "relative" }}>
            <button
              className={`icon-btn ${showIoMenu ? "active" : ""}`}
              title={t.exportImport}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                setIoMenuPos({
                  left: Math.min(rect.right + 4, window.innerWidth - 250),
                  top: Math.min(rect.top, window.innerHeight - 140),
                });
                setShowIoMenu((v) => !v);
                setShowFmtMenu(false);
              }}
            >
              <ExportImportIcon />
            </button>
            {showIoMenu && ioMenuPos && (
              <div
                className="popup-menu"
                style={{ position: "fixed", left: ioMenuPos.left, top: ioMenuPos.top, width: 240 }}
              >
                <div
                  className={`popup-item ${
                    !hasActiveStream || evalRes.filteredCount === 0 ? "disabled" : ""
                  }`}
                  onClick={() =>
                    hasActiveStream && evalRes.filteredCount > 0 && handleExport("logcat")
                  }
                >
                  {t.exportLogcat}
                </div>
                <div
                  className={`popup-item ${
                    !hasActiveStream || evalRes.filteredCount === 0 ? "disabled" : ""
                  }`}
                  onClick={() =>
                    hasActiveStream && evalRes.filteredCount > 0 && handleExport("txt")
                  }
                >
                  {t.exportTxt}
                </div>
                <div className="popup-divider" />
                <div className="popup-item" onClick={handleImport}>
                  {t.importLogcat}
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="log-area-col">
          {/* 内联页内查找栏（Cmd+F） */}
          {pane.findOpen && (
            <div className="find-bar">
              <input
                ref={findInputRef}
                className={`find-input mono ${findError ? "has-error" : ""}`}
                title={findError || undefined}
                placeholder={t.findPlaceholder}
                value={pane.findQuery}
                onChange={(e) => onUpdatePane({ findQuery: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    jumpFindHit(e.shiftKey ? -1 : 1);
                  } else if (e.key === "Escape") {
                    onUpdatePane({ findOpen: false });
                  }
                }}
              />
              <span style={{ fontSize: 11.5, color: "var(--text-secondary)", minWidth: 52 }}>
                {findHits.length > 0 ? `${activeFindPos + 1}/${findHits.length}` : t.findZeroResults}
              </span>
              <button
                className="icon-btn"
                title={t.prevMatch}
                disabled={findHits.length === 0}
                onClick={() => jumpFindHit(-1)}
              >
                <ChevronUp size={14} />
              </button>
              <button
                className="icon-btn"
                title={t.nextMatch}
                disabled={findHits.length === 0}
                onClick={() => jumpFindHit(1)}
              >
                <ChevronDown size={14} />
              </button>
              <button
                className={`icon-btn ${pane.findCaseSensitive ? "active" : ""}`}
                title={t.matchCaseTip}
                style={{ fontSize: 11, fontWeight: 700 }}
                onClick={() => onUpdatePane({ findCaseSensitive: !pane.findCaseSensitive })}
              >
                Aa
              </button>
              <button
                className={`icon-btn ${pane.findRegex ? "active" : ""}`}
                title={t.findRegexTip}
                style={{ fontSize: 11, fontWeight: 700 }}
                onClick={() => onUpdatePane({ findRegex: !pane.findRegex })}
              >
                .*
              </button>
              <button
                className="icon-btn"
                style={{ marginLeft: "auto" }}
                title={t.closeFindTip}
                onClick={() => onUpdatePane({ findOpen: false })}
              >
                <X size={14} />
              </button>
            </div>
          )}

          {/* USB 设备未授权或离线提示横幅 */}
          {selectedDevice &&
            !selectedDevice.isOfflineFile &&
            (selectedDevice.state === "unauthorized" || selectedDevice.state === "offline") && (
              <div className="device-warning-banner">
                <span>
                  {selectedDevice.state === "unauthorized"
                    ? t.deviceUnauthorizedBanner
                    : t.deviceOfflineBanner}
                </span>
                <button
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() => {
                    if (onRefreshDevices) {
                      onRefreshDevices();
                    } else {
                      invoke("list_connected_devices").catch(() => {});
                    }
                  }}
                >
                  {t.retryBtn}
                </button>
              </div>
            )}

          {/* ADB 日志流断线重连或错误横幅 */}
          {streamStatus && (
            <div className="device-warning-banner">
              <span>
                {streamStatus.state === "error"
                  ? t.streamErrorBanner(streamStatus.attempt)
                  : t.streamReconnectingBanner(streamStatus.attempt)}
                {streamStatus.message ? ` — ${streamStatus.message}` : ""}
              </span>
            </div>
          )}

          {/* 日志视口：cacheResetKey 覆盖影响行集合或映射关系的条件；仅焦点窗格且开启联动时向外广播时间轴锚点 */}
          <LogViewport
            t={t}
            paneId={pane.id}
            deviceSerial={pane.deviceSerial}
            isLiveDeviceOnline={isLiveDeviceOnline}
            streamKey={streamKey}
            filteredCount={evalRes.filteredCount}
            frontEvicted={evalRes.frontEvicted ?? 0}
            tailStartIndex={evalRes.tailStartIndex ?? 0}
            tailEntries={evalRes.tailEntries ?? []}
            cacheResetKey={cacheResetKey}
            evalVersion={evalVersion}
            formatting={pane.formatting}
            fontSize={settings.fontSize}
            colors={colors}
            autoScroll={pane.autoScroll}
            onAutoScrollChange={handleViewportAutoScrollChange}
            isPaused={pane.isPaused}
            unreadCount={unreadCount}
            onJumpToLatest={handleJumpToLatest}
            markers={evalRes.markers}
            findQuery={pane.findOpen ? pane.findQuery : ""}
            findRegex={pane.findRegex}
            findCaseSensitive={pane.findCaseSensitive}
            findHitIndices={findHits}
            activeFindHitPos={activeFindPos}
            scrollToIndexRequest={scrollToReq}
            aliases={aliases}
            externalEditorCmd={settings.externalEditorCmd}
            projectRoot={settings.projectRoot || ""}
            onUpdateFormatting={handleViewportUpdateFormatting}
            onToggleFoldGroup={handleViewportToggleFoldGroup}
            onUpdateQuery={handleViewportUpdateQuery}
            onBindPackageToAlias={onBindPackageToAlias}
            onAddFoldRule={onAddFoldRule}
            onClearView={handleClear}
            onOpenJsonModal={onOpenJsonModal}
            onOpenRetraceModal={onOpenRetraceModal}
            canSyncTimeline={canCloseSplit}
            onTimelineAnchor={
              timelineSyncEnabled && isFocused && onEmitTimelineAnchor
                ? onEmitTimelineAnchor
                : undefined
            }
            onSyncAllToTimestamp={onEmitTimelineAnchor}
            highlightRules={highlightRules}
            bookmarkedIds={bookmarkedIds}
            bookmarkIndices={bookmarkIndices}
            onToggleBookmark={handleToggleBookmark}
            onClearBookmarks={handleClearBookmarks}
            onSelectionChange={handleViewportSelectionChange}
            onOpenDetail={handleViewportOpenDetail}
            adbReady={adbReady}
            hasDevices={devices.length > 0}
            hasQuery={pane.query.trim().length > 0}
            onOpenSettings={onOpenSettings}
            onOpenWifi={onOpenWifiModal}
            onImportFile={handleImport}
          />

          {/* 统一可拖拽调高的底部 Tool Window（Crash / ANR 与 Log Detail 切换） */}
          {bottomTab && (
            <BottomToolWindow
              t={t}
              activeTab={bottomTab}
              height={bottomHeight}
              crashCount={evalRes.crashCount}
              onChangeTab={setBottomTab}
              onChangeHeight={setBottomHeight}
              onClose={() => setBottomTab(null)}
            >
              {bottomTab === "crash" ? (
                <CrashSummaryDrawer
                  t={t}
                  items={crashItems}
                  timestampFormat={pane.formatting.timestampFormat}
                  onJumpToIndex={(idx) => {
                    onUpdatePane({ autoScroll: false });
                    setScrollToReq({ index: idx, nonce: Date.now() });
                  }}
                  onOpenRetraceModal={onOpenRetraceModal}
                  onShowToast={showPaneToast}
                  onClose={() => setBottomTab(null)}
                  embedded
                />
              ) : (
                <LogDetailDrawer
                  t={t}
                  entry={selectedEntry}
                  timestampFormat={pane.formatting.timestampFormat}
                  externalEditorCmd={settings.externalEditorCmd}
                  projectRoot={settings.projectRoot || ""}
                  onShowToast={showPaneToast}
                  onClose={() => setBottomTab(null)}
                  embedded
                />
              )}
            </BottomToolWindow>
          )}
        </div>
      </div>
    </div>
  );
});
