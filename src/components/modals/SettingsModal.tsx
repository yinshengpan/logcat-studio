import React, { useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FolderOpen, Trash2, X } from "lucide-react";
import { AppSettings, DEFAULT_DARK_COLORS, DEFAULT_LIGHT_COLORS, FoldRule, LogLevel } from "../../types";
import { I18nMessages } from "../../i18n";

interface SettingsModalProps {
  t: I18nMessages;
  settings: AppSettings;
  foldRules: FoldRule[];
  onSaveSettings: (next: AppSettings) => void;
  onSaveFoldRules: (rules: FoldRule[]) => void;
  onClose: () => void;
}

const ALL_BUFFERS = ["main", "system", "crash", "events", "radio"];
const LOG_LEVELS: LogLevel[] = ["VERBOSE", "DEBUG", "INFO", "WARN", "ERROR", "ASSERT"];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  t,
  settings,
  foldRules,
  onSaveSettings,
  onSaveFoldRules,
  onClose,
}) => {
  const [draft, setDraft] = useState<AppSettings>(() => JSON.parse(JSON.stringify(settings)));
  const [rules, setRules] = useState<FoldRule[]>(() => foldRules.map((r) => ({ ...r })));
  const [newRulePattern, setNewRulePattern] = useState("");
  const [newRuleKind, setNewRuleKind] = useState<FoldRule["kind"]>("tag");

  const toggleBuffer = (buf: string) => {
    setDraft((prev) => {
      const has = prev.buffers.includes(buf);
      const next = has ? prev.buffers.filter((b) => b !== buf) : [...prev.buffers, buf];
      return { ...prev, buffers: next.length > 0 ? next : ["main"] };
    });
  };

  const browseAdb = async () => {
    const picked = await openDialog({ multiple: false, title: "Select adb executable" });
    if (typeof picked === "string") {
      setDraft((prev) => ({ ...prev, adbPath: picked }));
    }
  };

  const browseMapping = async () => {
    const picked = await openDialog({ multiple: false, title: "Select R8/ProGuard mapping.txt" });
    if (typeof picked === "string") {
      setDraft((prev) => ({ ...prev, mappingPath: picked }));
    }
  };

  const browseProjectRoot = async () => {
    const picked = await openDialog({
      directory: true,
      multiple: false,
      title: "Select project source root",
    });
    if (typeof picked === "string") {
      setDraft((prev) => ({ ...prev, projectRoot: picked }));
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card wide" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{t.settingsModalTitle}</span>
          <button className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body" style={{ gap: 14 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 12 }}>
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                {t.languageLabel}
              </div>
              <select
                className="ij-select"
                style={{ width: "100%" }}
                value={draft.language || "auto"}
                onChange={(e) =>
                  setDraft({ ...draft, language: e.target.value as AppSettings["language"] })
                }
              >
                <option value="auto">{t.langAuto}</option>
                <option value="zh">{t.langZh}</option>
                <option value="en">{t.langEn}</option>
              </select>
            </div>

            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                {t.themeLabel}
              </div>
              <select
                className="ij-select"
                style={{ width: "100%" }}
                value={draft.themeMode}
                onChange={(e) =>
                  setDraft({ ...draft, themeMode: e.target.value as AppSettings["themeMode"] })
                }
              >
                <option value="system">{t.themeAuto}</option>
                <option value="dark">{t.themeDark}</option>
                <option value="light">{t.themeLight}</option>
              </select>
            </div>

            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                {t.fontAndBufferLabel}
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  type="number"
                  min={10}
                  max={22}
                  className="ij-input"
                  style={{ width: 62 }}
                  value={draft.fontSize}
                  onChange={(e) =>
                    setDraft({ ...draft, fontSize: Math.max(10, Math.min(22, Number(e.target.value) || 12)) })
                  }
                />
                <input
                  type="number"
                  min={1}
                  max={256}
                  className="ij-input"
                  style={{ width: 68 }}
                  value={draft.maxBufferMb}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      maxBufferMb: Math.max(1, Math.min(256, Number(e.target.value) || 10)),
                    })
                  }
                />
                <span style={{ alignSelf: "center", fontSize: 11, color: "var(--text-secondary)" }}>
                  {t.mbPerDevice}
                </span>
              </div>
            </div>
          </div>

          {/* Default Query & ADB Path */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                {t.defaultFilterLabel}
              </div>
              <input
                className="ij-input mono"
                style={{ width: "100%" }}
                placeholder="e.g. package:mine"
                value={draft.defaultNewTabQuery}
                onChange={(e) => setDraft({ ...draft, defaultNewTabQuery: e.target.value })}
              />
            </div>

            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                {t.adbPathLabel}
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="ij-input mono"
                  style={{ flex: 1 }}
                  placeholder={t.adbPathPlaceholder}
                  value={draft.adbPath}
                  onChange={(e) => setDraft({ ...draft, adbPath: e.target.value })}
                />
                <button className="ij-btn" onClick={browseAdb}>
                  <FolderOpen size={13} />
                </button>
              </div>
            </div>
          </div>

          {/* External Editor & Project Source Root */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                {t.editorCmdLabel}
              </div>
              <input
                className="ij-input mono"
                style={{ width: "100%" }}
                placeholder="code -g {file}:{line}"
                value={draft.externalEditorCmd}
                onChange={(e) => setDraft({ ...draft, externalEditorCmd: e.target.value })}
              />
            </div>

            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                {t.projectRootLabel}
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="ij-input mono"
                  style={{ flex: 1 }}
                  placeholder={t.projectRootPlaceholder}
                  value={draft.projectRoot || ""}
                  onChange={(e) => setDraft({ ...draft, projectRoot: e.target.value })}
                />
                <button className="ij-btn" onClick={browseProjectRoot}>
                  <FolderOpen size={13} />
                </button>
              </div>
            </div>

            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                {t.mappingPathLabel}
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="ij-input mono"
                  style={{ flex: 1 }}
                  placeholder={t.mappingPathPlaceholder}
                  value={draft.mappingPath || ""}
                  onChange={(e) => setDraft({ ...draft, mappingPath: e.target.value })}
                />
                <button className="ij-btn" onClick={browseMapping}>
                  <FolderOpen size={13} />
                </button>
              </div>
            </div>
          </div>

          {/* Buffers & Behavior */}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 14, alignItems: "center" }}>
            <span style={{ fontSize: 12, fontWeight: 600 }}>{t.adbBuffersLabel}</span>
            {ALL_BUFFERS.map((buf) => (
              <label key={buf} style={{ display: "flex", alignItems: "center", gap: 4 }}>
                <input
                  type="checkbox"
                  checked={draft.buffers.includes(buf)}
                  onChange={() => toggleBuffer(buf)}
                />
                <span className="mono" style={{ fontSize: 12 }}>
                  {buf}
                </span>
              </label>
            ))}
            <label style={{ display: "flex", alignItems: "center", gap: 6, marginLeft: "auto" }}>
              <input
                type="checkbox"
                checked={draft.clearDeviceOnClear}
                onChange={(e) => setDraft({ ...draft, clearDeviceOnClear: e.target.checked })}
              />
              <span>{t.clearDeviceCheck}</span>
            </label>
          </div>

          {/* Level Colors */}
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 600 }}>{t.levelColorsLabel}</span>
              <button
                className="ij-btn"
                style={{ height: 22, fontSize: 11 }}
                onClick={() =>
                  setDraft({
                    ...draft,
                    darkColors: DEFAULT_DARK_COLORS,
                    lightColors: DEFAULT_LIGHT_COLORS,
                  })
                }
              >
                {t.resetDefaults}
              </button>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(6, 1fr)", gap: 8 }}>
              {LOG_LEVELS.map((lvl) => (
                <div
                  key={lvl}
                  style={{
                    padding: 6,
                    border: "1px solid var(--border-subtle)",
                    borderRadius: 5,
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: 4,
                  }}
                >
                  <span style={{ fontSize: 11, fontWeight: 600 }}>{lvl}</span>
                  <div style={{ display: "flex", gap: 4 }}>
                    <input
                      type="color"
                      title="Dark text color"
                      value={draft.darkColors[lvl].fg}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          darkColors: {
                            ...draft.darkColors,
                            [lvl]: { ...draft.darkColors[lvl], fg: e.target.value },
                          },
                        })
                      }
                    />
                    <input
                      type="color"
                      title="Light text color"
                      value={draft.lightColors[lvl].fg}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          lightColors: {
                            ...draft.lightColors,
                            [lvl]: { ...draft.lightColors[lvl], fg: e.target.value },
                          },
                        })
                      }
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Fold Lines Rules */}
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
              {t.foldRulesLabel}
            </div>
            <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
              <select
                className="ij-select"
                value={newRuleKind}
                onChange={(e) => setNewRuleKind(e.target.value as FoldRule["kind"])}
              >
                <option value="tag">{t.foldKindTag}</option>
                <option value="message_contains">{t.foldKindContains}</option>
                <option value="regex">{t.foldKindRegex}</option>
              </select>
              <input
                className="ij-input mono"
                style={{ flex: 1 }}
                placeholder={t.foldPatternPlaceholder}
                value={newRulePattern}
                onChange={(e) => setNewRulePattern(e.target.value)}
              />
              <button
                className="ij-btn"
                onClick={() => {
                  if (!newRulePattern.trim()) return;
                  setRules((prev) => [
                    ...prev,
                    {
                      id: `fold-${Date.now()}`,
                      kind: newRuleKind,
                      pattern: newRulePattern.trim(),
                      enabled: true,
                    },
                  ]);
                  setNewRulePattern("");
                }}
              >
                {t.addRule}
              </button>
            </div>
            <div
              style={{
                maxHeight: 110,
                overflowY: "auto",
                border: "1px solid var(--border-subtle)",
                borderRadius: 5,
                padding: 4,
              }}
            >
              {rules.length === 0 ? (
                <div style={{ padding: 6, fontSize: 11.5, color: "var(--text-muted)" }}>
                  {t.noFoldRules}
                </div>
              ) : (
                rules.map((r) => (
                  <div key={r.id} className="popup-item">
                    <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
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
                      <span style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                        [{r.kind}]
                      </span>
                      <span className="mono">{r.pattern}</span>
                    </label>
                    <button
                      className="icon-btn"
                      onClick={() => setRules((prev) => prev.filter((x) => x.id !== r.id))}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <button className="ij-btn" onClick={onClose}>
            {t.cancel}
          </button>
          <button
            className="ij-btn primary"
            onClick={() => {
              onSaveSettings(draft);
              onSaveFoldRules(rules);
              onClose();
            }}
          >
            {t.saveSettings}
          </button>
        </div>
      </div>
    </div>
  );
};
