/**
 * @file 全局设置 - ADB、源码路径与外部工具链分区组件
 */
import React, { useMemo, useRef } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FolderOpen, HelpCircle, RefreshCw, X } from "lucide-react";
import { AppSettings, JadxStatus } from "../../../types";
import { I18nMessages } from "../../../i18n";
import type { AdbSource, IosBackendStatus } from "../../../api/tauri";
import { getHostOsAdapter } from "../../../utils/hostPlatform";

/** 支持订阅的 Android logcat 环形缓冲区列表。 */
const ALL_BUFFERS = ["main", "system", "crash", "events", "radio"];
/** 外部编辑器常用快捷命令预设。 */
const EDITOR_PRESETS = [
  { label: "VS Code", cmd: "code -g {file}:{line}" },
  { label: "Cursor", cmd: "cursor -g {file}:{line}" },
  { label: "Android Studio", cmd: "studio --line {line} {file}" },
] as const;

export interface SettingsToolsSectionProps {
  t: I18nMessages;
  draft: AppSettings;
  setDraft: React.Dispatch<React.SetStateAction<AppSettings>>;
  savedAdbPath: string;
  jadxStatus: JadxStatus | null;
  onRedetectJadx?: () => void;
  adbPathResolved: string | null;
  adbSourceResolved: AdbSource | null;
  savedIosEnabled?: boolean;
  iosBackendStatus?: IosBackendStatus | null;
  iosSupported?: boolean;
}

export const SettingsToolsSection: React.FC<SettingsToolsSectionProps> = ({
  t,
  draft,
  setDraft,
  savedAdbPath,
  jadxStatus,
  onRedetectJadx,
  adbPathResolved,
  adbSourceResolved,
  savedIosEnabled = true,
  iosBackendStatus = null,
  iosSupported = true,
}) => {
  // 切换 ADB 缓冲区勾选状态；若全部取消则兜底保留 main，避免 logcat 启动参数为空
  const toggleBuffer = (buf: string) => {
    setDraft((prev) => {
      const has = prev.buffers.includes(buf);
      const next = has ? prev.buffers.filter((b) => b !== buf) : [...prev.buffers, buf];
      return { ...prev, buffers: next.length > 0 ? next : ["main"] };
    });
  };

  const pickingDialogRef = useRef(false);

  const browseJadx = async () => {
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      const picked = await openDialog({ multiple: false, title: t.apkSelectJadxDialogTitle });
      if (typeof picked === "string") {
        setDraft((prev) => ({ ...prev, jadxPath: picked }));
      }
    } catch {
      // 忽略取消或对话框异常
    } finally {
      pickingDialogRef.current = false;
    }
  };

  const browseAdb = async () => {
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      const picked = await openDialog({ multiple: false, title: t.selectAdbDialogTitle });
      if (typeof picked === "string") {
        setDraft((prev) => ({ ...prev, adbPath: picked }));
      }
    } catch {
      // 忽略取消或对话框异常
    } finally {
      pickingDialogRef.current = false;
    }
  };

  const browseMapping = async () => {
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      const picked = await openDialog({ multiple: false, title: t.selectMappingDialogTitle });
      if (typeof picked === "string") {
        setDraft((prev) => ({ ...prev, mappingPath: picked }));
      }
    } catch {
      // 忽略取消或对话框异常
    } finally {
      pickingDialogRef.current = false;
    }
  };

  const browseProjectRoot = async () => {
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: t.selectProjectRootDialogTitle,
      });
      if (typeof picked === "string") {
        setDraft((prev) => ({ ...prev, projectRoot: picked }));
      }
    } catch {
      // 忽略取消或对话框异常
    } finally {
      pickingDialogRef.current = false;
    }
  };

  const browseIosDdiDir = async () => {
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: t.selectIosDdiDirTitle,
      });
      if (typeof picked === "string") {
        setDraft((prev) => ({ ...prev, iosDdiDir: picked }));
      }
    } catch {
      // 忽略取消或对话框异常
    } finally {
      pickingDialogRef.current = false;
    }
  };

  // 仅当用户修改了尚未保存的自定义路径时预览“手动指定”；否则以后端精确上报的来源分类为准
  // （避免非法文件名被后端回退至系统/内置 ADB 后仍误显示“手动指定”）。
  const adbSourceBadge = useMemo(() => {
    const draftTrim = draft.adbPath.trim();
    if (draftTrim && draftTrim !== savedAdbPath.trim()) {
      return t.settingsAdbSourceCustom;
    }
    if (!adbPathResolved) return null;
    if (adbSourceResolved === "bundled") return t.settingsAdbSourceBundled;
    if (adbSourceResolved === "system") return t.settingsAdbSourceSystem;
    if (adbSourceResolved === "custom") return t.settingsAdbSourceCustom;
    return null;
  }, [
    draft.adbPath,
    savedAdbPath,
    adbPathResolved,
    adbSourceResolved,
    t.settingsAdbSourceCustom,
    t.settingsAdbSourceBundled,
    t.settingsAdbSourceSystem,
  ]);

  return (
    <>
      <div className="settings-page-title">{t.settingsNavTools}</div>

      <div className="settings-divider-title">{t.settingsSecAdb}</div>
      <div className="settings-form-grid">
        {/* ADB 可执行文件路径 + 来源状态条 */}
        <div className="settings-row align-top">
          <span className="settings-row-label">
            <span>{t.adbPathLabel}</span>
            <span className="settings-help-icon" data-tooltip={t.adbPathTooltip}>
              <HelpCircle size={12} strokeWidth={1.6} aria-hidden="true" />
            </span>
          </span>
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                className="ij-input mono"
                style={{ flex: 1, minWidth: 0 }}
                placeholder={t.adbPathPlaceholder}
                value={draft.adbPath}
                onChange={(e) => setDraft((prev) => ({ ...prev, adbPath: e.target.value }))}
              />
              <button
                type="button"
                className="ij-btn"
                title={t.selectAdbDialogTitle}
                aria-label={t.selectAdbDialogTitle}
                onClick={browseAdb}
              >
                <FolderOpen size={13} strokeWidth={1.5} aria-hidden="true" />
              </button>
              {draft.adbPath && (
                <button
                  type="button"
                  className="ij-btn"
                  title={t.clearBtn}
                  aria-label={t.clearBtn}
                  onClick={() => setDraft((prev) => ({ ...prev, adbPath: "" }))}
                >
                  <X size={13} strokeWidth={1.5} aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="settings-adb-status" title={adbPathResolved || t.adbNotFound}>
              <span
                className={`status-dot ${adbPathResolved ? "ok" : "err"}`}
                aria-hidden="true"
                style={{ flexShrink: 0, marginRight: 2 }}
              />
              {adbSourceBadge && <span className="settings-adb-badge">{adbSourceBadge}</span>}
              <span className="settings-adb-status-text mono">
                {adbPathResolved ? t.adbEffectivePath(adbPathResolved) : t.adbNotFound}
              </span>
            </div>
          </div>
        </div>

        {/* ADB 日志缓冲区胶囊多选 */}
        <div className="settings-row">
          <span className="settings-row-label">{t.adbBuffersLabel}</span>
          <div className="settings-buffer-pills">
            {ALL_BUFFERS.map((buf) => {
              const active = draft.buffers.includes(buf);
              return (
                <button
                  key={buf}
                  type="button"
                  className={`settings-buffer-pill mono ${active ? "active" : ""}`}
                  aria-pressed={active}
                  onClick={() => toggleBuffer(buf)}
                >
                  {buf}
                </button>
              );
            })}
          </div>
        </div>

        {/* 清屏时同步清空设备缓冲区 */}
        <div className="settings-row">
          <span className="settings-row-label" />
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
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
                checked={draft.clearDeviceOnClear}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, clearDeviceOnClear: e.target.checked }))
                }
              />
              <span>{t.clearDeviceCheck}</span>
            </label>
            <span className="settings-help-icon" data-tooltip={t.clearDeviceTooltip}>
              <HelpCircle size={12} strokeWidth={1.6} aria-hidden="true" />
            </span>
          </div>
        </div>
      </div>

      <div className="settings-divider-title">{t.settingsSecSource}</div>
      <div className="settings-form-grid">
        {/* 项目源码根目录 */}
        <div className="settings-row align-top">
          <span className="settings-row-label">{t.projectRootLabel}</span>
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            <div style={{ display: "flex", gap: 6, minWidth: 0 }}>
              <input
                className="ij-input mono"
                style={{ flex: 1, minWidth: 0 }}
                placeholder={t.projectRootPlaceholder}
                value={draft.projectRoot || ""}
                onChange={(e) => setDraft((prev) => ({ ...prev, projectRoot: e.target.value }))}
              />
              <button
                type="button"
                className="ij-btn"
                title={t.selectProjectRootDialogTitle}
                aria-label={t.selectProjectRootDialogTitle}
                onClick={browseProjectRoot}
              >
                <FolderOpen size={13} strokeWidth={1.5} aria-hidden="true" />
              </button>
              {draft.projectRoot && (
                <button
                  type="button"
                  className="ij-btn"
                  title={t.clearBtn}
                  aria-label={t.clearBtn}
                  onClick={() => setDraft((prev) => ({ ...prev, projectRoot: "" }))}
                >
                  <X size={13} strokeWidth={1.5} aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="settings-field-hint">{t.projectRootHint}</div>
          </div>
        </div>

        {/* R8 / ProGuard mapping.txt 路径 */}
        <div className="settings-row align-top">
          <span className="settings-row-label">{t.mappingPathLabel}</span>
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            <div style={{ display: "flex", gap: 6, minWidth: 0 }}>
              <input
                className="ij-input mono"
                style={{ flex: 1, minWidth: 0 }}
                placeholder={t.mappingPathPlaceholder}
                value={draft.mappingPath || ""}
                onChange={(e) => setDraft((prev) => ({ ...prev, mappingPath: e.target.value }))}
              />
              <button
                type="button"
                className="ij-btn"
                title={t.selectMappingDialogTitle}
                aria-label={t.selectMappingDialogTitle}
                onClick={browseMapping}
              >
                <FolderOpen size={13} strokeWidth={1.5} aria-hidden="true" />
              </button>
              {draft.mappingPath && (
                <button
                  type="button"
                  className="ij-btn"
                  title={t.clearBtn}
                  aria-label={t.clearBtn}
                  onClick={() => setDraft((prev) => ({ ...prev, mappingPath: "" }))}
                >
                  <X size={13} strokeWidth={1.5} aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="settings-field-hint">{t.mappingPathHint}</div>
          </div>
        </div>

        {/* jadx CLI 路径（可选，留空自动探测） */}
        <div className="settings-row align-top">
          <span className="settings-row-label">
            <span>{t.jadxPathLabel}</span>
            <span className="settings-help-icon" data-tooltip={t.jadxPathTooltip}>
              <HelpCircle size={12} strokeWidth={1.6} aria-hidden="true" />
            </span>
          </span>
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            <div style={{ display: "flex", gap: 6, minWidth: 0 }}>
              <input
                className="ij-input mono"
                style={{ flex: 1, minWidth: 0 }}
                placeholder={t.jadxPathPlaceholder}
                value={draft.jadxPath || ""}
                onChange={(e) => setDraft((prev) => ({ ...prev, jadxPath: e.target.value }))}
              />
              <button
                type="button"
                className="ij-btn"
                title={t.apkSelectJadxDialogTitle}
                aria-label={t.apkSelectJadxDialogTitle}
                onClick={browseJadx}
              >
                <FolderOpen size={13} strokeWidth={1.5} aria-hidden="true" />
              </button>
              {draft.jadxPath && (
                <button
                  type="button"
                  className="ij-btn"
                  title={t.clearBtn}
                  aria-label={t.clearBtn}
                  onClick={() => setDraft((prev) => ({ ...prev, jadxPath: "" }))}
                >
                  <X size={13} strokeWidth={1.5} aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="settings-adb-status">
              <span
                className={`status-dot ${jadxStatus === null ? "" : jadxStatus.available ? "ok" : "warn"}`}
                aria-hidden="true"
                style={{ flexShrink: 0, marginRight: 2 }}
              />
              <span
                className="settings-adb-status-text mono"
                style={{ flex: 1, minWidth: 0 }}
                title={jadxStatus?.error ?? undefined}
              >
                {jadxStatus === null
                  ? t.jadxDetecting
                  : jadxStatus.available && jadxStatus.path
                    ? t.jadxDetected(jadxStatus.path, jadxStatus.version ?? "")
                    : jadxStatus.error
                      ? `${t.jadxNotDetected} (${jadxStatus.error})`
                      : t.jadxNotDetected}
              </span>
              {onRedetectJadx && (
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 20, height: 20 }}
                  title={t.settingsRedetectJadxTip}
                  aria-label={t.settingsRedetectJadxTip}
                  onClick={onRedetectJadx}
                >
                  <RefreshCw size={11} strokeWidth={1.6} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      <div className="settings-divider-title">{t.settingsSecEditor}</div>
      <div className="settings-form-grid">
        {/* 外部编辑器命令与快捷预设 */}
        <div className="settings-row align-top">
          <span className="settings-row-label">{t.editorCmdLabel}</span>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
            <input
              className="ij-input mono"
              style={{ width: "100%" }}
              placeholder="code -g {file}:{line}"
              value={draft.externalEditorCmd}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, externalEditorCmd: e.target.value }))
              }
            />
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {EDITOR_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className={`alias-chip ${draft.externalEditorCmd === preset.cmd ? "active" : ""}`}
                  style={{ border: "1px solid var(--border-subtle)" }}
                  onClick={() =>
                    setDraft((prev) => ({ ...prev, externalEditorCmd: preset.cmd }))
                  }
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <div className="settings-field-hint">{t.editorCmdHint}</div>
          </div>
        </div>
      </div>

      {iosSupported && (
        <>
          <div className="settings-divider-title">{t.settingsSecIos}</div>
          <div className="settings-form-grid">
            <div className="settings-row align-top">
              <span className="settings-row-label" />
              <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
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
                      checked={draft.iosEnabled}
                      onChange={(e) =>
                        setDraft((prev) => ({ ...prev, iosEnabled: e.target.checked }))
                      }
                    />
                    <span>{t.iosEnableCheck}</span>
                  </label>
                  <span className="settings-help-icon" data-tooltip={t.iosEnableTooltip}>
                    <HelpCircle size={12} strokeWidth={1.6} aria-hidden="true" />
                  </span>
                </div>
                {!draft.iosEnabled && (
                  <span style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.4 }}>
                    {t.iosDisabledHint}
                  </span>
                )}
              </div>
            </div>
            {draft.iosEnabled && (
              <>
                <div className="settings-row">
                  <span className="settings-row-label">{t.iosBackendLabel}</span>
                  <div
                    className="settings-adb-status"
                    title={savedIosEnabled ? iosBackendStatus?.detail || undefined : undefined}
                  >
                    <span
                      className={`status-dot ${savedIosEnabled && iosBackendStatus?.available ? "ok" : "muted"}`}
                      aria-hidden="true"
                      style={{ flexShrink: 0, marginRight: 2 }}
                    />
                    <span className="settings-adb-status-text">
                      {!savedIosEnabled
                        ? t.iosBackendPendingSave
                        : iosBackendStatus === null
                          ? t.iosBackendDetecting
                          : iosBackendStatus.available
                            ? t.iosBackendReady
                            : getHostOsAdapter().getIosUnavailableMessage(t)}
                    </span>
                  </div>
                </div>
                <div className="settings-row align-top">
                  <span className="settings-row-label">{t.iosDdiDirLabel}</span>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        className="ij-input mono"
                        style={{ flex: 1, minWidth: 0 }}
                        placeholder={t.iosDdiDirPlaceholder}
                        value={draft.iosDdiDir}
                        onChange={(e) => setDraft((prev) => ({ ...prev, iosDdiDir: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="ij-btn"
                        title={t.selectIosDdiDirTitle}
                        aria-label={t.selectIosDdiDirTitle}
                        onClick={() => void browseIosDdiDir()}
                      >
                        <FolderOpen size={13} strokeWidth={1.6} aria-hidden="true" />
                      </button>
                      {draft.iosDdiDir && (
                        <button
                          type="button"
                          className="ij-btn"
                          onClick={() => setDraft((prev) => ({ ...prev, iosDdiDir: "" }))}
                        >
                          {t.clearBtn}
                        </button>
                      )}
                    </div>
                    <span style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.4 }}>
                      {t.iosDdiDirHint}
                    </span>
                  </div>
                </div>
              </>
            )}
          </div>
        </>
      )}
    </>
  );
};
