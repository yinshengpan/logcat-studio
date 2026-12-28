/**
 * @file ADB 工具箱 - 应用管理分区组件
 * 采用统一吸顶头部 + 紧凑 APK 安装条（含 `-t` testOnly 选项）+ Master-Detail 左右分栏布局，
 * 左侧接入 `@tanstack/react-virtual` 虚拟滚动与防抖可视区批量应用名预取，支持 `Cmd/Ctrl+F` 搜索、`↑/↓` 切换，
 * 右侧复用 `AdbAppDetailPane` 展示应用元信息与分组调试操作。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { AppWindow, FolderOpen, RefreshCw, Search, Upload, X } from "lucide-react";
import {
  adbGetAppLabels,
  adbGetPackageInfo,
  adbGetPackageTimestamps,
  adbInstallApk,
  adbListPackages,
  adbOpenAppSettings,
  adbPullApk,
  adbQuickAction,
  adbUninstallPackage,
  getForegroundPackage,
  openApkInspectorWindow,
  openStorageWindow,
  processDebugAction,
} from "../../../api/tauri";
import type { AdbPackageInfo, AdbPackageTimestamps, PackageAliases } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import { copyText } from "../../../utils/clipboard";
import { DEFAULT_KEYMAP, matchesShortcut } from "../../../utils/keymap";
import { ConfirmModal } from "../ConfirmModal";
import { AdbAppDetailPane } from "./AdbAppDetailPane";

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

type AppSortMode = "default" | "updated" | "installed";

/** 将 `YYYY-MM-DD HH:mm:ss` 压缩为适合列表右侧展示的短时间（当年 `MM-DD HH:mm`，往年 `YYYY-MM-DD`）。 */
function formatCompactAppTime(raw: string, currentYear: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 16 && trimmed.startsWith(currentYear)) {
    return trimmed.slice(5, 16);
  }
  if (trimmed.length >= 10) {
    return trimmed.slice(0, 10);
  }
  return trimmed;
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
  const labelEpochRef = useRef(0);
  const loadedAppsKeyRef = useRef("");
  const labelCacheRef = useRef<Map<string, string | null>>(new Map());
  const inFlightLabelsRef = useRef<Set<string>>(new Set());
  const pkgInfoCacheRef = useRef<Map<string, AdbPackageInfo>>(new Map());
  const pkgTimestampsCacheRef = useRef<Map<string, Record<string, AdbPackageTimestamps>>>(
    new Map()
  );
  const tsSeqRef = useRef(0);
  const preferZhRef = useRef(preferZh);
  preferZhRef.current = preferZh;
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
  const [optTestOnly, setOptTestOnly] = useState(true);
  const [isInstalling, setIsInstalling] = useState(false);

  const [includeSystem, setIncludeSystem] = useState(false);
  const [sortMode, setSortMode] = useState<AppSortMode>("default");
  const [search, setSearch] = useState("");
  const [packages, setPackages] = useState<string[]>([]);
  const [pkgTimestamps, setPkgTimestamps] = useState<Record<string, AdbPackageTimestamps>>({});
  const [appLabels, setAppLabels] = useState<Record<string, string>>({});
  const [prefetchTick, setPrefetchTick] = useState(0);

  // 从内存缓存中按设备与语言回填已解析的应用名称，避免切设备（A→B→A）或切语言（zh→en→zh）后列表名永久消失
  const hydrateLabelsFromCache = useCallback((targetSerial: string, targetPreferZh: boolean) => {
    const prefix = `${targetSerial}:${targetPreferZh ? "zh" : "en"}:`;
    const hydrated: Record<string, string> = {};
    for (const [key, val] of labelCacheRef.current.entries()) {
      if (key.startsWith(prefix) && val) {
        hydrated[key.slice(prefix.length)] = val;
      }
    }
    return hydrated;
  }, []);

  // 统一提交批量或单包解析结果至内存缓存与视图状态，禁止用空结果覆盖已命中的正缓存
  const commitResolvedLabels = useCallback(
    (
      targetSerial: string,
      targetPreferZh: boolean,
      pkgs: string[],
      map: Record<string, string>
    ) => {
      const langKey = targetPreferZh ? "zh" : "en";
      const updates: Record<string, string> = {};
      let hasNewLabel = false;
      for (const pkg of pkgs) {
        const cacheKey = `${targetSerial}:${langKey}:${pkg}`;
        const resolved = map[pkg]?.trim() || null;
        if (!resolved && labelCacheRef.current.get(cacheKey)) {
          continue;
        }
        labelCacheRef.current.set(cacheKey, resolved);
        if (resolved) {
          updates[pkg] = resolved;
          hasNewLabel = true;
        }
      }
      if (hasNewLabel) {
        setAppLabels((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const [pkg, label] of Object.entries(updates)) {
            if (next[pkg] !== label) {
              next[pkg] = label;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      return updates;
    },
    []
  );

  // 设备或语言切换时递增标签世代号、清理进行中集合并从缓存回填对应语言/设备的已知应用名
  useEffect(() => {
    labelEpochRef.current += 1;
    inFlightLabelsRef.current.clear();
    setAppLabels(serial ? hydrateLabelsFromCache(serial, preferZh) : {});
  }, [serial, preferZh, hydrateLabelsFromCache]);
  const [foregroundPkg, setForegroundPkg] = useState<string | null>(null);
  const [isLoadingList, setIsLoadingList] = useState(false);

  const [selectedPkg, setSelectedPkg] = useState<string>("");
  const selectedPkgRef = useRef(selectedPkg);
  selectedPkgRef.current = selectedPkg;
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
  const [confirmOptionChecked, setConfirmOptionChecked] = useState(false);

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

  const loadTimestamps = useCallback(async (targetSerial: string, force = false) => {
    if (!targetSerial) return;
    const cached = !force ? pkgTimestampsCacheRef.current.get(targetSerial) : undefined;
    if (cached) {
      if (mountedRef.current && serialRef.current === targetSerial) {
        setPkgTimestamps(cached);
      }
      return;
    }
    const seq = tsSeqRef.current + 1;
    tsSeqRef.current = seq;
    try {
      const map = await adbGetPackageTimestamps(targetSerial);
      if (!mountedRef.current || serialRef.current !== targetSerial || tsSeqRef.current !== seq) {
        return;
      }
      pkgTimestampsCacheRef.current.set(targetSerial, map);
      setPkgTimestamps(map);
    } catch {
      // 时间戳为增强信息，失败时静默降级不阻断主列表
    }
  }, []);

  const loadApps = useCallback(
    async (forceTimestamps = false) => {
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
        loadedAppsKeyRef.current = `${activeSerial}:${includeSystem}`;
        onPackageCountChange?.(list.length);
        setForegroundPkg(fg);
        setSelectedPkg((prev) =>
          prev && list.includes(prev) ? prev : fg && list.includes(fg) ? fg : list[0] ?? ""
        );
        void loadTimestamps(activeSerial, forceTimestamps);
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
    },
    [serial, includeSystem, onFeedback, onPackageCountChange, loadTimestamps]
  );

  // 切换设备时立即清空旧设备瞬态状态（刻意保留 apkPath 与安装选项，不在此处清空父级计数以避免切 Tab 闪烁）
  useEffect(() => {
    listSeqRef.current += 1;
    tsSeqRef.current += 1;
    loadedAppsKeyRef.current = "";
    setPackages([]);
    setPkgTimestamps(serial ? pkgTimestampsCacheRef.current.get(serial) ?? {} : {});
    setForegroundPkg(null);
    setSelectedPkg("");
    setPkgInfo(null);
    setSelectedAppName(null);
    setConfirmState(null);
    setConfirmOptionChecked(false);
    setIsLoadingList(false);
    setIsLoadingInfo(false);
    setIsLoadingLabel(false);
    setIsInstalling(false);
    setBusyAction(null);
  }, [serial]);

  // 仅当应用管理 Tab 处于激活态且当前设备/过滤模式尚未加载时拉取应用列表
  useEffect(() => {
    if (!isActive || !serial) return;
    const key = `${serial}:${includeSystem}`;
    if (loadedAppsKeyRef.current === key) return;
    void loadApps();
  }, [isActive, serial, includeSystem, loadApps]);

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
    const activePreferZh = preferZh;
    const labelEpoch = labelEpochRef.current;
    selectedPkgRef.current = targetPkg;
    const cacheKey = `${activeSerial}:${activePreferZh ? "zh" : "en"}:${targetPkg}`;
    const isEpochValid = () =>
      mountedRef.current &&
      serialRef.current === activeSerial &&
      labelEpochRef.current === labelEpoch;
    const isStale = () => cancelled || !isEpochValid();

    const cachedInfo = pkgInfoCacheRef.current.get(cacheKey);
    if (cachedInfo) {
      setPkgInfo(cachedInfo);
      setIsLoadingInfo(false);
    } else {
      setIsLoadingInfo(true);
      setPkgInfo(null);
      adbGetPackageInfo(activeSerial, targetPkg, activePreferZh)
        .then((info) => {
          if (isStale()) return;
          pkgInfoCacheRef.current.set(cacheKey, info);
          setPkgInfo(info);
          if (info.appName) {
            commitResolvedLabels(activeSerial, activePreferZh, [targetPkg], {
              [targetPkg]: info.appName,
            });
            setSelectedAppName(info.appName);
            setIsLoadingLabel(false);
          }
        })
        .catch((e) => {
          if (!isStale()) {
            setPkgInfo(null);
            onFeedback(String(e), true);
          }
        })
        .finally(() => {
          if (!isStale()) {
            setIsLoadingInfo(false);
          }
        });
    }

    if (labelCacheRef.current.has(cacheKey)) {
      setSelectedAppName(labelCacheRef.current.get(cacheKey) ?? null);
      setIsLoadingLabel(false);
    } else if (inFlightLabelsRef.current.has(cacheKey)) {
      setSelectedAppName(null);
      setIsLoadingLabel(true);
    } else {
      setIsLoadingLabel(true);
      setSelectedAppName(null);
      inFlightLabelsRef.current.add(cacheKey);
      adbGetAppLabels(activeSerial, [targetPkg], activePreferZh)
        .then((map) => {
          // 缓存有效性仅依赖设备/语言世代号，避免 StrictMode 或快速 A→B→A 清理打断在途去重结果回填
          if (!isEpochValid()) return;
          const updates = commitResolvedLabels(activeSerial, activePreferZh, [targetPkg], map);
          if (selectedPkgRef.current !== targetPkg) return;
          const resolved = updates[targetPkg];
          if (resolved) {
            setSelectedAppName(resolved);
          } else {
            setSelectedAppName((prev) => prev ?? labelCacheRef.current.get(cacheKey) ?? null);
          }
        })
        .catch(() => {
          if (isEpochValid() && selectedPkgRef.current === targetPkg) {
            setSelectedAppName((prev) => prev ?? null);
          }
        })
        .finally(() => {
          if (labelEpochRef.current === labelEpoch) {
            inFlightLabelsRef.current.delete(cacheKey);
          }
          if (isEpochValid() && selectedPkgRef.current === targetPkg) {
            setIsLoadingLabel(false);
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [serial, selectedPkg, preferZh, infoReloadTick, onFeedback, commitResolvedLabels]);

  // 仅在存在搜索词时将 appLabels 纳入依赖，避免空搜索时每次批量回包重建数组打断预取防抖定时器
  const searchLower = search.trim().toLowerCase();
  const activeSearchLabels = searchLower ? appLabels : null;
  const activeSortTimestamps = sortMode === "default" ? null : pkgTimestamps;
  const currentYear = useMemo(() => String(new Date().getFullYear()), []);

  const sortedFilteredPackages = useMemo(() => {
    const filtered = searchLower
      ? packages.filter((p) => {
          if (p.toLowerCase().includes(searchLower)) return true;
          const label = activeSearchLabels?.[p];
          return label ? label.toLowerCase().includes(searchLower) : false;
        })
      : packages;
    return [...filtered].sort((a, b) => {
      if (activeSortTimestamps) {
        const aTime =
          sortMode === "updated"
            ? activeSortTimestamps[a]?.lastUpdateTime || ""
            : activeSortTimestamps[a]?.firstInstallTime || "";
        const bTime =
          sortMode === "updated"
            ? activeSortTimestamps[b]?.lastUpdateTime || ""
            : activeSortTimestamps[b]?.firstInstallTime || "";
        if (aTime !== bTime) {
          if (!aTime) return 1;
          if (!bTime) return -1;
          return bTime.localeCompare(aTime);
        }
      }
      const aFg = a === foregroundPkg ? 0 : 1;
      const bFg = b === foregroundPkg ? 0 : 1;
      if (aFg !== bFg) return aFg - bFg;
      const aMine = matchesMineAlias(a, minePatterns) ? 0 : 1;
      const bMine = matchesMineAlias(b, minePatterns) ? 0 : 1;
      if (aMine !== bMine) return aMine - bMine;
      return a.localeCompare(b);
    });
  }, [
    packages,
    activeSearchLabels,
    searchLower,
    sortMode,
    activeSortTimestamps,
    foregroundPkg,
    minePatterns,
  ]);

  const rowVirtualizer = useVirtualizer({
    count: sortedFilteredPackages.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => 30,
    overscan: 8,
  });

  const virtualItems = rowVirtualizer.getVirtualItems();
  const visibleStartIdx = virtualItems[0]?.index ?? 0;
  const visibleEndIdx = virtualItems[virtualItems.length - 1]?.index ?? -1;

  // 防抖批量预取可视区未缓存的应用名称（单批最多 32 个与后端上限对齐；若仍有剩余未缓存行则自动续批）
  useEffect(() => {
    if (!isActive || !serial || visibleEndIdx < visibleStartIdx) return;
    const activeSerial = serial;
    const activePreferZh = preferZh;
    const epoch = serialEpochRef.current;
    const labelEpoch = labelEpochRef.current;
    const langKey = activePreferZh ? "zh" : "en";
    const timer = window.setTimeout(() => {
      if (
        !mountedRef.current ||
        serialEpochRef.current !== epoch ||
        labelEpochRef.current !== labelEpoch ||
        preferZhRef.current !== activePreferZh
      ) {
        return;
      }
      const batch: string[] = [];
      let hasMoreUncached = false;
      for (let i = visibleStartIdx; i <= visibleEndIdx; i += 1) {
        const pkg = sortedFilteredPackages[i];
        if (!pkg) continue;
        const cacheKey = `${activeSerial}:${langKey}:${pkg}`;
        if (labelCacheRef.current.has(cacheKey) || inFlightLabelsRef.current.has(cacheKey)) {
          continue;
        }
        if (batch.length < 32) {
          inFlightLabelsRef.current.add(cacheKey);
          batch.push(pkg);
        } else {
          hasMoreUncached = true;
          break;
        }
      }
      if (batch.length === 0) return;

      adbGetAppLabels(activeSerial, batch, activePreferZh)
        .then((map) => {
          if (
            !mountedRef.current ||
            serialEpochRef.current !== epoch ||
            labelEpochRef.current !== labelEpoch ||
            preferZhRef.current !== activePreferZh
          ) {
            return;
          }
          const updates = commitResolvedLabels(activeSerial, activePreferZh, batch, map);
          const curPkg = selectedPkgRef.current;
          if (curPkg && batch.includes(curPkg)) {
            const curKey = `${activeSerial}:${langKey}:${curPkg}`;
            setSelectedAppName(updates[curPkg] ?? labelCacheRef.current.get(curKey) ?? null);
          }
        })
        .catch(() => {
          // 忽略可视区预取失败，避免干扰主操作
        })
        .finally(() => {
          if (labelEpochRef.current === labelEpoch) {
            for (const pkg of batch) {
              inFlightLabelsRef.current.delete(`${activeSerial}:${langKey}:${pkg}`);
            }
          }
          const stillCurrent =
            mountedRef.current &&
            serialEpochRef.current === epoch &&
            labelEpochRef.current === labelEpoch &&
            preferZhRef.current === activePreferZh;
          if (stillCurrent && selectedPkgRef.current && batch.includes(selectedPkgRef.current)) {
            setIsLoadingLabel(false);
          }
          if (hasMoreUncached && stillCurrent) {
            setPrefetchTick((n) => n + 1);
          }
        });
    }, 150);

    return () => window.clearTimeout(timer);
  }, [
    isActive,
    serial,
    preferZh,
    visibleStartIdx,
    visibleEndIdx,
    sortedFilteredPackages,
    prefetchTick,
    commitResolvedLabels,
  ]);

  // 键盘上下方向键快速切换选中包名并通过虚拟滚动定位至可视区域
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
      rowVirtualizer.scrollToIndex(nextIdx, { align: "auto" });
    },
    [sortedFilteredPackages, selectedPkg, rowVirtualizer]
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
        allowTestOnly: optTestOnly,
      });
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      for (const k of Array.from(pkgInfoCacheRef.current.keys())) {
        if (k.startsWith(`${activeSerial}:`)) pkgInfoCacheRef.current.delete(k);
      }
      for (const k of Array.from(labelCacheRef.current.keys())) {
        if (k.startsWith(`${activeSerial}:`)) labelCacheRef.current.delete(k);
      }
      labelEpochRef.current += 1;
      inFlightLabelsRef.current.clear();
      pkgTimestampsCacheRef.current.delete(activeSerial);
      setAppLabels({});
      setInfoReloadTick((n) => n + 1);
      const fileName = target.split(/[\\/]/).pop() || target;
      onFeedback(t.adbToolsInstallOk(fileName), false);
      void loadApps(true);
    } catch (e) {
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialEpochRef.current === epoch) setIsInstalling(false);
    }
  };

  const runAppAction = async <T,>(
    label: string,
    task: () => Promise<T>,
    formatSuccess?: (res: T) => string
  ) => {
    const epoch = serialEpochRef.current;
    setBusyAction(label);
    try {
      const res = await task();
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(formatSuccess ? formatSuccess(res) : `${t.adbToolsDone}: ${label}`, false);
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
    let dst: string | null;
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
              labelEpochRef.current += 1;
              inFlightLabelsRef.current.clear();
              pkgTimestampsCacheRef.current.delete(serial);
              setAppLabels({});
              setInfoReloadTick((n) => n + 1);
              void loadApps(true);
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
          <label title={t.adbToolsOptTestOnlyTip}>
            <input
              type="checkbox"
              checked={optTestOnly}
              onChange={(e) => setOptTestOnly(e.target.checked)}
            />
            <span>{t.adbToolsOptTestOnly}</span>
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
            <div className="adb-apps-sort-row">
              <span className="adb-apps-sort-label">{t.adbToolsAppsSortLabel}</span>
              <div className="ij-segmented" role="radiogroup" aria-label={t.adbToolsAppsSortLabel}>
                {(
                  [
                    { id: "default", label: t.adbToolsAppsSortDefault },
                    { id: "updated", label: t.adbToolsAppsSortUpdated },
                    { id: "installed", label: t.adbToolsAppsSortInstalled },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={sortMode === opt.id}
                    className={`ij-segmented-btn ${sortMode === opt.id ? "active" : ""}`}
                    style={{ height: 20, fontSize: 10.5, padding: "0 7px" }}
                    onClick={() => setSortMode(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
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
              <div
                style={{
                  height: `${rowVirtualizer.getTotalSize()}px`,
                  width: "100%",
                  position: "relative",
                  flexShrink: 0,
                }}
              >
                {virtualItems.map((vItem) => {
                  const pkg = sortedFilteredPackages[vItem.index];
                  if (!pkg) return null;
                  const isFg = pkg === foregroundPkg;
                  const isMine = matchesMineAlias(pkg, minePatterns);
                  const resolvedLabel = appLabels[pkg];
                  const ts = pkgTimestamps[pkg];
                  const sortRawTime =
                    sortMode === "updated"
                      ? ts?.lastUpdateTime || ""
                      : sortMode === "installed"
                        ? ts?.firstInstallTime || ""
                        : "";
                  const compactTime = sortRawTime
                    ? formatCompactAppTime(sortRawTime, currentYear)
                    : "";
                  const titleParts = [resolvedLabel ? `${pkg} (${resolvedLabel})` : pkg];
                  if (ts?.firstInstallTime) {
                    titleParts.push(`${t.adbToolsPkgFirstInstall}: ${ts.firstInstallTime}`);
                  }
                  if (ts?.lastUpdateTime) {
                    titleParts.push(`${t.adbToolsPkgLastUpdate}: ${ts.lastUpdateTime}`);
                  }
                  return (
                    <button
                      key={pkg}
                      data-pkg={pkg}
                      type="button"
                      aria-current={selectedPkg === pkg ? "true" : undefined}
                      className={`adb-tools-app-item ${selectedPkg === pkg ? "active" : ""}`}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        height: "28px",
                        transform: `translateY(${vItem.start}px)`,
                      }}
                      onClick={() => setSelectedPkg(pkg)}
                    >
                      <span className="adb-tools-app-main" title={titleParts.join("\n")}>
                        <span className="adb-tools-app-pkg mono">{pkg}</span>
                        {resolvedLabel && (
                          <span className="adb-tools-app-label">{resolvedLabel}</span>
                        )}
                      </span>
                      <span className="adb-tools-app-badges">
                        {compactTime && (
                          <span className="adb-tools-app-time mono">{compactTime}</span>
                        )}
                        {isFg && (
                          <span className="adb-tools-badge accent">
                            {t.adbToolsBadgeForeground}
                          </span>
                        )}
                        {isMine && <span className="adb-tools-badge">{t.adbToolsBadgeMine}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* 右侧：应用名称、元信息与分组操作 */}
        <AdbAppDetailPane
          t={t}
          selectedPkg={selectedPkg}
          resolvedSelectedName={resolvedSelectedName}
          isLoadingLabel={isLoadingLabel}
          isLoadingInfo={isLoadingInfo}
          pkgInfo={pkgInfo}
          pkgTimestamps={selectedPkg ? pkgTimestamps[selectedPkg] ?? null : null}
          busyAction={busyAction}
          onCopy={(text) => void handleCopy(text)}
          onLaunch={(pkg) =>
            void runAppAction(t.adbToolsActLaunch, () => adbQuickAction(serial, "launch_app", pkg))
          }
          onRestart={(pkg) =>
            void runAppAction(t.adbToolsActRestart, () =>
              processDebugAction({ serial, action: "restart", packageName: pkg })
            )
          }
          onForceStop={(pkg) =>
            void runAppAction(t.adbToolsActForceStop, () =>
              processDebugAction({ serial, action: "force_stop", packageName: pkg })
            )
          }
          onFilterPackage={onFilterPackage}
          onInspectStorage={(pkg) => {
            void openStorageWindow({ serial, packageName: pkg }).catch((e) => {
              if (mountedRef.current) onFeedback(String(e), true);
            });
          }}
          onInspectApk={(pkg) => {
            void openApkInspectorWindow({ serial, packageName: pkg }).catch((e) => {
              if (mountedRef.current) onFeedback(String(e), true);
            });
          }}
          onOpenAppSettings={(pkg) =>
            void runAppAction(t.adbToolsActAppSettings, () => adbOpenAppSettings(serial, pkg))
          }
          onPullApk={() => void handlePullApk()}
          onGrantPerms={(pkg) =>
            void runAppAction(
              t.adbToolsActGrantPerms,
              () => processDebugAction({ serial, action: "grant_permissions", packageName: pkg }),
              (res) => t.adbToolsPermsGranted(Number.parseInt(res, 10) || 0)
            )
          }
          onRevokePerms={(pkg) =>
            void runAppAction(
              t.adbToolsActRevokePerms,
              () => processDebugAction({ serial, action: "revoke_permissions", packageName: pkg }),
              (res) => t.adbToolsPermsRevoked(Number.parseInt(res, 10) || 0)
            )
          }
          onRequestClearData={(pkg) => {
            setConfirmOptionChecked(false);
            setConfirmState({ kind: "clear_data", pkg });
          }}
          onRequestUninstall={(pkg) => {
            setConfirmOptionChecked(false);
            setConfirmState({ kind: "uninstall", pkg });
          }}
        />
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
          checkbox={{
            label:
              confirmState.kind === "uninstall"
                ? t.adbToolsUninstallKeepData
                : t.adbToolsClearDataRestartOpt,
            checked: confirmOptionChecked,
            onChange: setConfirmOptionChecked,
          }}
          danger
          onCancel={() => setConfirmState(null)}
          onConfirm={() => {
            const { kind, pkg } = confirmState;
            const optionEnabled = confirmOptionChecked;
            setConfirmState(null);
            if (kind === "uninstall") {
              const activeSerial = serial;
              const epoch = serialEpochRef.current;
              void runAppAction(t.adbToolsActUninstall, async () => {
                await adbUninstallPackage(activeSerial, pkg, optionEnabled);
                pkgInfoCacheRef.current.delete(`${activeSerial}:zh:${pkg}`);
                pkgInfoCacheRef.current.delete(`${activeSerial}:en:${pkg}`);
                labelCacheRef.current.delete(`${activeSerial}:zh:${pkg}`);
                labelCacheRef.current.delete(`${activeSerial}:en:${pkg}`);
                pkgTimestampsCacheRef.current.delete(activeSerial);
                if (!mountedRef.current || serialEpochRef.current !== epoch) return;
                setPkgTimestamps((prev) => {
                  if (!(pkg in prev)) return prev;
                  const next = { ...prev };
                  delete next[pkg];
                  return next;
                });
                setAppLabels((prev) => {
                  if (!(pkg in prev)) return prev;
                  const next = { ...prev };
                  delete next[pkg];
                  return next;
                });
                await loadApps(true);
              });
            } else {
              void runAppAction(t.adbToolsActClearData, () =>
                processDebugAction({
                  serial,
                  action: optionEnabled ? "clear_data_restart" : "clear_data",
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
