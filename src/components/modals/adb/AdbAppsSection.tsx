/**
 * @file ADB 工具箱 - 应用管理分区组件
 * 采用统一吸顶头部 + 紧凑 APK 安装条 + Master-Detail 左右分栏布局，
 * 支持 `Cmd/Ctrl+F` 聚焦包名搜索、`↑/↓` 切换选中应用、列表秒显包名与按需解析应用名称。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  AppWindow,
  Database,
  Download,
  ExternalLink,
  Filter,
  FolderOpen,
  Play,
  RefreshCw,
  RotateCw,
  Search,
  ShieldCheck,
  ShieldOff,
  Square,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  adbGetAppLabels,
  adbGetPackageInfo,
  adbInstallApk,
  adbListPackages,
  adbOpenAppSettings,
  adbPullApk,
  adbQuickAction,
  adbUninstallPackage,
  getForegroundPackage,
  openStorageWindow,
  processDebugAction,
} from "../../../api/tauri";
import type { AdbPackageInfo, PackageAliases } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import { copyText } from "../../../utils/clipboard";
import { DEFAULT_KEYMAP, matchesShortcut } from "../../../utils/keymap";
import { ConfirmModal } from "../ConfirmModal";

export interface AdbAppsSectionProps {
  t: I18nMessages;
  preferZh?: boolean;
  serial: string;
  aliases: PackageAliases;
  /** 与主窗口同步的查找快捷键（默认 `Mod+F`） */
  findShortcut?: string;
  droppedApk?: { path: string; nonce: number } | null;
  /** 当前是否处于可见激活 Tab（保活挂载下仅激活态响应 Cmd/Ctrl+F） */
  isActive?: boolean;
  onConsumeDroppedApk?: () => void;
  onPackageCountChange?: (count: number | null) => void;
  onFeedback: (msg: string, isError?: boolean) => void;
  onFilterPackage: (pkg: string) => void;
}

function matchesMineAlias(pkg: string, patterns: string[]): boolean {
  return patterns.some((pat) => {
    const clean = pat.trim();
    if (!clean) return false;
    if (clean.endsWith("*")) {
      return pkg.startsWith(clean.slice(0, -1));
    }
    return pkg === clean;
  });
}

export const AdbAppsSection: React.FC<AdbAppsSectionProps> = ({
  t,
  preferZh = true,
  serial,
  aliases,
  findShortcut = DEFAULT_KEYMAP.findInPane,
  droppedApk = null,
  isActive = true,
  onConsumeDroppedApk,
  onPackageCountChange,
  onFeedback,
  onFilterPackage,
}) => {
  const [apkPath, setApkPath] = useState("");
  const mountedRef = useRef(true);
  const serialRef = useRef(serial);
  serialRef.current = serial;
  const serialEpochRef = useRef(0);
  const pickingDialogRef = useRef(false);
  const listSeqRef = useRef(0);
  const labelCacheRef = useRef<Map<string, string | null>>(new Map());
  const pkgInfoCacheRef = useRef<Map<string, AdbPackageInfo>>(new Map());
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    serialEpochRef.current += 1;
  }, [serial]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listSeqRef.current += 1;
    };
  }, []);

  // 支持与主窗口同步的查找快捷键聚焦应用搜索框（忽略 IME 拼词、模态框存在或非激活 Tab）
  useEffect(() => {
    if (!isActive || !findShortcut) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      if (matchesShortcut(e, findShortcut)) {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isActive, findShortcut]);

  // 支持直接将本地 .apk 文件拖入窗口自动填入安装输入框，并消费掉以防切 Tab 重复覆盖
  useEffect(() => {
    if (!droppedApk?.path) return;
    setApkPath(droppedApk.path);
    onConsumeDroppedApk?.();
  }, [droppedApk, onConsumeDroppedApk]);

  const [optReplace, setOptReplace] = useState(true);
  const [optDowngrade, setOptDowngrade] = useState(false);
  const [optGrant, setOptGrant] = useState(false);
  const [isInstalling, setIsInstalling] = useState(false);

  const [includeSystem, setIncludeSystem] = useState(false);
  const [search, setSearch] = useState("");
  const [packages, setPackages] = useState<string[]>([]);
  const [appLabels, setAppLabels] = useState<Record<string, string>>({});
  // 中英文语言热切换时清空已缓存的旧语言应用名，触发当前列表按新语言重新拉取
  useEffect(() => {
    setAppLabels({});
  }, [preferZh]);
  const [foregroundPkg, setForegroundPkg] = useState<string | null>(null);
  const [isLoadingList, setIsLoadingList] = useState(false);

  const [selectedPkg, setSelectedPkg] = useState<string>("");
  const [pkgInfo, setPkgInfo] = useState<AdbPackageInfo | null>(null);
  const [selectedAppName, setSelectedAppName] = useState<string | null>(null);
  const [isLoadingLabel, setIsLoadingLabel] = useState(false);
  const [infoReloadTick, setInfoReloadTick] = useState(0);
  const [isLoadingInfo, setIsLoadingInfo] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [confirmState, setConfirmState] = useState<{
    kind: "uninstall" | "clear_data";
    pkg: string;
  } | null>(null);

  const minePatterns = useMemo(() => aliases.mine ?? [], [aliases]);

  const handleCopy = useCallback(
    async (text: string) => {
      try {
        await copyText(text);
        if (mountedRef.current) onFeedback(t.copiedBtn, false);
      } catch (e) {
        if (mountedRef.current) onFeedback(String(e), true);
      }
    },
    [onFeedback, t.copiedBtn]
  );

  const loadApps = useCallback(async () => {
    if (!serial || serialRef.current !== serial) return;
    const activeSerial = serial;
    const seq = listSeqRef.current + 1;
    listSeqRef.current = seq;
    setIsLoadingList(true);
    try {
      const [list, fg] = await Promise.all([
        adbListPackages(activeSerial, includeSystem),
        getForegroundPackage(activeSerial).catch(() => null),
      ]);
      if (!mountedRef.current || serialRef.current !== activeSerial || listSeqRef.current !== seq) {
        return;
      }
      setPackages(list);
      onPackageCountChange?.(list.length);
      setForegroundPkg(fg);
      setSelectedPkg((prev) =>
        prev && list.includes(prev) ? prev : fg && list.includes(fg) ? fg : list[0] ?? ""
      );
    } catch (e) {
      if (!mountedRef.current || serialRef.current !== activeSerial || listSeqRef.current !== seq) {
        return;
      }
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialRef.current === activeSerial && listSeqRef.current === seq) {
        setIsLoadingList(false);
      }
    }
  }, [serial, includeSystem, onFeedback, onPackageCountChange]);

  // 切换设备时立即清空旧设备瞬态状态（刻意保留 apkPath 与安装选项，不在此处清空父级计数以避免切 Tab 闪烁）
  useEffect(() => {
    listSeqRef.current += 1;
    setPackages([]);
    setAppLabels({});
    setForegroundPkg(null);
    setSelectedPkg("");
    setPkgInfo(null);
    setSelectedAppName(null);
    setConfirmState(null);
    setIsLoadingList(false);
    setIsLoadingInfo(false);
    setIsLoadingLabel(false);
    setIsInstalling(false);
    setBusyAction(null);
  }, [serial]);

  useEffect(() => {
    void loadApps();
  }, [loadApps]);

  // 选中包名后并行加载应用详情与单包应用名称（不触发全量后台扫描）
  useEffect(() => {
    if (!serial || !selectedPkg) {
      setPkgInfo(null);
      setSelectedAppName(null);
      setIsLoadingInfo(false);
      setIsLoadingLabel(false);
      return;
    }
    let cancelled = false;
    const activeSerial = serial;
    const targetPkg = selectedPkg;
    const cacheKey = `${activeSerial}:${preferZh ? "zh" : "en"}:${targetPkg}`;

    const cachedInfo = pkgInfoCacheRef.current.get(cacheKey);
    if (cachedInfo) {
      setPkgInfo(cachedInfo);
      setIsLoadingInfo(false);
    } else {
      setIsLoadingInfo(true);
      setPkgInfo(null);
      adbGetPackageInfo(activeSerial, targetPkg, preferZh)
        .then((info) => {
          if (cancelled || !mountedRef.current || serialRef.current !== activeSerial) return;
          pkgInfoCacheRef.current.set(cacheKey, info);
          setPkgInfo(info);
          if (info.appName) {
            labelCacheRef.current.set(cacheKey, info.appName);
            setSelectedAppName(info.appName);
            setIsLoadingLabel(false);
            setAppLabels((prev) =>
              prev[targetPkg] === info.appName ? prev : { ...prev, [targetPkg]: info.appName }
            );
          }
        })
        .catch((e) => {
          if (!cancelled && mountedRef.current && serialRef.current === activeSerial) {
            setPkgInfo(null);
            onFeedback(String(e), true);
          }
        })
        .finally(() => {
          if (!cancelled && mountedRef.current && serialRef.current === activeSerial) {
            setIsLoadingInfo(false);
          }
        });
    }

    if (labelCacheRef.current.has(cacheKey)) {
      setSelectedAppName(labelCacheRef.current.get(cacheKey) ?? null);
      setIsLoadingLabel(false);
    } else {
      setIsLoadingLabel(true);
      setSelectedAppName(null);
      adbGetAppLabels(activeSerial, [targetPkg], preferZh)
        .then((map) => {
          if (cancelled || !mountedRef.current || serialRef.current !== activeSerial) return;
          const resolved = map[targetPkg]?.trim() || null;
          // 若并行返回的 adbGetPackageInfo 已率先解析出有效名称，禁止被空结果覆盖为 null
          if (!resolved && labelCacheRef.current.get(cacheKey)) {
            return;
          }
          labelCacheRef.current.set(cacheKey, resolved);
          if (resolved) {
            setAppLabels((prev) =>
              prev[targetPkg] === resolved ? prev : { ...prev, [targetPkg]: resolved }
            );
            setSelectedAppName(resolved);
          } else {
            setSelectedAppName((prev) => prev ?? null);
          }
        })
        .catch(() => {
          if (!cancelled && mountedRef.current && serialRef.current === activeSerial) {
            setSelectedAppName((prev) => prev ?? null);
          }
        })
        .finally(() => {
          if (!cancelled && mountedRef.current && serialRef.current === activeSerial) {
            setIsLoadingLabel(false);
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [serial, selectedPkg, preferZh, infoReloadTick, onFeedback]);

  const sortedFilteredPackages = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = q
      ? packages.filter((p) => {
          if (p.toLowerCase().includes(q)) return true;
          const label = appLabels[p];
          return label ? label.toLowerCase().includes(q) : false;
        })
      : packages;
    return [...filtered].sort((a, b) => {
      const aFg = a === foregroundPkg ? 0 : 1;
      const bFg = b === foregroundPkg ? 0 : 1;
      if (aFg !== bFg) return aFg - bFg;
      const aMine = matchesMineAlias(a, minePatterns) ? 0 : 1;
      const bMine = matchesMineAlias(b, minePatterns) ? 0 : 1;
      if (aMine !== bMine) return aMine - bMine;
      return a.localeCompare(b);
    });
  }, [packages, appLabels, search, foregroundPkg, minePatterns]);

  // 键盘上下方向键快速切换选中包名并滚入可视区域
  const stepSelection = useCallback(
    (delta: number) => {
      if (sortedFilteredPackages.length === 0) return;
      const idx = sortedFilteredPackages.indexOf(selectedPkg);
      const nextIdx =
        idx < 0
          ? 0
          : Math.min(sortedFilteredPackages.length - 1, Math.max(0, idx + delta));
      const nextPkg = sortedFilteredPackages[nextIdx];
      setSelectedPkg(nextPkg);
      requestAnimationFrame(() => {
        const el = listScrollRef.current?.querySelector(`[data-pkg="${CSS.escape(nextPkg)}"]`);
        el?.scrollIntoView({ block: "nearest" });
      });
    },
    [sortedFilteredPackages, selectedPkg]
  );

  const handleBrowseApk = async () => {
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      const picked = await openDialog({
        multiple: false,
        title: t.adbToolsInstallTitle,
        filters: [{ name: "Android Package", extensions: ["apk"] }],
      });
      if (mountedRef.current && typeof picked === "string") setApkPath(picked);
    } catch (e) {
      if (mountedRef.current) onFeedback(String(e), true);
    } finally {
      pickingDialogRef.current = false;
    }
  };

  const handleInstall = async () => {
    const target = apkPath.trim();
    if (!target || !serial || isInstalling) return;
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    setIsInstalling(true);
    try {
      await adbInstallApk({
        serial: activeSerial,
        apkPath: target,
        replace: optReplace,
        allowDowngrade: optDowngrade,
        grantPermissions: optGrant,
      });
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      for (const k of Array.from(pkgInfoCacheRef.current.keys())) {
        if (k.startsWith(`${activeSerial}:`)) pkgInfoCacheRef.current.delete(k);
      }
      for (const k of Array.from(labelCacheRef.current.keys())) {
        if (k.startsWith(`${activeSerial}:`)) labelCacheRef.current.delete(k);
      }
      setAppLabels({});
      setInfoReloadTick((n) => n + 1);
      const fileName = target.split(/[\\/]/).pop() || target;
      onFeedback(t.adbToolsInstallOk(fileName), false);
      void loadApps();
    } catch (e) {
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialEpochRef.current === epoch) setIsInstalling(false);
    }
  };

  const runAppAction = async (label: string, task: () => Promise<unknown>) => {
    const epoch = serialEpochRef.current;
    setBusyAction(label);
    try {
      await task();
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(`${t.adbToolsDone}: ${label}`, false);
    } catch (e) {
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialEpochRef.current === epoch) setBusyAction(null);
    }
  };

  const handlePullApk = async () => {
    if (!selectedPkg || !serial || pickingDialogRef.current) return;
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    pickingDialogRef.current = true;
    let dst: string | null = null;
    try {
      dst = await saveDialog({
        title: t.adbToolsPullApkTitle,
        defaultPath: `${selectedPkg}.apk`,
        filters: [{ name: "Android Package", extensions: ["apk"] }],
      });
    } catch (e) {
      if (mountedRef.current && serialEpochRef.current === epoch) onFeedback(String(e), true);
      return;
    } finally {
      pickingDialogRef.current = false;
    }
    if (!dst || !mountedRef.current || serialEpochRef.current !== epoch) return;
    setBusyAction("pull_apk");
    try {
      await adbPullApk(activeSerial, selectedPkg, dst);
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(t.adbToolsPullApkOk(dst), false);
    } catch (e) {
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialEpochRef.current === epoch) setBusyAction(null);
    }
  };

  const resolvedSelectedName =
    selectedAppName || pkgInfo?.appName || (selectedPkg ? appLabels[selectedPkg] || "" : "");

  return (
    <main className="tw-main">
      {/* 吸顶主头部 */}
      <div className="tw-main-header">
        <div className="tw-main-title">
          <AppWindow size={14} strokeWidth={1.6} aria-hidden="true" />
          <span className="tw-main-title-text">{t.adbToolsAppsTitle}</span>
          <span className="tw-main-subtitle">
            {sortedFilteredPackages.length} / {packages.length}
          </span>
        </div>
        <div className="tw-main-actions">
          <div className="ij-segmented" role="radiogroup" aria-label={t.adbToolsAppsTitle}>
            <button
              type="button"
              role="radio"
              aria-checked={!includeSystem}
              className={`ij-segmented-btn ${!includeSystem ? "active" : ""}`}
              style={{ height: 22, fontSize: 11, padding: "0 8px" }}
              onClick={() => setIncludeSystem(false)}
            >
              {t.adbToolsAppsThirdParty}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={includeSystem}
              className={`ij-segmented-btn ${includeSystem ? "active" : ""}`}
              style={{ height: 22, fontSize: 11, padding: "0 8px" }}
              onClick={() => setIncludeSystem(true)}
            >
              {t.adbToolsAppsAll}
            </button>
          </div>
          <button
            type="button"
            className="icon-btn"
            title={t.refresh}
            aria-label={t.refresh}
            disabled={isLoadingList}
            onClick={() => {
              for (const k of Array.from(pkgInfoCacheRef.current.keys())) {
                if (k.startsWith(`${serial}:`)) pkgInfoCacheRef.current.delete(k);
              }
              for (const k of Array.from(labelCacheRef.current.keys())) {
                if (k.startsWith(`${serial}:`)) labelCacheRef.current.delete(k);
              }
              setAppLabels({});
              setInfoReloadTick((n) => n + 1);
              void loadApps();
            }}
          >
            <RefreshCw
              size={13}
              strokeWidth={1.5}
              className={isLoadingList ? "spin-icon" : undefined}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      {/* 紧凑单行 APK 安装条 */}
      <div className="adb-install-bar">
        <div className="adb-install-row">
          <input
            type="text"
            className="ij-input mono"
            style={{ flex: 1, minWidth: 0 }}
            placeholder={t.adbToolsApkPlaceholder}
            aria-label={t.adbToolsInstallTitle}
            value={apkPath}
            onChange={(e) => setApkPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                if (apkPath.trim() && !isInstalling) void handleInstall();
              }
            }}
          />
          <button type="button" className="ij-btn" onClick={() => void handleBrowseApk()}>
            <FolderOpen size={13} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.adbToolsApkBrowse}</span>
          </button>
          <button
            type="button"
            className="ij-btn primary"
            disabled={!apkPath.trim() || isInstalling}
            onClick={() => void handleInstall()}
          >
            <Upload size={13} strokeWidth={1.5} aria-hidden="true" />
            <span>{isInstalling ? t.adbToolsApkInstalling : t.adbToolsApkInstall}</span>
          </button>
        </div>
        <div className="adb-tools-inline-checks">
          <label title={t.adbToolsOptReplaceTip}>
            <input
              type="checkbox"
              checked={optReplace}
              onChange={(e) => setOptReplace(e.target.checked)}
            />
            <span>{t.adbToolsOptReplace}</span>
          </label>
          <label title={t.adbToolsOptDowngradeTip}>
            <input
              type="checkbox"
              checked={optDowngrade}
              onChange={(e) => setOptDowngrade(e.target.checked)}
            />
            <span>{t.adbToolsOptDowngrade}</span>
          </label>
          <label title={t.adbToolsOptGrantTip}>
            <input
              type="checkbox"
              checked={optGrant}
              onChange={(e) => setOptGrant(e.target.checked)}
            />
            <span>{t.adbToolsOptGrant}</span>
          </label>
        </div>
      </div>

      {/* Master-Detail 左右分栏 */}
      <div className="adb-apps-split">
        {/* 左侧：包名搜索与列表 */}
        <section className="adb-apps-list-pane">
          <div className="adb-apps-list-toolbar">
            <div className="tw-search-wrap">
              <Search size={13} strokeWidth={1.5} className="tw-search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                className="ij-input tw-search-input"
                placeholder={t.adbToolsAppsSearch}
                aria-label={t.adbToolsAppsSearch}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    stepSelection(1);
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    stepSelection(-1);
                  } else if (e.key === "Escape" && search) {
                    e.preventDefault();
                    e.stopPropagation();
                    setSearch("");
                  }
                }}
              />
              {search && (
                <button
                  type="button"
                  className="tw-search-clear"
                  title={t.clearSearchTip}
                  aria-label={t.clearSearchTip}
                  onClick={() => {
                    setSearch("");
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          <div
            ref={listScrollRef}
            className="adb-apps-list-scroll"
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                stepSelection(1);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                stepSelection(-1);
              }
            }}
          >
            {sortedFilteredPackages.length === 0 ? (
              <div className="adb-tools-empty">{t.adbToolsAppsEmpty}</div>
            ) : (
              sortedFilteredPackages.map((pkg) => {
                const isFg = pkg === foregroundPkg;
                const isMine = matchesMineAlias(pkg, minePatterns);
                const resolvedLabel = appLabels[pkg];
                return (
                  <button
                    key={pkg}
                    data-pkg={pkg}
                    type="button"
                    aria-current={selectedPkg === pkg ? "true" : undefined}
                    className={`adb-tools-app-item ${selectedPkg === pkg ? "active" : ""}`}
                    onClick={() => setSelectedPkg(pkg)}
                  >
                    <span
                      className="adb-tools-app-pkg mono"
                      title={resolvedLabel ? `${pkg} (${resolvedLabel})` : pkg}
                    >
                      {pkg}
                    </span>
                    <span className="adb-tools-app-badges">
                      {isFg && (
                        <span className="adb-tools-badge accent">{t.adbToolsBadgeForeground}</span>
                      )}
                      {isMine && <span className="adb-tools-badge">{t.adbToolsBadgeMine}</span>}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* 右侧：应用名称、元信息与分组操作 */}
        <section className="adb-apps-detail-pane">
          {!selectedPkg ? (
            <div className="adb-tools-empty">{t.adbToolsAppsSelectHint}</div>
          ) : (
            <>
              <div className="adb-app-detail-head">
                {resolvedSelectedName || isLoadingLabel ? (
                  <>
                    <div className="adb-app-detail-title-row">
                      <button
                        type="button"
                        className="adb-app-detail-name"
                        title={resolvedSelectedName || undefined}
                        disabled={!resolvedSelectedName}
                        onClick={() => {
                          if (resolvedSelectedName) void handleCopy(resolvedSelectedName);
                        }}
                      >
                        {isLoadingLabel && !resolvedSelectedName ? "..." : resolvedSelectedName}
                      </button>
                      {pkgInfo?.isSystem && (
                        <span className="adb-tools-badge">{t.adbToolsBadgeSystem}</span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="mono adb-tools-kv-copy"
                      style={{ fontSize: 11.5, color: "var(--text-secondary)" }}
                      title={selectedPkg}
                      onClick={() => void handleCopy(selectedPkg)}
                    >
                      {selectedPkg}
                    </button>
                  </>
                ) : (
                  <div className="adb-app-detail-title-row">
                    <button
                      type="button"
                      className="adb-app-detail-name mono"
                      title={selectedPkg}
                      onClick={() => void handleCopy(selectedPkg)}
                    >
                      {selectedPkg}
                    </button>
                    {pkgInfo?.isSystem && (
                      <span className="adb-tools-badge">{t.adbToolsBadgeSystem}</span>
                    )}
                  </div>
                )}
                <div className="adb-app-meta-pills">
                  <button
                    type="button"
                    className="tw-badge mono"
                    style={{ cursor: pkgInfo ? "pointer" : "default" }}
                    disabled={!pkgInfo}
                    title={t.copyContent}
                    onClick={() => {
                      if (!pkgInfo) return;
                      void handleCopy(
                        `${pkgInfo.versionName || "-"} (${pkgInfo.versionCode || "-"})`
                      );
                    }}
                  >
                    {t.adbToolsPkgVersion}:{" "}
                    {isLoadingInfo
                      ? "..."
                      : pkgInfo
                        ? `${pkgInfo.versionName || "-"} (${pkgInfo.versionCode || "-"})`
                        : "-"}
                  </button>
                  <span className="tw-badge mono">
                    SDK:{" "}
                    {isLoadingInfo
                      ? "..."
                      : pkgInfo
                        ? `${pkgInfo.minSdk || "-"} / ${pkgInfo.targetSdk || "-"}`
                        : "-"}
                  </span>
                </div>
              </div>

              <div className="adb-tools-action-group">
                <span className="adb-tools-group-label">{t.adbToolsGroupRun}</span>
                <div className="adb-tools-action-grid">
                  <button
                    type="button"
                    className="ij-btn primary"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAppAction(t.adbToolsActLaunch, () =>
                        adbQuickAction(serial, "launch_app", selectedPkg)
                      )
                    }
                  >
                    <Play size={12} strokeWidth={1.6} aria-hidden="true" />
                    <span>{t.adbToolsActLaunch}</span>
                  </button>
                  <button
                    type="button"
                    className="ij-btn"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAppAction(t.adbToolsActRestart, () =>
                        processDebugAction({
                          serial,
                          action: "restart",
                          packageName: selectedPkg,
                        })
                      )
                    }
                  >
                    <RotateCw size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.adbToolsActRestart}</span>
                  </button>
                  <button
                    type="button"
                    className="ij-btn"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAppAction(t.adbToolsActForceStop, () =>
                        processDebugAction({
                          serial,
                          action: "force_stop",
                          packageName: selectedPkg,
                        })
                      )
                    }
                  >
                    <Square size={11} strokeWidth={1.6} aria-hidden="true" />
                    <span>{t.adbToolsActForceStop}</span>
                  </button>
                  <button
                    type="button"
                    className="ij-btn"
                    onClick={() => onFilterPackage(selectedPkg)}
                  >
                    <Filter size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.adbToolsActFilterLogcat}</span>
                  </button>
                  <button
                    type="button"
                    className="ij-btn"
                    onClick={() => {
                      void openStorageWindow({ serial, packageName: selectedPkg }).catch((e) => {
                        if (mountedRef.current) onFeedback(String(e), true);
                      });
                    }}
                  >
                    <Database size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.adbToolsActInspectStorage}</span>
                  </button>
                </div>
              </div>

              <div className="adb-tools-action-group">
                <span className="adb-tools-group-label">{t.adbToolsGroupDebug}</span>
                <div className="adb-tools-action-grid">
                  <button
                    type="button"
                    className="ij-btn"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAppAction(t.adbToolsActAppSettings, () =>
                        adbOpenAppSettings(serial, selectedPkg)
                      )
                    }
                  >
                    <ExternalLink size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.adbToolsActAppSettings}</span>
                  </button>
                  <button
                    type="button"
                    className="ij-btn"
                    disabled={busyAction !== null}
                    onClick={() => void handlePullApk()}
                  >
                    <Download size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.adbToolsActPullApk}</span>
                  </button>
                  <button
                    type="button"
                    className="ij-btn"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAppAction(t.adbToolsActGrantPerms, () =>
                        processDebugAction({
                          serial,
                          action: "grant_permissions",
                          packageName: selectedPkg,
                        })
                      )
                    }
                  >
                    <ShieldCheck size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.adbToolsActGrantPerms}</span>
                  </button>
                  <button
                    type="button"
                    className="ij-btn"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAppAction(t.adbToolsActRevokePerms, () =>
                        processDebugAction({
                          serial,
                          action: "revoke_permissions",
                          packageName: selectedPkg,
                        })
                      )
                    }
                  >
                    <ShieldOff size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.adbToolsActRevokePerms}</span>
                  </button>
                </div>
              </div>

              <div className="adb-tools-action-group adb-tools-danger-group">
                <span className="adb-tools-group-label">{t.adbToolsGroupDanger}</span>
                <div className="adb-tools-action-grid">
                  <button
                    type="button"
                    className="ij-btn"
                    disabled={busyAction !== null}
                    onClick={() => setConfirmState({ kind: "clear_data", pkg: selectedPkg })}
                  >
                    {t.adbToolsActClearData}
                  </button>
                  <button
                    type="button"
                    className="ij-btn danger"
                    disabled={busyAction !== null}
                    onClick={() => setConfirmState({ kind: "uninstall", pkg: selectedPkg })}
                  >
                    <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                    <span>{t.adbToolsActUninstall}</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </section>
      </div>

      {confirmState && (
        <ConfirmModal
          title={
            confirmState.kind === "uninstall"
              ? t.adbToolsUninstallTitle
              : t.adbToolsActClearData
          }
          message={
            confirmState.kind === "uninstall"
              ? t.adbToolsUninstallMsg(confirmState.pkg)
              : t.adbToolsClearDataMsg(confirmState.pkg)
          }
          confirmLabel={
            confirmState.kind === "uninstall"
              ? t.adbToolsActUninstall
              : t.adbToolsActClearData
          }
          cancelLabel={t.cancel}
          danger
          onCancel={() => setConfirmState(null)}
          onConfirm={() => {
            const { kind, pkg } = confirmState;
            setConfirmState(null);
            if (kind === "uninstall") {
              const activeSerial = serial;
              const epoch = serialEpochRef.current;
              void runAppAction(t.adbToolsActUninstall, async () => {
                await adbUninstallPackage(activeSerial, pkg, false);
                pkgInfoCacheRef.current.delete(`${activeSerial}:zh:${pkg}`);
                pkgInfoCacheRef.current.delete(`${activeSerial}:en:${pkg}`);
                labelCacheRef.current.delete(`${activeSerial}:zh:${pkg}`);
                labelCacheRef.current.delete(`${activeSerial}:en:${pkg}`);
                if (!mountedRef.current || serialEpochRef.current !== epoch) return;
                setAppLabels((prev) => {
                  if (!(pkg in prev)) return prev;
                  const next = { ...prev };
                  delete next[pkg];
                  return next;
                });
                await loadApps();
              });
            } else {
              void runAppAction(t.adbToolsActClearData, () =>
                processDebugAction({
                  serial,
                  action: "clear_data",
                  packageName: pkg,
                })
              );
            }
          }}
        />
      )}
    </main>
  );
};
