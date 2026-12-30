/**
 * @file APK 包体分析主面板（ApkAnalyzerPanel）
 * 集成：顶部包体概览（Manifest/签名/KPI/16 KB 徽章/可点击分类占比条）、
 * 7 大子视图（文件树、大文件、Native .so · 16 KB、DEX 与 64K、重复文件、Manifest、APK 对比）
 * 及右侧可折叠单条目就地预览抽屉。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Database,
  File,
  Folder,
  FolderOpen,
  Image,
  Loader2,
  Search,
  X,
  XCircle,
} from "lucide-react";
import { apkPreviewArchiveEntry } from "../../api/tauri";
import type { I18nMessages } from "../../i18n";
import type {
  ApkAnalysisReport,
  ApkCompareReport,
  ApkEntryCategory,
  ApkEntryPreview,
} from "../../types";
import {
  buildArchiveTree,
  collectAllDirPaths,
  flattenArchiveTree,
  formatPercent,
  type TreeSortKey,
} from "../../utils/apkAnalyzerTree";
import { formatBackendError } from "../../utils/errorMessages";
import { formatBytes } from "../../utils/formatters";
import { ApkCompareTab } from "./ApkCompareTab";
import { ApkDexStatsTab } from "./ApkDexStatsTab";
import { ApkEntryPreviewDrawer } from "./ApkEntryPreviewDrawer";
import { ApkManifestTab } from "./ApkManifestTab";
import { ApkNative16kTab } from "./ApkNative16kTab";

export type AnalyzerTab =
  | "files"
  | "largest"
  | "native"
  | "dex"
  | "duplicates"
  | "manifest"
  | "compare";

const ROW_HEIGHT = 27;

export interface ApkAnalyzerPanelProps {
  activeTab: AnalyzerTab;
  onChangeTab: (tab: AnalyzerTab) => void;
  report: ApkAnalysisReport | null;
  loading: boolean;
  error: string | null;
  mappingLoaded: boolean;
  compareReport: ApkCompareReport | null;
  compareLoading: boolean;
  onRetryAnalyze: () => void;
  onPickBaselineApk: () => void;
  onJumpToDex: (dexName: string) => void;
  onJumpToPackage: (prefix: string) => void;
  onJumpToClass: (className: string) => void;
  onCopy: (text: string) => void;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  t: I18nMessages;
}

/** APK 包体分析主面板组件。 */
export const ApkAnalyzerPanel: React.FC<ApkAnalyzerPanelProps> = ({
  activeTab,
  onChangeTab,
  report,
  loading,
  error,
  mappingLoaded,
  compareReport,
  compareLoading,
  onRetryAnalyze,
  onPickBaselineApk,
  onJumpToDex,
  onJumpToPackage,
  onJumpToClass,
  onCopy,
  searchInputRef,
  t,
}) => {
  const [catFilter, setCatFilter] = useState<ApkEntryCategory | "all">("all");
  const [treeQuery, setTreeQuery] = useState("");
  const [sortBy, setSortBy] = useState<TreeSortKey>("compressedSize");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set());
  const [largestSort, setLargestSort] = useState<"compressed" | "raw">("compressed");
  const [overviewCollapsed, setOverviewCollapsed] = useState(false);

  const [selectedEntryPath, setSelectedEntryPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<ApkEntryPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const previewSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const treeScrollRef = useRef<HTMLDivElement | null>(null);
  const largestScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewSeqRef.current += 1;
    };
  }, []);

  // 切换会话时重置预览、在途序号与筛选状态
  useEffect(() => {
    previewSeqRef.current += 1;
    setSelectedEntryPath(null);
    setPreview(null);
    setPreviewLoading(false);
    setPreviewError(null);
    setPreviewExpanded(false);
    setCatFilter("all");
    setTreeQuery("");
    setExpandedPaths(new Set());
  }, [report?.sessionId]);

  const getCategoryLabel = useCallback(
    (cat: ApkEntryCategory): string => {
      switch (cat) {
        case "dex":
          return t.apkCatDex;
        case "native":
          return t.apkCatNative;
        case "res":
          return t.apkCatRes;
        case "assets":
          return t.apkCatAssets;
        case "arsc":
          return t.apkCatArsc;
        case "meta":
          return t.apkCatMeta;
        default:
          return t.apkCatOther;
      }
    },
    [t]
  );

  const handleSelectEntry = useCallback(
    async (entryPath: string, maxBytes?: number) => {
      if (!report) return;
      const isSameReload = entryPath === selectedEntryPath && maxBytes !== undefined;
      setSelectedEntryPath(entryPath);
      if (!isSameReload) {
        setPreview(null);
      }
      const seq = ++previewSeqRef.current;
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        const res = await apkPreviewArchiveEntry(report.sessionId, entryPath, maxBytes);
        if (!mountedRef.current || seq !== previewSeqRef.current) return;
        setPreview(res);
      } catch (e) {
        if (!mountedRef.current || seq !== previewSeqRef.current) return;
        if (!isSameReload) setPreview(null);
        setPreviewError(formatBackendError(e, t));
      } finally {
        if (mountedRef.current && seq === previewSeqRef.current) {
          setPreviewLoading(false);
        }
      }
    },
    [report, selectedEntryPath, t]
  );

  const handleLoadMorePreview = useCallback(
    (nextMaxBytes: number) => {
      if (!selectedEntryPath) return;
      void handleSelectEntry(selectedEntryPath, nextMaxBytes);
    },
    [handleSelectEntry, selectedEntryPath]
  );

  const archiveTree = useMemo(() => {
    if (!report) return null;
    return buildArchiveTree(report.entries, catFilter, treeQuery);
  }, [catFilter, report, treeQuery]);

  const flatRows = useMemo(() => {
    if (!archiveTree) return [];
    const autoExpand = treeQuery.trim().length > 0;
    return flattenArchiveTree(archiveTree, expandedPaths, sortBy, sortDir, autoExpand);
  }, [archiveTree, expandedPaths, sortBy, sortDir, treeQuery]);

  const treeVirtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => treeScrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 14,
  });

  const largestFiles = useMemo(() => {
    if (!report) return [];
    const q = treeQuery.trim().toLowerCase();
    const list = report.entries.filter((e) => {
      if (catFilter !== "all" && e.category !== catFilter) return false;
      if (q && !e.path.toLowerCase().includes(q)) return false;
      return true;
    });
    list.sort((a, b) =>
      largestSort === "compressed"
        ? b.compressedSize - a.compressedSize
        : b.rawSize - a.rawSize
    );
    return list;
  }, [catFilter, largestSort, report, treeQuery]);

  const largestVirtualizer = useVirtualizer({
    count: largestFiles.length,
    getScrollElement: () => largestScrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 14,
  });

  const toggleSort = useCallback(
    (col: TreeSortKey) => {
      if (sortBy === col) {
        setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
      } else {
        setSortBy(col);
        setSortDir(col === "name" ? "asc" : "desc");
      }
    },
    [sortBy]
  );

  const toggleDir = useCallback((dirPath: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }, []);

  const arscEntryPath = useMemo(() => {
    if (!report) return null;
    const found =
      report.entries.find((e) => e.path === "resources.arsc") ??
      report.entries.find((e) => e.path.endsWith("/resources.arsc"));
    return found?.path ?? null;
  }, [report]);

  const manifestEntryPath = useMemo(() => {
    if (!report) return null;
    const found =
      report.entries.find((e) => e.path === "AndroidManifest.xml") ??
      report.entries.find((e) => e.path.endsWith("/manifest/AndroidManifest.xml"));
    return found?.path ?? null;
  }, [report]);

  if (loading) {
    return (
      <div className="apk-empty-state">
        <Loader2 size={24} className="spin-icon" aria-hidden="true" />
        <div className="apk-empty-hint">{t.apkAnalyzeLoading}</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="apk-empty-state">
        <XCircle size={24} className="apka-color-err" aria-hidden="true" />
        <div className="apk-empty-hint">{error}</div>
        <button type="button" className="ij-btn primary" onClick={onRetryAnalyze}>
          <span>{t.apkAnalyzeReanalyzeBtn}</span>
        </button>
      </div>
    );
  }

  if (!report) return null;

  const totalComp = Math.max(report.estimatedDownloadSize, 1);
  const mf = report.manifest;
  const sigLabels = [
    report.signing.v1 ? "v1" : null,
    report.signing.v2 ? "v2" : null,
    report.signing.v3 ? "v3" : null,
    report.signing.v31 ? "v3.1" : null,
    report.signing.v4 ? "v4" : null,
  ].filter(Boolean) as string[];
  const issue16kCount =
    report.page16k.elfIncompatibleLibs + report.page16k.zipUnalignedLibs;

  const renderSortIcon = (col: TreeSortKey) => {
    if (sortBy !== col) return null;
    return sortDir === "asc" ? (
      <ArrowUp size={11} aria-hidden="true" />
    ) : (
      <ArrowDown size={11} aria-hidden="true" />
    );
  };

  return (
    <div className="apka-root">
      {/* 顶部包体概览区（支持收起为单行紧凑条，释放更多列表空间） */}
      <div className={`apka-overview ${overviewCollapsed ? "is-collapsed" : ""}`}>
        <div className="apka-overview-meta">
          <div className="apka-overview-title-row">
            {mf?.applicationLabel && (
              <strong className="apka-app-title">{mf.applicationLabel}</strong>
            )}
            <span className="mono apka-pkg-label">
              {mf?.packageName || report.sourceLabel}
            </span>
            {overviewCollapsed ? (
              <>
                <span className="tw-badge muted mono">
                  {t.apkKpiApkSize} {formatBytes(report.apkFileSize)}
                </span>
                <span className="tw-badge muted mono">
                  {t.apkKpiDownloadSize} {formatBytes(report.estimatedDownloadSize)}
                </span>
              </>
            ) : (
              <>
                {(mf?.versionName || mf?.versionCode) && (
                  <span className="tw-badge muted mono">
                    v{mf.versionName ?? "?"} ({mf.versionCode ?? "?"})
                  </span>
                )}
                {mf?.minSdk !== null && mf?.minSdk !== undefined && (
                  <span className="tw-badge muted mono">minSdk {mf.minSdk}</span>
                )}
                {mf?.targetSdk !== null && mf?.targetSdk !== undefined && (
                  <span className="tw-badge muted mono">targetSdk {mf.targetSdk}</span>
                )}
                {mf?.debuggable && <span className="tw-badge warn">{t.apkDebuggableBadge}</span>}
                {report.isArchive && (
                  <span className="tw-badge muted mono">
                    {t.apkSigningLabel}:{" "}
                    {sigLabels.length > 0 ? sigLabels.join(" + ") : t.apkSigningUnsigned}
                  </span>
                )}
              </>
            )}
          </div>

          <div className="apka-overview-actions">
            {arscEntryPath && (
              <button
                type="button"
                className="apka-arsc-quick-btn mono"
                title={t.apkArscQuickBtn}
                onClick={() => void handleSelectEntry(arscEntryPath)}
              >
                <Database size={11} aria-hidden="true" />
                <span>resources.arsc</span>
              </button>
            )}
            <button
              type="button"
              className={`apka-16k-pill is-${report.page16k.overallStatus}`}
              onClick={() => onChangeTab("native")}
            >
              {report.page16k.overallStatus === "compatible" && (
                <CheckCircle2 size={12} aria-hidden="true" />
              )}
              {report.page16k.overallStatus === "incompatible" && (
                <XCircle size={12} aria-hidden="true" />
              )}
              {report.page16k.overallStatus === "warning" && (
                <AlertTriangle size={12} aria-hidden="true" />
              )}
              <span>
                {report.page16k.overallStatus === "compatible"
                  ? t.apk16kCompatibleBadge(
                      report.page16k.compatibleLibs,
                      report.page16k.total64bitLibs
                    )
                  : report.page16k.overallStatus === "incompatible"
                    ? t.apk16kIncompatibleBadge(report.page16k.elfIncompatibleLibs)
                    : report.page16k.overallStatus === "warning"
                      ? t.apk16kWarningBadge(report.page16k.zipUnalignedLibs)
                      : t.apk16kNoNativeBadge}
              </span>
            </button>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 22, height: 22 }}
              title={overviewCollapsed ? t.apkOverviewExpand : t.apkOverviewCollapse}
              aria-label={overviewCollapsed ? t.apkOverviewExpand : t.apkOverviewCollapse}
              onClick={() => setOverviewCollapsed((prev) => !prev)}
            >
              {overviewCollapsed ? (
                <ChevronDown size={13} aria-hidden="true" />
              ) : (
                <ChevronUp size={13} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {!overviewCollapsed && (
          <>
            <div className="apka-kpi-strip">
              <div className="apka-kpi-inline">
                <span className="apka-kpi-k">{t.apkKpiApkSize}</span>
                <strong className="mono">{formatBytes(report.apkFileSize)}</strong>
              </div>
              <div className="apka-kpi-inline">
                <span className="apka-kpi-k">{t.apkKpiDownloadSize}</span>
                <strong className="mono">{formatBytes(report.estimatedDownloadSize)}</strong>
              </div>
              <div className="apka-kpi-inline">
                <span className="apka-kpi-k">{t.apkKpiRawSize}</span>
                <strong className="mono">{formatBytes(report.totalRawSize)}</strong>
              </div>
              <div className="apka-kpi-inline">
                <span className="apka-kpi-k">{t.apkKpiFiles}</span>
                <strong className="mono">{report.fileCount.toLocaleString()}</strong>
              </div>
            </div>

            {/* 可点击分类占比堆叠条 */}
            <div className="apka-cat-bar" role="group" aria-label={t.apkKpiApkSize}>
              {report.categories.map((c) => {
                const pct = (c.compressedSize / totalComp) * 100;
                if (pct <= 0) return null;
                const active = catFilter === c.category;
                return (
                  <button
                    key={c.category}
                    type="button"
                    className={`apka-cat-seg is-${c.category} ${active ? "active" : ""} ${
                      catFilter !== "all" && !active ? "dimmed" : ""
                    }`}
                    style={{ width: `${Math.max(1.2, pct)}%` }}
                    aria-label={`${getCategoryLabel(c.category)}: ${formatBytes(c.compressedSize)} (${pct.toFixed(1)}%)`}
                    title={`${getCategoryLabel(c.category)}: ${formatBytes(c.compressedSize)} (${pct.toFixed(1)}%)`}
                    onClick={() => {
                      setCatFilter((prev) => (prev === c.category ? "all" : c.category));
                      if (activeTab !== "files" && activeTab !== "largest") {
                        onChangeTab("files");
                      }
                    }}
                  />
                );
              })}
            </div>

            <div className="apka-cat-legend">
              <button
                type="button"
                className={`apka-legend-item ${catFilter === "all" ? "active" : ""}`}
                onClick={() => setCatFilter("all")}
              >
                <span>{t.apkCatAll}</span>
              </button>
              {report.categories.map((c) => (
                <button
                  key={c.category}
                  type="button"
                  className={`apka-legend-item ${catFilter === c.category ? "active" : ""}`}
                  onClick={() => {
                    setCatFilter((prev) => (prev === c.category ? "all" : c.category));
                    if (activeTab !== "files" && activeTab !== "largest") {
                      onChangeTab("files");
                    }
                  }}
                >
                  <span className={`apka-dot is-${c.category}`} aria-hidden="true" />
                  <span>{getCategoryLabel(c.category)}</span>
                  <span className="mono apka-muted">
                    {formatBytes(c.compressedSize)} ({formatPercent(c.compressedSize, totalComp)})
                  </span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      {/* 子视图标签栏 */}
      <div className="apka-tabs-bar" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "files"}
          className={`crash-filter-tab ${activeTab === "files" ? "active" : ""}`}
          onClick={() => onChangeTab("files")}
        >
          {t.apkTabFiles}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "largest"}
          className={`crash-filter-tab ${activeTab === "largest" ? "active" : ""}`}
          onClick={() => onChangeTab("largest")}
        >
          {t.apkTabLargest}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "native"}
          className={`crash-filter-tab ${activeTab === "native" ? "active" : ""}`}
          onClick={() => onChangeTab("native")}
        >
          <span>{t.apkTabNative16k}</span>
          {issue16kCount > 0 && <span className="apka-tab-count is-warn">{issue16kCount}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "dex"}
          className={`crash-filter-tab ${activeTab === "dex" ? "active" : ""}`}
          onClick={() => onChangeTab("dex")}
        >
          <span>{t.apkTabDex}</span>
          <span className="apka-tab-count">{report.dexFiles.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "duplicates"}
          className={`crash-filter-tab ${activeTab === "duplicates" ? "active" : ""}`}
          onClick={() => onChangeTab("duplicates")}
        >
          <span>{t.apkTabDuplicates}</span>
          {report.duplicates.length > 0 && (
            <span className="apka-tab-count">{report.duplicates.length}</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "manifest"}
          className={`crash-filter-tab ${activeTab === "manifest" ? "active" : ""}`}
          onClick={() => onChangeTab("manifest")}
        >
          {t.apkTabManifest}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "compare"}
          className={`crash-filter-tab ${activeTab === "compare" ? "active" : ""}`}
          onClick={() => onChangeTab("compare")}
        >
          {t.apkTabCompare}
        </button>
      </div>

      {/* 主内容区 + 右侧预览抽屉 */}
      <div className="apka-workspace">
        <div
          className={`apka-workspace-main ${
            selectedEntryPath && previewExpanded ? "is-hidden" : ""
          }`}
        >
          {activeTab === "files" && (
            <div className="apka-tree-layout">
              <div className="apka-subtoolbar">
                <div className="tw-search-wrap" style={{ flex: "1 1 220px", maxWidth: 360 }}>
                  <Search size={12} className="tw-search-icon" aria-hidden="true" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    className="ij-input tw-search-input"
                    style={{ height: 24, fontSize: 11.5 }}
                    placeholder={t.apkTreeSearchPlaceholder}
                    aria-label={t.apkTreeSearchPlaceholder}
                    value={treeQuery}
                    onChange={(e) => setTreeQuery(e.target.value)}
                  />
                  {treeQuery && (
                    <button
                      type="button"
                      className="tw-search-clear"
                      aria-label={t.close}
                      onClick={() => setTreeQuery("")}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 23, fontSize: 11 }}
                  onClick={() =>
                    archiveTree && setExpandedPaths(new Set(collectAllDirPaths(archiveTree)))
                  }
                >
                  {t.apkTreeExpandAll}
                </button>
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 23, fontSize: 11 }}
                  onClick={() => setExpandedPaths(new Set())}
                >
                  {t.apkTreeCollapseAll}
                </button>
                {catFilter !== "all" && (
                  <button
                    type="button"
                    className="apka-filter-chip"
                    onClick={() => setCatFilter("all")}
                  >
                    <span>{t.apkFilteredCatPill(getCategoryLabel(catFilter))}</span>
                    <X size={11} aria-hidden="true" />
                  </button>
                )}
                <span className="apka-subtoolbar-count mono">
                  {t.apkItemCountLabel(flatRows.length)}
                </span>
              </div>

              <div className="apka-vtable-head apka-tree-cols">
                <button
                  type="button"
                  className="apka-sort-btn"
                  onClick={() => toggleSort("name")}
                >
                  <span>{t.apkTreeColName}</span>
                  {renderSortIcon("name")}
                </button>
                <button
                  type="button"
                  className="apka-sort-btn num"
                  onClick={() => toggleSort("rawSize")}
                >
                  <span>{t.apkTreeColRaw}</span>
                  {renderSortIcon("rawSize")}
                </button>
                <button
                  type="button"
                  className="apka-sort-btn num"
                  onClick={() => toggleSort("compressedSize")}
                >
                  <span>{t.apkTreeColCompressed}</span>
                  {renderSortIcon("compressedSize")}
                </button>
                <span className="num">{t.apkTreeColRatio}</span>
              </div>

              <div ref={treeScrollRef} className="apka-vtable-body">
                {flatRows.length === 0 ? (
                  <div className="apka-empty-inline">{t.apkTreeEmpty}</div>
                ) : (
                  <div style={{ height: treeVirtualizer.getTotalSize(), position: "relative" }}>
                    {treeVirtualizer.getVirtualItems().map((vi) => {
                      const row = flatRows[vi.index];
                      const active = !row.isDir && selectedEntryPath === row.path;
                      const pct = Math.min(100, (row.compressedSize / totalComp) * 100);
                      return (
                        <button
                          key={row.path}
                          type="button"
                          className={`apka-vtable-row apka-tree-cols is-btn ${
                            active ? "is-selected" : ""
                          }`}
                          style={{
                            height: ROW_HEIGHT,
                            transform: `translateY(${vi.start}px)`,
                          }}
                          title={row.path}
                          onClick={() =>
                            row.isDir
                              ? toggleDir(row.path)
                              : void handleSelectEntry(row.path)
                          }
                        >
                          <span
                            className="apka-tree-name mono"
                            style={{ paddingLeft: row.depth * 14 }}
                          >
                            {row.isDir ? (
                              row.expanded ? (
                                <ChevronDown size={12} className="apka-muted" aria-hidden="true" />
                              ) : (
                                <ChevronRight size={12} className="apka-muted" aria-hidden="true" />
                              )
                            ) : (
                              <span style={{ width: 12, flexShrink: 0 }} />
                            )}
                            {row.isDir ? (
                              row.expanded ? (
                                <FolderOpen
                                  size={13}
                                  className="apka-icon-dir"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Folder
                                  size={13}
                                  className="apka-icon-dir"
                                  aria-hidden="true"
                                />
                              )
                            ) : row.category === "arsc" ? (
                              <Database
                                size={12}
                                className="apka-icon-file is-arsc"
                                aria-hidden="true"
                              />
                            ) : /\.(png|jpe?g|webp|gif)$/i.test(row.name) ? (
                              <Image
                                size={12}
                                className="apka-icon-file is-res"
                                aria-hidden="true"
                              />
                            ) : (
                              <File
                                size={12}
                                className={`apka-icon-file is-${row.category}`}
                                aria-hidden="true"
                              />
                            )}
                            <span className="apka-cell-path">{row.name}</span>
                            {row.isDir && (
                              <span className="apka-muted apka-dir-count">
                                ({row.fileCount})
                              </span>
                            )}
                          </span>
                          <span className="num mono apka-muted">
                            {formatBytes(row.rawSize)}
                          </span>
                          <span className="num mono">{formatBytes(row.compressedSize)}</span>
                          <span className="apka-ratio-cell">
                            <span className="apka-mini-bar">
                              <span
                                className={`apka-mini-fill is-${row.category}`}
                                style={{ width: `${Math.max(1.5, pct)}%` }}
                              />
                            </span>
                            <span className="mono">{pct.toFixed(1)}%</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {activeTab === "largest" && (
            <div className="apka-tree-layout">
              <div className="apka-subtoolbar">
                <div className="tw-search-wrap" style={{ flex: "1 1 220px", maxWidth: 360 }}>
                  <Search size={12} className="tw-search-icon" aria-hidden="true" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    className="ij-input tw-search-input"
                    style={{ height: 24, fontSize: 11.5 }}
                    placeholder={t.apkTreeSearchPlaceholder}
                    aria-label={t.apkTreeSearchPlaceholder}
                    value={treeQuery}
                    onChange={(e) => setTreeQuery(e.target.value)}
                  />
                  {treeQuery && (
                    <button
                      type="button"
                      className="tw-search-clear"
                      aria-label={t.close}
                      onClick={() => setTreeQuery("")}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>
                <div className="apka-pill-group">
                  <button
                    type="button"
                    className={`crash-filter-tab ${largestSort === "compressed" ? "active" : ""}`}
                    onClick={() => setLargestSort("compressed")}
                  >
                    {t.apkLargestSortCompressed}
                  </button>
                  <button
                    type="button"
                    className={`crash-filter-tab ${largestSort === "raw" ? "active" : ""}`}
                    onClick={() => setLargestSort("raw")}
                  >
                    {t.apkLargestSortRaw}
                  </button>
                </div>
                {catFilter !== "all" && (
                  <button
                    type="button"
                    className="apka-filter-chip"
                    onClick={() => setCatFilter("all")}
                  >
                    <span>{t.apkFilteredCatPill(getCategoryLabel(catFilter))}</span>
                    <X size={11} aria-hidden="true" />
                  </button>
                )}
                <span className="apka-subtoolbar-count mono">
                  {t.apkItemCountLabel(largestFiles.length)}
                </span>
              </div>

              <div className="apka-vtable-head apka-largest-cols">
                <span>{t.apkTreeColName}</span>
                <span>{t.apkColCategory}</span>
                <span className="num">{t.apkTreeColRaw}</span>
                <span className="num">{t.apkTreeColCompressed}</span>
                <span className="num">{t.apkTreeColRatio}</span>
              </div>

              <div ref={largestScrollRef} className="apka-vtable-body">
                {largestFiles.length === 0 ? (
                  <div className="apka-empty-inline">{t.apkTreeEmpty}</div>
                ) : (
                  <div
                    style={{
                      height: largestVirtualizer.getTotalSize(),
                      position: "relative",
                    }}
                  >
                    {largestVirtualizer.getVirtualItems().map((vi) => {
                      const e = largestFiles[vi.index];
                      const active = selectedEntryPath === e.path;
                      const pct = Math.min(100, (e.compressedSize / totalComp) * 100);
                      return (
                        <button
                          key={e.path}
                          type="button"
                          className={`apka-vtable-row apka-largest-cols is-btn ${
                            active ? "is-selected" : ""
                          }`}
                          style={{
                            height: ROW_HEIGHT,
                            transform: `translateY(${vi.start}px)`,
                          }}
                          title={e.path}
                          onClick={() => void handleSelectEntry(e.path)}
                        >
                          <span className="mono apka-cell-path">{e.path}</span>
                          <span>
                            <span className={`tw-badge muted`}>{getCategoryLabel(e.category)}</span>
                          </span>
                          <span className="num mono apka-muted">{formatBytes(e.rawSize)}</span>
                          <span className="num mono">{formatBytes(e.compressedSize)}</span>
                          <span className="num mono">{pct.toFixed(1)}%</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {activeTab === "native" && (
            <ApkNative16kTab
              key={report.sessionId}
              nativeLibs={report.nativeLibs}
              abiStats={report.abiStats}
              page16k={report.page16k}
              selectedPath={selectedEntryPath}
              onSelectEntry={(p) => void handleSelectEntry(p)}
              onCopy={onCopy}
              t={t}
            />
          )}

          {activeTab === "dex" && (
            <ApkDexStatsTab
              dexFiles={report.dexFiles}
              dexPackages={report.dexPackages}
              mappingLoaded={mappingLoaded}
              onJumpToDex={onJumpToDex}
              onJumpToPackage={onJumpToPackage}
              t={t}
            />
          )}

          {activeTab === "duplicates" && (
            <div className="apka-tab-scroll">
              {report.duplicates.length === 0 ? (
                <div className="apka-empty-inline">{t.apkDupEmpty}</div>
              ) : (
                <>
                  <div className="apka-dup-summary">
                    {t.apkDupSummary(
                      report.duplicates.length,
                      formatBytes(report.totalDuplicateWastedCompressed),
                      formatBytes(report.totalDuplicateWastedRaw)
                    )}
                  </div>
                  <div className="apka-dup-list">
                    {report.duplicates.map((grp) => (
                      <div
                        key={`${grp.crc32}-${grp.rawSize}`}
                        className="apka-dup-card"
                      >
                        <div className="apka-dup-card-head">
                          <span className="tw-badge warn">
                            {t.apkDupCountBadge(grp.paths.length)}
                          </span>
                          <span className="mono">
                            {t.apkDupWastedLabel(formatBytes(grp.wastedCompressedBytes))}
                          </span>
                          <span className="apka-muted mono">
                            CRC 0x{grp.crc32.toString(16).toUpperCase().padStart(8, "0")} ·{" "}
                            {t.apkDupEach(formatBytes(grp.rawSize))}
                          </span>
                        </div>
                        <div className="apka-dup-paths">
                          {grp.paths.map((p) => (
                            <button
                              key={p}
                              type="button"
                              className={`apka-dup-path-btn mono ${
                                selectedEntryPath === p ? "active" : ""
                              }`}
                              onClick={() => void handleSelectEntry(p)}
                            >
                              {p}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}

          {activeTab === "manifest" && (
            <ApkManifestTab
              key={report.sessionId}
              manifest={mf}
              signing={report.signing}
              isArchive={report.isArchive}
              onOpenRawManifest={
                manifestEntryPath ? () => void handleSelectEntry(manifestEntryPath) : undefined
              }
              onCopy={onCopy}
              t={t}
            />
          )}

          {activeTab === "compare" && (
            <ApkCompareTab
              key={compareReport ? `${compareReport.oldLabel}:${compareReport.newLabel}` : "empty"}
              compareReport={compareReport}
              loading={compareLoading}
              onPickBaseline={onPickBaselineApk}
              getCategoryLabel={getCategoryLabel}
              t={t}
            />
          )}
        </div>

        {selectedEntryPath && (
          <ApkEntryPreviewDrawer
            sessionId={report.sessionId}
            selectedPath={selectedEntryPath}
            preview={preview}
            loading={previewLoading}
            error={previewError}
            expanded={previewExpanded}
            onToggleExpand={() => setPreviewExpanded((prev) => !prev)}
            onLoadMore={handleLoadMorePreview}
            onClose={() => {
              previewSeqRef.current += 1;
              setSelectedEntryPath(null);
              setPreview(null);
              setPreviewLoading(false);
              setPreviewError(null);
              setPreviewExpanded(false);
            }}
            onCopy={onCopy}
            onJumpToDex={onJumpToDex}
            onJumpToClass={onJumpToClass}
            onSelectEntry={(p) => void handleSelectEntry(p)}
            t={t}
          />
        )}
      </div>
    </div>
  );
};
