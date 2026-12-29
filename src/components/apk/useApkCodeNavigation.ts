/**
 * @file APK 代码阅读器导航、多标签与检索状态 Hook（useApkCodeNavigation）
 * 收敛代码页签 LRU、前进/后退历史栈、滚动与跳行恢复、页内检索命中步进以及复制/另存 Java 文件操作。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { writeExportTextFile } from "../../api/tauri";
import type { I18nMessages } from "../../i18n";
import { copyText } from "../../utils/clipboard";
import { formatBackendError } from "../../utils/errorMessages";
import {
  CODE_LINE_HEIGHT,
  splitCodeLines,
  VIRTUAL_CODE_THRESHOLD,
  type CodeLineEntry,
} from "./HighlightedJavaCode";

/** useApkCodeNavigation 输入参数 */
export interface UseApkCodeNavigationParams {
  activeCode: string;
  selectedClass: string | null;
  codeTab: "decompiled" | "structure";
  hasDecompileResult: boolean;
  classSimpleNameFallback: string | null;
  mountedRef: MutableRefObject<boolean>;
  showToast: (msg: string) => void;
  setErrorMsg: (msg: string | null) => void;
  t: I18nMessages;
}

/** 管理 APK 代码阅读器的 Tab、历史栈、滚动快照、检索命中与跳行逻辑。 */
export function useApkCodeNavigation({
  activeCode,
  selectedClass,
  codeTab,
  hasDecompileResult,
  classSimpleNameFallback,
  mountedRef,
  showToast,
  setErrorMsg,
  t,
}: UseApkCodeNavigationParams) {
  const [codeSearch, setCodeSearch] = useState("");
  const [activeHitIdx, setActiveHitIdx] = useState(0);
  const [wordWrap, setWordWrap] = useState(false);
  const [collapseImports, setCollapseImports] = useState(false);
  const [highlightLine, setHighlightLine] = useState(-1);
  const [showGoToLine, setShowGoToLine] = useState(false);
  const [goToLineInput, setGoToLineInput] = useState("");
  const [openTabs, setOpenTabs] = useState<string[]>([]);
  const [classHistory, setClassHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);

  const codePreRef = useRef<HTMLPreElement | null>(null);
  const codeSearchInputRef = useRef<HTMLInputElement | null>(null);
  const goToLineInputRef = useRef<HTMLInputElement | null>(null);
  const codeSearchRef = useRef("");
  codeSearchRef.current = codeSearch;
  const prevCodeSearchRef = useRef("");
  const activeHitIdxRef = useRef(0);
  activeHitIdxRef.current = activeHitIdx;
  const highlightLineRef = useRef(-1);
  highlightLineRef.current = highlightLine;
  const classHistoryRef = useRef<string[]>([]);
  classHistoryRef.current = classHistory;
  const historyIndexRef = useRef(-1);
  historyIndexRef.current = historyIndex;
  const openTabsRef = useRef<string[]>([]);
  openTabsRef.current = openTabs;
  const pendingJumpLineRef = useRef<{ className: string; lineNo: number } | null>(null);
  const pendingScrollRestoreRef = useRef<{ className: string; scrollTop: number } | null>(null);
  const tabViewStateRef = useRef<
    Map<
      string,
      { scrollTop: number; codeSearch: string; activeHitIdx: number; highlightLine: number }
    >
  >(new Map());

  const activeCodeLines = useMemo<CodeLineEntry[]>(
    () =>
      splitCodeLines(activeCode).map((raw) => ({
        raw,
        lower: raw.toLowerCase(),
      })),
    [activeCode]
  );

  const codeHitLines = useMemo(() => {
    const q = codeSearch.trim().toLowerCase();
    if (!q || activeCodeLines.length === 0) return [];
    const hits: number[] = [];
    for (let i = 0; i < activeCodeLines.length; i += 1) {
      if (activeCodeLines[i].lower.includes(q)) hits.push(i);
    }
    return hits;
  }, [activeCodeLines, codeSearch]);

  const scrollToCodeLine = useCallback(
    (lineNo: number) => {
      const preEl = codePreRef.current;
      if (!preEl) return;
      if (!wordWrap && activeCodeLines.length > VIRTUAL_CODE_THRESHOLD) {
        const host = preEl.parentElement;
        if (host) {
          host.scrollTop = Math.max(
            0,
            lineNo * CODE_LINE_HEIGHT - Math.floor(host.clientHeight / 2)
          );
          return;
        }
      }
      const el = preEl.querySelector(`[data-line="${lineNo}"]`);
      el?.scrollIntoView({ block: "center" });
    },
    [activeCodeLines.length, wordWrap]
  );

  // 切回已打开的 Tab 或从全文检索跳转且代码渲染就绪后，定位至目标行或恢复上次滚动位置
  useEffect(() => {
    const jump = pendingJumpLineRef.current;
    if (jump && jump.className === selectedClass && activeCodeLines.length > 0) {
      if (codeTab === "decompiled" && !hasDecompileResult) return;
      pendingJumpLineRef.current = null;
      pendingScrollRestoreRef.current = null;
      const clamped = Math.max(0, Math.min(activeCodeLines.length - 1, jump.lineNo));
      setHighlightLine(clamped);
      window.requestAnimationFrame(() => scrollToCodeLine(clamped));
      return;
    }
    const pending = pendingScrollRestoreRef.current;
    if (!pending || pending.className !== selectedClass || activeCodeLines.length === 0) return;
    if (codeTab === "decompiled" && !hasDecompileResult) return;
    pendingScrollRestoreRef.current = null;
    window.requestAnimationFrame(() => {
      const host = codePreRef.current?.parentElement;
      if (host) host.scrollTop = pending.scrollTop;
    });
  }, [activeCodeLines.length, codeTab, hasDecompileResult, scrollToCodeLine, selectedClass]);

  // 仅在搜索词本身变化时复位命中序号并滚至首个命中行（避免 stepCodeHit 推进或切回 Tab 恢复状态时跳回第 1 项）
  useEffect(() => {
    if (prevCodeSearchRef.current === codeSearch) return;
    prevCodeSearchRef.current = codeSearch;
    if (!codeSearch.trim() || codeHitLines.length === 0) return;
    setActiveHitIdx(0);
    scrollToCodeLine(codeHitLines[0]);
  }, [codeSearch, codeHitLines, scrollToCodeLine]);

  const stepCodeHit = useCallback(
    (delta: number) => {
      if (codeHitLines.length === 0) return;
      const next = (activeHitIdx + delta + codeHitLines.length) % codeHitLines.length;
      setActiveHitIdx(next);
      scrollToCodeLine(codeHitLines[next]);
    },
    [activeHitIdx, codeHitLines, scrollToCodeLine]
  );

  const handleConfirmGoToLine = useCallback(() => {
    const num = Number.parseInt(goToLineInput.trim(), 10);
    if (!Number.isInteger(num) || activeCodeLines.length === 0) return;
    const clamped = Math.max(0, Math.min(activeCodeLines.length - 1, num - 1));
    setHighlightLine(clamped);
    setShowGoToLine(false);
    setGoToLineInput("");
    window.requestAnimationFrame(() => scrollToCodeLine(clamped));
  }, [activeCodeLines.length, goToLineInput, scrollToCodeLine]);

  /** 在离开当前类前保存滚动位置与检索状态，并恢复目标类快照、更新多类 Tab 与历史栈。 */
  const prepareClassTransition = useCallback(
    (prevClass: string | null, nextClass: string, skipHistory?: boolean) => {
      if (prevClass && prevClass !== nextClass) {
        const host = codePreRef.current?.parentElement;
        tabViewStateRef.current.set(prevClass, {
          scrollTop: host?.scrollTop ?? 0,
          codeSearch: codeSearchRef.current,
          activeHitIdx: activeHitIdxRef.current,
          highlightLine: highlightLineRef.current,
        });
      }
      const saved = tabViewStateRef.current.get(nextClass);
      const nextCodeSearch = saved?.codeSearch ?? "";
      prevCodeSearchRef.current = nextCodeSearch;
      setCodeSearch(nextCodeSearch);
      setActiveHitIdx(saved?.activeHitIdx ?? 0);
      setHighlightLine(saved?.highlightLine ?? -1);
      setShowGoToLine(false);
      setGoToLineInput("");
      pendingScrollRestoreRef.current =
        saved && saved.scrollTop > 0 ? { className: nextClass, scrollTop: saved.scrollTop } : null;

      // 更新多类 Tab 栏（最多保留 10 个，超出时淘汰最左侧非当前项）
      const prevTabs = openTabsRef.current;
      let nextTabs = prevTabs.includes(nextClass) ? prevTabs : [...prevTabs, nextClass];
      if (nextTabs.length > 10) {
        const dropIdx = nextTabs.findIndex((item) => item !== nextClass);
        if (dropIdx >= 0) {
          nextTabs = nextTabs.filter((_, i) => i !== dropIdx);
        }
      }
      openTabsRef.current = nextTabs;
      setOpenTabs(nextTabs);

      // 更新前进/后退浏览历史栈（最多保留 50 条）
      if (!skipHistory) {
        const curHist = classHistoryRef.current;
        const curIdx = historyIndexRef.current;
        if (curHist[curIdx] !== nextClass) {
          let nextHist = [...curHist.slice(0, curIdx + 1), nextClass];
          if (nextHist.length > 50) {
            nextHist = nextHist.slice(nextHist.length - 50);
          }
          const nextIdx = nextHist.length - 1;
          classHistoryRef.current = nextHist;
          historyIndexRef.current = nextIdx;
          setClassHistory(nextHist);
          setHistoryIndex(nextIdx);
        }
      }
    },
    []
  );

  /** 根据历史偏移量（-1 / 1）返回目标类名并更新指针，无目标时返回 null。 */
  const stepHistoryTarget = useCallback((delta: -1 | 1): string | null => {
    const curHist = classHistoryRef.current;
    const nextIdx = historyIndexRef.current + delta;
    if (nextIdx < 0 || nextIdx >= curHist.length) return null;
    historyIndexRef.current = nextIdx;
    setHistoryIndex(nextIdx);
    return curHist[nextIdx];
  }, []);

  /** 从 Tab 栏关闭目标类并清理其快照，显式返回是否实际移除以及回退目标类名。 */
  const removeClassTab = useCallback(
    (targetClass: string): { removed: boolean; fallback: string | null } => {
      const prevTabs = openTabsRef.current;
      const idx = prevTabs.indexOf(targetClass);
      if (idx < 0) return { removed: false, fallback: null };
      const nextTabs = prevTabs.filter((item) => item !== targetClass);
      openTabsRef.current = nextTabs;
      setOpenTabs(nextTabs);
      tabViewStateRef.current.delete(targetClass);
      return { removed: true, fallback: nextTabs[Math.min(idx, nextTabs.length - 1)] ?? null };
    },
    []
  );

  /** 切换或关闭 APK 会话时清空 Tab、历史栈、滚动快照与页内查找状态。 */
  const resetNavigationForSession = useCallback(() => {
    setOpenTabs([]);
    setClassHistory([]);
    setHistoryIndex(-1);
    openTabsRef.current = [];
    classHistoryRef.current = [];
    historyIndexRef.current = -1;
    tabViewStateRef.current.clear();
    pendingScrollRestoreRef.current = null;
    pendingJumpLineRef.current = null;
    prevCodeSearchRef.current = "";
    setCodeSearch("");
    setActiveHitIdx(0);
    setHighlightLine(-1);
    setShowGoToLine(false);
    setGoToLineInput("");
  }, []);

  const handleCopy = useCallback(
    async (text: string) => {
      try {
        await copyText(text);
        if (mountedRef.current) showToast(t.toastCopiedMsg);
      } catch (e) {
        if (mountedRef.current) showToast(t.toastActionFailed(formatBackendError(e, t)));
      }
    },
    [mountedRef, showToast, t]
  );

  const handleSaveJavaFile = useCallback(async () => {
    if (!classSimpleNameFallback || !activeCode) return;
    const rawSimple = classSimpleNameFallback.split(".").pop()?.split("$")[0] || "Class";
    const safeName = rawSimple.replace(/[^a-zA-Z0-9_-]/g, "_") || "Class";
    try {
      const dest = await saveDialog({
        defaultPath: `${safeName}.java`,
        filters: [{ name: "Java Source", extensions: ["java"] }],
      });
      if (!dest) return;
      await writeExportTextFile(dest, activeCode);
      if (mountedRef.current) showToast(t.apkSavedJavaToast(safeName));
    } catch (e) {
      if (mountedRef.current) setErrorMsg(formatBackendError(e, t));
    }
  }, [activeCode, classSimpleNameFallback, mountedRef, setErrorMsg, showToast, t]);

  return {
    codeSearch,
    setCodeSearch,
    activeHitIdx,
    setActiveHitIdx,
    wordWrap,
    setWordWrap,
    collapseImports,
    setCollapseImports,
    highlightLine,
    setHighlightLine,
    showGoToLine,
    setShowGoToLine,
    goToLineInput,
    setGoToLineInput,
    openTabs,
    classHistory,
    historyIndex,
    codePreRef,
    codeSearchInputRef,
    goToLineInputRef,
    pendingJumpLineRef,
    activeCodeLines,
    codeHitLines,
    stepCodeHit,
    handleConfirmGoToLine,
    prepareClassTransition,
    stepHistoryTarget,
    removeClassTab,
    resetNavigationForSession,
    handleCopy,
    handleSaveJavaFile,
  };
}
