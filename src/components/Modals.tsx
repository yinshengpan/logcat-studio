import React, { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Copy, Download, FolderOpen, Plus, RefreshCw, Trash2, X } from "lucide-react";
import {
  AppSettings,
  DEFAULT_DARK_COLORS,
  DEFAULT_LIGHT_COLORS,
  DeviceInfo,
  FoldRule,
  FormattingOptions,
  LogLevel,
  PackageAliases,
  STANDARD_FORMATTING,
  COMPACT_FORMATTING,
} from "../types";
import { I18nMessages } from "../i18n";

// ---------------- 1. Modify Views (Formatting Options) ----------------

interface ModifyViewsModalProps {
  t: I18nMessages;
  formatting: FormattingOptions;
  onApply: (fmt: FormattingOptions) => void;
  onClose: () => void;
}

export const ModifyViewsModal: React.FC<ModifyViewsModalProps> = ({
  t,
  formatting,
  onApply,
  onClose,
}) => {
  const [draft, setDraft] = useState<FormattingOptions>({ ...formatting });

  const update = (patch: Partial<FormattingOptions>) => {
    setDraft((prev) => ({ ...prev, ...patch, preset: "custom" }));
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{t.modifyViewsTitle}</span>
          <button className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          <div style={{ display: "flex", gap: 8 }}>
            <button
              className={`ij-btn ${draft.preset === "standard" ? "primary" : ""}`}
              onClick={() => setDraft({ ...STANDARD_FORMATTING, softWrap: draft.softWrap })}
            >
              {t.standardView}
            </button>
            <button
              className={`ij-btn ${draft.preset === "compact" ? "primary" : ""}`}
              onClick={() => setDraft({ ...COMPACT_FORMATTING, softWrap: draft.softWrap })}
            >
              {t.compactView}
            </button>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: 12,
              padding: 12,
              border: "1px solid var(--border-subtle)",
              borderRadius: 6,
            }}
          >
            {/* Timestamp */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={draft.showTimestamp}
                  onChange={(e) => update({ showTimestamp: e.target.checked })}
                />
                {t.timestamp}
              </label>
              <select
                className="ij-select"
                disabled={!draft.showTimestamp}
                value={draft.timestampFormat}
                onChange={(e) =>
                  update({ timestampFormat: e.target.value as "datetime" | "time" })
                }
              >
                <option value="datetime">{t.tsDateTime}</option>
                <option value="time">{t.tsTimeOnly}</option>
              </select>
            </div>

            {/* Process IDs */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={draft.showPid}
                  onChange={(e) => update({ showPid: e.target.checked })}
                />
                {t.processIds}
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 6, paddingLeft: 18 }}>
                <input
                  type="checkbox"
                  disabled={!draft.showPid}
                  checked={draft.showTid}
                  onChange={(e) => update({ showTid: e.target.checked })}
                />
                {t.showTid}
              </label>
            </div>

            {/* Tags */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={draft.showTag}
                  onChange={(e) => update({ showTag: e.target.checked })}
                />
                {t.tagsLabel}
              </label>
              <div style={{ display: "flex", alignItems: "center", gap: 8, paddingLeft: 18 }}>
                <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>{t.widthLabel}</span>
                <input
                  type="number"
                  min={8}
                  max={60}
                  className="ij-input"
                  style={{ width: 70 }}
                  disabled={!draft.showTag}
                  value={draft.tagWidth}
                  onChange={(e) =>
                    update({ tagWidth: Math.max(8, Math.min(60, Number(e.target.value) || 23)) })
                  }
                />
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 6, paddingLeft: 18 }}>
                <input
                  type="checkbox"
                  disabled={!draft.showTag}
                  checked={draft.showRepeatedTags}
                  onChange={(e) => update({ showRepeatedTags: e.target.checked })}
                />
                {t.showRepeatedTags}
              </label>
            </div>

            {/* Package Name */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={draft.showPackage}
                  onChange={(e) => update({ showPackage: e.target.checked })}
                />
                {t.pkgNameLabel}
              </label>
              <div style={{ display: "flex", alignItems: "center", gap: 8, paddingLeft: 18 }}>
                <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>{t.widthLabel}</span>
                <input
                  type="number"
                  min={10}
                  max={80}
                  className="ij-input"
                  style={{ width: 70 }}
                  disabled={!draft.showPackage}
                  value={draft.packageWidth}
                  onChange={(e) =>
                    update({
                      packageWidth: Math.max(10, Math.min(80, Number(e.target.value) || 32)),
                    })
                  }
                />
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 6, paddingLeft: 18 }}>
                <input
                  type="checkbox"
                  disabled={!draft.showPackage}
                  checked={draft.showRepeatedPackages}
                  onChange={(e) => update({ showRepeatedPackages: e.target.checked })}
                />
                {t.showRepeatedPkgs}
              </label>
            </div>
          </div>

          {/* Live Preview */}
          <div>
            <div style={{ fontSize: 11.5, color: "var(--text-secondary)", marginBottom: 4 }}>
              {t.previewLabel}
            </div>
            <div
              className="mono"
              style={{
                padding: "8px 10px",
                background: "var(--bg-editor)",
                border: "1px solid var(--border-subtle)",
                borderRadius: 6,
                fontSize: 12,
                overflowX: "auto",
                whiteSpace: "pre",
              }}
            >
              {[
                draft.showTimestamp
                  ? draft.timestampFormat === "datetime"
                    ? "2026-12-18 14:20:05.128"
                    : "14:20:05.128"
                  : null,
                draft.showPid ? (draft.showTid ? "14820-14820" : "14820") : null,
                draft.showTag ? "MainActivity".padEnd(draft.tagWidth).slice(0, draft.tagWidth) : null,
                draft.showPackage
                  ? "com.example.app.eu".padEnd(draft.packageWidth).slice(0, draft.packageWidth)
                  : null,
                "I",
                "User signed in successfully",
              ]
                .filter(Boolean)
                .join("  ")}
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
              onApply(draft);
              onClose();
            }}
          >
            {t.ok}
          </button>
        </div>
      </div>
    </div>
  );
};

// ---------------- 2. Package Aliases Manager (mine, eu, us, etc.) ----------------

interface PackageAliasesModalProps {
  t: I18nMessages;
  aliases: PackageAliases;
  activeDevice?: DeviceInfo;
  seenPackages: string[];
  onSave: (next: PackageAliases) => void;
  onApplyAliasFilter: (aliasKey: string) => void;
  onClose: () => void;
}

export const PackageAliasesModal: React.FC<PackageAliasesModalProps> = ({
  t,
  aliases,
  activeDevice,
  seenPackages,
  onSave,
  onApplyAliasFilter,
  onClose,
}) => {
  const [draft, setDraft] = useState<PackageAliases>(() => {
    const copy: PackageAliases = { mine: [], ...aliases };
    return Object.fromEntries(Object.entries(copy).map(([k, v]) => [k, [...v]]));
  });
  const [selectedAlias, setSelectedAlias] = useState<string>(
    Object.keys(aliases)[0] || "mine"
  );
  const [newAliasName, setNewAliasName] = useState("");
  const [manualPkgInput, setManualPkgInput] = useState("");
  const [devicePackages, setDevicePackages] = useState<string[]>([]);
  const [pkgSearch, setPkgSearch] = useState("");
  const [loadingPkgs, setLoadingPkgs] = useState(false);

  const loadDevicePackages = async () => {
    if (!activeDevice || activeDevice.isOfflineFile || activeDevice.state !== "device") return;
    setLoadingPkgs(true);
    try {
      const pkgs = await invoke<string[]>("get_installed_packages", {
        serial: activeDevice.serial,
      });
      setDevicePackages(pkgs);
    } catch {
      // fallback to seenPackages
    } finally {
      setLoadingPkgs(false);
    }
  };

  useEffect(() => {
    loadDevicePackages();
  }, [activeDevice?.serial]);

  const allKnownPackages = Array.from(
    new Set([...seenPackages, ...devicePackages])
  ).sort();
  const filteredPackages = allKnownPackages.filter((p) =>
    p.toLowerCase().includes(pkgSearch.trim().toLowerCase())
  );

  const currentTargets = draft[selectedAlias] || [];

  const togglePackageInSelected = (pkg: string) => {
    setDraft((prev) => {
      const list = prev[selectedAlias] || [];
      const exists = list.includes(pkg);
      return {
        ...prev,
        [selectedAlias]: exists ? list.filter((x) => x !== pkg) : [...list, pkg],
      };
    });
  };

  const addNewAlias = () => {
    const clean = newAliasName.trim().replace(/[^a-zA-Z0-9_-]/g, "");
    if (!clean) return;
    if (!draft[clean]) {
      setDraft((prev) => ({ ...prev, [clean]: [] }));
    }
    setSelectedAlias(clean);
    setNewAliasName("");
  };

  const addPresetEuUs = () => {
    setDraft((prev) => ({
      ...prev,
      eu: prev.eu ?? [],
      us: prev.us ?? [],
    }));
    if (!draft.eu) setSelectedAlias("eu");
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card wide" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{t.aliasesModalTitle}</span>
          <button className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body" style={{ gap: 10 }}>
          <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
            {t.aliasesModalDesc}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "210px 1fr", gap: 12, minHeight: 330 }}>
            {/* Left Alias List */}
            <div
              style={{
                border: "1px solid var(--border-subtle)",
                borderRadius: 6,
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  padding: "6px 8px",
                  borderBottom: "1px solid var(--border-subtle)",
                  display: "flex",
                  gap: 4,
                }}
              >
                <input
                  className="ij-input"
                  style={{ flex: 1, minWidth: 0, height: 24 }}
                  placeholder={t.newAliasPlaceholder}
                  value={newAliasName}
                  onChange={(e) => setNewAliasName(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && addNewAlias()}
                />
                <button className="ij-btn" style={{ height: 24, padding: "0 8px" }} onClick={addNewAlias}>
                  <Plus size={13} />
                </button>
              </div>

              <div style={{ flex: 1, overflowY: "auto", padding: 4 }}>
                {Object.entries(draft).map(([key, targets]) => (
                  <div
                    key={key}
                    className={`popup-item ${selectedAlias === key ? "highlighted" : ""}`}
                    onClick={() => setSelectedAlias(key)}
                  >
                    <div style={{ display: "flex", flexDirection: "column" }}>
                      <span className="mono" style={{ fontWeight: 600 }}>
                        package:{key}
                      </span>
                      <span style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                        {targets.length === 0 ? t.unbound : t.pkgCount(targets.length)}
                      </span>
                    </div>
                    {key !== "mine" && (
                      <button
                        className="icon-btn"
                        title={t.removeTip}
                        onClick={(e) => {
                          e.stopPropagation();
                          setDraft((prev) => {
                            const next = { ...prev };
                            delete next[key];
                            return next;
                          });
                          if (selectedAlias === key) setSelectedAlias("mine");
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                ))}
              </div>

              {(!draft.eu || !draft.us) && (
                <div style={{ padding: 6, borderTop: "1px solid var(--border-subtle)" }}>
                  <button
                    className="ij-btn"
                    style={{ width: "100%", justifyContent: "center", fontSize: 11.5 }}
                    onClick={addPresetEuUs}
                  >
                    {t.addEuUsPreset}
                  </button>
                </div>
              )}
            </div>

            {/* Right Package Mapping */}
            <div
              style={{
                border: "1px solid var(--border-subtle)",
                borderRadius: 6,
                padding: 10,
                display: "flex",
                flexDirection: "column",
                gap: 8,
                overflow: "hidden",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ fontWeight: 600 }}>
                  {t.mappedPkgsFor} <code className="mono">package:{selectedAlias}</code>
                </span>
                <button
                  className="ij-btn"
                  style={{ height: 24, fontSize: 11.5 }}
                  onClick={() => {
                    onSave(draft);
                    onApplyAliasFilter(selectedAlias);
                    onClose();
                  }}
                >
                  {t.saveAndApply}
                </button>
              </div>

              {/* Manual Entry */}
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="ij-input mono"
                  style={{ flex: 1 }}
                  placeholder={t.addPkgPlaceholder}
                  value={manualPkgInput}
                  onChange={(e) => setManualPkgInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && manualPkgInput.trim()) {
                      const val = manualPkgInput.trim();
                      if (!currentTargets.includes(val)) togglePackageInSelected(val);
                      setManualPkgInput("");
                    }
                  }}
                />
                <button
                  className="ij-btn"
                  onClick={() => {
                    const val = manualPkgInput.trim();
                    if (val && !currentTargets.includes(val)) {
                      togglePackageInSelected(val);
                    }
                    setManualPkgInput("");
                  }}
                >
                  {t.add}
                </button>
              </div>

              {/* Bound Chips */}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                {currentTargets.length === 0 ? (
                  <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    {t.noPkgBoundYet}
                  </span>
                ) : (
                  currentTargets.map((pkg) => (
                    <span
                      key={pkg}
                      className="mono"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        padding: "2px 8px",
                        borderRadius: 4,
                        background: "var(--accent-soft)",
                        color: "var(--accent)",
                        fontSize: 11.5,
                      }}
                    >
                      {pkg}
                      <X
                        size={12}
                        style={{ cursor: "pointer" }}
                        onClick={() => togglePackageInSelected(pkg)}
                      />
                    </span>
                  ))
                )}
              </div>

              <div className="popup-divider" />

              {/* Search Device Packages */}
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  className="ij-input"
                  style={{ flex: 1, height: 24 }}
                  placeholder={t.searchDevicePkgs}
                  value={pkgSearch}
                  onChange={(e) => setPkgSearch(e.target.value)}
                />
                <button
                  className="ij-btn"
                  style={{ height: 24 }}
                  disabled={loadingPkgs || !activeDevice || activeDevice.isOfflineFile}
                  onClick={loadDevicePackages}
                >
                  <RefreshCw size={12} />
                  {loadingPkgs ? t.loading : t.refresh}
                </button>
              </div>

              <div style={{ flex: 1, overflowY: "auto", maxHeight: 170 }}>
                {filteredPackages.slice(0, 120).map((pkg) => {
                  const checked = currentTargets.includes(pkg);
                  return (
                    <label
                      key={pkg}
                      className="popup-item"
                      style={{ justifyContent: "flex-start", gap: 8 }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => togglePackageInSelected(pkg)}
                      />
                      <span className="mono" style={{ fontSize: 11.5 }}>
                        {pkg}
                      </span>
                    </label>
                  );
                })}
                {filteredPackages.length === 0 && (
                  <div style={{ padding: 8, color: "var(--text-muted)", fontSize: 12 }}>
                    {t.noMatchingPkgs}
                  </div>
                )}
              </div>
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
              onSave(draft);
              onClose();
            }}
          >
            {t.saveAliases}
          </button>
        </div>
      </div>
    </div>
  );
};

// ---------------- 3. Settings Modal ----------------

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

// ---------------- 4. Wi-Fi ADB Modal ----------------

interface WifiAdbModalProps {
  t: I18nMessages;
  onClose: () => void;
}

export const WifiAdbModal: React.FC<WifiAdbModalProps> = ({ t, onClose }) => {
  const [connectAddr, setConnectAddr] = useState("192.168.1.");
  const [pairAddr, setPairAddr] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  const handleConnect = async () => {
    setBusy(true);
    setStatus("");
    try {
      const res = await invoke<string>("wifi_adb_connect", { address: connectAddr });
      setStatus(res.trim() || "Connected");
    } catch (e) {
      setStatus(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handlePair = async () => {
    setBusy(true);
    setStatus("");
    try {
      const res = await invoke<string>("wifi_adb_pair", {
        address: pairAddr,
        code: pairCode,
      });
      setStatus(res.trim() || "Paired");
    } catch (e) {
      setStatus(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card" style={{ width: 440 }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{t.wifiModalTitle}</span>
          <button className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body">
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              {t.adbConnectLabel}
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                className="ij-input mono"
                style={{ flex: 1 }}
                placeholder="192.168.1.50:5555"
                value={connectAddr}
                onChange={(e) => setConnectAddr(e.target.value)}
              />
              <button className="ij-btn primary" disabled={busy} onClick={handleConnect}>
                {t.connectBtn}
              </button>
            </div>
          </div>

          <div className="popup-divider" />

          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              {t.wifiPairLabel}
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                className="ij-input mono"
                style={{ flex: 1 }}
                placeholder="IP:PairingPort"
                value={pairAddr}
                onChange={(e) => setPairAddr(e.target.value)}
              />
              <input
                className="ij-input mono"
                style={{ width: 100 }}
                placeholder={t.pairCodePlaceholder}
                value={pairCode}
                onChange={(e) => setPairCode(e.target.value)}
              />
              <button className="ij-btn" disabled={busy} onClick={handlePair}>
                {t.pairBtn}
              </button>
            </div>
          </div>

          {status && (
            <div
              className="mono"
              style={{
                padding: 8,
                borderRadius: 5,
                background: "var(--bg-editor)",
                border: "1px solid var(--border-subtle)",
                fontSize: 11.5,
              }}
            >
              {status}
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button className="ij-btn" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
};

// ---------------- 5. Screenshot Preview Modal ----------------

interface ScreenshotModalProps {
  t: I18nMessages;
  dataUrl: string;
  deviceModel: string;
  onClose: () => void;
}

export const ScreenshotModal: React.FC<ScreenshotModalProps> = ({
  t,
  dataUrl,
  deviceModel,
  onClose,
}) => {
  const [notice, setNotice] = useState("");

  const copyImage = async () => {
    try {
      await invoke("copy_base64_png_to_clipboard", { dataUrl });
      setNotice(t.copiedImageNotice);
    } catch (e) {
      setNotice(String(e));
    }
  };

  const savePng = async () => {
    const path = await saveDialog({
      defaultPath: `screenshot-${Date.now()}.png`,
      filters: [{ name: "PNG Image", extensions: ["png"] }],
    });
    if (path) {
      await invoke("save_base64_png", { dataUrl, filePath: path });
      setNotice(t.savedPngNotice);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card" style={{ width: 520 }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{t.screenshotTitle(deviceModel)}</span>
          <button className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body" style={{ alignItems: "center" }}>
          <img
            src={dataUrl}
            alt="Device Screenshot"
            style={{
              maxHeight: "62vh",
              maxWidth: "100%",
              borderRadius: 6,
              border: "1px solid var(--border-subtle)",
            }}
          />
          {notice && <span style={{ color: "var(--accent)", fontSize: 12 }}>{notice}</span>}
        </div>
        <div className="modal-footer">
          <button className="ij-btn" onClick={copyImage}>
            <Copy size={13} /> {t.copyClipboard}
          </button>
          <button className="ij-btn primary" onClick={savePng}>
            <Download size={13} /> {t.savePng}
          </button>
        </div>
      </div>
    </div>
  );
};

// ---------------- 6. JSON Inspector Modal ----------------

interface JsonViewerModalProps {
  t: I18nMessages;
  jsonText: string;
  onClose: () => void;
}

export const JsonViewerModal: React.FC<JsonViewerModalProps> = ({ t, jsonText, onClose }) => {
  const [copied, setCopied] = useState(false);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card wide" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{t.jsonModalTitle}</span>
          <button className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body">
          <pre
            className="mono"
            style={{
              margin: 0,
              padding: 12,
              background: "var(--bg-editor)",
              border: "1px solid var(--border-subtle)",
              borderRadius: 6,
              fontSize: 12,
              maxHeight: "60vh",
              overflow: "auto",
              userSelect: "text",
            }}
          >
            {jsonText}
          </pre>
        </div>
        <div className="modal-footer">
          <button
            className="ij-btn primary"
            onClick={() => {
              navigator.clipboard.writeText(jsonText);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            <Copy size={13} /> {copied ? t.copiedBtn : t.copyJson}
          </button>
          <button className="ij-btn" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
};
