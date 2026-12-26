//! 窗格日志折叠规则编译、匹配与签名计算子模块。

use super::*;

/// 已编译的日志折叠匹配规则类型。
pub(in crate::session) enum CompiledFoldKind {
    /// 按精确 Tag 匹配（内部存储为小写形式以实现大小写不敏感比对）。
    Tag(String),
    /// 按消息体子串包含匹配（内部存储为小写形式）。
    Contains(String),
    /// 按大小写不敏感的正则表达式同时匹配 Tag 或消息体。
    Regex(regex::Regex),
}

/// 单条已编译的折叠规则及其在界面上展示的折叠标签文本。
pub(crate) struct CompiledFoldRule {
    label: String,
    kind: CompiledFoldKind,
}

/// 将前端传入的折叠规则列表编译为可快速匹配的内部规则结构（自动按规范键去重）。
///
/// 会跳过未启用或模式为空的规则；对 `tag`/`message_contains` 按 ASCII 小写去重、
/// 对 `regex` 按原文去重（保留 `\d`/`\D` 等大小写语义）；无效正则也会被静默忽略。
pub(in crate::session) fn compile_fold_rules(rules: &[FoldRuleInput]) -> Vec<CompiledFoldRule> {
    let mut out = Vec::new();
    let mut seen: std::collections::HashSet<(u8, String)> = std::collections::HashSet::new();
    for r in rules {
        if !r.enabled || r.pattern.trim().is_empty() {
            continue;
        }
        let pat = r.pattern.trim();
        match r.kind.as_str() {
            "tag" => {
                let canon = pat.to_ascii_lowercase();
                if !seen.insert((0, canon.clone())) {
                    continue;
                }
                out.push(CompiledFoldRule {
                    label: format!("Tag: {pat}"),
                    kind: CompiledFoldKind::Tag(canon),
                });
            }
            "message_contains" => {
                let canon = pat.to_lowercase();
                if !seen.insert((1, canon.clone())) {
                    continue;
                }
                out.push(CompiledFoldRule {
                    label: format!("Contains: {pat}"),
                    kind: CompiledFoldKind::Contains(canon),
                });
            }
            "regex" => {
                if !seen.insert((2, pat.to_string())) {
                    continue;
                }
                if let Ok(re) = RegexBuilder::new(pat)
                    .case_insensitive(true)
                    .size_limit(2 * 1024 * 1024)
                    .build()
                {
                    out.push(CompiledFoldRule {
                        label: format!("Regex: {pat}"),
                        kind: CompiledFoldKind::Regex(re),
                    });
                }
            }
            _ => {}
        }
    }
    out
}

/// 判断单条日志是否命中已编译的折叠规则，命中时返回首条匹配规则的展示标签。
///
/// 仅对普通日志条目（`EntryType::Log`）生效，系统分隔行等非日志条目不参与折叠。
pub(in crate::session) fn match_fold_rule<'a>(
    entry: &LogEntry,
    compiled: &'a [CompiledFoldRule],
) -> Option<&'a str> {
    if entry.entry_type != EntryType::Log {
        return None;
    }
    for r in compiled {
        let hit = match &r.kind {
            CompiledFoldKind::Tag(t) => entry.tag.eq_ignore_ascii_case(t),
            CompiledFoldKind::Contains(c) => crate::query::contains_ignore_case(&entry.message, c),
            CompiledFoldKind::Regex(re) => re.is_match(&entry.message) || re.is_match(&entry.tag),
        };
        if hit {
            return Some(r.label.as_str());
        }
    }
    None
}

/// 计算折叠规则与展开集合的稳定哈希签名（仅排序已展开 ID，避免无谓规则克隆）。
pub(super) fn compute_fold_sig(
    fold_rules: Option<&[FoldRuleInput]>,
    expanded_fold_ids: Option<&[u64]>,
) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    if let Some(rules) = fold_rules {
        for r in rules {
            r.id.hash(&mut hasher);
            r.kind.hash(&mut hasher);
            r.pattern.hash(&mut hasher);
            r.enabled.hash(&mut hasher);
        }
    }
    if let Some(exp) = expanded_fold_ids {
        let mut sorted = exp.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        sorted.hash(&mut hasher);
    }
    hasher.finish()
}
