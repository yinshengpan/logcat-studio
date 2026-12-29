/**
 * @file 网络抓包流量列表、详情缓存与实时更新订阅 Hook（useProxyFlows）
 * 维护单飞合并列表刷新、选中流详情按需拉取/脏标记重拉、`@tanstack/react-virtual` 虚拟滚动、
 * 自动贴底跟随与清空抓包记录状态机。
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  onProxyFlowUpdated,
  proxyClearFlows,
  proxyGetFlowDetail,
  proxyListFlows,
} from "../../api/tauri";
import type { I18nMessages } from "../../i18n";
import type { ProxyFlowDetail, ProxyFlowFilter, ProxyFlowSummary } from "../../types";
import { formatBackendError } from "../../utils/errorMessages";

const AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 24;

/** useProxyFlows 输入参数 */
export interface UseProxyFlowsParams {
  filter: ProxyFlowFilter;
  mountedRef: MutableRefObject<boolean>;
  tRef: MutableRefObject<I18nMessages>;
  setErrorMsg: (msg: string | null) => void;
  onPendingBreakpointsCount: (count: number) => void;
  onAfterClear: () => void;
}

/** 管理抓包流量列表、详情加载、虚拟滚动、实时事件推送与清空操作。 */
export function useProxyFlows({
  filter,
  mountedRef,
  tRef,
  setErrorMsg,
  onPendingBreakpointsCount,
  onAfterClear,
}: UseProxyFlowsParams) {
  const [flows, setFlows] = useState<ProxyFlowSummary[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [selectedFlowId, setSelectedFlowId] = useState<number | null>(null);
  const [detail, setDetail] = useState<ProxyFlowDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);

  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const listInFlightRef = useRef(false);
  const listDirtyRef = useRef(false);
  const detailInFlightIdRef = useRef<number | null>(null);
  const detailDirtyRef = useRef(false);
  const selectedFlowIdRef = useRef<number | null>(null);
  selectedFlowIdRef.current = selectedFlowId;
  const detailRef = useRef<ProxyFlowDetail | null>(null);
  detailRef.current = detail;
  const flowsRef = useRef<ProxyFlowSummary[]>(flows);
  flowsRef.current = flows;
  const filterRef = useRef<ProxyFlowFilter>(filter);
  filterRef.current = filter;
  const prevFlowCountRef = useRef(0);
  const isProgrammaticScrollRef = useRef(false);
  const scrollTimerRef = useRef<number | null>(null);
  const clearInFlightRef = useRef(false);
  const onPendingBpRef = useRef(onPendingBreakpointsCount);
  onPendingBpRef.current = onPendingBreakpointsCount;

  useEffect(() => {
    return () => {
      if (scrollTimerRef.current !== null) {
        window.clearTimeout(scrollTimerRef.current);
        scrollTimerRef.current = null;
      }
    };
  }, []);

  const refreshFlowList = useCallback(async (activeFilter?: ProxyFlowFilter) => {
    if (activeFilter) {
      filterRef.current = activeFilter;
    }
    if (clearInFlightRef.current) {
      listDirtyRef.current = true;
      return;
    }
    if (listInFlightRef.current) {
      listDirtyRef.current = true;
      return;
    }
    listInFlightRef.current = true;
    try {
      do {
        if (clearInFlightRef.current) break;
        listDirtyRef.current = false;
        const seq = listSeqRef.current + 1;
        listSeqRef.current = seq;
        try {
          const page = await proxyListFlows(filterRef.current);
          if (!mountedRef.current || listSeqRef.current !== seq || clearInFlightRef.current) continue;
          setFlows(page.items);
          setTotalCount(page.totalCount);
          setTotalBytes(page.totalBytes);
        } catch {
          // 忽略瞬时轮询/刷新失败
        }
      } while (mountedRef.current && listDirtyRef.current && !clearInFlightRef.current);
    } finally {
      listInFlightRef.current = false;
    }
  }, [mountedRef]);

  const fetchFlowDetail = useCallback(
    async (flowId: number, silent = false) => {
      if (silent && detailInFlightIdRef.current === flowId) {
        detailDirtyRef.current = true;
        return;
      }
      const seq = detailSeqRef.current + 1;
      detailSeqRef.current = seq;
      detailInFlightIdRef.current = flowId;
      detailDirtyRef.current = false;
      if (!silent) {
        setDetailLoading(true);
        setDetailError(null);
      }
      try {
        const res = await proxyGetFlowDetail(flowId);
        if (mountedRef.current && detailSeqRef.current === seq) {
          setDetail(res);
          const s = res.summary;
          if (s.decrypted || s.decryptStatus || s.decryptLabel) {
            setFlows((prev) => {
              const idx = prev.findIndex((item) => item.id === s.id);
              if (idx < 0) return prev;
              const cur = prev[idx];
              if (
                cur.decrypted === s.decrypted &&
                cur.decryptStatus === s.decryptStatus &&
                cur.decryptLabel === s.decryptLabel
              ) {
                return prev;
              }
              const next = prev.slice();
              next[idx] = {
                ...cur,
                decrypted: s.decrypted,
                decryptStatus: s.decryptStatus,
                decryptLabel: s.decryptLabel,
              };
              return next;
            });
          }
        }
      } catch (e) {
        if (mountedRef.current && detailSeqRef.current === seq && !silent) {
          setDetailError(formatBackendError(e, tRef.current));
        }
      } finally {
        if (detailSeqRef.current === seq) {
          detailInFlightIdRef.current = null;
          if (mountedRef.current && !silent) {
            setDetailLoading(false);
          }
          if (
            mountedRef.current &&
            detailDirtyRef.current &&
            selectedFlowIdRef.current === flowId
          ) {
            detailDirtyRef.current = false;
            void fetchFlowDetail(flowId, true);
          }
        }
      }
    },
    [mountedRef, tRef]
  );

  // 筛选条件变化时立即刷新列表
  useEffect(() => {
    void refreshFlowList(filter);
  }, [filter, refreshFlowList]);

  // 选中行变化时加载完整详情
  useEffect(() => {
    if (selectedFlowId === null) {
      detailSeqRef.current += 1;
      detailInFlightIdRef.current = null;
      detailDirtyRef.current = false;
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    void fetchFlowDetail(selectedFlowId, false);
  }, [fetchFlowDetail, selectedFlowId]);

  // 订阅后端节流推送的流量更新事件
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onProxyFlowUpdated((ev) => {
      if (disposed) return;
      setTotalCount(ev.flowCount);
      setTotalBytes(ev.totalBytes);
      if (typeof ev.pendingBreakpoints === "number") {
        onPendingBpRef.current(ev.pendingBreakpoints);
      }
      void refreshFlowList();
      const selId = selectedFlowIdRef.current;
      const curDetail = detailRef.current;
      if (selId !== null) {
        if (detailInFlightIdRef.current === selId) {
          detailDirtyRef.current = true;
        } else if (
          curDetail &&
          curDetail.summary.id === selId &&
          (curDetail.summary.state === "active" ||
            curDetail.summary.state === "pending" ||
            curDetail.summary.state === "paused" ||
            curDetail.summary.scheme === "ws" ||
            curDetail.summary.scheme === "wss" ||
            curDetail.summary.isSse)
        ) {
          void fetchFlowDetail(selId, true);
        }
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [fetchFlowDetail, refreshFlowList]);

  const rowVirtualizer = useVirtualizer({
    count: flows.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => 28,
    overscan: 16,
    scrollPaddingStart: 24,
  });

  const scrollToIndexProgrammatically = useCallback(
    (index: number, align: "end" | "auto", resetMs = 120) => {
      isProgrammaticScrollRef.current = true;
      if (scrollTimerRef.current !== null) {
        window.clearTimeout(scrollTimerRef.current);
      }
      rowVirtualizer.scrollToIndex(index, { align });
      scrollTimerRef.current = window.setTimeout(() => {
        isProgrammaticScrollRef.current = false;
        scrollTimerRef.current = null;
      }, resetMs);
    },
    [rowVirtualizer]
  );

  const scrollToBottom = useCallback(() => {
    const count = flowsRef.current.length;
    if (count === 0) return;
    scrollToIndexProgrammatically(count - 1, "end", 120);
  }, [scrollToIndexProgrammatically]);

  // 自动滚动：新流量到达且用户处于贴底跟随状态时滚至底部
  useEffect(() => {
    const prevCount = prevFlowCountRef.current;
    prevFlowCountRef.current = flows.length;
    if (autoScroll && flows.length > prevCount && flows.length > 0) {
      scrollToBottom();
    }
  }, [autoScroll, flows.length, scrollToBottom]);

  // 监听列表手动滚动：向上滚离底部自动暂停跟随，回到底部自动恢复
  const handleListScroll = useCallback(() => {
    if (isProgrammaticScrollRef.current) return;
    const el = listScrollRef.current;
    if (!el || el.scrollHeight <= el.clientHeight) return;
    const distToBottom = el.scrollHeight - (el.scrollTop + el.clientHeight);
    if (distToBottom <= AUTO_SCROLL_BOTTOM_THRESHOLD_PX) {
      setAutoScroll((prev) => (prev ? prev : true));
    } else {
      setAutoScroll((prev) => (prev ? false : prev));
    }
  }, []);

  /** 按需拉取指定行的完整详情，供右键菜单直接触发重放/编辑重放/Mock。 */
  const resolveFlowDetail = useCallback(
    async (row: ProxyFlowSummary): Promise<ProxyFlowDetail | null> => {
      if (detailRef.current?.summary.id === row.id) {
        return detailRef.current;
      }
      try {
        return await proxyGetFlowDetail(row.id);
      } catch (e) {
        setErrorMsg(formatBackendError(e, tRef.current));
        return null;
      }
    },
    [setErrorMsg, tRef]
  );

  const handleClearFlows = useCallback(async () => {
    listSeqRef.current += 1;
    listDirtyRef.current = false;
    detailSeqRef.current += 1;
    detailInFlightIdRef.current = null;
    detailDirtyRef.current = false;
    clearInFlightRef.current = true;
    listSeqRef.current += 1;
    try {
      await proxyClearFlows();
      // 清空完成后再次递增序号，确保任何清空前发出的列表快照都被丢弃
      listSeqRef.current += 1;
      if (!mountedRef.current) return;
      setFlows([]);
      setTotalCount(0);
      setTotalBytes(0);
      setSelectedFlowId(null);
      setDetail(null);
      setDetailError(null);
      onAfterClear();
    } catch (e) {
      if (mountedRef.current) {
        setErrorMsg(formatBackendError(e, tRef.current));
      }
    } finally {
      clearInFlightRef.current = false;
    }
  }, [mountedRef, onAfterClear, setErrorMsg, tRef]);

  return {
    flows,
    totalCount,
    totalBytes,
    selectedFlowId,
    setSelectedFlowId,
    selectedFlowIdRef,
    flowsRef,
    detail,
    detailLoading,
    detailError,
    autoScroll,
    setAutoScroll,
    listScrollRef,
    rowVirtualizer,
    refreshFlowList,
    fetchFlowDetail,
    resolveFlowDetail,
    scrollToBottom,
    scrollToIndexProgrammatically,
    handleListScroll,
    handleClearFlows,
  };
}
