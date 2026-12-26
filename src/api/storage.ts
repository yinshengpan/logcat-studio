/**
 * @file 应用存储检查器（SQLite / SharedPreferences / DataStore）IPC 子模块
 * 对应后端 `src-tauri/src/session/storage_inspector.rs` 与 `lib.rs` 存储窗口命令。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AppStorageCatalog,
  KvEntry,
  KvFileContent,
  SqliteQueryResult,
  SqliteSnapshotInfo,
  StorageKind,
  StorageOpenSource,
  StorageWindowLaunch,
} from "../types";

/** 打开或聚焦独立的「应用存储检查器」窗口 */
export function openStorageWindow(launch?: StorageWindowLaunch): Promise<void> {
  return invoke<void>("open_storage_window", { launch: launch ?? null });
}

/** 关闭独立「应用存储检查器」窗口 */
export function closeStorageWindow(): Promise<void> {
  return invoke<void>("close_storage_window");
}

/** 同步独立「应用存储检查器」窗口是否存在未保存的 KV 草稿（供原生关窗拦截确认） */
export function setStorageWindowDirty(dirty: boolean): Promise<void> {
  return invoke<void>("set_storage_window_dirty", { dirty });
}

/** 原子消费独立「应用存储检查器」窗口挂载时的初始启动目标 */
export function takePendingStorageLaunch(): Promise<StorageWindowLaunch | null> {
  return invoke<StorageWindowLaunch | null>("take_pending_storage_launch");
}

/** 扫描设备指定应用包名下的 SQLite、SharedPreferences 与 DataStore 文件清单 */
export function storageListAppFiles(
  serial: string,
  packageName: string,
  userId?: string | null
): Promise<AppStorageCatalog> {
  return invoke<AppStorageCatalog>("storage_list_app_files", {
    serial,
    packageName,
    userId: userId || null,
  });
}

/** 拉取或打开 SQLite 数据库只读快照（设备端自动连带 -wal / -shm） */
export function storageOpenSqlite(source: StorageOpenSource): Promise<SqliteSnapshotInfo> {
  return invoke<SqliteSnapshotInfo>("storage_open_sqlite", { source });
}

/** 分页查询 SQLite 快照中的表或视图 */
export function storageQuerySqliteTable(params: {
  snapshotId: string;
  tableName: string;
  limit: number;
  offset: number;
  orderBy?: string | null;
  orderDir?: "ASC" | "DESC" | null;
  filterText?: string | null;
}): Promise<SqliteQueryResult> {
  return invoke<SqliteQueryResult>("storage_query_sqlite_table", {
    snapshotId: params.snapshotId,
    tableName: params.tableName,
    limit: params.limit,
    offset: params.offset,
    orderBy: params.orderBy || null,
    orderDir: params.orderDir || null,
    filterText: params.filterText || null,
  });
}

/** 在 SQLite 只读快照上执行自定义 SELECT / WITH / PRAGMA / EXPLAIN SQL */
export function storageExecSqliteSql(
  snapshotId: string,
  sql: string,
  maxRows = 500
): Promise<SqliteQueryResult> {
  return invoke<SqliteQueryResult>("storage_exec_sqlite_sql", {
    snapshotId,
    sql,
    maxRows,
  });
}

/** 读取并解析 SharedPreferences XML 或 Jetpack DataStore 文件 */
export function storageReadKvFile(
  source: StorageOpenSource,
  format: StorageKind
): Promise<KvFileContent> {
  return invoke<KvFileContent>("storage_read_kv_file", { source, format });
}

/** 将编辑后的 SharedPreferences XML 或 Preferences DataStore 写回目标文件（设备端自动强停应用并按 `baseEntries` 做三方 diff 合并） */
export function storageWriteKvFile(params: {
  source: StorageOpenSource;
  format: StorageKind;
  entries: KvEntry[];
  restartApp: boolean;
  baseEntries?: KvEntry[];
}): Promise<KvFileContent> {
  return invoke<KvFileContent>("storage_write_kv_file", params);
}

/** 导出存储检查器查询结果到 `.csv`（自动加 UTF-8 BOM）或 `.json` 文件 */
export function storageExportFile(filePath: string, content: string): Promise<void> {
  return invoke<void>("storage_export_file", { filePath, content });
}

/** 监听主窗口向独立「应用存储检查器」投递的新目标文件事件 */
export function onStorageOpenTarget(
  handler: (launch: StorageWindowLaunch) => void
): Promise<UnlistenFn> {
  return listen<StorageWindowLaunch>("storage-open-target", (ev) => handler(ev.payload));
}

/** 监听操作系统关闭按钮触发的独立「应用存储检查器」未保存草稿关闭确认请求 */
export function onStorageCloseRequested(handler: () => void): Promise<UnlistenFn> {
  return listen("storage-close-requested", () => handler());
}
