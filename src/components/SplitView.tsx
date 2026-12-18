import React, { useRef } from "react";
import { SplitNode } from "../types";

interface SplitViewProps {
  node: SplitNode;
  renderPane: (paneId: string) => React.ReactNode;
  onUpdateRatio: (splitId: string, ratio: number) => void;
}

export const SplitView: React.FC<SplitViewProps> = ({
  node,
  renderPane,
  onUpdateRatio,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);

  if (node.type === "leaf") {
    return <>{renderPane(node.paneId)}</>;
  }

  const isHorizontal = node.direction === "horizontal";

  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();

    const onMove = (ev: MouseEvent) => {
      const raw = isHorizontal
        ? (ev.clientX - rect.left) / rect.width
        : (ev.clientY - rect.top) / rect.height;
      const clamped = Math.max(0.15, Math.min(0.85, raw));
      onUpdateRatio(node.id, clamped);
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div
      ref={containerRef}
      className="split-container"
      style={{ flexDirection: isHorizontal ? "row" : "column" }}
    >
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

      <div
        className={`split-divider ${node.direction}`}
        onMouseDown={handleMouseDown}
      />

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
