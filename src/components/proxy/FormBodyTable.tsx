/**
 * @file Form URL-Encoded 请求/响应体键值表格组件（FormBodyTable）
 * 支持 URL 解码、搜索高亮、仅看匹配字段以及内嵌 JSON 行内展开（Pretty / Tree）与放大查看。
 */
import React, { useMemo } from "react";
import { ChevronDown, ChevronRight, Copy, Maximize2 } from "lucide-react";
import type { I18nMessages } from "../../i18n";
import { findSearchMatches } from "../../utils/jsonHighlight";
import { highlightInlineText, JsonCodeView } from "../JsonCodeView";
import { JsonTreeView } from "./JsonTreeView";
import type { FormFieldItem } from "./proxyBodyParsers";

export interface FormBodyTableProps {
  fields: FormFieldItem[];
  searchQuery: string;
  onlyMatched: boolean;
  unescapeNested: boolean;
  unescapedMap: Map<number, { value: unknown; count: number }>;
  expandedKeys: Set<number>;
  panelModes: Record<number, "pretty" | "tree">;
  onToggleFieldJson: (index: number) => void;
  onSetPanelMode: (index: number, mode: "pretty" | "tree") => void;
  onInspectJson: (title: string, jsonText: string) => void;
  onCopy: (text: string) => void;
  t: I18nMessages;
}

/** Form URL-Encoded 键值表格。 */
export const FormBodyTable: React.FC<FormBodyTableProps> = ({
  fields,
  searchQuery,
  onlyMatched,
  unescapeNested,
  unescapedMap,
  expandedKeys,
  panelModes,
  onToggleFieldJson,
  onSetPanelMode,
  onInspectJson,
  onCopy,
  t,
}) => {
  const needle = searchQuery.trim().toLowerCase();

  const rows = useMemo(() => {
    if (!needle || !onlyMatched) return fields;
    return fields.filter((f) => {
      if (f.key.toLowerCase().includes(needle)) return true;
      if (f.value.toLowerCase().includes(needle)) return true;
      if (unescapeNested && unescapedMap.has(f.index)) {
        try {
          return JSON.stringify(unescapedMap.get(f.index)!.value)
            .toLowerCase()
            .includes(needle);
        } catch {
          return false;
        }
      }
      return false;
    });
  }, [fields, needle, onlyMatched, unescapeNested, unescapedMap]);

  if (rows.length === 0) {
    return (
      <div className="proxy-muted proxy-empty-small proxy-form-empty">
        {t.proxyBodyNoMatchingFields}
      </div>
    );
  }

  return (
    <div className="proxy-form-wrap">
      <table className="proxy-kv-table proxy-form-table mono">
        <tbody>
          {rows.map((field) => {
            const emb = field.embeddedJson;
            const isOpen = Boolean(emb && expandedKeys.has(field.index));
            const mode = panelModes[field.index] ?? "pretty";
            const activeData =
              emb && unescapeNested && unescapedMap.has(field.index)
                ? unescapedMap.get(field.index)!.value
                : emb?.parsed;
            const formattedJson =
              isOpen && emb ? JSON.stringify(activeData, null, 2) : "";
            const isRowMatch =
              Boolean(needle) &&
              (field.key.toLowerCase().includes(needle) ||
                field.value.toLowerCase().includes(needle));

            return (
              <React.Fragment key={`${field.index}-${field.rawKey}`}>
                <tr className={isRowMatch ? "is-search-match" : ""}>
                  <td className="proxy-kv-k">
                    <button
                      type="button"
                      className="proxy-kv-copy-btn mono"
                      title={t.copyContent}
                      onClick={() => onCopy(field.key)}
                    >
                      {highlightInlineText(field.key, needle)}
                    </button>
                  </td>
                  <td className="proxy-kv-v">
                    <div className="proxy-form-val-row">
                      <button
                        type="button"
                        className="proxy-kv-copy-btn mono proxy-form-val-text"
                        title={t.copyContent}
                        onClick={() => onCopy(field.value)}
                      >
                        {highlightInlineText(field.value, needle)}
                      </button>
                      {emb && (
                        <span className="proxy-form-row-actions">
                          <button
                            type="button"
                            className={`proxy-form-json-badge ${isOpen ? "is-active" : ""}`}
                            aria-expanded={isOpen}
                            onClick={() => onToggleFieldJson(field.index)}
                          >
                            {isOpen ? (
                              <ChevronDown size={10} strokeWidth={1.6} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={10} strokeWidth={1.6} aria-hidden="true" />
                            )}
                            <span>
                              JSON {emb.isArray ? `[${emb.itemCount}]` : `{${emb.itemCount}}`}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="icon-btn proxy-mini-icon-btn"
                            title={t.proxyBodyExpandModalBtn}
                            aria-label={t.proxyBodyExpandModalBtn}
                            onClick={() =>
                              onInspectJson(
                                field.key,
                                JSON.stringify(activeData, null, 2)
                              )
                            }
                          >
                            <Maximize2 size={10} strokeWidth={1.5} aria-hidden="true" />
                          </button>
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
                {isOpen && emb && (
                  <tr className="proxy-form-json-row">
                    <td colSpan={2} className="proxy-form-json-cell">
                      <div className="proxy-form-json-panel">
                        <div className="proxy-form-json-head">
                          <div className="proxy-seg" role="group">
                            <button
                              type="button"
                              className={`proxy-seg-btn proxy-seg-mini ${mode === "pretty" ? "is-active" : ""}`}
                              onClick={() => onSetPanelMode(field.index, "pretty")}
                            >
                              {t.proxyBodyPretty}
                            </button>
                            <button
                              type="button"
                              className={`proxy-seg-btn proxy-seg-mini ${mode === "tree" ? "is-active" : ""}`}
                              onClick={() => onSetPanelMode(field.index, "tree")}
                            >
                              {t.proxyBodyTree}
                            </button>
                          </div>
                          <div className="proxy-body-controls">
                            <button
                              type="button"
                              className="ij-btn proxy-mini-toggle"
                              onClick={() => onCopy(formattedJson)}
                            >
                              <Copy size={10} strokeWidth={1.5} aria-hidden="true" />
                              <span>{t.copyContent}</span>
                            </button>
                            <button
                              type="button"
                              className="ij-btn proxy-mini-toggle"
                              onClick={() => onInspectJson(field.key, formattedJson)}
                            >
                              <Maximize2 size={10} strokeWidth={1.5} aria-hidden="true" />
                              <span>{t.proxyBodyExpandModalBtn}</span>
                            </button>
                          </div>
                        </div>
                        {mode === "tree" ? (
                          <JsonTreeView
                            data={activeData}
                            searchQuery={searchQuery}
                            onCopy={onCopy}
                            t={t}
                          />
                        ) : (
                          <div className="proxy-form-json-code">
                            <JsonCodeView
                              text={formattedJson}
                              isJson
                              matches={findSearchMatches(formattedJson, searchQuery)}
                              activeHit={-1}
                            />
                          </div>
                        )}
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
  );
};
