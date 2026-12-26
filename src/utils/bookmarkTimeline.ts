/**
 * @file 书签备注与排障时间线导出格式化模块（纯函数）。
 * 支持生成结构化 Markdown（含概览表格、动态反引号围栏安全代码块）与纯文本时间线。
 */
import type { LogEntry } from "../types";
import { formatDeltaTime, formatTimestamp, levelShort } from "./formatters";

/** 单条时间线书签记录（含可选备注以及相对上一条/首条的毫秒间隔）。 */
export interface BookmarkTimelineItem {
  entry: LogEntry;
  note?: string;
  deltaFromPrevMs: number | null;
  deltaFromFirstMs: number;
}

/** 导出排障时间线头部元信息。 */
export interface BookmarkTimelineMeta {
  deviceLabel: string;
  query: string;
  exportedAt: string;
  totalBookmarks: number;
  hiddenCount: number;
  /** 超出单次抓取上限被截断的可见书签数量 */
  truncatedCount?: number;
  timestampFormat: "datetime" | "time";
}

function escapeMdCell(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function pickFence(content: string): string {
  const matches = content.match(/`+/g);
  let maxLen = 2;
  if (matches) {
    for (const m of matches) {
      if (m.length > maxLen) maxLen = m.length;
    }
  }
  return "`".repeat(Math.max(3, maxLen + 1));
}

function truncateSingleLine(raw: string, maxLen = 100): string {
  const first = raw.split(/\r?\n/)[0] ?? "";
  return first.length > maxLen ? `${first.slice(0, maxLen - 1)}…` : first;
}

/**
 * 将书签列表及其备注导出为 Markdown 排障时间线文档。
 */
export function formatBookmarkTimelineMarkdown(
  items: BookmarkTimelineItem[],
  meta: BookmarkTimelineMeta
): string {
  const lines: string[] = [
    "# Logcat Troubleshooting Timeline",
    "",
    `- **Device**: ${meta.deviceLabel || "-"}`,
    `- **Query**: ${meta.query ? `\`${meta.query.replace(/`/g, "\\`")}\`` : "(none)"}`,
    `- **Exported At**: ${meta.exportedAt}`,
    `- **Bookmarks**: ${items.length} visible / ${meta.totalBookmarks} total${
      meta.hiddenCount > 0 ? ` (${meta.hiddenCount} hidden by filter)` : ""
    }${
      meta.truncatedCount && meta.truncatedCount > 0
        ? ` (${meta.truncatedCount} truncated at export cap)`
        : ""
    }`,
    "",
  ];

  if (items.length === 0) {
    lines.push("_No visible bookmarks to export._", "");
    return lines.join("\n");
  }

  lines.push("## Overview", "");
  lines.push("| # | Time | Δ Prev | Δ Total | Level | Tag | Summary / Note |");
  lines.push("| ---: | :--- | ---: | ---: | :---: | :--- | :--- |");

  items.forEach((item, idx) => {
    const ts = formatTimestamp(
      item.entry.timestampSec,
      item.entry.timestampNanos,
      meta.timestampFormat
    );
    const dPrev = item.deltaFromPrevMs === null ? "BASE" : formatDeltaTime(item.deltaFromPrevMs);
    const dTotal = idx === 0 ? "+0 ms" : formatDeltaTime(item.deltaFromFirstMs);
    const lvl = levelShort(item.entry.level);
    const tag = escapeMdCell(item.entry.tag || "-");
    const notePart = item.note?.trim() ? `[Note: ${escapeMdCell(item.note.trim())}] ` : "";
    const summary = escapeMdCell(truncateSingleLine(item.entry.message));
    lines.push(`| ${idx + 1} | \`${ts}\` | ${dPrev} | ${dTotal} | ${lvl} | ${tag} | ${notePart}${summary} |`);
  });

  lines.push("", "## Details", "");
  items.forEach((item, idx) => {
    const ts = formatTimestamp(
      item.entry.timestampSec,
      item.entry.timestampNanos,
      meta.timestampFormat
    );
    const dPrev = item.deltaFromPrevMs === null ? "BASE" : formatDeltaTime(item.deltaFromPrevMs);
    const dTotal = idx === 0 ? "+0 ms" : formatDeltaTime(item.deltaFromFirstMs);
    lines.push(`### ${idx + 1}. \`${ts}\` (${levelShort(item.entry.level)}) ${item.entry.tag || "-"}`);
    lines.push(`- **Δ Prev**: ${dPrev} · **Δ Total**: ${dTotal} · **PID/TID**: ${item.entry.pid}-${item.entry.tid}`);
    if (item.entry.packageName) {
      lines.push(`- **Package**: \`${item.entry.packageName}\``);
    }
    if (item.note?.trim()) {
      lines.push("", ...item.note.trim().split(/\r?\n/).map((l) => `> ${l}`));
    }
    const fence = pickFence(item.entry.message);
    lines.push("", `${fence}text`, item.entry.message, fence, "");
  });

  return lines.join("\n");
}

/**
 * 将书签列表及其备注导出为便于粘贴至工单/IM 的纯文本排障时间线。
 */
export function formatBookmarkTimelineText(
  items: BookmarkTimelineItem[],
  meta: BookmarkTimelineMeta
): string {
  const lines: string[] = [
    "=== Logcat Troubleshooting Timeline ===",
    `Device: ${meta.deviceLabel || "-"}`,
    `Query: ${meta.query || "(none)"}`,
    `Exported At: ${meta.exportedAt}`,
    `Bookmarks: ${items.length} visible / ${meta.totalBookmarks} total${
      meta.hiddenCount > 0 ? ` (${meta.hiddenCount} hidden by filter)` : ""
    }${
      meta.truncatedCount && meta.truncatedCount > 0
        ? ` (${meta.truncatedCount} truncated at export cap)`
        : ""
    }`,
    "",
  ];

  if (items.length === 0) {
    lines.push("No visible bookmarks to export.");
    return lines.join("\n");
  }

  items.forEach((item, idx) => {
    const ts = formatTimestamp(
      item.entry.timestampSec,
      item.entry.timestampNanos,
      meta.timestampFormat
    );
    const dPrev = item.deltaFromPrevMs === null ? "BASE" : formatDeltaTime(item.deltaFromPrevMs);
    const dTotal = idx === 0 ? "+0 ms" : formatDeltaTime(item.deltaFromFirstMs);
    lines.push(
      `[#${idx + 1}] ${ts} | ΔPrev=${dPrev} | ΔTotal=${dTotal} | ${levelShort(item.entry.level)} | ${item.entry.pid}-${item.entry.tid} | ${item.entry.tag || "-"}`
    );
    if (item.note?.trim()) {
      lines.push(`Note: ${item.note.trim()}`);
    }
    lines.push(item.entry.message);
    lines.push("---");
  });

  return lines.join("\n");
}
