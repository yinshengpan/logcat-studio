/**
 * @file 全局设置 - 折叠与高亮规则管理分区组件
 */
import React, { useState } from "react";
import { Trash2 } from "lucide-react";
import { FoldRule, HighlightRule } from "../../../types";
import { I18nMessages } from "../../../i18n";
import { upsertFoldRule } from "../../../utils/foldRules";

/** 高亮规则快捷柔和色板。 */
const HIGHLIGHT_SWATCHES = ["#3b82f6", "#22c55e", "#eab308", "#f97316", "#ef4444", "#a855f7"];

/**
 * 探测正则是否包含后端 Rust `regex` crate 不支持的语法（字符类外的环视与数字反向引用），
 * 避免前端 `new RegExp` 放行后被后端静默忽略。
 */
function hasUnsupportedRustRegexFeature(pattern: string): boolean {
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      if (!inCharClass && i + 1 < pattern.length) {
        const next = pattern[i + 1];
        if (next >= "1" && next <= "9") return true;
      }
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(" && pattern[i + 1] === "?") {
      const p2 = pattern[i + 2];
      const p3 = pattern[i + 3];
      if (p2 === "=" || p2 === "!" || (p2 === "<" && (p3 === "=" || p3 === "!"))) {
        return true;
      }
    }
  }
  return false;
}

export interface SettingsRulesSectionProps {
  t: I18nMessages;
  rules: FoldRule[];
  setRules: React.Dispatch<React.SetStateAction<FoldRule[]>>;
  hlRules: HighlightRule[];
  setHlRules: React.Dispatch<React.SetStateAction<HighlightRule[]>>;
}

export const SettingsRulesSection: React.FC<SettingsRulesSectionProps> = ({
  t,
  rules,
  setRules,
  hlRules,
  setHlRules,
}) => {
  const [newRulePattern, setNewRulePattern] = useState("");
  const [newRuleKind, setNewRuleKind] = useState<FoldRule["kind"]>("tag");
  const [foldRuleError, setFoldRuleError] = useState<string | null>(null);
  const [newHlPattern, setNewHlPattern] = useState("");
  const [newHlKind, setNewHlKind] = useState<HighlightRule["kind"]>("message_contains");
  const [newHlColor, setNewHlColor] = useState("#3b82f6");
  const [hlRuleError, setHlRuleError] = useState<string | null>(null);

  const formatRuleKind = (kind: FoldRule["kind"] | HighlightRule["kind"]): string => {
    switch (kind) {
      case "tag":
        return t.foldKindTag;
      case "message_contains":
        return t.foldKindContains;
      case "regex":
        return t.foldKindRegex;
    }
  };

  const addFoldRule = () => {
    const pattern = newRulePattern.trim();
    if (!pattern) return;
    if (newRuleKind === "regex") {
      try {
        new RegExp(pattern);
      } catch (e) {
        setFoldRuleError(String(e));
        return;
      }
      if (hasUnsupportedRustRegexFeature(pattern)) {
        setFoldRuleError(t.foldRuleUnsupportedRustRegexErr);
        return;
      }
    }
    const result = upsertFoldRule(rules, {
      id: `fold-${Date.now()}`,
      kind: newRuleKind,
      pattern,
      enabled: true,
    });
    if (result.status === "exists") {
      setFoldRuleError(t.foldRuleDuplicateErr);
      return;
    }
    setFoldRuleError(null);
    setRules(result.rules);
    setNewRulePattern("");
  };

  const addHighlightRule = () => {
    const pattern = newHlPattern.trim();
    if (!pattern) return;
    if (newHlKind === "regex") {
      try {
        new RegExp(pattern);
      } catch (e) {
        setHlRuleError(String(e));
        return;
      }
    }
    setHlRuleError(null);
    setHlRules((prev) => [
      ...prev,
      {
        id: `hl-${Date.now()}`,
        kind: newHlKind,
        pattern,
        bgColor: newHlColor,
        enabled: true,
      },
    ]);
    setNewHlPattern("");
  };

  return (
    <>
      <div className="settings-page-title">{t.settingsNavRules}</div>

      {/* 行折叠规则 */}
      <div className="settings-divider-title">{t.foldRulesLabel}</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <select
            className="ij-select"
            style={{ height: 28, maxWidth: "none" }}
            aria-label={t.foldRulesLabel}
            value={newRuleKind}
            onChange={(e) => setNewRuleKind(e.target.value as FoldRule["kind"])}
          >
            <option value="tag">{t.foldKindTag}</option>
            <option value="message_contains">{t.foldKindContains}</option>
            <option value="regex">{t.foldKindRegex}</option>
          </select>
          <input
            className={`ij-input mono ${foldRuleError ? "has-error" : ""}`}
            style={{ flex: 1, minWidth: 0 }}
            placeholder={t.foldPatternPlaceholder}
            value={newRulePattern}
            onChange={(e) => {
              setNewRulePattern(e.target.value);
              if (foldRuleError) setFoldRuleError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                addFoldRule();
              }
            }}
          />
          <button type="button" className="ij-btn" onClick={addFoldRule}>
            {t.addRule}
          </button>
        </div>
        {foldRuleError && (
          <div role="alert" style={{ fontSize: 11, color: "var(--marker-error)" }}>
            {foldRuleError}
          </div>
        )}

        <div className="settings-rule-list">
          {rules.length === 0 ? (
            <div style={{ padding: 6, fontSize: 11.5, color: "var(--text-muted)" }}>
              {t.noFoldRules}
            </div>
          ) : (
            rules.map((r) => (
              <div key={r.id} className="popup-item">
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    minWidth: 0,
                    flex: 1,
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={r.enabled}
                    onChange={(e) =>
                      setRules((prev) =>
                        prev.map((x) =>
                          x.id === r.id ? { ...x, enabled: e.target.checked } : x
                        )
                      )
                    }
                  />
                  <span className="settings-rule-kind">{formatRuleKind(r.kind)}</span>
                  <span
                    className="mono"
                    title={r.pattern}
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {r.pattern}
                  </span>
                </label>
                <button
                  type="button"
                  className="icon-btn"
                  title={t.deleteRuleTip}
                  aria-label={t.deleteRuleTip}
                  onClick={() => setRules((prev) => prev.filter((x) => x.id !== r.id))}
                >
                  <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      {/* 关键词高亮规则 */}
      <div className="settings-divider-title">{t.highlightRulesLabel}</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <select
            className="ij-select"
            style={{ height: 28, maxWidth: "none" }}
            aria-label={t.highlightRulesLabel}
            value={newHlKind}
            onChange={(e) => setNewHlKind(e.target.value as HighlightRule["kind"])}
          >
            <option value="message_contains">{t.foldKindContains}</option>
            <option value="tag">{t.foldKindTag}</option>
            <option value="regex">{t.foldKindRegex}</option>
          </select>
          <input
            className={`ij-input mono ${hlRuleError ? "has-error" : ""}`}
            style={{ flex: 1, minWidth: 0 }}
            placeholder={t.highlightPatternPlaceholder}
            value={newHlPattern}
            onChange={(e) => {
              setNewHlPattern(e.target.value);
              if (hlRuleError) setHlRuleError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                addHighlightRule();
              }
            }}
          />
          <button type="button" className="ij-btn" onClick={addHighlightRule}>
            {t.addRule}
          </button>
        </div>
        {hlRuleError && (
          <div role="alert" style={{ fontSize: 11, color: "var(--marker-error)" }}>
            {hlRuleError}
          </div>
        )}

        {/* 柔和预设色点 + 自定义取色器 */}
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <div className="settings-swatch-dots">
            {HIGHLIGHT_SWATCHES.map((swatch) => (
              <button
                key={swatch}
                type="button"
                className={`settings-swatch-dot ${newHlColor.toLowerCase() === swatch ? "active" : ""}`}
                style={{ backgroundColor: swatch }}
                title={swatch}
                aria-label={swatch}
                onClick={() => setNewHlColor(swatch)}
              />
            ))}
          </div>
          <input
            type="color"
            className="settings-color-input"
            aria-label={t.highlightRulesLabel}
            value={newHlColor}
            onChange={(e) => setNewHlColor(e.target.value)}
          />
          <span className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
            {newHlColor.toUpperCase()}
          </span>
        </div>

        <div className="settings-rule-list">
          {hlRules.length === 0 ? (
            <div style={{ padding: 6, fontSize: 11.5, color: "var(--text-muted)" }}>
              {t.noHighlightRules}
            </div>
          ) : (
            hlRules.map((r) => (
              <div key={r.id} className="popup-item">
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    minWidth: 0,
                    flex: 1,
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={r.enabled}
                    onChange={(e) =>
                      setHlRules((prev) =>
                        prev.map((x) =>
                          x.id === r.id ? { ...x, enabled: e.target.checked } : x
                        )
                      )
                    }
                  />
                  <span
                    style={{
                      width: 12,
                      height: 12,
                      borderRadius: 3,
                      background: r.bgColor,
                      display: "inline-block",
                      border: "1px solid var(--border-strong)",
                      flexShrink: 0,
                    }}
                  />
                  <span className="settings-rule-kind">{formatRuleKind(r.kind)}</span>
                  <span
                    className="mono"
                    title={r.pattern}
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {r.pattern}
                  </span>
                </label>
                <button
                  type="button"
                  className="icon-btn"
                  title={t.deleteRuleTip}
                  aria-label={t.deleteRuleTip}
                  onClick={() => setHlRules((prev) => prev.filter((x) => x.id !== r.id))}
                >
                  <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </>
  );
};
