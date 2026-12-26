/**
 * @file 递归分屏布局容器组件。
 * 基于二叉树节点结构渲染水平/垂直分屏，并支持通过拖拽分隔条实时调整两侧窗格比例。
 */
import React, { useEffect, useRef } from "react";
import { SplitNode } from "../types";

/** SplitView 组件的入参定义。 */
interface SplitViewProps {
  /** 当前分屏树节点（可为叶子窗格节点或包含左右/上下子节点的分割节点）。 */
  node: SplitNode;
  /** 叶子节点渲染回调，根据 paneId 返回对应的日志窗格视图。 */
  renderPane: (paneId: string) => React.ReactNode;
  /** 分屏比例更新回调，传入目标分割节点 ID 与归一化比例值 (0.15~0.85)。 */
  onUpdateRatio: (splitId: string, ratio: number) => void;
}

/**
 * 递归分屏视图组件。
 * @param props 组件属性
 * @param props.node 当前分屏树节点
 * @param props.renderPane 叶子窗格渲染函数
 * @param props.onUpdateRatio 分屏比例变更回调
 */
export const SplitView: React.FC<SplitViewProps> = ({
  node,
  renderPane,
  onUpdateRatio,
}) => {
  // 记录当前分割容器的 DOM 引用，用于拖拽时获取容器包围盒尺寸（所有 Hooks 必须在提前 return 之前声明）
  const containerRef = useRef<HTMLDivElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanupRef.current?.(), []);

  if (node.type === "leaf") {
    return <>{renderPane(node.paneId)}</>;
  }

  const isHorizontal = node.direction === "horizontal";

  // 按下分隔条时在 window 上绑定全局 mousemove/mouseup，确保鼠标移出分隔条后仍可顺滑拖拽
  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    let rafId = 0;
    let pendingRatio: number | null = null;

    const flushRatio = () => {
      rafId = 0;
      if (pendingRatio !== null) {
        onUpdateRatio(node.id, pendingRatio);
        pendingRatio = null;
      }
    };

    const onMove = (ev: MouseEvent) => {
      // 将鼠标相对容器左上角的偏移量归一化为 [0, 1] 比例，使用 rAF 合帧平滑更新
      const raw = isHorizontal
        ? (ev.clientX - rect.left) / rect.width
        : (ev.clientY - rect.top) / rect.height;
      // 统一限制在 [0.15, 0.85] 区间，与 ARIA 及键盘微调范围一致
      pendingRatio = Math.max(0.15, Math.min(0.85, raw));
      if (rafId === 0) {
        rafId = window.requestAnimationFrame(flushRatio);
      }
    };

    dragCleanupRef.current?.();
    const onUp = () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (pendingRatio !== null) {
        onUpdateRatio(node.id, pendingRatio);
        pendingRatio = null;
      }
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", onUp);
      dragCleanupRef.current = null;
    };
    dragCleanupRef.current = onUp;

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("blur", onUp);
  };

  return (
    <div
      ref={containerRef}
      className="split-container"
      style={{ flexDirection: isHorizontal ? "row" : "column" }}
    >
      {/* 第一子窗格：扣除 3px 分隔条宽度的一半 (1.5px)，避免容器总尺寸溢出 */}
      <div
        style={{
          flexBasis: `calc(${node.ratio * 100}% - 1.5px)`,
          flexGrow: 0,
          flexShrink: 0,
          minWidth: 0,
          minHeight: 0,
          display: "flex",
        }}
      >
        <SplitView node={node.first} renderPane={renderPane} onUpdateRatio={onUpdateRatio} />
      </div>

      {/* 可拖拽分隔条（支持键盘方向键微调，双击恢复 50/50 均分） */}
      <div
        role="separator"
        aria-orientation={isHorizontal ? "vertical" : "horizontal"}
        aria-valuemin={15}
        aria-valuemax={85}
        aria-valuenow={Math.round(node.ratio * 100)}
        tabIndex={0}
        className={`split-divider ${node.direction}`}
        onMouseDown={handleMouseDown}
        onDoubleClick={() => onUpdateRatio(node.id, 0.5)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          const decKey = isHorizontal ? "ArrowLeft" : "ArrowUp";
          const incKey = isHorizontal ? "ArrowRight" : "ArrowDown";
          if (e.key === decKey) {
            e.preventDefault();
            onUpdateRatio(node.id, Math.max(0.15, Number((node.ratio - 0.04).toFixed(2))));
          } else if (e.key === incKey) {
            e.preventDefault();
            onUpdateRatio(node.id, Math.min(0.85, Number((node.ratio + 0.04).toFixed(2))));
          } else if (e.key === "Enter" || e.key === "Home") {
            e.preventDefault();
            onUpdateRatio(node.id, 0.5);
          }
        }}
      />

      {/* 第二子窗格：使用 flex: 1 自动占满剩余空间 */}
      <div
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          display: "flex",
        }}
      >
        <SplitView node={node.second} renderPane={renderPane} onUpdateRatio={onUpdateRatio} />
      </div>
    </div>
  );
};
