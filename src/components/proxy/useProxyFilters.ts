/**
 * @file 网络抓包筛选条件与 Host 过滤浮层状态 Hook（useProxyFilters）
 * 收敛关键词、状态码组、HTTP 方法、仅 JSON 与域名白/黑名单过滤状态、
 * Host 过滤 Popover 定位及键盘/外部点击收起逻辑。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { getModalStackSize } from "../../hooks/useFocusTrap";
import type { I18nMessages } from "../../i18n";
import type { ProxyFlowFilter } from "../../types";
import { parseHostPatterns } from "./proxyStorage";

/** useProxyFilters 输入参数 */
export interface UseProxyFiltersParams {
  initialIncludeHosts: string[];
  initialExcludeHosts: string[];
  onPersistHostFilters: (includeHosts: string[], excludeHosts: string[]) => void;
  showToast: (msg: string) => void;
  tRef: MutableRefObject<I18nMessages>;
}

/** 管理网络抓包多维过滤条件与 Host 过滤 Popover 交互。 */
export function useProxyFilters({
  initialIncludeHosts,
  initialExcludeHosts,
  onPersistHostFilters,
  showToast,
  tRef,
}: UseProxyFiltersParams) {
  const [queryText, setQueryText] = useState("");
  const [statusGroup, setStatusGroup] = useState<string>("all");
  const [methodFilter, setMethodFilter] = useState<string>("ALL");
  const [onlyJson, setOnlyJson] = useState(false);
  const [includeHosts, setIncludeHosts] = useState<string[]>(() => initialIncludeHosts);
  const [excludeHosts, setExcludeHosts] = useState<string[]>(() => initialExcludeHosts);
  const [showHostFilterPopover, setShowHostFilterPopover] = useState(false);
  const [includeHostsDraft, setIncludeHostsDraft] = useState("");
  const [excludeHostsDraft, setExcludeHostsDraft] = useState("");
  const [hostPopoverPos, setHostPopoverPos] = useState<{ left: number; top: number }>({
    left: 12,
    top: 100,
  });

  const hostFilterBtnRef = useRef<HTMLButtonElement | null>(null);
  const hostFilterPopoverRef = useRef<HTMLDivElement | null>(null);
  const showHostFilterPopoverRef = useRef(showHostFilterPopover);
  showHostFilterPopoverRef.current = showHostFilterPopover;
  const includeHostsRef = useRef(includeHosts);
  includeHostsRef.current = includeHosts;
  const excludeHostsRef = useRef(excludeHosts);
  excludeHostsRef.current = excludeHosts;

  const filter: ProxyFlowFilter = useMemo(
    () => ({
      query: queryText.trim() || null,
      method: methodFilter === "ALL" ? null : methodFilter,
      statusGroup: statusGroup === "all" ? null : statusGroup,
      onlyJson,
      includeHosts,
      excludeHosts,
    }),
    [excludeHosts, includeHosts, methodFilter, onlyJson, queryText, statusGroup]
  );

  const hostFilterCount = includeHosts.length + excludeHosts.length;

  const hasActiveFilters =
    queryText.trim().length > 0 ||
    statusGroup !== "all" ||
    methodFilter !== "ALL" ||
    onlyJson ||
    hostFilterCount > 0;

  const updateHostFilters = useCallback(
    (nextInclude: string[], nextExclude: string[]) => {
      includeHostsRef.current = nextInclude;
      excludeHostsRef.current = nextExclude;
      setIncludeHosts(nextInclude);
      setExcludeHosts(nextExclude);
      onPersistHostFilters(nextInclude, nextExclude);
    },
    [onPersistHostFilters]
  );

  const handleToggleHostFilterPopover = useCallback(() => {
    if (showHostFilterPopoverRef.current) {
      setShowHostFilterPopover(false);
      return;
    }
    setIncludeHostsDraft(includeHostsRef.current.join("\n"));
    setExcludeHostsDraft(excludeHostsRef.current.join("\n"));
    const rect = hostFilterBtnRef.current?.getBoundingClientRect();
    if (rect) {
      const width = 300;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
      const top = Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 260));
      setHostPopoverPos({ left, top });
    }
    setShowHostFilterPopover(true);
  }, []);

  const handleApplyHostFilterPopover = useCallback(() => {
    updateHostFilters(
      parseHostPatterns(includeHostsDraft),
      parseHostPatterns(excludeHostsDraft)
    );
    setShowHostFilterPopover(false);
  }, [excludeHostsDraft, includeHostsDraft, updateHostFilters]);

  const handleClearHostFilterPopover = useCallback(() => {
    setIncludeHostsDraft("");
    setExcludeHostsDraft("");
    updateHostFilters([], []);
    setShowHostFilterPopover(false);
  }, [updateHostFilters]);

  const handleIncludeHost = useCallback(
    (host: string) => {
      const clean = host.trim().toLowerCase();
      if (!clean) return;
      const nextInc = includeHostsRef.current.includes(clean)
        ? includeHostsRef.current
        : [...includeHostsRef.current, clean];
      const nextExc = excludeHostsRef.current.filter((p) => p !== clean);
      updateHostFilters(nextInc, nextExc);
      showToast(tRef.current.proxyHostIncludedToast(clean));
    },
    [showToast, tRef, updateHostFilters]
  );

  const handleExcludeHost = useCallback(
    (host: string) => {
      const clean = host.trim().toLowerCase();
      if (!clean) return;
      const nextExc = excludeHostsRef.current.includes(clean)
        ? excludeHostsRef.current
        : [...excludeHostsRef.current, clean];
      const nextInc = includeHostsRef.current.filter((p) => p !== clean);
      updateHostFilters(nextInc, nextExc);
      showToast(tRef.current.proxyHostExcludedToast(clean));
    },
    [showToast, tRef, updateHostFilters]
  );

  useEffect(() => {
    if (!showHostFilterPopover) return;
    const onMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (
        hostFilterPopoverRef.current?.contains(target) ||
        hostFilterBtnRef.current?.contains(target)
      ) {
        return;
      }
      setShowHostFilterPopover(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229 || getModalStackSize() > 0) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        setShowHostFilterPopover(false);
        hostFilterBtnRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [showHostFilterPopover]);

  const handleResetFilters = useCallback(() => {
    setQueryText("");
    setStatusGroup("all");
    setMethodFilter("ALL");
    setOnlyJson(false);
    updateHostFilters([], []);
  }, [updateHostFilters]);

  return {
    queryText,
    setQueryText,
    statusGroup,
    setStatusGroup,
    methodFilter,
    setMethodFilter,
    onlyJson,
    setOnlyJson,
    includeHosts,
    excludeHosts,
    includeHostsRef,
    excludeHostsRef,
    showHostFilterPopover,
    setShowHostFilterPopover,
    includeHostsDraft,
    setIncludeHostsDraft,
    excludeHostsDraft,
    setExcludeHostsDraft,
    hostPopoverPos,
    hostFilterBtnRef,
    hostFilterPopoverRef,
    filter,
    hostFilterCount,
    hasActiveFilters,
    handleToggleHostFilterPopover,
    handleApplyHostFilterPopover,
    handleClearHostFilterPopover,
    handleIncludeHost,
    handleExcludeHost,
    handleResetFilters,
  };
}
