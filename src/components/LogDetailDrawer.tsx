/**
 * @file 单行日志详情检查器抽屉（LogDetailDrawer）
 * 展示选中日志条目的完整元信息与正文，支持分片日志默认无损合并全文预览、
 * 单片切换、美化 JSON / R8 还原多视图、大文本渲染保护与一键复制。
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { formatBackendError } from "../utils/errorMessages";
import {
  isChunkedEntryEvictedError,
  isNoMappingError,
  resolveChunkedJson,
  retraceText,
} from "../api/tauri";
import {
  ChevronDown,
  ChevronUp,
  Copy,
  Loader2,
  Minimize2,
  PackageSearch,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { IS_MAC } from "../utils/hostPlatform";
import { LogEntry } from "../types";
import { extractCrashSymbol } from "../utils/crashSymbol";
import {
  extractFirstJsonPayload,
  findLargestJsonInChunks,
  formatBytes,
  formatMissingChunkIndices,
  formatTimestamp,
  parseChunkHeader,
} from "../utils/formatters";
import { copyText } from "../utils/clipboard";
import { findSearchMatches } from "../utils/jsonHighlight";
import { I18nMessages } from "../i18n";
import { JsonCodeView } from "./JsonCodeView";

interface LogDetailDrawerProps {
  /** 国际化文案 */
  t: I18nMessages;
  /** 当前窗格绑定的日志流标识（用于按需拼装分片日志） */
  streamKey: string;
  /** 日志流重启代次（确保同 `streamKey` 重启后清空旧分片与 Retrace 缓存） */
  streamEpoch?: number;
  /** mapping.txt 切换或重载递增版本号（变化时清空旧 Retrace 缓存） */
  mappingReloadTick?: number;
  /** 当前选中的日志条目 */
  entry: LogEntry | null;
  /** 时间戳格式 */
  timestampFormat: "datetime" | "time";
  /** 点击堆栈行跳转外部编辑器 */
  externalEditorCmd: string;
  /** 本地源码根目录 */
  projectRoot: string;
  /** 是否允许展示并触发 R8 Retrace（iOS 等非 Android 设备传 `false`） */
  allowRetrace?: boolean;
  /** 打开 APK 检查器 / 反编译窗口诊断目标符号 */
  onOpenApkInspector?: (opts: {
    packageName?: string;
    targetClass?: string;
    targetMember?: string;
    exceptionSummary?: string;
  }) => void;
  /** 提示信息回调 */
  onShowToast: (msg: string) => void;
  /** 关闭抽屉回调 */
  onClose: () => void;
  /** 是否嵌入统一 BottomToolWindow 容器 */
  embedded?: boolean;
}

type DetailTab = "auto" | "merged" | "raw" | "json" | "retrace";
type ActiveDetailTab = "merged" | "raw" | "json" | "retrace";

type ChunkedGroupStatus = (
  | {
      status: "assembled";
      seq: number;
      total: number;
      mergedText: string;
      totalBytes: number;
      parsedJson: unknown | null;
      hasJson: boolean;
    }
  | {
      status: "incomplete";
      seq: number;
      total: number;
      foundCount: number;
      missingText: string;
      totalBytes: number;
    }
  | { status: "too_large"; seq: number; total: number; totalBytes: number }
  | { status: "evicted"; seq: number; total: number; totalBytes: number }
) & { anchorTs: number };

const MAX_CHUNK_CACHE_GROUPS = 4;
const MAX_CHUNK_CACHE_TOTAL_BYTES = 4 * 1024 * 1024;
const CHUNK_CACHE_MAX_TS_GAP_SECS = 10;
/** 超过此长度跳过堆栈链接正则拆分，防止生成大量 React span 节点阻塞主线程 */
const MAX_STACK_LINK_SCAN_CHARS = 128 * 1024;
/** 超过此长度默认截断预览，避免超长无换行 `<pre>` 触发布局卡顿（复制按钮始终复制全文） */
const MAX_PREVIEW_CHARS = 256 * 1024;

/** 仅统计实际持有合并正文的缓存字节数，避免 `too_large` 等元数据项误挤占预算 */
function getCachedPayloadBytes(item: ChunkedGroupStatus): number {
  return item.status === "assembled" ? item.totalBytes : 0;
}

/** 按 UTF-16 码元上限安全截断文本，避免在增补平面代理对（如 Emoji）中间切断产生乱码 */
function sliceUtf16Safe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const lastCode = text.charCodeAt(maxChars - 1);
  const cut = lastCode >= 0xd800 && lastCode <= 0xdbff ? maxChars - 1 : maxChars;
  return text.slice(0, cut);
}

/**
 * 非模态单行日志详情检查器组件。
 */
export const LogDetailDrawer: React.FC<LogDetailDrawerProps> = ({
  t,
  streamKey,
  streamEpoch = 0,
  mappingReloadTick = 0,
  entry,
  timestampFormat,
  externalEditorCmd,
  projectRoot,
  allowRetrace = true,
  onOpenApkInspector,
  onShowToast,
  onClose,
  embedded = false,
}) => {
  const [tab, setTab] = useState<DetailTab>("auto");
  const [expandedContentKey, setExpandedContentKey] = useState<string | null>(null);
  const [retracedText, setRetracedText] = useState<string | null>(null);
  const [retraceEntryId, setRetraceEntryId] = useState<number | null>(null);
  const [isRetracing, setIsRetracing] = useState(false);
  const [isAssemblingChunk, setIsAssemblingChunk] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeHit, setActiveHit] = useState(0);
  const contentPreRef = useRef<HTMLPreElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [chunkState, setChunkState] = useState<{
    groupKey: string;
    info: ChunkedGroupStatus;
  } | null>(null);
  const retraceSeqRef = useRef(0);
  const chunkReqSeqRef = useRef(0);
  const chunkTimerRef = useRef<number | null>(null);
  const chunkCacheRef = useRef<Map<string, ChunkedGroupStatus>>(new Map());
  const prevChunkGroupRef = useRef<{ key: string | null; anchorTs: number | null }>({
    key: null,
    anchorTs: null,
  });
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (chunkTimerRef.current !== null) {
        window.clearTimeout(chunkTimerRef.current);
        chunkTimerRef.current = null;
      }
    };
  }, []);

  // 切换日志条目时立即失效在途 Retrace 请求，防止过期响应抢跳 Tab 或弹错提示
  useEffect(() => {
    retraceSeqRef.current += 1;
    setIsRetracing(false);
  }, [entry?.id]);

  // 切换或重启日志流、或更换/重载 mapping.txt 时清空缓存与 Retrace 状态
  useEffect(() => {
    chunkCacheRef.current.clear();
    setChunkState(null);
    retraceSeqRef.current += 1;
    setIsRetracing(false);
    setRetracedText(null);
    setRetraceEntryId(null);
    setTab("auto");
  }, [streamKey, streamEpoch]);

  useEffect(() => {
    retraceSeqRef.current += 1;
    setIsRetracing(false);
    setRetracedText(null);
    setRetraceEntryId(null);
  }, [mappingReloadTick]);

  const entryType = entry?.entryType;
  const entryMessage = entry?.message;
  const chunkHeader = useMemo(
    () => (entryType === "log" && entryMessage !== undefined ? parseChunkHeader(entryMessage) : null),
    [entryType, entryMessage]
  );

  const chunkGroupKey =
    entry && chunkHeader && streamKey
      ? `${streamKey}|${entry.pid}|${entry.tid}|${entry.level}|${entry.tag}|${entry.buffer ?? ""}|${chunkHeader.seq}|${chunkHeader.total}`
      : null;

  // 针对分片日志做按组缓存（同组 1/N..N/N 间切行 0 IPC）+ 120ms 防抖拉取（避免方向键连按风暴）
  useEffect(() => {
    if (chunkTimerRef.current !== null) {
      window.clearTimeout(chunkTimerRef.current);
      chunkTimerRef.current = null;
    }
    chunkReqSeqRef.current += 1;

    if (!entry || !chunkHeader || !chunkGroupKey || !streamKey) {
      setIsAssemblingChunk(false);
      return;
    }

    const cached = chunkCacheRef.current.get(chunkGroupKey);
    if (cached && Math.abs(entry.timestampSec - cached.anchorTs) <= CHUNK_CACHE_MAX_TS_GAP_SECS) {
      setIsAssemblingChunk(false);
      // 命中缓存时移至 Map 尾部以维护真 LRU 顺序
      chunkCacheRef.current.delete(chunkGroupKey);
      chunkCacheRef.current.set(chunkGroupKey, cached);
      setChunkState((prev) =>
        prev?.groupKey === chunkGroupKey && prev.info === cached
          ? prev
          : { groupKey: chunkGroupKey, info: cached }
      );
      return;
    }
    if (cached) {
      chunkCacheRef.current.delete(chunkGroupKey);
    }

    const reqSeq = chunkReqSeqRef.current;
    const targetGroupKey = chunkGroupKey;
    const targetEntryId = entry.id;
    const targetAnchorTs = entry.timestampSec;
    const targetSeq = chunkHeader.seq;
    const targetTotal = chunkHeader.total;
    const storeCache = (info: ChunkedGroupStatus) => {
      const cache = chunkCacheRef.current;
      if (cache.has(targetGroupKey)) cache.delete(targetGroupKey);
      cache.set(targetGroupKey, info);
      let totalCacheBytes = 0;
      for (const item of cache.values()) {
        totalCacheBytes += getCachedPayloadBytes(item);
      }
      // 同时按组数与总字节预算淘汰最旧条目，单组接近 2 MiB 时仍保留当前 1 组
      while (
        cache.size > 1 &&
        (cache.size > MAX_CHUNK_CACHE_GROUPS || totalCacheBytes > MAX_CHUNK_CACHE_TOTAL_BYTES)
      ) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldestVal = cache.get(oldestKey);
        totalCacheBytes -= oldestVal ? getCachedPayloadBytes(oldestVal) : 0;
        cache.delete(oldestKey);
      }
    };

    chunkTimerRef.current = window.setTimeout(async () => {
      chunkTimerRef.current = null;
      setIsAssemblingChunk(true);
      try {
        const res = await resolveChunkedJson(streamKey, targetEntryId);
        if (!mountedRef.current || chunkReqSeqRef.current !== reqSeq) return;
        let info: ChunkedGroupStatus;
        if (res.tooLarge) {
          info = {
            status: "too_large",
            seq: res.seq,
            total: res.total,
            totalBytes: res.totalBytes,
            anchorTs: targetAnchorTs,
          };
        } else if (!res.complete) {
          info = {
            status: "incomplete",
            seq: res.seq,
            total: res.total,
            foundCount: res.foundIndices.length,
            missingText: formatMissingChunkIndices(res.total, res.foundIndices),
            totalBytes: res.totalBytes,
            anchorTs: targetAnchorTs,
          };
        } else {
          const mergedText = res.chunks.join("");
          const found = findLargestJsonInChunks(res.chunks, mergedText);
          info = {
            status: "assembled",
            seq: res.seq,
            total: res.total,
            mergedText,
            totalBytes: res.totalBytes,
            parsedJson: found ? found.parsed : null,
            hasJson: Boolean(found),
            anchorTs: targetAnchorTs,
          };
        }
        // 仅缓存终态结果，incomplete 可能随新分片到达而补齐
        if (info.status !== "incomplete") {
          storeCache(info);
        }
        setChunkState({ groupKey: targetGroupKey, info });
      } catch (err) {
        if (!mountedRef.current || chunkReqSeqRef.current !== reqSeq) return;
        if (isChunkedEntryEvictedError(err)) {
          setChunkState({
            groupKey: targetGroupKey,
            info: {
              status: "evicted",
              seq: targetSeq,
              total: targetTotal,
              totalBytes: 0,
              anchorTs: targetAnchorTs,
            },
          });
        }
      } finally {
        if (mountedRef.current && chunkReqSeqRef.current === reqSeq) {
          setIsAssemblingChunk(false);
        }
      }
    }, 120);

    return () => {
      if (chunkTimerRef.current !== null) {
        window.clearTimeout(chunkTimerRef.current);
        chunkTimerRef.current = null;
      }
    };
  }, [streamKey, entry, chunkGroupKey, chunkHeader]);

  const activeChunkInfo =
    entry &&
    chunkGroupKey &&
    chunkState?.groupKey === chunkGroupKey &&
    Math.abs(entry.timestampSec - chunkState.info.anchorTs) <= CHUNK_CACHE_MAX_TS_GAP_SECS
      ? chunkState.info
      : null;

  const activeChunkAnchorTs = activeChunkInfo?.anchorTs ?? null;
  // 切换分片组、切出分片日志或热重 plant 复号（同 key 不同 anchorTs）时重置单片/合并手动选择
  useEffect(() => {
    const prev = prevChunkGroupRef.current;
    const keyChanged = prev.key !== chunkGroupKey;
    const replanted =
      !keyChanged &&
      prev.anchorTs !== null &&
      activeChunkAnchorTs !== null &&
      prev.anchorTs !== activeChunkAnchorTs;
    prevChunkGroupRef.current = {
      key: chunkGroupKey,
      anchorTs: keyChanged ? activeChunkAnchorTs : (activeChunkAnchorTs ?? prev.anchorTs),
    };
    if (keyChanged || replanted) {
      setTab((current) => (current === "raw" || current === "merged" ? "auto" : current));
    }
  }, [chunkGroupKey, activeChunkAnchorTs]);

  const singleJsonPayload = useMemo(
    () => (entry && !chunkHeader ? extractFirstJsonPayload(entry.message) : null),
    [entry, chunkHeader]
  );

  const hasMergedView = activeChunkInfo?.status === "assembled";
  const hasJsonView = Boolean(
    singleJsonPayload || (activeChunkInfo?.status === "assembled" && activeChunkInfo.hasJson)
  );
  const defaultTab: ActiveDetailTab = hasMergedView ? "merged" : "raw";

  // 切换日志行时自动回退失效的 JSON/Retrace Tab；未显式切单片时对已拼齐分片默认展示合并全文
  const activeTab: ActiveDetailTab =
    tab === "auto"
      ? defaultTab
      : tab === "merged"
        ? hasMergedView
          ? "merged"
          : "raw"
        : tab === "json"
          ? hasJsonView
            ? "json"
            : defaultTab
          : tab === "retrace"
            ? allowRetrace && entry && retraceEntryId === entry.id
              ? "retrace"
              : "raw"
            : "raw";

  // 仅在真正切换到 JSON Tab 时才对分片大对象执行缩进序列化
  const formattedChunkJson = useMemo(() => {
    if (
      activeTab !== "json" ||
      activeChunkInfo?.status !== "assembled" ||
      !activeChunkInfo.hasJson
    ) {
      return null;
    }
    try {
      return JSON.stringify(activeChunkInfo.parsedJson, null, 2);
    } catch {
      return null;
    }
  }, [activeTab, activeChunkInfo]);

  const jsonPayload = formattedChunkJson ?? singleJsonPayload;

  const handleRetrace = async () => {
    if (!entry || isRetracing) return;
    const seq = ++retraceSeqRef.current;
    const targetId = entry.id;
    const sourceText =
      activeTab !== "raw" && activeChunkInfo?.status === "assembled"
        ? activeChunkInfo.mergedText
        : entry.message;
    setIsRetracing(true);
    try {
      const res = await retraceText(sourceText);
      if (!mountedRef.current || retraceSeqRef.current !== seq) return;
      setRetracedText(res);
      setRetraceEntryId(targetId);
      setTab("retrace");
    } catch (err) {
      if (!mountedRef.current || retraceSeqRef.current !== seq) return;
      onShowToast(
        isNoMappingError(err)
          ? t.retraceNoMapping
          : t.toastActionFailed(formatBackendError(err, t))
      );
    } finally {
      if (mountedRef.current && retraceSeqRef.current === seq) {
        setIsRetracing(false);
      }
    }
  };

  const displayContent =
    !entry
      ? ""
      : activeTab === "merged" && activeChunkInfo?.status === "assembled"
        ? activeChunkInfo.mergedText
        : activeTab === "json" && jsonPayload
          ? jsonPayload
          : activeTab === "retrace" && retraceEntryId === entry.id && retracedText !== null
            ? retracedText
            : entry.message;

  const contentKey = entry
    ? `${streamKey}:${entry.id}:${activeTab}:${chunkGroupKey ?? ""}`
    : null;
  const isTruncated =
    displayContent.length > MAX_PREVIEW_CHARS && expandedContentKey !== contentKey;
  const renderedContent = isTruncated
    ? sliceUtf16Safe(displayContent, MAX_PREVIEW_CHARS)
    : displayContent;

  // jsonPayload 由 extractFormattedJson 生成且已是合法 JSON，仅在复制压缩版本时按需重新序列化
  const isValidJsonView = activeTab === "json" && Boolean(jsonPayload);
  const searchMatches = useMemo(
    () => findSearchMatches(renderedContent, searchQuery),
    [renderedContent, searchQuery]
  );

  useEffect(() => {
    setActiveHit(0);
  }, [searchQuery, contentKey]);

  useEffect(() => {
    if (searchMatches.length === 0 || !contentPreRef.current) return;
    const target = contentPreRef.current.querySelector<HTMLElement>('[data-json-hit="active"]');
    target?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeHit, searchMatches]);

  const stepHit = (delta: number) => {
    if (searchMatches.length === 0) return;
    setActiveHit((cur) => (cur + delta + searchMatches.length) % searchMatches.length);
  };

  const stackLinkConfig = useMemo(
    () => ({ externalEditorCmd, projectRoot, t, onToast: onShowToast }),
    [externalEditorCmd, projectRoot, t, onShowToast]
  );

  const urlLinkConfig = useMemo(
    () => ({ t, onToast: onShowToast }),
    [t, onShowToast]
  );

  return (
    <div
      className={`crash-drawer detail-drawer ${embedded ? "embedded" : ""}`}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229 || !entry) return;
        const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
        const keyLower = e.key.toLowerCase();
        if (mod && !e.altKey && !e.shiftKey && keyLower === "f") {
          e.preventDefault();
          e.stopPropagation();
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
          return;
        }
        const isStepKey =
          (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "F3") ||
          (mod && !e.altKey && keyLower === "g");
        if (isStepKey && searchMatches.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          stepHit(e.shiftKey ? -1 : 1);
        }
      }}
    >
      <div className="crash-drawer-header">
        <div className="crash-drawer-title-group">
          {!embedded && <span className="crash-drawer-title">{t.detailInspectorTitle}</span>}
          {entry && (
            <div className="crash-filter-tabs">
              {hasMergedView && activeChunkInfo?.status === "assembled" ? (
                <>
                  <button
                    type="button"
                    className={`crash-filter-tab ${activeTab === "merged" ? "active" : ""}`}
                    onClick={() => setTab("merged")}
                  >
                    {t.detailTabMerged(activeChunkInfo.total)}
                  </button>
                  <button
                    type="button"
                    className={`crash-filter-tab ${activeTab === "raw" ? "active" : ""}`}
                    onClick={() => setTab("raw")}
                  >
                    {chunkHeader
                      ? t.detailTabSingleChunk(chunkHeader.index, chunkHeader.total)
                      : t.detailTabRaw}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={`crash-filter-tab ${activeTab === "raw" ? "active" : ""}`}
                  onClick={() => setTab("raw")}
                >
                  {t.detailTabRaw}
                </button>
              )}
              {hasJsonView && (
                <button
                  type="button"
                  className={`crash-filter-tab ${activeTab === "json" ? "active" : ""}`}
                  onClick={() => setTab("json")}
                >
                  JSON
                </button>
              )}
              {allowRetrace && (
                <button
                  type="button"
                  className={`crash-filter-tab ${activeTab === "retrace" ? "active" : ""}`}
                  disabled={isRetracing}
                  onClick={handleRetrace}
                >
                  {isRetracing ? (
                    <Loader2 size={11} className="spin-icon" style={{ marginRight: 3, verticalAlign: "-1px" }} aria-hidden="true" />
                  ) : (
                    <Sparkles size={11} style={{ marginRight: 3, verticalAlign: "-1px" }} />
                  )}
                  {isRetracing ? t.detailRetracing : t.detailTabRetrace}
                </button>
              )}
              {onOpenApkInspector && (
                <button
                  type="button"
                  className="crash-filter-tab"
                  title={t.crashCheckApkTip}
                  onClick={() => {
                    const sym = extractCrashSymbol(displayContent);
                    onOpenApkInspector({
                      packageName: entry.packageName || undefined,
                      ...(sym
                        ? {
                            targetClass: sym.className,
                            targetMember: sym.memberName,
                            exceptionSummary: sym.summary,
                          }
                        : {}),
                    });
                  }}
                >
                  <PackageSearch size={11} style={{ marginRight: 3, verticalAlign: "-1px" }} />
                  {t.detailCheckApkBtn}
                </button>
              )}
            </div>
          )}
        </div>
        <div className="crash-drawer-actions">
          {entry && (
            <>
              <div className="tw-search-wrap" style={{ width: 150 }}>
                <Search size={11} strokeWidth={1.5} className="tw-search-icon" aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  type="text"
                  className="ij-input tw-search-input"
                  style={{ height: 22, fontSize: 11, paddingLeft: 22, paddingRight: 20 }}
                  placeholder={t.detailSearchPlaceholder}
                  aria-label={t.detailSearchPlaceholder}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      stepHit(e.shiftKey ? -1 : 1);
                    } else if (e.key === "Escape" && searchQuery) {
                      e.preventDefault();
                      e.stopPropagation();
                      setSearchQuery("");
                    }
                  }}
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="tw-search-clear"
                    style={{ width: 16, height: 16 }}
                    title={t.close}
                    aria-label={t.close}
                    onClick={() => setSearchQuery("")}
                  >
                    <X size={10} aria-hidden="true" />
                  </button>
                )}
              </div>
              {searchQuery.trim() && (
                <span className="mono" style={{ fontSize: 10.5, color: "var(--text-secondary)" }}>
                  {searchMatches.length > 0
                    ? t.jsonSearchHits(activeHit + 1, searchMatches.length)
                    : "0"}
                </span>
              )}
              {searchQuery.trim() && (
                <>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 20, height: 20 }}
                    title={t.prevMatch}
                    aria-label={t.prevMatch}
                    disabled={searchMatches.length === 0}
                    onClick={() => stepHit(-1)}
                  >
                    <ChevronUp size={12} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 20, height: 20 }}
                    title={t.nextMatch}
                    aria-label={t.nextMatch}
                    disabled={searchMatches.length === 0}
                    onClick={() => stepHit(1)}
                  >
                    <ChevronDown size={12} aria-hidden="true" />
                  </button>
                </>
              )}
              {isValidJsonView && (
                <button
                  type="button"
                  className="icon-btn"
                  title={t.jsonCopyMinified}
                  aria-label={t.jsonCopyMinified}
                  onClick={async () => {
                    try {
                      const minified = JSON.stringify(JSON.parse(displayContent));
                      await copyText(minified);
                      onShowToast(t.toastCopiedMsg);
                    } catch (e) {
                      onShowToast(t.toastActionFailed(formatBackendError(e, t)));
                    }
                  }}
                >
                  <Minimize2 size={13} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                className="icon-btn"
                title={isValidJsonView ? t.jsonCopyPretty : t.ctxCopyMsg}
                aria-label={isValidJsonView ? t.jsonCopyPretty : t.ctxCopyMsg}
                onClick={async () => {
                  try {
                    await copyText(displayContent);
                    onShowToast(t.toastCopiedMsg);
                  } catch (e) {
                    onShowToast(t.toastActionFailed(formatBackendError(e, t)));
                  }
                }}
              >
                <Copy size={13} />
              </button>
            </>
          )}
          {!embedded && (
            <button type="button" className="icon-btn" title={t.close} aria-label={t.close} onClick={onClose}>
              <X size={14} strokeWidth={1.5} />
            </button>
          )}
        </div>
      </div>

      {!entry ? (
        <div className="crash-drawer-empty">{t.detailEmpty}</div>
      ) : (
        <div className="detail-drawer-body">
          <div className="detail-meta-bar mono">
            <span>{formatTimestamp(entry.timestampSec, entry.timestampNanos, timestampFormat)}</span>
            <span>PID: {entry.pid}</span>
            <span>TID: {entry.tid}</span>
            <span>{t.detailMetaLevel}: {entry.level}</span>
            {entry.tag && <span>Tag: {entry.tag}</span>}
            {(entry.packageName || entry.processName) && (
              <span>{t.detailMetaPkg}: {entry.packageName || entry.processName}</span>
            )}
            {isAssemblingChunk && (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--accent)" }}>
                <Loader2 size={11} className="spin-icon" aria-hidden="true" />
                <span>{t.detailLoadingChunk}</span>
              </span>
            )}
            {activeChunkInfo?.status === "assembled" && (
              <span style={{ color: "var(--accent)" }}>
                {t.detailChunkedBadge(activeChunkInfo.seq, activeChunkInfo.total)} ·{" "}
                {formatBytes(activeChunkInfo.totalBytes)}
              </span>
            )}
            {activeChunkInfo?.status === "incomplete" && (
              <span style={{ color: "var(--marker-warn)" }}>
                {t.detailChunkedIncomplete(
                  activeChunkInfo.foundCount,
                  activeChunkInfo.total,
                  activeChunkInfo.missingText
                )}
              </span>
            )}
            {activeChunkInfo?.status === "too_large" && (
              <span style={{ color: "var(--marker-warn)" }}>
                {t.detailChunkedTooLarge}
              </span>
            )}
            {activeChunkInfo?.status === "evicted" && (
              <span style={{ color: "var(--marker-warn)" }}>
                {t.chunkedJsonEvictedToast}
              </span>
            )}
          </div>
          {isTruncated && (
            <div className="detail-truncate-banner">
              <span>
                {t.detailTruncatedBanner(
                  renderedContent.length.toLocaleString(),
                  displayContent.length.toLocaleString()
                )}
              </span>
              <button
                type="button"
                className="detail-truncate-btn"
                onClick={() => setExpandedContentKey(contentKey)}
              >
                {t.detailShowFull}
              </button>
            </div>
          )}
          {/* JSON Tab 使用语法高亮、搜索标记与可点击 URL；普通文本/Retrace 视图叠加搜索高亮、URL 与堆栈跳转链接 */}
          <pre ref={contentPreRef} className="detail-content mono">
            {isValidJsonView ? (
              <JsonCodeView
                text={renderedContent}
                isJson
                matches={searchMatches}
                activeHit={activeHit}
                urlLinkConfig={
                  renderedContent.length <= MAX_STACK_LINK_SCAN_CHARS
                    ? urlLinkConfig
                    : undefined
                }
              />
            ) : (
              <JsonCodeView
                text={renderedContent}
                isJson={false}
                matches={searchQuery.trim() ? searchMatches : []}
                activeHit={searchQuery.trim() ? activeHit : -1}
                stackLinkConfig={
                  renderedContent.length <= MAX_STACK_LINK_SCAN_CHARS
                    ? stackLinkConfig
                    : undefined
                }
                urlLinkConfig={
                  renderedContent.length <= MAX_STACK_LINK_SCAN_CHARS
                    ? urlLinkConfig
                    : undefined
                }
              />
            )}
          </pre>
        </div>
      )}
    </div>
  );
};
