/**
 * @file ADB 工具箱 - 设备文件浏览器（Android Studio Device Explorer 风格 TreeTable）
 * 支持树形懒加载展开、透明 `run-as` 应用沙盒访问（展开 `/data/data/<pkg>` 自动启用）、
 * Portal 右键上下文菜单、完整键盘/A11y 导航、受限只读文本预览及 `.log` / `.xlog` 一键联动。
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Copy,
  Crosshair,
  Database,
  File,
  FileCode2,
  FileKey2,
  FileText,
  Folder,
  Image,
  Loader2,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import {
  adbFsDelete,
  adbFsList,
  adbFsMkdir,
  adbFsPull,
  adbFsPush,
  adbFsReadPreview,
  getForegroundPackage,
} from "../../../api/tauri";
import { formatBackendError } from "../../../utils/errorMessages";
import type { DeviceFileEntry, DeviceFilePreview, StorageKind } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import { copyText } from "../../../utils/clipboard";
import { formatBytes, sanitizeDownloadFilename } from "../../../utils/formatters";
import { getModalStackSize } from "../../../hooks/useFocusTrap";
import { ConfirmModal } from "../ConfirmModal";

export interface AdbExplorerSectionProps {
  t: I18nMessages;
  serial: string;
  /** 停靠面板自带顶栏标题时隐藏内部标题文案 */
  hideHeader?: boolean;
  /** 当前面板是否可见（隐藏时自动收起 Portal 右键菜单，避免悬浮残留） */
  visible?: boolean;
  onFeedback: (msg: string, isError?: boolean) => void;
  onOpenLogFile: (localPath: string) => Promise<void> | void;
  onOpenXlogFile: (localPath: string) => void;
  onOpenStorageFile?: (serial: string, remotePath: string, kind: StorageKind) => void;
}

interface FlatTreeRow {
  kind: "entry" | "status";
  key: string;
  depth: number;
  entry?: DeviceFileEntry;
  parentPath?: string;
  statusText?: string;
  isError?: boolean;
}

interface ContextMenuState {
  x: number;
  y: number;
  entry: DeviceFileEntry;
}

function getParentPath(path: string): string {
  const cleaned = path.replace(/\/+$/, "");
  if (!cleaned || cleaned === "/") return "/";
  const idx = cleaned.lastIndexOf("/");
  if (idx <= 0) return "/";
  return cleaned.slice(0, idx);
}

function joinPath(dir: string, name: string): string {
  const cleanDir = dir.replace(/\/+$/, "");
  if (!cleanDir) return `/${name}`;
  return `${cleanDir}/${name}`;
}

function getFileExt(name: string): string {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return "";
  return name.slice(idx + 1).toLowerCase();
}

function isLogFile(name: string): boolean {
  const ext = getFileExt(name);
  return ext === "log" || ext === "txt" || ext === "logcat";
}

function isXlogFile(name: string): boolean {
  return getFileExt(name) === "xlog";
}

function detectStorageFileKind(path: string, name: string): StorageKind | null {
  const lowerName = name.toLowerCase();
  const ext = getFileExt(name);
  if (ext === "db" || ext === "sqlite" || ext === "sqlite3" || ext === "db3") {
    return "sqlite";
  }
  // Android Room / SQLite 常见无后缀数据库文件（如 `/databases/app_database`）
  if (
    path.includes("/databases/") &&
    !lowerName.endsWith("-wal") &&
    !lowerName.endsWith("-shm") &&
    !lowerName.endsWith("-journal") &&
    !name.includes(".")
  ) {
    return "sqlite";
  }
  if (ext === "xml" && path.includes("/shared_prefs/")) {
    return "shared_prefs";
  }
  if (lowerName.endsWith(".preferences_pb")) {
    return "datastore";
  }
  if (ext === "pb" && path.includes("/datastore/")) {
    return "datastore";
  }
  return null;
}

function isStorageAutoOpenOnDblClick(path: string, name: string): boolean {
  const kind = detectStorageFileKind(path, name);
  return kind === "sqlite" || name.toLowerCase().endsWith(".preferences_pb");
}

function isExpandable(entry: DeviceFileEntry): boolean {
  return entry.isDir || (entry.isSymlink && Boolean(entry.linkTarget));
}

function matchesPathOrChild(candidate: string, target: string): boolean {
  if (candidate === target) return true;
  const prefix = target === "/" ? "/" : `${target}/`;
  return candidate.startsWith(prefix);
}

function renderEntryIcon(entry: DeviceFileEntry) {
  if (entry.isDir) {
    return <Folder size={13} strokeWidth={1.6} style={{ color: "var(--syn-name)", flexShrink: 0 }} aria-hidden="true" />;
  }
  if (entry.isSymlink) {
    return <Folder size={13} strokeWidth={1.6} style={{ color: "var(--syn-regex)", flexShrink: 0 }} aria-hidden="true" />;
  }
  const ext = getFileExt(entry.name);
  if (ext === "xlog") {
    return <FileKey2 size={13} strokeWidth={1.6} style={{ color: "var(--syn-alias)", flexShrink: 0 }} aria-hidden="true" />;
  }
  if (ext === "db" || ext === "sqlite" || ext === "sqlite3") {
    return <Database size={13} strokeWidth={1.6} style={{ color: "var(--syn-regex)", flexShrink: 0 }} aria-hidden="true" />;
  }
  if (ext === "xml" || ext === "json" || ext === "yaml" || ext === "yml" || ext === "properties") {
    return <FileCode2 size={13} strokeWidth={1.6} style={{ color: "var(--accent)", flexShrink: 0 }} aria-hidden="true" />;
  }
  if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp" || ext === "gif") {
    return <Image size={13} strokeWidth={1.6} style={{ color: "var(--syn-val)", flexShrink: 0 }} aria-hidden="true" />;
  }
  if (ext === "log" || ext === "txt" || ext === "logcat" || ext === "md") {
    return <FileText size={13} strokeWidth={1.6} style={{ color: "var(--text-secondary)", flexShrink: 0 }} aria-hidden="true" />;
  }
  return <File size={13} strokeWidth={1.5} style={{ color: "var(--text-muted)", flexShrink: 0 }} aria-hidden="true" />;
}

export const AdbExplorerSection: React.FC<AdbExplorerSectionProps> = ({
  t,
  serial,
  hideHeader = false,
  visible = true,
  onFeedback,
  onOpenLogFile,
  onOpenXlogFile,
  onOpenStorageFile,
}) => {
  const [childrenByPath, setChildrenByPath] = useState<Record<string, DeviceFileEntry[]>>({});
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set(["/"]));
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(() => new Set());
  const [errorByPath, setErrorByPath] = useState<Record<string, string>>({});
  const [pinnedRoots, setPinnedRoots] = useState<string[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>("/");
  const [filterText, setFilterText] = useState("");
  const [busyCount, setBusyCount] = useState(0);
  const busyCountRef = useRef(0);
  const isBusy = busyCount > 0;
  const beginBusy = useCallback(() => {
    busyCountRef.current += 1;
    setBusyCount(busyCountRef.current);
  }, []);
  const endBusy = useCallback(() => {
    busyCountRef.current = Math.max(0, busyCountRef.current - 1);
    setBusyCount(busyCountRef.current);
  }, []);
  const pickingDialogRef = useRef(false);

  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [ctxMenuPos, setCtxMenuPos] = useState<{ left: number; top: number } | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  const treeWrapRef = useRef<HTMLDivElement | null>(null);

  const [mkdirParent, setMkdirParent] = useState<string | null>(null);
  const [mkdirName, setMkdirName] = useState("");
  // 动态测量表格容器宽度以条件渲染列与匹配 colSpan，避免 table-layout: fixed 下 CSS display:none 生成幽灵列
  const [tableWidth, setTableWidth] = useState<number>(() => (hideHeader ? 384 : 600));

  const [preview, setPreview] = useState<DeviceFilePreview | null>(null);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeviceFileEntry | null>(null);

  // 竞态防护：设备切换世代号、按目录请求序号与预览请求序号
  const serialEpochRef = useRef(0);
  const jumpSeqRef = useRef(0);
  const folderReqSeqRef = useRef<Map<string, number>>(new Map());
  const previewSeqRef = useRef(0);
  const childrenByPathRef = useRef(childrenByPath);
  childrenByPathRef.current = childrenByPath;
  const loadingPathsRef = useRef(loadingPaths);
  loadingPathsRef.current = loadingPaths;
  const expandedPathsRef = useRef(expandedPaths);
  expandedPathsRef.current = expandedPaths;
  const entryByPathRef = useRef<Map<string, DeviceFileEntry>>(new Map());
  const handlePreviewRef = useRef<(entry: DeviceFileEntry) => Promise<void>>(async () => {});
  const onFeedbackRef = useRef(onFeedback);
  onFeedbackRef.current = onFeedback;

  // 收起停靠面板时自动关闭 Portal 右键菜单与删除确认弹窗前的残留浮层
  useEffect(() => {
    if (!visible) {
      setCtxMenu(null);
    }
  }, [visible]);

  // 监听表格容器实际宽度（忽略隐藏态 0 宽），与列显示断点及 colSpan 保持严格同步
  useLayoutEffect(() => {
    const el = treeWrapRef.current;
    if (!el || !visible) return;
    const sync = (w: number) => {
      if (w > 0) setTableWidth(w);
    };
    sync(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const nextW = entries[0]?.contentRect.width ?? el.clientWidth;
      sync(nextW);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [visible]);

  // 组件卸载时递增世代号，阻断关闭后的在途 IPC 回调（含 onOpenLogFile/onOpenXlogFile）
  useEffect(() => {
    return () => {
      serialEpochRef.current += 1;
    };
  }, []);

  const handleCopy = useCallback(
    async (text: string) => {
      try {
        await copyText(text);
        onFeedback(t.copiedBtn, false);
      } catch (e) {
        onFeedback(String(e), true);
      }
    },
    [onFeedback, t.copiedBtn]
  );

  const loadFolder = useCallback(
    async (targetPath: string, opts?: { silentError?: boolean }): Promise<boolean> => {
      if (!serial) return false;
      const silentError = Boolean(opts?.silentError);
      const epoch = serialEpochRef.current;
      const seq = (folderReqSeqRef.current.get(targetPath) ?? 0) + 1;
      folderReqSeqRef.current.set(targetPath, seq);

      setLoadingPaths((prev) => {
        const next = new Set(prev);
        next.add(targetPath);
        return next;
      });
      setErrorByPath((prev) => {
        if (!(targetPath in prev)) return prev;
        const copy = { ...prev };
        delete copy[targetPath];
        return copy;
      });
      try {
        // 后端根据 `/data/data/<pkg>` 或 `/data/user/<uid>/<pkg>` 自动透明启用 `run-as`
        const list = await adbFsList(serial, targetPath, null);
        if (serialEpochRef.current !== epoch || folderReqSeqRef.current.get(targetPath) !== seq) {
          return false;
        }
        childrenByPathRef.current = { ...childrenByPathRef.current, [targetPath]: list };
        setChildrenByPath((prev) => ({ ...prev, [targetPath]: list }));
        return true;
      } catch (e) {
        if (serialEpochRef.current !== epoch || folderReqSeqRef.current.get(targetPath) !== seq) {
          return false;
        }
        const msg = String(e);
        if (/not a directory/i.test(msg)) {
          setExpandedPaths((prev) => {
            if (!prev.has(targetPath)) return prev;
            const next = new Set(prev);
            next.delete(targetPath);
            return next;
          });
          const fallbackEntry = entryByPathRef.current.get(targetPath);
          if (fallbackEntry?.isSymlink) {
            setErrorByPath((prev) => {
              if (!(targetPath in prev)) return prev;
              const copy = { ...prev };
              delete copy[targetPath];
              return copy;
            });
            void handlePreviewRef.current(fallbackEntry);
            return false;
          }
        }
        if (!silentError) {
          setErrorByPath((prev) => ({ ...prev, [targetPath]: msg }));
          onFeedbackRef.current(msg, true);
        }
        return false;
      } finally {
        if (serialEpochRef.current === epoch && folderReqSeqRef.current.get(targetPath) === seq) {
          setLoadingPaths((prev) => {
            const next = new Set(prev);
            next.delete(targetPath);
            return next;
          });
        }
      }
    },
    [serial]
  );

  // 切换设备时递增世代号、重置所有瞬态状态并自动展开根目录 `/`
  useEffect(() => {
    serialEpochRef.current += 1;
    folderReqSeqRef.current.clear();
    previewSeqRef.current += 1;
    childrenByPathRef.current = {};
    setChildrenByPath({});
    setExpandedPaths(new Set(["/"]));
    setLoadingPaths(new Set());
    setErrorByPath({});
    setPinnedRoots([]);
    setSelectedPath("/");
    setFilterText("");
    setPreview(null);
    setIsPreviewLoading(false);
    busyCountRef.current = 0;
    setBusyCount(0);
    setDeleteTarget(null);
    setCtxMenu(null);
    setMkdirParent(null);
    if (serial) {
      void loadFolder("/");
    }
  }, [serial, loadFolder]);

  // Portal 右键菜单渲染后按真实宽高夹逼至视口范围内
  useLayoutEffect(() => {
    if (!ctxMenu) {
      setCtxMenuPos(null);
      return;
    }
    const pad = 8;
    const initLeft = Math.max(pad, Math.min(ctxMenu.x, window.innerWidth - 220));
    const initTop = Math.max(pad, Math.min(ctxMenu.y, window.innerHeight - 280));
    const el = ctxMenuRef.current;
    if (!el) {
      setCtxMenuPos({ left: initLeft, top: initTop });
      return;
    }
    const rect = el.getBoundingClientRect();
    const clampedLeft = Math.max(pad, Math.min(ctxMenu.x, window.innerWidth - rect.width - pad));
    const clampedTop = Math.max(pad, Math.min(ctxMenu.y, window.innerHeight - rect.height - pad));
    setCtxMenuPos({ left: clampedLeft, top: clampedTop });
  }, [ctxMenu]);

  // 右键菜单外部点击、Escape 关闭与初始聚焦（非模态面板内独立消费 Esc）
  useEffect(() => {
    if (!ctxMenu) return;
    const raf = window.requestAnimationFrame(() => {
      ctxMenuRef.current
        ?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
        ?.focus({ preventScroll: true });
    });
    const close = (ev: MouseEvent) => {
      if (ctxMenuRef.current?.contains(ev.target as Node)) return;
      setCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      // 存在模态弹窗时让渡 Escape 给顶层弹窗，避免菜单抢占焦点
      if (getModalStackSize() > 0) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setCtxMenu(null);
        treeWrapRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [ctxMenu]);

  const handleCtxMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Tab") {
      e.preventDefault();
      setCtxMenu(null);
      treeWrapRef.current?.focus({ preventScroll: true });
      return;
    }
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
    );
    if (items.length === 0) return;
    const cur = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(cur + 1) % items.length].focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(cur - 1 + items.length) % items.length].focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1].focus();
    } else if (e.key === "Enter" || e.key === " ") {
      if (cur >= 0) {
        e.preventDefault();
        items[cur].click();
      }
    }
  };

  // 纯 updater 切换展开态，在 updater 外部发起懒加载请求以兼容 React 19 StrictMode
  const toggleExpand = useCallback(
    (entry: DeviceFileEntry) => {
      if (!isExpandable(entry)) return;
      const p = entry.path;
      const willExpand = !expandedPathsRef.current.has(p);
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        if (willExpand) next.add(p);
        else next.delete(p);
        return next;
      });
      if (willExpand && !(p in childrenByPathRef.current) && !loadingPathsRef.current.has(p)) {
        void loadFolder(p);
      }
    },
    [loadFolder]
  );

  const entryByPath = useMemo(() => {
    const map = new Map<string, DeviceFileEntry>();
    for (const list of Object.values(childrenByPath)) {
      for (const entry of list) {
        map.set(entry.path, entry);
      }
    }
    return map;
  }, [childrenByPath]);
  entryByPathRef.current = entryByPath;

  const flatRows = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const out: FlatTreeRow[] = [];

    const renderedPaths = new Set<string>();
    const pushEntry = (entry: DeviceFileEntry, depth: number) => {
      renderedPaths.add(entry.path);
      out.push({ kind: "entry", key: entry.path, depth, entry });
    };

    const visit = (parentPath: string, depth: number) => {
      if (loadingPaths.has(parentPath)) {
        if (!q) {
          out.push({
            kind: "status",
            key: `loading:${parentPath}`,
            depth,
            parentPath,
            statusText: t.explorerLoadingNode,
          });
        }
        return;
      }
      const err = errorByPath[parentPath];
      if (err) {
        if (!q) {
          out.push({
            kind: "status",
            key: `err:${parentPath}`,
            depth,
            parentPath,
            statusText: formatBackendError(err, t),
            isError: true,
          });
        }
        return;
      }
      const list = childrenByPath[parentPath];
      if (!list) return;
      if (list.length === 0) {
        if (!q) {
          out.push({
            kind: "status",
            key: `empty:${parentPath}`,
            depth,
            parentPath,
            statusText: t.explorerEmptyDir,
          });
        }
        return;
      }
      for (const entry of list) {
        const matches = !q || entry.name.toLowerCase().includes(q) || entry.path.toLowerCase().includes(q);
        const expanded = expandedPaths.has(entry.path);
        if (q) {
          // 过滤态下仅展示命中节点或已展开且含命中后代条目行的目录
          if (matches) {
            pushEntry(entry, depth);
            if (expanded) visit(entry.path, depth + 1);
          } else if (expanded) {
            const prevLen = out.length;
            visit(entry.path, depth + 1);
            if (out.length > prevLen) {
              const sub = out.splice(prevLen);
              pushEntry(entry, depth);
              out.push(...sub);
            }
          }
          continue;
        }
        pushEntry(entry, depth);
        if (expanded) visit(entry.path, depth + 1);
      }
    };

    visit("/", 0);
    // 非 root 真机上 `/data/data` 等祖先目录不可列举时，将直达成功的快捷目录作为顶层虚拟节点挂载
    for (const rootPath of pinnedRoots) {
      if (renderedPaths.has(rootPath)) continue;
      const synthetic: DeviceFileEntry = {
        name: rootPath,
        path: rootPath,
        isDir: true,
        isSymlink: false,
        linkTarget: null,
        size: 0,
        modified: "",
        permissions: "",
      };
      const expanded = expandedPaths.has(rootPath);
      const matches = !q || rootPath.toLowerCase().includes(q);
      if (q) {
        if (matches) {
          pushEntry(synthetic, 0);
          if (expanded) visit(rootPath, 1);
        } else if (expanded) {
          const prevLen = out.length;
          visit(rootPath, 1);
          if (out.length > prevLen) {
            const sub = out.splice(prevLen);
            pushEntry(synthetic, 0);
            out.push(...sub);
          }
        }
        continue;
      }
      pushEntry(synthetic, 0);
      if (expanded) visit(rootPath, 1);
    }
    return out;
  }, [childrenByPath, expandedPaths, loadingPaths, errorByPath, pinnedRoots, filterText, t.explorerEmptyDir, t.explorerLoadingNode]);

  const refreshTarget = useMemo(() => {
    if (!selectedPath || selectedPath === "/") return "/";
    const entry = entryByPath.get(selectedPath);
    if (entry) {
      return isExpandable(entry) ? entry.path : getParentPath(entry.path);
    }
    if (selectedPath in childrenByPath || selectedPath in errorByPath) {
      return selectedPath;
    }
    return getParentPath(selectedPath);
  }, [selectedPath, entryByPath, childrenByPath, errorByPath]);

  const handlePreview = async (entry: DeviceFileEntry) => {
    if (!serial || entry.isDir) return;
    const epoch = serialEpochRef.current;
    const seq = previewSeqRef.current + 1;
    previewSeqRef.current = seq;
    setIsPreviewLoading(true);
    try {
      const res = await adbFsReadPreview(serial, entry.path, null);
      if (serialEpochRef.current !== epoch || previewSeqRef.current !== seq) return;
      setPreview(res);
    } catch (e) {
      if (serialEpochRef.current !== epoch || previewSeqRef.current !== seq) return;
      onFeedback(String(e), true);
    } finally {
      if (serialEpochRef.current === epoch && previewSeqRef.current === seq) {
        setIsPreviewLoading(false);
      }
    }
  };
  handlePreviewRef.current = handlePreview;

  const handleDownload = async (entry: DeviceFileEntry) => {
    if (!serial || pickingDialogRef.current) return;
    const epoch = serialEpochRef.current;
    pickingDialogRef.current = true;
    let dst: string | null = null;
    try {
      dst = await saveDialog({
        title: t.explorerDownloadTip,
        defaultPath: sanitizeDownloadFilename(entry.name),
      });
    } catch (e) {
      if (serialEpochRef.current === epoch) onFeedback(String(e), true);
      return;
    } finally {
      pickingDialogRef.current = false;
    }
    if (!dst || serialEpochRef.current !== epoch) return;
    beginBusy();
    try {
      await adbFsPull({
        serial,
        remotePath: entry.path,
        localPath: dst,
        isDir: entry.isDir || (entry.isSymlink && entry.path in childrenByPathRef.current),
        runAsPkg: null,
      });
      if (serialEpochRef.current !== epoch) return;
      onFeedback(t.explorerSavedOk(dst), false);
    } catch (e) {
      if (serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (serialEpochRef.current === epoch) endBusy();
    }
  };

  const handleOpenInLogcat = async (entry: DeviceFileEntry) => {
    if (!serial || entry.isDir) return;
    const epoch = serialEpochRef.current;
    beginBusy();
    try {
      const localPath = await adbFsPull({
        serial,
        remotePath: entry.path,
        localPath: null,
        isDir: false,
        runAsPkg: null,
      });
      if (serialEpochRef.current !== epoch) return;
      await onOpenLogFile(localPath);
    } catch (e) {
      if (serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (serialEpochRef.current === epoch) endBusy();
    }
  };

  const handleOpenInXlog = async (entry: DeviceFileEntry) => {
    if (!serial || entry.isDir) return;
    const epoch = serialEpochRef.current;
    beginBusy();
    try {
      const localPath = await adbFsPull({
        serial,
        remotePath: entry.path,
        localPath: null,
        isDir: false,
        runAsPkg: null,
      });
      if (serialEpochRef.current !== epoch) return;
      onOpenXlogFile(localPath);
    } catch (e) {
      if (serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (serialEpochRef.current === epoch) endBusy();
    }
  };

  const handleUploadTo = async (targetDir: string) => {
    if (!serial || pickingDialogRef.current) return;
    const epoch = serialEpochRef.current;
    pickingDialogRef.current = true;
    let picked: string | string[] | null = null;
    try {
      picked = await openDialog({
        multiple: true,
        title: t.explorerUploadHere,
      });
    } catch (e) {
      if (serialEpochRef.current === epoch) onFeedback(String(e), true);
      return;
    } finally {
      pickingDialogRef.current = false;
    }
    if (!picked || serialEpochRef.current !== epoch) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    if (paths.length === 0) return;
    beginBusy();
    try {
      for (const localPath of paths) {
        await adbFsPush({
          serial,
          localPath,
          remoteDir: targetDir,
          runAsPkg: null,
        });
        if (serialEpochRef.current !== epoch) return;
      }
      onFeedback(t.explorerUploadedOk(paths.length), false);
      setExpandedPaths((prev) => new Set(prev).add(targetDir));
      void loadFolder(targetDir);
    } catch (e) {
      if (serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (serialEpochRef.current === epoch) endBusy();
    }
  };

  const handleCreateDir = async () => {
    if (!mkdirParent || isBusy) return;
    const name = mkdirName.trim();
    if (!name) return;
    if (name.includes("/") || name === "." || name === "..") {
      onFeedback(t.explorerInvalidFolderName, true);
      return;
    }
    const epoch = serialEpochRef.current;
    const targetParent = mkdirParent;
    beginBusy();
    try {
      await adbFsMkdir(serial, joinPath(targetParent, name), null);
      if (serialEpochRef.current !== epoch) return;
      setMkdirParent(null);
      setMkdirName("");
      setExpandedPaths((prev) => new Set(prev).add(targetParent));
      onFeedback(t.adbToolsDone, false);
      void loadFolder(targetParent);
    } catch (e) {
      if (serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (serialEpochRef.current === epoch) endBusy();
    }
  };

  const selectAndRevealPath = useCallback((path: string) => {
    setSelectedPath(path);
    window.requestAnimationFrame(() => {
      const wrap = treeWrapRef.current;
      if (!wrap) return;
      const rows = wrap.querySelectorAll<HTMLElement>("[data-tree-path]");
      for (const row of rows) {
        if (row.dataset.treePath === path) {
          row.scrollIntoView({ block: "nearest" });
          break;
        }
      }
    });
  }, []);

  /** 跳转至指定路径：优先直达加载目标目录，祖先目录静默探查；非 root 不可列举时自动挂载为顶层虚拟节点 */
  const jumpToPath = useCallback(
    async (rawTarget: string) => {
      if (!serial) return;
      const cleaned = rawTarget.replace(/\/+$/, "") || "/";
      const epoch = serialEpochRef.current;
      const jumpSeq = ++jumpSeqRef.current;
      const ok = await loadFolder(cleaned);
      if (!ok || serialEpochRef.current !== epoch || jumpSeqRef.current !== jumpSeq) return;

      const parts = cleaned.split("/").filter(Boolean);
      const prefixes: string[] = ["/"];
      let acc = "";
      for (const part of parts) {
        acc += `/${part}`;
        prefixes.push(acc);
      }

      // 静默补齐未缓存的祖先目录（避免非 root 设备上 /data/data 弹出误导性 Permission denied）
      const ancestors = prefixes.slice(0, -1);
      const uncachedAncestors = ancestors.filter(
        (p) => !(p in childrenByPathRef.current) && !loadingPathsRef.current.has(p)
      );
      if (uncachedAncestors.length > 0) {
        await Promise.all(uncachedAncestors.map((p) => loadFolder(p, { silentError: true })));
      }
      if (serialEpochRef.current !== epoch || jumpSeqRef.current !== jumpSeq) return;

      // 判断目标路径是否可从 "/" 树路径自然到达
      let reachable = cleaned === "/";
      if (!reachable) {
        reachable = true;
        for (let i = 0; i < ancestors.length; i += 1) {
          const parent = ancestors[i];
          const child = prefixes[i + 1];
          const list = childrenByPathRef.current[parent];
          if (!list || !list.some((e) => e.path === child)) {
            reachable = false;
            break;
          }
        }
      }

      if (reachable) {
        setExpandedPaths((prev) => {
          const next = new Set(prev);
          for (const p of prefixes) next.add(p);
          return next;
        });
      } else {
        setPinnedRoots((prev) => (prev.includes(cleaned) ? prev : [...prev, cleaned]));
        setExpandedPaths((prev) => {
          const next = new Set(prev);
          next.add(cleaned);
          return next;
        });
      }
      selectAndRevealPath(cleaned);
    },
    [serial, loadFolder, selectAndRevealPath]
  );

  const handleJumpForegroundApp = useCallback(async () => {
    if (!serial) return;
    const epoch = serialEpochRef.current;
    try {
      const pkg = await getForegroundPackage(serial);
      if (serialEpochRef.current !== epoch) return;
      await jumpToPath(`/data/data/${pkg}`);
    } catch (e) {
      if (serialEpochRef.current !== epoch) return;
      onFeedbackRef.current(String(e), true);
    }
  }, [serial, jumpToPath]);

  const handleTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const entryRows = flatRows.filter((r) => r.kind === "entry" && r.entry);
    if (entryRows.length === 0) return;
    const curIdx = entryRows.findIndex((r) => r.entry!.path === selectedPath);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = entryRows[Math.min(entryRows.length - 1, curIdx + 1)];
      if (next?.entry) selectAndRevealPath(next.entry.path);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = entryRows[Math.max(0, curIdx <= 0 ? 0 : curIdx - 1)];
      if (prev?.entry) selectAndRevealPath(prev.entry.path);
    } else if (e.key === "ArrowRight" && curIdx >= 0) {
      const entry = entryRows[curIdx].entry!;
      if (isExpandable(entry) && !expandedPaths.has(entry.path)) {
        e.preventDefault();
        toggleExpand(entry);
      }
    } else if (e.key === "ArrowLeft" && curIdx >= 0) {
      const entry = entryRows[curIdx].entry!;
      if (isExpandable(entry) && expandedPaths.has(entry.path)) {
        e.preventDefault();
        toggleExpand(entry);
      } else {
        const parent = getParentPath(entry.path);
        // 仅当父节点存在于当前展开树中时才上移选区，避免 pinnedRoots 顶层节点按 ArrowLeft 丢失高亮
        if (parent && parent !== "/" && entryRows.some((r) => r.entry?.path === parent)) {
          e.preventDefault();
          selectAndRevealPath(parent);
        }
      }
    } else if (e.key === "Enter" && curIdx >= 0) {
      e.preventDefault();
      const entry = entryRows[curIdx].entry!;
      if (isExpandable(entry)) {
        toggleExpand(entry);
      } else if (
        onOpenStorageFile &&
        serial &&
        isStorageAutoOpenOnDblClick(entry.path, entry.name)
      ) {
        const kind = detectStorageFileKind(entry.path, entry.name);
        if (kind) {
          onOpenStorageFile(serial, entry.path, kind);
          return;
        }
        void handlePreview(entry);
      } else {
        void handlePreview(entry);
      }
    }
  };

  const showModifiedCol = tableWidth > 320;
  const visibleColCount = 2 + (showModifiedCol ? 1 : 0);

  return (
    <div className="adb-explorer-root">
      {/* 极简单行工具栏（对齐 Android Studio Device Explorer） */}
      <div className="adb-tree-toolbar">
        {!hideHeader && (
          <span className="settings-page-title" style={{ marginBottom: 0 }}>
            {t.adbToolsNavExplorer}
          </span>
        )}

        <div className={`adb-tree-toolbar-actions ${hideHeader ? "fill" : ""}`}>
          <div className={`adb-explorer-filter-wrap ${hideHeader ? "fill" : ""}`}>
            <Search size={12} strokeWidth={1.5} className="settings-search-icon" aria-hidden="true" />
            <input
              type="text"
              className="ij-input settings-search-input"
              style={{ height: 24, fontSize: 11.5 }}
              placeholder={t.explorerFilterTreePlaceholder}
              aria-label={t.explorerFilterTreePlaceholder}
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="icon-btn"
            title={t.refresh}
            aria-label={t.refresh}
            disabled={loadingPaths.has(refreshTarget)}
            onClick={() => {
              if (refreshTarget !== "/" && !expandedPaths.has(refreshTarget)) {
                setExpandedPaths((prev) => new Set(prev).add(refreshTarget));
              }
              void loadFolder(refreshTarget);
            }}
          >
            <RefreshCw
              size={13}
              strokeWidth={1.5}
              className={loadingPaths.size > 0 ? "spin-icon" : undefined}
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t.explorerCollapseAllTip}
            aria-label={t.explorerCollapseAllTip}
            onClick={() => {
              setExpandedPaths(new Set(["/"]));
              setPinnedRoots([]);
            }}
          >
            <ChevronsDownUp size={13} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* 快捷路径跳转芯片 */}
      <div className="adb-explorer-quick-jumps" aria-label={t.explorerQuickJumpLabel}>
        {["/sdcard", "/sdcard/Download", "/data/local/tmp"].map((quickPath) => (
          <button
            key={quickPath}
            type="button"
            className="adb-quick-chip mono"
            disabled={!serial}
            onClick={() => void jumpToPath(quickPath)}
          >
            {quickPath}
          </button>
        ))}
        <button
          type="button"
          className="adb-quick-chip"
          disabled={!serial}
          onClick={() => void handleJumpForegroundApp()}
        >
          <Crosshair size={10} strokeWidth={1.6} aria-hidden="true" />
          <span>{t.explorerQuickFgApp}</span>
        </button>
      </div>

      {/* 内联新建文件夹输入条（两行布局避免深层路径撑爆停靠面板） */}
      {mkdirParent && (
        <div className="adb-explorer-mkdir-bar">
          <div
            className="mono adb-explorer-meta adb-explorer-mkdir-path"
            title={mkdirParent === "/" ? "/" : `${mkdirParent}/`}
          >
            {mkdirParent === "/" ? "/" : `${mkdirParent}/`}
          </div>
          <div className="adb-explorer-mkdir-row">
            <input
              type="text"
              autoFocus
              className="ij-input mono"
              style={{ flex: 1, minWidth: 0, height: 24, fontSize: 11.5 }}
              placeholder={t.explorerMkdirPlaceholder}
              aria-label={t.explorerMkdirPlaceholder}
              value={mkdirName}
              onChange={(e) => setMkdirName(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleCreateDir();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setMkdirParent(null);
                  treeWrapRef.current?.focus({ preventScroll: true });
                }
              }}
            />
            <button
              type="button"
              className="ij-btn primary"
              style={{ height: 24, fontSize: 11, padding: "0 10px", flexShrink: 0 }}
              disabled={!mkdirName.trim() || isBusy}
              onClick={() => void handleCreateDir()}
            >
              {t.explorerMkdirCreate}
            </button>
            <button
              type="button"
              className="ij-btn"
              style={{ height: 24, fontSize: 11, padding: "0 8px", flexShrink: 0 }}
              onClick={() => {
                setMkdirParent(null);
                treeWrapRef.current?.focus({ preventScroll: true });
              }}
            >
              {t.cancel}
            </button>
          </div>
        </div>
      )}

      {/* 核心 TreeTable */}
      <div
        ref={treeWrapRef}
        className="adb-tree-wrap"
        tabIndex={0}
        onKeyDown={handleTreeKeyDown}
      >
        <table
          className="adb-explorer-table"
          role="treegrid"
          aria-label={t.adbToolsNavExplorer}
        >
          <thead>
            <tr>
              <th>{t.explorerColName}</th>
              {showModifiedCol && (
                <th className="adb-explorer-col-modified" style={{ width: 124 }}>{t.explorerColModified}</th>
              )}
              <th style={{ width: 72, textAlign: "right" }}>{t.explorerColSize}</th>
            </tr>
          </thead>
          <tbody>
            {flatRows.length === 0 ? (
              <tr>
                <td colSpan={visibleColCount} className="adb-tools-empty">
                  {loadingPaths.has("/") ? t.explorerLoadingNode : t.explorerEmptyTree}
                </td>
              </tr>
            ) : (
              flatRows.map((row) => {
                if (row.kind === "status") {
                  return (
                    <tr key={row.key} className="adb-tree-status-row">
                      <td colSpan={visibleColCount}>
                        <div
                          className={`adb-tree-status ${row.isError ? "error" : ""}`}
                          style={{ paddingLeft: 10 + row.depth * 16 + 16 }}
                        >
                          {row.statusText}
                        </div>
                      </td>
                    </tr>
                  );
                }
                const entry = row.entry!;
                const canExpand = isExpandable(entry);
                const expanded = expandedPaths.has(entry.path);
                const isLoadingNode = loadingPaths.has(entry.path);
                const isSelected = selectedPath === entry.path;

                return (
                  <tr
                    key={row.key}
                    role="row"
                    data-tree-path={entry.path}
                    aria-level={row.depth + 1}
                    aria-expanded={canExpand ? expanded : undefined}
                    aria-selected={isSelected}
                    className={`adb-explorer-row ${isSelected ? "selected" : ""}`}
                    onClick={() => setSelectedPath(entry.path)}
                    onDoubleClick={() => {
                      setSelectedPath(entry.path);
                      if (canExpand) {
                        toggleExpand(entry);
                      } else if (
                        onOpenStorageFile &&
                        serial &&
                        isStorageAutoOpenOnDblClick(entry.path, entry.name)
                      ) {
                        const kind = detectStorageFileKind(entry.path, entry.name);
                        if (kind) {
                          onOpenStorageFile(serial, entry.path, kind);
                          return;
                        }
                        void handlePreview(entry);
                      } else {
                        void handlePreview(entry);
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setSelectedPath(entry.path);
                      setCtxMenu({ x: e.clientX, y: e.clientY, entry });
                    }}
                  >
                    <td>
                      <div
                        className="adb-tree-name-cell"
                        style={{ paddingLeft: 4 + row.depth * 16 }}
                      >
                        {canExpand ? (
                          <button
                            type="button"
                            className="adb-tree-chevron"
                            tabIndex={-1}
                            aria-label={entry.name}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedPath(entry.path);
                              toggleExpand(entry);
                            }}
                          >
                            {isLoadingNode ? (
                              <Loader2 size={11} className="spin-icon" aria-hidden="true" />
                            ) : expanded ? (
                              <ChevronDown size={13} strokeWidth={1.6} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={13} strokeWidth={1.6} aria-hidden="true" />
                            )}
                          </button>
                        ) : (
                          <span className="adb-tree-chevron-spacer" />
                        )}
                        {renderEntryIcon(entry)}
                        <span
                          className="mono adb-explorer-name"
                          title={
                            [
                              entry.linkTarget ? `${entry.path} → ${entry.linkTarget}` : entry.path,
                              entry.permissions,
                              entry.modified || "",
                              entry.isDir || entry.isSymlink ? "" : formatBytes(entry.size),
                            ]
                              .filter(Boolean)
                              .join("  ·  ")
                          }
                        >
                          {entry.name}
                          {entry.linkTarget && (
                            <span className="adb-explorer-symlink"> → {entry.linkTarget}</span>
                          )}
                        </span>
                      </div>
                    </td>
                    {showModifiedCol && (
                      <td
                        className="mono adb-explorer-meta adb-explorer-col-modified"
                        title={entry.modified || undefined}
                      >
                        {entry.modified || "-"}
                      </td>
                    )}
                    <td className="mono adb-explorer-meta" style={{ textAlign: "right" }}>
                      {entry.isDir || entry.isSymlink ? "" : formatBytes(entry.size)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* 底部当前选中路径条（点击即可复制） */}
      <button
        type="button"
        className="adb-tree-path-bar mono"
        title={t.explorerSelectedPathHint}
        onClick={() => void handleCopy(selectedPath)}
      >
        <span className="adb-tree-path-text">{selectedPath}</span>
        <Copy size={11} strokeWidth={1.5} aria-hidden="true" style={{ flexShrink: 0, opacity: 0.7 }} />
      </button>

      {/* 内置受限文本预览区 */}
      {(preview || isPreviewLoading) && (
        <div className="adb-explorer-preview">
          <div className="adb-explorer-preview-header">
            <span className="mono adb-explorer-preview-title" title={preview?.path}>
              {t.explorerPreviewTitle}: {preview?.path ?? "..."}
              {preview?.truncated && (
                <span className="adb-tools-badge" style={{ marginLeft: 6 }}>
                  {t.explorerPreviewTruncated}
                </span>
              )}
            </span>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              {preview && !preview.isBinary && (
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 22, height: 22 }}
                  title={t.copyContent}
                  aria-label={t.copyContent}
                  onClick={() => void handleCopy(preview.content)}
                >
                  <Copy size={12} strokeWidth={1.5} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                className="icon-btn"
                style={{ width: 22, height: 22 }}
                title={t.close}
                aria-label={t.close}
                onClick={() => {
                  previewSeqRef.current += 1;
                  setIsPreviewLoading(false);
                  setPreview(null);
                }}
              >
                <X size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>
          </div>
          {isPreviewLoading ? (
            <div className="adb-tools-empty">{t.explorerLoadingNode}</div>
          ) : preview?.isBinary ? (
            <div className="adb-tools-empty">{t.explorerPreviewBinary}</div>
          ) : (
            <pre className="adb-explorer-preview-body mono">{preview?.content ?? ""}</pre>
          )}
        </div>
      )}

      {/* 右键上下文菜单：通过 Portal 挂载到 document.body，避开 .modal-card transform/overflow 裁切 */}
      {ctxMenu &&
        createPortal(
          (() => {
            const entry = ctxMenu.entry;
            const canExp = isExpandable(entry);
            const isFileLike = !entry.isDir;
            const left = ctxMenuPos?.left ?? Math.max(8, Math.min(ctxMenu.x, window.innerWidth - 220));
            const top = ctxMenuPos?.top ?? Math.max(8, Math.min(ctxMenu.y, window.innerHeight - 280));
            return (
              <div
                ref={ctxMenuRef}
                role="menu"
                tabIndex={-1}
                className="popup-menu adb-explorer-ctx-menu"
                style={{ left, top }}
                onMouseDown={(e) => e.stopPropagation()}
                onKeyDown={handleCtxMenuKeyDown}
              >
                {canExp && (
                  <>
                    <div
                      role="menuitem"
                      tabIndex={-1}
                      className="popup-item"
                      onClick={() => {
                        setCtxMenu(null);
                        setExpandedPaths((prev) => new Set(prev).add(entry.path));
                        void loadFolder(entry.path);
                      }}
                    >
                      {t.refresh}
                    </div>
                    <div
                      role="menuitem"
                      tabIndex={-1}
                      className="popup-item"
                      onClick={() => {
                        setCtxMenu(null);
                        void handleUploadTo(entry.path);
                      }}
                    >
                      {t.explorerUploadHere}
                    </div>
                    <div
                      role="menuitem"
                      tabIndex={-1}
                      className="popup-item"
                      onClick={() => {
                        setCtxMenu(null);
                        setMkdirParent(entry.path);
                        setMkdirName("");
                      }}
                    >
                      {t.explorerNewFolderHere}
                    </div>
                    <div role="separator" className="popup-divider" />
                  </>
                )}

                {isFileLike && (
                  <>
                    <div
                      role="menuitem"
                      tabIndex={-1}
                      className="popup-item"
                      onClick={() => {
                        setCtxMenu(null);
                        void handlePreview(entry);
                      }}
                    >
                      {t.explorerPreviewTip}
                    </div>
                    {isLogFile(entry.name) && (
                      <div
                        role="menuitem"
                        tabIndex={-1}
                        className="popup-item"
                        onClick={() => {
                          setCtxMenu(null);
                          void handleOpenInLogcat(entry);
                        }}
                      >
                        {t.explorerOpenLogTip}
                      </div>
                    )}
                    {isXlogFile(entry.name) && (
                      <div
                        role="menuitem"
                        tabIndex={-1}
                        className="popup-item"
                        onClick={() => {
                          setCtxMenu(null);
                          void handleOpenInXlog(entry);
                        }}
                      >
                        {t.explorerOpenXlogTip}
                      </div>
                    )}
                    {onOpenStorageFile &&
                      (() => {
                        const sKind = detectStorageFileKind(entry.path, entry.name);
                        if (!sKind) return null;
                        return (
                          <div
                            role="menuitem"
                            tabIndex={-1}
                            className="popup-item"
                            onClick={() => {
                              setCtxMenu(null);
                              if (serial) onOpenStorageFile(serial, entry.path, sKind);
                            }}
                          >
                            {t.explorerOpenStorageTip}
                          </div>
                        );
                      })()}
                    <div role="separator" className="popup-divider" />
                  </>
                )}

                <div
                  role="menuitem"
                  tabIndex={-1}
                  className="popup-item"
                  onClick={() => {
                    setCtxMenu(null);
                    void handleDownload(entry);
                  }}
                >
                  {t.explorerDownloadTip}
                </div>
                <div
                  role="menuitem"
                  tabIndex={-1}
                  className="popup-item"
                  onClick={() => {
                    setCtxMenu(null);
                    void handleCopy(entry.path);
                  }}
                >
                  {t.explorerCopyPathTip}
                </div>
                <div role="separator" className="popup-divider" />
                <div
                  role="menuitem"
                  tabIndex={-1}
                  className="popup-item danger"
                  onClick={() => {
                    setCtxMenu(null);
                    setDeleteTarget(entry);
                  }}
                >
                  {t.explorerDeleteTip}
                </div>
              </div>
            );
          })(),
          document.body
        )}

      {deleteTarget && (
        <ConfirmModal
          title={t.explorerDeleteTitle}
          message={t.explorerDeleteMsg(deleteTarget.path)}
          confirmLabel={t.explorerDeleteTip}
          cancelLabel={t.cancel}
          danger
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => {
            const target = deleteTarget;
            const epoch = serialEpochRef.current;
            setDeleteTarget(null);
            beginBusy();
            adbFsDelete(serial, target.path, target.isDir, null)
              .then(() => {
                if (serialEpochRef.current !== epoch) return;
                // 递增已删节点及其全部子孙的在途目录请求序号与预览序号，防止旧响应回写“复活”
                for (const key of Array.from(folderReqSeqRef.current.keys())) {
                  if (matchesPathOrChild(key, target.path)) {
                    folderReqSeqRef.current.set(
                      key,
                      (folderReqSeqRef.current.get(key) ?? 0) + 1
                    );
                  }
                }
                previewSeqRef.current += 1;
                setIsPreviewLoading(false);
                // 清理被删节点及其全部子孙的缓存、展开态、错误、固定根目录、预览与新建栏状态
                const prunedChildren: Record<string, DeviceFileEntry[]> = {};
                for (const [k, v] of Object.entries(childrenByPathRef.current)) {
                  if (!matchesPathOrChild(k, target.path)) prunedChildren[k] = v;
                }
                childrenByPathRef.current = prunedChildren;
                setChildrenByPath((prev) => {
                  const next: Record<string, DeviceFileEntry[]> = {};
                  for (const [k, v] of Object.entries(prev)) {
                    if (!matchesPathOrChild(k, target.path)) next[k] = v;
                  }
                  return next;
                });
                setPinnedRoots((prev) => prev.filter((p) => !matchesPathOrChild(p, target.path)));
                setErrorByPath((prev) => {
                  const next: Record<string, string> = {};
                  for (const [k, v] of Object.entries(prev)) {
                    if (!matchesPathOrChild(k, target.path)) next[k] = v;
                  }
                  return next;
                });
                setExpandedPaths((prev) => {
                  const next = new Set<string>();
                  for (const p of prev) {
                    if (!matchesPathOrChild(p, target.path)) next.add(p);
                  }
                  next.add("/");
                  return next;
                });
                setPreview((cur) =>
                  cur && matchesPathOrChild(cur.path, target.path) ? null : cur
                );
                setMkdirParent((cur) =>
                  cur && matchesPathOrChild(cur, target.path) ? null : cur
                );
                const parent = getParentPath(target.path);
                setSelectedPath((cur) => (matchesPathOrChild(cur, target.path) ? parent : cur));
                onFeedback(`${t.adbToolsDone}: ${target.name}`, false);
                // 若父目录不在已缓存树内（如 non-root 沙盒节点），静默刷新避免弹出误导性 Permission denied
                const parentCached = parent in childrenByPathRef.current;
                void loadFolder(parent, parentCached ? undefined : { silentError: true });
              })
              .catch((e) => {
                if (serialEpochRef.current !== epoch) return;
                onFeedback(String(e), true);
              })
              .finally(() => {
                if (serialEpochRef.current === epoch) endBusy();
              });
          }}
        />
      )}
    </div>
  );
};
