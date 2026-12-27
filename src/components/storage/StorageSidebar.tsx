/**
 * @file 应用存储检查器左侧导航栏组件
 * 展示直接打开文件列表（含 WAL 徽章与移除按钮）以及设备应用沙盒扫描出的 SQLite / SharedPreferences / DataStore 文件树。
 */
import React from "react";
import {
  ChevronDown,
  ChevronRight,
  Database,
  FileCode2,
  FileJson,
  Table2,
  X,
} from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type {
  AppStorageCatalog,
  SqliteSnapshotInfo,
  StorageKind,
  StorageOpenSource,
} from "../../types";
import { formatBytes } from "../../utils/formatters";
import { isSameStorageSource, type DirectFileItem } from "../../utils/storageHelpers";

export interface StorageSidebarProps {
  t: I18nMessages;
  serial: string;
  viewMode: "none" | "sqlite" | "kv";
  directFiles: DirectFileItem[];
  catalog: AppStorageCatalog | null;
  snapshot: SqliteSnapshotInfo | null;
  activeSqliteSource: StorageOpenSource | null;
  activeKvSource: { source: StorageOpenSource; kind: StorageKind } | null;
  activeTable: string;
  isSavingKv: boolean;
  onSelectDirectFile: (item: DirectFileItem) => void;
  onRemoveDirectFile: (item: DirectFileItem, isActive: boolean) => void;
  onSelectCatalogDatabase: (remotePath: string, runAsPkg: string) => void;
  onSelectCatalogKv: (remotePath: string, runAsPkg: string, kind: StorageKind) => void;
  onSelectTable: (tableName: string) => void;
}

/**
 * 存储检查器左侧文件与数据表导航树。
 */
export const StorageSidebar: React.FC<StorageSidebarProps> = React.memo(
  ({
    t,
    serial,
    viewMode,
    directFiles,
    catalog,
    snapshot,
    activeSqliteSource,
    activeKvSource,
    activeTable,
    isSavingKv,
    onSelectDirectFile,
    onRemoveDirectFile,
    onSelectCatalogDatabase,
    onSelectCatalogKv,
    onSelectTable,
  }) => {
    const renderTableList = (tables: SqliteSnapshotInfo["tables"]) =>
      tables.map((tb) => (
        <button
          key={tb.name}
          type="button"
          className={`storage-tree-item table-row ${activeTable === tb.name ? "active" : ""}`}
          onClick={() => onSelectTable(tb.name)}
        >
          <Table2 size={12} strokeWidth={1.5} aria-hidden="true" />
          <span className="storage-tree-name mono">{tb.name}</span>
          <span className="storage-tree-meta">{tb.rowCount}</span>
        </button>
      ));

    return (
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
                      onClick={() => onSelectDirectFile(item)}
                    >
                      {item.kind === "sqlite" ? (
                        <>
                          {isActive ? (
                            <ChevronDown size={12} strokeWidth={1.6} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={12} strokeWidth={1.6} aria-hidden="true" />
                          )}
                          <Database size={13} strokeWidth={1.5} aria-hidden="true" />
                        </>
                      ) : item.kind === "datastore" ? (
                        <FileJson size={13} strokeWidth={1.5} aria-hidden="true" />
                      ) : (
                        <FileCode2 size={13} strokeWidth={1.5} aria-hidden="true" />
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
                      onClick={() => onRemoveDirectFile(item, isActive)}
                    >
                      <X size={11} strokeWidth={1.5} aria-hidden="true" />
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
                      onClick={() => onSelectCatalogDatabase(db.remotePath, catalog.packageName)}
                    >
                      {isOpen ? (
                        <ChevronDown size={12} strokeWidth={1.6} aria-hidden="true" />
                      ) : (
                        <ChevronRight size={12} strokeWidth={1.6} aria-hidden="true" />
                      )}
                      <Database size={13} strokeWidth={1.5} aria-hidden="true" />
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
                      onSelectCatalogKv(pref.remotePath, catalog.packageName, "shared_prefs")
                    }
                  >
                    <FileCode2 size={13} strokeWidth={1.5} aria-hidden="true" />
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
                      onSelectCatalogKv(ds.remotePath, catalog.packageName, "datastore")
                    }
                  >
                    <FileJson size={13} strokeWidth={1.5} aria-hidden="true" />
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
  }
);
