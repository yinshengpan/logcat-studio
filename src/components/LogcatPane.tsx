/**
 * 单个 Logcat 日志窗格组件（LogcatPane）
 *
 * 每个分屏窗格独立管理一条设备或离线日志流，核心职责包括：
 * 1. 顶部栏：设备选择器（支持在线 ADB 设备与离线 `.logcat`/`.json` 文件）、Wi-Fi ADB 入口、快捷包名别名芯片（mine 等）、查询过滤栏（`QueryBar`）与关闭分屏按钮；
 * 2. 左侧工具栏：清空、暂停/恢复、重启日志流、滚动到底部、上/下异常堆栈跳转、崩溃/ANR 汇总抽屉开关、软换行、列格式预设、向右/向下分屏、设备截图/录屏及导入导出；
 * 3. 状态横幅与查找：Cmd+F 页内查找栏、查询语法错误提示、USB 未授权/离线警告、流重连状态提示（`streamStatus`）；
 * 4. 查询同步与事件联动：采用单飞合并（single-flight coalescing）防抖/节流机制调用 `sync_pane_query`，并联动 `LogViewport` 与非模态 `CrashSummaryDrawer` 以及多窗格时间轴同步。
 */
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
  /** 点击或交互当前窗格时设为焦点的回调 */
  onFocus: () => void;
  /** 更新当前窗格部分状态的回调 */
  onUpdatePane: (patch: Partial<PaneState>) => void;
  /** 向右（horizontal）或向下（vertical）拆分新窗格的回调 */
  onSplit: (direction: "horizontal" | "vertical") => void;
  /** 关闭当前窗格回调 */
  onClosePane: () => void;
  /** 打开“自定义视图列显示”弹窗回调 */
  onOpenModifyViews: () => void;
  /** 打开包名别名配置弹窗回调 */
  onOpenAliasesModal: () => void;
  /** 打开无线调试（Wi-Fi ADB）配对/连接弹窗回调 */
  onOpenWifiModal: () => void;
  /** 打开设备截图预览弹窗回调 */
  onOpenScreenshot: (dataUrl: string, model: string) => void;
  /** 打开 JSON 负载格式化预览弹窗回调 */
  onOpenJsonModal: (jsonText: string) => void;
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
  /** 导入离线日志或文件后通知父组件注册虚拟设备并可选填充默认过滤条件 */
  onImportedFileDevice: (serial: string, filterHint?: string | null) => void;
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
  /** 当前绑定的后端日志流唯一键（在线设备由 start_device_stream 返回，离线文件直接使用 offline:// 标识） */
  const [streamKey, setStreamKey] = useState("");
  /** 最近一次后端查询评估结果（包含过滤行数、尾部热数据、前部淘汰偏移、标记点与异常堆栈索引） */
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
  /** 每次查询评估完成后递增的版本号，驱动视口更新缓存并触发关联面板刷新 */
  const [evalVersion, setEvalVersion] = useState(0);
  /** 查询栏自动补全候选词（Tag / 包名 / 进程名） */
  const [suggestions, setSuggestions] = useState<AutocompleteSuggestions>({
    tags: [],
    packages: [],
    processes: [],
  });
  /** 传递给 LogViewport 的目标行跳转请求 */
  const [scrollToReq, setScrollToReq] = useState<{ index: number; nonce: number } | null>(null);
  /** 页内查找命中的所有过滤行索引及当前高亮游标位置 */
  const [findHits, setFindHits] = useState<number[]>([]);
  const [activeFindPos, setActiveFindPos] = useState(-1);
  const [showFmtMenu, setShowFmtMenu] = useState(false);
  const [showIoMenu, setShowIoMenu] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [paneToast, setPaneToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  /** 展示窗格级 Toast 提示，4 秒后自动消失，并清理上一次残留定时器 */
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
  /** 上/下异常堆栈跳转的当前游标下标 */
  const [stackCursor, setStackCursor] = useState(-1);
  /** 是否展开非模态崩溃/ANR 汇总抽屉面板及当前崩溃列表 */
  const [showCrashPanel, setShowCrashPanel] = useState(false);
  const [crashItems, setCrashItems] = useState<CrashSummaryItem[]>([]);
  /** 后端 ADB 读取器上报的非正常流连接状态（重连中或错误），正常流式传输时置为 null */
  const [streamStatus, setStreamStatus] = useState<{
    state: string;
    message?: string | null;
    attempt: number;
  } | null>(null);
  /** 用户在视口中手动点开展开的折叠分组首行 ID 集合 */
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

  // 若当前未选中设备或已保存设备已断开/移除，自动回退选中首个在线设备（其次列表首项）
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

  // 当选中设备或 ADB 日志缓冲区配置变化时，启动或复用对应设备的后端日志流
  useEffect(() => {
    if (!pane.deviceSerial) {
      setStreamKey("");
      return;
    }
    if (pane.deviceSerial.startsWith("offline://")) {
      // 离线导入文件无需启动 ADB 采集线程，直接将虚拟标识作为 streamKey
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

  // 监听后端流读取器推送的 ADB 连接状态（如正在重连 / 异常报错），用于在窗格顶部显示提示横幅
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

  /** 单飞合并控制标志：避免高吞吐日志下同时并发多个 sync_pane_query 请求 */
  const syncInflightRef = useRef(false);
  /** 若在请求进行期间又有新变化或新日志到达，记为脏标记以便结束后补跑一次 */
  const syncDirtyRef = useRef(false);
  const lastSyncAtRef = useRef(0);

  /** 向后端同步当前窗格的查询条件与折叠配置，获取最新评估结果与尾部热数据 */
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
      // 忽略瞬时通信错误，等待下次流更新或防抖重算恢复
    } finally {
      syncInflightRef.current = false;
      if (syncDirtyRef.current) {
        syncDirtyRef.current = false;
        // 保证两次同步至少间隔 110ms（最小退避 20ms），兼顾实时性与 IPC 负载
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

  // 查询语句、过滤选项、折叠规则或别名变更时，进行 50ms 防抖同步
  useEffect(() => {
    if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    syncTimerRef.current = window.setTimeout(() => {
      runSync();
    }, 50);
    return () => {
      if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    };
  }, [runSync, aliases, aliasesSyncedTick]);

  // 监听后端流增量更新事件（stream-updated），通过 110ms 节流合并策略刷新未暂停的窗格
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

  // 定时（每 3.5 秒）拉取当前流的 Tag/包名/进程名自动补全候选词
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

  // 执行页内查找（Cmd+F）：关键词、正则/大小写选项或日志评估结果变化时防抖 100ms 查询后端命中行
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

  // 打开页内查找栏时自动将焦点移入输入框
  useEffect(() => {
    if (pane.findOpen) {
      setTimeout(() => findInputRef.current?.focus(), 30);
    }
  }, [pane.findOpen]);

  /** 在页内查找命中列表中循环跳转（delta 为 +1 下一个或 -1 上一个） */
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

  /** 在当前过滤结果中循环跳转到上一条或下一条异常堆栈首行 */
  const jumpStackTrace = (delta: number) => {
    const list = evalRes.stacktraceIndices;
    if (list.length === 0) return;
    let nextPos = stackCursor + delta;
    if (nextPos < 0) nextPos = list.length - 1;
    if (nextPos >= list.length) nextPos = 0;
    setStackCursor(nextPos);
    setScrollToReq({ index: list[nextPos], nonce: Date.now() });
  };

  /** 清空当前窗格视图（同时根据全局设置决定是否执行 `adb logcat -c` 清除设备端环形日志） */
  const handleClear = useCallback(async () => {
    if (!streamKey || !isLiveDeviceOnline) return;
    // 立即乐观清零前端视图状态，未清设备端缓存时保留 totalBuffered 与 bufferBytes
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
    // 将 minEntryId 推进至后端返回的基准 ID，实现“仅隐藏清空前的旧日志”
    onUpdatePane({
      minEntryId: nextId,
      pausedMaxId: null,
      isPaused: false,
      autoScroll: true,
    });
  }, [streamKey, isLiveDeviceOnline, pane.id, settings.clearDeviceOnClear, onUpdatePane]);

  // 响应应用级全局快捷键派发的清屏事件（仅当目标 paneId 匹配当前窗格时执行）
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

  // 监听来自其他分屏窗格的时间轴同步广播，查找最接近目标时间戳的日志行并滚动居中
  useEffect(() => {
    if (!timelineSyncTarget || !streamKey) return;
    // 跳过自己发出的同步事件，防止自身重复滚动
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

  /** 切换暂停/恢复显示：暂停时锁定当前最新 entryId 为上限，后台流仍持续采集不丢日志 */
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

  /** 重启当前设备的后端日志采集流，并重置窗格评估状态与游标 */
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

  /** 抓取当前在线设备屏幕截图并打开预览弹窗 */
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

  /** 开始或停止设备屏幕录制，停止时弹出保存对话框拉取 MP4 文件到本地 */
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

  /** 将当前窗格过滤后的日志导出为 Android Studio `.logcat` 格式或纯文本 `.txt` 文件 */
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

  /** 导入外部 `.logcat` / `.json` 日志文件作为离线设备流并切换当前窗格 */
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

  // 检测当前查询语句中激活的包名别名，用于高亮顶部快捷别名芯片
  const activeAliasInQuery = useMemo(() => {
    for (const key of Object.keys(aliases)) {
      if (new RegExp(`(^|\\s)package:${key}(\\s|$)`, "i").test(pane.query)) {
        return key;
      }
    }
    return null;
  }, [pane.query, aliases]);

  /** 点击快捷别名芯片：若已存在则移除；否则替换掉其他已有别名 token 并在查询开头插入 `package:<alias>` */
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
      // 互斥替换掉查询中已有的任意别名 token，再将新的 package:<alias> 拼接到最前面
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
      {/* 窗格顶部栏：设备选择器 + 快捷包名别名芯片 + 查询栏 + 关闭分屏 */}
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

        {/* 快捷包名别名芯片组（mine、eu、us 等） */}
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

      {/* 窗格主体：左侧垂直操作工具栏 + 右侧查找栏/状态横幅/日志视口/崩溃抽屉 */}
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
          {/* 内联页内查找栏（Cmd+F） */}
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

          {/* 查询语法错误提示横幅 */}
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
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() => invoke("list_connected_devices").catch(() => {})}
                >
                  {t.retryBtn}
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

          {/* 非模态崩溃 / ANR 汇总抽屉面板（支持点击直达对应日志行与 R8 还原） */}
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
