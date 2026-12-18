import { FoldRule, FormattingOptions, LogEntry } from "../types";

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

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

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

export function formatLogEntryAsText(
  entry: LogEntry,
  fmt: FormattingOptions
): string {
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

export function matchesFoldRules(entry: LogEntry, rules: FoldRule[]): string | null {
  if (entry.entryType !== "log") return null;
  for (const r of rules) {
    if (!r.enabled || !r.pattern.trim()) continue;
    if (r.kind === "tag") {
      if (entry.tag.toLowerCase() === r.pattern.trim().toLowerCase()) {
        return `Tag: ${r.pattern}`;
      }
    } else if (r.kind === "message_contains") {
      if (entry.message.toLowerCase().includes(r.pattern.toLowerCase())) {
        return `Contains: ${r.pattern}`;
      }
    } else if (r.kind === "regex") {
      try {
        const re = new RegExp(r.pattern, "i");
        if (re.test(entry.message) || re.test(entry.tag)) {
          return `Regex: ${r.pattern}`;
        }
      } catch {
        // Ignore invalid user regex
      }
    }
  }
  return null;
}

export function extractFirstJsonPayload(text: string): string | null {
  const firstBrace = text.indexOf("{");
  const firstBracket = text.indexOf("[");
  let start = -1;
  if (firstBrace !== -1 && firstBracket !== -1) {
    start = Math.min(firstBrace, firstBracket);
  } else {
    start = Math.max(firstBrace, firstBracket);
  }
  if (start === -1) return null;

  const sub = text.slice(start).trim();
  const open = sub[0];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < sub.length; i++) {
    const ch = sub[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === "\\") {
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) {
        const candidate = sub.slice(0, i + 1);
        try {
          const parsed = JSON.parse(candidate);
          return JSON.stringify(parsed, null, 2);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function padOrTruncate(text: string, width: number): string {
  if (text.length === width) return text;
  if (text.length > width) {
    if (width <= 2) return text.slice(0, width);
    return text.slice(0, width - 1) + "…";
  }
  return text.padEnd(width, " ");
}
