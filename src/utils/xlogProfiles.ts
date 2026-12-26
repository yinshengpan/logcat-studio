/**
 * @file Xlog App 私钥配置本地持久化与校验工具模块。
 * 刻意与工作区配置 JSON 导出隔离，防止生产私钥随团队共享配置意外泄露。
 */

import { XlogAppProfile } from "../types";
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
 * 校验 Xlog App 配置输入：App 名称与私钥均不能为空、名称不区分大小写不可重复，且私钥必须是 64 位 Hex 字符串。
 */
export function validateXlogProfileInput(
  name: string,
  privateKey: string,
  existingProfiles: XlogAppProfile[] = [],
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
  if (!trimmedKey) return "empty_key";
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
 * 从 localStorage 读取已保存的 Xlog App 配置列表，自动过滤掉缺失名称或私钥的损坏记录。
 */
export function loadXlogProfiles(): XlogAppProfile[] {
  try {
    const raw = localStorage.getItem(XLOG_PROFILES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is XlogAppProfile =>
        typeof item === "object" &&
        item !== null &&
        typeof item.id === "string" &&
        item.id.trim().length > 0 &&
        typeof item.name === "string" &&
        item.name.trim().length > 0 &&
        typeof item.privateKey === "string" &&
        item.privateKey.trim().length > 0
    );
  } catch {
    return [];
  }
}

/**
 * 将 Xlog App 配置列表写入独立 localStorage 键（过滤掉任何私钥为空的项）。
 */
export function saveXlogProfiles(profiles: XlogAppProfile[]): void {
  try {
    const valid = profiles.filter(
      (p) => p.name.trim().length > 0 && p.privateKey.trim().length > 0
    );
    localStorage.setItem(XLOG_PROFILES_STORAGE_KEY, JSON.stringify(valid));
  } catch {
    // 忽略本地存储写入配额等异常
  }
}
