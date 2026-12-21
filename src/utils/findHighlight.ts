/**
 * @file 查找高亮切分工具函数。
 * 使用 `RegExp.exec()` 替代 `String.prototype.split()`，避免用户正则包含捕获组时错位，
 * 并安全跳过零宽匹配（如 `^`、`a*`）与限制单行最大高亮数以防 UI 卡死。
 */

/** 高亮切分片段：表示原文切片及其是否为匹配命中 */
export interface HighlightSegment {
  text: string;
  matched: boolean;
}

const compiledHighlightRegexCache = new WeakMap<RegExp, RegExp>();

/**
 * 按给定的全局正则切分文本为「普通 / 命中」片段序列（复用预编译全局正则并重置 `lastIndex = 0`）。
 * @param input 待切分的原文
 * @param regex 已编译的正则（不修改入参 `lastIndex`）
 * @param maxMatches 单行最大高亮匹配次数（默认 200，防止极端零宽/密集模式冻结渲染）
 */
export function splitHighlightMatches(
  input: string,
  regex: RegExp | null,
  maxMatches = 200
): HighlightSegment[] {
  if (!input || !regex) {
    return input ? [{ text: input, matched: false }] : [];
  }
  let re = compiledHighlightRegexCache.get(regex);
  if (!re) {
    const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
    re = new RegExp(regex.source, flags);
    compiledHighlightRegexCache.set(regex, re);
  }
  re.lastIndex = 0;

  const segments: HighlightSegment[] = [];
  let cursor = 0;
  let matchCount = 0;
  let m: RegExpExecArray | null;

  while (matchCount < maxMatches && (m = re.exec(input)) !== null) {
    const matchedText = m[0];
    if (matchedText.length === 0) {
      // 零宽匹配：推进一个字符避免死循环
      if (re.lastIndex >= input.length) break;
      re.lastIndex += 1;
      continue;
    }
    if (m.index > cursor) {
      segments.push({ text: input.slice(cursor, m.index), matched: false });
    }
    segments.push({ text: matchedText, matched: true });
    cursor = m.index + matchedText.length;
    matchCount += 1;
  }

  if (cursor < input.length) {
    segments.push({ text: input.slice(cursor), matched: false });
  }
  return segments;
}
