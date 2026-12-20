/**
 * @file ADB 工具箱 - 设备文件浏览器（Device Explorer）分区组件
 * 支持公共存储与 `run-as <debuggable-pkg>` 应用沙盒双模式浏览、面包屑与路径跳转、
 * 排序/过滤、受限文本预览、上传/下载/新建目录/删除确认，以及 `.log` / `.xlog` 一键联动。
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  ArrowUp,
  Copy,
  Database,
  Download,
  Eye,
  File,
  FileCode2,
  FileKey2,
  FileText,
  Folder,
  FolderPlus,
  Image,
  KeyRound,
  RefreshCw,
  ScrollText,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  adbFsDelete,
  adbFsList,
  adbFsMkdir,
  adbFsPull,
  adbFsPush,
  adbFsReadPreview,
  adbListPackages,
  getForegroundPackage,
} from "../../../api/tauri";
import type { DeviceFileEntry, DeviceFilePreview, PackageAliases } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import { copyText } from "../../../utils/clipboard";
import { formatBytes } from "../../../utils/formatters";
import { ConfirmModal } from "../ConfirmModal";

export interface AdbExplorerSectionProps {
  t: I18nMessages;
  serial: string;
  aliases: PackageAliases;
  onFeedback: (msg: string, isError?: boolean) => void;
  onOpenLogFile: (localPath: string) => Promise<void> | void;
  onOpenXlogFile: (localPath: string) => void;
}

type SortKey = "name" | "size" | "modified";

const PUBLIC_BOOKMARKS = [
  { label: "/sdcard", path: "/sdcard" },
  { label: "Download", path: "/sdcard/Download" },
  { label: "/data/local/tmp", path: "/data/local/tmp" },
] as const;

const SANDBOX_SUBDIRS = ["files", "shared_prefs", "databases", "cache"] as const;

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

function renderEntryIcon(entry: DeviceFileEntry) {
  if (entry.isDir) return <Folder size={13} strokeWidth={1.6} style={{ color: "var(--syn-name)", flexShrink: 0 }} aria-hidden="true" />;
  const ext = getFileExt(entry.name);
  if (ext === "xlog") return <FileKey2 size={13} strokeWidth={1.6} style={{ color: "var(--syn-alias)", flexShrink: 0 }} aria-hidden="true" />;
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
  aliases,
  onFeedback,
  onOpenLogFile,
  onOpenXlogFile,
}) => {
  const [runAsPkg, setRunAsPkg] = useState<string>("");
  const [appPackages, setAppPackages] = useState<string[]>([]);
  const [currentPath, setCurrentPath] = useState<string>("/sdcard");
  const [pathInput, setPathInput] = useState<string>("/sdcard");
  const [filterText, setFilterText] = useState("");
  const [entries, setEntries] = useState<DeviceFileEntry[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [sortAsc, setSortAsc] = useState(true);

  const [showMkdir, setShowMkdir] = useState(false);
  const [mkdirName, setMkdirName] = useState("");

  const [preview, setPreview] = useState<DeviceFilePreview | null>(null);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeviceFileEntry | null>(null);

  const minePatterns = useMemo(() => aliases.mine ?? [], [aliases]);

  // 加载第三方应用列表供 run-as 沙盒模式快速选择（置顶前台应用与 mine 别名匹配项）
  useEffect(() => {
    if (!serial) return;
    let cancelled = false;
    Promise.all([
      adbListPackages(serial, false).catch(() => [] as string[]),
      getForegroundPackage(serial).catch(() => null),
    ]).then(([pkgs, fg]) => {
      if (cancelled) return;
      const isMine = (p: string) =>
        minePatterns.some((pat) => {
          const clean = pat.trim();
          return clean.endsWith("*") ? p.startsWith(clean.slice(0, -1)) : p === clean;
        });
      const sorted = [...pkgs].sort((a, b) => {
        const aFg = a === fg ? 0 : 1;
        const bFg = b === fg ? 0 : 1;
        if (aFg !== bFg) return aFg - bFg;
        const aMine = isMine(a) ? 0 : 1;
        const bMine = isMine(b) ? 0 : 1;
        if (aMine !== bMine) return aMine - bMine;
        return a.localeCompare(b);
      });
      setAppPackages(sorted);
    });
    return () => {
      cancelled = true;
    };
  }, [serial, minePatterns]);

  const loadDirectory = useCallback(
    async (targetPath: string, pkg: string) => {
      if (!serial) return;
      setIsLoading(true);
      try {
        const list = await adbFsList(serial, targetPath, pkg || null);
        setEntries(list);
        setCurrentPath(targetPath);
        setPathInput(targetPath);
      } catch (e) {
        onFeedback(String(e), true);
      } finally {
        setIsLoading(false);
      }
    },
    [serial, onFeedback]
  );

  // 切换设备时重置回公共存储 /sdcard
  useEffect(() => {
    if (!serial) return;
    setPreview(null);
    setRunAsPkg("");
    void loadDirectory("/sdcard", "");
  }, [serial, loadDirectory]);

  const handleSelectRunAs = (pkg: string) => {
    setRunAsPkg(pkg);
    setPreview(null);
    const nextPath = pkg ? `/data/data/${pkg}` : "/sdcard";
    void loadDirectory(nextPath, pkg);
  };

  const handleNavigate = (targetPath: string) => {
    const clean = targetPath.trim();
    if (!clean) return;
    void loadDirectory(clean, runAsPkg);
  };

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortAsc((v) => !v);
    } else {
      setSortKey(key);
      setSortAsc(key === "name");
    }
  };

  const visibleEntries = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const filtered = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : entries;
    return [...filtered].sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      let cmp = 0;
      if (sortKey === "name") {
        cmp = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      } else if (sortKey === "size") {
        cmp = a.size - b.size;
      } else {
        cmp = a.modified.localeCompare(b.modified);
      }
      return sortAsc ? cmp : -cmp;
    });
  }, [entries, filterText, sortKey, sortAsc]);

  const breadcrumbs = useMemo(() => {
    const segs = currentPath.split("/").filter(Boolean);
    return segs.map((seg, idx) => ({
      label: seg,
      path: "/" + segs.slice(0, idx + 1).join("/"),
    }));
  }, [currentPath]);

  const handlePreview = async (entry: DeviceFileEntry) => {
    if (!serial || entry.isDir) return;
    setIsPreviewLoading(true);
    try {
      const res = await adbFsReadPreview(serial, entry.path, runAsPkg || null);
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
        runAsPkg: runAsPkg || null,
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
        runAsPkg: runAsPkg || null,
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
        runAsPkg: runAsPkg || null,
      });
      onOpenXlogFile(localPath);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsBusy(false);
    }
  };

  const handleUpload = async () => {
    if (!serial) return;
    const picked = await openDialog({
      multiple: true,
      title: t.explorerUploadBtn,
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
          remoteDir: currentPath,
          runAsPkg: runAsPkg || null,
        });
      }
      onFeedback(t.explorerUploadedOk(paths.length), false);
      void loadDirectory(currentPath, runAsPkg);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsBusy(false);
    }
  };

  const handleCreateDir = async () => {
    const name = mkdirName.trim();
    if (!name || name.includes("/") || name === "." || name === "..") return;
    setIsBusy(true);
    try {
      await adbFsMkdir(serial, joinPath(currentPath, name), runAsPkg || null);
      setShowMkdir(false);
      setMkdirName("");
      onFeedback(t.adbToolsDone, false);
      void loadDirectory(currentPath, runAsPkg);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsBusy(false);
    }
  };

  const handleEntryDoubleClick = (entry: DeviceFileEntry) => {
    if (entry.isDir) {
      handleNavigate(entry.path);
    } else if (entry.isSymlink && entry.linkTarget) {
      handleNavigate(entry.path);
    } else {
      void handlePreview(entry);
    }
  };

  return (
    <div className="adb-explorer-root">
      <div className="settings-page-title">{t.adbToolsNavExplorer}</div>

      {/* 顶部访问模式与快捷书签栏 */}
      <div className="adb-explorer-bookmarks">
        <div className="adb-explorer-chip-group">
          {PUBLIC_BOOKMARKS.map((bm) => (
            <button
              key={bm.path}
              type="button"
              className={`ij-btn mono adb-explorer-chip ${!runAsPkg && currentPath === bm.path ? "primary" : ""}`}
              onClick={() => {
                setRunAsPkg("");
                setPreview(null);
                void loadDirectory(bm.path, "");
              }}
            >
              {bm.label}
            </button>
          ))}
        </div>

        <div className="adb-explorer-runas">
          <span className="adb-tools-kv-label">{t.explorerRunAsLabel}</span>
          <select
            className="ij-select mono"
            style={{ height: 24, maxWidth: 230, fontSize: 11.5 }}
            aria-label={t.explorerRunAsLabel}
            value={runAsPkg}
            onChange={(e) => handleSelectRunAs(e.target.value)}
          >
            <option value="">{t.explorerRunAsNone}</option>
            {appPackages.map((pkg) => (
              <option key={pkg} value={pkg}>
                {pkg}
              </option>
            ))}
          </select>
        </div>
      </div>

      {runAsPkg && (
        <div className="adb-explorer-chip-group">
          {SANDBOX_SUBDIRS.map((sub) => {
            const subPath = `/data/data/${runAsPkg}/${sub}`;
            return (
              <button
                key={sub}
                type="button"
                className={`ij-btn mono adb-explorer-chip ${currentPath === subPath ? "primary" : ""}`}
                onClick={() => handleNavigate(subPath)}
              >
                {sub}/
              </button>
            );
          })}
        </div>
      )}

      {/* 路径导航与工具栏 */}
      <div className="adb-explorer-nav">
        <button
          type="button"
          className="icon-btn"
          title={t.explorerParentTip}
          aria-label={t.explorerParentTip}
          disabled={currentPath === "/" || isLoading}
          onClick={() => handleNavigate(getParentPath(currentPath))}
        >
          <ArrowUp size={13} strokeWidth={1.6} aria-hidden="true" />
        </button>

        <input
          type="text"
          className="ij-input mono"
          style={{ flex: 1, minWidth: 160, height: 26, fontSize: 11.5 }}
          placeholder={t.explorerPathPlaceholder}
          aria-label={t.explorerPathPlaceholder}
          value={pathInput}
          onChange={(e) => setPathInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              handleNavigate(pathInput);
            }
          }}
        />

        <div className="adb-explorer-filter-wrap">
          <Search size={12} strokeWidth={1.5} className="settings-search-icon" aria-hidden="true" />
          <input
            type="text"
            className="ij-input settings-search-input"
            style={{ height: 26, fontSize: 11.5 }}
            placeholder={t.explorerFilterPlaceholder}
            aria-label={t.explorerFilterPlaceholder}
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
        </div>

        <button
          type="button"
          className="icon-btn"
          title={t.refresh}
          aria-label={t.refresh}
          disabled={isLoading}
          onClick={() => void loadDirectory(currentPath, runAsPkg)}
        >
          <RefreshCw
            size={13}
            strokeWidth={1.5}
            className={isLoading ? "spin-icon" : undefined}
            aria-hidden="true"
          />
        </button>

        <button
          type="button"
          className="ij-btn"
          style={{ height: 26, fontSize: 11.5, padding: "0 8px" }}
          disabled={isBusy}
          onClick={() => void handleUpload()}
        >
          <Upload size={12} strokeWidth={1.5} aria-hidden="true" />
          <span>{t.explorerUploadBtn}</span>
        </button>

        <button
          type="button"
          className="ij-btn"
          style={{ height: 26, fontSize: 11.5, padding: "0 8px" }}
          disabled={isBusy}
          onClick={() => {
            setShowMkdir((v) => !v);
            setMkdirName("");
          }}
        >
          <FolderPlus size={12} strokeWidth={1.5} aria-hidden="true" />
          <span>{t.explorerMkdirBtn}</span>
        </button>
      </div>

      {/* 面包屑 */}
      <div className="adb-explorer-breadcrumbs mono">
        <button
          type="button"
          className="adb-explorer-crumb"
          onClick={() => handleNavigate("/")}
        >
          /
        </button>
        {breadcrumbs.map((b, idx) => (
          <React.Fragment key={b.path}>
            {idx > 0 && <span className="adb-explorer-crumb-sep">/</span>}
            <button
              type="button"
              className="adb-explorer-crumb"
              onClick={() => handleNavigate(b.path)}
            >
              {b.label}
            </button>
          </React.Fragment>
        ))}
      </div>

      {/* 内联新建文件夹输入条 */}
      {showMkdir && (
        <div className="adb-explorer-mkdir-bar">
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
                setShowMkdir(false);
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
            onClick={() => setShowMkdir(false)}
          >
            {t.cancel}
          </button>
        </div>
      )}

      {/* 文件列表 */}
      <div className="adb-explorer-table-wrap">
        <table className="adb-explorer-table">
          <thead>
            <tr>
              <th>
                <button type="button" className="adb-explorer-th-btn" onClick={() => handleSort("name")}>
                  {t.explorerColName}
                  {sortKey === "name" ? (sortAsc ? " ↑" : " ↓") : ""}
                </button>
              </th>
              <th style={{ width: 92 }}>{t.explorerColPerms}</th>
              <th style={{ width: 78, textAlign: "right" }}>
                <button type="button" className="adb-explorer-th-btn" onClick={() => handleSort("size")}>
                  {t.explorerColSize}
                  {sortKey === "size" ? (sortAsc ? " ↑" : " ↓") : ""}
                </button>
              </th>
              <th style={{ width: 120 }}>
                <button type="button" className="adb-explorer-th-btn" onClick={() => handleSort("modified")}>
                  {t.explorerColModified}
                  {sortKey === "modified" ? (sortAsc ? " ↑" : " ↓") : ""}
                </button>
              </th>
              <th style={{ width: 152 }} />
            </tr>
          </thead>
          <tbody>
            {visibleEntries.length === 0 ? (
              <tr>
                <td colSpan={5} className="adb-tools-empty">
                  {isLoading ? "..." : t.explorerEmptyDir}
                </td>
              </tr>
            ) : (
              visibleEntries.map((entry) => (
                <tr
                  key={entry.path}
                  className="adb-explorer-row"
                  onDoubleClick={() => handleEntryDoubleClick(entry)}
                >
                  <td>
                    <div className="adb-explorer-name-cell">
                      {renderEntryIcon(entry)}
                      <span
                        className="mono adb-explorer-name"
                        title={entry.linkTarget ? `${entry.path} -> ${entry.linkTarget}` : entry.path}
                      >
                        {entry.name}
                        {entry.linkTarget && (
                          <span className="adb-explorer-symlink"> → {entry.linkTarget}</span>
                        )}
                      </span>
                    </div>
                  </td>
                  <td className="mono adb-explorer-meta">{entry.permissions}</td>
                  <td className="mono adb-explorer-meta" style={{ textAlign: "right" }}>
                    {entry.isDir ? "-" : formatBytes(entry.size)}
                  </td>
                  <td className="mono adb-explorer-meta">{entry.modified}</td>
                  <td>
                    <div className="adb-explorer-row-actions">
                      {!entry.isDir && (
                        <button
                          type="button"
                          className="icon-btn"
                          style={{ width: 22, height: 22 }}
                          title={t.explorerPreviewTip}
                          aria-label={t.explorerPreviewTip}
                          onClick={() => void handlePreview(entry)}
                        >
                          <Eye size={12} strokeWidth={1.5} aria-hidden="true" />
                        </button>
                      )}
                      {!entry.isDir && isLogFile(entry.name) && (
                        <button
                          type="button"
                          className="icon-btn"
                          style={{ width: 22, height: 22 }}
                          title={t.explorerOpenLogTip}
                          aria-label={t.explorerOpenLogTip}
                          disabled={isBusy}
                          onClick={() => void handleOpenInLogcat(entry)}
                        >
                          <ScrollText size={12} strokeWidth={1.5} aria-hidden="true" />
                        </button>
                      )}
                      {!entry.isDir && isXlogFile(entry.name) && (
                        <button
                          type="button"
                          className="icon-btn"
                          style={{ width: 22, height: 22 }}
                          title={t.explorerOpenXlogTip}
                          aria-label={t.explorerOpenXlogTip}
                          disabled={isBusy}
                          onClick={() => void handleOpenInXlog(entry)}
                        >
                          <KeyRound size={12} strokeWidth={1.5} aria-hidden="true" />
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ width: 22, height: 22 }}
                        title={t.explorerDownloadTip}
                        aria-label={t.explorerDownloadTip}
                        disabled={isBusy || (Boolean(runAsPkg) && entry.isDir)}
                        onClick={() => void handleDownload(entry)}
                      >
                        <Download size={12} strokeWidth={1.5} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ width: 22, height: 22 }}
                        title={t.explorerCopyPathTip}
                        aria-label={t.explorerCopyPathTip}
                        onClick={() => {
                          void copyText(entry.path);
                          onFeedback(t.copiedBtn, false);
                        }}
                      >
                        <Copy size={12} strokeWidth={1.5} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ width: 22, height: 22 }}
                        title={t.explorerDeleteTip}
                        aria-label={t.explorerDeleteTip}
                        disabled={isBusy}
                        onClick={() => setDeleteTarget(entry)}
                      >
                        <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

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
            <div className="adb-tools-empty">...</div>
          ) : preview?.isBinary ? (
            <div className="adb-tools-empty">{t.explorerPreviewBinary}</div>
          ) : (
            <pre className="adb-explorer-preview-body mono">{preview?.content ?? ""}</pre>
          )}
        </div>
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
            setDeleteTarget(null);
            setIsBusy(true);
            adbFsDelete(serial, target.path, target.isDir, runAsPkg || null)
              .then(() => {
                if (preview?.path === target.path) setPreview(null);
                onFeedback(`${t.adbToolsDone}: ${target.name}`, false);
                void loadDirectory(currentPath, runAsPkg);
              })
              .catch((e) => onFeedback(String(e), true))
              .finally(() => setIsBusy(false));
          }}
        />
      )}
    </div>
  );
};
