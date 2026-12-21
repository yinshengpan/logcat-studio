/**
 * @file ADB 工具箱 - 应用管理分区组件
 * 支持本地 APK 安装（-r/-d/-g）、列表直接展示应用名称（从 APK 清单/资源表按语言批量解析并缓存）、
 * 秒开应用详情（应用名/包名/版本/SDK，设备端 grep 单次往返 + 前端缓存）、分组操作及卸载确认。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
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
  processDebugAction,
} from "../../../api/tauri";
import type { AdbPackageInfo, PackageAliases } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import { copyText } from "../../../utils/clipboard";
import { ConfirmModal } from "../ConfirmModal";

export interface AdbAppsSectionProps {
  t: I18nMessages;
  preferZh?: boolean;
  serial: string;
  aliases: PackageAliases;
  droppedApk?: { path: string; nonce: number } | null;
  onConsumeDroppedApk?: () => void;
  onFeedback: (msg: string, isError?: boolean) => void;
  onFilterPackage: (pkg: string) => void;
}

const LABEL_BATCH_SIZE = 12;
const MAX_AUTO_LABEL_ALL = 60;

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
  droppedApk = null,
  onConsumeDroppedApk,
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
  const labelEpochRef = useRef(0);
  const requestedLabelsRef = useRef<Set<string>>(new Set());
  const pkgInfoCacheRef = useRef<Map<string, AdbPackageInfo>>(new Map());

  useEffect(() => {
    serialEpochRef.current += 1;
  }, [serial]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listSeqRef.current += 1;
      labelEpochRef.current += 1;
    };
  }, []);

  // 支持直接将本地 .apk 文件拖入窗口/弹窗自动填入安装输入框，并消费掉以防切 Tab 重复覆盖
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
  const [foregroundPkg, setForegroundPkg] = useState<string | null>(null);
  const [isLoadingList, setIsLoadingList] = useState(false);

  const [selectedPkg, setSelectedPkg] = useState<string>("");
  const [pkgInfo, setPkgInfo] = useState<AdbPackageInfo | null>(null);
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
    if (!serial) return;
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
  }, [serial, includeSystem, onFeedback]);

  // 切换设备时立即清空旧设备瞬态状态（刻意保留 apkPath 与安装选项），避免确认弹窗误指向新设备或按钮永久锁死
  useEffect(() => {
    listSeqRef.current += 1;
    labelEpochRef.current += 1;
    requestedLabelsRef.current.clear();
    setPackages([]);
    setAppLabels({});
    setForegroundPkg(null);
    setSelectedPkg("");
    setPkgInfo(null);
    setConfirmState(null);
    setIsLoadingList(false);
    setIsLoadingInfo(false);
    setIsInstalling(false);
    setBusyAction(null);
  }, [serial]);

  useEffect(() => {
    void loadApps();
  }, [loadApps]);

  // 后台分批解析应用显示名称（按单批派发标记，取消或失败时回滚未完成批次，防止切换选中/搜索导致列表永久卡在包名）
  useEffect(() => {
    if (!serial || packages.length === 0) return;
    const activeSerial = serial;
    const epoch = labelEpochRef.current;
    const q = search.trim().toLowerCase();

    const prioritized: string[] = [];
    const seen = new Set<string>();
    const pushIfNew = (pkg: string | null | undefined) => {
      if (!pkg || seen.has(pkg) || !packages.includes(pkg)) return;
      seen.add(pkg);
      prioritized.push(pkg);
    };

    pushIfNew(selectedPkg);
    pushIfNew(foregroundPkg);
    for (const p of packages) {
      if (matchesMineAlias(p, minePatterns)) pushIfNew(p);
    }
    if (q) {
      for (const p of packages) {
        if (p.toLowerCase().includes(q)) pushIfNew(p);
      }
    }
    const maxTotal = includeSystem ? MAX_AUTO_LABEL_ALL : packages.length;
    for (const p of packages) {
      if (prioritized.length >= maxTotal) break;
      pushIfNew(p);
    }

    const toFetch = prioritized.filter(
      (pkg) => !requestedLabelsRef.current.has(`${activeSerial}:${preferZh}:${pkg}`)
    );
    if (toFetch.length === 0) return;

    let cancelled = false;
    (async () => {
      for (let i = 0; i < toFetch.length; i += LABEL_BATCH_SIZE) {
        if (cancelled || !mountedRef.current || serialRef.current !== activeSerial || labelEpochRef.current !== epoch) {
          return;
        }
        const batch = toFetch.slice(i, i + LABEL_BATCH_SIZE);
        const batchKeys = batch.map((pkg) => `${activeSerial}:${preferZh}:${pkg}`);
        for (const k of batchKeys) {
          requestedLabelsRef.current.add(k);
        }
        try {
          const map = await adbGetAppLabels(activeSerial, batch, preferZh);
          if (!mountedRef.current || serialRef.current !== activeSerial || labelEpochRef.current !== epoch) {
            return;
          }
          // 即使本轮 effect 已被新选中/搜索取消，仍合并已成功返回的本批结果，避免浪费已完成请求
          if (Object.keys(map).length > 0) {
            setAppLabels((prev) => ({ ...prev, ...map }));
          }
          if (cancelled) return;
        } catch {
          for (const k of batchKeys) {
            requestedLabelsRef.current.delete(k);
          }
          if (cancelled) return;
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [serial, packages, foregroundPkg, minePatterns, selectedPkg, search, includeSystem, preferZh]);

  // 加载应用详情（优先命中前端内存缓存实现 0ms 秒开，未命中走后端设备端 grep 单次往返）
  useEffect(() => {
    if (!serial || !selectedPkg) {
      setPkgInfo(null);
      setIsLoadingInfo(false);
      return;
    }
    const cacheKey = `${serial}:${preferZh ? "zh" : "en"}:${selectedPkg}`;
    const cached = pkgInfoCacheRef.current.get(cacheKey);
    if (cached) {
      setPkgInfo(cached);
      setIsLoadingInfo(false);
      return;
    }
    let cancelled = false;
    const activeSerial = serial;
    setIsLoadingInfo(true);
    setPkgInfo(null);
    adbGetPackageInfo(activeSerial, selectedPkg, preferZh)
      .then((info) => {
        pkgInfoCacheRef.current.set(cacheKey, info);
        if (!cancelled && mountedRef.current && serialRef.current === activeSerial) {
          setPkgInfo(info);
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
      const aName = appLabels[a] || a;
      const bName = appLabels[b] || b;
      return aName.localeCompare(bName);
    });
  }, [packages, appLabels, search, foregroundPkg, minePatterns]);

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
      // 安装新版本后使该设备详情与应用名缓存失效以便刷新
      for (const k of Array.from(pkgInfoCacheRef.current.keys())) {
        if (k.startsWith(`${activeSerial}:`)) pkgInfoCacheRef.current.delete(k);
      }
      requestedLabelsRef.current.clear();
      labelEpochRef.current += 1;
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

  const selectedDisplayName =
    (selectedPkg && (appLabels[selectedPkg] || pkgInfo?.appName)) || selectedPkg;

  return (
    <>
      <div className="settings-page-title">{t.adbToolsNavApps}</div>

      {/* APK 安装卡片 */}
      <div className="adb-tools-card">
        <div className="adb-tools-card-title">{t.adbToolsInstallTitle}</div>
        <div style={{ display: "flex", gap: 6 }}>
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
          <button
            type="button"
            className="ij-btn"
            onClick={() => void handleBrowseApk()}
          >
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

      {/* 已安装应用列表（直接展示应用名称） + 选中详情 */}
      <div className="adb-tools-apps-layout">
        <div className="adb-tools-card adb-tools-apps-left">
          <div className="adb-tools-card-header">
            <span className="adb-tools-card-title">
              {t.adbToolsAppsTitle} ({sortedFilteredPackages.length})
            </span>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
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
                  for (const k of Array.from(requestedLabelsRef.current)) {
                    if (k.startsWith(`${serial}:`)) requestedLabelsRef.current.delete(k);
                  }
                  labelEpochRef.current += 1;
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

          <div className="settings-search-wrap">
            <Search size={13} strokeWidth={1.5} className="settings-search-icon" aria-hidden="true" />
            <input
              type="text"
              className="ij-input settings-search-input"
              placeholder={t.adbToolsAppsSearch}
              aria-label={t.adbToolsAppsSearch}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <div className="adb-tools-app-list">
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
                    type="button"
                    aria-current={selectedPkg === pkg ? "true" : undefined}
                    className={`adb-tools-app-item ${selectedPkg === pkg ? "active" : ""}`}
                    onClick={() => setSelectedPkg(pkg)}
                  >
                    <span
                      className={`adb-tools-app-pkg ${resolvedLabel ? "" : "mono"}`}
                      title={resolvedLabel ? `${resolvedLabel} (${pkg})` : pkg}
                    >
                      {resolvedLabel || pkg}
                    </span>
                    <span className="adb-tools-app-badges">
                      {isFg && <span className="adb-tools-badge accent">{t.adbToolsBadgeForeground}</span>}
                      {isMine && <span className="adb-tools-badge">{t.adbToolsBadgeMine}</span>}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div className="adb-tools-card adb-tools-apps-right">
          {!selectedPkg ? (
            <div className="adb-tools-empty">{t.adbToolsAppsSelectHint}</div>
          ) : (
            <>
              <div className="adb-tools-card-header">
                <button
                  type="button"
                  className="adb-tools-kv-copy adb-tools-selected-pkg"
                  style={{ fontWeight: 600 }}
                  title={`${selectedDisplayName} (${selectedPkg})`}
                  onClick={() => void handleCopy(selectedDisplayName)}
                >
                  {selectedDisplayName}
                </button>
                {pkgInfo?.isSystem && (
                  <span className="adb-tools-badge">{t.adbToolsBadgeSystem}</span>
                )}
              </div>

              <div className="adb-tools-kv-grid">
                <span className="adb-tools-kv-label">{t.adbToolsPkgPackageName}</span>
                <button
                  type="button"
                  className="mono adb-tools-kv-copy"
                  title={selectedPkg}
                  onClick={() => void handleCopy(selectedPkg)}
                >
                  {selectedPkg}
                </button>
                <span className="adb-tools-kv-label">{t.adbToolsPkgVersion}</span>
                <button
                  type="button"
                  className="mono adb-tools-kv-copy"
                  title={t.copyContent}
                  onClick={() => {
                    if (!pkgInfo) return;
                    void handleCopy(`${pkgInfo.versionName || "-"} (${pkgInfo.versionCode || "-"})`);
                  }}
                >
                  {isLoadingInfo
                    ? "..."
                    : pkgInfo
                    ? `${pkgInfo.versionName || "-"} (${pkgInfo.versionCode || "-"})`
                    : "-"}
                </button>
                <span className="adb-tools-kv-label">{t.adbToolsPkgSdk}</span>
                <span className="mono adb-tools-kv-val">
                  {isLoadingInfo
                    ? "..."
                    : pkgInfo
                    ? `${pkgInfo.minSdk || "-"} / ${pkgInfo.targetSdk || "-"}`
                    : "-"}
                </span>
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
        </div>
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
              void runAppAction(t.adbToolsActUninstall, async () => {
                await adbUninstallPackage(serial, pkg, false);
                pkgInfoCacheRef.current.delete(`${serial}:zh:${pkg}`);
                pkgInfoCacheRef.current.delete(`${serial}:en:${pkg}`);
                requestedLabelsRef.current.delete(`${serial}:true:${pkg}`);
                requestedLabelsRef.current.delete(`${serial}:false:${pkg}`);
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
    </>
  );
};
