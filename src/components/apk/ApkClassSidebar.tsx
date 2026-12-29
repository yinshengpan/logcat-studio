/**
 * @file APK 检查器左侧类索引与工作区源码搜索侧栏组件（ApkClassSidebar）
 * 承载「类索引 / 工作区搜索」切换、筛选条件、DEX 胶囊、包前缀下拉、搜索结果列表与侧栏拖拽手柄。
 */
import React from "react";
import { Loader2, Search, X } from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type {
  ApkClassSummary,
  ApkSessionSummary,
  ApkWorkspaceSearchResult,
} from "../../types";

/** 根据 DEX 类修饰符字符串映射 IntelliJ 风格的类型角标。 */
function getClassKindBadge(accessFlags: string): { letter: string; cls: string } {
  if (accessFlags.includes("@interface")) return { letter: "@", cls: "kind-ann" };
  if (accessFlags.includes("interface")) return { letter: "I", cls: "kind-iface" };
  if (accessFlags.includes("enum")) return { letter: "E", cls: "kind-enum" };
  return { letter: "C", cls: "kind-class" };
}

export interface ApkClassSidebarProps {
  t: I18nMessages;
  session: ApkSessionSummary;
  sidebarWidth: number;
  isResizingSidebar: boolean;
  sidebarSearchMode: "classes" | "workspace";
  workspaceReadyForSession: boolean;
  searchQuery: string;
  hideFramework: boolean;
  hideInner: boolean;
  dexFilter: string | null;
  packagePrefix: string | null;
  searchResult: { items: ApkClassSummary[]; totalMatched: number };
  searchLimit: number;
  selectedClass: string | null;
  wsQuery: string;
  wsCaseSensitive: boolean;
  wsSearching: boolean;
  wsSearchResult: ApkWorkspaceSearchResult | null;
  wsSearchError: string | null;
  classSearchInputRef: React.RefObject<HTMLInputElement | null>;
  classListRef: React.RefObject<HTMLDivElement | null>;
  onChangeSidebarSearchMode: (mode: "classes" | "workspace") => void;
  onChangeSearchQuery: (q: string) => void;
  onToggleHideFramework: (checked: boolean) => void;
  onToggleHideInner: (checked: boolean) => void;
  onClearDexFilter: () => void;
  onChangePackagePrefix: (prefix: string | null) => void;
  onStepClassList: (delta: number) => void;
  onOpenClass: (sessionId: string, className: string) => void;
  onLoadMoreClasses: () => void;
  onChangeWsQuery: (q: string) => void;
  onClearWsSearch: () => void;
  onToggleWsCaseSensitive: (checked: boolean) => void;
  onRunWorkspaceSearch: () => void;
  onOpenWorkspaceHit: (sessionId: string, className: string, lineNo: number) => void;
  onSidebarResizeDown: (e: React.MouseEvent<HTMLDivElement>) => void;
  onSidebarReset: () => void;
}

export const ApkClassSidebar: React.FC<ApkClassSidebarProps> = React.memo(
  ({
    t,
    session,
    sidebarWidth,
    isResizingSidebar,
    sidebarSearchMode,
    workspaceReadyForSession,
    searchQuery,
    hideFramework,
    hideInner,
    dexFilter,
    packagePrefix,
    searchResult,
    searchLimit,
    selectedClass,
    wsQuery,
    wsCaseSensitive,
    wsSearching,
    wsSearchResult,
    wsSearchError,
    classSearchInputRef,
    classListRef,
    onChangeSidebarSearchMode,
    onChangeSearchQuery,
    onToggleHideFramework,
    onToggleHideInner,
    onClearDexFilter,
    onChangePackagePrefix,
    onStepClassList,
    onOpenClass,
    onLoadMoreClasses,
    onChangeWsQuery,
    onClearWsSearch,
    onToggleWsCaseSensitive,
    onRunWorkspaceSearch,
    onOpenWorkspaceHit,
    onSidebarResizeDown,
    onSidebarReset,
  }) => {
    return (
      <>
        <aside className="tw-sidebar apk-sidebar" style={{ width: sidebarWidth }}>
          <div className="apk-sidebar-controls">
            <div className="apk-sidebar-mode-row" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={sidebarSearchMode === "classes"}
                className={`apk-sidebar-mode-btn ${sidebarSearchMode === "classes" ? "active" : ""}`}
                onClick={() => onChangeSidebarSearchMode("classes")}
              >
                {t.apkSidebarModeClasses}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sidebarSearchMode === "workspace"}
                disabled={!workspaceReadyForSession}
                title={
                  workspaceReadyForSession
                    ? t.apkSidebarModeWorkspace
                    : t.apkWsSearchNeedReadyTip
                }
                className={`apk-sidebar-mode-btn ${sidebarSearchMode === "workspace" ? "active" : ""}`}
                onClick={() => onChangeSidebarSearchMode("workspace")}
              >
                {t.apkSidebarModeWorkspace}
              </button>
            </div>
            {sidebarSearchMode === "classes" ? (
              <>
                <div className="tw-search-wrap">
                  <Search size={12} strokeWidth={1.5} className="tw-search-icon" aria-hidden="true" />
                  <input
                    ref={classSearchInputRef}
                    type="text"
                    className="ij-input tw-search-input"
                    style={{ height: 25, fontSize: 11.5 }}
                    placeholder={t.apkSearchPlaceholder}
                    aria-label={t.apkSearchPlaceholder}
                    value={searchQuery}
                    onChange={(e) => onChangeSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        onStepClassList(1);
                      } else if (e.key === "ArrowUp") {
                        e.preventDefault();
                        onStepClassList(-1);
                      }
                    }}
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      className="tw-search-clear"
                      aria-label={t.close}
                      onClick={() => onChangeSearchQuery("")}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>
                <div className="apk-filter-row">
                  <div className="apk-filter-toggles">
                    <label className="apk-checkbox-label">
                      <input
                        type="checkbox"
                        checked={hideFramework}
                        onChange={(e) => onToggleHideFramework(e.target.checked)}
                      />
                      <span>{t.apkHideFramework}</span>
                    </label>
                    <label className="apk-checkbox-label">
                      <input
                        type="checkbox"
                        checked={hideInner}
                        onChange={(e) => onToggleHideInner(e.target.checked)}
                      />
                      <span>{t.apkHideInner}</span>
                    </label>
                  </div>
                  <span className="apk-match-count">
                    {t.apkClassesCount(searchResult.totalMatched)}
                  </span>
                </div>
                {dexFilter && (
                  <div className="apk-dex-filter-row">
                    <span className="tw-badge accent mono">{t.apkDexFilterPill(dexFilter)}</span>
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ width: 18, height: 18 }}
                      aria-label={t.close}
                      onClick={onClearDexFilter}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </div>
                )}
                {(session.topPackages.length > 0 || packagePrefix) && (
                  <select
                    className="ij-select mono apk-pkg-select"
                    value={packagePrefix ?? ""}
                    aria-label={t.apkAllPackagesOption}
                    onChange={(e) => onChangePackagePrefix(e.target.value || null)}
                  >
                    <option value="">{t.apkAllPackagesOption}</option>
                    {packagePrefix &&
                      !session.topPackages.some((pg) => pg.prefix === packagePrefix) && (
                        <option value={packagePrefix}>{packagePrefix}</option>
                      )}
                    {session.topPackages.map((pg) => (
                      <option key={pg.prefix} value={pg.prefix}>
                        {pg.prefix} ({pg.classCount.toLocaleString()})
                      </option>
                    ))}
                  </select>
                )}
              </>
            ) : (
              <>
                <div className="tw-search-wrap">
                  <Search size={12} strokeWidth={1.5} className="tw-search-icon" aria-hidden="true" />
                  <input
                    type="text"
                    className="ij-input tw-search-input mono"
                    style={{ height: 25, fontSize: 11.5 }}
                    placeholder={t.apkWsSearchPlaceholder}
                    aria-label={t.apkWsSearchPlaceholder}
                    value={wsQuery}
                    onChange={(e) => onChangeWsQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        onRunWorkspaceSearch();
                      }
                    }}
                  />
                  {wsQuery && (
                    <button
                      type="button"
                      className="tw-search-clear"
                      aria-label={t.close}
                      onClick={onClearWsSearch}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>
                <div className="apk-filter-row">
                  <label className="apk-checkbox-label">
                    <input
                      type="checkbox"
                      checked={wsCaseSensitive}
                      onChange={(e) => onToggleWsCaseSensitive(e.target.checked)}
                    />
                    <span>{t.apkWsSearchCaseLabel}</span>
                  </label>
                  <button
                    type="button"
                    className="ij-btn"
                    style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                    disabled={wsSearching || !wsQuery.trim() || !workspaceReadyForSession}
                    onClick={onRunWorkspaceSearch}
                  >
                    {wsSearching ? (
                      <Loader2 size={11} className="spin-icon" aria-hidden="true" />
                    ) : (
                      <span>{t.apkWsSearchBtn}</span>
                    )}
                  </button>
                </div>
                {wsSearchResult && (
                  <div className="apk-match-count">
                    {t.apkWsSearchSummary(
                      wsSearchResult.hits.length,
                      wsSearchResult.scannedFiles,
                      wsSearchResult.truncated
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          {sidebarSearchMode === "workspace" ? (
            <div className="apk-class-list" role="list">
              {wsSearchError && <div className="apk-ws-empty mono">{wsSearchError}</div>}
              {!wsSearchError &&
                !wsSearching &&
                wsSearchResult &&
                wsSearchResult.hits.length === 0 && (
                  <div className="apk-ws-empty">{t.apkWsSearchNoHits}</div>
                )}
              {!wsSearchError && !wsSearchResult && !wsSearching && (
                <div className="apk-ws-empty">{t.apkWsSearchIdleHint}</div>
              )}
              {wsSearchResult?.hits.map((hit, idx) => (
                <button
                  key={`${hit.relPath}:${hit.lineNo}:${idx}`}
                  type="button"
                  className="apk-class-item apk-ws-hit-item"
                  title={`${hit.className}:${hit.lineNo}`}
                  onClick={() => onOpenWorkspaceHit(session.sessionId, hit.className, hit.lineNo)}
                >
                  <div className="apk-class-item-top">
                    <span className="apk-class-simple mono">
                      {hit.className.split(".").pop() || hit.className}
                    </span>
                    <span className="apk-class-meta mono">:{hit.lineNo}</span>
                  </div>
                  <div className="apk-ws-hit-preview mono">{hit.preview}</div>
                </button>
              ))}
            </div>
          ) : (
            <div
              ref={classListRef}
              className="apk-class-list"
              role="listbox"
              tabIndex={0}
              aria-label={t.apkSearchPlaceholder}
              aria-activedescendant={(() => {
                if (!selectedClass) return undefined;
                const idx = searchResult.items.findIndex((c) => c.className === selectedClass);
                return idx >= 0 ? `apk-class-opt-${idx}` : undefined;
              })()}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  onStepClassList(1);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  onStepClassList(-1);
                }
              }}
            >
              {searchResult.items.map((cls, idx) => {
                const active = selectedClass === cls.className;
                const kind = getClassKindBadge(cls.accessFlags);
                const displaySimple = cls.mappedOriginal
                  ? cls.mappedOriginal.split(".").pop()
                  : cls.simpleName;
                return (
                  <button
                    key={cls.className}
                    id={`apk-class-opt-${idx}`}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={active}
                    className={`apk-class-item ${active ? "active" : ""}`}
                    title={cls.className}
                    onClick={() => onOpenClass(session.sessionId, cls.className)}
                  >
                    <div className="apk-class-item-top">
                      <span className="apk-class-name-wrap">
                        <span className={`apk-kind-badge ${kind.cls}`} aria-hidden="true">
                          {kind.letter}
                        </span>
                        <span className="apk-class-simple mono">{displaySimple}</span>
                      </span>
                      <span className="apk-class-meta">
                        {cls.fieldCount}F/{cls.methodCount}M
                      </span>
                    </div>
                    <div className="apk-class-sub mono">
                      {cls.mappedOriginal && cls.mappedOriginal !== cls.className
                        ? `${cls.className} ← ${cls.mappedOriginal}`
                        : cls.packageName || cls.dexName}
                    </div>
                  </button>
                );
              })}
              {searchResult.totalMatched > searchResult.items.length && (
                <div className="apk-list-truncation">
                  <span>
                    {t.apkListTruncatedHint(searchResult.items.length, searchResult.totalMatched)}
                  </span>
                  {searchLimit < 2000 && (
                    <button
                      type="button"
                      className="ij-btn"
                      style={{ height: 22, fontSize: 11, padding: "0 10px" }}
                      onClick={onLoadMoreClasses}
                    >
                      {t.apkLoadMoreBtn(Math.min(2000, searchLimit + 250))}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </aside>
        <div
          className={`apk-sidebar-resizer ${isResizingSidebar ? "dragging" : ""}`}
          role="separator"
          aria-orientation="vertical"
          title={t.apkResizeSidebarTip}
          onMouseDown={onSidebarResizeDown}
          onDoubleClick={onSidebarReset}
        />
      </>
    );
  }
);

ApkClassSidebar.displayName = "ApkClassSidebar";
