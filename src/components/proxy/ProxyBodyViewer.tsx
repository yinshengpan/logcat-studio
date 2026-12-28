/**
 * @file 网络抓包正文查看器与全屏放大弹窗（ProxyBodyViewer / ProxyBodyExpandModal）
 * 自动识别并支持：
 * - `application/x-www-form-urlencoded` 表单表格（拆分为 `FormBodyTable`）
 * - JSON / JSONP（Pretty / Tree / Raw、递归展开嵌套转义 JSON 字符串）
 * - `multipart/form-data` 分段卡片（拆分为 `MultipartBodyView`）
 * - XML / HTML / SVG（缩进格式化、词法着色、SVG 安全 `<img>` 预览）
 * - 普通文本 URL 解码预览、可选逻辑行号、`O(Tokens + Matches)` 游标搜索高亮、放大查看与本地保存。
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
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
import type { I18nMessages } from "../../i18n";
import type { ProxyDecodedBody } from "../../types";
import { formatBytes } from "../../utils/formatters";
import {
  findSearchMatches,
  type JsonTokenKind,
  type SearchMatch,
  tokenizeJson,
} from "../../utils/jsonHighlight";
import {
  JSON_TOKEN_COLOR,
  JsonCodeView,
  renderWithSearchMarks,
} from "../JsonCodeView";
import { FormBodyTable } from "./FormBodyTable";
import { JsonTreeView } from "./JsonTreeView";
import { MultipartBodyView } from "./MultipartBodyView";
import {
  ProxyBodyExpandModalShell,
  type ProxyBodyExpandSaveOptions,
} from "./ProxyBodyExpandModal";
import { makeVirtualJsonBody } from "./proxyHelpers";
import {
  deepUnescapeJson,
  encodeUtf8ToSvgDataUri,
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

const XML_TOKEN_COLOR: Record<XmlTokenKind, string> = {
  tag: "var(--syn-op)",
  attrName: "var(--syn-key)",
  attrValue: "var(--syn-str)",
  comment: "var(--text-muted)",
  punctuation: "var(--text-secondary)",
  text: "inherit",
};

/** 供上层 `NetworkProxyApp` 调用的保存正文回调参数。 */
export type SaveBodyOptions = ProxyBodyExpandSaveOptions;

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

/** 按语法 token + 单调递增搜索高亮游标渲染单段/单行代码文本（`O(Tokens + Matches)`）。 */
function renderTokenizedLine<K extends string>(
  lineText: string,
  lineStart: number,
  tokens: Array<{ kind: K; start: number; end: number }>,
  colorMap: Record<K, string>,
  matches: SearchMatch[],
  matchStartIdx: number,
  activeHit: number,
  keyPrefix: string
): { nodes: React.ReactNode[]; nextMatchIdx: number } {
  if (tokens.length === 0) {
    return renderWithSearchMarks(
      lineText,
      lineStart,
      matches,
      matchStartIdx,
      activeHit,
      keyPrefix
    );
  }
  const out: React.ReactNode[] = [];
  let cursor = lineStart;
  let mIdx = matchStartIdx;
  const lineEnd = lineStart + lineText.length;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.start > cursor) {
      const plain = lineText.slice(cursor - lineStart, tok.start - lineStart);
      const res = renderWithSearchMarks(
        plain,
        cursor,
        matches,
        mIdx,
        activeHit,
        `${keyPrefix}-p-${i}`
      );
      out.push(...res.nodes);
      mIdx = res.nextMatchIdx;
    }
    const seg = lineText.slice(tok.start - lineStart, tok.end - lineStart);
    const res = renderWithSearchMarks(
      seg,
      tok.start,
      matches,
      mIdx,
      activeHit,
      `${keyPrefix}-ts-${i}`
    );
    out.push(
      <span key={`${keyPrefix}-t-${i}`} style={{ color: colorMap[tok.kind] }}>
        {res.nodes}
      </span>
    );
    mIdx = res.nextMatchIdx;
    cursor = tok.end;
  }
  if (cursor < lineEnd) {
    const tail = lineText.slice(cursor - lineStart);
    const res = renderWithSearchMarks(
      tail,
      cursor,
      matches,
      mIdx,
      activeHit,
      `${keyPrefix}-tail`
    );
    out.push(...res.nodes);
    mIdx = res.nextMatchIdx;
  }
  return { nodes: out, nextMatchIdx: mIdx };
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
      return renderWithSearchMarks(text, 0, matches, 0, activeHit, "xml-plain").nodes;
    }
    return renderTokenizedLine(
      text,
      0,
      tokens,
      XML_TOKEN_COLOR,
      matches,
      0,
      activeHit,
      "xml"
    ).nodes;
  }, [text, tokens, matches, activeHit]);
  return <>{nodes}</>;
};

/** 带逻辑行号的代码视图（跨行共享单调搜索游标并 memoize 渲染结果，避免大响应搜索卡顿）。 */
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

  const renderedRows = useMemo(() => {
    let mIdx = 0;
    return lines.map((line) => {
      let lineNodes: React.ReactNode[];
      if (syntax === "json") {
        const res = renderTokenizedLine(
          line.lineText,
          line.lineStart,
          line.tokens as Array<{ kind: JsonTokenKind; start: number; end: number }>,
          JSON_TOKEN_COLOR,
          matches,
          mIdx,
          activeHit,
          `ln-${line.lineNumber}`
        );
        lineNodes = res.nodes;
        mIdx = res.nextMatchIdx;
      } else if (syntax === "xml") {
        const res = renderTokenizedLine(
          line.lineText,
          line.lineStart,
          line.tokens as Array<{ kind: XmlTokenKind; start: number; end: number }>,
          XML_TOKEN_COLOR,
          matches,
          mIdx,
          activeHit,
          `ln-${line.lineNumber}`
        );
        lineNodes = res.nodes;
        mIdx = res.nextMatchIdx;
      } else {
        const res = renderWithSearchMarks(
          line.lineText,
          line.lineStart,
          matches,
          mIdx,
          activeHit,
          `ln-${line.lineNumber}`
        );
        lineNodes = res.nodes;
        mIdx = res.nextMatchIdx;
      }
      return (
        <div key={line.lineNumber} className="proxy-code-line">
          <span className="proxy-code-gutter" aria-hidden="true">
            {line.lineNumber}
          </span>
          <span className="proxy-code-line-text">
            {lineNodes}
            {line.lineText.length === 0 ? "\u200b" : null}
          </span>
        </div>
      );
    });
  }, [lines, syntax, matches, activeHit]);

  return <div className="proxy-code-lines">{renderedRows}</div>;
};

/** 放大查看正文的模态弹窗。 */
export const ProxyBodyExpandModal: React.FC<
  Omit<React.ComponentProps<typeof ProxyBodyExpandModalShell>, "renderViewer">
> = (props) => (
  <ProxyBodyExpandModalShell
    {...props}
    renderViewer={(viewerProps) => <ProxyBodyViewer {...viewerProps} />}
  />
);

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

  const svgDataUri = useMemo(() => {
    if (!isSvg) return null;
    return body.dataUri ?? encodeUtf8ToSvgDataUri(rawText);
  }, [body.dataUri, isSvg, rawText]);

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
    if (!formFields) {
      return { map: new Map<number, { value: unknown; count: number }>(), total: 0 };
    }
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

  // 默认视图模式（SVG 无有效 Data URI 时回退为 pretty，避免预览 Tab 展示无工具栏源码）
  type ViewMode = "pretty" | "tree" | "form" | "preview" | "multipart" | "raw";
  const defaultMode: ViewMode = isMultipart
    ? "multipart"
    : jsonInfo
      ? "pretty"
      : formFields
        ? "form"
        : isSvg && svgDataUri
          ? "preview"
          : isSvg || isXmlHtml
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

  useEffect(() => {
    setLocalLineNumbers(lineNumbers);
  }, [lineNumbers]);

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
    if (viewMode === "preview" && isSvg && svgDataUri) return "preview";
    if (viewMode === "pretty" && (jsonInfo || isXmlHtml || isSvg)) return "pretty";
    if (viewMode === "raw") return "raw";
    return defaultMode;
  }, [defaultMode, formFields, isMultipart, isSvg, isXmlHtml, jsonInfo, svgDataUri, viewMode]);

  const activeJsonData =
    jsonInfo && unescapeNested && jsonUnescaped && jsonUnescaped.unescapedCount > 0
      ? jsonUnescaped.value
      : jsonInfo?.parsed;

  const formattedXml = useMemo(
    () =>
      (isXmlHtml || isSvg) && effectiveMode === "pretty" ? formatXmlHtml(rawText) : rawText,
    [effectiveMode, isSvg, isXmlHtml, rawText]
  );

  const displayText = useMemo(() => {
    if (effectiveMode === "pretty" && jsonInfo) {
      try {
        return JSON.stringify(activeJsonData, null, 2);
      } catch {
        return rawText;
      }
    }
    if (effectiveMode === "pretty" && (isXmlHtml || isSvg)) {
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
    isSvg,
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
    () => (isTextCodeView ? findSearchMatches(displayText, searchText) : []),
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
      : effectiveMode === "pretty" && (isXmlHtml || isSvg)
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
      (side !== "ws" || wsFrameId != null) &&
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
                disabled={!svgDataUri}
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

          {!isExpandedModal && !isImage && (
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
      ) : isImage ? (
        <div className="proxy-muted proxy-empty-small">
          {t.proxyBodyTruncated(
            formatBytes(body.decodedSize),
            formatBytes(body.rawSize)
          )}
          {canSave ? ` — ${t.proxyBodySaveBtn}` : ""}
        </div>
      ) : effectiveMode === "preview" && svgDataUri ? (
        <div className={`proxy-img-stage is-checkerboard ${isExpandedModal ? "is-expanded" : ""}`}>
          <img src={svgDataUri} alt={body.mime || "svg preview"} />
        </div>
      ) : effectiveMode === "multipart" && body.multipartParts ? (
        <MultipartBodyView
          parts={body.multipartParts}
          searchQuery={searchText}
          renderXml={(xmlText, query) => (
            <XmlCodeView
              text={xmlText}
              matches={query.trim() ? findSearchMatches(xmlText, query) : []}
              activeHit={-1}
            />
          )}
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
