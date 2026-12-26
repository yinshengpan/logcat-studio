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

const RUST_ALLOWED_ESCAPES = new Set([
  "a",
  "f",
  "t",
  "n",
  "r",
  "v",
  "x",
  "u",
  "U",
  "d",
  "D",
  "s",
  "S",
  "w",
  "W",
  "b",
  "B",
  "A",
  "z",
  "p",
  "P",
]);

/** 折叠规则正则与 Rust `regex` crate 的兼容性校验结果。 */
export type RustFoldRegexValidation =
  | { ok: true }
  | { ok: false; kind: "unsupported" | "syntax"; detail?: string };

/**
 * 校验折叠规则正则是否可由后端 Rust `regex` crate 正确编译：
 * - 拦截环视（`(?=`, `(?!`, `(?<=`, `(?<!`）、数字/命名反向引用（`\1`–`\9`, `\k<name>`）、
 *   `\c` 控制转义、JS 空字符类 `[]` / `[^]` 以及字符类外非 Rust 合法字母转义；
 * - 将 Rust 合法内联/作用域标志（`(?i)`、`(?-i)`、`(?i:...)`）、命名捕获 `(?P<name>...)` 与
 *   `\A`/`\z` 归一化后交给 `new RegExp` 验证括号与量词平衡，避免误拒合法 Rust 语法。
 */
export function validateRustFoldRegex(pattern: string): RustFoldRegexValidation {
  let inCharClass = false;
  let normalized = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      if (i + 1 >= pattern.length) {
        normalized += ch;
        continue;
      }
      const next = pattern[i + 1];
      if (!inCharClass) {
        if (next >= "1" && next <= "9") return { ok: false, kind: "unsupported" };
        if (next === "k" && pattern[i + 2] === "<") return { ok: false, kind: "unsupported" };
        if (next === "c") return { ok: false, kind: "unsupported" };
        if (/[A-Za-z]/.test(next) && !RUST_ALLOWED_ESCAPES.has(next)) {
          return { ok: false, kind: "unsupported" };
        }
        if (next === "A") {
          normalized += "^";
          i += 1;
          continue;
        }
        if (next === "z") {
          normalized += "$";
          i += 1;
          continue;
        }
      }
      normalized += ch + next;
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      normalized += ch;
      continue;
    }
    if (ch === "[") {
      // JS 视 [] / [^] 为空字符类，但 Rust 将首 ] 视作字面量从而报 unclosed character class
      if (pattern[i + 1] === "]") return { ok: false, kind: "unsupported" };
      if (pattern[i + 1] === "^" && pattern[i + 2] === "]") {
        return { ok: false, kind: "unsupported" };
      }
      inCharClass = true;
      normalized += ch;
      continue;
    }
    if (ch === "(" && pattern[i + 1] === "?") {
      const p2 = pattern[i + 2];
      const p3 = pattern[i + 3];
      if (p2 === "=" || p2 === "!" || (p2 === "<" && (p3 === "=" || p3 === "!"))) {
        return { ok: false, kind: "unsupported" };
      }
      if (p2 === "P" && p3 === "<") {
        normalized += "(?<";
        i += 3;
        continue;
      }
      const rest = pattern.slice(i + 2);
      const inlineFlagMatch = rest.match(/^([imsxUu-]+)\)/);
      if (inlineFlagMatch) {
        normalized += "(?:)";
        i += 2 + inlineFlagMatch[0].length - 1;
        continue;
      }
      const scopedFlagMatch = rest.match(/^([imsxUu-]+):/);
      if (scopedFlagMatch) {
        normalized += "(?:";
        i += 2 + scopedFlagMatch[0].length - 1;
        continue;
      }
    }
    normalized += ch;
  }

  try {
    new RegExp(normalized);
    return { ok: true };
  } catch (e) {
    return { ok: false, kind: "syntax", detail: String(e) };
  }
}
