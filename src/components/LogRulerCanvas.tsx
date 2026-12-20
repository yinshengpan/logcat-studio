/**
 * @file 日志视口右侧边缘定位标尺 Canvas 组件。
 * 绘制 Error/Warn 标记线、页内查找命中与书签刻度，并支持点击跳转至对应行。
 */
import React, { useCallback, useEffect, useRef } from "react";
import type { LogColorScheme, MarkerTick } from "../types";

export interface LogRulerCanvasProps {
  filteredCount: number;
  markers: MarkerTick[];
  findHitIndices: number[];
  bookmarkIndices: number[];
  colors: LogColorScheme;
  title: string;
  onJumpToIndex: (index: number) => void;
}

export const LogRulerCanvas: React.FC<LogRulerCanvasProps> = React.memo(({
  filteredCount,
  markers,
  findHitIndices,
  bookmarkIndices,
  colors,
  title,
  onJumpToIndex,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // 缓存右侧滚动条轨道标记配色（仅在主题/配色变化时读取一次 CSS 变量，避免每批日志流强制样式重算）
  const markerColorsRef = useRef({
    error: "#f75464",
    warn: "#e2a83b",
    find: "#56a8f5",
    bookmark: "#38bdf8",
  });

  // Effect 1（必须先于下方 drawMarkers effect）：响应主题切换同步刷新 CSS 变量缓存
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const styles = getComputedStyle(canvas);
    markerColorsRef.current = {
      error: styles.getPropertyValue("--marker-error").trim() || "#f75464",
      warn: styles.getPropertyValue("--marker-warn").trim() || "#e2a83b",
      find: styles.getPropertyValue("--marker-find").trim() || "#56a8f5",
      bookmark: styles.getPropertyValue("--marker-bookmark").trim() || "#38bdf8",
    };
  }, [colors]);

  // `colors` 必须保留在依赖数组中，以便主题切换后紧接着重绘 Canvas
  const drawMarkers = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.floor(rect.width * dpr));
    canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, rect.width, rect.height);
    if (filteredCount <= 0) return;

    const { error: errorColor, warn: warnColor, find: findColor, bookmark: bookmarkColor } =
      markerColorsRef.current;

    const h = rect.height;
    for (const m of markers) {
      const y = (m.filteredIndex / filteredCount) * h;
      ctx.fillStyle = m.level >= 4 ? errorColor : warnColor;
      ctx.fillRect(1, Math.floor(y), rect.width - 2, 2);
    }
    for (const idx of findHitIndices) {
      const y = (idx / filteredCount) * h;
      ctx.fillStyle = findColor;
      ctx.fillRect(0, Math.floor(y), 4, 2);
    }
    if (bookmarkIndices.length > 0) {
      ctx.fillStyle = bookmarkColor;
      for (const idx of bookmarkIndices) {
        const y = (idx / filteredCount) * h;
        ctx.fillRect(0, Math.floor(y), rect.width, 3);
      }
    }
  }, [markers, findHitIndices, filteredCount, bookmarkIndices, colors]);

  // Effect 2：绘制标尺
  useEffect(() => {
    drawMarkers();
  }, [drawMarkers]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => drawMarkers());
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [drawMarkers]);

  return (
    <canvas
      ref={canvasRef}
      className="marker-track"
      title={title}
      aria-label={title}
      onClick={(e) => {
        if (filteredCount <= 0) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        const targetIdx = Math.floor(ratio * filteredCount);
        onJumpToIndex(targetIdx);
      }}
    />
  );
});

LogRulerCanvas.displayName = "LogRulerCanvas";
