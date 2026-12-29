/**
 * @file 日志视口组件（LogViewport）
 *
 * 负责虚拟化渲染过滤后的日志列表，核心职责包括：
 * 1. 基于 `@tanstack/react-virtual` 实现万级/十万级日志的虚拟滚动渲染与动态行高测量；
 * 2. 维护前端分片行缓存（`cacheRef`），处理前端缓冲区淘汰引起的索引前移（`frontEvicted`）以及尾部热数据直填；
 * 3. 在可见窗口周边按批次（`SLICE_BATCH`）向后端预取缺失日志切片，并在超出容量上限时裁剪远端缓存；
 * 4. 在右侧滚动条轨道绘制 Error/Warn 及查找命中（Find）标记 Canvas，支持点击直达；
 * 5. 支持多行选择（Shift+点击）、Cmd/Ctrl+C 批量复制、JSON 负载快速预览、堆栈源码链接跳转外部编辑器、R8 Retrace 还原、应用调试右键菜单与多窗格时间轴同步。
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  getPaneSlice,
  isChunkedEntryEvictedError,
  isNoMappingError,
  openLogUrl,
  processDebugAction,
  resolveChunkedJson,
  retraceText,
  type ProcessDebugAction,
} from "../api/tauri";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown } from "lucide-react";
import {
  DisplayRow,
  FoldRule,
  FormattingOptions,
  HighlightRule,
  LogColorScheme,
  LogEntry,
  MarkerTick,
  PackageAliases,
  SelectionInfo,
  ShortcutActionId,
  STANDARD_FORMATTING,
} from "../types";
import { I18nMessages } from "../i18n";
import { copyText } from "../utils/clipboard";
import { getDevicePlatformAdapter, isIosLikeDevice } from "../utils/devicePlatform";
import { formatBackendError } from "../utils/errorMessages";
import { DEFAULT_KEYMAP, matchesShortcut } from "../utils/keymap";
import { splitHighlightMatches } from "../utils/findHighlight";
import { openStackLocation } from "../utils/stackLink";
import { findInlineLinkRanges } from "../utils/urlLink";
import { setPidFilterQuery } from "../utils/querySyntax";
import { useViewportSlices } from "../hooks/useViewportSlices";
import { getModalStackSize } from "../hooks/useFocusTrap";
import { LogRulerCanvas } from "./LogRulerCanvas";
import { LogContextMenu, type ContextMenuState } from "./LogContextMenu";
import { ConfirmModal } from "./modals/ConfirmModal";
import {
  extractJsonFromChunks,
  findFirstJsonSlice,
  formatDeltaTime,
  formatJsonSlice,
  type ChunkHeaderInfo,
  type JsonPayloadSlice,
  formatLogEntryAsText,
  formatMissingChunkIndices,
  formatTimestamp,
  hasUnclosedJsonStart,
  levelShort,
  parseChunkHeader,
} from "../utils/formatters";

/** LogViewport 组件属性 */
/** 暴露给父级 LogcatPane 的命令句柄，用于消除焦点离开视口后的快捷键盲区 */
export interface LogViewportActions {
  copySelected: () => boolean;
  toggleSelectedBookmark: () => boolean;
}

interface LogViewportProps {
  /** 当前语言的国际化文案表 */
  t: I18nMessages;
  /** 当前日志窗格唯一 ID */
  paneId: string;
  /** 当前绑定设备的序列号（或离线文件标识） */
  deviceSerial: string;
  /** 设备当前是否处于在线（`device`）状态，决定右键应用调试菜单是否可用 */
  isLiveDeviceOnline: boolean;
  /** 是否为 iOS 窗格（兼容离线导入的 iOS `.logcat` 文件，决定 PID-TID 15ch 列宽与右键菜单） */
  isIosDevice?: boolean;
  /** 后端下发的设备能力声明 */
  deviceCapabilities?: import("../types").DeviceCapabilities;
  /** 后端日志流唯一键 */
  streamKey: string;
  /** 经过过滤与折叠后的总可见行数 */
  filteredCount: number;
  /** 自上次评估以来后端缓冲区头部被淘汰的已过滤行数，用于对齐前端缓存索引 */
  frontEvicted: number;
  /** 随评估结果下发的尾部热数据在过滤列表中的起始索引 */
  tailStartIndex: number;
  /** 随评估结果附带的尾部热数据行，避免滚动到底部时再额外触发一次 IPC 切片请求 */
  tailEntries: DisplayRow[];
  /** 缓存失效键：当流、查询条件、折叠规则或别名变更时变化，触发前端缓存整体清空 */
  cacheResetKey: string;
  /** 查询评估版本号：每次后端完成一次评估递增，驱动尾部数据同步 */
  evalVersion: number;
  /** 当前窗格的列显示与排版格式化配置 */
  formatting: FormattingOptions;
  /** 日志正文基础字号（px） */
  fontSize: number;
  /** 按日志级别划分的前景色与徽章配色方案 */
  colors: LogColorScheme;
  /** 是否开启自动滚动到底部（尾随模式） */
  autoScroll: boolean;
  /** 自动滚动状态变更回调 */
  onAutoScrollChange: (enabled: boolean) => void;
  /** 当前窗格是否处于暂停接收状态 */
  isPaused?: boolean;
  /** 上滑浏览或暂停期间累计新到达的未读日志条数 */
  unreadCount?: number;
  /** 点击「回到底部 / N 条新日志」悬浮胶囊时触发：恢复自动滚动（如已暂停则一并恢复）并滚到底部 */
  onJumpToLatest?: () => void;
  /** 右侧标记轨道上的 Warn/Error/Assert 位置列表 */
  markers: MarkerTick[];
  /** 当前页内查找关键词（查找栏关闭时为空字符串） */
  findQuery: string;
  /** 页内查找是否启用正则表达式 */
  findRegex: boolean;
  /** 页内查找是否区分大小写 */
  findCaseSensitive: boolean;
  /** 页内查找命中的所有已过滤行索引列表 */
  findHitIndices: number[];
  /** 当前激活的高亮命中项在 `findHitIndices` 中的下标 */
  activeFindHitPos: number;
  /** 外部发起的跳转至指定行请求（通过 `nonce` 区分重复跳转同一行的请求） */
  scrollToIndexRequest: {
    index: number;
    nonce: number;
    alignEnd?: boolean;
    isTimelineSync?: boolean;
  } | null;
  /** 全局包名别名映射（用于右键菜单快速绑定包名到别名） */
  aliases: PackageAliases;
  /** 外部编辑器启动命令模板（点击堆栈源码位置时使用） */
  externalEditorCmd: string;
  /** 本地工程根目录（辅助外部编辑器定位源码文件） */
  projectRoot: string;
  /** 更新局部格式化配置回调（如拖拽调整 Tag/Package 列宽） */
  onUpdateFormatting: (patch: Partial<FormattingOptions>) => void;
  /** 点击折叠分组行时展开对应折叠分组的回调 */
  onToggleFoldGroup: (firstEntryId: number) => void;
  /** 修改当前窗格过滤查询语句的回调（用于右键筛选/屏蔽 Tag 或包名） */
  onUpdateQuery: (fn: (prev: string) => string) => void;
  /** 将指定包名绑定到别名（如 `mine`）的回调 */
  onBindPackageToAlias: (alias: string, pkg: string) => void;
  /** 新增日志折叠规则回调 */
  onAddFoldRule: (rule: FoldRule) => void;
  /** 清空当前日志视图回调 */
  onClearViewOnly: () => void;
  /** 清空设备日志缓冲回调 */
  onClearDeviceBuffer: () => void;
  /** 打开 JSON 格式化弹窗回调 */
  onOpenJsonModal: (jsonText: string, title?: string) => void;
  /** 打开 R8/ProGuard Retrace 反混淆弹窗回调 */
  onOpenRetraceModal: (text: string) => void;
  /** 当前是否允许通过右键菜单同步所有分屏时间轴（多窗格时启用） */
  canSyncTimeline?: boolean;
  /** 滚动或点击行时向同组窗格广播当前时间轴锚点 */
  onTimelineAnchor?: (timestampSec: number, timestampNanos: number) => void;
  /** 右键触发“同步所有面板到此时间点”的回调 */
  onSyncAllToTimestamp?: (timestampSec: number, timestampNanos: number) => void;
  /** 自定义关键词高亮规则 */
  highlightRules?: HighlightRule[];
  /** 已添加书签的日志条目 ID 集合 */
  bookmarkedIds?: number[];
  /** 已解析的全部书签在当前过滤列表中的行下标（滚出缓存窗口仍可在标尺绘制） */
  bookmarkIndices?: number[];
  /** 切换某条日志的书签状态 */
  onToggleBookmark?: (entryId: number) => void;
  /** 一键清空全部书签 */
  onClearBookmarks?: () => void;
  /** 耗时差（+Δt）计算的自定义基准日志行 */
  deltaBaseEntry?: { id: number; timestampSec: number; timestampNanos: number } | null;
  /** 设为耗时基准行回调 */
  onSetDeltaBase?: (entry: LogEntry) => void;
  /** 清除耗时基准行回调 */
  onClearDeltaBase?: () => void;
  /** 选中行变化回调（用于详情检查器与状态栏 Δ Time 测量） */
  onSelectionChange?: (entry: LogEntry | null, info: SelectionInfo | null) => void;
  /** 双击某条日志打开详情检查器 */
  onOpenDetail?: (entry: LogEntry) => void;
  /** 当前 ADB 是否就绪（用于空状态引导） */
  adbReady?: boolean;
  /** 当前是否启用且支持 iOS 设备发现（用于无设备空态文案） */
  iosActive?: boolean;
  /** 当前是否有可用设备（用于空状态引导） */
  hasDevices?: boolean;
  /** 空状态点击「配置 ADB 路径」 */
  onOpenSettings?: () => void;
  /** 空状态点击「连接 Wi-Fi ADB」 */
  onOpenWifi?: () => void;
  /** 空状态点击「导入离线日志」 */
  onImportFile?: () => void;
  /** 当前是否激活了过滤查询 */
  hasQuery?: boolean;
  /** 空列表时的原因：日志流启动中、设备未就绪（未授权/离线）或离线文件本身为空，用于替代误导性的「暂无匹配」或「等待日志」 */
  emptyKind?: "connecting" | "deviceNotReady" | "offlineEmpty";
  /** 当切片出现 `null` 或长度短于预期（竞态淘汰）时请求上层重新同步 */
  onStaleSlice?: () => void;
  /** 动态解析后的快捷键映射表（缺省使用默认方案） */
  keymap?: Record<ShortcutActionId, string>;
  /** 右键打开目标包名的独立应用存储检查器窗口 */
  onOpenStorageForPackage?: (pkg: string) => void;
  /** 右键打开独立 APK 检查器 / 反编译窗口 */
  onOpenApkInspector?: (opts: {
    packageName?: string;
    targetClass?: string;
    targetMember?: string;
    exceptionSummary?: string;
  }) => void;
  /** 供父级窗格兜底派发复制/书签快捷键的命令句柄 */
  actionsRef?: React.MutableRefObject<LogViewportActions | null>;
}

/** 日志虚拟滚动视口组件 */
export const LogViewport: React.FC<LogViewportProps> = React.memo(({
  t,
  paneId,
  deviceSerial,
  isLiveDeviceOnline,
  isIosDevice,
  deviceCapabilities,
  streamKey,
  filteredCount,
  frontEvicted,
  tailStartIndex,
  tailEntries,
  cacheResetKey,
  evalVersion,
  formatting,
  fontSize,
  colors,
  autoScroll,
  onAutoScrollChange,
  isPaused = false,
  unreadCount = 0,
  onJumpToLatest,
  markers,
  findQuery,
  findRegex,
  findCaseSensitive,
  findHitIndices,
  activeFindHitPos,
  scrollToIndexRequest,
  aliases,
  externalEditorCmd,
  projectRoot,
  onUpdateFormatting,
  onToggleFoldGroup,
  onUpdateQuery,
  onBindPackageToAlias,
  onAddFoldRule,
  onClearViewOnly,
  onClearDeviceBuffer,
  onOpenJsonModal,
  onOpenRetraceModal,
  canSyncTimeline = false,
  onTimelineAnchor,
  onSyncAllToTimestamp,
  highlightRules = [],
  bookmarkedIds = [],
  bookmarkIndices = [],
  onToggleBookmark,
  onClearBookmarks,
  deltaBaseEntry = null,
  onSetDeltaBase,
  onClearDeltaBase,
  onSelectionChange,
  onOpenDetail,
  adbReady = true,
  iosActive = false,
  hasDevices = true,
  onOpenSettings,
  onOpenWifi,
  onImportFile,
  hasQuery = false,
  emptyKind,
  onStaleSlice,
  keymap = DEFAULT_KEYMAP,
  onOpenStorageForPackage,
  onOpenApkInspector,
  actionsRef,
}) => {
  const viewportWrapperRef = useRef<HTMLDivElement>(null);
  const scrollParentRef = useRef<HTMLDivElement>(null);
  const colHeaderInnerRef = useRef<HTMLDivElement>(null);
  /** 多行选区的起始锚点行索引与结束行索引（同步维护 ref 以支持高速 Shift+↑/↓ 连按） */
  const [selAnchor, setSelAnchor] = useState<number | null>(null);
  const [selEnd, setSelEnd] = useState<number | null>(null);
  const anchorIdxRef = useRef<number | null>(null);
  const activeIdxRef = useRef<number | null>(null);
  /** 记录选区锚点与活动端的毫秒时间戳，确保跨大范围（超出前端切片缓存）Shift 多选时 Δ Time 仍准确 */
  const anchorTimestampMsRef = useRef<number | null>(null);
  const activeTimestampMsRef = useRef<number | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [confirmState, setConfirmState] = useState<{
    action: "clear_data" | "clear_data_restart";
    label: string;
    pkg: string;
  } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const [syncedFlashIndex, setSyncedFlashIndex] = useState<number | null>(null);
  const syncedFlashTimerRef = useRef<number | null>(null);
  /** 程序触发跳转滚动后的时间轴广播抑制截止时间戳，防止自身跳转再次反向触发同步循环 */
  const suppressSyncUntilRef = useRef<number>(0);
  /** 程序贴底滚动抑制截止时间：防止动态测高撑大 scrollHeight 触发 scroll 被误判为用户上滚 */
  const programmaticScrollUntilRef = useRef<number>(0);
  /** 标记用户最近是否主动触发了上滚/拖动滚动条/按键滚屏意图 */
  const userScrollIntentRef = useRef<boolean>(false);
  /** 程序跳转或键盘导航主动关闭 autoScroll 后抑制回底自动重新吸底，直到用户主动滚轮/点击/回底 */
  const suppressAutoScrollReengageRef = useRef<boolean>(false);
  /** 上一次发出时间轴锚点广播的时间戳，用于 80ms 节流 */
  const lastSyncEmitRef = useRef<number>(0);
  /** 活跃列宽拖拽监听器清理函数（组件卸载时自动释放） */
  const colResizeCleanupRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  const chunkReqSeqRef = useRef(0);
  const deviceSerialRef = useRef(deviceSerial);
  deviceSerialRef.current = deviceSerial;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      colResizeCleanupRef.current?.();
      if (syncedFlashTimerRef.current !== null) {
        window.clearTimeout(syncedFlashTimerRef.current);
      }
    };
  }, []);

  /** 规范化后的当前选中行闭区间 [start, end] */
  const selectedRange = useMemo(() => {
    if (selAnchor === null) return null;
    const end = selEnd ?? selAnchor;
    return {
      start: Math.min(selAnchor, end),
      end: Math.max(selAnchor, end),
    };
  }, [selAnchor, selEnd]);

  const handleSelectionShift = useCallback((pending: { reset: boolean; evict: number }) => {
    if (pending.reset) {
      anchorIdxRef.current = null;
      activeIdxRef.current = null;
      anchorTimestampMsRef.current = null;
      activeTimestampMsRef.current = null;
      setSelAnchor(null);
      setSelEnd(null);
    } else if (pending.evict > 0) {
      const evict = pending.evict;
      const curAnchor = anchorIdxRef.current;
      const curActive = activeIdxRef.current;
      const anchorAlive = curAnchor !== null && curAnchor >= evict;
      const activeAlive = curActive !== null && curActive >= evict;
      if (!anchorAlive && !activeAlive) {
        anchorIdxRef.current = null;
        activeIdxRef.current = null;
        anchorTimestampMsRef.current = null;
        activeTimestampMsRef.current = null;
      } else {
        if (curAnchor !== null) {
          if (anchorAlive) {
            anchorIdxRef.current = curAnchor - evict;
          } else {
            anchorIdxRef.current = 0;
            anchorTimestampMsRef.current = null;
          }
        }
        if (curActive !== null) {
          if (activeAlive) {
            activeIdxRef.current = curActive - evict;
          } else {
            activeIdxRef.current = 0;
            activeTimestampMsRef.current = null;
          }
        }
      }
      setSelAnchor(anchorIdxRef.current);
      setSelEnd(activeIdxRef.current);
    }
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 1700);
  }, []);

  /** 按需向后端收集 `ChunkedDebugTree` 同源分片并还原格式化 JSON（带请求序号防并发错乱） */
  const handleInspectChunkedJson = useCallback(
    async (entry: LogEntry) => {
      if (!streamKey) return;
      const reqSeq = ++chunkReqSeqRef.current;
      try {
        const res = await resolveChunkedJson(streamKey, entry.id);
        if (!mountedRef.current || chunkReqSeqRef.current !== reqSeq) return;
        if (res.tooLarge) {
          showToast(t.chunkedJsonTooLargeToast);
          return;
        }
        if (!res.complete) {
          const missing = formatMissingChunkIndices(res.total, res.foundIndices);
          showToast(t.chunkedJsonMissingToast(res.foundIndices.length, res.total, missing));
          return;
        }
        const formatted = extractJsonFromChunks(res.chunks);
        if (!formatted) {
          showToast(t.chunkedJsonNotFoundToast);
          return;
        }
        onOpenJsonModal(formatted, t.chunkedJsonModalTitle(res.seq, res.total));
      } catch (err) {
        if (!mountedRef.current || chunkReqSeqRef.current !== reqSeq) return;
        if (isChunkedEntryEvictedError(err)) {
          showToast(t.chunkedJsonEvictedToast);
        } else {
          showToast(t.toastActionFailed(formatBackendError(err, t)));
        }
      }
    },
    [streamKey, onOpenJsonModal, showToast, t]
  );
  const bottomAlignRafRef = useRef<number | null>(null);
  const autoScrollRef = useRef(autoScroll);
  autoScrollRef.current = autoScroll;
  const prevAutoScrollRef = useRef(autoScroll);
  const filteredCountRef = useRef(filteredCount);
  filteredCountRef.current = filteredCount;
  const getRowRef = useRef<(index: number) => DisplayRow | undefined>(() => undefined);

  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (bottomAlignRafRef.current !== null) {
        window.cancelAnimationFrame(bottomAlignRafRef.current);
        bottomAlignRafRef.current = null;
      }
    },
    []
  );

  /** 配置虚拟列表实例：预设 24 行过扫描（overscan）以降低快速滚动时的白块闪烁 */
  const virtualizer = useVirtualizer({
    count: filteredCount,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: (index) => {
      // 基准单行高度与 viewport.css `.log-row` 严格对齐（padding 2px + border-bottom 1px + max(18px badge, line-height 1.48)）
      const lineHeight = Math.round(fontSize * 1.48);
      const baseHeight = Math.max(18, lineHeight) + 3;
      const row = getRowRef.current(index);
      if (!row || row.foldedLabel || row.entry.entryType !== "log") {
        return baseHeight;
      }
      const lineCount = row.entry.lineCount;
      if (lineCount > 1) {
        return baseHeight + (Math.min(lineCount, 60) - 1) * lineHeight;
      }
      return baseHeight;
    },
    overscan: 24,
  });

  // 贴底实时流模式下禁止 virtualizer 在视口上方行高变动时反向调整 scrollTop，
  // 避免与 useLayoutEffect 单点贴底互相拉扯引发抖动；翻阅历史时保留默认锚定行为。
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (autoScrollRef.current && !userScrollIntentRef.current) {
      return false;
    }
    return (
      item.start + item.size <= (instance.scrollOffset ?? 0) &&
      instance.scrollDirection !== "backward"
    );
  };

  const virtualItems = virtualizer.getVirtualItems();
  const virtualizerTotalSize = virtualizer.getTotalSize();

  /** 同步贴底写入：仅在距底部 > 0.5px 时更新 `scrollTop`，避免亚像素回写触发多余滚动事件 */
  const pinToBottomSync = useCallback((el: HTMLDivElement) => {
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (maxTop - el.scrollTop > 0.5) {
      programmaticScrollUntilRef.current = Date.now() + 220;
      el.scrollTop = maxTop;
    }
  }, []);

  /**
   * 统一安全贴底：
   * - 常规稳态实时流（已贴底或距底 < 0.8 屏）：直接同步钳制 `scrollTop`，避免反复调用 `scrollToIndex` 引发「冲过头再弹回」；
   * - 跨大段跳转（`forceJump` 或距底较远）：先 `scrollToIndex` 将末尾项纳入视口，再补一帧 rAF 对齐动态测高。
   */
  const scrollToBottomSafely = useCallback(
    (forceJump = false) => {
      const count = filteredCountRef.current;
      const el = scrollParentRef.current;
      if (count <= 0 || !el) return;
      programmaticScrollUntilRef.current = Date.now() + 220;
      userScrollIntentRef.current = false;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const farFromBottom = maxTop - el.scrollTop > Math.max(el.clientHeight * 0.8, 120);
      if (forceJump || farFromBottom) {
        virtualizer.scrollToIndex(count - 1, { align: "end" });
        pinToBottomSync(el);
        if (bottomAlignRafRef.current !== null) {
          window.cancelAnimationFrame(bottomAlignRafRef.current);
        }
        bottomAlignRafRef.current = window.requestAnimationFrame(() => {
          bottomAlignRafRef.current = null;
          const curEl = scrollParentRef.current;
          if (!curEl || !autoScrollRef.current || userScrollIntentRef.current) return;
          pinToBottomSync(curEl);
        });
      } else {
        pinToBottomSync(el);
      }
    },
    [virtualizer, pinToBottomSync]
  );

  // 字号、换行模式、显示列开关或列宽变化时重新测量虚拟行高，防止缩放或列宽改变后行重叠、留白或误关 autoScroll
  useEffect(() => {
    const shouldStick = autoScrollRef.current && filteredCountRef.current > 0;
    if (shouldStick) {
      programmaticScrollUntilRef.current = Date.now() + 220;
      userScrollIntentRef.current = false;
    }
    virtualizer.measure();
    if (shouldStick) {
      scrollToBottomSafely(true);
    }
  }, [
    fontSize,
    formatting.softWrap,
    formatting.tagWidth,
    formatting.packageWidth,
    formatting.showTimestamp,
    formatting.timestampFormat,
    formatting.showDeltaTime,
    formatting.showPid,
    formatting.showTid,
    formatting.showTag,
    formatting.showPackage,
    virtualizer,
    scrollToBottomSafely,
  ]);
  const visKey =
    virtualItems.length > 0
      ? `${virtualItems[0].index}-${virtualItems[virtualItems.length - 1].index}`
      : "";

  // 在 useLayoutEffect 中同步重置/淘汰/尾填，render 阶段通过只读 getRow 避免一帧闪烁
  const { cacheRef, getRow, renderTick } = useViewportSlices({
    paneId,
    streamKey,
    filteredCount,
    frontEvicted,
    tailStartIndex,
    tailEntries,
    cacheResetKey,
    evalVersion,
    virtualItems,
    visKey,
    onSelectionShift: handleSelectionShift,
    onStaleSlice,
  });
  getRowRef.current = getRow;

  // 末尾行签名（含 id 与折叠组计数）：既覆盖环形缓冲满后「淘汰 N 条 + 新增 N 条」使 filteredCount 不变或末尾折叠组递增的场景，
  // 又避免非匹配日志刷屏触发 evalVersion 递增时无意义反复贴底并重置 userScrollIntentRef。
  const lastTailRow =
    tailEntries.length > 0 ? tailEntries[tailEntries.length - 1] : undefined;
  const tailSignature = lastTailRow
    ? `${lastTailRow.entry.id}:${lastTailRow.foldedCount}`
    : "";

  // 在浏览器绘制前（useLayoutEffect）单点同步贴底，消除「先画一帧旧位置、再跳到底、再测高回弹」的多帧闪烁；
  // 同时监听 virtualizerTotalSize 以在同一绘制周期内吸收动态测高（如 softWrap 长崩溃堆栈展开）后的高度差。
  useLayoutEffect(() => {
    const justReengaged = autoScroll && !prevAutoScrollRef.current;
    prevAutoScrollRef.current = autoScroll;
    if (!autoScroll || filteredCount <= 0 || userScrollIntentRef.current) return;
    scrollToBottomSafely(justReengaged);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoScroll, filteredCount, tailSignature, cacheResetKey, virtualizerTotalSize]);

  // 记录上一次已消费的跳转请求引用，避免实时日志使 filteredCount 递增时重复触发旧跳转
  const lastHandledScrollReqRef = useRef<typeof scrollToIndexRequest>(null);

  // 响应外部跳转请求（上/下堆栈、页内查找命中、崩溃抽屉点击、时间轴同步或一键回底等）
  useEffect(() => {
    if (!scrollToIndexRequest) {
      lastHandledScrollReqRef.current = null;
      return;
    }
    if (filteredCount === 0 || lastHandledScrollReqRef.current === scrollToIndexRequest) return;
    lastHandledScrollReqRef.current = scrollToIndexRequest;
    const clamped = Math.max(0, Math.min(filteredCount - 1, scrollToIndexRequest.index));
    // 时间轴联动跳转延长抑制窗口以覆盖动态测高后的二次滚动，防止多窗格回弹循环
    suppressSyncUntilRef.current =
      Date.now() + (scrollToIndexRequest.isTimelineSync ? 550 : 300);
    if (scrollToIndexRequest.alignEnd) {
      suppressAutoScrollReengageRef.current = false;
      virtualizer.scrollToIndex(clamped, { align: "end" });
    } else {
      suppressAutoScrollReengageRef.current = true;
      onAutoScrollChange(false);
      virtualizer.scrollToIndex(clamped, { align: "center" });
    }
    if (scrollToIndexRequest.isTimelineSync) {
      const targetRow = getRowRef.current(clamped);
      const entryMs = targetRow
        ? targetRow.entry.timestampSec * 1000 + targetRow.entry.timestampNanos / 1_000_000
        : null;
      anchorIdxRef.current = clamped;
      activeIdxRef.current = clamped;
      anchorTimestampMsRef.current = entryMs;
      activeTimestampMsRef.current = entryMs;
      setSelAnchor(clamped);
      setSelEnd(clamped);
      setSyncedFlashIndex(clamped);
      if (syncedFlashTimerRef.current !== null) {
        window.clearTimeout(syncedFlashTimerRef.current);
      }
      syncedFlashTimerRef.current = window.setTimeout(() => {
        syncedFlashTimerRef.current = null;
        if (mountedRef.current) setSyncedFlashIndex(null);
      }, 1600);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollToIndexRequest, filteredCount]);

  /** 复制当前选中的多行日志（优先命中前端缓存，未缓存区间按需向后端拉取最多 5000 行） */
  const latestResetKeyRef = useRef(cacheResetKey);
  latestResetKeyRef.current = cacheResetKey;
  const latestStreamKeyRef = useRef(streamKey);
  latestStreamKeyRef.current = streamKey;

  const copySelectedRows = useCallback(async () => {
    if (!selectedRange || !streamKey) return;
    const { start, end } = selectedRange;
    const count = end - start + 1;
    const startResetKey = cacheResetKey;
    const startStreamKey = streamKey;
    const rows: DisplayRow[] = [];

    let allCached = true;
    for (let idx = start; idx <= end; idx++) {
      const r = getRowRef.current(idx) ?? cacheRef.current.get(idx);
      if (!r) {
        allCached = false;
        break;
      }
      rows.push(r);
    }

    let truncated = false;
    if (!allCached) {
      try {
        truncated = count > 5000;
        const fetched = await getPaneSlice({
          paneId,
          streamKey,
          offset: start,
          limit: Math.min(count, 5000),
        });
        // 异步拉取期间若已切换设备/流/筛选条件，立即丢弃过期数据防止跨流写入剪贴板
        if (
          !mountedRef.current ||
          latestResetKeyRef.current !== startResetKey ||
          latestStreamKeyRef.current !== startStreamKey
        ) {
          return;
        }
        rows.length = 0;
        rows.push(...fetched.filter((r): r is DisplayRow => r !== null));
      } catch (e) {
        if (mountedRef.current && latestResetKeyRef.current === startResetKey) {
          showToast(t.toastActionFailed(String(e)));
        }
        return;
      }
    }

    if (rows.length === 0) return;
    const visibleRows = rows.filter((r) => !r.foldedExpanded);
    const text = visibleRows
      .map((r) => formatLogEntryAsText(r.entry, formatting))
      .join("\n");
    if (!text) return;
    try {
      await copyText(text);
      if (mountedRef.current) {
        showToast(
          truncated
            ? t.toastCopiedLinesTruncated(visibleRows.length, count)
            : t.toastCopiedLines(visibleRows.length)
        );
      }
    } catch (e) {
      if (mountedRef.current) {
        showToast(t.toastActionFailed(String(e)));
      }
    }
  }, [selectedRange, streamKey, cacheResetKey, paneId, formatting, t, cacheRef, showToast]);

  // 预编译已启用的关键词高亮规则，避免逐行渲染重复构造 RegExp
  const compiledHighlightRules = useMemo(() => {
    const out: {
      kind: HighlightRule["kind"];
      lower: string;
      regex: RegExp | null;
      bgColor: string;
    }[] = [];
    for (const r of highlightRules) {
      if (!r.enabled || !r.pattern.trim()) continue;
      if (r.kind === "regex") {
        try {
          out.push({
            kind: r.kind,
            lower: "",
            regex: new RegExp(r.pattern, "i"),
            bgColor: r.bgColor,
          });
        } catch {
          // 忽略非法高亮正则
        }
      } else {
        out.push({
          kind: r.kind,
          lower: r.pattern.trim().toLowerCase(),
          regex: null,
          bgColor: r.bgColor,
        });
      }
    }
    return out;
  }, [highlightRules]);

  const bookmarkSet = useMemo(() => new Set(bookmarkedIds), [bookmarkedIds]);
  // 按编译后高亮规则重建 WeakMap 缓存，避免每 110ms 流刷新对已渲染行重复 .toLowerCase()/regex 扫描
  const highlightCache = useMemo(
    () => new WeakMap<LogEntry, string | null>(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [compiledHighlightRules]
  );

  const matchHighlightColor = useCallback(
    (entry: LogEntry): string | null => {
      if (entry.entryType !== "log" || compiledHighlightRules.length === 0) return null;
      if (highlightCache.has(entry)) {
        return highlightCache.get(entry) ?? null;
      }
      let matched: string | null = null;
      for (const r of compiledHighlightRules) {
        if (r.kind === "tag" && entry.tag.toLowerCase() === r.lower) {
          matched = r.bgColor;
          break;
        }
        if (r.kind === "message_contains" && entry.message.toLowerCase().includes(r.lower)) {
          matched = r.bgColor;
          break;
        }
        if (r.kind === "regex" && r.regex && (r.regex.test(entry.message) || r.regex.test(entry.tag))) {
          matched = r.bgColor;
          break;
        }
      }
      highlightCache.set(entry, matched);
      return matched;
    },
    [compiledHighlightRules, highlightCache]
  );

  // 当选区变化时，向父组件上报当前焦点条目及多选时间差（Δ Time）
  useEffect(() => {
    if (!onSelectionChange) return;
    if (!selectedRange) {
      onSelectionChange(null, null);
      return;
    }
    const anchorRow = getRow(selEnd ?? selAnchor ?? selectedRange.start);
    const startRow = getRow(selectedRange.start);
    const endRow = getRow(selectedRange.end);
    const count = selectedRange.end - selectedRange.start + 1;
    let deltaMs: number | null = 0;
    if (count >= 2) {
      const startMs =
        startRow
          ? startRow.entry.timestampSec * 1000 + startRow.entry.timestampNanos / 1_000_000
          : selAnchor === selectedRange.start
            ? anchorTimestampMsRef.current
            : selEnd === selectedRange.start
              ? activeTimestampMsRef.current
              : null;
      const endMs =
        endRow
          ? endRow.entry.timestampSec * 1000 + endRow.entry.timestampNanos / 1_000_000
          : selAnchor === selectedRange.end
            ? anchorTimestampMsRef.current
            : selEnd === selectedRange.end
              ? activeTimestampMsRef.current
              : null;
      deltaMs = startMs !== null && endMs !== null ? Math.abs(endMs - startMs) : null;
    }
    onSelectionChange(anchorRow?.entry ?? startRow?.entry ?? null, { count, deltaMs });
  }, [selectedRange, selAnchor, selEnd, evalVersion, renderTick, getRow, onSelectionChange]);

  const toggleSelectedBookmark = useCallback(() => {
    if (!onToggleBookmark || selAnchor === null) return false;
    const row = getRowRef.current(selEnd ?? selAnchor);
    if (!row) return false;
    onToggleBookmark(row.entry.id);
    return true;
  }, [onToggleBookmark, selAnchor, selEnd]);

  useEffect(() => {
    if (!actionsRef) return;
    actionsRef.current = {
      copySelected: () => {
        if (!selectedRange) return false;
        void copySelectedRows();
        return true;
      },
      toggleSelectedBookmark,
    };
    return () => {
      actionsRef.current = null;
    };
  }, [actionsRef, selectedRange, copySelectedRows, toggleSelectedBookmark]);

  // 当用户未在浏览器中拖选原生文本时，按自定义 Keymap 拦截复制、书签、折叠行展开及上下方向键移动选中行
  const handleContainerKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || getModalStackSize() > 0) return;
    if ((e.key === "Enter" || e.key === " ") && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (selAnchor !== null) {
        const row = getRow(selEnd ?? selAnchor);
        if (row?.foldedLabel) {
          e.preventDefault();
          e.stopPropagation();
          onToggleFoldGroup(row.entry.id);
          return;
        }
      }
    }
    if (e.key === "ArrowUp" || e.key === "PageUp" || e.key === "Home") {
      userScrollIntentRef.current = true;
    }
    if (matchesShortcut(e.nativeEvent, keymap.copySelected)) {
      const nativeSel = window.getSelection()?.toString() || "";
      if (!nativeSel && selectedRange) {
        e.preventDefault();
        e.stopPropagation();
        copySelectedRows();
      }
      return;
    }
    if (matchesShortcut(e.nativeEvent, keymap.toggleBookmark)) {
      if (onToggleBookmark && selAnchor !== null) {
        const row = getRow(selEnd ?? selAnchor);
        if (row) {
          e.preventDefault();
          e.stopPropagation();
          onToggleBookmark(row.entry.id);
        }
      }
      return;
    }
    if (
      (e.key === "ArrowDown" || e.key === "ArrowUp") &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey
    ) {
      if (filteredCount <= 0) return;
      e.preventDefault();
      const anchor = anchorIdxRef.current;
      const active = activeIdxRef.current;
      const cur = active ?? anchor ?? (e.key === "ArrowDown" ? -1 : filteredCount);
      const next = Math.max(
        0,
        Math.min(filteredCount - 1, cur + (e.key === "ArrowDown" ? 1 : -1))
      );
      const nextRow = getRow(next);
      const nextTs = nextRow
        ? nextRow.entry.timestampSec * 1000 + nextRow.entry.timestampNanos / 1_000_000
        : null;
      if (e.shiftKey) {
        if (anchor === null) {
          anchorIdxRef.current = next;
          anchorTimestampMsRef.current = nextTs;
          setSelAnchor(next);
        }
        activeIdxRef.current = next;
        activeTimestampMsRef.current = nextTs;
        setSelEnd(next);
      } else {
        anchorIdxRef.current = next;
        activeIdxRef.current = next;
        anchorTimestampMsRef.current = nextTs;
        activeTimestampMsRef.current = nextTs;
        setSelAnchor(next);
        setSelEnd(next);
      }
      suppressAutoScrollReengageRef.current = true;
      onAutoScrollChange(false);
      virtualizer.scrollToIndex(next, { align: "auto" });
      if (onTimelineAnchor && nextRow && nextRow.entry.timestampSec > 0 && Date.now() > suppressSyncUntilRef.current) {
        onTimelineAnchor(nextRow.entry.timestampSec, nextRow.entry.timestampNanos);
      }
    }
  };

  // 切换回软换行模式时清空表头横向平移，避免残留旧偏移
  useEffect(() => {
    if (formatting.softWrap && colHeaderInnerRef.current) {
      colHeaderInnerRef.current.style.transform = "";
    }
  }, [formatting.softWrap]);

  // 处理滚动事件：使用 translate3d 同步表头横向滚动（突破容器 scrollLeft 上限限制）、检测用户上滑暂停/回底恢复自动滚动，并节流广播时间轴锚点
  const handleScroll = useCallback(() => {
    const el = scrollParentRef.current;
    if (!el) return;
    if (colHeaderInnerRef.current) {
      colHeaderInnerRef.current.style.transform =
        el.scrollLeft > 0 ? `translate3d(${-el.scrollLeft}px, 0, 0)` : "";
    }
    const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 28;
    const inProgrammatic = Date.now() < programmaticScrollUntilRef.current;
    if (!nearBottom && autoScroll) {
      // 仅在非程序贴底抑制期，或检测到用户主动上滚意图时才关闭自动滚动，防止动态测高撑大误关；
      // 不在 scroll 回调内反向强写 scrollTop，避免与 useLayoutEffect 贴底形成回弹振荡。
      if (!inProgrammatic || userScrollIntentRef.current) {
        userScrollIntentRef.current = false;
        onAutoScrollChange(false);
      }
    } else if (
      nearBottom &&
      !autoScroll &&
      !isPaused &&
      !suppressAutoScrollReengageRef.current &&
      filteredCount > 0
    ) {
      userScrollIntentRef.current = false;
      onAutoScrollChange(true);
    }
    if (onTimelineAnchor && Date.now() > suppressSyncUntilRef.current) {
      const now = Date.now();
      if (now - lastSyncEmitRef.current >= 80) {
        const items = virtualizer.getVirtualItems();
        // 取视口中部的日志时间戳作为同步锚点，比首行更贴合用户当前阅读焦点
        const midItem = items[Math.floor(items.length / 2)] || items[0];
        const row = midItem ? getRowRef.current(midItem.index) : undefined;
        if (row && row.entry.timestampSec > 0) {
          lastSyncEmitRef.current = now;
          onTimelineAnchor(row.entry.timestampSec, row.entry.timestampNanos);
        }
      }
    }
  }, [autoScroll, isPaused, filteredCount, onAutoScrollChange, onTimelineAnchor, virtualizer]);

  /** 编译用于高亮页内查找命中的正则表达式（不额外包捕获组，配合 splitHighlightMatches 使用 exec） */
  const findRegexCompiled = useMemo(() => {
    if (!findQuery) return null;
    try {
      const pattern = findRegex
        ? findQuery
        : findQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(pattern, findCaseSensitive ? "g" : "gi");
    } catch {
      return null;
    }
  }, [findQuery, findRegex, findCaseSensitive]);

  const activeFindIndex =
    activeFindHitPos >= 0 && activeFindHitPos < findHitIndices.length
      ? findHitIndices[activeFindHitPos]
      : -1;

  /** 点击异常堆栈中的 `(FileName.kt:Line)` 链接：优先尝试在外部编辑器中定位打开，失败则回退复制文本 */
  const handleStackLinkClick = async (rawParen: string, packageHint?: string) => {
    const res = await openStackLocation(rawParen, externalEditorCmd, projectRoot, packageHint);
    showToast(res.status === "opened" ? t.toastOpenedEditor(res.label) : t.toastCopied(res.label));
  };

  /** 点击日志正文中的 `http` / `https` 链接：交由后端专用通道用系统默认浏览器打开 */
  const handleUrlLinkClick = (url: string) => {
    void openLogUrl(url).catch((err) => {
      showToast(t.toastActionFailed(String(err)));
    });
  };

  /** 渲染日志消息正文：依次处理分片 `{JSON · N片}` / 单行 `{JSON}` 快捷按钮、超长行展示截断保护、URL/堆栈链接与查找关键词高亮 */
  const MAX_VIEWPORT_MSG_CHARS = 16_384;
  const renderMessageContent = (entry: LogEntry, isActiveHit: boolean) => {
    const text = entry.message;
    const isViewportTruncated = text.length > MAX_VIEWPORT_MSG_CHARS;
    const displayText = isViewportTruncated ? text.slice(0, MAX_VIEWPORT_MSG_CHARS) : text;
    const chunkHeader = getCachedChunkHeader(entry);
    const chunkStart = chunkHeader ? getCachedChunkJsonStart(entry) : null;
    // 分片行（含 2/N..N/N 中间片）不再回退到单行 JSON 检测，避免误亮碎片子对象按钮
    const jsonSlice = chunkHeader ? null : getCachedJsonSlice(entry);

    const renderFindMarks = (segment: string, keyPrefix: string) => {
      if (!findRegexCompiled || !segment) return segment;
      const chunks = splitHighlightMatches(segment, findRegexCompiled);
      return chunks.map((chunk, i) => {
        if (!chunk.text) return null;
        if (chunk.matched) {
          return (
            <mark
              key={`${keyPrefix}-f-${i}`}
              className={`find-highlight ${isActiveHit ? "current" : ""}`}
            >
              {chunk.text}
            </mark>
          );
        }
        return chunk.text;
      });
    };

    const renderParts = (segment: string, keyPrefix: string) => {
      // 先按区间合并 URL 与堆栈链接，再在各片段内叠加查找高亮，避免搜索命中词位于链接内部时拆断链接
      const linkRanges = findInlineLinkRanges(segment, {
        enableUrls: true,
        enableStackLinks: true,
      });
      if (linkRanges.length === 0) {
        return renderFindMarks(segment, keyPrefix);
      }
      const nodes: React.ReactNode[] = [];
      let cursor = 0;
      for (let i = 0; i < linkRanges.length; i += 1) {
        const range = linkRanges[i];
        if (range.start > cursor) {
          const plain = segment.slice(cursor, range.start);
          nodes.push(
            <React.Fragment key={`${keyPrefix}-p-${i}`}>
              {renderFindMarks(plain, `${keyPrefix}-p-${i}`)}
            </React.Fragment>
          );
        }
        if (range.kind === "url") {
          nodes.push(
            <span
              key={`${keyPrefix}-u-${i}`}
              role="link"
              tabIndex={0}
              className="log-url-link"
              title={t.clickOpenUrl}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                handleUrlLinkClick(range.raw);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  handleUrlLinkClick(range.raw);
                }
              }}
            >
              {renderFindMarks(range.raw, `${keyPrefix}-u-${i}`)}
            </span>
          );
        } else {
          nodes.push(
            <span
              key={`${keyPrefix}-s-${i}`}
              role="link"
              tabIndex={0}
              className="stack-link"
              title={t.clickCopySource}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                handleStackLinkClick(range.raw, range.packageHint);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  handleStackLinkClick(range.raw, range.packageHint);
                }
              }}
            >
              {renderFindMarks(range.raw, `${keyPrefix}-s-${i}`)}
            </span>
          );
        }
        cursor = range.end;
      }
      if (cursor < segment.length) {
        const tail = segment.slice(cursor);
        nodes.push(
          <React.Fragment key={`${keyPrefix}-tail`}>
            {renderFindMarks(tail, `${keyPrefix}-tail`)}
          </React.Fragment>
        );
      }
      return nodes;
    };

    return (
      <>
        {chunkStart ? (
          <button
            type="button"
            className="json-chip-btn"
            title={t.chunkedJsonBtnTip(chunkStart.seq, chunkStart.total)}
            aria-label={t.chunkedJsonBtnTip(chunkStart.seq, chunkStart.total)}
            onDoubleClick={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              void handleInspectChunkedJson(entry);
            }}
          >
            {`{JSON · ${t.chunkedJsonChip(chunkStart.total)}}`}
          </button>
        ) : (
          jsonSlice && (
            <button
              type="button"
              className="json-chip-btn"
              title={t.inspectJsonBtn}
              aria-label={t.inspectJsonBtn}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                const formatted = formatJsonSlice(text, jsonSlice);
                if (formatted) onOpenJsonModal(formatted);
              }}
            >
              {"{JSON}"}
            </button>
          )
        )}
        {renderParts(displayText, `e-${entry.id}`)}
        {isViewportTruncated && (
          <span style={{ opacity: 0.65 }}>{` … (+${(text.length - MAX_VIEWPORT_MSG_CHARS).toLocaleString()} chars)`}</span>
        )}
      </>
    );
  };

  /** 拖拽列头分隔线调整 Tag / Package 列显示字符宽度（按等宽字符近似像素 `fontSize * 0.6` 换算） */
  const startResizeCol = (
    col: "tag" | "package",
    initialChars: number,
    e: React.MouseEvent
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const charWidthPx = fontSize * 0.6;
    let rafId = 0;
    let pendingClientX = startX;
    const flushResize = () => {
      rafId = 0;
      const deltaChars = Math.round((pendingClientX - startX) / charWidthPx);
      if (col === "tag") {
        onUpdateFormatting({
          tagWidth: Math.max(8, Math.min(60, initialChars + deltaChars)),
        });
      } else {
        onUpdateFormatting({
          packageWidth: Math.max(10, Math.min(80, initialChars + deltaChars)),
        });
      }
    };
    const onMove = (ev: MouseEvent) => {
      pendingClientX = ev.clientX;
      if (rafId === 0) {
        rafId = window.requestAnimationFrame(flushResize);
      }
    };
    colResizeCleanupRef.current?.();
    const onUp = () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", onUp);
      colResizeCleanupRef.current = null;
    };
    colResizeCleanupRef.current = onUp;
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("blur", onUp);
  };

  const isIosPane = isIosDevice ?? isIosLikeDevice(undefined, deviceSerial);
  const tsWidthChars = formatting.timestampFormat === "datetime" ? 23 : 12;
  // iOS/Darwin 的 Mach thread_id 通常为 7~9 位数字（PID-TID 可达 13~15 字符），预留充足宽度避免压盖 Tag 列
  const pidWidthChars = getDevicePlatformAdapter(
    isIosPane
      ? { platform: "ios", serial: deviceSerial, isOfflineFile: deviceSerial.startsWith("offline://") }
      : undefined,
    deviceSerial
  ).pidColumnWidth(formatting.showTid);

  /** 真正调用后端执行应用调试操作 */
  const executeProcessAction = async (
    action: ProcessDebugAction,
    label: string,
    pkg: string
  ) => {
    if (!isLiveDeviceOnline || !deviceSerial) return;
    const capturedSerial = deviceSerial;
    try {
      const res = await processDebugAction({
        serial: capturedSerial,
        action,
        packageName: pkg || null,
      });
      if (!mountedRef.current || deviceSerialRef.current !== capturedSerial) return;
      if (action.endsWith("_permissions") || action.startsWith("revoke_permissions")) {
        showToast(t.toastPermsDone(label, res));
      } else {
        // 若用户在按 PID 过滤时重启了应用，自动清除过期旧 pid: 条件，避免新进程日志全部被隐藏造成“假死”
        if (action === "restart" || action === "clear_data_restart") {
          let clearedPid = false;
          onUpdateQuery((q) => {
            const next = setPidFilterQuery(q, null);
            if (next !== q) {
              clearedPid = true;
              return next;
            }
            return q;
          });
          showToast(clearedPid ? t.toastClearedStalePid : t.toastProcDone(label, pkg));
        } else {
          showToast(t.toastProcDone(label, pkg));
        }
      }
    } catch (err) {
      if (!mountedRef.current || deviceSerialRef.current !== capturedSerial) return;
      showToast(t.toastActionFailed(formatBackendError(err, t)));
    }
  };

  /** 执行右键菜单中的在线设备应用调试命令（强停、重启、清数据、授/撤权限），高危操作弹主题化确认框 */
  const runProcessAction = async (
    action: ProcessDebugAction,
    label: string,
    pkg: string
  ) => {
    setContextMenu(null);
    if (!isLiveDeviceOnline || !deviceSerial) return;
    if (action === "clear_data" || action === "clear_data_restart") {
      setConfirmState({ action, label, pkg });
      return;
    }
    await executeProcessAction(action, label, pkg);
  };

  const handleRulerJump = useCallback(
    (targetIdx: number) => {
      onAutoScrollChange(false);
      virtualizer.scrollToIndex(targetIdx, { align: "center" });
    },
    [onAutoScrollChange, virtualizer]
  );

  const handleCloseContextMenu = useCallback(() => setContextMenu(null), []);

  const handleRetraceFromMenu = useCallback(
    async (msg: string) => {
      try {
        const res = await retraceText(msg);
        onOpenRetraceModal(res);
      } catch (e) {
        showToast(
          isNoMappingError(e) ? t.retraceNoMapping : t.toastActionFailed(String(e))
        );
      }
    },
    [onOpenRetraceModal, showToast, t]
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      {formatting.showDeltaTime && deltaBaseEntry && onClearDeltaBase && (
        <div className="delta-base-banner">
          <span className="mono">
            {t.deltaBaseActive(
              formatTimestamp(
                deltaBaseEntry.timestampSec,
                deltaBaseEntry.timestampNanos,
                formatting.timestampFormat
              )
            )}
          </span>
          <button
            type="button"
            className="ij-btn"
            style={{ height: 20, fontSize: 10.5, padding: "0 8px" }}
            onClick={onClearDeltaBase}
          >
            {t.clearDeltaBaseBtn}
          </button>
        </div>
      )}
      {/* 可拖拽调节列宽的吸顶列表头（使用显式 ch 宽度与正文列严格对齐，兼容中文全角表头与任意字号缩放） */}
      {(formatting.showTag || formatting.showPackage || formatting.showDeltaTime) && (
        <div
          className="log-col-header mono"
          style={{ fontSize }}
        >
          <div ref={colHeaderInnerRef} className="log-col-header-inner">
          {formatting.showTimestamp && (
            <span
              className="log-col-header-cell"
              style={{ width: `${tsWidthChars}ch` }}
            >
              <span className="log-col-header-text">{t.colTime}</span>
            </span>
          )}
          {formatting.showDeltaTime && (
            <span
              className="log-col-header-cell"
              style={{ width: "10ch", justifyContent: "flex-end" }}
            >
              <span className="log-col-header-text">{t.colDeltaTime}</span>
            </span>
          )}
          {formatting.showPid && (
            <span
              className="log-col-header-cell"
              style={{ width: `${pidWidthChars}ch` }}
            >
              <span className="log-col-header-text">
                {formatting.showTid ? t.colPid : "PID"}
              </span>
            </span>
          )}
          {formatting.showTag && (
            <span
              className="log-col-header-cell"
              style={{ width: `${formatting.tagWidth}ch` }}
            >
              <span className="log-col-header-text">{t.colTag}</span>
              <span
                className="col-resizer"
                title={t.doubleClickResetColWidth}
                onMouseDown={(e) => startResizeCol("tag", formatting.tagWidth, e)}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onUpdateFormatting({ tagWidth: STANDARD_FORMATTING.tagWidth });
                }}
              />
            </span>
          )}
          {formatting.showPackage && (
            <span
              className="log-col-header-cell"
              style={{ width: `${formatting.packageWidth}ch` }}
            >
              <span className="log-col-header-text">{t.colPackage}</span>
              <span
                className="col-resizer"
                title={t.doubleClickResetColWidth}
                onMouseDown={(e) => startResizeCol("package", formatting.packageWidth, e)}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onUpdateFormatting({ packageWidth: STANDARD_FORMATTING.packageWidth });
                }}
              />
            </span>
          )}
          <span className="log-col-header-cell" style={{ width: 17, marginRight: 8 }}>
            {" "}
          </span>
          <span className="log-col-header-cell" style={{ flex: 1, minWidth: 0 }}>
            <span className="log-col-header-text">{t.colMessage}</span>
          </span>
          </div>
        </div>
      )}

      <div
        ref={viewportWrapperRef}
        className="log-viewport-wrapper"
        tabIndex={0}
        onKeyDown={handleContainerKeyDown}
        style={{ outline: "none" }}
      >
        <div
          ref={scrollParentRef}
          className={`log-scroll-container mono${formatting.softWrap ? "" : " nowrap-scroll"}`}
          style={{ fontSize }}
          onScroll={handleScroll}
          onWheel={(e) => {
            if (e.deltaY < 0) userScrollIntentRef.current = true;
            else if (e.deltaY > 0) suppressAutoScrollReengageRef.current = false;
          }}
          onPointerDown={() => {
            userScrollIntentRef.current = true;
            suppressAutoScrollReengageRef.current = false;
          }}
          onPointerUp={() => {
            const el = scrollParentRef.current;
            if (el && el.scrollTop + el.clientHeight >= el.scrollHeight - 28) {
              userScrollIntentRef.current = false;
            }
          }}
          onPointerCancel={() => {
            const el = scrollParentRef.current;
            if (el && el.scrollTop + el.clientHeight >= el.scrollHeight - 28) {
              userScrollIntentRef.current = false;
            }
          }}
          onTouchStart={() => {
            userScrollIntentRef.current = true;
            suppressAutoScrollReengageRef.current = false;
          }}
        >
          {filteredCount === 0 ? (
            <div className="empty-state-box">
              {!adbReady && !hasDevices ? (
                <>
                  <div>{t.emptyNoAdb}</div>
                  {onOpenSettings && (
                    <div className="empty-state-actions">
                      <button type="button" className="ij-btn primary" onClick={onOpenSettings}>
                        {t.emptyActionSettings}
                      </button>
                      {onImportFile && (
                        <button type="button" className="ij-btn" onClick={onImportFile}>
                          {t.emptyActionImport}
                        </button>
                      )}
                    </div>
                  )}
                </>
              ) : !hasDevices ? (
                <>
                  <div>{iosActive ? t.emptyNoDevicesAny : t.emptyNoDevices}</div>
                  <div className="empty-state-actions">
                    {onOpenWifi && (
                      <button type="button" className="ij-btn primary" onClick={onOpenWifi}>
                        {t.emptyActionWifi}
                      </button>
                    )}
                    {onImportFile && (
                      <button type="button" className="ij-btn" onClick={onImportFile}>
                        {t.emptyActionImport}
                      </button>
                    )}
                  </div>
                </>
              ) : emptyKind ? (
                <div>
                  {emptyKind === "connecting"
                    ? t.emptyConnecting
                    : emptyKind === "offlineEmpty"
                      ? t.emptyOfflineNoLogs
                      : t.emptyDeviceNotReady}
                </div>
              ) : !hasQuery ? (
                <div>{t.emptyWaitingLogs}</div>
              ) : (
                <>
                  <div>{t.noMatchingLogs}</div>
                  {hasQuery && (
                    <div className="empty-state-actions">
                      <button type="button" className="ij-btn" onClick={() => onUpdateQuery(() => "")}>
                        {t.emptyActionClearFilter}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          ) : (
            <div
              style={{
                height: `${virtualizer.getTotalSize()}px`,
                width: formatting.softWrap ? "100%" : "max-content",
                minWidth: "100%",
                position: "relative",
              }}
            >
              {virtualItems.map((vItem) => {
                const displayRow = getRow(vItem.index);
                const prevRow = getRow(vItem.index - 1);

                if (!displayRow) {
                  // 切片尚在异步加载中，先渲染等高的不间断空格占位行，维持虚拟滚动布局稳定
                  return (
                    <div
                      key={vItem.key}
                      data-index={vItem.index}
                      ref={virtualizer.measureElement}
                      className="log-row"
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${vItem.start}px)`,
                        color: "var(--text-muted)",
                      }}
                    >
                      {"\u00A0"}
                    </div>
                  );
                }

                const entry = displayRow.entry;
                const prevEntry = prevRow?.entry;
                const isRowSelected =
                  selectedRange !== null &&
                  vItem.index >= selectedRange.start &&
                  vItem.index <= selectedRange.end;

                if (displayRow.foldedLabel) {
                  // 折叠分组摘要行（支持选区高亮、键盘 Enter/Space 与点击展开/收起）
                  const isExpandedHeader = Boolean(displayRow.foldedExpanded);
                  return (
                    <div
                      key={vItem.key}
                      data-index={vItem.index}
                      ref={virtualizer.measureElement}
                      role="button"
                      tabIndex={0}
                      aria-expanded={isExpandedHeader}
                      className={`log-row folded-row ${isExpandedHeader ? "expanded" : ""} ${isRowSelected ? "selected" : ""}`}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${vItem.start}px)`,
                      }}
                      onClick={() => {
                        const tsMs =
                          entry.timestampSec * 1000 + entry.timestampNanos / 1_000_000;
                        anchorIdxRef.current = vItem.index;
                        activeIdxRef.current = vItem.index;
                        anchorTimestampMsRef.current = tsMs;
                        activeTimestampMsRef.current = tsMs;
                        setSelAnchor(vItem.index);
                        setSelEnd(vItem.index);
                        onToggleFoldGroup(entry.id);
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          e.stopPropagation();
                          onToggleFoldGroup(entry.id);
                        }
                      }}
                    >
                      {isExpandedHeader
                        ? t.expandedGroupText(displayRow.foldedLabel, displayRow.foldedCount)
                        : t.foldedGroupText(
                            displayRow.foldedLabel,
                            displayRow.foldedCount,
                            `${entry.tag}: ${entry.message.slice(0, 90)}`
                          )}
                    </div>
                  );
                }

                if (entry.entryType !== "log") {
                  // 进程启停或系统分隔横幅行（process_started / process_ended 等），支持选中与一键切换新 PID
                  return (
                    <div
                      key={vItem.key}
                      data-index={vItem.index}
                      ref={virtualizer.measureElement}
                      className={`log-row banner-row ${
                        entry.entryType === "process_started"
                          ? "banner-started"
                          : entry.entryType === "process_ended"
                            ? "banner-ended"
                            : ""
                      } ${isRowSelected ? "selected" : ""}`}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${vItem.start}px)`,
                      }}
                      onClick={(e) => {
                        const tsMs =
                          entry.timestampSec * 1000 + entry.timestampNanos / 1_000_000;
                        if (e.shiftKey && anchorIdxRef.current !== null) {
                          activeIdxRef.current = vItem.index;
                          activeTimestampMsRef.current = tsMs;
                          setSelEnd(vItem.index);
                        } else {
                          anchorIdxRef.current = vItem.index;
                          activeIdxRef.current = vItem.index;
                          anchorTimestampMsRef.current = tsMs;
                          activeTimestampMsRef.current = tsMs;
                          setSelAnchor(vItem.index);
                          setSelEnd(vItem.index);
                        }
                        viewportWrapperRef.current?.focus({ preventScroll: true });
                      }}
                    >
                      <span className="log-col log-col-ts">
                        {formatTimestamp(
                          entry.timestampSec,
                          entry.timestampNanos,
                          formatting.timestampFormat
                        )}
                      </span>
                      <span>
                        {entry.entryType === "process_started"
                          ? "▶ "
                          : entry.entryType === "process_ended"
                            ? "■ "
                            : ""}
                        ──────────────────────── {entry.message} ────────────────────────
                      </span>
                      {entry.entryType === "process_started" && entry.pid > 0 && (
                        <button
                          type="button"
                          className="banner-pid-chip"
                          title={t.bannerFilterPidTip(entry.pid)}
                          onClick={(e) => {
                            e.stopPropagation();
                            onUpdateQuery((q) => setPidFilterQuery(q, entry.pid));
                          }}
                        >
                          pid:{entry.pid}
                        </button>
                      )}
                    </div>
                  );
                }

                const lvlStyle = colors[entry.level];
                // 视口最顶部第一可见行始终完整展示 Tag 与 Package，避免用户滚到半截看不到上下文所属
                const isFirstVisible = vItem.index === virtualItems[0]?.index;
                const isRepeatedTag =
                  !isFirstVisible &&
                  !prevRow?.foldedLabel &&
                  prevEntry?.entryType === "log" &&
                  prevEntry.tag === entry.tag &&
                  prevEntry.pid === entry.pid;
                const isRepeatedPkg =
                  !isFirstVisible &&
                  !prevRow?.foldedLabel &&
                  prevEntry?.entryType === "log" &&
                  prevEntry.packageName === entry.packageName &&
                  entry.packageName !== "";

                const hideTag = !formatting.showRepeatedTags && isRepeatedTag;
                const hidePkg = !formatting.showRepeatedPackages && isRepeatedPkg;

                // 列宽对齐与超长截断统一交给 CSS 固定 ch 宽度 + text-overflow: ellipsis；
                // 禁止在此用 padEnd 补尾随空格，否则 white-space: pre 下因字体亚像素误差会触发尾随空格溢出并显示多余省略号
                const tagText = hideTag ? "" : entry.tag || "-";
                const pkgText = hidePkg ? "" : entry.packageName || entry.processName || "?";
                const pidText = formatting.showTid
                  ? `${String(entry.pid).padStart(5, " ")}-${String(entry.tid).padEnd(5, " ")}`
                  : String(entry.pid).padStart(5, " ");

                const isActiveHit = vItem.index === activeFindIndex;
                const isSyncedFlash = vItem.index === syncedFlashIndex;
                const hlColor = !isRowSelected ? matchHighlightColor(entry) : null;
                const isBookmarked = bookmarkSet.has(entry.id);
                const isDeltaBase = Boolean(deltaBaseEntry && entry.id === deltaBaseEntry.id);
                let deltaMsVal: number | null = null;
                if (formatting.showDeltaTime && entry.timestampSec > 0 && !isDeltaBase) {
                  const curMs = entry.timestampSec * 1000 + entry.timestampNanos / 1_000_000;
                  if (deltaBaseEntry && deltaBaseEntry.timestampSec > 0) {
                    const baseMs =
                      deltaBaseEntry.timestampSec * 1000 + deltaBaseEntry.timestampNanos / 1_000_000;
                    deltaMsVal = curMs - baseMs;
                  } else if (prevEntry && prevEntry.timestampSec > 0) {
                    const prevMs = prevEntry.timestampSec * 1000 + prevEntry.timestampNanos / 1_000_000;
                    deltaMsVal = curMs - prevMs;
                  }
                }
                const deltaToneClass =
                  deltaMsVal !== null && Math.abs(deltaMsVal) >= 5000
                    ? "delta-slow-err"
                    : deltaMsVal !== null && Math.abs(deltaMsVal) >= 1000
                      ? "delta-slow-warn"
                      : "";

                return (
                  <div
                    key={vItem.key}
                    data-index={vItem.index}
                    ref={virtualizer.measureElement}
                    className={`log-row ${isRowSelected ? "selected" : ""} ${isBookmarked ? "bookmarked" : ""} ${hlColor ? "hl-matched" : ""} ${isSyncedFlash ? "timeline-synced-flash" : ""} ${isDeltaBase ? "delta-base-row" : ""}`}
                    style={
                      {
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: formatting.softWrap ? "100%" : "max-content",
                        minWidth: "100%",
                        transform: `translateY(${vItem.start}px)`,
                        ...(hlColor
                          ? {
                              "--row-hl-bg": `${hlColor}28`,
                              "--row-hl-border": hlColor,
                            }
                          : undefined),
                      } as React.CSSProperties
                    }
                    onDoubleClick={() => {
                      if (onOpenDetail) onOpenDetail(entry);
                    }}
                    onClick={(e) => {
                      const entryMs =
                        entry.timestampSec * 1000 + entry.timestampNanos / 1_000_000;
                      if (e.shiftKey && anchorIdxRef.current !== null) {
                        activeIdxRef.current = vItem.index;
                        activeTimestampMsRef.current = entryMs;
                        setSelEnd(vItem.index);
                      } else {
                        anchorIdxRef.current = vItem.index;
                        activeIdxRef.current = vItem.index;
                        anchorTimestampMsRef.current = entryMs;
                        activeTimestampMsRef.current = entryMs;
                        setSelAnchor(vItem.index);
                        setSelEnd(vItem.index);
                      }
                      if (!window.getSelection()?.toString()) {
                        viewportWrapperRef.current?.focus({ preventScroll: true });
                      }
                      if (onTimelineAnchor && entry.timestampSec > 0) {
                        onTimelineAnchor(entry.timestampSec, entry.timestampNanos);
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      if (
                        !selectedRange ||
                        vItem.index < selectedRange.start ||
                        vItem.index > selectedRange.end
                      ) {
                        const entryMs =
                          entry.timestampSec * 1000 + entry.timestampNanos / 1_000_000;
                        anchorIdxRef.current = vItem.index;
                        activeIdxRef.current = vItem.index;
                        anchorTimestampMsRef.current = entryMs;
                        activeTimestampMsRef.current = entryMs;
                        setSelAnchor(vItem.index);
                        setSelEnd(vItem.index);
                      }
                      setContextMenu({
                        x: e.clientX,
                        y: e.clientY,
                        entry,
                        rowIndex: vItem.index,
                      });
                    }}
                  >
                    {isBookmarked && <span className="bookmark-dot" title={t.bookmarkLabel} />}

                    {formatting.showTimestamp && (
                      <span
                        className="log-col log-col-ts"
                        style={{ width: `${tsWidthChars}ch` }}
                      >
                        {formatTimestamp(
                          entry.timestampSec,
                          entry.timestampNanos,
                          formatting.timestampFormat
                        )}
                      </span>
                    )}

                    {formatting.showDeltaTime && (
                      <span
                        className={`log-col log-col-delta ${deltaToneClass}`}
                        style={{ width: "10ch" }}
                        title={
                          !deltaBaseEntry && prevRow?.foldedLabel
                            ? t.deltaFromFoldGroupTip
                            : undefined
                        }
                      >
                        {isDeltaBase ? (
                          <span className="delta-base-tag">BASE</span>
                        ) : deltaMsVal !== null ? (
                          formatDeltaTime(deltaMsVal)
                        ) : (
                          "—"
                        )}
                      </span>
                    )}

                    {formatting.showPid && (
                      <span
                        className="log-col log-col-pid"
                        style={{ width: `${pidWidthChars}ch` }}
                        title={pidText.trim()}
                      >
                        {pidText}
                      </span>
                    )}

                    {formatting.showTag && (
                      <span
                        className="log-col log-col-tag"
                        style={{
                          width: `${formatting.tagWidth}ch`,
                          color: lvlStyle.fg,
                          opacity: isRepeatedTag ? 0.52 : 1,
                        }}
                        title={entry.tag}
                      >
                        {tagText}
                      </span>
                    )}

                    {formatting.showPackage && (
                      <span
                        className="log-col log-col-pkg"
                        style={{
                          width: `${formatting.packageWidth}ch`,
                          opacity: isRepeatedPkg ? 0.52 : 1,
                        }}
                        title={entry.packageName || entry.processName}
                      >
                        {pkgText}
                      </span>
                    )}

                    <span className="level-col">
                      <span
                        className="level-badge"
                        style={{
                          background: lvlStyle.badgeBg,
                          color: lvlStyle.badgeFg,
                        }}
                      >
                        {levelShort(entry.level)}
                      </span>
                      {(entry.lineCount > 1 || formatting.softWrap) && (
                        <span
                          className="level-stripe"
                          style={{ background: lvlStyle.badgeFg }}
                        />
                      )}
                    </span>

                    <span
                      className={`log-col-msg ${formatting.softWrap ? "wrap" : "nowrap"}`}
                      style={{ color: lvlStyle.fg }}
                    >
                      {renderMessageContent(entry, isActiveHit)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 右键边缘 Error / Warn / Find 定位标记轨道 */}
        <LogRulerCanvas
          filteredCount={filteredCount}
          markers={markers}
          findHitIndices={findHitIndices}
          bookmarkIndices={bookmarkIndices}
          colors={colors}
          title={t.clickMarkerTip}
          onJumpToIndex={handleRulerJump}
        />

        {/* 上滑查看历史或暂停时悬浮于右下角的「回到底部 / N 条新日志」胶囊按钮 */}
        {(!autoScroll || isPaused) && filteredCount > 0 && (
          <button
            type="button"
            className={`scroll-to-bottom-pill ${unreadCount > 0 ? "has-unread" : ""}`}
            title={t.scrollToEnd}
            onClick={() => {
              suppressAutoScrollReengageRef.current = false;
              userScrollIntentRef.current = false;
              if (onJumpToLatest) {
                onJumpToLatest();
              } else {
                onAutoScrollChange(true);
              }
              if (filteredCount > 0) {
                scrollToBottomSafely(true);
              }
            }}
          >
            <ArrowDown size={13} strokeWidth={2} />
            <span>
              {unreadCount > 0
                ? t.scrollToLatestWithCount(unreadCount)
                : t.scrollToLatestBtn}
            </span>
          </button>
        )}

        {/* JetBrains Balloon 风格轻量通知条 */}
        {toast && (
          <div
            className="ij-balloon"
            style={{
              position: "absolute",
              bottom: (!autoScroll || isPaused) && filteredCount > 0 ? 46 : 14,
              right: 22,
              zIndex: 50,
            }}
          >
            <span>{toast}</span>
          </div>
        )}
      </div>

      {/* Portal 弹窗与右键菜单置于 viewportWrapperRef 外部，避免 React 合成事件沿 Fiber 树冒泡穿透操控背景视口 */}
      {confirmState && (
        <ConfirmModal
          title={t.confirmClearDataTitle}
          message={t.confirmClearData(confirmState.pkg)}
          confirmLabel={t.confirmBtn}
          cancelLabel={t.cancel}
          danger
          onCancel={() => setConfirmState(null)}
          onConfirm={() => {
            const s = confirmState;
            setConfirmState(null);
            executeProcessAction(s.action, s.label, s.pkg);
          }}
        />
      )}

      {contextMenu && (
        <LogContextMenu
          menu={contextMenu}
          t={t}
          formatting={formatting}
          selectedCount={selectedRange ? selectedRange.end - selectedRange.start + 1 : 0}
          aliases={aliases}
          isLiveDeviceOnline={isLiveDeviceOnline}
          isIosDevice={isIosPane}
          deviceCapabilities={deviceCapabilities}
          isBookmarked={bookmarkSet.has(contextMenu.entry.id)}
          bookmarkCount={bookmarkedIds.length}
          jsonPayload={(() => {
            if (getCachedChunkHeader(contextMenu.entry)) return null;
            const slice = getCachedJsonSlice(contextMenu.entry);
            return slice ? formatJsonSlice(contextMenu.entry.message, slice) : null;
          })()}
          chunkHeader={getCachedChunkHeader(contextMenu.entry)}
          canSyncTimeline={canSyncTimeline}
          returnFocusToRef={viewportWrapperRef}
          onClose={handleCloseContextMenu}
          onCopySelected={copySelectedRows}
          onRetrace={handleRetraceFromMenu}
          onUpdateQuery={onUpdateQuery}
          onBindPackageToAlias={onBindPackageToAlias}
          onRunProcessAction={runProcessAction}
          onAddFoldRule={onAddFoldRule}
          onOpenJsonModal={onOpenJsonModal}
          onInspectChunkedJson={handleInspectChunkedJson}
          onToggleBookmark={onToggleBookmark}
          onClearBookmarks={onClearBookmarks}
          onClearViewOnly={onClearViewOnly}
          onClearDeviceBuffer={onClearDeviceBuffer}
          onOpenStorageForPackage={onOpenStorageForPackage}
          onOpenApkInspector={onOpenApkInspector}
          deltaBaseEntryId={deltaBaseEntry?.id ?? null}
          onSetDeltaBase={onSetDeltaBase}
          onClearDeltaBase={onClearDeltaBase}
          keymap={keymap}
          onSyncAllToTimestamp={onSyncAllToTimestamp}
          onShowToast={showToast}
        />
      )}
    </div>
  );
});

/**
 * 基于 `WeakMap<LogEntry, ...>` 缓存 JSON 切片区间与分片头判定：随条目对象自动回收，
 * 彻底避免重启流 `entry.id` 归零导致缓存错配。
 */
const jsonSliceCache = new WeakMap<LogEntry, JsonPayloadSlice | null>();
const chunkHeaderCache = new WeakMap<LogEntry, ChunkHeaderInfo | null>();
const chunkJsonStartCache = new WeakMap<LogEntry, ChunkHeaderInfo | null>();

function getCachedChunkHeader(entry: LogEntry): ChunkHeaderInfo | null {
  if (entry.entryType !== "log" || !entry.message.startsWith("[#")) return null;
  if (chunkHeaderCache.has(entry)) {
    return chunkHeaderCache.get(entry) ?? null;
  }
  const header = parseChunkHeader(entry.message);
  chunkHeaderCache.set(entry, header);
  return header;
}

function getCachedChunkJsonStart(entry: LogEntry): ChunkHeaderInfo | null {
  const header = getCachedChunkHeader(entry);
  if (!header || header.index !== 1) return null;
  if (chunkJsonStartCache.has(entry)) {
    return chunkJsonStartCache.get(entry) ?? null;
  }
  const matched = hasUnclosedJsonStart(header.body) ? header : null;
  chunkJsonStartCache.set(entry, matched);
  return matched;
}

function getCachedJsonSlice(entry: LogEntry): JsonPayloadSlice | null {
  const msg = entry.message;
  if (!msg.includes('"') || (!msg.includes("{") && !msg.includes("["))) return null;
  if (jsonSliceCache.has(entry)) {
    return jsonSliceCache.get(entry) ?? null;
  }
  const slice = findFirstJsonSlice(msg);
  jsonSliceCache.set(entry, slice);
  return slice;
}
