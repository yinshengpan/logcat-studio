/**
 * @file 独立「应用存储检查器」窗口主组件。
 * 提供只读快照模式的 SQLite 数据库（表/视图浏览、分页排序筛选、Schema DDL、自定义只读 SQL、CSV/JSON 导出）、
 * Android `SharedPreferences` XML 以及 Jetpack DataStore（`.preferences_pb` / `.pb`）检视体验。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Crosshair,
  Database,
  Download,
  FileCode2,
  FileJson,
  FolderOpen,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import {
  adbListPackages,
  closeStorageWindow,
  getForegroundPackage,
  listConnectedDevices,
  onDevicesChanged,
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
import { useToolWindowEnv } from "../../hooks/useToolWindowEnv";
import type {
  AppStorageCatalog,
  DeviceInfo,
  KvEntry,
  KvFileContent,
  SqliteCellValue,
  SqliteQueryResult,
  SqliteSnapshotInfo,
  StorageKind,
  StorageOpenSource,
  StorageWindowLaunch,
} from "../../types";
import { copyText } from "../../utils/clipboard";
import { matchesShortcut } from "../../utils/keymap";
import {
  extractBaseName,
  findFirstJsonSlice,
  formatBytes,
  formatJsonSlice,
  type JsonPayloadSlice,
  sanitizeDownloadFilename,
} from "../../utils/formatters";
import { IS_MAC } from "../../utils/platform";
import { ToolWindowShell } from "../window/ToolWindowShell";
import { ConfirmModal } from "../modals/ConfirmModal";
import { JsonViewerModal } from "../modals/JsonViewerModal";
import { StoragePackageCombobox } from "./StoragePackageCombobox";

interface DirectFileItem {
  id: string;
  name: string;
  kind: StorageKind;
  source: StorageOpenSource;
  displayPath: string;
}

type SqliteTab = "data" | "sql" | "schema";

function isSupportedStorageLocalPath(path: string): boolean {
  return /\.(db|sqlite|sqlite3|db3|xml|preferences_pb|pb)$/i.test(path);
}

/** 预计算查询结果中每个文本单元格的首个 JSON 切片，避免筛选输入或弹出提示时重复扫描 */
function computeResultJsonSlices(
  result: SqliteQueryResult | null
): (JsonPayloadSlice | null)[][] {
  if (!result) return [];
  return result.rows.map((row) =>
    row.map((cell) => {
      if (cell.kind !== "text") return null;
      const text = cell.value.text;
      if (text.length < 2 || !text.includes('"') || (!text.includes("{") && !text.includes("["))) {
        return null;
      }
      return findFirstJsonSlice(text);
    })
  );
}

function inferKindFromPath(path: string): StorageKind {
  const lower = path.toLowerCase();
  if (lower.endsWith(".xml")) return "shared_prefs";
  if (lower.endsWith(".preferences_pb") || lower.endsWith(".pb")) return "datastore";
  return "sqlite";
}

/** 从 `/data/data/<pkg>/...`、`/data/user/<uid>/<pkg>/...`、`/data/user_de/<uid>/<pkg>/...` 中自动推导包名。 */
function inferPackageFromDevicePath(path: string): string | null {
  const m = path.match(/^\/data\/(?:data|user\/\d+|user_de\/\d+)\/([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)(?:\/|$)/);
  return m ? m[1] : null;
}

function buildSelectAllSql(tableName: string): string {
  return `SELECT * FROM "${tableName.replace(/"/g, '""')}" LIMIT 100;`;
}

function cellToPlainText(cell: SqliteCellValue): string {
  switch (cell.kind) {
    case "null":
      return "";
    case "integer":
    case "real":
      return String(cell.value);
    case "text":
      return cell.value.text;
    case "blob":
      return `<BLOB ${cell.value.size} B: ${cell.value.hexPreview}>`;
  }
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function buildCsv(result: SqliteQueryResult): string {
  const header = result.columns.map(escapeCsvCell).join(",");
  const lines = result.rows.map((row) =>
    row.map((cell) => escapeCsvCell(cellToPlainText(cell))).join(",")
  );
  return [header, ...lines].join("\r\n");
}

function buildJsonRows(result: SqliteQueryResult): string {
  // 对 JOIN 等查询产生的同名列追加序号去重，防止后者静默覆盖丢失数据
  const seen = new Map<string, number>();
  const uniqueCols = result.columns.map((col) => {
    const count = (seen.get(col) ?? 0) + 1;
    seen.set(col, count);
    return count === 1 ? col : `${col}_${count}`;
  });
  const objs = result.rows.map((row) => {
    const obj: Record<string, unknown> = {};
    uniqueCols.forEach((col, idx) => {
      const cell = row[idx];
      if (!cell || cell.kind === "null") obj[col] = null;
      else if (cell.kind === "integer" || cell.kind === "real") obj[col] = cell.value;
      else if (cell.kind === "text") obj[col] = cell.value.text;
      else obj[col] = `<BLOB ${cell.value.size} B>`;
    });
    return obj;
  });
  return JSON.stringify(objs, null, 2);
}

/** 表格单元格文本预览最大字符数（点击复制与 JSON 弹窗仍保留完整值） */
const MAX_CELL_PREVIEW_CHARS = 1000;
const SQL_HISTORY_STORAGE_KEY = "logcat_studio_storage_sql_history_v1";
const MAX_SQL_HISTORY_PER_DB = 8;
/** SQL 历史字典最多保留的数据库键数（超限时按最久未使用淘汰，防止 localStorage 配额膨胀） */
const MAX_SQL_HISTORY_DBS = 40;

function getStorageSourceKey(source: StorageOpenSource | null): string {
  if (!source) return "";
  return source.kind === "local"
    ? `local:${source.localPath}`
    : `device:${source.serial}:${source.remotePath}`;
}

function loadSqlHistoryMap(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(SQL_HISTORY_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        out[k] = v.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, MAX_SQL_HISTORY_PER_DB);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveSqlHistoryMap(map: Record<string, string[]>): void {
  try {
    const entries = Object.entries(map);
    const bounded =
      entries.length > MAX_SQL_HISTORY_DBS
        ? Object.fromEntries(entries.slice(entries.length - MAX_SQL_HISTORY_DBS))
        : map;
    localStorage.setItem(SQL_HISTORY_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // 忽略受限存储异常
  }
}

function truncatePreviewText(text: string): { display: string; clipped: boolean } {
  if (text.length <= MAX_CELL_PREVIEW_CHARS) return { display: text, clipped: false };
  return { display: `${text.slice(0, MAX_CELL_PREVIEW_CHARS)}…`, clipped: true };
}

/**
 * 独立「应用存储检查器」窗口根组件。
 */
/** 模块级单飞缓存，确保 React 19 StrictMode 双挂载共享同一次冷启动载荷拉取结果 */
let initialStorageLaunchPromise: ReturnType<typeof takePendingStorageLaunch> | null = null;
function getInitialStorageLaunch() {
  if (!initialStorageLaunchPromise) {
    initialStorageLaunchPromise = takePendingStorageLaunch().catch(() => null);
  }
  return initialStorageLaunchPromise;
}

/** 精确比对两个存储来源（区分 local 与不同设备的同路径文件，防止多设备侧边栏串台） */
function isSameStorageSource(a: StorageOpenSource | null | undefined, b: StorageOpenSource): boolean {
  if (!a || a.kind !== b.kind) return false;
  if (a.kind === "local" && b.kind === "local") {
    return a.localPath === b.localPath;
  }
  if (a.kind === "device" && b.kind === "device") {
    return a.serial === b.serial && a.remotePath === b.remotePath;
  }
  return false;
}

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

  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [serial, setSerial] = useState("");
  const [packageName, setPackageName] = useState("");
  const [installedPackages, setInstalledPackages] = useState<string[]>([]);
  const [refreshPackagesTick, setRefreshPackagesTick] = useState(0);
  const [isRefreshingPackages, setIsRefreshingPackages] = useState(false);
  const [catalog, setCatalog] = useState<AppStorageCatalog | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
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
  const kvScrollRef = useRef<HTMLDivElement>(null);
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

  const onlineDevices = useMemo(
    () => devices.filter((d) => !d.isOfflineFile && d.state === "device"),
    [devices]
  );

  // 初始化设备列表并订阅插拔变更
  useEffect(() => {
    let disposed = false;
    listConnectedDevices()
      .then((list) => {
        if (disposed) return;
        setDevices(list);
        const first = list.find((d) => !d.isOfflineFile && d.state === "device");
        if (first) setSerial((prev) => prev || first.serial);
      })
      .catch(() => {});
    const unlistenP = onDevicesChanged((list) => {
      if (disposed) return;
      setDevices(list);
      setSerial((prev) => {
        if (list.some((d) => d.serial === prev && d.state === "device")) return prev;
        return list.find((d) => !d.isOfflineFile && d.state === "device")?.serial ?? "";
      });
    });
    return () => {
      disposed = true;
      unlistenP.then((fn) => fn()).catch(() => {});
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
          // 刷新快照时保留自定义 SQL 与当前 Tab；若原表已被删除则重置排序/分页/筛选避免 no such column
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
        // 去重键包含来源设备序列号，防止多设备同路径打开时冲突覆盖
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

  const handleLaunchPayload = useCallback(
    (launch: StorageWindowLaunch) => {
      if (launch.serial) {
        if (prevSerialRef.current !== launch.serial) {
          prevSerialRef.current = launch.serial;
          scanSeqRef.current += 1;
          setCatalog(null);
          setLoadingCatalog(false);
        }
        setSerial(launch.serial);
      }
      if (launch.packageName) setPackageName(launch.packageName);
      if (launch.localPaths && launch.localPaths.length > 0) {
        const validPaths = launch.localPaths.filter((p) => isSupportedStorageLocalPath(p));
        if (validPaths.length > 0) {
          // 批量注册所有拖入的合法存储文件并自动打开首个文件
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
          registerAndOpenDirect(
            extractBaseName(first),
            firstKind,
            { kind: "local", localPath: first },
            first
          );
          return;
        }
      }
      if (launch.localPath) {
        const kind = launch.kind ?? inferKindFromPath(launch.localPath);
        registerAndOpenDirect(
          extractBaseName(launch.localPath),
          kind,
          { kind: "local", localPath: launch.localPath },
          launch.localPath
        );
        return;
      }
      if (launch.serial && launch.remotePath) {
        const kind = launch.kind ?? inferKindFromPath(launch.remotePath);
        const inferredPkg = launch.packageName || inferPackageFromDevicePath(launch.remotePath);
        if (inferredPkg) {
          setPackageName(inferredPkg);
          void handleScanPackage(launch.serial, inferredPkg);
        }
        registerAndOpenDirect(
          extractBaseName(launch.remotePath),
          kind,
          { kind: "device", serial: launch.serial, remotePath: launch.remotePath },
          launch.remotePath
        );
        return;
      }
      if (launch.serial && launch.packageName) {
        void handleScanPackage(launch.serial, launch.packageName);
      }
    },
    [handleScanPackage, registerAndOpenDirect]
  );

  const handleLaunchRef = useRef(handleLaunchPayload);
  handleLaunchRef.current = handleLaunchPayload;

  // 先订阅热聚焦投递事件，再通过模块级单飞消费冷启动暂存目标（兼容 React StrictMode 双挂载）
  useEffect(() => {
    let disposed = false;
    let receivedHotLaunch = false;
    const unlistenP = onStorageOpenTarget((launch) => {
      if (!disposed) {
        receivedHotLaunch = true;
        handleLaunchRef.current(launch);
      }
    });
    getInitialStorageLaunch().then((launch) => {
      if (!disposed && !receivedHotLaunch && launch) handleLaunchRef.current(launch);
    });
    return () => {
      disposed = true;
      unlistenP.then((fn) => fn()).catch(() => {});
    };
  }, []);

  // 任意设备变更（包括首次扫描尚未成功时的断连热切换）均立即失效在途扫描并清理旧清单
  useEffect(() => {
    if (prevSerialRef.current !== serial) {
      prevSerialRef.current = serial;
      scanSeqRef.current += 1;
      setCatalog(null);
      setLoadingCatalog(false);
    }
  }, [serial]);

  // 支持直接将本地 .db / .sqlite / .xml / .preferences_pb / .pb 拖入窗口（带遮罩与扩展名校验）
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((ev) => {
        if (ev.payload.type === "over") {
          setIsDraggingFile(true);
        } else if (ev.payload.type === "leave") {
          setIsDraggingFile(false);
        } else if (ev.payload.type === "drop") {
          setIsDraggingFile(false);
          if (ev.payload.paths.length > 0) {
            const validPaths = ev.payload.paths.filter((p) => isSupportedStorageLocalPath(p));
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
            const firstKind = inferKindFromPath(first);
            registerAndOpenDirect(
              extractBaseName(first),
              firstKind,
              { kind: "local", localPath: first },
              first
            );
          }
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [registerAndOpenDirect, showToast, t.storageUnsupportedDrop]);

  // 自动加载当前选中表的数据页（独立维护 tableLoading/tableError 防止失败后永久停在加载态）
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
  }, [viewMode, snapshot, activeTable, sqliteTab, pageSize, pageOffset, orderBy, orderDir, appliedTableFilter, tableReloadNonce]);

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
      registerAndOpenDirect(extractBaseName(picked), kind, { kind: "local", localPath: picked }, picked);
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
          // 将最新访问的数据库键移至末尾实现 LRU 淘汰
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
      const baseName = sanitizeDownloadFilename(`${snapshot?.displayName || "query"}_${activeTable || "result"}.${format}`);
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
      await storageExportFile(path, JSON.stringify(kvContent.entries, null, 2));
      showToast(t.storageExportSaved(path));
    } catch (e) {
      setErrorMsg(String(e));
    } finally {
      pickingDialogRef.current = false;
    }
  };

  const tableJsonSlices = useMemo(() => computeResultJsonSlices(tableResult), [tableResult]);
  const sqlJsonSlices = useMemo(() => computeResultJsonSlices(sqlResult), [sqlResult]);

  const validateKvValue = useCallback(
    (valueType: string, raw: string): boolean => {
      const trimmed = raw.trim();
      switch (valueType) {
        case "string":
          return true;
        case "boolean":
          return trimmed === "true" || trimmed === "false";
        case "int":
          return /^-?\d+$/.test(trimmed) && Number(trimmed) >= -2147483648 && Number(trimmed) <= 2147483647;
        case "long":
          try {
            if (!/^-?\d+$/.test(trimmed)) return false;
            const bi = BigInt(trimmed);
            return bi >= -9223372036854775808n && bi <= 9223372036854775807n;
          } catch {
            return false;
          }
        case "float": {
          if (!trimmed) return false;
          const n = Number(trimmed);
          // Rust f32::parse 会把超过 ±3.4e38 的 JS 有限数解析为 inf，须按 f32 精度校验
          return Number.isFinite(n) && Number.isFinite(Math.fround(n));
        }
        case "double": {
          if (!trimmed) return false;
          const n = Number(trimmed);
          return Number.isFinite(n);
        }
        case "string_set":
          try {
            const parsed: unknown = JSON.parse(raw);
            return Array.isArray(parsed) && parsed.every((x) => typeof x === "string");
          } catch {
            return false;
          }
        default:
          return false;
      }
    },
    []
  );

  const effectiveKvEntries = kvDraftEntries ?? kvContent?.entries ?? [];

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

  // 将 KV 未保存草稿（含尚未点击 ✓ 的行内编辑/新增内容）状态同步至 Rust 后端，拦截系统标题栏关闭按钮 / Alt+F4 弹出二次确认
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
    // 若存在未确认的行内编辑，保存前先校验并合入，防止静默丢弃用户正在编辑的值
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
      });
      if (openSeqRef.current !== seq) return;
      setKvContent(updated);
      setKvDraftEntries(null);
      setEditingKvKey(null);
      setAddingKv(false);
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

  const kvVirtualizer = useVirtualizer({
    count: viewMode === "kv" ? filteredKvEntries.length : 0,
    getScrollElement: () => kvScrollRef.current,
    estimateSize: () => 28,
    overscan: 20,
  });

  const activeTableMeta = useMemo(
    () => snapshot?.tables.find((tb) => tb.name === activeTable) ?? null,
    [snapshot, activeTable]
  );

  const schemaLabel = (schema: string) => {
    if (schema === "shared_prefs_xml") return t.storageSchemaPrefsXml;
    if (schema === "preferences_datastore") return t.storageSchemaPrefsDs;
    return t.storageSchemaProtoWire;
  };

  const renderCell = (cell: SqliteCellValue, jsonSlice: JsonPayloadSlice | null) => {
    if (cell.kind === "null") {
      return <span className="storage-cell-null">NULL</span>;
    }
    if (cell.kind === "integer" || cell.kind === "real") {
      return <span className="mono storage-cell-num">{String(cell.value)}</span>;
    }
    if (cell.kind === "blob") {
      return (
        <span className="storage-cell-blob mono" title={cell.value.hexPreview}>
          {t.storageBlobLabel(formatBytes(cell.value.size))}
        </span>
      );
    }
    const text = cell.value.text;
    const preview = truncatePreviewText(text);
    const isTruncated = cell.value.truncated || preview.clipped;
    return (
      <>
        {jsonSlice && (
          <button
            type="button"
            className="json-chip-btn"
            title={t.storageViewJsonTip}
            onClick={(e) => {
              e.stopPropagation();
              const formatted = formatJsonSlice(text, jsonSlice);
              if (formatted) setJsonModalText(formatted);
            }}
          >
            {"{JSON}"}
          </button>
        )}
        <span className="mono" title={text.length > 80 ? text.slice(0, 500) : undefined}>
          {preview.display}
        </span>
        {isTruncated && (
          <span
            className="storage-cell-null"
            style={{ marginLeft: 4, fontSize: 10.5 }}
            title={t.storageTruncatedHint}
          >
            [{t.storageTruncatedHint}]
          </span>
        )}
      </>
    );
  };

  const renderResultTable = (
    result: SqliteQueryResult,
    jsonSlices: (JsonPayloadSlice | null)[][],
    sortable: boolean
  ) => {
    if (result.columns.length === 0) {
      return <div className="storage-empty">{t.storageEmptyRows}</div>;
    }
    return (
      <div className="storage-table-wrap">
        <table className="storage-table">
          <thead>
            <tr>
              {result.columns.map((col, colIdx) => {
                const isSorted = sortable && orderBy === col;
                const toggleSort = () => {
                  if (orderBy === col) {
                    setOrderDir((d) => (d === "ASC" ? "DESC" : "ASC"));
                  } else {
                    setOrderBy(col);
                    setOrderDir("ASC");
                  }
                  setPageOffset(0);
                };
                return (
                  <th
                    key={`${col}-${colIdx}`}
                    className={sortable ? "sortable" : undefined}
                    tabIndex={sortable ? 0 : undefined}
                    aria-sort={
                      sortable
                        ? isSorted
                          ? orderDir === "ASC"
                            ? "ascending"
                            : "descending"
                          : "none"
                        : undefined
                    }
                    onClick={sortable ? toggleSort : undefined}
                    onKeyDown={
                      sortable
                        ? (e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              toggleSort();
                            }
                          }
                        : undefined
                    }
                  >
                    <span className="mono">{col}</span>
                    {isSorted ? (orderDir === "ASC" ? " ▲" : " ▼") : ""}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {result.rows.length === 0 ? (
              <tr>
                <td
                  colSpan={result.columns.length}
                  style={{ textAlign: "center", padding: 24, color: "var(--text-muted)" }}
                >
                  {t.storageEmptyRows}
                </td>
              </tr>
            ) : (
              result.rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {row.map((cell, cIdx) => (
                    <td
                      key={cIdx}
                      onClick={() => {
                        if (window.getSelection()?.toString()) return;
                        const plain = cellToPlainText(cell);
                        if (
                          cell.kind === "text" &&
                          (cell.value.truncated || cell.value.text.length > MAX_CELL_PREVIEW_CHARS)
                        ) {
                          setCellDetail({
                            label: `${result.columns[cIdx] ?? `Col ${cIdx + 1}`} · #${rIdx + 1}`,
                            value: cell.value.text,
                            truncated: cell.value.truncated,
                          });
                        }
                        if (plain) {
                          void copyText(plain)
                            .then(() => showToast(t.storageCopiedCell))
                            .catch(() => {});
                        }
                      }}
                    >
                      {renderCell(cell, jsonSlices[rIdx]?.[cIdx] ?? null)}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    );
  };

  const renderTableList = (tables: SqliteSnapshotInfo["tables"]) =>
    tables.map((tb) => (
      <button
        key={tb.name}
        type="button"
        className={`storage-tree-item table-row ${activeTable === tb.name ? "active" : ""}`}
        onClick={() => selectTable(tb.name)}
      >
        <Table2 size={12} aria-hidden="true" />
        <span className="storage-tree-name mono">{tb.name}</span>
        <span className="storage-tree-meta">{tb.rowCount}</span>
      </button>
    ));

  const activeSqlViewResult = sqliteTab === "sql" ? sqlResult : tableResult;
  const totalPagesCount = tableResult ? Math.max(1, Math.ceil(tableResult.totalRows / pageSize)) : 1;
  const currentPageNum = Math.floor(pageOffset / pageSize) + 1;

  const toolbar = (
    <>
      <select
        className="ij-select mono"
        style={{ maxWidth: 260 }}
        aria-label={t.adbToolsDeviceLabel}
        value={serial}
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
          if (serial && pkg.trim() && !loadingCatalog) {
            void handleScanPackage(serial, pkg);
          }
        }}
      />

      <button
        type="button"
        className="icon-btn"
        disabled={!serial || isRefreshingPackages}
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
        disabled={!serial || !packageName.trim() || loadingCatalog}
        onClick={() => void handleScanPackage()}
      >
        <Search size={13} strokeWidth={1.6} aria-hidden="true" />
        <span>{loadingCatalog ? t.storageLoading : t.storageLoadAppBtn}</span>
      </button>

      <button
        type="button"
        className="ij-btn"
        disabled={!serial || loadingCatalog}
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
        <aside className="storage-sidebar">
          {directFiles.length > 0 && (
            <div className="storage-section">
              <div className="storage-section-title">
                <span>{t.storageSectionDirect}</span>
                <span>{directFiles.length}</span>
              </div>
              {directFiles.map((item) => {
                const isActive =
                  (item.kind === "sqlite" &&
                    viewMode === "sqlite" &&
                    isSameStorageSource(activeSqliteSource, item.source)) ||
                  (item.kind !== "sqlite" &&
                    viewMode === "kv" &&
                    isSameStorageSource(activeKvSource?.source, item.source));
                return (
                  <React.Fragment key={item.id}>
                    <div className={`storage-tree-row ${isActive ? "active" : ""}`}>
                      <button
                        type="button"
                        className={`storage-tree-item ${isActive ? "active" : ""}`}
                        title={item.displayPath}
                        onClick={() =>
                          guardKvDraftDiscard(() => {
                            if (item.kind === "sqlite") {
                              void openSqliteSource(item.source);
                            } else {
                              void openKvSource(item.source, item.kind);
                            }
                          })
                        }
                      >
                        {item.kind === "sqlite" ? (
                          isActive ? (
                            <ChevronDown size={12} aria-hidden="true" />
                          ) : (
                            <Database size={13} aria-hidden="true" />
                          )
                        ) : (
                          <FileCode2 size={13} aria-hidden="true" />
                        )}
                        <span className="storage-tree-name mono">{item.name}</span>
                        {item.kind === "sqlite" && isActive && snapshot?.hasWal && (
                          <span
                            className="storage-wal-badge"
                            title={t.storageWalTip(formatBytes(snapshot.walSize))}
                          >
                            {t.storageWalBadge}
                          </span>
                        )}
                      </button>
                      <button
                        type="button"
                        className="icon-btn storage-tree-remove"
                        title={t.storageRemoveDirectTip}
                        aria-label={t.storageRemoveDirectTip}
                        disabled={isSavingKv}
                        onClick={() => {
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
                        }}
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                    </div>
                    {item.kind === "sqlite" &&
                      isActive &&
                      snapshot &&
                      !(
                        item.source.kind === "device" &&
                        catalog?.databases.some(
                          (db) =>
                            item.source.kind === "device" &&
                            db.remotePath === item.source.remotePath &&
                            item.source.serial === serial
                        )
                      ) &&
                      renderTableList(snapshot.tables)}
                  </React.Fragment>
                );
              })}
            </div>
          )}

          {catalog && (
            <>
              <div className="storage-section">
                <div className="storage-section-title">
                  <span>{t.storageSectionDatabases}</span>
                  <span>{catalog.databases.length}</span>
                </div>
                {catalog.databases.map((db) => {
                  const isOpen =
                    viewMode === "sqlite" &&
                    snapshot !== null &&
                    isSameStorageSource(activeSqliteSource, {
                      kind: "device",
                      serial,
                      remotePath: db.remotePath,
                    });
                  return (
                    <React.Fragment key={db.remotePath}>
                      <button
                        type="button"
                        className={`storage-tree-item ${isOpen ? "active" : ""}`}
                        title={db.remotePath}
                        onClick={() =>
                          guardKvDraftDiscard(() => {
                            void openSqliteSource({
                              kind: "device",
                              serial,
                              remotePath: db.remotePath,
                              runAsPkg: catalog.packageName,
                            });
                          })
                        }
                      >
                        {isOpen ? <ChevronDown size={12} /> : <Database size={13} />}
                        <span className="storage-tree-name mono">{db.name}</span>
                        {db.hasWal && (
                          <span
                            className="storage-wal-badge"
                            title={t.storageWalTip(formatBytes(db.walSize))}
                          >
                            {t.storageWalBadge}
                          </span>
                        )}
                        <span className="storage-tree-meta">{formatBytes(db.size)}</span>
                      </button>
                      {isOpen && renderTableList(snapshot.tables)}
                    </React.Fragment>
                  );
                })}
              </div>

              <div className="storage-section">
                <div className="storage-section-title">
                  <span>{t.storageSectionSharedPrefs}</span>
                  <span>{catalog.sharedPrefs.length}</span>
                </div>
                {catalog.sharedPrefs.map((pref) => {
                  const isOpen =
                    viewMode === "kv" &&
                    isSameStorageSource(activeKvSource?.source, {
                      kind: "device",
                      serial,
                      remotePath: pref.remotePath,
                    });
                  return (
                    <button
                      key={pref.remotePath}
                      type="button"
                      className={`storage-tree-item ${isOpen ? "active" : ""}`}
                      title={pref.remotePath}
                      onClick={() =>
                        guardKvDraftDiscard(() => {
                          void openKvSource(
                            {
                              kind: "device",
                              serial,
                              remotePath: pref.remotePath,
                              runAsPkg: catalog.packageName,
                            },
                            "shared_prefs"
                          );
                        })
                      }
                    >
                      <FileCode2 size={13} aria-hidden="true" />
                      <span className="storage-tree-name mono">{pref.name}</span>
                      <span className="storage-tree-meta">{formatBytes(pref.size)}</span>
                    </button>
                  );
                })}
              </div>

              <div className="storage-section">
                <div className="storage-section-title">
                  <span>{t.storageSectionDataStore}</span>
                  <span>{catalog.dataStores.length}</span>
                </div>
                {catalog.dataStores.map((ds) => {
                  const isOpen =
                    viewMode === "kv" &&
                    isSameStorageSource(activeKvSource?.source, {
                      kind: "device",
                      serial,
                      remotePath: ds.remotePath,
                    });
                  return (
                    <button
                      key={ds.remotePath}
                      type="button"
                      className={`storage-tree-item ${isOpen ? "active" : ""}`}
                      title={ds.remotePath}
                      onClick={() =>
                        guardKvDraftDiscard(() => {
                          void openKvSource(
                            {
                              kind: "device",
                              serial,
                              remotePath: ds.remotePath,
                              runAsPkg: catalog.packageName,
                            },
                            "datastore"
                          );
                        })
                      }
                    >
                      <FileJson size={13} aria-hidden="true" />
                      <span className="storage-tree-name mono">{ds.name}</span>
                      <span className="storage-tree-meta">{formatBytes(ds.size)}</span>
                    </button>
                  );
                })}
              </div>
            </>
          )}

          {catalog &&
            catalog.databases.length === 0 &&
            catalog.sharedPrefs.length === 0 &&
            catalog.dataStores.length === 0 && (
              <div className="storage-empty" style={{ padding: 16 }}>
                {t.storageEmptyCatalog}
              </div>
            )}
          {!catalog && directFiles.length === 0 && (
            <div className="storage-empty" style={{ padding: 16 }}>
              {serial ? t.storageSelectPrompt : t.storageNoOnlineDevice}
            </div>
          )}
        </aside>
  );

  return (
    <>
      <ToolWindowShell
        icon={<Database size={15} strokeWidth={1.7} aria-hidden="true" />}
        title={t.storageWindowTitle}
        badge={
          viewMode === "kv" && kvContent ? (
            <span
              className="storage-readonly-badge"
              style={
                kvContent.editable
                  ? { color: "var(--accent)", borderColor: "color-mix(in srgb, var(--accent) 40%, transparent)" }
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
        errorMsg={errorMsg}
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
        {/* 右侧内容工作区 */}
        <main className="storage-main">
          {viewMode === "sqlite" && snapshot ? (
            <>
              <div className="storage-main-header">
                <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <Database size={14} aria-hidden="true" />
                  <span className="mono" style={{ fontWeight: 600 }}>
                    {snapshot.displayName}
                    {activeTable ? ` / ${activeTable}` : ""}
                  </span>
                  {snapshot.hasWal && (
                    <span
                      className="storage-wal-badge"
                      title={t.storageWalTip(formatBytes(snapshot.walSize))}
                    >
                      {t.storageWalBadge}
                    </span>
                  )}
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    SQLite {snapshot.sqliteVersion} · {formatBytes(snapshot.fileSize)}
                  </span>
                </div>

                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <div className="storage-tabs" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={sqliteTab === "data"}
                      className={`storage-tab-btn ${sqliteTab === "data" ? "active" : ""}`}
                      onClick={() => setSqliteTab("data")}
                    >
                      {t.storageTabData}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={sqliteTab === "sql"}
                      className={`storage-tab-btn ${sqliteTab === "sql" ? "active" : ""}`}
                      onClick={() => setSqliteTab("sql")}
                    >
                      {t.storageTabSql}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={sqliteTab === "schema"}
                      className={`storage-tab-btn ${sqliteTab === "schema" ? "active" : ""}`}
                      onClick={() => setSqliteTab("schema")}
                    >
                      {t.storageTabSchema}
                    </button>
                  </div>

                  {activeSqliteSource && (
                    <button
                      type="button"
                      className="icon-btn"
                      title={t.storageRefreshSnapshot}
                      aria-label={t.storageRefreshSnapshot}
                      onClick={() => void openSqliteSource(activeSqliteSource, activeTable, true)}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>

              {sqliteTab === "data" && (
                <>
                  <div className="storage-subbar">
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <div className="tw-search-wrap" style={{ width: 230 }}>
                        <Search size={13} strokeWidth={1.5} className="tw-search-icon" aria-hidden="true" />
                        <input
                          ref={tableFilterInputRef}
                          className="ij-input tw-search-input"
                          aria-label={t.storageFilterAriaLabel}
                          placeholder={t.storageFilterPlaceholder}
                          value={tableFilter}
                          onChange={(e) => setTableFilter(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === "Enter") {
                              setPageOffset(0);
                              setAppliedTableFilter(tableFilter);
                            } else if (e.key === "Escape" && (tableFilter || appliedTableFilter)) {
                              e.preventDefault();
                              e.stopPropagation();
                              setTableFilter("");
                              setAppliedTableFilter("");
                              setPageOffset(0);
                            }
                          }}
                        />
                        {(tableFilter || appliedTableFilter) && (
                          <button
                            type="button"
                            className="tw-search-clear"
                            title={t.storageClearFilterTip}
                            aria-label={t.storageClearFilterTip}
                            onClick={() => {
                              setTableFilter("");
                              setAppliedTableFilter("");
                              setPageOffset(0);
                              tableFilterInputRef.current?.focus();
                            }}
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                      <button
                        type="button"
                        className="ij-btn"
                        title={t.storageSearchTip}
                        aria-label={t.storageSearchTip}
                        onClick={() => {
                          setPageOffset(0);
                          setAppliedTableFilter(tableFilter);
                        }}
                      >
                        <Search size={12} aria-hidden="true" />
                      </button>
                    </div>

                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      {tableResult && (
                        <>
                          <button
                            type="button"
                            className="ij-btn"
                            onClick={() => void handleExportSqliteResult(tableResult, "csv")}
                          >
                            <Download size={12} aria-hidden="true" />
                            <span>{t.storageExportCsv}</span>
                          </button>
                          <button
                            type="button"
                            className="ij-btn"
                            onClick={() => void handleExportSqliteResult(tableResult, "json")}
                          >
                            <Download size={12} aria-hidden="true" />
                            <span>{t.storageExportJson}</span>
                          </button>
                        </>
                      )}
                      <select
                        className="ij-select"
                        style={{ width: 70 }}
                        aria-label={t.storagePageSizeAriaLabel}
                        value={pageSize}
                        onChange={(e) => {
                          setPageSize(Number(e.target.value));
                          setPageOffset(0);
                        }}
                      >
                        <option value={50}>50</option>
                        <option value={100}>100</option>
                        <option value={200}>200</option>
                      </select>
                      <button
                        type="button"
                        className="icon-btn"
                        title={t.storagePrevPageTip}
                        aria-label={t.storagePrevPageTip}
                        disabled={pageOffset <= 0}
                        onClick={() => setPageOffset((o) => Math.max(0, o - pageSize))}
                      >
                        <ChevronLeft size={14} aria-hidden="true" />
                      </button>
                      <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                        {currentPageNum} / {totalPagesCount}
                      </span>
                      <button
                        type="button"
                        className="icon-btn"
                        title={t.storageNextPageTip}
                        aria-label={t.storageNextPageTip}
                        disabled={!tableResult || pageOffset + pageSize >= tableResult.totalRows}
                        onClick={() => setPageOffset((o) => o + pageSize)}
                      >
                        <ChevronRight size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                  {snapshot.tables.length === 0 ? (
                    <div className="storage-empty">{t.storageTableNoTables}</div>
                  ) : tableError ? (
                    <div className="storage-empty" role="alert" style={{ gap: 10 }}>
                      <span style={{ color: "var(--marker-error)" }}>{tableError}</span>
                      <button
                        type="button"
                        className="ij-btn"
                        onClick={() => setTableReloadNonce((n) => n + 1)}
                      >
                        <RefreshCw size={12} aria-hidden="true" />
                        <span>{t.storageRetryBtn}</span>
                      </button>
                    </div>
                  ) : tableLoading || !tableResult ? (
                    <div className="storage-empty">{busyMsg ?? t.storageLoading}</div>
                  ) : (
                    renderResultTable(tableResult, tableJsonSlices, true)
                  )}
                </>
              )}

              {sqliteTab === "sql" && (
                <>
                  <div className="storage-sql-editor">
                    <textarea
                      className="storage-sql-textarea mono"
                      aria-label={t.storageSqlAriaLabel}
                      value={sqlText}
                      placeholder={t.storageSqlPlaceholder}
                      onChange={(e) => {
                        sqlCustomizedRef.current = true;
                        setSqlText(e.target.value);
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                          e.preventDefault();
                          void handleRunSql();
                        }
                      }}
                    />
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {t.storageSqlHint}
                      </span>
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        {sqlResult && (
                          <>
                            <button
                              type="button"
                              className="ij-btn"
                              onClick={() => void handleExportSqliteResult(sqlResult, "csv")}
                            >
                              {t.storageExportCsv}
                            </button>
                            <button
                              type="button"
                              className="ij-btn"
                              onClick={() => void handleExportSqliteResult(sqlResult, "json")}
                            >
                              {t.storageExportJson}
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="ij-btn primary"
                          disabled={isRunningSql || !sqlText.trim()}
                          onClick={() => void handleRunSql()}
                        >
                          <Play size={12} aria-hidden="true" />
                          <span>{isRunningSql ? t.storageLoading : t.storageRunSqlBtn}</span>
                        </button>
                      </div>
                    </div>
                    {(() => {
                      const historyKey = getStorageSourceKey(activeSqliteSource);
                      const items = historyKey ? sqlHistoryMap[historyKey] ?? [] : [];
                      if (items.length === 0) return null;
                      return (
                        <div className="storage-sql-history">
                          <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                            {t.storageSqlHistoryLabel}:
                          </span>
                          {items.map((q, idx) => (
                            <button
                              key={`${idx}-${q.slice(0, 24)}`}
                              type="button"
                              className="storage-sql-history-chip mono"
                              title={q}
                              onClick={() => {
                                sqlCustomizedRef.current = true;
                                setSqlText(q);
                              }}
                            >
                              {q.replace(/\s+/g, " ")}
                            </button>
                          ))}
                          <button
                            type="button"
                            className="ij-btn"
                            style={{ height: 20, fontSize: 10.5, padding: "0 6px" }}
                            onClick={() => {
                              setSqlHistoryMap((prev) => {
                                const next = { ...prev };
                                delete next[historyKey];
                                saveSqlHistoryMap(next);
                                return next;
                              });
                            }}
                          >
                            {t.storageSqlHistoryClear}
                          </button>
                        </div>
                      );
                    })()}
                  </div>
                  {sqlResult ? (
                    renderResultTable(sqlResult, sqlJsonSlices, false)
                  ) : (
                    <div className="storage-empty">{t.storageSqlPlaceholder}</div>
                  )}
                </>
              )}

              {sqliteTab === "schema" && (
                <div style={{ padding: 12, overflow: "auto", display: "flex", flexDirection: "column", gap: 12 }}>
                  {activeTableMeta ? (
                    <>
                      <table className="storage-table" style={{ width: "100%" }}>
                        <thead>
                          <tr>
                            <th>{t.storageColumnName}</th>
                            <th>{t.storageColumnType}</th>
                            <th>{t.storageColumnNotNull}</th>
                            <th>{t.storageColumnDefault}</th>
                            <th>{t.storageColumnPk}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {activeTableMeta.columns.map((c) => (
                            <tr key={c.name}>
                              <td className="mono">{c.name}</td>
                              <td className="mono">{c.colType || "-"}</td>
                              <td>{c.notNull ? t.storageYes : t.storageNo}</td>
                              <td className="mono">{c.defaultValue ?? "-"}</td>
                              <td>{c.primaryKey ? "PK" : ""}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      <div>
                        <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)", marginBottom: 6 }}>
                          {t.storageDdlTitle}
                        </div>
                        <pre className="storage-ddl-box mono">{activeTableMeta.sql || "-"}</pre>
                      </div>
                    </>
                  ) : (
                    <div className="storage-empty">{t.storageTableNoTables}</div>
                  )}
                </div>
              )}
            </>
          ) : viewMode === "kv" && kvContent ? (
            <>
              <div className="storage-main-header">
                <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <FileCode2 size={14} aria-hidden="true" />
                  <span className="mono" style={{ fontWeight: 600 }}>
                    {kvContent.displayName}
                  </span>
                  <span className="storage-readonly-badge">
                    {schemaLabel(kvContent.detectedSchema)}
                  </span>
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    {formatBytes(kvContent.fileSize)}
                  </span>
                </div>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <div className="tw-search-wrap" style={{ width: 230 }}>
                    <Search size={13} strokeWidth={1.5} className="tw-search-icon" aria-hidden="true" />
                    <input
                      ref={kvFilterInputRef}
                      className="ij-input tw-search-input"
                      aria-label={t.storageFilterAriaLabel}
                      placeholder={t.storageKvFilterPlaceholder}
                      value={kvFilter}
                      onChange={(e) => setKvFilter(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Escape" && kvFilter) {
                          e.preventDefault();
                          e.stopPropagation();
                          setKvFilter("");
                        }
                      }}
                    />
                    {kvFilter && (
                      <button
                        type="button"
                        className="tw-search-clear"
                        title={t.storageClearFilterTip}
                        aria-label={t.storageClearFilterTip}
                        onClick={() => {
                          setKvFilter("");
                          kvFilterInputRef.current?.focus();
                        }}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  <button type="button" className="ij-btn" onClick={() => void handleExportKvJson()}>
                    <Download size={12} aria-hidden="true" />
                    <span>{t.storageExportJson}</span>
                  </button>
                  {kvContent.editable && (
                    <button
                      type="button"
                      className="ij-btn"
                      onClick={() => {
                        setAddingKv((v) => !v);
                        setEditingKvKey(null);
                      }}
                    >
                      <Plus size={12} aria-hidden="true" />
                      <span>{t.storageKvAddBtn}</span>
                    </button>
                  )}
                  {activeKvSource && (
                    <button
                      type="button"
                      className="icon-btn"
                      title={t.storageRefreshSnapshot}
                      aria-label={t.storageRefreshSnapshot}
                      onClick={() =>
                        guardKvDraftDiscard(() => {
                          void openKvSource(activeKvSource.source, activeKvSource.kind);
                        })
                      }
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>

              {kvDraftEntries !== null && (
                <div className="storage-kv-draft-bar">
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <strong>{t.storageKvPendingChanges(kvPendingChangeCount)}</strong>
                    {activeKvSource?.source.kind === "device" && (
                      <>
                        <span style={{ color: "var(--text-secondary)", fontSize: 11 }}>
                          {t.storageKvForceStopNotice}
                        </span>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={kvRestartAfterSave}
                            onChange={(e) => setKvRestartAfterSave(e.target.checked)}
                          />
                          <span>{t.storageKvRestartAfterSave}</span>
                        </label>
                      </>
                    )}
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      className="ij-btn"
                      disabled={isSavingKv}
                      onClick={() => {
                        setKvDraftEntries(null);
                        setEditingKvKey(null);
                        setAddingKv(false);
                        setErrorMsg(null);
                      }}
                    >
                      {t.storageKvDiscardBtn}
                    </button>
                    <button
                      type="button"
                      className="ij-btn primary"
                      disabled={isSavingKv || kvPendingChangeCount === 0}
                      onClick={() => void handleSaveKvDraft()}
                    >
                      <Save size={12} aria-hidden="true" />
                      <span>{isSavingKv ? t.storageLoading : t.storageKvSaveBtn}</span>
                    </button>
                  </div>
                </div>
              )}

              {addingKv && kvContent.editable && (
                <div
                  className="storage-kv-add-bar"
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                      e.preventDefault();
                      setAddingKv(false);
                    }
                  }}
                >
                  <input
                    type="text"
                    autoFocus
                    className="ij-input mono"
                    style={{ width: 180 }}
                    placeholder={t.storageKvKeyPlaceholder}
                    aria-label={t.storageKvKeyPlaceholder}
                    value={newKvKey}
                    onChange={(e) => setNewKvKey(e.target.value)}
                  />
                  <select
                    className="ij-select mono"
                    style={{ width: 116 }}
                    aria-label={t.storageTypeCol}
                    value={newKvType}
                    onChange={(e) => {
                      const nextType = e.target.value;
                      setNewKvType(nextType);
                      if (nextType === "boolean" && !newKvValue) setNewKvValue("true");
                      if (nextType === "string_set" && !newKvValue) setNewKvValue("[]");
                    }}
                  >
                    {kvAvailableTypes.map((tp) => (
                      <option key={tp} value={tp}>
                        {tp}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    className="ij-input mono"
                    style={{ flex: 1, minWidth: 160 }}
                    placeholder={
                      newKvType === "string_set"
                        ? t.storageKvStringSetHint
                        : t.storageKvValuePlaceholder
                    }
                    aria-label={
                      newKvType === "string_set"
                        ? t.storageKvStringSetHint
                        : t.storageKvValuePlaceholder
                    }
                    value={newKvValue}
                    onChange={(e) => setNewKvValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                        e.preventDefault();
                        handleAddKvEntry();
                      }
                    }}
                  />
                  <button type="button" className="ij-btn primary" onClick={handleAddKvEntry}>
                    {t.storageKvAddBtn}
                  </button>
                  <button type="button" className="ij-btn" onClick={() => setAddingKv(false)}>
                    {t.cancel}
                  </button>
                </div>
              )}

              {filteredKvEntries.length === 0 ? (
                <div className="storage-empty">{t.storageEmptyRows}</div>
              ) : (
                <div ref={kvScrollRef} className="storage-table-wrap">
                  <table className="storage-table">
                    <thead>
                      <tr>
                        <th>{t.storageKeyCol}</th>
                        <th>{t.storageTypeCol}</th>
                        <th style={{ width: kvContent.editable ? "52%" : "60%" }}>{t.storageValueCol}</th>
                        {kvContent.editable && <th style={{ width: 68 }} />}
                      </tr>
                    </thead>
                    <tbody>
                      {(() => {
                        const vItems = kvVirtualizer.getVirtualItems();
                        const topPad = vItems.length > 0 ? vItems[0].start : 0;
                        const bottomPad =
                          vItems.length > 0
                            ? Math.max(
                                0,
                                kvVirtualizer.getTotalSize() - vItems[vItems.length - 1].end
                              )
                            : 0;
                        const colCount = kvContent.editable ? 4 : 3;
                        return (
                          <>
                            {topPad > 0 && (
                              <tr aria-hidden="true">
                                <td colSpan={colCount} style={{ height: topPad, padding: 0, border: "none" }} />
                              </tr>
                            )}
                            {vItems.map((vItem) => {
                              const item = filteredKvEntries[vItem.index];
                              if (!item) return null;
                              const isEditing = editingKvKey === item.key;
                              const isBytes = item.valueType === "bytes";
                              return (
                                <tr
                                  key={`${item.key}-${vItem.index}`}
                                  data-index={vItem.index}
                                  ref={kvVirtualizer.measureElement}
                                >
                                  <td
                                    className="mono"
                                    style={{ fontWeight: 500 }}
                                    onClick={() => {
                                      if (window.getSelection()?.toString()) return;
                                      void copyText(item.key)
                                        .then(() => showToast(t.storageCopiedCell))
                                        .catch(() => {});
                                    }}
                                  >
                                    {item.key}
                                  </td>
                                  <td>
                                    <span className="storage-type-pill mono">{item.valueType}</span>
                                  </td>
                                  <td
                                    onClick={() => {
                                      if (isEditing) return;
                                      if (window.getSelection()?.toString()) return;
                                      if (item.value.length > MAX_CELL_PREVIEW_CHARS) {
                                        setCellDetail({
                                          label: item.key,
                                          value: item.value,
                                        });
                                      }
                                      if (item.value) {
                                        void copyText(item.value)
                                          .then(() => showToast(t.storageCopiedCell))
                                          .catch(() => {});
                                      }
                                    }}
                                  >
                                    {isEditing ? (
                                      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                                        {item.valueType === "boolean" ? (
                                          <select
                                            className="ij-select mono"
                                            style={{ height: 22 }}
                                            autoFocus
                                            value={editKvValue}
                                            onChange={(e) => setEditKvValue(e.target.value)}
                                          >
                                            <option value="true">true</option>
                                            <option value="false">false</option>
                                          </select>
                                        ) : (
                                          <input
                                            type="text"
                                            className="ij-input mono"
                                            style={{ flex: 1, height: 22, minWidth: 120 }}
                                            autoFocus
                                            value={editKvValue}
                                            onChange={(e) => setEditKvValue(e.target.value)}
                                            onKeyDown={(e) => {
                                              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                              if (e.key === "Enter") {
                                                e.preventDefault();
                                                handleCommitKvEdit(item.key, item.valueType);
                                              } else if (e.key === "Escape") {
                                                e.preventDefault();
                                                setEditingKvKey(null);
                                              }
                                            }}
                                          />
                                        )}
                                        <button
                                          type="button"
                                          className="ij-btn primary"
                                          style={{ height: 22, fontSize: 11, padding: "0 7px" }}
                                          onClick={() => handleCommitKvEdit(item.key, item.valueType)}
                                        >
                                          OK
                                        </button>
                                        <button
                                          type="button"
                                          className="ij-btn"
                                          style={{ height: 22, fontSize: 11, padding: "0 6px" }}
                                          onClick={() => setEditingKvKey(null)}
                                        >
                                          {t.cancel}
                                        </button>
                                      </div>
                                    ) : (
                                      <>
                                        {item.jsonSlice && (
                                          <button
                                            type="button"
                                            className="json-chip-btn"
                                            title={t.storageViewJsonTip}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              const formatted = formatJsonSlice(item.value, item.jsonSlice!);
                                              if (formatted) setJsonModalText(formatted);
                                            }}
                                          >
                                            {"{JSON}"}
                                          </button>
                                        )}
                                        <span className="mono">{truncatePreviewText(item.value).display}</span>
                                      </>
                                    )}
                                  </td>
                                  {kvContent.editable && (
                                    <td style={{ whiteSpace: "nowrap", textAlign: "right" }}>
                                      <button
                                        type="button"
                                        className="icon-btn storage-kv-action-btn"
                                        title={isBytes ? t.storageKvBytesReadOnlyTip : t.storageKvEditTip}
                                        aria-label={isBytes ? t.storageKvBytesReadOnlyTip : t.storageKvEditTip}
                                        disabled={isBytes || isSavingKv}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setEditingKvKey(item.key);
                                          setEditKvValue(item.value);
                                          setAddingKv(false);
                                        }}
                                      >
                                        <Pencil size={11} aria-hidden="true" />
                                      </button>
                                      <button
                                        type="button"
                                        className="icon-btn storage-kv-action-btn"
                                        title={t.storageKvDeleteTip}
                                        aria-label={t.storageKvDeleteTip}
                                        disabled={isSavingKv}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleDeleteKvKey(item.key);
                                        }}
                                      >
                                        <Trash2 size={11} aria-hidden="true" />
                                      </button>
                                    </td>
                                  )}
                                </tr>
                              );
                            })}
                            {bottomPad > 0 && (
                              <tr aria-hidden="true">
                                <td colSpan={colCount} style={{ height: bottomPad, padding: 0, border: "none" }} />
                              </tr>
                            )}
                          </>
                        );
                      })()}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          ) : (
            <div className="storage-empty">
              <Database size={28} strokeWidth={1.3} style={{ opacity: 0.45 }} aria-hidden="true" />
              <span>{busyMsg ?? (serial ? t.storageSelectPrompt : t.storageNoOnlineDevice)}</span>
            </div>
          )}

          {cellDetail && (
            <div className="storage-cell-detail">
              <div className="storage-cell-detail-header">
                <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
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
                    <Copy size={12} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 22, height: 22 }}
                    title={t.close}
                    aria-label={t.close}
                    onClick={() => setCellDetail(null)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </div>
              </div>
              <pre className="storage-cell-detail-body mono">{cellDetail.value}</pre>
            </div>
          )}
        </main>
      </ToolWindowShell>

      {jsonModalText !== null && (
        <JsonViewerModal
          t={t}
          jsonText={jsonModalText}
          onClose={() => setJsonModalText(null)}
        />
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
            setAddingKv(false);
            action();
          }}
        />
      )}
    </>
  );
};

export default StorageInspectorApp;
