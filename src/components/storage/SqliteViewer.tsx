/**
 * @file 应用存储检查器 SQLite 只读快照检视组件
 * 聚合数据分页表格（列排序、关键字筛选、JSON 单元格预览、CSV/JSON 导出）、
 * 自定义只读 SQL 查询器（含单库历史快捷回填）以及表 Schema / DDL 视图。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Database,
  Download,
  Play,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { I18nMessages } from "../../i18n";
import { IS_MAC } from "../../utils/hostPlatform";
import type {
  SqliteCellValue,
  SqliteQueryResult,
  SqliteSnapshotInfo,
  StorageOpenSource,
} from "../../types";
import { copyText } from "../../utils/clipboard";
import { formatBytes, formatJsonSlice, type JsonPayloadSlice } from "../../utils/formatters";
import { SQL_TOKEN_CLASS, tokenizeSqlForHighlight } from "../../utils/sqlHighlight";
import {
  cellToPlainText,
  getStorageSourceKey,
  MAX_CELL_PREVIEW_CHARS,
  truncatePreviewText,
  type SqliteTab,
} from "../../utils/storageHelpers";
import { SqlGuideModal } from "./SqlGuideModal";

export interface SqliteViewerProps {
  t: I18nMessages;
  snapshot: SqliteSnapshotInfo;
  activeSqliteSource: StorageOpenSource | null;
  activeTable: string;
  activeTableMeta: SqliteSnapshotInfo["tables"][number] | null;
  sqliteTab: SqliteTab;
  onChangeSqliteTab: (tab: SqliteTab) => void;
  onRefreshSnapshot: () => void;
  // Data tab state
  tableFilter: string;
  appliedTableFilter: string;
  tableFilterInputRef: React.RefObject<HTMLInputElement | null>;
  onChangeTableFilter: (val: string) => void;
  onApplyTableFilter: (val: string) => void;
  tableResult: SqliteQueryResult | null;
  tableJsonSlices: (JsonPayloadSlice | null)[][];
  tableLoading: boolean;
  tableError: string | null;
  busyMsg: string | null;
  onRetryTable: () => void;
  orderBy: string | null;
  orderDir: "ASC" | "DESC";
  onToggleSort: (col: string) => void;
  pageSize: number;
  pageOffset: number;
  onChangePageSize: (size: number) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
  // SQL tab state
  sqlText: string;
  onChangeSqlText: (val: string) => void;
  sqlResult: SqliteQueryResult | null;
  sqlJsonSlices: (JsonPayloadSlice | null)[][];
  isRunningSql: boolean;
  onRunSql: () => void;
  sqlHistoryMap: Record<string, string[]>;
  onClearSqlHistory: (historyKey: string) => void;
  // Shared actions
  onExportResult: (result: SqliteQueryResult, format: "csv" | "json") => void;
  onOpenJsonModal: (formatted: string) => void;
  onOpenCellDetail: (detail: { label: string; value: string; truncated?: boolean }) => void;
  onCopiedToast: () => void;
}

/**
 * SQLite 只读快照主工作区（Data / SQL / Schema 三标签页）。
 */
export const SqliteViewer: React.FC<SqliteViewerProps> = ({
  t,
  snapshot,
  activeSqliteSource,
  activeTable,
  activeTableMeta,
  sqliteTab,
  onChangeSqliteTab,
  onRefreshSnapshot,
  tableFilter,
  appliedTableFilter,
  tableFilterInputRef,
  onChangeTableFilter,
  onApplyTableFilter,
  tableResult,
  tableJsonSlices,
  tableLoading,
  tableError,
  busyMsg,
  onRetryTable,
  orderBy,
  orderDir,
  onToggleSort,
  pageSize,
  pageOffset,
  onChangePageSize,
  onPrevPage,
  onNextPage,
  sqlText,
  onChangeSqlText,
  sqlResult,
  sqlJsonSlices,
  isRunningSql,
  onRunSql,
  sqlHistoryMap,
  onClearSqlHistory,
  onExportResult,
  onOpenJsonModal,
  onOpenCellDetail,
  onCopiedToast,
}) => {
  const [sqlGuideOpen, setSqlGuideOpen] = useState(false);
  const sqlTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const sqlHighlightRef = useRef<HTMLPreElement | null>(null);
  const sqlTokens = useMemo(() => tokenizeSqlForHighlight(sqlText), [sqlText]);

  const syncSqlScroll = useCallback(() => {
    const textarea = sqlTextareaRef.current;
    const highlight = sqlHighlightRef.current;
    if (!textarea || !highlight) return;
    highlight.scrollTop = textarea.scrollTop;
    highlight.scrollLeft = textarea.scrollLeft;
  }, []);

  useEffect(() => {
    if (sqliteTab === "sql") {
      syncSqlScroll();
    }
  }, [sqlText, sqliteTab, syncSqlScroll]);

  const totalPagesCount = tableResult ? Math.max(1, Math.ceil(tableResult.totalRows / pageSize)) : 1;
  const currentPageNum = Math.floor(pageOffset / pageSize) + 1;

  const renderCell = (cell: SqliteCellValue, jsonSlice: JsonPayloadSlice | null) => {
    if (cell.kind === "null") {
      return <span className="storage-cell-null">NULL</span>;
    }
    if (cell.kind === "integer" || cell.kind === "real") {
      return <span className="mono storage-cell-num">{String(cell.value)}</span>;
    }
    if (cell.kind === "blob") {
      return (
        <span className="storage-cell-blob mono" title={cell.value.hexPreview}>
          {t.storageBlobLabel(formatBytes(cell.value.size))}
        </span>
      );
    }
    const text = cell.value.text;
    const preview = truncatePreviewText(text);
    const isTruncated = cell.value.truncated || preview.clipped;
    return (
      <>
        {jsonSlice && (
          <button
            type="button"
            className="json-chip-btn"
            title={t.storageViewJsonTip}
            onClick={(e) => {
              e.stopPropagation();
              const formatted = formatJsonSlice(text, jsonSlice);
              if (formatted) onOpenJsonModal(formatted);
            }}
          >
            {"{JSON}"}
          </button>
        )}
        <span className="mono" title={text.length > 80 ? text.slice(0, 500) : undefined}>
          {preview.display}
        </span>
        {isTruncated && (
          <span
            className="storage-cell-null"
            style={{ marginLeft: 4, fontSize: 10.5 }}
            title={t.storageTruncatedHint}
          >
            [{t.storageTruncatedHint}]
          </span>
        )}
      </>
    );
  };

  const renderResultTable = (
    result: SqliteQueryResult,
    jsonSlices: (JsonPayloadSlice | null)[][],
    sortable: boolean
  ) => {
    if (result.columns.length === 0) {
      return <div className="storage-empty">{t.storageEmptyRows}</div>;
    }
    return (
      <div className="storage-table-wrap">
        <table className="storage-table">
          <thead>
            <tr>
              {result.columns.map((col, colIdx) => {
                const isSorted = sortable && orderBy === col;
                return (
                  <th
                    key={`${col}-${colIdx}`}
                    className={sortable ? "sortable" : undefined}
                    tabIndex={sortable ? 0 : undefined}
                    aria-sort={
                      sortable
                        ? isSorted
                          ? orderDir === "ASC"
                            ? "ascending"
                            : "descending"
                          : "none"
                        : undefined
                    }
                    onClick={sortable ? () => onToggleSort(col) : undefined}
                    onKeyDown={
                      sortable
                        ? (e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              onToggleSort(col);
                            }
                          }
                        : undefined
                    }
                  >
                    <span className="mono">{col}</span>
                    {isSorted ? (orderDir === "ASC" ? " ▲" : " ▼") : ""}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {result.rows.length === 0 ? (
              <tr>
                <td
                  colSpan={result.columns.length}
                  style={{ textAlign: "center", padding: 24, color: "var(--text-muted)" }}
                >
                  {t.storageEmptyRows}
                </td>
              </tr>
            ) : (
              result.rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {row.map((cell, cIdx) => (
                    <td
                      key={cIdx}
                      onClick={() => {
                        if (window.getSelection()?.toString()) return;
                        const plain = cellToPlainText(cell);
                        if (
                          cell.kind === "text" &&
                          (cell.value.truncated || cell.value.text.length > MAX_CELL_PREVIEW_CHARS)
                        ) {
                          onOpenCellDetail({
                            label: `${result.columns[cIdx] ?? `Col ${cIdx + 1}`} · #${rIdx + 1}`,
                            value: cell.value.text,
                            truncated: cell.value.truncated,
                          });
                        }
                        if (plain) {
                          void copyText(plain)
                            .then(onCopiedToast)
                            .catch(() => {});
                        }
                      }}
                    >
                      {renderCell(cell, jsonSlices[rIdx]?.[cIdx] ?? null)}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    );
  };

  const historyKey = getStorageSourceKey(activeSqliteSource);
  const historyItems = historyKey ? (sqlHistoryMap[historyKey] ?? []) : [];

  return (
    <>
      <div className="storage-main-header">
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <Database size={14} strokeWidth={1.6} aria-hidden="true" />
          <span className="mono" style={{ fontWeight: 600 }}>
            {snapshot.displayName}
            {activeTable ? ` / ${activeTable}` : ""}
          </span>
          {snapshot.hasWal && (
            <span
              className="storage-wal-badge"
              title={t.storageWalTip(formatBytes(snapshot.walSize))}
            >
              {t.storageWalBadge}
            </span>
          )}
          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
            SQLite {snapshot.sqliteVersion} · {formatBytes(snapshot.fileSize)}
          </span>
        </div>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <div className="storage-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={sqliteTab === "data"}
              className={`storage-tab-btn ${sqliteTab === "data" ? "active" : ""}`}
              onClick={() => onChangeSqliteTab("data")}
            >
              {t.storageTabData}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sqliteTab === "sql"}
              className={`storage-tab-btn ${sqliteTab === "sql" ? "active" : ""}`}
              onClick={() => onChangeSqliteTab("sql")}
            >
              {t.storageTabSql}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sqliteTab === "schema"}
              className={`storage-tab-btn ${sqliteTab === "schema" ? "active" : ""}`}
              onClick={() => onChangeSqliteTab("schema")}
            >
              {t.storageTabSchema}
            </button>
          </div>

          {activeSqliteSource && (
            <button
              type="button"
              className="icon-btn"
              title={t.storageRefreshSnapshot}
              aria-label={t.storageRefreshSnapshot}
              onClick={onRefreshSnapshot}
            >
              <RefreshCw size={13} strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {sqliteTab === "data" && (
        <>
          <div className="storage-subbar">
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <div className="tw-search-wrap" style={{ width: 230 }}>
                <Search size={13} strokeWidth={1.5} className="tw-search-icon" aria-hidden="true" />
                <input
                  ref={tableFilterInputRef}
                  className="ij-input tw-search-input"
                  aria-label={t.storageFilterAriaLabel}
                  placeholder={t.storageFilterPlaceholder}
                  value={tableFilter}
                  onChange={(e) => onChangeTableFilter(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") {
                      onApplyTableFilter(tableFilter);
                    } else if (e.key === "Escape" && (tableFilter || appliedTableFilter)) {
                      e.preventDefault();
                      e.stopPropagation();
                      onChangeTableFilter("");
                      onApplyTableFilter("");
                    }
                  }}
                />
                {(tableFilter || appliedTableFilter) && (
                  <button
                    type="button"
                    className="tw-search-clear"
                    title={t.storageClearFilterTip}
                    aria-label={t.storageClearFilterTip}
                    onClick={() => {
                      onChangeTableFilter("");
                      onApplyTableFilter("");
                      tableFilterInputRef.current?.focus();
                    }}
                  >
                    <X size={12} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                )}
              </div>
              <button
                type="button"
                className="ij-btn"
                title={t.storageSearchTip}
                aria-label={t.storageSearchTip}
                onClick={() => onApplyTableFilter(tableFilter)}
              >
                <Search size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>

            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              {tableResult && (
                <>
                  <button
                    type="button"
                    className="ij-btn"
                    onClick={() => onExportResult(tableResult, "csv")}
                  >
                    <Download size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.storageExportCsv}</span>
                  </button>
                  <button
                    type="button"
                    className="ij-btn"
                    onClick={() => onExportResult(tableResult, "json")}
                  >
                    <Download size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.storageExportJson}</span>
                  </button>
                </>
              )}
              <select
                className="ij-select"
                style={{ width: 70 }}
                aria-label={t.storagePageSizeAriaLabel}
                value={pageSize}
                onChange={(e) => onChangePageSize(Number(e.target.value))}
              >
                <option value={50}>50</option>
                <option value={100}>100</option>
                <option value={200}>200</option>
              </select>
              <button
                type="button"
                className="icon-btn"
                title={t.storagePrevPageTip}
                aria-label={t.storagePrevPageTip}
                disabled={pageOffset <= 0}
                onClick={onPrevPage}
              >
                <ChevronLeft size={14} strokeWidth={1.5} aria-hidden="true" />
              </button>
              <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                {currentPageNum} / {totalPagesCount}
              </span>
              <button
                type="button"
                className="icon-btn"
                title={t.storageNextPageTip}
                aria-label={t.storageNextPageTip}
                disabled={!tableResult || pageOffset + pageSize >= tableResult.totalRows}
                onClick={onNextPage}
              >
                <ChevronRight size={14} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>
          </div>
          {snapshot.tables.length === 0 ? (
            <div className="storage-empty">{t.storageTableNoTables}</div>
          ) : tableError ? (
            <div className="storage-empty" role="alert" style={{ gap: 10 }}>
              <span style={{ color: "var(--marker-error)" }}>{tableError}</span>
              <button type="button" className="ij-btn" onClick={onRetryTable}>
                <RefreshCw size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.storageRetryBtn}</span>
              </button>
            </div>
          ) : tableLoading || !tableResult ? (
            <div className="storage-empty">{busyMsg ?? t.storageLoading}</div>
          ) : (
            renderResultTable(tableResult, tableJsonSlices, true)
          )}
        </>
      )}

      {sqliteTab === "sql" && (
        <>
          <div className="storage-sql-editor">
            <div className="storage-sql-input-wrap">
              <pre
                ref={sqlHighlightRef}
                className="storage-sql-highlight mono"
                aria-hidden="true"
              >
                {sqlTokens.map((tok, idx) => {
                  const cls = SQL_TOKEN_CLASS[tok.kind];
                  return cls ? (
                    <span key={idx} className={cls}>
                      {tok.text}
                    </span>
                  ) : (
                    tok.text
                  );
                })}
                {sqlText.endsWith("\n") ? " " : null}
              </pre>
              <textarea
                ref={sqlTextareaRef}
                className="storage-sql-textarea mono"
                aria-label={t.storageSqlAriaLabel}
                value={sqlText}
                placeholder={t.storageSqlPlaceholder}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                onScroll={syncSqlScroll}
                onChange={(e) => onChangeSqlText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (
                    (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
                    !e.altKey &&
                    e.key === "Enter"
                  ) {
                    e.preventDefault();
                    onRunSql();
                  }
                }}
              />
            </div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{t.storageSqlHint}</span>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {sqlResult && (
                  <>
                    <button
                      type="button"
                      className="ij-btn"
                      onClick={() => onExportResult(sqlResult, "csv")}
                    >
                      {t.storageExportCsv}
                    </button>
                    <button
                      type="button"
                      className="ij-btn"
                      onClick={() => onExportResult(sqlResult, "json")}
                    >
                      {t.storageExportJson}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="ij-btn primary"
                  disabled={isRunningSql || !sqlText.trim()}
                  onClick={onRunSql}
                >
                  <Play size={12} strokeWidth={1.6} aria-hidden="true" />
                  <span>{isRunningSql ? t.storageLoading : t.storageRunSqlBtn}</span>
                </button>
                <button
                  type="button"
                  className="ij-btn"
                  title={t.storageSqlGuideBtn}
                  onClick={() => setSqlGuideOpen(true)}
                >
                  <BookOpen size={12} strokeWidth={1.6} aria-hidden="true" />
                  <span>{t.storageSqlGuideBtn}</span>
                </button>
              </div>
            </div>
            {historyItems.length > 0 && (
              <div className="storage-sql-history">
                <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                  {t.storageSqlHistoryLabel}:
                </span>
                {historyItems.map((q, idx) => (
                  <button
                    key={`${idx}-${q.slice(0, 24)}`}
                    type="button"
                    className="storage-sql-history-chip mono"
                    title={q}
                    onClick={() => onChangeSqlText(q)}
                  >
                    {q.replace(/\s+/g, " ")}
                  </button>
                ))}
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 20, fontSize: 10.5, padding: "0 6px" }}
                  onClick={() => onClearSqlHistory(historyKey)}
                >
                  {t.storageSqlHistoryClear}
                </button>
              </div>
            )}
          </div>
          {sqlResult ? (
            renderResultTable(sqlResult, sqlJsonSlices, false)
          ) : (
            <div className="storage-empty">{t.storageSqlPlaceholder}</div>
          )}
        </>
      )}

      {sqliteTab === "schema" && (
        <div
          style={{
            padding: 12,
            overflow: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
        >
          {activeTableMeta ? (
            <>
              <table className="storage-table" style={{ width: "100%" }}>
                <thead>
                  <tr>
                    <th>{t.storageColumnName}</th>
                    <th>{t.storageColumnType}</th>
                    <th>{t.storageColumnNotNull}</th>
                    <th>{t.storageColumnDefault}</th>
                    <th>{t.storageColumnPk}</th>
                  </tr>
                </thead>
                <tbody>
                  {activeTableMeta.columns.map((c) => (
                    <tr key={c.name}>
                      <td className="mono">{c.name}</td>
                      <td className="mono">{c.colType || "-"}</td>
                      <td>{c.notNull ? t.storageYes : t.storageNo}</td>
                      <td className="mono">{c.defaultValue ?? "-"}</td>
                      <td>{c.primaryKey ? "PK" : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div>
                <div
                  style={{
                    fontSize: 11.5,
                    fontWeight: 600,
                    color: "var(--text-secondary)",
                    marginBottom: 6,
                  }}
                >
                  {t.storageDdlTitle}
                </div>
                <pre className="storage-ddl-box mono">{activeTableMeta.sql || "-"}</pre>
              </div>
            </>
          ) : (
            <div className="storage-empty">{t.storageTableNoTables}</div>
          )}
        </div>
      )}

      <SqlGuideModal
        open={sqlGuideOpen}
        activeTable={activeTable}
        t={t}
        onClose={() => setSqlGuideOpen(false)}
        onUseSql={(sql) => {
          onChangeSqlText(sql);
          setSqlGuideOpen(false);
          window.requestAnimationFrame(() => sqlTextareaRef.current?.focus());
        }}
      />
    </>
  );
};
