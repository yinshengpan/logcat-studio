/**
 * @file 查询筛选栏组件。
 * 实现类 Android Studio Logcat 风格的语法高亮查询框（透明真实输入框 + 底层高亮镜像层双层叠加）、
 * 智能自动补全（键盘上下切换/Tab/Enter 补全/Ctrl+Space 触发）、筛选历史与收藏下拉菜单及匹配条数展示。
 */
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, ChevronDown, ChevronRight, Star, X } from "lucide-react";
import {
  AutocompleteSuggestions,
  FilterHistoryItem,
  PackageAliases,
} from "../types";
import { I18nMessages } from "../i18n";
import { getModalStackSize } from "../hooks/useFocusTrap";
import { onAppEvent } from "../utils/appEvents";
import { DEFAULT_KEYMAP, matchesShortcut } from "../utils/keymap";
import { STORAGE_KEYS } from "../utils/storageKeys";
import {
  AutocompleteItem,
  computeAutocomplete,
  tokenizeQueryForHighlight,
} from "../utils/querySyntax";
import {
  isRecordableFilterQuery,
  MAX_RECENT_FILTER_HISTORY,
} from "../utils/filterHistory";
import { FilterFunnelIcon } from "./Icons";

/** 用户停止输入筛选条件后自动写入历史记录的防抖间隔（毫秒） */
const HISTORY_RECORD_DEBOUNCE_MS = 1000;
/** 本地持久化筛选历史面板分组（收藏 / 最近筛选）展开收起状态的存储键 */
const FILTER_SECTIONS_STORAGE_KEY = STORAGE_KEYS.FILTER_SECTIONS;

interface FilterSectionsCollapsed {
  favorites: boolean;
  recent: boolean;
}

/** 安全读取筛选历史分组展开/收起偏好（兼容 Node 测试与存储受限环境） */
function loadFilterSectionsCollapsed(): FilterSectionsCollapsed {
  try {
    const raw = localStorage.getItem(FILTER_SECTIONS_STORAGE_KEY);
    if (!raw) return { favorites: false, recent: false };
    const parsed = JSON.parse(raw) as Partial<FilterSectionsCollapsed>;
    return {
      favorites: Boolean(parsed.favorites),
      recent: Boolean(parsed.recent),
    };
  } catch {
    return { favorites: false, recent: false };
  }
}

/** 安全持久化筛选历史分组展开/收起偏好 */
function saveFilterSectionsCollapsed(next: FilterSectionsCollapsed): void {
  try {
    localStorage.setItem(FILTER_SECTIONS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略本地存储写入异常
  }
}

/** QueryBar 组件的入参定义。 */
interface QueryBarProps {
  /** 可选窗格 ID（用于响应 Cmd/Ctrl+L 聚焦筛选框事件） */
  paneId?: string;
  /** 国际化文案字典对象。 */
  t: I18nMessages;
  /** 当前筛选查询表达式文本。 */
  query: string;
  /** 查询表达式变更回调。 */
  onChangeQuery: (q: string) => void;
  /** 是否开启区分大小写匹配。 */
  caseSensitive: boolean;
  /** 切换区分大小写状态的回调。 */
  onToggleCaseSensitive: () => void;
  /** 可选语法错误提示（如非法正则表达式），非空时输入框外框标红。 */
  queryError?: string | null;
  /** 当前筛选条件命中的日志总条数。 */
  filteredCount: number;
  /** 包名别名映射表，用于高亮 `package:alias` 与提供别名补全。 */
  aliases: PackageAliases;
  /** 从日志流采集到的 Tag/包名等自动补全候选词集合。 */
  suggestions: AutocompleteSuggestions;
  /** 筛选历史与收藏记录列表。 */
  history: FilterHistoryItem[];
  /** 保存筛选记录到历史/收藏的回调（toggleStar 为 true 时切换收藏状态）。 */
  onSaveHistory: (query: string, toggleStar?: boolean) => void;
  /** 按记录 ID 切换收藏状态的回调。 */
  onToggleStarHistory: (id: string) => void;
  /** 按记录 ID 删除历史记录的回调。 */
  onDeleteHistory: (id: string) => void;
  /** 打开包名别名配置弹窗的回调。 */
  onOpenAliasesModal: () => void;
  /** 触发自动补全的自定义快捷键（缺省为 Ctrl+Space，同时保留 Alt+/ 备选以避开输入法冲突）。 */
  autocompleteShortcut?: string;
  /** 补全与历史弹窗均已收起时按 Esc 将焦点归还给日志视口。 */
  onEscapeToViewport?: () => void;
}

/**
 * 语法高亮日志筛选查询栏组件。
 * @param props 组件属性
 * @param props.t 国际化文案对象
 * @param props.query 当前查询表达式
 * @param props.onChangeQuery 查询变更回调
 * @param props.caseSensitive 是否区分大小写
 * @param props.onToggleCaseSensitive 切换大小写回调
 * @param props.queryError 查询语法错误提示
 * @param props.filteredCount 命中条数
 * @param props.aliases 包名别名表
 * @param props.suggestions 自动补全数据源
 * @param props.history 历史与收藏列表
 * @param props.onSaveHistory 保存历史/收藏回调
 * @param props.onToggleStarHistory 切换收藏回调
 * @param props.onDeleteHistory 删除历史回调
 * @param props.onOpenAliasesModal 打开别名配置弹窗回调
 */
export const QueryBar: React.FC<QueryBarProps> = React.memo(({
  paneId,
  t,
  query,
  onChangeQuery,
  caseSensitive,
  onToggleCaseSensitive,
  queryError,
  filteredCount,
  aliases,
  suggestions,
  history,
  onSaveHistory,
  onToggleStarHistory,
  onDeleteHistory,
  onOpenAliasesModal,
  autocompleteShortcut = DEFAULT_KEYMAP.triggerAutocomplete,
  onEscapeToViewport,
}) => {
  const autoListId = useId();
  const historyListId = useId();
  const errorId = useId();
  const historyBtnRef = useRef<HTMLButtonElement>(null);
  // 真实透明 <input> 引用，用于控制焦点、选区光标位置与横向滚动读取
  const inputRef = useRef<HTMLInputElement>(null);
  // 底层语法高亮渲染层引用，需与 inputRef 保持横向滚动位置同步
  const highlightRef = useRef<HTMLDivElement>(null);
  // 记录当前光标字符索引，供自动补全上下文分析使用
  const [cursorPos, setCursorPos] = useState(0);
  // 是否显示自动补全候选弹窗
  const [showAuto, setShowAuto] = useState(false);
  // 当前键盘高亮选中的补全项下标
  const [autoIndex, setAutoIndex] = useState(0);
  // 是否显示筛选历史与收藏下拉列表
  const [showHistory, setShowHistory] = useState(false);
  // 筛选历史下拉内「收藏」与「最近筛选」分组的展开/收起状态（持久化至 localStorage）
  const [sectionsCollapsed, setSectionsCollapsed] = useState<FilterSectionsCollapsed>(
    loadFilterSectionsCollapsed
  );
  const toggleFavoritesCollapsed = () => {
    setSectionsCollapsed((prev) => {
      const next = { ...prev, favorites: !prev.favorites };
      saveFilterSectionsCollapsed(next);
      return next;
    });
  };
  const toggleRecentCollapsed = () => {
    setSectionsCollapsed((prev) => {
      const next = { ...prev, recent: !prev.recent };
      saveFilterSectionsCollapsed(next);
      return next;
    });
  };
  // 当前键盘高亮选中的历史记录下标
  const [historyIndex, setHistoryIndex] = useState(0);
  const historyIndexRef = useRef(0);
  historyIndexRef.current = historyIndex;
  // 历史菜单容器引用，用于键盘导航时自动 scrollIntoView
  const historyMenuRef = useRef<HTMLDivElement>(null);
  // 记录输入法（IME）拼词状态，兼容 WKWebView / WebView2 下 Enter 上屏误触问题
  const isComposingRef = useRef(false);
  const justPastedRef = useRef(false);
  const justPastedRafRef = useRef<number | null>(null);
  // 整个查询栏容器引用，用于检测点击外部区域时关闭弹出菜单
  const containerRef = useRef<HTMLDivElement>(null);
  // 自动补全列表容器引用，用于键盘上下键切换时自动 scrollIntoView
  const autoMenuRef = useRef<HTMLDivElement>(null);
  // 仅在用户真实编辑后才允许防抖/失焦自动记入历史，避免挂载或切换标签页时误刷新时间戳
  const pendingEditRef = useRef(false);
  const recordTimerRef = useRef<number | null>(null);
  const compositionEndTimerRef = useRef<number | null>(null);
  const latestQueryRef = useRef(query);
  latestQueryRef.current = query;
  const latestQueryErrorRef = useRef(queryError);
  latestQueryErrorRef.current = queryError;
  const onSaveHistoryRef = useRef(onSaveHistory);
  onSaveHistoryRef.current = onSaveHistory;

  const cancelPendingRecord = () => {
    if (recordTimerRef.current !== null) {
      window.clearTimeout(recordTimerRef.current);
      recordTimerRef.current = null;
    }
  };

  const commitPendingQuery = () => {
    cancelPendingRecord();
    if (!pendingEditRef.current) return;
    // 拼词期间保留 pendingEditRef，等待 onCompositionEnd 后重新调度落盘
    if (isComposingRef.current) return;
    pendingEditRef.current = false;
    if (isRecordableFilterQuery(latestQueryRef.current, latestQueryErrorRef.current)) {
      onSaveHistoryRef.current(latestQueryRef.current.trim(), false);
    }
  };

  const schedulePendingRecord = () => {
    cancelPendingRecord();
    recordTimerRef.current = window.setTimeout(() => {
      recordTimerRef.current = null;
      commitPendingQuery();
    }, HISTORY_RECORD_DEBOUNCE_MS);
  };

  // 组件卸载时清理输入法定时器并提交尚未落盘的用户编辑，避免快速切换标签页丢掉刚输入的筛选条件
  useEffect(() => {
    return () => {
      if (compositionEndTimerRef.current !== null) {
        window.clearTimeout(compositionEndTimerRef.current);
        compositionEndTimerRef.current = null;
      }
      if (justPastedRafRef.current !== null) {
        window.cancelAnimationFrame(justPastedRafRef.current);
        justPastedRafRef.current = null;
      }
      commitPendingQuery();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 将查询文本拆分为词法 Token 序列，驱动底层高亮层渲染不同颜色
  const tokens = useMemo(
    () => tokenizeQueryForHighlight(query, aliases),
    [query, aliases]
  );

  // 外部更新 query（清空按钮、快捷级别芯片、别名、历史记录）后同步高亮层横向滚动偏移
  useEffect(() => {
    syncScroll();
  }, [query]);

  // 仅在补全弹窗打开时计算当前光标位置对应的候选补全项，避免无谓计算
  const autoItems: AutocompleteItem[] = useMemo(() => {
    if (!showAuto) return [];
    return computeAutocomplete(query, cursorPos, suggestions, aliases, t);
  }, [showAuto, query, cursorPos, suggestions, aliases, t]);

  // 渲染期同步夹紧高亮下标，避免候选列表收缩到 useEffect 重置前按 Enter/Tab 越界取 undefined
  const safeAutoIndex = autoItems.length > 0 ? Math.min(autoIndex, autoItems.length - 1) : 0;

  // 候选列表长度或查询文本变化时重置高亮下标到第一项
  useEffect(() => {
    setAutoIndex(0);
  }, [autoItems.length, query]);

  // 键盘上下导航补全列表时自动滚动使高亮项保持在可视区域内
  useEffect(() => {
    if (!showAuto) return;
    autoMenuRef.current
      ?.querySelector(".popup-item.highlighted")
      ?.scrollIntoView({ block: "nearest" });
  }, [safeAutoIndex, showAuto]);

  // 监听 Cmd/Ctrl+L 聚焦筛选框事件，聚焦并全选当前查询内容
  useEffect(() => {
    if (!paneId) return;
    return onAppEvent("logcat-focus-query", (targetPaneId) => {
      if (targetPaneId === paneId) {
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    });
  }, [paneId]);

  // 监听文档级 mousedown，点击查询栏及 Portal 弹层外部时收起自动补全与历史下拉面板
  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        containerRef.current &&
        !containerRef.current.contains(target) &&
        !(autoMenuRef.current && autoMenuRef.current.contains(target)) &&
        !(historyMenuRef.current && historyMenuRef.current.contains(target))
      ) {
        setShowAuto(false);
        setShowHistory(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  // 为 Portal 下拉面板计算相对视口定位，避免在窄/矮分屏裁切，并忽略无关日志区滚动
  const [menuRect, setMenuRect] = useState<{
    left: number;
    top: number;
    bottom: number;
    width: number;
  } | null>(null);
  useLayoutEffect(() => {
    if (!showAuto && !showHistory) {
      setMenuRect(null);
      return;
    }
    const update = () => {
      const r = containerRef.current?.getBoundingClientRect();
      if (!r) return;
      const next = { left: r.left, top: r.top, bottom: r.bottom, width: r.width };
      setMenuRect((prev) =>
        prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.bottom === next.bottom &&
        prev.width === next.width
          ? prev
          : next
      );
    };
    const onScroll = (ev: Event) => {
      const anchor = containerRef.current;
      if (anchor && ev.target instanceof Node && ev.target.contains(anchor)) {
        update();
      }
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [showAuto, showHistory, query]);

  const isStarred = useMemo(
    () => history.some((h) => h.query === query.trim() && h.starred),
    [history, query]
  );

  // 应用选中的补全建议：替换当前词法片段、计算新光标位置，并在以冒号结尾的键名后继续保持补全菜单展开以提示键值
  const applyAutocomplete = (item: AutocompleteItem) => {
    const needsSpace =
      !item.insertText.endsWith(":") &&
      (item.replaceEnd >= query.length || !/\s/.test(query[item.replaceEnd]));
    const suffix = needsSpace ? " " : "";
    const next =
      query.slice(0, item.replaceStart) +
      item.insertText +
      suffix +
      query.slice(item.replaceEnd);
    const nextCursor = item.replaceStart + item.insertText.length + suffix.length;
    onChangeQuery(next);
    setCursorPos(nextCursor);
    pendingEditRef.current = true;
    schedulePendingRecord();
    // 等待 React 完成受控 input 的 value 更新后再恢复焦点、选区光标与横向滚动对齐
    requestAnimationFrame(() => {
      if (item.isUnconfiguredAlias) {
        setShowAuto(false);
        onOpenAliasesModal();
        return;
      }
      if (inputRef.current) {
        inputRef.current.focus();
        inputRef.current.setSelectionRange(nextCursor, nextCursor);
        syncScroll();
      }
      if (item.insertText.endsWith(":")) {
        setShowAuto(true);
      } else {
        setShowAuto(false);
      }
    });
  };

  // 将底层高亮镜像层的 scrollLeft 与真实输入框对齐，保证超长查询横向滚动时不出现文字错位
  const syncScroll = () => {
    if (inputRef.current && highlightRef.current) {
      highlightRef.current.scrollLeft = inputRef.current.scrollLeft;
    }
  };

  // 历史记录拆分为「收藏」与「最近筛选」两组，组内按最近使用时间倒序排列
  const favoriteItems = useMemo(
    () => history.filter((item) => item.starred).sort((a, b) => b.lastUsedAt - a.lastUsedAt),
    [history]
  );
  const recentItems = useMemo(
    () => history.filter((item) => !item.starred).sort((a, b) => b.lastUsedAt - a.lastUsedAt),
    [history]
  );
  const totalHistoryCount = favoriteItems.length + recentItems.length;
  // 键盘导航与 aria-activedescendant 仅绑定当前展开分组内的可见条目，避免盲选隐藏项
  const visibleHistory = useMemo(() => {
    const out: FilterHistoryItem[] = [];
    if (!sectionsCollapsed.favorites) out.push(...favoriteItems);
    if (!sectionsCollapsed.recent) out.push(...recentItems);
    return out;
  }, [favoriteItems, recentItems, sectionsCollapsed.favorites, sectionsCollapsed.recent]);

  // 打开历史下拉菜单时重置高亮游标到首项，并同步其他分屏可能更新的分组折叠状态
  useEffect(() => {
    if (showHistory) {
      setHistoryIndex(0);
      setSectionsCollapsed(loadFilterSectionsCollapsed());
    }
  }, [showHistory]);

  // 可见历史列表长度缩减时钳制高亮索引，防止越界
  useEffect(() => {
    if (!showHistory) return;
    setHistoryIndex((i) => {
      if (visibleHistory.length === 0) return 0;
      return Math.min(i, visibleHistory.length - 1);
    });
  }, [visibleHistory.length, showHistory]);

  // 键盘上下导航历史列表时自动滚动使高亮项保持在可视区域内
  useEffect(() => {
    if (!showHistory) return;
    historyMenuRef.current
      ?.querySelector(".popup-item.highlighted")
      ?.scrollIntoView({ block: "nearest" });
  }, [historyIndex, showHistory]);

  // 历史下拉展开期间监听键盘方向键、Enter 与 Esc，提供完整键盘流交互
  useEffect(() => {
    if (!showHistory) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || isComposingRef.current) return;
      if (getModalStackSize() > 0) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setShowHistory(false);
        requestAnimationFrame(() => historyBtnRef.current?.focus({ preventScroll: true }));
        return;
      }
      if (e.key === "Tab") {
        // 焦点位于历史下拉内部的收藏/删除/折叠按钮上时放行 Tab 导航；仅在离开下拉区域时关闭菜单
        const active = document.activeElement;
        if (historyMenuRef.current?.contains(active)) {
          requestAnimationFrame(() => {
            if (!historyMenuRef.current?.contains(document.activeElement)) {
              setShowHistory(false);
            }
          });
          return;
        }
        setShowHistory(false);
        return;
      }
      if (visibleHistory.length === 0) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        setHistoryIndex((i) => (i + 1) % visibleHistory.length);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        setHistoryIndex((i) => (i - 1 + visibleHistory.length) % visibleHistory.length);
      } else if (e.key === "Home") {
        e.preventDefault();
        e.stopPropagation();
        setHistoryIndex(0);
      } else if (e.key === "End") {
        e.preventDefault();
        e.stopPropagation();
        setHistoryIndex(visibleHistory.length - 1);
      } else if (e.key === "Enter") {
        // 若当前焦点已落在历史下拉内的按钮（折叠分组、收藏、删除）上，交由按钮自身触发点击
        const target = e.target as HTMLElement | null;
        if (target?.closest("button") && historyMenuRef.current?.contains(target)) {
          return;
        }
        const picked = visibleHistory[historyIndexRef.current];
        if (!picked) return;
        e.preventDefault();
        e.stopPropagation();
        cancelPendingRecord();
        pendingEditRef.current = false;
        onChangeQuery(picked.query);
        onSaveHistoryRef.current(picked.query, false);
        setShowHistory(false);
        requestAnimationFrame(() => inputRef.current?.focus());
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [showHistory, visibleHistory, onChangeQuery]);

  const renderHistoryItem = (item: FilterHistoryItem, visibleIdx: number) => (
    <div
      key={item.id}
      id={`${historyListId}-opt-${visibleIdx}`}
      role="option"
      aria-selected={visibleIdx === historyIndex}
      className={`popup-item ${visibleIdx === historyIndex ? "highlighted" : ""}`}
      onMouseEnter={() => setHistoryIndex(visibleIdx)}
      onClick={() => {
        cancelPendingRecord();
        pendingEditRef.current = false;
        onChangeQuery(item.query);
        onSaveHistoryRef.current(item.query, false);
        setShowHistory(false);
        requestAnimationFrame(() => inputRef.current?.focus());
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
        {item.name && (
          <span style={{ fontWeight: 600, color: "var(--syn-name)", fontSize: 12 }}>
            {item.name}
          </span>
        )}
        <span
          className="mono"
          style={{
            fontSize: 11.5,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {item.query}
        </span>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
        <button
          type="button"
          tabIndex={0}
          className={`icon-btn ${item.starred ? "active" : ""}`}
          title={t.toggleFavTip}
          aria-label={t.toggleFavTip}
          onClick={(e) => {
            e.stopPropagation();
            onToggleStarHistory(item.id);
          }}
        >
          <Star size={12} aria-hidden="true" fill={item.starred ? "currentColor" : "none"} />
        </button>
        <button
          type="button"
          tabIndex={0}
          className="icon-btn"
          title={t.removeTip}
          aria-label={t.removeTip}
          onClick={(e) => {
            e.stopPropagation();
            onDeleteHistory(item.id);
          }}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>
    </div>
  );

  return (
    <div
      ref={containerRef}
      className={`query-bar-outer ${queryError ? "has-error" : ""}`}
    >
      {/* 内层容器隔离水平溢出裁切与 container query，避免裁切外层绝对定位的语法错误横幅 */}
      <div className="query-bar-inner">
        {/* 筛选历史与收藏按钮 */}
        <button
          ref={historyBtnRef}
          type="button"
          className={`icon-btn ${showHistory ? "active" : ""}`}
          title={t.filterHistoryTitle}
          aria-label={t.filterHistoryTitle}
          aria-haspopup="listbox"
          aria-expanded={showHistory}
          aria-controls={showHistory && totalHistoryCount > 0 ? historyListId : undefined}
          aria-activedescendant={
            showHistory && visibleHistory[historyIndex]
              ? `${historyListId}-opt-${historyIndex}`
              : undefined
          }
          onClick={() => {
            setShowHistory((v) => !v);
            setShowAuto(false);
          }}
          onKeyDown={(e) => {
            if (!showHistory && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              e.preventDefault();
              setShowHistory(true);
              setShowAuto(false);
            }
          }}
        >
          <FilterFunnelIcon size={14} />
        </button>

        {/* 语法高亮查询输入框（双层叠加：底层为仅视觉着色层，上层为透明原生 input 承载光标与输入法） */}
        <div className="query-editor-wrap">
          <div ref={highlightRef} className="query-highlight-layer" aria-hidden="true">
            {tokens.map((t, i) => (
              <span key={i} className={`syn-${t.kind}`}>
                {t.text}
              </span>
            ))}
          </div>
          <input
            ref={inputRef}
            className="query-input-real"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={showAuto && autoItems.length > 0}
            aria-controls={showAuto && autoItems.length > 0 ? autoListId : undefined}
            aria-activedescendant={
              showAuto && autoItems[safeAutoIndex] ? `${autoListId}-opt-${safeAutoIndex}` : undefined
            }
            aria-invalid={Boolean(queryError)}
            aria-describedby={queryError ? errorId : undefined}
            aria-label={t.queryPlaceholder}
            value={query}
            spellCheck={false}
            autoComplete="off"
            placeholder={t.queryPlaceholder}
            onPaste={() => {
              justPastedRef.current = true;
              if (justPastedRafRef.current !== null) {
                window.cancelAnimationFrame(justPastedRafRef.current);
              }
              // 若粘贴为空或被拦截未触发 onChange，下一帧自动复位标记避免吞掉后续首次键入的补全
              justPastedRafRef.current = window.requestAnimationFrame(() => {
                justPastedRafRef.current = null;
                justPastedRef.current = false;
              });
            }}
            onChange={(e) => {
              const fromPaste = justPastedRef.current;
              justPastedRef.current = false;
              if (justPastedRafRef.current !== null) {
                window.cancelAnimationFrame(justPastedRafRef.current);
                justPastedRafRef.current = null;
              }
              onChangeQuery(e.target.value);
              setCursorPos(e.target.selectionStart ?? e.target.value.length);
              setShowAuto(!fromPaste && !isComposingRef.current);
              setShowHistory(false);
              pendingEditRef.current = true;
              schedulePendingRecord();
              window.requestAnimationFrame(syncScroll);
            }}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              if (compositionEndTimerRef.current !== null) {
                window.clearTimeout(compositionEndTimerRef.current);
              }
              compositionEndTimerRef.current = window.setTimeout(() => {
                compositionEndTimerRef.current = null;
                isComposingRef.current = false;
                if (pendingEditRef.current) {
                  schedulePendingRecord();
                }
              }, 0);
            }}
            onBlur={() => {
              commitPendingQuery();
            }}
            onScroll={syncScroll}
            onFocus={() => {
              setShowHistory(false);
            }}
            onClick={(e) => {
              setShowHistory(false);
              setCursorPos(e.currentTarget.selectionStart ?? query.length);
            }}
            onKeyUp={(e) => {
              setCursorPos(e.currentTarget.selectionStart ?? query.length);
              syncScroll();
            }}
            onKeyDown={(e) => {
              // 输入法拼词期间忽略所有快捷键与 Enter 提交，避免中文/日文等确认上屏时误触补全或历史
              if (e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current) {
                return;
              }
              // 按自定义 Keymap 唤起自动补全；默认方案下额外保留纯 Alt+/ 备选以避开 Windows 中文输入法冲突
              const useDefaultFallback =
                autocompleteShortcut === DEFAULT_KEYMAP.triggerAutocomplete &&
                e.altKey &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.shiftKey &&
                (e.code === "Slash" || e.key === "/");
              if (matchesShortcut(e.nativeEvent, autocompleteShortcut) || useDefaultFallback) {
                e.preventDefault();
                e.stopPropagation();
                setCursorPos(e.currentTarget.selectionStart ?? query.length);
                setShowHistory(false);
                setShowAuto(true);
                return;
              }
              // 补全弹窗可见时拦截上下方向键、Tab/Enter 与 Escape 用于导航和确认
              if (showAuto && autoItems.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setAutoIndex((i) => (i + 1) % autoItems.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setAutoIndex((i) => (i - 1 + autoItems.length) % autoItems.length);
                  return;
                }
                if (e.key === "Tab" || e.key === "Enter") {
                  e.preventDefault();
                  const chosen = autoItems[safeAutoIndex];
                  if (chosen) applyAutocomplete(chosen);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setShowAuto(false);
                  return;
                }
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                if (showHistory) {
                  setShowHistory(false);
                  return;
                }
                if (showAuto) {
                  setShowAuto(false);
                  return;
                }
                inputRef.current?.blur();
                onEscapeToViewport?.();
                return;
              } else if (e.key === "Enter" && query.trim()) {
                // 未打开补全时按 Enter 立即将当前有效查询记录到筛选历史
                cancelPendingRecord();
                pendingEditRef.current = false;
                if (isRecordableFilterQuery(query, queryError)) {
                  onSaveHistory(query.trim(), false);
                }
              }
            }}
          />
        </div>

        {/* 匹配日志条数徽标 */}
        <span className="query-count-badge" title={t.filteredLinesTip}>
          {filteredCount.toLocaleString()}
        </span>

        {/* 区分大小写开关 (Aa) */}
        <button
          type="button"
          className={`icon-btn ${caseSensitive ? "active" : ""}`}
          title={t.matchCaseTip}
          aria-label={t.matchCaseTip}
          aria-pressed={caseSensitive}
          onClick={onToggleCaseSensitive}
          style={{ fontSize: 11, fontWeight: 700 }}
        >
          Aa
        </button>

        {/* 收藏 / 保存到常用筛选 */}
        <button
          type="button"
          className={`icon-btn ${isStarred ? "active" : ""}`}
          title={isStarred ? t.savedFavTip : t.saveFavTip}
          aria-label={isStarred ? t.savedFavTip : t.saveFavTip}
          aria-pressed={isStarred}
          disabled={!query.trim()}
          onClick={() => query.trim() && onSaveHistory(query.trim(), true)}
        >
          <Star size={13} strokeWidth={1.5} aria-hidden="true" fill={isStarred ? "currentColor" : "none"} />
        </button>

        {/* 清空筛选条件按钮 */}
        {query && (
          <button
            type="button"
            className="icon-btn"
            title={t.clearFilterTip}
            aria-label={t.clearFilterTip}
            onClick={() => {
              commitPendingQuery();
              onChangeQuery("");
              inputRef.current?.focus();
            }}
          >
            <X size={13} strokeWidth={1.5} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* 查询语法错误内联提示条（锚定在查询栏正下方，不挤占布局且不拦截输入交互） */}
      {queryError && (
        <div id={errorId} className="query-error-banner" role="alert">
          <AlertCircle size={13} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span className="query-error-banner-text">
            {t.querySyntaxError} {queryError}
          </span>
        </div>
      )}

      {/* 自动补全候选弹出菜单（Portal 到 body，底部空间不足时向上翻转防止遮挡输入框） */}
      {showAuto && autoItems.length > 0 && menuRect && createPortal(
        (() => {
          const spaceBelow = window.innerHeight - menuRect.bottom;
          const spaceAbove = menuRect.top;
          const openUp = spaceBelow < 180 && spaceAbove > spaceBelow;
          return (
            <div
              ref={autoMenuRef}
              className="popup-menu"
              style={{
                position: "fixed",
                ...(openUp
                  ? {
                      bottom: window.innerHeight - menuRect.top + 4,
                      maxHeight: Math.max(120, Math.min(280, spaceAbove - 12)),
                    }
                  : {
                      top: menuRect.bottom + 4,
                      maxHeight: Math.max(120, Math.min(280, spaceBelow - 12)),
                    }),
                left: Math.max(8, Math.min(menuRect.left + 26, window.innerWidth - 280)),
                width: Math.max(260, Math.min(menuRect.width - 26, window.innerWidth - 16)),
                zIndex: 1050,
              }}
            >
          <div id={autoListId} role="listbox" aria-label={t.queryPlaceholder}>
          {autoItems.map((item, idx) => (
            <div
              key={`${item.kind}-${item.label}-${idx}`}
              id={`${autoListId}-opt-${idx}`}
              role="option"
              aria-selected={idx === safeAutoIndex}
              className={`popup-item ${idx === safeAutoIndex ? "highlighted" : ""}`}
              onMouseDown={(e) => {
                e.preventDefault();
                applyAutocomplete(item);
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <span
                  style={{
                    fontSize: 10,
                    padding: "1px 4px",
                    borderRadius: 3,
                    background: "var(--bg-pill)",
                    color:
                      item.kind === "alias"
                        ? "var(--syn-alias)"
                        : item.kind === "key"
                        ? "var(--syn-key)"
                        : "var(--text-secondary)",
                    fontWeight: 600,
                    textTransform: "uppercase",
                  }}
                >
                  {t.acKindLabels[item.kind] ?? item.kind}
                </span>
                <span className="mono" style={{ fontSize: 12 }}>
                  {item.label}
                </span>
              </div>
              <span className="popup-item-sub">{item.detail}</span>
            </div>
          ))}
          </div>
          <div className="popup-divider" />
          <div
            className="popup-item"
            onMouseDown={(e) => {
              e.preventDefault();
              setShowAuto(false);
              onOpenAliasesModal();
            }}
          >
            <span style={{ color: "var(--accent)", fontWeight: 500 }}>
              {t.configureAliasesMenu}
            </span>
          </div>
        </div>
          );
        })(),
        document.body
      )}

      {/* 筛选历史与收藏下拉菜单（Portal 到 body，底部空间不足时向上翻转防止遮挡输入框） */}
      {showHistory && menuRect && createPortal(
        (() => {
          const spaceBelow = window.innerHeight - menuRect.bottom;
          const spaceAbove = menuRect.top;
          const openUp = spaceBelow < 180 && spaceAbove > spaceBelow;
          return (
            <div
              ref={historyMenuRef}
              className="popup-menu"
              style={{
                position: "fixed",
                ...(openUp
                  ? {
                      bottom: window.innerHeight - menuRect.top + 4,
                      maxHeight: Math.max(140, Math.min(340, spaceAbove - 12)),
                    }
                  : {
                      top: menuRect.bottom + 4,
                      maxHeight: Math.max(140, Math.min(340, spaceBelow - 12)),
                    }),
                left: Math.max(8, Math.min(menuRect.left, window.innerWidth - Math.min(440, window.innerWidth - 16) - 8)),
                width: Math.min(440, window.innerWidth - 16),
                zIndex: 1050,
              }}
            >
          <div
            style={{
              padding: "4px 8px",
              fontSize: 11,
              fontWeight: 600,
              color: "var(--text-secondary)",
              display: "flex",
              justifyContent: "space-between",
            }}
          >
            <span>{t.historyHeaderTitle}</span>
            <span>{t.historyClickHint}</span>
          </div>
          <div className="popup-divider" />
          {totalHistoryCount === 0 ? (
            <div style={{ padding: "10px 8px", color: "var(--text-muted)", fontSize: 12 }}>
              {t.historyEmpty}
            </div>
          ) : (
            <div
              id={historyListId}
              role="listbox"
              aria-label={t.historyHeaderTitle}
            >
              {favoriteItems.length > 0 && (
                <>
                  <button
                    type="button"
                    tabIndex={0}
                    className="popup-section-toggle"
                    aria-expanded={!sectionsCollapsed.favorites}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={toggleFavoritesCollapsed}
                  >
                    {sectionsCollapsed.favorites ? (
                      <ChevronRight size={12} strokeWidth={1.8} aria-hidden="true" />
                    ) : (
                      <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" />
                    )}
                    <span>{t.historyFavoritesSection(favoriteItems.length)}</span>
                  </button>
                  {!sectionsCollapsed.favorites &&
                    favoriteItems.map((item, idx) => renderHistoryItem(item, idx))}
                </>
              )}
              {favoriteItems.length > 0 && recentItems.length > 0 && (
                <div className="popup-divider" role="presentation" />
              )}
              {recentItems.length > 0 && (
                <>
                  <button
                    type="button"
                    tabIndex={0}
                    className="popup-section-toggle"
                    aria-expanded={!sectionsCollapsed.recent}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={toggleRecentCollapsed}
                  >
                    {sectionsCollapsed.recent ? (
                      <ChevronRight size={12} strokeWidth={1.8} aria-hidden="true" />
                    ) : (
                      <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" />
                    )}
                    <span>
                      {t.historyRecentSection(recentItems.length, MAX_RECENT_FILTER_HISTORY)}
                    </span>
                  </button>
                  {!sectionsCollapsed.recent &&
                    recentItems.map((item, idx) =>
                      renderHistoryItem(
                        item,
                        (sectionsCollapsed.favorites ? 0 : favoriteItems.length) + idx
                      )
                    )}
                </>
              )}
            </div>
          )}
        </div>
          );
        })(),
        document.body
      )}
    </div>
  );
});

QueryBar.displayName = "QueryBar";
