/**
 * @file 查询评估结果等价性判定。
 * 高吞吐日志流下，被筛选掉的日志同样会触发 `stream-updated` 与同步；若本次评估对当前视口可见内容没有任何影响，
 * 前端应跳过 `setEvalRes` / `evalVersion` 递增，避免自动贴底、页内查找与分片预取被无意义地反复点火。
 */
import type { QueryEvalResult } from "../types";

/** 取尾部最后一行的稳定签名（条目 ID + 折叠组计数 + 折叠展开态），空尾部返回空串。 */
function tailSignature(res: QueryEvalResult): string {
  const tail = res.tailEntries;
  if (!tail || tail.length === 0) return "";
  const last = tail[tail.length - 1];
  return `${last.entry.id}:${last.foldedCount}:${last.foldedExpanded ? 1 : 0}`;
}

/**
 * 判断新评估结果相对上一次是否对视口「可见内容等价」。
 *
 * 不变量：仅当未发生任何前部淘汰（`frontEvicted` 为 0，哨兵值也视为变化）、过滤行数、起始偏移、
 * 首条 ID、尾行签名、级别计数、标记刻度与查询错误/名称全部一致时才返回 true。
 * 刻意忽略 `totalBuffered` / `bufferBytes`：它们随被过滤掉的日志持续变化，状态栏另经 `onReportStats` 单独刷新。
 */
export function isEvalResultEquivalent(
  prev: QueryEvalResult,
  next: QueryEvalResult
): boolean {
  if ((next.frontEvicted ?? 0) !== 0) return false;
  if (prev.filteredCount !== next.filteredCount) return false;
  if ((prev.tailStartIndex ?? 0) !== (next.tailStartIndex ?? 0)) return false;
  if ((prev.firstEntryId ?? 0) !== (next.firstEntryId ?? 0)) return false;
  if ((prev.bufferFirstEntryId ?? 0) !== (next.bufferFirstEntryId ?? 0)) return false;
  if (tailSignature(prev) !== tailSignature(next)) return false;
  if (
    prev.errorCount !== next.errorCount ||
    prev.warnCount !== next.warnCount ||
    prev.crashCount !== next.crashCount
  ) {
    return false;
  }
  if (prev.queryError !== next.queryError || prev.queryName !== next.queryName) return false;
  if (prev.markers.length !== next.markers.length) return false;
  for (let i = 0; i < prev.markers.length; i++) {
    if (
      prev.markers[i].filteredIndex !== next.markers[i].filteredIndex ||
      prev.markers[i].level !== next.markers[i].level
    ) {
      return false;
    }
  }
  return true;
}
