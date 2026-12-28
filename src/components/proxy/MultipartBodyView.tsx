/**
 * @file `multipart/form-data` 分段卡片视图组件（MultipartBodyView）
 * 支持文本、JSON、图片、SVG 与二进制分段卡片展示及搜索高亮。
 */
import React from "react";
import { Copy, Maximize2 } from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type { ProxyMultipartPart } from "../../types";
import { formatBytes } from "../../utils/formatters";
import { findSearchMatches } from "../../utils/jsonHighlight";
import { highlightInlineText, JsonCodeView } from "../JsonCodeView";

export interface MultipartBodyViewProps {
  parts: ProxyMultipartPart[];
  searchQuery: string;
  renderXml: (text: string, searchQuery: string) => React.ReactNode;
  onCopy: (text: string) => void;
  onInspectJson: (title: string, jsonText: string) => void;
  t: I18nMessages;
}

/** `multipart/form-data` 分段卡片列表。 */
export const MultipartBodyView: React.FC<MultipartBodyViewProps> = ({
  parts,
  searchQuery,
  renderXml,
  onCopy,
  onInspectJson,
  t,
}) => {
  const needle = searchQuery.trim().toLowerCase();

  return (
    <div className="proxy-mp-list">
      {parts.map((part, idx) => {
        const prettyJson =
          part.kind === "json" && part.text
            ? (() => {
                try {
                  return JSON.stringify(JSON.parse(part.text), null, 2);
                } catch {
                  return part.text;
                }
              })()
            : null;
        const shownText = prettyJson ?? part.text ?? "";
        const isSvg = part.contentType?.toLowerCase() === "image/svg+xml";

        return (
          <div key={`${part.name}-${idx}`} className="proxy-mp-card">
            <div className="proxy-mp-head mono">
              <div className="proxy-mp-meta">
                <span className="proxy-jtree-key">{part.name || `#${idx + 1}`}</span>
                {part.filename && (
                  <span className="tw-badge accent">{part.filename}</span>
                )}
                {part.contentType && (
                  <span className="tw-badge muted">{part.contentType}</span>
                )}
                <span className="proxy-muted">{formatBytes(part.size)}</span>
                {part.truncated && <span className="tw-badge warn">truncated</span>}
              </div>
              <div className="proxy-body-controls">
                {part.kind === "json" && prettyJson && (
                  <button
                    type="button"
                    className="ij-btn proxy-mini-toggle"
                    onClick={() => onInspectJson(part.name || `part-${idx + 1}`, prettyJson)}
                  >
                    <Maximize2 size={10} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.proxyBodyExpandModalBtn}</span>
                  </button>
                )}
                {shownText && (
                  <button
                    type="button"
                    className="ij-btn proxy-mini-toggle"
                    onClick={() => onCopy(shownText)}
                  >
                    <Copy size={10} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.copyContent}</span>
                  </button>
                )}
              </div>
            </div>

            {part.kind === "image" && part.dataUri ? (
              <div className="proxy-img-stage is-checkerboard proxy-mp-img">
                <img src={part.dataUri} alt={part.filename || part.name || "part"} />
              </div>
            ) : isSvg && part.dataUri ? (
              <div className="proxy-mp-svg-split">
                <div className="proxy-img-stage is-checkerboard proxy-mp-img">
                  <img src={part.dataUri} alt={part.filename || part.name || "svg"} />
                </div>
                {shownText && (
                  <div className="proxy-mp-code mono">
                    {renderXml(shownText, searchQuery)}
                  </div>
                )}
              </div>
            ) : shownText ? (
              <div className="proxy-mp-code mono">
                {part.kind === "json" ? (
                  <JsonCodeView
                    text={shownText}
                    isJson
                    matches={needle ? findSearchMatches(shownText, searchQuery) : []}
                    activeHit={-1}
                  />
                ) : (
                  highlightInlineText(shownText, needle)
                )}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
};
