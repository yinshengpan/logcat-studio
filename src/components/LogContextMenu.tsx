/**
 * @file 日志视口右键上下文菜单组件（Portal 渲染 + 级联子菜单 + 完整无障碍与键盘导航）。
 * 支持一级菜单精简分组、ArrowRight/ArrowLeft 展开/收起子菜单、ArrowUp/ArrowDown 循环聚焦、
 * Home/End、Enter/Space 激活与分层 Escape 关闭。
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { formatBackendError } from "../utils/errorMessages";
import { createPortal } from "react-dom";
import type { ProcessDebugAction } from "../api/tauri";
import type { FoldRule, FormattingOptions, LogEntry, PackageAliases, ShortcutActionId } from "../types";
import type { I18nMessages } from "../i18n";
import { formatLogEntryAsText, type ChunkHeaderInfo } from "../utils/formatters";
import { extractCrashSymbol } from "../utils/crashSymbol";
import {
  appendAndCondition,
  quoteQueryValue,
  setPackageFilterQuery,
  setPidFilterQuery,
  setTimeBoundsQuery,
} from "../utils/querySyntax";
import { DEFAULT_KEYMAP, formatShortcutForTooltip } from "../utils/keymap";
import { IS_MAC } from "../utils/hostPlatform";
import { copyText } from "../utils/clipboard";
import { getDevicePlatformDescriptor, type DevicePlatformDescriptor } from "../utils/devicePlatform";
import { getModalStackSize } from "../hooks/useFocusTrap";

/** 将 Unix 秒格式化为可读时间边界（与本机今日同日用 `HH:MM:SS`，跨日用 `YYYY-MM-DD_HH:MM:SS`） */
function formatReadableTimeBound(sec: number): string {
  const d = new Date(sec * 1000);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return hms;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${hms}`;
}

/** 右键上下文菜单定位及关联日志行信息 */
export interface ContextMenuState {
  x: number;
  y: number;
  entry: LogEntry;
  rowIndex: number;
}

export interface LogContextMenuProps {
  menu: ContextMenuState;
  t: I18nMessages;
  formatting: FormattingOptions;
  selectedCount: number;
  aliases: PackageAliases;
  isLiveDeviceOnline: boolean;
  platformDescriptor?: DevicePlatformDescriptor;
  deviceCapabilities?: import("../types").DeviceCapabilities;
  isBookmarked: boolean;
  bookmarkCount: number;
  jsonPayload: string | null;
  chunkHeader?: ChunkHeaderInfo | null;
  canSyncTimeline: boolean;
  returnFocusToRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onCopySelected: () => void;
  onOpenDetail?: (entry: LogEntry) => void;
  onRetrace: (msg: string) => void;
  onUpdateQuery: (fn: (prev: string) => string) => void;
  onBindPackageToAlias: (alias: string, pkg: string) => void;
  onRunProcessAction: (action: ProcessDebugAction, label: string, pkg: string) => void;
  onAddFoldRule: (rule: FoldRule) => void;
  onOpenJsonModal: (payload: string, title?: string) => void;
  onInspectChunkedJson?: (entry: LogEntry) => void;
  onToggleBookmark?: (entryId: number) => void;
  onClearBookmarks?: () => void;
  onClearViewOnly: () => void;
  onClearDeviceBuffer: () => void;
  onOpenStorageForPackage?: (pkg: string) => void;
  onOpenApkInspector?: (opts: {
    packageName?: string;
    targetClass?: string;
    targetMember?: string;
    exceptionSummary?: string;
  }) => void;
  deltaBaseEntryId?: number | null;
  onSetDeltaBase?: (entry: LogEntry) => void;
  onClearDeltaBase?: () => void;
  keymap?: Record<ShortcutActionId, string>;
  onSyncAllToTimestamp?: (sec: number, nanos: number) => void;
  onShowToast: (msg: string) => void;
}

export const LogContextMenu: React.FC<LogContextMenuProps> = ({
  menu,
  t,
  formatting,
  selectedCount,
  aliases,
  isLiveDeviceOnline,
  platformDescriptor,
  deviceCapabilities,
  isBookmarked,
  bookmarkCount,
  jsonPayload,
  chunkHeader = null,
  canSyncTimeline,
  returnFocusToRef,
  onClose,
  onCopySelected,
  onOpenDetail,
  onRetrace,
  onUpdateQuery,
  onBindPackageToAlias,
  onRunProcessAction,
  onAddFoldRule,
  onOpenJsonModal,
  onInspectChunkedJson,
  onToggleBookmark,
  onClearBookmarks,
  onClearViewOnly,
  onClearDeviceBuffer,
  onOpenStorageForPackage,
  onOpenApkInspector,
  deltaBaseEntryId = null,
  onSetDeltaBase,
  onClearDeltaBase,
  keymap = DEFAULT_KEYMAP,
  onSyncAllToTimestamp,
  onShowToast,
}) => {
  const copyShortcutLabel = formatShortcutForTooltip(keymap.copySelected, IS_MAC);
  const bookmarkShortcutLabel = formatShortcutForTooltip(keymap.toggleBookmark, IS_MAC);
  const clearShortcutLabel = formatShortcutForTooltip(keymap.clearLogcat, IS_MAC);
  const menuRef = useRef<HTMLDivElement>(null);
  const subMenuRef = useRef<HTMLDivElement>(null);
  const activeSubTriggerRef = useRef<HTMLDivElement | null>(null);
  const openSubRef = useRef<"filter" | "alias" | "app" | "time" | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [openSub, setOpenSub] = useState<"filter" | "alias" | "app" | "time" | null>(null);
  const [subPos, setSubPos] = useState<{ left: number; top: number } | null>(null);
  openSubRef.current = openSub;

  const closeSub = (restoreFocus = false) => {
    const trigger = activeSubTriggerRef.current;
    setOpenSub(null);
    setSubPos(null);
    if (restoreFocus) {
      requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
    }
  };

  const openSubmenu = (
    id: "filter" | "alias" | "app" | "time",
    triggerEl: HTMLDivElement | null,
    focusFirst = false
  ) => {
    activeSubTriggerRef.current = triggerEl;
    setOpenSub(id);
    if (focusFirst) {
      requestAnimationFrame(() => {
        const first = subMenuRef.current?.querySelector<HTMLElement>(
          '[role="menuitem"]:not([aria-disabled="true"])'
        );
        first?.focus({ preventScroll: true });
      });
    }
  };

  const closeAndRestoreFocus = () => {
    onClose();
    requestAnimationFrame(() => returnFocusToRef.current?.focus({ preventScroll: true }));
  };

  // 点击菜单外部区域关闭（不抢回焦点，避免干扰用户点击 QueryBar / 查找框等目标）
  useEffect(() => {
    const onOutsideDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onWinKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (getModalStackSize() > 0) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (openSubRef.current) {
          closeSub(true);
          return;
        }
        onClose();
        requestAnimationFrame(() => returnFocusToRef.current?.focus({ preventScroll: true }));
      }
    };
    window.addEventListener("mousedown", onOutsideDown);
    window.addEventListener("keydown", onWinKey, true);
    return () => {
      window.removeEventListener("mousedown", onOutsideDown);
      window.removeEventListener("keydown", onWinKey, true);
    };
  }, [onClose, returnFocusToRef]);

  // 基于真实渲染尺寸动态贴边钳制（使用 opacity: 0 而非 visibility: hidden，确保定位后 .focus() 生效）
  useLayoutEffect(() => {
    const el = menuRef.current;
    const w = el?.offsetWidth ?? 260;
    const h = el?.offsetHeight ?? 420;
    const left = Math.max(6, Math.min(menu.x, window.innerWidth - w - 6));
    const top = Math.max(6, Math.min(menu.y, window.innerHeight - h - 6));
    setMenuPos({ left, top });
  }, [menu]);

  // 完成定位且可见后聚焦菜单容器（避免鼠标右键打开时无高亮的隐形聚焦在首项）
  useEffect(() => {
    if (!menuPos) return;
    menuRef.current?.focus({ preventScroll: true });
  }, [menuPos]);

  // 子菜单打开时基于真实宽高贴边定位：默认右侧展开，空间不足时自动翻向左翼
  useLayoutEffect(() => {
    if (!openSub || !activeSubTriggerRef.current || !menuRef.current) {
      setSubPos(null);
      return;
    }
    const rootRect = menuRef.current.getBoundingClientRect();
    const trigRect = activeSubTriggerRef.current.getBoundingClientRect();
    const subW = subMenuRef.current?.offsetWidth ?? 230;
    const subH = subMenuRef.current?.offsetHeight ?? 200;
    const spaceRight = window.innerWidth - rootRect.right - 8;
    const left =
      spaceRight >= subW || rootRect.left < subW + 8
        ? Math.max(6, Math.min(rootRect.right - 2, window.innerWidth - subW - 6))
        : Math.max(6, rootRect.left - subW + 2);
    const top = Math.max(8, Math.min(trigRect.top - 4, window.innerHeight - subH - 8));
    setSubPos({ left, top });
  }, [openSub]);

  const handleMenuMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = (e.target as HTMLElement | null)?.closest<HTMLElement>(
      '[role="menuitem"]:not([aria-disabled="true"])'
    );
    if (!target || !menuRef.current?.contains(target)) return;
    if (target !== document.activeElement) {
      target.focus({ preventScroll: true });
    }
    const inSub = Boolean(subMenuRef.current?.contains(target));
    const subId = target.dataset.submenu as "filter" | "alias" | "app" | "time" | undefined;
    if (!inSub && !subId && openSubRef.current) {
      closeSub(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const root = menuRef.current;
    if (!root) return;

    if (e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      closeAndRestoreFocus();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (openSubRef.current) {
        closeSub(true);
      } else {
        closeAndRestoreFocus();
      }
      return;
    }

    const activeEl = document.activeElement as HTMLElement | null;
    const inSub = Boolean(openSub && subMenuRef.current && activeEl && subMenuRef.current.contains(activeEl));
    if (inSub && e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      closeSub(true);
      return;
    }

    const container = inSub && subMenuRef.current ? subMenuRef.current : root;
    const items = Array.from(
      container.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
    ).filter((el) => (inSub ? true : !subMenuRef.current?.contains(el)));
    if (items.length === 0) return;

    const currentIdx = items.indexOf(activeEl as HTMLElement);
    const activeSubAttr = !inSub
      ? (activeEl?.dataset.submenu as "filter" | "alias" | "app" | "time" | undefined)
      : undefined;

    if (activeSubAttr && (e.key === "ArrowRight" || e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      e.stopPropagation();
      openSubmenu(activeSubAttr, activeEl as HTMLDivElement, true);
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      const next = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
      items[next].focus({ preventScroll: true });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      const prev = currentIdx <= 0 ? items.length - 1 : currentIdx - 1;
      items[prev].focus({ preventScroll: true });
    } else if (e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      items[0].focus({ preventScroll: true });
    } else if (e.key === "End") {
      e.preventDefault();
      e.stopPropagation();
      items[items.length - 1].focus({ preventScroll: true });
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      if (currentIdx >= 0) {
        items[currentIdx].click();
      }
    }
  };

  const entry = menu.entry;
  const rawPkg = entry.packageName || entry.processName || "";
  const basePkg = rawPkg.split(":")[0].trim();
  const hasValidPkg = basePkg.includes(".");
  const crashSym = extractCrashSymbol(entry.message);
  const openApkInspectorItem = onOpenApkInspector ? (
    <div
      role="menuitem"
      tabIndex={-1}
      className="popup-item"
      onClick={() => {
        onClose();
        onOpenApkInspector({
          ...(hasValidPkg ? { packageName: basePkg } : {}),
          ...(crashSym
            ? {
                targetClass: crashSym.className,
                targetMember: crashSym.memberName,
                exceptionSummary: crashSym.summary,
              }
            : {}),
        });
      }}
    >
      {t.ctxInspectApk}
    </div>
  ) : null;
  const resolvedDescriptor = platformDescriptor ?? getDevicePlatformDescriptor();
  const processItems: { action: ProcessDebugAction; label: string; danger?: boolean }[] =
    resolvedDescriptor.processActions.map((action) => ({
      action,
      label: resolvedDescriptor.formatProcessActionLabel(action, t),
      danger: action === "clear_data" || action === "clear_data_restart",
    }));

  const aliasKeys = Object.keys(aliases);
  const hasFilterItems = Boolean(
    entry.tag || entry.pid > 0 || entry.tid > 0 || entry.packageName || entry.processName
  );
  const hasAliasSub = Boolean((entry.packageName || entry.processName) && aliasKeys.length > 0);
  const hasAppActionsSub = Boolean(
    isLiveDeviceOnline &&
      hasValidPkg &&
      (deviceCapabilities?.processActions !== false ||
        deviceCapabilities?.storageInspector !== false ||
        deviceCapabilities?.apkInspector !== false)
  );
  const hasTimeDeltaSub = entry.timestampSec > 0;
  const showOfflineApkItem = Boolean(
    deviceCapabilities?.apkInspector !== false &&
      !(isLiveDeviceOnline && hasValidPkg) &&
      onOpenApkInspector &&
      (hasValidPkg || crashSym)
  );

  const renderSubmenuContent = () => {
    if (!openSub) return null;
    if (openSub === "filter") {
      return (
        <>
          {entry.tag && (
            <>
              <div
                role="menuitem"
                tabIndex={-1}
                className="popup-item"
                onClick={() => {
                  const tagVal = quoteQueryValue(entry.tag);
                  onUpdateQuery((q) => appendAndCondition(q, `tag=:${tagVal}`));
                  closeAndRestoreFocus();
                }}
              >
                {t.ctxFilterTag(entry.tag)}
              </div>
              <div
                role="menuitem"
                tabIndex={-1}
                className="popup-item"
                onClick={() => {
                  const tagVal = quoteQueryValue(entry.tag);
                  onUpdateQuery((q) => appendAndCondition(q, `-tag=:${tagVal}`));
                  closeAndRestoreFocus();
                }}
              >
                {t.ctxIgnoreTag(entry.tag)}
              </div>
            </>
          )}
          {entry.pid > 0 && (
            <div
              role="menuitem"
              tabIndex={-1}
              className="popup-item"
              onClick={() => {
                onUpdateQuery((q) => setPidFilterQuery(q, entry.pid));
                closeAndRestoreFocus();
              }}
            >
              {t.ctxFilterPid(entry.pid)}
            </div>
          )}
          {entry.tid > 0 && (
            <div
              role="menuitem"
              tabIndex={-1}
              className="popup-item"
              onClick={() => {
                onUpdateQuery((q) => appendAndCondition(q, `tid:${entry.tid}`));
                closeAndRestoreFocus();
              }}
            >
              {t.ctxFilterTid(entry.tid)}
            </div>
          )}
          {(entry.packageName || entry.processName) && (
            <>
              <div
                role="menuitem"
                tabIndex={-1}
                className="popup-item"
                onClick={() => {
                  const p = entry.packageName || entry.processName;
                  onUpdateQuery((q) => setPackageFilterQuery(q, p));
                  closeAndRestoreFocus();
                }}
              >
                {t.ctxFilterPkg}
              </div>
              <div
                role="menuitem"
                tabIndex={-1}
                className="popup-item"
                onClick={() => {
                  const p = quoteQueryValue(entry.packageName || entry.processName);
                  onUpdateQuery((q) => appendAndCondition(q, `-package:${p}`));
                  closeAndRestoreFocus();
                }}
              >
                {t.ctxIgnorePkg}
              </div>
            </>
          )}
          {entry.tag && (
            <>
              <div role="separator" className="popup-divider" />
              <div
                role="menuitem"
                tabIndex={-1}
                className="popup-item"
                onClick={() => {
                  onAddFoldRule({
                    id: `fold-${Date.now()}`,
                    kind: "tag",
                    pattern: entry.tag,
                    enabled: true,
                  });
                  onShowToast(t.toastFoldingTag(entry.tag));
                  closeAndRestoreFocus();
                }}
              >
                {t.ctxFoldLikeThis(entry.tag)}
              </div>
            </>
          )}
        </>
      );
    }
    if (openSub === "alias") {
      const targetPkg = entry.packageName || entry.processName;
      return (
        <>
          <div style={{ padding: "3px 8px", fontSize: 11, color: "var(--text-secondary)" }}>
            {t.ctxBindPkgTitle(targetPkg)}
          </div>
          {aliasKeys.map((aliasKey) => (
            <div
              key={aliasKey}
              role="menuitem"
              tabIndex={-1}
              className="popup-item"
              onClick={() => {
                onBindPackageToAlias(aliasKey, targetPkg);
                onShowToast(t.toastBoundAlias(targetPkg, aliasKey));
                closeAndRestoreFocus();
              }}
            >
              package:{aliasKey}
            </div>
          ))}
        </>
      );
    }
    if (openSub === "app") {
      return (
        <>
          <div style={{ padding: "3px 8px", fontSize: 11, color: "var(--text-secondary)" }}>
            {t.ctxAppActionsTitle(basePkg)}
          </div>
          {deviceCapabilities?.processActions !== false &&
            processItems.map((it) => (
              <div
                key={it.action}
                role="menuitem"
                tabIndex={-1}
                className={`popup-item ${it.danger ? "danger" : ""}`}
                onClick={() => {
                  onRunProcessAction(it.action, it.label, basePkg);
                  if (!it.danger) {
                    requestAnimationFrame(() =>
                      returnFocusToRef.current?.focus({ preventScroll: true })
                    );
                  }
                }}
              >
                {it.label}
              </div>
            ))}
          {deviceCapabilities?.storageInspector !== false && onOpenStorageForPackage && (
            <div
              role="menuitem"
              tabIndex={-1}
              className="popup-item"
              onClick={() => {
                onClose();
                onOpenStorageForPackage(basePkg);
              }}
            >
              {t.ctxInspectStorage}
            </div>
          )}
          {deviceCapabilities?.apkInspector !== false && openApkInspectorItem}
        </>
      );
    }
    return (
      <>
        <div
          role="menuitem"
          tabIndex={-1}
          className="popup-item"
          onClick={() => {
            const tsStr = formatReadableTimeBound(entry.timestampSec);
            onUpdateQuery((q) => setTimeBoundsQuery(q, { from: tsStr }));
            closeAndRestoreFocus();
          }}
        >
          {t.ctxTimeFrom}
        </div>
        <div
          role="menuitem"
          tabIndex={-1}
          className="popup-item"
          onClick={() => {
            const tsStr = formatReadableTimeBound(entry.timestampSec);
            onUpdateQuery((q) => setTimeBoundsQuery(q, { to: tsStr }));
            closeAndRestoreFocus();
          }}
        >
          {t.ctxTimeTo}
        </div>
        <div
          role="menuitem"
          tabIndex={-1}
          className="popup-item"
          onClick={() => {
            const fromStr = formatReadableTimeBound(Math.max(0, entry.timestampSec - 5));
            const toStr = formatReadableTimeBound(entry.timestampSec + 5);
            onUpdateQuery((q) => setTimeBoundsQuery(q, { from: fromStr, to: toStr }));
            closeAndRestoreFocus();
          }}
        >
          {t.ctxTimeAround}
        </div>
        {onSetDeltaBase && onClearDeltaBase && (
          <>
            <div role="separator" className="popup-divider" />
            {deltaBaseEntryId === entry.id ? (
              <div
                role="menuitem"
                tabIndex={-1}
                className="popup-item"
                onClick={() => {
                  onClearDeltaBase();
                  closeAndRestoreFocus();
                }}
              >
                {t.ctxClearDeltaBase}
              </div>
            ) : (
              <>
                <div
                  role="menuitem"
                  tabIndex={-1}
                  className="popup-item"
                  onClick={() => {
                    onSetDeltaBase(entry);
                    closeAndRestoreFocus();
                  }}
                >
                  {t.ctxSetDeltaBase}
                </div>
                {deltaBaseEntryId !== null && (
                  <div
                    role="menuitem"
                    tabIndex={-1}
                    className="popup-item"
                    onClick={() => {
                      onClearDeltaBase();
                      closeAndRestoreFocus();
                    }}
                  >
                    {t.ctxClearDeltaBase}
                  </div>
                )}
              </>
            )}
          </>
        )}
        {canSyncTimeline && onSyncAllToTimestamp && (
          <>
            <div role="separator" className="popup-divider" />
            <div
              role="menuitem"
              tabIndex={-1}
              className="popup-item"
              onClick={() => {
                onSyncAllToTimestamp(entry.timestampSec, entry.timestampNanos);
                onShowToast(t.toastTimelineSynced);
                closeAndRestoreFocus();
              }}
            >
              {t.ctxSyncTimeline}
            </div>
          </>
        )}
      </>
    );
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      aria-label={t.ctxMenuLabel}
      className="popup-menu"
      style={{
        position: "fixed",
        left: menuPos?.left ?? menu.x,
        top: menuPos?.top ?? menu.y,
        opacity: menuPos ? 1 : 0,
        pointerEvents: menuPos ? "auto" : "none",
        width: 248,
        maxHeight: "calc(100vh - 16px)",
        zIndex: 1000,
      }}
      onMouseMove={handleMenuMouseMove}
      onKeyDown={handleKeyDown}
    >
      {selectedCount > 1 && (
        <div
          role="menuitem"
          tabIndex={-1}
          className="popup-item"
          style={{ fontWeight: 600, color: "var(--accent)" }}
          onClick={() => {
            onCopySelected();
            closeAndRestoreFocus();
          }}
        >
          <span>{t.ctxCopySelected(selectedCount)}</span>
          {copyShortcutLabel && <span className="popup-shortcut">{copyShortcutLabel}</span>}
        </div>
      )}

      {onOpenDetail && (
        <div
          role="menuitem"
          tabIndex={-1}
          className="popup-item"
          onClick={() => {
            onOpenDetail(entry);
            onClose();
          }}
        >
          <span>{t.ctxInspectDetail}</span>
          <span className="popup-shortcut">↵</span>
        </div>
      )}

      {deviceCapabilities?.mapping !== false && (entry.isStacktrace || entry.isCrash) && (
        <div
          role="menuitem"
          tabIndex={-1}
          className="popup-item"
          onClick={() => {
            const msg = entry.message;
            onClose();
            onRetrace(msg);
          }}
        >
          {t.ctxRetrace}
        </div>
      )}

      {chunkHeader && onInspectChunkedJson ? (
        <div
          role="menuitem"
          tabIndex={-1}
          className="popup-item"
          onClick={() => {
            onClose();
            onInspectChunkedJson(entry);
          }}
        >
          {t.ctxInspectChunkedJson(chunkHeader.seq, chunkHeader.total)}
        </div>
      ) : (
        jsonPayload && (
          <div
            role="menuitem"
            tabIndex={-1}
            className="popup-item"
            onClick={() => {
              onOpenJsonModal(jsonPayload);
              onClose();
            }}
          >
            {t.ctxInspectJson}
          </div>
        )
      )}

      {(selectedCount > 1 ||
        onOpenDetail ||
        (deviceCapabilities?.mapping !== false && (entry.isStacktrace || entry.isCrash)) ||
        (chunkHeader && onInspectChunkedJson) ||
        jsonPayload) && <div role="separator" className="popup-divider" />}

      {hasFilterItems && (
        <div
          role="menuitem"
          tabIndex={-1}
          data-submenu="filter"
          aria-haspopup="menu"
          aria-expanded={openSub === "filter"}
          className="popup-item popup-submenu-trigger"
          onMouseEnter={(e) => openSubmenu("filter", e.currentTarget)}
          onClick={(e) => openSubmenu("filter", e.currentTarget, true)}
        >
          <span>{t.ctxSubFilter}</span>
          <ChevronRight size={13} aria-hidden="true" style={{ opacity: 0.7 }} />
        </div>
      )}

      {hasAliasSub && (
        <div
          role="menuitem"
          tabIndex={-1}
          data-submenu="alias"
          aria-haspopup="menu"
          aria-expanded={openSub === "alias"}
          className="popup-item popup-submenu-trigger"
          onMouseEnter={(e) => openSubmenu("alias", e.currentTarget)}
          onClick={(e) => openSubmenu("alias", e.currentTarget, true)}
        >
          <span>{t.ctxSubBindAlias}</span>
          <ChevronRight size={13} aria-hidden="true" style={{ opacity: 0.7 }} />
        </div>
      )}

      {hasAppActionsSub && (
        <div
          role="menuitem"
          tabIndex={-1}
          data-submenu="app"
          aria-haspopup="menu"
          aria-expanded={openSub === "app"}
          className="popup-item popup-submenu-trigger"
          onMouseEnter={(e) => openSubmenu("app", e.currentTarget)}
          onClick={(e) => openSubmenu("app", e.currentTarget, true)}
        >
          <span>{t.ctxSubAppActions}</span>
          <ChevronRight size={13} aria-hidden="true" style={{ opacity: 0.7 }} />
        </div>
      )}

      {showOfflineApkItem && openApkInspectorItem}

      {hasTimeDeltaSub && (
        <div
          role="menuitem"
          tabIndex={-1}
          data-submenu="time"
          aria-haspopup="menu"
          aria-expanded={openSub === "time"}
          className="popup-item popup-submenu-trigger"
          onMouseEnter={(e) => openSubmenu("time", e.currentTarget)}
          onClick={(e) => openSubmenu("time", e.currentTarget, true)}
        >
          <span>{t.ctxSubTimeDelta}</span>
          <ChevronRight size={13} aria-hidden="true" style={{ opacity: 0.7 }} />
        </div>
      )}

      {(hasFilterItems || hasAliasSub || hasAppActionsSub || showOfflineApkItem || hasTimeDeltaSub) && (
        <div role="separator" className="popup-divider" />
      )}

      {onToggleBookmark && (
        <div
          role="menuitem"
          tabIndex={-1}
          className="popup-item"
          onClick={() => {
            onToggleBookmark(entry.id);
            closeAndRestoreFocus();
          }}
        >
          <span>{isBookmarked ? t.ctxRemoveBookmark : t.ctxToggleBookmark}</span>
          {bookmarkShortcutLabel && (
            <span className="popup-shortcut">{bookmarkShortcutLabel}</span>
          )}
        </div>
      )}
      {onClearBookmarks && bookmarkCount > 0 && (
        <div
          role="menuitem"
          tabIndex={-1}
          className="popup-item"
          onClick={() => {
            onClearBookmarks();
            closeAndRestoreFocus();
          }}
        >
          {t.ctxClearBookmarks(bookmarkCount)}
        </div>
      )}

      <div
        role="menuitem"
        tabIndex={-1}
        className="popup-item"
        onClick={() => {
          copyText(entry.message)
            .then(() => onShowToast(t.toastCopiedMsg))
            .catch((e) => onShowToast(t.toastActionFailed(formatBackendError(e, t))));
          closeAndRestoreFocus();
        }}
      >
        {t.ctxCopyMsg}
      </div>
      <div
        role="menuitem"
        tabIndex={-1}
        className="popup-item"
        onClick={() => {
          copyText(formatLogEntryAsText(entry, formatting))
            .then(() => onShowToast(t.toastCopiedLine))
            .catch((e) => onShowToast(t.toastActionFailed(formatBackendError(e, t))));
          closeAndRestoreFocus();
        }}
      >
        {t.ctxCopyLine}
      </div>

      <div role="separator" className="popup-divider" />

      <div
        role="menuitem"
        tabIndex={-1}
        className="popup-item"
        onClick={() => {
          onClearViewOnly();
          closeAndRestoreFocus();
        }}
      >
        <span>{t.ctxClearViewOnly}</span>
        {clearShortcutLabel && <span className="popup-shortcut">{clearShortcutLabel}</span>}
      </div>
      {deviceCapabilities?.clearDeviceBuffer !== false && (
        <div
          role="menuitem"
          tabIndex={-1}
          aria-disabled={!isLiveDeviceOnline}
          className={`popup-item ${!isLiveDeviceOnline ? "disabled" : ""}`}
          onClick={() => {
            if (!isLiveDeviceOnline) return;
            onClearDeviceBuffer();
            closeAndRestoreFocus();
          }}
        >
          {t.ctxClearDeviceBuffer}
        </div>
      )}

      {openSub && (
        <div
          ref={subMenuRef}
          role="menu"
          className="popup-menu popup-submenu"
          style={{
            left: subPos?.left ?? -9999,
            top: subPos?.top ?? -9999,
            opacity: subPos ? 1 : 0,
            pointerEvents: subPos ? "auto" : "none",
          }}
        >
          {renderSubmenuContent()}
        </div>
      )}
    </div>,
    document.body
  );
};
