import React, { useEffect, useMemo, useRef, useState } from "react";
import { Star, X } from "lucide-react";
import {
  AutocompleteSuggestions,
  FilterHistoryItem,
  PackageAliases,
} from "../types";
import { I18nMessages } from "../i18n";
import {
  AutocompleteItem,
  computeAutocomplete,
  tokenizeQueryForHighlight,
} from "../utils/querySyntax";
import { FilterFunnelIcon } from "./Icons";

interface QueryBarProps {
  t: I18nMessages;
  query: string;
  onChangeQuery: (q: string) => void;
  caseSensitive: boolean;
  onToggleCaseSensitive: () => void;
  queryError?: string | null;
  filteredCount: number;
  aliases: PackageAliases;
  suggestions: AutocompleteSuggestions;
  history: FilterHistoryItem[];
  onSaveHistory: (query: string, toggleStar?: boolean) => void;
  onToggleStarHistory: (id: string) => void;
  onDeleteHistory: (id: string) => void;
  onOpenAliasesModal: () => void;
}

export const QueryBar: React.FC<QueryBarProps> = ({
  t,
  query,
  onChangeQuery,
  caseSensitive,
  onToggleCaseSensitive,
  queryError,
  filteredCount,
  aliases,
  suggestions,
  history,
  onSaveHistory,
  onToggleStarHistory,
  onDeleteHistory,
  onOpenAliasesModal,
}) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const [cursorPos, setCursorPos] = useState(0);
  const [showAuto, setShowAuto] = useState(false);
  const [autoIndex, setAutoIndex] = useState(0);
  const [showHistory, setShowHistory] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const tokens = useMemo(
    () => tokenizeQueryForHighlight(query, aliases),
    [query, aliases]
  );

  const autoItems: AutocompleteItem[] = useMemo(() => {
    if (!showAuto) return [];
    return computeAutocomplete(query, cursorPos, suggestions, aliases, t);
  }, [showAuto, query, cursorPos, suggestions, aliases, t]);

  useEffect(() => {
    setAutoIndex(0);
  }, [autoItems.length, query]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setShowAuto(false);
        setShowHistory(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  const isStarred = useMemo(
    () => history.some((h) => h.query === query.trim() && h.starred),
    [history, query]
  );

  const applyAutocomplete = (item: AutocompleteItem) => {
    const next =
      query.slice(0, item.replaceStart) +
      item.insertText +
      (item.insertText.endsWith(":") ? "" : " ") +
      query.slice(item.replaceEnd);
    const nextCursor =
      item.replaceStart +
      item.insertText.length +
      (item.insertText.endsWith(":") ? 0 : 1);
    onChangeQuery(next);
    setCursorPos(nextCursor);
    requestAnimationFrame(() => {
      if (inputRef.current) {
        inputRef.current.focus();
        inputRef.current.setSelectionRange(nextCursor, nextCursor);
      }
      if (item.insertText.endsWith(":")) {
        setShowAuto(true);
      } else {
        setShowAuto(false);
      }
    });
  };

  const syncScroll = () => {
    if (inputRef.current && highlightRef.current) {
      highlightRef.current.scrollLeft = inputRef.current.scrollLeft;
    }
  };

  const sortedHistory = useMemo(() => {
    return [...history].sort((a, b) => {
      if (a.starred !== b.starred) return a.starred ? -1 : 1;
      return b.lastUsedAt - a.lastUsedAt;
    });
  }, [history]);

  return (
    <div
      ref={containerRef}
      className={`query-bar-outer ${queryError ? "has-error" : ""}`}
      title={queryError || undefined}
    >
      {/* Filter History & Favorites Button */}
      <button
        className={`icon-btn ${showHistory ? "active" : ""}`}
        title={t.filterHistoryTitle}
        onClick={() => {
          setShowHistory((v) => !v);
          setShowAuto(false);
        }}
      >
        <FilterFunnelIcon size={14} />
      </button>

      {/* Syntax Highlighted Query Input */}
      <div className="query-editor-wrap">
        <div ref={highlightRef} className="query-highlight-layer">
          {tokens.map((t, i) => (
            <span key={i} className={`syn-${t.kind}`}>
              {t.text}
            </span>
          ))}
        </div>
        <input
          ref={inputRef}
          className="query-input-real"
          value={query}
          spellCheck={false}
          autoComplete="off"
          placeholder={t.queryPlaceholder}
          onChange={(e) => {
            onChangeQuery(e.target.value);
            setCursorPos(e.target.selectionStart ?? e.target.value.length);
            setShowAuto(true);
            setShowHistory(false);
          }}
          onScroll={syncScroll}
          onClick={(e) => {
            setCursorPos(e.currentTarget.selectionStart ?? query.length);
          }}
          onKeyUp={(e) => {
            setCursorPos(e.currentTarget.selectionStart ?? query.length);
            syncScroll();
          }}
          onKeyDown={(e) => {
            if (e.ctrlKey && e.code === "Space") {
              e.preventDefault();
              setCursorPos(e.currentTarget.selectionStart ?? query.length);
              setShowAuto(true);
              return;
            }
            if (showAuto && autoItems.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setAutoIndex((i) => (i + 1) % autoItems.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setAutoIndex((i) => (i - 1 + autoItems.length) % autoItems.length);
                return;
              }
              if (e.key === "Tab" || e.key === "Enter") {
                e.preventDefault();
                applyAutocomplete(autoItems[autoIndex]);
                return;
              }
              if (e.key === "Escape") {
                setShowAuto(false);
                return;
              }
            } else if (e.key === "Enter" && query.trim()) {
              onSaveHistory(query.trim(), false);
            }
          }}
        />
      </div>

      {/* Match Count */}
      <span className="query-count-badge" title={t.filteredLinesTip}>
        {filteredCount.toLocaleString()}
      </span>

      {/* Match Case (Aa) */}
      <button
        className={`icon-btn ${caseSensitive ? "active" : ""}`}
        title={t.matchCaseTip}
        onClick={onToggleCaseSensitive}
        style={{ fontSize: 11, fontWeight: 700, width: 24 }}
      >
        Aa
      </button>

      {/* Star / Save to Favorites */}
      <button
        className={`icon-btn ${isStarred ? "active" : ""}`}
        title={isStarred ? t.savedFavTip : t.saveFavTip}
        disabled={!query.trim()}
        onClick={() => query.trim() && onSaveHistory(query.trim(), true)}
      >
        <Star size={13} fill={isStarred ? "currentColor" : "none"} />
      </button>

      {/* Clear Query */}
      {query && (
        <button
          className="icon-btn"
          title={t.clearFilterTip}
          onClick={() => {
            onChangeQuery("");
            inputRef.current?.focus();
          }}
        >
          <X size={13} />
        </button>
      )}

      {/* Autocomplete Popup */}
      {showAuto && autoItems.length > 0 && (
        <div
          className="popup-menu"
          style={{
            position: "absolute",
            top: 30,
            left: 26,
            right: 40,
            maxHeight: 280,
          }}
        >
          {autoItems.map((item, idx) => (
            <div
              key={`${item.kind}-${item.label}-${idx}`}
              className={`popup-item ${idx === autoIndex ? "highlighted" : ""}`}
              onMouseDown={(e) => {
                e.preventDefault();
                applyAutocomplete(item);
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <span
                  style={{
                    fontSize: 10,
                    padding: "1px 4px",
                    borderRadius: 3,
                    background: "var(--bg-pill)",
                    color:
                      item.kind === "alias"
                        ? "var(--syn-alias)"
                        : item.kind === "key"
                        ? "var(--syn-key)"
                        : "var(--text-secondary)",
                    fontWeight: 600,
                    textTransform: "uppercase",
                  }}
                >
                  {item.kind}
                </span>
                <span className="mono" style={{ fontSize: 12 }}>
                  {item.label}
                </span>
              </div>
              <span className="popup-item-sub">{item.detail}</span>
            </div>
          ))}
          <div className="popup-divider" />
          <div
            className="popup-item"
            onMouseDown={(e) => {
              e.preventDefault();
              setShowAuto(false);
              onOpenAliasesModal();
            }}
          >
            <span style={{ color: "var(--accent)", fontWeight: 500 }}>
              {t.configureAliasesMenu}
            </span>
          </div>
        </div>
      )}

      {/* History & Favorites Dropdown */}
      {showHistory && (
        <div
          className="popup-menu"
          style={{
            position: "absolute",
            top: 30,
            left: 0,
            width: 440,
            maxWidth: "90vw",
          }}
        >
          <div
            style={{
              padding: "4px 8px",
              fontSize: 11,
              fontWeight: 600,
              color: "var(--text-secondary)",
              display: "flex",
              justifyContent: "space-between",
            }}
          >
            <span>{t.historyHeaderTitle}</span>
            <span>{t.historyClickHint}</span>
          </div>
          <div className="popup-divider" />
          {sortedHistory.length === 0 ? (
            <div style={{ padding: "10px 8px", color: "var(--text-muted)", fontSize: 12 }}>
              {t.historyEmpty}
            </div>
          ) : (
            sortedHistory.map((item) => (
              <div
                key={item.id}
                className="popup-item"
                onClick={() => {
                  onChangeQuery(item.query);
                  setShowHistory(false);
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
                  {item.name && (
                    <span style={{ fontWeight: 600, color: "var(--syn-name)", fontSize: 12 }}>
                      {item.name}
                    </span>
                  )}
                  <span
                    className="mono"
                    style={{
                      fontSize: 11.5,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {item.query}
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
                  <button
                    className={`icon-btn ${item.starred ? "active" : ""}`}
                    title={t.toggleFavTip}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleStarHistory(item.id);
                    }}
                  >
                    <Star size={12} fill={item.starred ? "currentColor" : "none"} />
                  </button>
                  <button
                    className="icon-btn"
                    title={t.removeTip}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteHistory(item.id);
                    }}
                  >
                    <X size={12} />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};
