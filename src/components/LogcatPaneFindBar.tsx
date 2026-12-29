/**
 * @file 日志窗格内联页内查找栏组件（LogcatPaneFindBar）
 * 支持关键词/正则/大小写匹配、命中上下跳转、将查找词一键转为过滤条件与 Esc 关闭。
 */
import React from "react";
import { ChevronDown, ChevronUp, Filter, X } from "lucide-react";
import type { I18nMessages } from "../i18n";
import type { PaneState } from "../types";
import { appendAndCondition, quoteQueryValue } from "../utils/querySyntax";

/** LogcatPaneFindBar 组件属性 */
export interface LogcatPaneFindBarProps {
  t: I18nMessages;
  findInputRef: React.RefObject<HTMLInputElement | null>;
  findQuery: string;
  findCaseSensitive: boolean;
  findRegex: boolean;
  paneQuery: string;
  paneCaseSensitive: boolean;
  findHitsCount: number;
  activeFindPos: number;
  findError: string | null;
  jumpFindHit: (delta: -1 | 1) => void;
  onUpdatePane: (patch: Partial<PaneState>) => void;
  onApplyAndRecordQuery: (nextQuery: string) => void;
  /** 关闭查找栏并将焦点归还给日志视口（缺省仅置 `findOpen: false`） */
  onCloseFind?: () => void;
}

/** 渲染单窗格内联页内查找条（Cmd+F）。 */
export const LogcatPaneFindBar: React.FC<LogcatPaneFindBarProps> = ({
  t,
  findInputRef,
  findQuery,
  findCaseSensitive,
  findRegex,
  paneQuery,
  paneCaseSensitive,
  findHitsCount,
  activeFindPos,
  findError,
  jumpFindHit,
  onUpdatePane,
  onApplyAndRecordQuery,
  onCloseFind,
}) => {
  const closeFind = () => {
    if (onCloseFind) onCloseFind();
    else onUpdatePane({ findOpen: false });
  };
  return (
  <div className="find-bar">
    <input
      ref={findInputRef}
      className={`find-input mono ${findError ? "has-error" : ""}`}
      title={findError || undefined}
      placeholder={t.findPlaceholder}
      aria-label={t.findPlaceholder}
      value={findQuery}
      onChange={(e) => onUpdatePane({ findQuery: e.target.value })}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") {
          e.preventDefault();
          jumpFindHit(e.shiftKey ? -1 : 1);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          closeFind();
        }
      }}
    />
    <span style={{ fontSize: 11.5, color: "var(--text-secondary)", minWidth: 52 }}>
      {findQuery.trim().length > 0
        ? findHitsCount > 0
          ? `${activeFindPos + 1}/${findHitsCount}`
          : t.findZeroResults
        : ""}
    </span>
    <button
      type="button"
      className="icon-btn"
      title={t.prevMatch}
      aria-label={t.prevMatch}
      disabled={findHitsCount === 0}
      onClick={() => jumpFindHit(-1)}
    >
      <ChevronUp size={14} aria-hidden="true" />
    </button>
    <button
      type="button"
      className="icon-btn"
      title={t.nextMatch}
      aria-label={t.nextMatch}
      disabled={findHitsCount === 0}
      onClick={() => jumpFindHit(1)}
    >
      <ChevronDown size={14} aria-hidden="true" />
    </button>
    <button
      type="button"
      className={`icon-btn ${findCaseSensitive ? "active" : ""}`}
      title={t.matchCaseTip}
      aria-label={t.matchCaseTip}
      aria-pressed={findCaseSensitive}
      style={{ fontSize: 11, fontWeight: 700 }}
      onClick={() => onUpdatePane({ findCaseSensitive: !findCaseSensitive })}
    >
      Aa
    </button>
    <button
      type="button"
      className={`icon-btn ${findRegex ? "active" : ""}`}
      title={t.findRegexTip}
      aria-label={t.findRegexTip}
      aria-pressed={findRegex}
      style={{ fontSize: 11, fontWeight: 700 }}
      onClick={() => onUpdatePane({ findRegex: !findRegex })}
    >
      .*
    </button>
    <button
      type="button"
      className="icon-btn"
      title={t.findConvertToFilterTip}
      aria-label={t.findConvertToFilterTip}
      disabled={!findQuery.trim() || Boolean(findError)}
      onClick={() => {
        const q = findQuery.trim();
        if (!q || findError) return;
        const term = findRegex
          ? `line~:${quoteQueryValue(q, true)}`
          : `line:${quoteQueryValue(q)}`;
        const next = appendAndCondition(paneQuery, term);
        if (findCaseSensitive && !paneCaseSensitive) {
          onUpdatePane({ caseSensitive: true, findOpen: false });
        } else {
          onUpdatePane({ findOpen: false });
        }
        onApplyAndRecordQuery(next);
      }}
    >
      <Filter size={13} strokeWidth={1.5} aria-hidden="true" />
    </button>
    <button
      type="button"
      className="icon-btn"
      style={{ marginLeft: "auto" }}
      title={t.closeFindTip}
      aria-label={t.closeFindTip}
      onClick={closeFind}
    >
      <X size={14} aria-hidden="true" />
    </button>
  </div>
  );
};
