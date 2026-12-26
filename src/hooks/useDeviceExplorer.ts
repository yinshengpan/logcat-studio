/**
 * @file 设备文件浏览器共享逻辑与路径工具 Hook。
 * 收敛 `AdbExplorerSection` 与 `DeviceExplorerDock` 共用的目录树懒加载、展开/收起、
 * 文件传输（拉取/上传）、新建目录/删除、预览、快捷跳转与在线设备跟随回退状态。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  adbFsDelete,
  adbFsList,
  adbFsMkdir,
  adbFsPull,
  adbFsPush,
  adbFsReadPreview,
  adbFsRename,
  getForegroundPackage,
} from "../api/tauri";
import type { I18nMessages } from "../i18n";
import type { DeviceFileEntry, DeviceFilePreview, DeviceInfo, StorageKind } from "../types";
import { copyText } from "../utils/clipboard";
import { formatBackendError } from "../utils/errorMessages";
import { sanitizeDownloadFilename } from "../utils/formatters";

/** 扁平化文件树行模型（条目行或加载/空/错误状态提示行）。 */
export interface FlatTreeRow {
  kind: "entry" | "status";
  key: string;
  depth: number;
  entry?: DeviceFileEntry;
  parentPath?: string;
  statusText?: string;
  isError?: boolean;
}

/** 计算给定设备路径的父目录路径（根目录固定返回 `"/"`）。 */
export function getParentPath(path: string): string {
  const cleaned = path.replace(/\/+$/, "");
  if (!cleaned || cleaned === "/") return "/";
  const idx = cleaned.lastIndexOf("/");
  if (idx <= 0) return "/";
  return cleaned.slice(0, idx);
}

/** 拼接设备目录路径与子文件名。 */
export function joinPath(dir: string, name: string): string {
  const cleanDir = dir.replace(/\/+$/, "");
  if (!cleanDir) return `/${name}`;
  return `${cleanDir}/${name}`;
}

/** 提取小写文件扩展名（忽略无后缀或点号开头的隐藏文件）。 */
export function getFileExt(name: string): string {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return "";
  return name.slice(idx + 1).toLowerCase();
}

/** 判断文件名是否为可直接导入主窗口查看的日志文本。 */
export function isLogFile(name: string): boolean {
  const ext = getFileExt(name);
  return ext === "log" || ext === "txt" || ext === "logcat";
}

/** 判断文件名是否为 Mars Xlog 文件。 */
export function isXlogFile(name: string): boolean {
  return getFileExt(name) === "xlog";
}

/** 根据完整设备路径与文件名识别可在应用存储检查器中打开的文件类别。 */
export function detectStorageFileKind(path: string, name: string): StorageKind | null {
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

/** 判断双击该文件时是否默认使用应用存储检查器打开。 */
export function isStorageAutoOpenOnDblClick(path: string, name: string): boolean {
  const kind = detectStorageFileKind(path, name);
  return kind === "sqlite" || name.toLowerCase().endsWith(".preferences_pb");
}

/** 判断条目是否可作为目录展开（包含指向目标的符号链接）。 */
export function isExpandable(entry: DeviceFileEntry): boolean {
  return entry.isDir || (entry.isSymlink && Boolean(entry.linkTarget));
}

/** 按路径边界判断 `candidate` 是否等于 `target` 或位于其子树下（防止 `/data/app` 误匹配 `/data/app2`）。 */
export function matchesPathOrChild(candidate: string, target: string): boolean {
  if (candidate === target) return true;
  const prefix = target === "/" ? "/" : `${target}/`;
  return candidate.startsWith(prefix);
}

/** `useDeviceExplorer` Hook 参数。 */
export interface UseDeviceExplorerParams {
  t: I18nMessages;
  serial: string;
  /** 当前面板是否可见（为 `false` 时跳过首屏 ADB 探测与 `/` 列举，避免隐藏态后台开销） */
  visible?: boolean;
  onFeedback: (msg: string, isError?: boolean) => void;
  onOpenLogFile: (localPath: string) => Promise<void> | void;
  onOpenXlogFile: (localPath: string) => void;
  /** 可选：选中路径后滚动到可视区域（DOM 操作留给组件层） */
  onRevealPath?: (path: string) => void;
}

/**
 * 设备文件浏览器核心状态与异步编排 Hook（无 DOM 耦合）。
 * 通过 `serialEpochRef`、`folderReqSeqRef`、`jumpSeqRef` 与 `previewSeqRef` 消除设备切换、
 * 删除后旧响应回写及预览乱序竞态。
 */
export function useDeviceExplorer({
  t,
  serial,
  visible = true,
  onFeedback,
  onOpenLogFile,
  onOpenXlogFile,
  onRevealPath,
}: UseDeviceExplorerParams) {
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

  const [mkdirParent, setMkdirParent] = useState<string | null>(null);
  const [mkdirName, setMkdirName] = useState("");
  const [renameTarget, setRenameTarget] = useState<DeviceFileEntry | null>(null);
  const [renameName, setRenameName] = useState("");
  const [preview, setPreview] = useState<DeviceFilePreview | null>(null);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeviceFileEntry | null>(null);

  // 竞态防护：设备切换世代号、按目录请求序号与预览请求序号
  const serialEpochRef = useRef(0);
  const jumpSeqRef = useRef(0);
  const folderReqSeqRef = useRef<Map<string, number>>(new Map());
  const previewSeqRef = useRef(0);
  const loadedRootSerialRef = useRef("");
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
  const onRevealPathRef = useRef(onRevealPath);
  onRevealPathRef.current = onRevealPath;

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

  // 切换设备时递增世代号并重置所有瞬态状态
  useEffect(() => {
    serialEpochRef.current += 1;
    folderReqSeqRef.current.clear();
    previewSeqRef.current += 1;
    loadedRootSerialRef.current = "";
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
    setMkdirParent(null);
    setRenameTarget(null);
  }, [serial]);

  // 仅当浏览器处于可见态且当前设备尚未拉取根目录时按需发起 ADB 请求
  useEffect(() => {
    if (!visible || !serial || loadedRootSerialRef.current === serial) return;
    loadedRootSerialRef.current = serial;
    void loadFolder("/");
  }, [visible, serial, loadFolder]);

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

  const expandAndLoad = useCallback(
    (targetPath: string) => {
      setExpandedPaths((prev) => new Set(prev).add(targetPath));
      void loadFolder(targetPath);
    },
    [loadFolder]
  );

  const collapseAll = useCallback(() => {
    setExpandedPaths(new Set(["/"]));
    setPinnedRoots([]);
  }, []);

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
        const matches =
          !q || entry.name.toLowerCase().includes(q) || entry.path.toLowerCase().includes(q);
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
  }, [childrenByPath, expandedPaths, loadingPaths, errorByPath, pinnedRoots, filterText, t]);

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

  const refreshCurrent = useCallback(() => {
    if (refreshTarget !== "/" && !expandedPathsRef.current.has(refreshTarget)) {
      setExpandedPaths((prev) => new Set(prev).add(refreshTarget));
    }
    void loadFolder(refreshTarget);
  }, [refreshTarget, loadFolder]);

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

  const closePreview = useCallback(() => {
    previewSeqRef.current += 1;
    setIsPreviewLoading(false);
    setPreview(null);
  }, []);

  const handleDownload = async (entry: DeviceFileEntry) => {
    if (!serial || pickingDialogRef.current) return;
    const epoch = serialEpochRef.current;
    pickingDialogRef.current = true;
    let dst: string | null;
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
    let picked: string | string[] | null;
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

  const openMkdir = useCallback((parentPath: string) => {
    setMkdirParent(parentPath);
    setMkdirName("");
  }, []);

  const cancelMkdir = useCallback(() => {
    setMkdirParent(null);
  }, []);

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

  const openRename = useCallback((entry: DeviceFileEntry) => {
    if (!entry.path || entry.path === "/") return;
    setMkdirParent(null);
    setRenameTarget(entry);
    setRenameName(entry.name);
  }, []);

  const cancelRename = useCallback(() => {
    setRenameTarget(null);
  }, []);

  const handleRename = async () => {
    if (!renameTarget || isBusy) return;
    const name = renameName.trim();
    if (!name || name.includes("/") || name === "." || name === "..") {
      onFeedback(t.explorerRenameInvalidName, true);
      return;
    }
    if (name === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    const parent = getParentPath(renameTarget.path);
    const nextPath = joinPath(parent, name);
    const oldPath = renameTarget.path;
    const epoch = serialEpochRef.current;
    beginBusy();
    try {
      await adbFsRename(serial, oldPath, nextPath, null);
      if (serialEpochRef.current !== epoch) return;
      for (const key of Array.from(folderReqSeqRef.current.keys())) {
        if (matchesPathOrChild(key, oldPath)) {
          folderReqSeqRef.current.set(key, (folderReqSeqRef.current.get(key) ?? 0) + 1);
        }
      }
      setLoadingPaths((prev) => {
        let changed = false;
        const next = new Set<string>();
        for (const p of prev) {
          if (matchesPathOrChild(p, oldPath)) changed = true;
          else next.add(p);
        }
        return changed ? next : prev;
      });
      const prunedChildren: Record<string, DeviceFileEntry[]> = {};
      for (const [k, v] of Object.entries(childrenByPathRef.current)) {
        if (!matchesPathOrChild(k, oldPath)) prunedChildren[k] = v;
      }
      childrenByPathRef.current = prunedChildren;
      setChildrenByPath(prunedChildren);
      setPinnedRoots((prev) => prev.filter((p) => !matchesPathOrChild(p, oldPath)));
      setErrorByPath((prev) => {
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (!matchesPathOrChild(k, oldPath)) next[k] = v;
        }
        return next;
      });
      setExpandedPaths((prev) => {
        const next = new Set<string>();
        for (const p of prev) {
          if (!matchesPathOrChild(p, oldPath)) next.add(p);
        }
        next.add("/");
        return next;
      });
      setPreview((cur) => (cur && matchesPathOrChild(cur.path, oldPath) ? null : cur));
      setRenameTarget(null);
      setRenameName("");
      setSelectedPath(nextPath);
      onFeedback(`${t.adbToolsDone}: ${name}`, false);
      const parentCached = parent in childrenByPathRef.current;
      void loadFolder(parent, parentCached ? undefined : { silentError: true });
    } catch (e) {
      if (serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (serialEpochRef.current === epoch) endBusy();
    }
  };

  const confirmDelete = useCallback(() => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    const epoch = serialEpochRef.current;
    setDeleteTarget(null);
    beginBusy();
    adbFsDelete(serial, target.path, target.isDir, null)
      .then(() => {
        if (serialEpochRef.current !== epoch) return;
        // 递增已删节点及其全部子孙的在途目录请求序号与预览序号，防止旧响应回写“复活”，并清理 loadingPaths 避免永久转圈
        for (const key of Array.from(folderReqSeqRef.current.keys())) {
          if (matchesPathOrChild(key, target.path)) {
            folderReqSeqRef.current.set(key, (folderReqSeqRef.current.get(key) ?? 0) + 1);
          }
        }
        setLoadingPaths((prev) => {
          let changed = false;
          const next = new Set<string>();
          for (const p of prev) {
            if (matchesPathOrChild(p, target.path)) {
              changed = true;
            } else {
              next.add(p);
            }
          }
          return changed ? next : prev;
        });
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
        setPreview((cur) => (cur && matchesPathOrChild(cur.path, target.path) ? null : cur));
        setMkdirParent((cur) => (cur && matchesPathOrChild(cur, target.path) ? null : cur));
        const parent = getParentPath(target.path);
        setSelectedPath((cur) => (matchesPathOrChild(cur, target.path) ? parent : cur));
        onFeedbackRef.current(`${t.adbToolsDone}: ${target.name}`, false);
        // 若父目录不在已缓存树内（如 non-root 沙盒节点），静默刷新避免弹出误导性 Permission denied
        const parentCached = parent in childrenByPathRef.current;
        void loadFolder(parent, parentCached ? undefined : { silentError: true });
      })
      .catch((e) => {
        if (serialEpochRef.current !== epoch) return;
        onFeedbackRef.current(String(e), true);
      })
      .finally(() => {
        if (serialEpochRef.current === epoch) endBusy();
      });
  }, [deleteTarget, serial, beginBusy, endBusy, loadFolder, t.adbToolsDone]);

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
      setSelectedPath(cleaned);
      onRevealPathRef.current?.(cleaned);
    },
    [serial, loadFolder]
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

  return {
    expandedPaths,
    loadingPaths,
    selectedPath,
    setSelectedPath,
    filterText,
    setFilterText,
    isBusy,
    mkdirParent,
    mkdirName,
    setMkdirName,
    preview,
    isPreviewLoading,
    deleteTarget,
    setDeleteTarget,
    flatRows,
    refreshTarget,
    loadFolder,
    expandAndLoad,
    toggleExpand,
    collapseAll,
    refreshCurrent,
    handleCopy,
    handlePreview,
    closePreview,
    handleDownload,
    handleOpenInLogcat,
    handleOpenInXlog,
    handleUploadTo,
    openMkdir,
    cancelMkdir,
    handleCreateDir,
    renameTarget,
    renameName,
    setRenameName,
    openRename,
    cancelRename,
    handleRename,
    confirmDelete,
    jumpToPath,
    handleJumpForegroundApp,
  };
}

/** `useExplorerOnlineDevice` Hook 参数。 */
export interface UseExplorerOnlineDeviceParams {
  devices: DeviceInfo[];
  preferredSerial: string;
  visible: boolean;
}

/**
 * 停靠式设备文件浏览器的在线设备跟随、手动切换锁定、离线自动回退与反馈状态管理 Hook。
 */
export function useExplorerOnlineDevice({
  devices,
  preferredSerial,
  visible,
}: UseExplorerOnlineDeviceParams) {
  const onlineDevices = useMemo(
    () => devices.filter((d) => !d.isOfflineFile && d.state === "device"),
    [devices]
  );

  const [selectedSerial, setSelectedSerial] = useState<string>(() => {
    if (onlineDevices.some((d) => d.serial === preferredSerial)) return preferredSerial;
    return onlineDevices[0]?.serial ?? "";
  });
  const [hasManualPick, setHasManualPick] = useState(false);
  const [feedback, setFeedback] = useState<{ msg: string; isError: boolean } | null>(null);

  // 仅在面板可见时跟随聚焦窗格或处理设备离线回退，避免收起期间后台刷新并清空已展开的目录树
  useEffect(() => {
    if (!visible) return;
    if (onlineDevices.length === 0) {
      if (selectedSerial !== "") {
        setSelectedSerial("");
        setFeedback(null);
      }
      setHasManualPick(false);
      return;
    }
    const preferredOnline = onlineDevices.some((d) => d.serial === preferredSerial);
    const currentOnline = onlineDevices.some((d) => d.serial === selectedSerial);
    if (!hasManualPick && preferredOnline && preferredSerial !== selectedSerial) {
      setSelectedSerial(preferredSerial);
      setFeedback(null);
    } else if (!currentOnline) {
      setSelectedSerial(preferredOnline ? preferredSerial : onlineDevices[0].serial);
      setHasManualPick(false);
      setFeedback(null);
    }
  }, [visible, onlineDevices, preferredSerial, selectedSerial, hasManualPick]);

  const selectSerial = useCallback((serial: string) => {
    setSelectedSerial(serial);
    setHasManualPick(true);
    setFeedback(null);
  }, []);

  const handleFeedback = useCallback((msg: string, isError = false) => {
    setFeedback({ msg, isError });
  }, []);

  return {
    onlineDevices,
    selectedSerial,
    selectSerial,
    feedback,
    handleFeedback,
  };
}
