/**
 * @file 全局设置 - 日志级别配色与实时预览分区组件
 */
import React from "react";
import { RotateCcw } from "lucide-react";
import {
  AppSettings,
  DEFAULT_DARK_COLORS,
  DEFAULT_LIGHT_COLORS,
  LogColorScheme,
  LogLevel,
} from "../../../types";
import { I18nMessages } from "../../../i18n";

/** 支持自定义配色的标准 Logcat 日志级别列表。 */
const LOG_LEVELS: LogLevel[] = ["VERBOSE", "DEBUG", "INFO", "WARN", "ERROR", "ASSERT"];

/** 实时配色预览用的模拟 Logcat 日志行。 */
const PREVIEW_SAMPLE_LOGS: ReadonlyArray<{
  level: LogLevel;
  time: string;
  tag: string;
  message: string;
}> = [
  {
    level: "VERBOSE",
    time: "14:20:01.042",
    tag: "OkHttp",
    message: "--> GET https://api.example.com/v2/devices",
  },
  {
    level: "DEBUG",
    time: "14:20:01.189",
    tag: "MainActivity",
    message: "onResume: restored 3 active panes",
  },
  {
    level: "INFO",
    time: "14:20:01.304",
    tag: "ActivityManager",
    message: "Displayed com.example.app/.MainActivity: +142ms",
  },
  {
    level: "WARN",
    time: "14:20:02.015",
    tag: "Choreographer",
    message: "Skipped 38 frames! The application may be doing too much work.",
  },
  {
    level: "ERROR",
    time: "14:20:02.411",
    tag: "NetworkClient",
    message: "java.net.SocketTimeoutException: failed to connect after 10000ms",
  },
  {
    level: "ASSERT",
    time: "14:20:02.890",
    tag: "AndroidRuntime",
    message: "FATAL EXCEPTION: main (Process: com.example.app, PID: 4821)",
  },
];

/** 深拷贝颜色方案，避免引用默认常量导致意外修改。 */
function cloneColorScheme(scheme: LogColorScheme): LogColorScheme {
  return JSON.parse(JSON.stringify(scheme));
}

export interface SettingsColorsSectionProps {
  t: I18nMessages;
  draft: AppSettings;
  setDraft: React.Dispatch<React.SetStateAction<AppSettings>>;
  previewMode: "dark" | "light";
  onChangePreviewMode: (mode: "dark" | "light") => void;
}

export const SettingsColorsSection: React.FC<SettingsColorsSectionProps> = ({
  t,
  draft,
  setDraft,
  previewMode,
  onChangePreviewMode,
}) => {
  const activeColorScheme = previewMode === "dark" ? draft.darkColors : draft.lightColors;

  const updateLevelColor = (
    lvl: LogLevel,
    field: "fg" | "badgeBg" | "badgeFg",
    value: string
  ) => {
    const schemeKey = previewMode === "dark" ? "darkColors" : "lightColors";
    setDraft((prev) => ({
      ...prev,
      [schemeKey]: {
        ...prev[schemeKey],
        [lvl]: {
          ...prev[schemeKey][lvl],
          [field]: value,
        },
      },
    }));
  };

  const resetActiveColors = () => {
    if (previewMode === "dark") {
      setDraft((prev) => ({ ...prev, darkColors: cloneColorScheme(DEFAULT_DARK_COLORS) }));
    } else {
      setDraft((prev) => ({ ...prev, lightColors: cloneColorScheme(DEFAULT_LIGHT_COLORS) }));
    }
  };

  const previewBg = previewMode === "dark" ? "#1e1f22" : "#ffffff";
  const previewMetaColor = previewMode === "dark" ? "#8c8f96" : "#5a5d65";

  return (
    <>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <div className="settings-page-title">{t.settingsNavColors}</div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <div className="ij-segmented" role="radiogroup" aria-label={t.settingsNavColors}>
            <button
              type="button"
              role="radio"
              aria-checked={previewMode === "dark"}
              className={`ij-segmented-btn ${previewMode === "dark" ? "active" : ""}`}
              onClick={() => onChangePreviewMode("dark")}
            >
              {t.settingsPreviewDark}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={previewMode === "light"}
              className={`ij-segmented-btn ${previewMode === "light" ? "active" : ""}`}
              onClick={() => onChangePreviewMode("light")}
            >
              {t.settingsPreviewLight}
            </button>
          </div>
          <button
            type="button"
            className="ij-btn"
            style={{ height: 26, fontSize: 11.5 }}
            onClick={resetActiveColors}
          >
            <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.resetDefaults}</span>
          </button>
        </div>
      </div>

      {/* 六级日志配色编辑表 */}
      <div className="settings-color-table">
        {LOG_LEVELS.map((lvl) => {
          const colorCfg = activeColorScheme[lvl];
          return (
            <div key={lvl} className="settings-color-row">
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 96 }}>
                <span
                  className="level-badge mono"
                  style={{
                    backgroundColor: colorCfg.badgeBg,
                    color: colorCfg.badgeFg,
                    marginTop: 0,
                  }}
                >
                  {lvl[0]}
                </span>
                <span style={{ fontWeight: 500, fontSize: 12 }}>{lvl}</span>
              </div>

              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  flexWrap: "wrap",
                }}
              >
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    fontSize: 11,
                    color: "var(--text-secondary)",
                  }}
                >
                  <span>{t.settingsColorText}</span>
                  <input
                    type="color"
                    className="settings-color-input"
                    value={colorCfg.fg}
                    onChange={(e) => updateLevelColor(lvl, "fg", e.target.value)}
                  />
                </label>

                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    fontSize: 11,
                    color: "var(--text-secondary)",
                  }}
                >
                  <span>{t.settingsColorBadgeBg}</span>
                  <input
                    type="color"
                    className="settings-color-input"
                    value={colorCfg.badgeBg}
                    onChange={(e) => updateLevelColor(lvl, "badgeBg", e.target.value)}
                  />
                </label>

                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    fontSize: 11,
                    color: "var(--text-secondary)",
                  }}
                >
                  <span>{t.settingsColorBadgeFg}</span>
                  <input
                    type="color"
                    className="settings-color-input"
                    value={colorCfg.badgeFg}
                    onChange={(e) => updateLevelColor(lvl, "badgeFg", e.target.value)}
                  />
                </label>

                <span
                  className="mono"
                  style={{
                    width: 58,
                    textAlign: "right",
                    fontSize: 11,
                    color: "var(--text-secondary)",
                  }}
                >
                  {colorCfg.fg.toUpperCase()}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      {/* 实时 Logcat 效果预览窗格 */}
      <div className="settings-divider-title">{t.settingsLivePreview}</div>
      <div
        className="settings-color-preview"
        style={{
          background: previewBg,
          fontSize: `${Math.max(10, Math.min(22, Number(draft.fontSize) || 12))}px`,
        }}
      >
        {PREVIEW_SAMPLE_LOGS.map((sample) => {
          const c = activeColorScheme[sample.level];
          return (
            <div
              key={sample.level}
              className="mono"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                whiteSpace: "nowrap",
              }}
            >
              <span style={{ color: previewMetaColor, flexShrink: 0 }}>{sample.time}</span>
              <span
                style={{
                  color: previewMetaColor,
                  width: 112,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  flexShrink: 0,
                }}
              >
                {sample.tag}
              </span>
              <span
                className="level-badge"
                style={{
                  backgroundColor: c.badgeBg,
                  color: c.badgeFg,
                  marginTop: 0,
                }}
              >
                {sample.level[0]}
              </span>
              <span style={{ color: c.fg }}>{sample.message}</span>
            </div>
          );
        })}
      </div>
    </>
  );
};
