/**
 * @file 格式化 JSON 预览弹窗组件。
 * 支持 JSON 语法高亮（复用主题语义变量）、弹窗内关键字搜索与上下跳转（Cmd/Ctrl+F、Enter / Shift+Enter）、
 * 以及一键复制格式化 / 压缩版本（非 JSON 文本自动降级为纯等宽高亮预览）。
 */
import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Copy, Search, X } from "lucide-react";
import { I18nMessages } from "../../i18n";
import { copyText } from "../../utils/clipboard";
import { IS_MAC } from "../../utils/platform";
import { isTopMostModal, useFocusTrap } from "../../hooks/useFocusTrap";

/** JsonViewerModal 组件的入参定义。 */
interface JsonViewerModalProps {
  /** 国际化文案字典对象。 */
  t: I18nMessages;
  /** 待展示的格式化 JSON 文本（或其它等宽详情文本）。 */
  jsonText: string;
  /** 可选自定义弹窗标题，未传时默认使用国际化默认标题。 */
  title?: string;
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
}

interface SearchMatch {
  start: number;
  end: number;
}

const JSON_TOKEN_RE =
  /("(?:\\u[0-9a-fA-F]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g;

/** 构造大小写不敏感的搜索命中区间表 */
function findMatches(text: string, query: string): SearchMatch[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const lower = text.toLowerCase();
  const out: SearchMatch[] = [];
  let from = 0;
  // 上限保护，防止超短关键词在巨大文本上产生海量 DOM 节点
  while (from <= lower.length - q.length && out.length < 2000) {
    const idx = lower.indexOf(q, from);
    if (idx < 0) break;
    out.push({ start: idx, end: idx + q.length });
    from = idx + Math.max(1, q.length);
  }
  return out;
}

/** 将某一段文本切片按搜索命中区间拆分为普通文本与 `<mark>` 元素 */
function renderWithSearchMarks(
  segment: string,
  segStart: number,
  matches: SearchMatch[],
  matchStartIdx: number,
  activeHit: number,
  keyPrefix: string
): { nodes: React.ReactNode[]; nextMatchIdx: number } {
  if (matches.length === 0 || matchStartIdx >= matches.length) {
    return { nodes: [segment], nextMatchIdx: matchStartIdx };
  }
  const segEnd = segStart + segment.length;
  let mIdx = matchStartIdx;
  while (mIdx < matches.length && matches[mIdx].end <= segStart) {
    mIdx += 1;
  }
  if (mIdx >= matches.length || matches[mIdx].start >= segEnd) {
    return { nodes: [segment], nextMatchIdx: mIdx };
  }
  const nodes: React.ReactNode[] = [];
  let cursor = segStart;
  while (mIdx < matches.length && matches[mIdx].start < segEnd) {
    const m = matches[mIdx];
    const hStart = Math.max(segStart, m.start);
    const hEnd = Math.min(segEnd, m.end);
    if (hStart > cursor) {
      nodes.push(segment.slice(cursor - segStart, hStart - segStart));
    }
    const isActive = mIdx === activeHit;
    nodes.push(
      <mark
        key={`${keyPrefix}-m-${mIdx}-${hStart}`}
        data-json-hit={isActive ? "active" : "item"}
        data-json-hit-idx={mIdx}
        style={{
          background: isActive
            ? "color-mix(in srgb, var(--syn-name) 65%, transparent)"
            : "color-mix(in srgb, var(--accent) 30%, transparent)",
          color: "inherit",
          borderRadius: 2,
          padding: 0,
        }}
      >
        {segment.slice(hStart - segStart, hEnd - segStart)}
      </mark>
    );
    cursor = hEnd;
    if (m.end <= segEnd) {
      mIdx += 1;
    } else {
      break;
    }
  }
  if (cursor < segEnd) {
    nodes.push(segment.slice(cursor - segStart));
  }
  return { nodes, nextMatchIdx: mIdx };
}

/**
 * 格式化 JSON 内容预览弹窗。
 * @param props 组件属性
 * @param props.t 国际化文案对象
 * @param props.jsonText 格式化后的文本内容
 * @param props.title 可选弹窗标题
 * @param props.onClose 关闭弹窗回调
 */
export const JsonViewerModal: React.FC<JsonViewerModalProps> = ({
  t,
  jsonText,
  title,
  onClose,
}) => {
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  useFocusTrap(cardRef, true, { onEscape: onClose });

  const [searchQuery, setSearchQuery] = useState("");
  const [activeHit, setActiveHit] = useState(0);
  const [copiedMode, setCopiedMode] = useState<"pretty" | "minified" | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    []
  );

  // 尝试解析 JSON 以启用语法着色与格式化/压缩双复制；解析失败时降级为纯文本预览
  const jsonInfo = useMemo(() => {
    try {
      const parsed: unknown = JSON.parse(jsonText);
      return {
        isValidJson: true,
        pretty: JSON.stringify(parsed, null, 2),
        minified: JSON.stringify(parsed),
      };
    } catch {
      return {
        isValidJson: false,
        pretty: jsonText,
        minified: null as string | null,
      };
    }
  }, [jsonText]);

  const displayText = jsonInfo.pretty;
  const matches = useMemo(() => findMatches(displayText, searchQuery), [displayText, searchQuery]);

  useEffect(() => {
    setActiveHit(0);
  }, [searchQuery, displayText]);

  // 滚动当前激活命中到预览区域可视范围内
  useEffect(() => {
    if (matches.length === 0 || !preRef.current) return;
    const target = preRef.current.querySelector<HTMLElement>('[data-json-hit="active"]');
    target?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeHit, matches]);

  // 弹窗内 Cmd/Ctrl+F 快捷聚焦搜索输入框
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (!isTopMostModal(cardRef.current)) return;
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const stepHit = (delta: number) => {
    if (matches.length === 0) return;
    setActiveHit((cur) => (cur + delta + matches.length) % matches.length);
  };

  const handleCopy = async (text: string, mode: "pretty" | "minified") => {
    try {
      await copyText(text);
      setCopiedMode(mode);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedMode(null);
      }, 1500);
    } catch {
      // 复制失败时不误显示“已复制”
    }
  };

  const renderedContent = useMemo(() => {
    if (!jsonInfo.isValidJson) {
      return renderWithSearchMarks(displayText, 0, matches, 0, activeHit, "plain").nodes;
    }
    const nodes: React.ReactNode[] = [];
    const regex = new RegExp(JSON_TOKEN_RE.source, "g");
    let lastIndex = 0;
    let mIdx = 0;
    let token: RegExpExecArray | null;
    while ((token = regex.exec(displayText)) !== null) {
      if (token.index > lastIndex) {
        const plainChunk = displayText.slice(lastIndex, token.index);
        const res = renderWithSearchMarks(
          plainChunk,
          lastIndex,
          matches,
          mIdx,
          activeHit,
          `g-${lastIndex}`
        );
        nodes.push(...res.nodes);
        mIdx = res.nextMatchIdx;
      }
      const raw = token[0];
      let color = "var(--text-primary)";
      if (raw.startsWith('"')) {
        color = token[2] ? "var(--syn-key)" : "var(--syn-str)";
      } else if (raw === "true" || raw === "false") {
        color = "var(--syn-op)";
      } else if (raw === "null") {
        color = "var(--text-muted)";
      } else {
        color = "var(--syn-regex)";
      }
      const res = renderWithSearchMarks(
        raw,
        token.index,
        matches,
        mIdx,
        activeHit,
        `t-${token.index}`
      );
      nodes.push(
        <span key={`tok-${token.index}`} style={{ color }}>
          {res.nodes}
        </span>
      );
      mIdx = res.nextMatchIdx;
      lastIndex = regex.lastIndex;
    }
    if (lastIndex < displayText.length) {
      const tail = displayText.slice(lastIndex);
      nodes.push(
        ...renderWithSearchMarks(tail, lastIndex, matches, mIdx, activeHit, `tail-${lastIndex}`)
          .nodes
      );
    }
    return nodes;
  }, [jsonInfo.isValidJson, displayText, matches, activeHit]);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={cardRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="modal-card wide"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* 弹窗标题栏 */}
        <div className="modal-header">
          <span id={titleId}>{title ?? t.jsonModalTitle}</span>
          <button
            type="button"
            className="icon-btn"
            title={t.close}
            aria-label={t.close}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        {/* 等宽文本内容预览区 */}
        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <div className="tw-search-wrap" style={{ flex: 1 }}>
              <Search size={13} strokeWidth={1.5} className="tw-search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                className="ij-input tw-search-input"
                placeholder={t.jsonSearchPlaceholder}
                aria-label={t.jsonSearchPlaceholder}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    stepHit(e.shiftKey ? -1 : 1);
                  } else if (e.key === "Escape" && searchQuery) {
                    e.preventDefault();
                    e.stopPropagation();
                    setSearchQuery("");
                  }
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="tw-search-clear"
                  title={t.close}
                  aria-label={t.close}
                  onClick={() => {
                    setSearchQuery("");
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
            {searchQuery.trim() && (
              <span
                className="mono"
                style={{ fontSize: 11, color: "var(--text-secondary)", minWidth: 44, textAlign: "center" }}
              >
                {matches.length > 0 ? t.jsonSearchHits(activeHit + 1, matches.length) : "0"}
              </span>
            )}
            <button
              type="button"
              className="icon-btn"
              title={t.prevMatch}
              aria-label={t.prevMatch}
              disabled={matches.length === 0}
              onClick={() => stepHit(-1)}
            >
              <ChevronUp size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t.nextMatch}
              aria-label={t.nextMatch}
              disabled={matches.length === 0}
              onClick={() => stepHit(1)}
            >
              <ChevronDown size={13} aria-hidden="true" />
            </button>
          </div>
          <pre
            ref={preRef}
            className="mono"
            style={{
              margin: 0,
              padding: 12,
              background: "var(--bg-editor)",
              border: "1px solid var(--border-subtle)",
              borderRadius: 6,
              fontSize: 12,
              maxHeight: "60vh",
              overflow: "auto",
              userSelect: "text",
            }}
          >
            {renderedContent}
          </pre>
        </div>
        {/* 底部操作按钮：格式化/压缩复制与关闭 */}
        <div className="modal-footer">
          {jsonInfo.isValidJson && jsonInfo.minified !== null ? (
            <>
              <button
                type="button"
                className="ij-btn"
                onClick={() => void handleCopy(jsonInfo.minified!, "minified")}
              >
                <Copy size={13} /> {copiedMode === "minified" ? t.copiedBtn : t.jsonCopyMinified}
              </button>
              <button
                type="button"
                className="ij-btn primary"
                onClick={() => void handleCopy(jsonInfo.pretty, "pretty")}
              >
                <Copy size={13} /> {copiedMode === "pretty" ? t.copiedBtn : t.jsonCopyPretty}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="ij-btn primary"
              onClick={() => void handleCopy(displayText, "pretty")}
            >
              <Copy size={13} /> {copiedMode === "pretty" ? t.copiedBtn : t.copyContent}
            </button>
          )}
          <button type="button" className="ij-btn" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
};
