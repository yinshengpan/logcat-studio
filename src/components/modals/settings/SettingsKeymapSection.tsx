/**
 * @file 全局设置 - 快捷键方案（Keymap）分区组件（IntelliJ IDEA 风格）
 * 支持按名称/快捷键检索、按按键反查、点击行内录制快捷键、冲突替换提示、单项清除/重置及全部恢复默认。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Keyboard, RotateCcw, Search, X } from "lucide-react";
import type { AppSettings, KeymapOverrides, ShortcutActionId } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import {
  DEFAULT_KEYMAP,
  eventToShortcutBinding,
  findShortcutConflict,
  formatShortcutCaps,
  formatShortcutForTooltip,
  resolveKeymap,
  SHORTCUT_ACTION_IDS,
  SHORTCUT_GROUPS,
  type ShortcutGroupId,
} from "../../../utils/keymap";
import { IS_MAC } from "../../../utils/hostPlatform";
import { isTopMostModal } from "../../../hooks/useFocusTrap";
import { ConfirmModal } from "../ConfirmModal";

export interface SettingsKeymapSectionProps {
  t: I18nMessages;
  draft: AppSettings;
  setDraft: React.Dispatch<React.SetStateAction<AppSettings>>;
  modalRef?: React.RefObject<HTMLElement | null>;
  onRecordingChange: (recording: boolean) => void;
}

function getGroupTitle(t: I18nMessages, id: ShortcutGroupId): string {
  switch (id) {
    case "tabs":
      return t.keymapGroupTabs;
    case "filter":
      return t.keymapGroupFilter;
    case "logs":
      return t.keymapGroupLogs;
    case "view":
      return t.keymapGroupView;
  }
}

function getShortcutActionLabel(t: I18nMessages, id: ShortcutActionId): string {
  switch (id) {
    case "newTab":
      return t.keymapActNewTab;
    case "closePaneOrTab":
      return t.keymapActClosePaneOrTab;
    case "splitRight":
      return t.keymapActSplitRight;
    case "splitDown":
      return t.keymapActSplitDown;
    case "focusQuery":
      return t.keymapActFocusQuery;
    case "triggerAutocomplete":
      return t.keymapActTriggerAutocomplete;
    case "findInPane":
      return t.keymapActFindInPane;
    case "clearLogcat":
      return t.keymapActClearLogcat;
    case "copySelected":
      return t.keymapActCopySelected;
    case "toggleBookmark":
      return t.keymapActToggleBookmark;
    case "zoomIn":
      return t.keymapActZoomIn;
    case "zoomOut":
      return t.keymapActZoomOut;
    case "zoomReset":
      return t.keymapActZoomReset;
    case "openSettings":
      return t.keymapActOpenSettings;
  }
}

function renderCaps(binding: string) {
  const caps = formatShortcutCaps(binding, IS_MAC);
  if (caps.length === 0) return null;
  return (
    <span className="guide-kbd-combo">
      {caps.map((cap, idx) => (
        <React.Fragment key={`${cap}-${idx}`}>
          {idx > 0 && !IS_MAC && <span className="guide-kbd-sep">+</span>}
          <kbd className="guide-kbd">{cap}</kbd>
        </React.Fragment>
      ))}
    </span>
  );
}

interface PendingConflict {
  actionId: ShortcutActionId;
  binding: string;
  conflictWith: ShortcutActionId;
}

export const SettingsKeymapSection: React.FC<SettingsKeymapSectionProps> = ({
  t,
  draft,
  setDraft,
  modalRef,
  onRecordingChange,
}) => {
  const [actionSearch, setActionSearch] = useState("");
  const [findByShortcut, setFindByShortcut] = useState(false);
  const [findShortcutFilter, setFindShortcutFilter] = useState<string | null>(null);
  const [recordingAction, setRecordingAction] = useState<ShortcutActionId | null>(null);
  const [errorState, setErrorState] = useState<{ actionId: ShortcutActionId | null; msg: string } | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);
  const [confirmResetAllOpen, setConfirmResetAllOpen] = useState(false);
  const recorderRef = useRef<HTMLSpanElement | null>(null);
  const lastRecordedActionRef = useRef<ShortcutActionId | null>(null);
  const sectionRootRef = useRef<HTMLDivElement | null>(null);

  const resolvedKeymap = useMemo(() => resolveKeymap(draft.keymap), [draft.keymap]);
  const hasAnyOverride = useMemo(
    () => SHORTCUT_ACTION_IDS.some((id) => resolvedKeymap[id] !== DEFAULT_KEYMAP[id]),
    [resolvedKeymap]
  );

  // 同步录制态给 SettingsModal，并在进入/退出录制时管理焦点与焦点归还
  useEffect(() => {
    onRecordingChange(Boolean(recordingAction || findByShortcut));
    if (recordingAction) {
      lastRecordedActionRef.current = recordingAction;
      requestAnimationFrame(() => recorderRef.current?.focus({ preventScroll: true }));
    } else if (lastRecordedActionRef.current) {
      const actionToRestore = lastRecordedActionRef.current;
      lastRecordedActionRef.current = null;
      requestAnimationFrame(() => {
        sectionRootRef.current
          ?.querySelector<HTMLElement>(`[data-keymap-action="${actionToRestore}"]`)
          ?.focus({ preventScroll: true });
      });
    }
  }, [recordingAction, findByShortcut, onRecordingChange]);

  useEffect(() => {
    return () => {
      onRecordingChange(false);
    };
  }, [onRecordingChange]);

  const updateActionBinding = useCallback(
    (actionId: ShortcutActionId, nextBinding: string) => {
      setDraft((prev) => {
        const nextOverrides: KeymapOverrides = { ...(prev.keymap ?? {}) };
        if (nextBinding === DEFAULT_KEYMAP[actionId]) {
          delete nextOverrides[actionId];
        } else {
          nextOverrides[actionId] = nextBinding;
        }
        return {
          ...prev,
          keymap: Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined,
        };
      });
    },
    [setDraft]
  );

  const handleReplaceConflict = useCallback(() => {
    if (!pendingConflict) return;
    const { actionId, binding, conflictWith } = pendingConflict;
    setDraft((prev) => {
      const nextOverrides: KeymapOverrides = { ...(prev.keymap ?? {}) };
      nextOverrides[conflictWith] = "";
      if (binding === DEFAULT_KEYMAP[actionId]) {
        delete nextOverrides[actionId];
      } else {
        nextOverrides[actionId] = binding;
      }
      return {
        ...prev,
        keymap: Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined,
      };
    });
    setPendingConflict(null);
    setErrorState(null);
  }, [pendingConflict, setDraft]);

  const handleResetAll = useCallback(() => {
    setDraft((prev) => ({ ...prev, keymap: undefined }));
    setRecordingAction(null);
    setFindByShortcut(false);
    setErrorState(null);
    setPendingConflict(null);
  }, [setDraft]);

  const resolvedKeymapRef = useRef(resolvedKeymap);
  resolvedKeymapRef.current = resolvedKeymap;
  const recordingActionRef = useRef(recordingAction);
  recordingActionRef.current = recordingAction;
  const findByShortcutRef = useRef(findByShortcut);
  findByShortcutRef.current = findByShortcut;

  useEffect(() => {
    if (!recordingAction && !findByShortcut) return;

    const isEditableElement = (el: EventTarget | null): boolean =>
      el instanceof HTMLElement &&
      (el.tagName === "INPUT" ||
        el.tagName === "TEXTAREA" ||
        el.tagName === "SELECT" ||
        el.isContentEditable);

    // 焦点经 Tab 切入可编辑输入框时立即取消录制态，避免视觉与事件状态分裂
    const onFocusIn = (e: FocusEvent) => {
      if (isEditableElement(e.target)) {
        setRecordingAction(null);
        setFindByShortcut(false);
        setErrorState(null);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (modalRef && !isTopMostModal(modalRef.current)) return;
      // 若焦点已进入文本输入框（如搜索设置/搜索快捷键），退出录制；
      // 按 Escape 时必须阻断冒泡，防止穿透至 useGlobalShortcuts 误关整个 SettingsModal 丢失草稿
      if (isEditableElement(document.activeElement)) {
        if (e.key === "Escape" || e.code === "Escape") {
          e.preventDefault();
          e.stopPropagation();
        }
        setRecordingAction(null);
        setFindByShortcut(false);
        setErrorState(null);
        return;
      }
      // 忽略 Windows 国际键盘 AltGr（避免把符号输入误录为 Ctrl+Alt+<Key>）
      if (typeof e.getModifierState === "function" && e.getModifierState("AltGraph")) return;
      if (e.key === "Escape" || e.code === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setRecordingAction(null);
        setFindByShortcut(false);
        setErrorState(null);
        return;
      }

      const result = eventToShortcutBinding(e, IS_MAC);
      if (!result.binding) {
        if (result.reason === "modifier") {
          e.preventDefault();
          e.stopPropagation();
          setErrorState({
            actionId: recordingActionRef.current,
            msg: t.keymapErrModifier,
          });
        } else if (result.reason === "reserved") {
          e.preventDefault();
          e.stopPropagation();
          setErrorState({
            actionId: recordingActionRef.current,
            msg: t.keymapErrReserved,
          });
        }
        return;
      }

      e.preventDefault();
      e.stopPropagation();

      if (findByShortcutRef.current) {
        setFindShortcutFilter(result.binding);
        setFindByShortcut(false);
        setErrorState(null);
        return;
      }

      const target = recordingActionRef.current;
      if (!target) return;

      const conflict = findShortcutConflict(
        resolvedKeymapRef.current,
        target,
        result.binding,
        IS_MAC
      );
      if (conflict) {
        setRecordingAction(null);
        setErrorState(null);
        setPendingConflict({
          actionId: target,
          binding: result.binding,
          conflictWith: conflict,
        });
        return;
      }

      updateActionBinding(target, result.binding);
      setRecordingAction(null);
      setErrorState(null);
      setPendingConflict(null);
    };

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target;
      if (
        target instanceof Element &&
        target.closest("[data-keymap-interactive='true']")
      ) {
        return;
      }
      setRecordingAction(null);
      setFindByShortcut(false);
      setErrorState(null);
    };

    window.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("mousedown", onMouseDown, true);
    return () => {
      window.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("mousedown", onMouseDown, true);
    };
  }, [recordingAction, findByShortcut, t.keymapErrModifier, t.keymapErrReserved, updateActionBinding, modalRef]);

  const filteredGroups = useMemo(() => {
    const tokens = actionSearch
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    return SHORTCUT_GROUPS.map((group) => {
      const actions = group.actions.filter((id) => {
        const binding = resolvedKeymap[id];
        if (findShortcutFilter) {
          if (!binding) return false;
          const sameSig =
            formatShortcutForTooltip(binding, IS_MAC) ===
            formatShortcutForTooltip(findShortcutFilter, IS_MAC);
          if (!sameSig) return false;
        }
        if (tokens.length === 0) return true;
        const label = getShortcutActionLabel(t, id);
        const formatted = formatShortcutForTooltip(binding, IS_MAC);
        const caps = formatShortcutCaps(binding, IS_MAC).join(" ");
        const haystack = `${label} ${id} ${formatted} ${caps}`.toLowerCase();
        return tokens.every((tok) => haystack.includes(tok));
      });
      return { ...group, actions };
    }).filter((g) => g.actions.length > 0);
  }, [actionSearch, findShortcutFilter, resolvedKeymap, t]);

  return (
    <div ref={sectionRootRef}>
      <div className="settings-page-title">{t.settingsNavKeymap}</div>

      <div className="settings-keymap-toolbar">
        <div className="settings-keymap-search-wrap">
          <Search
            size={13}
            strokeWidth={1.5}
            className="settings-search-icon"
            aria-hidden="true"
          />
          <input
            type="text"
            className="ij-input settings-search-input"
            placeholder={t.keymapSearchPlaceholder}
            aria-label={t.keymapSearchPlaceholder}
            value={actionSearch}
            onChange={(e) => setActionSearch(e.target.value)}
          />
          {actionSearch && (
            <button
              type="button"
              className="icon-btn"
              title={t.clearFilterTip}
              aria-label={t.clearFilterTip}
              style={{ position: "absolute", right: 2, width: 20, height: 20 }}
              onClick={() => setActionSearch("")}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>

        <button
          type="button"
          data-keymap-interactive="true"
          className={`ij-btn ${findByShortcut ? "primary" : ""}`}
          title={t.keymapFindByKeyTip}
          aria-pressed={findByShortcut}
          onClick={() => {
            setRecordingAction(null);
            setPendingConflict(null);
            setErrorState(null);
            setFindByShortcut((prev) => !prev);
          }}
        >
          <Keyboard size={13} strokeWidth={1.5} aria-hidden="true" />
          <span>{findByShortcut ? t.keymapFindByKeyPrompt : t.keymapFindByKeyTip}</span>
        </button>

        {findShortcutFilter && (
          <button
            type="button"
            className="ij-btn"
            style={{ gap: 5, padding: "0 8px" }}
            title={t.clearFilterTip}
            onClick={() => setFindShortcutFilter(null)}
          >
            {renderCaps(findShortcutFilter)}
            <X size={12} aria-hidden="true" />
          </button>
        )}

        <button
          type="button"
          className="ij-btn"
          style={{ marginLeft: "auto" }}
          disabled={!hasAnyOverride}
          onClick={() => setConfirmResetAllOpen(true)}
        >
          <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
          <span>{t.keymapResetAll}</span>
        </button>
      </div>

      {errorState && errorState.actionId === null && (
        <div className="settings-keymap-inline-err" role="alert">
          {errorState.msg}
        </div>
      )}

      {filteredGroups.length === 0 ? (
        <div className="settings-keymap-empty">{t.keymapNoMatch}</div>
      ) : (
        filteredGroups.map((group) => (
          <div key={group.id} className="settings-keymap-group">
            <div className="settings-keymap-group-title">{getGroupTitle(t, group.id)}</div>
            {group.actions.map((actionId) => {
              const binding = resolvedKeymap[actionId];
              const isModified = binding !== DEFAULT_KEYMAP[actionId];
              const isRecording = recordingAction === actionId;
              const rowError = errorState?.actionId === actionId ? errorState.msg : null;
              const rowConflict =
                pendingConflict?.actionId === actionId ? pendingConflict : null;

              return (
                <div key={actionId} className="settings-keymap-row-wrap">
                  <div
                    className={`settings-keymap-row ${isModified ? "modified" : ""} ${
                      isRecording ? "recording" : ""
                    }`}
                  >
                    <div className="settings-keymap-label">
                      <span>{getShortcutActionLabel(t, actionId)}</span>
                      {isModified && (
                        <span className="settings-keymap-badge">{t.keymapModifiedBadge}</span>
                      )}
                    </div>

                    <div className="settings-keymap-right">
                      {isRecording ? (
                        <span
                          ref={recorderRef}
                          tabIndex={0}
                          className="settings-keymap-recorder"
                          data-keymap-interactive="true"
                        >
                          <span>{t.keymapRecordingHint}</span>
                          <button
                            type="button"
                            className="icon-btn"
                            style={{ width: 18, height: 18 }}
                            title={t.cancel}
                            aria-label={t.cancel}
                            onClick={() => {
                              setRecordingAction(null);
                              setErrorState(null);
                            }}
                          >
                            <X size={11} aria-hidden="true" />
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          data-keymap-interactive="true"
                          data-keymap-action={actionId}
                          className="settings-keymap-trigger"
                          title={t.keymapEditTip}
                          onClick={() => {
                            setFindByShortcut(false);
                            setPendingConflict(null);
                            setErrorState(null);
                            setRecordingAction(actionId);
                          }}
                        >
                          {binding ? (
                            renderCaps(binding)
                          ) : (
                            <span className="settings-keymap-unassigned">
                              {t.keymapUnassigned}
                            </span>
                          )}
                        </button>
                      )}

                      <div className="settings-keymap-actions">
                        <button
                          type="button"
                          className="icon-btn"
                          style={{ width: 22, height: 22 }}
                          title={t.keymapClearTip}
                          aria-label={t.keymapClearTip}
                          disabled={!binding}
                          onClick={() => {
                            setRecordingAction(null);
                            setPendingConflict(null);
                            setErrorState(null);
                            updateActionBinding(actionId, "");
                          }}
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          style={{ width: 22, height: 22 }}
                          title={t.keymapResetItem}
                          aria-label={t.keymapResetItem}
                          disabled={!isModified}
                          onClick={() => {
                            const defaultBinding = DEFAULT_KEYMAP[actionId];
                            const conflict = findShortcutConflict(
                              resolvedKeymap,
                              actionId,
                              defaultBinding,
                              IS_MAC
                            );
                            setRecordingAction(null);
                            setErrorState(null);
                            if (conflict) {
                              setPendingConflict({
                                actionId,
                                binding: defaultBinding,
                                conflictWith: conflict,
                              });
                              return;
                            }
                            setPendingConflict(null);
                            updateActionBinding(actionId, defaultBinding);
                          }}
                        >
                          <RotateCcw size={12} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  </div>

                  {rowError && (
                    <div className="settings-keymap-inline-err" role="alert">
                      {rowError}
                    </div>
                  )}

                  {rowConflict && (
                    <div className="settings-keymap-conflict" role="alert">
                      <span className="settings-keymap-conflict-msg">
                        {renderCaps(rowConflict.binding)}
                        <span>
                          {t.keymapConflictPrompt(
                            getShortcutActionLabel(t, rowConflict.conflictWith)
                          )}
                        </span>
                      </span>
                      <span style={{ display: "inline-flex", gap: 6, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="ij-btn"
                          style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                          onClick={() => setPendingConflict(null)}
                        >
                          {t.cancel}
                        </button>
                        <button
                          type="button"
                          className="ij-btn primary"
                          style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                          onClick={handleReplaceConflict}
                        >
                          {t.keymapConflictReplace}
                        </button>
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))
      )}

      <div className="settings-keymap-tip">{t.keymapBuiltInNote}</div>
      {confirmResetAllOpen && (
        <ConfirmModal
          danger
          title={t.keymapResetAllConfirmTitle}
          message={t.keymapResetAllConfirmMsg}
          confirmLabel={t.keymapResetAll}
          cancelLabel={t.cancel}
          onConfirm={() => {
            setConfirmResetAllOpen(false);
            handleResetAll();
          }}
          onCancel={() => setConfirmResetAllOpen(false)}
        />
      )}
    </div>
  );
};
