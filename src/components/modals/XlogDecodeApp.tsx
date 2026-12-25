/**
 * @file 独立「Xlog 解密」双栏工具窗口根组件
 * 复用统一 `ToolWindowShell` 与 `useToolWindowEnv`，左侧常驻 App 密钥配置列表（新增/编辑/删除无需跳转），
 * 右侧集中完成源路径扫描、加密检测提醒、解密进度与 `.tw-result-card` 结果回溯，并与「ADB 工具箱」「应用存储检查器」保持一致的 IDEA New UI 体验。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  FileKey2,
  Folder,
  FolderOpen,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import {
  cancelXlogDecode,
  closeXlogWindow,
  decodeXlogFiles,
  onXlogDecodeProgress,
  onXlogOpenTarget,
  openLogFileInMain,
  revealInFileManager,
  scanXlogTarget,
  takePendingXlogLaunch,
} from "../../api/tauri";
import { useToolWindowEnv } from "../../hooks/useToolWindowEnv";
import type {
  XlogAppProfile,
  XlogDecodeProgress,
  XlogDecodeResult,
  XlogScanResult,
} from "../../types";
import { copyText } from "../../utils/clipboard";
import { formatBytes } from "../../utils/formatters";
import {
  loadXlogProfiles,
  maskPrivateKey,
  saveXlogProfiles,
  validateXlogProfileInput,
  XLOG_LAST_APP_STORAGE_KEY,
  XLOG_NO_KEY_ID,
} from "../../utils/xlogProfiles";
import { ToolWindowShell } from "../window/ToolWindowShell";

function extractBaseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

/** 模块级单飞缓存，确保 React 19 StrictMode 双挂载共享同一次冷启动载荷拉取结果 */
let initialXlogLaunchPromise: ReturnType<typeof takePendingXlogLaunch> | null = null;
function getInitialXlogLaunch() {
  if (!initialXlogLaunchPromise) {
    initialXlogLaunchPromise = takePendingXlogLaunch().catch(() => null);
  }
  return initialXlogLaunchPromise;
}

/**
 * 独立「Xlog 解密」双栏工具窗口主组件。
 */
export const XlogDecodeApp: React.FC = () => {
  const { t, toast, showToast } = useToolWindowEnv({
    getWindowTitle: (msg) => msg.xlogModalTitle,
    onCloseWindow: closeXlogWindow,
  });
  const tRef = useRef(t);
  tRef.current = t;

  // 仅在首次挂载读取一次本地密钥配置并同步推导默认选中的 App
  const [initialState] = useState(() => {
    const saved = loadXlogProfiles();
    let selected = saved[0]?.id ?? XLOG_NO_KEY_ID;
    try {
      const last = localStorage.getItem(XLOG_LAST_APP_STORAGE_KEY);
      if (last === XLOG_NO_KEY_ID) {
        selected = XLOG_NO_KEY_ID;
      } else if (last && saved.some((p) => p.id === last)) {
        selected = last;
      }
    } catch {
      // 忽略读取异常
    }
    return { saved, selected };
  });

  const [profiles, setProfiles] = useState<XlogAppProfile[]>(initialState.saved);
  const [selectedAppId, setSelectedAppId] = useState<string>(initialState.selected);

  // 左侧内联新增/编辑密钥表单
  const [showEditor, setShowEditor] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftKey, setDraftKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  // 源文件/目录扫描状态
  const [sourcePath, setSourcePath] = useState("");
  const [recursive, setRecursive] = useState(true);
  const [scan, setScan] = useState<XlogScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const immediateScanRef = useRef(false);

  // 解密任务与错误横幅状态
  const [decoding, setDecoding] = useState(false);
  const decodingRef = useRef(false);
  decodingRef.current = decoding;
  const [progress, setProgress] = useState<XlogDecodeProgress | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<XlogDecodeResult | null>(null);

  const activeJobIdRef = useRef<string | null>(null);
  const pickingDialogRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 持久化最近选中的 App
  useEffect(() => {
    try {
      localStorage.setItem(XLOG_LAST_APP_STORAGE_KEY, selectedAppId);
    } catch {
      // 忽略写入异常
    }
  }, [selectedAppId]);

  const applyTargetPath = useCallback((path: string) => {
    const clean = path.trim();
    if (!clean || decodingRef.current) return;
    immediateScanRef.current = true;
    setSourcePath(clean);
    setResult(null);
    setErrorMsg(null);
  }, []);

  // 先订阅后续跨窗口投递事件，再通过模块级单飞消费初始启动载荷（兼容 React StrictMode 双挂载）
  useEffect(() => {
    let disposed = false;
    let receivedHotLaunch = false;
    const unlistenP = onXlogOpenTarget((payload) => {
      if (!disposed && payload?.path) {
        receivedHotLaunch = true;
        applyTargetPath(payload.path);
      }
    });

    getInitialXlogLaunch().then((payload) => {
      if (!disposed && !receivedHotLaunch && payload?.path) {
        applyTargetPath(payload.path);
      }
    });

    return () => {
      disposed = true;
      unlistenP.then((fn) => fn()).catch(() => {});
    };
  }, [applyTargetPath]);

  // 支持直接将本地 .xlog 文件或目录拖入窗口并展示全窗虚线遮罩
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((ev) => {
        if (disposed) return;
        if (ev.payload.type === "over") {
          setIsDraggingFile(true);
        } else if (ev.payload.type === "leave") {
          setIsDraggingFile(false);
        } else if (ev.payload.type === "drop") {
          setIsDraggingFile(false);
          const first = ev.payload.paths[0];
          if (first) applyTargetPath(first);
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [applyTargetPath]);

  // 源文件或递归选项变更时扫描目标路径（手动输入防抖 200ms，浏览/拖放/切换递归立即执行）
  useEffect(() => {
    const target = sourcePath.trim();
    if (!target) {
      setScan(null);
      setScanning(false);
      return;
    }
    const delay = immediateScanRef.current ? 0 : 200;
    immediateScanRef.current = false;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setScanning(true);
      setErrorMsg(null);
      scanXlogTarget(target, recursive)
        .then((res) => {
          if (!cancelled) setScan(res);
        })
        .catch((e) => {
          if (!cancelled) {
            setScan(null);
            setErrorMsg(String(e));
          }
        })
        .finally(() => {
          if (!cancelled) setScanning(false);
        });
    }, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sourcePath, recursive]);

  // 订阅后端解密进度事件并按 jobId 隔离，卸载时自动取消仍在运行的任务
  useEffect(() => {
    const unlistenPromise = onXlogDecodeProgress((payload) => {
      if (activeJobIdRef.current && payload.jobId === activeJobIdRef.current) {
        setProgress(payload);
      }
    });
    return () => {
      unlistenPromise.then((fn) => fn()).catch(() => {});
      const runningJobId = activeJobIdRef.current;
      if (runningJobId) {
        activeJobIdRef.current = null;
        cancelXlogDecode(runningJobId).catch(() => {});
      }
    };
  }, []);

  const selectedProfile = useMemo(
    () => profiles.find((p) => p.id === selectedAppId) ?? null,
    [profiles, selectedAppId]
  );

  const resetEditor = useCallback(() => {
    setShowEditor(false);
    setEditingId(null);
    setDraftName("");
    setDraftKey("");
    setFormError(null);
    setShowKey(false);
  }, []);

  const openAddEditor = useCallback(() => {
    setEditingId(null);
    setDraftName("");
    setDraftKey("");
    setFormError(null);
    setShowKey(false);
    setShowEditor(true);
    requestAnimationFrame(() => nameInputRef.current?.focus());
  }, []);

  const openEditEditor = useCallback((p: XlogAppProfile) => {
    setEditingId(p.id);
    setDraftName(p.name);
    setDraftKey(p.privateKey);
    setFormError(null);
    setShowKey(false);
    setShowEditor(true);
    requestAnimationFrame(() => nameInputRef.current?.focus());
  }, []);

  const validationMessage = (code: ReturnType<typeof validateXlogProfileInput>) => {
    if (code === "empty_name") return t.xlogErrEmptyName;
    if (code === "duplicate_name") return t.xlogErrDuplicateName;
    if (code === "empty_key") return t.xlogErrEmptyKey;
    if (code === "invalid_key_format") return t.xlogErrInvalidKey;
    return null;
  };

  const persistProfiles = (next: XlogAppProfile[]) => {
    setProfiles(next);
    saveXlogProfiles(next);
  };

  const handleSaveProfile = () => {
    const errCode = validateXlogProfileInput(draftName, draftKey, profiles, editingId);
    if (errCode) {
      setFormError(validationMessage(errCode));
      return;
    }
    const cleanName = draftName.trim();
    const cleanKey = draftKey.trim();
    if (editingId) {
      const next = profiles.map((p) =>
        p.id === editingId ? { ...p, name: cleanName, privateKey: cleanKey } : p
      );
      persistProfiles(next);
      setSelectedAppId(editingId);
    } else {
      const newId = `xlog-app-${Date.now()}`;
      const next = [...profiles, { id: newId, name: cleanName, privateKey: cleanKey }];
      persistProfiles(next);
      setSelectedAppId(newId);
    }
    resetEditor();
    showToast(t.xlogProfileSavedToast);
  };

  const handleDeleteProfile = (id: string) => {
    const next = profiles.filter((p) => p.id !== id);
    persistProfiles(next);
    if (editingId === id) resetEditor();
    if (selectedAppId === id) {
      setSelectedAppId(next[0]?.id ?? XLOG_NO_KEY_ID);
    }
    showToast(t.xlogProfileDeletedToast);
  };

  const handlePickFile = async () => {
    if (pickingDialogRef.current || decoding) return;
    pickingDialogRef.current = true;
    try {
      const picked = await openDialog({
        multiple: false,
        title: t.xlogPickFile,
      });
      if (mountedRef.current && typeof picked === "string") {
        applyTargetPath(picked);
      }
    } catch (e) {
      if (mountedRef.current) setErrorMsg(String(e));
    } finally {
      pickingDialogRef.current = false;
    }
  };

  const handlePickFolder = async () => {
    if (pickingDialogRef.current || decoding) return;
    pickingDialogRef.current = true;
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: t.xlogPickFolder,
      });
      if (mountedRef.current && typeof picked === "string") {
        applyTargetPath(picked);
      }
    } catch (e) {
      if (mountedRef.current) setErrorMsg(String(e));
    } finally {
      pickingDialogRef.current = false;
    }
  };

  const canDecrypt = Boolean(
    scan && scan.fileCount > 0 && scan.inputPath === sourcePath.trim() && !scanning && !decoding
  );

  const handleDecrypt = useCallback(async () => {
    if (
      !scan ||
      scan.fileCount === 0 ||
      scan.inputPath !== sourcePath.trim() ||
      decoding ||
      pickingDialogRef.current
    ) {
      return;
    }
    setErrorMsg(null);

    let privateKeyHex: string | null = null;
    if (selectedAppId !== XLOG_NO_KEY_ID) {
      const active = profiles.find((p) => p.id === selectedAppId);
      if (!active || !active.privateKey.trim()) {
        setErrorMsg(tRef.current.xlogErrEmptyKey);
        return;
      }
      privateKeyHex = active.privateKey.trim();
    }

    pickingDialogRef.current = true;
    let targetOut: string | string[] | null = null;
    try {
      targetOut = scan.isDir
        ? await openDialog({
            directory: true,
            multiple: false,
            defaultPath: scan.defaultSaveDir,
            title: tRef.current.xlogSelectOutDirTitle,
          })
        : await saveDialog({
            defaultPath: scan.defaultSavePath,
            title: tRef.current.xlogSaveFileTitle,
            filters: [{ name: "Log File", extensions: ["log", "txt"] }],
          });
    } catch (e) {
      if (mountedRef.current) setErrorMsg(String(e));
      return;
    } finally {
      pickingDialogRef.current = false;
    }
    if (!mountedRef.current || typeof targetOut !== "string" || !targetOut.trim()) return;

    const jobId = `xlog-job-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    activeJobIdRef.current = jobId;
    if (showEditor) resetEditor();
    setDecoding(true);
    setResult(null);
    setProgress({ jobId, current: 0, total: scan.fileCount, fileName: "" });
    try {
      const res = await decodeXlogFiles({
        jobId,
        inputPath: scan.inputPath,
        outputPath: targetOut,
        privateKeyHex,
        recursive,
      });
      if (mountedRef.current) setResult(res);
    } catch (e) {
      if (mountedRef.current) setErrorMsg(String(e));
    } finally {
      activeJobIdRef.current = null;
      if (mountedRef.current) {
        setDecoding(false);
        setProgress(null);
      }
    }
  }, [scan, sourcePath, decoding, selectedAppId, profiles, recursive]);

  const handleCancelDecode = () => {
    const jobId = activeJobIdRef.current;
    if (jobId) {
      cancelXlogDecode(jobId).catch(() => {});
    }
  };

  // 键盘交互：Esc 关闭内联密钥编辑器；Cmd/Ctrl+Enter 开始解密
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      if (e.key === "Escape" && showEditor) {
        e.preventDefault();
        e.stopPropagation();
        resetEditor();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canDecrypt && !showEditor) {
        e.preventDefault();
        e.stopPropagation();
        void handleDecrypt();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [showEditor, resetEditor, canDecrypt, handleDecrypt]);

  const handleReveal = (target: string) => {
    revealInFileManager(target).catch((e) => {
      if (mountedRef.current) setErrorMsg(String(e));
    });
  };

  const handleCopyError = useCallback(
    (msg: string) => {
      void copyText(msg)
        .then(() => showToast(tRef.current.copiedBtn))
        .catch(() => {});
    },
    [showToast]
  );

  const trimmedKeyLen = draftKey.trim().length;
  const keyCounterClass =
    trimmedKeyLen === 0
      ? ""
      : trimmedKeyLen === 64 && /^[0-9a-fA-F]{64}$/.test(draftKey.trim())
        ? "valid"
        : trimmedKeyLen > 64 || (trimmedKeyLen > 0 && /[^0-9a-fA-F]/.test(draftKey.trim()))
          ? "invalid"
          : "";

  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : 0;

  const showRequiresKeyWarn = Boolean(
    scan && scan.fileCount > 0 && scan.requiresKey && selectedAppId === XLOG_NO_KEY_ID
  );

  const previewMoreCount =
    scan && scan.isDir && scan.fileCount > scan.previewFiles.length
      ? scan.fileCount - scan.previewFiles.length
      : 0;

  const headerTitle = sourcePath.trim()
    ? extractBaseName(sourcePath.trim())
    : t.xlogModalTitle;

  const headerSubtitle = scan
    ? scan.isDir
      ? scan.fileCount === 0
        ? t.xlogNoFilesFound
        : t.xlogDirSummary(scan.fileCount, formatBytes(scan.totalBytes))
      : t.xlogSingleFileSummary(formatBytes(scan.totalBytes))
    : "";

  const topbarBadge = selectedProfile ? (
    <span className="tw-badge accent">{selectedProfile.name}</span>
  ) : (
    <span className="tw-badge muted">{t.xlogNoKeyOption}</span>
  );

  const topbarRight = (
    <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
      <button type="button" className="ij-btn" disabled={decoding} onClick={handlePickFile}>
        <FolderOpen size={13} strokeWidth={1.5} aria-hidden="true" />
        <span>{t.xlogPickFile}</span>
      </button>
      <button type="button" className="ij-btn" disabled={decoding} onClick={handlePickFolder}>
        <Folder size={13} strokeWidth={1.5} aria-hidden="true" />
        <span>{t.xlogPickFolder}</span>
      </button>
    </div>
  );

  const sidebar = (
    <aside className="tw-sidebar xlog-sidebar">
      <div className="tw-sidebar-group">
        <div className="tw-sidebar-group-title">
          <span>{t.xlogSidebarProfilesTitle}</span>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 20, height: 20 }}
            title={t.xlogAddFirstKeyBtn}
            aria-label={t.xlogAddFirstKeyBtn}
            disabled={decoding}
            onClick={openAddEditor}
          >
            <Plus size={13} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </div>

        {/* 内联新增 / 编辑密钥卡片 */}
        {showEditor && (
          <div className="xlog-profile-editor">
            <div className="xlog-profile-editor-title">
              <span>{editingId ? t.xlogEditProfileTitle : t.xlogNewProfileTitle}</span>
              <button
                type="button"
                className="icon-btn"
                style={{ width: 18, height: 18 }}
                title={t.cancel}
                aria-label={t.cancel}
                onClick={resetEditor}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
            <input
              ref={nameInputRef}
              className="ij-input"
              placeholder={t.xlogAppNamePlaceholder}
              value={draftName}
              disabled={decoding}
              onChange={(e) => {
                setDraftName(e.target.value);
                if (formError) setFormError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  handleSaveProfile();
                }
              }}
            />
            <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
              <input
                type={showKey ? "text" : "password"}
                className="ij-input mono"
                style={{ flex: 1, minWidth: 0, paddingRight: 28, fontSize: 11.5 }}
                placeholder={t.xlogPrivateKeyPlaceholder}
                value={draftKey}
                disabled={decoding}
                onChange={(e) => {
                  setDraftKey(e.target.value);
                  if (formError) setFormError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    handleSaveProfile();
                  }
                }}
              />
              <button
                type="button"
                className="icon-btn"
                style={{ position: "absolute", right: 2, width: 22, height: 22 }}
                title={showKey ? t.xlogHideKeyTip : t.xlogShowKeyTip}
                aria-label={showKey ? t.xlogHideKeyTip : t.xlogShowKeyTip}
                disabled={decoding}
                onClick={() => setShowKey((v) => !v)}
              >
                {showKey ? (
                  <EyeOff size={12} strokeWidth={1.5} aria-hidden="true" />
                ) : (
                  <Eye size={12} strokeWidth={1.5} aria-hidden="true" />
                )}
              </button>
            </div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
              }}
            >
              <span className={`xlog-key-counter mono ${keyCounterClass}`} style={{ padding: 0 }}>
                {t.xlogKeyLenCount(trimmedKeyLen)}
              </span>
              <div style={{ display: "inline-flex", gap: 4 }}>
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11, padding: "0 7px" }}
                  disabled={decoding}
                  onClick={resetEditor}
                >
                  {t.cancel}
                </button>
                <button
                  type="button"
                  className="ij-btn primary"
                  style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                  disabled={decoding}
                  onClick={handleSaveProfile}
                >
                  {editingId ? t.xlogUpdateAppBtn : t.xlogAddAppBtn}
                </button>
              </div>
            </div>
            {formError && <div className="xlog-error-inline">{formError}</div>}
            <div style={{ fontSize: 10.5, lineHeight: 1.4, color: "var(--text-muted)" }}>
              {t.xlogSecurityNote}
            </div>
          </div>
        )}

        {/* 已保存的 App 密钥列表 */}
        {profiles.map((p) => {
          const active = p.id === selectedAppId;
          return (
            <div
              key={p.id}
              className={`xlog-profile-row ${active ? "active" : ""}`}
            >
              <button
                type="button"
                className="xlog-profile-select"
                aria-current={active ? "true" : undefined}
                disabled={decoding}
                onClick={() => {
                  setSelectedAppId(p.id);
                  setErrorMsg(null);
                }}
              >
                <span className="xlog-profile-name" title={p.name}>
                  {p.name}
                </span>
                <span className="xlog-profile-sub mono">{maskPrivateKey(p.privateKey)}</span>
              </button>
              <div className="xlog-profile-row-actions">
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 20, height: 20 }}
                  title={t.xlogEditAppTip}
                  aria-label={t.xlogEditAppTip}
                  disabled={decoding}
                  onClick={() => openEditEditor(p)}
                >
                  <Pencil size={11} strokeWidth={1.5} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 20, height: 20 }}
                  title={t.removeTip}
                  aria-label={t.removeTip}
                  disabled={decoding}
                  onClick={() => handleDeleteProfile(p.id)}
                >
                  <Trash2 size={11} strokeWidth={1.5} aria-hidden="true" />
                </button>
              </div>
            </div>
          );
        })}

        {/* 内置无密钥项 */}
        <button
          type="button"
          className={`tw-nav-item ${selectedAppId === XLOG_NO_KEY_ID ? "active" : ""}`}
          aria-current={selectedAppId === XLOG_NO_KEY_ID ? "true" : undefined}
          disabled={decoding}
          onClick={() => {
            setSelectedAppId(XLOG_NO_KEY_ID);
            setErrorMsg(null);
          }}
        >
          <KeyRound size={13} strokeWidth={1.5} style={{ flexShrink: 0, opacity: 0.7 }} aria-hidden="true" />
          <span className="tw-nav-label">{t.xlogNoKeyOption}</span>
        </button>

        {profiles.length === 0 && !showEditor && (
          <div className="xlog-sidebar-empty" style={{ marginTop: 4 }}>
            <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>
              {t.xlogEmptyCardTitle}
            </span>
            <span>{t.xlogEmptyCardDesc}</span>
            <button
              type="button"
              className="ij-btn primary"
              style={{ height: 24, fontSize: 11, alignSelf: "flex-start" }}
              disabled={decoding}
              onClick={openAddEditor}
            >
              <Plus size={12} strokeWidth={1.6} aria-hidden="true" />
              <span>{t.xlogAddFirstKeyBtn}</span>
            </button>
          </div>
        )}
      </div>
    </aside>
  );

  const statusLeft = (
    <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
      {result?.outputPath || sourcePath.trim() || t.xlogNoSourceSelected}
    </span>
  );

  return (
    <ToolWindowShell
      icon={<FileKey2 size={15} strokeWidth={1.6} aria-hidden="true" />}
      title={t.xlogModalTitle}
      badge={topbarBadge}
      topbarRight={topbarRight}
      errorMsg={errorMsg}
      onDismissError={() => setErrorMsg(null)}
      onCopyError={handleCopyError}
      closeLabel={t.close}
      copyLabel={t.copyContent}
      sidebar={sidebar}
      statusLeft={statusLeft}
      statusRight={t.xlogStatusShortcutHint}
      toast={toast}
      dropOverlay={{
        visible: isDraggingFile,
        icon: <FileKey2 size={28} strokeWidth={1.5} aria-hidden="true" />,
        label: t.xlogDropOverlay,
      }}
    >
      <main className="tw-main">
        {/* 吸顶主头部 */}
        <div className="tw-main-header">
          <div className="tw-main-title">
            <FileKey2 size={14} strokeWidth={1.6} aria-hidden="true" />
            <span className="tw-main-title-text">{headerTitle}</span>
            {headerSubtitle && <span className="tw-main-subtitle">{headerSubtitle}</span>}
          </div>
          <div className="tw-main-actions">
            {decoding ? (
              <button type="button" className="ij-btn danger" onClick={handleCancelDecode}>
                {t.xlogCancelDecodeBtn}
              </button>
            ) : (
              <button
                type="button"
                className="ij-btn primary"
                disabled={!canDecrypt}
                onClick={() => void handleDecrypt()}
              >
                {t.xlogDecryptBtn}
              </button>
            )}
          </div>
        </div>

        <div className="tw-main-scroll">
          {/* 源路径与扫描结果卡片 */}
          <div className="adb-tools-card">
            <div className="adb-tools-card-header">
              <span className="adb-tools-card-title">{t.xlogSourceLabel}</span>
              {scan?.isDir && (
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    fontSize: 11.5,
                    color: "var(--text-secondary)",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={recursive}
                    disabled={decoding}
                    onChange={(e) => {
                      immediateScanRef.current = true;
                      setRecursive(e.target.checked);
                    }}
                  />
                  <span>{t.xlogRecursiveLabel}</span>
                </label>
              )}
            </div>

            <div className="tw-search-wrap">
              <input
                className="ij-input mono"
                style={{ width: "100%", height: 28, paddingRight: sourcePath ? 28 : 8 }}
                placeholder={t.xlogSourcePlaceholder}
                aria-label={t.xlogSourceLabel}
                value={sourcePath}
                disabled={decoding}
                onChange={(e) => {
                  setSourcePath(e.target.value);
                  setResult(null);
                  setErrorMsg(null);
                }}
              />
              {sourcePath && !decoding && (
                <button
                  type="button"
                  className="tw-search-clear"
                  title={t.clearSearchTip}
                  aria-label={t.clearSearchTip}
                  onClick={() => {
                    setSourcePath("");
                    setScan(null);
                    setResult(null);
                    setErrorMsg(null);
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>

            {scanning && (
              <div className="xlog-meta-row">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <Loader2 size={12} className="spin-icon" aria-hidden="true" />
                  <span>{t.loading}</span>
                </span>
              </div>
            )}

            {scan && !scanning && (
              <>
                {scan.isDir && scan.fileCount === 0 && (
                  <div className="xlog-error-inline" role="status">
                    {t.xlogNoFilesFound}
                  </div>
                )}
                {scan.isDir && scan.previewFiles.length > 0 && (
                  <div className="xlog-preview-chips">
                    {scan.previewFiles.map((f) => (
                      <span key={f} className="xlog-preview-chip mono" title={f}>
                        {f}
                      </span>
                    ))}
                    {previewMoreCount > 0 && (
                      <span className="xlog-preview-chip">
                        {t.xlogPreviewMore(previewMoreCount)}
                      </span>
                    )}
                  </div>
                )}
                {scan.fileCount > 0 && (
                  <div className="xlog-default-out mono" title={scan.defaultSavePath}>
                    {t.xlogDefaultOutHint(scan.defaultSavePath)}
                  </div>
                )}
              </>
            )}
          </div>

          {/* 加密日志但未选密钥警告横幅 */}
          {showRequiresKeyWarn && (
            <div className="xlog-hint-banner">
              <AlertCircle
                size={13}
                strokeWidth={1.5}
                style={{ flexShrink: 0, color: "var(--marker-warn)" }}
                aria-hidden="true"
              />
              <span>{t.xlogRequiresKeyWarning}</span>
            </div>
          )}

          {/* 实时解密进度卡片 */}
          {decoding && progress && (
            <div className="adb-tools-card">
              <div className="xlog-meta-row">
                <span
                  className="mono"
                  style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                >
                  {t.xlogDecodingProgress(progress.current, progress.total, progress.fileName)}
                </span>
                <span className="mono">{progressPct}%</span>
              </div>
              <div className="xlog-progress-bar">
                <div className="xlog-progress-fill" style={{ width: `${progressPct}%` }} />
              </div>
            </div>
          )}

          {/* 统一结果反馈卡片 */}
          {result && (
            <div
              className={`tw-result-card ${
                result.failed > 0 || result.cancelled ? "has-error" : ""
              }`}
            >
              <div className="tw-result-title">
                {result.failed > 0 || result.cancelled ? (
                  <AlertCircle size={14} strokeWidth={1.6} aria-hidden="true" />
                ) : (
                  <CheckCircle2 size={14} strokeWidth={1.6} aria-hidden="true" />
                )}
                <span>
                  {result.cancelled
                    ? t.xlogResultCancelled(result.succeeded, result.total)
                    : result.failed > 0
                      ? t.xlogResultPartial(result.succeeded, result.failed, result.elapsedMs)
                      : t.xlogResultAllOk(result.succeeded, result.elapsedMs)}
                </span>
              </div>

              {result.warningBlocks > 0 && (
                <div style={{ fontSize: 11.5, color: "var(--marker-warn)" }}>
                  {t.xlogWarningBlocksHint(result.warningBlocks)}
                </div>
              )}

              {result.succeeded > 0 && (
                <button
                  type="button"
                  className="mono adb-tools-kv-copy"
                  style={{ fontSize: 11.5, color: "var(--text-secondary)" }}
                  title={result.outputPath}
                  onClick={() => {
                    void copyText(result.outputPath)
                      .then(() => showToast(t.copiedBtn))
                      .catch(() => {});
                  }}
                >
                  {t.xlogOutputPathLabel} {result.outputPath}
                </button>
              )}

              {result.errors.length > 0 && (
                <div className="xlog-error-list mono">
                  {result.errors.map((err, i) => (
                    <div key={`${err.file}-${i}`}>
                      {err.file}: {err.error}
                    </div>
                  ))}
                </div>
              )}

              {result.succeeded > 0 && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="ij-btn"
                    onClick={() => handleReveal(result.outputPath)}
                  >
                    <FolderOpen size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.xlogRevealBtn}</span>
                  </button>
                  {result.outputFiles.length === 1 && (
                    <button
                      type="button"
                      className="ij-btn primary"
                      onClick={() => {
                        void openLogFileInMain(result.outputFiles[0]).catch((e) => {
                          if (mountedRef.current) setErrorMsg(String(e));
                        });
                      }}
                    >
                      {t.xlogOpenInAppBtn}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 无目标空状态引导 */}
          {!sourcePath.trim() && !result && !decoding && (
            <div className="storage-empty" style={{ paddingTop: 56 }}>
              <FileKey2 size={28} strokeWidth={1.3} style={{ opacity: 0.45 }} aria-hidden="true" />
              <span>{t.xlogNoSourceSelected}</span>
            </div>
          )}
        </div>
      </main>
    </ToolWindowShell>
  );
};

export default XlogDecodeApp;
