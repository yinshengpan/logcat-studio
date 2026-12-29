/**
 * @file 全局设置 - 录屏参数与配置备份恢复分区组件
 */
import React from "react";
import { Download, FileArchive, Upload } from "lucide-react";
import { AppSettings } from "../../../types";
import { I18nMessages } from "../../../i18n";
import { IS_MAC } from "../../../utils/hostPlatform";

export interface SettingsMediaSectionProps {
  t: I18nMessages;
  draft: AppSettings;
  setDraft: React.Dispatch<React.SetStateAction<AppSettings>>;
  onExportConfig?: () => Promise<void> | void;
  onImportConfig?: () => Promise<void> | void;
  onExportDiagnostics?: () => Promise<void> | void;
}

export const SettingsMediaSection: React.FC<SettingsMediaSectionProps> = ({
  t,
  draft,
  setDraft,
  onExportConfig,
  onImportConfig,
  onExportDiagnostics,
}) => (
  <>
    <div className="settings-page-title">{t.settingsNavMedia}</div>

    {/* 录屏参数设置 */}
    <div className="settings-divider-title">{t.recordOptionsLabel}</div>
    <div className="settings-form-grid">
      <div className="settings-row">
        <span className="settings-row-label">{t.recordSizeLabel}</span>
        <input
          className="ij-input mono"
          style={{ width: 160 }}
          placeholder={t.recordSizePlaceholder}
          value={draft.recordSize || ""}
          onChange={(e) => setDraft((prev) => ({ ...prev, recordSize: e.target.value }))}
        />
      </div>

      <div className="settings-row">
        <span className="settings-row-label">{t.recordBitRateLabel}</span>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input
            type="number"
            min={1}
            max={24}
            step={1}
            className="ij-input mono"
            aria-label={t.recordBitRateLabel}
            style={{ width: 80 }}
            value={draft.recordBitRateMb === 0 ? "" : (draft.recordBitRateMb ?? 4)}
            onChange={(e) => {
              const raw = e.target.value;
              setDraft((prev) => ({
                ...prev,
                recordBitRateMb: raw === "" ? (0 as number) : Number(raw),
              }));
            }}
            onBlur={(e) =>
              setDraft((prev) => ({
                ...prev,
                recordBitRateMb: Math.max(1, Math.min(24, Math.round(Number(e.target.value) || 4))),
              }))
            }
          />
          <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>{t.mbpsUnit}</span>
        </div>
      </div>

      <div className="settings-row">
        <span className="settings-row-label" />
        <label
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            fontSize: 12,
            cursor: "pointer",
          }}
        >
          <input
            type="checkbox"
            checked={Boolean(draft.recordShowTouches)}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, recordShowTouches: e.target.checked }))
            }
          />
          <span>{t.recordShowTouchesLabel}</span>
        </label>
      </div>

      {IS_MAC && (
        <div className="settings-row align-top">
          <span className="settings-row-label" />
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontSize: 12,
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={Boolean(draft.recordIosAudio)}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, recordIosAudio: e.target.checked }))
                }
              />
              <span>{t.recordIosAudioLabel}</span>
            </label>
            <div className="settings-field-hint">{t.recordIosAudioHint}</div>
          </div>
        </div>
      )}
    </div>

    {/* 配置备份与恢复 */}
    {(onImportConfig || onExportConfig) && (
      <>
        <div className="settings-divider-title">{t.configBackupLabel}</div>
        <div className="settings-section-card">
          <div
            style={{
              fontSize: 11.5,
              color: "var(--text-secondary)",
              lineHeight: 1.5,
            }}
          >
            {t.configBackupDesc}
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {onImportConfig && (
              <button type="button" className="ij-btn" onClick={() => onImportConfig()}>
                <Upload size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.importConfigBtn}</span>
              </button>
            )}
            {onExportConfig && (
              <button type="button" className="ij-btn" onClick={() => onExportConfig()}>
                <Download size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.exportConfigBtn}</span>
              </button>
            )}
          </div>
        </div>
      </>
    )}

    {/* 脱敏诊断信息包 */}
    {onExportDiagnostics && (
      <>
        <div className="settings-divider-title">{t.diagnosticsBundleLabel}</div>
        <div className="settings-section-card">
          <div
            style={{
              fontSize: 11.5,
              color: "var(--text-secondary)",
              lineHeight: 1.5,
            }}
          >
            {t.diagnosticsBundleDesc}
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="ij-btn" onClick={() => onExportDiagnostics()}>
              <FileArchive size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.exportDiagnosticsBtn}</span>
            </button>
          </div>
        </div>
      </>
    )}
  </>
);
