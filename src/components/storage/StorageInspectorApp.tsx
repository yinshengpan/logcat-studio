/**
 * @file 独立「应用存储检查器」窗口主编排组件。
 * 负责设备与包名扫描、冷/热启动载荷消费、文件拖拽、KV 脏草稿拦截保护与状态协调，
 * 并将左侧树导航、SQLite 检视区与 KV 虚拟列表编辑器分别委托给 `StorageSidebar` / `SqliteViewer` / `KvEditor`。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Copy, Crosshair, Database, FolderOpen, RefreshCw, Search, X } from "lucide-react";
import {
  adbListPackages,
  closeStorageWindow,
  getForegroundPackage,
  onStorageCloseRequested,
  onStorageOpenTarget,
  setStorageWindowDirty,
  storageExecSqliteSql,
  storageExportFile,
  storageListAppFiles,
  storageOpenSqlite,
  storageQuerySqliteTable,
  storageReadKvFile,
  storageWriteKvFile,
  takePendingStorageLaunch,
} from "../../api/tauri";
import { getActiveAndroidSerial } from "../../utils/devicePlatform";
import { useSingleFlightLaunch } from "../../hooks/useSingleFlightLaunch";
import { useTauriFileDrop } from "../../hooks/useTauriFileDrop";
import { useToolWindowDevices } from "../../hooks/useToolWindowDevices";
import { useToolWindowEnv } from "../../hooks/useToolWindowEnv";
import type {
  AppStorageCatalog,
  KvEntry,
  KvFileContent,
  SqliteQueryResult,
  SqliteSnapshotInfo,
  StorageKind,
  StorageOpenSource,
  StorageWindowLaunch,
} from "../../types";
import { copyText } from "../../utils/clipboard";
import { formatBackendError } from "../../utils/errorMessages";
import {
  extractBaseName,
  findFirstJsonSlice,
  sanitizeDownloadFilename,
} from "../../utils/formatters";
import { matchesShortcut } from "../../utils/keymap";
import { IS_MAC } from "../../utils/hostPlatform";
import {
  buildCsv,
  buildJsonRows,
  buildSelectAllSql,
  computeResultJsonSlices,
  getStorageSourceKey,
  inferKindFromPath,
  inferPackageFromDevicePath,
  isSupportedStorageLocalPath,
  loadSqlHistoryMap,
  MAX_SQL_HISTORY_DBS,
  MAX_SQL_HISTORY_PER_DB,
  saveSqlHistoryMap,
  validateKvValue,
  type DirectFileItem,
  type SqliteTab,
} from "../../utils/storageHelpers";
import { ConfirmModal } from "../modals/ConfirmModal";
import { JsonViewerModal } from "../modals/JsonViewerModal";
import { ToolWindowShell } from "../window/ToolWindowShell";
import { KvEditor } from "./KvEditor";
import { SqliteViewer } from "./SqliteViewer";
import { StoragePackageCombobox } from "./StoragePackageCombobox";
import { StorageSidebar } from "./StorageSidebar";

/**
 * 独立「应用存储检查器」窗口根组件。
 */
export const StorageInspectorApp: React.FC = () => {
  const hasDirtyKvRef = useRef(false);
  const isSavingKvRef = useRef(false);
  const [pendingDiscardAction, setPendingDiscardAction] = useState<(() => void) | null>(null);
  const guardKvDraftDiscard = useCallback((action: () => void) => {
    // 正在执行强停写回磁盘期间禁止切换文件或丢弃草稿，防止并发竞态
    if (isSavingKvRef.current) return;
    if (hasDirtyKvRef.current) {
      setPendingDiscardAction(() => action);
      return;
    }
    action();
  }, []);

  const { prefs, t, toast, showToast, copyErrorText } = useToolWindowEnv({
    getWindowTitle: (msg) => msg.storageWindowTitle,
    onCloseWindow: closeStorageWindow,
    onBeforeCloseWindow: () => {
      if (isSavingKvRef.current) return false;
      if (hasDirtyKvRef.current) {
        setPendingDiscardAction(() => () => {
          void closeStorageWindow();
        });
        return false;
      }
      return true;
    },
  });

  const {
    onlineDevices,
    selectedSerial: serial,
    setSelectedSerial: setSerial,
    selectLaunchedSerial,
  } = useToolWindowDevices();
  const activeOnlineSerial = useMemo(
    () => (onlineDevices.some((d) => d.serial === serial) ? serial : ""),
    [onlineDevices, serial]
  );

  const [packageName, setPackageName] = useState("");
  const [installedPackages, setInstalledPackages] = useState<string[]>([]);
  const [refreshPackagesTick, setRefreshPackagesTick] = useState(0);
  const [isRefreshingPackages, setIsRefreshingPackages] = useState(false);
  const [catalog, setCatalog] = useState<AppStorageCatalog | null>(null);
  const [directFiles, setDirectFiles] = useState<DirectFileItem[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(false);

  const [activeSqliteSource, setActiveSqliteSource] = useState<StorageOpenSource | null>(null);
  const [snapshot, setSnapshot] = useState<SqliteSnapshotInfo | null>(null);
  const [activeTable, setActiveTable] = useState<string>("");
  const [sqliteTab, setSqliteTab] = useState<SqliteTab>("data");
  const [tableResult, setTableResult] = useState<SqliteQueryResult | null>(null);
  const [tableLoading, setTableLoading] = useState(false);
  const [tableError, setTableError] = useState<string | null>(null);
  const [tableReloadNonce, setTableReloadNonce] = useState(0);
  const [pageSize, setPageSize] = useState(100);
  const [pageOffset, setPageOffset] = useState(0);
  const [orderBy, setOrderBy] = useState<string | null>(null);
  const [orderDir, setOrderDir] = useState<"ASC" | "DESC">("ASC");
  const [tableFilter, setTableFilter] = useState("");
  const [appliedTableFilter, setAppliedTableFilter] = useState("");
  const [sqlText, setSqlText] = useState("");
  const [sqlResult, setSqlResult] = useState<SqliteQueryResult | null>(null);
  const [isRunningSql, setIsRunningSql] = useState(false);
  const [sqlHistoryMap, setSqlHistoryMap] = useState<Record<string, string[]>>(() =>
    loadSqlHistoryMap()
  );
  const [cellDetail, setCellDetail] = useState<{
    label: string;
    value: string;
    truncated?: boolean;
  } | null>(null);

  const [activeKvSource, setActiveKvSource] = useState<{
    source: StorageOpenSource;
    kind: StorageKind;
  } | null>(null);
  const [kvContent, setKvContent] = useState<KvFileContent | null>(null);
  const [kvFilter, setKvFilter] = useState("");
  const [kvDraftEntries, setKvDraftEntries] = useState<KvEntry[] | null>(null);
  const [editingKvKey, setEditingKvKey] = useState<string | null>(null);
  const [editKvValue, setEditKvValue] = useState("");
  const [addingKv, setAddingKv] = useState(false);
  const [newKvKey, setNewKvKey] = useState("");
  const [newKvType, setNewKvType] = useState("string");
  const [newKvValue, setNewKvValue] = useState("");
  const [kvRestartAfterSave, setKvRestartAfterSave] = useState(true);
  const [isSavingKv, setIsSavingKv] = useState(false);

  const [viewMode, setViewMode] = useState<"none" | "sqlite" | "kv">("none");
  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [jsonModalText, setJsonModalText] = useState<string | null>(null);

  const tableFilterInputRef = useRef<HTMLInputElement>(null);
  const kvFilterInputRef = useRef<HTMLInputElement>(null);
  const openSeqRef = useRef(0);
  const querySeqRef = useRef(0);
  const sqlSeqRef = useRef(0);
  isSavingKvRef.current = isSavingKv;
  const scanSeqRef = useRef(0);
  const prevSerialRef = useRef("");
  const pickingDialogRef = useRef(false);
  const sqlTextRef = useRef(sqlText);
  sqlTextRef.current = sqlText;
  const sqliteTabRef = useRef(sqliteTab);
  sqliteTabRef.current = sqliteTab;
  const sqlCustomizedRef = useRef(false);

  useEffect(() => {
    return () => {
      openSeqRef.current += 1;
      querySeqRef.current += 1;
      sqlSeqRef.current += 1;
      scanSeqRef.current += 1;
    };
  }, []);

  // 设备切换或手动点击刷新时拉取第三方包名列表用于组合框自动补全
  useEffect(() => {
    if (!serial) {
      setInstalledPackages([]);
      setIsRefreshingPackages(false);
      return;
    }
    let cancelled = false;
    setIsRefreshingPackages(true);
    adbListPackages(serial, false)
      .then((list) => {
        if (!cancelled) setInstalledPackages(list);
      })
      .catch(() => {
        if (!cancelled) setInstalledPackages([]);
      })
      .finally(() => {
        if (!cancelled) setIsRefreshingPackages(false);
      });
    return () => {
      cancelled = true;
    };
  }, [serial, refreshPackagesTick]);

  const packageCandidates = useMemo(() => {
    const set = new Set<string>([...prefs.aliasPackages, ...installedPackages]);
    return Array.from(set).sort();
  }, [prefs.aliasPackages, installedPackages]);

  const openSqliteSource = useCallback(
    async (source: StorageOpenSource, keepTable?: string, preserveView = false) => {
      if (isSavingKvRef.current) return;
      const seq = ++openSeqRef.current;
      querySeqRef.current += 1;
      sqlSeqRef.current += 1;
      setIsRunningSql(false);
      setErrorMsg(null);
      setBusyMsg(t.storageLoading);
      setActiveKvSource(null);
      setKvContent(null);
      setKvDraftEntries(null);
      setEditingKvKey(null);
      setAddingKv(false);
      setTableResult(null);
      setTableError(null);
      setTableLoading(false);
      if (!preserveView) {
        setSnapshot(null);
        setActiveTable("");
        setCellDetail(null);
      }
      setViewMode("sqlite");
      setActiveSqliteSource(source);
      try {
        const info = await storageOpenSqlite(source);
        if (openSeqRef.current !== seq) return;
        setSnapshot(info);
        const nextTable =
          keepTable && info.tables.some((tb) => tb.name === keepTable)
            ? keepTable
            : info.tables[0]?.name ?? "";
        const keptSameTable = Boolean(keepTable && nextTable === keepTable);
        setActiveTable(nextTable);
        if (preserveView) {
          if (!keptSameTable) {
            setPageOffset(0);
            setOrderBy(null);
            setOrderDir("ASC");
            setTableFilter("");
            setAppliedTableFilter("");
            setCellDetail(null);
          }
          if (sqliteTabRef.current === "sql" && sqlTextRef.current.trim()) {
            const sqlSeq = ++sqlSeqRef.current;
            setIsRunningSql(true);
            storageExecSqliteSql(info.snapshotId, sqlTextRef.current, 1000)
              .then((res) => {
                if (sqlSeqRef.current === sqlSeq) setSqlResult(res);
              })
              .catch((err) => {
                if (sqlSeqRef.current === sqlSeq) setErrorMsg(String(err));
              })
              .finally(() => {
                if (sqlSeqRef.current === sqlSeq) setIsRunningSql(false);
              });
          }
        } else {
          setPageOffset(0);
          setOrderBy(null);
          setOrderDir("ASC");
          setTableFilter("");
          setAppliedTableFilter("");
          setSqlResult(null);
          sqlCustomizedRef.current = false;
          setSqlText(nextTable ? buildSelectAllSql(nextTable) : "");
          setSqliteTab("data");
        }
      } catch (e) {
        if (openSeqRef.current !== seq) return;
        setErrorMsg(String(e));
        setSnapshot(null);
        setTableResult(null);
      } finally {
        if (openSeqRef.current === seq) setBusyMsg(null);
      }
    },
    [t.storageLoading]
  );

  const openKvSource = useCallback(
    async (source: StorageOpenSource, kind: StorageKind) => {
      if (isSavingKvRef.current) return;
      const seq = ++openSeqRef.current;
      querySeqRef.current += 1;
      sqlSeqRef.current += 1;
      setIsRunningSql(false);
      setErrorMsg(null);
      setBusyMsg(t.storageLoading);
      setActiveSqliteSource(null);
      setSnapshot(null);
      setTableResult(null);
      setCellDetail(null);
      setViewMode("kv");
      setActiveKvSource({ source, kind });
      setKvContent(null);
      setKvFilter("");
      setKvDraftEntries(null);
      setEditingKvKey(null);
      setAddingKv(false);
      setNewKvKey("");
      setNewKvType("string");
      setNewKvValue("");
      try {
        const data = await storageReadKvFile(source, kind);
        if (openSeqRef.current !== seq) return;
        setKvContent(data);
      } catch (e) {
        if (openSeqRef.current !== seq) return;
        setErrorMsg(String(e));
        setKvContent(null);
      } finally {
        if (openSeqRef.current === seq) setBusyMsg(null);
      }
    },
    [t.storageLoading]
  );

  // 支持 `Cmd/Ctrl+F` 聚焦筛选框、`Cmd/Ctrl+Shift+R` 刷新当前快照
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      const meta = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const isFindShortcut =
        (meta && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") ||
        matchesShortcut(e, prefs.keymap.findInPane);
      if (isFindShortcut) {
        const target =
          viewMode === "sqlite" && sqliteTab === "data"
            ? tableFilterInputRef.current
            : viewMode === "kv"
              ? kvFilterInputRef.current
              : null;
        if (target) {
          e.preventDefault();
          target.focus();
          target.select();
        }
        return;
      }
      if (meta && !e.altKey && e.shiftKey && e.key.toLowerCase() === "r") {
        if (viewMode === "sqlite" && activeSqliteSource) {
          e.preventDefault();
          void openSqliteSource(activeSqliteSource, activeTable, true);
        } else if (viewMode === "kv" && activeKvSource) {
          e.preventDefault();
          guardKvDraftDiscard(() => {
            void openKvSource(activeKvSource.source, activeKvSource.kind);
          });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    viewMode,
    sqliteTab,
    prefs.keymap.findInPane,
    activeSqliteSource,
    activeTable,
    activeKvSource,
    openSqliteSource,
    openKvSource,
    guardKvDraftDiscard,
  ]);

  const handleScanPackage = useCallback(
    async (targetSerial?: string, targetPkg?: string) => {
      const s = (targetSerial ?? serial).trim();
      const pkg = (targetPkg ?? packageName).trim();
      if (!s || !pkg) return;
      const seq = ++scanSeqRef.current;
      setErrorMsg(null);
      setLoadingCatalog(true);
      try {
        const cat = await storageListAppFiles(s, pkg);
        if (scanSeqRef.current !== seq) return;
        setCatalog(cat);
      } catch (e) {
        if (scanSeqRef.current !== seq) return;
        setErrorMsg(String(e));
        setCatalog(null);
      } finally {
        if (scanSeqRef.current === seq) setLoadingCatalog(false);
      }
    },
    [serial, packageName]
  );

  const selectTable = useCallback((tableName: string) => {
    querySeqRef.current += 1;
    setTableResult(null);
    setCellDetail(null);
    setActiveTable(tableName);
    setPageOffset(0);
    setOrderBy(null);
    setOrderDir("ASC");
    setTableFilter("");
    setAppliedTableFilter("");
    if (!sqlCustomizedRef.current) {
      setSqlText(buildSelectAllSql(tableName));
      setSqlResult(null);
    }
    setSqliteTab("data");
  }, []);

  const registerAndOpenDirect = useCallback(
    (name: string, kind: StorageKind, source: StorageOpenSource, displayPath: string) => {
      guardKvDraftDiscard(() => {
        const originKey = source.kind === "device" ? source.serial : "local";
        const id = `${kind}:${originKey}:${displayPath}`;
        setDirectFiles((prev) => {
          if (prev.some((f) => f.id === id)) return prev;
          return [{ id, name, kind, source, displayPath }, ...prev];
        });
        if (kind === "sqlite") {
          void openSqliteSource(source);
        } else {
          void openKvSource(source, kind);
        }
      });
    },
    [openSqliteSource, openKvSource, guardKvDraftDiscard]
  );

  const resetKvAddForm = useCallback(() => {
    setAddingKv(false);
    setNewKvKey("");
    setNewKvType("string");
    setNewKvValue("");
  }, []);

  const handleLaunchPayload = useCallback(
    (launch: StorageWindowLaunch) => {
      const applyLaunch = () => {
        if (
          launch.serial &&
          !getActiveAndroidSerial(launch.serial) &&
          !launch.localPath &&
          !(launch.localPaths && launch.localPaths.length > 0)
        ) {
          return;
        }
        if (launch.serial) {
          if (prevSerialRef.current !== launch.serial) {
            prevSerialRef.current = launch.serial;
            scanSeqRef.current += 1;
            setCatalog(null);
            setLoadingCatalog(false);
          }
          selectLaunchedSerial(launch.serial);
        }
        if (launch.packageName) setPackageName(launch.packageName);
        if (launch.localPaths && launch.localPaths.length > 0) {
          const validPaths = launch.localPaths.filter((p) => isSupportedStorageLocalPath(p));
          if (validPaths.length > 0) {
            setDirectFiles((prev) => {
              const next = [...prev];
              for (const p of validPaths) {
                const kind = inferKindFromPath(p);
                const id = `${kind}:local:${p}`;
                if (!next.some((f) => f.id === id)) {
                  next.unshift({
                    id,
                    name: extractBaseName(p),
                    kind,
                    source: { kind: "local", localPath: p },
                    displayPath: p,
                  });
                }
              }
              return next;
            });
            const first = validPaths[0];
            const firstKind = launch.kind ?? inferKindFromPath(first);
            const firstSource: StorageOpenSource = { kind: "local", localPath: first };
            if (firstKind === "sqlite") void openSqliteSource(firstSource);
            else void openKvSource(firstSource, firstKind);
            return;
          }
        }
        if (launch.localPath) {
          const kind = launch.kind ?? inferKindFromPath(launch.localPath);
          const src: StorageOpenSource = { kind: "local", localPath: launch.localPath };
          const id = `${kind}:local:${launch.localPath}`;
          setDirectFiles((prev) =>
            prev.some((f) => f.id === id)
              ? prev
              : [
                  {
                    id,
                    name: extractBaseName(launch.localPath!),
                    kind,
                    source: src,
                    displayPath: launch.localPath!,
                  },
                  ...prev,
                ]
          );
          if (kind === "sqlite") void openSqliteSource(src);
          else void openKvSource(src, kind);
          return;
        }
        if (launch.serial && launch.remotePath) {
          const kind = launch.kind ?? inferKindFromPath(launch.remotePath);
          const inferredPkg = launch.packageName || inferPackageFromDevicePath(launch.remotePath);
          if (inferredPkg) {
            setPackageName(inferredPkg);
            void handleScanPackage(launch.serial, inferredPkg);
          }
          const src: StorageOpenSource = {
            kind: "device",
            serial: launch.serial,
            remotePath: launch.remotePath,
          };
          const id = `${kind}:${launch.serial}:${launch.remotePath}`;
          setDirectFiles((prev) =>
            prev.some((f) => f.id === id)
              ? prev
              : [
                  {
                    id,
                    name: extractBaseName(launch.remotePath!),
                    kind,
                    source: src,
                    displayPath: launch.remotePath!,
                  },
                  ...prev,
                ]
          );
          if (kind === "sqlite") void openSqliteSource(src);
          else void openKvSource(src, kind);
          return;
        }
        if (launch.serial && launch.packageName) {
          void handleScanPackage(launch.serial, launch.packageName);
        }
      };

      const opensFile = Boolean(
        (launch.localPaths && launch.localPaths.length > 0) ||
          launch.localPath ||
          (launch.serial && launch.remotePath)
      );
      if (opensFile) {
        guardKvDraftDiscard(applyLaunch);
      } else {
        applyLaunch();
      }
    },
    [guardKvDraftDiscard, handleScanPackage, openKvSource, openSqliteSource, selectLaunchedSerial]
  );

  useSingleFlightLaunch<StorageWindowLaunch>({
    key: "storage",
    takePending: takePendingStorageLaunch,
    onHotTarget: onStorageOpenTarget,
    onLaunch: handleLaunchPayload,
  });

  // 任意设备变更均立即失效在途扫描并清理旧清单
  useEffect(() => {
    if (prevSerialRef.current !== serial) {
      prevSerialRef.current = serial;
      scanSeqRef.current += 1;
      setCatalog(null);
      setLoadingCatalog(false);
    }
  }, [serial]);

  const isDraggingFile = useTauriFileDrop((paths) => {
    const validPaths = paths.filter((p) => isSupportedStorageLocalPath(p));
    if (validPaths.length === 0) {
      showToast(t.storageUnsupportedDrop);
      return;
    }
    if (validPaths.length > 1) {
      setDirectFiles((prev) => {
        const next = [...prev];
        for (const p of validPaths.slice(1)) {
          const kind = inferKindFromPath(p);
          const id = `${kind}:local:${p}`;
          if (!next.some((f) => f.id === id)) {
            next.unshift({
              id,
              name: extractBaseName(p),
              kind,
              source: { kind: "local", localPath: p },
              displayPath: p,
            });
          }
        }
        return next;
      });
    }
    const first = validPaths[0];
    registerAndOpenDirect(
      extractBaseName(first),
      inferKindFromPath(first),
      { kind: "local", localPath: first },
      first
    );
  });

  // 自动加载当前选中表的数据页
  useEffect(() => {
    if (viewMode !== "sqlite" || !snapshot || !activeTable || sqliteTab !== "data") return;
    const seq = ++querySeqRef.current;
    setTableResult(null);
    setTableError(null);
    setTableLoading(true);
    storageQuerySqliteTable({
      snapshotId: snapshot.snapshotId,
      tableName: activeTable,
      limit: pageSize,
      offset: pageOffset,
      orderBy,
      orderDir,
      filterText: appliedTableFilter || null,
    })
      .then((res) => {
        if (querySeqRef.current !== seq) return;
        // 快照刷新后表行数缩减导致当前页越界时，自动夹紧回最后一页并重新拉取，避免显示 5/1 空表
        if (pageOffset > 0 && res.rows.length === 0) {
          const clampedOffset =
            res.totalRows > 0 ? Math.floor((res.totalRows - 1) / pageSize) * pageSize : 0;
          if (clampedOffset !== pageOffset) {
            setPageOffset(clampedOffset);
            return;
          }
        }
        setTableResult(res);
        setTableError(null);
        setTableLoading(false);
        setErrorMsg(null);
      })
      .catch((e) => {
        if (querySeqRef.current !== seq) return;
        const msg = String(e);
        setTableError(msg);
        setTableLoading(false);
        setErrorMsg(msg);
      });
    return () => {
      querySeqRef.current += 1;
    };
  }, [
    viewMode,
    snapshot,
    activeTable,
    sqliteTab,
    pageSize,
    pageOffset,
    orderBy,
    orderDir,
    appliedTableFilter,
    tableReloadNonce,
  ]);

  const handleOpenLocalFile = async () => {
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      const picked = await openDialog({
        multiple: false,
        title: t.storageOpenLocalBtn,
        filters: [
          {
            name: "App Storage",
            extensions: ["db", "sqlite", "sqlite3", "db3", "xml", "preferences_pb", "pb"],
          },
        ],
      });
      if (typeof picked !== "string") return;
      const kind = inferKindFromPath(picked);
      registerAndOpenDirect(
        extractBaseName(picked),
        kind,
        { kind: "local", localPath: picked },
        picked
      );
    } catch (e) {
      setErrorMsg(String(e));
    } finally {
      pickingDialogRef.current = false;
    }
  };

  const handlePickForegroundApp = async () => {
    if (!serial || loadingCatalog) return;
    const seq = ++scanSeqRef.current;
    const capturedSerial = serial;
    setLoadingCatalog(true);
    try {
      const pkg = await getForegroundPackage(capturedSerial);
      if (scanSeqRef.current !== seq) return;
      setPackageName(pkg);
      void handleScanPackage(capturedSerial, pkg);
    } catch (e) {
      if (scanSeqRef.current !== seq) return;
      setLoadingCatalog(false);
      setErrorMsg(String(e));
    }
  };

  const handleRunSql = async () => {
    const trimmed = sqlText.trim();
    if (!snapshot || !trimmed || isRunningSql) return;
    const seq = ++sqlSeqRef.current;
    const targetSnapId = snapshot.snapshotId;
    const historyKey = getStorageSourceKey(activeSqliteSource);
    setIsRunningSql(true);
    setErrorMsg(null);
    try {
      const res = await storageExecSqliteSql(targetSnapId, trimmed, 1000);
      if (sqlSeqRef.current !== seq) return;
      setSqlResult(res);
      if (historyKey) {
        setSqlHistoryMap((prev) => {
          const existing = prev[historyKey] ?? [];
          const nextList = [trimmed, ...existing.filter((q) => q !== trimmed)].slice(
            0,
            MAX_SQL_HISTORY_PER_DB
          );
          const rest = { ...prev };
          delete rest[historyKey];
          const entries = Object.entries(rest);
          const trimmedBase =
            entries.length >= MAX_SQL_HISTORY_DBS
              ? Object.fromEntries(entries.slice(entries.length - MAX_SQL_HISTORY_DBS + 1))
              : rest;
          const next = { ...trimmedBase, [historyKey]: nextList };
          saveSqlHistoryMap(next);
          return next;
        });
      }
    } catch (e) {
      if (sqlSeqRef.current !== seq) return;
      setErrorMsg(String(e));
    } finally {
      if (sqlSeqRef.current === seq) setIsRunningSql(false);
    }
  };

  const handleExportSqliteResult = async (result: SqliteQueryResult, format: "csv" | "json") => {
    if (pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      const baseName = sanitizeDownloadFilename(
        `${snapshot?.displayName || "query"}_${activeTable || "result"}.${format}`
      );
      const path = await saveDialog({
        defaultPath: baseName,
        filters: [{ name: format.toUpperCase(), extensions: [format] }],
      });
      if (!path) return;
      const text = format === "csv" ? buildCsv(result) : buildJsonRows(result);
      await storageExportFile(path, text);
      showToast(t.storageExportSaved(path));
    } catch (e) {
      setErrorMsg(String(e));
    } finally {
      pickingDialogRef.current = false;
    }
  };

  const handleExportKvJson = async () => {
    if (!kvContent || pickingDialogRef.current) return;
    pickingDialogRef.current = true;
    try {
      const path = await saveDialog({
        defaultPath: sanitizeDownloadFilename(`${kvContent.displayName}.json`),
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!path) return;
      await storageExportFile(path, JSON.stringify(effectiveKvEntries, null, 2));
      showToast(t.storageExportSaved(path));
    } catch (e) {
      setErrorMsg(String(e));
    } finally {
      pickingDialogRef.current = false;
    }
  };

  const tableJsonSlices = useMemo(() => computeResultJsonSlices(tableResult), [tableResult]);
  const sqlJsonSlices = useMemo(() => computeResultJsonSlices(sqlResult), [sqlResult]);

  const effectiveKvEntries = useMemo(
    () => kvDraftEntries ?? kvContent?.entries ?? [],
    [kvDraftEntries, kvContent?.entries]
  );

  const kvPendingChangeCount = useMemo(() => {
    if (!kvDraftEntries || !kvContent) return 0;
    const orig = new Map(kvContent.entries.map((e) => [e.key, `${e.valueType}:${e.value}`]));
    const draft = new Map(kvDraftEntries.map((e) => [e.key, `${e.valueType}:${e.value}`]));
    let diff = 0;
    for (const [k, v] of draft) {
      if (orig.get(k) !== v) diff += 1;
    }
    for (const k of orig.keys()) {
      if (!draft.has(k)) diff += 1;
    }
    return diff;
  }, [kvDraftEntries, kvContent]);

  const hasUncommittedInlineEdit = useMemo(() => {
    if (editingKvKey !== null) {
      const base = kvDraftEntries ?? kvContent?.entries ?? [];
      const orig = base.find((e) => e.key === editingKvKey);
      if (orig) {
        const normalized =
          orig.valueType === "string" || orig.valueType === "string_set"
            ? editKvValue
            : editKvValue.trim();
        if (normalized !== orig.value) return true;
      }
    }
    if (addingKv && (newKvKey.trim().length > 0 || newKvValue.length > 0)) {
      return true;
    }
    return false;
  }, [editingKvKey, editKvValue, addingKv, newKvKey, newKvValue, kvDraftEntries, kvContent]);

  const hasDirtyKv = kvPendingChangeCount > 0 || hasUncommittedInlineEdit;
  hasDirtyKvRef.current = hasDirtyKv;

  useEffect(() => {
    setStorageWindowDirty(hasDirtyKv).catch(() => {});
  }, [hasDirtyKv]);

  useEffect(() => {
    let active = true;
    const unlistenPromise = onStorageCloseRequested(() => {
      if (!active || isSavingKvRef.current) return;
      if (hasDirtyKvRef.current) {
        setPendingDiscardAction(() => () => {
          void closeStorageWindow();
        });
      } else {
        void closeStorageWindow();
      }
    });
    return () => {
      active = false;
      setStorageWindowDirty(false).catch(() => {});
      void unlistenPromise.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  const kvEntriesWithJson = useMemo(() => {
    return effectiveKvEntries.map((item) => ({
      ...item,
      jsonSlice:
        item.value.length >= 2 &&
        item.value.includes('"') &&
        (item.value.includes("{") || item.value.includes("["))
          ? findFirstJsonSlice(item.value)
          : null,
    }));
  }, [effectiveKvEntries]);

  const applyKvDraft = (next: KvEntry[]) => {
    if (!kvContent) {
      setKvDraftEntries(next);
      return;
    }
    const orig = new Map(kvContent.entries.map((e) => [e.key, `${e.valueType}:${e.value}`]));
    const draft = new Map(next.map((e) => [e.key, `${e.valueType}:${e.value}`]));
    let same = orig.size === draft.size;
    if (same) {
      for (const [k, v] of draft) {
        if (orig.get(k) !== v) {
          same = false;
          break;
        }
      }
    }
    setKvDraftEntries(same ? null : next);
  };

  const handleCommitKvEdit = (targetKey: string, valueType: string) => {
    if (!validateKvValue(valueType, editKvValue)) {
      setErrorMsg(t.storageKvInvalidValue);
      return;
    }
    setErrorMsg(null);
    const normalized =
      valueType === "string" || valueType === "string_set" ? editKvValue : editKvValue.trim();
    const base = kvDraftEntries ?? kvContent?.entries ?? [];
    applyKvDraft(base.map((e) => (e.key === targetKey ? { ...e, value: normalized } : e)));
    setEditingKvKey(null);
  };

  const handleDeleteKvKey = (targetKey: string) => {
    const base = kvDraftEntries ?? kvContent?.entries ?? [];
    applyKvDraft(base.filter((e) => e.key !== targetKey));
    if (editingKvKey === targetKey) setEditingKvKey(null);
  };

  const handleAddKvEntry = () => {
    const key = newKvKey.trim();
    if (!key) {
      setErrorMsg(t.storageKvInvalidKey);
      return;
    }
    const base = kvDraftEntries ?? kvContent?.entries ?? [];
    if (base.some((e) => e.key === key)) {
      setErrorMsg(t.storageKvDuplicateKey);
      return;
    }
    if (!validateKvValue(newKvType, newKvValue)) {
      setErrorMsg(t.storageKvInvalidValue);
      return;
    }
    setErrorMsg(null);
    const normalized =
      newKvType === "string" || newKvType === "string_set" ? newKvValue : newKvValue.trim();
    applyKvDraft([...base, { key, valueType: newKvType, value: normalized }]);
    setNewKvKey("");
    setNewKvValue("");
    setAddingKv(false);
  };

  const handleSaveKvDraft = async () => {
    if (!activeKvSource || !kvDraftEntries || isSavingKv) return;
    let entriesToSave = kvDraftEntries;
    if (editingKvKey !== null) {
      const target = kvDraftEntries.find((e) => e.key === editingKvKey);
      if (target) {
        if (!validateKvValue(target.valueType, editKvValue)) {
          setErrorMsg(t.storageKvInvalidValue);
          return;
        }
        const normalized =
          target.valueType === "string" || target.valueType === "string_set"
            ? editKvValue
            : editKvValue.trim();
        entriesToSave = kvDraftEntries.map((e) =>
          e.key === editingKvKey ? { ...e, value: normalized } : e
        );
        setKvDraftEntries(entriesToSave);
        setEditingKvKey(null);
      }
    }
    // 若存在未点“新增”的待提交新增表单，保存前同样校验并合入，防止静默丢弃用户输入
    if (addingKv && (newKvKey.trim().length > 0 || newKvValue.length > 0)) {
      const key = newKvKey.trim();
      if (!key) {
        setErrorMsg(t.storageKvInvalidKey);
        return;
      }
      if (entriesToSave.some((e) => e.key === key)) {
        setErrorMsg(t.storageKvDuplicateKey);
        return;
      }
      if (!validateKvValue(newKvType, newKvValue)) {
        setErrorMsg(t.storageKvInvalidValue);
        return;
      }
      const normalized =
        newKvType === "string" || newKvType === "string_set" ? newKvValue : newKvValue.trim();
      entriesToSave = [...entriesToSave, { key, valueType: newKvType, value: normalized }];
      setKvDraftEntries(entriesToSave);
      resetKvAddForm();
    }
    // 合并行内编辑/新增后若与原始内容无净差异，直接清空草稿并返回，避免无改动写盘与强停应用
    if (kvContent) {
      const orig = new Map(kvContent.entries.map((e) => [e.key, `${e.valueType}:${e.value}`]));
      const draft = new Map(entriesToSave.map((e) => [e.key, `${e.valueType}:${e.value}`]));
      let same = orig.size === draft.size;
      if (same) {
        for (const [k, v] of draft) {
          if (orig.get(k) !== v) {
            same = false;
            break;
          }
        }
      }
      if (same) {
        applyKvDraft(entriesToSave);
        setErrorMsg(null);
        return;
      }
    }
    const seq = openSeqRef.current;
    setIsSavingKv(true);
    isSavingKvRef.current = true;
    setErrorMsg(null);
    try {
      const updated = await storageWriteKvFile({
        source: activeKvSource.source,
        format: activeKvSource.kind,
        entries: entriesToSave,
        restartApp: activeKvSource.source.kind === "device" && kvRestartAfterSave,
        baseEntries: kvContent?.entries,
      });
      if (openSeqRef.current !== seq) return;
      setKvContent(updated);
      setKvDraftEntries(null);
      setEditingKvKey(null);
      resetKvAddForm();
      showToast(t.storageKvSavedOk);
    } catch (e) {
      if (openSeqRef.current !== seq) return;
      setErrorMsg(String(e));
    } finally {
      if (openSeqRef.current === seq) {
        setIsSavingKv(false);
        isSavingKvRef.current = false;
      }
    }
  };

  const kvAvailableTypes =
    kvContent?.detectedSchema === "preferences_datastore"
      ? ["string", "int", "long", "float", "double", "boolean", "string_set"]
      : ["string", "int", "long", "float", "boolean", "string_set"];

  const filteredKvEntries = useMemo(() => {
    const q = kvFilter.trim().toLowerCase();
    if (!q) return kvEntriesWithJson;
    return kvEntriesWithJson.filter(
      (item) =>
        item.key.toLowerCase().includes(q) ||
        item.valueType.toLowerCase().includes(q) ||
        item.value.toLowerCase().includes(q)
    );
  }, [kvEntriesWithJson, kvFilter]);

  const activeTableMeta = useMemo(
    () => snapshot?.tables.find((tb) => tb.name === activeTable) ?? null,
    [snapshot, activeTable]
  );

  const handleSelectDirectFile = useCallback(
    (item: DirectFileItem) => {
      guardKvDraftDiscard(() => {
        if (item.kind === "sqlite") {
          void openSqliteSource(item.source);
        } else {
          void openKvSource(item.source, item.kind);
        }
      });
    },
    [guardKvDraftDiscard, openSqliteSource, openKvSource]
  );

  const handleRemoveDirectFile = useCallback(
    (item: DirectFileItem, isActive: boolean) => {
      if (isSavingKvRef.current) return;
      const doRemove = () => {
        setDirectFiles((prev) => prev.filter((f) => f.id !== item.id));
        if (isActive) {
          openSeqRef.current += 1;
          querySeqRef.current += 1;
          sqlSeqRef.current += 1;
          setIsRunningSql(false);
          setViewMode("none");
          setSnapshot(null);
          setActiveSqliteSource(null);
          setTableResult(null);
          setKvContent(null);
          setActiveKvSource(null);
          setKvDraftEntries(null);
          setEditingKvKey(null);
          setAddingKv(false);
          setNewKvKey("");
          setNewKvType("string");
          setNewKvValue("");
          setCellDetail(null);
        }
      };
      if (isActive) {
        guardKvDraftDiscard(doRemove);
      } else {
        doRemove();
      }
    },
    [guardKvDraftDiscard]
  );

  const handleSelectCatalogDatabase = useCallback(
    (remotePath: string, runAsPkg: string) => {
      guardKvDraftDiscard(() => {
        void openSqliteSource({ kind: "device", serial, remotePath, runAsPkg });
      });
    },
    [guardKvDraftDiscard, openSqliteSource, serial]
  );

  const handleSelectCatalogKv = useCallback(
    (remotePath: string, runAsPkg: string, kind: StorageKind) => {
      guardKvDraftDiscard(() => {
        void openKvSource({ kind: "device", serial, remotePath, runAsPkg }, kind);
      });
    },
    [guardKvDraftDiscard, openKvSource, serial]
  );

  const activeSqlViewResult = sqliteTab === "sql" ? sqlResult : tableResult;

  const toolbar = (
    <>
      <select
        className="ij-select mono"
        style={{ maxWidth: 260 }}
        aria-label={t.adbToolsDeviceLabel}
        value={activeOnlineSerial}
        onChange={(e) => {
          scanSeqRef.current += 1;
          setSerial(e.target.value);
          setCatalog(null);
          setLoadingCatalog(false);
          setErrorMsg(null);
        }}
      >
        {onlineDevices.length === 0 ? (
          <option value="">{t.explorerNoOnlineDevice}</option>
        ) : (
          onlineDevices.map((d) => (
            <option key={d.serial} value={d.serial}>
              {d.model ? `${d.model} (${d.serial})` : d.serial}
            </option>
          ))
        )}
      </select>

      <StoragePackageCombobox
        value={packageName}
        candidates={packageCandidates}
        placeholder={t.storagePkgPlaceholder}
        onChange={setPackageName}
        onSubmit={(pkg) => {
          if (activeOnlineSerial && pkg.trim() && !loadingCatalog) {
            void handleScanPackage(activeOnlineSerial, pkg);
          }
        }}
      />

      <button
        type="button"
        className="icon-btn"
        disabled={!activeOnlineSerial || isRefreshingPackages}
        title={t.storageRefreshPackagesTip}
        aria-label={t.storageRefreshPackagesTip}
        onClick={() => setRefreshPackagesTick((n) => n + 1)}
      >
        <RefreshCw
          size={13}
          strokeWidth={1.6}
          className={isRefreshingPackages ? "spin-icon" : undefined}
          aria-hidden="true"
        />
      </button>

      <button
        type="button"
        className="ij-btn primary"
        disabled={!activeOnlineSerial || !packageName.trim() || loadingCatalog}
        onClick={() => void handleScanPackage(activeOnlineSerial)}
      >
        <Search size={13} strokeWidth={1.6} aria-hidden="true" />
        <span>{loadingCatalog ? t.storageLoading : t.storageLoadAppBtn}</span>
      </button>

      <button
        type="button"
        className="ij-btn"
        disabled={!activeOnlineSerial || loadingCatalog}
        title={t.storageForegroundBtn}
        onClick={() => void handlePickForegroundApp()}
      >
        <Crosshair size={13} strokeWidth={1.6} aria-hidden="true" />
        <span>{t.storageForegroundBtn}</span>
      </button>
    </>
  );

  const statusLeft = (
    <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
      {viewMode === "sqlite"
        ? snapshot?.sourcePath ?? ""
        : viewMode === "kv"
          ? kvContent?.sourcePath ?? ""
          : ""}
    </span>
  );

  const statusRight =
    viewMode === "sqlite" && activeSqlViewResult
      ? `${
          sqliteTab === "sql"
            ? t.storageRowsCount(activeSqlViewResult.rows.length)
            : activeSqlViewResult.totalRows > 0
              ? t.storagePageInfo(
                  Math.min(pageOffset + 1, activeSqlViewResult.totalRows),
                  Math.min(
                    pageOffset + activeSqlViewResult.rows.length,
                    activeSqlViewResult.totalRows
                  ),
                  activeSqlViewResult.totalRows
                )
              : t.storageRowsCount(0)
        } · ${t.storageElapsedMs(activeSqlViewResult.elapsedMs)}${
          activeSqlViewResult.truncated && sqliteTab === "sql"
            ? ` · ${t.storageTruncatedHint}`
            : ""
        }`
      : viewMode === "kv" && kvContent
        ? t.storageRowsCount(filteredKvEntries.length)
        : "";

  const sidebar = (
    <StorageSidebar
      t={t}
      serial={activeOnlineSerial}
      viewMode={viewMode}
      directFiles={directFiles}
      catalog={catalog}
      snapshot={snapshot}
      activeSqliteSource={activeSqliteSource}
      activeKvSource={activeKvSource}
      activeTable={activeTable}
      isSavingKv={isSavingKv}
      onSelectDirectFile={handleSelectDirectFile}
      onRemoveDirectFile={handleRemoveDirectFile}
      onSelectCatalogDatabase={handleSelectCatalogDatabase}
      onSelectCatalogKv={handleSelectCatalogKv}
      onSelectTable={selectTable}
    />
  );

  return (
    <>
      <ToolWindowShell
        icon={<Database size={15} strokeWidth={1.6} aria-hidden="true" />}
        title={t.storageWindowTitle}
        badge={
          viewMode === "kv" && kvContent ? (
            <span
              className="storage-readonly-badge"
              style={
                kvContent.editable
                  ? {
                      color: "var(--accent)",
                      borderColor: "color-mix(in srgb, var(--accent) 40%, transparent)",
                    }
                  : undefined
              }
              title={
                kvContent.readOnlyReason === "encrypted_shared_prefs"
                  ? t.storageKvEncryptedReason
                  : kvContent.readOnlyReason === "proto_wire_readonly"
                    ? t.storageKvProtoWireReason
                    : undefined
              }
            >
              {kvContent.editable ? t.storageKvEditableBadge : t.storageReadOnlyBadge}
            </span>
          ) : (
            <span className="storage-readonly-badge">{t.storageReadOnlyBadge}</span>
          )
        }
        topbarRight={
          <button type="button" className="ij-btn" onClick={() => void handleOpenLocalFile()}>
            <FolderOpen size={13} strokeWidth={1.6} aria-hidden="true" />
            <span>{t.storageOpenLocalBtn}</span>
          </button>
        }
        toolbar={toolbar}
        errorMsg={errorMsg ? formatBackendError(errorMsg, t) : null}
        onDismissError={() => setErrorMsg(null)}
        onCopyError={copyErrorText}
        closeLabel={t.close}
        copyLabel={t.copyContent}
        sidebar={sidebar}
        statusLeft={statusLeft}
        statusRight={statusRight}
        toast={toast}
        dropOverlay={{
          visible: isDraggingFile,
          icon: <Database size={28} strokeWidth={1.5} aria-hidden="true" />,
          label: t.storageDropOverlay,
        }}
      >
        <main className="storage-main">
          {viewMode === "sqlite" && snapshot ? (
            <SqliteViewer
              t={t}
              snapshot={snapshot}
              activeSqliteSource={activeSqliteSource}
              activeTable={activeTable}
              activeTableMeta={activeTableMeta}
              sqliteTab={sqliteTab}
              onChangeSqliteTab={setSqliteTab}
              onRefreshSnapshot={() => {
                if (activeSqliteSource) {
                  void openSqliteSource(activeSqliteSource, activeTable, true);
                }
              }}
              tableFilter={tableFilter}
              appliedTableFilter={appliedTableFilter}
              tableFilterInputRef={tableFilterInputRef}
              onChangeTableFilter={setTableFilter}
              onApplyTableFilter={(val) => {
                setPageOffset(0);
                setAppliedTableFilter(val);
              }}
              tableResult={tableResult}
              tableJsonSlices={tableJsonSlices}
              tableLoading={tableLoading}
              tableError={tableError ? formatBackendError(tableError, t) : null}
              busyMsg={busyMsg}
              onRetryTable={() => setTableReloadNonce((n) => n + 1)}
              orderBy={orderBy}
              orderDir={orderDir}
              onToggleSort={(col) => {
                if (orderBy === col) {
                  setOrderDir((d) => (d === "ASC" ? "DESC" : "ASC"));
                } else {
                  setOrderBy(col);
                  setOrderDir("ASC");
                }
                setPageOffset(0);
              }}
              pageSize={pageSize}
              pageOffset={pageOffset}
              onChangePageSize={(size) => {
                setPageSize(size);
                setPageOffset(0);
              }}
              onPrevPage={() => setPageOffset((o) => Math.max(0, o - pageSize))}
              onNextPage={() => setPageOffset((o) => o + pageSize)}
              sqlText={sqlText}
              onChangeSqlText={(val) => {
                sqlCustomizedRef.current = true;
                setSqlText(val);
              }}
              sqlResult={sqlResult}
              sqlJsonSlices={sqlJsonSlices}
              isRunningSql={isRunningSql}
              onRunSql={() => void handleRunSql()}
              sqlHistoryMap={sqlHistoryMap}
              onClearSqlHistory={(historyKey) => {
                setSqlHistoryMap((prev) => {
                  const next = { ...prev };
                  delete next[historyKey];
                  saveSqlHistoryMap(next);
                  return next;
                });
              }}
              onExportResult={(res, fmt) => void handleExportSqliteResult(res, fmt)}
              onOpenJsonModal={setJsonModalText}
              onOpenCellDetail={setCellDetail}
              onCopiedToast={() => showToast(t.storageCopiedCell)}
            />
          ) : viewMode === "kv" && kvContent ? (
            <KvEditor
              t={t}
              kvContent={kvContent}
              activeKvSource={activeKvSource}
              filteredEntries={filteredKvEntries}
              kvFilter={kvFilter}
              kvFilterInputRef={kvFilterInputRef}
              onChangeKvFilter={setKvFilter}
              onExportJson={() => void handleExportKvJson()}
              onRefresh={() => {
                if (activeKvSource) {
                  guardKvDraftDiscard(() => {
                    void openKvSource(activeKvSource.source, activeKvSource.kind);
                  });
                }
              }}
              hasDraft={kvDraftEntries !== null}
              pendingChangeCount={kvPendingChangeCount}
              isSavingKv={isSavingKv}
              kvRestartAfterSave={kvRestartAfterSave}
              onChangeRestartAfterSave={setKvRestartAfterSave}
              onDiscardDraft={() => {
                setKvDraftEntries(null);
                setEditingKvKey(null);
                resetKvAddForm();
                setErrorMsg(null);
              }}
              onSaveDraft={() => void handleSaveKvDraft()}
              addingKv={addingKv}
              onToggleAdd={() => {
                if (addingKv) {
                  resetKvAddForm();
                } else {
                  setAddingKv(true);
                  setEditingKvKey(null);
                }
              }}
              onCancelAdd={resetKvAddForm}
              newKvKey={newKvKey}
              newKvType={newKvType}
              newKvValue={newKvValue}
              availableTypes={kvAvailableTypes}
              onChangeNewKvKey={setNewKvKey}
              onChangeNewKvType={(nextType) => {
                setNewKvType(nextType);
                if (nextType === "boolean" && newKvValue !== "true" && newKvValue !== "false") {
                  setNewKvValue("true");
                }
                if (
                  nextType === "string_set" &&
                  (!newKvValue || newKvValue === "true" || newKvValue === "false")
                ) {
                  setNewKvValue("[]");
                }
              }}
              onChangeNewKvValue={setNewKvValue}
              onAddEntry={handleAddKvEntry}
              editingKvKey={editingKvKey}
              editKvValue={editKvValue}
              onStartEdit={(key, value) => {
                setEditingKvKey(key);
                setEditKvValue(value);
                setAddingKv(false);
              }}
              onChangeEditValue={setEditKvValue}
              onCommitEdit={handleCommitKvEdit}
              onCancelEdit={() => setEditingKvKey(null)}
              onDeleteKey={handleDeleteKvKey}
              onOpenJsonModal={setJsonModalText}
              onOpenCellDetail={setCellDetail}
              onCopiedToast={() => showToast(t.storageCopiedCell)}
            />
          ) : (
            <div className="storage-empty">
              <Database size={28} strokeWidth={1.3} style={{ opacity: 0.45 }} aria-hidden="true" />
              <span>
                {busyMsg ?? (activeOnlineSerial ? t.storageSelectPrompt : t.storageNoOnlineDevice)}
              </span>
            </div>
          )}

          {cellDetail && (
            <div className="storage-cell-detail">
              <div className="storage-cell-detail-header">
                <span
                  className="mono"
                  style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                >
                  {t.storageCellDetailTitle}: {cellDetail.label}
                  {cellDetail.truncated && (
                    <span style={{ marginLeft: 8, color: "var(--marker-warn)" }}>
                      ({t.storageCellDetailTruncatedTip})
                    </span>
                  )}
                </span>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 22, height: 22 }}
                    title={t.copyContent}
                    aria-label={t.copyContent}
                    onClick={() => {
                      void copyText(cellDetail.value)
                        .then(() => showToast(t.storageCopiedCell))
                        .catch(() => {});
                    }}
                  >
                    <Copy size={12} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 22, height: 22 }}
                    title={t.close}
                    aria-label={t.close}
                    onClick={() => setCellDetail(null)}
                  >
                    <X size={12} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                </div>
              </div>
              <pre className="storage-cell-detail-body mono">{cellDetail.value}</pre>
            </div>
          )}
        </main>
      </ToolWindowShell>

      {jsonModalText !== null && (
        <JsonViewerModal t={t} jsonText={jsonModalText} onClose={() => setJsonModalText(null)} />
      )}

      {pendingDiscardAction !== null && (
        <ConfirmModal
          title={t.storageKvDiscardTitle}
          message={t.storageKvDiscardMessage(Math.max(1, kvPendingChangeCount))}
          confirmLabel={t.storageKvDiscardConfirm}
          cancelLabel={t.cancel}
          danger
          onCancel={() => setPendingDiscardAction(null)}
          onConfirm={() => {
            const action = pendingDiscardAction;
            setPendingDiscardAction(null);
            hasDirtyKvRef.current = false;
            setKvDraftEntries(null);
            setEditingKvKey(null);
            resetKvAddForm();
            action();
          }}
        />
      )}
    </>
  );
};

export default StorageInspectorApp;
