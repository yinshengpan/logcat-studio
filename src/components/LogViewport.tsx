import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  FoldRule,
  FormattingOptions,
  LogColorScheme,
  LogEntry,
  MarkerTick,
  PackageAliases,
} from "../types";
import { I18nMessages } from "../i18n";
import {
  extractFirstJsonPayload,
  formatLogEntryAsText,
  formatTimestamp,
  levelShort,
  matchesFoldRules,
  padOrTruncate,
} from "../utils/formatters";

interface LogViewportProps {
  t: I18nMessages;
  paneId: string;
  streamKey: string;
  filteredCount: number;
  frontEvicted: number;
  tailStartIndex: number;
  tailEntries: LogEntry[];
  cacheResetKey: string;
  evalVersion: number;
  formatting: FormattingOptions;
  fontSize: number;
  colors: LogColorScheme;
  autoScroll: boolean;
  onAutoScrollChange: (enabled: boolean) => void;
  markers: MarkerTick[];
  findQuery: string;
  findRegex: boolean;
  findCaseSensitive: boolean;
  findHitIndices: number[];
  activeFindHitPos: number;
  scrollToIndexRequest: { index: number; nonce: number } | null;
  foldRules: FoldRule[];
  aliases: PackageAliases;
  onUpdateQuery: (fn: (prev: string) => string) => void;
  onBindPackageToAlias: (alias: string, pkg: string) => void;
  onAddFoldRule: (rule: FoldRule) => void;
  onClearView: () => void;
  onOpenJsonModal: (jsonText: string) => void;
}

interface ContextMenuState {
  x: number;
  y: number;
  entry: LogEntry;
}

const SLICE_BATCH = 80;

export const LogViewport: React.FC<LogViewportProps> = ({
  t,
  paneId,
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
  markers,
  findQuery,
  findRegex,
  findCaseSensitive,
  findHitIndices,
  activeFindHitPos,
  scrollToIndexRequest,
  foldRules,
  aliases,
  onUpdateQuery,
  onBindPackageToAlias,
  onAddFoldRule,
  onClearView,
  onOpenJsonModal,
}) => {
  const scrollParentRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cacheRef = useRef<Map<number, LogEntry>>(new Map());
  const inflightRef = useRef<Set<number>>(new Set());
  const cacheResetKeyRef = useRef(cacheResetKey);
  cacheResetKeyRef.current = cacheResetKey;
  const [renderTick, setRenderTick] = useState(0);
  const [fetchTick, setFetchTick] = useState(0);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [expandedFoldIds, setExpandedFoldIds] = useState<Set<number>>(new Set());
  const [toast, setToast] = useState<string | null>(null);
  const prevResetKeyRef = useRef(cacheResetKey);

  // Synchronously reset/shift cache & seed tail entries BEFORE virtualizer renders
  useMemo(() => {
    if (prevResetKeyRef.current !== cacheResetKey) {
      prevResetKeyRef.current = cacheResetKey;
      cacheRef.current.clear();
      inflightRef.current.clear();
    } else if (frontEvicted > 0 && cacheRef.current.size > 0) {
      const shifted = new Map<number, LogEntry>();
      cacheRef.current.forEach((val, idx) => {
        if (idx >= frontEvicted) {
          shifted.set(idx - frontEvicted, val);
        }
      });
      cacheRef.current = shifted;
    }
    for (let i = 0; i < tailEntries.length; i++) {
      cacheRef.current.set(tailStartIndex + i, tailEntries[i]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [evalVersion, cacheResetKey]);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 1600);
  };

  const virtualizer = useVirtualizer({
    count: filteredCount,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => Math.round(fontSize * 1.55) + 4,
    overscan: 24,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const visKey =
    virtualItems.length > 0
      ? `${virtualItems[0].index}-${virtualItems[virtualItems.length - 1].index}`
      : "";

  // Fetch missing slices around visible range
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
    for (const base of blocksToFetch) {
      inflightRef.current.add(base);
      const expectedLimit = Math.min(SLICE_BATCH, filteredCount - base);
      invoke<LogEntry[]>("get_pane_slice", {
        paneId,
        streamKey,
        offset: base,
        limit: SLICE_BATCH,
      })
        .then((rows) => {
          if (capturedResetKey !== cacheResetKeyRef.current) return;
          rows.forEach((row, idx) => {
            cacheRef.current.set(base + idx, row);
          });
          setRenderTick((t) => t + 1);
          if (rows.length < expectedLimit) {
            setFetchTick((t) => t + 1);
          }
        })
        .finally(() => {
          inflightRef.current.delete(base);
          setFetchTick((t) => t + 1);
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visKey, filteredCount, streamKey, paneId, cacheResetKey, evalVersion, fetchTick, renderTick]);

  // Auto-scroll to end when enabled
  useEffect(() => {
    if (autoScroll && filteredCount > 0) {
      virtualizer.scrollToIndex(filteredCount - 1, { align: "end" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoScroll, filteredCount]);

  // External scrollToIndex requests (Next/Prev stacktrace, Find hit, Marker click)
  useEffect(() => {
    if (!scrollToIndexRequest || filteredCount === 0) return;
    const clamped = Math.max(0, Math.min(filteredCount - 1, scrollToIndexRequest.index));
    onAutoScrollChange(false);
    virtualizer.scrollToIndex(clamped, { align: "center" });
  }, [scrollToIndexRequest]);

  // Detect manual upward scroll to unlock autoScroll
  const handleScroll = useCallback(() => {
    const el = scrollParentRef.current;
    if (!el) return;
    const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 28;
    if (!nearBottom && autoScroll) {
      onAutoScrollChange(false);
    } else if (nearBottom && !autoScroll && filteredCount > 0) {
      onAutoScrollChange(true);
    }
  }, [autoScroll, filteredCount, onAutoScrollChange]);

  // Close context menu on outside click
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [contextMenu]);

  // Draw right-edge scrollbar error/warn/find markers
  useEffect(() => {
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

    const h = rect.height;
    for (const m of markers) {
      const y = (m.filteredIndex / filteredCount) * h;
      ctx.fillStyle = m.level >= 4 ? "#f75464" : "#e2a83b";
      ctx.fillRect(1, Math.floor(y), rect.width - 2, 2);
    }
    for (const idx of findHitIndices) {
      const y = (idx / filteredCount) * h;
      ctx.fillStyle = "#56a8f5";
      ctx.fillRect(0, Math.floor(y), 4, 2);
    }
  }, [markers, findHitIndices, filteredCount]);

  const findRegexCompiled = useMemo(() => {
    if (!findQuery) return null;
    try {
      const pattern = findRegex
        ? findQuery
        : findQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(${pattern})`, findCaseSensitive ? "g" : "gi");
    } catch {
      return null;
    }
  }, [findQuery, findRegex, findCaseSensitive]);

  const activeFindIndex =
    activeFindHitPos >= 0 && activeFindHitPos < findHitIndices.length
      ? findHitIndices[activeFindHitPos]
      : -1;

  const renderMessageContent = (entry: LogEntry, isActiveHit: boolean) => {
    const text = entry.message;
    const jsonPayload = useMemoMaybeJson(entry);

    // Split text by find regex & stacktrace frame `(File.kt:42)`
    const renderParts = (segment: string, keyPrefix: string) => {
      if (!findRegexCompiled) {
        return renderStackLinks(segment, keyPrefix);
      }
      const chunks = segment.split(findRegexCompiled);
      return chunks.map((part, i) => {
        if (!part) return null;
        if (i % 2 === 1) {
          return (
            <mark
              key={`${keyPrefix}-f-${i}`}
              className={`find-highlight ${isActiveHit ? "current" : ""}`}
            >
              {part}
            </mark>
          );
        }
        return <React.Fragment key={`${keyPrefix}-t-${i}`}>{renderStackLinks(part, `${keyPrefix}-${i}`)}</React.Fragment>;
      });
    };

    const renderStackLinks = (str: string, keyPrefix: string) => {
      const stackRe = /(\([A-Za-z0-9_.$]+\.(?:kt|java|cpp|c|h):\d+\))/g;
      const parts = str.split(stackRe);
      if (parts.length === 1) return str;
      return parts.map((p, idx) => {
        if (idx % 2 === 1) {
          return (
            <span
              key={`${keyPrefix}-s-${idx}`}
              className="stack-link"
              title={t.clickCopySource}
              onClick={(e) => {
                e.stopPropagation();
                const clean = p.slice(1, -1);
                navigator.clipboard.writeText(clean);
                showToast(t.toastCopied(clean));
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

  return (
    <div className="log-viewport-wrapper">
      <div
        ref={scrollParentRef}
        className="log-scroll-container mono"
        style={{ fontSize }}
        onScroll={handleScroll}
      >
        {filteredCount === 0 ? (
          <div
            style={{
              height: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--text-muted)",
              fontSize: 13,
              fontFamily: "inherit",
            }}
          >
            {t.noMatchingLogs}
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
              const entry = cacheRef.current.get(vItem.index);
              const prevEntry = cacheRef.current.get(vItem.index - 1);

              if (!entry) {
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

              // Check folding rules
              const foldLabel = matchesFoldRules(entry, foldRules);
              if (foldLabel && !expandedFoldIds.has(entry.id)) {
                const prevFoldLabel = prevEntry
                  ? matchesFoldRules(prevEntry, foldRules)
                  : null;
                if (prevFoldLabel === foldLabel && prevEntry && !expandedFoldIds.has(prevEntry.id)) {
                  // Consecutive folded line collapsed to zero height
                  return (
                    <div
                      key={vItem.key}
                      data-index={vItem.index}
                      ref={virtualizer.measureElement}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        height: 0,
                        overflow: "hidden",
                        transform: `translateY(${vItem.start}px)`,
                      }}
                    />
                  );
                }
                return (
                  <div
                    key={vItem.key}
                    data-index={vItem.index}
                    ref={virtualizer.measureElement}
                    className="log-row folded-row"
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${vItem.start}px)`,
                    }}
                    onClick={() =>
                      setExpandedFoldIds((prev) => new Set(prev).add(entry.id))
                    }
                  >
                    {t.foldedRowText(foldLabel, entry.tag, entry.message.slice(0, 90))}
                  </div>
                );
              }

              if (entry.entryType !== "log") {
                return (
                  <div
                    key={vItem.key}
                    data-index={vItem.index}
                    ref={virtualizer.measureElement}
                    className="log-row banner-row"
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
                      ──────────────────────── {entry.message} ────────────────────────
                    </span>
                  </div>
                );
              }

              const lvlStyle = colors[entry.level];
              const isFirstVisible = vItem.index === virtualItems[0]?.index;
              const isRepeatedTag =
                !isFirstVisible &&
                prevEntry?.entryType === "log" &&
                prevEntry.tag === entry.tag &&
                prevEntry.pid === entry.pid;
              const isRepeatedPkg =
                !isFirstVisible &&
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

              return (
                <div
                  key={vItem.key}
                  data-index={vItem.index}
                  ref={virtualizer.measureElement}
                  className={`log-row ${selectedId === entry.id ? "selected" : ""}`}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: formatting.softWrap ? "100%" : "max-content",
                    minWidth: "100%",
                    transform: `translateY(${vItem.start}px)`,
                  }}
                  onClick={() => setSelectedId(entry.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setSelectedId(entry.id);
                    setContextMenu({ x: e.clientX, y: e.clientY, entry });
                  }}
                >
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

                  <span
                    className="level-badge"
                    style={{
                      background: lvlStyle.badgeBg,
                      color: lvlStyle.badgeFg,
                    }}
                  >
                    {levelShort(entry.level)}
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

      {/* Right-Edge Error/Warn/Find Marker Track */}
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

      {/* Toast */}
      {toast && (
        <div
          style={{
            position: "absolute",
            bottom: 14,
            right: 22,
            padding: "5px 10px",
            borderRadius: 6,
            background: "var(--bg-elevated)",
            border: "1px solid var(--border-strong)",
            boxShadow: "var(--shadow-popup)",
            fontSize: 12,
            zIndex: 50,
          }}
        >
          {toast}
        </div>
      )}

      {/* Right-Click Context Menu */}
      {contextMenu && (
        <div
          className="popup-menu"
          style={{
            left: Math.min(contextMenu.x, window.innerWidth - 270),
            top: Math.min(contextMenu.y, window.innerHeight - 360),
            width: 260,
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {contextMenu.entry.tag && (
            <>
              <div
                className="popup-item"
                onClick={() => {
                  const t = /\s/.test(contextMenu.entry.tag)
                    ? `"${contextMenu.entry.tag}"`
                    : contextMenu.entry.tag;
                  onUpdateQuery((q) => (q ? `${q.trim()} tag=:${t}` : `tag=:${t}`));
                  setContextMenu(null);
                }}
              >
                {t.ctxFilterTag(contextMenu.entry.tag)}
              </div>
              <div
                className="popup-item"
                onClick={() => {
                  const t = /\s/.test(contextMenu.entry.tag)
                    ? `"${contextMenu.entry.tag}"`
                    : contextMenu.entry.tag;
                  onUpdateQuery((q) => (q ? `${q.trim()} -tag=:${t}` : `-tag=:${t}`));
                  setContextMenu(null);
                }}
              >
                {t.ctxIgnoreTag(contextMenu.entry.tag)}
              </div>
            </>
          )}

          {(contextMenu.entry.packageName || contextMenu.entry.processName) && (
            <>
              <div
                className="popup-item"
                onClick={() => {
                  const p = contextMenu.entry.packageName || contextMenu.entry.processName;
                  onUpdateQuery((q) => (q ? `${q.trim()} package:${p}` : `package:${p}`));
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

          {extractFirstJsonPayload(contextMenu.entry.message) && (
            <div
              className="popup-item"
              onClick={() => {
                const payload = extractFirstJsonPayload(contextMenu.entry.message);
                if (payload) onOpenJsonModal(payload);
                setContextMenu(null);
              }}
            >
              {t.ctxInspectJson}
            </div>
          )}

          <div className="popup-divider" />

          <div
            className="popup-item"
            onClick={() => {
              navigator.clipboard.writeText(contextMenu.entry.message);
              showToast(t.toastCopiedMsg);
              setContextMenu(null);
            }}
          >
            {t.ctxCopyMsg}
          </div>
          <div
            className="popup-item"
            onClick={() => {
              navigator.clipboard.writeText(
                formatLogEntryAsText(contextMenu.entry, formatting)
              );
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
        </div>
      )}
    </div>
  );
};

function useMemoMaybeJson(entry: LogEntry): string | null {
  if (!entry.message.includes("{") && !entry.message.includes("[")) return null;
  return extractFirstJsonPayload(entry.message);
}
