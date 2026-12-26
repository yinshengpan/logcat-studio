/**
 * @file 包名别名管理辅助工具模块
 * 提供 `package:mine` 别名合并与项目根目录自动探测去重判断能力。
 */

import { PackageAliases } from "../types";
import { STORAGE_KEYS } from "./storageKeys";

/** 禁止作为包名别名键的 JS 原型保留名，防止原型污染或访问到函数对象导致运行时崩溃 */
export const FORBIDDEN_ALIAS_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

/** 校验别名键名是否合法（仅允许字母、数字、下划线、连字符且非原型保留键） */
export function isValidAliasName(name: string): boolean {
  return /^[a-zA-Z0-9_-]+$/.test(name) && !FORBIDDEN_ALIAS_KEYS.has(name);
}

/** 在 localStorage 中记录上次已执行过自动探测的项目根目录路径 */
export const MINE_ROOT_STORAGE_KEY = STORAGE_KEYS.MINE_ROOT;

/**
 * 将自动探测到的 applicationId 列表合并到 `mine` 别名中，保留用户已有配置并去重。
 * @param prev 合并前的包名别名映射对象
 * @param ids 从项目配置中探测到的应用包名列表
 * @returns 更新后的别名映射对象（若无新增探测结果则直接返回原引用）
 */
export function mergeMineAlias(prev: PackageAliases, ids: string[]): PackageAliases {
  if (ids.length === 0) return prev;
  return {
    ...prev,
    mine: Array.from(new Set([...(prev.mine ?? []), ...ids])),
  };
}

/**
 * 判断当前项目根目录是否需要执行 `mine` 包名自动探测。
 * 仅在每个项目根目录首次配置或路径变更时运行，防止用户手动删除 `mine` 条目后每次启动又被重新添加。
 * @param projectRoot 当前设置的项目根目录路径
 * @param lastDetectedRoot 上一次已完成探测并缓存的根目录路径
 * @returns 是否应当触发自动探测
 */
export function shouldDetectMine(projectRoot: string, lastDetectedRoot: string | null): boolean {
  return projectRoot.trim() !== "" && lastDetectedRoot !== projectRoot;
}
