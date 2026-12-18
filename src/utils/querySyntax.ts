import { AutocompleteSuggestions, PackageAliases } from "../types";
import { I18nMessages } from "../i18n";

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

export interface SyntaxToken {
  text: string;
  kind: SyntaxTokenKind;
}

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
  "is",
  "name",
  "pid",
  "tid",
  "buffer",
  "buf",
]);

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

    // Quoted string standalone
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

    // Read term chunk until whitespace or paren/op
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
    if (rest.startsWith("-") && rest.length > 1) {
      tokens.push({ text: "-", kind: "modifier" });
      rest = rest.slice(1);
    }

    const colonIdx = rest.indexOf(":");
    if (colonIdx > 0) {
      let rawKey = rest.slice(0, colonIdx);
      let modChar = "";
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

    if (chunk.startsWith("/") && chunk.endsWith("/") && chunk.length > 2) {
      tokens.push({ text: chunk, kind: "regex" });
    } else {
      tokens.push({ text: chunk, kind: "plain" });
    }
    i = j;
  }

  return tokens;
}

export interface AutocompleteItem {
  insertText: string;
  label: string;
  detail: string;
  kind: "key" | "alias" | "package" | "tag" | "level" | "is" | "process" | "age" | "buffer";
  replaceStart: number;
  replaceEnd: number;
}

const KEY_DEFS = [
  { key: "package:", detail: "Filter by package or alias (mine, eu, us...)" },
  { key: "tag:", detail: "Filter by log tag" },
  { key: "level:", detail: "Minimum log level (v/d/i/w/e/a)" },
  { key: "message:", detail: "Filter inside message text" },
  { key: "process:", detail: "Filter by process name" },
  { key: "age:", detail: "Relative time (e.g. 30s, 5m, 2h, 1d)" },
  { key: "is:", detail: "Special matcher (crash, stacktrace, firebase)" },
  { key: "line:", detail: "Match message/line content" },
  { key: "name:", detail: "Assign custom display name to query" },
  { key: "pid:", detail: "Filter by process ID" },
  { key: "tid:", detail: "Filter by thread ID" },
  { key: "buffer:", detail: "Filter by log buffer (main/system/crash/events/radio)" },
];

export function computeAutocomplete(
  query: string,
  cursor: number,
  suggestions: AutocompleteSuggestions,
  aliases: PackageAliases,
  t?: I18nMessages
): AutocompleteItem[] {
  const before = query.slice(0, cursor);
  let tokenStart = before.length;
  while (
    tokenStart > 0 &&
    !/[\s()&|]/.test(before[tokenStart - 1])
  ) {
    tokenStart--;
  }
  const currentToken = before.slice(tokenStart);
  const cleanToken = currentToken.startsWith("-") ? currentToken.slice(1) : currentToken;
  const negPrefix = currentToken.startsWith("-") ? "-" : "";

  const colonIdx = cleanToken.indexOf(":");
  if (colonIdx !== -1) {
    const rawKeyPart = cleanToken.slice(0, colonIdx);
    const baseKey = rawKeyPart.replace(/[~=]$/, "").toLowerCase();
    const keyWithColon = `${negPrefix}${rawKeyPart}:`;
    const valPrefix = cleanToken.slice(colonIdx + 1).toLowerCase();
    const replaceStart = tokenStart + keyWithColon.length;
    const replaceEnd = cursor;

    if (baseKey === "package" || baseKey === "pkg") {
      const items: AutocompleteItem[] = [];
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
              ? `Alias → ${targets.join(", ")}`
              : t?.acAliasUnconfigured || "Alias (unconfigured — click to bind)",
          kind: "alias",
          replaceStart,
          replaceEnd,
        });
      }
      for (const pkg of suggestions.packages) {
        if (pkg.toLowerCase().includes(valPrefix)) {
          items.push({
            insertText: pkg,
            label: pkg,
            detail: t?.acDevicePackage || "Device package",
            kind: "package",
            replaceStart,
            replaceEnd,
          });
        }
        if (items.length >= 25) break;
      }
      return items;
    }

    if (baseKey === "tag") {
      return suggestions.tags
        .filter((tag) => tag.toLowerCase().includes(valPrefix))
        .slice(0, 25)
        .map((tag) => ({
          insertText: /\s/.test(tag) ? `"${tag}"` : tag,
          label: tag,
          detail: t?.acLogTag || "Log tag",
          kind: "tag",
          replaceStart,
          replaceEnd,
        }));
    }

    if (baseKey === "process" || baseKey === "proc") {
      return suggestions.processes
        .filter((p) => p.toLowerCase().includes(valPrefix))
        .slice(0, 25)
        .map((p) => ({
          insertText: p,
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
          detail: `Level >= ${l.toUpperCase()}`,
          kind: "level",
          replaceStart,
          replaceEnd,
        }));
    }

    if (baseKey === "is") {
      const kinds = [
        { k: "crash", d: "Application crashes & native tombstones" },
        { k: "stacktrace", d: "Java/Kotlin stack traces" },
        { k: "firebase", d: "Firebase & Crashlytics logs" },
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
      return ["main", "system", "crash", "events", "radio"]
        .filter((b) => b.startsWith(valPrefix))
        .map((b) => ({
          insertText: b,
          label: b,
          detail: `Log buffer: ${b}`,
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
          detail: `Logs within last ${a}`,
          kind: "age",
          replaceStart,
          replaceEnd,
        }));
    }

    return [];
  }

  // Suggest filter keys when typing a key prefix or empty token
  const low = cleanToken.toLowerCase();
  return KEY_DEFS.filter((k) => k.key.startsWith(low)).map((k) => {
    const keyBase = k.key.slice(0, -1) as keyof I18nMessages["acKeyDesc"];
    return {
      insertText: `${negPrefix}${k.key}`,
      label: `${negPrefix}${k.key}`,
      detail: t?.acKeyDesc?.[keyBase] || k.detail,
      kind: "key",
      replaceStart: tokenStart,
      replaceEnd: cursor,
    };
  });
}
