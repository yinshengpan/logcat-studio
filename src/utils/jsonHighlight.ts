/**
 * @file 共享 JSON 解析、语法着色分词与大小写不敏感搜索匹配工具。
 * 供 `JsonViewerModal` 与 `LogDetailDrawer` 共用，确保两处高亮配色与搜索行为一致。
 */

export interface SearchMatch {
  start: number;
  end: number;
}

export interface ParsedJsonView {
  isValidJson: boolean;
  pretty: string;
  minified: string | null;
}

export type JsonTokenKind = "key" | "string" | "number" | "boolean" | "null";

export interface JsonToken {
  kind: JsonTokenKind;
  start: number;
  end: number;
  raw: string;
}

const JSON_TOKEN_RE =
  /("(?:\\u[0-9a-fA-F]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g;

/** 尝试将文本解析为格式化与压缩 JSON；非合法 JSON 时安全降级为原文本 */
export function parseJsonView(rawText: string): ParsedJsonView {
  try {
    const parsed: unknown = JSON.parse(rawText);
    return {
      isValidJson: true,
      pretty: JSON.stringify(parsed, null, 2),
      minified: JSON.stringify(parsed),
    };
  } catch {
    return {
      isValidJson: false,
      pretty: rawText,
      minified: null,
    };
  }
}

/** 构造大小写不敏感的搜索命中区间表（内置 2000 条上限防止海量 DOM 节点） */
export function findSearchMatches(text: string, query: string): SearchMatch[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const lower = text.toLowerCase();
  const out: SearchMatch[] = [];
  let from = 0;
  while (from <= lower.length - q.length && out.length < 2000) {
    const idx = lower.indexOf(q, from);
    if (idx < 0) break;
    out.push({ start: idx, end: idx + q.length });
    from = idx + Math.max(1, q.length);
  }
  return out;
}

/** 对已格式化的 JSON 文本生成词法 Token 区间列表 */
export function tokenizeJson(prettyText: string): JsonToken[] {
  const tokens: JsonToken[] = [];
  const regex = new RegExp(JSON_TOKEN_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(prettyText)) !== null) {
    const raw = match[0];
    let kind: JsonTokenKind;
    if (raw.startsWith('"')) {
      kind = match[2] ? "key" : "string";
    } else if (raw === "true" || raw === "false") {
      kind = "boolean";
    } else if (raw === "null") {
      kind = "null";
    } else {
      kind = "number";
    }
    tokens.push({
      kind,
      start: match.index,
      end: match.index + raw.length,
      raw,
    });
  }
  return tokens;
}
