/**
 * @file 日志格式化与内容解析工具模块
 * 提供时间戳格式化、字节单位换算、日志级别缩写、单行文本导出、折叠规则匹配及首段 JSON 提取能力。
 */

import { FormattingOptions, LogEntry } from "../types";

/**
 * 从跨平台文件路径（兼容 `/` 与 `\` 分隔符）中提取末尾文件名。
 */
export function extractBaseName(filePath: string): string {
  return filePath.split(/[\\/]/).filter(Boolean).pop() || filePath;
}

/**
 * 将秒级与纳秒级时间戳格式化为可读时间字符串。
 * @param sec 秒级 Unix 时间戳
 * @param nanos 纳秒偏移部分
 * @param format 显示格式：`"datetime"` 包含年月日，`"time"` 仅输出时分秒毫秒
 * @returns 格式化后的时间字符串
 */
export function formatTimestamp(
  sec: number,
  nanos: number,
  format: "datetime" | "time"
): string {
  const ms = sec * 1000 + Math.floor(nanos / 1_000_000);
  const d = new Date(ms);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const pad3 = (n: number) => String(n).padStart(3, "0");
  const timePart = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(
    d.getSeconds()
  )}.${pad3(d.getMilliseconds())}`;
  if (format === "time") return timePart;
  const datePart = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(
    d.getDate()
  )}`;
  return `${datePart} ${timePart}`;
}

/**
 * 将毫秒耗时差格式化为紧凑可读字符串（用于 `+Δt` 列、书签间隔与时间轴偏差提示）。
 * @param deltaMs 有符号毫秒差
 * @returns 紧凑带符号耗时文本，如 `+0 ms`、`+128 ms`、`-1.45 s`、`+2m 05s`、`+1.2 h`
 */
export function formatDeltaTime(deltaMs: number): string {
  const abs = Math.abs(deltaMs);
  const sign = deltaMs < 0 ? "-" : "+";
  if (abs < 1000) return `${sign}${Math.round(abs)} ms`;
  if (abs < 60_000) return `${sign}${(abs / 1000).toFixed(2)} s`;
  if (abs < 3_600_000) {
    const mins = Math.floor(abs / 60_000);
    const secs = Math.floor((abs % 60_000) / 1000)
      .toString()
      .padStart(2, "0");
    return `${sign}${mins}m ${secs}s`;
  }
  return `${sign}${(abs / 3_600_000).toFixed(1)} h`;
}

/**
 * 将字节数转换为人类可读的 B / KB / MB 文本。
 * @param bytes 字节大小
 * @returns 带单位的大小字符串
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 将计数值缩写为紧凑文本（超过 1000 时使用 k / M 后缀，向下截断避免虚报）。
 * @param n 待格式化的计数值
 * @returns 紧凑计数值文本，如 `999`、`1k`、`1.2k`、`10k`、`1.5M`
 */
export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  const v = Math.floor(n);
  if (v < 1_000) return String(v);
  if (v < 10_000) {
    const k = Math.floor(v / 100) / 10;
    return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
  }
  if (v < 1_000_000) return `${Math.floor(v / 1_000)}k`;
  if (v < 10_000_000) {
    const m = Math.floor(v / 100_000) / 10;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  return `${Math.floor(v / 1_000_000)}M`;
}

/**
 * 将日志级别枚举映射为单字母缩写（V/D/I/W/E/A）。
 * @param level 日志级别
 * @returns 单字母级别缩写
 */
export function levelShort(level: LogEntry["level"]): string {
  switch (level) {
    case "VERBOSE":
      return "V";
    case "DEBUG":
      return "D";
    case "INFO":
      return "I";
    case "WARN":
      return "W";
    case "ERROR":
      return "E";
    case "ASSERT":
      return "A";
  }
}

/**
 * 按当前窗格格式化配置将一条日志条目拼接为纯文本行（用于复制整行或导出文本）。
 * @param entry 日志条目对象
 * @param fmt 视图格式化选项
 * @returns 拼接后的日志文本；非普通日志条目直接原样返回 message
 */
export function formatLogEntryAsText(
  entry: LogEntry,
  fmt: FormattingOptions
): string {
  // 进程启停分隔行或系统提示行不包含标准列字段，直接返回文本本身
  if (entry.entryType !== "log") {
    return entry.message;
  }
  const parts: string[] = [];
  if (fmt.showTimestamp) {
    parts.push(
      formatTimestamp(entry.timestampSec, entry.timestampNanos, fmt.timestampFormat)
    );
  }
  if (fmt.showPid) {
    parts.push(fmt.showTid ? `${entry.pid}-${entry.tid}` : `${entry.pid}`);
  }
  if (fmt.showTag) {
    parts.push(entry.tag || "-");
  }
  if (fmt.showPackage) {
    parts.push(entry.packageName || entry.processName || "?");
  }
  parts.push(levelShort(entry.level));
  parts.push(entry.message);
  return parts.join("  ");
}

/**
 * 判断解析后的 JSON 值是否具有实际结构意义，过滤空容器以及 `[24207]`、`[0, 1]` 等非结构化数组误报。
 */
function isMeaningfulJsonValue(parsed: unknown): boolean {
  if (typeof parsed !== "object" || parsed === null) return false;
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return false;
    if (parsed.some((el) => typeof el === "object" && el !== null)) return true;
    return parsed.length >= 2 && parsed.some((el) => typeof el === "string" && el.length > 0);
  }
  return Object.keys(parsed).length > 0;
}

/** 日志正文中首个有效 JSON 载荷的起止字符偏移（左闭右开 `[start, end)`）。 */
export interface JsonPayloadSlice {
  start: number;
  end: number;
}

const IDENT_CHAR_RE = /[A-Za-z0-9_$]/;
const ARRAY_VALUE_START_CHARS = '"{[-0123456789tfn';

function skipWhitespace(text: string, index: number, limit: number): number {
  let i = index;
  while (i < limit) {
    const ch = text[i];
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") break;
    i++;
  }
  return i;
}

/**
 * 轻量判断 `{` 是否像合法 JSON 对象开头（`{` -> 空白 -> `"key"` -> 空白 -> `:`），
 * 仅扫描有界前缀以防止在被 logd 截断的超大外层 JSON 内部误提取子对象或退化为 O(N^2)。
 */
function looksLikeJsonObjectStart(text: string, start: number): boolean {
  const limit = Math.min(text.length, start + 256);
  let i = skipWhitespace(text, start + 1, limit);
  if (i >= limit || text[i] !== '"') return false;
  i++;
  let esc = false;
  while (i < limit) {
    const ch = text[i];
    if (esc) {
      esc = false;
    } else if (ch === "\\") {
      esc = true;
    } else if (ch === '"') {
      break;
    }
    i++;
  }
  if (i >= limit || text[i] !== '"') return false;
  i = skipWhitespace(text, i + 1, limit);
  return i < limit && text[i] === ":";
}

/** 判断 `[` 是否像对象数组开头（`[` -> 空白 -> `{`），用于识别被截断的外层数组。 */
function looksLikeJsonObjectArrayStart(text: string, start: number): boolean {
  const limit = Math.min(text.length, start + 64);
  const i = skipWhitespace(text, start + 1, limit);
  return i < limit && text[i] === "{";
}

/**
 * 线性扫描日志正文，查找首个满足边界隔离且有实际结构意义的完整合法 JSON 对象或数组。
 * 通过双引号前置剪枝、首字符前瞻及扫描/解析预算上限，保证最坏情况仍可控。
 */
function scanFirstJson(
  text: string
): { start: number; end: number; parsed: unknown } | null {
  if (text.length < 2) return null;
  // 所有通过 isMeaningfulJsonValue 的对象/数组都必然包含双引号，先做 O(N) 剪枝
  if (!text.includes('"')) return null;

  const hasObj = text.includes("{") && text.includes("}") && text.includes(":");
  const hasArr = text.includes("[") && text.includes("]");
  if (!hasObj && !hasArr) return null;

  const MAX_PARSE_ATTEMPTS = 24;
  const MAX_TOTAL_SCAN_CHARS = Math.max(text.length * 2, 16_384);
  let parseAttempts = 0;
  let totalVisited = 0;

  for (let pos = 0; pos < text.length - 1; pos++) {
    const open = text[pos];
    if (!((hasObj && open === "{") || (hasArr && open === "["))) continue;

    // 左边界隔离：排除 foo{"a":1}、libminijail[24207] 等紧贴标识符的括号
    if (pos > 0 && IDENT_CHAR_RE.test(text[pos - 1])) continue;

    const firstInnerIdx = skipWhitespace(text, pos + 1, text.length);
    if (firstInnerIdx >= text.length) break;
    const firstInner = text[firstInnerIdx];
    if (open === "{" && firstInner !== '"') continue;
    if (open === "[" && !ARRAY_VALUE_START_CHARS.includes(firstInner)) continue;

    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inStr = false;
    let esc = false;
    let matchedEnd = -1;

    for (let i = pos; i < text.length; i++) {
      if (++totalVisited > MAX_TOTAL_SCAN_CHARS) {
        return null;
      }
      const ch = text[i];
      if (inStr) {
        if (esc) {
          esc = false;
        } else if (ch === "\\") {
          esc = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
        continue;
      }
      if (ch === open) {
        depth++;
      } else if (ch === close) {
        depth--;
        if (depth === 0) {
          matchedEnd = i;
          break;
        }
      }
    }

    if (matchedEnd === -1) {
      // 外层已经是明确的 JSON 对象/对象数组开头但未闭合（例如被 logd 截断），停止向内误提取子对象
      if (
        (open === "{" && looksLikeJsonObjectStart(text, pos)) ||
        (open === "[" && looksLikeJsonObjectArrayStart(text, pos))
      ) {
        return null;
      }
      continue;
    }

    const end = matchedEnd + 1;
    // 右边界隔离：排除 {"a":1}trailing 等紧贴标识符的闭合括号
    if (end < text.length && IDENT_CHAR_RE.test(text[end])) continue;

    if (++parseAttempts > MAX_PARSE_ATTEMPTS) return null;

    try {
      const parsed: unknown = JSON.parse(text.slice(pos, end));
      if (isMeaningfulJsonValue(parsed)) {
        return { start: pos, end, parsed };
      }
      // 合法但无结构意义（如 [0, 1] / ["ok"]），直接跳过该容器继续向后扫描
      pos = matchedEnd;
    } catch {
      // 当前候选不是合法 JSON，继续向后尝试
    }
  }

  return null;
}

/**
 * 查找日志正文中首个有意义的合法 JSON 对象或数组的起止切片（不做缩进美化，供虚拟列表轻量缓存）。
 */
export function findFirstJsonSlice(text: string): JsonPayloadSlice | null {
  const found = scanFirstJson(text);
  return found ? { start: found.start, end: found.end } : null;
}

/**
 * 按已知切片区间提取并缩进美化 JSON 文本（延迟到点击弹窗/右键菜单时执行）。
 */
export function formatJsonSlice(text: string, slice: JsonPayloadSlice): string | null {
  try {
    const parsed: unknown = JSON.parse(text.slice(slice.start, slice.end));
    return JSON.stringify(parsed, null, 2);
  } catch {
    return null;
  }
}

/**
 * 从日志正文任意位置（开头、中间或末尾）提取并美化格式化首个有意义的合法 JSON 对象或数组载荷。
 * 保持前后标识符边界隔离与结构有效性过滤，避免将 `libminijail[24207]`、`[]`、`[1,2]`、`foo{"a":1}` 等误识别为 JSON。
 * @param text 原始日志正文字符串
 * @returns 缩进美化后的 JSON 字符串；若不存在有意义的完整合法 JSON 则返回 null
 */
export function extractFirstJsonPayload(text: string): string | null {
  const found = scanFirstJson(text);
  return found ? JSON.stringify(found.parsed, null, 2) : null;
}

/** 单个分片组允许的最大分片数（与 Rust 后端 `MAX_CHUNKS` 保持一致）。 */
const MAX_CHUNKS = 1_500;

/** Android `ChunkedDebugTree` 分片头解析结果（`[#<seq> <index>/<total>] <body?>`）。 */
export interface ChunkHeaderInfo {
  seq: number;
  index: number;
  total: number;
  body: string;
}

/**
 * 零正则手写解析 Android `ChunkedDebugTree` 分片前缀 `[#<seq> <index>/<total>]`。
 * 与后端 `parse_chunk_prefix` 完全同构，兼容空正文分片（末尾带空格或已裁剪空格）。
 */
export function parseChunkHeader(message: string): ChunkHeaderInfo | null {
  if (message.length < 8 || !message.startsWith("[#")) return null;

  let pos = 2;
  const seqStart = pos;
  let seq = 0;
  while (pos < message.length) {
    const code = message.charCodeAt(pos);
    if (code < 48 || code > 57) break;
    seq = seq * 10 + (code - 48);
    if (!Number.isSafeInteger(seq)) return null;
    pos++;
  }
  if (pos === seqStart || pos >= message.length || message[pos] !== " ") return null;
  pos++;

  const idxStart = pos;
  let index = 0;
  while (pos < message.length) {
    const code = message.charCodeAt(pos);
    if (code < 48 || code > 57) break;
    index = index * 10 + (code - 48);
    if (index > MAX_CHUNKS) return null;
    pos++;
  }
  if (pos === idxStart || pos >= message.length || message[pos] !== "/") return null;
  pos++;

  const totStart = pos;
  let total = 0;
  while (pos < message.length) {
    const code = message.charCodeAt(pos);
    if (code < 48 || code > 57) break;
    total = total * 10 + (code - 48);
    if (total > MAX_CHUNKS) return null;
    pos++;
  }
  if (pos === totStart || pos >= message.length || message[pos] !== "]") return null;
  if (total < 2 || total > MAX_CHUNKS || index < 1 || index > total) return null;
  pos++;

  let body: string;
  if (pos === message.length) {
    body = "";
  } else if (message[pos] === " ") {
    body = message.slice(pos + 1);
  } else {
    return null;
  }

  return { seq, index, total, body };
}

/**
 * 轻量判断分片首片正文末尾是否存在未闭合的合法 JSON 对象或对象数组开头。
 * 会跳过前置已闭合的小 JSON 容器（如 `meta={"uid":1} body={"items":[...`），仅用于列表热路径零 IPC 预判。
 */
export function hasUnclosedJsonStart(text: string): boolean {
  if (text.length < 2 || !text.includes('"')) return false;
  if (!text.includes("{") && !text.includes("[")) return false;

  const maxVisited = Math.max(text.length * 2, 16_384);
  let totalVisited = 0;

  for (let pos = 0; pos < text.length; pos++) {
    const open = text[pos];
    if (open !== "{" && open !== "[") continue;
    if (pos > 0 && IDENT_CHAR_RE.test(text[pos - 1])) continue;

    const looksLikeStart =
      (open === "{" && looksLikeJsonObjectStart(text, pos)) ||
      (open === "[" && looksLikeJsonObjectArrayStart(text, pos));
    if (!looksLikeStart) continue;

    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inStr = false;
    let esc = false;
    let matchedEnd = -1;

    for (let i = pos; i < text.length; i++) {
      if (++totalVisited > maxVisited) return false;
      const ch = text[i];
      if (inStr) {
        if (esc) {
          esc = false;
        } else if (ch === "\\") {
          esc = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
        continue;
      }
      if (ch === open) {
        depth++;
      } else if (ch === close) {
        depth--;
        if (depth === 0) {
          matchedEnd = i;
          break;
        }
      }
    }

    if (matchedEnd === -1) {
      return true;
    }
    // 当前容器已在首片内闭合，跳过后继续向后扫描是否存在后续未闭合的大 JSON
    pos = matchedEnd;
  }

  return false;
}

/**
 * 扫描文本中全部有意义的顶层合法 JSON 对象或数组，并返回跨度最长的一个。
 * 用于分片拼接场景，避免首片前置小对象（如 `meta={"uid":1}`）截胡后续跨多片的大载荷 JSON。
 */
export function findLargestJsonInText(
  text: string
): { start: number; end: number; parsed: unknown } | null {
  if (text.length < 2 || !text.includes('"')) return null;

  const hasObj = text.includes("{") && text.includes("}") && text.includes(":");
  const hasArr = text.includes("[") && text.includes("]");
  if (!hasObj && !hasArr) return null;

  const MAX_PARSE_ATTEMPTS = 64;
  const MAX_TOTAL_SCAN_CHARS = Math.max(text.length * 3, 32_768);
  let parseAttempts = 0;
  let totalVisited = 0;
  let best: { start: number; end: number; parsed: unknown } | null = null;

  for (let pos = 0; pos < text.length - 1; pos++) {
    const open = text[pos];
    if (!((hasObj && open === "{") || (hasArr && open === "["))) continue;
    const gluedLeft = pos > 0 && IDENT_CHAR_RE.test(text[pos - 1]);

    const firstInnerIdx = skipWhitespace(text, pos + 1, text.length);
    if (firstInnerIdx >= text.length) break;
    const firstInner = text[firstInnerIdx];
    if (open === "{" && firstInner !== '"') continue;
    if (open === "[" && !ARRAY_VALUE_START_CHARS.includes(firstInner)) continue;

    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inStr = false;
    let esc = false;
    let matchedEnd = -1;

    for (let i = pos; i < text.length; i++) {
      if (++totalVisited > MAX_TOTAL_SCAN_CHARS) {
        return best;
      }
      const ch = text[i];
      if (inStr) {
        if (esc) {
          esc = false;
        } else if (ch === "\\") {
          esc = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
        continue;
      }
      if (ch === open) {
        depth++;
      } else if (ch === close) {
        depth--;
        if (depth === 0) {
          matchedEnd = i;
          break;
        }
      }
    }

    if (matchedEnd === -1) {
      if (
        (open === "{" && looksLikeJsonObjectStart(text, pos)) ||
        (open === "[" && looksLikeJsonObjectArrayStart(text, pos))
      ) {
        break;
      }
      continue;
    }

    const end = matchedEnd + 1;
    const gluedRight = end < text.length && IDENT_CHAR_RE.test(text[end]);
    if (gluedLeft || gluedRight) {
      // 若被标识符粘连的外层容器本身是合法 JSON（如 `ResponseBody{"code":200,"data":{"id":1}}`），
      // 跳过其内部避免误提取子对象 `{"id":1}`，以便上层回退到按换行符/混合策略重新拼接。
      if (
        (open === "{" && looksLikeJsonObjectStart(text, pos)) ||
        (open === "[" && looksLikeJsonObjectArrayStart(text, pos))
      ) {
        pos = matchedEnd;
      }
      continue;
    }
    if (++parseAttempts > MAX_PARSE_ATTEMPTS) return best;

    try {
      const parsed: unknown = JSON.parse(text.slice(pos, end));
      if (isMeaningfulJsonValue(parsed)) {
        if (!best || end - pos > best.end - best.start) {
          best = { start: pos, end, parsed };
        }
      }
      pos = matchedEnd;
    } catch {
      // 非合法 JSON 候选，继续向后扫描
    }
  }

  return best;
}

/** 判断两段相邻分片之间是否可能因 `splitForLogcat` 吞掉 `\n` 而导致标识符与 JSON 边界粘连。 */
function isGluingBoundary(prev: string, next: string): boolean {
  if (!prev || !next) return false;
  const last = prev[prev.length - 1];
  const first = next[0];
  return (
    (IDENT_CHAR_RE.test(last) && (first === "{" || first === "[")) ||
    ((last === "}" || last === "]") && IDENT_CHAR_RE.test(first))
  );
}

function getGluingBoundarySpan(chunks: string[]): { first: number; last: number } | null {
  let offset = 0;
  let first = -1;
  let last = -1;
  for (let i = 0; i < chunks.length - 1; i++) {
    offset += chunks[i].length;
    if (isGluingBoundary(chunks[i], chunks[i + 1])) {
      if (first === -1) first = offset;
      last = offset;
    }
  }
  return first === -1 ? null : { first, last };
}

/**
 * 按 JSON 容器与字符串态追踪，仅在字符串外部且命中边界粘连风险处补回 `\n`。
 * 仅在进入左边界隔离的 JSON 对象/对象数组开头后才开启 `inStr` 追踪，防止非 JSON 前缀里的未闭合双引号误翻转状态。
 */
function joinChunksStringAware(chunks: string[], prejoined?: string): string {
  if (chunks.length === 0) return "";
  const raw = prejoined ?? chunks.join("");
  let out = chunks[0];
  let offset = 0;
  let inJson = false;
  let openChar: "{" | "[" | "" = "";
  let closeChar: "}" | "]" | "" = "";
  let depth = 0;
  let inStr = false;
  let esc = false;

  const advance = (seg: string, ungluedStart = false) => {
    for (let i = 0; i < seg.length; i++) {
      const ch = seg[i];
      const absPos = offset + i;
      if (!inJson) {
        if (ch !== "{" && ch !== "[") continue;
        if (!(i === 0 && ungluedStart) && absPos > 0 && IDENT_CHAR_RE.test(raw[absPos - 1])) {
          continue;
        }
        const startsObj = ch === "{" && looksLikeJsonObjectStart(raw, absPos);
        const startsArr = ch === "[" && looksLikeJsonObjectArrayStart(raw, absPos);
        if (!startsObj && !startsArr) continue;
        inJson = true;
        openChar = ch;
        closeChar = ch === "{" ? "}" : "]";
        depth = 1;
        inStr = false;
        esc = false;
        continue;
      }

      if (inStr) {
        if (esc) {
          esc = false;
        } else if (ch === "\\") {
          esc = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }

      if (ch === '"') {
        inStr = true;
      } else if (ch === openChar) {
        depth++;
      } else if (ch === closeChar) {
        depth--;
        if (depth === 0) {
          inJson = false;
          openChar = "";
          closeChar = "";
        }
      }
    }
    offset += seg.length;
  };

  advance(chunks[0]);
  for (let i = 1; i < chunks.length; i++) {
    const prev = chunks[i - 1];
    const next = chunks[i];
    const insertedNewline = !inStr && isGluingBoundary(prev, next);
    if (insertedNewline) {
      out += "\n";
    }
    out += next;
    advance(next, insertedNewline);
  }
  return out;
}

/**
 * 从已按 `1..N` 排序的分片正文数组中查找并解析跨度最大的合法 JSON（不做缩进美化）。
 * 三级策略同时兼容 `splitForLogcat` 的硬切与吞换行符分支，并在无边界粘连风险时短路避免重复扫描大文本。
 * @param chunks 按 `1..N` 顺序排列的分片正文数组
 * @param prejoined 可选的 `chunks.join("")` 结果，供调用方已持有合并全文时复用并避免重复拼接大字符串
 */
export function findLargestJsonInChunks(
  chunks: string[],
  prejoined?: string
): { parsed: unknown } | null {
  if (chunks.length === 0) return null;

  const glueSpan = getGluingBoundarySpan(chunks);
  const joined = prejoined ?? chunks.join("");

  // 1. 直接拼接：覆盖单行紧凑硬切与纯结构空白处的 \n/\r\n 断行
  const direct = findLargestJsonInText(joined);
  // 无粘连边界，或已完整覆盖全部粘连边界时直接返回
  if (
    !glueSpan ||
    (direct && direct.start <= glueSpan.first && direct.end > glueSpan.last)
  ) {
    return direct ? { parsed: direct.parsed } : null;
  }

  let best = direct;
  const pickBetter = (cand: { start: number; end: number; parsed: unknown } | null) => {
    if (cand && (!best || cand.end - cand.start > best.end - best.start)) {
      best = cand;
    }
  };

  // 2. 按换行符拼接：覆盖日志前缀在 \n 处断开导致的 `ResponseBody{...}` 粘连
  pickBetter(findLargestJsonInText(chunks.join("\n")));

  // 3. 字符串态感知混合拼接：前缀在 \n 处断开 + 后续分片在字符串字面量中间硬切
  pickBetter(findLargestJsonInText(joinChunksStringAware(chunks, joined)));

  return best ? { parsed: best.parsed } : null;
}

/**
 * 从已按 `1..N` 排序的分片正文数组中提取并缩进美化最大的合法 JSON 载荷。
 */
export function extractJsonFromChunks(chunks: string[]): string | null {
  const found = findLargestJsonInChunks(chunks);
  return found ? JSON.stringify(found.parsed, null, 2) : null;
}

/**
 * 将分片缺失序号压缩为紧凑区间文本（如 `"3, 5-7"`），最多展示前 6 段避免提示过长。
 */
export function formatMissingChunkIndices(total: number, foundIndices: number[]): string {
  const found = new Set(foundIndices);
  const ranges: string[] = [];
  let start = -1;
  let end = -1;

  for (let i = 1; i <= total; i++) {
    if (!found.has(i)) {
      if (start === -1) {
        start = i;
        end = i;
      } else {
        end = i;
      }
    } else if (start !== -1) {
      ranges.push(start === end ? `${start}` : `${start}-${end}`);
      start = -1;
    }
  }
  if (start !== -1) {
    ranges.push(start === end ? `${start}` : `${start}-${end}`);
  }

  if (ranges.length <= 6) {
    return ranges.join(", ");
  }
  return `${ranges.slice(0, 6).join(", ")}…`;
}

/**
 * 将字符串填充空格或截断至指定固定字符宽度（用于对齐固定宽度的 Tag/包名列）。
 * @param text 原始字符串
 * @param width 目标固定宽度
 * @returns 调整宽度后的字符串；超出宽度且允许时末尾追加省略号 `…`
 */
export function padOrTruncate(text: string, width: number): string {
  if (text.length === width) return text;
  if (text.length > width) {
    if (width <= 2) return text.slice(0, width);
    return text.slice(0, width - 1) + "…";
  }
  return text.padEnd(width, " ");
}

const WINDOWS_RESERVED_BASENAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

/**
 * 清洗从 Android 设备另存到本地的默认文件名，避免包含 Windows NTFS 非法字符（`: * ? " < > | / \`）、
 * 控制字符、尾部点/空格或系统保留设备名导致保存对话框拒绝或截断。
 */
export function sanitizeDownloadFilename(name: string): string {
  let cleaned = "";
  for (const ch of name) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || '<>:"/\\|?*'.includes(ch)) {
      cleaned += "_";
    } else {
      cleaned += ch;
    }
  }
  cleaned = cleaned.replace(/[. ]+$/, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "device_file";
  }
  const dotIdx = cleaned.indexOf(".");
  const baseName = (dotIdx === -1 ? cleaned : cleaned.slice(0, dotIdx)).toUpperCase();
  if (WINDOWS_RESERVED_BASENAMES.has(baseName)) {
    return `_${cleaned}`;
  }
  return cleaned;
}
