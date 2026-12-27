/**
 * @file 双 APK 版本体积与 16 KB 适配差异对比视图（ApkCompareTab）
 * 使用 `@tanstack/react-virtual` 虚拟化渲染数千条文件差异记录，支持按新增/删除/变大/变小筛选与关键字检索。
 */
import React, { useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { GitCompare, Loader2, Search, X } from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type { ApkCompareReport, ApkEntryCategory } from "../../types";
import { formatSignedDelta } from "../../utils/apkAnalyzerTree";
import { formatBytes } from "../../utils/formatters";

type DiffFilter = "all" | "added" | "removed" | "grew" | "shrank";

const DIFF_ROW_HEIGHT = 28;

export interface ApkCompareTabProps {
  compareReport: ApkCompareReport | null;
  loading: boolean;
  onPickBaseline: () => void;
  getCategoryLabel: (cat: ApkEntryCategory) => string;
  t: I18nMessages;
}

/** 双 APK 对比标签页组件。 */
export const ApkCompareTab: React.FC<ApkCompareTabProps> = ({
  compareReport,
  loading,
  onPickBaseline,
  getCategoryLabel,
  t,
}) => {
  const [filter, setFilter] = useState<DiffFilter>("all");
  const [query, setQuery] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const filteredFiles = useMemo(() => {
    if (!compareReport) return [];
    const q = query.trim().toLowerCase();
    return compareReport.files.filter((f) => {
      if (filter === "added" && f.status !== "added") return false;
      if (filter === "removed" && f.status !== "removed") return false;
      if (filter === "grew" && f.compressedDelta <= 0) return false;
      if (filter === "shrank" && f.compressedDelta >= 0) return false;
      if (q && !f.path.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [compareReport, filter, query]);

  const virtualizer = useVirtualizer({
    count: filteredFiles.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => DIFF_ROW_HEIGHT,
    overscan: 12,
  });

  if (loading) {
    return (
      <div className="apka-empty-inline">
        <Loader2 size={18} className="spin-icon" aria-hidden="true" />
        <span>{t.apkCompareLoading}</span>
      </div>
    );
  }

  if (!compareReport) {
    return (
      <div className="apka-empty-inline is-column">
        <GitCompare size={28} strokeWidth={1.3} aria-hidden="true" />
        <div className="apk-empty-title">{t.apkCompareEmptyTitle}</div>
        <p className="apk-empty-hint">{t.apkCompareEmptyHint}</p>
        <button type="button" className="ij-btn primary" onClick={onPickBaseline}>
          <span>{t.apkComparePickBtn}</span>
        </button>
      </div>
    );
  }

  const delta16k = compareReport.new16kUnaligned - compareReport.old16kUnaligned;
  const deltaClass = (n: number) => (n > 0 ? "is-delta-up" : n < 0 ? "is-delta-down" : "");

  return (
    <div className="apka-compare-layout">
      <div className="apka-compare-top">
        <div className="apka-compare-pair mono">
          <span title={compareReport.oldLabel}>{compareReport.oldLabel}</span>
          <span className="apka-muted">→</span>
          <strong title={compareReport.newLabel}>{compareReport.newLabel}</strong>
          <button
            type="button"
            className="ij-btn"
            style={{ height: 22, fontSize: 11, marginLeft: "auto" }}
            onClick={onPickBaseline}
          >
            {t.apkComparePickBtn}
          </button>
        </div>

        <div className="apka-kpi-grid">
          <div className="apka-kpi-card">
            <span className="apka-kpi-label">{t.apkCompareDeltaApk}</span>
            <span className={`apka-kpi-value mono ${deltaClass(compareReport.fileSizeDelta)}`}>
              {formatSignedDelta(compareReport.fileSizeDelta)}
            </span>
          </div>
          <div className="apka-kpi-card">
            <span className="apka-kpi-label">{t.apkCompareDeltaDownload}</span>
            <span
              className={`apka-kpi-value mono ${deltaClass(compareReport.downloadSizeDelta)}`}
            >
              {formatSignedDelta(compareReport.downloadSizeDelta)}
            </span>
          </div>
          <div className="apka-kpi-card">
            <span className="apka-kpi-label">{t.apkCompareDeltaRaw}</span>
            <span className={`apka-kpi-value mono ${deltaClass(compareReport.rawSizeDelta)}`}>
              {formatSignedDelta(compareReport.rawSizeDelta)}
            </span>
          </div>
          <div className="apka-kpi-card">
            <span className="apka-kpi-label">{t.apkCompareDelta16k}</span>
            <span className={`apka-kpi-value mono ${deltaClass(delta16k)}`}>
              {compareReport.old16kUnaligned} → {compareReport.new16kUnaligned}
            </span>
            <div className="apka-kpi-sub">
              {compareReport.fixed16kLibs.length > 0 && (
                <span
                  className="tw-badge ok"
                  title={compareReport.fixed16kLibs.join("\n")}
                >
                  {t.apkCompareFixed16k(compareReport.fixed16kLibs.length)}
                </span>
              )}
              {compareReport.regressed16kLibs.length > 0 && (
                <span
                  className="tw-badge warn"
                  title={compareReport.regressed16kLibs.join("\n")}
                >
                  {t.apkCompareRegressed16k(compareReport.regressed16kLibs.length)}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="apka-cat-diff-strip">
          {compareReport.categories.map((cd) => (
            <div key={cd.category} className="apka-cat-diff-chip mono">
              <span>{getCategoryLabel(cd.category)}</span>
              <strong className={deltaClass(cd.compressedDelta)}>
                {formatSignedDelta(cd.compressedDelta)}
              </strong>
            </div>
          ))}
        </div>

        <div className="apka-subtoolbar">
          <div className="apka-pill-group">
            <button
              type="button"
              className={`crash-filter-tab ${filter === "all" ? "active" : ""}`}
              onClick={() => setFilter("all")}
            >
              {t.apkCompareFilterAll} ({compareReport.files.length})
            </button>
            <button
              type="button"
              className={`crash-filter-tab ${filter === "added" ? "active" : ""}`}
              onClick={() => setFilter("added")}
            >
              {t.apkCompareFilterAdded} ({compareReport.addedCount})
            </button>
            <button
              type="button"
              className={`crash-filter-tab ${filter === "removed" ? "active" : ""}`}
              onClick={() => setFilter("removed")}
            >
              {t.apkCompareFilterRemoved} ({compareReport.removedCount})
            </button>
            <button
              type="button"
              className={`crash-filter-tab ${filter === "grew" ? "active" : ""}`}
              onClick={() => setFilter("grew")}
            >
              {t.apkCompareFilterGrew}
            </button>
            <button
              type="button"
              className={`crash-filter-tab ${filter === "shrank" ? "active" : ""}`}
              onClick={() => setFilter("shrank")}
            >
              {t.apkCompareFilterShrank}
            </button>
          </div>
          <div className="tw-search-wrap" style={{ width: 220 }}>
            <Search size={11} className="tw-search-icon" aria-hidden="true" />
            <input
              type="text"
              className="ij-input tw-search-input"
              style={{ height: 22, fontSize: 11 }}
              placeholder={t.apkCompareSearchPlaceholder}
              aria-label={t.apkCompareSearchPlaceholder}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className="tw-search-clear"
                aria-label={t.close}
                onClick={() => setQuery("")}
              >
                <X size={11} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="apka-vtable-head apka-diff-cols">
        <span>{t.apkTreeColName}</span>
        <span>{t.apkCompareColStatus}</span>
        <span className="num">{t.apkCompareColOld}</span>
        <span className="num">{t.apkCompareColNew}</span>
        <span className="num">{t.apkCompareColDelta}</span>
      </div>

      <div ref={scrollRef} className="apka-vtable-body">
        {filteredFiles.length === 0 ? (
          <div className="apka-empty-inline">{t.apkCompareNoDiff}</div>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualizer.getVirtualItems().map((vi) => {
              const row = filteredFiles[vi.index];
              return (
                <div
                  key={row.path}
                  className="apka-vtable-row apka-diff-cols"
                  style={{
                    height: DIFF_ROW_HEIGHT,
                    transform: `translateY(${vi.start}px)`,
                  }}
                >
                  <span className="mono apka-cell-path" title={row.path}>
                    {row.path}
                  </span>
                  <span>
                    <span
                      className={`tw-badge ${
                        row.status === "added"
                          ? "accent"
                          : row.status === "removed"
                            ? "muted"
                            : row.compressedDelta > 0
                              ? "warn"
                              : "ok"
                      }`}
                    >
                      {row.status === "added"
                        ? t.apkCompareFilterAdded
                        : row.status === "removed"
                          ? t.apkCompareFilterRemoved
                          : "±"}
                    </span>
                  </span>
                  <span className="num mono apka-muted">
                    {formatBytes(row.oldCompressedSize)}
                  </span>
                  <span className="num mono">{formatBytes(row.newCompressedSize)}</span>
                  <span
                    className={`num mono apka-delta-strong ${deltaClass(row.compressedDelta)}`}
                  >
                    {formatSignedDelta(row.compressedDelta)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
