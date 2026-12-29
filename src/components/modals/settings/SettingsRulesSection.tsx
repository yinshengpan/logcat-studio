/**
 * @file 全局设置 - 折叠与高亮规则管理分区组件
 */
import React, { useEffect, useState } from "react";
import { Check, Pencil, Trash2, X } from "lucide-react";
import { FoldRule, HighlightRule } from "../../../types";
import { I18nMessages } from "../../../i18n";
import { upsertFoldRule, validateRustFoldRegex } from "../../../utils/foldRules";

/** 高亮规则快捷柔和色板。 */
const HIGHLIGHT_SWATCHES = ["#3b82f6", "#22c55e", "#eab308", "#f97316", "#ef4444", "#a855f7"];

export interface SettingsRulesSectionProps {
  t: I18nMessages;
  rules: FoldRule[];
  setRules: React.Dispatch<React.SetStateAction<FoldRule[]>>;
  hlRules: HighlightRule[];
  setHlRules: React.Dispatch<React.SetStateAction<HighlightRule[]>>;
  /** 供外层 SettingsModal 在 Apply/Save 时自动提交尚未点“添加”的有效输入。 */
  flushPendingRef?: React.MutableRefObject<
    (() => { rules?: FoldRule[]; hlRules?: HighlightRule[] }) | null
  >;
}

export const SettingsRulesSection: React.FC<SettingsRulesSectionProps> = ({
  t,
  rules,
  setRules,
  hlRules,
  setHlRules,
  flushPendingRef,
}) => {
  const [newRulePattern, setNewRulePattern] = useState("");
  const [newRuleKind, setNewRuleKind] = useState<FoldRule["kind"]>("tag");
  const [foldRuleError, setFoldRuleError] = useState<string | null>(null);
  const [newHlPattern, setNewHlPattern] = useState("");
  const [newHlKind, setNewHlKind] = useState<HighlightRule["kind"]>("message_contains");
  const [newHlColor, setNewHlColor] = useState("#3b82f6");
  const [hlRuleError, setHlRuleError] = useState<string | null>(null);
  const [editingFoldId, setEditingFoldId] = useState<string | null>(null);
  const [editingFoldDraft, setEditingFoldDraft] = useState("");
  const [editingHlId, setEditingHlId] = useState<string | null>(null);
  const [editingHlDraft, setEditingHlDraft] = useState("");
  const [editingHlColor, setEditingHlColor] = useState("#3b82f6");

  // 注册保存前自动提交钩子，防止用户在输入框填好规则却忘记点「添加」而静默丢失
  useEffect(() => {
    if (!flushPendingRef) return;
    flushPendingRef.current = () => {
      let nextRules = rules;
      let nextHl = hlRules;
      const fp = newRulePattern.trim();
      if (fp) {
        const valid =
          newRuleKind !== "regex" || validateRustFoldRegex(fp).ok;
        if (valid) {
          const res = upsertFoldRule(nextRules, {
            id: `fold-${Date.now()}`,
            kind: newRuleKind,
            pattern: fp,
            enabled: true,
          });
          if (res.status !== "exists") {
            nextRules = res.rules;
            setNewRulePattern("");
            setFoldRuleError(null);
          }
        }
      }
      const hp = newHlPattern.trim();
      if (hp) {
        let valid = true;
        if (newHlKind === "regex") {
          try {
            new RegExp(hp);
          } catch {
            valid = false;
          }
        }
        const dup = nextHl.some(
          (x) => x.kind === newHlKind && x.pattern.toLowerCase() === hp.toLowerCase()
        );
        if (valid && !dup) {
          nextHl = [
            ...nextHl,
            {
              id: `hl-${Date.now()}`,
              kind: newHlKind,
              pattern: hp,
              bgColor: newHlColor,
              enabled: true,
            },
          ];
          setNewHlPattern("");
          setHlRuleError(null);
        }
      }
      return { rules: nextRules, hlRules: nextHl };
    };
    return () => {
      flushPendingRef.current = null;
    };
  }, [
    flushPendingRef,
    rules,
    hlRules,
    newRulePattern,
    newRuleKind,
    newHlPattern,
    newHlKind,
    newHlColor,
  ]);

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
      const validation = validateRustFoldRegex(pattern);
      if (!validation.ok) {
        setFoldRuleError(
          validation.kind === "unsupported"
            ? t.foldRuleUnsupportedRustRegexErr
            : (validation.detail ?? t.foldRuleUnsupportedRustRegexErr)
        );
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

  const commitEditFoldRule = (target: FoldRule) => {
    const pattern = editingFoldDraft.trim();
    if (!pattern) return;
    if (target.kind === "regex") {
      const validation = validateRustFoldRegex(pattern);
      if (!validation.ok) {
        setFoldRuleError(
          validation.kind === "unsupported"
            ? t.foldRuleUnsupportedRustRegexErr
            : (validation.detail ?? t.foldRuleUnsupportedRustRegexErr)
        );
        return;
      }
    }
    const dup = rules.some(
      (x) =>
        x.id !== target.id &&
        x.kind === target.kind &&
        x.pattern.toLowerCase() === pattern.toLowerCase()
    );
    if (dup) {
      setFoldRuleError(t.foldRuleDuplicateErr);
      return;
    }
    setFoldRuleError(null);
    setRules((prev) => prev.map((x) => (x.id === target.id ? { ...x, pattern } : x)));
    setEditingFoldId(null);
    setEditingFoldDraft("");
  };

  const commitEditHlRule = (target: HighlightRule) => {
    const pattern = editingHlDraft.trim();
    if (!pattern) return;
    if (target.kind === "regex") {
      try {
        new RegExp(pattern);
      } catch (e) {
        setHlRuleError(String(e));
        return;
      }
    }
    const dup = hlRules.some(
      (x) =>
        x.id !== target.id &&
        x.kind === target.kind &&
        x.pattern.toLowerCase() === pattern.toLowerCase()
    );
    if (dup) {
      setHlRuleError(t.hlRuleDuplicateErr);
      return;
    }
    setHlRuleError(null);
    setHlRules((prev) =>
      prev.map((x) =>
        x.id === target.id ? { ...x, pattern, bgColor: editingHlColor } : x
      )
    );
    setEditingHlId(null);
    setEditingHlDraft("");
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
    if (
      hlRules.some(
        (x) => x.kind === newHlKind && x.pattern.toLowerCase() === pattern.toLowerCase()
      )
    ) {
      setHlRuleError(t.hlRuleDuplicateErr);
      return;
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
                {editingFoldId === r.id ? (
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                    <span className="settings-rule-kind">{formatRuleKind(r.kind)}</span>
                    <input
                      className="ij-input mono"
                      style={{ flex: 1, minWidth: 0, height: 22, fontSize: 11.5 }}
                      autoFocus
                      value={editingFoldDraft}
                      onChange={(e) => setEditingFoldDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitEditFoldRule(r);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          setEditingFoldId(null);
                          setFoldRuleError(null);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="icon-btn"
                      title={t.saveRuleTip}
                      aria-label={t.saveRuleTip}
                      onClick={() => commitEditFoldRule(r)}
                    >
                      <Check size={12} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t.cancel}
                      aria-label={t.cancel}
                      onClick={() => {
                        setEditingFoldId(null);
                        setFoldRuleError(null);
                      }}
                    >
                      <X size={12} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <>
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
                      title={t.editRuleTip}
                      aria-label={t.editRuleTip}
                      onClick={() => {
                        setEditingFoldId(r.id);
                        setEditingFoldDraft(r.pattern);
                        setFoldRuleError(null);
                      }}
                    >
                      <Pencil size={12} strokeWidth={1.5} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t.deleteRuleTip}
                      aria-label={t.deleteRuleTip}
                      onClick={() => setRules((prev) => prev.filter((x) => x.id !== r.id))}
                    >
                      <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                    </button>
                  </>
                )}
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
                {editingHlId === r.id ? (
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                    <input
                      type="color"
                      className="settings-color-input"
                      aria-label={t.highlightRulesLabel}
                      value={editingHlColor}
                      onChange={(e) => setEditingHlColor(e.target.value)}
                    />
                    <span className="settings-rule-kind">{formatRuleKind(r.kind)}</span>
                    <input
                      className="ij-input mono"
                      style={{ flex: 1, minWidth: 0, height: 22, fontSize: 11.5 }}
                      autoFocus
                      value={editingHlDraft}
                      onChange={(e) => setEditingHlDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitEditHlRule(r);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          setEditingHlId(null);
                          setHlRuleError(null);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="icon-btn"
                      title={t.saveRuleTip}
                      aria-label={t.saveRuleTip}
                      onClick={() => commitEditHlRule(r)}
                    >
                      <Check size={12} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t.cancel}
                      aria-label={t.cancel}
                      onClick={() => {
                        setEditingHlId(null);
                        setHlRuleError(null);
                      }}
                    >
                      <X size={12} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <>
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
                      title={t.editRuleTip}
                      aria-label={t.editRuleTip}
                      onClick={() => {
                        setEditingHlId(r.id);
                        setEditingHlDraft(r.pattern);
                        setEditingHlColor(r.bgColor);
                        setHlRuleError(null);
                      }}
                    >
                      <Pencil size={12} strokeWidth={1.5} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t.deleteRuleTip}
                      aria-label={t.deleteRuleTip}
                      onClick={() => setHlRules((prev) => prev.filter((x) => x.id !== r.id))}
                    >
                      <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </>
  );
};
