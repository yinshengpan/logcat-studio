/**
 * @file 网络抓包 Body 纯解析、格式化与词法高亮工具（proxyBodyParsers）
 * 涵盖：安全 URL 解码、Form URL-Encoded 解析、内嵌/递归嵌套 JSON 还原、JSONP 剥壳、
 * XML/HTML/SVG 缩进格式化与词法分词、按行切分 Token、SVG Data URI 编码与导出文件名建议。
 * 保持零 DOM / Tauri 副作用，确保 Node Vitest 可直接测试。
 */

const MAX_EMBEDDED_JSON_CHARS = 256 * 1024;
const MAX_FORM_HEURISTIC_CHARS = 512 * 1024;
const MAX_XML_FORMAT_CHARS = 256 * 1024;
const MAX_SVG_DATA_URI_BYTES = 2 * 1024 * 1024;

/** 连续合法 `%XX` 序列匹配（用于安全分段解码，避免单个非法 `%` 导致整段解码失败） */
const PERCENT_RUN_RE = /(?:%[0-9A-Fa-f]{2})+/g;
const FORM_KEY_RE = /^[^=\s&?#]{1,200}$/;
// 无 MIME 启发式分支排除 `+` 与 `/`（防止单行 Base64 末尾带 `=`/`==` 被误判为表单并篡改 `+`）
const FORM_HEURISTIC_KEY_RE = /^[A-Za-z0-9_.\-[\]%]{1,200}$/;
const JSONP_RE = /^(?:\/\*[\s\S]*?\*\/\s*)?([A-Za-z_$][\w$.]*)\s*\(\s*([\s\S]*?)\s*\)\s*;?\s*$/;

const HTML_VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

/** 内嵌 JSON 解析结果 */
export interface EmbeddedJsonResult {
  parsed: unknown;
  isArray: boolean;
  itemCount: number;
}

/** `application/x-www-form-urlencoded` 解析出的单个键值字段 */
export interface FormFieldItem {
  index: number;
  rawKey: string;
  key: string;
  rawValue: string;
  value: string;
  embeddedJson: EmbeddedJsonResult | null;
}

/** XML / HTML 词法 Token 类型 */
export type XmlTokenKind =
  | "tag"
  | "attrName"
  | "attrValue"
  | "comment"
  | "punctuation"
  | "text";

/** XML / HTML 词法 Token */
export interface XmlToken {
  kind: XmlTokenKind;
  start: number;
  end: number;
}

/** 按行切分后的代码行结构（供带行号视图复用，保留全局字符偏移 `lineStart`） */
export interface CodeLineData<K extends string> {
  lineNumber: number;
  lineStart: number;
  lineText: string;
  tokens: Array<{ kind: K; start: number; end: number }>;
}

/**
 * 安全执行 URL 解码：
 * 仅对连续合法的 `%XX` 字节序列调用 `decodeURIComponent`，遇到非法 `%` 序列时保留原文不抛异常。
 */
export function safeUrlDecode(raw: string, plusAsSpace = false): string {
  const input = plusAsSpace ? raw.replace(/\+/g, " ") : raw;
  if (!input.includes("%")) return input;
  return input.replace(PERCENT_RUN_RE, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** 判断文本中是否包含至少 2 处 `%XX` URL 编码序列。 */
export function hasUrlEncodedSequences(text: string): boolean {
  const matches = text.match(/%[0-9A-Fa-f]{2}/g);
  return matches !== null && matches.length >= 2;
}

/** 尝试将字符串值解析为合法 JSON 对象或数组（不将纯数字/布尔误判为内嵌 JSON）。 */
export function tryParseEmbeddedJson(value: string): EmbeddedJsonResult | null {
  if (!value || value.length > MAX_EMBEDDED_JSON_CHARS) return null;
  const trimmed = value.trim();
  if (
    trimmed.length < 2 ||
    (!trimmed.startsWith("{") && !trimmed.startsWith("["))
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null) return null;
    const isArray = Array.isArray(parsed);
    return {
      parsed,
      isArray,
      itemCount: isArray ? parsed.length : Object.keys(parsed).length,
    };
  } catch {
    return null;
  }
}

/**
 * 深度优先递归展开 JSON 值中二次/多次序列化的 JSON 字符串（仅展开对象/数组，保留 `"123"` / `"true"` 原样）。
 */
export function deepUnescapeJson(
  value: unknown,
  options?: { maxDepth?: number; maxNodes?: number }
): { value: unknown; unescapedCount: number } {
  const maxDepth = options?.maxDepth ?? 6;
  const maxNodes = options?.maxNodes ?? 6000;
  let unescapedCount = 0;
  let visited = 0;

  const walk = (node: unknown, depth: number): unknown => {
    visited += 1;
    if (visited > maxNodes || depth > maxDepth) return node;

    if (typeof node === "string") {
      if (node.length < 2 || node.length > MAX_EMBEDDED_JSON_CHARS) return node;
      const trimmed = node.trim();
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return node;
      try {
        const inner: unknown = JSON.parse(trimmed);
        if (typeof inner === "object" && inner !== null) {
          unescapedCount += 1;
          return walk(inner, depth + 1);
        }
      } catch {
        // 非合法 JSON 字符串保持原样
      }
      return node;
    }

    if (Array.isArray(node)) {
      let changed = false;
      const next = node.map((item) => {
        if (visited >= maxNodes) return item;
        const w = walk(item, depth + 1);
        if (w !== item) changed = true;
        return w;
      });
      return changed ? next : node;
    }

    if (typeof node === "object" && node !== null) {
      const record = node as Record<string, unknown>;
      let changed = false;
      const next: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(record)) {
        const w = visited >= maxNodes ? v : walk(v, depth + 1);
        if (k === "__proto__") {
          Object.defineProperty(next, k, {
            value: w,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          next[k] = w;
        }
        if (w !== v) changed = true;
      }
      return changed ? next : node;
    }

    return node;
  };

  return { value: walk(value, 0), unescapedCount };
}

/** 判断正文是否应按 `application/x-www-form-urlencoded` 表单表格解析展示。 */
export function isFormUrlEncodedCandidate(
  text: string,
  mime?: string | null
): boolean {
  if (!text) return false;
  const lowerMime = (mime ?? "").toLowerCase();
  if (lowerMime.includes("x-www-form-urlencoded")) {
    return text.trim().length > 0;
  }
  if (
    lowerMime.includes("json") ||
    lowerMime.includes("xml") ||
    lowerMime.includes("html") ||
    lowerMime.includes("javascript") ||
    lowerMime.includes("css") ||
    lowerMime.includes("svg")
  ) {
    return false;
  }
  if (text.length > MAX_FORM_HEURISTIC_CHARS) return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) return false;
  if (!trimmed.includes("=")) return false;

  const segments = trimmed.split("&").filter((s) => s.length > 0);
  if (segments.length === 0) return false;
  let eqCount = 0;
  for (const seg of segments) {
    const eqIdx = seg.indexOf("=");
    if (eqIdx <= 0) return false;
    const key = seg.slice(0, eqIdx);
    const val = seg.slice(eqIdx + 1);
    if (!FORM_KEY_RE.test(key) || !FORM_HEURISTIC_KEY_RE.test(key)) return false;
    if (segments.length === 1 && (val.length === 0 || /^=+$/.test(val))) return false;
    eqCount += 1;
  }
  return eqCount >= 1;
}

/** 将 `x-www-form-urlencoded` 文本解析为结构化键值数组（自动 URL 解码并探测内嵌 JSON）。 */
export function parseFormUrlEncoded(raw: string): FormFieldItem[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const items: FormFieldItem[] = [];
  const segments = trimmed.split("&");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) continue;
    const eqIdx = seg.indexOf("=");
    const rawKey = eqIdx >= 0 ? seg.slice(0, eqIdx) : seg;
    const rawValue = eqIdx >= 0 ? seg.slice(eqIdx + 1) : "";
    const key = safeUrlDecode(rawKey, true);
    const value = safeUrlDecode(rawValue, true);
    items.push({
      index: items.length,
      rawKey,
      key,
      rawValue,
      value,
      embeddedJson: tryParseEmbeddedJson(value),
    });
  }
  return items;
}

/** 识别并剥离 JSONP 包装（如 `callback({...});` 或带空注释前缀的 `jQuery.cb([...])`）。 */
export function unwrapJsonp(
  raw: string
): { callback: string; jsonText: string; parsed: unknown } | null {
  if (!raw || raw.length > MAX_EMBEDDED_JSON_CHARS * 4) return null;
  const trimmed = raw.trim();
  const match = JSONP_RE.exec(trimmed);
  if (!match) return null;
  const callback = match[1];
  const jsonText = match[2].trim();
  if (!jsonText.startsWith("{") && !jsonText.startsWith("[")) return null;
  try {
    const parsed: unknown = JSON.parse(jsonText);
    if (typeof parsed !== "object" || parsed === null) return null;
    return { callback, jsonText, parsed };
  } catch {
    return null;
  }
}

/** 判断正文是否为 SVG 矢量图源码。 */
export function isSvgCandidate(text: string, mime?: string | null): boolean {
  const lowerMime = (mime ?? "").toLowerCase();
  if (lowerMime === "image/svg+xml") return text.trim().length > 0;
  const trimmed = text.trimStart();
  return /^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(trimmed) ||
    /^<\?xml[\s\S]{0,200}<svg[\s>]/i.test(trimmed) ||
    /^<svg[\s>]/i.test(trimmed);
}

/** 判断正文是否为 XML / HTML / SVG 标记文档。 */
export function isXmlOrHtmlCandidate(
  text: string,
  mime?: string | null
): boolean {
  if (!text) return false;
  const lowerMime = (mime ?? "").toLowerCase();
  if (
    lowerMime.includes("xml") ||
    lowerMime.includes("html") ||
    lowerMime.includes("svg")
  ) {
    return text.trimStart().startsWith("<");
  }
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("<")) return false;
  return /^<(?:!doctype\s+html|\?xml|html|svg|head|body|xml|[a-zA-Z][\w:.-]*[\s>/])/i.test(
    trimmed
  );
}

/** 轻量安全格式化 XML / HTML / SVG 缩进；超过长度上限时直接返回原文本。 */
export function formatXmlHtml(raw: string): string {
  if (!raw || raw.length > MAX_XML_FORMAT_CHARS) return raw;
  const tokens: string[] = [];
  const tokenRe =
    /(<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<\/?[A-Za-z][\w:.-]*(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\/?>|(?:[^<]+|<(?!!--|!\[CDATA\[|\?|!DOCTYPE|\/?[A-Za-z]))+)/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(raw)) !== null) {
    tokens.push(match[0]);
  }
  if (tokens.length === 0) return raw;

  const lines: string[] = [];
  let indent = 0;
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok.startsWith("<")) {
      const txt = tok.trim();
      if (txt) lines.push(`${"  ".repeat(indent)}${txt}`);
      i += 1;
      continue;
    }

    // 注释、CDATA、XML 声明与 DOCTYPE 保持原样按当前缩进输出
    if (
      tok.startsWith("<!--") ||
      tok.startsWith("<![CDATA[") ||
      tok.startsWith("<?") ||
      /^<!DOCTYPE/i.test(tok)
    ) {
      lines.push(`${"  ".repeat(indent)}${tok.trim()}`);
      i += 1;
      continue;
    }

    // 闭合标签先减少缩进
    if (tok.startsWith("</")) {
      indent = Math.max(0, indent - 1);
      lines.push(`${"  ".repeat(indent)}${tok.trim()}`);
      i += 1;
      continue;
    }

    const openMatch = /^<([A-Za-z][\w:.-]*)/.exec(tok);
    const tagName = openMatch ? openMatch[1].toLowerCase() : "";
    const isSelfClosing =
      tok.trimEnd().endsWith("/>") || HTML_VOID_ELEMENTS.has(tagName);

    // 合并短的 `<tag>text</tag>` 为单行，提升可读性
    if (
      !isSelfClosing &&
      i + 2 < tokens.length &&
      !tokens[i + 1].startsWith("<") &&
      tokens[i + 2].startsWith("</")
    ) {
      const inner = tokens[i + 1].trim();
      const closeTag = tokens[i + 2].trim();
      if (inner.length <= 80 && !inner.includes("\n")) {
        lines.push(`${"  ".repeat(indent)}${tok.trim()}${inner}${closeTag}`);
        i += 3;
        continue;
      }
    }

    lines.push(`${"  ".repeat(indent)}${tok.trim()}`);
    if (!isSelfClosing && tagName) {
      indent += 1;
    }
    i += 1;
  }

  return lines.join("\n");
}

/** 对 XML / HTML / SVG 文本生成有序词法 Token（仅覆盖标签、属性、注释与标点区间）。 */
export function tokenizeXmlHtml(text: string): XmlToken[] {
  const tokens: XmlToken[] = [];
  const markupRe =
    /(<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<\/?[A-Za-z][\w:.-]*(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\/?>)/gi;
  let m: RegExpExecArray | null;
  while ((m = markupRe.exec(text)) !== null) {
    const raw = m[0];
    const base = m.index;
    if (raw.startsWith("<!--")) {
      tokens.push({ kind: "comment", start: base, end: base + raw.length });
      continue;
    }
    if (
      raw.startsWith("<![CDATA[") ||
      raw.startsWith("<?") ||
      /^<!DOCTYPE/i.test(raw)
    ) {
      tokens.push({ kind: "punctuation", start: base, end: base + raw.length });
      continue;
    }

    // 开标签 / 闭合标签 / 自闭合标签
    const headMatch = /^(<\/?)([A-Za-z][\w:.-]*)/.exec(raw);
    if (!headMatch) {
      tokens.push({ kind: "tag", start: base, end: base + raw.length });
      continue;
    }
    const bracketLen = headMatch[1].length;
    const tagLen = headMatch[2].length;
    tokens.push({ kind: "punctuation", start: base, end: base + bracketLen });
    tokens.push({
      kind: "tag",
      start: base + bracketLen,
      end: base + bracketLen + tagLen,
    });

    const tailStart = bracketLen + tagLen;
    const closeMatch = /(\/?>)$/.exec(raw);
    const bodyEnd = closeMatch ? raw.length - closeMatch[1].length : raw.length;
    const attrSlice = raw.slice(tailStart, bodyEnd);
    const attrRe =
      /([A-Za-z_:][\w:.-]*)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrSlice)) !== null) {
      const aBase = base + tailStart + am.index;
      tokens.push({ kind: "attrName", start: aBase, end: aBase + am[1].length });
      const eqStart = aBase + am[1].length;
      const eqEnd = eqStart + am[2].length;
      tokens.push({ kind: "punctuation", start: eqStart, end: eqEnd });
      tokens.push({
        kind: "attrValue",
        start: eqEnd,
        end: aBase + am[0].length,
      });
    }

    if (closeMatch) {
      tokens.push({
        kind: "punctuation",
        start: base + bodyEnd,
        end: base + raw.length,
      });
    }
  }
  return tokens;
}

/**
 * 将全文与有序 Token 列表按 `\n` 切分为逐行数据：
 * 跨行 Token（如多行注释）会自动截断到各行区间内，并保留全局字符偏移 `lineStart` 供搜索高亮复用。
 */
export function splitCodeTokensByLine<K extends string>(
  text: string,
  tokens: Array<{ kind: K; start: number; end: number }> | null
): CodeLineData<K>[] {
  const lines: CodeLineData<K>[] = [];
  const rawLines = text.split("\n");
  let offset = 0;
  let tIdx = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const lineText = rawLines[i];
    const lineStart = offset;
    const lineEnd = lineStart + lineText.length;
    const lineTokens: Array<{ kind: K; start: number; end: number }> = [];

    if (tokens) {
      while (tIdx < tokens.length && tokens[tIdx].end <= lineStart) {
        tIdx += 1;
      }
      let scan = tIdx;
      while (scan < tokens.length && tokens[scan].start < lineEnd) {
        const tok = tokens[scan];
        const clampedStart = Math.max(lineStart, tok.start);
        const clampedEnd = Math.min(lineEnd, tok.end);
        if (clampedEnd > clampedStart) {
          lineTokens.push({
            kind: tok.kind,
            start: clampedStart,
            end: clampedEnd,
          });
        }
        if (tok.end <= lineEnd) {
          tIdx = scan + 1;
        }
        scan += 1;
      }
    }

    lines.push({
      lineNumber: i + 1,
      lineStart,
      lineText,
      tokens: lineTokens,
    });
    offset = lineEnd + 1;
  }

  return lines;
}

/** 将 UTF-8 `<svg>` 源码安全编码为 `data:image/svg+xml;base64,...`（供 `<img>` 安全隔离预览）。 */
export function encodeUtf8ToSvgDataUri(svgText: string): string | null {
  if (!svgText || svgText.length > MAX_SVG_DATA_URI_BYTES) return null;
  if (typeof TextEncoder === "undefined" || typeof btoa === "undefined") {
    return null;
  }
  try {
    const bytes = new TextEncoder().encode(svgText);
    if (bytes.length > MAX_SVG_DATA_URI_BYTES) return null;
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return `data:image/svg+xml;base64,${btoa(binary)}`;
  } catch {
    return null;
  }
}

/** 按 MIME 与内容类型推荐本地保存文件名与扩展名过滤器。 */
export function suggestBodyFileName(
  flowId: number,
  side: "request" | "response" | "ws",
  mime?: string | null,
  kind?: string
): { filename: string; ext: string; filterName: string } {
  const m = (mime ?? "").toLowerCase();
  let ext = "bin";
  let filterName = "Binary File";

  if (kind === "json" || m.includes("json")) {
    ext = "json";
    filterName = "JSON";
  } else if (m === "image/svg+xml") {
    ext = "svg";
    filterName = "SVG Image";
  } else if (m.includes("png")) {
    ext = "png";
    filterName = "PNG Image";
  } else if (m.includes("jpeg") || m.includes("jpg")) {
    ext = "jpg";
    filterName = "JPEG Image";
  } else if (m.includes("webp")) {
    ext = "webp";
    filterName = "WebP Image";
  } else if (m.includes("gif")) {
    ext = "gif";
    filterName = "GIF Image";
  } else if (m.includes("html")) {
    ext = "html";
    filterName = "HTML";
  } else if (m.includes("xml")) {
    ext = "xml";
    filterName = "XML";
  } else if (m.includes("javascript")) {
    ext = "js";
    filterName = "JavaScript";
  } else if (m.includes("css")) {
    ext = "css";
    filterName = "CSS";
  } else if (m.includes("pdf")) {
    ext = "pdf";
    filterName = "PDF";
  } else if (m.includes("x-www-form-urlencoded")) {
    ext = "txt";
    filterName = "Form Text";
  } else if (kind === "text" || m.startsWith("text/")) {
    ext = "txt";
    filterName = "Text File";
  }

  return {
    filename: `flow-${flowId}-${side}.${ext}`,
    ext,
    filterName,
  };
}
