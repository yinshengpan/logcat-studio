/**
 * @file 模态框 LIFO 焦点陷阱（Focus Trap）与顶层弹窗判定 Hook。
 *
 * 设计要点：
 * 1. 模块级维护 LIFO 弹窗栈，仅栈顶弹窗响应 `Tab` 循环与顶层判定（`isTopMostModal`），
 *    避免异步叠加弹窗（如 `ConfirmModal` 盖在 `SettingsModal` 上）时 Escape 误关下层弹窗；
 * 2. 不劫持 `Escape` / `Enter` / 方向键，由各弹窗保留自身领域快捷键（并结合 `isTopMostModal`）；
 * 3. 通过 `requestAnimationFrame` 延后执行初始聚焦，保留子组件 `autoFocus` 与 `useEffect` 聚焦；
 * 4. 不在 `window` blur/focus 时强抢焦点，兼容 Tauri 原生文件选择对话框；
 * 5. 支持 `allowOutsideRefs`，将 `createPortal` 渲染到 `document.body` 的下拉菜单视为弹窗内部区域。
 */
import { useEffect, useRef } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not(:disabled)",
  'input:not(:disabled):not([type="hidden"])',
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

/** 模块级 LIFO 活跃弹窗栈（纯 DOM 元素引用，可通过导出辅助函数独立单测） */
const activeTrapStack: HTMLElement[] = [];

/** 将弹窗容器压入栈顶（若已存在则先移除旧位置再压顶） */
export function pushModalElement(el: HTMLElement): void {
  const idx = activeTrapStack.indexOf(el);
  if (idx !== -1) activeTrapStack.splice(idx, 1);
  activeTrapStack.push(el);
}

/** 从栈中移除弹窗容器 */
export function removeModalElement(el: HTMLElement): void {
  const idx = activeTrapStack.indexOf(el);
  if (idx !== -1) activeTrapStack.splice(idx, 1);
}

/** 判断指定容器是否位于当前模态框栈顶 */
export function isTopMostModal(el: HTMLElement | null | undefined): boolean {
  if (!el || activeTrapStack.length === 0) return false;
  return activeTrapStack[activeTrapStack.length - 1] === el;
}

/** 返回当前活跃模态框栈深度（仅用于调试/测试） */
export function getModalStackSize(): number {
  return activeTrapStack.length;
}

function getVisibleFocusableElements(roots: HTMLElement[]): HTMLElement[] {
  const seen = new Set<HTMLElement>();
  const out: HTMLElement[] = [];
  for (const root of roots) {
    const nodes = root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
    for (const node of nodes) {
      if (seen.has(node)) continue;
      if (node.closest('[aria-hidden="true"]')) continue;
      if (node.getClientRects().length === 0) continue;
      seen.add(node);
      out.push(node);
    }
  }
  return out;
}

function containsElement(roots: HTMLElement[], target: EventTarget | null): boolean {
  if (!(target instanceof Node)) return false;
  return roots.some((root) => root.contains(target));
}

export interface UseFocusTrapOptions {
  /** 显式指定的初始聚焦目标（若弹窗内部已有焦点则不覆盖） */
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  /** 允许视为“弹窗内部”的额外 Portal DOM 容器（如 XlogDecodeModal 的 App 下拉菜单） */
  allowOutsideRefs?: Array<React.RefObject<HTMLElement | null>>;
  /** 关闭/卸载时是否把焦点归还给打开弹窗前的元素（默认 true） */
  restoreFocus?: boolean;
}

/**
 * 为模态框容器绑定 LIFO 焦点陷阱与关闭焦点归还能力。
 */
export function useFocusTrap(
  containerRef: React.RefObject<HTMLElement | null>,
  active: boolean = true,
  options?: UseFocusTrapOptions
): void {
  const initialFocusRef = options?.initialFocusRef;
  const allowOutsideRefs = options?.allowOutsideRefs;
  const restoreFocus = options?.restoreFocus ?? true;

  // 通过 ref 读取最新外部 Portal 引用列表，避免每次渲染重绑 listener 与重置弹窗栈位置
  const allowOutsideRefsRef = useRef(allowOutsideRefs);
  allowOutsideRefsRef.current = allowOutsideRefs;
  const initialFocusRefRef = useRef(initialFocusRef);
  initialFocusRefRef.current = initialFocusRef;

  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (!container) return;

    const prevFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    pushModalElement(container);

    const getRoots = (): HTMLElement[] => {
      const roots: HTMLElement[] = [container];
      const extras = allowOutsideRefsRef.current;
      if (extras) {
        for (const r of extras) {
          if (r.current) roots.push(r.current);
        }
      }
      return roots;
    };

    const rafId = window.requestAnimationFrame(() => {
      if (!isTopMostModal(container)) return;
      const roots = getRoots();
      if (containsElement(roots, document.activeElement)) return;
      const explicit = initialFocusRefRef.current?.current;
      if (explicit && explicit.getClientRects().length > 0) {
        explicit.focus({ preventScroll: true });
        return;
      }
      const focusables = getVisibleFocusableElements([container]);
      if (focusables.length > 0) {
        focusables[0].focus({ preventScroll: true });
      } else {
        container.focus({ preventScroll: true });
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Tab") return;
      if (!isTopMostModal(container)) return;

      const roots = getRoots();
      const focusables = getVisibleFocusableElements(roots);
      if (focusables.length === 0) {
        e.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const current = document.activeElement instanceof HTMLElement ? document.activeElement : null;

      if (!current || !containsElement(roots, current)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus({ preventScroll: true });
        return;
      }

      if (e.shiftKey) {
        if (current === first || current === container) {
          e.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else {
        if (current === last) {
          e.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", onKeyDown, true);
      removeModalElement(container);
      if (restoreFocus && activeTrapStack.length === 0 && prevFocused?.isConnected) {
        prevFocused.focus({ preventScroll: true });
      }
    };
  }, [active, containerRef, restoreFocus]);
}
