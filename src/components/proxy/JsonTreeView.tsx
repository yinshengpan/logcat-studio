/**
 * @file 可折叠 JSON 树形查看器（JsonTreeView）
 * 支持节点展开/折叠、一键全展/全收、超过 150 子项分片展开、搜索自动展开与关键词高亮、
 * 以及悬停复制节点值或标准 JSONPath。
 */
import React, { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Link2,
} from "lucide-react";
import type { I18nMessages } from "../../i18n";

const MAX_CHILDREN_PER_CHUNK = 150;
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export interface JsonTreeViewProps {
  /** 待展示的 JSON 根数据 */
  data: unknown;
  /** 搜索关键词（大小写不敏感，非空时自动展开命中分支） */
  searchQuery: string;
  /** 复制回调 */
  onCopy: (text: string) => void;
  /** 国际化文案 */
  t: I18nMessages;
}

/** 构造标准 JSONPath 片段。 */
function appendJsonPath(basePath: string, key: string | number, isArrayItem: boolean): string {
  if (isArrayItem) return `${basePath}[${key}]`;
  const strKey = String(key);
  if (IDENTIFIER_RE.test(strKey)) return `${basePath}.${strKey}`;
  return `${basePath}[${JSON.stringify(strKey)}]`;
}

/** 将节点值转换为便于粘贴的复制文本（字符串返回原值，对象/数组返回格式化 JSON）。 */
function formatValueForCopy(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "null";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/** 高亮单段文本中的大小写不敏感匹配项。 */
function highlightInlineText(text: string, needle: string): React.ReactNode {
  if (!needle) return text;
  const lower = text.toLowerCase();
  if (!lower.includes(needle)) return text;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let matchIdx = 0;
  while (cursor < text.length && matchIdx < 50) {
    const idx = lower.indexOf(needle, cursor);
    if (idx < 0) break;
    if (idx > cursor) parts.push(text.slice(cursor, idx));
    parts.push(
      <mark key={`${idx}-${matchIdx}`} className="proxy-inline-mark">
        {text.slice(idx, idx + needle.length)}
      </mark>
    );
    cursor = idx + needle.length;
    matchIdx += 1;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

interface SearchIndex {
  matchedPaths: Set<string>;
  autoExpandPaths: Set<string>;
  matchCount: number;
}

/** 递归扫描树中所有命中节点及需自动展开的祖先路径。 */
function buildSearchIndex(root: unknown, rawQuery: string): SearchIndex {
  const needle = rawQuery.trim().toLowerCase();
  const matchedPaths = new Set<string>();
  const autoExpandPaths = new Set<string>();
  if (!needle) {
    return { matchedPaths, autoExpandPaths, matchCount: 0 };
  }

  let visited = 0;
  const MAX_VISITED = 20_000;

  const scan = (node: unknown, path: string, keyLabel: string | null): boolean => {
    visited += 1;
    if (visited > MAX_VISITED) return false;

    let selfMatch = keyLabel !== null && keyLabel.toLowerCase().includes(needle);
    let childMatch = false;

    if (typeof node === "object" && node !== null) {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          if (visited > MAX_VISITED) break;
          const cp = appendJsonPath(path, i, true);
          if (scan(node[i], cp, null)) childMatch = true;
        }
      } else {
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          if (visited > MAX_VISITED) break;
          const cp = appendJsonPath(path, k, false);
          if (scan(v, cp, k)) childMatch = true;
        }
      }
      if (childMatch) autoExpandPaths.add(path);
    } else {
      const valText = node === null ? "null" : String(node);
      if (valText.toLowerCase().includes(needle)) selfMatch = true;
    }

    if (selfMatch) matchedPaths.add(path);
    return selfMatch || childMatch;
  };

  scan(root, "$", null);
  return { matchedPaths, autoExpandPaths, matchCount: matchedPaths.size };
}

/** 收集所有可展开容器路径（供「全部展开」使用，受节点上限保护）。 */
function collectAllContainerPaths(root: unknown): Set<string> {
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
function collectDefaultExpandedPaths(root: unknown): Set<string> {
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

interface TreeNodeProps {
  label: string | null;
  value: unknown;
  path: string;
  depth: number;
  expanded: Set<string>;
  autoExpand: Set<string>;
  matchedPaths: Set<string>;
  needle: string;
  limits: Record<string, number>;
  onToggle: (path: string, isCurrentlyOpen: boolean) => void;
  onShowMore: (path: string, nextLimit: number) => void;
  onCopy: (text: string) => void;
  t: I18nMessages;
}

const JsonTreeNode: React.FC<TreeNodeProps> = React.memo(
  ({
    label,
    value,
    path,
    depth,
    expanded,
    autoExpand,
    matchedPaths,
    needle,
    limits,
    onToggle,
    onShowMore,
    onCopy,
    t,
  }) => {
    const isArray = Array.isArray(value);
    const isObject = typeof value === "object" && value !== null;
    const isMatched = matchedPaths.has(path);

    const rowActions = (
      <span className="proxy-jtree-actions">
        <button
          type="button"
          className="icon-btn proxy-jtree-act-btn"
          title={t.proxyBodyCopyValue}
          aria-label={t.proxyBodyCopyValue}
          onClick={(e) => {
            e.stopPropagation();
            onCopy(formatValueForCopy(value));
          }}
        >
          <Copy size={11} strokeWidth={1.5} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-btn proxy-jtree-act-btn"
          title={`${t.proxyBodyCopyPath}: ${path}`}
          aria-label={t.proxyBodyCopyPath}
          onClick={(e) => {
            e.stopPropagation();
            onCopy(path);
          }}
        >
          <Link2 size={11} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </span>
    );

    if (!isObject) {
      let valNode: React.ReactNode;
      if (typeof value === "string") {
        valNode = (
          <span className="proxy-jtree-str">
            &quot;{highlightInlineText(value, needle)}&quot;
          </span>
        );
      } else if (typeof value === "number") {
        valNode = (
          <span className="proxy-jtree-num">
            {highlightInlineText(String(value), needle)}
          </span>
        );
      } else if (typeof value === "boolean") {
        valNode = (
          <span className="proxy-jtree-bool">
            {highlightInlineText(String(value), needle)}
          </span>
        );
      } else {
        valNode = (
          <span className="proxy-jtree-null">
            {highlightInlineText("null", needle)}
          </span>
        );
      }

      return (
        <div
          className={`proxy-jtree-node ${isMatched ? "is-hit" : ""}`}
          style={{ paddingLeft: depth * 14 + 16 }}
        >
          {label !== null && (
            <>
              <span className="proxy-jtree-key">
                &quot;{highlightInlineText(label, needle)}&quot;
              </span>
              <span className="proxy-jtree-punct">: </span>
            </>
          )}
          <span className="proxy-jtree-val">{valNode}</span>
          {rowActions}
        </div>
      );
    }

    const entries: Array<[string | number, unknown, boolean]> = isArray
      ? value.map((item, idx) => [idx, item, true])
      : Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, v, false]);

    const count = entries.length;
    const isEmpty = count === 0;
    const open = !isEmpty && (expanded.has(path) || autoExpand.has(path));
    const limit = limits[path] ?? MAX_CHILDREN_PER_CHUNK;
    const visibleEntries = open ? entries.slice(0, limit) : [];
    const remaining = open ? Math.max(0, count - visibleEntries.length) : 0;

    return (
      <div className="proxy-jtree-branch">
        <div
          className={`proxy-jtree-node is-container ${isMatched ? "is-hit" : ""}`}
          style={{ paddingLeft: depth * 14 }}
          onClick={() => {
            if (!isEmpty) onToggle(path, open);
          }}
        >
          {isEmpty ? (
            <span className="proxy-jtree-spacer" aria-hidden="true" />
          ) : (
            <button
              type="button"
              className="proxy-jtree-toggle"
              aria-expanded={open}
              aria-label={label ?? path}
              onClick={(e) => {
                e.stopPropagation();
                onToggle(path, open);
              }}
            >
              {open ? (
                <ChevronDown size={12} strokeWidth={1.6} aria-hidden="true" />
              ) : (
                <ChevronRight size={12} strokeWidth={1.6} aria-hidden="true" />
              )}
            </button>
          )}
          {label !== null && (
            <>
              <span className="proxy-jtree-key">
                &quot;{highlightInlineText(label, needle)}&quot;
              </span>
              <span className="proxy-jtree-punct">: </span>
            </>
          )}
          <span className="proxy-jtree-punct">
            {isArray ? "[" : "{"}
            {!open && (
              <span className="proxy-jtree-badge">
                {count}
              </span>
            )}
            {(!open || isEmpty) && (isArray ? "]" : "}")}
          </span>
          {!isEmpty && open && (
            <span className="proxy-jtree-meta">{isArray ? `${count}` : `${count}`}</span>
          )}
          {rowActions}
        </div>

        {open && (
          <div className="proxy-jtree-children">
            {visibleEntries.map(([k, v, itemIsArray]) => {
              const childPath = appendJsonPath(path, k, itemIsArray);
              return (
                <JsonTreeNode
                  key={childPath}
                  label={itemIsArray ? String(k) : String(k)}
                  value={v}
                  path={childPath}
                  depth={depth + 1}
                  expanded={expanded}
                  autoExpand={autoExpand}
                  matchedPaths={matchedPaths}
                  needle={needle}
                  limits={limits}
                  onToggle={onToggle}
                  onShowMore={onShowMore}
                  onCopy={onCopy}
                  t={t}
                />
              );
            })}
            {remaining > 0 && (
              <button
                type="button"
                className="proxy-jtree-more mono"
                style={{ marginLeft: (depth + 1) * 14 + 16 }}
                onClick={() => onShowMore(path, limit + MAX_CHILDREN_PER_CHUNK)}
              >
                {t.proxyBodyShowMoreItems(remaining)}
              </button>
            )}
            <div
              className="proxy-jtree-node proxy-jtree-punct"
              style={{ paddingLeft: depth * 14 + 16 }}
            >
              {isArray ? "]" : "}"}
            </div>
          </div>
        )}
      </div>
    );
  }
);

JsonTreeNode.displayName = "JsonTreeNode";

/** 可折叠 JSON 树形查看器。 */
export const JsonTreeView: React.FC<JsonTreeViewProps> = ({
  data,
  searchQuery,
  onCopy,
  t,
}) => {
  const [expanded, setExpanded] = useState<Set<string>>(() =>
    collectDefaultExpandedPaths(data)
  );
  const [limits, setLimits] = useState<Record<string, number>>({});
  const dataRef = React.useRef(data);

  // 数据引用变更（切换流或切换 unescape）时复位默认展开态
  React.useEffect(() => {
    if (dataRef.current !== data) {
      dataRef.current = data;
      setExpanded(collectDefaultExpandedPaths(data));
      setLimits({});
    }
  }, [data]);

  const needle = searchQuery.trim().toLowerCase();
  const searchIndex = useMemo(
    () => buildSearchIndex(data, searchQuery),
    [data, searchQuery]
  );

  const rootSummary = Array.isArray(data)
    ? `[${data.length}]`
    : typeof data === "object" && data !== null
      ? `{${Object.keys(data as Record<string, unknown>).length}}`
      : "";

  const handleToggle = React.useCallback((path: string, isCurrentlyOpen: boolean) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (isCurrentlyOpen) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  }, []);

  const handleShowMore = React.useCallback((path: string, nextLimit: number) => {
    setLimits((prev) => ({ ...prev, [path]: nextLimit }));
  }, []);

  return (
    <div className="proxy-jtree mono">
      <div className="proxy-jtree-bar">
        <span className="proxy-muted">{rootSummary}</span>
        {needle && (
          <span className="proxy-body-search-count">
            {searchIndex.matchCount}
          </span>
        )}
        <div className="proxy-jtree-bar-actions">
          <button
            type="button"
            className="ij-btn proxy-mini-toggle"
            onClick={() => setExpanded(collectAllContainerPaths(data))}
          >
            <ChevronsUpDown size={11} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyBodyTreeExpandAll}</span>
          </button>
          <button
            type="button"
            className="ij-btn proxy-mini-toggle"
            onClick={() => setExpanded(new Set(["$"]))}
          >
            <ChevronsDownUp size={11} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyBodyTreeCollapseAll}</span>
          </button>
        </div>
      </div>

      <div className="proxy-jtree-scroll">
        <JsonTreeNode
          label={null}
          value={data}
          path="$"
          depth={0}
          expanded={expanded}
          autoExpand={searchIndex.autoExpandPaths}
          matchedPaths={searchIndex.matchedPaths}
          needle={needle}
          limits={limits}
          onToggle={handleToggle}
          onShowMore={handleShowMore}
          onCopy={onCopy}
          t={t}
        />
      </div>
    </div>
  );
};
