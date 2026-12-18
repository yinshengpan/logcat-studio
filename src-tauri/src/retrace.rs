//! R8 / ProGuard `mapping.txt` parsing and stack trace retracing.

use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;

static FRAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(\s*at\s+)([\w.$]+)\.([\w$<>]+)\(([^)]*)\)(.*)$").expect("valid frame regex")
});

static TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+").expect("valid token regex")
});

#[derive(Debug, Clone)]
struct MethodMapping {
    start: Option<u32>,
    end: Option<u32>,
    orig_class: Option<String>,
    orig_name: String,
    orig_start: Option<u32>,
    orig_end: Option<u32>,
}

#[derive(Debug, Default, Clone)]
struct ClassMapping {
    original: String,
    source_file: Option<String>,
    methods: HashMap<String, Vec<MethodMapping>>,
}

#[derive(Debug, Default)]
pub struct Mapping {
    classes: HashMap<String, ClassMapping>,
    by_original: HashMap<String, String>,
    method_count: usize,
}

impl Mapping {
    pub fn class_count(&self) -> usize {
        self.classes.len()
    }

    pub fn method_count(&self) -> usize {
        self.method_count
    }

    /// Retraces every line of `text`: stack frames are expanded to their original
    /// class/method/line (including inlined frames), other lines get obfuscated class
    /// names replaced.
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
        if let Some(l) = line_no {
            picked = methods
                .iter()
                .filter(|m| matches!((m.start, m.end), (Some(s), Some(e)) if l >= s && l <= e))
                .collect();
        }
        if picked.is_empty() {
            picked = methods.iter().filter(|m| m.start.is_none()).collect();
        }
        if picked.is_empty() {
            if let Some(first) = methods.first() {
                // Unknown line: fall back to the first candidate without mapping the line.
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
                let mapped_line = match (line_no, m.start, m.orig_start, m.orig_end) {
                    (Some(l), Some(s), Some(os), Some(_)) => Some(os + l.saturating_sub(s)),
                    (_, _, Some(os), None) => Some(os),
                    (l, _, _, _) => l,
                };
                (cls, m.orig_name.clone(), mapped_line)
            })
            .collect()
    }

    fn source_file_for(&self, original_class: &str) -> String {
        if let Some(obf) = self.by_original.get(original_class) {
            if let Some(file) = self.classes.get(obf).and_then(|c| c.source_file.clone()) {
                return file;
            }
        }
        let outer = original_class
            .rsplit('.')
            .next()
            .unwrap_or(original_class)
            .split('$')
            .next()
            .unwrap_or(original_class);
        format!("{outer}.java")
    }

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

pub fn parse_mapping(text: &str) -> Mapping {
    let mut mapping = Mapping::default();
    let mut current: Option<(String, ClassMapping)> = None;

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
            if let Some((_, cm)) = current.as_mut() {
                if let Some(f) = extract_source_file(line) {
                    cm.source_file = Some(f);
                }
            }
            continue;
        }
        if !line.starts_with(char::is_whitespace) {
            flush(&mut mapping, current.take());
            if let Some(body) = line.strip_suffix(':') {
                if let Some((orig, obf)) = body.split_once(" -> ") {
                    current = Some((
                        obf.trim().to_string(),
                        ClassMapping {
                            original: orig.trim().to_string(),
                            ..Default::default()
                        },
                    ));
                }
            }
            continue;
        }
        if let Some((_, cm)) = current.as_mut() {
            if let Some((obf_name, mm)) = parse_method_line(line.trim()) {
                mapping.method_count += 1;
                cm.methods.entry(obf_name).or_default().push(mm);
            }
        }
    }
    flush(&mut mapping, current.take());
    mapping
}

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

/// Parses `[start:end:]ret [cls.]name(args)[:origStart[:origEnd]] -> obfName`.
fn parse_method_line(line: &str) -> Option<(String, MethodMapping)> {
    let (left, obf) = line.split_once(" -> ")?;
    if !left.contains('(') {
        return None; // field mapping
    }

    let mut rest = left;
    let (mut start, mut end) = (None, None);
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

    #[test]
    fn test_parse_counts() {
        let m = parse_mapping(SAMPLE);
        assert_eq!(m.class_count(), 2);
        assert_eq!(m.method_count(), 4);
    }

    #[test]
    fn test_retrace_line_ranges() {
        let m = parse_mapping(SAMPLE);
        let out = m.retrace("\tat a.a.b(SourceFile:2)");
        assert_eq!(out, "\tat com.example.Foo.bar(Foo.kt:11)");
        let out = m.retrace("\tat a.a.b(SourceFile:4)");
        assert_eq!(out, "\tat com.example.Foo.baz(Foo.kt:20)");
    }

    #[test]
    fn test_retrace_inlined_frames() {
        let m = parse_mapping(SAMPLE);
        let out = m.retrace("    at a.a.b(SourceFile:5)");
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0], "    at com.example.Util.helper(Util.kt:7)");
    }

    #[test]
    fn test_retrace_class_names_in_plain_lines() {
        let m = parse_mapping(SAMPLE);
        assert_eq!(
            m.retrace("Caused by: a.a: boom"),
            "Caused by: com.example.Foo: boom"
        );
        assert_eq!(m.retrace("untouched line"), "untouched line");
    }
}
