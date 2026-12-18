/**
 * @file 日志格式化与内容解析工具模块
 * 提供时间戳格式化、字节单位换算、日志级别缩写、单行文本导出、折叠规则匹配及首段 JSON 提取能力。
 */

import { FoldRule, FormattingOptions, LogEntry } from "../types";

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
 * 判断日志条目是否命中用户配置的任意一条启用中的折叠规则。
 * @param entry 待检查的日志条目
 * @param rules 折叠规则列表
 * @returns 命中时返回用于界面展示的规则标签，未命中返回 null
 */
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
        // 忽略用户输入的无效正则表达式，避免匹配异常中断日志列表渲染
      }
    }
  }
  return null;
}

/**
 * 从混杂文本的日志消息中提取并美化格式化第一段合法的 JSON 对象或数组载荷。
 * @param text 原始日志正文字符串
 * @returns 缩进美化后的 JSON 字符串；若不存在完整合法的 JSON 则返回 null
 */
export function extractFirstJsonPayload(text: string): string | null {
  const firstBrace = text.indexOf("{");
  const firstBracket = text.indexOf("[");
  let start = -1;
  // 取最先出现的 `{` 或 `[` 作为 JSON 起始候选位置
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
  // 通过括号深度与字符串转义状态机定位配对的闭合括号，避免日志尾部附带文本导致 JSON.parse 失败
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
