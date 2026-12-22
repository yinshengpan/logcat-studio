/**
 * @file 单行日志详情检查器抽屉（LogDetailDrawer）
 * 展示选中日志条目的完整元信息与正文，支持原文 / 美化 JSON / R8 还原多视图切换与一键复制。
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  isChunkedEntryEvictedError,
  isNoMappingError,
  resolveChunkedJson,
  retraceText,
} from "../api/tauri";
import { Copy, Sparkles, X } from "lucide-react";
import { LogEntry } from "../types";
import {
  extractFirstJsonPayload,
  findLargestJsonInChunks,
  formatMissingChunkIndices,
  formatTimestamp,
  parseChunkHeader,
} from "../utils/formatters";
import { copyText } from "../utils/clipboard";
import { extractPackageHint, openStackLocation, STACK_LINK_RE } from "../utils/stackLink";
import { I18nMessages } from "../i18n";

interface LogDetailDrawerProps {
  /** 国际化文案 */
  t: I18nMessages;
  /** 当前窗格绑定的日志流标识（用于按需拼装分片日志） */
  streamKey: string;
  /** 当前选中的日志条目 */
  entry: LogEntry | null;
  /** 时间戳格式 */
  timestampFormat: "datetime" | "time";
  /** 点击堆栈行跳转外部编辑器 */
  externalEditorCmd: string;
  /** 本地源码根目录 */
  projectRoot: string;
  /** 提示信息回调 */
  onShowToast: (msg: string) => void;
  /** 关闭抽屉回调 */
  onClose: () => void;
  /** 是否嵌入统一 BottomToolWindow 容器 */
  embedded?: boolean;
}

type DetailTab = "raw" | "json" | "retrace";

type ChunkedGroupStatus = (
  | { status: "ready"; seq: number; total: number; parsed: unknown }
  | { status: "incomplete"; seq: number; total: number; foundCount: number; missingText: string }
  | { status: "too_large"; seq: number; total: number }
  | { status: "not_json"; seq: number; total: number }
  | { status: "evicted"; seq: number; total: number }
) & { anchorTs: number };

const MAX_CHUNK_CACHE_GROUPS = 4;
const CHUNK_CACHE_MAX_TS_GAP_SECS = 10;

/**
 * 非模态单行日志详情检查器组件。
 */
export const LogDetailDrawer: React.FC<LogDetailDrawerProps> = ({
  t,
  streamKey,
  entry,
  timestampFormat,
  externalEditorCmd,
  projectRoot,
  onShowToast,
  onClose,
  embedded = false,
}) => {
  const [tab, setTab] = useState<DetailTab>("raw");
  const [retracedText, setRetracedText] = useState<string | null>(null);
  const [retraceEntryId, setRetraceEntryId] = useState<number | null>(null);
  const [isRetracing, setIsRetracing] = useState(false);
  const [chunkState, setChunkState] = useState<{
    groupKey: string;
    info: ChunkedGroupStatus;
  } | null>(null);
  const retraceSeqRef = useRef(0);
  const chunkReqSeqRef = useRef(0);
  const chunkTimerRef = useRef<number | null>(null);
  const chunkCacheRef = useRef<Map<string, ChunkedGroupStatus>>(new Map());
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

  // 切换或重启日志流时清空分片组缓存，避免复用旧流残留结果
  useEffect(() => {
    chunkCacheRef.current.clear();
    setChunkState(null);
  }, [streamKey]);

  const chunkHeader = useMemo(
    () => (entry && entry.entryType === "log" ? parseChunkHeader(entry.message) : null),
    [entry]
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
      return;
    }

    const cached = chunkCacheRef.current.get(chunkGroupKey);
    if (cached && Math.abs(entry.timestampSec - cached.anchorTs) <= CHUNK_CACHE_MAX_TS_GAP_SECS) {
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
      while (cache.size > MAX_CHUNK_CACHE_GROUPS) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        cache.delete(oldestKey);
      }
    };

    chunkTimerRef.current = window.setTimeout(async () => {
      chunkTimerRef.current = null;
      try {
        const res = await resolveChunkedJson(streamKey, targetEntryId);
        if (!mountedRef.current || chunkReqSeqRef.current !== reqSeq) return;
        let info: ChunkedGroupStatus;
        if (res.tooLarge) {
          info = { status: "too_large", seq: res.seq, total: res.total, anchorTs: targetAnchorTs };
        } else if (!res.complete) {
          info = {
            status: "incomplete",
            seq: res.seq,
            total: res.total,
            foundCount: res.foundIndices.length,
            missingText: formatMissingChunkIndices(res.total, res.foundIndices),
            anchorTs: targetAnchorTs,
          };
        } else {
          const found = findLargestJsonInChunks(res.chunks);
          info = found
            ? { status: "ready", seq: res.seq, total: res.total, parsed: found.parsed, anchorTs: targetAnchorTs }
            : { status: "not_json", seq: res.seq, total: res.total, anchorTs: targetAnchorTs };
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
            info: { status: "evicted", seq: targetSeq, total: targetTotal, anchorTs: targetAnchorTs },
          });
        }
      }
    }, 120);

    return () => {
      if (chunkTimerRef.current !== null) {
        window.clearTimeout(chunkTimerRef.current);
        chunkTimerRef.current = null;
      }
    };
  }, [streamKey, entry?.id, chunkGroupKey, chunkHeader]);

  const activeChunkInfo =
    entry &&
    chunkGroupKey &&
    chunkState?.groupKey === chunkGroupKey &&
    Math.abs(entry.timestampSec - chunkState.info.anchorTs) <= CHUNK_CACHE_MAX_TS_GAP_SECS
      ? chunkState.info
      : null;

  const singleJsonPayload = useMemo(
    () => (entry && !chunkHeader ? extractFirstJsonPayload(entry.message) : null),
    [entry?.id, entry?.message, chunkHeader]
  );

  const hasJsonView = Boolean(
    singleJsonPayload || activeChunkInfo?.status === "ready"
  );

  // 切换日志行时自动重置 Retrace 结果缓存与失效的 JSON Tab
  const activeTab: DetailTab =
    tab === "json" && !hasJsonView
      ? "raw"
      : tab === "retrace" && (!entry || retraceEntryId !== entry.id)
        ? "raw"
        : tab;

  // 仅在真正切换到 JSON Tab 时才对分片大对象执行缩进序列化
  const formattedChunkJson = useMemo(() => {
    if (activeTab !== "json" || activeChunkInfo?.status !== "ready") return null;
    try {
      return JSON.stringify(activeChunkInfo.parsed, null, 2);
    } catch {
      return null;
    }
  }, [activeTab, activeChunkInfo]);

  const jsonPayload = formattedChunkJson ?? singleJsonPayload;

  const handleRetrace = async () => {
    if (!entry || isRetracing) return;
    const seq = ++retraceSeqRef.current;
    const targetId = entry.id;
    setIsRetracing(true);
    try {
      const res = await retraceText(entry.message);
      if (!mountedRef.current || retraceSeqRef.current !== seq) return;
      setRetracedText(res);
      setRetraceEntryId(targetId);
      setTab("retrace");
    } catch (err) {
      if (!mountedRef.current || retraceSeqRef.current !== seq) return;
      onShowToast(
        isNoMappingError(err)
          ? t.retraceNoMapping
          : t.toastActionFailed(String(err))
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
      : activeTab === "json" && jsonPayload
        ? jsonPayload
        : activeTab === "retrace" && retraceEntryId === entry.id && retracedText !== null
          ? retracedText
          : entry.message;

  const handleStackLink = async (rawParen: string, pkgHint?: string) => {
    const res = await openStackLocation(rawParen, externalEditorCmd, projectRoot, pkgHint);
    onShowToast(res.status === "opened" ? t.toastOpenedEditor(res.label) : t.toastCopied(res.label));
  };

  const renderWithStackLinks = (text: string) => {
    const parts = text.split(STACK_LINK_RE);
    if (parts.length === 1) return text;
    return parts.map((p, idx) => {
      if (idx % 2 === 1) {
        const packageHint = extractPackageHint(parts[idx - 1] ?? "");
        return (
          <span
            key={idx}
            role="link"
            tabIndex={0}
            className="stack-link"
            title={t.clickCopySource}
            onClick={() => handleStackLink(p, packageHint)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                handleStackLink(p, packageHint);
              }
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
    <div className={`crash-drawer detail-drawer ${embedded ? "embedded" : ""}`}>
      <div className="crash-drawer-header">
        <div className="crash-drawer-title-group">
          {!embedded && <span className="crash-drawer-title">{t.detailInspectorTitle}</span>}
          {entry && (
            <div className="crash-filter-tabs">
              <button
                type="button"
                className={`crash-filter-tab ${activeTab === "raw" ? "active" : ""}`}
                onClick={() => setTab("raw")}
              >
                {t.detailTabRaw}
              </button>
              {hasJsonView && (
                <button
                  type="button"
                  className={`crash-filter-tab ${activeTab === "json" ? "active" : ""}`}
                  onClick={() => setTab("json")}
                >
                  JSON
                </button>
              )}
              <button
                type="button"
                className={`crash-filter-tab ${activeTab === "retrace" ? "active" : ""}`}
                disabled={isRetracing}
                onClick={handleRetrace}
              >
                <Sparkles size={11} style={{ marginRight: 3, verticalAlign: "-1px" }} />
                {t.detailTabRetrace}
              </button>
            </div>
          )}
        </div>
        <div className="crash-drawer-actions">
          {entry && (
            <button
              type="button"
              className="icon-btn"
              title={t.ctxCopyMsg}
              aria-label={t.ctxCopyMsg}
              onClick={async () => {
                try {
                  await copyText(displayContent);
                  onShowToast(t.toastCopiedMsg);
                } catch (e) {
                  onShowToast(t.toastActionFailed(String(e)));
                }
              }}
            >
              <Copy size={13} />
            </button>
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
            {activeChunkInfo?.status === "ready" && (
              <span style={{ color: "var(--accent)" }}>
                {t.detailChunkedBadge(activeChunkInfo.seq, activeChunkInfo.total)}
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
          {/* JSON Tab 跳过堆栈正则链接扫描，避免大 JSON 阻塞主线程 */}
          <pre className="detail-content mono">
            {activeTab === "json" ? displayContent : renderWithStackLinks(displayContent)}
          </pre>
        </div>
      )}
    </div>
  );
};
