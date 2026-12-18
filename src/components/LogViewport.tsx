import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  DisplayRow,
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
  padOrTruncate,
} from "../utils/formatters";

interface LogViewportProps {
  t: I18nMessages;
  paneId: string;
  deviceSerial: string;
  isLiveDeviceOnline: boolean;
  streamKey: string;
  filteredCount: number;
  frontEvicted: number;
  tailStartIndex: number;
  tailEntries: DisplayRow[];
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
  aliases: PackageAliases;
  externalEditorCmd: string;
  projectRoot: string;
  onUpdateFormatting: (patch: Partial<FormattingOptions>) => void;
  onToggleFoldGroup: (firstEntryId: number) => void;
  onUpdateQuery: (fn: (prev: string) => string) => void;
  onBindPackageToAlias: (alias: string, pkg: string) => void;
  onAddFoldRule: (rule: FoldRule) => void;
  onClearView: () => void;
  onOpenJsonModal: (jsonText: string) => void;
  onOpenRetraceModal: (text: string) => void;
  canSyncTimeline?: boolean;
  onTimelineAnchor?: (timestampSec: number, timestampNanos: number) => void;
  onSyncAllToTimestamp?: (timestampSec: number, timestampNanos: number) => void;
}

interface ContextMenuState {
  x: number;
  y: number;
  entry: LogEntry;
  rowIndex: number;
}

const SLICE_BATCH = 80;
const MAX_CACHE_ENTRIES = 2400;

export const LogViewport: React.FC<LogViewportProps> = ({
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
}) => {
  const scrollParentRef = useRef<HTMLDivElement>(null);
  const colHeaderRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cacheRef = useRef<Map<number, DisplayRow>>(new Map());
  const inflightRef = useRef<Set<number>>(new Set());
  const cacheResetKeyRef = useRef(cacheResetKey);
  cacheResetKeyRef.current = cacheResetKey;

  const [renderTick, setRenderTick] = useState(0);
  const [fetchTick, setFetchTick] = useState(0);
  const [selAnchor, setSelAnchor] = useState<number | null>(null);
  const [selEnd, setSelEnd] = useState<number | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const suppressSyncUntilRef = useRef<number>(0);
  const lastSyncEmitRef = useRef<number>(0);
  const prevResetKeyRef = useRef(cacheResetKey);

  const selectedRange = useMemo(() => {
    if (selAnchor === null) return null;
    const end = selEnd ?? selAnchor;
    return {
      start: Math.min(selAnchor, end),
      end: Math.max(selAnchor, end),
    };
  }, [selAnchor, selEnd]);

  // Synchronously reset/shift cache & seed tail entries BEFORE virtualizer renders
  useMemo(() => {
    if (prevResetKeyRef.current !== cacheResetKey) {
      prevResetKeyRef.current = cacheResetKey;
      cacheRef.current.clear();
      inflightRef.current.clear();
      setSelAnchor(null);
      setSelEnd(null);
    } else if (frontEvicted > 1_000_000_000) {
      cacheRef.current.clear();
    } else if (frontEvicted > 0 && cacheRef.current.size > 0) {
      const shifted = new Map<number, DisplayRow>();
      cacheRef.current.forEach((val, idx) => {
        if (idx >= frontEvicted) {
          shifted.set(idx - frontEvicted, val);
        }
      });
      cacheRef.current = shifted;
      setSelAnchor((a) => (a !== null && a >= frontEvicted ? a - frontEvicted : null));
      setSelEnd((e) => (e !== null && e >= frontEvicted ? e - frontEvicted : null));
    }
    for (let i = 0; i < tailEntries.length; i++) {
      cacheRef.current.set(tailStartIndex + i, tailEntries[i]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [evalVersion, cacheResetKey]);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 1700);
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

  // Prune cacheRef if it grows beyond MAX_CACHE_ENTRIES when scrolling through large history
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
      invoke<DisplayRow[]>("get_pane_slice", {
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

  // External scrollToIndex requests (Next/Prev stacktrace, Find hit, Marker click, Timeline sync)
  useEffect(() => {
    if (!scrollToIndexRequest || filteredCount === 0) return;
    const clamped = Math.max(0, Math.min(filteredCount - 1, scrollToIndexRequest.index));
    suppressSyncUntilRef.current = Date.now() + 300;
    onAutoScrollChange(false);
    virtualizer.scrollToIndex(clamped, { align: "center" });
  }, [scrollToIndexRequest]);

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
    const text = rows.map((r) => formatLogEntryAsText(r.entry, formatting)).join("\n");
    await navigator.clipboard.writeText(text);
    showToast(t.toastCopiedLines(rows.length));
  }, [selectedRange, streamKey, paneId, formatting, t]);

  // Keyboard Cmd+C multi-row copy when no native text selection is active
  const handleContainerKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
      const nativeSel = window.getSelection()?.toString() || "";
      if (!nativeSel && selectedRange) {
        e.preventDefault();
        copySelectedRows();
      }
    }
  };

  // Detect manual upward scroll & sync column header horizontal scroll
  const handleScroll = useCallback(() => {
    const el = scrollParentRef.current;
    if (!el) return;
    if (colHeaderRef.current) {
      colHeaderRef.current.scrollLeft = el.scrollLeft;
    }
    const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 28;
    if (!nearBottom && autoScroll) {
      onAutoScrollChange(false);
    } else if (nearBottom && !autoScroll && filteredCount > 0) {
      onAutoScrollChange(true);
    }
    if (onTimelineAnchor && Date.now() > suppressSyncUntilRef.current) {
      const now = Date.now();
      if (now - lastSyncEmitRef.current >= 80) {
        const items = virtualizer.getVirtualItems();
        const midItem = items[Math.floor(items.length / 2)] || items[0];
        const row = midItem ? cacheRef.current.get(midItem.index) : undefined;
        if (row) {
          lastSyncEmitRef.current = now;
          onTimelineAnchor(row.entry.timestampSec, row.entry.timestampNanos);
        }
      }
    }
  }, [autoScroll, filteredCount, onAutoScrollChange, onTimelineAnchor, virtualizer]);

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

  const handleStackLinkClick = async (rawParen: string, packageHint?: string) => {
    const clean = rawParen.slice(1, -1); // e.g. MainActivity.kt:42
    const colon = clean.lastIndexOf(":");
    if (colon > 0) {
      const fileName = clean.slice(0, colon);
      const lineNum = parseInt(clean.slice(colon + 1), 10) || 1;
      try {
        const opened = await invoke<boolean>("open_in_external_editor", {
          commandTemplate: externalEditorCmd,
          projectRoot: projectRoot || null,
          fileName,
          line: lineNum,
          packageHint: packageHint || null,
        });
        if (opened) {
          showToast(t.toastOpenedEditor(clean));
          return;
        }
      } catch {
        // fallback to clipboard
      }
    }
    await navigator.clipboard.writeText(clean);
    showToast(t.toastCopied(clean));
  };

  const renderMessageContent = (entry: LogEntry, isActiveHit: boolean) => {
    const text = entry.message;
    const jsonPayload = useMemoMaybeJson(entry);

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
        return (
          <React.Fragment key={`${keyPrefix}-t-${i}`}>
            {renderStackLinks(part, `${keyPrefix}-${i}`)}
          </React.Fragment>
        );
      });
    };

    const renderStackLinks = (str: string, keyPrefix: string) => {
      const stackRe = /(\([A-Za-z0-9_.$]+\.(?:kt|java|cpp|c|h):\d+\))/g;
      const parts = str.split(stackRe);
      if (parts.length === 1) return str;
      return parts.map((p, idx) => {
        if (idx % 2 === 1) {
          const prevText = parts[idx - 1] ?? "";
          const pkgMatch = prevText.match(/([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+)\.[A-Za-z0-9_$]+\.[A-Za-z0-9_$<>]+\s*$/);
          const packageHint = pkgMatch?.[1];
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
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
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

  const runProcessAction = async (
    action: ProcessAction,
    label: string,
    pkg: string
  ) => {
    setContextMenu(null);
    if (!isLiveDeviceOnline || !deviceSerial) return;
    if (action === "clear_data" || action === "clear_data_restart") {
      if (!window.confirm(t.confirmClearData(pkg))) return;
    }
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

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      {/* Draggable Sticky Column Header */}
      {(formatting.showTag || formatting.showPackage) && (
        <div ref={colHeaderRef} className="log-col-header mono" style={{ fontSize: Math.max(10, fontSize - 1) }}>
          {formatting.showTimestamp && (
            <span className="log-col-header-cell">
              {padOrTruncate(t.colTime, tsWidthChars)}
            </span>
          )}
          {formatting.showPid && (
            <span className="log-col-header-cell" style={{ minWidth: 76 }}>
              {padOrTruncate(t.colPid, pidWidthChars)}
            </span>
          )}
          {formatting.showTag && (
            <span className="log-col-header-cell">
              {padOrTruncate(t.colTag, formatting.tagWidth)}
              <span
                className="col-resizer"
                onMouseDown={(e) => startResizeCol("tag", formatting.tagWidth, e)}
              />
            </span>
          )}
          {formatting.showPackage && (
            <span className="log-col-header-cell">
              {padOrTruncate(t.colPackage, formatting.packageWidth)}
              <span
                className="col-resizer"
                onMouseDown={(e) => startResizeCol("package", formatting.packageWidth, e)}
              />
            </span>
          )}
          <span className="log-col-header-cell" style={{ width: 20 }}>
            {" "}
          </span>
          <span className="log-col-header-cell">{t.colMessage}</span>
        </div>
      )}

      <div className="log-viewport-wrapper" tabIndex={0} onKeyDown={handleContainerKeyDown} style={{ outline: "none" }}>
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
                const displayRow = cacheRef.current.get(vItem.index);
                const prevRow = cacheRef.current.get(vItem.index - 1);

                if (!displayRow) {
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
                      onClick={() => onToggleFoldGroup(entry.id)}
                    >
                      {t.foldedGroupText(
                        displayRow.foldedLabel,
                        displayRow.foldedCount,
                        `${entry.tag}: ${entry.message.slice(0, 90)}`
                      )}
                    </div>
                  );
                }

                if (entry.entryType !== "log") {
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

                return (
                  <div
                    key={vItem.key}
                    data-index={vItem.index}
                    ref={virtualizer.measureElement}
                    className={`log-row ${isRowSelected ? "selected" : ""}`}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: formatting.softWrap ? "100%" : "max-content",
                      minWidth: "100%",
                      transform: `translateY(${vItem.start}px)`,
                    }}
                    onClick={(e) => {
                      if (e.shiftKey && selAnchor !== null) {
                        setSelEnd(vItem.index);
                      } else {
                        setSelAnchor(vItem.index);
                        setSelEnd(vItem.index);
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
              top: Math.min(contextMenu.y, window.innerHeight - 380),
              width: 260,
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

            {isLiveDeviceOnline &&
              (Boolean(contextMenu.entry.packageName || contextMenu.entry.processName) ||
                contextMenu.entry.pid > 0) && (
                <>
                  <div className="popup-divider" />
                  {(() => {
                    const rawPkg =
                      contextMenu.entry.packageName || contextMenu.entry.processName || "";
                    const basePkg = rawPkg.split(":")[0].trim();
                    const hasValidPkg = basePkg.includes(".");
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
                        {hasValidPkg && (
                          <div
                            style={{ padding: "3px 8px", fontSize: 11, color: "var(--text-secondary)" }}
                          >
                            {t.ctxAppActionsTitle(basePkg)}
                          </div>
                        )}
                        {items
                          .filter(() => hasValidPkg)
                          .map((it) => (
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
};

function useMemoMaybeJson(entry: LogEntry): string | null {
  if (!entry.message.includes("{") && !entry.message.includes("[")) return null;
  return extractFirstJsonPayload(entry.message);
}
