/**
 * 日志视口组件（LogViewport）
 *
 * 负责虚拟化渲染过滤后的日志列表，核心职责包括：
 * 1. 基于 `@tanstack/react-virtual` 实现万级/十万级日志的虚拟滚动渲染与动态行高测量；
 * 2. 维护前端分片行缓存（`cacheRef`），处理前端缓冲区淘汰引起的索引前移（`frontEvicted`）以及尾部热数据直填；
 * 3. 在可见窗口周边按批次（`SLICE_BATCH`）向后端预取缺失日志切片，并在超出容量上限时裁剪远端缓存；
 * 4. 在右侧滚动条轨道绘制 Error/Warn 及查找命中（Find）标记 Canvas，支持点击直达；
 * 5. 支持多行选择（Shift+点击）、Cmd/Ctrl+C 批量复制、JSON 负载快速预览、堆栈源码链接跳转外部编辑器、R8 Retrace 还原、应用调试右键菜单与多窗格时间轴同步。
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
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
  STANDARD_FORMATTING,
} from "../types";
import { I18nMessages } from "../i18n";
import { copyText } from "../utils/clipboard";
import { splitHighlightMatches } from "../utils/findHighlight";
import { setPackageFilterQuery } from "../utils/querySyntax";
import { extractPackageHint, openStackLocation, STACK_LINK_RE } from "../utils/stackLink";
import { ConfirmModal } from "./modals/ConfirmModal";
import {
  extractFirstJsonPayload,
  formatLogEntryAsText,
  formatTimestamp,
  levelShort,
  padOrTruncate,
} from "../utils/formatters";

/** LogViewport 组件属性 */
interface LogViewportProps {
  /** 当前语言的国际化文案表 */
  t: I18nMessages;
  /** 当前日志窗格唯一 ID */
  paneId: string;
  /** 当前绑定设备的序列号（或离线文件标识） */
  deviceSerial: string;
  /** 设备当前是否处于在线（`device`）状态，决定右键应用调试菜单是否可用 */
  isLiveDeviceOnline: boolean;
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
  scrollToIndexRequest: { index: number; nonce: number; alignEnd?: boolean } | null;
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
  onClearView: () => void;
  /** 打开 JSON 格式化弹窗回调 */
  onOpenJsonModal: (jsonText: string) => void;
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
  /** 选中行变化回调（用于详情检查器与状态栏 Δ Time 测量） */
  onSelectionChange?: (entry: LogEntry | null, info: SelectionInfo | null) => void;
  /** 双击某条日志打开详情检查器 */
  onOpenDetail?: (entry: LogEntry) => void;
  /** 当前 ADB 是否就绪（用于空状态引导） */
  adbReady?: boolean;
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
}

/** 右键上下文菜单定位及关联日志行信息 */
interface ContextMenuState {
  x: number;
  y: number;
  entry: LogEntry;
  rowIndex: number;
}

/** 单次向后端请求日志切片的行数批次大小 */
const SLICE_BATCH = 80;
/** 前端行缓存最大条数上限，避免长时间滚动大日志时内存无限增长 */
const MAX_CACHE_ENTRIES = 2400;

/** 日志虚拟滚动视口组件 */
export const LogViewport: React.FC<LogViewportProps> = React.memo(({
  t,
  paneId,
  deviceSerial,
  isLiveDeviceOnline,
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
  onClearView,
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
  onSelectionChange,
  onOpenDetail,
  adbReady = true,
  hasDevices = true,
  onOpenSettings,
  onOpenWifi,
  onImportFile,
  hasQuery = false,
}) => {
  const viewportWrapperRef = useRef<HTMLDivElement>(null);
  const scrollParentRef = useRef<HTMLDivElement>(null);
  const colHeaderRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  /** 行渲染缓存：filteredIndex -> DisplayRow */
  const cacheRef = useRef<Map<number, DisplayRow>>(new Map());
  /** 记录正在请求中的切片起始偏移量，避免同一批次重复发起 IPC 请求 */
  const inflightRef = useRef<Set<number>>(new Set());
  /** 保存最新的 cacheResetKey，供异步回调比对以丢弃过期响应 */
  const cacheResetKeyRef = useRef(cacheResetKey);
  cacheResetKeyRef.current = cacheResetKey;

  /** 用于在切片加载完成或需要重绘、驱动下一轮缺失切片检查时触发刷新（合并避免双 tick 冗余 effect） */
  const [renderTick, setRenderTick] = useState(0);
  /** 多行选区的起始锚点行索引与结束行索引（同步维护 ref 以支持高速 Shift+↑/↓ 连按） */
  const [selAnchor, setSelAnchor] = useState<number | null>(null);
  const [selEnd, setSelEnd] = useState<number | null>(null);
  const anchorIdxRef = useRef<number | null>(null);
  const activeIdxRef = useRef<number | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const [contextMenuPos, setContextMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [confirmState, setConfirmState] = useState<{
    action: "clear_data" | "clear_data_restart";
    label: string;
    pkg: string;
  } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  /** 程序触发跳转滚动后的时间轴广播抑制截止时间戳，防止自身跳转再次反向触发同步循环 */
  const suppressSyncUntilRef = useRef<number>(0);
  /** 上一次发出时间轴锚点广播的时间戳，用于 80ms 节流 */
  const lastSyncEmitRef = useRef<number>(0);
  const prevResetKeyRef = useRef(cacheResetKey);
  /** 累计前部淘汰偏移量（用于与异步 get_pane_slice 响应对齐，避免淘汰期间旧切片写错下标） */
  const evictionEpochRef = useRef(0);
  /** 单调递增缓存代次（每次全量清空 cacheRef 均 +1，永不归零，彻底修复折叠态 u32::MAX 淘汰竞态） */
  const cacheGenerationRef = useRef(0);
  /** 记录已应用到 cacheRef 的最近一次 (evalVersion, cacheResetKey)，保证 StrictMode 双执行幂等 */
  const lastAppliedSyncRef = useRef<{ evalVersion: number; resetKey: string }>({
    evalVersion: -1,
    resetKey: "",
  });
  /** 活跃列宽拖拽监听器清理函数（组件卸载时自动释放） */
  const colResizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => colResizeCleanupRef.current?.(), []);
  /** 待在 effect 中同步应用的缓存复位/选区前移指令，避免在 useMemo 渲染阶段调用 setState */
  const pendingSelShiftRef = useRef<{ reset: boolean; evict: number }>({ reset: false, evict: 0 });

  /** 规范化后的当前选中行闭区间 [start, end] */
  const selectedRange = useMemo(() => {
    if (selAnchor === null) return null;
    const end = selEnd ?? selAnchor;
    return {
      start: Math.min(selAnchor, end),
      end: Math.max(selAnchor, end),
    };
  }, [selAnchor, selEnd]);

  // 在虚拟列表渲染之前，幂等完成缓存重置/前部淘汰索引偏移以及尾部热数据直填（避免 StrictMode 双执行错位）
  useMemo(() => {
    const alreadyApplied =
      lastAppliedSyncRef.current.evalVersion === evalVersion &&
      lastAppliedSyncRef.current.resetKey === cacheResetKey;
    if (!alreadyApplied) {
      lastAppliedSyncRef.current = { evalVersion, resetKey: cacheResetKey };
      if (prevResetKeyRef.current !== cacheResetKey) {
        prevResetKeyRef.current = cacheResetKey;
        evictionEpochRef.current = 0;
        cacheGenerationRef.current += 1;
        cacheRef.current.clear();
        inflightRef.current.clear();
        pendingSelShiftRef.current = { reset: true, evict: 0 };
      } else if (frontEvicted > 1_000_000_000) {
        // 超大值哨兵代表全量失效（如折叠态淘汰 / age 重建 / 缓冲区重建），递增单调代次使在途切片全部作废
        evictionEpochRef.current = 0;
        cacheGenerationRef.current += 1;
        cacheRef.current.clear();
        inflightRef.current.clear();
        pendingSelShiftRef.current = { reset: true, evict: 0 };
      } else if (frontEvicted > 0 && cacheRef.current.size > 0) {
        // 环形缓冲区头部淘汰了 frontEvicted 行，将现有缓存键同步前移对齐
        evictionEpochRef.current += frontEvicted;
        const shifted = new Map<number, DisplayRow>();
        cacheRef.current.forEach((val, idx) => {
          if (idx >= frontEvicted) {
            shifted.set(idx - frontEvicted, val);
          }
        });
        cacheRef.current = shifted;
        pendingSelShiftRef.current = { reset: false, evict: frontEvicted };
      } else if (frontEvicted > 0) {
        evictionEpochRef.current += frontEvicted;
        pendingSelShiftRef.current = { reset: false, evict: frontEvicted };
      } else {
        pendingSelShiftRef.current = { reset: false, evict: 0 };
      }
    }
    for (let i = 0; i < tailEntries.length; i++) {
      cacheRef.current.set(tailStartIndex + i, tailEntries[i]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [evalVersion, cacheResetKey]);

  // 将选区复位/前移移入 effect，严格遵循 React 渲染纯度约束
  useEffect(() => {
    const pending = pendingSelShiftRef.current;
    if (pending.reset) {
      anchorIdxRef.current = null;
      activeIdxRef.current = null;
      setSelAnchor(null);
      setSelEnd(null);
      pendingSelShiftRef.current = { reset: false, evict: 0 };
    } else if (pending.evict > 0) {
      const evict = pending.evict;
      anchorIdxRef.current =
        anchorIdxRef.current !== null && anchorIdxRef.current >= evict
          ? anchorIdxRef.current - evict
          : null;
      activeIdxRef.current =
        activeIdxRef.current !== null && activeIdxRef.current >= evict
          ? activeIdxRef.current - evict
          : null;
      setSelAnchor(anchorIdxRef.current);
      setSelEnd(activeIdxRef.current);
      pendingSelShiftRef.current = { reset: false, evict: 0 };
    }
  }, [evalVersion, cacheResetKey]);

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 1700);
  };
  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    },
    []
  );

  /** 配置虚拟列表实例：预设 24 行过扫描（overscan）以降低快速滚动时的白块闪烁 */
  const virtualizer = useVirtualizer({
    count: filteredCount,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => Math.round(fontSize * 1.55) + 4,
    overscan: 24,
  });

  const virtualItems = virtualizer.getVirtualItems();

  // 字号、换行模式或列宽变化时重新测量虚拟行高，防止缩放后行重叠或留白
  useEffect(() => {
    virtualizer.measure();
  }, [fontSize, formatting.softWrap, formatting.tagWidth, formatting.packageWidth, virtualizer]);
  const visKey =
    virtualItems.length > 0
      ? `${virtualItems[0].index}-${virtualItems[virtualItems.length - 1].index}`
      : "";

  // 当浏览大量历史日志导致 cacheRef 超过 MAX_CACHE_ENTRIES 时，保留当前可见窗口前后 900 行并裁剪其余缓存
  useEffect(() => {
    if (cacheRef.current.size <= MAX_CACHE_ENTRIES || virtualItems.length === 0) return;
    const visStart = virtualItems[0].index;
    const visEnd = virtualItems[virtualItems.length - 1].index;
    const keepMin = Math.max(0, visStart - 900);
    const keepMax = visEnd + 900;
    for (const key of cacheRef.current.keys()) {
      if (key < keepMin || key > keepMax) {
        cacheRef.current.delete(key);
      }
      if (cacheRef.current.size <= MAX_CACHE_ENTRIES - 400) break;
    }
  }, [visKey]);

  // 按 SLICE_BATCH 对齐计算可见区及其附近缺失的批次，向后端异步预取切片
  useEffect(() => {
    if (!streamKey || filteredCount === 0 || virtualItems.length === 0) return;
    const first = virtualItems[0].index;
    const last = virtualItems[virtualItems.length - 1].index;
    const rangeStart = Math.max(0, Math.floor(first / SLICE_BATCH) * SLICE_BATCH);
    const rangeEnd = Math.min(
      filteredCount - 1,
      Math.floor((last + SLICE_BATCH) / SLICE_BATCH) * SLICE_BATCH
    );

    const blocksToFetch: number[] = [];
    for (let base = rangeStart; base <= rangeEnd; base += SLICE_BATCH) {
      let missing = false;
      const limit = Math.min(SLICE_BATCH, filteredCount - base);
      for (let i = 0; i < limit; i++) {
        if (!cacheRef.current.has(base + i)) {
          missing = true;
          break;
        }
      }
      if (missing && !inflightRef.current.has(base)) {
        blocksToFetch.push(base);
      }
    }

    if (blocksToFetch.length === 0) return;

    const capturedResetKey = cacheResetKey;
    const capturedGen = cacheGenerationRef.current;
    const capturedEvictionEpoch = evictionEpochRef.current;
    for (const base of blocksToFetch) {
      inflightRef.current.add(base);
      invoke<DisplayRow[]>("get_pane_slice", {
        paneId,
        streamKey,
        offset: base,
        limit: SLICE_BATCH,
      })
        .then((rows) => {
          // 若期间发生重置/折叠态淘汰/age 重建（代次改变），丢弃旧响应以防污染当前缓存
          if (
            capturedResetKey !== cacheResetKeyRef.current ||
            capturedGen !== cacheGenerationRef.current
          ) {
            return;
          }
          const evictDelta = evictionEpochRef.current - capturedEvictionEpoch;
          if (evictDelta < 0) return;
          let wrote = false;
          rows.forEach((row, idx) => {
            const targetIdx = base + idx - evictDelta;
            if (targetIdx >= 0) {
              cacheRef.current.set(targetIdx, row);
              wrote = true;
            }
          });
          if (wrote || evictDelta > 0) {
            setRenderTick((t) => t + 1);
          }
        })
        .catch(() => {
          // 忽略瞬时 IPC 错误，避免触发 renderTick 死循环重试
        })
        .finally(() => {
          if (
            capturedGen === cacheGenerationRef.current &&
            capturedResetKey === cacheResetKeyRef.current
          ) {
            inflightRef.current.delete(base);
          }
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visKey, filteredCount, streamKey, paneId, cacheResetKey, evalVersion, renderTick]);

  // 开启自动滚动时，随日志数量及每次新评估批次（环形缓冲区满后淘汰 1 条新增 1 条时 filteredCount 不变）自动贴底
  useEffect(() => {
    if (autoScroll && filteredCount > 0) {
      virtualizer.scrollToIndex(filteredCount - 1, { align: "end" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoScroll, filteredCount, evalVersion]);

  // 响应外部跳转请求（上/下堆栈、页内查找命中、崩溃抽屉点击、时间轴同步或一键回底等）
  useEffect(() => {
    if (!scrollToIndexRequest || filteredCount === 0) return;
    const clamped = Math.max(0, Math.min(filteredCount - 1, scrollToIndexRequest.index));
    // 跳转后 300ms 内抑制时间轴锚点广播，避免多窗格之间产生回弹循环
    suppressSyncUntilRef.current = Date.now() + 300;
    if (scrollToIndexRequest.alignEnd) {
      virtualizer.scrollToIndex(clamped, { align: "end" });
    } else {
      onAutoScrollChange(false);
      virtualizer.scrollToIndex(clamped, { align: "center" });
    }
  }, [scrollToIndexRequest]);

  /** 复制当前选中的多行日志（优先命中前端缓存，未缓存区间按需向后端拉取最多 5000 行） */
  const copySelectedRows = useCallback(async () => {
    if (!selectedRange || !streamKey) return;
    const { start, end } = selectedRange;
    const count = end - start + 1;
    const rows: DisplayRow[] = [];

    let allCached = true;
    for (let idx = start; idx <= end; idx++) {
      const r = cacheRef.current.get(idx);
      if (!r) {
        allCached = false;
        break;
      }
      rows.push(r);
    }

    if (!allCached) {
      try {
        const fetched = await invoke<DisplayRow[]>("get_pane_slice", {
          paneId,
          streamKey,
          offset: start,
          limit: Math.min(count, 5000),
        });
        rows.length = 0;
        rows.push(...fetched);
      } catch {
        return;
      }
    }

    if (rows.length === 0) return;
    const text = rows
      .filter((r) => !r.foldedExpanded)
      .map((r) => formatLogEntryAsText(r.entry, formatting))
      .join("\n");
    if (!text) return;
    try {
      await copyText(text);
      showToast(t.toastCopiedLines(rows.filter((r) => !r.foldedExpanded).length));
    } catch (e) {
      showToast(t.toastActionFailed(String(e)));
    }
  }, [selectedRange, streamKey, paneId, formatting, t]);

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

  const matchHighlightColor = useCallback(
    (entry: LogEntry): string | null => {
      if (entry.entryType !== "log" || compiledHighlightRules.length === 0) return null;
      for (const r of compiledHighlightRules) {
        if (r.kind === "tag" && entry.tag.toLowerCase() === r.lower) return r.bgColor;
        if (r.kind === "message_contains" && entry.message.toLowerCase().includes(r.lower)) {
          return r.bgColor;
        }
        if (r.kind === "regex" && r.regex && (r.regex.test(entry.message) || r.regex.test(entry.tag))) {
          return r.bgColor;
        }
      }
      return null;
    },
    [compiledHighlightRules]
  );

  // 当选区变化时，向父组件上报当前焦点条目及多选时间差（Δ Time）
  useEffect(() => {
    if (!onSelectionChange) return;
    if (!selectedRange) {
      onSelectionChange(null, null);
      return;
    }
    const anchorRow = cacheRef.current.get(selEnd ?? selAnchor ?? selectedRange.start);
    const startRow = cacheRef.current.get(selectedRange.start);
    const endRow = cacheRef.current.get(selectedRange.end);
    const count = selectedRange.end - selectedRange.start + 1;
    let deltaMs = 0;
    if (count >= 2 && startRow && endRow) {
      const t1 = startRow.entry.timestampSec * 1000 + startRow.entry.timestampNanos / 1_000_000;
      const t2 = endRow.entry.timestampSec * 1000 + endRow.entry.timestampNanos / 1_000_000;
      deltaMs = Math.abs(t2 - t1);
    }
    onSelectionChange(anchorRow?.entry ?? startRow?.entry ?? null, { count, deltaMs });
  }, [selectedRange, selAnchor, selEnd, evalVersion, renderTick, onSelectionChange]);

  // 当用户未在浏览器中拖选原生文本时，拦截 Cmd/Ctrl+C 复制、Cmd/Ctrl+B 书签及上下方向键移动选中行
  const handleContainerKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
      const nativeSel = window.getSelection()?.toString() || "";
      if (!nativeSel && selectedRange) {
        e.preventDefault();
        copySelectedRows();
      }
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
      if (onToggleBookmark && selAnchor !== null) {
        const row = cacheRef.current.get(selEnd ?? selAnchor);
        if (row) {
          e.preventDefault();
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
      if (e.shiftKey) {
        if (anchor === null) {
          anchorIdxRef.current = next;
          setSelAnchor(next);
        }
        activeIdxRef.current = next;
        setSelEnd(next);
      } else {
        anchorIdxRef.current = next;
        activeIdxRef.current = next;
        setSelAnchor(next);
        setSelEnd(next);
      }
      onAutoScrollChange(false);
      virtualizer.scrollToIndex(next, { align: "auto" });
    }
  };

  // 处理滚动事件：同步表头横向滚动、检测用户上滑暂停/回底恢复自动滚动，并节流广播时间轴锚点
  const handleScroll = useCallback(() => {
    const el = scrollParentRef.current;
    if (!el) return;
    if (colHeaderRef.current) {
      colHeaderRef.current.scrollLeft = el.scrollLeft;
    }
    const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 28;
    if (!nearBottom && autoScroll) {
      onAutoScrollChange(false);
    } else if (nearBottom && !autoScroll && !isPaused && filteredCount > 0) {
      onAutoScrollChange(true);
    }
    if (onTimelineAnchor && Date.now() > suppressSyncUntilRef.current) {
      const now = Date.now();
      if (now - lastSyncEmitRef.current >= 80) {
        const items = virtualizer.getVirtualItems();
        // 取视口中部的日志时间戳作为同步锚点，比首行更贴合用户当前阅读焦点
        const midItem = items[Math.floor(items.length / 2)] || items[0];
        const row = midItem ? cacheRef.current.get(midItem.index) : undefined;
        if (row) {
          lastSyncEmitRef.current = now;
          onTimelineAnchor(row.entry.timestampSec, row.entry.timestampNanos);
        }
      }
    }
  }, [autoScroll, isPaused, filteredCount, onAutoScrollChange, onTimelineAnchor, virtualizer]);

  // 点击页面其他区域或按 Esc 时关闭右键菜单
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setContextMenu(null);
      }
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [contextMenu]);

  // 基于右键菜单真实渲染尺寸动态贴边钳制，彻底避免靠近窗口底部/右侧时被截断
  useLayoutEffect(() => {
    if (!contextMenu) {
      setContextMenuPos(null);
      return;
    }
    const el = contextMenuRef.current;
    const w = el?.offsetWidth ?? 260;
    const h = el?.offsetHeight ?? 420;
    const left = Math.max(6, Math.min(contextMenu.x, window.innerWidth - w - 6));
    const top = Math.max(6, Math.min(contextMenu.y, window.innerHeight - h - 6));
    setContextMenuPos({ left, top });
  }, [contextMenu]);

  // 缓存右侧滚动条轨道标记配色（仅在主题/配色变化时读取一次 CSS 变量，避免每批日志流强制样式重算）
  const markerColorsRef = useRef({
    error: "#f75464",
    warn: "#e2a83b",
    find: "#56a8f5",
    bookmark: "#38bdf8",
  });
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const styles = getComputedStyle(canvas);
    markerColorsRef.current = {
      error: styles.getPropertyValue("--marker-error").trim() || "#f75464",
      warn: styles.getPropertyValue("--marker-warn").trim() || "#e2a83b",
      find: styles.getPropertyValue("--marker-find").trim() || "#56a8f5",
      bookmark: styles.getPropertyValue("--marker-bookmark").trim() || "#38bdf8",
    };
  }, [colors]);

  // 在右侧滚动条轨道 Canvas 上绘制 Error/Warn 标记线、书签和页内查找命中位置，并监听容器缩放重绘
  const drawMarkers = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.floor(rect.width * dpr));
    canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, rect.width, rect.height);
    if (filteredCount <= 0) return;

    const { error: errorColor, warn: warnColor, find: findColor, bookmark: bookmarkColor } =
      markerColorsRef.current;

    const h = rect.height;
    for (const m of markers) {
      const y = (m.filteredIndex / filteredCount) * h;
      ctx.fillStyle = m.level >= 4 ? errorColor : warnColor;
      ctx.fillRect(1, Math.floor(y), rect.width - 2, 2);
    }
    for (const idx of findHitIndices) {
      const y = (idx / filteredCount) * h;
      ctx.fillStyle = findColor;
      ctx.fillRect(0, Math.floor(y), 4, 2);
    }
    if (bookmarkIndices.length > 0) {
      ctx.fillStyle = bookmarkColor;
      for (const idx of bookmarkIndices) {
        const y = (idx / filteredCount) * h;
        ctx.fillRect(0, Math.floor(y), rect.width, 3);
      }
    }
  }, [markers, findHitIndices, filteredCount, bookmarkIndices, colors]);

  useEffect(() => {
    drawMarkers();
  }, [drawMarkers]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => drawMarkers());
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [drawMarkers]);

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

  /** 渲染日志消息正文：依次处理查找关键词高亮、堆栈源码可点击链接以及末尾 `{JSON}` 快捷按钮 */
  const renderMessageContent = (entry: LogEntry, isActiveHit: boolean) => {
    const text = entry.message;
    const jsonPayload = getCachedJsonPayload(streamKey, entry);

    const renderParts = (segment: string, keyPrefix: string) => {
      if (!findRegexCompiled) {
        return renderStackLinks(segment, keyPrefix);
      }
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
        return (
          <React.Fragment key={`${keyPrefix}-t-${i}`}>
            {renderStackLinks(chunk.text, `${keyPrefix}-${i}`)}
          </React.Fragment>
        );
      });
    };

    const renderStackLinks = (str: string, keyPrefix: string) => {
      const parts = str.split(STACK_LINK_RE);
      if (parts.length === 1) return str;
      return parts.map((p, idx) => {
        if (idx % 2 === 1) {
          // 从前一段堆栈文本中提取包名提示，帮助外部编辑器在存在同名文件时精确定位
          const packageHint = extractPackageHint(parts[idx - 1] ?? "");
          return (
            <span
              key={`${keyPrefix}-s-${idx}`}
              className="stack-link"
              title={t.clickCopySource}
              onClick={(e) => {
                e.stopPropagation();
                handleStackLinkClick(p, packageHint);
              }}
            >
              {p}
            </span>
          );
        }
        return p;
      });
    };

    return (
      <>
        {renderParts(text, `e-${entry.id}`)}
        {jsonPayload && (
          <button
            className="json-chip-btn"
            title={t.inspectJsonBtn}
            onClick={(e) => {
              e.stopPropagation();
              onOpenJsonModal(jsonPayload);
            }}
          >
            {"{JSON}"}
          </button>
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
    const onMove = (ev: MouseEvent) => {
      const deltaChars = Math.round((ev.clientX - startX) / charWidthPx);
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
    colResizeCleanupRef.current?.();
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      colResizeCleanupRef.current = null;
    };
    colResizeCleanupRef.current = onUp;
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const tsWidthChars = formatting.timestampFormat === "datetime" ? 23 : 12;
  const pidWidthChars = formatting.showTid ? 11 : 5;

  type ProcessAction =
    | "force_stop"
    | "restart"
    | "clear_data"
    | "clear_data_restart"
    | "revoke_permissions"
    | "revoke_permissions_restart"
    | "grant_permissions";

  /** 真正调用后端执行应用调试操作 */
  const executeProcessAction = async (
    action: ProcessAction,
    label: string,
    pkg: string
  ) => {
    if (!isLiveDeviceOnline || !deviceSerial) return;
    try {
      const res = await invoke<string>("process_debug_action", {
        serial: deviceSerial,
        action,
        packageName: pkg || null,
      });
      if (action.endsWith("_permissions") || action.startsWith("revoke_permissions")) {
        showToast(t.toastPermsDone(label, res));
      } else {
        showToast(t.toastProcDone(label, pkg));
      }
    } catch (err) {
      showToast(t.toastActionFailed(String(err)));
    }
  };

  /** 执行右键菜单中的在线设备应用调试命令（强停、重启、清数据、授/撤权限），高危操作弹主题化确认框 */
  const runProcessAction = async (
    action: ProcessAction,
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

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      {/* 可拖拽调节列宽的吸顶列表头（与正文保持相同 fontSize 与字符宽度，确保任意缩放下严格对齐） */}
      {(formatting.showTag || formatting.showPackage) && (
        <div
          ref={colHeaderRef}
          className="log-col-header mono"
          style={{ fontSize, fontWeight: 600 }}
        >
          {formatting.showTimestamp && (
            <span className="log-col-header-cell">
              {padOrTruncate(t.colTime, tsWidthChars)}
            </span>
          )}
          {formatting.showPid && (
            <span className="log-col-header-cell">
              {padOrTruncate(t.colPid, pidWidthChars)}
            </span>
          )}
          {formatting.showTag && (
            <span className="log-col-header-cell">
              {padOrTruncate(t.colTag, formatting.tagWidth)}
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
            <span className="log-col-header-cell">
              {padOrTruncate(t.colPackage, formatting.packageWidth)}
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
          <span className="log-col-header-cell">{t.colMessage}</span>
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
          className="log-scroll-container mono"
          style={{ fontSize }}
          onScroll={handleScroll}
        >
          {filteredCount === 0 ? (
            <div className="empty-state-box">
              {!adbReady ? (
                <>
                  <div>{t.emptyNoAdb}</div>
                  {onOpenSettings && (
                    <div className="empty-state-actions">
                      <button className="ij-btn primary" onClick={onOpenSettings}>
                        {t.emptyActionSettings}
                      </button>
                      {onImportFile && (
                        <button className="ij-btn" onClick={onImportFile}>
                          {t.emptyActionImport}
                        </button>
                      )}
                    </div>
                  )}
                </>
              ) : !hasDevices ? (
                <>
                  <div>{t.emptyNoDevices}</div>
                  <div className="empty-state-actions">
                    {onOpenWifi && (
                      <button className="ij-btn primary" onClick={onOpenWifi}>
                        {t.emptyActionWifi}
                      </button>
                    )}
                    {onImportFile && (
                      <button className="ij-btn" onClick={onImportFile}>
                        {t.emptyActionImport}
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div>{t.noMatchingLogs}</div>
                  {hasQuery && (
                    <div className="empty-state-actions">
                      <button className="ij-btn" onClick={() => onUpdateQuery(() => "")}>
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
                const displayRow = cacheRef.current.get(vItem.index);
                const prevRow = cacheRef.current.get(vItem.index - 1);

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

                if (displayRow.foldedLabel) {
                  // 折叠分组摘要行（支持展开与再次收起）
                  const isExpandedHeader = Boolean(displayRow.foldedExpanded);
                  return (
                    <div
                      key={vItem.key}
                      data-index={vItem.index}
                      ref={virtualizer.measureElement}
                      className={`log-row folded-row ${isExpandedHeader ? "expanded" : ""}`}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${vItem.start}px)`,
                      }}
                      onClick={() => onToggleFoldGroup(entry.id)}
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
                  // 进程启停或系统分隔横幅行（process_started / process_ended 等）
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
                      }`}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${vItem.start}px)`,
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

                const tagText = hideTag
                  ? " ".repeat(formatting.tagWidth)
                  : padOrTruncate(entry.tag || "-", formatting.tagWidth);
                const pkgText = hidePkg
                  ? " ".repeat(formatting.packageWidth)
                  : padOrTruncate(
                      entry.packageName || entry.processName || "?",
                      formatting.packageWidth
                    );
                const pidText = formatting.showTid
                  ? `${String(entry.pid).padStart(5, " ")}-${String(entry.tid).padEnd(5, " ")}`
                  : String(entry.pid).padStart(5, " ");

                const isActiveHit = vItem.index === activeFindIndex;
                const isRowSelected =
                  selectedRange !== null &&
                  vItem.index >= selectedRange.start &&
                  vItem.index <= selectedRange.end;
                const hlColor = !isRowSelected ? matchHighlightColor(entry) : null;
                const isBookmarked = bookmarkSet.has(entry.id);

                return (
                  <div
                    key={vItem.key}
                    data-index={vItem.index}
                    ref={virtualizer.measureElement}
                    className={`log-row ${isRowSelected ? "selected" : ""} ${isBookmarked ? "bookmarked" : ""}`}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: formatting.softWrap ? "100%" : "max-content",
                      minWidth: "100%",
                      transform: `translateY(${vItem.start}px)`,
                      ...(hlColor
                        ? {
                            background: `${hlColor}28`,
                            boxShadow: `inset 3px 0 0 ${hlColor}`,
                          }
                        : undefined),
                    }}
                    onDoubleClick={() => {
                      if (onOpenDetail) onOpenDetail(entry);
                    }}
                    onClick={(e) => {
                      if (e.shiftKey && anchorIdxRef.current !== null) {
                        activeIdxRef.current = vItem.index;
                        setSelEnd(vItem.index);
                      } else {
                        anchorIdxRef.current = vItem.index;
                        activeIdxRef.current = vItem.index;
                        setSelAnchor(vItem.index);
                        setSelEnd(vItem.index);
                      }
                      if (!window.getSelection()?.toString()) {
                        viewportWrapperRef.current?.focus({ preventScroll: true });
                      }
                      if (onTimelineAnchor) {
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
                        anchorIdxRef.current = vItem.index;
                        activeIdxRef.current = vItem.index;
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
                      <span className="log-col log-col-ts">
                        {formatTimestamp(
                          entry.timestampSec,
                          entry.timestampNanos,
                          formatting.timestampFormat
                        )}
                      </span>
                    )}

                    {formatting.showPid && (
                      <span className="log-col log-col-pid">{pidText}</span>
                    )}

                    {formatting.showTag && (
                      <span
                        className="log-col log-col-tag"
                        style={{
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
                        style={{ opacity: isRepeatedPkg ? 0.52 : 1 }}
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

        {/* 右侧边缘 Error / Warn / Find 定位标记轨道 */}
        <canvas
          ref={canvasRef}
          className="marker-track"
          title={t.clickMarkerTip}
          onClick={(e) => {
            if (filteredCount <= 0) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
            const targetIdx = Math.floor(ratio * filteredCount);
            onAutoScrollChange(false);
            virtualizer.scrollToIndex(targetIdx, { align: "center" });
          }}
        />

        {/* 上滑查看历史或暂停时悬浮于右下角的「回到底部 / N 条新日志」胶囊按钮 */}
        {(!autoScroll || isPaused) && filteredCount > 0 && (
          <button
            type="button"
            className={`scroll-to-bottom-pill ${unreadCount > 0 ? "has-unread" : ""}`}
            title={t.scrollToEnd}
            onClick={() => {
              if (onJumpToLatest) {
                onJumpToLatest();
              } else {
                onAutoScrollChange(true);
              }
              if (filteredCount > 0) {
                virtualizer.scrollToIndex(filteredCount - 1, { align: "end" });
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

        {/* 主题化危险操作确认框（替代原生 window.confirm） */}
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

        {/* 右键上下文菜单（多行复制、Retrace、Tag/包名筛选与别名绑定、应用进程调试、折叠规则、JSON、时间轴同步） */}
        {contextMenu && (
          <div
            ref={contextMenuRef}
            className="popup-menu"
            style={{
              left: contextMenuPos?.left ?? contextMenu.x,
              top: contextMenuPos?.top ?? contextMenu.y,
              visibility: contextMenuPos ? "visible" : "hidden",
              width: 260,
              maxHeight: "calc(100vh - 16px)",
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {selectedRange && selectedRange.end > selectedRange.start && (
              <>
                <div
                  className="popup-item"
                  style={{ fontWeight: 600, color: "var(--accent)" }}
                  onClick={() => {
                    copySelectedRows();
                    setContextMenu(null);
                  }}
                >
                  {t.ctxCopySelected(selectedRange.end - selectedRange.start + 1)}
                </div>
                <div className="popup-divider" />
              </>
            )}

            {(contextMenu.entry.isStacktrace || contextMenu.entry.isCrash) && (
              <>
                <div
                  className="popup-item"
                  onClick={async () => {
                    const msg = contextMenu.entry.message;
                    setContextMenu(null);
                    try {
                      const res = await invoke<string>("retrace_text", { text: msg });
                      onOpenRetraceModal(res);
                    } catch (e) {
                      showToast(
                        String(e).includes("NO_MAPPING")
                          ? t.retraceNoMapping
                          : t.toastActionFailed(String(e))
                      );
                    }
                  }}
                >
                  {t.ctxRetrace}
                </div>
                <div className="popup-divider" />
              </>
            )}

            {contextMenu.entry.tag && (
              <>
                <div
                  className="popup-item"
                  onClick={() => {
                    const tagVal = /\s/.test(contextMenu.entry.tag)
                      ? `"${contextMenu.entry.tag}"`
                      : contextMenu.entry.tag;
                    onUpdateQuery((q) => (q ? `${q.trim()} tag=:${tagVal}` : `tag=:${tagVal}`));
                    setContextMenu(null);
                  }}
                >
                  {t.ctxFilterTag(contextMenu.entry.tag)}
                </div>
                <div
                  className="popup-item"
                  onClick={() => {
                    const tagVal = /\s/.test(contextMenu.entry.tag)
                      ? `"${contextMenu.entry.tag}"`
                      : contextMenu.entry.tag;
                    onUpdateQuery((q) => (q ? `${q.trim()} -tag=:${tagVal}` : `-tag=:${tagVal}`));
                    setContextMenu(null);
                  }}
                >
                  {t.ctxIgnoreTag(contextMenu.entry.tag)}
                </div>
              </>
            )}

            {contextMenu.entry.pid > 0 && (
              <div
                className="popup-item"
                onClick={() => {
                  const pid = contextMenu.entry.pid;
                  onUpdateQuery((q) => (q.trim() ? `${q.trim()} pid:${pid}` : `pid:${pid}`));
                  setContextMenu(null);
                }}
              >
                {t.ctxFilterPid(contextMenu.entry.pid)}
              </div>
            )}

            {(contextMenu.entry.packageName || contextMenu.entry.processName) && (
              <>
                <div
                  className="popup-item"
                  onClick={() => {
                    const p = contextMenu.entry.packageName || contextMenu.entry.processName;
                    onUpdateQuery((q) => setPackageFilterQuery(q, p));
                    setContextMenu(null);
                  }}
                >
                  {t.ctxFilterPkg}
                </div>
                <div
                  className="popup-item"
                  onClick={() => {
                    const p = contextMenu.entry.packageName || contextMenu.entry.processName;
                    onUpdateQuery((q) => (q ? `${q.trim()} -package:${p}` : `-package:${p}`));
                    setContextMenu(null);
                  }}
                >
                  {t.ctxIgnorePkg}
                </div>
                <div className="popup-divider" />
                <div
                  style={{
                    padding: "3px 8px",
                    fontSize: 11,
                    color: "var(--text-secondary)",
                  }}
                >
                  {t.ctxBindPkgTitle(contextMenu.entry.packageName || contextMenu.entry.processName)}
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4, padding: "2px 8px 6px" }}>
                  {Object.keys(aliases).map((aliasKey) => (
                    <button
                      key={aliasKey}
                      className="alias-chip active"
                      onClick={() => {
                        const p =
                          contextMenu.entry.packageName || contextMenu.entry.processName;
                        onBindPackageToAlias(aliasKey, p);
                        showToast(t.toastBoundAlias(p, aliasKey));
                        setContextMenu(null);
                      }}
                    >
                      package:{aliasKey}
                    </button>
                  ))}
                </div>
              </>
            )}

            {isLiveDeviceOnline &&
              (Boolean(contextMenu.entry.packageName || contextMenu.entry.processName) ||
                contextMenu.entry.pid > 0) && (() => {
                const rawPkg =
                  contextMenu.entry.packageName || contextMenu.entry.processName || "";
                const basePkg = rawPkg.split(":")[0].trim();
                const hasValidPkg = basePkg.includes(".");
                if (!hasValidPkg) return null;
                const items: { action: ProcessAction; label: string; danger?: boolean }[] = [
                  { action: "force_stop", label: t.actForceStop },
                  { action: "restart", label: t.actRestart },
                  { action: "clear_data", label: t.actClearData, danger: true },
                  { action: "clear_data_restart", label: t.actClearDataRestart, danger: true },
                  { action: "grant_permissions", label: t.actGrantPerms },
                  { action: "revoke_permissions", label: t.actRevokePerms },
                  { action: "revoke_permissions_restart", label: t.actRevokePermsRestart },
                ];
                return (
                  <>
                    <div className="popup-divider" />
                    <div
                      style={{ padding: "3px 8px", fontSize: 11, color: "var(--text-secondary)" }}
                    >
                      {t.ctxAppActionsTitle(basePkg)}
                    </div>
                    {items.map((it) => (
                      <div
                        key={it.action}
                        className={`popup-item ${it.danger ? "danger" : ""}`}
                        onClick={() => runProcessAction(it.action, it.label, basePkg)}
                      >
                        {it.label}
                      </div>
                    ))}
                  </>
                );
              })()}

            <div className="popup-divider" />

            {contextMenu.entry.tag && (
              <div
                className="popup-item"
                onClick={() => {
                  onAddFoldRule({
                    id: `fold-${Date.now()}`,
                    kind: "tag",
                    pattern: contextMenu.entry.tag,
                    enabled: true,
                  });
                  showToast(t.toastFoldingTag(contextMenu.entry.tag));
                  setContextMenu(null);
                }}
              >
                {t.ctxFoldLikeThis(contextMenu.entry.tag)}
              </div>
            )}

            {(() => {
              const payload = getCachedJsonPayload(streamKey, contextMenu.entry);
              if (!payload) return null;
              return (
                <div
                  className="popup-item"
                  onClick={() => {
                    onOpenJsonModal(payload);
                    setContextMenu(null);
                  }}
                >
                  {t.ctxInspectJson}
                </div>
              );
            })()}

            <div className="popup-divider" />

            {onToggleBookmark && (
              <div
                className="popup-item"
                onClick={() => {
                  onToggleBookmark(contextMenu.entry.id);
                  setContextMenu(null);
                }}
              >
                {bookmarkSet.has(contextMenu.entry.id)
                  ? t.ctxRemoveBookmark
                  : t.ctxToggleBookmark}
              </div>
            )}
            {onClearBookmarks && bookmarkedIds.length > 0 && (
              <div
                className="popup-item"
                onClick={() => {
                  onClearBookmarks();
                  setContextMenu(null);
                }}
              >
                {t.ctxClearBookmarks(bookmarkedIds.length)}
              </div>
            )}

            <div
              className="popup-item"
              onClick={() => {
                const ts = contextMenu.entry.timestampSec;
                onUpdateQuery((q) => (q ? `${q.trim()} from:${ts}` : `from:${ts}`));
                setContextMenu(null);
              }}
            >
              {t.ctxTimeFrom}
            </div>
            <div
              className="popup-item"
              onClick={() => {
                const ts = contextMenu.entry.timestampSec;
                onUpdateQuery((q) => (q ? `${q.trim()} to:${ts}` : `to:${ts}`));
                setContextMenu(null);
              }}
            >
              {t.ctxTimeTo}
            </div>
            <div
              className="popup-item"
              onClick={() => {
                const ts = contextMenu.entry.timestampSec;
                onUpdateQuery((q) =>
                  q ? `${q.trim()} from:${ts - 5} to:${ts + 5}` : `from:${ts - 5} to:${ts + 5}`
                );
                setContextMenu(null);
              }}
            >
              {t.ctxTimeAround}
            </div>

            <div className="popup-divider" />

            <div
              className="popup-item"
              onClick={() => {
                copyText(contextMenu.entry.message).catch(() => {});
                showToast(t.toastCopiedMsg);
                setContextMenu(null);
              }}
            >
              {t.ctxCopyMsg}
            </div>
            <div
              className="popup-item"
              onClick={() => {
                copyText(formatLogEntryAsText(contextMenu.entry, formatting)).catch(() => {});
                showToast(t.toastCopiedLine);
                setContextMenu(null);
              }}
            >
              {t.ctxCopyLine}
            </div>
            <div className="popup-divider" />
            <div
              className="popup-item"
              onClick={() => {
                onClearView();
                setContextMenu(null);
              }}
            >
              {t.ctxClearLogcat}
            </div>
            {canSyncTimeline && onSyncAllToTimestamp && (
              <>
                <div className="popup-divider" />
                <div
                  className="popup-item"
                  onClick={() => {
                    onSyncAllToTimestamp(
                      contextMenu.entry.timestampSec,
                      contextMenu.entry.timestampNanos
                    );
                    showToast(t.toastTimelineSynced);
                    setContextMenu(null);
                  }}
                >
                  {t.ctxSyncTimeline}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

/**
 * 按 `${streamKey}:${entry.id}` 对 JSON 提取结果做有界 LRU 缓存（上限 500 条），
 * 避免虚拟滚动与查询词变化时重复解析，同时防止多设备/多流之间同 entry.id 发生缓存碰撞。
 */
const jsonPayloadCache = new Map<string, string | null>();
const MAX_JSON_CACHE = 500;

function getCachedJsonPayload(streamKey: string, entry: LogEntry): string | null {
  if (!entry.message.includes("{") && !entry.message.includes("[")) return null;
  const cacheKey = `${streamKey}:${entry.id}`;
  if (jsonPayloadCache.has(cacheKey)) {
    return jsonPayloadCache.get(cacheKey) ?? null;
  }
  const parsed = extractFirstJsonPayload(entry.message);
  jsonPayloadCache.set(cacheKey, parsed);
  if (jsonPayloadCache.size > MAX_JSON_CACHE) {
    const oldestKey = jsonPayloadCache.keys().next().value;
    if (oldestKey !== undefined) {
      jsonPayloadCache.delete(oldestKey);
    }
  }
  return parsed;
}
