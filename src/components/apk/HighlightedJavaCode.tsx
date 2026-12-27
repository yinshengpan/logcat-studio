/**
 * @file 轻量 Java 语法高亮与虚拟滚动代码视图（HighlightedJavaCode）
 * 超过 1,500 行时自动启用固定行高虚拟滚动，保障大型反编译类的流畅滚动与搜索定位。
 */
import React, { useEffect, useMemo, useState } from "react";
import { tokenizeJavaLine } from "../../utils/crashSymbol";

/** 虚拟滚动固定行高（px） */
export const CODE_LINE_HEIGHT = 19;
/** 超过该行数自动切换为固定行高虚拟滚动 */
export const VIRTUAL_CODE_THRESHOLD = 1500;
const VIRTUAL_CODE_OVERSCAN = 40;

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

export interface HighlightedJavaCodeProps {
  lines: CodeLineEntry[];
  findQuery: string;
  activeLine: number;
  containerRef: React.RefObject<HTMLPreElement | null>;
}

/** 单行带轻量语法高亮的 Java 代码视图（超过 1,500 行自动启用固定行高虚拟滚动）。 */
export const HighlightedJavaCode: React.FC<HighlightedJavaCodeProps> = React.memo(
  ({ lines, findQuery, activeLine, containerRef }) => {
    const virtualized = lines.length > VIRTUAL_CODE_THRESHOLD;
    const q = findQuery.trim().toLowerCase();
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
    }, [virtualized, containerRef, lines.length]);

    const startIdx = virtualized
      ? Math.max(0, Math.floor(viewport.scrollTop / CODE_LINE_HEIGHT) - VIRTUAL_CODE_OVERSCAN)
      : 0;
    const endIdx = virtualized
      ? Math.min(
          lines.length,
          Math.ceil((viewport.scrollTop + viewport.height) / CODE_LINE_HEIGHT) +
            VIRTUAL_CODE_OVERSCAN
        )
      : lines.length;

    const visibleSlice = useMemo(
      () =>
        lines.slice(startIdx, endIdx).map((entry, offset) => ({
          idx: startIdx + offset,
          lower: entry.lower,
          tokens: tokenizeJavaLine(entry.raw),
        })),
      [lines, startIdx, endIdx]
    );

    const topSpacer = virtualized ? startIdx * CODE_LINE_HEIGHT : 0;
    const bottomSpacer = virtualized ? Math.max(0, (lines.length - endIdx) * CODE_LINE_HEIGHT) : 0;

    return (
      <pre ref={containerRef} className="apk-code-pre mono">
        {topSpacer > 0 && <div style={{ height: topSpacer }} aria-hidden="true" />}
        {visibleSlice.map(({ idx, lower, tokens }) => {
          const hit = Boolean(q) && lower.includes(q);
          const isCurrent = hit && idx === activeLine;
          return (
            <div
              key={idx}
              data-line={idx}
              className={`apk-code-line ${hit ? "hit" : ""} ${isCurrent ? "active-hit" : ""}`}
            >
              <span className="apk-line-no">{idx + 1}</span>
              <span className="apk-line-text">
                {tokens.length === 0
                  ? " "
                  : tokens.map((tok, ti) => (
                      <span
                        key={ti}
                        className={tok.kind === "plain" ? undefined : `java-${tok.kind}`}
                      >
                        {tok.text}
                      </span>
                    ))}
              </span>
            </div>
          );
        })}
        {bottomSpacer > 0 && <div style={{ height: bottomSpacer }} aria-hidden="true" />}
      </pre>
    );
  }
);
