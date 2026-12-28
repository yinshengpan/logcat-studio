/**
 * @file 单条抓包流详情面板组件（ProxyFlowDetailPane）
 * 展示 Overview（4 格核心指标卡 + KV 表）、Request（可折叠限高 Query Params / Headers + Body）、
 * Response（可折叠限高 Headers + Body）以及 WebSocket 实时 Messages 帧列表；
 * 正文渲染委托给 `ProxyBodyViewer`，支持 Form / JSON Tree / Pretty / XML / SVG / Multipart / 放大弹窗与导出保存。
 */
import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Copy,
  FlaskConical,
  Loader2,
  Maximize2,
  Pencil,
  Repeat2,
  ScrollText,
  ShieldOff,
  X,
} from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type {
  ProxyDecodedBody,
  ProxyDecryptedView,
  ProxyFlowDetail,
  ProxyHeaderPair,
} from "../../types";
import { formatBytes } from "../../utils/formatters";
import { JsonCodeView } from "../JsonCodeView";
import { tryParseEmbeddedJson } from "./proxyBodyParsers";
import { makeVirtualJsonBody } from "./proxyHelpers";
import {
  ProxyBodyExpandModal,
  ProxyBodyViewer,
  type SaveBodyOptions,
} from "./ProxyBodyViewer";

type DetailTab = "overview" | "request" | "response" | "messages";
type WsDirFilter = "all" | "send" | "recv";

/** 详情面板可持久化的折叠与排版偏好 */
export interface ProxyDetailSectionPrefs {
  reqHeadersOpen: boolean;
  resHeadersOpen: boolean;
  queryOpen: boolean;
  bodyLineNumbers: boolean;
}

export interface ProxyFlowDetailPaneProps {
  detail: ProxyFlowDetail | null;
  loading: boolean;
  error: string | null;
  attachedSerial: string;
  sectionPrefs?: ProxyDetailSectionPrefs;
  onUpdateSectionPrefs?: (patch: Partial<ProxyDetailSectionPrefs>) => void;
  onSaveBody?: (opts: SaveBodyOptions) => void;
  onCopy: (text: string) => void;
  onAddPassthrough: (host: string) => void;
  onJumpToLogcat: (detail: ProxyFlowDetail) => void;
  onRepeat?: (detail: ProxyFlowDetail) => void;
  onEditReplay?: (detail: ProxyFlowDetail) => void;
  onMockLocal?: (detail: ProxyFlowDetail) => void;
  onOpenCaGuide?: (tab: "ca" | "app" | "ssl") => void;
  onClose?: () => void;
  t: I18nMessages;
}

/** 可折叠且限高滚动的键值对表格区块（用于 Query Params 与 Headers），支持点击值复制与内嵌 JSON 预览。 */
const CollapsibleKvSection: React.FC<{
  title: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  rows: Array<{ name: string; value: string }>;
  emptyLabel: string;
  copyLabel: string;
  detectEmbeddedJson?: boolean;
  resetKey?: string;
  onInspectJson?: (title: string, jsonText: string) => void;
  onCopy: (text: string) => void;
  t: I18nMessages;
}> = ({
  title,
  count,
  open,
  onToggle,
  rows,
  emptyLabel,
  copyLabel,
  detectEmbeddedJson = false,
  resetKey,
  onInspectJson,
  onCopy,
  t,
}) => {
  const [expandedIndices, setExpandedIndices] = useState<Set<number>>(() => new Set());

  useEffect(() => {
    setExpandedIndices(new Set());
  }, [resetKey]);

  return (
    <section className="proxy-collapsible-sec">
      <button
        type="button"
        className="proxy-collapsible-head"
        aria-expanded={open}
        onClick={onToggle}
      >
        {open ? (
          <ChevronDown size={13} strokeWidth={1.5} aria-hidden="true" />
        ) : (
          <ChevronRight size={13} strokeWidth={1.5} aria-hidden="true" />
        )}
        <span className="proxy-subhead-label">{title}</span>
        <span className="tw-nav-meta mono">{count}</span>
      </button>
      {open &&
        (rows.length === 0 ? (
          <div className="proxy-muted proxy-empty-small">{emptyLabel}</div>
        ) : (
          <div className="proxy-kv-scroll">
            <table className="proxy-kv-table mono">
              <tbody>
                {rows.map((h, i) => {
                  const emb = detectEmbeddedJson ? tryParseEmbeddedJson(h.value) : null;
                  const isJsonOpen = Boolean(emb && expandedIndices.has(i));
                  const prettyJson = isJsonOpen && emb ? JSON.stringify(emb.parsed, null, 2) : "";
                  return (
                    <React.Fragment key={`${h.name}-${i}`}>
                      <tr>
                        <td className="proxy-kv-k">{h.name}</td>
                        <td className="proxy-kv-v">
                          <div className={emb ? "proxy-form-val-row" : undefined}>
                            <button
                              type="button"
                              className={`proxy-kv-copy-btn mono${emb ? " proxy-form-val-text" : ""}`}
                              title={copyLabel}
                              onClick={() => onCopy(h.value)}
                            >
                              {h.value}
                            </button>
                            {emb && (
                              <span className="proxy-form-row-actions">
                                <button
                                  type="button"
                                  className={`proxy-form-json-badge ${isJsonOpen ? "is-active" : ""}`}
                                  aria-expanded={isJsonOpen}
                                  onClick={() =>
                                    setExpandedIndices((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(i)) next.delete(i);
                                      else next.add(i);
                                      return next;
                                    })
                                  }
                                >
                                  {isJsonOpen ? (
                                    <ChevronDown size={10} strokeWidth={1.6} aria-hidden="true" />
                                  ) : (
                                    <ChevronRight size={10} strokeWidth={1.6} aria-hidden="true" />
                                  )}
                                  <span>
                                    JSON {emb.isArray ? `[${emb.itemCount}]` : `{${emb.itemCount}}`}
                                  </span>
                                </button>
                                {onInspectJson && (
                                  <button
                                    type="button"
                                    className="icon-btn proxy-mini-icon-btn"
                                    title={t.proxyBodyExpandModalBtn}
                                    aria-label={t.proxyBodyExpandModalBtn}
                                    onClick={() =>
                                      onInspectJson(h.name, JSON.stringify(emb.parsed, null, 2))
                                    }
                                  >
                                    <Maximize2 size={10} strokeWidth={1.5} aria-hidden="true" />
                                  </button>
                                )}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                      {isJsonOpen && emb && (
                        <tr className="proxy-form-json-row">
                          <td colSpan={2} className="proxy-form-json-cell">
                            <div className="proxy-form-json-panel">
                              <div className="proxy-form-json-head">
                                <span className="proxy-muted mono" style={{ fontSize: 10.5 }}>
                                  JSON {emb.isArray ? `[${emb.itemCount}]` : `{${emb.itemCount}}`}
                                </span>
                                <div className="proxy-body-controls">
                                  <button
                                    type="button"
                                    className="ij-btn proxy-mini-toggle"
                                    onClick={() => onCopy(prettyJson)}
                                  >
                                    <Copy size={10} strokeWidth={1.5} aria-hidden="true" />
                                    <span>{t.copyContent}</span>
                                  </button>
                                  {onInspectJson && (
                                    <button
                                      type="button"
                                      className="ij-btn proxy-mini-toggle"
                                      onClick={() => onInspectJson(h.name, prettyJson)}
                                    >
                                      <Maximize2 size={10} strokeWidth={1.5} aria-hidden="true" />
                                      <span>{t.proxyBodyExpandModalBtn}</span>
                                    </button>
                                  )}
                                </div>
                              </div>
                              <div className="proxy-form-json-code">
                                <JsonCodeView
                                  text={prettyJson}
                                  isJson
                                  matches={[]}
                                  activeHit={-1}
                                />
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}
    </section>
  );
};

/** 格式化时间戳为 `HH:MM:SS.mmm`。 */
function formatTimeMs(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(
    d.getMilliseconds(),
    3
  )}`;
}

/** 安全解析 URL 查询参数列表。 */
function parseQueryParams(rawUrl: string): ProxyHeaderPair[] {
  try {
    const u = new URL(rawUrl);
    const out: ProxyHeaderPair[] = [];
    u.searchParams.forEach((value, name) => {
      out.push({ name, value });
    });
    return out;
  } catch {
    return [];
  }
}

/** 安全递归展开 JSON 字符串中嵌套的转义 JSON 对象/数组（仅用于展示视图）。 */
function expandNestedJsonStrings(text: string): { text: string; count: number } {
  const MAX_DEPTH = 8;
  const MAX_CHARS = 2 * 1024 * 1024;
  if (!text || text.length > MAX_CHARS) {
    return { text, count: 0 };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { text, count: 0 };
  }
  let count = 0;
  const walk = (val: unknown, depth: number): unknown => {
    if (depth >= MAX_DEPTH) return val;
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      ) {
        try {
          const inner = JSON.parse(trimmed);
          if (inner && typeof inner === "object") {
            count += 1;
            return walk(inner, depth + 1);
          }
        } catch {
          return val;
        }
      }
      return val;
    }
    if (Array.isArray(val)) {
      return val.map((item) => walk(item, depth + 1));
    }
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = walk(v, depth + 1);
      }
      return out;
    }
    return val;
  };
  const next = walk(parsed, 0);
  if (count === 0) {
    return { text, count: 0 };
  }
  try {
    const formatted = JSON.stringify(next, null, 2);
    return formatted.length <= MAX_CHARS
      ? { text: formatted, count }
      : { text, count: 0 };
  } catch {
    return { text, count: 0 };
  }
}

/** 可切换「已解密 / 原始密文」的正文渲染包装区，展示算法、验签、GZIP、batch 状态与诊断提示。 */
const DecryptableBodySection: React.FC<{
  rawBody: ProxyDecodedBody;
  decrypted?: ProxyDecryptedView | null;
  resetKey: string;
  flowId: number;
  side: "request" | "response";
  title: string;
  lineNumbers: boolean;
  onToggleLineNumbers: (next: boolean) => void;
  onCopy: (text: string) => void;
  onSaveBody?: (opts: SaveBodyOptions) => void;
  t: I18nMessages;
}> = ({
  rawBody,
  decrypted,
  resetKey,
  flowId,
  side,
  title,
  lineNumbers,
  onToggleLineNumbers,
  onCopy,
  onSaveBody,
  t,
}) => {
  const [viewMode, setViewMode] = useState<"decrypted" | "raw">("decrypted");
  const [expandNested, setExpandNested] = useState(false);

  useEffect(() => {
    setViewMode("decrypted");
    setExpandNested(false);
  }, [resetKey]);

  const nestedInfo = useMemo(() => {
    if (!decrypted || decrypted.status !== "ok" || decrypted.body?.kind !== "json" || !decrypted.body.text) {
      return { text: "", count: 0 };
    }
    return expandNestedJsonStrings(decrypted.body.text);
  }, [decrypted]);

  if (!decrypted) {
    return (
      <ProxyBodyViewer
        body={rawBody}
        resetKey={resetKey}
        flowId={flowId}
        side={side}
        title={title}
        lineNumbers={lineNumbers}
        onToggleLineNumbers={onToggleLineNumbers}
        onCopy={onCopy}
        onSaveBody={onSaveBody}
        t={t}
      />
    );
  }

  const showingDecrypted = viewMode === "decrypted";
  const batchErrors = decrypted.batchErrors ?? [];
  const warnings = decrypted.warnings ?? [];
  const hasPartialBatch =
    typeof decrypted.batchTotalCount === "number" &&
    (decrypted.batchDecryptedCount ?? 0) < decrypted.batchTotalCount;
  const activeDecBody =
    decrypted.status === "ok" && decrypted.body
      ? expandNested && nestedInfo.count > 0
        ? { ...decrypted.body, text: nestedInfo.text }
        : decrypted.body
      : rawBody;

  return (
    <>
      <div className="proxy-decrypt-bar">
        <div className="proxy-pill-group" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={showingDecrypted}
            className={`proxy-filter-pill ${showingDecrypted ? "is-active" : ""}`}
            onClick={() => setViewMode("decrypted")}
          >
            {t.proxyDecryptViewDecrypted}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={!showingDecrypted}
            className={`proxy-filter-pill ${!showingDecrypted ? "is-active" : ""}`}
            onClick={() => setViewMode("raw")}
          >
            {t.proxyDecryptViewRaw}
          </button>
        </div>
        <div className="proxy-decrypt-pills">
          {showingDecrypted && nestedInfo.count > 0 && (
            <button
              type="button"
              className={`ij-btn proxy-mini-toggle ${expandNested ? "is-active" : ""}`}
              onClick={() => setExpandNested((v) => !v)}
            >
              {expandNested
                ? t.proxyDecryptCollapseNestedBtn
                : `${t.proxyDecryptExpandNestedBtn} (${nestedInfo.count})`}
            </button>
          )}
          <span className="tw-badge mono accent">{decrypted.algorithm}</span>
          {decrypted.signatureValid === true && (
            <span className="tw-badge mono ok">{t.proxyDecryptSignOk}</span>
          )}
          {decrypted.signatureValid === false && (
            <span className="tw-badge mono err">{t.proxyDecryptSignFail}</span>
          )}
          {decrypted.gunzipped && <span className="tw-badge mono ok">GZIP</span>}
          {typeof decrypted.batchTotalCount === "number" && (
            <span className={`tw-badge mono ${hasPartialBatch ? "warn" : "ok"}`}>
              {t.proxyDecryptBatchTag(
                decrypted.batchDecryptedCount ?? 0,
                decrypted.batchTotalCount
              )}
            </span>
          )}
        </div>
      </div>

      {showingDecrypted && warnings.length > 0 && (
        <div className="proxy-inline-note is-warn">
          <AlertTriangle size={13} strokeWidth={1.5} aria-hidden="true" />
          <span style={{ flex: 1 }}>
            {t.proxyDecryptWarningsPrefix}: {warnings.join(" · ")}
          </span>
        </div>
      )}

      {showingDecrypted && batchErrors.length > 0 && (
        <details className="proxy-decrypt-diag">
          <summary>{t.proxyDecryptBatchErrorsTitle(batchErrors.length)}</summary>
          <ul className="mono">
            {batchErrors.map((err, i) => (
              <li key={i}>{err}</li>
            ))}
          </ul>
        </details>
      )}

      {showingDecrypted && decrypted.status === "error" ? (
        <div className="proxy-inline-note is-warn">
          <AlertTriangle size={13} strokeWidth={1.5} aria-hidden="true" />
          <span style={{ flex: 1 }}>
            {t.proxyDecryptFailedPrefix}: {decrypted.error || "Unknown error"}
          </span>
          <button
            type="button"
            className="ij-btn proxy-mini-toggle"
            onClick={() => setViewMode("raw")}
          >
            {t.proxyDecryptViewRaw}
          </button>
        </div>
      ) : (
        <ProxyBodyViewer
          body={showingDecrypted ? activeDecBody : rawBody}
          resetKey={
            showingDecrypted
              ? `${resetKey}-dec${expandNested ? "-exp" : ""}`
              : `${resetKey}-raw`
          }
          flowId={flowId}
          side={side}
          title={title}
          lineNumbers={lineNumbers}
          onToggleLineNumbers={onToggleLineNumbers}
          onCopy={onCopy}
          onSaveBody={showingDecrypted ? undefined : onSaveBody}
          t={t}
        />
      )}
    </>
  );
};

/** 单条抓包流右侧/底部详情面板组件。 */
export const ProxyFlowDetailPane: React.FC<ProxyFlowDetailPaneProps> = ({
  detail,
  loading,
  error,
  attachedSerial,
  sectionPrefs,
  onUpdateSectionPrefs,
  onSaveBody,
  onCopy,
  onAddPassthrough,
  onJumpToLogcat,
  onRepeat,
  onEditReplay,
  onMockLocal,
  onOpenCaGuide,
  onClose,
  t,
}) => {
  const isWs = detail?.summary.scheme === "ws" || detail?.summary.scheme === "wss";
  const [tab, setTab] = useState<DetailTab>("response");
  const [selectedWsId, setSelectedWsId] = useState<number | null>(null);
  const [wsDirFilter, setWsDirFilter] = useState<WsDirFilter>("all");
  const [localQueryOpen, setLocalQueryOpen] = useState(true);
  const [localReqHeadersOpen, setLocalReqHeadersOpen] = useState(true);
  const [localResHeadersOpen, setLocalResHeadersOpen] = useState(true);
  const [localLineNumbers, setLocalLineNumbers] = useState(false);
  const [inspectJsonModal, setInspectJsonModal] = useState<{
    title: string;
    jsonText: string;
  } | null>(null);

  const queryOpen = sectionPrefs?.queryOpen ?? localQueryOpen;
  const reqHeadersOpen = sectionPrefs?.reqHeadersOpen ?? localReqHeadersOpen;
  const resHeadersOpen = sectionPrefs?.resHeadersOpen ?? localResHeadersOpen;
  const bodyLineNumbers = sectionPrefs?.bodyLineNumbers ?? localLineNumbers;

  const toggleQueryOpen = () => {
    const next = !queryOpen;
    setLocalQueryOpen(next);
    onUpdateSectionPrefs?.({ queryOpen: next });
  };
  const toggleReqHeadersOpen = () => {
    const next = !reqHeadersOpen;
    setLocalReqHeadersOpen(next);
    onUpdateSectionPrefs?.({ reqHeadersOpen: next });
  };
  const toggleResHeadersOpen = () => {
    const next = !resHeadersOpen;
    setLocalResHeadersOpen(next);
    onUpdateSectionPrefs?.({ resHeadersOpen: next });
  };
  const handleToggleLineNumbers = (next: boolean) => {
    setLocalLineNumbers(next);
    onUpdateSectionPrefs?.({ bodyLineNumbers: next });
  };

  const flowId = detail?.summary.id ?? null;

  // 切换抓包流时重置 WebSocket 帧选择与方向过滤，防止旧状态残留
  useEffect(() => {
    setSelectedWsId(null);
    setWsDirFilter("all");
  }, [flowId]);

  const queryParams = useMemo(
    () => (detail?.summary.url ? parseQueryParams(detail.summary.url) : []),
    [detail?.summary.url]
  );

  const filteredWsFrames = useMemo(() => {
    if (!detail) return [];
    if (wsDirFilter === "all") return detail.wsFrames;
    return detail.wsFrames.filter((fr) => fr.direction === wsDirFilter);
  }, [detail, wsDirFilter]);

  const effectiveTab: DetailTab = tab === "messages" && !isWs ? "response" : tab;

  if (loading && !detail) {
    return (
      <div className="proxy-detail-empty">
        <Loader2 size={18} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
      </div>
    );
  }
  if (error) {
    return <div className="proxy-detail-empty is-error">{error}</div>;
  }
  if (!detail) {
    return <div className="proxy-detail-empty">{t.proxySelectFlowHint}</div>;
  }

  const s = detail.summary;
  const activeWsFrame =
    filteredWsFrames.find((f) => f.id === selectedWsId) ??
    filteredWsFrames[filteredWsFrames.length - 1] ??
    null;

  const statusTone =
    s.tlsHandshakeFailed || s.state === "error"
      ? "err"
      : s.status === null
        ? "muted"
        : s.status >= 500
          ? "err"
          : s.status >= 400
            ? "warn"
            : s.status >= 300
              ? "muted"
              : "ok";

  const canHttpDebug =
    (s.scheme === "http" || s.scheme === "https") && s.method !== "CONNECT";

  const wsFrameBody: ProxyDecodedBody | null = activeWsFrame
    ? activeWsFrame.payloadText
      ? {
          kind: activeWsFrame.isJson ? "json" : "text",
          mime: activeWsFrame.isJson ? "application/json" : activeWsFrame.opcode,
          encoding: null,
          text: activeWsFrame.payloadText,
          dataUri: null,
          rawSize: activeWsFrame.size,
          decodedSize: activeWsFrame.size,
          truncated: activeWsFrame.truncated,
        }
      : {
          kind: "empty",
          mime: activeWsFrame.opcode,
          encoding: null,
          text: null,
          dataUri: null,
          rawSize: activeWsFrame.size,
          decodedSize: 0,
          truncated: activeWsFrame.truncated,
        }
    : null;

  return (
    <div className="proxy-detail-root">
      <div className="proxy-detail-head">
        <div className="proxy-detail-url-row">
          <span className={`tw-badge mono proxy-method-badge is-${s.method.toLowerCase()}`}>
            {s.method}
          </span>
          {s.status !== null && (
            <span className={`tw-badge mono ${statusTone}`}>{s.status}</span>
          )}
          {s.rewrittenBy && (
            <span
              className={`tw-badge mono ${
                s.rewrittenBy === "map_local"
                  ? "ok"
                  : s.rewrittenBy === "breakpoint"
                    ? "warn"
                    : "accent"
              }`}
            >
              {s.rewrittenBy === "map_local"
                ? t.proxyTagMock
                : s.rewrittenBy === "map_remote"
                  ? t.proxyTagMap
                  : s.rewrittenBy === "breakpoint"
                    ? t.proxyTagBp
                    : t.proxyTagReplay}
            </span>
          )}
          <span className="proxy-detail-url mono" title={s.url}>
            {s.url}
          </span>
          {loading && (
            <Loader2 size={12} strokeWidth={1.5} className="spin-icon proxy-muted" aria-hidden="true" />
          )}
          {onClose && (
            <button
              type="button"
              className="icon-btn proxy-mini-icon-btn"
              title={t.proxyCloseDetailTip}
              aria-label={t.proxyCloseDetailTip}
              onClick={onClose}
            >
              <X size={13} strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="proxy-detail-actions">
          <button
            type="button"
            className="ij-btn"
            style={{ height: 22, fontSize: 11 }}
            onClick={() => onCopy(s.url)}
          >
            <Copy size={11} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyCopyUrlBtn}</span>
          </button>
          <button
            type="button"
            className="ij-btn"
            style={{ height: 22, fontSize: 11 }}
            onClick={() => onCopy(detail.curl)}
          >
            <Copy size={11} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyCopyCurlBtn}</span>
          </button>

          {canHttpDebug && (onRepeat || onEditReplay || onMockLocal) && (
            <>
              <span className="proxy-action-sep" aria-hidden="true" />
              {onRepeat && (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() => onRepeat(detail)}
                >
                  <Repeat2 size={11} strokeWidth={1.5} aria-hidden="true" />
                  <span>{t.proxyRepeatBtn}</span>
                </button>
              )}
              {onEditReplay && (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() => onEditReplay(detail)}
                >
                  <Pencil size={11} strokeWidth={1.5} aria-hidden="true" />
                  <span>{t.proxyEditReplayBtn}</span>
                </button>
              )}
              {onMockLocal && (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() => onMockLocal(detail)}
                >
                  <FlaskConical size={11} strokeWidth={1.5} aria-hidden="true" />
                  <span>{t.proxyMockLocalBtn}</span>
                </button>
              )}
            </>
          )}

          <span className="proxy-action-sep" aria-hidden="true" />
          <button
            type="button"
            className="ij-btn"
            style={{ height: 22, fontSize: 11 }}
            disabled={!attachedSerial}
            onClick={() => onJumpToLogcat(detail)}
          >
            <ScrollText size={11} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyJumpLogcatBtn}</span>
          </button>
          {s.tlsHandshakeFailed && (
            <button
              type="button"
              className="ij-btn primary"
              style={{ height: 22, fontSize: 11 }}
              onClick={() => onAddPassthrough(s.host)}
            >
              <ShieldOff size={11} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.proxyAddPassthroughBtn}</span>
            </button>
          )}
        </div>
      </div>

      {s.tlsHandshakeFailed && (
        <div className="proxy-inline-note is-warn" style={{ margin: "6px 10px 0", flexWrap: "wrap" }}>
          <AlertTriangle size={13} strokeWidth={1.5} aria-hidden="true" />
          <span style={{ flex: "1 1 260px" }}>{t.proxyTlsErrorHint}</span>
          {onOpenCaGuide && (
            <span className="proxy-inline-note-actions">
              <button
                type="button"
                className="ij-btn proxy-mini-toggle"
                onClick={() => onOpenCaGuide("app")}
              >
                {t.proxyTlsDetailGuideBtn}
              </button>
            </span>
          )}
        </div>
      )}

      <div className="proxy-detail-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={effectiveTab === "overview"}
          className={`crash-filter-tab ${effectiveTab === "overview" ? "active" : ""}`}
          onClick={() => setTab("overview")}
        >
          {t.proxyTabOverview}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={effectiveTab === "request"}
          className={`crash-filter-tab ${effectiveTab === "request" ? "active" : ""}`}
          onClick={() => setTab("request")}
        >
          {t.proxyTabRequest}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={effectiveTab === "response"}
          className={`crash-filter-tab ${effectiveTab === "response" ? "active" : ""}`}
          onClick={() => setTab("response")}
        >
          {t.proxyTabResponse}
        </button>
        {isWs && (
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === "messages"}
            className={`crash-filter-tab ${effectiveTab === "messages" ? "active" : ""}`}
            onClick={() => setTab("messages")}
          >
            {t.proxyTabMessages(detail.wsFrames.length)}
          </button>
        )}
      </div>

      <div className="proxy-detail-scroll">
        {effectiveTab === "overview" && (
          <div className="proxy-section-stack">
            <div className="proxy-overview-metrics">
              <div className="proxy-metric-tile">
                <span className="proxy-metric-label">{t.proxyColStatus}</span>
                <span className={`proxy-metric-val mono is-${statusTone}`}>
                  {s.tlsHandshakeFailed ? "TLS" : (s.status ?? s.state)}
                </span>
              </div>
              <div className="proxy-metric-tile">
                <span className="proxy-metric-label">{t.proxyColTime}</span>
                <span className="proxy-metric-val mono">
                  {s.durationMs >= 1000
                    ? `${(s.durationMs / 1000).toFixed(2)}s`
                    : `${s.durationMs}ms`}
                </span>
              </div>
              <div className="proxy-metric-tile">
                <span className="proxy-metric-label">{t.proxyOverviewSize}</span>
                <span className="proxy-metric-val mono">
                  {formatBytes(s.reqSize)} → {formatBytes(s.resSize)}
                </span>
              </div>
              <div className="proxy-metric-tile">
                <span className="proxy-metric-label">{t.proxyOverviewProtocol}</span>
                <span className="proxy-metric-val mono">
                  {s.scheme.toUpperCase()} :{s.port}
                </span>
              </div>
            </div>

            <table className="proxy-kv-table mono">
              <tbody>
                <tr>
                  <td className="proxy-kv-k">URL</td>
                  <td className="proxy-kv-v">
                    <button
                      type="button"
                      className="proxy-kv-copy-btn mono"
                      title={t.copyContent}
                      onClick={() => onCopy(s.url)}
                    >
                      {s.url}
                    </button>
                  </td>
                </tr>
                <tr>
                  <td className="proxy-kv-k">{t.proxyColMethod}</td>
                  <td className="proxy-kv-v">{s.method}</td>
                </tr>
                <tr>
                  <td className="proxy-kv-k">{t.proxyColStatus}</td>
                  <td className="proxy-kv-v">{s.status ?? s.state}</td>
                </tr>
                <tr>
                  <td className="proxy-kv-k">{t.proxyColHost}</td>
                  <td className="proxy-kv-v">
                    {s.host}:{s.port}
                  </td>
                </tr>
                <tr>
                  <td className="proxy-kv-k">{t.proxyOverviewProtocol}</td>
                  <td className="proxy-kv-v">{s.scheme.toUpperCase()}</td>
                </tr>
                <tr>
                  <td className="proxy-kv-k">{t.proxyOverviewStarted}</td>
                  <td className="proxy-kv-v">{formatTimeMs(s.startedAtMs)}</td>
                </tr>
                <tr>
                  <td className="proxy-kv-k">{t.proxyColTime}</td>
                  <td className="proxy-kv-v">{s.durationMs} ms</td>
                </tr>
                <tr>
                  <td className="proxy-kv-k">{t.proxyOverviewSize}</td>
                  <td className="proxy-kv-v">
                    {formatBytes(s.reqSize)} / {formatBytes(s.resSize)}
                  </td>
                </tr>
                {s.error && (
                  <tr>
                    <td className="proxy-kv-k">{t.proxyOverviewError}</td>
                    <td className="proxy-kv-v proxy-err-text">{s.error}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {effectiveTab === "request" && (
          <div className="proxy-section-stack">
            {queryParams.length > 0 && (
              <CollapsibleKvSection
                title={t.proxyQueryParamsTitle}
                count={queryParams.length}
                open={queryOpen}
                onToggle={toggleQueryOpen}
                rows={queryParams}
                emptyLabel={t.proxyNoBody}
                copyLabel={t.copyContent}
                detectEmbeddedJson
                resetKey={String(s.id)}
                onInspectJson={(name, jsonText) =>
                  setInspectJsonModal({ title: name, jsonText })
                }
                onCopy={onCopy}
                t={t}
              />
            )}
            <CollapsibleKvSection
              title={t.proxyHeadersTitle}
              count={detail.reqHeaders.length}
              open={reqHeadersOpen}
              onToggle={toggleReqHeadersOpen}
              rows={detail.reqHeaders}
              emptyLabel={t.proxyNoBody}
              copyLabel={t.copyContent}
              resetKey={String(s.id)}
              onCopy={onCopy}
              t={t}
            />
            <div className="proxy-subhead">{t.proxyBodyTitle}</div>
            <DecryptableBodySection
              rawBody={detail.reqBody}
              decrypted={detail.reqDecrypted}
              resetKey={`req-${s.id}`}
              flowId={s.id}
              side="request"
              title={`${t.proxyTabRequest} ${t.proxyBodyTitle} · ${s.method} ${s.path}`}
              lineNumbers={bodyLineNumbers}
              onToggleLineNumbers={handleToggleLineNumbers}
              onCopy={onCopy}
              onSaveBody={onSaveBody}
              t={t}
            />
          </div>
        )}

        {effectiveTab === "response" && (
          <div className="proxy-section-stack">
            <CollapsibleKvSection
              title={t.proxyHeadersTitle}
              count={detail.resHeaders.length}
              open={resHeadersOpen}
              onToggle={toggleResHeadersOpen}
              rows={detail.resHeaders}
              emptyLabel={t.proxyNoBody}
              copyLabel={t.copyContent}
              resetKey={String(s.id)}
              onCopy={onCopy}
              t={t}
            />
            <div className="proxy-subhead">{t.proxyBodyTitle}</div>
            <DecryptableBodySection
              rawBody={detail.resBody}
              decrypted={detail.resDecrypted}
              resetKey={`res-${s.id}`}
              flowId={s.id}
              side="response"
              title={`${t.proxyTabResponse} ${t.proxyBodyTitle} · ${s.method} ${s.path}`}
              lineNumbers={bodyLineNumbers}
              onToggleLineNumbers={handleToggleLineNumbers}
              onCopy={onCopy}
              onSaveBody={onSaveBody}
              t={t}
            />
          </div>
        )}

        {effectiveTab === "messages" && (
          <div className="proxy-ws-layout">
            <div className="proxy-ws-filter-row">
              <div className="proxy-pill-group" role="tablist">
                {(
                  [
                    ["all", t.proxyWsFilterAll],
                    ["send", t.proxyWsSend],
                    ["recv", t.proxyWsRecv],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={wsDirFilter === key}
                    className={`proxy-filter-pill ${wsDirFilter === key ? "is-active" : ""}`}
                    onClick={() => setWsDirFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="proxy-muted mono" style={{ fontSize: 11 }}>
                {filteredWsFrames.length} / {detail.wsFrames.length}
              </span>
            </div>

            {filteredWsFrames.length === 0 ? (
              <div className="proxy-muted proxy-empty-small">{t.proxyWsEmpty}</div>
            ) : (
              <>
                <div className="proxy-ws-list">
                  {filteredWsFrames.map((fr) => (
                    <button
                      key={fr.id}
                      type="button"
                      className={`proxy-ws-row mono ${
                        activeWsFrame?.id === fr.id ? "is-selected" : ""
                      }`}
                      onClick={() => setSelectedWsId(fr.id)}
                    >
                      <span
                        className={`proxy-ws-dir ${
                          fr.direction === "send" ? "is-send" : "is-recv"
                        }`}
                      >
                        {fr.direction === "send" ? (
                          <ArrowUpRight size={11} strokeWidth={1.5} aria-hidden="true" />
                        ) : (
                          <ArrowDownLeft size={11} strokeWidth={1.5} aria-hidden="true" />
                        )}
                        {fr.direction === "send" ? t.proxyWsSend : t.proxyWsRecv}
                      </span>
                      <span className="tw-badge muted">{fr.opcode}</span>
                      <span className="proxy-ws-preview">{fr.payloadText || "—"}</span>
                      <span className="proxy-muted">{formatBytes(fr.size)}</span>
                      <span className="proxy-muted">{formatTimeMs(fr.timestampMs)}</span>
                    </button>
                  ))}
                </div>
                {activeWsFrame && wsFrameBody && (
                  <div className="proxy-ws-payload">
                    <ProxyBodyViewer
                      body={wsFrameBody}
                      resetKey={`ws-${s.id}-${activeWsFrame.id}`}
                      flowId={s.id}
                      side="ws"
                      wsFrameId={activeWsFrame.id}
                      title={`WS #${activeWsFrame.id} · ${activeWsFrame.direction.toUpperCase()}`}
                      lineNumbers={bodyLineNumbers}
                      onToggleLineNumbers={handleToggleLineNumbers}
                      onCopy={onCopy}
                      onSaveBody={onSaveBody}
                      t={t}
                    />
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {inspectJsonModal && (
        <ProxyBodyExpandModal
          title={inspectJsonModal.title}
          body={makeVirtualJsonBody(inspectJsonModal.jsonText)}
          resetKey={`query-json-${s.id}-${inspectJsonModal.title}`}
          lineNumbers={bodyLineNumbers}
          onToggleLineNumbers={handleToggleLineNumbers}
          onCopy={onCopy}
          onClose={() => setInspectJsonModal(null)}
          t={t}
        />
      )}
    </div>
  );
};
