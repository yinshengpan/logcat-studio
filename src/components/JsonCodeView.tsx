/**
 * @file 共享 JSON 语法着色与搜索命中高亮渲染组件（JsonCodeView）。
 * 使用 `tokens.css` 语义颜色变量，保证深色/浅色主题一致可读。
 */
import React, { useMemo } from "react";
import {
  type JsonTokenKind,
  type SearchMatch,
  tokenizeJson,
} from "../utils/jsonHighlight";

interface JsonCodeViewProps {
  /** 待渲染的文本内容 */
  text: string;
  /** 是否按 JSON 词法着色 */
  isJson: boolean;
  /** 搜索命中区间表 */
  matches: SearchMatch[];
  /** 当前激活命中下标 */
  activeHit: number;
}

const TOKEN_COLOR: Record<JsonTokenKind, string> = {
  key: "var(--syn-key)",
  string: "var(--syn-str)",
  number: "var(--syn-regex)",
  boolean: "var(--syn-op)",
  null: "var(--text-muted)",
};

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

/** 超过此长度自动降级为纯文本 + 搜索命中高亮，防止生成数万 span 阻塞 WebView 主线程 */
const MAX_SYNTAX_HIGHLIGHT_CHARS = 256 * 1024;

export const JsonCodeView: React.FC<JsonCodeViewProps> = ({
  text,
  isJson,
  matches,
  activeHit,
}) => {
  // 独立缓存词法分词结果，切换搜索命中 activeHit 时不重跑正则分词
  const tokens = useMemo(
    () => (isJson && text.length <= MAX_SYNTAX_HIGHLIGHT_CHARS ? tokenizeJson(text) : null),
    [text, isJson]
  );

  const nodes = useMemo(() => {
    if (!tokens) {
      return renderWithSearchMarks(text, 0, matches, 0, activeHit, "plain").nodes;
    }
    const out: React.ReactNode[] = [];
    let lastIndex = 0;
    let mIdx = 0;
    for (const tok of tokens) {
      if (tok.start > lastIndex) {
        const plain = text.slice(lastIndex, tok.start);
        const res = renderWithSearchMarks(plain, lastIndex, matches, mIdx, activeHit, `g-${lastIndex}`);
        out.push(...res.nodes);
        mIdx = res.nextMatchIdx;
      }
      const res = renderWithSearchMarks(tok.raw, tok.start, matches, mIdx, activeHit, `t-${tok.start}`);
      out.push(
        <span key={`tok-${tok.start}`} style={{ color: TOKEN_COLOR[tok.kind] }}>
          {res.nodes}
        </span>
      );
      mIdx = res.nextMatchIdx;
      lastIndex = tok.end;
    }
    if (lastIndex < text.length) {
      const tail = text.slice(lastIndex);
      out.push(...renderWithSearchMarks(tail, lastIndex, matches, mIdx, activeHit, `tail-${lastIndex}`).nodes);
    }
    return out;
  }, [text, tokens, matches, activeHit]);

  return <>{nodes}</>;
};
