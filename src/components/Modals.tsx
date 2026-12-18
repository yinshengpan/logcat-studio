import React, { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { BookOpen, Copy, Download, FolderOpen, Plus, RefreshCw, Trash2, X } from "lucide-react";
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
                  disabled={
                    loadingPkgs ||
                    !activeDevice ||
                    activeDevice.isOfflineFile ||
                    activeDevice.state !== "device"
                  }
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
  title?: string;
  onClose: () => void;
}

export const JsonViewerModal: React.FC<JsonViewerModalProps> = ({
  t,
  jsonText,
  title,
  onClose,
}) => {
  const [copied, setCopied] = useState(false);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card wide" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{title ?? t.jsonModalTitle}</span>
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

// ---------------- 7. User Guide & Documentation Modal ----------------

interface GuideModalProps {
  t: I18nMessages;
  lang: "zh" | "en";
  onClose: () => void;
}

export const GuideModal: React.FC<GuideModalProps> = ({ t, lang, onClose }) => {
  const isZh = lang === "zh";

  const sectionStyle: React.CSSProperties = {
    border: "1px solid var(--border-subtle)",
    borderRadius: 7,
    padding: "10px 12px",
    background: "var(--bg-editor)",
    display: "flex",
    flexDirection: "column",
    gap: 6,
  };

  const headingStyle: React.CSSProperties = {
    fontWeight: 600,
    fontSize: 12.5,
    color: "var(--accent)",
    display: "flex",
    alignItems: "center",
    gap: 6,
  };

  const syntaxRows = isZh
    ? [
        ["package:mine / tag:OkHttp", "按包名别名或 Tag 包含匹配"],
        ["tag=:MainActivity", "= 精确匹配 Tag（不含前缀后缀）"],
        ["tag~:^Http.*  或  /regex/", "~ 或 /.../ 使用正则表达式匹配"],
        ["-tag:Chatty  /  -package:eu", "- 前缀取反排除指定条件"],
        ["level:warn  /  level=:error", "默认匹配该级别及以上；=: 仅匹配精确级别"],
        ["age:30s / 5m / 2h / 1d", "仅显示最近指定时间内的日志"],
        ["is:crash / is:stacktrace / is:firebase", "匹配崩溃异常、堆栈或 Firebase 日志"],
        ["pid:1234  /  tid:5", "按进程 ID / 线程 ID 精确筛选"],
        ["buffer:crash  /  buf:main", "按日志缓冲区筛选 (main/system/crash/events/radio)"],
        ['name:"支付链路"  (tag:Pay | level:error)', "自定义筛选名 + & / | / () 逻辑组合"],
      ]
    : [
        ["package:mine / tag:OkHttp", "Substring match on package alias or tag"],
        ["tag=:MainActivity", "= Exact match on field"],
        ["tag~:^Http.*  or  /regex/", "~ or /.../ Regular expression match"],
        ["-tag:Chatty  /  -package:eu", "- Negation to exclude matching logs"],
        ["level:warn  /  level=:error", "Minimum severity level; =: for exact level"],
        ["age:30s / 5m / 2h / 1d", "Logs within relative time window"],
        ["is:crash / is:stacktrace / is:firebase", "Match crashes, stacktraces, or Firebase logs"],
        ["pid:1234  /  tid:5", "Exact process ID / thread ID match"],
        ["buffer:crash  /  buf:main", "Filter by log buffer (main/system/crash/events/radio)"],
        ['name:"Pay Flow"  (tag:Pay | level:error)', "Display name + &, |, () boolean logic"],
      ];

  const shortcutRows = isZh
    ? [
        ["Cmd + T / Cmd + W", "新建标签页 / 关闭当前分屏或标签页"],
        ["Cmd + D / Cmd + Shift + D", "向右分屏 / 向下分屏"],
        ["Cmd + F", "在当前日志视图中查找（支持大小写与正则）"],
        ["Cmd + K", "清空当前日志视图及设备缓冲区"],
        ["Shift + 点击 / Cmd + C", "连续多选多行日志并格式化复制"],
        ["Ctrl + Space", "在筛选框中唤起智能自动补全"],
        ["Cmd + + / Cmd + - / Cmd + ,", "放大字号 / 缩小字号 / 打开设置"],
      ]
    : [
        ["Cmd + T / Cmd + W", "New tab / Close split pane or tab"],
        ["Cmd + D / Cmd + Shift + D", "Split Right / Split Down"],
        ["Cmd + F", "Find in current log view (Case / Regex)"],
        ["Cmd + K", "Clear log view and device buffer"],
        ["Shift + Click / Cmd + C", "Select multiple rows and copy formatted lines"],
        ["Ctrl + Space", "Trigger query autocomplete"],
        ["Cmd + + / Cmd + - / Cmd + ,", "Zoom font in / out / Open Settings"],
      ];

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card wide" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
            <BookOpen size={15} />
            {t.guideModalTitle}
          </span>
          <button className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body" style={{ gap: 10, fontSize: 12, lineHeight: 1.55 }}>
          {/* 1. Device & Aliases */}
          <div style={sectionStyle}>
            <div style={headingStyle}>
              {isZh ? "1. 设备连接与包名别名 (package:mine)" : "1. Device Connection & Package Aliases"}
            </div>
            <div>
              {isZh ? (
                <>
                  • 自动探测本机 ADB 并实时监听 USB 真机与模拟器；点击设备下拉框旁的 <strong>Wi-Fi 图标</strong> 可无线配对/连接（<code>adb pair</code> / <code>adb connect</code>）。<br />
                  • 工具栏自带 <code>mine</code> 芯片，点击最右侧的 <strong>配置图标</strong> 可为 <code>mine</code> 绑定包名，也可手动新增如 <code>eu</code>、<code>us</code>、<code>dev</code> 等自定义别名（支持通配符如 <code>com.app.eu*</code> 及多包名绑定）。<br />
                  • 在任意日志行上 <strong>右键 → 绑定到别名</strong> 即可一键把该包名加入对应别名。
                </>
              ) : (
                <>
                  • Auto-detects ADB and monitors USB devices and emulators in real time; click the <strong>Wi-Fi icon</strong> next to the device picker to run <code>adb connect</code> / <code>adb pair</code>.<br />
                  • Click the <strong>alias config icon</strong> next to the <code>mine</code> chip to bind packages to <code>mine</code> or manually add custom aliases (e.g. <code>eu</code>, <code>us</code>, wildcards like <code>com.app.eu*</code>).<br />
                  • Right-click any log row → <strong>Bind to alias</strong> for 1-click assignment.
                </>
              )}
            </div>
          </div>

          {/* 2. Query Syntax */}
          <div style={sectionStyle}>
            <div style={headingStyle}>
              {isZh ? "2. 筛选查询语法（1:1 对标 Android Studio）" : "2. Query Syntax (1:1 Android Studio)"}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "4px 12px" }}>
              {syntaxRows.map(([code, desc]) => (
                <div key={code} style={{ display: "flex", flexDirection: "column", padding: "2px 0" }}>
                  <code className="mono" style={{ color: "var(--syn-key)", fontSize: 11.5 }}>
                    {code}
                  </code>
                  <span style={{ color: "var(--text-secondary)", fontSize: 11.5 }}>{desc}</span>
                </div>
              ))}
            </div>
          </div>

          {/* 3. Toolbar & Log Interactions */}
          <div style={sectionStyle}>
            <div style={headingStyle}>
              {isZh ? "3. 左侧工具栏与日志交互说明" : "3. Toolbar & Log Interactions"}
            </div>
            <div>
              {isZh ? (
                <>
                  • <strong>左侧垂直工具栏</strong>（从上到下）：清空日志、暂停/恢复、重启日志流、滚到底部、上/下一个堆栈跳转、自动换行、视图列配置（Standard / Compact / 自定义列）、向右/向下分屏、设备截屏（支持直接复制图片）、设备录屏（MP4）、导出/导入（100% 兼容 Android Studio 的 <code>.logcat</code> 文件与 <code>.txt</code>）。<br />
                  • <strong>列宽调整与折叠</strong>：可直接拖拽表头 <code>Tag</code> / <code>包名</code> 分隔线调整列宽；右键菜单支持「仅看/屏蔽 Tag 或包名」、「折叠此类日志」、以及对含 JSON 的日志行点击 <code>{"{JSON}"}</code> 格式化预览。<br />
                  • <strong>堆栈源码跳转</strong>：在设置中填写「项目源码根目录」与「外部编辑器命令（如 <code>code -g {"{file}:{line}"}</code>）」后，点击堆栈中的蓝色 <code>(MainActivity.kt:42)</code> 即可直接打开源码并定位行号。
                </>
              ) : (
                <>
                  • <strong>Left Toolbar</strong> (top to bottom): Clear, Pause/Resume, Restart, Scroll to End, Prev/Next Stack Trace, Soft-Wrap, Formatting Options (Standard / Compact / Modify Views), Split Right/Down, Screenshot (copy/save PNG), Screen Record (MP4), Export/Import Android Studio <code>.logcat</code> &amp; <code>.txt</code>.<br />
                  • <strong>Resizable Columns &amp; Folding</strong>: Drag column dividers on <code>Tag</code> / <code>Package</code> headers; right-click rows to filter/ignore, fold repetitive lines, or click <code>{"{JSON}"}</code> to inspect formatted JSON.<br />
                  • <strong>Stack Trace Jump</strong>: Set Project Source Root &amp; External Editor Command in Settings to jump straight to <code>(MainActivity.kt:42)</code>.
                </>
              )}
            </div>
          </div>

          {/* 4. Shortcuts */}
          <div style={sectionStyle}>
            <div style={headingStyle}>
              {isZh ? "4. 常用快捷键 (macOS)" : "4. Keyboard Shortcuts (macOS)"}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "4px 12px" }}>
              {shortcutRows.map(([k, d]) => (
                <div key={k} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <code className="mono" style={{ color: "var(--text-primary)", fontSize: 11.5 }}>
                    {k}
                  </code>
                  <span style={{ color: "var(--text-secondary)", fontSize: 11.5, textAlign: "right" }}>
                    {d}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <button className="ij-btn primary" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
};
