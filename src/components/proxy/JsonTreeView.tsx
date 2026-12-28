/**
 * @file 可折叠 JSON 树形查看器（JsonTreeView）
 * 支持节点展开/折叠、一键全展/全收、超过 150 子项分片展开、搜索自动展开与关键词高亮、
 * 搜索态下手动折叠覆盖以及悬停复制节点值或标准 JSONPath。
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
import { highlightInlineText } from "../JsonCodeView";
import {
  appendJsonPath,
  buildSearchIndex,
  collectAllContainerPaths,
  collectDefaultExpandedPaths,
  isTreeNodeOpen,
  MAX_CHILDREN_PER_CHUNK,
  resolveVisibleChildCount,
} from "./jsonTreeHelpers";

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

interface TreeNodeProps {
  label: string | null;
  isArrayItem?: boolean;
  value: unknown;
  path: string;
  depth: number;
  expanded: Set<string>;
  autoExpand: Set<string>;
  searchCollapsed: Set<string>;
  matchedPaths: Set<string>;
  minVisibleCount: Map<string, number>;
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
    isArrayItem = false,
    value,
    path,
    depth,
    expanded,
    autoExpand,
    searchCollapsed,
    matchedPaths,
    minVisibleCount,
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

    const renderLabel = () => {
      if (label === null) return null;
      if (isArrayItem) {
        return (
          <>
            <span className="proxy-jtree-num">{label}</span>
            <span className="proxy-jtree-punct">: </span>
          </>
        );
      }
      return (
        <>
          <span className="proxy-jtree-key">
            &quot;{highlightInlineText(label, needle)}&quot;
          </span>
          <span className="proxy-jtree-punct">: </span>
        </>
      );
    };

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
          {renderLabel()}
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
    const open = isTreeNodeOpen(path, isEmpty, expanded, autoExpand, searchCollapsed);
    const limit = resolveVisibleChildCount(path, limits, minVisibleCount);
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
          {renderLabel()}
          <span className="proxy-jtree-punct">
            {isArray ? "[" : "{"}
            {!open && <span className="proxy-jtree-badge">{count}</span>}
            {(!open || isEmpty) && (isArray ? "]" : "}")}
          </span>
          {!isEmpty && open && <span className="proxy-jtree-meta">{`${count}`}</span>}
          {rowActions}
        </div>

        {open && (
          <div className="proxy-jtree-children">
            {visibleEntries.map(([k, v, itemIsArray]) => {
              const childPath = appendJsonPath(path, k, itemIsArray);
              return (
                <JsonTreeNode
                  key={childPath}
                  label={String(k)}
                  isArrayItem={itemIsArray}
                  value={v}
                  path={childPath}
                  depth={depth + 1}
                  expanded={expanded}
                  autoExpand={autoExpand}
                  searchCollapsed={searchCollapsed}
                  matchedPaths={matchedPaths}
                  minVisibleCount={minVisibleCount}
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
  const [searchCollapsed, setSearchCollapsed] = useState<Set<string>>(() => new Set());
  const [limits, setLimits] = useState<Record<string, number>>({});
  const dataRef = React.useRef(data);

  // 数据引用变更（切换流或切换 unescape）时复位默认展开态
  React.useEffect(() => {
    if (dataRef.current !== data) {
      dataRef.current = data;
      setExpanded(collectDefaultExpandedPaths(data));
      setSearchCollapsed(new Set());
      setLimits({});
    }
  }, [data]);

  const needle = searchQuery.trim().toLowerCase();
  const prevNeedleRef = React.useRef(needle);
  React.useEffect(() => {
    if (prevNeedleRef.current !== needle) {
      prevNeedleRef.current = needle;
      setSearchCollapsed(new Set());
    }
  }, [needle]);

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
    if (isCurrentlyOpen) {
      setExpanded((prev) => {
        if (!prev.has(path)) return prev;
        const next = new Set(prev);
        next.delete(path);
        return next;
      });
      setSearchCollapsed((prev) => {
        if (prev.has(path)) return prev;
        const next = new Set(prev);
        next.add(path);
        return next;
      });
    } else {
      setExpanded((prev) => {
        if (prev.has(path)) return prev;
        const next = new Set(prev);
        next.add(path);
        return next;
      });
      setSearchCollapsed((prev) => {
        if (!prev.has(path)) return prev;
        const next = new Set(prev);
        next.delete(path);
        return next;
      });
    }
  }, []);

  const handleShowMore = React.useCallback((path: string, nextLimit: number) => {
    setLimits((prev) => ({ ...prev, [path]: nextLimit }));
  }, []);

  return (
    <div className="proxy-jtree mono">
      <div className="proxy-jtree-bar">
        <span className="proxy-muted">{rootSummary}</span>
        {needle && (
          <span className="proxy-body-search-count">{searchIndex.matchCount}</span>
        )}
        <div className="proxy-jtree-bar-actions">
          <button
            type="button"
            className="ij-btn proxy-mini-toggle"
            onClick={() => {
              setSearchCollapsed(new Set());
              setExpanded(collectAllContainerPaths(data));
            }}
          >
            <ChevronsUpDown size={11} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyBodyTreeExpandAll}</span>
          </button>
          <button
            type="button"
            className="ij-btn proxy-mini-toggle"
            onClick={() => {
              setExpanded(new Set(["$"]));
              const nextCollapsed = new Set<string>();
              for (const p of searchIndex.autoExpandPaths) {
                if (p !== "$") nextCollapsed.add(p);
              }
              setSearchCollapsed(nextCollapsed);
            }}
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
          searchCollapsed={searchCollapsed}
          matchedPaths={searchIndex.matchedPaths}
          minVisibleCount={searchIndex.minVisibleCount}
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
