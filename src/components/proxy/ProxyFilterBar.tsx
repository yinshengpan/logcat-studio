/**
 * @file 网络抓包窗口筛选栏与实时 TLS 握手失败提示条组件（ProxyFilterBar）
 */
import React from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  Columns2,
  Filter,
  RotateCcw,
  Rows2,
  Search,
  X,
} from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type { ProxyCaModalTab } from "./ProxyCaModal";
import type { SplitLayout } from "./proxyStorage";

export type ProxyStatusGroup = "all" | "2xx" | "3xx" | "4xx" | "5xx" | "ws" | "error";

export interface ProxyFilterBarProps {
  t: I18nMessages;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  hostFilterBtnRef: React.RefObject<HTMLButtonElement | null>;
  queryText: string;
  statusGroup: string;
  methodFilter: string;
  onlyJson: boolean;
  includeHostsCount: number;
  excludeHostsCount: number;
  showHostFilterPopover: boolean;
  hasActiveFilters: boolean;
  autoScroll: boolean;
  splitLayout: SplitLayout;
  sslModeLabel: string;
  tlsErrorCount: number;
  tlsBannerDismissed: boolean;
  onChangeQueryText: (q: string) => void;
  onChangeStatusGroup: (group: ProxyStatusGroup) => void;
  onChangeMethodFilter: (method: string) => void;
  onToggleOnlyJson: (checked: boolean) => void;
  onToggleHostFilterPopover: () => void;
  onResetFilters: () => void;
  onToggleAutoScroll: () => void;
  onToggleSplitLayout: () => void;
  onOpenCaModal: (tab: ProxyCaModalTab) => void;
  onDismissTlsBanner: () => void;
}

export const ProxyFilterBar: React.FC<ProxyFilterBarProps> = React.memo(
  ({
    t,
    searchInputRef,
    hostFilterBtnRef,
    queryText,
    statusGroup,
    methodFilter,
    onlyJson,
    includeHostsCount,
    excludeHostsCount,
    showHostFilterPopover,
    hasActiveFilters,
    autoScroll,
    splitLayout,
    sslModeLabel,
    tlsErrorCount,
    tlsBannerDismissed,
    onChangeQueryText,
    onChangeStatusGroup,
    onChangeMethodFilter,
    onToggleOnlyJson,
    onToggleHostFilterPopover,
    onResetFilters,
    onToggleAutoScroll,
    onToggleSplitLayout,
    onOpenCaModal,
    onDismissTlsBanner,
  }) => {
    const hostFilterCount = includeHostsCount + excludeHostsCount;
    return (
      <>
        <div className="proxy-filter-bar">
          <div className="proxy-search-wrap">
            <Search size={12} strokeWidth={1.5} className="proxy-search-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              className={`ij-input proxy-search-input mono ${queryText ? "has-clear" : ""}`}
              placeholder={t.proxyFilterPlaceholder}
              value={queryText}
              onChange={(e) => onChangeQueryText(e.target.value)}
            />
            {queryText && (
              <button
                type="button"
                className="proxy-search-clear"
                aria-label={t.close}
                onClick={() => {
                  onChangeQueryText("");
                  searchInputRef.current?.focus();
                }}
              >
                <X size={11} strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="proxy-pill-group" role="tablist" aria-label={t.proxyStatusFilterLabel}>
            {(
              [
                ["all", t.proxyStatusAll],
                ["2xx", "2xx"],
                ["3xx", "3xx"],
                ["4xx", "4xx"],
                ["5xx", "5xx"],
                ["ws", t.proxyStatusWs],
                ["error", t.proxyStatusErr],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={statusGroup === key}
                className={`proxy-filter-pill ${statusGroup === key ? "is-active" : ""}`}
                onClick={() => onChangeStatusGroup(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <select
            className="ij-input proxy-method-select mono"
            aria-label={t.proxyColMethod}
            value={methodFilter}
            onChange={(e) => onChangeMethodFilter(e.target.value)}
          >
            <option value="ALL">ALL</option>
            {["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "CONNECT"].map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>

          <label className="proxy-check-label">
            <input
              type="checkbox"
              checked={onlyJson}
              onChange={(e) => onToggleOnlyJson(e.target.checked)}
            />
            <span>{t.proxyJsonOnly}</span>
          </label>

          <button
            ref={hostFilterBtnRef}
            type="button"
            className={`ij-btn proxy-host-filter-btn ${hostFilterCount > 0 ? "is-active" : ""}`}
            aria-expanded={showHostFilterPopover}
            aria-haspopup="dialog"
            onClick={onToggleHostFilterPopover}
          >
            <Filter size={11} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyHostFilterBtn}</span>
            {hostFilterCount > 0 && (
              <span className="proxy-host-filter-count mono">
                {includeHostsCount > 0 ? `+${includeHostsCount}` : ""}
                {includeHostsCount > 0 && excludeHostsCount > 0 ? "/" : ""}
                {excludeHostsCount > 0 ? `-${excludeHostsCount}` : ""}
              </span>
            )}
          </button>

          {hasActiveFilters && (
            <button
              type="button"
              className="ij-btn"
              style={{ height: 22, fontSize: 11, padding: "0 7px" }}
              onClick={onResetFilters}
            >
              <RotateCcw size={11} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.proxyResetFiltersBtn}</span>
            </button>
          )}

          <div className="proxy-filter-right">
            <button
              type="button"
              className={`icon-btn proxy-tool-toggle ${autoScroll ? "is-active" : ""}`}
              title={t.proxyAutoScrollTip}
              aria-label={t.proxyAutoScrollTip}
              aria-pressed={autoScroll}
              onClick={onToggleAutoScroll}
            >
              <ArrowDownToLine size={13} strokeWidth={1.5} aria-hidden="true" />
            </button>

            <button
              type="button"
              className="icon-btn proxy-tool-toggle"
              title={
                splitLayout === "horizontal"
                  ? t.proxyLayoutVerticalTip
                  : t.proxyLayoutHorizontalTip
              }
              aria-label={
                splitLayout === "horizontal"
                  ? t.proxyLayoutVerticalTip
                  : t.proxyLayoutHorizontalTip
              }
              onClick={onToggleSplitLayout}
            >
              {splitLayout === "horizontal" ? (
                <Rows2 size={13} strokeWidth={1.5} aria-hidden="true" />
              ) : (
                <Columns2 size={13} strokeWidth={1.5} aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              className="tw-badge muted proxy-ssl-badge"
              onClick={() => onOpenCaModal("ssl")}
            >
              SSL: {sslModeLabel}
            </button>
          </div>
        </div>

        {tlsErrorCount > 0 && !tlsBannerDismissed && (
          <div className="proxy-tls-banner" role="status">
            <div className="proxy-tls-banner-main">
              <AlertTriangle
                size={13}
                strokeWidth={1.6}
                style={{ marginTop: 2, flexShrink: 0 }}
                aria-hidden="true"
              />
              <div>
                <strong>{t.proxyTlsBannerTitle(tlsErrorCount)}</strong>
                <span className="proxy-tls-banner-desc">{t.proxyTlsBannerDesc}</span>
              </div>
            </div>
            <div className="proxy-tls-banner-actions">
              <button
                type="button"
                className="ij-btn proxy-mini-toggle"
                onClick={() => onOpenCaModal("app")}
              >
                {t.proxyTlsBannerCheckBtn}
              </button>
              <button
                type="button"
                className="ij-btn proxy-mini-toggle"
                onClick={() => onOpenCaModal("ssl")}
              >
                {t.proxyTlsBannerSslBtn}
              </button>
              <button
                type="button"
                className="ij-btn proxy-mini-toggle"
                onClick={() => onOpenCaModal("ca")}
              >
                {t.proxyTlsBannerCaBtn}
              </button>
              <button
                type="button"
                className="icon-btn proxy-mini-icon-btn"
                aria-label={t.close}
                onClick={onDismissTlsBanner}
              >
                <X size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </>
    );
  }
);

ProxyFilterBar.displayName = "ProxyFilterBar";
