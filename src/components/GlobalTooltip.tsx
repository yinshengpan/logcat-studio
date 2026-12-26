/**
 * @file IntelliJ New UI 风格全局悬停功能提示（GlobalTooltip）
 *
 * 自动接管全站所有带有 `title` 或 `data-tooltip` 属性的交互元素：
 * - 悬停时临时剥离原生 `title` 到 `data-ij-title`，避免 macOS WKWebView 原生气泡延迟重影；
 * - 首次悬停 320ms 后展示；连续在图标间移动（450ms 内）热启动 70ms 极速切换；
 * - 自动识别文案末尾括号中的快捷键（如 `(Cmd+K)`、`(Esc)`）并渲染为 `<kbd>` 徽章；
 * - `.left-toolbar` 内按钮默认在右侧弹出，其余按钮默认在下方弹出，贴边自动翻转防裁切。
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";

interface TooltipState {
  text: string;
  rect: DOMRect;
  preferRight: boolean;
}

/** 识别末尾括号内的真实快捷键标记（需至少含一个修饰键，或为明确的独立功能键） */
const SHORTCUT_SUFFIX_RE =
  /^(.*?)\s*\(((?:(?:Cmd|Ctrl|Alt|Option|Shift)\+)+(?:[A-Za-z0-9,./+\-=;'[\]\\`]+|Space|Enter|Esc|Escape|Tab|Backspace|Delete|Home|End|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|F(?:1[0-2]|[1-9]))|(?:Esc|Escape|Enter|Tab|Space|Backspace|Delete|Home|End|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|F(?:1[0-2]|[1-9])))\)\s*$/;

export function parseTooltipContent(raw: string): { label: string; shortcut: string | null } {
  const m = raw.match(SHORTCUT_SUFFIX_RE);
  if (m && m[1].trim().length > 0) {
    return { label: m[1].trim(), shortcut: m[2] };
  }
  return { label: raw, shortcut: null };
}

/** 查找最近带 `title` / `data-ij-title` / `data-tooltip` 的元素 */
function findTooltipTarget(node: EventTarget | null): HTMLElement | null {
  let el = node instanceof HTMLElement ? node : node instanceof Node ? node.parentElement : null;
  while (el) {
    if (
      el.hasAttribute("data-tooltip") ||
      el.hasAttribute("data-ij-title") ||
      el.hasAttribute("title")
    ) {
      const text =
        el.getAttribute("data-tooltip") ||
        el.getAttribute("data-ij-title") ||
        el.getAttribute("title") ||
        "";
      if (text.trim().length > 0) {
        return el;
      }
    }
    el = el.parentElement;
  }
  return null;
}

/**
 * 判断某个 scroll 事件是否应隐藏当前显示的 tooltip：
 * 仅当滚动容器本身包含当前悬停目标节点时才隐藏，避免日志流自动滚动误关工具栏/标签提示。
 */
export function shouldHideTooltipOnScroll(
  scrollTarget: EventTarget | null,
  activeTarget: Node | null
): boolean {
  if (!activeTarget || !scrollTarget) return false;
  if (typeof Node !== "undefined" && scrollTarget instanceof Node) {
    return scrollTarget.contains(activeTarget);
  }
  const maybeContainer = scrollTarget as { contains?: (node: Node) => boolean };
  return typeof maybeContainer.contains === "function"
    ? maybeContainer.contains(activeTarget)
    : false;
}

/** 临时隐藏元素原生 `title`，避免 WKWebView 双重提示；无 `aria-label` 时同步补全可访问名称 */
function suppressNativeTitle(el: HTMLElement): string {
  const dataTip = el.getAttribute("data-tooltip");
  if (dataTip && dataTip.trim()) return dataTip.trim();
  const title = el.getAttribute("title");
  if (title !== null) {
    el.setAttribute("data-ij-title", title);
    el.removeAttribute("title");
    if (!el.hasAttribute("aria-label") && title.trim()) {
      el.setAttribute("aria-label", title);
      el.setAttribute("data-ij-aria", "1");
    }
    return title.trim();
  }
  return (el.getAttribute("data-ij-title") || "").trim();
}

/** 恢复元素原生 `title` 属性并清理临时写入的 `aria-label` */
function restoreNativeTitle(el: HTMLElement | null) {
  if (!el) return;
  const saved = el.getAttribute("data-ij-title");
  if (saved !== null) {
    if (!el.hasAttribute("title")) {
      el.setAttribute("title", saved);
    }
    el.removeAttribute("data-ij-title");
  }
  if (el.getAttribute("data-ij-aria") === "1") {
    el.removeAttribute("aria-label");
    el.removeAttribute("data-ij-aria");
  }
}

export const GlobalTooltip: React.FC = () => {
  const [tip, setTip] = useState<TooltipState | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let activeTarget: HTMLElement | null = null;
    let showTimer: number | null = null;
    let aliveTimer: number | null = null;
    let lastHiddenAt = 0;

    const clearTimer = () => {
      if (showTimer !== null) {
        window.clearTimeout(showTimer);
        showTimer = null;
      }
      if (aliveTimer !== null) {
        window.clearInterval(aliveTimer);
        aliveTimer = null;
      }
    };

    const hide = () => {
      clearTimer();
      restoreNativeTitle(activeTarget);
      if (activeTarget) {
        lastHiddenAt = Date.now();
        activeTarget = null;
      }
      setTip(null);
      setPos(null);
    };

    const onPointerOver = (e: PointerEvent) => {
      const target = findTooltipTarget(e.target);
      if (!target) {
        if (activeTarget) hide();
        return;
      }
      if (target === activeTarget) return;

      clearTimer();
      restoreNativeTitle(activeTarget);
      activeTarget = target;

      const text = suppressNativeTitle(target);
      if (!text) {
        activeTarget = null;
        setTip(null);
        return;
      }

      const preferRight = Boolean(target.closest(".left-toolbar"));
      const warm = Date.now() - lastHiddenAt <= 450;
      const delay = warm ? 70 : 320;

      showTimer = window.setTimeout(() => {
        showTimer = null;
        if (!activeTarget || !activeTarget.isConnected) {
          hide();
          return;
        }
        const latestText = suppressNativeTitle(activeTarget);
        if (!latestText) return;
        setTip({
          text: latestText,
          rect: activeTarget.getBoundingClientRect(),
          preferRight,
        });
        // 仅在 Tooltip 显示期间轻量轮询挂载状态，避免高频日志流触发全局 MutationObserver
        if (aliveTimer === null) {
          aliveTimer = window.setInterval(() => {
            if (!activeTarget || !activeTarget.isConnected) {
              hide();
            }
          }, 500);
        }
      }, delay);
    };

    const onPointerOut = (e: PointerEvent) => {
      if (!activeTarget) return;
      const related = e.relatedTarget as Node | null;
      if (related && activeTarget.contains(related)) return;
      hide();
    };

    const onScroll = (e: Event) => {
      if (shouldHideTooltipOnScroll(e.target, activeTarget)) {
        hide();
      }
    };

    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    document.addEventListener("pointerdown", hide, true);
    document.addEventListener("wheel", hide, true);
    document.addEventListener("keydown", hide, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", hide);

    return () => {
      clearTimer();
      restoreNativeTitle(activeTarget);
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      document.removeEventListener("pointerdown", hide, true);
      document.removeEventListener("wheel", hide, true);
      document.removeEventListener("keydown", hide, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", hide);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tip) {
      setPos(null);
      return;
    }
    const el = tipRef.current;
    const w = el?.offsetWidth ?? 160;
    const h = el?.offsetHeight ?? 28;
    const margin = 8;
    const gap = 7;

    let left: number;
    let top: number;
    if (tip.preferRight) {
      left = tip.rect.right + gap;
      top = tip.rect.top + (tip.rect.height - h) / 2;
      if (left + w > window.innerWidth - margin) {
        left = tip.rect.left - w - gap;
      }
    } else {
      left = tip.rect.left + (tip.rect.width - w) / 2;
      top = tip.rect.bottom + gap;
      if (top + h > window.innerHeight - margin) {
        top = tip.rect.top - h - gap;
      }
    }

    left = Math.max(margin, Math.min(left, window.innerWidth - w - margin));
    top = Math.max(margin, Math.min(top, window.innerHeight - h - margin));
    setPos({ left, top });
  }, [tip]);

  if (!tip) return null;
  const { label, shortcut } = parseTooltipContent(tip.text);

  return (
    <div
      ref={tipRef}
      role="tooltip"
      className="ij-tooltip"
      style={{
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        visibility: pos ? "visible" : "hidden",
      }}
    >
      <span className="ij-tooltip-text">{label}</span>
      {shortcut && <kbd className="ij-tooltip-kbd mono">{shortcut}</kbd>}
    </div>
  );
};
