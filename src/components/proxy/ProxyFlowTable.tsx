/**
 * @file 网络抓包虚拟滚动请求流表格组件（ProxyFlowTable）
 * 承载表头、可操作空态引导卡片、无匹配筛选提示与 `@tanstack/react-virtual` 虚拟化流列表及耗时瀑布条。
 */
import React from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import { Copy, Play, Radio, RotateCcw, RotateCw, Search, ShieldCheck } from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type { ProxyFlowSummary } from "../../types";
import { formatBytes } from "../../utils/formatters";
import type { ProxyCaModalTab } from "./ProxyCaModal";
import type { SplitLayout } from "./proxyStorage";

const WATERFALL_MAX_MS = 2000;

/** 将状态值映射为徽标语义样式类。 */
function statusToneClass(s: ProxyFlowSummary): string {
  if (s.tlsHandshakeFailed || s.state === "error") return "err";
  if (s.scheme === "ws" || s.scheme === "wss") return s.state === "active" ? "info" : "ok";
  if (s.status === null) return "muted";
  if (s.status >= 500) return "err";
  if (s.status >= 400) return "warn";
  if (s.status >= 300) return "muted";
  return "ok";
}

/** 格式化单条流耗时显示。 */
function formatDuration(s: ProxyFlowSummary): string {
  if (s.state === "pending" || s.state === "active") return "…";
  if (s.durationMs >= 1000) return `${(s.durationMs / 1000).toFixed(2)}s`;
  return `${s.durationMs}ms`;
}

export interface ProxyFlowTableProps {
  t: I18nMessages;
  listScrollRef: React.RefObject<HTMLDivElement | null>;
  rowVirtualizer: Virtualizer<HTMLDivElement, Element>;
  flows: ProxyFlowSummary[];
  totalCount: number;
  selectedFlowId: number | null;
  splitLayout: SplitLayout;
  splitRatio: number;
  isRunning: boolean;
  devicesLoaded: boolean;
  busyToggle: boolean;
  busyRestartApp: boolean;
  hasAttachedSerial: boolean;
  needsCaHint: boolean;
  hasActiveFilters: boolean;
  lanHint: string | null;
  onScroll: () => void;
  onToggleCapture: () => void;
  onRestartForegroundApp: () => void;
  onOpenCaModal: (tab: ProxyCaModalTab) => void;
  onCopy: (text: string) => void;
  onResetFilters: () => void;
  onSelectFlow: (id: number) => void;
  onContextMenuFlow: (row: ProxyFlowSummary, x: number, y: number) => void;
}

export const ProxyFlowTable: React.FC<ProxyFlowTableProps> = React.memo(
  ({
    t,
    listScrollRef,
    rowVirtualizer,
    flows,
    totalCount,
    selectedFlowId,
    splitLayout,
    splitRatio,
    isRunning,
    devicesLoaded,
    busyToggle,
    busyRestartApp,
    hasAttachedSerial,
    needsCaHint,
    hasActiveFilters,
    lanHint,
    onScroll,
    onToggleCapture,
    onRestartForegroundApp,
    onOpenCaModal,
    onCopy,
    onResetFilters,
    onSelectFlow,
    onContextMenuFlow,
  }) => {
    return (
      <div
        className="proxy-list-pane"
        style={
          splitLayout === "vertical"
            ? { height: `${splitRatio * 100}%` }
            : { width: `${splitRatio * 100}%` }
        }
      >
        <div ref={listScrollRef} className="proxy-list-scroll" onScroll={onScroll}>
          <div className="proxy-table-head mono">
            <span className="col-method">{t.proxyColMethod}</span>
            <span className="col-status">{t.proxyColStatus}</span>
            <span className="col-host">{t.proxyColHost}</span>
            <span className="col-path">{t.proxyColPath}</span>
            <span className="col-type">{t.proxyColType}</span>
            <span className="col-size">{t.proxyColSize}</span>
            <span className="col-time">{t.proxyColTime}</span>
          </div>
          {flows.length === 0 ? (
            <div className="proxy-empty-state">
              {totalCount === 0 ? (
                <div className="proxy-empty-card">
                  <Radio
                    size={28}
                    strokeWidth={1.3}
                    className={isRunning ? "proxy-empty-radio is-live" : "proxy-muted"}
                    style={isRunning ? undefined : { opacity: 0.45 }}
                    aria-hidden="true"
                  />
                  <div className="proxy-empty-title">
                    {isRunning ? t.proxyWaitingTrafficTitle : t.proxyEmptyTitle}
                  </div>
                  <div className="proxy-empty-hint">
                    {isRunning ? t.proxyWaitingTrafficHint : t.proxyEmptyHint}
                  </div>
                  <div className="proxy-empty-compat">{t.proxyEmptyCompatSummary}</div>
                  <div className="proxy-empty-actions">
                    {!isRunning ? (
                      <button
                        type="button"
                        className="ij-btn primary"
                        disabled={busyToggle || !devicesLoaded}
                        onClick={onToggleCapture}
                      >
                        <Play size={11} fill="currentColor" aria-hidden="true" />
                        <span>{t.proxyStartBtn}</span>
                      </button>
                    ) : (
                      hasAttachedSerial && (
                        <button
                          type="button"
                          className="ij-btn primary"
                          disabled={busyRestartApp || busyToggle}
                          title={t.proxyRestartAppTip}
                          onClick={onRestartForegroundApp}
                        >
                          <RotateCw
                            size={12}
                            strokeWidth={1.5}
                            className={busyRestartApp ? "spin-icon" : undefined}
                            aria-hidden="true"
                          />
                          <span>{t.proxyRestartAppBtn}</span>
                        </button>
                      )
                    )}
                    <button
                      type="button"
                      className="ij-btn"
                      onClick={() => onOpenCaModal("ca")}
                    >
                      <ShieldCheck size={12} strokeWidth={1.5} aria-hidden="true" />
                      <span>{needsCaHint ? t.proxyCaMissing : t.proxyEmptyOpenGuideBtn}</span>
                    </button>
                    <button
                      type="button"
                      className="ij-btn"
                      onClick={() => onOpenCaModal("app")}
                    >
                      <span>{t.proxyEmptyOpenAppBtn}</span>
                    </button>
                  </div>
                  {lanHint && (
                    <button
                      type="button"
                      className="proxy-empty-lan mono"
                      title={t.copyContent}
                      onClick={() => onCopy(lanHint)}
                    >
                      <span className="proxy-muted">{t.proxyLanAddressLabel}:</span>
                      <strong>{lanHint}</strong>
                      <Copy size={11} strokeWidth={1.5} aria-hidden="true" />
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <Search size={24} strokeWidth={1.4} className="proxy-muted" aria-hidden="true" />
                  <div className="proxy-empty-title">{t.proxyEmptyNoMatch}</div>
                  {hasActiveFilters && (
                    <button type="button" className="ij-btn" onClick={onResetFilters}>
                      <RotateCcw size={11} strokeWidth={1.5} aria-hidden="true" />
                      <span>{t.proxyResetFiltersBtn}</span>
                    </button>
                  )}
                </>
              )}
            </div>
          ) : (
            <div
              style={{
                height: rowVirtualizer.getTotalSize(),
                position: "relative",
                width: "100%",
                minWidth: 646,
              }}
            >
              {rowVirtualizer.getVirtualItems().map((vRow) => {
                const row = flows[vRow.index];
                if (!row) return null;
                const isSelected = row.id === selectedFlowId;
                const tone = statusToneClass(row);
                const isInFlight = row.state === "pending" || row.state === "active";
                const statusLabel =
                  row.state === "paused"
                    ? t.proxyTagPaused
                    : row.tlsHandshakeFailed
                      ? "TLS"
                      : row.state === "error"
                        ? "ERR"
                        : row.scheme === "ws" || row.scheme === "wss"
                          ? `WS(${row.wsFrameCount})`
                          : row.status !== null
                            ? String(row.status)
                            : "…";
                const rowTag =
                  row.rewrittenBy === "map_local"
                    ? t.proxyTagMock
                    : row.rewrittenBy === "map_remote"
                      ? t.proxyTagMap
                      : row.rewrittenBy === "breakpoint"
                        ? t.proxyTagBp
                        : row.rewrittenBy === "replay"
                          ? t.proxyTagReplay
                          : null;
                const durPct = isInFlight
                  ? 0
                  : Math.min(
                      100,
                      Math.max(4, Math.round((row.durationMs / WATERFALL_MAX_MS) * 100))
                    );
                const durTone =
                  row.durationMs >= 1500
                    ? "is-err"
                    : row.durationMs >= 500
                      ? "is-warn"
                      : "";
                return (
                  <button
                    key={row.id}
                    type="button"
                    className={`proxy-flow-row mono ${isSelected ? "is-selected" : ""} ${
                      row.tlsHandshakeFailed || row.state === "error"
                        ? "is-error"
                        : row.state === "paused"
                          ? "is-paused"
                          : ""
                    }`}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: vRow.size,
                      transform: `translateY(${vRow.start}px)`,
                    }}
                    onClick={() => onSelectFlow(row.id)}
                    onContextMenu={(ev) => {
                      ev.preventDefault();
                      onSelectFlow(row.id);
                      onContextMenuFlow(row, ev.clientX, ev.clientY);
                    }}
                  >
                    <span className={`col-method proxy-method-text is-${row.method.toLowerCase()}`}>
                      {row.method}
                    </span>
                    <span
                      className={`col-status proxy-status-text is-${
                        row.state === "paused" ? "warn" : tone
                      }`}
                    >
                      {isInFlight && <span className="proxy-row-pulse" aria-hidden="true" />}
                      {statusLabel}
                    </span>
                    <span className="col-host" title={row.host}>
                      {rowTag && <span className={`proxy-row-tag is-${row.rewrittenBy}`}>{rowTag}</span>}
                      {row.decrypted && (
                        <span
                          className={`proxy-row-tag ${
                            row.decryptStatus === "error"
                              ? "is-decrypt-err"
                              : row.decryptStatus === "sign_fail"
                                ? "is-decrypt-warn"
                                : "is-decrypt"
                          }`}
                        >
                          {row.decryptStatus === "error"
                            ? t.proxyTagDecErr
                            : row.decryptStatus === "sign_fail"
                              ? t.proxyTagDecSign
                              : t.proxyTagDec}
                        </span>
                      )}
                      {row.host}
                    </span>
                    <span className="col-path" title={row.url}>
                      {row.decryptLabel && (
                        <span className="proxy-decrypt-label-chip mono" title={row.decryptLabel}>
                          {row.decryptLabel}
                        </span>
                      )}
                      {row.path}
                    </span>
                    <span className="col-type" title={row.contentType}>
                      {row.isSse ? "SSE" : row.contentType || "—"}
                    </span>
                    <span className="col-size">{formatBytes(row.resSize)}</span>
                    <span className="col-time proxy-time-cell">
                      {!isInFlight && (
                        <span
                          className={`proxy-time-bar ${durTone}`}
                          style={{ width: `${durPct}%` }}
                          aria-hidden="true"
                        />
                      )}
                      <span className="proxy-time-text">{formatDuration(row)}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }
);

ProxyFlowTable.displayName = "ProxyFlowTable";
