/**
 * @file 窗格会话态外部 Store（按 `paneId` 保留书签、笔记、底部抽屉高度、展开折叠组与 Δt 基准行）
 * 解决切换标签页卸载 `LogcatPane` 时丢失用户排查上下文的问题；仅在关闭窗格/标签或切换/重置日志流时清理。
 */
import type { BottomToolTab } from "../components/BottomToolWindow";

export interface DeltaBaseEntry {
  id: number;
  timestampSec: number;
  timestampNanos: number;
}

export interface PaneSessionState {
  bookmarkedIds: number[];
  bookmarkNotes: Record<number, string>;
  bottomTab: BottomToolTab | null;
  bottomHeight: number;
  expandedFoldIds: number[];
  deltaBaseEntry: DeltaBaseEntry | null;
}

const DEFAULT_BOTTOM_HEIGHT = 230;
const sessions = new Map<string, PaneSessionState>();

function createDefaultSession(): PaneSessionState {
  return {
    bookmarkedIds: [],
    bookmarkNotes: {},
    bottomTab: null,
    bottomHeight: DEFAULT_BOTTOM_HEIGHT,
    expandedFoldIds: [],
    deltaBaseEntry: null,
  };
}

/** 读取指定窗格当前缓存的会话态（不存在时返回默认空快照，不产生副作用）。 */
export function getPaneSession(paneId: string): PaneSessionState {
  return sessions.get(paneId) ?? createDefaultSession();
}

/** 局部更新指定窗格的会话态。 */
export function patchPaneSession(paneId: string, patch: Partial<PaneSessionState>): void {
  const prev = sessions.get(paneId) ?? createDefaultSession();
  sessions.set(paneId, { ...prev, ...patch });
}

/** 清空与当前日志流强绑定的会话字段（保留用户调整过的底部抽屉 Tab 与高度）。 */
export function clearPaneSessionStreamState(paneId: string): void {
  const prev = sessions.get(paneId);
  if (!prev) return;
  sessions.set(paneId, {
    ...prev,
    bookmarkedIds: [],
    bookmarkNotes: {},
    expandedFoldIds: [],
    deltaBaseEntry: null,
  });
}

/** 在关闭窗格或标签页时彻底释放对应会话态，避免内存泄漏。 */
export function removePaneSessions(paneIds: Iterable<string>): void {
  for (const id of paneIds) {
    sessions.delete(id);
  }
}
