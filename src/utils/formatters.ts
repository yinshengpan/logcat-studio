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

/**
 * 从日志消息尾部提取并美化格式化有意义的合法 JSON 对象或数组载荷。
 * 仅匹配位于行尾（允许单个末尾分号）且与前置标识符存在边界隔离的平衡 JSON，避免将 `libminijail[24207]` 等前缀误识别为 JSON。
 * @param text 原始日志正文字符串
 * @returns 缩进美化后的 JSON 字符串；若行尾不存在有意义的完整合法 JSON 则返回 null
 */
export function extractFirstJsonPayload(text: string): string | null {
  let trimmed = text.trimEnd();
  if (trimmed.endsWith(";")) {
    trimmed = trimmed.slice(0, -1).trimEnd();
  }
  if (trimmed.length < 2) return null;

  const lastIdx = trimmed.length - 1;
  const close = trimmed[lastIdx];
  // O(1) 快速路径：绝大多数普通日志不以 `}` 或 `]` 结尾，直接返回
  if (close !== "}" && close !== "]") return null;

  const open = close === "}" ? "{" : "[";

  // 收集满足标识符边界检查的起始候选位置；超长异常行限制候选数量，防止最坏 O(N^2) 退化
  const allStarts: number[] = [];
  for (
    let pos = trimmed.indexOf(open);
    pos !== -1 && pos < lastIdx;
    pos = trimmed.indexOf(open, pos + 1)
  ) {
    if (pos === 0 || !/[A-Za-z0-9_$]/.test(trimmed[pos - 1])) {
      allStarts.push(pos);
    }
  }
  if (allStarts.length === 0) return null;

  const candidates =
    allStarts.length <= 64
      ? allStarts
      : [...allStarts.slice(0, 32), ...allStarts.slice(-32)];

  for (const start of candidates) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    let matchedEnd = -1;

    for (let i = start; i <= lastIdx; i++) {
      const ch = trimmed[i];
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

    if (matchedEnd !== lastIdx) continue;

    const candidate = trimmed.slice(start);
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isMeaningfulJsonValue(parsed)) {
        return JSON.stringify(parsed, null, 2);
      }
    } catch {
      // 当前候选不是合法 JSON，继续尝试更靠后的起始位置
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
