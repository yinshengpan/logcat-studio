/**
 * @file APK 包内单文件就地预览抽屉（ApkEntryPreviewDrawer）
 * 支持：
 * - 左侧拖拽调整宽度（持久化至 `localStorage`）与一键展开/还原；
 * - `resources.arsc` 结构化交互浏览器（[`ApkArscExplorer`]）；
 * - 智能区分「二进制 Hex 头部预览」与「超大文本/XML 截断」，支持按需加载更多字节；
 * - 图片缩放预览（含像素尺寸）、带查找/高亮/换行的 XML 与文本预览、DEX 64K 跳转与 `.so` 16 KB `PT_LOAD` 段表。
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Copy,
  FileCode2,
  Info,
  Loader2,
  Maximize2,
  Minimize2,
  Search,
  X,
  XCircle,
} from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type { ApkEntryPreview } from "../../types";
import { formatAlignmentBytes } from "../../utils/apkAnalyzerTree";
import { formatBytes } from "../../utils/formatters";
import { STORAGE_KEYS } from "../../utils/storageKeys";
import { ApkArscExplorer } from "./ApkArscExplorer";
import { ApkNativeOriginSection } from "./ApkNativeOriginSection";

const DRAWER_WIDTH_KEY = STORAGE_KEYS.APK_PREVIEW_WIDTH;
const DEFAULT_DRAWER_W = 440;
const ARSC_MIN_VISUAL_W = 560;
const MIN_DRAWER_W = 320;
const MAX_EXPANDABLE_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_EXPANDABLE_BINARY_HEX_BYTES = 64 * 1024;
const MAX_PREVIEW_HIGHLIGHT_SEGMENTS = 1200;

/** 读取持久化的右侧预览抽屉宽度。 */
function readInitialDrawerWidth(): number {
  try {
    const raw = localStorage.getItem(DRAWER_WIDTH_KEY);
    if (!raw) return DEFAULT_DRAWER_W;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= MIN_DRAWER_W) return Math.round(n);
    return DEFAULT_DRAWER_W;
  } catch {
    return DEFAULT_DRAWER_W;
  }
}

/** 渲染 `PT_LOAD` 段权限标志（如 `R-X` / `RW-`）。 */
function formatSegFlags(flags: number): string {
  const r = flags & 4 ? "R" : "-";
  const w = flags & 2 ? "W" : "-";
  const x = flags & 1 ? "X" : "-";
  return `${r}${w}${x}`;
}

const PREVIEW_CODE_LINE_HEIGHT = 18;
const PREVIEW_VIRTUAL_THRESHOLD = 1500;
const PREVIEW_VIRTUAL_OVERSCAN = 40;

interface PreviewLineEntry {
  raw: string;
  lower: string;
}

/** 渲染单行文本并对匹配关键字包裹高亮标签（复用预处理小写文本，不区分大小写）。 */
function renderHighlightedLine(
  text: string,
  lower: string,
  lowerNeedle: string,
  budget: { remaining: number }
): React.ReactNode {
  if (!lowerNeedle || budget.remaining <= 0) return text;
  let idx = lower.indexOf(lowerNeedle);
  if (idx === -1) return text;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  let k = 0;
  while (idx !== -1 && budget.remaining > 0) {
    if (idx > cursor) nodes.push(text.slice(cursor, idx));
    nodes.push(
      <mark key={k++} className="apka-find-mark">
        {text.slice(idx, idx + lowerNeedle.length)}
      </mark>
    );
    budget.remaining -= 1;
    cursor = idx + lowerNeedle.length;
    idx = lower.indexOf(lowerNeedle, cursor);
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

export interface ApkEntryPreviewDrawerProps {
  sessionId: string;
  selectedPath: string;
  preview: ApkEntryPreview | null;
  loading: boolean;
  error: string | null;
  expanded: boolean;
  onToggleExpand: () => void;
  onLoadMore: (nextMaxBytes: number) => void;
  onClose: () => void;
  onCopy: (text: string) => void;
  onJumpToDex: (dexName: string) => void;
  onJumpToClass: (className: string) => void;
  onSelectEntry: (path: string) => void;
  t: I18nMessages;
}

/** 包内单条目右侧可调宽预览抽屉组件。 */
export const ApkEntryPreviewDrawer: React.FC<ApkEntryPreviewDrawerProps> = ({
  sessionId,
  selectedPath,
  preview,
  loading,
  error,
  expanded,
  onToggleExpand,
  onLoadMore,
  onClose,
  onCopy,
  onJumpToDex,
  onJumpToClass,
  onSelectEntry,
  t,
}) => {
  const [drawerWidth, setDrawerWidth] = useState<number>(readInitialDrawerWidth);
  const [hasManualWidth, setHasManualWidth] = useState<boolean>(() => {
    try {
      return localStorage.getItem(DRAWER_WIDTH_KEY) !== null;
    } catch {
      return false;
    }
  });
  const [dragging, setDragging] = useState(false);
  const latestWidthRef = useRef(drawerWidth);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    latestWidthRef.current = drawerWidth;
  }, [drawerWidth]);

  const [findQuery, setFindQuery] = useState("");
  const [wordWrap, setWordWrap] = useState(false);

  // 切换预览条目时清空抽屉内查找关键字
  useEffect(() => {
    setFindQuery("");
  }, [selectedPath, sessionId]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  const handleResizeStart = (e: React.MouseEvent<HTMLDivElement>) => {
    if (expanded) return;
    e.preventDefault();
    dragCleanupRef.current?.();
    const startX = e.clientX;
    const isArsc = preview?.kind === "arsc";
    const startW =
      !hasManualWidth && isArsc ? Math.max(drawerWidth, ARSC_MIN_VISUAL_W) : drawerWidth;
    latestWidthRef.current = startW;
    setDragging(true);

    const handleMove = (ev: MouseEvent) => {
      const maxW = Math.max(520, Math.floor(window.innerWidth * 0.78));
      const next = Math.min(maxW, Math.max(MIN_DRAWER_W, startW + (startX - ev.clientX)));
      latestWidthRef.current = next;
      setDrawerWidth(next);
      setHasManualWidth(true);
    };
    const cleanupListeners = () => {
      setDragging(false);
      document.removeEventListener("mousemove", handleMove);
      document.removeEventListener("mouseup", handleUp);
      window.removeEventListener("blur", handleUp);
      dragCleanupRef.current = null;
    };
    const handleUp = () => {
      cleanupListeners();
      try {
        localStorage.setItem(DRAWER_WIDTH_KEY, String(latestWidthRef.current));
      } catch {
        // 忽略存储配额错误
      }
    };

    document.addEventListener("mousemove", handleMove);
    document.addEventListener("mouseup", handleUp);
    window.addEventListener("blur", handleUp);
    dragCleanupRef.current = cleanupListeners;
  };

  const handleResetWidth = () => {
    setDrawerWidth(DEFAULT_DRAWER_W);
    setHasManualWidth(false);
    try {
      localStorage.removeItem(DRAWER_WIDTH_KEY);
    } catch {
      // 忽略
    }
  };

  const isTextLike = preview?.kind === "xml" || preview?.kind === "text";
  const lowerNeedle = findQuery.trim().toLowerCase();
  const codeContainerRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 500 });

  const textLineEntries = useMemo<PreviewLineEntry[]>(() => {
    if (!isTextLike || !preview?.textContent) return [];
    return preview.textContent.split("\n").map((raw) => ({
      raw,
      lower: raw.toLowerCase(),
    }));
  }, [isTextLike, preview?.textContent]);

  const findMatchCount = useMemo(() => {
    if (!lowerNeedle || textLineEntries.length === 0) return 0;
    let hits = 0;
    for (const entry of textLineEntries) {
      let idx = entry.lower.indexOf(lowerNeedle);
      while (idx !== -1) {
        hits += 1;
        idx = entry.lower.indexOf(lowerNeedle, idx + lowerNeedle.length);
      }
    }
    return hits;
  }, [lowerNeedle, textLineEntries]);

  const virtualizedText = !wordWrap && textLineEntries.length > PREVIEW_VIRTUAL_THRESHOLD;
  useEffect(() => {
    if (!virtualizedText) return;
    const host = codeContainerRef.current;
    if (!host) return;
    const update = () => {
      setViewport({ scrollTop: host.scrollTop, height: host.clientHeight || 500 });
    };
    update();
    host.addEventListener("scroll", update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(host);
    return () => {
      host.removeEventListener("scroll", update);
      ro.disconnect();
    };
  }, [virtualizedText, textLineEntries.length]);

  const virtStart = virtualizedText
    ? Math.max(0, Math.floor(viewport.scrollTop / PREVIEW_CODE_LINE_HEIGHT) - PREVIEW_VIRTUAL_OVERSCAN)
    : 0;
  const virtEnd = virtualizedText
    ? Math.min(
        textLineEntries.length,
        Math.ceil((viewport.scrollTop + viewport.height) / PREVIEW_CODE_LINE_HEIGHT) +
          PREVIEW_VIRTUAL_OVERSCAN
      )
    : textLineEntries.length;

  const effectiveWidth =
    !hasManualWidth && preview?.kind === "arsc"
      ? Math.max(drawerWidth, ARSC_MIN_VISUAL_W)
      : drawerWidth;

  const shownBytes = preview ? preview.previewedBytes || 0 : 0;
  const nextBinaryLimit =
    preview && preview.kind === "binary" && preview.truncated
      ? shownBytes < 16 * 1024 && preview.rawSize > shownBytes
        ? 16 * 1024
        : shownBytes < MAX_EXPANDABLE_BINARY_HEX_BYTES && preview.rawSize > shownBytes
          ? MAX_EXPANDABLE_BINARY_HEX_BYTES
          : null
      : null;
  const nextTextLimit =
    preview && isTextLike && preview.truncated && preview.rawSize > shownBytes
      ? shownBytes < MAX_EXPANDABLE_TEXT_BYTES
        ? Math.min(MAX_EXPANDABLE_TEXT_BYTES, Math.max(shownBytes * 2, 2 * 1024 * 1024))
        : null
      : null;

  const highlightBudget = { remaining: MAX_PREVIEW_HIGHLIGHT_SEGMENTS };

  return (
    <aside
      className={`apka-preview-drawer ${expanded ? "is-expanded" : ""} ${
        dragging ? "is-resizing" : ""
      }`}
      style={expanded ? undefined : { width: effectiveWidth }}
      aria-label={selectedPath || t.apkPreviewSelectHint}
    >
      {!expanded && (
        <div
          className="apka-drawer-resizer"
          role="separator"
          aria-orientation="vertical"
          onMouseDown={handleResizeStart}
          onDoubleClick={handleResetWidth}
        />
      )}

      <div className="apka-preview-head">
        <div className="apka-preview-path mono" title={selectedPath}>
          {selectedPath}
        </div>
        <div className="apka-preview-head-actions">
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={t.apkPreviewCopyPathBtn}
            aria-label={t.apkPreviewCopyPathBtn}
            onClick={() => onCopy(selectedPath)}
          >
            <Copy size={12} aria-hidden="true" />
          </button>
          {!loading && preview?.textContent && (
            <button
              type="button"
              className="ij-btn"
              style={{ height: 20, fontSize: 10.5, padding: "0 6px" }}
              title={t.apkCopyCodeBtn}
              onClick={() => onCopy(preview.textContent!)}
            >
              {t.apkCopyCodeBtn}
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={expanded ? t.apkPreviewRestoreBtn : t.apkPreviewExpandBtn}
            aria-label={expanded ? t.apkPreviewRestoreBtn : t.apkPreviewExpandBtn}
            onClick={onToggleExpand}
          >
            {expanded ? (
              <Minimize2 size={12} aria-hidden="true" />
            ) : (
              <Maximize2 size={12} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            aria-label={t.close}
            onClick={onClose}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </div>

      {loading && !preview ? (
        <div className="apka-preview-empty">
          <Loader2 size={18} className="spin-icon" aria-hidden="true" />
          <span>{t.apkPreviewLoading}</span>
        </div>
      ) : error ? (
        <div className="apka-preview-empty is-error">{error}</div>
      ) : !preview ? (
        <div className="apka-preview-empty">{t.apkPreviewSelectHint}</div>
      ) : (
        <div className={`apka-preview-body ${preview.kind === "arsc" ? "is-arsc" : ""}`}>
          <div className="apka-meta-grid">
            <div className="apka-meta-item">
              <span className="apka-meta-k">{t.apkPreviewRawSize}</span>
              <span className="apka-meta-v mono">{formatBytes(preview.rawSize)}</span>
            </div>
            <div className="apka-meta-item">
              <span className="apka-meta-k">{t.apkPreviewCompSize}</span>
              <span className="apka-meta-v mono">{formatBytes(preview.compressedSize)}</span>
            </div>
            <div className="apka-meta-item">
              <span className="apka-meta-k">{t.apkPreviewMethod}</span>
              <span className="apka-meta-v mono">
                {preview.compressionMethod === 0 ? t.apkPreviewStored : t.apkPreviewDeflated}
              </span>
            </div>
            <div className="apka-meta-item">
              <span className="apka-meta-k">{t.apkPreviewCrc}</span>
              <span className="apka-meta-v mono">
                {`0x${preview.crc32.toString(16).toUpperCase().padStart(8, "0")}`}
              </span>
            </div>
          </div>

          {preview.truncated && preview.kind === "binary" && (
            <div className="apka-preview-note is-info">
              <Info size={12} aria-hidden="true" />
              <span className="apka-preview-note-text">
                {t.apkPreviewBinaryHead(formatBytes(shownBytes), formatBytes(preview.rawSize))}
              </span>
              {nextBinaryLimit !== null && (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 20, fontSize: 10.5, padding: "0 7px", flexShrink: 0 }}
                  disabled={loading}
                  onClick={() => onLoadMore(nextBinaryLimit)}
                >
                  {loading && <Loader2 size={10} className="spin-icon" aria-hidden="true" />}
                  <span>{t.apkPreviewLoadMoreBytes(formatBytes(nextBinaryLimit))}</span>
                </button>
              )}
            </div>
          )}

          {preview.truncated && isTextLike && (
            <div className="apka-preview-note">
              <AlertTriangle size={12} aria-hidden="true" />
              <span className="apka-preview-note-text">
                {t.apkPreviewTextPartial(formatBytes(shownBytes), formatBytes(preview.rawSize))}
              </span>
              {nextTextLimit !== null && (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 20, fontSize: 10.5, padding: "0 7px", flexShrink: 0 }}
                  disabled={loading}
                  onClick={() => onLoadMore(nextTextLimit)}
                >
                  {loading && <Loader2 size={10} className="spin-icon" aria-hidden="true" />}
                  <span>{t.apkPreviewLoadMoreBytes(formatBytes(nextTextLimit))}</span>
                </button>
              )}
            </div>
          )}

          {preview.kind === "arsc" && preview.arscSummary && (
            <ApkArscExplorer
              sessionId={sessionId}
              entryPath={preview.path}
              summary={preview.arscSummary}
              onCopy={onCopy}
              t={t}
            />
          )}

          {preview.kind === "image" && (
            <div className="apka-image-box">
              {preview.dataUri ? (
                <div className="apka-image-stage">
                  <img src={preview.dataUri} alt={preview.path} className="apka-preview-img" />
                </div>
              ) : (
                <div className="apka-preview-empty">{t.apkPreviewImageTooLarge}</div>
              )}
              {preview.imageWidth !== null && preview.imageHeight !== null && (
                <div className="apka-image-dims mono">
                  {t.apkPreviewDimensions(preview.imageWidth, preview.imageHeight)}
                  {preview.mime ? ` · ${preview.mime}` : ""}
                </div>
              )}
            </div>
          )}

          {preview.kind === "dex" && preview.dexStat && (
            <div className="apka-detail-card">
              <div className="apka-detail-card-head">
                <FileCode2 size={14} aria-hidden="true" />
                <strong className="mono">{preview.dexStat.dexName}</strong>
              </div>
              <div className="apka-meta-grid">
                <div className="apka-meta-item">
                  <span className="apka-meta-k">{t.apkDexColMethods}</span>
                  <span className="apka-meta-v mono">
                    {preview.dexStat.methodIds.toLocaleString()} / 65,536
                  </span>
                </div>
                <div className="apka-meta-item">
                  <span className="apka-meta-k">{t.apkDexColFields}</span>
                  <span className="apka-meta-v mono">
                    {preview.dexStat.fieldIds.toLocaleString()} / 65,536
                  </span>
                </div>
                <div className="apka-meta-item">
                  <span className="apka-meta-k">{t.apkDexColClasses}</span>
                  <span className="apka-meta-v mono">
                    {preview.dexStat.classDefs.toLocaleString()}
                  </span>
                </div>
                <div className="apka-meta-item">
                  <span className="apka-meta-k">{t.apkPreviewStringsTypes}</span>
                  <span className="apka-meta-v mono">
                    {preview.dexStat.stringIds.toLocaleString()} /{" "}
                    {preview.dexStat.typeIds.toLocaleString()}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="ij-btn primary"
                style={{ height: 26, fontSize: 11.5 }}
                onClick={() => onJumpToDex(preview.dexStat!.dexName)}
              >
                <Code2 size={13} aria-hidden="true" />
                <span>{t.apkPreviewOpenInDecompile}</span>
              </button>
            </div>
          )}

          {preview.kind === "native" && preview.nativeInfo && (
            <div className="apka-detail-card">
              <div className="apka-detail-card-head">
                {preview.nativeInfo.status === "compatible" ? (
                  <CheckCircle2 size={14} className="apka-color-ok" aria-hidden="true" />
                ) : preview.nativeInfo.status === "zip_unaligned" ? (
                  <AlertTriangle size={14} className="apka-color-warn" aria-hidden="true" />
                ) : preview.nativeInfo.status === "incompatible" ||
                  preview.nativeInfo.status === "invalid_elf" ? (
                  <XCircle size={14} className="apka-color-err" aria-hidden="true" />
                ) : null}
                <strong className="mono">{preview.nativeInfo.libName}</strong>
                <span className="tw-badge muted mono">{preview.nativeInfo.abi}</span>
              </div>
              <div className="apka-native-detail-text mono">{preview.nativeInfo.detail}</div>
              <div className="apka-meta-grid">
                <div className="apka-meta-item">
                  <span className="apka-meta-k">{t.apkNativeColElf}</span>
                  <span className="apka-meta-v mono">
                    {formatAlignmentBytes(preview.nativeInfo.minLoadAlign)}
                  </span>
                </div>
                <div className="apka-meta-item">
                  <span className="apka-meta-k">{t.apkNativeColZip}</span>
                  <span className="apka-meta-v mono">
                    {`0x${preview.nativeInfo.zipDataOffset.toString(16)}`}
                  </span>
                </div>
                <div className="apka-meta-item">
                  <span className="apka-meta-k">{t.apkPreviewElfClass}</span>
                  <span className="apka-meta-v mono">
                    {preview.nativeInfo.elfClass > 0 ? `ELF${preview.nativeInfo.elfClass}` : "—"}
                  </span>
                </div>
                <div className="apka-meta-item">
                  <span className="apka-meta-k">{t.apkNativeColStrip}</span>
                  <span className="apka-meta-v">
                    {preview.nativeInfo.stripStatus === "stripped"
                      ? t.apkNativeStripStripped
                      : preview.nativeInfo.stripStatus === "has_debug"
                        ? t.apkNativeStripDebug
                        : t.apkNativeStripUnknown}
                  </span>
                </div>
              </div>
              {preview.nativeInfo.loadSegments.length > 0 && (
                <div className="apka-seg-section">
                  <div className="apka-section-label">{t.apkPreviewLoadSegments}</div>
                  <table className="apka-table is-compact mono">
                    <thead>
                      <tr>
                        <th>{t.apkPreviewSegFlags}</th>
                        <th>{t.apkPreviewSegOffset}</th>
                        <th>{t.apkPreviewSegVaddr}</th>
                        <th>{t.apkPreviewSegAlign}</th>
                        <th>16K</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.nativeInfo.loadSegments.map((seg, i) => (
                        <tr key={i} className={seg.aligned16k ? "" : "is-bad-row"}>
                          <td>{formatSegFlags(seg.flags)}</td>
                          <td>{`0x${seg.offset.toString(16)}`}</td>
                          <td>{`0x${seg.vaddr.toString(16)}`}</td>
                          <td>{formatAlignmentBytes(seg.align)}</td>
                          <td>
                            <span className={`tw-badge ${seg.aligned16k ? "ok" : "warn"}`}>
                              {seg.aligned16k
                                ? t.apkPreviewSegAlignOk
                                : t.apkPreviewSegAlignBad}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <ApkNativeOriginSection
                sessionId={sessionId}
                entryPath={preview.path}
                onSelectEntry={onSelectEntry}
                onJumpToClass={onJumpToClass}
                onCopy={onCopy}
                t={t}
              />
            </div>
          )}

          {isTextLike && preview.textContent !== null && (
            <div className="apka-text-preview-wrap">
              <div className="apka-preview-findbar">
                <div className="tw-search-wrap" style={{ flex: "1 1 120px" }}>
                  <Search size={12} className="tw-search-icon" aria-hidden="true" />
                  <input
                    type="text"
                    className="ij-input tw-search-input"
                    style={{ height: 22, fontSize: 11 }}
                    placeholder={t.apkPreviewFindPlaceholder}
                    aria-label={t.apkPreviewFindPlaceholder}
                    value={findQuery}
                    onChange={(e) => setFindQuery(e.target.value)}
                  />
                  {findQuery && (
                    <button
                      type="button"
                      className="tw-search-clear"
                      aria-label={t.close}
                      onClick={() => setFindQuery("")}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>
                {lowerNeedle && (
                  <span className="tw-badge muted mono">
                    {t.apkManifestMatchCount(findMatchCount)}
                  </span>
                )}
                <button
                  type="button"
                  className={`ij-btn ${wordWrap ? "primary" : ""}`}
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() => setWordWrap((prev) => !prev)}
                >
                  {t.apkManifestWordWrap}
                </button>
              </div>
              <div
                ref={codeContainerRef}
                className={`apka-numbered-code mono ${wordWrap ? "is-wrap" : ""}`}
              >
                {virtualizedText && virtStart > 0 && (
                  <div
                    aria-hidden="true"
                    style={{ height: virtStart * PREVIEW_CODE_LINE_HEIGHT }}
                  />
                )}
                {textLineEntries.slice(virtStart, virtEnd).map((entry, offset) => {
                  const i = virtStart + offset;
                  return (
                    <div
                      key={i}
                      style={
                        virtualizedText ? { height: PREVIEW_CODE_LINE_HEIGHT } : undefined
                      }
                      className={`apka-code-line ${
                        lowerNeedle && entry.lower.includes(lowerNeedle)
                          ? "is-match-line"
                          : ""
                      }`}
                    >
                      <span className="apka-code-lineno">{i + 1}</span>
                      <span className="apka-code-text">
                        {renderHighlightedLine(
                          entry.raw,
                          entry.lower,
                          lowerNeedle,
                          highlightBudget
                        )}
                      </span>
                    </div>
                  );
                })}
                {virtualizedText && virtEnd < textLineEntries.length && (
                  <div
                    aria-hidden="true"
                    style={{
                      height: (textLineEntries.length - virtEnd) * PREVIEW_CODE_LINE_HEIGHT,
                    }}
                  />
                )}
              </div>
            </div>
          )}

          {preview.kind === "binary" && preview.textContent !== null && (
            <pre className="apka-code-preview mono">{preview.textContent}</pre>
          )}
        </div>
      )}
    </aside>
  );
};
