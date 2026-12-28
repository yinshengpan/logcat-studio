/**
 * @file 共享 JSON 语法着色与搜索命中高亮渲染组件（JsonCodeView）。
 * 使用 `tokens.css` 语义颜色变量，保证深色/浅色主题一致可读。
 */
import React, { useMemo } from "react";
import type { I18nMessages } from "../i18n";
import {
  type JsonTokenKind,
  type SearchMatch,
  tokenizeJson,
} from "../utils/jsonHighlight";
import { extractPackageHint, openStackLocation, STACK_LINK_RE } from "../utils/stackLink";

/** 非 JSON 视图中启用 `(File.kt:42)` 堆栈源码点击跳转的配置 */
export interface StackLinkRenderConfig {
  externalEditorCmd: string;
  projectRoot: string;
  t: I18nMessages;
  onToast: (msg: string) => void;
}

interface JsonCodeViewProps {
  /** 待渲染的文本内容 */
  text: string;
  /** 是否按 JSON 词法着色 */
  isJson: boolean;
  /** 搜索命中区间表 */
  matches: SearchMatch[];
  /** 当前激活命中下标 */
  activeHit: number;
  /** 可选：在非 JSON 文本中叠加可点击的堆栈源码跳转链接（与搜索高亮兼容） */
  stackLinkConfig?: StackLinkRenderConfig;
}

export const JSON_TOKEN_COLOR: Record<JsonTokenKind, string> = {
  key: "var(--syn-key)",
  string: "var(--syn-str)",
  number: "var(--syn-regex)",
  boolean: "var(--syn-op)",
  null: "var(--text-muted)",
};

/** 高亮单段文本中的大小写不敏感匹配项（最多 50 处，防高频单字符卡顿）。 */
export function highlightInlineText(
  text: string,
  needle: string,
  className = "proxy-inline-mark"
): React.ReactNode {
  if (!needle) return text;
  const lower = text.toLowerCase();
  if (!lower.includes(needle)) return text;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let matchIdx = 0;
  while (cursor < text.length && matchIdx < 50) {
    const idx = lower.indexOf(needle, cursor);
    if (idx < 0) break;
    if (idx > cursor) parts.push(text.slice(cursor, idx));
    parts.push(
      <mark key={`${idx}-${matchIdx}`} className={className}>
        {text.slice(idx, idx + needle.length)}
      </mark>
    );
    cursor = idx + needle.length;
    matchIdx += 1;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

/**
 * 以单调递增游标 `matchStartIdx` 在文本片段内叠加搜索高亮标记（`O(Tokens + Matches)`）。
 */
export function renderWithSearchMarks(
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
  stackLinkConfig,
}) => {
  // 独立缓存词法分词结果，切换搜索命中 activeHit 时不重跑正则分词
  const tokens = useMemo(
    () => (isJson && text.length <= MAX_SYNTAX_HIGHLIGHT_CHARS ? tokenizeJson(text) : null),
    [text, isJson]
  );

  // 非 JSON 且启用堆栈跳转时，预先提取所有 `(File.kt:42)` 偏移区间，避免切换搜索高亮或父组件重渲染时重跑正则
  const hasStackLinks = Boolean(stackLinkConfig);
  const stackRanges = useMemo(() => {
    if (isJson || !hasStackLinks || text.length > MAX_SYNTAX_HIGHLIGHT_CHARS) {
      return null;
    }
    const re = new RegExp(STACK_LINK_RE.source, "g");
    const ranges: Array<{ start: number; end: number; raw: string; packageHint?: string }> = [];
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const start = match.index;
      const raw = match[0];
      const lineStart = text.lastIndexOf("\n", start - 1) + 1;
      const prefixOnLine = text.slice(lineStart, start);
      ranges.push({
        start,
        end: start + raw.length,
        raw,
        packageHint: extractPackageHint(prefixOnLine),
      });
    }
    return ranges.length > 0 ? ranges : null;
  }, [text, isJson, hasStackLinks]);

  const nodes = useMemo(() => {
    if (!tokens) {
      if (!stackRanges || !stackLinkConfig) {
        return renderWithSearchMarks(text, 0, matches, 0, activeHit, "plain").nodes;
      }
      const handleOpen = (rawParen: string, pkgHint?: string) => {
        void openStackLocation(
          rawParen,
          stackLinkConfig.externalEditorCmd,
          stackLinkConfig.projectRoot,
          pkgHint
        ).then((res) => {
          stackLinkConfig.onToast(
            res.status === "opened"
              ? stackLinkConfig.t.toastOpenedEditor(res.label)
              : stackLinkConfig.t.toastCopied(res.label)
          );
        });
      };
      const out: React.ReactNode[] = [];
      let lastIndex = 0;
      let mIdx = 0;
      for (const sr of stackRanges) {
        if (sr.start > lastIndex) {
          const plain = text.slice(lastIndex, sr.start);
          const res = renderWithSearchMarks(
            plain,
            lastIndex,
            matches,
            mIdx,
            activeHit,
            `sp-${lastIndex}`
          );
          out.push(...res.nodes);
          mIdx = res.nextMatchIdx;
        }
        const linkRes = renderWithSearchMarks(
          sr.raw,
          sr.start,
          matches,
          mIdx,
          activeHit,
          `sl-${sr.start}`
        );
        out.push(
          <span
            key={`stack-${sr.start}`}
            role="link"
            tabIndex={0}
            className="stack-link"
            title={stackLinkConfig.t.clickCopySource}
            onClick={(e) => {
              e.stopPropagation();
              handleOpen(sr.raw, sr.packageHint);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                handleOpen(sr.raw, sr.packageHint);
              }
            }}
          >
            {linkRes.nodes}
          </span>
        );
        mIdx = linkRes.nextMatchIdx;
        lastIndex = sr.end;
      }
      if (lastIndex < text.length) {
        const tail = text.slice(lastIndex);
        out.push(
          ...renderWithSearchMarks(tail, lastIndex, matches, mIdx, activeHit, `st-${lastIndex}`)
            .nodes
        );
      }
      return out;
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
        <span key={`tok-${tok.start}`} style={{ color: JSON_TOKEN_COLOR[tok.kind] }}>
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
  }, [text, tokens, stackRanges, stackLinkConfig, matches, activeHit]);

  return <>{nodes}</>;
};
