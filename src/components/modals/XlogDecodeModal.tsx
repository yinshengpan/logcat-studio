/**
 * @file Mars Xlog 解密弹窗组件（IntelliJ New UI 风格）。
 * 提供自绘 App 密钥下拉选择、双行宽松私钥管理面板（强校验非空与重名拦截）、
 * 防抖路径扫描、加密检测提醒、进度取消与分层 Esc / Cmd+Enter 快捷键流。
 */
import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  cancelXlogDecode,
  decodeXlogFiles,
  onXlogDecodeProgress,
  revealInFileManager,
  scanXlogTarget,
} from "../../api/tauri";
import { isTopMostModal, useFocusTrap } from "../../hooks/useFocusTrap";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Eye,
  EyeOff,
  FileKey2,
  Folder,
  FolderOpen,
  Loader2,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import {
  XlogAppProfile,
  XlogDecodeProgress,
  XlogDecodeResult,
  XlogScanResult,
} from "../../types";
import { I18nMessages } from "../../i18n";
import { formatBytes } from "../../utils/formatters";
import { IS_MAC } from "../../utils/platform";
import {
  loadXlogProfiles,
  maskPrivateKey,
  saveXlogProfiles,
  validateXlogProfileInput,
  XLOG_LAST_APP_STORAGE_KEY,
  XLOG_NO_KEY_ID,
} from "../../utils/xlogProfiles";

interface XlogDecodeModalProps {
  t: I18nMessages;
  initialTarget?: { path: string; nonce: number } | null;
  onOpenDecodedFile?: (filePath: string) => Promise<void> | void;
  /** 是否作为独立操作系统窗口内容渲染（禁用遮罩与焦点陷阱，Esc 不关闭 OS 窗口） */
  standalone?: boolean;
  onClose?: () => void;
}

export const XlogDecodeModal: React.FC<XlogDecodeModalProps> = React.memo(
  ({ t, initialTarget, onOpenDecodedFile, standalone = false, onClose }) => {
    const titleId = useId();
    const appListboxId = useId();
    const cardRef = useRef<HTMLDivElement>(null);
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

    const [sourcePath, setSourcePath] = useState<string>(initialTarget?.path.trim() || "");
    const [recursive, setRecursive] = useState(true);
    const [scan, setScan] = useState<XlogScanResult | null>(null);
    const [scanError, setScanError] = useState<string | null>(null);
    const [scanning, setScanning] = useState(false);
    const immediateScanRef = useRef(Boolean(initialTarget?.path.trim()));

    // 自绘 App 下拉菜单状态（通过 Portal 脱离滚动容器防裁剪）
    const [appMenuOpen, setAppMenuOpen] = useState(false);
    const [appMenuIdx, setAppMenuIdx] = useState(0);
    const [appMenuRect, setAppMenuRect] = useState<{
      left: number;
      top: number;
      width: number;
      openUpward: boolean;
    } | null>(null);
    const appMenuIdxRef = useRef(0);
    appMenuIdxRef.current = appMenuIdx;
    const modalBodyRef = useRef<HTMLDivElement>(null);
    const appSelectWrapRef = useRef<HTMLDivElement>(null);
    const appTriggerRef = useRef<HTMLButtonElement>(null);
    const appDropdownRef = useRef<HTMLDivElement>(null);
    useFocusTrap(cardRef, !standalone, { allowOutsideRefs: [appDropdownRef] });
    const nameInputRef = useRef<HTMLInputElement>(null);

    // 内嵌 App 私钥管理面板状态
    const [showManage, setShowManage] = useState(false);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [draftName, setDraftName] = useState("");
    const [draftKey, setDraftKey] = useState("");
    const [showKey, setShowKey] = useState(false);
    const [formError, setFormError] = useState<string | null>(null);

    // 解密执行与结果状态
    const [decoding, setDecoding] = useState(false);
    const decodingRef = useRef(false);
    decodingRef.current = decoding;
    const [progress, setProgress] = useState<XlogDecodeProgress | null>(null);
    const [decodeError, setDecodeError] = useState<string | null>(null);
    const [result, setResult] = useState<XlogDecodeResult | null>(null);
    const activeJobIdRef = useRef<string | null>(null);
    const mountedRef = useRef(true);
    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    // 下拉选项列表（已配置 App + 内置无密钥项）
    const appOptions = useMemo(
      () => [
        ...profiles.map((p) => ({
          id: p.id,
          label: p.name,
          sub: maskPrivateKey(p.privateKey),
        })),
        { id: XLOG_NO_KEY_ID, label: t.xlogNoKeyOption, sub: "" },
      ],
      [profiles, t.xlogNoKeyOption]
    );
    const selectedOption =
      appOptions.find((o) => o.id === selectedAppId) ?? appOptions[appOptions.length - 1];

    // 持久化最近选中的 App
    useEffect(() => {
      try {
        localStorage.setItem(XLOG_LAST_APP_STORAGE_KEY, selectedAppId);
      } catch {
        // 忽略写入异常
      }
    }, [selectedAppId]);

    // 外部拖放传入新目标时立即填充并触发无防抖扫描（解密进行中跳过避免覆盖状态）
    useEffect(() => {
      if (decodingRef.current) return;
      if (initialTarget?.path.trim()) {
        immediateScanRef.current = true;
        setSourcePath(initialTarget.path.trim());
        setResult(null);
        setDecodeError(null);
      }
    }, [initialTarget]);

    // 源文件或递归选项变更时扫描目标路径（手动输入防抖 200ms，浏览/拖放/切换递归立即执行）
    useEffect(() => {
      const target = sourcePath.trim();
      if (!target) {
        setScan(null);
        setScanError(null);
        setScanning(false);
        return;
      }
      const delay = immediateScanRef.current ? 0 : 200;
      immediateScanRef.current = false;
      let cancelled = false;
      const timer = window.setTimeout(() => {
        setScanning(true);
        setScanError(null);
        scanXlogTarget(target, recursive)
          .then((res) => {
            if (!cancelled) setScan(res);
          })
          .catch((e) => {
            if (!cancelled) {
              setScan(null);
              setScanError(String(e));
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

    // 键盘导航时确保高亮 App 选项滚入可视区域
    useEffect(() => {
      if (!appMenuOpen) return;
      appDropdownRef.current
        ?.querySelector(".popup-item.highlighted")
        ?.scrollIntoView({ block: "nearest" });
    }, [appMenuOpen, appMenuIdx]);

    // 订阅后端解密进度事件并按 jobId 隔离，避免并发串台；卸载时自动取消仍在运行的任务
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

    // 计算 Portal 下拉菜单的视口定位（下方空间不足时自动向上翻转）
    const updateAppMenuRect = useCallback(() => {
      const trigger = appTriggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const estHeight = Math.min(240, appOptions.length * 32 + 48);
      const spaceBelow = window.innerHeight - rect.bottom - 10;
      const openUpward = spaceBelow < estHeight && rect.top > spaceBelow;
      const top = openUpward
        ? Math.max(8, rect.top - estHeight - 4)
        : rect.bottom + 4;
      setAppMenuRect({
        left: rect.left,
        top,
        width: rect.width,
        openUpward,
      });
    }, [appOptions.length]);

    useLayoutEffect(() => {
      if (!appMenuOpen) {
        setAppMenuRect(null);
        return;
      }
      updateAppMenuRect();
      const modalBody = modalBodyRef.current;
      window.addEventListener("resize", updateAppMenuRect);
      modalBody?.addEventListener("scroll", updateAppMenuRect, { passive: true });
      return () => {
        window.removeEventListener("resize", updateAppMenuRect);
        modalBody?.removeEventListener("scroll", updateAppMenuRect);
      };
    }, [appMenuOpen, updateAppMenuRect]);

    // 点击外部关闭自绘 App 下拉框（兼容触发器与 Portal 菜单两个 DOM 子树）
    useEffect(() => {
      if (!appMenuOpen) return;
      const idx = appOptions.findIndex((o) => o.id === selectedAppId);
      setAppMenuIdx(idx >= 0 ? idx : 0);
      const onDown = (e: MouseEvent) => {
        const target = e.target as Node;
        const insideTrigger = appSelectWrapRef.current?.contains(target) ?? false;
        const insideDropdown = appDropdownRef.current?.contains(target) ?? false;
        if (!insideTrigger && !insideDropdown) {
          setAppMenuOpen(false);
        }
      };
      document.addEventListener("mousedown", onDown);
      return () => document.removeEventListener("mousedown", onDown);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [appMenuOpen]);

    const validationMessage = (code: ReturnType<typeof validateXlogProfileInput>) => {
      if (code === "empty_name") return t.xlogErrEmptyName;
      if (code === "duplicate_name") return t.xlogErrDuplicateName;
      if (code === "empty_key") return t.xlogErrEmptyKey;
      if (code === "invalid_key_format") return t.xlogErrInvalidKey;
      return null;
    };

    const resetForm = useCallback(() => {
      setEditingId(null);
      setDraftName("");
      setDraftKey("");
      setFormError(null);
      setShowKey(false);
    }, []);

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
      resetForm();
    };

    const handleDeleteProfile = (id: string) => {
      const next = profiles.filter((p) => p.id !== id);
      persistProfiles(next);
      if (editingId === id) resetForm();
      if (selectedAppId === id) {
        setSelectedAppId(next[0]?.id ?? XLOG_NO_KEY_ID);
      }
    };

    const pickingDialogRef = useRef(false);

    const handlePickFile = async () => {
      if (pickingDialogRef.current) return;
      pickingDialogRef.current = true;
      try {
        const picked = await openDialog({
          multiple: false,
          title: t.xlogPickFile,
        });
        if (mountedRef.current && typeof picked === "string") {
          immediateScanRef.current = true;
          setSourcePath(picked);
          setResult(null);
          setDecodeError(null);
        }
      } catch (e) {
        if (mountedRef.current) setDecodeError(String(e));
      } finally {
        pickingDialogRef.current = false;
      }
    };

    const handlePickFolder = async () => {
      if (pickingDialogRef.current) return;
      pickingDialogRef.current = true;
      try {
        const picked = await openDialog({
          directory: true,
          multiple: false,
          title: t.xlogPickFolder,
        });
        if (mountedRef.current && typeof picked === "string") {
          immediateScanRef.current = true;
          setSourcePath(picked);
          setResult(null);
          setDecodeError(null);
        }
      } catch (e) {
        if (mountedRef.current) setDecodeError(String(e));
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
      )
        return;
      setDecodeError(null);

      let privateKeyHex: string | null = null;
      if (selectedAppId !== XLOG_NO_KEY_ID) {
        const active = profiles.find((p) => p.id === selectedAppId);
        if (!active || !active.privateKey.trim()) {
          setDecodeError(t.xlogErrEmptyKey);
          return;
        }
        privateKeyHex = active.privateKey.trim();
      }

      // 弹出保存对话框（加锁防双击/连按触发重复系统对话框），默认定位在与加密文件/目录同级位置
      pickingDialogRef.current = true;
      let targetOut: string | string[] | null = null;
      try {
        targetOut = scan.isDir
          ? await openDialog({
              directory: true,
              multiple: false,
              defaultPath: scan.defaultSaveDir,
              title: t.xlogSelectOutDirTitle,
            })
          : await saveDialog({
              defaultPath: scan.defaultSavePath,
              title: t.xlogSaveFileTitle,
              filters: [{ name: "Log File", extensions: ["log", "txt"] }],
            });
      } catch (e) {
        if (mountedRef.current) setDecodeError(String(e));
        return;
      } finally {
        pickingDialogRef.current = false;
      }
      if (!mountedRef.current || typeof targetOut !== "string" || !targetOut.trim()) return;

      const jobId = `xlog-job-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      activeJobIdRef.current = jobId;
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
        if (mountedRef.current) setDecodeError(String(e));
      } finally {
        activeJobIdRef.current = null;
        if (mountedRef.current) {
          setDecoding(false);
          setProgress(null);
        }
      }
    }, [scan, sourcePath, decoding, selectedAppId, profiles, t, recursive]);

    const handleCancelDecode = () => {
      const jobId = activeJobIdRef.current;
      if (jobId) {
        cancelXlogDecode(jobId).catch(() => {});
      }
    };

    // 分层 Esc 交互（下拉菜单 -> 管理面板 -> 弹窗本体）与 Cmd/Ctrl+Enter 主操作快捷键
    useEffect(() => {
      const onKey = (e: KeyboardEvent) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (standalone) {
          if (document.querySelector('[aria-modal="true"]')) return;
        } else if (!isTopMostModal(cardRef.current)) {
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (appMenuOpen) {
            setAppMenuOpen(false);
            requestAnimationFrame(() => appTriggerRef.current?.focus({ preventScroll: true }));
          } else if (editingId) {
            resetForm();
          } else if (showManage) {
            setShowManage(false);
            setFormError(null);
          } else if (!decoding && !standalone && onClose) {
            onClose();
          }
          return;
        }
        if (appMenuOpen && appOptions.length > 0) {
          if (e.key === "Tab") {
            setAppMenuOpen(false);
            return;
          }
          if (e.key === "ArrowDown") {
            e.preventDefault();
            e.stopPropagation();
            setAppMenuIdx((i) => (i + 1) % appOptions.length);
            return;
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            e.stopPropagation();
            setAppMenuIdx((i) => (i - 1 + appOptions.length) % appOptions.length);
            return;
          }
          if (e.key === "Home") {
            e.preventDefault();
            e.stopPropagation();
            setAppMenuIdx(0);
            return;
          }
          if (e.key === "End") {
            e.preventDefault();
            e.stopPropagation();
            setAppMenuIdx(appOptions.length - 1);
            return;
          }
          if (e.key === "Enter") {
            const picked = appOptions[appMenuIdxRef.current];
            if (picked) {
              e.preventDefault();
              e.stopPropagation();
              setSelectedAppId(picked.id);
              setDecodeError(null);
              setAppMenuOpen(false);
              requestAnimationFrame(() => appTriggerRef.current?.focus({ preventScroll: true }));
            }
            return;
          }
        }
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canDecrypt && !showManage && !appMenuOpen) {
          e.preventDefault();
          e.stopPropagation();
          handleDecrypt();
        }
      };
      window.addEventListener("keydown", onKey, true);
      return () => window.removeEventListener("keydown", onKey, true);
    }, [appMenuOpen, appOptions, editingId, showManage, decoding, canDecrypt, resetForm, standalone, onClose, handleDecrypt]);

    const handleReveal = (target: string) => {
      revealInFileManager(target).catch((e) => {
        if (mountedRef.current) setDecodeError(String(e));
      });
    };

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

    const content = (
      <>
        {standalone ? (
          <header
            className={`xlog-topbar ${IS_MAC ? "is-mac" : ""}`}
            data-tauri-drag-region
          >
            <div className="xlog-brand" data-tauri-drag-region>
              <FileKey2 size={15} strokeWidth={1.5} aria-hidden="true" />
              <span id={titleId}>{t.xlogModalTitle}</span>
            </div>
          </header>
        ) : (
          <div className="modal-header">
            <span id={titleId} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <FileKey2 size={15} strokeWidth={1.5} aria-hidden="true" />
              {t.xlogModalTitle}
            </span>
            <button
              type="button"
              className="icon-btn"
              title={t.close}
              aria-label={t.close}
              disabled={decoding}
              onClick={onClose}
            >
              <X size={15} strokeWidth={1.5} aria-hidden="true" />
            </button>
          </div>
        )}

          <div ref={modalBodyRef} className="modal-body xlog-modal-body">
            {/* 源文件 / 目录选择 */}
            <div className="xlog-section">
              <div className="xlog-section-title">
                <span>{t.xlogSourceLabel}</span>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="ij-input mono"
                  style={{ flex: 1, minWidth: 0 }}
                  placeholder={t.xlogSourcePlaceholder}
                  value={sourcePath}
                  disabled={decoding}
                  onChange={(e) => {
                    setSourcePath(e.target.value);
                    setResult(null);
                    setDecodeError(null);
                  }}
                />
                <button type="button" className="ij-btn" disabled={decoding} onClick={handlePickFile}>
                  <FolderOpen size={13} strokeWidth={1.5} />
                  {t.xlogPickFile}
                </button>
                <button type="button" className="ij-btn" disabled={decoding} onClick={handlePickFolder}>
                  <Folder size={13} strokeWidth={1.5} />
                  {t.xlogPickFolder}
                </button>
              </div>

              {scanning && (
                <div className="xlog-meta-row">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <Loader2 size={12} className="spin-icon" />
                    {t.loading}
                  </span>
                </div>
              )}

              {scanError && <div className="xlog-error-inline">{scanError}</div>}

              {scan && !scanning && (
                <>
                  <div className="xlog-meta-row">
                    <span className={scan.fileCount === 0 ? "xlog-error-inline" : undefined}>
                      {scan.isDir
                        ? scan.fileCount === 0
                          ? t.xlogNoFilesFound
                          : t.xlogDirSummary(scan.fileCount, formatBytes(scan.totalBytes))
                        : t.xlogSingleFileSummary(formatBytes(scan.totalBytes))}
                    </span>
                    {scan.isDir && (
                      <label
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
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

            {/* App 密钥选择（自绘 IDEA New UI 下拉 + 双行宽松管理表单） */}
            <div className="xlog-section">
              <div className="xlog-section-title">
                <span>{t.xlogAppLabel}</span>
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                  disabled={decoding}
                  onClick={() => {
                    const opening = !showManage;
                    setShowManage(opening);
                    setAppMenuOpen(false);
                    setFormError(null);
                    if (opening) {
                      requestAnimationFrame(() => nameInputRef.current?.focus());
                    }
                  }}
                >
                  {showManage ? t.xlogDoneManageBtn : t.xlogManageAppsBtn}
                </button>
              </div>

              <div ref={appSelectWrapRef} className="xlog-app-select-wrap">
                <button
                  ref={appTriggerRef}
                  type="button"
                  className={`ij-select-trigger ${appMenuOpen ? "open" : ""}`}
                  style={{ width: "100%", maxWidth: "none", justifyContent: "space-between" }}
                  disabled={decoding}
                  aria-haspopup="listbox"
                  aria-expanded={appMenuOpen}
                  aria-controls={appMenuOpen ? appListboxId : undefined}
                  aria-activedescendant={
                    appMenuOpen && appOptions[appMenuIdx]
                      ? `${appListboxId}-opt-${appMenuIdx}`
                      : undefined
                  }
                  onClick={() => setAppMenuOpen((v) => !v)}
                  onKeyDown={(e) => {
                    if (!appMenuOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                      e.preventDefault();
                      setAppMenuOpen(true);
                    }
                  }}
                >
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 8,
                      minWidth: 0,
                      overflow: "hidden",
                    }}
                  >
                    <span className="device-trigger-label">{selectedOption.label}</span>
                    {selectedOption.sub && (
                      <span
                        className="mono"
                        style={{ fontSize: 11, color: "var(--text-secondary)", flexShrink: 0 }}
                      >
                        {selectedOption.sub}
                      </span>
                    )}
                  </span>
                  <ChevronDown size={13} strokeWidth={1.5} style={{ opacity: 0.7, flexShrink: 0 }} />
                </button>

                {appMenuOpen &&
                  appMenuRect &&
                  createPortal(
                    <div
                      ref={appDropdownRef}
                      className="popup-menu xlog-portal-dropdown"
                      data-placement={appMenuRect.openUpward ? "top" : "bottom"}
                      style={{
                        left: appMenuRect.left,
                        top: appMenuRect.top,
                        width: appMenuRect.width,
                      }}
                      onMouseDown={(e) => e.stopPropagation()}
                    >
                      <div id={appListboxId} role="listbox" aria-label={t.xlogAppLabel}>
                      {appOptions.map((opt, idx) => {
                        const isSelected = opt.id === selectedAppId;
                        return (
                          <div
                            key={opt.id}
                            id={`${appListboxId}-opt-${idx}`}
                            role="option"
                            aria-selected={isSelected}
                            className={`popup-item ${idx === appMenuIdx ? "highlighted" : ""}`}
                            onMouseEnter={() => setAppMenuIdx(idx)}
                            onClick={() => {
                              setSelectedAppId(opt.id);
                              setDecodeError(null);
                              setAppMenuOpen(false);
                              requestAnimationFrame(() =>
                                appTriggerRef.current?.focus({ preventScroll: true })
                              );
                            }}
                          >
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 6,
                                minWidth: 0,
                                flex: 1,
                              }}
                            >
                              <span style={{ width: 14, display: "inline-flex", flexShrink: 0 }}>
                                {isSelected && <Check size={13} strokeWidth={1.5} aria-hidden="true" />}
                              </span>
                              <span
                                style={{
                                  fontWeight: isSelected ? 600 : 400,
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {opt.label}
                              </span>
                            </div>
                            {opt.sub && (
                              <span className="popup-item-sub mono">{opt.sub}</span>
                            )}
                          </div>
                        );
                      })}
                      </div>
                      <div className="popup-divider" />
                      <button
                        type="button"
                        className="popup-item"
                        style={{
                          width: "100%",
                          border: "none",
                          background: "transparent",
                          textAlign: "left",
                          font: "inherit",
                        }}
                        onClick={() => {
                          setAppMenuOpen(false);
                          setShowManage(true);
                          setFormError(null);
                          requestAnimationFrame(() => nameInputRef.current?.focus());
                        }}
                      >
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                            color: "var(--accent)",
                            fontWeight: 500,
                          }}
                        >
                          <Plus size={13} strokeWidth={1.5} />
                          {t.xlogManageAppsBtn}
                        </span>
                      </button>
                    </div>,
                    document.body
                  )}
              </div>

              {showRequiresKeyWarn && (
                <div className="xlog-hint-banner">
                  <AlertCircle size={13} strokeWidth={1.5} style={{ flexShrink: 0, color: "var(--marker-warn)" }} />
                  <span>{t.xlogRequiresKeyWarning}</span>
                </div>
              )}

              {profiles.length === 0 && !showManage && (
                <div className="xlog-empty-card">
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      color: "var(--text-primary)",
                    }}
                  >
                    {t.xlogEmptyCardTitle}
                  </div>
                  <div
                    style={{
                      fontSize: 11.5,
                      lineHeight: 1.45,
                      color: "var(--text-secondary)",
                    }}
                  >
                    {t.xlogEmptyCardDesc}
                  </div>
                  <div>
                    <button
                      type="button"
                      className="ij-btn primary"
                      style={{ height: 26, fontSize: 11.5, padding: "0 10px" }}
                      disabled={decoding}
                      onClick={() => {
                        setShowManage(true);
                        setAppMenuOpen(false);
                        setFormError(null);
                        requestAnimationFrame(() => nameInputRef.current?.focus());
                      }}
                    >
                      <Plus size={13} strokeWidth={1.5} />
                      {t.xlogAddFirstKeyBtn}
                    </button>
                  </div>
                </div>
              )}

              {showManage && (
                <div className="xlog-manage-panel">
                  {/* 第 1 行：App 名称 + 保存/取消 */}
                  <div className="xlog-form-row">
                    <input
                      ref={nameInputRef}
                      className="ij-input"
                      style={{ flex: 1, minWidth: 0 }}
                      placeholder={t.xlogAppNamePlaceholder}
                      value={draftName}
                      onChange={(e) => {
                        setDraftName(e.target.value);
                        if (formError) setFormError(null);
                      }}
                      onKeyDown={(e) => {
                        if (
                          e.key === "Enter" &&
                          !e.nativeEvent.isComposing &&
                          e.keyCode !== 229
                        ) {
                          e.preventDefault();
                          handleSaveProfile();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="ij-btn primary"
                      onClick={handleSaveProfile}
                    >
                      {editingId ? t.xlogUpdateAppBtn : t.xlogAddAppBtn}
                    </button>
                    {editingId && (
                      <button type="button" className="ij-btn" onClick={resetForm}>
                        {t.cancel}
                      </button>
                    )}
                  </div>

                  {/* 第 2 行：通栏 64 位 Hex 私钥 + 显隐切换 + 实时长度徽标 */}
                  <div className="xlog-form-row">
                    <div style={{ position: "relative", flex: 1, minWidth: 0, display: "flex" }}>
                      <input
                        type={showKey ? "text" : "password"}
                        className="ij-input mono"
                        style={{ flex: 1, minWidth: 0, paddingRight: 30 }}
                        placeholder={t.xlogPrivateKeyPlaceholder}
                        value={draftKey}
                        onChange={(e) => {
                          setDraftKey(e.target.value);
                          if (formError) setFormError(null);
                        }}
                        onKeyDown={(e) => {
                          if (
                            e.key === "Enter" &&
                            !e.nativeEvent.isComposing &&
                            e.keyCode !== 229
                          ) {
                            e.preventDefault();
                            handleSaveProfile();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="icon-btn"
                        style={{
                          position: "absolute",
                          right: 2,
                          top: 2,
                          width: 24,
                          height: 24,
                        }}
                        title={showKey ? t.xlogHideKeyTip : t.xlogShowKeyTip}
                        onClick={() => setShowKey((v) => !v)}
                      >
                        {showKey ? (
                          <EyeOff size={13} strokeWidth={1.5} />
                        ) : (
                          <Eye size={13} strokeWidth={1.5} />
                        )}
                      </button>
                    </div>
                    <span className={`xlog-key-counter mono ${keyCounterClass}`}>
                      {t.xlogKeyLenCount(trimmedKeyLen)}
                    </span>
                  </div>

                  {formError && <div className="xlog-error-inline">{formError}</div>}

                  {profiles.length > 0 && (
                    <div className="xlog-profile-list">
                      {profiles.map((p) => (
                        <div key={p.id} className="popup-item" style={{ cursor: "default" }}>
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 8,
                              minWidth: 0,
                              flex: 1,
                            }}
                          >
                            <span
                              style={{
                                fontWeight: 600,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                maxWidth: 200,
                              }}
                              title={p.name}
                            >
                              {p.name}
                            </span>
                            <span
                              className="mono"
                              style={{ fontSize: 11, color: "var(--text-secondary)" }}
                            >
                              {maskPrivateKey(p.privateKey)}
                            </span>
                          </div>
                          <div style={{ display: "flex", gap: 2, flexShrink: 0 }}>
                            <button
                              type="button"
                              className="icon-btn"
                              style={{ width: 22, height: 22 }}
                              title={t.xlogEditAppTip}
                              onClick={() => {
                                setEditingId(p.id);
                                setDraftName(p.name);
                                setDraftKey(p.privateKey);
                                setFormError(null);
                                requestAnimationFrame(() => nameInputRef.current?.focus());
                              }}
                            >
                              <Pencil size={12} strokeWidth={1.5} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              style={{ width: 22, height: 22 }}
                              title={t.removeTip}
                              onClick={() => handleDeleteProfile(p.id)}
                            >
                              <Trash2 size={12} strokeWidth={1.5} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    {t.xlogSecurityNote}
                  </div>
                </div>
              )}
            </div>

            {/* 进度条 */}
            {decoding && progress && (
              <div className="xlog-section">
                <div className="xlog-meta-row">
                  <span
                    className="mono"
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {t.xlogDecodingProgress(progress.current, progress.total, progress.fileName)}
                  </span>
                  <span>{progressPct}%</span>
                </div>
                <div className="xlog-progress-bar">
                  <div className="xlog-progress-fill" style={{ width: `${progressPct}%` }} />
                </div>
              </div>
            )}

            {/* 整体错误提示 */}
            {decodeError && (
              <div className="xlog-result-card has-error">
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 12,
                    color: "var(--border-error)",
                    wordBreak: "break-word",
                  }}
                >
                  <AlertCircle size={14} strokeWidth={1.5} style={{ flexShrink: 0 }} />
                  <span>{decodeError}</span>
                </div>
              </div>
            )}

            {/* 解密结果卡片 */}
            {result && (
              <div
                className={`xlog-result-card ${
                  result.failed > 0 || result.cancelled ? "has-error" : ""
                }`}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 12,
                    fontWeight: 600,
                    color:
                      result.failed > 0 || result.cancelled
                        ? "var(--border-error)"
                        : "var(--status-ok)",
                  }}
                >
                  {result.failed > 0 || result.cancelled ? (
                    <AlertCircle size={14} strokeWidth={1.5} style={{ flexShrink: 0 }} />
                  ) : (
                    <CheckCircle2 size={14} strokeWidth={1.5} style={{ flexShrink: 0 }} />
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
                  <div
                    className="mono"
                    title={result.outputPath}
                    style={{
                      fontSize: 11,
                      color: "var(--text-secondary)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {t.xlogOutputPathLabel} {result.outputPath}
                  </div>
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
                  <div style={{ display: "flex", gap: 8, marginTop: 2 }}>
                    <button
                      type="button"
                      className="ij-btn"
                      style={{ height: 24, fontSize: 11.5 }}
                      onClick={() => handleReveal(result.outputPath)}
                    >
                      <FolderOpen size={12} strokeWidth={1.5} />
                      {t.xlogRevealBtn}
                    </button>
                    {result.outputFiles.length === 1 && onOpenDecodedFile && (
                      <button
                        type="button"
                        className="ij-btn primary"
                        style={{ height: 24, fontSize: 11.5 }}
                        onClick={() => {
                          Promise.resolve(onOpenDecodedFile(result.outputFiles[0])).catch((e) => {
                            if (mountedRef.current) setDecodeError(String(e));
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
          </div>

          <div className="modal-footer">
            {decoding ? (
              <button type="button" className="ij-btn danger" onClick={handleCancelDecode}>
                {t.xlogCancelDecodeBtn}
              </button>
            ) : (
              <>
                {!standalone && onClose && (
                  <button type="button" className="ij-btn" onClick={onClose}>
                    {t.close}
                  </button>
                )}
                <button
                  type="button"
                  className="ij-btn primary"
                  disabled={!canDecrypt}
                  onClick={handleDecrypt}
                >
                  {t.xlogDecryptBtn}
                </button>
              </>
            )}
          </div>
      </>
    );

    if (standalone) {
      return (
        <div ref={cardRef} className="xlog-window">
          {content}
        </div>
      );
    }

    return (
      <div className="modal-backdrop" onMouseDown={() => !decoding && onClose?.()}>
        <div
          ref={cardRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          className="modal-card"
          style={{ width: 640 }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {content}
        </div>
      </div>
    );
  }
);

XlogDecodeModal.displayName = "XlogDecodeModal";
