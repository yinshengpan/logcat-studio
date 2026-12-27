/**
 * @file 整包 APK 反编译源码导出配置弹窗（ApkExportModal）
 * 仅支持导出为独立子文件夹（默认 `<包名/文件名>-decompiled`，防止上万个文件直接散铺桌面），
 * 默认模式为「源码 + 资源（full）」，同时支持「仅源码（--no-res）」与「Gradle 工程（--export-gradle）」。
 * 校验错误（如目标目录非空）直接在弹窗内联展示，方便用户改名重试而不丢失表单状态。
 */
import React, { useMemo, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { AlertTriangle, CheckCircle2, FolderOpen, Loader2, X } from "lucide-react";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import type { I18nMessages } from "../../i18n";
import type {
  ApkExportMode,
  ApkFullExportOptions,
  ApkMappingStatus,
  ApkSessionSummary,
  ApkWorkspaceDecompileStatus,
} from "../../types";
import { formatBackendError } from "../../utils/errorMessages";
import { STORAGE_KEYS } from "../../utils/storageKeys";

const LAST_PARENT_DIR_KEY = STORAGE_KEYS.APK_EXPORT_PARENT_DIR;

/** 从本地存储读取上次选择的导出父目录。 */
function readLastParentDir(): string {
  try {
    return localStorage.getItem(LAST_PARENT_DIR_KEY) ?? "";
  } catch {
    return "";
  }
}

/** 记住最近一次选择的导出父目录。 */
function writeLastParentDir(dir: string): void {
  try {
    localStorage.setItem(LAST_PARENT_DIR_KEY, dir);
  } catch {
    // 忽略受限存储异常
  }
}

/** 根据会话标签生成默认的导出子文件夹名称（移除常见后缀并清洗非法路径字符）。 */
function buildDefaultFolderName(sourceLabel: string): string {
  const withoutExt = sourceLabel.replace(/\.(apk|aab|dex)$/i, "");
  const cleaned = withoutExt
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\.+$/g, "")
    .trim();
  return `${cleaned || "app"}-decompiled`;
}

/** 校验子文件夹名是否安全（禁止路径分隔符与 `..`）。 */
function isValidFolderName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) return false;
  if (trimmed.startsWith("-")) return false;
  return true;
}

/** 按父目录分隔符规则安全拼接父目录与子文件夹名（兼容 Windows `\` 与 POSIX `/`）。 */
function joinExportDir(parentDir: string, folderName: string): string {
  const cleanParent = parentDir.trim();
  const cleanFolder = folderName.trim();
  if (!cleanParent || !cleanFolder) return "";
  const sep = cleanParent.includes("\\") && !cleanParent.includes("/") ? "\\" : "/";
  const trimmedParent =
    cleanParent.length > 1 ? cleanParent.replace(/[/\\]+$/, "") : cleanParent;
  return trimmedParent.endsWith("/") || trimmedParent.endsWith("\\")
    ? `${trimmedParent}${cleanFolder}`
    : `${trimmedParent}${sep}${cleanFolder}`;
}

export interface ApkExportModalProps {
  session: ApkSessionSummary;
  mappingStatus: ApkMappingStatus;
  workspaceStatus?: ApkWorkspaceDecompileStatus | null;
  workspaceMappingStale?: boolean;
  t: I18nMessages;
  onClose: () => void;
  onConfirm: (outputDir: string, options: ApkFullExportOptions) => Promise<void>;
}

/**
 * 整包 `jadx` 反编译导出配置模态框（纯文件夹模式，默认「源码 + 资源」）。
 */
export const ApkExportModal: React.FC<ApkExportModalProps> = ({
  session,
  mappingStatus,
  workspaceStatus,
  workspaceMappingStale = false,
  t,
  onClose,
  onConfirm,
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const pickingDirRef = useRef(false);
  const [parentDir, setParentDir] = useState<string>(readLastParentDir);
  const [folderName, setFolderName] = useState<string>(() =>
    buildDefaultFolderName(session.sourceLabel)
  );
  const [mode, setMode] = useState<ApkExportMode>("full");
  const [useMapping, setUseMapping] = useState<boolean>(mappingStatus.loaded);
  const [deobf, setDeobf] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [inlineError, setInlineError] = useState<string | null>(null);

  useFocusTrap(cardRef, true, {
    onEscape: () => {
      if (!submitting) onClose();
    },
  });

  const previewPath = useMemo(() => {
    if (!parentDir.trim() || !isValidFolderName(folderName)) return "";
    return joinExportDir(parentDir, folderName);
  }, [folderName, parentDir]);

  const handleChooseParentDir = async () => {
    if (pickingDirRef.current) return;
    pickingDirRef.current = true;
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: t.apkExportParentDirLabel,
        defaultPath: parentDir.trim() || undefined,
      });
      if (typeof picked === "string" && picked.trim()) {
        setParentDir(picked.trim());
        setInlineError(null);
      }
    } catch {
      // 忽略取消或对话框异常
    } finally {
      pickingDirRef.current = false;
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!parentDir.trim()) {
      setInlineError(t.apkExportNeedDirError);
      return;
    }
    if (!isValidFolderName(folderName)) {
      setInlineError(t.apkExportNeedFolderError);
      return;
    }
    const targetDir = joinExportDir(parentDir, folderName);
    setSubmitting(true);
    setInlineError(null);
    try {
      await onConfirm(targetDir, {
        mode,
        useMapping: mappingStatus.loaded && useMapping,
        deobf,
      });
      writeLastParentDir(parentDir.trim());
      onClose();
    } catch (err) {
      setInlineError(formatBackendError(err, t));
    } finally {
      setSubmitting(false);
    }
  };

  const modes: Array<{ id: ApkExportMode; title: string; desc: string }> = [
    {
      id: "full",
      title: t.apkExportModeFullTitle,
      desc: t.apkExportModeFullDesc,
    },
    {
      id: "sources_only",
      title: t.apkExportModeSourcesTitle,
      desc: t.apkExportModeSourcesDesc,
    },
    {
      id: "gradle",
      title: t.apkExportModeGradleTitle,
      desc: t.apkExportModeGradleDesc,
    },
  ];

  const isLargeApk = session.classCount >= 20000;
  const wantMapping = mappingStatus.loaded && useMapping;
  const canReuseWorkspace =
    mode === "full" &&
    !deobf &&
    !workspaceMappingStale &&
    workspaceStatus?.sessionId === session.sessionId &&
    workspaceStatus.status === "ready" &&
    workspaceStatus.usedMapping === wantMapping;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        ref={cardRef}
        className="modal-card apk-export-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="apk-export-modal-title"
        tabIndex={-1}
      >
        <div className="modal-header">
          <span id="apk-export-modal-title">{t.apkExportModalTitle}</span>
          <button
            type="button"
            className="icon-btn"
            aria-label={t.close}
            disabled={submitting}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <form className="apk-export-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="modal-body apk-export-modal-body">
            {canReuseWorkspace ? (
              <div className="apk-export-cache-hint">
                <CheckCircle2 size={14} strokeWidth={1.7} aria-hidden="true" />
                <span>{t.apkExportCacheReuseHint}</span>
              </div>
            ) : (
              isLargeApk && (
                <div className="apk-export-hint">
                  <AlertTriangle size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>{t.apkExportLargeApkHint(session.classCount)}</span>
                </div>
              )
            )}

            <div className="apk-export-field">
              <label htmlFor="apk-export-parent-dir">{t.apkExportParentDirLabel}</label>
              <div className="apk-export-dir-row">
                <input
                  id="apk-export-parent-dir"
                  type="text"
                  className="ij-input mono"
                  value={parentDir}
                  placeholder={t.apkExportParentDirPlaceholder}
                  onChange={(e) => {
                    setParentDir(e.target.value);
                    setInlineError(null);
                  }}
                />
                <button
                  type="button"
                  className="ij-btn"
                  disabled={submitting}
                  onClick={() => void handleChooseParentDir()}
                >
                  <FolderOpen size={12} strokeWidth={1.6} aria-hidden="true" />
                  <span>{t.apkExportChooseDirBtn}</span>
                </button>
              </div>
            </div>

            <div className="apk-export-field">
              <label htmlFor="apk-export-folder-name">{t.apkExportFolderNameLabel}</label>
              <input
                id="apk-export-folder-name"
                type="text"
                className="ij-input mono"
                value={folderName}
                onChange={(e) => {
                  setFolderName(e.target.value);
                  setInlineError(null);
                }}
              />
              {previewPath && (
                <div className="apk-export-preview mono" title={previewPath}>
                  <span>{t.apkExportPreviewPathLabel}: </span>
                  <strong>{previewPath}</strong>
                </div>
              )}
            </div>

            <div className="apk-export-field">
              <span className="apk-export-label">{t.apkExportModeLabel}</span>
              <div className="apk-export-modes" role="radiogroup" aria-label={t.apkExportModeLabel}>
                {modes.map((m) => {
                  const active = mode === m.id;
                  return (
                    <label
                      key={m.id}
                      className={`apk-export-mode-card ${active ? "active" : ""}`}
                    >
                      <input
                        type="radio"
                        name="apk-export-mode"
                        value={m.id}
                        checked={active}
                        onChange={() => setMode(m.id)}
                      />
                      <div className="apk-export-mode-text">
                        <span className="apk-export-mode-title">{m.title}</span>
                        <span className="apk-export-mode-desc">{m.desc}</span>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>

            <div className="apk-export-field">
              <span className="apk-export-label">{t.apkExportOptionsLabel}</span>
              <div className="apk-export-checks">
                <label
                  className={`apk-checkbox-label ${!mappingStatus.loaded ? "is-disabled" : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={mappingStatus.loaded && useMapping}
                    disabled={!mappingStatus.loaded}
                    onChange={(e) => setUseMapping(e.target.checked)}
                  />
                  <span>{t.apkExportUseMappingLabel}</span>
                </label>
                <label className="apk-checkbox-label" title={t.apkExportDeobfHint}>
                  <input
                    type="checkbox"
                    checked={deobf}
                    onChange={(e) => setDeobf(e.target.checked)}
                  />
                  <span>{t.apkExportDeobfLabel}</span>
                </label>
              </div>
            </div>

            {inlineError && (
              <div className="apk-export-inline-error" role="alert">
                {inlineError}
              </div>
            )}
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="ij-btn"
              disabled={submitting}
              onClick={onClose}
            >
              {t.close}
            </button>
            <button type="submit" className="ij-btn primary" disabled={submitting}>
              {submitting && <Loader2 size={12} className="spin-icon" aria-hidden="true" />}
              <span>{submitting ? t.apkExportStartingBtn : t.apkExportStartBtn}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
