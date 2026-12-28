/**
 * @file 日志内 HTTP/HTTPS 链接识别与安全区间裁剪工具模块
 * 用于 `LogViewport` 与 `JsonCodeView` 共享无回溯线性扫描、尾部标点剥离与堆栈链接区间合并。
 */
import { extractPackageHint, STACK_LINK_RE } from "./stackLink";

/** 单个可点击链接在源文本中的半开 UTF-16 区间 `[start, end)` */
export type InlineLinkRange =
  | {
      kind: "url";
      start: number;
      end: number;
      raw: string;
    }
  | {
      kind: "stack";
      start: number;
      end: number;
      raw: string;
      packageHint?: string;
    };

/** 匹配 `http://` 或 `https://` 开头的非空白/非定界符候选片段（无嵌套量词，避免灾难性回溯） */
const HTTP_URL_RE = /https?:\/\/[^\s<>"'`\\]+/gi;

/** 单行/单段最大 URL 识别上限，防止极端日志行生成大量 React 节点阻塞渲染 */
const DEFAULT_MAX_URL_MATCHES = 200;

/** 与常见 URL host 段匹配的轻量校验（拒绝空 host 与 userinfo `@` 欺骗） */
const VALID_AUTHORITY_HOST_RE = /^https?:\/\/([^/?#@\s]+)(?:[/?#]|$)/i;

/** 统计字符串中某个字符的出现次数 */
function countChar(str: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) === ch.charCodeAt(0)) count += 1;
  }
  return count;
}

/**
 * 剥离 URL 候选片段末尾的常见外层标点；
 * 对 `)`、`]`、`}` 按成对括号平衡裁剪，保留如 `Foo_(bar)` 这类合法 URL 结尾。
 */
export function trimTrailingUrlPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (
      ch === "." ||
      ch === "," ||
      ch === ";" ||
      ch === ":" ||
      ch === "!" ||
      ch === "?" ||
      ch === "，" ||
      ch === "。" ||
      ch === "；" ||
      ch === "：" ||
      ch === "！" ||
      ch === "？" ||
      ch === "、"
    ) {
      end -= 1;
      continue;
    }
    const slice = raw.slice(0, end);
    if (ch === ")" && countChar(slice, ")") > countChar(slice, "(")) {
      end -= 1;
      continue;
    }
    if (ch === "]" && countChar(slice, "]") > countChar(slice, "[")) {
      end -= 1;
      continue;
    }
    if (ch === "}" && countChar(slice, "}") > countChar(slice, "{")) {
      end -= 1;
      continue;
    }
    break;
  }
  return raw.slice(0, end);
}

/**
 * 识别文本中所有有效的 `http://` / `https://` 链接区间。
 * 通过 `includes("://")` 快速短路，使不含链接的常规日志行接近零开销。
 */
export function findUrlRanges(
  text: string,
  maxMatches = DEFAULT_MAX_URL_MATCHES
): Array<Extract<InlineLinkRange, { kind: "url" }>> {
  if (!text || !text.includes("://")) return [];
  HTTP_URL_RE.lastIndex = 0;
  const ranges: Array<Extract<InlineLinkRange, { kind: "url" }>> = [];
  let match: RegExpExecArray | null;
  while (ranges.length < maxMatches && (match = HTTP_URL_RE.exec(text)) !== null) {
    const raw = trimTrailingUrlPunctuation(match[0]);
    if (!VALID_AUTHORITY_HOST_RE.test(raw)) continue;
    // 进一步剔除 `http://` 末尾意外带上的非法字符，确保实际裁剪长度与区间一致
    const start = match.index;
    const end = start + raw.length;
    if (end <= start) continue;
    ranges.push({ kind: "url", start, end, raw });
  }
  return ranges;
}

/**
 * 合并识别文本中的 HTTP/HTTPS URL 与 `(File.kt:42)` 堆栈源码链接区间；
 * 按起点升序返回互不重叠的列表，发生重叠时优先保留 URL 区间。
 */
export function findInlineLinkRanges(
  text: string,
  options: { enableUrls: boolean; enableStackLinks: boolean; maxUrls?: number }
): InlineLinkRange[] {
  if (!text) return [];
  const urlRanges = options.enableUrls ? findUrlRanges(text, options.maxUrls) : [];

  const stackRanges: Array<Extract<InlineLinkRange, { kind: "stack" }>> = [];
  if (options.enableStackLinks && text.includes("(") && text.includes(":")) {
    const re = new RegExp(STACK_LINK_RE.source, "g");
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const start = match.index;
      const raw = match[0];
      const lineStart = text.lastIndexOf("\n", start - 1) + 1;
      const prefixOnLine = text.slice(lineStart, start);
      stackRanges.push({
        kind: "stack",
        start,
        end: start + raw.length,
        raw,
        packageHint: extractPackageHint(prefixOnLine),
      });
    }
  }

  if (urlRanges.length === 0) return stackRanges;
  if (stackRanges.length === 0) return urlRanges;

  // 双指针归并：URL 优先，跳过与其重叠的堆栈片段
  const merged: InlineLinkRange[] = [];
  let u = 0;
  let s = 0;
  while (u < urlRanges.length || s < stackRanges.length) {
    if (u >= urlRanges.length) {
      const sr = stackRanges[s++];
      const prev = merged[merged.length - 1];
      if (!prev || sr.start >= prev.end) merged.push(sr);
      continue;
    }
    if (s >= stackRanges.length) {
      merged.push(urlRanges[u++]);
      continue;
    }
    const ur = urlRanges[u];
    const sr = stackRanges[s];
    if (ur.start <= sr.start) {
      merged.push(ur);
      u += 1;
      while (s < stackRanges.length && stackRanges[s].start < ur.end) {
        s += 1;
      }
    } else if (sr.end <= ur.start) {
      merged.push(sr);
      s += 1;
    } else {
      // 堆栈起点在 URL 之前但结尾伸入 URL：优先保留完整 URL
      s += 1;
    }
  }
  return merged;
}
