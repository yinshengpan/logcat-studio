/**
 * @file 筛选历史与收藏记录管理纯函数模块。
 * 负责查询名称提取、可记录性校验、按查询表达式去重归一化、收藏全量保留、
 * 最近筛选上限裁剪（默认 20 条）以及配置导入时的收藏合并。
 */
import type { FilterHistoryItem } from "../types";

/** 最近筛选历史（非收藏项）保留上限。 */
export const MAX_RECENT_FILTER_HISTORY = 20;

/** 末尾为尚未填值的筛选键前缀（例如 `tag:`、`-package:`、`tag~:`）。 */
const TRAILING_EMPTY_KEY_RE =
  /(?:^|[\s(|&])-?(?:package|pkg|tag|level|message|msg|line|process|proc|age|from|to|is|pid|tid|buffer|buf|name)[=~]?:$/i;

/** 末尾为悬空的逻辑运算符、单独负号或左括号。 */
const TRAILING_DANGLING_OP_RE = /(?:^|\s)(?:[&|-]|\()$/;

/**
 * 从查询表达式中提取 `name:xxx` 或 `name:"xxx"` 指定的展示名称。
 */
export function extractQueryName(query: string): string | undefined {
  const match = query.match(/name:(?:"([^"]+)"|(\S+))/i);
  return match ? match[1] || match[2] : undefined;
}

/**
 * 判断查询文本中未转义的双引号是否成对闭合。
 */
function hasBalancedQuotes(text: string): boolean {
  let quoteCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === '"') {
      quoteCount += 1;
    }
  }
  return quoteCount % 2 === 0;
}

/**
 * 判断查询表达式是否适合自动写入筛选历史：
 * - 拒绝空串、存在语法错误（如非法正则）的表达式；
 * - 拒绝尚未输入完的筛选键前缀、悬空运算符及未闭合引号。
 */
export function isRecordableFilterQuery(query: string, queryError?: string | null): boolean {
  if (queryError) return false;
  const trimmed = query.trim();
  if (!trimmed) return false;
  if (TRAILING_EMPTY_KEY_RE.test(trimmed)) return false;
  if (TRAILING_DANGLING_OP_RE.test(trimmed)) return false;
  if (!hasBalancedQuotes(trimmed)) return false;
  return true;
}

function toSafeTimestamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * 对筛选历史列表执行去重、排序与裁剪：
 * - 按 `query.trim()` 全局去重：合并 `starred`（任一为收藏即保留收藏）、取最大 `lastUsedAt`、优先保留较新项的 `name`；
 * - 保证输出中每条记录的 `id` 非空且唯一；
 * - 全量保留所有 `starred` 收藏项（按最近使用时间倒序）；
 * - 非收藏的最近筛选按最近使用时间倒序，仅保留前 `maxRecent` 条（默认 20 条）。
 */
export function normalizeFilterHistory(
  items: readonly FilterHistoryItem[] | undefined | null,
  maxRecent: number = MAX_RECENT_FILTER_HISTORY
): FilterHistoryItem[] {
  if (!Array.isArray(items) || items.length === 0) return [];

  const deduped = new Map<string, FilterHistoryItem>();
  const usedIds = new Set<string>();
  let fallbackSeq = 0;

  for (const raw of items) {
    if (!raw || typeof raw !== "object" || typeof raw.query !== "string") continue;
    const trimmed = raw.query.trim();
    if (!trimmed) continue;

    const ts = toSafeTimestamp(raw.lastUsedAt);
    const rawName =
      typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : undefined;
    const rawStarred = Boolean(raw.starred);
    const existing = deduped.get(trimmed);

    if (existing) {
      const existingTs = toSafeTimestamp(existing.lastUsedAt);
      const isNewer = ts >= existingTs;
      const mergedName = isNewer
        ? rawName ?? existing.name ?? extractQueryName(trimmed)
        : existing.name ?? rawName ?? extractQueryName(trimmed);
      deduped.set(trimmed, {
        ...existing,
        query: trimmed,
        name: mergedName,
        starred: existing.starred || rawStarred,
        lastUsedAt: Math.max(existingTs, ts),
      });
      continue;
    }

    let safeId = typeof raw.id === "string" ? raw.id.trim() : "";
    while (!safeId || usedIds.has(safeId)) {
      safeId = `hist_norm_${ts}_${fallbackSeq++}`;
    }
    usedIds.add(safeId);

    deduped.set(trimmed, {
      id: safeId,
      query: trimmed,
      name: rawName ?? extractQueryName(trimmed),
      starred: rawStarred,
      lastUsedAt: ts,
    });
  }

  const all = Array.from(deduped.values());
  const byLastUsedDesc = (a: FilterHistoryItem, b: FilterHistoryItem) =>
    toSafeTimestamp(b.lastUsedAt) - toSafeTimestamp(a.lastUsedAt);

  const starred = all.filter((item) => item.starred).sort(byLastUsedDesc);
  const limit = Number.isFinite(maxRecent) ? Math.max(0, Math.floor(maxRecent)) : MAX_RECENT_FILTER_HISTORY;
  const recent = all.filter((item) => !item.starred).sort(byLastUsedDesc).slice(0, limit);

  return [...starred, ...recent];
}

/** upsertFilterHistory 的入参选项。 */
export interface UpsertFilterHistoryOptions {
  /** 待写入的原始查询文本。 */
  query: string;
  /** 是否切换目标记录的收藏星标状态。 */
  toggleStar?: boolean;
  /** 记录时间戳（毫秒），默认取 `Date.now()`。 */
  now?: number;
  /** 新增记录时用于生成唯一 ID 的工厂函数。 */
  createId: () => string;
  /** 最近筛选（非收藏）保留上限，默认 `MAX_RECENT_FILTER_HISTORY` (20)。 */
  maxRecent?: number;
}

/**
 * 写入或更新一条筛选记录：
 * - 空串直接返回原引用（避免无效重渲染）；
 * - 已存在同表达式时原位刷新 `lastUsedAt` / `name`（以及按需翻转 `starred`），不产生重复条目；
 * - 最终通过 `normalizeFilterHistory` 确保全量保留收藏且最近筛选不超过上限。
 */
export function upsertFilterHistory(
  prev: readonly FilterHistoryItem[],
  options: UpsertFilterHistoryOptions
): FilterHistoryItem[] {
  const trimmed = options.query.trim();
  if (!trimmed) return prev as FilterHistoryItem[];

  const now = options.now ?? Date.now();
  const extractedName = extractQueryName(trimmed);
  const existing = prev.find((h) => h.query.trim() === trimmed);

  const next = existing
    ? prev.map((h) =>
        h.id === existing.id
          ? {
              ...h,
              query: trimmed,
              name: extractedName ?? h.name,
              starred: options.toggleStar ? !h.starred : h.starred,
              lastUsedAt: now,
            }
          : h
      )
    : [
        {
          id: options.createId(),
          query: trimmed,
          name: extractedName,
          starred: Boolean(options.toggleStar),
          lastUsedAt: now,
        },
        ...prev,
      ];

  return normalizeFilterHistory(next, options.maxRecent);
}

/**
 * 按 ID 切换指定筛选记录的收藏状态。
 * 取消收藏时同步刷新 `lastUsedAt` 为当前时间，避免较早的收藏在已有 20 条更新记录时被立即静默挤出。
 */
export function toggleStarFilterHistory(
  prev: readonly FilterHistoryItem[],
  id: string,
  now: number = Date.now(),
  maxRecent: number = MAX_RECENT_FILTER_HISTORY
): FilterHistoryItem[] {
  const next = prev.map((h) => {
    if (h.id !== id) return h;
    const nextStarred = !h.starred;
    return {
      ...h,
      starred: nextStarred,
      lastUsedAt: nextStarred ? h.lastUsedAt : now,
    };
  });
  return normalizeFilterHistory(next, maxRecent);
}

/**
 * 将导入配置中的收藏项合并入现有历史列表：
 * - 按 `query.trim()` 去重并提升为收藏状态；
 * - 为新项分配不与现有记录冲突的 ID；
 * - 全量保留所有收藏，并将非收藏最近记录裁剪至上限。
 */
export function mergeImportedFavorites(
  prev: readonly FilterHistoryItem[],
  favorites: readonly FilterHistoryItem[],
  now: number = Date.now(),
  maxRecent: number = MAX_RECENT_FILTER_HISTORY
): FilterHistoryItem[] {
  if (!Array.isArray(favorites) || favorites.length === 0) {
    return normalizeFilterHistory(prev, maxRecent);
  }

  const map = new Map<string, FilterHistoryItem>();
  const usedIds = new Set<string>();

  for (const item of prev) {
    if (!item || typeof item.query !== "string") continue;
    const trimmed = item.query.trim();
    if (!trimmed) continue;
    usedIds.add(item.id);
    map.set(trimmed, { ...item, query: trimmed });
  }

  let seq = 0;
  for (const fav of favorites) {
    if (!fav || typeof fav.query !== "string") continue;
    const trimmed = fav.query.trim();
    if (!trimmed) continue;
    const existing = map.get(trimmed);
    if (existing) {
      map.set(trimmed, {
        ...existing,
        starred: existing.starred || Boolean(fav.starred),
        name: existing.name ?? fav.name ?? extractQueryName(trimmed),
        lastUsedAt: Math.max(toSafeTimestamp(existing.lastUsedAt), toSafeTimestamp(fav.lastUsedAt)),
      });
      continue;
    }
    let safeId = typeof fav.id === "string" ? fav.id.trim() : "";
    while (!safeId || usedIds.has(safeId)) {
      safeId = `fav_${now}_${seq++}`;
    }
    usedIds.add(safeId);
    map.set(trimmed, {
      ...fav,
      id: safeId,
      query: trimmed,
      starred: Boolean(fav.starred),
    });
  }

  return normalizeFilterHistory(Array.from(map.values()), maxRecent);
}
