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
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { IS_MAC } from "../../utils/hostPlatform";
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
  xlogDeleteProfile,
  xlogListProfiles,
  xlogMigrateLegacyProfiles,
  xlogSaveProfile,
} from "../../api/tauri";
import { useAnchoredPopup } from "../../hooks/useAnchoredPopup";
import { useSingleFlightLaunch } from "../../hooks/useSingleFlightLaunch";
import { useTauriFileDrop } from "../../hooks/useTauriFileDrop";
import { useToolWindowEnv } from "../../hooks/useToolWindowEnv";
import type {
  XlogAppProfile,
  XlogDecodeProgress,
  XlogDecodeResult,
  XlogScanResult,
  XlogWindowLaunch,
} from "../../types";
import { copyText } from "../../utils/clipboard";
import { formatBackendError } from "../../utils/errorMessages";
import { extractBaseName, formatBytes } from "../../utils/formatters";
import {
  loadAndMigrateXlogProfiles,
  validateXlogProfileInput,
  XLOG_LAST_APP_STORAGE_KEY,
  XLOG_NO_KEY_ID,
} from "../../utils/xlogProfiles";
import { ToolWindowShell } from "../window/ToolWindowShell";
import { ConfirmModal } from "./ConfirmModal";

/**
 * 独立「Xlog 解密」单栏工具窗口主组件。
 */
export const XlogDecodeApp: React.FC = () => {
  const closeGuardRef = useRef<() => boolean>(() => true);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const { t, toast, showToast, copyErrorText } = useToolWindowEnv({
    getWindowTitle: (msg) => msg.xlogModalTitle,
    onCloseWindow: closeXlogWindow,
    onBeforeCloseWindow: () => closeGuardRef.current(),
  });
  const tRef = useRef(t);
  tRef.current = t;

  const appListboxId = useId();

  const [profiles, setProfiles] = useState<XlogAppProfile[]>([]);
  const [selectedAppId, setSelectedAppId] = useState<string>(XLOG_NO_KEY_ID);
  const [profilesLoaded, setProfilesLoaded] = useState(false);
  const [vaultLoadError, setVaultLoadError] = useState<string | null>(null);
  const [pendingDeleteProfile, setPendingDeleteProfile] = useState<XlogAppProfile | null>(null);
  const [profileBusy, setProfileBusy] = useState(false);
  const profileBusyRef = useRef(false);
  const vaultLoadSeqRef = useRef(0);

  const loadProfiles = useCallback(() => {
    const seq = ++vaultLoadSeqRef.current;
    setVaultLoadError(null);
    loadAndMigrateXlogProfiles(xlogMigrateLegacyProfiles, xlogListProfiles)
      .then((list) => {
        if (!mountedRef.current || vaultLoadSeqRef.current !== seq) return;
        setProfiles(list);
        let nextSelected = list[0]?.id ?? XLOG_NO_KEY_ID;
        try {
          const last = localStorage.getItem(XLOG_LAST_APP_STORAGE_KEY);
          if (last === XLOG_NO_KEY_ID) {
            nextSelected = XLOG_NO_KEY_ID;
          } else if (last && list.some((p) => p.id === last)) {
            nextSelected = last;
          }
        } catch {
          // 忽略读取异常
        }
        setSelectedAppId(nextSelected);
        setVaultLoadError(null);
        setProfilesLoaded(true);
      })
      .catch((e) => {
        if (!mountedRef.current || vaultLoadSeqRef.current !== seq) return;
        const msg = String(e);
        setVaultLoadError(msg);
        setErrorMsg(msg);
        setProfilesLoaded(false);
      });
  }, []);

  // 启动时加载受保护后端凭据库（并自动将旧版 localStorage 明文私钥无感迁移后擦除）
  useEffect(() => {
    loadProfiles();
    return () => {
      vaultLoadSeqRef.current += 1;
    };
  }, [loadProfiles]);

  // 自绘 App 下拉菜单状态（通过 Portal 脱离滚动容器防裁剪）
  const [appMenuOpen, setAppMenuOpen] = useState(false);
  const [appMenuIdx, setAppMenuIdx] = useState(0);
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

  // 源文件/目录扫描与可编辑输出路径状态
  const [sourcePath, setSourcePath] = useState("");
  const [outputPath, setOutputPath] = useState("");
  const [recursive, setRecursive] = useState(true);
  const [scan, setScan] = useState<XlogScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const immediateScanRef = useRef(false);

  // 解密任务与错误横幅状态
  const [decoding, setDecoding] = useState(false);
  const decodingRef = useRef(false);
  decodingRef.current = decoding;
  closeGuardRef.current = () => {
    if (decodingRef.current || (showManage && (draftName.trim().length > 0 || draftKey.trim().length > 0))) {
      setConfirmCloseOpen(true);
      return false;
    }
    return true;
  };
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
        sub: p.keyPreview,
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

  // 持久化最近选中的 App（仅在凭据库加载完成后落盘，防止首帧默认值覆盖用户上次选择）
  useEffect(() => {
    if (!profilesLoaded) return;
    try {
      localStorage.setItem(XLOG_LAST_APP_STORAGE_KEY, selectedAppId);
    } catch {
      // 忽略写入异常
    }
  }, [selectedAppId, profilesLoaded]);

  const applyTargetPath = useCallback((path: string) => {
    const clean = path.trim();
    if (!clean || decodingRef.current || pickingDialogRef.current) return;
    immediateScanRef.current = true;
    setSourcePath(clean);
    setResult(null);
    setErrorMsg(null);
  }, []);

  // 先订阅后续跨窗口投递事件，再通过模块级单飞消费初始启动载荷（兼容 React StrictMode 双挂载）
  useSingleFlightLaunch<XlogWindowLaunch>({
    key: "xlog",
    takePending: takePendingXlogLaunch,
    onHotTarget: onXlogOpenTarget,
    onLaunch: (payload) => {
      if (payload?.path) applyTargetPath(payload.path);
    },
  });

  // 支持直接将本地 .xlog 文件或目录拖入窗口并展示全窗虚线遮罩
  const isDraggingFile = useTauriFileDrop((paths) => {
    const first = paths[0];
    if (first) applyTargetPath(first);
  });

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
          if (!cancelled) {
            setScan(res);
            setOutputPath(res.isDir ? res.defaultSaveDir : res.defaultSavePath);
          }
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

  const closeAppMenu = useCallback(() => setAppMenuOpen(false), []);
  const appMenuRect = useAnchoredPopup({
    open: appMenuOpen,
    onClose: closeAppMenu,
    triggerRef: appTriggerRef,
    popupRef: appDropdownRef,
    containerRef: appSelectWrapRef,
    scrollContainerRef: scrollBodyRef,
    estimatedHeight: Math.min(240, appOptions.length * 32 + 48),
  });

  useEffect(() => {
    if (!appMenuOpen) return;
    const idx = appOptions.findIndex((o) => o.id === selectedAppId);
    setAppMenuIdx(idx >= 0 ? idx : 0);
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

  const handleSaveProfile = async () => {
    if (decoding || !profilesLoaded || profileBusyRef.current) return;
    const errCode = validateXlogProfileInput(draftName, draftKey, profiles, editingId);
    if (errCode) {
      setFormError(validationMessage(errCode));
      return;
    }
    const cleanName = draftName.trim();
    const cleanKey = draftKey.trim();
    profileBusyRef.current = true;
    setProfileBusy(true);
    try {
      const next = await xlogSaveProfile({
        id: editingId,
        name: cleanName,
        privateKeyHex: cleanKey || null,
      });
      if (!mountedRef.current) return;
      setProfiles(next);
      if (editingId) {
        setSelectedAppId(editingId);
      } else {
        const added = next.find(
          (p) => p.name.trim().toLowerCase() === cleanName.toLowerCase()
        );
        if (added) setSelectedAppId(added.id);
      }
      resetForm();
      showToast(t.xlogProfileSavedToast);
    } catch (e) {
      if (mountedRef.current) setFormError(String(e));
    } finally {
      profileBusyRef.current = false;
      if (mountedRef.current) setProfileBusy(false);
    }
  };

  const handleDeleteProfile = async (id: string) => {
    if (decoding || !profilesLoaded || profileBusyRef.current) return;
    profileBusyRef.current = true;
    setProfileBusy(true);
    try {
      const next = await xlogDeleteProfile(id);
      if (!mountedRef.current) return;
      setProfiles(next);
      if (editingId === id) resetForm();
      if (selectedAppId === id) {
        setSelectedAppId(next[0]?.id ?? XLOG_NO_KEY_ID);
      }
      showToast(t.xlogProfileDeletedToast);
    } catch (e) {
      if (mountedRef.current) setErrorMsg(String(e));
    } finally {
      profileBusyRef.current = false;
      if (mountedRef.current) setProfileBusy(false);
    }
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

  const handlePickOutput = async () => {
    if (!scan || pickingDialogRef.current || decoding) return;
    pickingDialogRef.current = true;
    try {
      const picked = scan.isDir
        ? await openDialog({
            directory: true,
            multiple: false,
            defaultPath: outputPath.trim() || scan.defaultSaveDir,
            title: tRef.current.xlogSelectOutDirTitle,
          })
        : await saveDialog({
            defaultPath: outputPath.trim() || scan.defaultSavePath,
            title: tRef.current.xlogSaveFileTitle,
            filters: [{ name: "Log File", extensions: ["log", "txt"] }],
          });
      if (mountedRef.current && typeof picked === "string" && picked.trim()) {
        setOutputPath(picked);
      }
    } catch (e) {
      if (mountedRef.current) setErrorMsg(String(e));
    } finally {
      pickingDialogRef.current = false;
    }
  };

  const canDecrypt = Boolean(
    scan &&
      scan.fileCount > 0 &&
      scan.inputPath === sourcePath.trim() &&
      !scanning &&
      !decoding &&
      !(scan.requiresKey && selectedAppId === XLOG_NO_KEY_ID)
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

    if (scan.requiresKey && selectedAppId === XLOG_NO_KEY_ID) {
      setErrorMsg(tRef.current.xlogNoKeyBlockedErr);
      return;
    }

    let profileId: string | null = null;
    if (selectedAppId !== XLOG_NO_KEY_ID) {
      const active = profiles.find((p) => p.id === selectedAppId);
      if (!active || !active.hasKey) {
        setErrorMsg(tRef.current.xlogErrEmptyKey);
        return;
      }
      profileId = active.id;
    }

    let targetOut: string | string[] | null = outputPath.trim() || null;
    if (!targetOut) {
      pickingDialogRef.current = true;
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
        profileId,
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
  }, [scan, sourcePath, outputPath, decoding, selectedAppId, profiles, recursive, resetForm]);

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
          resetForm();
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
        (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
        !e.altKey &&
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
      errorMsg={errorMsg ? formatBackendError(errorMsg, t) : null}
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
                    <X size={12} strokeWidth={1.5} aria-hidden="true" />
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
                  <Loader2 size={12} strokeWidth={1.5} className="spin-icon" aria-hidden="true" />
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
                  <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 2 }}>
                    <span style={{ fontSize: 11.5, color: "var(--text-secondary)", flexShrink: 0 }}>
                      {t.xlogOutPathLabel}
                    </span>
                    <input
                      className="ij-input mono"
                      style={{ flex: 1, minWidth: 0, height: 24, fontSize: 11.5 }}
                      placeholder={t.xlogOutPathPlaceholder}
                      aria-label={t.xlogOutPathLabel}
                      disabled={decoding}
                      value={outputPath}
                      onChange={(e) => setOutputPath(e.target.value)}
                    />
                    <button
                      type="button"
                      className="ij-btn"
                      style={{ height: 24, padding: "0 8px" }}
                      title={scan.isDir ? t.xlogSelectOutDirTitle : t.xlogSaveFileTitle}
                      aria-label={scan.isDir ? t.xlogSelectOutDirTitle : t.xlogSaveFileTitle}
                      disabled={decoding}
                      onClick={() => void handlePickOutput()}
                    >
                      <FolderOpen size={12} strokeWidth={1.5} aria-hidden="true" />
                    </button>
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
                disabled={decoding || !profilesLoaded}
                onClick={() => {
                  const opening = !showManage;
                  setShowManage(opening);
                  setAppMenuOpen(false);
                  if (opening) {
                    setFormError(null);
                    requestAnimationFrame(() => nameInputRef.current?.focus());
                  } else {
                    resetForm();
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
                      disabled={!profilesLoaded || decoding}
                      style={{
                        width: "100%",
                        border: "none",
                        background: "transparent",
                        textAlign: "left",
                        font: "inherit",
                        opacity: !profilesLoaded || decoding ? 0.45 : undefined,
                        cursor: !profilesLoaded || decoding ? "not-allowed" : undefined,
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

            {vaultLoadError && !showManage && (
              <div className="xlog-empty-card" role="alert">
                <div style={{ fontSize: 12, fontWeight: 600, color: "var(--border-error)" }}>
                  {t.xlogVaultLoadErrorTitle}
                </div>
                <div
                  style={{ fontSize: 11.5, lineHeight: 1.45, color: "var(--text-secondary)" }}
                >
                  {formatBackendError(vaultLoadError, t)}
                </div>
                <div>
                  <button
                    type="button"
                    className="ij-btn primary"
                    style={{ height: 26, fontSize: 11.5, padding: "0 10px" }}
                    disabled={decoding}
                    onClick={() => loadProfiles()}
                  >
                    {t.xlogVaultRetryBtn}
                  </button>
                </div>
              </div>
            )}

            {!vaultLoadError && profilesLoaded && profiles.length === 0 && !showManage && (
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
                    aria-label={t.xlogAppNamePlaceholder}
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
                    disabled={decoding || profileBusy || !profilesLoaded}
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
                      placeholder={
                        editingId ? t.xlogKeepExistingKeyPlaceholder : t.xlogPrivateKeyPlaceholder
                      }
                      aria-label={
                        editingId ? t.xlogKeepExistingKeyPlaceholder : t.xlogPrivateKeyPlaceholder
                      }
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

                {formError && (
                  <div className="xlog-error-inline">{formatBackendError(formError, t)}</div>
                )}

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
                            {p.keyPreview}
                          </span>
                        </div>
                        <div style={{ display: "flex", gap: 2, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="icon-btn"
                            style={{ width: 22, height: 22 }}
                            title={t.xlogEditAppTip}
                            aria-label={t.xlogEditAppTip}
                            disabled={decoding || profileBusy}
                            onClick={() => {
                              setEditingId(p.id);
                              setDraftName(p.name);
                              setDraftKey("");
                              setShowKey(false);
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
                            disabled={decoding || profileBusy}
                            onClick={() => setPendingDeleteProfile(p)}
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

      {pendingDeleteProfile && (
        <ConfirmModal
          title={t.xlogDeleteProfileTitle}
          message={t.xlogDeleteProfileMsg(pendingDeleteProfile.name)}
          confirmLabel={t.removeTip}
          cancelLabel={t.cancel}
          danger
          onCancel={() => setPendingDeleteProfile(null)}
          onConfirm={() => {
            const targetId = pendingDeleteProfile.id;
            setPendingDeleteProfile(null);
            void handleDeleteProfile(targetId);
          }}
        />
      )}
      {confirmCloseOpen && (
        <ConfirmModal
          danger
          title={t.toolWinCloseActiveTitle}
          message={t.toolWinCloseXlogMsg}
          confirmLabel={t.toolWinCloseConfirm}
          cancelLabel={t.cancel}
          onConfirm={() => {
            setConfirmCloseOpen(false);
            void closeXlogWindow();
          }}
          onCancel={() => setConfirmCloseOpen(false)}
        />
      )}
    </ToolWindowShell>
  );
};

export default XlogDecodeApp;
