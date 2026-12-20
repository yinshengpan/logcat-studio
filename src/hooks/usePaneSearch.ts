/**
 * @file 窗格页内查找（Cmd/Ctrl+F）状态与防抖检索 Hook。
 * 通过 `lastFindSpecRef` 区分“查询词变化”与“实时日志刷新”，确保流式新日志到达时不抢占滚动位置。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { findInPane } from "../api/tauri";

export interface UsePaneSearchParams {
  paneId: string;
  streamKey: string;
  findOpen: boolean;
  findQuery: string;
  findRegex: boolean;
  findCaseSensitive: boolean;
  evalVersion: number;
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

export function usePaneSearch({
  paneId,
  streamKey,
  findOpen,
  findQuery,
  findRegex,
  findCaseSensitive,
  evalVersion,
  onScrollToIndex,
}: UsePaneSearchParams): UsePaneSearchResult {
  const [findHits, setFindHits] = useState<number[]>([]);
  const [activeFindPos, setActiveFindPos] = useState(-1);
  const [findError, setFindError] = useState<string | null>(null);
  const lastFindSpecRef = useRef("");
  const findInputRef = useRef<HTMLInputElement | null>(null);

  const resetFindResults = useCallback(() => {
    setFindHits([]);
    setActiveFindPos(-1);
    setFindError(null);
    lastFindSpecRef.current = "";
  }, []);

  // 执行页内查找（Cmd/Ctrl+F）：仅在查找参数本身变化时重置光标并跳至首条匹配
  useEffect(() => {
    if (!findOpen || !findQuery || !streamKey) {
      setFindHits([]);
      setActiveFindPos(-1);
      setFindError(null);
      lastFindSpecRef.current = "";
      return;
    }
    let cancelled = false;
    const spec = `${streamKey}|${findQuery}|${findRegex}|${findCaseSensitive}`;
    const specChanged = spec !== lastFindSpecRef.current;
    const timer = window.setTimeout(() => {
      findInPane({
        paneId,
        streamKey,
        pattern: findQuery,
        isRegex: findRegex,
        caseSensitive: findCaseSensitive,
      })
        .then((hits) => {
          if (cancelled) return;
          setFindError(null);
          setFindHits(hits);
          if (specChanged) {
            lastFindSpecRef.current = spec;
            setActiveFindPos(hits.length > 0 ? 0 : -1);
            if (hits.length > 0) {
              onScrollToIndex({ index: hits[0], nonce: Date.now() });
            }
          } else {
            setActiveFindPos((pos) => {
              if (hits.length === 0) return -1;
              if (pos < 0) return 0;
              return Math.min(pos, hits.length - 1);
            });
          }
        })
        .catch((err) => {
          if (cancelled) return;
          setFindHits([]);
          setActiveFindPos(-1);
          setFindError(String(err));
        });
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [paneId, findOpen, findQuery, findRegex, findCaseSensitive, evalVersion, streamKey, onScrollToIndex]);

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
    const onFocusFind = (ev: Event) => {
      if ((ev as CustomEvent<string>).detail === paneId) {
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      }
    };
    window.addEventListener("logcat-focus-find", onFocusFind);
    return () => window.removeEventListener("logcat-focus-find", onFocusFind);
  }, [paneId]);

  const jumpFindHit = useCallback(
    (delta: number) => {
      if (findHits.length === 0) return;
      const nextPos = (activeFindPos + delta + findHits.length) % findHits.length;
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
