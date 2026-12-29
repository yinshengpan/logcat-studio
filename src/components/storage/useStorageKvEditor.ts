/**
 * @file 应用存储检查器 KV 事务编辑状态 Hook（useStorageKvEditor）
 * 管理 `SharedPreferences` XML / `DataStore` 文件读取、草稿差异追踪、行内与新增表单编辑、
 * 脏草稿关窗/切换拦截守卫、强停写回磁盘与 JSON 导出。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  closeStorageWindow,
  onStorageCloseRequested,
  setStorageWindowDirty,
  storageExportFile,
  storageReadKvFile,
  storageWriteKvFile,
} from "../../api/tauri";
import type { I18nMessages } from "../../i18n";
import type { KvEntry, KvFileContent, StorageKind, StorageOpenSource } from "../../types";
import { findFirstJsonSlice, sanitizeDownloadFilename } from "../../utils/formatters";
import { validateKvValue } from "../../utils/storageHelpers";

/** useStorageKvEditor 输入参数 */
export interface UseStorageKvEditorParams {
  openSeqRef: MutableRefObject<number>;
  querySeqRef: MutableRefObject<number>;
  sqlSeqRef: MutableRefObject<number>;
  pickingDialogRef: MutableRefObject<boolean>;
  setIsRunningSql: (running: boolean) => void;
  setErrorMsg: (msg: string | null) => void;
  setBusyMsg: (msg: string | null) => void;
  onBeforeOpenKv: () => void;
  showToast: (msg: string) => void;
  t: I18nMessages;
}

/** 管理 SharedPreferences / DataStore 编辑草稿、未保存拦截与原子写回逻辑。 */
export function useStorageKvEditor({
  openSeqRef,
  querySeqRef,
  sqlSeqRef,
  pickingDialogRef,
  setIsRunningSql,
  setErrorMsg,
  setBusyMsg,
  onBeforeOpenKv,
  showToast,
  t,
}: UseStorageKvEditorParams) {
  const hasDirtyKvRef = useRef(false);
  const isSavingKvRef = useRef(false);
  const [pendingDiscardAction, setPendingDiscardAction] = useState<(() => void) | null>(null);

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

  isSavingKvRef.current = isSavingKv;

  const guardKvDraftDiscard = useCallback((action: () => void) => {
    // 正在执行强停写回磁盘期间禁止切换文件或丢弃草稿，防止并发竞态
    if (isSavingKvRef.current) return;
    if (hasDirtyKvRef.current) {
      setPendingDiscardAction(() => action);
      return;
    }
    action();
  }, []);

  const resetKvAddForm = useCallback(() => {
    setAddingKv(false);
    setNewKvKey("");
    setNewKvType("string");
    setNewKvValue("");
  }, []);

  const clearKvState = useCallback(() => {
    setActiveKvSource(null);
    setKvContent(null);
    setKvDraftEntries(null);
    setEditingKvKey(null);
    setAddingKv(false);
  }, []);

  const openKvSource = useCallback(
    async (source: StorageOpenSource, kind: StorageKind) => {
      if (isSavingKvRef.current) return;
      const seq = ++openSeqRef.current;
      querySeqRef.current += 1;
      sqlSeqRef.current += 1;
      setIsRunningSql(false);
      setErrorMsg(null);
      setBusyMsg(t.storageLoading);
      onBeforeOpenKv();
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
    [onBeforeOpenKv, openSeqRef, querySeqRef, setBusyMsg, setErrorMsg, setIsRunningSql, sqlSeqRef, t.storageLoading]
  );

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

  return {
    hasDirtyKvRef,
    isSavingKvRef,
    pendingDiscardAction,
    setPendingDiscardAction,
    guardKvDraftDiscard,
    activeKvSource,
    kvContent,
    kvFilter,
    setKvFilter,
    kvDraftEntries,
    setKvDraftEntries,
    editingKvKey,
    setEditingKvKey,
    editKvValue,
    setEditKvValue,
    addingKv,
    setAddingKv,
    newKvKey,
    setNewKvKey,
    newKvType,
    setNewKvType,
    newKvValue,
    setNewKvValue,
    kvRestartAfterSave,
    setKvRestartAfterSave,
    isSavingKv,
    kvPendingChangeCount,
    hasUncommittedInlineEdit,
    hasDirtyKv,
    kvAvailableTypes,
    filteredKvEntries,
    openKvSource,
    resetKvAddForm,
    clearKvState,
    handleCommitKvEdit,
    handleDeleteKvKey,
    handleAddKvEntry,
    handleSaveKvDraft,
    handleExportKvJson,
  };
}
