/**
 * @file 单条抓包流详情面板组件（ProxyFlowDetailPane）
 * 展示 Overview（4 格核心指标卡 + KV 表）、Request（可折叠 Query Params / Headers + Body）、
 * Response（可折叠 Headers + 自动解压 JSON/Text/图片 Body）以及 WebSocket 实时 Messages 帧列表；
 * 支持正文 Pretty/Raw 切换、自动换行、关键词搜索导航、一键复制 cURL/值、跳转同时段 Logcat 与收起面板。
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  FlaskConical,
  Loader2,
  Pencil,
  Repeat2,
  ScrollText,
  Search,
  ShieldOff,
  WrapText,
  X,
} from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type { ProxyDecodedBody, ProxyFlowDetail, ProxyHeaderPair } from "../../types";
import { formatBytes } from "../../utils/formatters";
import { findSearchMatches, parseJsonView } from "../../utils/jsonHighlight";
import { JsonCodeView } from "../JsonCodeView";

type DetailTab = "overview" | "request" | "response" | "messages";
type WsDirFilter = "all" | "send" | "recv";

export interface ProxyFlowDetailPaneProps {
  detail: ProxyFlowDetail | null;
  loading: boolean;
  error: string | null;
  attachedSerial: string;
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

/** 可折叠的键值对表格区块（用于 Query Params 与 Headers），支持点击值复制。 */
const CollapsibleKvSection: React.FC<{
  title: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  rows: Array<{ name: string; value: string }>;
  emptyLabel: string;
  copyLabel: string;
  onCopy: (text: string) => void;
}> = ({ title, count, open, onToggle, rows, emptyLabel, copyLabel, onCopy }) => {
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
          <table className="proxy-kv-table mono">
            <tbody>
              {rows.map((h, i) => (
                <tr key={`${h.name}-${i}`}>
                  <td className="proxy-kv-k">{h.name}</td>
                  <td className="proxy-kv-v">
                    <button
                      type="button"
                      className="proxy-kv-copy-btn mono"
                      title={copyLabel}
                      onClick={() => onCopy(h.value)}
                    >
                      {h.value}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
    </section>
  );
};

/** 升级版正文查看器：支持 JSON Pretty/Raw 切换、自动换行开关与内置搜索命中导航。 */
const BodyViewer: React.FC<{
  body: ProxyDecodedBody;
  resetKey: string;
  onCopy: (text: string) => void;
  t: I18nMessages;
}> = ({ body, resetKey, onCopy, t }) => {
  const [jsonMode, setJsonMode] = useState<"pretty" | "raw">("pretty");
  const [wrap, setWrap] = useState(true);
  const [searchText, setSearchText] = useState("");
  const [activeHit, setActiveHit] = useState(0);
  const codeWrapRef = useRef<HTMLDivElement | null>(null);

  const rawText = body.text ?? "";
  const isJsonCandidate = body.kind === "json" && rawText.length > 0;
  const parsedJson = useMemo(
    () => (isJsonCandidate ? parseJsonView(rawText) : null),
    [isJsonCandidate, rawText]
  );

  const showPretty = Boolean(parsedJson?.isValidJson && jsonMode === "pretty");
  const displayText = showPretty && parsedJson ? parsedJson.pretty : rawText;

  const matches = useMemo(
    () =>
      body.kind === "image" || body.kind === "empty"
        ? []
        : findSearchMatches(displayText, searchText),
    [body.kind, displayText, searchText]
  );

  // 切换流或搜索词变化时复位命中下标
  useEffect(() => {
    setActiveHit(0);
  }, [resetKey, searchText, jsonMode]);

  // 当前命中索引变化时将高亮节点滚入可视区域
  useEffect(() => {
    if (matches.length === 0) return;
    const activeEl = codeWrapRef.current?.querySelector<HTMLElement>(
      '[data-json-hit="active"]'
    );
    activeEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeHit, matches.length]);

  const clampedHit = matches.length > 0 ? Math.min(activeHit, matches.length - 1) : -1;

  const jumpHit = (delta: number) => {
    if (matches.length === 0) return;
    setActiveHit((prev) => (prev + delta + matches.length) % matches.length);
  };

  if (body.kind === "empty") {
    return <div className="proxy-muted proxy-empty-small">{t.proxyNoBody}</div>;
  }

  return (
    <div className="proxy-body-box">
      <div className="proxy-body-toolbar mono">
        <div className="proxy-body-meta-group">
          {body.mime && <span className="tw-badge muted">{body.mime}</span>}
          {body.encoding && <span className="tw-badge muted">{body.encoding}</span>}
          <span className="proxy-muted">
            {formatBytes(body.decodedSize)}
            {body.decodedSize !== body.rawSize ? ` (raw ${formatBytes(body.rawSize)})` : ""}
          </span>
        </div>

        <div className="proxy-body-controls">
          {body.kind !== "image" && (
            <>
              {parsedJson?.isValidJson && (
                <div className="proxy-seg" role="group">
                  <button
                    type="button"
                    className={`proxy-seg-btn proxy-seg-mini ${jsonMode === "pretty" ? "is-active" : ""}`}
                    onClick={() => setJsonMode("pretty")}
                  >
                    {t.proxyBodyPretty}
                  </button>
                  <button
                    type="button"
                    className={`proxy-seg-btn proxy-seg-mini ${jsonMode === "raw" ? "is-active" : ""}`}
                    onClick={() => setJsonMode("raw")}
                  >
                    {t.proxyBodyRaw}
                  </button>
                </div>
              )}

              <button
                type="button"
                className={`ij-btn proxy-mini-toggle ${wrap ? "is-active" : ""}`}
                title={t.proxyBodyWrap}
                aria-pressed={wrap}
                onClick={() => setWrap((v) => !v)}
              >
                <WrapText size={11} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.proxyBodyWrap}</span>
              </button>
            </>
          )}

          {body.text && (
            <button
              type="button"
              className="ij-btn"
              style={{ height: 20, fontSize: 10.5 }}
              onClick={() => onCopy(displayText)}
            >
              <Copy size={10} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.copyContent}</span>
            </button>
          )}
        </div>
      </div>

      {body.kind !== "image" && displayText.length > 0 && (
        <div className="proxy-body-search">
          <Search size={11} strokeWidth={1.5} className="proxy-search-icon" aria-hidden="true" />
          <input
            type="text"
            className="ij-input mono proxy-body-search-input"
            placeholder={t.proxyBodySearchPlaceholder}
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                jumpHit(e.shiftKey ? -1 : 1);
              }
            }}
          />
          {searchText && (
            <>
              <span className="proxy-body-search-count mono">
                {matches.length > 0
                  ? `${clampedHit + 1}/${matches.length}`
                  : t.proxyBodySearchNoMatch}
              </span>
              <button
                type="button"
                className="icon-btn proxy-mini-icon-btn"
                disabled={matches.length === 0}
                aria-label={t.prevMatch}
                onClick={() => jumpHit(-1)}
              >
                <ChevronUp size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn proxy-mini-icon-btn"
                disabled={matches.length === 0}
                aria-label={t.nextMatch}
                onClick={() => jumpHit(1)}
              >
                <ChevronDown size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn proxy-mini-icon-btn"
                aria-label={t.close}
                onClick={() => setSearchText("")}
              >
                <X size={11} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      )}

      {body.truncated && (
        <div className="proxy-inline-note is-warn">
          <AlertTriangle size={12} strokeWidth={1.5} aria-hidden="true" />
          <span>
            {t.proxyBodyTruncated(formatBytes(body.decodedSize), formatBytes(body.rawSize))}
          </span>
        </div>
      )}

      {body.kind === "image" && body.dataUri ? (
        <div className="proxy-img-stage">
          <img src={body.dataUri} alt={body.mime || "response image"} />
        </div>
      ) : (
        <div
          ref={codeWrapRef}
          className={`proxy-json-wrap ${wrap ? "" : "is-nowrap"}`}
        >
          <JsonCodeView
            text={displayText}
            isJson={showPretty}
            matches={matches}
            activeHit={clampedHit}
          />
        </div>
      )}
    </div>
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

/** 单条抓包流右侧/底部详情面板组件。 */
export const ProxyFlowDetailPane: React.FC<ProxyFlowDetailPaneProps> = ({
  detail,
  loading,
  error,
  attachedSerial,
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
  const [queryOpen, setQueryOpen] = useState(true);
  const [reqHeadersOpen, setReqHeadersOpen] = useState(true);
  const [resHeadersOpen, setResHeadersOpen] = useState(true);

  const flowId = detail?.summary.id ?? null;

  // 切换抓包流时重置 WebSocket 帧选择与方向过滤，防止旧状态残留
  useEffect(() => {
    setSelectedWsId(null);
    setWsDirFilter("all");
  }, [flowId]);

  const queryParams = useMemo(
    () => (detail ? parseQueryParams(detail.summary.url) : []),
    [detail]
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
                onToggle={() => setQueryOpen((v) => !v)}
                rows={queryParams}
                emptyLabel={t.proxyNoBody}
                copyLabel={t.copyContent}
                onCopy={onCopy}
              />
            )}
            <CollapsibleKvSection
              title={t.proxyHeadersTitle}
              count={detail.reqHeaders.length}
              open={reqHeadersOpen}
              onToggle={() => setReqHeadersOpen((v) => !v)}
              rows={detail.reqHeaders}
              emptyLabel={t.proxyNoBody}
              copyLabel={t.copyContent}
              onCopy={onCopy}
            />
            <div className="proxy-subhead">{t.proxyBodyTitle}</div>
            <BodyViewer
              body={detail.reqBody}
              resetKey={`req-${s.id}`}
              onCopy={onCopy}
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
              onToggle={() => setResHeadersOpen((v) => !v)}
              rows={detail.resHeaders}
              emptyLabel={t.proxyNoBody}
              copyLabel={t.copyContent}
              onCopy={onCopy}
            />
            <div className="proxy-subhead">{t.proxyBodyTitle}</div>
            <BodyViewer
              body={detail.resBody}
              resetKey={`res-${s.id}`}
              onCopy={onCopy}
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
                    <BodyViewer
                      body={wsFrameBody}
                      resetKey={`ws-${s.id}-${activeWsFrame.id}`}
                      onCopy={onCopy}
                      t={t}
                    />
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
