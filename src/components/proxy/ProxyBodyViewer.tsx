/**
 * @file 网络抓包正文查看器与全屏放大弹窗（ProxyBodyViewer / ProxyBodyExpandModal）
 * 自动识别并支持：
 * - `application/x-www-form-urlencoded` 表单表格（URL 解码、搜索筛选、内嵌 JSON 行内展开与放大）
 * - JSON / JSONP（Pretty / Tree / Raw、递归展开嵌套转义 JSON 字符串）
 * - `multipart/form-data` 分段卡片（文本 / JSON / 图片 / 二进制）
 * - XML / HTML / SVG（缩进格式化、词法着色、SVG 安全 `<img>` 预览）
 * - 普通文本 URL 解码预览、可选逻辑行号、关键词搜索跳转、放大查看与本地保存。
 */
import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  ListOrdered,
  Maximize2,
  Search,
  Sparkles,
  WrapText,
  X,
} from "lucide-react";
import { isTopMostModal, useFocusTrap } from "../../hooks/useFocusTrap";
import type { I18nMessages } from "../../i18n";
import type { ProxyDecodedBody, ProxyMultipartPart } from "../../types";
import { formatBytes } from "../../utils/formatters";
import {
  findSearchMatches,
  type JsonTokenKind,
  type SearchMatch,
  tokenizeJson,
} from "../../utils/jsonHighlight";
import { IS_MAC } from "../../utils/platform";
import { JsonCodeView } from "../JsonCodeView";
import { JsonTreeView } from "./JsonTreeView";
import {
  deepUnescapeJson,
  encodeUtf8ToSvgDataUri,
  type FormFieldItem,
  formatXmlHtml,
  hasUrlEncodedSequences,
  isFormUrlEncodedCandidate,
  isSvgCandidate,
  isXmlOrHtmlCandidate,
  parseFormUrlEncoded,
  safeUrlDecode,
  splitCodeTokensByLine,
  tokenizeXmlHtml,
  unwrapJsonp,
  type XmlTokenKind,
} from "./proxyBodyParsers";

const MAX_HIGHLIGHT_CHARS = 256 * 1024;
const MAX_LINE_NUMBER_LINES = 5_000;

const JSON_TOKEN_COLOR: Record<JsonTokenKind, string> = {
  key: "var(--syn-key)",
  string: "var(--syn-str)",
  number: "var(--syn-regex)",
  boolean: "var(--syn-op)",
  null: "var(--text-muted)",
};

const XML_TOKEN_COLOR: Record<XmlTokenKind, string> = {
  tag: "var(--syn-op)",
  attrName: "var(--syn-key)",
  attrValue: "var(--syn-str)",
  comment: "var(--text-muted)",
  punctuation: "var(--text-secondary)",
  text: "inherit",
};

/** 供上层 `NetworkProxyApp` 调用的保存正文回调参数。 */
export interface SaveBodyOptions {
  flowId: number;
  side: "request" | "response" | "ws";
  wsFrameId?: number | null;
  mime: string | null;
  kind: ProxyDecodedBody["kind"];
}

export interface ProxyBodyViewerProps {
  body: ProxyDecodedBody;
  resetKey: string;
  flowId?: number;
  side?: "request" | "response" | "ws";
  wsFrameId?: number | null;
  title?: string;
  lineNumbers?: boolean;
  onToggleLineNumbers?: (next: boolean) => void;
  onCopy: (text: string) => void;
  onSaveBody?: (opts: SaveBodyOptions) => void;
  isExpandedModal?: boolean;
  t: I18nMessages;
}

/** 渲染带搜索高亮 mark 的文本切片（全局偏移 `segStart` 对齐 `matches`）。 */
function renderSearchSlice(
  segment: string,
  segStart: number,
  matches: SearchMatch[],
  activeHit: number,
  keyPrefix: string
): React.ReactNode[] {
  if (!segment || matches.length === 0) return [segment];
  const segEnd = segStart + segment.length;
  const out: React.ReactNode[] = [];
  let cursor = segStart;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (m.end <= segStart) continue;
    if (m.start >= segEnd) break;
    const hStart = Math.max(segStart, m.start);
    const hEnd = Math.min(segEnd, m.end);
    if (hStart > cursor) {
      out.push(segment.slice(cursor - segStart, hStart - segStart));
    }
    const isActive = i === activeHit;
    out.push(
      <mark
        key={`${keyPrefix}-h-${i}-${hStart}`}
        data-json-hit={isActive ? "active" : "item"}
        data-json-hit-idx={i}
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
  }
  if (cursor < segEnd) out.push(segment.slice(cursor - segStart));
  return out;
}

/** 高亮单段文本中的大小写不敏感匹配项（用于 Form 表格）。 */
function highlightSimple(text: string, needle: string): React.ReactNode {
  if (!needle) return text;
  const lower = text.toLowerCase();
  if (!lower.includes(needle)) return text;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let hits = 0;
  while (cursor < text.length && hits < 80) {
    const idx = lower.indexOf(needle, cursor);
    if (idx < 0) break;
    if (idx > cursor) parts.push(text.slice(cursor, idx));
    parts.push(
      <mark key={`${idx}-${hits}`} className="proxy-inline-mark">
        {text.slice(idx, idx + needle.length)}
      </mark>
    );
    cursor = idx + needle.length;
    hits += 1;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

/** 按语法 token + 搜索高亮渲染单段代码文本。 */
function renderTokenizedLine<K extends string>(
  lineText: string,
  lineStart: number,
  tokens: Array<{ kind: K; start: number; end: number }>,
  colorMap: Record<K, string>,
  matches: SearchMatch[],
  activeHit: number,
  keyPrefix: string
): React.ReactNode[] {
  if (tokens.length === 0) {
    return renderSearchSlice(lineText, lineStart, matches, activeHit, keyPrefix);
  }
  const out: React.ReactNode[] = [];
  let cursor = lineStart;
  const lineEnd = lineStart + lineText.length;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.start > cursor) {
      const plain = lineText.slice(cursor - lineStart, tok.start - lineStart);
      out.push(
        ...renderSearchSlice(plain, cursor, matches, activeHit, `${keyPrefix}-p-${i}`)
      );
    }
    const seg = lineText.slice(tok.start - lineStart, tok.end - lineStart);
    out.push(
      <span
        key={`${keyPrefix}-t-${i}`}
        style={{ color: colorMap[tok.kind] }}
      >
        {renderSearchSlice(seg, tok.start, matches, activeHit, `${keyPrefix}-ts-${i}`)}
      </span>
    );
    cursor = tok.end;
  }
  if (cursor < lineEnd) {
    out.push(
      ...renderSearchSlice(
        lineText.slice(cursor - lineStart),
        cursor,
        matches,
        activeHit,
        `${keyPrefix}-tail`
      )
    );
  }
  return out;
}

/** XML / HTML / SVG 语法着色视图（无行号模式）。 */
const XmlCodeView: React.FC<{
  text: string;
  matches: SearchMatch[];
  activeHit: number;
}> = ({ text, matches, activeHit }) => {
  const tokens = useMemo(
    () => (text.length <= MAX_HIGHLIGHT_CHARS ? tokenizeXmlHtml(text) : null),
    [text]
  );
  const nodes = useMemo(() => {
    if (!tokens || tokens.length === 0) {
      return renderSearchSlice(text, 0, matches, activeHit, "xml-plain");
    }
    return renderTokenizedLine(
      text,
      0,
      tokens,
      XML_TOKEN_COLOR,
      matches,
      activeHit,
      "xml"
    );
  }, [text, tokens, matches, activeHit]);
  return <>{nodes}</>;
};

/** 带逻辑行号的代码视图（兼容 JSON / XML / 纯文本与搜索高亮）。 */
const LineNumberedCodeView: React.FC<{
  text: string;
  syntax: "json" | "xml" | "plain";
  matches: SearchMatch[];
  activeHit: number;
}> = ({ text, syntax, matches, activeHit }) => {
  const lines = useMemo(() => {
    const canHighlight = text.length <= MAX_HIGHLIGHT_CHARS;
    if (syntax === "json" && canHighlight) {
      return splitCodeTokensByLine<JsonTokenKind>(text, tokenizeJson(text));
    }
    if (syntax === "xml" && canHighlight) {
      return splitCodeTokensByLine<XmlTokenKind>(text, tokenizeXmlHtml(text));
    }
    return splitCodeTokensByLine<string>(text, null);
  }, [text, syntax]);

  return (
    <div className="proxy-code-lines">
      {lines.map((line) => (
        <div key={line.lineNumber} className="proxy-code-line">
          <span className="proxy-code-gutter" aria-hidden="true">
            {line.lineNumber}
          </span>
          <span className="proxy-code-line-text">
            {syntax === "json"
              ? renderTokenizedLine(
                  line.lineText,
                  line.lineStart,
                  line.tokens as Array<{ kind: JsonTokenKind; start: number; end: number }>,
                  JSON_TOKEN_COLOR,
                  matches,
                  activeHit,
                  `ln-${line.lineNumber}`
                )
              : syntax === "xml"
                ? renderTokenizedLine(
                    line.lineText,
                    line.lineStart,
                    line.tokens as Array<{ kind: XmlTokenKind; start: number; end: number }>,
                    XML_TOKEN_COLOR,
                    matches,
                    activeHit,
                    `ln-${line.lineNumber}`
                  )
                : renderSearchSlice(
                    line.lineText,
                    line.lineStart,
                    matches,
                    activeHit,
                    `ln-${line.lineNumber}`
                  )}
            {line.lineText.length === 0 ? "\u200b" : null}
          </span>
        </div>
      ))}
    </div>
  );
};

/** 构造用于放大弹窗或行内展示的虚拟 JSON `ProxyDecodedBody`。 */
function makeVirtualJsonBody(jsonText: string): ProxyDecodedBody {
  const size = jsonText.length;
  return {
    kind: "json",
    text: jsonText,
    dataUri: null,
    mime: "application/json",
    rawSize: size,
    decodedSize: size,
    truncated: false,
    encoding: null,
  };
}

/** 放大查看正文的模态弹窗（遵循 `useFocusTrap` 与 `Cmd/Ctrl+F` 快捷搜索聚焦）。 */
export const ProxyBodyExpandModal: React.FC<{
  title: string;
  body: ProxyDecodedBody;
  resetKey: string;
  flowId?: number;
  side?: "request" | "response" | "ws";
  wsFrameId?: number | null;
  lineNumbers?: boolean;
  onToggleLineNumbers?: (next: boolean) => void;
  onCopy: (text: string) => void;
  onSaveBody?: (opts: SaveBodyOptions) => void;
  onClose: () => void;
  t: I18nMessages;
}> = ({
  title,
  body,
  resetKey,
  flowId,
  side,
  wsFrameId,
  lineNumbers,
  onToggleLineNumbers,
  onCopy,
  onSaveBody,
  onClose,
  t,
}) => {
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);

  useFocusTrap(cardRef, true, { onEscape: onClose });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (!isTopMostModal(cardRef.current)) return;
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        const input = cardRef.current?.querySelector<HTMLInputElement>(
          ".proxy-body-search-input"
        );
        if (input) {
          e.preventDefault();
          e.stopPropagation();
          input.focus();
          input.select();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={cardRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="modal-card proxy-body-expand-card"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span id={titleId} className="mono proxy-expand-title" title={title}>
            {title}
          </span>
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
        <div className="modal-body proxy-body-expand-body">
          <ProxyBodyViewer
            body={body}
            resetKey={`${resetKey}-expanded`}
            flowId={flowId}
            side={side}
            wsFrameId={wsFrameId}
            title={title}
            lineNumbers={lineNumbers}
            onToggleLineNumbers={onToggleLineNumbers}
            onCopy={onCopy}
            onSaveBody={onSaveBody}
            isExpandedModal
            t={t}
          />
        </div>
      </div>
    </div>
  );
};

/** Form URL-Encoded 键值表格（支持 URL 解码、搜索高亮、仅看匹配与内嵌 JSON 展开/放大）。 */
const FormBodyTable: React.FC<{
  fields: FormFieldItem[];
  searchQuery: string;
  onlyMatched: boolean;
  unescapeNested: boolean;
  unescapedMap: Map<number, { value: unknown; count: number }>;
  expandedKeys: Set<number>;
  panelModes: Record<number, "pretty" | "tree">;
  onToggleFieldJson: (index: number) => void;
  onSetPanelMode: (index: number, mode: "pretty" | "tree") => void;
  onInspectJson: (title: string, jsonText: string) => void;
  onCopy: (text: string) => void;
  t: I18nMessages;
}> = ({
  fields,
  searchQuery,
  onlyMatched,
  unescapeNested,
  unescapedMap,
  expandedKeys,
  panelModes,
  onToggleFieldJson,
  onSetPanelMode,
  onInspectJson,
  onCopy,
  t,
}) => {
  const needle = searchQuery.trim().toLowerCase();

  const rows = useMemo(() => {
    if (!needle || !onlyMatched) return fields;
    return fields.filter((f) => {
      if (f.key.toLowerCase().includes(needle)) return true;
      if (f.value.toLowerCase().includes(needle)) return true;
      if (unescapeNested && unescapedMap.has(f.index)) {
        try {
          return JSON.stringify(unescapedMap.get(f.index)!.value)
            .toLowerCase()
            .includes(needle);
        } catch {
          return false;
        }
      }
      return false;
    });
  }, [fields, needle, onlyMatched, unescapeNested, unescapedMap]);

  if (rows.length === 0) {
    return (
      <div className="proxy-muted proxy-empty-small proxy-form-empty">
        {t.proxyBodyNoMatchingFields}
      </div>
    );
  }

  return (
    <div className="proxy-form-wrap">
      <table className="proxy-kv-table proxy-form-table mono">
        <tbody>
          {rows.map((field) => {
            const emb = field.embeddedJson;
            const isOpen = Boolean(emb && expandedKeys.has(field.index));
            const mode = panelModes[field.index] ?? "pretty";
            const activeData =
              emb && unescapeNested && unescapedMap.has(field.index)
                ? unescapedMap.get(field.index)!.value
                : emb?.parsed;
            const formattedJson =
              isOpen && emb ? JSON.stringify(activeData, null, 2) : "";
            const isRowMatch =
              Boolean(needle) &&
              (field.key.toLowerCase().includes(needle) ||
                field.value.toLowerCase().includes(needle));

            return (
              <React.Fragment key={`${field.index}-${field.rawKey}`}>
                <tr className={isRowMatch ? "is-search-match" : ""}>
                  <td className="proxy-kv-k">
                    <button
                      type="button"
                      className="proxy-kv-copy-btn mono"
                      title={t.copyContent}
                      onClick={() => onCopy(field.key)}
                    >
                      {highlightSimple(field.key, needle)}
                    </button>
                  </td>
                  <td className="proxy-kv-v">
                    <div className="proxy-form-val-row">
                      <button
                        type="button"
                        className="proxy-kv-copy-btn mono proxy-form-val-text"
                        title={t.copyContent}
                        onClick={() => onCopy(field.value)}
                      >
                        {highlightSimple(field.value, needle)}
                      </button>
                      {emb && (
                        <span className="proxy-form-row-actions">
                          <button
                            type="button"
                            className={`proxy-form-json-badge ${isOpen ? "is-active" : ""}`}
                            aria-expanded={isOpen}
                            onClick={() => onToggleFieldJson(field.index)}
                          >
                            {isOpen ? (
                              <ChevronDown size={10} strokeWidth={1.6} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={10} strokeWidth={1.6} aria-hidden="true" />
                            )}
                            <span>
                              JSON {emb.isArray ? `[${emb.itemCount}]` : `{${emb.itemCount}}`}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="icon-btn proxy-mini-icon-btn"
                            title={t.proxyBodyExpandModalBtn}
                            aria-label={t.proxyBodyExpandModalBtn}
                            onClick={() =>
                              onInspectJson(
                                field.key,
                                JSON.stringify(activeData, null, 2)
                              )
                            }
                          >
                            <Maximize2 size={10} strokeWidth={1.5} aria-hidden="true" />
                          </button>
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
                {isOpen && emb && (
                  <tr className="proxy-form-json-row">
                    <td colSpan={2} className="proxy-form-json-cell">
                      <div className="proxy-form-json-panel">
                        <div className="proxy-form-json-head">
                          <div className="proxy-seg" role="group">
                            <button
                              type="button"
                              className={`proxy-seg-btn proxy-seg-mini ${mode === "pretty" ? "is-active" : ""}`}
                              onClick={() => onSetPanelMode(field.index, "pretty")}
                            >
                              {t.proxyBodyPretty}
                            </button>
                            <button
                              type="button"
                              className={`proxy-seg-btn proxy-seg-mini ${mode === "tree" ? "is-active" : ""}`}
                              onClick={() => onSetPanelMode(field.index, "tree")}
                            >
                              {t.proxyBodyTree}
                            </button>
                          </div>
                          <div className="proxy-body-controls">
                            <button
                              type="button"
                              className="ij-btn proxy-mini-toggle"
                              onClick={() => onCopy(formattedJson)}
                            >
                              <Copy size={10} strokeWidth={1.5} aria-hidden="true" />
                              <span>{t.copyContent}</span>
                            </button>
                            <button
                              type="button"
                              className="ij-btn proxy-mini-toggle"
                              onClick={() => onInspectJson(field.key, formattedJson)}
                            >
                              <Maximize2 size={10} strokeWidth={1.5} aria-hidden="true" />
                              <span>{t.proxyBodyExpandModalBtn}</span>
                            </button>
                          </div>
                        </div>
                        {mode === "tree" ? (
                          <JsonTreeView
                            data={activeData}
                            searchQuery={searchQuery}
                            onCopy={onCopy}
                            t={t}
                          />
                        ) : (
                          <div className="proxy-form-json-code">
                            <JsonCodeView
                              text={formattedJson}
                              isJson
                              matches={findSearchMatches(formattedJson, searchQuery)}
                              activeHit={-1}
                            />
                          </div>
                        )}
                      </div>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

/** `multipart/form-data` 分段卡片列表。 */
const MultipartBodyView: React.FC<{
  parts: ProxyMultipartPart[];
  searchQuery: string;
  onCopy: (text: string) => void;
  onInspectJson: (title: string, jsonText: string) => void;
  t: I18nMessages;
}> = ({ parts, searchQuery, onCopy, onInspectJson, t }) => {
  const needle = searchQuery.trim().toLowerCase();

  return (
    <div className="proxy-mp-list">
      {parts.map((part, idx) => {
        const prettyJson =
          part.kind === "json" && part.text
            ? (() => {
                try {
                  return JSON.stringify(JSON.parse(part.text), null, 2);
                } catch {
                  return part.text;
                }
              })()
            : null;
        const shownText = prettyJson ?? part.text ?? "";
        const isSvg = part.contentType?.toLowerCase() === "image/svg+xml";

        return (
          <div key={`${part.name}-${idx}`} className="proxy-mp-card">
            <div className="proxy-mp-head mono">
              <div className="proxy-mp-meta">
                <span className="proxy-jtree-key">{part.name || `#${idx + 1}`}</span>
                {part.filename && (
                  <span className="tw-badge accent">{part.filename}</span>
                )}
                {part.contentType && (
                  <span className="tw-badge muted">{part.contentType}</span>
                )}
                <span className="proxy-muted">{formatBytes(part.size)}</span>
                {part.truncated && (
                  <span className="tw-badge warn">truncated</span>
                )}
              </div>
              <div className="proxy-body-controls">
                {part.kind === "json" && prettyJson && (
                  <button
                    type="button"
                    className="ij-btn proxy-mini-toggle"
                    onClick={() => onInspectJson(part.name || `part-${idx + 1}`, prettyJson)}
                  >
                    <Maximize2 size={10} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.proxyBodyExpandModalBtn}</span>
                  </button>
                )}
                {shownText && (
                  <button
                    type="button"
                    className="ij-btn proxy-mini-toggle"
                    onClick={() => onCopy(shownText)}
                  >
                    <Copy size={10} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.copyContent}</span>
                  </button>
                )}
              </div>
            </div>

            {part.kind === "image" && part.dataUri ? (
              <div className="proxy-img-stage is-checkerboard proxy-mp-img">
                <img src={part.dataUri} alt={part.filename || part.name || "part"} />
              </div>
            ) : isSvg && part.dataUri ? (
              <div className="proxy-mp-svg-split">
                <div className="proxy-img-stage is-checkerboard proxy-mp-img">
                  <img src={part.dataUri} alt={part.filename || part.name || "svg"} />
                </div>
                {shownText && (
                  <div className="proxy-mp-code mono">
                    <XmlCodeView
                      text={shownText}
                      matches={needle ? findSearchMatches(shownText, searchQuery) : []}
                      activeHit={-1}
                    />
                  </div>
                )}
              </div>
            ) : shownText ? (
              <div className="proxy-mp-code mono">
                {part.kind === "json" ? (
                  <JsonCodeView
                    text={shownText}
                    isJson
                    matches={needle ? findSearchMatches(shownText, searchQuery) : []}
                    activeHit={-1}
                  />
                ) : (
                  highlightSimple(shownText, needle)
                )}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
};

/** 升级版抓包正文查看器。 */
export const ProxyBodyViewer: React.FC<ProxyBodyViewerProps> = ({
  body,
  resetKey,
  flowId,
  side,
  wsFrameId,
  title,
  lineNumbers = false,
  onToggleLineNumbers,
  onCopy,
  onSaveBody,
  isExpandedModal = false,
  t,
}) => {
  const rawText = body.text ?? "";
  const isMultipart =
    body.kind === "multipart" && (body.multipartParts?.length ?? 0) > 0;
  const isImage = body.kind === "image";

  // 1. JSON / JSONP 探测
  const jsonInfo = useMemo(() => {
    if (isMultipart || isImage || body.kind === "empty" || !rawText) return null;
    if (body.kind === "json") {
      try {
        const parsed: unknown = JSON.parse(rawText);
        return { parsed, callback: null as string | null, rawJson: rawText };
      } catch {
        return null;
      }
    }
    const jsonp = unwrapJsonp(rawText);
    if (jsonp) {
      return {
        parsed: jsonp.parsed,
        callback: jsonp.callback,
        rawJson: jsonp.jsonText,
      };
    }
    return null;
  }, [body.kind, isImage, isMultipart, rawText]);

  // 2. Form URL-Encoded 探测
  const formFields = useMemo(() => {
    if (
      isMultipart ||
      isImage ||
      jsonInfo ||
      body.kind === "empty" ||
      body.kind === "binary" ||
      !isFormUrlEncodedCandidate(rawText, body.mime)
    ) {
      return null;
    }
    const parsed = parseFormUrlEncoded(rawText);
    return parsed.length > 0 ? parsed : null;
  }, [body.kind, body.mime, isImage, isMultipart, jsonInfo, rawText]);

  // 3. SVG / XML / HTML 探测
  const isSvg = useMemo(
    () =>
      !isMultipart &&
      !isImage &&
      !jsonInfo &&
      !formFields &&
      body.kind !== "empty" &&
      body.kind !== "binary" &&
      isSvgCandidate(rawText, body.mime),
    [body.kind, body.mime, formFields, isImage, isMultipart, jsonInfo, rawText]
  );

  const isXmlHtml = useMemo(
    () =>
      !isMultipart &&
      !isImage &&
      !jsonInfo &&
      !formFields &&
      body.kind !== "empty" &&
      body.kind !== "binary" &&
      isXmlOrHtmlCandidate(rawText, body.mime),
    [body.kind, body.mime, formFields, isImage, isMultipart, jsonInfo, rawText]
  );

  const canUrlDecodePlain = useMemo(
    () =>
      !isMultipart &&
      !isImage &&
      !jsonInfo &&
      !formFields &&
      !isXmlHtml &&
      body.kind === "text" &&
      hasUrlEncodedSequences(rawText),
    [body.kind, formFields, isImage, isMultipart, isXmlHtml, jsonInfo, rawText]
  );

  // 4. 嵌套转义 JSON 预计算（JSON/JSONP 主体 + Form 字段内嵌 JSON）
  const jsonUnescaped = useMemo(
    () => (jsonInfo ? deepUnescapeJson(jsonInfo.parsed) : null),
    [jsonInfo]
  );

  const formUnescapedInfo = useMemo(() => {
    if (!formFields) return { map: new Map<number, { value: unknown; count: number }>(), total: 0 };
    const map = new Map<number, { value: unknown; count: number }>();
    let total = 0;
    for (const f of formFields) {
      if (!f.embeddedJson) continue;
      const res = deepUnescapeJson(f.embeddedJson.parsed);
      if (res.unescapedCount > 0) {
        map.set(f.index, { value: res.value, count: res.unescapedCount });
        total += res.unescapedCount;
      }
    }
    return { map, total };
  }, [formFields]);

  const unescapedCount = jsonInfo
    ? (jsonUnescaped?.unescapedCount ?? 0)
    : formUnescapedInfo.total;

  // 默认视图模式
  type ViewMode = "pretty" | "tree" | "form" | "preview" | "multipart" | "raw";
  const defaultMode: ViewMode = isMultipart
    ? "multipart"
    : jsonInfo
      ? "pretty"
      : formFields
        ? "form"
        : isSvg
          ? "preview"
          : isXmlHtml
            ? "pretty"
            : "raw";

  const [viewMode, setViewMode] = useState<ViewMode>(defaultMode);
  const [wrap, setWrap] = useState(true);
  const [localLineNumbers, setLocalLineNumbers] = useState(lineNumbers);
  const [unescapeNested, setUnescapeNested] = useState(false);
  const [urlDecodePlain, setUrlDecodePlain] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [onlyMatchedFields, setOnlyMatchedFields] = useState(false);
  const [activeHit, setActiveHit] = useState(0);
  const [expandedFormJson, setExpandedFormJson] = useState<Set<number>>(() => new Set());
  const [formJsonModes, setFormJsonModes] = useState<Record<number, "pretty" | "tree">>({});
  const [nestedExpandModal, setNestedExpandModal] = useState<{
    title: string;
    body: ProxyDecodedBody;
  } | null>(null);
  const codeWrapRef = useRef<HTMLDivElement | null>(null);

  // 同步外部受控行号开关
  useEffect(() => {
    setLocalLineNumbers(lineNumbers);
  }, [lineNumbers]);

  // 切换流时复位内部视图状态
  useEffect(() => {
    setViewMode(defaultMode);
    setUnescapeNested(false);
    setUrlDecodePlain(false);
    setActiveHit(0);
    setExpandedFormJson(new Set());
    setFormJsonModes({});
    setOnlyMatchedFields(false);
  }, [resetKey, defaultMode]);

  const effectiveMode: ViewMode = useMemo(() => {
    if (viewMode === "multipart" && isMultipart) return "multipart";
    if (viewMode === "form" && formFields) return "form";
    if (viewMode === "tree" && jsonInfo) return "tree";
    if (viewMode === "preview" && isSvg) return "preview";
    if (viewMode === "pretty" && (jsonInfo || isXmlHtml)) return "pretty";
    if (viewMode === "raw") return "raw";
    return defaultMode;
  }, [defaultMode, formFields, isMultipart, isSvg, isXmlHtml, jsonInfo, viewMode]);

  const activeJsonData =
    jsonInfo && unescapeNested && jsonUnescaped && jsonUnescaped.unescapedCount > 0
      ? jsonUnescaped.value
      : jsonInfo?.parsed;

  const svgDataUri = useMemo(() => {
    if (!isSvg) return null;
    return body.dataUri ?? encodeUtf8ToSvgDataUri(rawText);
  }, [body.dataUri, isSvg, rawText]);

  const formattedXml = useMemo(
    () => (isXmlHtml && effectiveMode === "pretty" ? formatXmlHtml(rawText) : rawText),
    [effectiveMode, isXmlHtml, rawText]
  );

  const displayText = useMemo(() => {
    if (effectiveMode === "pretty" && jsonInfo) {
      try {
        return JSON.stringify(activeJsonData, null, 2);
      } catch {
        return rawText;
      }
    }
    if (effectiveMode === "pretty" && isXmlHtml) {
      return formattedXml;
    }
    if (effectiveMode === "raw" && canUrlDecodePlain && urlDecodePlain) {
      return safeUrlDecode(rawText, false);
    }
    return rawText;
  }, [
    activeJsonData,
    canUrlDecodePlain,
    effectiveMode,
    formattedXml,
    isXmlHtml,
    jsonInfo,
    rawText,
    urlDecodePlain,
  ]);

  const isTextCodeView =
    !isImage &&
    effectiveMode !== "tree" &&
    effectiveMode !== "form" &&
    effectiveMode !== "multipart" &&
    effectiveMode !== "preview";

  const matches = useMemo(
    () =>
      isTextCodeView ? findSearchMatches(displayText, searchText) : [],
    [displayText, isTextCodeView, searchText]
  );

  useEffect(() => {
    setActiveHit(0);
  }, [resetKey, searchText, effectiveMode, unescapeNested, urlDecodePlain]);

  useEffect(() => {
    if (!isTextCodeView || matches.length === 0) return;
    const activeEl = codeWrapRef.current?.querySelector<HTMLElement>(
      '[data-json-hit="active"]'
    );
    activeEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeHit, isTextCodeView, matches]);

  const clampedHit =
    matches.length > 0 ? Math.min(activeHit, matches.length - 1) : -1;

  const lineCount = useMemo(
    () => (isTextCodeView && localLineNumbers ? displayText.split("\n").length : 0),
    [displayText, isTextCodeView, localLineNumbers]
  );
  const lineNumbersTooLarge = localLineNumbers && lineCount > MAX_LINE_NUMBER_LINES;
  const showLineNumbers = isTextCodeView && localLineNumbers && !lineNumbersTooLarge;

  const codeSyntax: "json" | "xml" | "plain" =
    effectiveMode === "pretty" && jsonInfo
      ? "json"
      : effectiveMode === "pretty" && isXmlHtml
        ? "xml"
        : "plain";

  const jumpHit = (delta: number) => {
    if (matches.length === 0) return;
    setActiveHit((prev) => (prev + delta + matches.length) % matches.length);
  };

  const handleToggleLines = () => {
    const next = !localLineNumbers;
    setLocalLineNumbers(next);
    onToggleLineNumbers?.(next);
  };

  const handleCopyCurrent = () => {
    if (effectiveMode === "tree" && jsonInfo) {
      try {
        onCopy(JSON.stringify(activeJsonData, null, 2));
      } catch {
        onCopy(rawText);
      }
      return;
    }
    onCopy(displayText);
  };

  const formJsonFieldIndices = useMemo(
    () =>
      formFields
        ? formFields.filter((f) => f.embeddedJson !== null).map((f) => f.index)
        : [],
    [formFields]
  );

  const allFormJsonExpanded =
    formJsonFieldIndices.length > 0 &&
    formJsonFieldIndices.every((idx) => expandedFormJson.has(idx));

  const canSave = Boolean(
    onSaveBody &&
      flowId !== undefined &&
      side !== undefined &&
      (side !== "ws" || wsFrameId !== null) &&
      body.kind !== "empty"
  );

  if (body.kind === "empty") {
    return <div className="proxy-muted proxy-empty-small">{t.proxyNoBody}</div>;
  }

  const showSearchInput = !isImage && effectiveMode !== "preview";

  return (
    <div className={`proxy-body-box ${isExpandedModal ? "is-expanded" : ""}`}>
      <div className="proxy-body-toolbar mono">
        <div className="proxy-body-meta-group">
          {body.mime && <span className="tw-badge muted">{body.mime}</span>}
          {jsonInfo?.callback && (
            <span className="tw-badge accent">
              {t.proxyBodyJsonpBadge(jsonInfo.callback)}
            </span>
          )}
          {body.encoding && <span className="tw-badge muted">{body.encoding}</span>}
          {formFields && (
            <span className="proxy-muted">
              {t.proxyBodyFieldsCount(formFields.length)}
            </span>
          )}
          {isMultipart && (
            <span className="proxy-muted">
              {t.proxyBodyPartsCount(body.multipartParts!.length)}
            </span>
          )}
          <span className="proxy-muted">
            {formatBytes(body.decodedSize)}
            {body.decodedSize !== body.rawSize
              ? ` (raw ${formatBytes(body.rawSize)})`
              : ""}
          </span>
        </div>

        <div className="proxy-body-controls">
          {isMultipart && (
            <div className="proxy-seg" role="group">
              <button
                type="button"
                className={`proxy-seg-btn proxy-seg-mini ${effectiveMode === "multipart" ? "is-active" : ""}`}
                onClick={() => setViewMode("multipart")}
              >
                {t.proxyBodyMultipart}
              </button>
              {rawText && (
                <button
                  type="button"
                  className={`proxy-seg-btn proxy-seg-mini ${effectiveMode === "raw" ? "is-active" : ""}`}
                  onClick={() => setViewMode("raw")}
                >
                  {t.proxyBodyRaw}
                </button>
              )}
            </div>
          )}

          {jsonInfo && (
            <div className="proxy-seg" role="group">
              <button
                type="button"
                className={`proxy-seg-btn proxy-seg-mini ${effectiveMode === "pretty" ? "is-active" : ""}`}
                onClick={() => setViewMode("pretty")}
              >
                {t.proxyBodyPretty}
              </button>
              <button
                type="button"
                className={`proxy-seg-btn proxy-seg-mini ${effectiveMode === "tree" ? "is-active" : ""}`}
                onClick={() => setViewMode("tree")}
              >
                {t.proxyBodyTree}
              </button>
              <button
                type="button"
                className={`proxy-seg-btn proxy-seg-mini ${effectiveMode === "raw" ? "is-active" : ""}`}
                onClick={() => setViewMode("raw")}
              >
                {t.proxyBodyRaw}
              </button>
            </div>
          )}

          {formFields && (
            <div className="proxy-seg" role="group">
              <button
                type="button"
                className={`proxy-seg-btn proxy-seg-mini ${effectiveMode === "form" ? "is-active" : ""}`}
                onClick={() => setViewMode("form")}
              >
                {t.proxyBodyForm}
              </button>
              <button
                type="button"
                className={`proxy-seg-btn proxy-seg-mini ${effectiveMode === "raw" ? "is-active" : ""}`}
                onClick={() => setViewMode("raw")}
              >
                {t.proxyBodyRaw}
              </button>
            </div>
          )}

          {isSvg && (
            <div className="proxy-seg" role="group">
              <button
                type="button"
                className={`proxy-seg-btn proxy-seg-mini ${effectiveMode === "preview" ? "is-active" : ""}`}
                onClick={() => setViewMode("preview")}
              >
                {t.proxyBodyPreview}
              </button>
              <button
                type="button"
                className={`proxy-seg-btn proxy-seg-mini ${effectiveMode === "pretty" ? "is-active" : ""}`}
                onClick={() => setViewMode("pretty")}
              >
                {t.proxyBodyPretty}
              </button>
              <button
                type="button"
                className={`proxy-seg-btn proxy-seg-mini ${effectiveMode === "raw" ? "is-active" : ""}`}
                onClick={() => setViewMode("raw")}
              >
                {t.proxyBodyRaw}
              </button>
            </div>
          )}

          {!isSvg && isXmlHtml && (
            <div className="proxy-seg" role="group">
              <button
                type="button"
                className={`proxy-seg-btn proxy-seg-mini ${effectiveMode === "pretty" ? "is-active" : ""}`}
                onClick={() => setViewMode("pretty")}
              >
                {t.proxyBodyPretty}
              </button>
              <button
                type="button"
                className={`proxy-seg-btn proxy-seg-mini ${effectiveMode === "raw" ? "is-active" : ""}`}
                onClick={() => setViewMode("raw")}
              >
                {t.proxyBodyRaw}
              </button>
            </div>
          )}

          {unescapedCount > 0 &&
            (effectiveMode === "pretty" ||
              effectiveMode === "tree" ||
              effectiveMode === "form") && (
              <button
                type="button"
                className={`ij-btn proxy-mini-toggle ${unescapeNested ? "is-active" : ""}`}
                aria-pressed={unescapeNested}
                onClick={() => setUnescapeNested((v) => !v)}
              >
                <Sparkles size={11} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.proxyBodyUnescapeJson(unescapedCount)}</span>
              </button>
            )}

          {effectiveMode === "form" && formJsonFieldIndices.length > 0 && (
            <button
              type="button"
              className="ij-btn proxy-mini-toggle"
              onClick={() => {
                setExpandedFormJson(
                  allFormJsonExpanded ? new Set() : new Set(formJsonFieldIndices)
                );
              }}
            >
              <span>
                {allFormJsonExpanded
                  ? t.proxyBodyCollapseAllJson
                  : t.proxyBodyExpandAllJson}
              </span>
            </button>
          )}

          {canUrlDecodePlain && effectiveMode === "raw" && (
            <button
              type="button"
              className={`ij-btn proxy-mini-toggle ${urlDecodePlain ? "is-active" : ""}`}
              aria-pressed={urlDecodePlain}
              onClick={() => setUrlDecodePlain((v) => !v)}
            >
              <span>{t.proxyBodyUrlDecode}</span>
            </button>
          )}

          {isTextCodeView && (
            <>
              <button
                type="button"
                className={`ij-btn proxy-mini-toggle ${wrap ? "is-active" : ""}`}
                title={t.proxyBodyWrap}
                aria-pressed={wrap}
                onClick={() => setWrap((v) => !v)}
              >
                <WrapText size={11} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.proxyBodyWrap}</span>
              </button>
              <button
                type="button"
                className={`ij-btn proxy-mini-toggle ${localLineNumbers ? "is-active" : ""}`}
                title={t.proxyBodyLineNumbers}
                aria-pressed={localLineNumbers}
                onClick={handleToggleLines}
              >
                <ListOrdered size={11} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.proxyBodyLineNumbers}</span>
              </button>
            </>
          )}

          {!isExpandedModal && (
            <button
              type="button"
              className="ij-btn proxy-mini-toggle"
              title={t.proxyBodyExpandModalBtn}
              onClick={() =>
                setNestedExpandModal({
                  title: title || t.proxyBodyExpandModalTitle,
                  body,
                })
              }
            >
              <Maximize2 size={11} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.proxyBodyExpandModalBtn}</span>
            </button>
          )}

          {canSave && (
            <button
              type="button"
              className="ij-btn proxy-mini-toggle"
              title={t.proxyBodySaveBtn}
              onClick={() =>
                onSaveBody!({
                  flowId: flowId!,
                  side: side!,
                  wsFrameId,
                  mime: body.mime,
                  kind: body.kind,
                })
              }
            >
              <Download size={11} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.proxyBodySaveBtn}</span>
            </button>
          )}

          {!isImage && rawText && (
            <button
              type="button"
              className="ij-btn proxy-mini-toggle"
              onClick={handleCopyCurrent}
            >
              <Copy size={10} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.copyContent}</span>
            </button>
          )}
        </div>
      </div>

      {showSearchInput && (
        <div className="proxy-body-search">
          <Search
            size={11}
            strokeWidth={1.5}
            className="proxy-search-icon"
            aria-hidden="true"
          />
          <input
            type="text"
            className="ij-input mono proxy-body-search-input"
            placeholder={t.proxyBodySearchPlaceholder}
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter" && isTextCodeView) {
                e.preventDefault();
                jumpHit(e.shiftKey ? -1 : 1);
              }
            }}
          />
          {effectiveMode === "form" && (
            <label className="proxy-form-filter-chk">
              <input
                type="checkbox"
                checked={onlyMatchedFields}
                onChange={(e) => setOnlyMatchedFields(e.target.checked)}
              />
              <span>{t.proxyBodyOnlyMatched}</span>
            </label>
          )}
          {searchText && isTextCodeView && (
            <>
              <span className="proxy-body-search-count mono">
                {matches.length > 0
                  ? `${clampedHit + 1}/${matches.length}`
                  : t.proxyBodySearchNoMatch}
              </span>
              <button
                type="button"
                className="icon-btn proxy-mini-icon-btn"
                disabled={matches.length === 0}
                aria-label={t.prevMatch}
                onClick={() => jumpHit(-1)}
              >
                <ChevronUp size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn proxy-mini-icon-btn"
                disabled={matches.length === 0}
                aria-label={t.nextMatch}
                onClick={() => jumpHit(1)}
              >
                <ChevronDown size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </>
          )}
          {searchText && (
            <button
              type="button"
              className="icon-btn proxy-mini-icon-btn"
              aria-label={t.close}
              onClick={() => setSearchText("")}
            >
              <X size={11} strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {body.truncated && (
        <div className="proxy-inline-note is-warn">
          <AlertTriangle size={12} strokeWidth={1.5} aria-hidden="true" />
          <span>
            {t.proxyBodyTruncated(
              formatBytes(body.decodedSize),
              formatBytes(body.rawSize)
            )}
          </span>
        </div>
      )}

      {lineNumbersTooLarge && (
        <div className="proxy-inline-note is-warn">
          <AlertTriangle size={12} strokeWidth={1.5} aria-hidden="true" />
          <span>{t.proxyBodyLineNumbersLimit}</span>
        </div>
      )}

      {isImage && body.dataUri ? (
        <div className={`proxy-img-stage is-checkerboard ${isExpandedModal ? "is-expanded" : ""}`}>
          <img src={body.dataUri} alt={body.mime || "response image"} />
        </div>
      ) : effectiveMode === "preview" && svgDataUri ? (
        <div className={`proxy-img-stage is-checkerboard ${isExpandedModal ? "is-expanded" : ""}`}>
          <img src={svgDataUri} alt={body.mime || "svg preview"} />
        </div>
      ) : effectiveMode === "multipart" && body.multipartParts ? (
        <MultipartBodyView
          parts={body.multipartParts}
          searchQuery={searchText}
          onCopy={onCopy}
          onInspectJson={(fieldTitle, jsonText) =>
            setNestedExpandModal({
              title: fieldTitle,
              body: makeVirtualJsonBody(jsonText),
            })
          }
          t={t}
        />
      ) : effectiveMode === "form" && formFields ? (
        <FormBodyTable
          fields={formFields}
          searchQuery={searchText}
          onlyMatched={onlyMatchedFields}
          unescapeNested={unescapeNested}
          unescapedMap={formUnescapedInfo.map}
          expandedKeys={expandedFormJson}
          panelModes={formJsonModes}
          onToggleFieldJson={(idx) =>
            setExpandedFormJson((prev) => {
              const next = new Set(prev);
              if (next.has(idx)) next.delete(idx);
              else next.add(idx);
              return next;
            })
          }
          onSetPanelMode={(idx, mode) =>
            setFormJsonModes((prev) => ({ ...prev, [idx]: mode }))
          }
          onInspectJson={(fieldTitle, jsonText) =>
            setNestedExpandModal({
              title: fieldTitle,
              body: makeVirtualJsonBody(jsonText),
            })
          }
          onCopy={onCopy}
          t={t}
        />
      ) : effectiveMode === "tree" && jsonInfo ? (
        <JsonTreeView
          data={activeJsonData}
          searchQuery={searchText}
          onCopy={onCopy}
          t={t}
        />
      ) : (
        <div
          ref={codeWrapRef}
          className={`proxy-json-wrap ${wrap ? "" : "is-nowrap"} ${
            showLineNumbers ? "has-line-numbers" : ""
          } ${isExpandedModal ? "is-expanded" : ""}`}
        >
          {showLineNumbers ? (
            <LineNumberedCodeView
              text={displayText}
              syntax={codeSyntax}
              matches={matches}
              activeHit={clampedHit}
            />
          ) : codeSyntax === "xml" ? (
            <XmlCodeView
              text={displayText}
              matches={matches}
              activeHit={clampedHit}
            />
          ) : (
            <JsonCodeView
              text={displayText}
              isJson={codeSyntax === "json"}
              matches={matches}
              activeHit={clampedHit}
            />
          )}
        </div>
      )}

      {nestedExpandModal && (
        <ProxyBodyExpandModal
          title={nestedExpandModal.title}
          body={nestedExpandModal.body}
          resetKey={`${resetKey}-nested-${nestedExpandModal.title}`}
          flowId={nestedExpandModal.body === body ? flowId : undefined}
          side={nestedExpandModal.body === body ? side : undefined}
          wsFrameId={nestedExpandModal.body === body ? wsFrameId : undefined}
          lineNumbers={localLineNumbers}
          onToggleLineNumbers={onToggleLineNumbers}
          onCopy={onCopy}
          onSaveBody={nestedExpandModal.body === body ? onSaveBody : undefined}
          onClose={() => setNestedExpandModal(null)}
          t={t}
        />
      )}
    </div>
  );
};
