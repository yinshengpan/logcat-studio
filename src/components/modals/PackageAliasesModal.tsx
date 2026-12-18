import React, { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Plus, RefreshCw, Trash2, X } from "lucide-react";
import { DeviceInfo, PackageAliases } from "../../types";
import { I18nMessages } from "../../i18n";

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
