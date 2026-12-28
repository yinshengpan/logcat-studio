/**
 * @file 抓包流表格右键上下文菜单组件（ProxyFlowContextMenu）
 * 通过 `createPortal(..., document.body)` 渲染（层级 `z-index: 900` 低于模态弹窗），
 * 支持视口边界钳位、自动聚焦与 `ArrowDown`/`ArrowUp`/`Home`/`End`/`Enter`/`Space`/`Escape`/`Tab` 键盘导航。
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Ban,
  Copy,
  Filter,
  FlaskConical,
  KeyRound,
  OctagonPause,
  Pencil,
  Repeat2,
  ScrollText,
  ShieldOff,
} from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type { ProxyFlowSummary } from "../../types";

export interface ProxyFlowContextMenuProps {
  row: ProxyFlowSummary;
  x: number;
  y: number;
  attachedSerial: string;
  onCopyUrl: (row: ProxyFlowSummary) => void;
  onFilterHost: (host: string) => void;
  onExcludeHost?: (host: string) => void;
  onRepeat: (row: ProxyFlowSummary) => void;
  onEditReplay: (row: ProxyFlowSummary) => void;
  onMockLocal: (row: ProxyFlowSummary) => void;
  onAddBreakpoint: (row: ProxyFlowSummary) => void;
  onAddDecryptRule?: (row: ProxyFlowSummary) => void;
  onJumpToLogcat: (row: ProxyFlowSummary) => void;
  onAddPassthrough: (host: string) => void;
  onClose: () => void;
  t: I18nMessages;
}

/**
 * 抓包流表格右键菜单组件。
 */
export const ProxyFlowContextMenu: React.FC<ProxyFlowContextMenuProps> = ({
  row,
  x,
  y,
  attachedSerial,
  onCopyUrl,
  onFilterHost,
  onExcludeHost,
  onRepeat,
  onEditReplay,
  onMockLocal,
  onAddBreakpoint,
  onAddDecryptRule,
  onJumpToLogcat,
  onAddPassthrough,
  onClose,
  t,
}) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const prevFocusedRef = useRef<HTMLElement | null>(null);
  if (prevFocusedRef.current === null && document.activeElement instanceof HTMLElement) {
    prevFocusedRef.current = document.activeElement;
  }
  const [pos, setPos] = useState<{ left: number; top: number }>(() => ({
    left: Math.max(8, Math.min(x, window.innerWidth - 220)),
    top: Math.max(8, Math.min(y, window.innerHeight - 280)),
  }));

  const canHttpDebug =
    (row.scheme === "http" || row.scheme === "https") && row.method !== "CONNECT";
  const canPassthrough =
    row.scheme === "https" || row.scheme === "wss" || row.method === "CONNECT";

  // 挂载后按真实尺寸钳位至视口范围并自动聚焦菜单容器
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const maxLeft = Math.max(pad, window.innerWidth - rect.width - pad);
    const maxTop = Math.max(pad, window.innerHeight - rect.height - pad);
    setPos({
      left: Math.max(pad, Math.min(x, maxLeft)),
      top: Math.max(pad, Math.min(y, maxTop)),
    });
    el.focus({ preventScroll: true });
  }, [x, y]);

  // 监听外部点击、窗口缩放与失焦以自动收起菜单（通过 ref 读取最新 onClose 避免频繁重绑）
  useEffect(() => {
    const onMouseDown = (ev: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(ev.target as Node)) {
        onCloseRef.current();
      }
    };
    const onDismiss = () => onCloseRef.current();
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("resize", onDismiss);
    window.addEventListener("blur", onDismiss);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("resize", onDismiss);
      window.removeEventListener("blur", onDismiss);
    };
  }, []);

  const handleKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
    if (ev.nativeEvent.isComposing || ev.keyCode === 229) return;
    const el = menuRef.current;
    if (!el) return;
    const items = Array.from(
      el.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
    );
    if (ev.key === "Escape" || ev.key === "Tab") {
      ev.preventDefault();
      ev.stopPropagation();
      const prev = prevFocusedRef.current;
      onCloseRef.current();
      if (prev && prev.isConnected) {
        prev.focus({ preventScroll: true });
      }
      return;
    }
    if (items.length === 0) return;
    const curIdx = items.indexOf(document.activeElement as HTMLElement);
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      ev.stopPropagation();
      const next = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
      items[next].focus();
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      ev.stopPropagation();
      const next = curIdx < 0 ? items.length - 1 : (curIdx - 1 + items.length) % items.length;
      items[next].focus();
    } else if (ev.key === "Home") {
      ev.preventDefault();
      ev.stopPropagation();
      items[0].focus();
    } else if (ev.key === "End") {
      ev.preventDefault();
      ev.stopPropagation();
      items[items.length - 1].focus();
    } else if (ev.key === "Enter" || ev.key === " ") {
      const active = document.activeElement as HTMLElement | null;
      if (active && items.includes(active)) {
        ev.preventDefault();
        ev.stopPropagation();
        active.click();
      }
    }
  };

  const runAction = (fn: () => void, disabled = false) => {
    if (disabled) return;
    onClose();
    fn();
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      className="popup-menu proxy-ctx-menu"
      style={{ left: pos.left, top: pos.top }}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={handleKeyDown}
    >
      <div
        role="menuitem"
        tabIndex={-1}
        className="popup-item proxy-ctx-item"
        onClick={() => runAction(() => onCopyUrl(row))}
      >
        <Copy size={12} strokeWidth={1.5} aria-hidden="true" />
        <span>{t.proxyCopyUrlBtn}</span>
      </div>
      <div
        role="menuitem"
        tabIndex={-1}
        className="popup-item proxy-ctx-item"
        onClick={() => runAction(() => onFilterHost(row.host))}
      >
        <Filter size={12} strokeWidth={1.5} aria-hidden="true" />
        <span>{t.proxyCtxFilterHost}</span>
      </div>
      {onExcludeHost && (
        <div
          role="menuitem"
          tabIndex={-1}
          className="popup-item proxy-ctx-item"
          onClick={() => runAction(() => onExcludeHost(row.host))}
        >
          <Ban size={12} strokeWidth={1.5} aria-hidden="true" />
          <span>{t.proxyCtxExcludeHost}</span>
        </div>
      )}

      {canHttpDebug && (
        <>
          <div role="separator" className="popup-divider" />
          <div
            role="menuitem"
            tabIndex={-1}
            className="popup-item proxy-ctx-item"
            onClick={() => runAction(() => onRepeat(row))}
          >
            <Repeat2 size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyRepeatBtn}</span>
          </div>
          <div
            role="menuitem"
            tabIndex={-1}
            className="popup-item proxy-ctx-item"
            onClick={() => runAction(() => onEditReplay(row))}
          >
            <Pencil size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyEditReplayBtn}</span>
          </div>
          <div
            role="menuitem"
            tabIndex={-1}
            className="popup-item proxy-ctx-item"
            onClick={() => runAction(() => onMockLocal(row))}
          >
            <FlaskConical size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyMockLocalBtn}</span>
          </div>
          <div
            role="menuitem"
            tabIndex={-1}
            className="popup-item proxy-ctx-item"
            onClick={() => runAction(() => onAddBreakpoint(row))}
          >
            <OctagonPause size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyCtxAddBreakpoint}</span>
          </div>
          {onAddDecryptRule && (
            <div
              role="menuitem"
              tabIndex={-1}
              className="popup-item proxy-ctx-item"
              onClick={() => runAction(() => onAddDecryptRule(row))}
            >
              <KeyRound size={12} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.proxyCtxAddDecrypt}</span>
            </div>
          )}
        </>
      )}

      <div role="separator" className="popup-divider" />
      <div
        role="menuitem"
        tabIndex={-1}
        aria-disabled={!attachedSerial || undefined}
        className={`popup-item proxy-ctx-item ${!attachedSerial ? "is-disabled" : ""}`}
        onClick={() => runAction(() => onJumpToLogcat(row), !attachedSerial)}
      >
        <ScrollText size={12} strokeWidth={1.5} aria-hidden="true" />
        <span>{t.proxyJumpLogcatBtn}</span>
      </div>

      {canPassthrough && (
        <div
          role="menuitem"
          tabIndex={-1}
          className="popup-item proxy-ctx-item"
          onClick={() => runAction(() => onAddPassthrough(row.host))}
        >
          <ShieldOff size={12} strokeWidth={1.5} aria-hidden="true" />
          <span>{t.proxyAddPassthroughBtn}</span>
        </div>
      )}
    </div>,
    document.body
  );
};
