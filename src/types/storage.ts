/**
 * @file 应用存储检查器（SQLite / SharedPreferences / DataStore）类型模块。
 */

/** 应用存储检查器 - 存储文件类型 */
export type StorageKind = "sqlite" | "shared_prefs" | "datastore";

/** 跨窗口启动/聚焦「应用存储检查器」时的目标载荷 */
export interface StorageWindowLaunch {
  serial?: string | null;
  packageName?: string | null;
  remotePath?: string | null;
  localPath?: string | null;
  localPaths?: string[] | null;
  kind?: StorageKind | null;
}

/** 打开 SQLite 或 KV 文件的数据来源 */
export type StorageOpenSource =
  | {
      kind: "device";
      serial: string;
      remotePath: string;
      runAsPkg?: string | null;
    }
  | {
      kind: "local";
      localPath: string;
    };

/** 应用私有目录下的单个存储文件项 */
export interface StorageFileEntry {
  name: string;
  remotePath: string;
  size: number;
  modified: string;
  kind: StorageKind;
  hasWal: boolean;
  walSize: number;
}

/** 应用存储文件分类清单 */
export interface AppStorageCatalog {
  packageName: string;
  userId?: string | null;
  databases: StorageFileEntry[];
  sharedPrefs: StorageFileEntry[];
  dataStores: StorageFileEntry[];
}

/** SQLite 表列元信息 */
export interface SqliteColumnInfo {
  name: string;
  colType: string;
  notNull: boolean;
  defaultValue?: string | null;
  primaryKey: boolean;
}

/** SQLite 表或视图元信息 */
export interface SqliteTableMeta {
  name: string;
  tableType: string;
  rowCount: number;
  sql: string;
  columns: SqliteColumnInfo[];
}

/** SQLite 快照概览 */
export interface SqliteSnapshotInfo {
  snapshotId: string;
  displayName: string;
  sourcePath: string;
  fileSize: number;
  hasWal: boolean;
  walSize: number;
  sqliteVersion: string;
  tables: SqliteTableMeta[];
}

/** SQLite 单元格值（与 Rust tagged enum 一一对应） */
export type SqliteCellValue =
  | { kind: "null" }
  | { kind: "integer"; value: number }
  | { kind: "real"; value: number }
  | { kind: "text"; value: { text: string; truncated: boolean } }
  | { kind: "blob"; value: { size: number; hexPreview: string } };

/** SQLite 查询结果 */
export interface SqliteQueryResult {
  columns: string[];
  rows: SqliteCellValue[][];
  totalRows: number;
  elapsedMs: number;
  truncated: boolean;
}

/** SharedPreferences / DataStore 解析后的单条键值 */
export interface KvEntry {
  key: string;
  valueType: string;
  value: string;
}

/** SharedPreferences / DataStore 文件解析结果 */
export interface KvFileContent {
  displayName: string;
  sourcePath: string;
  fileSize: number;
  format: string;
  detectedSchema: string;
  entries: KvEntry[];
  /** 是否允许编辑写回（仅明文 SharedPreferences XML 与 Preferences DataStore 为 true） */
  editable: boolean;
  /** 只读原因标识（如 `encrypted_shared_prefs` / `proto_wire_readonly`） */
  readOnlyReason?: string | null;
}

