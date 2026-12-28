/**
 * @file 可折叠 JSON 树形查看器的纯数据与搜索索引辅助模块（jsonTreeHelpers）
 * 保持零 React / DOM 依赖，供 `JsonTreeView` 复用并由 Node Vitest 直接单测。
 */

/** 单个容器默认可见的最大子项数量 */
export const MAX_CHILDREN_PER_CHUNK = 150;

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** 搜索索引结果 */
export interface JsonTreeSearchIndex {
  matchedPaths: Set<string>;
  autoExpandPaths: Set<string>;
  /** 每个容器为直接展示全部命中子孙所需的最小切片长度 */
  minVisibleCount: Map<string, number>;
  matchCount: number;
}

/** 构造标准 JSONPath 片段。 */
export function appendJsonPath(
  basePath: string,
  key: string | number,
  isArrayItem: boolean
): string {
  if (isArrayItem) return `${basePath}[${key}]`;
  const strKey = String(key);
  if (IDENTIFIER_RE.test(strKey)) return `${basePath}.${strKey}`;
  return `${basePath}[${JSON.stringify(strKey)}]`;
}

/** 收集所有可展开容器路径（供「全部展开」使用，受节点上限保护）。 */
export function collectAllContainerPaths(root: unknown): Set<string> {
  const out = new Set<string>();
  const MAX_CONTAINERS = 4000;
  const walk = (node: unknown, path: string) => {
    if (out.size >= MAX_CONTAINERS || typeof node !== "object" || node === null) return;
    if (Array.isArray(node)) {
      if (node.length === 0) return;
      out.add(path);
      for (let i = 0; i < node.length; i++) {
        walk(node[i], appendJsonPath(path, i, true));
      }
    } else {
      const entries = Object.entries(node as Record<string, unknown>);
      if (entries.length === 0) return;
      out.add(path);
      for (const [k, v] of entries) {
        walk(v, appendJsonPath(path, k, false));
      }
    }
  };
  walk(root, "$");
  return out;
}

/** 默认展开深度 `< 2` 的容器路径。 */
export function collectDefaultExpandedPaths(root: unknown): Set<string> {
  const out = new Set<string>();
  const walk = (node: unknown, path: string, depth: number) => {
    if (depth >= 2 || typeof node !== "object" || node === null) return;
    out.add(path);
    if (Array.isArray(node)) {
      for (let i = 0; i < Math.min(node.length, MAX_CHILDREN_PER_CHUNK); i++) {
        walk(node[i], appendJsonPath(path, i, true), depth + 1);
      }
    } else {
      const entries = Object.entries(node as Record<string, unknown>);
      for (const [k, v] of entries.slice(0, MAX_CHILDREN_PER_CHUNK)) {
        walk(v, appendJsonPath(path, k, false), depth + 1);
      }
    }
  };
  walk(root, "$", 0);
  return out;
}

/** 递归扫描树中所有命中节点、需自动展开的祖先路径以及各容器最小可见子项数。 */
export function buildSearchIndex(root: unknown, rawQuery: string): JsonTreeSearchIndex {
  const needle = rawQuery.trim().toLowerCase();
  const matchedPaths = new Set<string>();
  const autoExpandPaths = new Set<string>();
  const minVisibleCount = new Map<string, number>();
  if (!needle) {
    return { matchedPaths, autoExpandPaths, minVisibleCount, matchCount: 0 };
  }

  let visited = 0;
  const MAX_VISITED = 20_000;

  const scan = (node: unknown, path: string, keyLabel: string | null): boolean => {
    visited += 1;
    if (visited > MAX_VISITED) return false;

    let selfMatch = keyLabel !== null && keyLabel.toLowerCase().includes(needle);
    let childMatch = false;
    let maxMatchedIndex = -1;

    if (typeof node === "object" && node !== null) {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          if (visited > MAX_VISITED) break;
          const cp = appendJsonPath(path, i, true);
          if (scan(node[i], cp, null)) {
            childMatch = true;
            maxMatchedIndex = i;
          }
        }
      } else {
        const entries = Object.entries(node as Record<string, unknown>);
        for (let i = 0; i < entries.length; i++) {
          if (visited > MAX_VISITED) break;
          const [k, v] = entries[i];
          const cp = appendJsonPath(path, k, false);
          if (scan(v, cp, k)) {
            childMatch = true;
            maxMatchedIndex = i;
          }
        }
      }
      if (childMatch) {
        autoExpandPaths.add(path);
        const needed = maxMatchedIndex + 1;
        if (needed > (minVisibleCount.get(path) ?? 0)) {
          minVisibleCount.set(path, needed);
        }
      }
    } else {
      const valText = node === null ? "null" : String(node);
      if (valText.toLowerCase().includes(needle)) selfMatch = true;
    }

    if (selfMatch) matchedPaths.add(path);
    return selfMatch || childMatch;
  };

  scan(root, "$", null);
  return { matchedPaths, autoExpandPaths, minVisibleCount, matchCount: matchedPaths.size };
}

/** 计算容器节点当前是否处于展开态（允许用户在搜索期间通过 `searchCollapsed` 手动折叠分支）。 */
export function isTreeNodeOpen(
  path: string,
  isEmpty: boolean,
  expanded: Set<string>,
  autoExpand: Set<string>,
  searchCollapsed: Set<string>
): boolean {
  if (isEmpty) return false;
  return expanded.has(path) || (autoExpand.has(path) && !searchCollapsed.has(path));
}

/** 计算容器当前应渲染的子项切片长度（确保超过默认 150 项的搜索命中直接可见）。 */
export function resolveVisibleChildCount(
  path: string,
  limits: Record<string, number>,
  minVisibleCount: Map<string, number>
): number {
  return Math.max(
    limits[path] ?? MAX_CHILDREN_PER_CHUNK,
    minVisibleCount.get(path) ?? 0
  );
}
