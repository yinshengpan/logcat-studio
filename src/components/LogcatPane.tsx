/**
 * @file 单个 Logcat 日志窗格组件（LogcatPane）
 *
 * 每个分屏窗格独立管理一条设备或离线日志流，核心职责包括：
 * 1. 顶部栏：设备选择器（支持在线 ADB 设备与离线 `.logcat`/`.json` 文件）、Wi-Fi ADB 入口、快捷包名别名芯片（mine 等）、查询过滤栏（`QueryBar`）与关闭分屏按钮；
 * 2. 左侧工具栏：清空、暂停/恢复、重启日志流、滚动到底部、崩溃/ANR 汇总抽屉开关、软换行、列格式预设、设备截图/录屏及导入导出；
 * 3. 状态横幅与查找：Cmd+F 页内查找栏、查询语法错误提示、USB 未授权/离线警告、流重连状态提示（`streamStatus`）；
 * 4. 查询同步与事件联动：采用单飞合并（single-flight coalescing）防抖/节流机制调用 `sync_pane_query`，并联动 `LogViewport` 与非模态 `CrashSummaryDrawer` 以及多窗格时间轴同步。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  findIndexByTimestamp,
  getAutocompleteSuggestions,
  getForegroundPackage,
  getPaneCrashes,
  listConnectedDevices,
  openApkInspectorWindow,
  openStorageWindow,
  pairIosDevice,
  removeOfflineDevice,
  resolveEntryIndices,
  type ScrcpyStatus,
} from "../api/tauri";
import { usePaneStreamSync } from "../hooks/usePaneStreamSync";
import { usePaneRecording } from "../hooks/usePaneRecording";
import { usePaneSearch } from "../hooks/usePaneSearch";
import { usePaneMediaActions } from "../hooks/usePaneMediaActions";
import { formatDeltaTime } from "../utils/formatters";
import {
  getActiveAndroidSerial,
  getDevicePlatformDescriptor,
  isLivePlatformSerial,
  isOfflineSerial,
  resolveDeviceCapabilities,
} from "../utils/devicePlatform";
import { formatBackendError } from "../utils/errorMessages";
import { Columns2, Crosshair, Rows2, SlidersHorizontal, Wifi, X } from "lucide-react";
import { isRecordableFilterQuery } from "../utils/filterHistory";
import {
  adjustQueryForDeviceSwitch,
  applyQuickLevelQuery,
  detectActiveQuickLevel,
  hasBufferFilter,
  isHideSystemBufferActive,
  isPackageAliasActive,
  setPackageFilterQuery,
  toggleHideSystemBufferQuery,
  togglePackageAliasQuery,
} from "../utils/querySyntax";
import {
  AppSettings,
  AutocompleteSuggestions,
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
  SelectionInfo,
  ShortcutActionId,
} from "../types";
import { I18nMessages } from "../i18n";
import { LogcatPaneToolbar } from "./LogcatPaneToolbar";
import { LogcatPaneFindBar } from "./LogcatPaneFindBar";
import { LogViewport, type LogViewportActions } from "./LogViewport";
import { QueryBar } from "./QueryBar";
import { parseTooltipContent } from "./GlobalTooltip";
import {
  setPaneRuntimeRecording,
  setPaneRuntimeSelection,
  setPaneRuntimeStats,
  setPaneRuntimeStreamIssue,
} from "../stores/paneRuntimeStore";
import {
  clearPaneSessionStreamState,
  getPaneSession,
  patchPaneSession,
} from "../stores/paneSessionStore";
import { matchesShortcut, resolveKeymap, withShortcutTooltip } from "../utils/keymap";
import { PaneBufferBar } from "./AppStatusBar";
import { BookmarksDrawer } from "./BookmarksDrawer";
import { CrashSummaryDrawer } from "./CrashSummaryDrawer";
import { LogDetailDrawer } from "./LogDetailDrawer";
import { BottomToolTab, BottomToolWindow } from "./BottomToolWindow";
import { DeviceSelector } from "./DeviceSelector";
import { LogcatPaneBanners } from "./LogcatPaneBanners";
import { ConfirmModal } from "./modals/ConfirmModal";
import { IS_MAC } from "../utils/hostPlatform";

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
  /** 由主容器单次计算的快捷键映射（透传复用，避免每个分屏窗格重复调用 `resolveKeymap`） */
  resolvedKeymap?: Record<ShortcutActionId, string>;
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
  /** 本机 scrcpy 探测状态（未安装或未探测到时不渲染投屏按钮） */
  scrcpyStatus?: ScrcpyStatus | null;
  /** 当前正在运行 scrcpy 投屏的设备序列号列表 */
  activeScrcpySerials?: string[];
  /** 当前正在打开原生只读投屏预览窗的设备序列号列表 */
  activeMirrorSerials?: string[];
  /** 重新探测本机 scrcpy（如启动时发现已卸载） */
  onRefreshScrcpy?: (force?: boolean) => void;
  /** 当前 ADB 是否已探测就绪 */
  adbReady?: boolean;
  /** 当前是否启用且支持 iOS 设备发现 */
  iosEffectiveEnabled?: boolean;
  /** 打开全局设置弹窗回调 */
  onOpenSettings?: () => void;
  /** 点击或交互当前窗格时设为焦点的回调 */
  onFocus: () => void;
  /** 更新当前窗格部分状态的回调 */
  onUpdatePane: (patch: Partial<PaneState>) => void;
  /** 关闭当前窗格回调 */
  onClosePane: () => void;
  /** 向右拆分当前窗格 */
  onSplitHorizontal?: () => void;
  /** 向下拆分当前窗格 */
  onSplitVertical?: () => void;
  /** 打开“自定义视图列显示”弹窗回调 */
  onOpenModifyViews: () => void;
  /** 打开包名别名配置弹窗回调 */
  onOpenAliasesModal: () => void;
  /** 打开无线调试（Wi-Fi ADB）配对/连接弹窗回调 */
  onOpenWifiModal: () => void;
  /** 打开设备截图预览弹窗回调 */
  onOpenScreenshot: (dataUrl: string, model: string) => void;
  /** 打开 JSON 负载格式化预览弹窗回调 */
  onOpenJsonModal: (jsonText: string, title?: string) => void;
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
  /** 当前已加载的 R8/ProGuard Mapping 统计信息 */
  mappingInfo?: { classes: number; methods: number } | null;
  /** 本机最近使用的 Mapping 文件路径列表 */
  recentMappings?: string[];
  /** 切换/加载或卸载 Mapping 文件回调（传空字符串表示卸载） */
  onChangeMappingPath?: (path: string) => void;
  /** 重新加载当前 Mapping 文件回调 */
  onReloadMapping?: () => void;
  /** R8 Mapping 切换/重载递增版本号（用于失效 LogDetailDrawer 旧 Retrace 缓存） */
  mappingReloadTick?: number;
  /** 清空最近使用的 Mapping 列表回调 */
  onClearRecentMappings?: () => void;
  /** 导入离线日志或文件后通知父组件注册虚拟设备并可选填充默认过滤条件 */
  onImportedFileDevice: (
    serial: string,
    filterHint?: string | null,
    device?: DeviceInfo
  ) => void;
  /** 移除离线日志设备回调（负责同步复位所有引用该设备的窗格） */
  onRemoveOfflineDevice?: (serial: string) => Promise<void> | void;
  /** 手动刷新在线设备列表（用于未授权/离线横幅重试按钮） */
  onRefreshDevices?: () => Promise<DeviceInfo[]> | void;
  /** 更新全局可用包名补全列表回调 */
  onSuggestionsUpdated: (pkgs: string[]) => void;
  /** 是否开启多窗格时间轴联动同步 */
  timelineSyncEnabled?: boolean;
  /** 来自其他窗格的时间轴同步跳转目标（通过 `nonce` 识别新请求） */
  timelineSyncTarget?: {
    tabId?: string;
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
  resolvedKeymap: resolvedKeymapProp,
  colors,
  aliases,
  history,
  foldRules,
  highlightRules = [],
  scrcpyStatus = null,
  activeScrcpySerials = [],
  activeMirrorSerials = [],
  onRefreshScrcpy,
  adbReady = true,
  iosEffectiveEnabled = true,
  onOpenSettings,
  onFocus,
  onUpdatePane,
  onClosePane,
  onSplitHorizontal,
  onSplitVertical,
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
  mappingInfo = null,
  mappingReloadTick = 0,
  recentMappings = [],
  onChangeMappingPath,
  onReloadMapping,
  onClearRecentMappings,
  onImportedFileDevice,
  onRemoveOfflineDevice,
  onRefreshDevices,
  onSuggestionsUpdated,
  timelineSyncEnabled = false,
  timelineSyncTarget = null,
  onEmitTimelineAnchor,
}) => {
  const fallbackKeymap = useMemo(
    () => (resolvedKeymapProp ? null : resolveKeymap(settings.keymap)),
    [resolvedKeymapProp, settings.keymap]
  );
  const resolvedKeymap = resolvedKeymapProp ?? fallbackKeymap!;
  const clearLogcatTooltip = useMemo(
    () => withShortcutTooltip(parseTooltipContent(t.clearLogcat).label, resolvedKeymap.clearLogcat),
    [t.clearLogcat, resolvedKeymap.clearLogcat]
  );
  const closeSplitTooltip = useMemo(
    () =>
      withShortcutTooltip(
        parseTooltipContent(t.closeSplitTitle).label,
        resolvedKeymap.closePaneOrTab
      ),
    [t.closeSplitTitle, resolvedKeymap.closePaneOrTab]
  );
  const findBtnTooltip = useMemo(
    () => withShortcutTooltip(t.findInViewBtn, resolvedKeymap.findInPane),
    [t.findInViewBtn, resolvedKeymap.findInPane]
  );
  const splitRightTooltip = useMemo(
    () => withShortcutTooltip(t.splitRightBtn, resolvedKeymap.splitRight),
    [t.splitRightBtn, resolvedKeymap.splitRight]
  );
  const splitDownTooltip = useMemo(
    () => withShortcutTooltip(t.splitDownBtn, resolvedKeymap.splitDown),
    [t.splitDownBtn, resolvedKeymap.splitDown]
  );
  const viewportActionsRef = useRef<LogViewportActions | null>(null);
  const pickingDialogRef = useRef(false);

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
    isTimelineSync?: boolean;
    selectAndFlash?: boolean;
  } | null>(null);
  const [timelineSyncNotice, setTimelineSyncNotice] = useState<{
    deltaMs: number;
    nonce: number;
  } | null>(null);
  const timelineSyncNoticeTimerRef = useRef<number | null>(null);
  const lastConsumedTimelineNonceRef = useRef<number>(timelineSyncTarget?.nonce ?? 0);
  const [deltaBaseEntry, setDeltaBaseEntry] = useState<{
    id: number;
    timestampSec: number;
    timestampNanos: number;
  } | null>(() => getPaneSession(pane.id).deltaBaseEntry);
  const [showIoMenu, setShowIoMenu] = useState(false);
  const handleCloseIoMenu = useCallback(() => setShowIoMenu(false), []);
  const fgPkgSeqRef = useRef(0);
  const paneMountedRef = useRef(true);
  useEffect(() => {
    paneMountedRef.current = true;
    return () => {
      paneMountedRef.current = false;
    };
  }, []);
  const [bookmarkedIds, setBookmarkedIds] = useState<number[]>(
    () => getPaneSession(pane.id).bookmarkedIds
  );
  const bookmarkedIdsRef = useRef<number[]>(bookmarkedIds);
  bookmarkedIdsRef.current = bookmarkedIds;
  const [bookmarkNotes, setBookmarkNotes] = useState<Record<number, string>>(
    () => getPaneSession(pane.id).bookmarkNotes
  );
  const [bookmarkIndices, setBookmarkIndices] = useState<number[]>([]);
  const [bookmarkCursor, setBookmarkCursor] = useState(-1);
  const [selectedEntry, setSelectedEntry] = useState<LogEntry | null>(null);
  const [paneToast, setPaneToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  /** 展示窗格级 Toast 提示，4 秒后自动消失，并清理上一次残留定时器 */
  const showPaneToast = useCallback((msg: string) => {
    setPaneToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setPaneToast(null), 4000);
  }, []);
  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (timelineSyncNoticeTimerRef.current !== null) {
        window.clearTimeout(timelineSyncNoticeTimerRef.current);
      }
    },
    []
  );
  /** 底部统一 Tool Window 当前激活 Tab（crash / detail / null）与可拖拽高度 */
  const [bottomTab, setBottomTab] = useState<BottomToolTab | null>(
    () => getPaneSession(pane.id).bottomTab
  );
  const bottomTabRef = useRef<BottomToolTab | null>(bottomTab);
  bottomTabRef.current = bottomTab;
  const [confirmClearBookmarks, setConfirmClearBookmarks] = useState(false);
  const [showQuickFiltersMenu, setShowQuickFiltersMenu] = useState(false);
  const [quickFiltersPos, setQuickFiltersPos] = useState<{ left: number; top: number } | null>(null);
  const quickFiltersBtnRef = useRef<HTMLButtonElement>(null);
  const quickFiltersMenuRef = useRef<HTMLDivElement>(null);
  const [dismissedTruncatedSerials, setDismissedTruncatedSerials] = useState<Record<string, boolean>>({});
  const [bottomHeight, setBottomHeight] = useState(
    () => getPaneSession(pane.id).bottomHeight
  );
  const [crashItems, setCrashItems] = useState<CrashSummaryItem[]>([]);
  /** 用户在视口中手动点开展开的折叠分组首行 ID 集合 */
  const [expandedFoldIds, setExpandedFoldIds] = useState<number[]>(
    () => getPaneSession(pane.id).expandedFoldIds
  );
  // 同步会话态到外部 Store，保证切换标签页卸载 LogcatPane 后书签/笔记/抽屉高度/折叠展开态无损保留
  useEffect(() => {
    patchPaneSession(pane.id, {
      bookmarkedIds,
      bookmarkNotes,
      bottomTab,
      bottomHeight,
      expandedFoldIds,
      deltaBaseEntry,
    });
  }, [pane.id, bookmarkedIds, bookmarkNotes, bottomTab, bottomHeight, expandedFoldIds, deltaBaseEntry]);
  const paneRef = useRef(pane);
  paneRef.current = pane;

  const selectedDevice = useMemo(
    () => devices.find((d) => d.serial === pane.deviceSerial),
    [devices, pane.deviceSerial]
  );
  const platformDescriptor = useMemo(
    () => getDevicePlatformDescriptor(selectedDevice, pane.deviceSerial),
    [selectedDevice, pane.deviceSerial]
  );
  const deviceCaps = useMemo(
    () => resolveDeviceCapabilities(selectedDevice),
    [selectedDevice]
  );
  const isOfflineFile = Boolean(selectedDevice?.isOfflineFile);
  const isLiveDeviceOnline = Boolean(
    selectedDevice && !selectedDevice.isOfflineFile && selectedDevice.state === "device"
  );
  const [isPairingIos, setIsPairingIos] = useState(false);
  const pairingSeqRef = useRef(0);

  const handlePairIos = useCallback(async () => {
    if (!selectedDevice || !deviceCaps.devicePair || isPairingIos) return;
    const targetSerial = selectedDevice.serial;
    const seq = ++pairingSeqRef.current;
    setIsPairingIos(true);
    try {
      await pairIosDevice(targetSerial);
      if (
        !paneMountedRef.current ||
        pairingSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== targetSerial
      ) {
        return;
      }
      showPaneToast(t.iosPairSuccessToast);
      if (onRefreshDevices) {
        void onRefreshDevices();
      } else {
        void listConnectedDevices().catch(() => {});
      }
    } catch (e) {
      if (
        !paneMountedRef.current ||
        pairingSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== targetSerial
      ) {
        return;
      }
      showPaneToast(formatBackendError(e, t));
    } finally {
      if (paneMountedRef.current && pairingSeqRef.current === seq) {
        setIsPairingIos(false);
      }
    }
  }, [deviceCaps.devicePair, isPairingIos, onRefreshDevices, selectedDevice, showPaneToast, t]);

  const resetMediaActionsRef = useRef<() => void>(() => {});
  const handleStreamReset = useCallback(() => {
    clearPaneSessionStreamState(paneRef.current.id);
    setExpandedFoldIds([]);
    setBookmarkedIds([]);
    setBookmarkNotes({});
    setSelectedEntry(null);
    setCrashItems([]);
    setBookmarkIndices([]);
    setBookmarkCursor(-1);
    setScrollToReq(null);
    setDeltaBaseEntry(null);
    setTimelineSyncNotice(null);
    if (timelineSyncNoticeTimerRef.current !== null) {
      window.clearTimeout(timelineSyncNoticeTimerRef.current);
      timelineSyncNoticeTimerRef.current = null;
    }
    fgPkgSeqRef.current += 1;
    pairingSeqRef.current += 1;
    setIsPairingIos(false);
    resetMediaActionsRef.current();
  }, []);

  const {
    streamKey,
    streamEpoch,
    evalRes,
    evalVersion,
    unreadCount,
    streamStatus,
    evictTick,
    cacheResetKey,
    handleClear,
    handleRestoreCleared,
    handleRestart,
    handleTogglePause,
    handleJumpToLatest,
    requestResync,
  } = usePaneStreamSync({
    pane,
    devices,
    selectedDevice,
    isLiveDeviceOnline,
    iosEffectiveEnabled,
    settingsBuffers: settings.buffers,
    clearDeviceOnClear: settings.clearDeviceOnClear && deviceCaps.clearDeviceBuffer,
    aliases,
    aliasesSyncedTick,
    foldRules,
    expandedFoldIds,
    t,
    onUpdatePane,
    onReportStats: setPaneRuntimeStats,
    onScrollToIndex: setScrollToReq,
    onStreamReset: handleStreamReset,
    showPaneToast,
  });

  const hasActiveStream = isLiveDeviceOnline || (isOfflineFile && Boolean(streamKey));

  /** 需要在线设备才能使用的工具栏按钮：置灰时在提示中说明原因 */
  const needOnline = useCallback(
    (label: string) => (isLiveDeviceOnline ? label : `${label}${t.requiresOnlineDevice}`),
    [isLiveDeviceOnline, t.requiresOnlineDevice]
  );
  const clearBtnTooltip =
    settings.clearDeviceOnClear && deviceCaps.clearDeviceBuffer && !isLiveDeviceOnline
      ? withShortcutTooltip(
          `${parseTooltipContent(t.clearLogcat).label}${t.requiresOnlineDevice}`,
          resolvedKeymap.clearLogcat
        )
      : clearLogcatTooltip;

  /** 空列表原因：设备未授权/离线，或设备在线但日志流尚在启动 */
  const deviceNotReady = Boolean(
    selectedDevice && !selectedDevice.isOfflineFile && selectedDevice.state !== "device"
  );
  const emptyKind: "connecting" | "deviceNotReady" | "offlineEmpty" | undefined = deviceNotReady
    ? "deviceNotReady"
    : pane.deviceSerial && !streamKey
      ? "connecting"
      : isOfflineFile && pane.query.trim() === ""
        ? "offlineEmpty"
        : undefined;

  useEffect(() => {
    setPaneRuntimeStreamIssue(
      pane.id,
      streamStatus ? { state: streamStatus.state, attempt: streamStatus.attempt } : null
    );
  }, [pane.id, streamStatus]);

  const {
    isRecording,
    isStartingRecord,
    isStoppingRecord,
    formattedRecordTimer,
    handleToggleRecord,
    abortRecordingIfSerialChanges,
  } = usePaneRecording({
    paneId: pane.id,
    deviceSerial: pane.deviceSerial,
    isLiveDeviceOnline,
    settings,
    t,
    showPaneToast,
    onRecordingStatusChange: setPaneRuntimeRecording,
  });

  const { findInputRef, findHits, activeFindPos, findError, jumpFindHit } = usePaneSearch({
    paneId: pane.id,
    streamKey,
    findOpen: pane.findOpen,
    findQuery: pane.findQuery,
    findRegex: pane.findRegex,
    findCaseSensitive: pane.findCaseSensitive,
    evalVersion,
    frontEvicted: evalRes.frontEvicted ?? 0,
    onScrollToIndex: setScrollToReq,
  });

  const paneRootRef = useRef<HTMLDivElement>(null);
  const findHitsLenRef = useRef(0);
  findHitsLenRef.current = findHits.length;

  const focusViewport = useCallback(() => {
    paneRootRef.current
      ?.querySelector<HTMLElement>(".log-viewport-wrapper")
      ?.focus({ preventScroll: true });
  }, []);

  const handleCloseFind = useCallback(() => {
    onUpdatePane({ findOpen: false });
    requestAnimationFrame(() => focusViewport());
  }, [onUpdatePane, focusViewport]);

  // 窄分屏快捷筛选溢出浮层：点击外部、Esc 或 resize 时关闭
  useEffect(() => {
    if (!showQuickFiltersMenu) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        quickFiltersBtnRef.current?.contains(target) ||
        quickFiltersMenuRef.current?.contains(target)
      ) {
        return;
      }
      setShowQuickFiltersMenu(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setShowQuickFiltersMenu(false);
        requestAnimationFrame(() => quickFiltersBtnRef.current?.focus({ preventScroll: true }));
      }
    };
    const onResize = () => setShowQuickFiltersMenu(false);
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
    };
  }, [showQuickFiltersMenu]);

  // 消除焦点盲区（R17）及统一 Esc / Shift+Esc / F3 / Mod+G 键盘流：
  // 捕获阶段抢在 useGlobalShortcuts 浏览器默认拦截之前响应 F3 / Mod+G 查找跳转
  useEffect(() => {
    if (!isFocused) return;
    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (!paneRef.current.findOpen || findHitsLenRef.current === 0) return;
      if (document.querySelector('[aria-modal="true"], [role="menu"], [role="listbox"]')) return;
      const target = e.target;
      if (
        target instanceof Node &&
        target !== document.body &&
        target !== document.documentElement &&
        !paneRootRef.current?.contains(target)
      ) {
        return;
      }
      if (target instanceof HTMLElement && target.closest(".detail-drawer")) return;
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const isFindNext =
        (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "F3") ||
        (mod && !e.altKey && e.key.toLowerCase() === "g");
      if (isFindNext) {
        e.preventDefault();
        e.stopPropagation();
        jumpFindHit(e.shiftKey ? -1 : 1);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (document.querySelector('[aria-modal="true"], [role="menu"], [role="listbox"]')) return;
      const target = e.target;
      if (
        target instanceof Node &&
        target !== document.body &&
        target !== document.documentElement &&
        !paneRootRef.current?.contains(target)
      ) {
        return;
      }
      // Shift+Escape 关闭当前窗格的底部 Tool Window（即便焦点位于抽屉输入框内也允许一键收回）
      if (
        e.key === "Escape" &&
        e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        bottomTabRef.current !== null
      ) {
        e.preventDefault();
        e.stopPropagation();
        setBottomTab(null);
        requestAnimationFrame(() => focusViewport());
        return;
      }
      // 裸 Escape 在视口已清空选区或无选区时关闭页内查找栏
      if (
        e.key === "Escape" &&
        !e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        paneRef.current.findOpen
      ) {
        e.preventDefault();
        e.stopPropagation();
        handleCloseFind();
        return;
      }
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (matchesShortcut(e, resolvedKeymap.toggleBookmark)) {
        if (viewportActionsRef.current?.toggleSelectedBookmark()) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      if (matchesShortcut(e, resolvedKeymap.copySelected)) {
        if (window.getSelection()?.toString()) return;
        if (viewportActionsRef.current?.copySelected()) {
          e.preventDefault();
          e.stopPropagation();
        }
      }
    };
    window.addEventListener("keydown", onKeyDownCapture, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDownCapture, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isFocused, resolvedKeymap.toggleBookmark, resolvedKeymap.copySelected, jumpFindHit, handleCloseFind, focusViewport]);

  const handleOpenStorageForPackage = useCallback(
    (pkg: string) => {
      if (!isLiveDeviceOnline || !pane.deviceSerial || !deviceCaps.storageInspector) {
        return;
      }
      openStorageWindow({ serial: pane.deviceSerial, packageName: pkg }).catch((e) => {
        showPaneToast(t.toastActionFailed(formatBackendError(e, t)));
      });
    },
    [deviceCaps.storageInspector, isLiveDeviceOnline, pane.deviceSerial, showPaneToast, t]
  );

  const handleOpenApkInspector = useCallback(
    (opts: {
      packageName?: string;
      targetClass?: string;
      targetMember?: string;
      exceptionSummary?: string;
    }) => {
      if (!deviceCaps.apkInspector) return;
      const liveSerial = isLiveDeviceOnline ? getActiveAndroidSerial(pane.deviceSerial) : undefined;
      openApkInspectorWindow({
        ...(liveSerial ? { serial: liveSerial } : {}),
        ...(opts.packageName ? { packageName: opts.packageName } : {}),
        ...(opts.targetClass ? { targetClass: opts.targetClass } : {}),
        ...(opts.targetMember ? { targetMember: opts.targetMember } : {}),
        ...(opts.exceptionSummary ? { exceptionSummary: opts.exceptionSummary } : {}),
      }).catch((e) => {
        showPaneToast(t.toastActionFailed(formatBackendError(e, t)));
      });
    },
    [deviceCaps.apkInspector, isLiveDeviceOnline, pane.deviceSerial, showPaneToast, t]
  );

  // 若当前未选中设备，或冷启动首次加载发现持久化的旧设备已不在列表且尚无日志现场，自动回退选中首个在线设备；
  // 运行期已绑定设备因重启/拔插暂时消失时，保留原 deviceSerial 以便 usePaneStreamSync 留存历史日志、书签与详情现场
  const hasResolvedInitialDeviceRef = useRef(false);
  useEffect(() => {
    if (devices.length === 0) {
      if (
        pane.deviceSerial &&
        (isOfflineSerial(pane.deviceSerial) ||
          (!iosEffectiveEnabled && isLivePlatformSerial(pane.deviceSerial, "ios")))
      ) {
        onUpdatePane({
          deviceSerial: "",
          minEntryId: 0,
          isPaused: false,
          pausedMaxId: null,
        });
      }
      return;
    }
    const currentMatched = Boolean(
      pane.deviceSerial && devices.some((d) => d.serial === pane.deviceSerial)
    );
    const shouldFallbackStaleStartup =
      !hasResolvedInitialDeviceRef.current &&
      !currentMatched &&
      !streamKey &&
      evalRes.totalBuffered === 0;
    if (!pane.deviceSerial || shouldFallbackStaleStartup) {
      const preferred = devices.find((d) => !d.isOfflineFile && d.state === "device") || devices[0];
      const nextQuery = adjustQueryForDeviceSwitch(
        platformDescriptor,
        getDevicePlatformDescriptor(preferred, preferred.serial),
        paneRef.current.query
      );
      hasResolvedInitialDeviceRef.current = true;
      onUpdatePane({
        deviceSerial: preferred.serial,
        minEntryId: 0,
        isPaused: false,
        pausedMaxId: null,
        ...(nextQuery !== undefined ? { query: nextQuery } : {}),
      });
      return;
    }
    if (currentMatched) {
      const wasInitial = !hasResolvedInitialDeviceRef.current;
      hasResolvedInitialDeviceRef.current = true;
      // 冷启动命中需要默认去噪的平台设备且未指定 buffer: 条件时，一次性调用策略钩子
      if (wasInitial && !hasBufferFilter(paneRef.current.query)) {
        const initQuery = platformDescriptor.adjustQueryOnEnter?.(paneRef.current.query, "");
        if (initQuery !== undefined && initQuery !== paneRef.current.query) {
          onUpdatePane({ query: initQuery });
        }
      }
    }
  }, [devices, evalRes.totalBuffered, iosEffectiveEnabled, pane.deviceSerial, platformDescriptor, streamKey, onUpdatePane]);

  // 实时流定时（每 3.5 秒）拉取当前流的 Tag/包名/进程名自动补全候选词；暂停或离线时停止轮询且做浅比较防无效重渲染
  useEffect(() => {
    if (!streamKey) return;
    let cancelled = false;
    const eqArr = (a: string[], b: string[]) =>
      a.length === b.length && a.every((v, i) => v === b[i]);
    const fetchSug = () => {
      getAutocompleteSuggestions(streamKey)
        .then((sug) => {
          if (cancelled) return;
          setSuggestions((prev) =>
            eqArr(prev.tags, sug.tags) &&
            eqArr(prev.packages, sug.packages) &&
            eqArr(prev.processes, sug.processes)
              ? prev
              : sug
          );
          onSuggestionsUpdated(sug.packages);
        })
        .catch(() => {});
    };
    fetchSug();
    if (streamKey.startsWith("offline://") || pane.isPaused || !isLiveDeviceOnline) {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(fetchSug, 3500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [streamKey, pane.isPaused, isLiveDeviceOnline, onSuggestionsUpdated]);

  // 汇总面板打开时仅在崩溃数量、过滤条件或淘汰发生（evictTick）时刷新崩溃/ANR 列表
  useEffect(() => {
    if (bottomTab !== "crash" || !streamKey) {
      if (!streamKey) setCrashItems([]);
      return;
    }
    let cancelled = false;
    getPaneCrashes(pane.id, streamKey)
      .then((list) => {
        if (!cancelled) setCrashItems(list);
      })
      .catch(() => {
        if (!cancelled) setCrashItems([]);
      });
    return () => {
      cancelled = true;
    };
  }, [bottomTab, streamKey, pane.id, cacheResetKey, evalRes.crashCount, evictTick]);

  // 监听来自其他分屏窗格的时间轴同步广播，查找最接近目标时间戳的日志行并滚动居中（带防循环标记、nonce 去重与偏差浮标）
  useEffect(() => {
    if (!timelineSyncTarget || !streamKey) return;
    // 跳过自己发出的同步事件或已消费的历史 nonce，防止切标签/切流重复滚动
    if (
      timelineSyncTarget.sourcePaneId === pane.id ||
      timelineSyncTarget.nonce <= lastConsumedTimelineNonceRef.current
    ) {
      return;
    }
    lastConsumedTimelineNonceRef.current = timelineSyncTarget.nonce;
    let cancelled = false;
    findIndexByTimestamp({
      paneId: pane.id,
      streamKey,
      targetSec: timelineSyncTarget.timestampSec,
      targetNanos: timelineSyncTarget.timestampNanos,
    })
      .then((res) => {
        if (cancelled || !res) return;
        setScrollToReq({
          index: res.index,
          nonce: timelineSyncTarget.nonce,
          isTimelineSync: true,
        });
        setTimelineSyncNotice({ deltaMs: res.deltaMs, nonce: timelineSyncTarget.nonce });
        if (timelineSyncNoticeTimerRef.current !== null) {
          window.clearTimeout(timelineSyncNoticeTimerRef.current);
        }
        timelineSyncNoticeTimerRef.current = window.setTimeout(() => {
          timelineSyncNoticeTimerRef.current = null;
          if (paneMountedRef.current) setTimelineSyncNotice(null);
        }, 2800);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [timelineSyncTarget, pane.id, streamKey]);

  const {
    isTakingScreenshot,
    isLaunchingScrcpy,
    isScrcpyRunning,
    isOpeningMirror,
    isMirrorRunning,
    clipboardSyncing,
    resetMediaActions,
    handleLaunchScrcpy,
    handleOpenMirror,
    handleScreenshot,
    handlePullDeviceClipboard,
    handlePushDeviceClipboard,
    handleExport,
    handleImport,
  } = usePaneMediaActions({
    paneId: pane.id,
    deviceSerial: pane.deviceSerial,
    streamKey,
    selectedDevice,
    isLiveDeviceOnline,
    activeScrcpySerials,
    activeMirrorSerials,
    t,
    paneRef,
    paneMountedRef,
    pickingDialogRef,
    showPaneToast,
    onOpenScreenshot,
    onImportedFileDevice,
    onRefreshScrcpy,
    onCloseIoMenu: handleCloseIoMenu,
  });
  resetMediaActionsRef.current = resetMediaActions;

  const handleChangeQuery = useCallback(
    (q: string) => onUpdatePane({ query: q }),
    [onUpdatePane]
  );
  const handleToggleCaseSensitive = useCallback(
    () => onUpdatePane({ caseSensitive: !paneRef.current.caseSensitive }),
    [onUpdatePane]
  );

  const mediaActionsRef = useRef({
    handleScreenshot,
    handleLaunchScrcpy,
    handleOpenMirror,
    handlePullDeviceClipboard,
    handlePushDeviceClipboard,
    handleExport,
  });
  mediaActionsRef.current = {
    handleScreenshot,
    handleLaunchScrcpy,
    handleOpenMirror,
    handlePullDeviceClipboard,
    handlePushDeviceClipboard,
    handleExport,
  };
  const onScreenshotStable = useCallback(() => void mediaActionsRef.current.handleScreenshot(), []);
  const onLaunchScrcpyStable = useCallback(() => void mediaActionsRef.current.handleLaunchScrcpy(), []);
  const onOpenMirrorStable = useCallback(() => void mediaActionsRef.current.handleOpenMirror(), []);
  const onPullClipboardStable = useCallback(
    () => void mediaActionsRef.current.handlePullDeviceClipboard(),
    []
  );
  const onPushClipboardStable = useCallback(
    () => void mediaActionsRef.current.handlePushDeviceClipboard(),
    []
  );
  const onExportStable = useCallback(
    (fmt: "logcat" | "txt") => void mediaActionsRef.current.handleExport(fmt),
    []
  );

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
  /** 更新窗格查询表达式；当结果合法且非不完整草稿时自动记入筛选历史 */
  const applyAndRecordQuery = useCallback(
    (nextQuery: string) => {
      onUpdatePane({ query: nextQuery });
      if (isRecordableFilterQuery(nextQuery)) {
        onSaveHistory(nextQuery, false);
      }
    },
    [onUpdatePane, onSaveHistory]
  );

  const handleViewportUpdateQuery = useCallback(
    (fn: (prev: string) => string) => applyAndRecordQuery(fn(paneRef.current.query)),
    [applyAndRecordQuery]
  );
  const handleViewportSelectionChange = useCallback(
    (entry: LogEntry | null, info: SelectionInfo | null) => {
      setSelectedEntry((prev) =>
        prev &&
        entry &&
        prev.id === entry.id &&
        prev.message === entry.message &&
        prev.packageName === entry.packageName
          ? prev
          : entry
      );
      setPaneRuntimeSelection(paneRef.current.id, info);
    },
    []
  );
  const handleViewportOpenDetail = useCallback((entry: LogEntry) => {
    setSelectedEntry(entry);
    setBottomTab("detail");
  }, []);

  /** 一键拉取当前设备前台焦点应用包名并应用为 `package:<pkg>` 过滤 */
  const handleFilterForegroundApp = async () => {
    if (!isLiveDeviceOnline || !pane.deviceSerial) return;
    const capturedSerial = pane.deviceSerial;
    const seq = ++fgPkgSeqRef.current;
    try {
      const pkg = await getForegroundPackage(capturedSerial);
      if (
        !paneMountedRef.current ||
        fgPkgSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      applyAndRecordQuery(setPackageFilterQuery(paneRef.current.query, pkg));
      showPaneToast(t.foregroundAppSet(pkg));
    } catch (e) {
      if (
        !paneMountedRef.current ||
        fgPkgSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      showPaneToast(t.toastActionFailed(formatBackendError(e, t)));
    }
  };

  /** 切换当前窗格某条日志的书签状态（平级更新列表与备注，保持 React 19 StrictMode updater 纯净） */
  const handleToggleBookmark = useCallback((entryId: number) => {
    const exists = bookmarkedIdsRef.current.includes(entryId);
    if (exists) {
      setBookmarkedIds((prev) => prev.filter((id) => id !== entryId));
      setBookmarkNotes((notes) => {
        if (!(entryId in notes)) return notes;
        const copy = { ...notes };
        delete copy[entryId];
        return copy;
      });
    } else {
      setBookmarkedIds((prev) =>
        prev.includes(entryId) ? prev : [...prev, entryId].sort((a, b) => a - b)
      );
    }
  }, []);

  /** 仅移除指定书签条目（供 BookmarksDrawer 使用，杜绝淘汰竞态下误将错行新增为书签） */
  const handleRemoveBookmark = useCallback((entryId: number) => {
    setBookmarkedIds((prev) =>
      prev.includes(entryId) ? prev.filter((id) => id !== entryId) : prev
    );
    setBookmarkNotes((notes) => {
      if (!(entryId in notes)) return notes;
      const copy = { ...notes };
      delete copy[entryId];
      return copy;
    });
  }, []);

  // 用户手动关闭 +Δt 列时自动清除残留的基准行横幅
  useEffect(() => {
    if (!pane.formatting.showDeltaTime && deltaBaseEntry !== null) {
      setDeltaBaseEntry(null);
    }
  }, [pane.formatting.showDeltaTime, deltaBaseEntry]);

  /** 更新单条书签备注（空字符串自动删除键） */
  const handleUpdateBookmarkNote = useCallback((entryId: number, note: string) => {
    const trimmed = note.trim();
    setBookmarkNotes((prev) => {
      if (!trimmed) {
        if (!(entryId in prev)) return prev;
        const copy = { ...prev };
        delete copy[entryId];
        return copy;
      }
      if (prev[entryId] === trimmed) return prev;
      return { ...prev, [entryId]: trimmed };
    });
  }, []);

  /** 一键清空当前窗格全部书签 */
  const handleClearBookmarks = useCallback(() => {
    setBookmarkedIds([]);
    setBookmarkNotes({});
    setBookmarkIndices([]);
    setBookmarkCursor(-1);
  }, []);

  /** 带确认对话框的清空书签请求 */
  const requestClearBookmarks = useCallback(() => {
    if (bookmarkedIdsRef.current.length === 0) return;
    setConfirmClearBookmarks(true);
  }, []);

  /** 设置行级耗时差（+Δt）基准行并自动展开 +Δt 列 */
  const handleSetDeltaBase = useCallback(
    (entry: LogEntry) => {
      setDeltaBaseEntry({
        id: entry.id,
        timestampSec: entry.timestampSec,
        timestampNanos: entry.timestampNanos,
      });
      if (!paneRef.current.formatting.showDeltaTime) {
        onUpdatePane({
          formatting: {
            ...paneRef.current.formatting,
            showDeltaTime: true,
            preset: "custom",
          },
        });
      }
    },
    [onUpdatePane]
  );

  const handleClearDeltaBase = useCallback(() => {
    setDeltaBaseEntry(null);
  }, []);

  // 仅在书签集合、过滤条件/流或发生淘汰（节流 evictTick）时重算书签下标，尾部追加不改变已有下标
  useEffect(() => {
    if (!streamKey || bookmarkedIds.length === 0) {
      setBookmarkIndices([]);
      return;
    }
    let cancelled = false;
    resolveEntryIndices(pane.id, bookmarkedIds)
      .then((pairs) => {
        if (!cancelled) {
          const next = pairs.map(([, idx]) => idx);
          setBookmarkIndices((prev) =>
            prev.length === next.length && prev.every((v, i) => v === next[i])
              ? prev
              : next
          );
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBookmarkIndices((prev) => (prev.length === 0 ? prev : []));
        }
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
    setScrollToReq({ index: bookmarkIndices[nextPos], nonce: Date.now(), selectAndFlash: true });
  };

  /** 快捷级别筛选芯片互斥切换：All / W+ / E+ / Crash */
  const applyQuickLevel = (mode: "all" | "warn" | "error" | "crash") => {
    applyAndRecordQuery(applyQuickLevelQuery(pane.query, mode));
  };

  const activeQuickLevel = useMemo(() => detectActiveQuickLevel(pane.query), [pane.query]);
  const hideSysBufferActive = useMemo(() => isHideSystemBufferActive(pane.query), [pane.query]);

  // 检测当前查询语句中激活的包名别名，用于高亮顶部快捷别名芯片（复用引号与括号边界感知的词法匹配）
  const activeAliasInQuery = useMemo(() => {
    for (const key of Object.keys(aliases)) {
      if (isPackageAliasActive(pane.query, key)) {
        return key;
      }
    }
    return null;
  }, [pane.query, aliases]);

  const handleClearViewOnly = useCallback(() => {
    void handleClear(false);
  }, [handleClear]);

  const handleClearDeviceBuffer = useCallback(() => {
    void handleClear(true);
  }, [handleClear]);

  /** 点击快捷别名芯片：若已存在则移除；否则互斥替换掉所有既有正向 `package:` / `pkg:` 并在开头插入 `package:<alias>` */
  const toggleQuickAlias = (aliasKey: string) => {
    applyAndRecordQuery(togglePackageAliasQuery(pane.query, aliasKey));
  };

  const handleToggleFind = useCallback(() => {
    const nextOpen = !paneRef.current.findOpen;
    onUpdatePane({ findOpen: nextOpen });
    if (nextOpen) {
      requestAnimationFrame(() => findInputRef.current?.focus());
    }
  }, [onUpdatePane, findInputRef]);

  const handleClearDefault = useCallback(() => {
    void handleClear();
  }, [handleClear]);

  const handleUpdateFormatting = useCallback(
    (next: FormattingOptions) => onUpdatePane({ formatting: next }),
    [onUpdatePane]
  );

  const handleToggleBottomTab = useCallback(
    (tab: BottomToolTab) => setBottomTab((cur) => (cur === tab ? null : tab)),
    []
  );

  return (
    <div
      ref={paneRootRef}
      data-pane-id={pane.id}
      className={`logcat-pane ${canCloseSplit ? "split-pane" : ""} ${isFocused ? "focused-pane" : ""}`}
      onMouseDown={onFocus}
      onFocusCapture={onFocus}
    >
      {paneToast && (
        <div className="pane-toast-host">
          <div role="status" className="ij-balloon">
            <span>{paneToast}</span>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 18, height: 18 }}
              aria-label={t.close}
              onClick={() => setPaneToast(null)}
            >
              <X size={12} strokeWidth={1.5} />
            </button>
          </div>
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
              abortRecordingIfSerialChanges(serial);
              setExpandedFoldIds([]);
              const nextDev = devices.find((d) => d.serial === serial);
              const nextQuery = adjustQueryForDeviceSwitch(
                platformDescriptor,
                getDevicePlatformDescriptor(nextDev, serial),
                pane.query
              );
              onUpdatePane({
                deviceSerial: serial,
                minEntryId: 0,
                isPaused: false,
                pausedMaxId: null,
                ...(nextQuery !== undefined ? { query: nextQuery } : {}),
              });
            }}
            onRemoveOffline={async (serialToRemove) => {
              if (onRemoveOfflineDevice) {
                await onRemoveOfflineDevice(serialToRemove);
                return;
              }
              try {
                await removeOfflineDevice(serialToRemove);
              } catch (e) {
                showPaneToast(t.toastActionFailed(formatBackendError(e, t)));
              }
            }}
          />

          <button
            type="button"
            className="icon-btn"
            title={t.wifiAdbTitle}
            aria-label={t.wifiAdbTitle}
            onClick={onOpenWifiModal}
          >
            <Wifi size={14} strokeWidth={1.5} aria-hidden="true" />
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
                type="button"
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
          {deviceCaps.foregroundApp && (
            <button
              type="button"
              className="icon-btn"
              style={{ width: 20, height: 20 }}
              title={needOnline(t.foregroundAppTip)}
              aria-label={needOnline(t.foregroundAppTip)}
              aria-disabled={!isLiveDeviceOnline}
              onClick={() => {
                if (!isLiveDeviceOnline) return;
                handleFilterForegroundApp();
              }}
            >
              <Crosshair size={12} strokeWidth={1.5} />
            </button>
          )}

          <button
            type="button"
            className="icon-btn"
            style={{ width: 20, height: 20 }}
            title={t.configureAliasesTip}
            aria-label={t.configureAliasesTip}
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
              type="button"
              className={`alias-chip ${activeQuickLevel === lv.id ? "active" : ""}`}
              style={{ padding: "0 5px", fontSize: 11 }}
              title={lv.tip}
              onClick={() => applyQuickLevel(lv.id)}
            >
              {lv.label}
            </button>
          ))}
          {platformDescriptor.supportsHideSystemBufferChip && (
            <button
              type="button"
              className={`alias-chip ${hideSysBufferActive ? "active" : ""}`}
              style={{ padding: "0 5px", fontSize: 11 }}
              title={t.quickHideSysTip}
              aria-pressed={hideSysBufferActive}
              onClick={() => applyAndRecordQuery(toggleHideSystemBufferQuery(pane.query))}
            >
              {t.quickHideSys}
            </button>
          )}
        </div>

        <button
          ref={quickFiltersBtnRef}
          type="button"
          className={`icon-btn pane-filters-overflow-btn ${showQuickFiltersMenu ? "active" : ""}`}
          title={t.paneQuickFiltersTip}
          aria-label={t.paneQuickFiltersTip}
          aria-haspopup="true"
          aria-expanded={showQuickFiltersMenu}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const left = Math.max(8, Math.min(rect.left, window.innerWidth - 280));
            const top = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 140));
            setQuickFiltersPos({ left, top });
            setShowQuickFiltersMenu((v) => !v);
          }}
        >
          <SlidersHorizontal size={13} strokeWidth={1.5} aria-hidden="true" />
          {(activeAliasInQuery !== null || activeQuickLevel !== "all" || hideSysBufferActive) && (
            <span className="pane-filters-overflow-dot" aria-hidden="true" />
          )}
        </button>

        <QueryBar
          paneId={pane.id}
          t={t}
          query={pane.query}
          onChangeQuery={handleChangeQuery}
          caseSensitive={pane.caseSensitive}
          onToggleCaseSensitive={handleToggleCaseSensitive}
          queryError={evalRes.queryError}
          filteredCount={evalRes.filteredCount}
          aliases={aliases}
          suggestions={suggestions}
          history={history}
          onSaveHistory={onSaveHistory}
          onToggleStarHistory={onToggleStarHistory}
          onDeleteHistory={onDeleteHistory}
          onOpenAliasesModal={onOpenAliasesModal}
          autocompleteShortcut={resolvedKeymap.triggerAutocomplete}
          onEscapeToViewport={focusViewport}
        />

        {isRecording && (
          <button
            type="button"
            className="pane-recording-pill mono"
            title={`${t.stopRecordScreen} (${formattedRecordTimer})`}
            aria-label={`${t.stopRecordScreen} (${formattedRecordTimer})`}
            disabled={isStoppingRecord}
            onClick={() => void handleToggleRecord()}
          >
            <span className="recording-pulse-dot" aria-hidden="true" />
            <span>{formattedRecordTimer}</span>
          </button>
        )}

        {onSplitHorizontal && (
          <button
            type="button"
            className="icon-btn pane-header-action"
            title={splitRightTooltip}
            aria-label={splitRightTooltip}
            onClick={onSplitHorizontal}
          >
            <Columns2 size={13} strokeWidth={1.5} aria-hidden="true" />
          </button>
        )}

        {onSplitVertical && (
          <button
            type="button"
            className="icon-btn pane-header-action"
            title={splitDownTooltip}
            aria-label={splitDownTooltip}
            onClick={onSplitVertical}
          >
            <Rows2 size={13} strokeWidth={1.5} aria-hidden="true" />
          </button>
        )}

        {canCloseSplit && (
          <button
            type="button"
            className="icon-btn pane-header-action"
            title={closeSplitTooltip}
            aria-label={closeSplitTooltip}
            onClick={onClosePane}
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}

        <PaneBufferBar
          paneId={pane.id}
          maxBufferMb={settings.maxBufferMb}
          isOfflineFile={Boolean(selectedDevice?.isOfflineFile)}
          t={t}
        />
      </div>

      {/* 窗格主体：左侧垂直操作工具栏 + 右侧查找栏/状态横幅/日志视口/崩溃抽屉 */}
      <div className="pane-body">
        <LogcatPaneToolbar
          t={t}
          findOpen={pane.findOpen}
          findBtnTooltip={findBtnTooltip}
          clearBtnTooltip={clearBtnTooltip}
          hasActiveStream={hasActiveStream}
          clearDeviceOnClear={settings.clearDeviceOnClear && deviceCaps.clearDeviceBuffer}
          isLiveDeviceOnline={isLiveDeviceOnline}
          isPaused={pane.isPaused}
          autoScroll={pane.autoScroll}
          hasFilteredLogs={evalRes.filteredCount > 0}
          crashCount={evalRes.crashCount}
          formatting={pane.formatting}
          bottomTab={bottomTab}
          bookmarkedCount={bookmarkedIds.length}
          visibleBookmarkCount={bookmarkIndices.length}
          deviceModel={selectedDevice?.model ?? ""}
          deviceSerial={pane.deviceSerial}
          deviceCapabilities={deviceCaps}
          mappingPath={settings.mappingPath}
          mappingInfo={mappingInfo}
          recentMappings={recentMappings}
          isTakingScreenshot={isTakingScreenshot}
          isRecording={isRecording}
          isStartingRecord={isStartingRecord}
          isStoppingRecord={isStoppingRecord}
          formattedRecordTimer={formattedRecordTimer}
          scrcpyStatus={scrcpyStatus}
          isLaunchingScrcpy={isLaunchingScrcpy}
          isScrcpyRunning={isScrcpyRunning}
          isOpeningMirror={isOpeningMirror}
          isMirrorRunning={isMirrorRunning}
          clipboardSyncing={clipboardSyncing}
          pickingDialogRef={pickingDialogRef}
          paneMountedRef={paneMountedRef}
          showIoMenu={showIoMenu}
          setShowIoMenu={setShowIoMenu}
          needOnline={needOnline}
          onToggleFind={handleToggleFind}
          onClear={handleClearDefault}
          onTogglePause={handleTogglePause}
          onRestart={handleRestart}
          onJumpToLatest={handleJumpToLatest}
          onUpdateFormatting={handleUpdateFormatting}
          onOpenModifyViews={onOpenModifyViews}
          onToggleBottomTab={handleToggleBottomTab}
          onChangeMappingPath={onChangeMappingPath}
          onReloadMapping={onReloadMapping}
          onClearRecentMappings={onClearRecentMappings}
          onScreenshot={onScreenshotStable}
          onToggleRecord={handleToggleRecord}
          onLaunchScrcpy={onLaunchScrcpyStable}
          onOpenMirror={onOpenMirrorStable}
          onPullClipboard={onPullClipboardStable}
          onPushClipboard={onPushClipboardStable}
          onExport={onExportStable}
          onImport={handleImport}
          onShowToast={showPaneToast}
        />

        <div className="log-area-col">
          {/* 内联页内查找栏（Cmd+F） */}
          {pane.findOpen && (
            <LogcatPaneFindBar
              t={t}
              findInputRef={findInputRef}
              findQuery={pane.findQuery}
              findCaseSensitive={pane.findCaseSensitive}
              findRegex={pane.findRegex}
              paneQuery={pane.query}
              paneCaseSensitive={pane.caseSensitive}
              findHitsCount={findHits.length}
              activeFindPos={activeFindPos}
              findError={findError}
              jumpFindHit={jumpFindHit}
              onUpdatePane={onUpdatePane}
              onApplyAndRecordQuery={applyAndRecordQuery}
              onCloseFind={handleCloseFind}
            />
          )}

          <LogcatPaneBanners
            t={t}
            selectedDevice={selectedDevice}
            platformDescriptor={platformDescriptor}
            supportsDevicePair={Boolean(deviceCaps.devicePair)}
            isPairingDevice={isPairingIos}
            isLiveDeviceOnline={isLiveDeviceOnline}
            minEntryId={pane.minEntryId}
            bufferFirstEntryId={evalRes.bufferFirstEntryId ?? 0}
            truncatedDismissed={Boolean(
              selectedDevice && dismissedTruncatedSerials[selectedDevice.serial]
            )}
            streamStatus={streamStatus}
            onPairDevice={() => void handlePairIos()}
            onRefreshDevices={() => {
              if (onRefreshDevices) {
                onRefreshDevices();
              } else {
                listConnectedDevices().catch(() => {});
              }
            }}
            onDismissTruncated={(serial) =>
              setDismissedTruncatedSerials((prev) => ({
                ...prev,
                [serial]: true,
              }))
            }
            onRestoreCleared={handleRestoreCleared}
            onRestartStream={() => void handleRestart()}
          />

          {/* 日志视口：cacheResetKey 覆盖影响行集合或映射关系的条件；仅焦点窗格且开启联动时向外广播时间轴锚点 */}
          <div style={{ position: "relative", display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
            {timelineSyncNotice && (
              <div
                key={timelineSyncNotice.nonce}
                role="status"
                className={`timeline-sync-badge mono ${
                  Math.abs(timelineSyncNotice.deltaMs) > 2000 ? "warn" : ""
                }`}
              >
                {Math.abs(timelineSyncNotice.deltaMs) <= 5
                  ? t.timelineSyncExact
                  : Math.abs(timelineSyncNotice.deltaMs) > 2000
                    ? t.timelineSyncLargeOffset(formatDeltaTime(timelineSyncNotice.deltaMs))
                    : t.timelineSyncOffset(formatDeltaTime(timelineSyncNotice.deltaMs))}
              </div>
            )}
          <LogViewport
            t={t}
            paneId={pane.id}
            deviceSerial={pane.deviceSerial}
            isLiveDeviceOnline={isLiveDeviceOnline}
            platformDescriptor={platformDescriptor}
            deviceCapabilities={deviceCaps}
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
            onClearViewOnly={handleClearViewOnly}
            onClearDeviceBuffer={handleClearDeviceBuffer}
            onOpenStorageForPackage={handleOpenStorageForPackage}
            onOpenApkInspector={handleOpenApkInspector}
            actionsRef={viewportActionsRef}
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
            onStaleSlice={requestResync}
            keymap={resolvedKeymap}
            bookmarkedIds={bookmarkedIds}
            bookmarkIndices={bookmarkIndices}
            onToggleBookmark={handleToggleBookmark}
            onClearBookmarks={requestClearBookmarks}
            deltaBaseEntry={deltaBaseEntry}
            onSetDeltaBase={handleSetDeltaBase}
            onClearDeltaBase={handleClearDeltaBase}
            onSelectionChange={handleViewportSelectionChange}
            onOpenDetail={handleViewportOpenDetail}
            adbReady={adbReady || !platformDescriptor.requiresAdb}
            iosActive={iosEffectiveEnabled}
            hasDevices={devices.length > 0}
            onResume={handleJumpToLatest}
            canRestoreCleared={
              pane.minEntryId > 0 &&
              (evalRes.bufferFirstEntryId ?? 0) > 0 &&
              (evalRes.bufferFirstEntryId ?? 0) < pane.minEntryId
            }
            onRestoreCleared={handleRestoreCleared}
            hasQuery={pane.query.trim().length > 0}
            emptyKind={emptyKind}
            onOpenSettings={onOpenSettings}
            onOpenWifi={onOpenWifiModal}
            onImportFile={handleImport}
            onShowToast={showPaneToast}
          />
          </div>

          {/* 统一可拖拽调高的底部 Tool Window（Crash / ANR、Log Detail 与 Bookmarks 切换） */}
          {bottomTab && (
            <BottomToolWindow
              t={t}
              activeTab={bottomTab}
              height={bottomHeight}
              crashCount={evalRes.crashCount}
              bookmarkCount={bookmarkedIds.length}
              onChangeTab={setBottomTab}
              onChangeHeight={setBottomHeight}
              onClose={() => setBottomTab(null)}
            >
              {bottomTab === "crash" ? (
                <CrashSummaryDrawer
                  t={t}
                  items={crashItems}
                  timestampFormat={pane.formatting.timestampFormat}
                  externalEditorCmd={settings.externalEditorCmd}
                  projectRoot={settings.projectRoot || ""}
                  onJumpToIndex={(idx) => {
                    onUpdatePane({ autoScroll: false });
                    setScrollToReq({ index: idx, nonce: Date.now(), selectAndFlash: true });
                  }}
                  onOpenRetraceModal={deviceCaps.mapping ? onOpenRetraceModal : undefined}
                  onOpenApkInspector={deviceCaps.apkInspector ? handleOpenApkInspector : undefined}
                  onShowToast={showPaneToast}
                  onClose={() => setBottomTab(null)}
                  embedded
                />
              ) : bottomTab === "bookmarks" ? (
                <BookmarksDrawer
                  t={t}
                  paneId={pane.id}
                  streamKey={streamKey}
                  cacheResetKey={cacheResetKey}
                  bookmarkedIds={bookmarkedIds}
                  bookmarkIndices={bookmarkIndices}
                  bookmarkNotes={bookmarkNotes}
                  onUpdateNote={handleUpdateBookmarkNote}
                  deviceLabel={selectedDevice?.model || pane.deviceSerial}
                  query={pane.query}
                  onShowToast={showPaneToast}
                  timestampFormat={pane.formatting.timestampFormat}
                  onJumpToIndex={(idx) => {
                    onUpdatePane({ autoScroll: false });
                    setScrollToReq({ index: idx, nonce: Date.now(), selectAndFlash: true });
                  }}
                  onJumpStep={(delta) => {
                    onUpdatePane({ autoScroll: false });
                    jumpBookmark(delta);
                  }}
                  onRemoveBookmark={handleRemoveBookmark}
                  onClearBookmarks={requestClearBookmarks}
                  onClearFilter={() => applyAndRecordQuery("")}
                  embedded
                />
              ) : (
                <LogDetailDrawer
                  t={t}
                  streamKey={streamKey}
                  streamEpoch={streamEpoch}
                  mappingReloadTick={mappingReloadTick}
                  entry={selectedEntry}
                  timestampFormat={pane.formatting.timestampFormat}
                  externalEditorCmd={settings.externalEditorCmd}
                  projectRoot={settings.projectRoot || ""}
                  allowRetrace={deviceCaps.mapping}
                  onOpenApkInspector={deviceCaps.apkInspector ? handleOpenApkInspector : undefined}
                  onShowToast={showPaneToast}
                  onClose={() => setBottomTab(null)}
                  embedded
                />
              )}
            </BottomToolWindow>
          )}
        </div>
      </div>

      {showQuickFiltersMenu &&
        quickFiltersPos &&
        createPortal(
          <div
            ref={quickFiltersMenuRef}
            className="popup-menu pane-filters-popover"
            style={{ left: quickFiltersPos.left, top: quickFiltersPos.top }}
            aria-label={t.paneQuickFiltersTip}
          >
            <div className="pane-filters-popover-row">
              {Object.keys(aliases).map((aliasKey) => {
                const configured = (aliases[aliasKey] || []).length > 0;
                const isActive = activeAliasInQuery === aliasKey;
                return (
                  <button
                    key={aliasKey}
                    type="button"
                    className={`alias-chip ${isActive ? "active" : ""}`}
                    onClick={() => {
                      setShowQuickFiltersMenu(false);
                      if (!configured) onOpenAliasesModal();
                      else toggleQuickAlias(aliasKey);
                    }}
                  >
                    <span>{aliasKey}</span>
                    {!configured && <span style={{ opacity: 0.55 }}>?</span>}
                  </button>
                );
              })}
              {deviceCaps.foregroundApp && (
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 22, height: 22 }}
                  title={needOnline(t.foregroundAppTip)}
                  aria-label={needOnline(t.foregroundAppTip)}
                  aria-disabled={!isLiveDeviceOnline}
                  onClick={() => {
                    if (!isLiveDeviceOnline) return;
                    setShowQuickFiltersMenu(false);
                    handleFilterForegroundApp();
                  }}
                >
                  <Crosshair size={12} strokeWidth={1.5} />
                </button>
              )}
              <button
                type="button"
                className="icon-btn"
                style={{ width: 22, height: 22 }}
                title={t.configureAliasesTip}
                aria-label={t.configureAliasesTip}
                onClick={() => {
                  setShowQuickFiltersMenu(false);
                  onOpenAliasesModal();
                }}
              >
                <SlidersHorizontal size={12} strokeWidth={1.5} />
              </button>
            </div>
            <div className="pane-filters-popover-row">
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
                  type="button"
                  className={`alias-chip ${activeQuickLevel === lv.id ? "active" : ""}`}
                  style={{ padding: "0 6px", fontSize: 11 }}
                  title={lv.tip}
                  onClick={() => {
                    applyQuickLevel(lv.id);
                    setShowQuickFiltersMenu(false);
                  }}
                >
                  {lv.label}
                </button>
              ))}
              {platformDescriptor.supportsHideSystemBufferChip && (
                <button
                  type="button"
                  className={`alias-chip ${hideSysBufferActive ? "active" : ""}`}
                  style={{ padding: "0 6px", fontSize: 11 }}
                  title={t.quickHideSysTip}
                  aria-pressed={hideSysBufferActive}
                  onClick={() => {
                    applyAndRecordQuery(toggleHideSystemBufferQuery(pane.query));
                    setShowQuickFiltersMenu(false);
                  }}
                >
                  {t.quickHideSys}
                </button>
              )}
            </div>
          </div>,
          document.body
        )}

      {confirmClearBookmarks && (
        <ConfirmModal
          title={t.confirmClearBookmarksTitle}
          message={t.confirmClearBookmarksMsg(
            bookmarkedIds.length,
            Object.keys(bookmarkNotes).length
          )}
          confirmLabel={t.confirmBtn}
          cancelLabel={t.cancel}
          danger
          onCancel={() => setConfirmClearBookmarks(false)}
          onConfirm={() => {
            setConfirmClearBookmarks(false);
            handleClearBookmarks();
          }}
        />
      )}
    </div>
  );
});
