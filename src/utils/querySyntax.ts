/**
 * @file 查询语句语法解析与自动补全工具模块
 * 负责将查询栏输入切分为用于语法高亮的 Token 序列，并根据光标所在上下文计算自动补全候选项。
 */

import { AutocompleteSuggestions, PackageAliases } from "../types";
import { I18nMessages } from "../i18n";

/**
 * 按后端 `read_quoted(..., preserve_regex_escapes=true)` 规则转义引号：
 * 仅当目标引号前方连续反斜杠数量为偶数时补 1 个 `\`，避免将 `\"` 误双写为 `\\"` 导致提前闭合字符串。
 */
function escapeForRegexQuote(value: string, quote: '"' | "'"): string {
  let out = "";
  let backslashes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "\\") {
      backslashes += 1;
      out += ch;
      continue;
    }
    if (ch === quote && backslashes % 2 === 0) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    backslashes = 0;
  }
  return out;
}

/** 统计字符串末尾连续反斜杠数量（奇数个会导致闭合引号被转义）。 */
function hasTrailingOddBackslashes(value: string): boolean {
  let count = 0;
  for (let i = value.length - 1; i >= 0 && value[i] === "\\"; i -= 1) {
    count += 1;
  }
  return count % 2 === 1;
}

/**
 * 对查询值做安全引号转义。
 * - 普通模式（`preserveEscapes = false`）：若包含空白、括号、逻辑运算符、引号或反斜杠，则转义 `\` / `"` 并包裹双引号；
 * - 正则模式（`preserveEscapes = true`）：与后端 `read_quoted(..., preserve_regex_escapes=true)` 对齐，
 *   保留 `\d`、`\.`、`\s`、`\\` 等正则转义不被双写；无空白/分隔符/引号且无末尾悬空反斜杠时直接返回裸值。
 */
export function quoteQueryValue(value: string, preserveEscapes = false): string {
  if (preserveEscapes) {
    if (!/[\s()&|"']/.test(value) && !hasTrailingOddBackslashes(value)) {
      return value;
    }
    if (!hasTrailingOddBackslashes(value)) {
      if (value.includes('"') && !value.includes("'")) {
        return `'${value}'`;
      }
      if (value.includes("'") && !value.includes('"')) {
        return `"${value}"`;
      }
    }
    const safeVal = hasTrailingOddBackslashes(value) ? `${value}\\` : value;
    return `"${escapeForRegexQuote(safeVal, '"')}"`;
  }
  if (!/[\s()&|"'\\]/.test(value)) {
    return value;
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** 查询语法高亮 Token 的分类枚举 */
export type SyntaxTokenKind =
  | "whitespace"
  | "key"
  | "modifier"
  | "operator"
  | "value"
  | "alias"
  | "regex"
  | "string"
  | "name"
  | "plain";

/** 语法高亮切分后的单个词法单元 */
export interface SyntaxToken {
  /** 词法单元在原字符串中的文本片段（拼接所有 Token 可无损还原原文） */
  text: string;
  /** 词法单元语义类别，用于映射 CSS 高亮颜色 */
  kind: SyntaxTokenKind;
}

// 与 Rust 后端查询解析器对齐的已知过滤键集合，仅命中该集合时才按 key:value 结构拆分高亮
const KNOWN_KEYS = new Set([
  "package",
  "pkg",
  "tag",
  "message",
  "msg",
  "line",
  "process",
  "proc",
  "level",
  "lvl",
  "age",
  "from",
  "to",
  "is",
  "name",
  "pid",
  "tid",
  "buffer",
  "buf",
]);

/**
 * 将查询输入框文本无损切分为语法高亮 Token 列表。
 * 保证所有 Token 的 `text` 拼接后与原输入完全一致，以便输入框底层镜像层精确对齐光标位置。
 * @param input 原始查询字符串
 * @param aliases 当前已配置的包名别名映射，用于高亮 `package:<alias>` 中的别名
 * @returns 按顺序排列的词法 Token 数组
 */
export function tokenizeQueryForHighlight(
  input: string,
  aliases: PackageAliases
): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    if (/\s/.test(input[i])) {
      let j = i;
      while (j < n && /\s/.test(input[j])) j++;
      tokens.push({ text: input.slice(i, j), kind: "whitespace" });
      i = j;
      continue;
    }

    if (input[i] === "(" || input[i] === ")" || input[i] === "&" || input[i] === "|") {
      tokens.push({ text: input[i], kind: "operator" });
      i++;
      continue;
    }

    // 独立成词的引号字符串字面量
    if (input[i] === '"' || input[i] === "'") {
      const q = input[i];
      let j = i + 1;
      while (j < n) {
        if (input[j] === "\\" && j + 1 < n) {
          j += 2;
          continue;
        }
        if (input[j] === q) {
          j++;
          break;
        }
        j++;
      }
      tokens.push({ text: input.slice(i, j), kind: "string" });
      i = j;
      continue;
    }

    // 读取完整词项片段，直到遇到空白字符或逻辑运算符/括号（内部带引号的值需跳过引号边界）
    let j = i;
    while (
      j < n &&
      !/\s/.test(input[j]) &&
      input[j] !== "(" &&
      input[j] !== ")" &&
      input[j] !== "&" &&
      input[j] !== "|"
    ) {
      if (input[j] === '"' || input[j] === "'") {
        const q = input[j];
        j++;
        while (j < n) {
          if (input[j] === "\\" && j + 1 < n) {
            j += 2;
            continue;
          }
          if (input[j] === q) {
            j++;
            break;
          }
          j++;
        }
      } else {
        j++;
      }
    }

    const chunk = input.slice(i, j);
    let rest = chunk;
    // 前置 `-` 仅在后面还有内容时视为否定修饰符
    if (rest.startsWith("-") && rest.length > 1) {
      tokens.push({ text: "-", kind: "modifier" });
      rest = rest.slice(1);
    }

    const colonIdx = rest.indexOf(":");
    if (colonIdx > 0) {
      let rawKey = rest.slice(0, colonIdx);
      let modChar = "";
      // 剥离键名末尾附带的正则(`~`)或精确匹配(`=`)修饰符，再查已知键集合
      if (rawKey.endsWith("~") || rawKey.endsWith("=")) {
        modChar = rawKey.slice(-1);
        rawKey = rawKey.slice(0, -1);
      }
      if (KNOWN_KEYS.has(rawKey.toLowerCase())) {
        tokens.push({ text: rawKey, kind: "key" });
        if (modChar) {
          tokens.push({ text: modChar, kind: "modifier" });
        }
        tokens.push({ text: ":", kind: "modifier" });
        const val = rest.slice(colonIdx + 1);
        if (val.length > 0) {
          const lowKey = rawKey.toLowerCase();
          if (lowKey === "name") {
            tokens.push({ text: val, kind: "name" });
          } else if (modChar === "~") {
            tokens.push({ text: val, kind: "regex" });
          } else if (
            (lowKey === "package" || lowKey === "pkg") &&
            Object.keys(aliases).some((a) => a.toLowerCase() === val.toLowerCase())
          ) {
            tokens.push({ text: val, kind: "alias" });
          } else {
            tokens.push({ text: val, kind: "value" });
          }
        }
        i = j;
        continue;
      }
    }

    // 形如 `/pattern/` 的斜杠包裹正则简写语法（必须检查剥离否定符后的 rest，避免重复输出 `-` 导致高亮层错位）
    if (rest.startsWith("/") && rest.endsWith("/") && rest.length > 2) {
      tokens.push({ text: rest, kind: "regex" });
    } else if (rest.length > 0) {
      tokens.push({ text: rest, kind: "plain" });
    }
    i = j;
  }

  return tokens;
}

/** 自动补全下拉菜单中的单条候选建议 */
export interface AutocompleteItem {
  /** 选中后实际插入查询框的文本（含必要的引号转义或前缀） */
  insertText: string;
  /** 下拉列表中展示的主标签文本 */
  label: string;
  /** 下拉列表右侧展示的说明描述 */
  detail: string;
  /** 候选项类别，用于显示不同图标/徽章样式 */
  kind: "key" | "alias" | "package" | "tag" | "level" | "is" | "process" | "age" | "buffer";
  /** 采纳补全时应替换原查询字符串的起始字符下标（含） */
  replaceStart: number;
  /** 采纳补全时应替换原查询字符串的结束字符下标（不含，即当前光标位置） */
  replaceEnd: number;
  /** 标记该候选项为未绑定任何包名的别名（采纳时自动打开别名配置弹窗） */
  isUnconfiguredAlias?: boolean;
}

/** 将候选列表按“前缀匹配优先 → 字典序”过滤排序后截断 */
function sortByPrefixFirst(list: string[], prefixLower: string, limit = 25): string[] {
  return list
    .filter((item) => item.toLowerCase().includes(prefixLower))
    .sort((a, b) => {
      const aStarts = a.toLowerCase().startsWith(prefixLower) ? 0 : 1;
      const bStarts = b.toLowerCase().startsWith(prefixLower) ? 0 : 1;
      return aStarts - bStarts || a.localeCompare(b);
    })
    .slice(0, limit);
}

// 顶层过滤键候选列表及默认英文说明（当未传入 i18n 文案时作为兜底）
const KEY_DEFS = [
  { key: "package:", detail: "Filter by package or alias (mine, eu, us...)" },
  { key: "tag:", detail: "Filter by log tag" },
  { key: "level:", detail: "Minimum log level (v/d/i/w/e/a)" },
  { key: "message:", detail: "Filter inside message text" },
  { key: "process:", detail: "Filter by process name" },
  { key: "age:", detail: "Relative time (e.g. 30s, 5m, 2h, 1d)" },
  { key: "from:", detail: "Logs at/after time (HH:MM:SS or YYYY-MM-DD_HH:MM:SS)" },
  { key: "to:", detail: "Logs at/before time (HH:MM:SS or YYYY-MM-DD_HH:MM:SS)" },
  { key: "is:", detail: "Special matcher (crash, stacktrace, firebase)" },
  { key: "line:", detail: "Match message/line content" },
  { key: "name:", detail: "Assign custom display name to query" },
  { key: "pid:", detail: "Filter by process ID" },
  { key: "tid:", detail: "Filter by thread ID" },
  { key: "buffer:", detail: "Filter by log buffer (main/system/crash/events/radio)" },
];

/**
 * 根据当前查询文本与光标位置计算上下文相关的自动补全建议列表。
 * @param query 当前查询框完整文本
 * @param cursor 当前光标字符偏移量
 * @param suggestions 来自设备活跃日志的 Tag/包名/进程名候选集合
 * @param aliases 用户配置的包名别名映射
 * @param t 可选的国际化文案对象，用于本地化补全说明
 * @returns 匹配的自动补全建议列表
 */
export function computeAutocomplete(
  query: string,
  cursor: number,
  suggestions: AutocompleteSuggestions,
  aliases: PackageAliases,
  t?: I18nMessages
): AutocompleteItem[] {
  // 向前回溯至空白或逻辑分隔符，定位光标当前正在编辑的词项边界
  const before = query.slice(0, cursor);
  let tokenStart = before.length;
  while (
    tokenStart > 0 &&
    !/[\s()&|]/.test(before[tokenStart - 1])
  ) {
    tokenStart--;
  }
  // 向后扫描当前词项结束边界，避免在词项中间触发补全时残留后半段
  let replaceEnd = cursor;
  while (replaceEnd < query.length && !/[\s()&|]/.test(query[replaceEnd])) {
    replaceEnd++;
  }
  const currentToken = before.slice(tokenStart);
  // 剥离前置否定符 `-`，保证否定条件如 `-buffer:r` 也能正常触发补全并保留 `-`
  const cleanToken = currentToken.startsWith("-") ? currentToken.slice(1) : currentToken;
  const negPrefix = currentToken.startsWith("-") ? "-" : "";

  const colonIdx = cleanToken.indexOf(":");
  if (colonIdx !== -1) {
    // 已输入冒号：进入 `key:value` 的值补全模式，仅替换冒号后的值片段
    const rawKeyPart = cleanToken.slice(0, colonIdx);
    const baseKey = rawKeyPart.replace(/[~=]$/, "").toLowerCase();
    const keyWithColon = `${negPrefix}${rawKeyPart}:`;
    const valPrefix = cleanToken.slice(colonIdx + 1).toLowerCase();
    const replaceStart = tokenStart + keyWithColon.length;

    if (baseKey === "package" || baseKey === "pkg") {
      const items: AutocompleteItem[] = [];
      // 包名补全优先展示别名，且前缀匹配的别名排在子串匹配之前
      const sortedAliases = Object.entries(aliases)
        .filter(([aliasName]) => aliasName.toLowerCase().includes(valPrefix))
        .sort(([a], [b]) => {
          const aStarts = a.toLowerCase().startsWith(valPrefix) ? 0 : 1;
          const bStarts = b.toLowerCase().startsWith(valPrefix) ? 0 : 1;
          return aStarts - bStarts || a.localeCompare(b);
        });
      for (const [aliasName, targets] of sortedAliases) {
        items.push({
          insertText: aliasName,
          label: aliasName,
          detail:
            targets.length > 0
              ? t?.acAliasArrow(targets.join(", ")) ?? `Alias → ${targets.join(", ")}`
              : t?.acAliasUnconfigured || "Alias (unconfigured — click to bind)",
          kind: "alias",
          replaceStart,
          replaceEnd,
          isUnconfiguredAlias: targets.length === 0,
        });
      }
      const remainingSlots = Math.max(0, 25 - items.length);
      for (const pkg of sortByPrefixFirst(suggestions.packages, valPrefix, remainingSlots)) {
        items.push({
          insertText: pkg,
          label: pkg,
          detail: t?.acDevicePackage || "Device package",
          kind: "package",
          replaceStart,
          replaceEnd,
        });
      }
      return items;
    }

    if (baseKey === "tag") {
      return sortByPrefixFirst(suggestions.tags, valPrefix, 25).map((tag) => ({
        insertText: quoteQueryValue(tag),
        label: tag,
        detail: t?.acLogTag || "Log tag",
        kind: "tag",
        replaceStart,
        replaceEnd,
      }));
    }

    if (baseKey === "process" || baseKey === "proc") {
      return sortByPrefixFirst(suggestions.processes, valPrefix, 25).map((p) => ({
        insertText: quoteQueryValue(p),
        label: p,
        detail: t?.acProcessName || "Process name",
        kind: "process",
        replaceStart,
        replaceEnd,
      }));
    }

    if (baseKey === "level" || baseKey === "lvl") {
      const levels = ["verbose", "debug", "info", "warn", "error", "assert"];
      return levels
        .filter((l) => l.startsWith(valPrefix))
        .map((l) => ({
          insertText: l,
          label: l,
          detail: t?.acLevelGte(l.toUpperCase()) ?? `Level >= ${l.toUpperCase()}`,
          kind: "level",
          replaceStart,
          replaceEnd,
        }));
    }

    if (baseKey === "is") {
      const kinds = [
        { k: "crash", d: t?.acIsCrashDesc ?? "Application crashes & native tombstones" },
        { k: "stacktrace", d: t?.acIsStacktraceDesc ?? "Java/Kotlin stack traces" },
        { k: "firebase", d: t?.acIsFirebaseDesc ?? "Firebase & Crashlytics logs" },
      ];
      return kinds
        .filter((x) => x.k.startsWith(valPrefix))
        .map((x) => ({
          insertText: x.k,
          label: x.k,
          detail: x.d,
          kind: "is",
          replaceStart,
          replaceEnd,
        }));
    }

    if (baseKey === "buffer" || baseKey === "buf") {
      return ["main", "system", "crash", "events", "radio", "app", "syslog"]
        .filter((b) => b.startsWith(valPrefix))
        .map((b) => ({
          insertText: b,
          label: b,
          detail: t?.acBufferDesc(b) ?? `Log buffer: ${b}`,
          kind: "buffer" as const,
          replaceStart,
          replaceEnd,
        }));
    }

    if (baseKey === "age") {
      return ["30s", "1m", "5m", "15m", "1h", "24h"]
        .filter((a) => a.startsWith(valPrefix))
        .map((a) => ({
          insertText: a,
          label: a,
          detail: t?.acAgeDesc(a) ?? `Logs within last ${a}`,
          kind: "age",
          replaceStart,
          replaceEnd,
        }));
    }

    return [];
  }

  // 尚未输入冒号：按当前词项前缀推荐可用的过滤键名
  const low = cleanToken.toLowerCase();
  return KEY_DEFS.filter((k) => k.key.startsWith(low)).map((k) => {
    const keyBase = k.key.slice(0, -1) as keyof I18nMessages["acKeyDesc"];
    return {
      insertText: `${negPrefix}${k.key}`,
      label: `${negPrefix}${k.key}`,
      detail: t?.acKeyDesc?.[keyBase] || k.detail,
      kind: "key",
      replaceStart: tokenStart,
      replaceEnd,
    };
  });
}

/** 快捷日志级别筛选模式 */
export type QuickLevelMode = "all" | "warn" | "error" | "crash";

/**
/** 查询顶层词法片段（严格感知单/双引号与反斜杠转义，避免误改引号内的字面量文本） */
interface QueryLexToken {
  kind: "token" | "op" | "paren";
  raw: string;
}

/**
 * 将查询字符串拆分为带引号感知的词法片段序列（跳过顶层空白）。
 * 单/双引号内部的空白、括号、运算符与 `key:value` 字面量会被完整保留为单个 token。
 */
function scanQueryTokens(query: string): QueryLexToken[] {
  const out: QueryLexToken[] = [];
  let i = 0;
  const len = query.length;
  while (i < len) {
    const ch = query[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")") {
      out.push({ kind: "paren", raw: ch });
      i += 1;
      continue;
    }
    if (ch === "&" || ch === "|") {
      out.push({ kind: "op", raw: ch });
      i += 1;
      continue;
    }
    const start = i;
    let quote: string | null = null;
    while (i < len) {
      const c = query[i];
      if (quote) {
        if (c === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === quote) quote = null;
        i += 1;
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        i += 1;
        continue;
      }
      if (/\s/.test(c) || c === "(" || c === ")" || c === "&" || c === "|") {
        break;
      }
      i += 1;
    }
    out.push({ kind: "token", raw: query.slice(start, i) });
  }
  return out;
}

/**
 * 按词法移除命中 `predicate` 的顶层 token，并在 token 级清理空括号 `()` 与悬空/连续逻辑运算符，
 * 全程不触碰引号内部文本（例如 `message:"pid:123 | ()"` 完整保留）。
 */
function stripQueryTokens(query: string, predicate: (tokenRaw: string) => boolean): string {
  const tokens = scanQueryTokens(query).filter(
    (tok) => !(tok.kind === "token" && predicate(tok.raw))
  );
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < tokens.length; i++) {
      const cur = tokens[i];
      // 移除空括号 `()`
      if (cur.kind === "paren" && cur.raw === "(" && tokens[i + 1]?.kind === "paren" && tokens[i + 1].raw === ")") {
        tokens.splice(i, 2);
        changed = true;
        break;
      }
      // 移除首尾悬空运算符
      if (cur.kind === "op" && (i === 0 || i === tokens.length - 1)) {
        tokens.splice(i, 1);
        changed = true;
        break;
      }
      // 移除紧邻括号内侧的悬空运算符：`(|` / `|)`
      if (cur.kind === "op") {
        const prev = tokens[i - 1];
        const next = tokens[i + 1];
        if (
          (prev?.kind === "paren" && prev.raw === "(") ||
          (next?.kind === "paren" && next.raw === ")")
        ) {
          tokens.splice(i, 1);
          changed = true;
          break;
        }
        // 合并连续运算符（含 `|` 时优先保留 `|`）
        if (next?.kind === "op") {
          const merged = cur.raw === "|" || next.raw === "|" ? "|" : "&";
          tokens.splice(i, 2, { kind: "op", raw: merged });
          changed = true;
          break;
        }
      }
    }
  }
  if (tokens.length === 0) return "";
  let result = "";
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    if (
      prev &&
      !(prev.kind === "paren" && prev.raw === "(") &&
      !(cur.kind === "paren" && cur.raw === ")")
    ) {
      result += " ";
    }
    result += cur.raw;
  }
  return result;
}

/** 剥离单个 token 值的外层单/双引号并还原 `\"` / `\'` / `\\` 转义。 */
function unquoteQueryTokenValue(val: string): string {
  if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
    const q = val[0];
    return val
      .slice(1, -1)
      .replace(new RegExp(`\\\\([${q}\\\\])`, "g"), "$1");
  }
  return val;
}

/**
 * 识别查询表达式当前激活的快捷级别筛选模式（仅扫描引号外的顶层 token）。
 */
export function detectActiveQuickLevel(query: string): QuickLevelMode {
  const tokens = scanQueryTokens(query);
  for (const tok of tokens) {
    if (tok.kind !== "token") continue;
    if (/^is:crash$/i.test(tok.raw)) return "crash";
  }
  for (const tok of tokens) {
    if (tok.kind !== "token") continue;
    if (/^(?:level|lvl):(?:e|error)$/i.test(tok.raw)) return "error";
  }
  for (const tok of tokens) {
    if (tok.kind !== "token") continue;
    if (/^(?:level|lvl):(?:w|warn|warning)$/i.test(tok.raw)) return "warn";
  }
  return "all";
}

/**
 * 互斥切换查询表达式中的快捷级别/崩溃条件（严格感知引号，不误删引号字面量）。
 * 当 `toggleOffIfActive` 为 `true` 且当前已处于目标模式时，移除该过滤条件恢复为 `all`。
 */
export function applyQuickLevelQuery(
  query: string,
  mode: QuickLevelMode,
  toggleOffIfActive = false
): string {
  const effectiveMode: QuickLevelMode =
    toggleOffIfActive && mode !== "all" && detectActiveQuickLevel(query) === mode
      ? "all"
      : mode;
  const cleaned = stripQueryTokens(
    query,
    (raw) => /^(?:level|lvl)[=~]?:/i.test(raw) || /^is:crash$/i.test(raw)
  );
  const token =
    effectiveMode === "warn"
      ? "level:warn"
      : effectiveMode === "error"
        ? "level:error"
        : effectiveMode === "crash"
          ? "is:crash"
          : "";
  return token ? (cleaned ? `${cleaned} ${token}` : token) : cleaned;
}

/**
 * 移除查询字符串中所有正向（非取反）的 `package:` / `pkg:` 过滤项，
 * 同时保留取反排除项（`-package:` / `-pkg:`）、引号内文本与其他过滤条件（如 `level:`、`tag:`、`is:`）。
 */
export function stripPositivePackageFilters(query: string): string {
  return stripQueryTokens(query, (raw) => /^(?:package|pkg)[=~]?:/i.test(raw));
}

/**
 * 将查询中的正向包名过滤项互斥替换为 `package:<packageOrAlias>`，保留其他过滤条件与取反排除项；
 * 若值包含空格或查询特殊字符，自动做安全引号转义。
 */
export function setPackageFilterQuery(query: string, packageOrAlias: string): string {
  const rest = stripPositivePackageFilters(query);
  const token = `package:${quoteQueryValue(packageOrAlias)}`;
  return rest ? `${token} ${rest}` : token;
}

/**
 * 判断查询顶层是否精确激活了正向 `package:<aliasKey>`（忽略大小写，感知引号与括号/运算符边界）。
 */
export function isPackageAliasActive(query: string, aliasKey: string): boolean {
  const target = aliasKey.toLowerCase();
  for (const tok of scanQueryTokens(query)) {
    if (tok.kind !== "token") continue;
    const m = tok.raw.match(/^package:(.+)$/i);
    if (m && unquoteQueryTokenValue(m[1]).toLowerCase() === target) {
      return true;
    }
  }
  return false;
}

/**
 * 切换快捷包名别名芯片：
 * - 若当前查询已精确包含正向 `package:<aliasKey>`，则仅移除该别名；
 * - 否则清除所有既有正向 `package:` / `pkg:`（含前台应用包名），并在开头填入 `package:<aliasKey>`。
 */
export function togglePackageAliasQuery(query: string, aliasKey: string): string {
  if (isPackageAliasActive(query, aliasKey)) {
    const target = aliasKey.toLowerCase();
    return stripQueryTokens(query, (raw) => {
      const m = raw.match(/^package:(.+)$/i);
      return Boolean(m && unquoteQueryTokenValue(m[1]).toLowerCase() === target);
    });
  }
  return setPackageFilterQuery(query, aliasKey);
}

/** 匹配引号外顶层的 `-(buffer|buf):system` 排除条件（大小写不敏感）。 */
function isHideSystemBufferToken(raw: string): boolean {
  const m = raw.match(/^-(?:buffer|buf):(.+)$/i);
  return Boolean(m && unquoteQueryTokenValue(m[1]).toLowerCase() === "system");
}

/** 判断查询表达式当前是否已启用隐藏系统框架日志条件（`-buffer:system` / `-buf:system`）。 */
export function isHideSystemBufferActive(query: string): boolean {
  for (const tok of scanQueryTokens(query)) {
    if (tok.kind === "token" && isHideSystemBufferToken(tok.raw)) {
      return true;
    }
  }
  return false;
}

/** 判断查询表达式当前是否包含任意 `buffer:` / `buf:` 过滤条件（含 `-buffer:` / `buffer=:`）。 */
export function hasBufferFilter(query: string): boolean {
  for (const tok of scanQueryTokens(query)) {
    if (tok.kind === "token" && /^-?(?:buffer|buf)(?:=|~)?:/i.test(tok.raw)) {
      return true;
    }
  }
  return false;
}

/** 切换 `-buffer:system` 过滤条件（已激活时移除，未激活时安全追加）。 */
export function toggleHideSystemBufferQuery(query: string): string {
  if (isHideSystemBufferActive(query)) {
    return stripQueryTokens(query, isHideSystemBufferToken);
  }
  return appendAndCondition(query, "-buffer:system");
}

/** 切换设备时用于维护查询条件的轻量策略契约（避免 `querySyntax.ts` 反向依赖 `devicePlatform.ts`）。 */
export interface QuerySwitchPolicy {
  readonly kind: string;
  adjustQueryOnEnter?: (query: string, prevKind: string) => string | undefined;
  adjustQueryOnLeave?: (query: string, nextKind: string) => string | undefined;
}

/**
 * 切换设备时基于源/目标平台策略组合调整查询条件：
 * 先执行离开源平台的清理钩子，再执行进入目标平台的默认初始化钩子。
 */
export function adjustQueryForDeviceSwitch(
  prevPolicy: QuerySwitchPolicy,
  nextPolicy: QuerySwitchPolicy,
  query: string
): string | undefined {
  if (prevPolicy.kind === nextPolicy.kind) {
    return undefined;
  }
  let current = query;
  let changed = false;
  const left = prevPolicy.adjustQueryOnLeave?.(current, nextPolicy.kind);
  if (left !== undefined && left !== current) {
    current = left;
    changed = true;
  }
  const entered = nextPolicy.adjustQueryOnEnter?.(current, prevPolicy.kind);
  if (entered !== undefined && entered !== current) {
    current = entered;
    changed = true;
  }
  return changed ? current : undefined;
}

/**
 * 从 `adb connect` 或一键转 Wi-Fi 的输出中提取已成功连接的设备序列号（如 `192.168.1.50:5555`）。
 * 若输出包含失败关键词则返回 `null`。
 */
export function extractConnectedWifiSerial(adbOutput: string): string | null {
  const text = adbOutput.trim();
  if (!text || /failed|unable|cannot|refused|error/i.test(text)) {
    return null;
  }
  const match = text.match(/\b(?:already\s+)?connected\s+to\s+([^\s]+)/i);
  return match ? match[1].trim() : null;
}

/**
 * 判断查询字符串顶层（括号与引号外）是否包含逻辑或运算符 `|`。
 */
export function hasTopLevelOr(query: string): boolean {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < query.length; i++) {
    const ch = query[i];
    if (quote) {
      if (ch === "\\" && i + 1 < query.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "|" && depth === 0) {
      return true;
    }
  }
  return false;
}

/**
 * 向既有查询安全追加一个 AND 子句：若原查询顶层包含 `|`，自动加括号避免布尔优先级错位。
 */
export function appendAndCondition(prevQuery: string, clause: string): string {
  const trimmedPrev = prevQuery.trim();
  const trimmedClause = clause.trim();
  if (!trimmedClause) return trimmedPrev;
  if (!trimmedPrev) return trimmedClause;
  return hasTopLevelOr(trimmedPrev)
    ? `(${trimmedPrev}) ${trimmedClause}`
    : `${trimmedPrev} ${trimmedClause}`;
}

/**
 * 互斥替换或清除查询中的顶层正向 `pid:` 过滤项，避免叠加两个互斥 PID 导致结果恒为空；
 * 严格跳过引号内部文本（如 `message:"pid:123"`）。
 */
export function setPidFilterQuery(prevQuery: string, pid: number | null): string {
  const cleaned = stripQueryTokens(prevQuery, (raw) => /^pid:\d+$/i.test(raw));
  if (pid === null) return cleaned;
  return appendAndCondition(cleaned, `pid:${pid}`);
}

/**
 * 按词法互斥替换查询中的 `from:` / `to:` 时间边界（兼容单/双引号与裸值，不误伤引号内文本，并保护顶层 `|` 优先级）。
 */
export function setTimeBoundsQuery(
  prevQuery: string,
  bounds: { from?: string; to?: string }
): string {
  let next = stripQueryTokens(prevQuery, (raw) => {
    if (bounds.from !== undefined && /^from:/i.test(raw)) return true;
    if (bounds.to !== undefined && /^to:/i.test(raw)) return true;
    return false;
  });
  const clauses: string[] = [];
  if (bounds.from) clauses.push(`from:${quoteQueryValue(bounds.from)}`);
  if (bounds.to) clauses.push(`to:${quoteQueryValue(bounds.to)}`);
  if (clauses.length > 0) {
    next = appendAndCondition(next, clauses.join(" "));
  }
  return next;
}

/**
 * 尝试从查询字符串中提取唯一明确的正向 Android 包名（忽略引号内字面量，大小写不敏感解析别名，
 * 且别名展开目标必须严格唯一且为确定包名，排除混合通配符与多目标别名），
 * 供顶栏点击「应用存储检查器」时自动带入包名。
 */
export function extractSinglePackageFromQuery(
  query: string,
  aliases: PackageAliases
): string | null {
  const aliasMapLower = new Map<string, string[]>();
  for (const [k, v] of Object.entries(aliases)) {
    aliasMapLower.set(k.toLowerCase(), v);
  }
  const concretePkgRe = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
  const found = new Set<string>();
  for (const tok of scanQueryTokens(query)) {
    if (tok.kind !== "token") continue;
    const m = tok.raw.match(/^(?:package|pkg)=?:(.+)$/i);
    if (!m) continue;
    const raw = unquoteQueryTokenValue(m[1]).trim();
    if (!raw || raw.includes("*")) continue;
    const aliasTargets = aliasMapLower.get(raw.toLowerCase());
    if (aliasTargets !== undefined) {
      const nonEmpty = aliasTargets.map((t) => t.trim()).filter(Boolean);
      if (nonEmpty.length === 1 && !nonEmpty[0].includes("*") && concretePkgRe.test(nonEmpty[0])) {
        found.add(nonEmpty[0]);
      } else {
        return null;
      }
    } else if (concretePkgRe.test(raw)) {
      found.add(raw);
    }
  }
  return found.size === 1 ? Array.from(found)[0] : null;
}
