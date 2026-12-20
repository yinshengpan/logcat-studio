/**
 * @file 日志折叠规则去重与合并工具模块
 * 与 Rust 后端 `compile_fold_rules` 保持一致的归一化口径：
 * - `tag` 与 `message_contains` 按去除首尾空白后的小写字符串去重；
 * - `regex` 按去除首尾空白后的原文去重（保留 `\d` / `\D` 等大小写敏感语义）。
 */
import type { FoldRule } from "../types";

/** 计算折叠规则用于去重判定的规范键。 */
export function foldRuleDedupKey(rule: Pick<FoldRule, "kind" | "pattern">): string {
  const trimmed = rule.pattern.trim();
  if (rule.kind === "regex") {
    return `regex:${trimmed}`;
  }
  return `${rule.kind}:${trimmed.toLowerCase()}`;
}

/**
 * 对折叠规则列表执行保序去重：
 * - 丢弃空白 pattern，统一 trim；
 * - 若后续重复规则为 `enabled: true` 而先前保留项为 `enabled: false`，则自动提升为启用态。
 */
export function dedupeFoldRules(rules: FoldRule[]): FoldRule[] {
  const out: FoldRule[] = [];
  const indexByKey = new Map<string, number>();

  for (const rule of rules) {
    const pattern = rule.pattern.trim();
    if (!pattern) continue;
    const key = foldRuleDedupKey({ kind: rule.kind, pattern });
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      if (rule.enabled && !out[existingIdx].enabled) {
        out[existingIdx] = { ...out[existingIdx], enabled: true };
      }
      continue;
    }
    indexByKey.set(key, out.length);
    out.push({ ...rule, pattern });
  }

  return out;
}

/** 插入折叠规则的去重结果状态。 */
export type UpsertFoldRuleStatus = "added" | "enabled" | "exists";

/**
 * 尝试向规则列表新增一条折叠规则：
 * - 已存在且已启用 → 返回 `exists`（不重复追加）；
 * - 已存在但处于禁用态，且新规则为启用态 → 原位重新启用并返回 `enabled`；
 * - 不存在 → 追加 trim 后的新规则并返回 `added`。
 */
export function upsertFoldRule(
  rules: FoldRule[],
  incoming: FoldRule
): { rules: FoldRule[]; status: UpsertFoldRuleStatus } {
  const pattern = incoming.pattern.trim();
  if (!pattern) {
    return { rules, status: "exists" };
  }
  const key = foldRuleDedupKey({ kind: incoming.kind, pattern });
  const existingIdx = rules.findIndex(
    (r) => foldRuleDedupKey(r) === key
  );

  if (existingIdx >= 0) {
    const existing = rules[existingIdx];
    if (incoming.enabled && !existing.enabled) {
      const next = rules.map((r, idx) =>
        idx === existingIdx ? { ...r, pattern: r.pattern.trim(), enabled: true } : r
      );
      return { rules: next, status: "enabled" };
    }
    return { rules, status: "exists" };
  }

  return {
    rules: [...rules, { ...incoming, pattern }],
    status: "added",
  };
}
