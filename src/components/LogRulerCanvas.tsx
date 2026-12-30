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

  const lastSizeRef = useRef<{ w: number; h: number; dpr: number }>({ w: 0, h: 0, dpr: 0 });
  const rafRef = useRef<number | null>(null);

  const drawMarkers = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.floor(rect.width * dpr));
    const h = Math.max(1, Math.floor(rect.height * dpr));
    if (lastSizeRef.current.w !== w || lastSizeRef.current.h !== h || lastSizeRef.current.dpr !== dpr) {
      canvas.width = w;
      canvas.height = h;
      lastSizeRef.current = { w, h, dpr };
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);
    if (filteredCount <= 0) return;

    const { error: errorColor, warn: warnColor, find: findColor, bookmark: bookmarkColor } =
      markerColorsRef.current;

    const cssH = Math.max(1, Math.ceil(rect.height));
    // 按整数像素行去重（Error=2 优先于 Warn=1），避免数万标记重叠 fillRect
    const rowState = new Uint8Array(cssH);
    for (const m of markers) {
      const py = Math.min(cssH - 1, Math.max(0, Math.floor((m.filteredIndex / filteredCount) * cssH)));
      const lv = m.level >= 4 ? 2 : 1;
      if (lv > rowState[py]) rowState[py] = lv;
    }
    ctx.fillStyle = warnColor;
    for (let y = 0; y < cssH; y++) {
      if (rowState[y] === 1) ctx.fillRect(1, y, rect.width - 2, 2);
    }
    ctx.fillStyle = errorColor;
    for (let y = 0; y < cssH; y++) {
      if (rowState[y] === 2) ctx.fillRect(1, y, rect.width - 2, 2);
    }
    if (findHitIndices.length > 0) {
      ctx.fillStyle = findColor;
      const findRows = new Uint8Array(cssH);
      for (const idx of findHitIndices) {
        const py = Math.min(cssH - 1, Math.max(0, Math.floor((idx / filteredCount) * cssH)));
        if (!findRows[py]) {
          findRows[py] = 1;
          ctx.fillRect(0, py, 4, 2);
        }
      }
    }
    if (bookmarkIndices.length > 0) {
      ctx.fillStyle = bookmarkColor;
      for (const idx of bookmarkIndices) {
        const y = (idx / filteredCount) * cssH;
        ctx.fillRect(0, Math.floor(y), rect.width, 3);
      }
    }
  }, [markers, findHitIndices, filteredCount, bookmarkIndices]);

  const drawMarkersRef = useRef(drawMarkers);
  drawMarkersRef.current = drawMarkers;

  const scheduleDraw = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      drawMarkersRef.current();
    });
  }, []);

  // Effect 1：响应主题切换同步刷新 CSS 变量缓存并立即安排重绘（确保暂停态/离线日志即时生效）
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
    scheduleDraw();
  }, [colors, scheduleDraw]);

  // Effect 2：合并同帧重绘
  useEffect(() => {
    scheduleDraw();
  }, [drawMarkers, scheduleDraw]);

  // Effect 3：ResizeObserver 仅在挂载时创建一次，避免随日志批次反复销毁/重建引发双倍重绘
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => scheduleDraw());
    ro.observe(canvas);
    return () => {
      ro.disconnect();
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [scheduleDraw]);

  // Effect 4：跨混合 DPI 显示器拖动窗口且日志静止时监听 DPR 变化并重绘标尺
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    let mq: MediaQueryList | null = null;
    let activeHandler: (() => void) | null = null;
    const bind = () => {
      const dpr = window.devicePixelRatio || 1;
      const nextMq = window.matchMedia(`(resolution: ${dpr}dppx)`);
      const onChange = () => {
        scheduleDraw();
        if (mq && activeHandler) {
          mq.removeEventListener("change", activeHandler);
        }
        bind();
      };
      mq = nextMq;
      activeHandler = onChange;
      nextMq.addEventListener("change", onChange);
    };
    bind();
    return () => {
      if (mq && activeHandler) {
        mq.removeEventListener("change", activeHandler);
      }
      mq = null;
      activeHandler = null;
    };
  }, [scheduleDraw]);

  return (
    <canvas
      ref={canvasRef}
      className="marker-track"
      title={title}
      aria-label={title}
      onClick={(e) => {
        if (filteredCount <= 0) return;
        const rect = e.currentTarget.getBoundingClientRect();
        if (rect.height <= 0) return;
        const ratio = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        const targetIdx = Math.max(
          0,
          Math.min(filteredCount - 1, Math.floor(ratio * filteredCount))
        );
        onJumpToIndex(targetIdx);
      }}
    />
  );
});

LogRulerCanvas.displayName = "LogRulerCanvas";
