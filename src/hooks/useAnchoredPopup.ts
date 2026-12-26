/**
 * @file Portal 锚点浮层定位与外点关闭通用 Hook
 * 根据触发器元素位置自动计算固定定位坐标（下方空间不足时自动向上翻转并夹紧视口边界），
 * 同步监听窗口尺寸变化、外层滚动容器滚动与外部 `mousedown` 自动收起。
 */
import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from "react";

export interface AnchoredPopupRect {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  openUpward: boolean;
}

export interface UseAnchoredPopupOptions {
  open: boolean;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
  popupRef: RefObject<HTMLElement | null>;
  /** 额外的“视为内部”容器（例如包含触发器在内的外层 wrapper） */
  containerRef?: RefObject<HTMLElement | null>;
  /** 触发器所在的滚动父容器（滚动时实时刷新坐标） */
  scrollContainerRef?: RefObject<HTMLElement | null>;
  /** 估算浮层高度，用于判定是否需要向上翻转 */
  estimatedHeight: number;
  /** 触发器与浮层之间的间距（px，默认 4） */
  offset?: number;
}

/**
 * 管理锚定在指定触发器旁的 Portal 浮层视口定位与点击外部收起。
 */
export function useAnchoredPopup({
  open,
  onClose,
  triggerRef,
  popupRef,
  containerRef,
  scrollContainerRef,
  estimatedHeight,
  offset = 4,
}: UseAnchoredPopupOptions): AnchoredPopupRect | null {
  const [rect, setRect] = useState<AnchoredPopupRect | null>(null);

  const updateRect = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const box = trigger.getBoundingClientRect();
    const spaceBelow = window.innerHeight - box.bottom - 10;
    const openUpward = spaceBelow < estimatedHeight && box.top > spaceBelow;
    const clampedLeft = Math.max(8, Math.min(box.left, window.innerWidth - box.width - 8));
    setRect(
      openUpward
        ? {
            left: clampedLeft,
            bottom: Math.max(8, window.innerHeight - box.top + offset),
            width: box.width,
            openUpward,
          }
        : {
            left: clampedLeft,
            top: Math.max(8, box.bottom + offset),
            width: box.width,
            openUpward,
          }
    );
  }, [triggerRef, estimatedHeight, offset]);

  useLayoutEffect(() => {
    if (!open) {
      setRect(null);
      return;
    }
    updateRect();
    const scrollEl = scrollContainerRef?.current ?? null;
    window.addEventListener("resize", updateRect);
    scrollEl?.addEventListener("scroll", updateRect, { passive: true });
    return () => {
      window.removeEventListener("resize", updateRect);
      scrollEl?.removeEventListener("scroll", updateRect);
    };
  }, [open, updateRect, scrollContainerRef]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      const inTrigger = triggerRef.current?.contains(target) ?? false;
      const inContainer = containerRef?.current?.contains(target) ?? false;
      const inPopup = popupRef.current?.contains(target) ?? false;
      if (!inTrigger && !inContainer && !inPopup) {
        onClose();
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [open, onClose, triggerRef, containerRef, popupRef]);

  return rect;
}
