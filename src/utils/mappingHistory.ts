/**
 * @file R8 / ProGuard Mapping 最近使用记录工具模块
 * 仅保存在本机 `localStorage`（不随配置 JSON 导出），方便用户在多个版本间快速切换 `mapping.txt`。
 */

/** 最近使用的 Mapping 文件本地存储键名 */
export const RECENT_MAPPINGS_STORAGE_KEY = "logcat_studio_recent_mappings_v1";

/** 最近使用的 Mapping 文件保留上限 */
export const MAX_RECENT_MAPPINGS = 6;

/** 从 `localStorage` 读取最近使用的 Mapping 路径列表（自动过滤非字符串与空白项）。 */
export function loadRecentMappingPaths(): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(RECENT_MAPPINGS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      .map((p) => p.trim())
      .slice(0, MAX_RECENT_MAPPINGS);
  } catch {
    return [];
  }
}

/** 将最近使用的 Mapping 路径列表持久化至 `localStorage`。 */
export function saveRecentMappingPaths(paths: string[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(
      RECENT_MAPPINGS_STORAGE_KEY,
      JSON.stringify(paths.slice(0, MAX_RECENT_MAPPINGS))
    );
  } catch {
    // 忽略受限环境或配额异常
  }
}

/** 将新加载的 Mapping 路径置顶并去重，最多保留 `MAX_RECENT_MAPPINGS` 条。 */
export function recordRecentMappingPath(paths: string[], nextPath: string): string[] {
  const trimmed = nextPath.trim();
  if (!trimmed) return paths;
  const deduped = [trimmed, ...paths.filter((p) => p.trim() !== trimmed)];
  return deduped.slice(0, MAX_RECENT_MAPPINGS);
}

/** 从最近列表中移除指定 Mapping 路径。 */
export function removeRecentMappingPath(paths: string[], target: string): string[] {
  const trimmed = target.trim();
  return paths.filter((p) => p.trim() !== trimmed);
}

/**
 * 提取 Mapping 文件的展示标签（文件名 + 上级目录名），
 * 便于在多份同名 `mapping.txt` 之间快速区分版本或构建风味。
 */
export function formatMappingDisplayLabel(fullPath: string): {
  fileName: string;
  parentDir: string;
} {
  const cleaned = fullPath.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return { fileName: "", parentDir: "" };
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  if (parts.length === 0) return { fileName: cleaned, parentDir: "" };
  const fileName = parts[parts.length - 1];
  const parentDir = parts.length >= 2 ? parts[parts.length - 2] : "";
  return { fileName, parentDir };
}
