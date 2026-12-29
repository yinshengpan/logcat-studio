/**
 * @file 模态框 LIFO 焦点陷阱（Focus Trap）与顶层弹窗判定 Hook。
 *
 * 设计要点：
 * 1. 模块级维护 LIFO 弹窗栈，仅栈顶弹窗响应 `Tab` 循环、`Escape`（可选 `onEscape`）与顶层判定（`isTopMostModal`）；
 * 2. 在 DOM commit 之前捕获打开前的 `activeElement`，避免 React `autoFocus` 或 `StrictMode` 双执行污染 `prevFocused`；
 * 3. 关闭栈顶弹窗时：若下层仍有弹窗，则安全归还焦点到下层弹窗（或其原聚焦子元素），避免焦点掉回 `document.body`；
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

/** 返回当前栈顶弹窗容器（若栈为空则返回 `null`） */
export function getTopMostModal(): HTMLElement | null {
  return activeTrapStack.length > 0 ? activeTrapStack[activeTrapStack.length - 1] : null;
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
  /** 允许视为“弹窗内部”的额外 Portal DOM 容器（如下拉菜单浮层） */
  allowOutsideRefs?: Array<React.RefObject<HTMLElement | null>>;
  /** 关闭/卸载时是否把焦点归还给打开弹窗前的元素或下层栈顶弹窗（默认 true） */
  restoreFocus?: boolean;
  /** 可选的顶层 Escape 关闭回调（内置 IME 组合态与 LIFO 栈顶校验） */
  onEscape?: () => void;
  /** 当该 Ref 为 true 时临时放行 Tab 键（供快捷键录制器捕获 Tab 组合键或退出录制） */
  suspendTabTrapRef?: React.RefObject<boolean>;
}

/**
 * 为模态框容器绑定 LIFO 焦点陷阱、可选顶层 Escape 响应与安全焦点归还能力。
 */
export function useFocusTrap(
  containerRef: React.RefObject<HTMLElement | null>,
  active: boolean = true,
  options?: UseFocusTrapOptions
): void {
  const initialFocusRef = options?.initialFocusRef;
  const allowOutsideRefs = options?.allowOutsideRefs;
  const restoreFocus = options?.restoreFocus ?? true;
  const onEscape = options?.onEscape;
  const suspendTabTrapRef = options?.suspendTabTrapRef;

  const allowOutsideRefsRef = useRef(allowOutsideRefs);
  allowOutsideRefsRef.current = allowOutsideRefs;
  const initialFocusRefRef = useRef(initialFocusRef);
  initialFocusRefRef.current = initialFocusRef;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const suspendTabTrapRefRef = useRef(suspendTabTrapRef);
  suspendTabTrapRefRef.current = suspendTabTrapRef;

  // 在 render 阶段（React autoFocus 提交之前）捕获打开弹窗前的焦点元素，防 autoFocus/StrictMode 覆盖
  const prevFocusedRef = useRef<HTMLElement | null>(null);
  if (
    active &&
    prevFocusedRef.current === null &&
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement &&
    !containerRef.current?.contains(document.activeElement)
  ) {
    prevFocusedRef.current = document.activeElement;
  }

  useEffect(() => {
    if (!active) {
      prevFocusedRef.current = null;
      return;
    }
    const container = containerRef.current;
    if (!container) return;

    // 兜底：若首次激活时仍未捕获到有效外部焦点，补录一次（忽略已在容器内的元素）
    if (
      prevFocusedRef.current === null &&
      document.activeElement instanceof HTMLElement &&
      !container.contains(document.activeElement)
    ) {
      prevFocusedRef.current = document.activeElement;
    }
    const prevFocused = prevFocusedRef.current;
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
      if (!isTopMostModal(container)) return;

      if (e.key === "Escape" && onEscapeRef.current) {
        e.preventDefault();
        e.stopPropagation();
        onEscapeRef.current();
        return;
      }

      if (e.key !== "Tab" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (suspendTabTrapRefRef.current?.current) return;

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
      const wasTopMost = isTopMostModal(container);
      removeModalElement(container);
      if (!restoreFocus || !wasTopMost) return;
      const nextTop = getTopMostModal();
      if (!nextTop) {
        if (prevFocused?.isConnected) {
          prevFocused.focus({ preventScroll: true });
        }
      } else if (prevFocused?.isConnected && nextTop.contains(prevFocused)) {
        prevFocused.focus({ preventScroll: true });
      } else if (nextTop.isConnected) {
        const focusables = getVisibleFocusableElements([nextTop]);
        (focusables[0] ?? nextTop).focus({ preventScroll: true });
      }
    };
  }, [active, containerRef, restoreFocus]);
}
