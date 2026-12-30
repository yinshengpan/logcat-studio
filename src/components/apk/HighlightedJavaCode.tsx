/**
 * @file 轻量 Java 语法高亮与虚拟滚动代码视图（HighlightedJavaCode）
 * 支持：
 * - 超过 1,500 行时自动启用固定行高虚拟滚动（开启软换行时自动退化为弹性高度）；
 * - 软换行开关、连续 `import` 区块折叠与行号点击高亮。
 */
import React, { useEffect, useMemo, useState } from "react";
import { tokenizeJavaLine } from "../../utils/crashSymbol";
import { IS_MAC } from "../../utils/hostPlatform";

/** 虚拟滚动固定行高（px） */
export const CODE_LINE_HEIGHT = 19;
/** 超过该行数自动切换为固定行高虚拟滚动 */
export const VIRTUAL_CODE_THRESHOLD = 1500;
const VIRTUAL_CODE_OVERSCAN = 40;
/** 触发 `import` 区块折叠的最少连续行数 */
const MIN_COLLAPSE_IMPORTS = 3;

/** 代码行预处理条目（同时缓存小写文本以加速搜索命中判断） */
export interface CodeLineEntry {
  raw: string;
  lower: string;
}

/** 按行切分源码并去除单个末尾换行，避免代码视图多出一条空白尾行。 */
export function splitCodeLines(code: string): string[] {
  if (!code) return [];
  const normalized = code.endsWith("\n") ? code.slice(0, -1) : code;
  return normalized.split(/\r?\n/);
}

/** 缩短 Java 类型名（保留数组后缀 `[]`），避免结构面板中长包名挤压签名。 */
export function shortenJavaType(typeName: string): string {
  const bracketIdx = typeName.indexOf("[");
  const base = bracketIdx >= 0 ? typeName.slice(0, bracketIdx) : typeName;
  const dims = bracketIdx >= 0 ? typeName.slice(bracketIdx) : "";
  const dotIdx = base.lastIndexOf(".");
  return `${dotIdx >= 0 ? base.slice(dotIdx + 1) : base}${dims}`;
}

/** 计算源码顶部首个连续 `import ` 区块范围（忽略中间空行）；不足阈值返回 `null`。 */
export function findImportBlockRange(
  lines: CodeLineEntry[]
): { start: number; end: number; count: number } | null {
  let start = -1;
  let end = -1;
  let count = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].raw.trim();
    if (trimmed.startsWith("import ")) {
      if (start < 0) start = i;
      end = i;
      count += 1;
      continue;
    }
    if (trimmed.length === 0) {
      continue;
    }
    if (start >= 0) {
      break;
    }
    if (!trimmed.startsWith("package ") && !trimmed.startsWith("//") && !trimmed.startsWith("/*") && !trimmed.startsWith("*")) {
      break;
    }
  }
  if (count < MIN_COLLAPSE_IMPORTS || start < 0 || end < start) {
    return null;
  }
  return { start, end, count };
}

type DisplayRow =
  | { kind: "code"; lineIdx: number }
  | { kind: "imports-fold"; startIdx: number; endIdx: number; count: number };

const IMPORT_STMT_RE = /^(\s*import\s+)([a-zA-Z_][\w$]*(?:\.[a-zA-Z_][\w$]*)+)(\s*;.*)$/;
const IDENT_SPLIT_RE = /(\b[A-Z_][A-Za-z0-9_$]*\b)/g;

/** 从源码顶部 `import` 语句构建 `简单类名 -> 全限定类名` 映射（忽略通配与 static 导入）。 */
export function buildImportClassMap(lines: CodeLineEntry[]): Map<string, string> {
  const map = new Map<string, string>();
  for (let i = 0; i < Math.min(lines.length, 400); i += 1) {
    const m = IMPORT_STMT_RE.exec(lines[i].raw);
    if (!m) continue;
    const fqcn = m[2];
    const simple = fqcn.slice(fqcn.lastIndexOf(".") + 1);
    if (simple && !map.has(simple)) {
      map.set(simple, fqcn);
    }
  }
  return map;
}

export interface HighlightedJavaCodeProps {
  lines: CodeLineEntry[];
  findQuery: string;
  activeLine: number;
  highlightLine?: number;
  wordWrap?: boolean;
  collapseImports?: boolean;
  collapsedFoldLabel?: (count: number) => string;
  onToggleImports?: () => void;
  onLineNumberClick?: (lineIdx: number) => void;
  onJumpToClass?: (className: string) => void;
  containerRef: React.RefObject<HTMLPreElement | null>;
}

/** 单行带轻量语法高亮的 Java 代码视图（支持虚拟滚动、软换行、import 折叠、行号点击高亮与 import/类名跳转）。 */
export const HighlightedJavaCode: React.FC<HighlightedJavaCodeProps> = React.memo(
  ({
    lines,
    findQuery,
    activeLine,
    highlightLine = -1,
    wordWrap = false,
    collapseImports = false,
    collapsedFoldLabel,
    onToggleImports,
    onLineNumberClick,
    onJumpToClass,
    containerRef,
  }) => {
    const q = findQuery.trim().toLowerCase();
    const importClassMap = useMemo(
      () => (onJumpToClass ? buildImportClassMap(lines) : new Map<string, string>()),
      [lines, onJumpToClass]
    );

    // 当存在搜索命中位于 import 区块内时自动保持展开，避免隐藏搜索命中行
    const importBlock = useMemo(() => findImportBlockRange(lines), [lines]);
    const shouldFoldImports = useMemo(() => {
      if (!collapseImports || !importBlock) return false;
      if (q) {
        for (let i = importBlock.start; i <= importBlock.end; i += 1) {
          if (lines[i].lower.includes(q)) return false;
        }
      }
      if (highlightLine >= importBlock.start && highlightLine <= importBlock.end) {
        return false;
      }
      return true;
    }, [collapseImports, highlightLine, importBlock, lines, q]);

    const displayRows = useMemo<DisplayRow[]>(() => {
      if (!shouldFoldImports || !importBlock) {
        return lines.map((_, lineIdx) => ({ kind: "code", lineIdx }));
      }
      const rows: DisplayRow[] = [];
      for (let i = 0; i < importBlock.start; i += 1) {
        rows.push({ kind: "code", lineIdx: i });
      }
      rows.push({
        kind: "imports-fold",
        startIdx: importBlock.start,
        endIdx: importBlock.end,
        count: importBlock.count,
      });
      for (let i = importBlock.end + 1; i < lines.length; i += 1) {
        rows.push({ kind: "code", lineIdx: i });
      }
      return rows;
    }, [importBlock, lines, shouldFoldImports]);

    const virtualized = !wordWrap && displayRows.length > VIRTUAL_CODE_THRESHOLD;
    const [viewport, setViewport] = useState({ scrollTop: 0, height: 600 });

    useEffect(() => {
      if (!virtualized) return;
      const host = containerRef.current?.parentElement;
      if (!host) return;
      const update = () => {
        setViewport({ scrollTop: host.scrollTop, height: host.clientHeight || 600 });
      };
      update();
      host.addEventListener("scroll", update, { passive: true });
      const ro = new ResizeObserver(update);
      ro.observe(host);
      return () => {
        host.removeEventListener("scroll", update);
        ro.disconnect();
      };
    }, [virtualized, containerRef, displayRows.length]);

    const startIdx = virtualized
      ? Math.max(0, Math.floor(viewport.scrollTop / CODE_LINE_HEIGHT) - VIRTUAL_CODE_OVERSCAN)
      : 0;
    const endIdx = virtualized
      ? Math.min(
          displayRows.length,
          Math.ceil((viewport.scrollTop + viewport.height) / CODE_LINE_HEIGHT) +
            VIRTUAL_CODE_OVERSCAN
        )
      : displayRows.length;

    const visibleSlice = useMemo(
      () =>
        displayRows.slice(startIdx, endIdx).map((row) => {
          if (row.kind === "imports-fold") {
            return { row, lower: "", tokens: [] as ReturnType<typeof tokenizeJavaLine> };
          }
          const entry = lines[row.lineIdx];
          return { row, lower: entry.lower, tokens: tokenizeJavaLine(entry.raw) };
        }),
      [displayRows, endIdx, lines, startIdx]
    );

    const topSpacer = virtualized ? startIdx * CODE_LINE_HEIGHT : 0;
    const bottomSpacer = virtualized
      ? Math.max(0, (displayRows.length - endIdx) * CODE_LINE_HEIGHT)
      : 0;

    return (
      <pre ref={containerRef} className={`apk-code-pre mono ${wordWrap ? "is-wrap" : ""}`}>
        {topSpacer > 0 && <div style={{ height: topSpacer }} aria-hidden="true" />}
        {visibleSlice.map(({ row, lower, tokens }) => {
          if (row.kind === "imports-fold") {
            return (
              <div
                key={`fold-${row.startIdx}`}
                data-line={row.startIdx}
                className="apk-code-line is-fold"
              >
                <span className="apk-line-no">{row.startIdx + 1}</span>
                <button
                  type="button"
                  className="apk-imports-fold-btn mono"
                  onClick={onToggleImports}
                >
                  {collapsedFoldLabel
                    ? collapsedFoldLabel(row.count)
                    : `import ... (${row.count} lines)`}
                </button>
              </div>
            );
          }
          const idx = row.lineIdx;
          const hit = Boolean(q) && lower.includes(q);
          const isCurrent = hit && idx === activeLine;
          const isSelected = idx === highlightLine;
          return (
            <div
              key={idx}
              data-line={idx}
              className={`apk-code-line ${wordWrap ? "is-wrap" : ""} ${hit ? "hit" : ""} ${isCurrent ? "active-hit" : ""} ${isSelected ? "is-selected" : ""}`}
            >
              {onLineNumberClick ? (
                <button
                  type="button"
                  className="apk-line-no is-clickable"
                  aria-label={`Line ${idx + 1}`}
                  onClick={() => onLineNumberClick(idx)}
                >
                  {idx + 1}
                </button>
              ) : (
                <span className="apk-line-no">{idx + 1}</span>
              )}
              <span className="apk-line-text">
                {(() => {
                  const rawLine = lines[idx]?.raw ?? "";
                  const importMatch = onJumpToClass ? IMPORT_STMT_RE.exec(rawLine) : null;
                  if (importMatch && onJumpToClass) {
                    const [, prefix, fqcn, suffix] = importMatch;
                    return (
                      <>
                        <span className="java-kw">{prefix}</span>
                        <button
                          type="button"
                          className="apk-import-link mono"
                          title={fqcn}
                          onClick={() => onJumpToClass(fqcn)}
                        >
                          {fqcn}
                        </button>
                        <span>{suffix}</span>
                      </>
                    );
                  }
                  if (tokens.length === 0) return " ";
                  return tokens.map((tok, ti) => {
                    if (tok.kind === "plain" && onJumpToClass && importClassMap.size > 0) {
                      const parts = tok.text.split(IDENT_SPLIT_RE);
                      if (parts.length > 1) {
                        return (
                          <React.Fragment key={ti}>
                            {parts.map((part, pi) => {
                              const target = importClassMap.get(part);
                              if (!target) return part;
                              return (
                                <span
                                  key={pi}
                                  className="apk-class-ref"
                                  title={`${target} (Cmd/Ctrl+Click)`}
                                  onClick={(ev) => {
                                    const mod = IS_MAC
                                      ? ev.metaKey && !ev.ctrlKey
                                      : ev.ctrlKey && !ev.metaKey;
                                    if (mod && !ev.altKey) {
                                      ev.preventDefault();
                                      onJumpToClass(target);
                                    }
                                  }}
                                >
                                  {part}
                                </span>
                              );
                            })}
                          </React.Fragment>
                        );
                      }
                    }
                    return (
                      <span
                        key={ti}
                        className={tok.kind === "plain" ? undefined : `java-${tok.kind}`}
                      >
                        {tok.text}
                      </span>
                    );
                  });
                })()}
              </span>
            </div>
          );
        })}
        {bottomSpacer > 0 && <div style={{ height: bottomSpacer }} aria-hidden="true" />}
      </pre>
    );
  }
);
