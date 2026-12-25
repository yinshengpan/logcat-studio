/**
 * @file 独立「Xlog 解密」单栏工具窗口根组件
 * 复用统一 `ToolWindowShell` 与 `useToolWindowEnv`，保持与「ADB 工具箱」「应用存储检查器」一致的
 * 顶栏、错误横幅、吸顶主头部、`.tw-result-card` 结果卡片、Toast、拖放遮罩与 24px 状态栏，
 * 同时采用更符合高频操作直觉的自绘 IDEA 下拉密钥选择器与可折叠管理面板。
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
import { getCurrentWebview } from "@tauri-apps/api/webview";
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
import { extractBaseName, formatBytes } from "../../utils/formatters";
import {
  loadXlogProfiles,
  maskPrivateKey,
  saveXlogProfiles,
  validateXlogProfileInput,
  XLOG_LAST_APP_STORAGE_KEY,
  XLOG_NO_KEY_ID,
} from "../../utils/xlogProfiles";
import { ToolWindowShell } from "../window/ToolWindowShell";

/** 模块级单飞缓存，确保 React 19 StrictMode 双挂载共享同一次冷启动载荷拉取结果 */
let initialXlogLaunchPromise: ReturnType<typeof takePendingXlogLaunch> | null = null;
function getInitialXlogLaunch() {
  if (!initialXlogLaunchPromise) {
    initialXlogLaunchPromise = takePendingXlogLaunch().catch(() => null);
  }
  return initialXlogLaunchPromise;
}

/**
 * 独立「Xlog 解密」单栏工具窗口主组件。
 */
export const XlogDecodeApp: React.FC = () => {
  const { t, toast, showToast, copyErrorText } = useToolWindowEnv({
    getWindowTitle: (msg) => msg.xlogModalTitle,
    onCloseWindow: closeXlogWindow,
  });
  const tRef = useRef(t);
  tRef.current = t;

  const appListboxId = useId();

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

  // 自绘 App 下拉菜单状态（通过 Portal 脱离滚动容器防裁剪）
  const [appMenuOpen, setAppMenuOpen] = useState(false);
  const [appMenuIdx, setAppMenuIdx] = useState(0);
  const [appMenuRect, setAppMenuRect] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    width: number;
    openUpward: boolean;
  } | null>(null);
  const appMenuIdxRef = useRef(0);
  appMenuIdxRef.current = appMenuIdx;
  const scrollBodyRef = useRef<HTMLDivElement>(null);
  const appSelectWrapRef = useRef<HTMLDivElement>(null);
  const appTriggerRef = useRef<HTMLButtonElement>(null);
  const appDropdownRef = useRef<HTMLDivElement>(null);

  // 可折叠密钥管理面板状态
  const [showManage, setShowManage] = useState(false);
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
  const selectedProfile = useMemo(
    () => profiles.find((p) => p.id === selectedAppId) ?? null,
    [profiles, selectedAppId]
  );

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
    if (!clean || decodingRef.current || pickingDialogRef.current) return;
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

  // 键盘导航时确保高亮 App 选项滚入可视区域
  useEffect(() => {
    if (!appMenuOpen) return;
    appDropdownRef.current
      ?.querySelector(".popup-item.highlighted")
      ?.scrollIntoView({ block: "nearest" });
  }, [appMenuOpen, appMenuIdx]);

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

  // 计算 Portal 下拉菜单的视口定位（下方空间不足时自动向上翻转）
  const updateAppMenuRect = useCallback(() => {
    const trigger = appTriggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const estHeight = Math.min(240, appOptions.length * 32 + 48);
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const openUpward = spaceBelow < estHeight && rect.top > spaceBelow;
    setAppMenuRect(
      openUpward
        ? {
            left: rect.left,
            bottom: Math.max(8, window.innerHeight - rect.top + 4),
            width: rect.width,
            openUpward,
          }
        : {
            left: rect.left,
            top: Math.max(8, rect.bottom + 4),
            width: rect.width,
            openUpward,
          }
    );
  }, [appOptions.length]);

  useLayoutEffect(() => {
    if (!appMenuOpen) {
      setAppMenuRect(null);
      return;
    }
    updateAppMenuRect();
    const scrollBody = scrollBodyRef.current;
    window.addEventListener("resize", updateAppMenuRect);
    scrollBody?.addEventListener("scroll", updateAppMenuRect, { passive: true });
    return () => {
      window.removeEventListener("resize", updateAppMenuRect);
      scrollBody?.removeEventListener("scroll", updateAppMenuRect);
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

  const resetForm = useCallback(() => {
    setEditingId(null);
    setDraftName("");
    setDraftKey("");
    setFormError(null);
    setShowKey(false);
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
    if (decoding) return;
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
    showToast(t.xlogProfileSavedToast);
  };

  const handleDeleteProfile = (id: string) => {
    if (decoding) return;
    const next = profiles.filter((p) => p.id !== id);
    persistProfiles(next);
    if (editingId === id) resetForm();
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
    setAppMenuOpen(false);
    setShowManage(false);
    resetForm();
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
  }, [scan, sourcePath, decoding, selectedAppId, profiles, recursive, resetForm]);

  const handleCancelDecode = () => {
    const jobId = activeJobIdRef.current;
    if (jobId) {
      cancelXlogDecode(jobId).catch(() => {});
    }
  };

  // 分层 Esc 交互（下拉菜单 -> 取消编辑 -> 收起管理面板）与下拉键盘导航及 Cmd/Ctrl+Enter 主操作
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      if (e.key === "Escape") {
        if (appMenuOpen) {
          e.preventDefault();
          e.stopPropagation();
          setAppMenuOpen(false);
          requestAnimationFrame(() => appTriggerRef.current?.focus({ preventScroll: true }));
        } else if (editingId) {
          e.preventDefault();
          e.stopPropagation();
          resetForm();
        } else if (showManage) {
          e.preventDefault();
          e.stopPropagation();
          setShowManage(false);
          setFormError(null);
        }
        return;
      }
      if (appMenuOpen && appOptions.length > 0) {
        if (e.key === "Tab") {
          const target = e.target as Node | null;
          if (!e.shiftKey && target === appTriggerRef.current) {
            const manageBtn = appDropdownRef.current?.querySelector<HTMLElement>("button");
            if (manageBtn) {
              e.preventDefault();
              manageBtn.focus();
              return;
            }
          }
          if (e.shiftKey && target && appDropdownRef.current?.contains(target)) {
            e.preventDefault();
            setAppMenuOpen(false);
            appTriggerRef.current?.focus({ preventScroll: true });
            return;
          }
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
          const active = document.activeElement;
          if (active instanceof HTMLButtonElement && appDropdownRef.current?.contains(active)) {
            return;
          }
          const picked = appOptions[appMenuIdxRef.current];
          if (picked) {
            e.preventDefault();
            e.stopPropagation();
            setSelectedAppId(picked.id);
            setErrorMsg(null);
            setAppMenuOpen(false);
            requestAnimationFrame(() => appTriggerRef.current?.focus({ preventScroll: true }));
          }
          return;
        }
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key === "Enter" &&
        canDecrypt &&
        !showManage &&
        !appMenuOpen
      ) {
        e.preventDefault();
        e.stopPropagation();
        void handleDecrypt();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [appMenuOpen, appOptions, editingId, showManage, canDecrypt, resetForm, handleDecrypt]);

  const handleReveal = (target: string) => {
    revealInFileManager(target).catch((e) => {
      if (mountedRef.current) setErrorMsg(String(e));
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

  const headerTitle = sourcePath.trim() ? extractBaseName(sourcePath.trim()) : t.xlogModalTitle;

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
      errorMsg={errorMsg}
      onDismissError={() => setErrorMsg(null)}
      onCopyError={copyErrorText}
      closeLabel={t.close}
      copyLabel={t.copyContent}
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

        <div ref={scrollBodyRef} className="tw-main-scroll">
          {/* 1. 源文件 / 目录选择卡片 */}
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

            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <div className="tw-search-wrap" style={{ flex: 1 }}>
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
              <button
                type="button"
                className="ij-btn"
                disabled={decoding}
                onClick={handlePickFile}
              >
                <FolderOpen size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.xlogPickFile}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                disabled={decoding}
                onClick={handlePickFolder}
              >
                <Folder size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.xlogPickFolder}</span>
              </button>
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

          {/* 2. App 密钥下拉选择与可折叠管理面板 */}
          <div className="adb-tools-card">
            <div className="adb-tools-card-header">
              <span className="adb-tools-card-title">{t.xlogAppLabel}</span>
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
                <ChevronDown
                  size={13}
                  strokeWidth={1.5}
                  style={{ opacity: 0.7, flexShrink: 0 }}
                  aria-hidden="true"
                />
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
                      bottom: appMenuRect.bottom,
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
                              setErrorMsg(null);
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
                                {isSelected && (
                                  <Check size={13} strokeWidth={1.5} aria-hidden="true" />
                                )}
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
                            {opt.sub && <span className="popup-item-sub mono">{opt.sub}</span>}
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
                        <Plus size={13} strokeWidth={1.5} aria-hidden="true" />
                        <span>{t.xlogManageAppsBtn}</span>
                      </span>
                    </button>
                  </div>,
                  document.body
                )}
            </div>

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

            {profiles.length === 0 && !showManage && (
              <div className="xlog-empty-card">
                <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-primary)" }}>
                  {t.xlogEmptyCardTitle}
                </div>
                <div
                  style={{ fontSize: 11.5, lineHeight: 1.45, color: "var(--text-secondary)" }}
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
                    <Plus size={13} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.xlogAddFirstKeyBtn}</span>
                  </button>
                </div>
              </div>
            )}

            {showManage && (
              <div className="xlog-manage-panel">
                <div className="xlog-form-row">
                  <input
                    ref={nameInputRef}
                    className="ij-input"
                    style={{ flex: 1, minWidth: 0 }}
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
                  <button
                    type="button"
                    className="ij-btn primary"
                    disabled={decoding}
                    onClick={handleSaveProfile}
                  >
                    {editingId ? t.xlogUpdateAppBtn : t.xlogAddAppBtn}
                  </button>
                  {editingId && (
                    <button
                      type="button"
                      className="ij-btn"
                      disabled={decoding}
                      onClick={resetForm}
                    >
                      {t.cancel}
                    </button>
                  )}
                </div>

                <div className="xlog-form-row">
                  <div style={{ position: "relative", flex: 1, minWidth: 0, display: "flex" }}>
                    <input
                      type={showKey ? "text" : "password"}
                      className="ij-input mono"
                      style={{ flex: 1, minWidth: 0, paddingRight: 30 }}
                      placeholder={t.xlogPrivateKeyPlaceholder}
                      value={draftKey}
                      disabled={decoding}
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
                      aria-label={showKey ? t.xlogHideKeyTip : t.xlogShowKeyTip}
                      disabled={decoding}
                      onClick={() => setShowKey((v) => !v)}
                    >
                      {showKey ? (
                        <EyeOff size={13} strokeWidth={1.5} aria-hidden="true" />
                      ) : (
                        <Eye size={13} strokeWidth={1.5} aria-hidden="true" />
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
                              maxWidth: 220,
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
                            aria-label={t.xlogEditAppTip}
                            disabled={decoding}
                            onClick={() => {
                              setEditingId(p.id);
                              setDraftName(p.name);
                              setDraftKey(p.privateKey);
                              setFormError(null);
                              requestAnimationFrame(() => nameInputRef.current?.focus());
                            }}
                          >
                            <Pencil size={12} strokeWidth={1.5} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            style={{ width: 22, height: 22 }}
                            title={t.removeTip}
                            aria-label={t.removeTip}
                            disabled={decoding}
                            onClick={() => handleDeleteProfile(p.id)}
                          >
                            <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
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

          {/* 3. 实时解密进度卡片 */}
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

          {/* 4. 统一结果反馈卡片 */}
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
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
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
                    {result.outputFiles.length > 1 && (
                      <button
                        type="button"
                        className="ij-btn primary"
                        onClick={() => {
                          const latest = result.outputFiles[result.outputFiles.length - 1];
                          void openLogFileInMain(latest).catch((e) => {
                            if (mountedRef.current) setErrorMsg(String(e));
                          });
                        }}
                      >
                        {t.xlogOpenLatestBtn}
                      </button>
                    )}
                  </div>
                  {result.outputFiles.length > 1 && (
                    <details style={{ fontSize: 11.5 }}>
                      <summary
                        style={{
                          cursor: "pointer",
                          color: "var(--text-secondary)",
                          userSelect: "none",
                        }}
                      >
                        {t.xlogOutputFilesList(result.outputFiles.length)}
                      </summary>
                      <div
                        style={{
                          marginTop: 6,
                          maxHeight: 150,
                          overflowY: "auto",
                          display: "flex",
                          flexDirection: "column",
                          gap: 4,
                        }}
                      >
                        {result.outputFiles.map((filePath) => {
                          const fileName = filePath.split(/[\\/]/).pop() || filePath;
                          return (
                            <div
                              key={filePath}
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                                padding: "3px 6px",
                                borderRadius: 4,
                                background: "var(--bg-editor)",
                                border: "1px solid var(--border-subtle)",
                              }}
                            >
                              <span
                                className="mono"
                                style={{
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                  fontSize: 11,
                                }}
                                title={filePath}
                              >
                                {fileName}
                              </span>
                              <button
                                type="button"
                                className="ij-btn"
                                style={{ height: 20, fontSize: 11, padding: "0 8px", flexShrink: 0 }}
                                onClick={() => {
                                  void openLogFileInMain(filePath).catch((e) => {
                                    if (mountedRef.current) setErrorMsg(String(e));
                                  });
                                }}
                              >
                                {t.xlogOpenInAppBtn}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </details>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 无目标空状态引导 */}
          {!sourcePath.trim() && !result && !decoding && (
            <div className="storage-empty" style={{ paddingTop: 40 }}>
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
