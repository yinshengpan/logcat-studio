/**
 * @file ADB 工具箱 - 设备文件浏览器（Android Studio Device Explorer 风格 TreeTable）
 * 支持树形懒加载展开、透明 `run-as` 应用沙盒访问（展开 `/data/data/<pkg>` 自动启用）、
 * 右键上下文菜单、键盘导航、受限只读文本预览及 `.log` / `.xlog` 一键联动。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Copy,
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
} from "../../../api/tauri";
import type { DeviceFileEntry, DeviceFilePreview } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import { copyText } from "../../../utils/clipboard";
import { formatBytes } from "../../../utils/formatters";
import { ConfirmModal } from "../ConfirmModal";

export interface AdbExplorerSectionProps {
  t: I18nMessages;
  serial: string;
  onFeedback: (msg: string, isError?: boolean) => void;
  onOpenLogFile: (localPath: string) => Promise<void> | void;
  onOpenXlogFile: (localPath: string) => void;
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

function isExpandable(entry: DeviceFileEntry): boolean {
  return entry.isDir || (entry.isSymlink && Boolean(entry.linkTarget));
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
  onFeedback,
  onOpenLogFile,
  onOpenXlogFile,
}) => {
  const [childrenByPath, setChildrenByPath] = useState<Record<string, DeviceFileEntry[]>>({});
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set(["/"]));
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(() => new Set());
  const [errorByPath, setErrorByPath] = useState<Record<string, string>>({});
  const [selectedPath, setSelectedPath] = useState<string>("/");
  const [filterText, setFilterText] = useState("");
  const [isBusy, setIsBusy] = useState(false);

  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);

  const [mkdirParent, setMkdirParent] = useState<string | null>(null);
  const [mkdirName, setMkdirName] = useState("");

  const [preview, setPreview] = useState<DeviceFilePreview | null>(null);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeviceFileEntry | null>(null);

  const loadFolder = useCallback(
    async (targetPath: string) => {
      if (!serial) return;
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
        // 后端根据 `/data/data/<pkg>` 自动透明启用 `run-as`，无需前端显式切换模式
        const list = await adbFsList(serial, targetPath, null);
        setChildrenByPath((prev) => ({ ...prev, [targetPath]: list }));
      } catch (e) {
        const msg = String(e);
        setErrorByPath((prev) => ({ ...prev, [targetPath]: msg }));
        onFeedback(msg, true);
      } finally {
        setLoadingPaths((prev) => {
          const next = new Set(prev);
          next.delete(targetPath);
          return next;
        });
      }
    },
    [serial, onFeedback]
  );

  // 切换设备时重置目录树并自动展开根目录 `/`
  useEffect(() => {
    if (!serial) return;
    setChildrenByPath({});
    setExpandedPaths(new Set(["/"]));
    setErrorByPath({});
    setSelectedPath("/");
    setPreview(null);
    setCtxMenu(null);
    setMkdirParent(null);
    void loadFolder("/");
  }, [serial, loadFolder]);

  // 右键菜单外部点击与 Esc / 键盘导航
  useEffect(() => {
    if (!ctxMenu) return;
    const raf = window.requestAnimationFrame(() => {
      ctxMenuRef.current
        ?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
        ?.focus({ preventScroll: true });
    });
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setCtxMenu(null);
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
    } else if (e.key === "Enter" || e.key === " ") {
      if (cur >= 0) {
        e.preventDefault();
        items[cur].click();
      }
    }
  };

  const toggleExpand = useCallback(
    (entry: DeviceFileEntry) => {
      if (!isExpandable(entry)) return;
      const p = entry.path;
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        if (next.has(p)) {
          next.delete(p);
        } else {
          next.add(p);
          if (!(p in childrenByPath) && !loadingPaths.has(p)) {
            void loadFolder(p);
          }
        }
        return next;
      });
    },
    [childrenByPath, loadingPaths, loadFolder]
  );

  const flatRows = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const out: FlatTreeRow[] = [];

    const visit = (parentPath: string, depth: number) => {
      if (loadingPaths.has(parentPath)) {
        out.push({
          kind: "status",
          key: `loading:${parentPath}`,
          depth,
          parentPath,
          statusText: t.explorerLoadingNode,
        });
        return;
      }
      const err = errorByPath[parentPath];
      if (err) {
        out.push({
          kind: "status",
          key: `err:${parentPath}`,
          depth,
          parentPath,
          statusText: err,
          isError: true,
        });
        return;
      }
      const list = childrenByPath[parentPath];
      if (!list) return;
      if (list.length === 0) {
        out.push({
          kind: "status",
          key: `empty:${parentPath}`,
          depth,
          parentPath,
          statusText: t.explorerEmptyDir,
        });
        return;
      }
      for (const entry of list) {
        const matches = !q || entry.name.toLowerCase().includes(q) || entry.path.toLowerCase().includes(q);
        const expanded = expandedPaths.has(entry.path);
        if (q) {
          // 过滤态下仅展示命中节点或已展开且含命中后代的目录
          const childStart = out.length + 1;
          if (matches) {
            out.push({ kind: "entry", key: entry.path, depth, entry });
            if (expanded) visit(entry.path, depth + 1);
          } else if (expanded) {
            const sub: FlatTreeRow[] = [];
            const prevLen = out.length;
            visit(entry.path, depth + 1);
            if (out.length > prevLen) {
              sub.push(...out.splice(prevLen));
              out.push({ kind: "entry", key: entry.path, depth, entry }, ...sub);
            }
            void childStart;
          }
          continue;
        }
        out.push({ kind: "entry", key: entry.path, depth, entry });
        if (expanded) visit(entry.path, depth + 1);
      }
    };

    visit("/", 0);
    return out;
  }, [childrenByPath, expandedPaths, loadingPaths, errorByPath, filterText, t.explorerEmptyDir, t.explorerLoadingNode]);

  const handlePreview = async (entry: DeviceFileEntry) => {
    if (!serial || isExpandable(entry)) return;
    setIsPreviewLoading(true);
    try {
      const res = await adbFsReadPreview(serial, entry.path, null);
      setPreview(res);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsPreviewLoading(false);
    }
  };

  const handleDownload = async (entry: DeviceFileEntry) => {
    if (!serial) return;
    const dst = await saveDialog({
      title: t.explorerDownloadTip,
      defaultPath: entry.name,
    });
    if (!dst) return;
    setIsBusy(true);
    try {
      await adbFsPull({
        serial,
        remotePath: entry.path,
        localPath: dst,
        isDir: entry.isDir,
        runAsPkg: null,
      });
      onFeedback(t.explorerSavedOk(dst), false);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsBusy(false);
    }
  };

  const handleOpenInLogcat = async (entry: DeviceFileEntry) => {
    if (!serial || entry.isDir) return;
    setIsBusy(true);
    try {
      const localPath = await adbFsPull({
        serial,
        remotePath: entry.path,
        localPath: null,
        isDir: false,
        runAsPkg: null,
      });
      await onOpenLogFile(localPath);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsBusy(false);
    }
  };

  const handleOpenInXlog = async (entry: DeviceFileEntry) => {
    if (!serial || entry.isDir) return;
    setIsBusy(true);
    try {
      const localPath = await adbFsPull({
        serial,
        remotePath: entry.path,
        localPath: null,
        isDir: false,
        runAsPkg: null,
      });
      onOpenXlogFile(localPath);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsBusy(false);
    }
  };

  const handleUploadTo = async (targetDir: string) => {
    if (!serial) return;
    const picked = await openDialog({
      multiple: true,
      title: t.explorerUploadHere,
    });
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    if (paths.length === 0) return;
    setIsBusy(true);
    try {
      for (const localPath of paths) {
        await adbFsPush({
          serial,
          localPath,
          remoteDir: targetDir,
          runAsPkg: null,
        });
      }
      onFeedback(t.explorerUploadedOk(paths.length), false);
      setExpandedPaths((prev) => new Set(prev).add(targetDir));
      void loadFolder(targetDir);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsBusy(false);
    }
  };

  const handleCreateDir = async () => {
    if (!mkdirParent) return;
    const name = mkdirName.trim();
    if (!name || name.includes("/") || name === "." || name === "..") return;
    setIsBusy(true);
    try {
      await adbFsMkdir(serial, joinPath(mkdirParent, name), null);
      const targetParent = mkdirParent;
      setMkdirParent(null);
      setMkdirName("");
      setExpandedPaths((prev) => new Set(prev).add(targetParent));
      onFeedback(t.adbToolsDone, false);
      void loadFolder(targetParent);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsBusy(false);
    }
  };

  const handleTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const entryRows = flatRows.filter((r) => r.kind === "entry" && r.entry);
    if (entryRows.length === 0) return;
    const curIdx = entryRows.findIndex((r) => r.entry!.path === selectedPath);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = entryRows[Math.min(entryRows.length - 1, curIdx + 1)];
      if (next?.entry) setSelectedPath(next.entry.path);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = entryRows[Math.max(0, curIdx <= 0 ? 0 : curIdx - 1)];
      if (prev?.entry) setSelectedPath(prev.entry.path);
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
        if (parent) setSelectedPath(parent);
      }
    } else if (e.key === "Enter" && curIdx >= 0) {
      e.preventDefault();
      const entry = entryRows[curIdx].entry!;
      if (isExpandable(entry)) toggleExpand(entry);
      else void handlePreview(entry);
    }
  };

  return (
    <div className="adb-explorer-root">
      {/* 极简单行工具栏（对齐 Android Studio Device Explorer） */}
      <div className="adb-tree-toolbar">
        <span className="settings-page-title" style={{ marginBottom: 0 }}>
          {t.adbToolsNavExplorer}
        </span>

        <div className="adb-tree-toolbar-actions">
          <div className="adb-explorer-filter-wrap">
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
            disabled={loadingPaths.has("/")}
            onClick={() => {
              const target =
                selectedPath && selectedPath in childrenByPath ? selectedPath : "/";
              void loadFolder(target);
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
            onClick={() => setExpandedPaths(new Set(["/"]))}
          >
            <ChevronsDownUp size={13} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* 内联新建文件夹输入条（从右键菜单触发） */}
      {mkdirParent && (
        <div className="adb-explorer-mkdir-bar">
          <span className="mono adb-explorer-meta" style={{ flexShrink: 0 }}>
            {mkdirParent === "/" ? "/" : `${mkdirParent}/`}
          </span>
          <input
            type="text"
            autoFocus
            className="ij-input mono"
            style={{ flex: 1, height: 24, fontSize: 11.5 }}
            placeholder={t.explorerMkdirPlaceholder}
            value={mkdirName}
            onChange={(e) => setMkdirName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                void handleCreateDir();
              } else if (e.key === "Escape") {
                e.stopPropagation();
                setMkdirParent(null);
              }
            }}
          />
          <button
            type="button"
            className="ij-btn primary"
            style={{ height: 24, fontSize: 11, padding: "0 10px" }}
            disabled={!mkdirName.trim() || isBusy}
            onClick={() => void handleCreateDir()}
          >
            {t.explorerMkdirCreate}
          </button>
          <button
            type="button"
            className="ij-btn"
            style={{ height: 24, fontSize: 11, padding: "0 8px" }}
            onClick={() => setMkdirParent(null)}
          >
            {t.cancel}
          </button>
        </div>
      )}

      {/* 核心 TreeTable */}
      <div
        className="adb-tree-wrap"
        tabIndex={0}
        onKeyDown={handleTreeKeyDown}
      >
        <table className="adb-explorer-table">
          <thead>
            <tr>
              <th>{t.explorerColName}</th>
              <th style={{ width: 92 }}>{t.explorerColPerms}</th>
              <th style={{ width: 122 }}>{t.explorerColModified}</th>
              <th style={{ width: 78, textAlign: "right" }}>{t.explorerColSize}</th>
            </tr>
          </thead>
          <tbody>
            {flatRows.length === 0 ? (
              <tr>
                <td colSpan={4} className="adb-tools-empty">
                  {loadingPaths.has("/") ? t.explorerLoadingNode : t.explorerEmptyTree}
                </td>
              </tr>
            ) : (
              flatRows.map((row) => {
                if (row.kind === "status") {
                  return (
                    <tr key={row.key} className="adb-tree-status-row">
                      <td colSpan={4}>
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
                    className={`adb-explorer-row ${isSelected ? "selected" : ""}`}
                    onClick={() => setSelectedPath(entry.path)}
                    onDoubleClick={() => {
                      setSelectedPath(entry.path);
                      if (canExpand) toggleExpand(entry);
                      else void handlePreview(entry);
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
                          title={entry.linkTarget ? `${entry.path} → ${entry.linkTarget}` : entry.path}
                        >
                          {entry.name}
                          {entry.linkTarget && (
                            <span className="adb-explorer-symlink"> → {entry.linkTarget}</span>
                          )}
                        </span>
                      </div>
                    </td>
                    <td className="mono adb-explorer-meta">{entry.permissions}</td>
                    <td className="mono adb-explorer-meta">{entry.modified || "-"}</td>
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
        onClick={() => {
          void copyText(selectedPath);
          onFeedback(t.copiedBtn, false);
        }}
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
                  onClick={() => {
                    void copyText(preview.content);
                    onFeedback(t.copiedBtn, false);
                  }}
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
                onClick={() => setPreview(null)}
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

      {/* 右键上下文菜单（IDEA 风格） */}
      {ctxMenu && (() => {
        const entry = ctxMenu.entry;
        const canExp = isExpandable(entry);
        return (
          <div
            ref={ctxMenuRef}
            role="menu"
            tabIndex={-1}
            className="popup-menu"
            style={{
              left: Math.min(ctxMenu.x, window.innerWidth - 210),
              top: Math.min(ctxMenu.y, window.innerHeight - 250),
              width: 200,
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={handleCtxMenuKeyDown}
          >
            {canExp ? (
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
            ) : (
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
                void copyText(entry.path);
                onFeedback(t.copiedBtn, false);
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
      })()}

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
            setDeleteTarget(null);
            setIsBusy(true);
            adbFsDelete(serial, target.path, target.isDir, null)
              .then(() => {
                if (preview?.path === target.path) setPreview(null);
                onFeedback(`${t.adbToolsDone}: ${target.name}`, false);
                void loadFolder(getParentPath(target.path));
              })
              .catch((e) => onFeedback(String(e), true))
              .finally(() => setIsBusy(false));
          }}
        />
      )}
    </div>
  );
};
