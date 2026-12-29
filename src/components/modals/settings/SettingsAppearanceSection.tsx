/**
 * @file 全局设置 - 外观与通用分区组件
 */
import React from "react";
import { Minus, Plus } from "lucide-react";
import { AppSettings } from "../../../types";
import { I18nMessages } from "../../../i18n";
import { getHostOsAdapter, IS_MAC } from "../../../utils/hostPlatform";

export interface SettingsAppearanceSectionProps {
  t: I18nMessages;
  draft: AppSettings;
  setDraft: React.Dispatch<React.SetStateAction<AppSettings>>;
}

export const SettingsAppearanceSection: React.FC<SettingsAppearanceSectionProps> = ({
  t,
  draft,
  setDraft,
}) => (
  <>
    <div className="settings-page-title">{t.settingsNavAppearance}</div>

    <div className="settings-divider-title">{t.settingsSecAppearance}</div>
    <div className="settings-form-grid">
      {/* 主题模式分段控件 */}
      <div className="settings-row">
        <span className="settings-row-label">{t.themeLabel}</span>
        <div className="ij-segmented" role="radiogroup" aria-label={t.themeLabel}>
          {(
            [
              { id: "system", label: t.themeAuto },
              { id: "dark", label: t.themeDark },
              { id: "light", label: t.themeLight },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={draft.themeMode === opt.id}
              className={`ij-segmented-btn ${draft.themeMode === opt.id ? "active" : ""}`}
              onClick={() => setDraft((prev) => ({ ...prev, themeMode: opt.id }))}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* 界面语言分段控件 */}
      <div className="settings-row">
        <span className="settings-row-label">{t.languageLabel}</span>
        <div className="ij-segmented" role="radiogroup" aria-label={t.languageLabel}>
          {(
            [
              { id: "auto", label: t.langAuto },
              { id: "zh", label: t.langZh },
              { id: "en", label: t.langEn },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={(draft.language || "auto") === opt.id}
              className={`ij-segmented-btn ${(draft.language || "auto") === opt.id ? "active" : ""}`}
              onClick={() => setDraft((prev) => ({ ...prev, language: opt.id }))}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
    </div>

    <div className="settings-divider-title">{t.settingsSecBehavior}</div>
    <div className="settings-form-grid">
      {/* 字号调节 + 实时等宽预览 */}
      <div className="settings-row align-top">
        <span className="settings-row-label">{t.settingsFontSizeLabel}</span>
        <div style={{ display: "flex", flexDirection: "column", gap: 7, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="ij-btn"
              style={{ width: 26, height: 26, padding: 0 }}
              aria-label="-"
              disabled={draft.fontSize <= 10}
              onClick={() =>
                setDraft((prev) => ({
                  ...prev,
                  fontSize: Math.max(10, prev.fontSize - 1),
                }))
              }
            >
              <Minus size={12} strokeWidth={1.75} />
            </button>
            <input
              type="number"
              min={10}
              max={22}
              step={1}
              className="ij-input mono"
              aria-label={t.settingsFontSizeLabel}
              style={{ width: 56, height: 26, textAlign: "center" }}
              value={draft.fontSize || ""}
              onChange={(e) => {
                const raw = e.target.value;
                setDraft((prev) => ({
                  ...prev,
                  fontSize: raw === "" ? (0 as number) : Number(raw),
                }));
              }}
              onBlur={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  fontSize: Math.max(10, Math.min(22, Math.round(Number(e.target.value) || 12))),
                }))
              }
            />
            <button
              type="button"
              className="ij-btn"
              style={{ width: 26, height: 26, padding: 0 }}
              aria-label="+"
              disabled={draft.fontSize >= 22}
              onClick={() =>
                setDraft((prev) => ({
                  ...prev,
                  fontSize: Math.min(22, prev.fontSize + 1),
                }))
              }
            >
              <Plus size={12} strokeWidth={1.75} />
            </button>
            <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>px</span>
          </div>
          <div
            className="mono"
            style={{
              fontSize: `${Math.max(10, Math.min(22, Number(draft.fontSize) || 12))}px`,
              lineHeight: 1.45,
              padding: "6px 10px",
              borderRadius: 5,
              border: "1px solid var(--border-subtle)",
              background: "var(--bg-surface)",
              color: "var(--text-log)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            14:20:05.128  MainActivity  I  Logcat Studio
          </div>
        </div>
      </div>

      {/* 单设备缓冲上限 */}
      <div className="settings-row">
        <span className="settings-row-label">{t.settingsBufferLabel}</span>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input
            type="number"
            min={1}
            max={256}
            step={1}
            className="ij-input mono"
            aria-label={t.settingsBufferLabel}
            style={{ width: 76 }}
            value={draft.maxBufferMb || ""}
            onChange={(e) => {
              const raw = e.target.value;
              setDraft((prev) => ({
                ...prev,
                maxBufferMb: raw === "" ? (0 as number) : Number(raw),
              }));
            }}
            onBlur={(e) =>
              setDraft((prev) => ({
                ...prev,
                maxBufferMb: Math.max(1, Math.min(256, Math.round(Number(e.target.value) || 20))),
              }))
            }
          />
          <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>{t.mbUnit}</span>
        </div>
      </div>

      {/* 新建标签页默认筛选条件 */}
      <div className="settings-row align-top">
        <span className="settings-row-label">{t.defaultFilterLabel}</span>
        <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
          <input
            className="ij-input mono"
            style={{ width: "100%" }}
            placeholder={t.defaultFilterPlaceholder}
            value={draft.defaultNewTabQuery}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, defaultNewTabQuery: e.target.value }))
            }
          />
          <div className="settings-field-hint">{t.defaultFilterHint}</div>
        </div>
      </div>
    </div>

    {/* 顶部菜单栏（macOS）/ 系统托盘（Windows）驻留模式（由 HostOsAdapter.supportsTray 驱动） */}
    {getHostOsAdapter().supportsTray && (
      <>
        <div className="settings-divider-title">
          {IS_MAC ? t.settingsSecMenuBar : t.settingsSecTray}
        </div>
        <div className="settings-form-grid">
          <div className="settings-row align-top">
            <span className="settings-row-label" />
            <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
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
                  checked={Boolean(draft.showTrayIcon)}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setDraft((prev) => ({
                      ...prev,
                      showTrayIcon: checked,
                      ...(checked ? {} : { hideDockIcon: false, closeToTray: false }),
                    }));
                  }}
                />
                <span>{IS_MAC ? t.showMenuBarIconLabel : t.showTrayIconLabel}</span>
              </label>

              {getHostOsAdapter().supportsHideDock && (
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 12,
                    cursor: draft.showTrayIcon ? "pointer" : "not-allowed",
                    opacity: draft.showTrayIcon ? 1 : 0.55,
                  }}
                >
                  <input
                    type="checkbox"
                    disabled={!draft.showTrayIcon}
                    checked={Boolean(draft.showTrayIcon && draft.hideDockIcon)}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setDraft((prev) => ({
                        ...prev,
                        hideDockIcon: checked,
                        ...(checked ? { closeToTray: true } : {}),
                      }));
                    }}
                  />
                  <span>{t.hideDockIconLabel}</span>
                </label>
              )}

              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                  cursor:
                    draft.showTrayIcon && !(getHostOsAdapter().supportsHideDock && draft.hideDockIcon)
                      ? "pointer"
                      : "not-allowed",
                  opacity:
                    draft.showTrayIcon && !(getHostOsAdapter().supportsHideDock && draft.hideDockIcon)
                      ? 1
                      : 0.55,
                }}
              >
                <input
                  type="checkbox"
                  disabled={
                    !draft.showTrayIcon ||
                    (getHostOsAdapter().supportsHideDock && Boolean(draft.hideDockIcon))
                  }
                  checked={Boolean(
                    draft.showTrayIcon &&
                      (draft.closeToTray || (getHostOsAdapter().supportsHideDock && draft.hideDockIcon))
                  )}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, closeToTray: e.target.checked }))
                  }
                />
                <span>{IS_MAC ? t.closeToMenuBarLabel : t.closeToTrayLabel}</span>
              </label>

              <div className="settings-field-hint">{t.trayModeHint}</div>
            </div>
          </div>
        </div>
      </>
    )}
  </>
);
