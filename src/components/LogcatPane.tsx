import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { ChevronDown, ChevronUp, SlidersHorizontal, Wifi, X } from "lucide-react";
import {
  AppSettings,
  AutocompleteSuggestions,
  COMPACT_FORMATTING,
  CrashSummaryItem,
  DeviceInfo,
  FilterHistoryItem,
  FoldRule,
  FormattingOptions,
  LogColorScheme,
  PackageAliases,
  PaneState,
  QueryEvalResult,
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

interface LogcatPaneProps {
  t: I18nMessages;
  pane: PaneState;
  aliasesSyncedTick: number;
  isFocused: boolean;
  canCloseSplit: boolean;
  devices: DeviceInfo[];
  settings: AppSettings;
  colors: LogColorScheme;
  aliases: PackageAliases;
  history: FilterHistoryItem[];
  foldRules: FoldRule[];
  onFocus: () => void;
  onUpdatePane: (patch: Partial<PaneState>) => void;
  onSplit: (direction: "horizontal" | "vertical") => void;
  onClosePane: () => void;
  onOpenModifyViews: () => void;
  onOpenAliasesModal: () => void;
  onOpenWifiModal: () => void;
  onOpenScreenshot: (dataUrl: string, model: string) => void;
  onOpenJsonModal: (jsonText: string) => void;
  onOpenRetraceModal: (text: string) => void;
  onSaveHistory: (query: string, toggleStar?: boolean) => void;
  onToggleStarHistory: (id: string) => void;
  onDeleteHistory: (id: string) => void;
  onBindPackageToAlias: (alias: string, pkg: string) => void;
  onAddFoldRule: (rule: FoldRule) => void;
  onImportedFileDevice: (serial: string, filterHint?: string | null) => void;
  onReportStats: (paneId: string, evalRes: QueryEvalResult, streamKey: string) => void;
  onSuggestionsUpdated: (pkgs: string[]) => void;
  timelineSyncEnabled?: boolean;
  timelineSyncTarget?: {
    sourcePaneId: string;
    timestampSec: number;
    timestampNanos: number;
    nonce: number;
  } | null;
  onEmitTimelineAnchor?: (timestampSec: number, timestampNanos: number) => void;
}

export const LogcatPane: React.FC<LogcatPaneProps> = ({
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
  onReportStats,
  onSuggestionsUpdated,
  timelineSyncEnabled = false,
  timelineSyncTarget = null,
  onEmitTimelineAnchor,
}) => {
  const [streamKey, setStreamKey] = useState("");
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
  const [evalVersion, setEvalVersion] = useState(0);
  const [suggestions, setSuggestions] = useState<AutocompleteSuggestions>({
    tags: [],
    packages: [],
    processes: [],
  });
  const [scrollToReq, setScrollToReq] = useState<{ index: number; nonce: number } | null>(null);
  const [findHits, setFindHits] = useState<number[]>([]);
  const [activeFindPos, setActiveFindPos] = useState(-1);
  const [showFmtMenu, setShowFmtMenu] = useState(false);
  const [showIoMenu, setShowIoMenu] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [paneToast, setPaneToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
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
  const [stackCursor, setStackCursor] = useState(-1);
  const [showCrashPanel, setShowCrashPanel] = useState(false);
  const [crashItems, setCrashItems] = useState<CrashSummaryItem[]>([]);
  const [streamStatus, setStreamStatus] = useState<{
    state: string;
    message?: string | null;
    attempt: number;
  } | null>(null);
  const [expandedFoldIds, setExpandedFoldIds] = useState<number[]>([]);
  const findInputRef = useRef<HTMLInputElement>(null);
  const syncTimerRef = useRef<number | null>(null);

  const selectedDevice = useMemo(
    () => devices.find((d) => d.serial === pane.deviceSerial),
    [devices, pane.deviceSerial]
  );
  const isOfflineFile = Boolean(selectedDevice?.isOfflineFile);
  const isLiveDeviceOnline = Boolean(
    selectedDevice && !selectedDevice.isOfflineFile && selectedDevice.state === "device"
  );
  const hasActiveStream = isLiveDeviceOnline || (isOfflineFile && Boolean(streamKey));

  // Auto-select first online device if none selected or saved device is no longer present
  useEffect(() => {
    if (devices.length === 0) return;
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

  // Start / connect to stream when deviceSerial or buffers change
  useEffect(() => {
    if (!pane.deviceSerial) {
      setStreamKey("");
      return;
    }
    if (pane.deviceSerial.startsWith("offline://")) {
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

  // Surface adb connection state (reconnecting / errors) emitted by the backend reader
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
      unlistenPromise.then((fn) => fn());
    };
  }, [streamKey]);

  const syncInflightRef = useRef(false);
  const syncDirtyRef = useRef(false);
  const lastSyncAtRef = useRef(0);

  const runSync = useCallback(async () => {
    if (!streamKey) return;
    if (syncInflightRef.current) {
      syncDirtyRef.current = true;
      return;
    }
    syncInflightRef.current = true;
    lastSyncAtRef.current = Date.now();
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
      setEvalRes(res);
      setEvalVersion((v) => v + 1);
      onReportStats(pane.id, res, streamKey);
    } catch {
      // ignore transient errors
    } finally {
      syncInflightRef.current = false;
      if (syncDirtyRef.current) {
        syncDirtyRef.current = false;
        const elapsed = Date.now() - lastSyncAtRef.current;
        const delay = Math.max(20, 110 - elapsed);
        window.setTimeout(() => runSync(), delay);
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
  ]);

  // Debounced sync when query / options / aliases change
  useEffect(() => {
    if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    syncTimerRef.current = window.setTimeout(() => {
      runSync();
    }, 50);
    return () => {
      if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    };
  }, [runSync, aliases, aliasesSyncedTick]);

  // Listen to backend stream-updated events with throttle coalescing
  useEffect(() => {
    if (!streamKey) return;
    let timer: number | null = null;
    const unlistenPromise = listen<{ streamKey: string }>("stream-updated", (ev) => {
      if (ev.payload.streamKey === streamKey && !pane.isPaused) {
        const elapsed = Date.now() - lastSyncAtRef.current;
        if (elapsed >= 110 && !syncInflightRef.current) {
          runSync();
        } else if (timer === null) {
          timer = window.setTimeout(() => {
            timer = null;
            runSync();
          }, Math.max(20, 110 - elapsed));
        }
      }
    });
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      unlistenPromise.then((fn) => fn());
    };
  }, [streamKey, pane.isPaused, runSync]);

  // Refresh autocomplete suggestions periodically
  useEffect(() => {
    if (!streamKey) return;
    const fetchSug = () => {
      invoke<AutocompleteSuggestions>("get_autocomplete_suggestions", { streamKey })
        .then((sug) => {
          setSuggestions(sug);
          onSuggestionsUpdated(sug.packages);
        })
        .catch(() => {});
    };
    fetchSug();
    const timer = window.setInterval(fetchSug, 3500);
    return () => window.clearInterval(timer);
  }, [streamKey]);

  // Cmd+F find execution
  useEffect(() => {
    if (!pane.findOpen || !pane.findQuery || !streamKey) {
      setFindHits([]);
      setActiveFindPos(-1);
      return;
    }
    const t = window.setTimeout(() => {
      invoke<number[]>("find_in_pane", {
        paneId: pane.id,
        streamKey,
        pattern: pane.findQuery,
        isRegex: pane.findRegex,
        caseSensitive: pane.findCaseSensitive,
      })
        .then((hits) => {
          setFindHits(hits);
          setActiveFindPos(hits.length > 0 ? 0 : -1);
          if (hits.length > 0) {
            setScrollToReq({ index: hits[0], nonce: Date.now() });
          }
        })
        .catch(() => setFindHits([]));
    }, 100);
    return () => window.clearTimeout(t);
  }, [
    pane.findOpen,
    pane.findQuery,
    pane.findRegex,
    pane.findCaseSensitive,
    evalVersion,
    streamKey,
  ]);

  useEffect(() => {
    if (pane.findOpen) {
      setTimeout(() => findInputRef.current?.focus(), 30);
    }
  }, [pane.findOpen]);

  const jumpFindHit = (delta: number) => {
    if (findHits.length === 0) return;
    const nextPos = (activeFindPos + delta + findHits.length) % findHits.length;
    setActiveFindPos(nextPos);
    setScrollToReq({ index: findHits[nextPos], nonce: Date.now() });
  };

  // 汇总面板打开且评估结果刷新时，同步拉取最新的崩溃/ANR 列表
  useEffect(() => {
    if (!showCrashPanel || !streamKey) {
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
  }, [showCrashPanel, streamKey, pane.id, evalVersion]);

  const jumpStackTrace = (delta: number) => {
    const list = evalRes.stacktraceIndices;
    if (list.length === 0) return;
    let nextPos = stackCursor + delta;
    if (nextPos < 0) nextPos = list.length - 1;
    if (nextPos >= list.length) nextPos = 0;
    setStackCursor(nextPos);
    setScrollToReq({ index: list[nextPos], nonce: Date.now() });
  };

  const handleClear = useCallback(async () => {
    if (!streamKey || !isLiveDeviceOnline) return;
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
    const nextId = await invoke<number>("clear_stream_buffer", {
      paneId: pane.id,
      streamKey,
      clearDevice: settings.clearDeviceOnClear,
    });
    onUpdatePane({
      minEntryId: nextId,
      pausedMaxId: null,
      isPaused: false,
      autoScroll: true,
    });
  }, [streamKey, isLiveDeviceOnline, pane.id, settings.clearDeviceOnClear, onUpdatePane]);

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

  useEffect(() => {
    if (!timelineSyncTarget || !streamKey) return;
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

  const handleTogglePause = async () => {
    if (!pane.isPaused) {
      const latest = streamKey
        ? await invoke<number>("get_latest_entry_id", { streamKey })
        : 0;
      onUpdatePane({ isPaused: true, pausedMaxId: latest, autoScroll: false });
    } else {
      onUpdatePane({ isPaused: false, pausedMaxId: null });
    }
  };

  const handleRestart = async () => {
    if (!isLiveDeviceOnline || !pane.deviceSerial) return;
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
    onUpdatePane({
      minEntryId: 0,
      pausedMaxId: null,
      isPaused: false,
      autoScroll: true,
    });
    const key = await invoke<string>("restart_device_stream", {
      serial: pane.deviceSerial,
      buffers: settings.buffers,
    });
    setStreamKey(key);
    window.setTimeout(() => runSync(), 80);
  };

  const handleScreenshot = async () => {
    if (!isLiveDeviceOnline || !pane.deviceSerial) return;
    try {
      const dataUrl = await invoke<string>("take_device_screenshot", {
        serial: pane.deviceSerial,
      });
      onOpenScreenshot(dataUrl, selectedDevice?.model || pane.deviceSerial);
    } catch (e) {
      showPaneToast(t.toastActionFailed(`Screenshot: ${e}`));
    }
  };

  const handleToggleRecord = async () => {
    if (!isLiveDeviceOnline || !pane.deviceSerial) return;
    if (!isRecording) {
      try {
        await invoke("start_screen_record", { serial: pane.deviceSerial });
        setIsRecording(true);
      } catch (e) {
        showPaneToast(t.toastActionFailed(`Screenrecord: ${e}`));
      }
    } else {
      setIsRecording(false);
      const savePath = await saveDialog({
        defaultPath: `recording-${Date.now()}.mp4`,
        filters: [{ name: "MP4 Video", extensions: ["mp4"] }],
      });
      if (savePath) {
        try {
          await invoke("stop_screen_record", {
            serial: pane.deviceSerial,
            savePath,
          });
        } catch (e) {
          showPaneToast(t.toastActionFailed(`Save recording: ${e}`));
        }
      }
    }
  };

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
    await invoke("export_pane_logs", {
      paneId: pane.id,
      streamKey,
      filePath,
      format,
      device: selectedDevice || null,
    });
  };

  const handleImport = async () => {
    setShowIoMenu(false);
    const picked = await openDialog({
      multiple: false,
      filters: [{ name: "Android Studio Logcat", extensions: ["logcat", "json"] }],
    });
    if (typeof picked !== "string") return;
    try {
      const [, serial, filterHint] = await invoke<[DeviceInfo, string, string | null]>(
        "import_logcat_file",
        { filePath: picked }
      );
      onImportedFileDevice(serial, filterHint);
    } catch (e) {
      showPaneToast(t.toastActionFailed(`Import: ${e}`));
    }
  };

  // Detect which alias is currently in query for highlighting the quick alias chip
  const activeAliasInQuery = useMemo(() => {
    for (const key of Object.keys(aliases)) {
      if (new RegExp(`(^|\\s)package:${key}(\\s|$)`, "i").test(pane.query)) {
        return key;
      }
    }
    return null;
  }, [pane.query, aliases]);

  const toggleQuickAlias = (aliasKey: string) => {
    const token = `package:${aliasKey}`;
    const hasExact = new RegExp(`(^|\\s)package:${aliasKey}(\\s|$)`, "i").test(pane.query);
    if (hasExact) {
      const cleaned = pane.query
        .replace(new RegExp(`(^|\\s)package:${aliasKey}(?=\\s|$)`, "ig"), " ")
        .trim()
        .replace(/\s+/g, " ");
      onUpdatePane({ query: cleaned });
    } else {
      // Replace any existing alias token or prepend new package:<alias>
      let base = pane.query;
      for (const k of Object.keys(aliases)) {
        base = base.replace(new RegExp(`(^|\\s)package:${k}(?=\\s|$)`, "ig"), " ");
      }
      base = base.trim().replace(/\s+/g, " ");
      onUpdatePane({ query: base ? `${token} ${base}` : token });
    }
  };

  const setFormatting = (fmt: FormattingOptions) => {
    onUpdatePane({ formatting: fmt });
    setShowFmtMenu(false);
  };

  return (
    <div
      className={`logcat-pane ${isFocused ? "focused-pane" : ""}`}
      onMouseDown={onFocus}
    >
      {paneToast && (
        <div
          role="status"
          style={{
            position: "fixed",
            bottom: 36,
            right: 22,
            maxWidth: 420,
            padding: "6px 12px",
            borderRadius: 6,
            background: "var(--bg-elevated)",
            border: "1px solid var(--border-strong)",
            boxShadow: "var(--shadow-popup)",
            fontSize: 12,
            wordBreak: "break-word",
            zIndex: 1000,
          }}
        >
          {paneToast}
        </div>
      )}
      {/* Top Pane Header: Device Selector + Quick Aliases + Query Bar */}
      <div className="pane-header">
        <div className="device-select-wrap">
          <select
            className="ij-select"
            value={pane.deviceSerial}
            onChange={(e) => onUpdatePane({ deviceSerial: e.target.value, minEntryId: 0 })}
          >
            {devices.length === 0 && <option value="">{t.noDevices}</option>}
            {devices.map((d) => (
              <option key={d.serial} value={d.serial}>
                {d.isOfflineFile
                  ? d.model
                  : `${d.model}${d.androidVersion ? ` (Android ${d.androidVersion}, API ${d.apiLevel ?? "?"})` : ""} [${d.state}]`}
              </option>
            ))}
          </select>

          <button
            className="icon-btn"
            title={t.wifiAdbTitle}
            onClick={onOpenWifiModal}
          >
            <Wifi size={14} />
          </button>
        </div>

        {/* Quick Package Alias Chips (mine, eu, us...) */}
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
            title={t.configureAliasesTip}
            onClick={onOpenAliasesModal}
          >
            <SlidersHorizontal size={12} />
          </button>
        </div>

        <QueryBar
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

      {/* Pane Body: Left Vertical Toolbar + Find Bar + Log Viewport */}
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
            onClick={() => {
              onUpdatePane({ autoScroll: true });
              if (evalRes.filteredCount > 0) {
                setScrollToReq({ index: evalRes.filteredCount - 1, nonce: Date.now() });
              }
            }}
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
            className={`icon-btn ${showCrashPanel ? "active" : ""}`}
            style={{ position: "relative" }}
            title={t.crashSummaryBtn}
            disabled={!hasActiveStream}
            onClick={() => setShowCrashPanel((v) => !v)}
          >
            <CrashSummaryIcon />
            {evalRes.crashCount > 0 && (
              <span className="toolbar-badge">
                {evalRes.crashCount > 99 ? "99+" : evalRes.crashCount}
              </span>
            )}
          </button>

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

          <div style={{ position: "relative" }}>
            <button
              className={`icon-btn ${showFmtMenu ? "active" : ""}`}
              title={t.formattingOptions}
              onClick={() => {
                setShowFmtMenu((v) => !v);
                setShowIoMenu(false);
              }}
            >
              <FormattingIcon />
            </button>
            {showFmtMenu && (
              <div
                className="popup-menu"
                style={{ position: "fixed", left: 38, marginTop: -24, width: 210 }}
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
            title={t.takeScreenshot}
            disabled={!isLiveDeviceOnline}
            onClick={handleScreenshot}
          >
            <ScreenshotIcon />
          </button>

          <button
            className={`icon-btn ${isRecording ? "active" : ""}`}
            title={isRecording ? t.stopRecordScreen : t.recordScreen}
            disabled={!isLiveDeviceOnline}
            onClick={handleToggleRecord}
          >
            <RecordIcon recording={isRecording} />
          </button>

          <div style={{ position: "relative" }}>
            <button
              className={`icon-btn ${showIoMenu ? "active" : ""}`}
              title={t.exportImport}
              onClick={() => {
                setShowIoMenu((v) => !v);
                setShowFmtMenu(false);
              }}
            >
              <ExportImportIcon />
            </button>
            {showIoMenu && (
              <div
                className="popup-menu"
                style={{ position: "fixed", left: 38, marginTop: -24, width: 240 }}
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
          {/* Inline Find Bar (Cmd+F) */}
          {pane.findOpen && (
            <div className="find-bar">
              <input
                ref={findInputRef}
                className="find-input mono"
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

          {/* Error Banner if Query Invalid */}
          {evalRes.queryError && (
            <div
              style={{
                padding: "3px 10px",
                background: "rgba(247, 84, 100, 0.14)",
                borderBottom: "1px solid var(--border-error)",
                color: "var(--border-error)",
                fontSize: 11.5,
              }}
            >
              {t.querySyntaxError} {evalRes.queryError}
            </div>
          )}

          {/* USB Unauthorized / Offline Banner */}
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
                  onClick={() => invoke("list_connected_devices").catch(() => {})}
                >
                  {t.retryBtn}
                </button>
              </div>
            )}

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
            cacheResetKey={`${streamKey}|${pane.id}|${pane.query}|${pane.caseSensitive}|${pane.minEntryId}|${aliasesSyncedTick}|${JSON.stringify(foldRules)}|${expandedFoldIds.join(",")}`}
            evalVersion={evalVersion}
            formatting={pane.formatting}
            fontSize={settings.fontSize}
            colors={colors}
            autoScroll={pane.autoScroll}
            onAutoScrollChange={(enabled) => onUpdatePane({ autoScroll: enabled })}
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
            onUpdateFormatting={(patch) =>
              onUpdatePane({
                formatting: { ...pane.formatting, ...patch, preset: "custom" },
              })
            }
            onToggleFoldGroup={(firstEntryId) =>
              setExpandedFoldIds((prev) =>
                prev.includes(firstEntryId) ? prev : [...prev, firstEntryId]
              )
            }
            onUpdateQuery={(fn) => onUpdatePane({ query: fn(pane.query) })}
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
          />

          {showCrashPanel && (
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
              onClose={() => setShowCrashPanel(false)}
            />
          )}
        </div>
      </div>
    </div>
  );
};
