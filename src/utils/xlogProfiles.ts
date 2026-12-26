/**
 * @file Xlog App 私钥配置校验、脱敏与旧版 localStorage 一次性安全迁移工具模块。
 * 新版私钥仅保存在 Rust 受保护凭据库（应用私有目录 `0600` + `Zeroizing`），前端绝不再向 `localStorage` 写入明文私钥。
 */

import type { LegacyXlogAppProfile, XlogAppProfile } from "../types";
import { STORAGE_KEYS } from "./storageKeys";

export const XLOG_PROFILES_STORAGE_KEY = STORAGE_KEYS.XLOG_PROFILES;
export const XLOG_LAST_APP_STORAGE_KEY = STORAGE_KEYS.XLOG_LAST_APP;
export const XLOG_NO_KEY_ID = "__plain__";

export type XlogProfileValidationError =
  | "empty_name"
  | "duplicate_name"
  | "empty_key"
  | "invalid_key_format";

/**
 * 校验 Xlog App 配置输入：
 * - App 名称不能为空且不区分大小写不可重复；
 * - 新增时私钥必填且为 64 位 Hex 字符串；
 * - 编辑已有项（`editingId !== null`）时，私钥允许留空（保留后端已存私钥），若填写则须为 64 位 Hex。
 */
export function validateXlogProfileInput(
  name: string,
  privateKey: string,
  existingProfiles: Pick<XlogAppProfile, "id" | "name">[] = [],
  editingId: string | null = null
): XlogProfileValidationError | null {
  const trimmedName = name.trim();
  if (!trimmedName) return "empty_name";
  const lower = trimmedName.toLowerCase();
  if (
    existingProfiles.some(
      (p) => p.id !== editingId && p.name.trim().toLowerCase() === lower
    )
  ) {
    return "duplicate_name";
  }
  const trimmedKey = privateKey.trim();
  if (!trimmedKey) {
    return editingId ? null : "empty_key";
  }
  if (!/^[0-9a-fA-F]{64}$/.test(trimmedKey)) return "invalid_key_format";
  return null;
}

/**
 * 生成脱敏私钥预览字符串（仅保留首尾片段，避免在列表中暴露完整私钥）。
 */
export function maskPrivateKey(key: string): string {
  const k = key.trim();
  if (k.length <= 12) return "••••••••";
  return `${k.slice(0, 6)}••••••${k.slice(-6)}`;
}

/**
 * 读取历史遗留在 `localStorage` 中的明文 Xlog Profile（仅用于一次性迁移）。
 */
export function extractLegacyXlogProfiles(): LegacyXlogAppProfile[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(XLOG_PROFILES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is LegacyXlogAppProfile =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as Record<string, unknown>).id === "string" &&
        ((item as Record<string, unknown>).id as string).trim().length > 0 &&
        typeof (item as Record<string, unknown>).name === "string" &&
        ((item as Record<string, unknown>).name as string).trim().length > 0 &&
        typeof (item as Record<string, unknown>).privateKey === "string" &&
        ((item as Record<string, unknown>).privateKey as string).trim().length > 0
    );
  } catch {
    return [];
  }
}

/**
 * 彻底擦除 `localStorage` 中遗留的明文 Xlog Profile 键。
 */
export function clearLegacyXlogProfiles(): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(XLOG_PROFILES_STORAGE_KEY);
  } catch {
    // 忽略受限存储异常
  }
}

let inflightLoadProfilesPromise: Promise<XlogAppProfile[]> | null = null;

/**
 * 启动期无感加载并自动迁移旧版 `localStorage` 明文私钥（内置单飞去重，兼容 React 19 StrictMode 双挂载）：
 * - 若检测到旧版含明文 `privateKey` 的条目，先调用 `migrate` 落入受保护后端凭据库，成功后立即擦除 `localStorage` 明文；
 * - 若不存在遗留数据（或仅剩损坏残渣），直接清理残留键并调用 `list` 读取受保护摘要。
 */
export function loadAndMigrateXlogProfiles(
  migrate: (legacy: LegacyXlogAppProfile[]) => Promise<XlogAppProfile[]>,
  list: () => Promise<XlogAppProfile[]>
): Promise<XlogAppProfile[]> {
  if (inflightLoadProfilesPromise) {
    return inflightLoadProfilesPromise;
  }
  const run = (async () => {
    const legacy = extractLegacyXlogProfiles();
    if (legacy.length > 0) {
      const migrated = await migrate(legacy);
      clearLegacyXlogProfiles();
      return migrated;
    }
    try {
      if (
        typeof localStorage !== "undefined" &&
        localStorage.getItem(XLOG_PROFILES_STORAGE_KEY) !== null
      ) {
        clearLegacyXlogProfiles();
      }
    } catch {
      // ignore
    }
    return list();
  })().finally(() => {
    inflightLoadProfilesPromise = null;
  });
  inflightLoadProfilesPromise = run;
  return run;
}
