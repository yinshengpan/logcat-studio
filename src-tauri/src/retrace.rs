//! R8 / ProGuard `mapping.txt` 映射文件解析与混淆堆栈还原（Retrace）模块。

use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;

/// 匹配 Java/Kotlin 标准堆栈帧行（如 `\tat a.a.b(SourceFile:2)`）的正则，捕获缩进前缀、类名、方法名、括号内位置及行尾后缀。
static FRAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(\s*at\s+)([\w.$]+)\.([\w$<>]+)\(([^)]*)\)(.*)$").expect("valid frame regex")
});

/// 匹配全限定类名（至少包含一个点号分隔符）的正则，用于在非堆栈行中替换残留的混淆类名。
static TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+").expect("valid token regex")
});

/// 单条方法映射条目，描述混淆后的行号区间到原始类、方法名及原始行号区间的对应关系。
#[derive(Debug, Clone)]
struct MethodMapping {
    /// 混淆后字节码行号范围起止（无行号信息时为 `None`）
    start: Option<u32>,
    end: Option<u32>,
    /// 内联方法来源的原始类名（若方法归属于当前外层类则为 `None`）
    orig_class: Option<String>,
    /// 原始方法名
    orig_name: String,
    /// 原始源码行号范围起止
    orig_start: Option<u32>,
    orig_end: Option<u32>,
}

/// 单个混淆类的映射信息，包括原始类名、R8 注释中的源文件名以及按混淆方法名分组的映射列表。
#[derive(Debug, Default, Clone)]
struct ClassMapping {
    original: String,
    source_file: Option<String>,
    methods: HashMap<String, Vec<MethodMapping>>,
}

/// 已解析的完整 R8 / ProGuard 符号映射表。
#[derive(Debug, Default)]
pub struct Mapping {
    /// 混淆类名 -> 类映射详情
    classes: HashMap<String, ClassMapping>,
    /// 原始类名 -> 混淆类名反向索引（用于回查内联帧所在类的 `sourceFile` 元数据）
    by_original: HashMap<String, String>,
    /// 解析到的方法映射总条数
    method_count: usize,
}

impl Mapping {
    /// 返回映射表中包含的类数量。
    pub fn class_count(&self) -> usize {
        self.classes.len()
    }

    /// 返回映射表中解析到的方法映射条目总数。
    pub fn method_count(&self) -> usize {
        self.method_count
    }

    /// 逐行还原 `text` 中的混淆堆栈与类名：标准堆栈帧会还原为原始类名、方法名与源码行号（支持内联帧展开），
    /// 其余普通文本行则替换其中出现的已映射混淆类名。
    pub fn retrace(&self, text: &str) -> String {
        let mut out = String::with_capacity(text.len() + 256);
        for (i, line) in text.split('\n').enumerate() {
            if i > 0 {
                out.push('\n');
            }
            out.push_str(&self.retrace_line(line));
        }
        out
    }

    /// 还原单行文本：若匹配堆栈帧格式且所属类存在映射，则展开还原所有对应堆栈帧；否则仅替换行内混淆类名。
    fn retrace_line(&self, line: &str) -> String {
        let trimmed_end = line.trim_end_matches('\r');
        if let Some(caps) = FRAME_RE.captures(trimmed_end) {
            let prefix = &caps[1];
            let class = &caps[2];
            let method = &caps[3];
            let location = &caps[4];
            let suffix = &caps[5];
            if let Some(cm) = self.classes.get(class) {
                let line_no = location
                    .rsplit_once(':')
                    .and_then(|(_, n)| n.trim().parse::<u32>().ok());
                let frames = self.resolve_frames(cm, method, line_no);
                let rendered: Vec<String> = frames
                    .into_iter()
                    .map(|(cls, name, ln)| {
                        let file = self.source_file_for(&cls);
                        match ln {
                            Some(n) => format!("{prefix}{cls}.{name}({file}:{n}){suffix}"),
                            None => format!("{prefix}{cls}.{name}({file}){suffix}"),
                        }
                    })
                    .collect();
                return rendered.join("\n");
            }
            return self.replace_class_tokens(trimmed_end);
        }
        self.replace_class_tokens(trimmed_end)
    }

    /// 根据混淆类映射、混淆方法名及可选行号解析还原后的 `(原始类名, 原始方法名, 原始行号)` 帧列表。
    /// 注意点：若存在多个内联帧共享同一混淆行号区间，会按 mapping 中的顺序展开返回多个帧。
    fn resolve_frames(
        &self,
        cm: &ClassMapping,
        method: &str,
        line_no: Option<u32>,
    ) -> Vec<(String, String, Option<u32>)> {
        let Some(methods) = cm.methods.get(method) else {
            return vec![(cm.original.clone(), method.to_string(), line_no)];
        };

        let mut picked: Vec<&MethodMapping> = Vec::new();
        // 1. 优先按混淆行号精准落入 `[start, end]` 区间匹配（R8 内联栈依赖行号区分多条候选）
        if let Some(l) = line_no {
            picked = methods
                .iter()
                .filter(|m| matches!((m.start, m.end), (Some(s), Some(e)) if l >= s && l <= e))
                .collect();
        }
        // 2. 若未命中行号区间（或堆栈本身无行号），回退到无行号限定的通用方法映射
        if picked.is_empty() {
            picked = methods.iter().filter(|m| m.start.is_none()).collect();
        }
        if picked.is_empty() {
            if let Some(first) = methods.first() {
                // 行号未知或超出范围：回退采用首条候选的方法名但不强行改写行号，避免误导定位
                return vec![(
                    first.orig_class.clone().unwrap_or_else(|| cm.original.clone()),
                    first.orig_name.clone(),
                    line_no,
                )];
            }
            return vec![(cm.original.clone(), method.to_string(), line_no)];
        }

        picked
            .into_iter()
            .map(|m| {
                let cls = m.orig_class.clone().unwrap_or_else(|| cm.original.clone());
                // 根据混淆行号相对起点的偏移量推算原始源码行号；若映射仅提供单点行号 orig_start（无 orig_end）则直接固定到 orig_start
                let mapped_line = match (line_no, m.start, m.orig_start, m.orig_end) {
                    (Some(_), _, Some(os), Some(oe)) if os == oe => Some(os),
                    (Some(l), Some(s), Some(os), Some(oe)) => Some(os.saturating_add(l.saturating_sub(s)).min(oe)),
                    (_, _, Some(os), None) => Some(os),
                    (l, _, _, _) => l,
                };
                (cls, m.orig_name.clone(), mapped_line)
            })
            .collect()
    }

    /// 查找原始类对应的源文件名：优先读取 R8 mapping 注释中的 `sourceFile`（兼容 `.kt` 等文件），
    /// 缺失时按外部类名推导 `{OuterClass}.java`。
    fn source_file_for(&self, original_class: &str) -> String {
        if let Some(obf) = self.by_original.get(original_class)
            && let Some(file) = self.classes.get(obf).and_then(|c| c.source_file.clone()) {
                return file;
            }
        // 内部类（Foo$Bar）与外部类位于同一源文件，剥离 `$` 后缀取外部类简单名
        let outer = original_class
            .rsplit('.')
            .next()
            .unwrap_or(original_class)
            .split('$')
            .next()
            .unwrap_or(original_class);
        format!("{outer}.java")
    }

    /// 扫描普通文本行中的全限定标识符，将已知的混淆类名替换为原始类名。
    fn replace_class_tokens(&self, line: &str) -> String {
        TOKEN_RE
            .replace_all(line, |caps: &regex::Captures| {
                let tok = &caps[0];
                match self.classes.get(tok) {
                    Some(cm) => cm.original.clone(),
                    None => tok.to_string(),
                }
            })
            .into_owned()
    }
}

/// 解析 R8 / ProGuard `mapping.txt` 完整文本内容，构建可查询的 `Mapping` 索引结构。
/// 参数 `text` 为 mapping 文件全文本；返回构建完成的 `Mapping` 实例。
pub fn parse_mapping(text: &str) -> Mapping {
    let mut mapping = Mapping::default();
    let mut current: Option<(String, ClassMapping)> = None;

    // 遇到新类定义或文件结束时，将正在累积的当前类提交到总映射表及反向索引中
    let flush = |mapping: &mut Mapping, cur: Option<(String, ClassMapping)>| {
        if let Some((obf, cm)) = cur {
            mapping.by_original.insert(cm.original.clone(), obf.clone());
            mapping.classes.insert(obf, cm);
        }
    };

    for raw in text.lines() {
        let line = raw.trim_end();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('#') {
            // R8 会在类声明下方用 `# {"id":"sourceFile","fileName":"..."}` 附带真实源文件名
            if let Some((_, cm)) = current.as_mut()
                && let Some(f) = extract_source_file(line) {
                    cm.source_file = Some(f);
                }
            continue;
        }
        // 非空白缩进行表示顶层类映射声明：`original.Class -> obf.a:`
        if !line.starts_with(char::is_whitespace) {
            flush(&mut mapping, current.take());
            if let Some(body) = line.strip_suffix(':')
                && let Some((orig, obf)) = body.split_once(" -> ") {
                    current = Some((
                        obf.trim().to_string(),
                        ClassMapping {
                            original: orig.trim().to_string(),
                            ..Default::default()
                        },
                    ));
                }
            continue;
        }
        // 缩进行属于当前类的成员（字段或方法）映射
        if let Some((_, cm)) = current.as_mut()
            && let Some((obf_name, mm)) = parse_method_line(line.trim()) {
                mapping.method_count += 1;
                cm.methods.entry(obf_name).or_default().push(mm);
            }
    }
    flush(&mut mapping, current.take());
    mapping
}

/// 从 R8 元数据注释行 `# {"id":"sourceFile","fileName":"Foo.kt"}` 中轻量提取 `fileName` 值。
/// 使用字符串扫描而非反序列化整行 JSON，以减少超大 mapping 文件的解析开销。
fn extract_source_file(line: &str) -> Option<String> {
    if !line.contains("\"sourceFile\"") {
        return None;
    }
    let idx = line.find("\"fileName\"")?;
    let rest = &line[idx + "\"fileName\"".len()..];
    let q1 = rest.find('"')?;
    let rest2 = &rest[q1 + 1..];
    let q2 = rest2.find('"')?;
    Some(rest2[..q2].to_string())
}

/// 解析单行方法映射 `[start:end:]ret [cls.]name(args)[:origStart[:origEnd]] -> obfName`。
/// 返回 `(混淆后方法名, MethodMapping)`；若为字段映射行（不含 `(`）则直接忽略返回 `None`。
fn parse_method_line(line: &str) -> Option<(String, MethodMapping)> {
    let (left, obf) = line.split_once(" -> ")?;
    if !left.contains('(') {
        return None; // 字段映射，堆栈还原不需要
    }

    let mut rest = left;
    let (mut start, mut end) = (None, None);
    // 提取可选的混淆后行号区间前缀 `start:end:`
    if rest.starts_with(|c: char| c.is_ascii_digit()) {
        let a = rest.find(':')?;
        let s: u32 = rest[..a].parse().ok()?;
        let after = &rest[a + 1..];
        let b = after.find(':')?;
        let e: u32 = after[..b].parse().ok()?;
        start = Some(s);
        end = Some(e);
        rest = &after[b + 1..];
    }

    let close = rest.rfind(')')?;
    let sig = &rest[..=close];
    let tail = &rest[close + 1..];

    let sp = sig.find(' ')?;
    let name_part = &sig[sp + 1..];
    let paren = name_part.find('(')?;
    let full_name = &name_part[..paren];
    // 方法名前带有类限定符时，说明该方法是 R8 从其他类内联过来的
    let (orig_class, orig_name) = match full_name.rsplit_once('.') {
        Some((c, n)) => (Some(c.to_string()), n.to_string()),
        None => (None, full_name.to_string()),
    };

    let mut orig_start = None;
    let mut orig_end = None;
    if let Some(t) = tail.strip_prefix(':') {
        let mut it = t.split(':');
        orig_start = it.next().and_then(|v| v.trim().parse().ok());
        orig_end = it.next().and_then(|v| v.trim().parse().ok());
    }

    Some((
        obf.trim().to_string(),
        MethodMapping {
            start,
            end,
            orig_class,
            orig_name,
            orig_start,
            orig_end,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\
# compiler: R8
com.example.Foo -> a.a:
# {\"id\":\"sourceFile\",\"fileName\":\"Foo.kt\"}
    int field -> a
    1:3:void bar():10:12 -> b
    4:4:void baz():20 -> b
    5:5:void com.example.Util.helper():7 -> b
com.example.Util -> a.b:
# {\"id\":\"sourceFile\",\"fileName\":\"Util.kt\"}
    5:5:void helper():7 -> c
";

    /// 测试 `parse_mapping` 能准确统计类与方法映射数量并忽略字段映射。
    #[test]
    fn test_parse_counts() {
        let m = parse_mapping(SAMPLE);
        assert_eq!(m.class_count(), 2);
        assert_eq!(m.method_count(), 4);
    }

    /// 测试按混淆行号区间映射并计算相对偏移后的原始行号还原。
    #[test]
    fn test_retrace_line_ranges() {
        let m = parse_mapping(SAMPLE);
        let out = m.retrace("\tat a.a.b(SourceFile:2)");
        assert_eq!(out, "\tat com.example.Foo.bar(Foo.kt:11)");
        let out = m.retrace("\tat a.a.b(SourceFile:4)");
        assert_eq!(out, "\tat com.example.Foo.baz(Foo.kt:20)");
    }

    /// 测试跨类内联方法帧的原始类名、方法名与源文件名还原。
    #[test]
    fn test_retrace_inlined_frames() {
        let m = parse_mapping(SAMPLE);
        let out = m.retrace("    at a.a.b(SourceFile:5)");
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0], "    at com.example.Util.helper(Util.kt:7)");
    }

    /// 测试普通非堆栈行（如 `Caused by:`）中混淆类名的替换与未混淆文本的原样保留。
    #[test]
    fn test_retrace_class_names_in_plain_lines() {
        let m = parse_mapping(SAMPLE);
        assert_eq!(
            m.retrace("Caused by: a.a: boom"),
            "Caused by: com.example.Foo: boom"
        );
        assert_eq!(m.retrace("untouched line"), "untouched line");
    }

    /// 回归测试：当 `orig_start == orig_end`（常见于 R8 内联点）时，映射行号不得超出 `orig_end`。
    #[test]
    fn test_retrace_clamps_inline_single_line_range() {
        let mapping = "\
com.example.Inline -> a.b:
    1:5:void run():42:42 -> c
";
        let m = parse_mapping(mapping);
        assert_eq!(m.retrace("\tat a.b.c(SourceFile:4)"), "\tat com.example.Inline.run(Inline.java:42)");
    }
}
