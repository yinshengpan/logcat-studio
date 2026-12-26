/**
 * @file 单个 Logcat 日志窗格组件（LogcatPane）
 *
 * 每个分屏窗格独立管理一条设备或离线日志流，核心职责包括：
 * 1. 顶部栏：设备选择器（支持在线 ADB 设备与离线 `.logcat`/`.json` 文件）、Wi-Fi ADB 入口、快捷包名别名芯片（mine 等）、查询过滤栏（`QueryBar`）与关闭分屏按钮；
 * 2. 左侧工具栏：清空、暂停/恢复、重启日志流、滚动到底部、崩溃/ANR 汇总抽屉开关、软换行、列格式预设、设备截图/录屏及导入导出；
 * 3. 状态横幅与查找：Cmd+F 页内查找栏、查询语法错误提示、USB 未授权/离线警告、流重连状态提示（`streamStatus`）；
 * 4. 查询同步与事件联动：采用单飞合并（single-flight coalescing）防抖/节流机制调用 `sync_pane_query`，并联动 `LogViewport` 与非模态 `CrashSummaryDrawer` 以及多窗格时间轴同步。
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  adbPullDeviceClipboard,
  adbPushDeviceClipboard,
  exportPaneLogs,
  findIndexByTimestamp,
  getAutocompleteSuggestions,
  getForegroundPackage,
  getPaneCrashes,
  importLogcatFile,
  launchScrcpy,
  listConnectedDevices,
  openStorageWindow,
  removeOfflineDevice,
  resolveEntryIndices,
  takeDeviceScreenshot,
  type ScrcpyStatus,
} from "../api/tauri";
import { usePaneStreamSync } from "../hooks/usePaneStreamSync";
import { usePaneRecording } from "../hooks/usePaneRecording";
import { usePaneSearch } from "../hooks/usePaneSearch";
import { getModalStackSize } from "../hooks/useFocusTrap";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Bookmark, BookmarkX, ChevronDown, ChevronUp, ClipboardCopy, ClipboardPaste, Columns2, Crosshair, FileCode2, FileText, Filter, Loader2, MonitorSmartphone, Rows2, Search, SlidersHorizontal, Wifi, X } from "lucide-react";
import { formatMappingDisplayLabel } from "../utils/mappingHistory";
import { isRecordableFilterQuery } from "../utils/filterHistory";
import {
  applyQuickLevelQuery,
  detectActiveQuickLevel,
  isPackageAliasActive,
  quoteQueryValue,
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
  PauseIcon,
  RecordIcon,
  RestartIcon,
  ResumeIcon,
  ScreenshotIcon,
  ScrollEndIcon,
  SoftWrapIcon,
} from "./Icons";
import { LogViewport, type LogViewportActions } from "./LogViewport";
import { QueryBar } from "./QueryBar";
import { parseTooltipContent } from "./GlobalTooltip";
import { matchesShortcut, resolveKeymap, withShortcutTooltip } from "../utils/keymap";
import { BookmarksDrawer } from "./BookmarksDrawer";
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
  /** 向父组件上报当前窗格日志流异常状态（重连/出错，正常时为 null），供状态栏展示 */
  onStreamStatusChange?: (
    paneId: string,
    status: { state: string; attempt: number } | null
  ) => void;
  /** 本机 scrcpy 探测状态（未安装或未探测到时不渲染投屏按钮） */
  scrcpyStatus?: ScrcpyStatus | null;
  /** 当前正在运行 scrcpy 投屏的设备序列号列表 */
  activeScrcpySerials?: string[];
  /** 重新探测本机 scrcpy（如启动时发现已卸载） */
  onRefreshScrcpy?: (force?: boolean) => void;
  /** 当前 ADB 是否已探测就绪 */
  adbReady?: boolean;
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
  onStreamStatusChange,
  scrcpyStatus = null,
  activeScrcpySerials = [],
  onRefreshScrcpy,
  adbReady = true,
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
  onReportStats,
  onSuggestionsUpdated,
  timelineSyncEnabled = false,
  timelineSyncTarget = null,
  onEmitTimelineAnchor,
}) => {
  const resolvedKeymap = useMemo(() => resolveKeymap(settings.keymap), [settings.keymap]);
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
  } | null>(null);
  const [showFmtMenu, setShowFmtMenu] = useState(false);
  const [fmtMenuPos, setFmtMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [showIoMenu, setShowIoMenu] = useState(false);
  const [ioMenuPos, setIoMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [showMappingMenu, setShowMappingMenu] = useState(false);
  const [mappingMenuPos, setMappingMenuPos] = useState<{ left: number; top: number } | null>(null);
  const fmtMenuWrapRef = useRef<HTMLDivElement>(null);
  const ioMenuWrapRef = useRef<HTMLDivElement>(null);
  const mappingMenuWrapRef = useRef<HTMLDivElement>(null);
  const fmtBtnRef = useRef<HTMLButtonElement>(null);
  const ioBtnRef = useRef<HTMLButtonElement>(null);
  const mappingBtnRef = useRef<HTMLButtonElement>(null);
  const fmtMenuRef = useRef<HTMLDivElement>(null);
  const ioMenuRef = useRef<HTMLDivElement>(null);
  const mappingMenuRef = useRef<HTMLDivElement>(null);
  const [isTakingScreenshot, setIsTakingScreenshot] = useState(false);
  const screenshotSeqRef = useRef(0);
  const [isLaunchingScrcpy, setIsLaunchingScrcpy] = useState(false);
  const launchingScrcpyRef = useRef(false);
  const scrcpySeqRef = useRef(0);
  const fgPkgSeqRef = useRef(0);
  const [clipboardSyncing, setClipboardSyncing] = useState<"pull" | "push" | null>(null);
  const clipSyncSeqRef = useRef(0);
  const paneMountedRef = useRef(true);
  useEffect(() => {
    paneMountedRef.current = true;
    return () => {
      paneMountedRef.current = false;
    };
  }, []);
  const [bookmarkedIds, setBookmarkedIds] = useState<number[]>([]);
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
    },
    []
  );
  /** 底部统一 Tool Window 当前激活 Tab（crash / detail / null）与可拖拽高度 */
  const [bottomTab, setBottomTab] = useState<BottomToolTab | null>(null);
  const [dismissedTruncatedSerials, setDismissedTruncatedSerials] = useState<Record<string, boolean>>({});
  const [bottomHeight, setBottomHeight] = useState(230);
  const [crashItems, setCrashItems] = useState<CrashSummaryItem[]>([]);
  /** 用户在视口中手动点开展开的折叠分组首行 ID 集合 */
  const [expandedFoldIds, setExpandedFoldIds] = useState<number[]>([]);
  const paneRef = useRef(pane);
  paneRef.current = pane;

  const selectedDevice = useMemo(
    () => devices.find((d) => d.serial === pane.deviceSerial),
    [devices, pane.deviceSerial]
  );
  const isOfflineFile = Boolean(selectedDevice?.isOfflineFile);
  const isLiveDeviceOnline = Boolean(
    selectedDevice && !selectedDevice.isOfflineFile && selectedDevice.state === "device"
  );

  const handleStreamReset = useCallback(() => {
    setExpandedFoldIds([]);
    setBookmarkedIds([]);
    setSelectedEntry(null);
    setCrashItems([]);
    setBookmarkIndices([]);
    setBookmarkCursor(-1);
    setScrollToReq(null);
    clipSyncSeqRef.current += 1;
    screenshotSeqRef.current += 1;
    scrcpySeqRef.current += 1;
    launchingScrcpyRef.current = false;
    fgPkgSeqRef.current += 1;
    setClipboardSyncing(null);
    setIsTakingScreenshot(false);
    setIsLaunchingScrcpy(false);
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
    settingsBuffers: settings.buffers,
    clearDeviceOnClear: settings.clearDeviceOnClear,
    aliases,
    aliasesSyncedTick,
    foldRules,
    expandedFoldIds,
    t,
    onUpdatePane,
    onReportStats,
    onScrollToIndex: setScrollToReq,
    onStreamReset: handleStreamReset,
    showPaneToast,
  });

  const hasActiveStream = isLiveDeviceOnline || (isOfflineFile && Boolean(streamKey));

  /** 需要在线设备才能使用的工具栏按钮：置灰时在提示中说明原因 */
  const needOnline = (label: string) =>
    isLiveDeviceOnline ? label : `${label}${t.requiresOnlineDevice}`;
  const clearBtnTooltip =
    settings.clearDeviceOnClear && !isLiveDeviceOnline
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
    onStreamStatusChange?.(
      pane.id,
      streamStatus ? { state: streamStatus.state, attempt: streamStatus.attempt } : null
    );
  }, [pane.id, streamStatus, onStreamStatusChange]);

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
    onRecordingStatusChange,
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

  // 消除焦点盲区（R17）：当前窗格处于焦点激活态时，即使焦点已移至底部详情/书签抽屉或顶栏芯片，
  // 按 toggleBookmark / copySelected 仍响应当前选中日志行（但绝不劫持输入框、弹出菜单、其他停靠面板或原生文本拖选复制）
  useEffect(() => {
    if (!isFocused) return;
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
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isFocused, resolvedKeymap.toggleBookmark, resolvedKeymap.copySelected]);

  const handleOpenStorageForPackage = useCallback(
    (pkg: string) => {
      if (!isLiveDeviceOnline || !pane.deviceSerial) return;
      openStorageWindow({ serial: pane.deviceSerial, packageName: pkg }).catch((e) => {
        showPaneToast(t.toastActionFailed(String(e)));
      });
    },
    [isLiveDeviceOnline, pane.deviceSerial, showPaneToast, t]
  );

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
    // 仅当窗格尚未绑定设备时自动挑选首选在线设备；
    // 若已绑定设备因重启/拔插暂时消失，保留原 deviceSerial 以便 usePaneStreamSync 留存历史日志、书签与详情现场
    if (!pane.deviceSerial) {
      const preferred = devices.find((d) => !d.isOfflineFile && d.state === "device") || devices[0];
      onUpdatePane({
        deviceSerial: preferred.serial,
        minEntryId: 0,
        isPaused: false,
        pausedMaxId: null,
      });
    }
  }, [devices, pane.deviceSerial]);

  // 点击外部区域、按 Esc 或 Tab 时自动关闭工具栏的格式化 / 导入导出 / Mapping 菜单并归还焦点
  useEffect(() => {
    if (!showFmtMenu && !showIoMenu && !showMappingMenu) return;
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (showFmtMenu && fmtMenuWrapRef.current && !fmtMenuWrapRef.current.contains(target)) {
        setShowFmtMenu(false);
      }
      if (showIoMenu && ioMenuWrapRef.current && !ioMenuWrapRef.current.contains(target)) {
        setShowIoMenu(false);
      }
      if (
        showMappingMenu &&
        mappingMenuWrapRef.current &&
        !mappingMenuWrapRef.current.contains(target)
      ) {
        setShowMappingMenu(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || getModalStackSize() > 0) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        const restoreBtn = showFmtMenu
          ? fmtBtnRef.current
          : showIoMenu
          ? ioBtnRef.current
          : mappingBtnRef.current;
        setShowFmtMenu(false);
        setShowIoMenu(false);
        setShowMappingMenu(false);
        requestAnimationFrame(() => restoreBtn?.focus({ preventScroll: true }));
      } else if (e.key === "Tab") {
        setShowFmtMenu(false);
        setShowIoMenu(false);
        setShowMappingMenu(false);
      }
    };
    const closeAllMenus = () => {
      setShowFmtMenu(false);
      setShowIoMenu(false);
      setShowMappingMenu(false);
    };
    const onResize = () => closeAllMenus();
    const toolbarEl = fmtMenuWrapRef.current?.closest(".left-toolbar");
    const onToolbarScroll = () => closeAllMenus();
    document.addEventListener("mousedown", onDocDown);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    toolbarEl?.addEventListener("scroll", onToolbarScroll, { passive: true });
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
      toolbarEl?.removeEventListener("scroll", onToolbarScroll);
    };
  }, [showFmtMenu, showIoMenu, showMappingMenu]);

  /** 计算工具栏锚点弹出菜单在视口内的安全初始坐标（统一 3 套工具栏浮层定位）。 */
  const computeAnchoredPopupPos = (
    anchor: HTMLElement,
    menuWidth: number,
    menuHeight: number,
    minTop = 0
  ): { left: number; top: number } => {
    const rect = anchor.getBoundingClientRect();
    return {
      left: Math.min(rect.right + 4, window.innerWidth - menuWidth),
      top: Math.max(minTop, Math.min(rect.top, window.innerHeight - menuHeight)),
    };
  };

  // 菜单初次打开时基于整数 offsetWidth/offsetHeight 夹逼至视口（1px 容差防震荡），且仅聚焦一次
  const clampToolbarMenuToViewport = (
    el: HTMLDivElement | null,
    pos: { left: number; top: number } | null,
    setPos: React.Dispatch<React.SetStateAction<{ left: number; top: number } | null>>
  ) => {
    if (!el || !pos) return;
    const pad = 8;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const nextLeft = Math.round(Math.max(pad, Math.min(pos.left, window.innerWidth - w - pad)));
    const nextTop = Math.round(Math.max(pad, Math.min(pos.top, window.innerHeight - h - pad)));
    if (Math.abs(nextLeft - pos.left) > 1 || Math.abs(nextTop - pos.top) > 1) {
      setPos({ left: nextLeft, top: nextTop });
    }
  };

  useLayoutEffect(() => {
    if (!showFmtMenu) return;
    clampToolbarMenuToViewport(fmtMenuRef.current, fmtMenuPos, setFmtMenuPos);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showFmtMenu]);
  useLayoutEffect(() => {
    if (!showIoMenu) return;
    clampToolbarMenuToViewport(ioMenuRef.current, ioMenuPos, setIoMenuPos);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showIoMenu]);
  useLayoutEffect(() => {
    if (!showMappingMenu) return;
    clampToolbarMenuToViewport(mappingMenuRef.current, mappingMenuPos, setMappingMenuPos);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showMappingMenu]);

  useEffect(() => {
    if (showFmtMenu) fmtMenuRef.current?.focus({ preventScroll: true });
  }, [showFmtMenu]);
  useEffect(() => {
    if (showIoMenu) ioMenuRef.current?.focus({ preventScroll: true });
  }, [showIoMenu]);
  useEffect(() => {
    if (showMappingMenu) mappingMenuRef.current?.focus({ preventScroll: true });
  }, [showMappingMenu]);

  const handleToolbarMenuKeyDown = (
    e: React.KeyboardEvent<HTMLDivElement>,
    container: HTMLDivElement | null
  ) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || !container) return;
    const items = Array.from(
      container.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
    );
    if (items.length === 0) return;
    const currentIdx = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      items[currentIdx < 0 ? 0 : (currentIdx + 1) % items.length].focus({ preventScroll: true });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      items[currentIdx <= 0 ? items.length - 1 : currentIdx - 1].focus({ preventScroll: true });
    } else if (e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      items[0].focus({ preventScroll: true });
    } else if (e.key === "End") {
      e.preventDefault();
      e.stopPropagation();
      items[items.length - 1].focus({ preventScroll: true });
    } else if ((e.key === "Enter" || e.key === " ") && currentIdx >= 0) {
      e.preventDefault();
      e.stopPropagation();
      items[currentIdx].click();
    }
  };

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
  }, [streamKey, pane.isPaused, isLiveDeviceOnline]);

  // 汇总面板打开时仅在崩溃数量、过滤条件或淘汰发生（evictTick）时刷新崩溃/ANR 列表
  const crashRefreshKey = `${bottomTab}|${streamKey}|${pane.id}|${cacheResetKey}|${evalRes.crashCount}|${evictTick}`;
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
  }, [crashRefreshKey]);

  // 监听来自其他分屏窗格的时间轴同步广播，查找最接近目标时间戳的日志行并滚动居中
  useEffect(() => {
    if (!timelineSyncTarget || !streamKey) return;
    // 跳过自己发出的同步事件，防止自身重复滚动
    if (timelineSyncTarget.sourcePaneId === pane.id) return;
    let cancelled = false;
    findIndexByTimestamp({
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

  const isScrcpyRunning = Boolean(
    isLiveDeviceOnline && pane.deviceSerial && activeScrcpySerials.includes(pane.deviceSerial)
  );

  /** 启动当前窗格在线设备的 scrcpy 投屏（支持多设备并发、单设备运行中自动防重与跨设备切换竞态保护） */
  const handleLaunchScrcpy = async () => {
    if (
      !isLiveDeviceOnline ||
      !pane.deviceSerial ||
      launchingScrcpyRef.current ||
      isLaunchingScrcpy ||
      isScrcpyRunning
    ) {
      return;
    }
    const capturedSerial = pane.deviceSerial;
    const capturedModel = selectedDevice?.model || capturedSerial;
    const capturedApi = selectedDevice?.apiLevel ?? null;
    const seq = ++scrcpySeqRef.current;
    launchingScrcpyRef.current = true;
    setIsLaunchingScrcpy(true);
    try {
      await launchScrcpy(capturedSerial, capturedModel, capturedApi);
      if (
        !paneMountedRef.current ||
        scrcpySeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      showPaneToast(t.scrcpyLaunchedToast(capturedModel));
    } catch (e) {
      if (
        !paneMountedRef.current ||
        scrcpySeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      const msg = String(e);
      showPaneToast(t.scrcpyLaunchFailed(msg));
      if (msg.toLowerCase().includes("scrcpy not found")) {
        onRefreshScrcpy?.(true);
      }
    } finally {
      if (scrcpySeqRef.current === seq) {
        launchingScrcpyRef.current = false;
        if (paneMountedRef.current) {
          setIsLaunchingScrcpy(false);
        }
      }
    }
  };

  /** 抓取当前在线设备屏幕截图并打开预览弹窗（带防连点加载态与跨设备竞态保护） */
  const handleScreenshot = async () => {
    if (!isLiveDeviceOnline || !pane.deviceSerial || isTakingScreenshot) return;
    const capturedSerial = pane.deviceSerial;
    const capturedModel = selectedDevice?.model || capturedSerial;
    const seq = ++screenshotSeqRef.current;
    setIsTakingScreenshot(true);
    try {
      const dataUrl = await takeDeviceScreenshot(capturedSerial);
      if (
        !paneMountedRef.current ||
        screenshotSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      onOpenScreenshot(dataUrl, capturedModel);
    } catch (e) {
      if (
        !paneMountedRef.current ||
        screenshotSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      showPaneToast(t.toastActionFailed(`${t.errPrefixScreenshot}: ${e}`));
    } finally {
      if (paneMountedRef.current && screenshotSeqRef.current === seq) {
        setIsTakingScreenshot(false);
      }
    }
  };

  /** 将剪贴板文本压缩为单行短预览（按 Unicode 码点最多 40 字符，避免截断 Emoji 代理对） */
  const formatClipboardPreview = (text: string): string => {
    const singleLine = text.replace(/\s+/g, " ").trim();
    if (!singleLine) return t.clipWhitespaceSummary(text.length);
    const chars = Array.from(singleLine);
    return chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : singleLine;
  };

  /** 从当前在线设备读取剪贴板文本并直接写入电脑系统剪贴板 */
  const handlePullDeviceClipboard = async () => {
    if (!isLiveDeviceOnline || !pane.deviceSerial || clipboardSyncing) return;
    const capturedSerial = pane.deviceSerial;
    const seq = ++clipSyncSeqRef.current;
    setClipboardSyncing("pull");
    try {
      const text = await adbPullDeviceClipboard(capturedSerial);
      if (
        !paneMountedRef.current ||
        clipSyncSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      if (!text) {
        showPaneToast(t.toastClipDeviceEmpty);
      } else {
        showPaneToast(t.toastClipPulled(formatClipboardPreview(text)));
      }
    } catch (e) {
      if (
        !paneMountedRef.current ||
        clipSyncSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      showPaneToast(t.toastActionFailed(`${t.errPrefixClipboard}: ${e}`));
    } finally {
      if (paneMountedRef.current && clipSyncSeqRef.current === seq) {
        setClipboardSyncing(null);
      }
    }
  };

  /** 读取电脑系统剪贴板文本并发送到当前在线设备剪贴板 */
  const handlePushDeviceClipboard = async () => {
    if (!isLiveDeviceOnline || !pane.deviceSerial || clipboardSyncing) return;
    const capturedSerial = pane.deviceSerial;
    const seq = ++clipSyncSeqRef.current;
    setClipboardSyncing("push");
    try {
      const text = await adbPushDeviceClipboard(capturedSerial);
      if (
        !paneMountedRef.current ||
        clipSyncSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      if (!text) {
        showPaneToast(t.toastClipHostEmpty);
      } else {
        showPaneToast(t.toastClipPushed(formatClipboardPreview(text)));
      }
    } catch (e) {
      if (
        !paneMountedRef.current ||
        clipSyncSeqRef.current !== seq ||
        paneRef.current.deviceSerial !== capturedSerial
      ) {
        return;
      }
      showPaneToast(t.toastActionFailed(`${t.errPrefixClipboard}: ${e}`));
    } finally {
      if (paneMountedRef.current && clipSyncSeqRef.current === seq) {
        setClipboardSyncing(null);
      }
    }
  };

  /** 将当前窗格过滤后的日志导出为 Android Studio `.logcat` 格式或纯文本 `.txt` 文件 */
  const handleExport = async (format: "logcat" | "txt") => {
    setShowIoMenu(false);
    if (!streamKey || pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    const ext = format === "logcat" ? "logcat" : "txt";
    try {
      let filePath: string | null;
      try {
        filePath = await saveDialog({
          defaultPath: `logcat-${Date.now()}.${ext}`,
          filters: [
            {
              name: format === "logcat" ? "Android Studio Logcat" : "Plain Text",
              extensions: [ext],
            },
          ],
        });
      } catch (e) {
        if (paneMountedRef.current) {
          showPaneToast(t.toastActionFailed(`${t.errPrefixExport}: ${e}`));
        }
        return;
      }
      if (!filePath || !paneMountedRef.current) return;
      try {
        const count = await exportPaneLogs({
          paneId: pane.id,
          streamKey,
          filePath,
          format,
          device: selectedDevice || null,
        });
        if (paneMountedRef.current) {
          showPaneToast(t.toastExportedLines(count));
        }
      } catch (e) {
        if (paneMountedRef.current) {
          showPaneToast(t.toastActionFailed(`${t.errPrefixExport}: ${e}`));
        }
      }
    } finally {
      pickingDialogRef.current = false;
    }
  };

  /** 导入外部 `.logcat` / `.json` / `.txt` / `.log` 日志文件作为离线设备流并切换当前窗格 */
  const handleImport = useCallback(async () => {
    setShowIoMenu(false);
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      let picked: string | string[] | null;
      try {
        picked = await openDialog({
          multiple: false,
          filters: [{ name: "Logcat Files", extensions: ["logcat", "json", "txt", "log"] }],
        });
      } catch (e) {
        if (paneMountedRef.current) {
          showPaneToast(t.toastActionFailed(`${t.errPrefixImport}: ${e}`));
        }
        return;
      }
      if (typeof picked !== "string" || !paneMountedRef.current) return;
      try {
        const [devInfo, serial, filterHint] = await importLogcatFile(picked);
        if (paneMountedRef.current) {
          onImportedFileDevice(serial, filterHint, devInfo);
        }
      } catch (e) {
        if (paneMountedRef.current) {
          showPaneToast(t.toastActionFailed(`${t.errPrefixImport}: ${e}`));
        }
      }
    } finally {
      pickingDialogRef.current = false;
    }
  }, [onImportedFileDevice, t]);

  const handleChangeQuery = useCallback(
    (q: string) => onUpdatePane({ query: q }),
    [onUpdatePane]
  );
  const handleToggleCaseSensitive = useCallback(
    () => onUpdatePane({ caseSensitive: !paneRef.current.caseSensitive }),
    [onUpdatePane]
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
    setScrollToReq({ index: bookmarkIndices[nextPos], nonce: Date.now() });
  };

  /** 快捷级别筛选芯片互斥切换：All / W+ / E+ / Crash */
  const applyQuickLevel = (mode: "all" | "warn" | "error" | "crash") => {
    applyAndRecordQuery(applyQuickLevelQuery(pane.query, mode));
  };

  const activeQuickLevel = useMemo(() => detectActiveQuickLevel(pane.query), [pane.query]);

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

  const setFormatting = (fmt: FormattingOptions) => {
    onUpdatePane({ formatting: fmt });
    setShowFmtMenu(false);
  };

  return (
    <div
      ref={paneRootRef}
      className={`logcat-pane ${canCloseSplit ? "split-pane" : ""} ${isFocused ? "focused-pane" : ""}`}
      onMouseDown={onFocus}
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
                await removeOfflineDevice(serialToRemove);
              } catch (e) {
                showPaneToast(t.toastActionFailed(String(e)));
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
          <button
            type="button"
            className="icon-btn"
            style={{ width: 20, height: 20 }}
            title={t.foregroundAppTip}
            aria-label={t.foregroundAppTip}
            disabled={!isLiveDeviceOnline}
            onClick={handleFilterForegroundApp}
          >
            <Crosshair size={12} strokeWidth={1.5} />
          </button>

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
        </div>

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
        />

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
      </div>

      {/* 窗格主体：左侧垂直操作工具栏 + 右侧查找栏/状态横幅/日志视口/崩溃抽屉 */}
      <div className="pane-body">
        <div className="left-toolbar">
          <button
            type="button"
            className={`icon-btn ${pane.findOpen ? "active" : ""}`}
            title={findBtnTooltip}
            aria-label={findBtnTooltip}
            aria-pressed={pane.findOpen}
            disabled={!hasActiveStream}
            onClick={() => {
              const nextOpen = !pane.findOpen;
              onUpdatePane({ findOpen: nextOpen });
              if (nextOpen) {
                requestAnimationFrame(() => findInputRef.current?.focus());
              }
            }}
          >
            <Search size={14} strokeWidth={1.5} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="icon-btn"
            title={clearBtnTooltip}
            aria-label={clearBtnTooltip}
            disabled={!hasActiveStream || (settings.clearDeviceOnClear && !isLiveDeviceOnline)}
            onClick={() => void handleClear()}
          >
            <ClearIcon />
          </button>

          <button
            type="button"
            className={`icon-btn ${pane.isPaused ? "active" : ""}`}
            title={needOnline(pane.isPaused ? t.resumeLogcat : t.pauseLogcat)}
            aria-label={needOnline(pane.isPaused ? t.resumeLogcat : t.pauseLogcat)}
            disabled={!isLiveDeviceOnline}
            onClick={handleTogglePause}
          >
            {pane.isPaused ? <ResumeIcon /> : <PauseIcon />}
          </button>

          <button
            type="button"
            className="icon-btn"
            title={needOnline(t.restartLogcat)}
            aria-label={needOnline(t.restartLogcat)}
            disabled={!isLiveDeviceOnline}
            onClick={handleRestart}
          >
            <RestartIcon />
          </button>

          <button
            type="button"
            className={`icon-btn ${pane.autoScroll ? "active" : ""}`}
            title={pane.autoScroll ? t.scrollToEndAutoOn : t.scrollToEndAutoOff}
            aria-label={pane.autoScroll ? t.scrollToEndAutoOn : t.scrollToEndAutoOff}
            disabled={!hasActiveStream || evalRes.filteredCount === 0}
            onClick={handleJumpToLatest}
          >
            <ScrollEndIcon />
          </button>

          <div className="toolbar-sep" />

          <button
            type="button"
            className={`icon-btn ${pane.formatting.softWrap ? "active" : ""}`}
            title={t.softWrap}
            aria-label={t.softWrap}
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
              ref={fmtBtnRef}
              type="button"
              className={`icon-btn ${showFmtMenu ? "active" : ""}`}
              title={t.formattingOptions}
              aria-label={t.formattingOptions}
              aria-haspopup="menu"
              aria-expanded={showFmtMenu}
              onClick={(e) => {
                setFmtMenuPos(computeAnchoredPopupPos(e.currentTarget, 220, 130));
                setShowFmtMenu((v) => !v);
                setShowIoMenu(false);
                setShowMappingMenu(false);
              }}
            >
              <FormattingIcon />
            </button>
            {showFmtMenu && fmtMenuPos && (
              <div
                ref={fmtMenuRef}
                role="menu"
                tabIndex={-1}
                aria-label={t.formattingOptions}
                className="popup-menu"
                style={{ position: "fixed", left: fmtMenuPos.left, top: fmtMenuPos.top, width: 210 }}
                onKeyDown={(e) => handleToolbarMenuKeyDown(e, fmtMenuRef.current)}
              >
                <div
                  role="menuitem"
                  tabIndex={-1}
                  className="popup-item"
                  onClick={() =>
                    setFormatting({
                      ...STANDARD_FORMATTING,
                      softWrap: pane.formatting.softWrap,
                    })
                  }
                >
                  <span>{t.standardView}</span>
                  {pane.formatting.preset === "standard" && <span aria-hidden="true">✓</span>}
                </div>
                <div
                  role="menuitem"
                  tabIndex={-1}
                  className="popup-item"
                  onClick={() =>
                    setFormatting({
                      ...COMPACT_FORMATTING,
                      softWrap: pane.formatting.softWrap,
                    })
                  }
                >
                  <span>{t.compactView}</span>
                  {pane.formatting.preset === "compact" && <span aria-hidden="true">✓</span>}
                </div>
                <div role="separator" className="popup-divider" />
                <div
                  role="menuitem"
                  tabIndex={-1}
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
            type="button"
            className={`icon-btn ${bottomTab === "crash" ? "active" : ""}`}
            style={{ position: "relative" }}
            title={t.crashSummaryBtn}
            aria-label={t.crashSummaryBtn}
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
            type="button"
            className={`icon-btn ${bottomTab === "detail" ? "active" : ""}`}
            title={t.detailInspectorBtn}
            aria-label={t.detailInspectorBtn}
            onClick={() => setBottomTab((cur) => (cur === "detail" ? null : "detail"))}
          >
            <FileText size={14} strokeWidth={1.5} aria-hidden="true" />
          </button>

          {onChangeMappingPath && (
            <div ref={mappingMenuWrapRef} style={{ position: "relative" }}>
              <button
                ref={mappingBtnRef}
                type="button"
                className={`icon-btn ${showMappingMenu || mappingInfo ? "active" : ""}`}
                style={{ position: "relative" }}
                title={
                  mappingInfo
                    ? `${t.mappingToolbarBtn} — ${formatMappingDisplayLabel(settings.mappingPath).fileName || settings.mappingPath}`
                    : t.mappingToolbarBtn
                }
                aria-label={t.mappingToolbarBtn}
                aria-haspopup="menu"
                aria-expanded={showMappingMenu}
                onClick={(e) => {
                  setMappingMenuPos(computeAnchoredPopupPos(e.currentTarget, 300, 320, 8));
                  setShowMappingMenu((v) => !v);
                  setShowFmtMenu(false);
                  setShowIoMenu(false);
                }}
              >
                <FileCode2 size={14} strokeWidth={1.5} aria-hidden="true" />
                {mappingInfo && <span className="toolbar-dot-ok" aria-hidden="true" />}
              </button>
              {showMappingMenu && mappingMenuPos && (
                <div
                  ref={mappingMenuRef}
                  role="menu"
                  tabIndex={-1}
                  aria-label={t.mappingToolbarBtn}
                  className="popup-menu"
                  style={{
                    position: "fixed",
                    left: mappingMenuPos.left,
                    top: mappingMenuPos.top,
                    width: 290,
                  }}
                  onKeyDown={(e) => handleToolbarMenuKeyDown(e, mappingMenuRef.current)}
                >
                  <div className="mapping-menu-header">
                    <span className="mapping-menu-title" title={settings.mappingPath || undefined}>
                      {settings.mappingPath
                        ? formatMappingDisplayLabel(settings.mappingPath).fileName ||
                          settings.mappingPath
                        : t.mappingToolbarBtn}
                    </span>
                    <span className="mapping-menu-meta">
                      {mappingInfo
                        ? t.mappingMenuLoaded(mappingInfo.classes, mappingInfo.methods)
                        : t.mappingMenuEmpty}
                    </span>
                  </div>
                  <div role="separator" className="popup-divider" />
                  <div
                    role="menuitem"
                    tabIndex={-1}
                    className="popup-item"
                    onClick={async () => {
                      setShowMappingMenu(false);
                      if (pickingDialogRef.current) return;
                      pickingDialogRef.current = true;
                      try {
                        const picked = await openDialog({
                          multiple: false,
                          title: t.selectMappingDialogTitle,
                          filters: [{ name: "Mapping", extensions: ["txt", "map"] }],
                        });
                        if (typeof picked === "string" && paneMountedRef.current) {
                          onChangeMappingPath(picked);
                        }
                      } catch (e) {
                        if (paneMountedRef.current) {
                          showPaneToast(t.toastActionFailed(String(e)));
                        }
                      } finally {
                        pickingDialogRef.current = false;
                      }
                    }}
                  >
                    {t.mappingMenuSelect}
                  </div>
                  {settings.mappingPath && (
                    <>
                      {onReloadMapping && (
                        <div
                          role="menuitem"
                          tabIndex={-1}
                          className="popup-item"
                          onClick={() => {
                            setShowMappingMenu(false);
                            onReloadMapping();
                          }}
                        >
                          {t.mappingMenuReload}
                        </div>
                      )}
                      <div
                        role="menuitem"
                        tabIndex={-1}
                        className="popup-item danger"
                        onClick={() => {
                          setShowMappingMenu(false);
                          onChangeMappingPath("");
                        }}
                      >
                        {t.mappingMenuClear}
                      </div>
                    </>
                  )}
                  {recentMappings.length > 0 && (
                    <>
                      <div role="separator" className="popup-divider" />
                      <div className="mapping-menu-section-label">{t.mappingMenuRecent}</div>
                      {recentMappings.map((p) => {
                        const { fileName, parentDir } = formatMappingDisplayLabel(p);
                        const isActive = p === settings.mappingPath;
                        return (
                          <div
                            key={p}
                            role="menuitem"
                            tabIndex={-1}
                            className="popup-item"
                            title={p}
                            onClick={() => {
                              setShowMappingMenu(false);
                              onChangeMappingPath(p);
                            }}
                          >
                            <span className="mapping-menu-item-main">
                              <span
                                className="mono"
                                style={{
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {fileName}
                              </span>
                              {parentDir && <span className="mapping-menu-parent">{parentDir}</span>}
                            </span>
                            {isActive && <span aria-hidden="true">✓</span>}
                          </div>
                        );
                      })}
                      {onClearRecentMappings && (
                        <>
                          <div role="separator" className="popup-divider" />
                          <div
                            role="menuitem"
                            tabIndex={-1}
                            className="popup-item"
                            onClick={() => {
                              setShowMappingMenu(false);
                              onClearRecentMappings();
                            }}
                          >
                            {t.mappingMenuClearRecent}
                          </div>
                        </>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {(() => {
            const hasHidden =
              bookmarkedIds.length > 0 && bookmarkIndices.length < bookmarkedIds.length;
            const tip = hasHidden
              ? t.bookmarkBtnHiddenTip(bookmarkIndices.length, bookmarkedIds.length)
              : t.bookmarksTabTitle;
            const badgeText = hasHidden
              ? `${bookmarkIndices.length}/${bookmarkedIds.length}`
              : bookmarkedIds.length > 99
                ? "99+"
                : String(bookmarkedIds.length);
            return (
              <button
                type="button"
                className={`icon-btn ${bottomTab === "bookmarks" ? "active" : ""}`}
                style={{ position: "relative" }}
                title={tip}
                aria-label={tip}
                onClick={() =>
                  setBottomTab((cur) => (cur === "bookmarks" ? null : "bookmarks"))
                }
              >
                <Bookmark size={14} strokeWidth={1.5} aria-hidden="true" />
                {bookmarkedIds.length > 0 && (
                  <span
                    className="toolbar-badge"
                    style={{
                      background: hasHidden ? "var(--marker-warn)" : "var(--marker-bookmark)",
                    }}
                  >
                    {badgeText}
                  </span>
                )}
              </button>
            );
          })()}

          {bookmarkedIds.length > 0 && (
            <button
              type="button"
              className="icon-btn"
              title={t.clearBookmarksTip}
              aria-label={t.clearBookmarksTip}
              onClick={handleClearBookmarks}
            >
              <BookmarkX size={14} strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}

          <div className="toolbar-sep" />

          <button
            type="button"
            className="icon-btn"
            title={isTakingScreenshot ? t.takingScreenshot : needOnline(t.takeScreenshot)}
            aria-label={isTakingScreenshot ? t.takingScreenshot : needOnline(t.takeScreenshot)}
            disabled={!isLiveDeviceOnline || isTakingScreenshot}
            onClick={handleScreenshot}
          >
            {isTakingScreenshot ? (
              <Loader2 size={14} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
            ) : (
              <ScreenshotIcon />
            )}
          </button>

          <button
            type="button"
            className={`icon-btn ${isRecording ? "active" : ""}`}
            title={isRecording ? t.stopRecordScreen : needOnline(t.recordScreen)}
            aria-label={isRecording ? `${t.stopRecordScreen} (${formattedRecordTimer})` : needOnline(t.recordScreen)}
            disabled={(!isLiveDeviceOnline && !isRecording) || isStartingRecord || isStoppingRecord}
            onClick={handleToggleRecord}
          >
            <RecordIcon recording={isRecording} />
          </button>

          {scrcpyStatus?.path && (() => {
            const devModel = selectedDevice?.model || pane.deviceSerial;
            const scrcpyTitle = isLaunchingScrcpy
              ? t.scrcpyLaunching
              : isScrcpyRunning
                ? t.scrcpyRunningTip(devModel)
                : !isLiveDeviceOnline
                  ? needOnline(t.scrcpyBtnTitle)
                  : t.scrcpyBtnTitleWithDevice(devModel, scrcpyStatus.version ?? "");
            return (
              <button
                type="button"
                className={`icon-btn ${isScrcpyRunning ? "active" : ""}`}
                title={scrcpyTitle}
                aria-label={scrcpyTitle}
                disabled={!isLiveDeviceOnline || isLaunchingScrcpy || isScrcpyRunning}
                onClick={() => void handleLaunchScrcpy()}
              >
                {isLaunchingScrcpy ? (
                  <Loader2 size={14} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
                ) : (
                  <MonitorSmartphone size={14} strokeWidth={1.5} aria-hidden="true" />
                )}
              </button>
            );
          })()}

          <button
            type="button"
            className="icon-btn"
            title={clipboardSyncing === "pull" ? t.syncingClipboard : needOnline(t.pullDeviceClipboard)}
            aria-label={clipboardSyncing === "pull" ? t.syncingClipboard : needOnline(t.pullDeviceClipboard)}
            disabled={!isLiveDeviceOnline || clipboardSyncing !== null}
            onClick={() => void handlePullDeviceClipboard()}
          >
            {clipboardSyncing === "pull" ? (
              <Loader2 size={14} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
            ) : (
              <ClipboardCopy size={14} strokeWidth={1.5} aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            className="icon-btn"
            title={clipboardSyncing === "push" ? t.syncingClipboard : needOnline(t.pushDeviceClipboard)}
            aria-label={clipboardSyncing === "push" ? t.syncingClipboard : needOnline(t.pushDeviceClipboard)}
            disabled={!isLiveDeviceOnline || clipboardSyncing !== null}
            onClick={() => void handlePushDeviceClipboard()}
          >
            {clipboardSyncing === "push" ? (
              <Loader2 size={14} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
            ) : (
              <ClipboardPaste size={14} strokeWidth={1.5} aria-hidden="true" />
            )}
          </button>

          <div ref={ioMenuWrapRef} style={{ position: "relative" }}>
            <button
              ref={ioBtnRef}
              type="button"
              className={`icon-btn ${showIoMenu ? "active" : ""}`}
              title={t.exportImport}
              aria-label={t.exportImport}
              aria-haspopup="menu"
              aria-expanded={showIoMenu}
              onClick={(e) => {
                setIoMenuPos(computeAnchoredPopupPos(e.currentTarget, 250, 140));
                setShowIoMenu((v) => !v);
                setShowFmtMenu(false);
                setShowMappingMenu(false);
              }}
            >
              <ExportImportIcon />
            </button>
            {showIoMenu && ioMenuPos && (
              <div
                ref={ioMenuRef}
                role="menu"
                tabIndex={-1}
                aria-label={t.exportImport}
                className="popup-menu"
                style={{ position: "fixed", left: ioMenuPos.left, top: ioMenuPos.top, width: 240 }}
                onKeyDown={(e) => handleToolbarMenuKeyDown(e, ioMenuRef.current)}
              >
                <div
                  role="menuitem"
                  tabIndex={-1}
                  aria-disabled={!hasActiveStream || evalRes.filteredCount === 0}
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
                  role="menuitem"
                  tabIndex={-1}
                  aria-disabled={!hasActiveStream || evalRes.filteredCount === 0}
                  className={`popup-item ${
                    !hasActiveStream || evalRes.filteredCount === 0 ? "disabled" : ""
                  }`}
                  onClick={() =>
                    hasActiveStream && evalRes.filteredCount > 0 && handleExport("txt")
                  }
                >
                  {t.exportTxt}
                </div>
                <div role="separator" className="popup-divider" />
                <div role="menuitem" tabIndex={-1} className="popup-item" onClick={handleImport}>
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
                aria-label={t.findPlaceholder}
                value={pane.findQuery}
                onChange={(e) => onUpdatePane({ findQuery: e.target.value })}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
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
                type="button"
                className="icon-btn"
                title={t.prevMatch}
                aria-label={t.prevMatch}
                disabled={findHits.length === 0}
                onClick={() => jumpFindHit(-1)}
              >
                <ChevronUp size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                title={t.nextMatch}
                aria-label={t.nextMatch}
                disabled={findHits.length === 0}
                onClick={() => jumpFindHit(1)}
              >
                <ChevronDown size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`icon-btn ${pane.findCaseSensitive ? "active" : ""}`}
                title={t.matchCaseTip}
                aria-label={t.matchCaseTip}
                aria-pressed={pane.findCaseSensitive}
                style={{ fontSize: 11, fontWeight: 700 }}
                onClick={() => onUpdatePane({ findCaseSensitive: !pane.findCaseSensitive })}
              >
                Aa
              </button>
              <button
                type="button"
                className={`icon-btn ${pane.findRegex ? "active" : ""}`}
                title={t.findRegexTip}
                aria-label={t.findRegexTip}
                aria-pressed={pane.findRegex}
                style={{ fontSize: 11, fontWeight: 700 }}
                onClick={() => onUpdatePane({ findRegex: !pane.findRegex })}
              >
                .*
              </button>
              <button
                type="button"
                className="icon-btn"
                title={t.findConvertToFilterTip}
                aria-label={t.findConvertToFilterTip}
                disabled={!pane.findQuery.trim() || Boolean(findError)}
                onClick={() => {
                  const q = pane.findQuery.trim();
                  if (!q || findError) return;
                  const term = pane.findRegex
                    ? `line~:${quoteQueryValue(q, true)}`
                    : `line:${quoteQueryValue(q)}`;
                  const existing = pane.query.trim();
                  // 若原查询含顶层 `|`，外包括号防止追加条件改变布尔优先级
                  const hasOr = (() => {
                    let depth = 0;
                    let inQuote: string | null = null;
                    for (let i = 0; i < existing.length; i += 1) {
                      const ch = existing[i];
                      if (inQuote) {
                        if (ch === "\\" && i + 1 < existing.length) i += 1;
                        else if (ch === inQuote) inQuote = null;
                      } else if (ch === '"' || ch === "'") {
                        inQuote = ch;
                      } else if (ch === "(") {
                        depth += 1;
                      } else if (ch === ")") {
                        depth = Math.max(0, depth - 1);
                      } else if (ch === "|" && depth === 0) {
                        return true;
                      }
                    }
                    return false;
                  })();
                  const next = existing
                    ? `${hasOr ? `(${existing})` : existing} ${term}`
                    : term;
                  if (pane.findCaseSensitive && !pane.caseSensitive) {
                    onUpdatePane({ caseSensitive: true, findOpen: false });
                  } else {
                    onUpdatePane({ findOpen: false });
                  }
                  applyAndRecordQuery(next);
                }}
              >
                <Filter size={13} strokeWidth={1.5} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                style={{ marginLeft: "auto" }}
                title={t.closeFindTip}
                aria-label={t.closeFindTip}
                onClick={() => onUpdatePane({ findOpen: false })}
              >
                <X size={14} aria-hidden="true" />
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
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() => {
                    if (onRefreshDevices) {
                      onRefreshDevices();
                    } else {
                      listConnectedDevices().catch(() => {});
                    }
                  }}
                >
                  {t.retryBtn}
                </button>
              </div>
            )}

          {/* 离线文件超出缓冲上限提示横幅 */}
          {selectedDevice?.isOfflineFile &&
            (selectedDevice.offlineTruncatedCount ?? 0) > 0 &&
            !dismissedTruncatedSerials[selectedDevice.serial] && (
              <div className="device-warning-banner">
                <span>{t.offlineTruncatedBanner(selectedDevice.offlineTruncatedCount!)}</span>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 20, height: 20 }}
                  title={t.close}
                  aria-label={t.close}
                  onClick={() =>
                    setDismissedTruncatedSerials((prev) => ({
                      ...prev,
                      [selectedDevice.serial]: true,
                    }))
                  }
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            )}

          {/* 仅当缓冲区确实仍保留早于软清屏水位线的条目时才显示一键恢复历史提示条 */}
          {pane.minEntryId > 0 &&
            (evalRes.bufferFirstEntryId ?? 0) > 0 &&
            (evalRes.bufferFirstEntryId ?? 0) < pane.minEntryId && (
            <div
              className="device-warning-banner"
              style={{
                background: "var(--bg-surface)",
                color: "var(--text-secondary)",
                borderBottomColor: "var(--border-subtle)",
              }}
            >
              <span>{t.softClearedBanner}</span>
              <button
                type="button"
                className="ij-btn"
                style={{ height: 22, fontSize: 11 }}
                onClick={handleRestoreCleared}
              >
                {t.softClearedRestoreBtn}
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
              {isLiveDeviceOnline && (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() => void handleRestart()}
                >
                  {t.streamRestartBtn}
                </button>
              )}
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
            onClearViewOnly={handleClearViewOnly}
            onClearDeviceBuffer={handleClearDeviceBuffer}
            onOpenStorageForPackage={handleOpenStorageForPackage}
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
            onClearBookmarks={handleClearBookmarks}
            onSelectionChange={handleViewportSelectionChange}
            onOpenDetail={handleViewportOpenDetail}
            adbReady={adbReady}
            hasDevices={devices.length > 0}
            hasQuery={pane.query.trim().length > 0}
            emptyKind={emptyKind}
            onOpenSettings={onOpenSettings}
            onOpenWifi={onOpenWifiModal}
            onImportFile={handleImport}
          />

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
                    setScrollToReq({ index: idx, nonce: Date.now() });
                  }}
                  onOpenRetraceModal={onOpenRetraceModal}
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
                  timestampFormat={pane.formatting.timestampFormat}
                  onJumpToIndex={(idx) => {
                    onUpdatePane({ autoScroll: false });
                    setScrollToReq({ index: idx, nonce: Date.now() });
                  }}
                  onJumpStep={(delta) => {
                    onUpdatePane({ autoScroll: false });
                    jumpBookmark(delta);
                  }}
                  onRemoveBookmark={handleToggleBookmark}
                  onClearBookmarks={handleClearBookmarks}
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
