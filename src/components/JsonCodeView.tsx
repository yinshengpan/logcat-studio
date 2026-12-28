/**
 * @file 共享 JSON 语法着色与搜索命中高亮渲染组件（JsonCodeView）。
 * 使用 `tokens.css` 语义颜色变量，保证深色/浅色主题一致可读。
 */
import React, { useMemo } from "react";
import { openLogUrl } from "../api/tauri";
import type { I18nMessages } from "../i18n";
import {
  type JsonTokenKind,
  type SearchMatch,
  tokenizeJson,
} from "../utils/jsonHighlight";
import { openStackLocation } from "../utils/stackLink";
import { findInlineLinkRanges, findUrlRanges } from "../utils/urlLink";

/** 非 JSON 视图中启用 `(File.kt:42)` 堆栈源码点击跳转的配置 */
export interface StackLinkRenderConfig {
  externalEditorCmd: string;
  projectRoot: string;
  t: I18nMessages;
  onToast: (msg: string) => void;
}

/** 启用 `http` / `https` 链接点击打开的配置（仅在主窗口 `LogDetailDrawer` 等场景传入） */
export interface UrlLinkRenderConfig {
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
  /** 可选：在 JSON 字符串或普通文本中叠加可点击的 `http` / `https` 外链（与搜索高亮兼容） */
  urlLinkConfig?: UrlLinkRenderConfig;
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
  urlLinkConfig,
}) => {
  // 独立缓存词法分词结果，切换搜索命中 activeHit 时不重跑正则分词
  const tokens = useMemo(
    () => (isJson && text.length <= MAX_SYNTAX_HIGHLIGHT_CHARS ? tokenizeJson(text) : null),
    [text, isJson]
  );

  // 非 JSON 且启用堆栈/URL 链接跳转时，预先提取不重叠偏移区间，避免切换搜索高亮时重跑正则
  const hasStackLinks = Boolean(stackLinkConfig);
  const hasUrlLinks = Boolean(urlLinkConfig);
  const inlineLinkRanges = useMemo(() => {
    if (isJson || (!hasStackLinks && !hasUrlLinks) || text.length > MAX_SYNTAX_HIGHLIGHT_CHARS) {
      return null;
    }
    const ranges = findInlineLinkRanges(text, {
      enableUrls: hasUrlLinks,
      enableStackLinks: hasStackLinks,
    });
    return ranges.length > 0 ? ranges : null;
  }, [text, isJson, hasStackLinks, hasUrlLinks]);

  const nodes = useMemo(() => {
    const renderUrlSpan = (
      key: string,
      url: string,
      children: React.ReactNode,
      config: UrlLinkRenderConfig
    ) => (
      <span
        key={key}
        role="link"
        tabIndex={0}
        className="log-url-link"
        title={config.t.clickOpenUrl}
        onDoubleClick={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          void openLogUrl(url).catch((err) => {
            config.onToast(config.t.toastActionFailed(String(err)));
          });
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            void openLogUrl(url).catch((err) => {
              config.onToast(config.t.toastActionFailed(String(err)));
            });
          }
        }}
      >
        {children}
      </span>
    );

    if (!tokens) {
      if (!inlineLinkRanges) {
        return renderWithSearchMarks(text, 0, matches, 0, activeHit, "plain").nodes;
      }
      const handleOpenStack = (rawParen: string, pkgHint?: string) => {
        if (!stackLinkConfig) return;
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
      for (const lr of inlineLinkRanges) {
        if (lr.start > lastIndex) {
          const plain = text.slice(lastIndex, lr.start);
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
          lr.raw,
          lr.start,
          matches,
          mIdx,
          activeHit,
          `ln-${lr.start}`
        );
        if (lr.kind === "url" && urlLinkConfig) {
          out.push(renderUrlSpan(`url-${lr.start}`, lr.raw, linkRes.nodes, urlLinkConfig));
        } else if (lr.kind === "stack" && stackLinkConfig) {
          out.push(
            <span
              key={`stack-${lr.start}`}
              role="link"
              tabIndex={0}
              className="stack-link"
              title={stackLinkConfig.t.clickCopySource}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                handleOpenStack(lr.raw, lr.packageHint);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  handleOpenStack(lr.raw, lr.packageHint);
                }
              }}
            >
              {linkRes.nodes}
            </span>
          );
        } else {
          out.push(...linkRes.nodes);
        }
        mIdx = linkRes.nextMatchIdx;
        lastIndex = lr.end;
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
      if (urlLinkConfig && tok.kind === "string" && tok.raw.includes("://")) {
        const strUrls = findUrlRanges(tok.raw);
        if (strUrls.length > 0) {
          const children: React.ReactNode[] = [];
          let sCursor = 0;
          for (const ur of strUrls) {
            if (ur.start > sCursor) {
              const part = tok.raw.slice(sCursor, ur.start);
              const res = renderWithSearchMarks(
                part,
                tok.start + sCursor,
                matches,
                mIdx,
                activeHit,
                `ts-${tok.start + sCursor}`
              );
              children.push(...res.nodes);
              mIdx = res.nextMatchIdx;
            }
            const urlRes = renderWithSearchMarks(
              ur.raw,
              tok.start + ur.start,
              matches,
              mIdx,
              activeHit,
              `tu-${tok.start + ur.start}`
            );
            children.push(
              renderUrlSpan(`jurl-${tok.start + ur.start}`, ur.raw, urlRes.nodes, urlLinkConfig)
            );
            mIdx = urlRes.nextMatchIdx;
            sCursor = ur.end;
          }
          if (sCursor < tok.raw.length) {
            const tail = tok.raw.slice(sCursor);
            const res = renderWithSearchMarks(
              tail,
              tok.start + sCursor,
              matches,
              mIdx,
              activeHit,
              `tt-${tok.start + sCursor}`
            );
            children.push(...res.nodes);
            mIdx = res.nextMatchIdx;
          }
          out.push(
            <span key={`tok-${tok.start}`} style={{ color: JSON_TOKEN_COLOR[tok.kind] }}>
              {children}
            </span>
          );
          lastIndex = tok.end;
          continue;
        }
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
  }, [text, tokens, inlineLinkRanges, stackLinkConfig, urlLinkConfig, matches, activeHit]);

  return <>{nodes}</>;
};
