import React, { useState } from "react";
import { X } from "lucide-react";
import { FormattingOptions, STANDARD_FORMATTING, COMPACT_FORMATTING } from "../../types";
import { I18nMessages } from "../../i18n";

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
