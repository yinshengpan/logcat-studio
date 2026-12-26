/**
 * @file 窗格页内查找（Cmd/Ctrl+F）状态与防抖检索 Hook。
 * 通过 `lastFindSpecRef` 区分“查询词变化”与“实时日志刷新”，确保流式新日志到达时不抢占滚动位置。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { findInPane } from "../api/tauri";
import { onAppEvent } from "../utils/appEvents";

export interface UsePaneSearchParams {
  paneId: string;
  streamKey: string;
  findOpen: boolean;
  findQuery: string;
  findRegex: boolean;
  findCaseSensitive: boolean;
  evalVersion: number;
  frontEvicted?: number;
  onScrollToIndex: (req: { index: number; nonce: number; alignEnd?: boolean }) => void;
}

export interface UsePaneSearchResult {
  findInputRef: React.RefObject<HTMLInputElement | null>;
  findHits: number[];
  activeFindPos: number;
  findError: string | null;
  jumpFindHit: (delta: number) => void;
  resetFindResults: () => void;
}

/**
 * 满缓冲前部淘汰时同步偏移本地查找命中下标与激活游标（返回 `null` 表示无需偏移，例如全量失效哨兵或无命中）。
 */
export function shiftFindHitsOnEviction(
  prevHits: number[],
  prevPos: number,
  frontEvicted: number
): { hits: number[]; activePos: number; anchor: number | null } | null {
  if (frontEvicted <= 0 || frontEvicted >= 1_000_000_000 || prevHits.length === 0) {
    return null;
  }
  let evictedHits = 0;
  const shifted: number[] = [];
  for (const idx of prevHits) {
    const next = idx - frontEvicted;
    if (next >= 0) shifted.push(next);
    else evictedHits += 1;
  }
  const activePos =
    shifted.length === 0 ? -1 : Math.max(0, Math.min(prevPos - evictedHits, shifted.length - 1));
  return {
    hits: shifted,
    activePos,
    anchor: activePos >= 0 ? shifted[activePos] : null,
  };
}

/**
 * 实时日志刷新返回最新命中列表后，优先按既有锚点下标保持用户聚焦位置，避免流式淘汰导致静默跳项。
 */
export function resolveFindAnchorPos(
  hits: number[],
  anchor: number | null,
  prevPos: number
): { activePos: number; nextAnchor: number | null } {
  if (hits.length === 0) {
    return { activePos: -1, nextAnchor: null };
  }
  if (anchor !== null) {
    // 命中数组严格升序，二分查找将大命中集（数万行）的锚点定位降至 O(log H)
    let lo = 0;
    let hi = hits.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (hits[mid] < anchor) lo = mid + 1;
      else hi = mid;
    }
    const resolved = lo < hits.length ? lo : hits.length - 1;
    return { activePos: resolved, nextAnchor: hits[resolved] };
  }
  const resolved = prevPos < 0 ? 0 : Math.min(prevPos, hits.length - 1);
  return { activePos: resolved, nextAnchor: hits[resolved] };
}

export function usePaneSearch({
  paneId,
  streamKey,
  findOpen,
  findQuery,
  findRegex,
  findCaseSensitive,
  evalVersion,
  frontEvicted = 0,
  onScrollToIndex,
}: UsePaneSearchParams): UsePaneSearchResult {
  const [findHits, setFindHits] = useState<number[]>([]);
  const [activeFindPos, setActiveFindPos] = useState(-1);
  const [findError, setFindError] = useState<string | null>(null);
  const findHitsRef = useRef<number[]>([]);
  findHitsRef.current = findHits;
  const activeFindPosRef = useRef(-1);
  activeFindPosRef.current = activeFindPos;
  const anchoredHitIndexRef = useRef<number | null>(null);
  const lastEvictEvalVerRef = useRef(evalVersion);
  const evictGenRef = useRef(0);
  const lastFindSpecRef = useRef("");
  const specSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const inflightSpecRef = useRef("");
  const pendingRerunRef = useRef(false);
  const lastCompletedAtRef = useRef(0);
  const specDebounceTimerRef = useRef<number | null>(null);
  const throttleTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const findInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (specDebounceTimerRef.current !== null) {
        window.clearTimeout(specDebounceTimerRef.current);
        specDebounceTimerRef.current = null;
      }
      if (throttleTimerRef.current !== null) {
        window.clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      specSeqRef.current += 1;
    };
  }, []);

  const resetFindResults = useCallback(() => {
    if (specDebounceTimerRef.current !== null) {
      window.clearTimeout(specDebounceTimerRef.current);
      specDebounceTimerRef.current = null;
    }
    if (throttleTimerRef.current !== null) {
      window.clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
    specSeqRef.current += 1;
    inFlightRef.current = false;
    inflightSpecRef.current = "";
    pendingRerunRef.current = false;
    setFindHits([]);
    setActiveFindPos(-1);
    setFindError(null);
    anchoredHitIndexRef.current = null;
    lastFindSpecRef.current = "";
  }, []);

  const onScrollToIndexRef = useRef(onScrollToIndex);
  onScrollToIndexRef.current = onScrollToIndex;
  const latestParamsRef = useRef({
    paneId,
    streamKey,
    findQuery,
    findRegex,
    findCaseSensitive,
  });
  latestParamsRef.current = {
    paneId,
    streamKey,
    findQuery,
    findRegex,
    findCaseSensitive,
  };

  const runFindRef = useRef<(spec: string, isSpecChange: boolean) => void>(() => {});
  runFindRef.current = (spec: string, isSpecChange: boolean) => {
    if (!mountedRef.current) return;
    if (inFlightRef.current && !isSpecChange) {
      pendingRerunRef.current = true;
      return;
    }
    const seq = isSpecChange ? ++specSeqRef.current : specSeqRef.current;
    const startEvictGen = evictGenRef.current;
    inFlightRef.current = true;
    inflightSpecRef.current = spec;
    pendingRerunRef.current = false;
    const p = latestParamsRef.current;
    findInPane({
      paneId: p.paneId,
      streamKey: p.streamKey,
      pattern: p.findQuery,
      isRegex: p.findRegex,
      caseSensitive: p.findCaseSensitive,
    })
      .then((hits) => {
        if (!mountedRef.current || specSeqRef.current !== seq) return;
        // 若请求在途期间本地已按 frontEvicted 同步前移了命中下标，切勿用过期未偏移结果覆盖，交由 finally 触发重搜
        if (!isSpecChange && evictGenRef.current !== startEvictGen) {
          pendingRerunRef.current = true;
          return;
        }
        setFindError(null);
        setFindHits(hits);
        if (isSpecChange) {
          lastFindSpecRef.current = spec;
          anchoredHitIndexRef.current = hits.length > 0 ? hits[0] : null;
          setActiveFindPos(hits.length > 0 ? 0 : -1);
          if (hits.length > 0) {
            onScrollToIndexRef.current({ index: hits[0], nonce: Date.now() });
          }
          if (evictGenRef.current !== startEvictGen) {
            pendingRerunRef.current = true;
          }
        } else {
          const anchor = anchoredHitIndexRef.current;
          setActiveFindPos((pos) => {
            const resolved = resolveFindAnchorPos(hits, anchor, pos);
            anchoredHitIndexRef.current = resolved.nextAnchor;
            return resolved.activePos;
          });
        }
      })
      .catch((err) => {
        if (!mountedRef.current || specSeqRef.current !== seq) return;
        setFindHits([]);
        setActiveFindPos(-1);
        setFindError(String(err));
      })
      .finally(() => {
        if (!mountedRef.current || specSeqRef.current !== seq) return;
        inFlightRef.current = false;
        inflightSpecRef.current = "";
        lastCompletedAtRef.current = Date.now();
        if (pendingRerunRef.current) {
          pendingRerunRef.current = false;
          if (throttleTimerRef.current !== null) {
            window.clearTimeout(throttleTimerRef.current);
          }
          throttleTimerRef.current = window.setTimeout(() => {
            throttleTimerRef.current = null;
            runFindRef.current(spec, false);
          }, 150);
        }
      });
  };

  // 满缓冲前部淘汰时同步偏移本地命中下标与激活游标，消除 150ms 节流窗内的高亮/标尺错位
  useEffect(() => {
    if (lastEvictEvalVerRef.current === evalVersion) return;
    lastEvictEvalVerRef.current = evalVersion;
    if (!findOpen || !findQuery) return;
    const shifted = shiftFindHitsOnEviction(findHitsRef.current, activeFindPosRef.current, frontEvicted);
    if (!shifted) return;
    evictGenRef.current += 1;
    anchoredHitIndexRef.current = shifted.anchor;
    setFindHits(shifted.hits);
    setActiveFindPos(shifted.activePos);
  }, [evalVersion, frontEvicted, findOpen, findQuery]);

  // 查找参数变化：短防抖 80ms 并递增代次取消旧条件请求
  useEffect(() => {
    if (!findOpen || !findQuery || !streamKey) {
      resetFindResults();
      return;
    }
    const spec = `${streamKey}|${findQuery}|${findRegex}|${findCaseSensitive}`;
    if (specDebounceTimerRef.current !== null) {
      window.clearTimeout(specDebounceTimerRef.current);
      specDebounceTimerRef.current = null;
    }
    if (throttleTimerRef.current !== null) {
      window.clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
    // 条件变更立即递增代次，丢弃上一条件的在途响应
    specSeqRef.current += 1;
    inFlightRef.current = false;
    inflightSpecRef.current = "";
    pendingRerunRef.current = false;
    specDebounceTimerRef.current = window.setTimeout(() => {
      specDebounceTimerRef.current = null;
      runFindRef.current(spec, true);
    }, 80);
    return () => {
      if (specDebounceTimerRef.current !== null) {
        window.clearTimeout(specDebounceTimerRef.current);
        specDebounceTimerRef.current = null;
      }
    };
  }, [paneId, findOpen, findQuery, findRegex, findCaseSensitive, streamKey, resetFindResults]);

  // 实时日志刷新：仅做单飞合并与 150ms 节流，不取消同条件的在途 findInPane 请求
  useEffect(() => {
    if (!findOpen || !findQuery || !streamKey) return;
    const spec = `${streamKey}|${findQuery}|${findRegex}|${findCaseSensitive}`;
    if (lastFindSpecRef.current !== spec) {
      // 首次检索在途期间若 evalVersion 推进，必须登记待重搜避免结果停留在过期快照
      if (inFlightRef.current && inflightSpecRef.current === spec) {
        pendingRerunRef.current = true;
      }
      return;
    }
    if (inFlightRef.current) {
      pendingRerunRef.current = true;
      return;
    }
    const elapsed = Date.now() - lastCompletedAtRef.current;
    if (elapsed >= 150) {
      runFindRef.current(spec, false);
    } else if (throttleTimerRef.current === null) {
      throttleTimerRef.current = window.setTimeout(() => {
        throttleTimerRef.current = null;
        if (lastFindSpecRef.current === spec) {
          runFindRef.current(spec, false);
        }
      }, 150 - elapsed);
    }
  }, [evalVersion, findOpen, findQuery, findRegex, findCaseSensitive, streamKey]);

  // 打开页内查找栏时自动将焦点移入输入框
  useEffect(() => {
    if (!findOpen) return;
    const timer = window.setTimeout(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [findOpen]);

  // 重复按 Cmd/Ctrl+F 时重新聚焦并全选
  useEffect(() => {
    return onAppEvent("logcat-focus-find", (targetPaneId) => {
      if (targetPaneId === paneId) {
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      }
    });
  }, [paneId]);

  const jumpFindHit = useCallback(
    (delta: number) => {
      if (findHits.length === 0) return;
      const nextPos = (activeFindPos + delta + findHits.length) % findHits.length;
      anchoredHitIndexRef.current = findHits[nextPos];
      setActiveFindPos(nextPos);
      onScrollToIndex({ index: findHits[nextPos], nonce: Date.now() });
    },
    [findHits, activeFindPos, onScrollToIndex]
  );

  return {
    findInputRef,
    findHits,
    activeFindPos,
    findError,
    jumpFindHit,
    resetFindResults,
  };
}
