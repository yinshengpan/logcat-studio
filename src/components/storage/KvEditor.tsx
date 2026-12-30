/**
 * @file 应用存储检查器 SharedPreferences / DataStore KV 检视与编辑组件
 * 支持关键字筛选、JSON 导出、草稿增删改、应用强停写回确认条及虚拟化长列表渲染。
 */
import React, { useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Download,
  FileCode2,
  FileJson,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { I18nMessages } from "../../i18n";
import { IS_MAC } from "../../utils/hostPlatform";
import type { KvEntry, KvFileContent, StorageKind, StorageOpenSource } from "../../types";
import { copyText } from "../../utils/clipboard";
import { formatBytes, formatJsonSlice, type JsonPayloadSlice } from "../../utils/formatters";
import { MAX_CELL_PREVIEW_CHARS, truncatePreviewText } from "../../utils/storageHelpers";

export interface KvEntryWithJson extends KvEntry {
  jsonSlice: JsonPayloadSlice | null;
}

export interface KvEditorProps {
  t: I18nMessages;
  kvContent: KvFileContent;
  activeKvSource: { source: StorageOpenSource; kind: StorageKind } | null;
  filteredEntries: KvEntryWithJson[];
  kvFilter: string;
  kvFilterInputRef: React.RefObject<HTMLInputElement | null>;
  onChangeKvFilter: (val: string) => void;
  onExportJson: () => void;
  onRefresh: () => void;
  // Draft & inline editing
  hasDraft: boolean;
  pendingChangeCount: number;
  isSavingKv: boolean;
  kvRestartAfterSave: boolean;
  onChangeRestartAfterSave: (val: boolean) => void;
  onDiscardDraft: () => void;
  onSaveDraft: () => void;
  // Add entry bar
  addingKv: boolean;
  onToggleAdd: () => void;
  onCancelAdd: () => void;
  newKvKey: string;
  newKvType: string;
  newKvValue: string;
  availableTypes: string[];
  onChangeNewKvKey: (val: string) => void;
  onChangeNewKvType: (val: string) => void;
  onChangeNewKvValue: (val: string) => void;
  onAddEntry: () => void;
  // Row edit / delete
  editingKvKey: string | null;
  editKvValue: string;
  onStartEdit: (key: string, value: string) => void;
  onChangeEditValue: (val: string) => void;
  onCommitEdit: (key: string, valueType: string) => void;
  onCancelEdit: () => void;
  onDeleteKey: (key: string) => void;
  // Preview callbacks
  onOpenJsonModal: (formatted: string) => void;
  onOpenCellDetail: (detail: { label: string; value: string }) => void;
  onCopiedToast: () => void;
}

/**
 * SharedPreferences XML / Jetpack DataStore 键值对虚拟列表检视与编辑器。
 */
export const KvEditor: React.FC<KvEditorProps> = ({
  t,
  kvContent,
  activeKvSource,
  filteredEntries,
  kvFilter,
  kvFilterInputRef,
  onChangeKvFilter,
  onExportJson,
  onRefresh,
  hasDraft,
  pendingChangeCount,
  isSavingKv,
  kvRestartAfterSave,
  onChangeRestartAfterSave,
  onDiscardDraft,
  onSaveDraft,
  addingKv,
  onToggleAdd,
  onCancelAdd,
  newKvKey,
  newKvType,
  newKvValue,
  availableTypes,
  onChangeNewKvKey,
  onChangeNewKvType,
  onChangeNewKvValue,
  onAddEntry,
  editingKvKey,
  editKvValue,
  onStartEdit,
  onChangeEditValue,
  onCommitEdit,
  onCancelEdit,
  onDeleteKey,
  onOpenJsonModal,
  onOpenCellDetail,
  onCopiedToast,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);

  const kvVirtualizer = useVirtualizer({
    count: filteredEntries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 28,
    overscan: 20,
  });

  const schemaLabel =
    kvContent.detectedSchema === "shared_prefs_xml"
      ? t.storageSchemaPrefsXml
      : kvContent.detectedSchema === "preferences_datastore"
        ? t.storageSchemaPrefsDs
        : t.storageSchemaProtoWire;

  const vItems = kvVirtualizer.getVirtualItems();
  const topPad = vItems.length > 0 ? vItems[0].start : 0;
  const bottomPad =
    vItems.length > 0
      ? Math.max(0, kvVirtualizer.getTotalSize() - vItems[vItems.length - 1].end)
      : 0;
  const colCount = kvContent.editable ? 4 : 3;

  return (
    <>
      <div className="storage-main-header">
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          {activeKvSource?.kind === "datastore" ? (
            <FileJson size={14} strokeWidth={1.6} aria-hidden="true" />
          ) : (
            <FileCode2 size={14} strokeWidth={1.6} aria-hidden="true" />
          )}
          <span className="mono" style={{ fontWeight: 600 }}>
            {kvContent.displayName}
          </span>
          <span className="storage-readonly-badge">{schemaLabel}</span>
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
              onChange={(e) => onChangeKvFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Escape" && kvFilter) {
                  e.preventDefault();
                  e.stopPropagation();
                  onChangeKvFilter("");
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
                  onChangeKvFilter("");
                  kvFilterInputRef.current?.focus();
                }}
              >
                <X size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
          </div>
          <button type="button" className="ij-btn" onClick={onExportJson}>
            <Download size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.storageExportJson}</span>
          </button>
          {kvContent.editable && (
            <button type="button" className="ij-btn" onClick={onToggleAdd}>
              <Plus size={12} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.storageKvAddBtn}</span>
            </button>
          )}
          {activeKvSource && (
            <button
              type="button"
              className="icon-btn"
              title={t.storageRefreshSnapshot}
              aria-label={t.storageRefreshSnapshot}
              onClick={onRefresh}
            >
              <RefreshCw size={13} strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {hasDraft && (
        <div className="storage-kv-draft-bar">
          <div style={{ display: "inline-flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <strong>{t.storageKvPendingChanges(pendingChangeCount)}</strong>
            {activeKvSource?.source.kind === "device" && (
              <>
                <span style={{ color: "var(--text-secondary)", fontSize: 11 }}>
                  {t.storageKvForceStopNotice}
                </span>
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    fontSize: 11,
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={kvRestartAfterSave}
                    onChange={(e) => onChangeRestartAfterSave(e.target.checked)}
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
              onClick={onDiscardDraft}
            >
              {t.storageKvDiscardBtn}
            </button>
            <button
              type="button"
              className="ij-btn primary"
              disabled={isSavingKv || pendingChangeCount === 0}
              onClick={onSaveDraft}
            >
              <Save size={12} strokeWidth={1.5} aria-hidden="true" />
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
              onCancelAdd();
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
            onChange={(e) => onChangeNewKvKey(e.target.value)}
          />
          <select
            className="ij-select mono"
            style={{ width: 116 }}
            aria-label={t.storageTypeCol}
            value={newKvType}
            onChange={(e) => onChangeNewKvType(e.target.value)}
          >
            {availableTypes.map((tp) => (
              <option key={tp} value={tp}>
                {tp}
              </option>
            ))}
          </select>
          {newKvType === "boolean" ? (
            <select
              className="ij-select mono"
              style={{ width: 120 }}
              aria-label={t.storageKvValuePlaceholder}
              value={newKvValue === "false" ? "false" : "true"}
              disabled={isSavingKv}
              onChange={(e) => onChangeNewKvValue(e.target.value)}
            >
              <option value="true">true</option>
              <option value="false">false</option>
            </select>
          ) : newKvType === "string" || newKvType === "string_set" ? (
            <textarea
              rows={newKvValue.includes("\n") ? Math.min(4, newKvValue.split("\n").length) : 1}
              className="ij-input mono"
              style={{ flex: 1, minWidth: 160, resize: "vertical", minHeight: 26, paddingTop: 4, paddingBottom: 4 }}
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
              disabled={isSavingKv}
              onChange={(e) => onChangeNewKvValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (!isSavingKv) onAddEntry();
                }
              }}
            />
          ) : (
            <input
              type="text"
              className="ij-input mono"
              style={{ flex: 1, minWidth: 160 }}
              placeholder={t.storageKvValuePlaceholder}
              aria-label={t.storageKvValuePlaceholder}
              value={newKvValue}
              disabled={isSavingKv}
              onChange={(e) => onChangeNewKvValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  if (!isSavingKv) onAddEntry();
                }
              }}
            />
          )}
          <button
            type="button"
            className="ij-btn primary"
            disabled={isSavingKv}
            onClick={onAddEntry}
          >
            {t.storageKvAddBtn}
          </button>
          <button type="button" className="ij-btn" onClick={onCancelAdd}>
            {t.cancel}
          </button>
        </div>
      )}

      {filteredEntries.length === 0 ? (
        <div className="storage-empty">{t.storageEmptyRows}</div>
      ) : (
        <div ref={scrollRef} className="storage-table-wrap">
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
              {topPad > 0 && (
                <tr aria-hidden="true">
                  <td colSpan={colCount} style={{ height: topPad, padding: 0, border: "none" }} />
                </tr>
              )}
              {vItems.map((vItem) => {
                const item = filteredEntries[vItem.index];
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
                          .then(onCopiedToast)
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
                          onOpenCellDetail({ label: item.key, value: item.value });
                        }
                        if (item.value) {
                          void copyText(item.value)
                            .then(onCopiedToast)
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
                              aria-label={item.key}
                              autoFocus
                              value={editKvValue}
                              onChange={(e) => onChangeEditValue(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  onCommitEdit(item.key, item.valueType);
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  onCancelEdit();
                                }
                              }}
                            >
                              <option value="true">true</option>
                              <option value="false">false</option>
                            </select>
                          ) : item.valueType === "string" || item.valueType === "string_set" ? (
                            <textarea
                              rows={
                                editKvValue.includes("\n")
                                  ? Math.min(6, Math.max(2, editKvValue.split("\n").length))
                                  : 2
                              }
                              className="ij-input mono"
                              style={{ flex: 1, minWidth: 160, resize: "vertical", minHeight: 38 }}
                              aria-label={item.key}
                              autoFocus
                              value={editKvValue}
                              onChange={(e) => onChangeEditValue(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                if (
                                  e.key === "Enter" &&
                                  (((IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
                                    !e.altKey) ||
                                    (!e.shiftKey && !editKvValue.includes("\n")))
                                ) {
                                  e.preventDefault();
                                  onCommitEdit(item.key, item.valueType);
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  onCancelEdit();
                                }
                              }}
                            />
                          ) : (
                            <input
                              type="text"
                              className="ij-input mono"
                              style={{ flex: 1, height: 22, minWidth: 120 }}
                              aria-label={item.key}
                              autoFocus
                              value={editKvValue}
                              onChange={(e) => onChangeEditValue(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  onCommitEdit(item.key, item.valueType);
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  onCancelEdit();
                                }
                              }}
                            />
                          )}
                          <button
                            type="button"
                            className="ij-btn primary"
                            style={{ height: 22, fontSize: 11, padding: "0 7px" }}
                            onClick={() => onCommitEdit(item.key, item.valueType)}
                          >
                            {t.storageKvCommitBtn}
                          </button>
                          <button
                            type="button"
                            className="ij-btn"
                            style={{ height: 22, fontSize: 11, padding: "0 6px" }}
                            onClick={onCancelEdit}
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
                                if (formatted) onOpenJsonModal(formatted);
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
                            onStartEdit(item.key, item.value);
                          }}
                        >
                          <Pencil size={11} strokeWidth={1.5} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="icon-btn storage-kv-action-btn"
                          title={t.storageKvDeleteTip}
                          aria-label={t.storageKvDeleteTip}
                          disabled={isSavingKv}
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteKey(item.key);
                          }}
                        >
                          <Trash2 size={11} strokeWidth={1.5} aria-hidden="true" />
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
            </tbody>
          </table>
        </div>
      )}
    </>
  );
};
