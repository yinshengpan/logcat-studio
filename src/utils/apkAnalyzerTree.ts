/**
 * @file APK 包体文件树聚合、排序与格式化纯函数工具模块
 * 供虚拟化文件树表、16 KB 对齐报告与双 APK 对比视图复用（无副作用，可直接 Node Vitest 单测）。
 */
import type { ApkArchiveEntry, ApkEntryCategory } from "../types";
import { formatBytes } from "./formatters";

/** 树表排序维度。 */
export type TreeSortKey = "name" | "rawSize" | "compressedSize";

/** 目录树节点。 */
export interface ArchiveTreeNode {
  /** 节点完整逻辑路径（目录不带尾 `/`；根节点为空串 `""`）。 */
  path: string;
  /** 单段名称（如 `arm64-v8a` / `libapp.so`）。 */
  name: string;
  isDir: boolean;
  category: ApkEntryCategory | "dir";
  rawSize: number;
  compressedSize: number;
  fileCount: number;
  entry?: ApkArchiveEntry;
  children: Map<string, ArchiveTreeNode>;
}

/** 扁平化后供 `@tanstack/react-virtual` 渲染的单行记录。 */
export interface FlatArchiveRow {
  path: string;
  name: string;
  depth: number;
  isDir: boolean;
  expanded: boolean;
  category: ApkEntryCategory | "dir";
  rawSize: number;
  compressedSize: number;
  fileCount: number;
  entry?: ApkArchiveEntry;
}

/** 过滤并构建 APK 归档目录树，逐级聚合原始大小、压缩大小与文件数。 */
export function buildArchiveTree(
  entries: ApkArchiveEntry[],
  categoryFilter: ApkEntryCategory | "all",
  query: string
): ArchiveTreeNode {
  const root: ArchiveTreeNode = {
    path: "",
    name: "",
    isDir: true,
    category: "dir",
    rawSize: 0,
    compressedSize: 0,
    fileCount: 0,
    children: new Map(),
  };

  const q = query.trim().toLowerCase();

  for (const entry of entries) {
    if (categoryFilter !== "all" && entry.category !== categoryFilter) {
      continue;
    }
    if (q && !entry.path.toLowerCase().includes(q)) {
      continue;
    }

    const parts = entry.path.split("/").filter(Boolean);
    if (parts.length === 0) continue;

    root.rawSize += entry.rawSize;
    root.compressedSize += entry.compressedSize;
    root.fileCount += 1;

    let cur = root;
    let curPath = "";
    for (let i = 0; i < parts.length; i += 1) {
      const seg = parts[i];
      const isLast = i === parts.length - 1;
      curPath = curPath ? `${curPath}/${seg}` : seg;
      let child = cur.children.get(seg);
      if (!child) {
        child = {
          path: curPath,
          name: seg,
          isDir: !isLast,
          category: isLast ? entry.category : "dir",
          rawSize: 0,
          compressedSize: 0,
          fileCount: 0,
          entry: isLast ? entry : undefined,
          children: new Map(),
        };
        cur.children.set(seg, child);
      }
      child.rawSize += entry.rawSize;
      child.compressedSize += entry.compressedSize;
      child.fileCount += 1;
      cur = child;
    }
  }

  return root;
}

/** 将目录树按展开状态与排序规则拍平为虚拟列表行数组。 */
export function flattenArchiveTree(
  root: ArchiveTreeNode,
  expandedPaths: Set<string>,
  sortBy: TreeSortKey,
  sortDir: "asc" | "desc",
  autoExpandAll = false
): FlatArchiveRow[] {
  const rows: FlatArchiveRow[] = [];
  const mul = sortDir === "asc" ? 1 : -1;

  const cmp = (a: ArchiveTreeNode, b: ArchiveTreeNode): number => {
    if (sortBy === "name") {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name) * mul;
    }
    const diff =
      sortBy === "rawSize"
        ? a.rawSize - b.rawSize
        : a.compressedSize - b.compressedSize;
    if (diff !== 0) return diff * mul;
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  };

  const walk = (node: ArchiveTreeNode, depth: number) => {
    const kids = Array.from(node.children.values()).sort(cmp);
    for (const child of kids) {
      const expanded = child.isDir && (autoExpandAll || expandedPaths.has(child.path));
      rows.push({
        path: child.path,
        name: child.name,
        depth,
        isDir: child.isDir,
        expanded,
        category: child.category,
        rawSize: child.rawSize,
        compressedSize: child.compressedSize,
        fileCount: child.fileCount,
        entry: child.entry,
      });
      if (expanded) {
        walk(child, depth + 1);
      }
    }
  };

  walk(root, 0);
  return rows;
}

/** 收集目录树中所有文件夹路径（供「全部展开」按钮使用）。 */
export function collectAllDirPaths(root: ArchiveTreeNode): string[] {
  const out: string[] = [];
  const walk = (node: ArchiveTreeNode) => {
    for (const child of node.children.values()) {
      if (child.isDir) {
        out.push(child.path);
        walk(child);
      }
    }
  };
  walk(root);
  return out;
}

/** 将有符号字节差值格式化为带 `+` / `-` 符号的可读文本。 */
export function formatSignedDelta(bytes: number): string {
  if (bytes === 0) return "0 B";
  const sign = bytes > 0 ? "+" : "-";
  return `${sign}${formatBytes(Math.abs(bytes))}`;
}

/** 格式化 ELF `PT_LOAD` 对齐值为可读字符串（如 `16 KB (0x4000)`）。 */
export function formatAlignmentBytes(bytes: number): string {
  if (bytes <= 0) return "—";
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024} KB (0x${bytes.toString(16)})`;
  }
  return `${bytes} B (0x${bytes.toString(16)})`;
}

/** 格式化压缩比例百分比文本（如 `34.2%`）。 */
export function formatPercent(part: number, total: number): string {
  if (total <= 0 || part <= 0) return "0.0%";
  return `${((part / total) * 100).toFixed(1)}%`;
}
