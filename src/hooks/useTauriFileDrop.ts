/**
 * @file Tauri 原生文件拖拽监听通用 Hook
 * 统一封装 `getCurrentWebview().onDragDropEvent` 的挂载/卸载清理与拖拽高亮态管理，
 * 供独立工具窗口及主窗口复用。
 */
import { useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";

/**
 * 监听当前 Tauri WebView 的原生文件拖拽事件，返回实时悬停态并在释放时回调路径列表。
 */
export function useTauriFileDrop(onDrop: (paths: string[]) => void): boolean {
  const [isDragging, setIsDragging] = useState(false);
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((ev) => {
        if (disposed) return;
        if (ev.payload.type === "over") {
          setIsDragging(true);
        } else if (ev.payload.type === "leave") {
          setIsDragging(false);
        } else if (ev.payload.type === "drop") {
          setIsDragging(false);
          if (ev.payload.paths.length > 0) {
            onDropRef.current(ev.payload.paths);
          }
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  return isDragging;
}
