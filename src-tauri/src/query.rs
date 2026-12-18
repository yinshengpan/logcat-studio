use crate::models::{LogEntry, LogLevel, PackageAliasMap};
use regex::{Regex, RegexBuilder};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilterKey {
    Package,
    Tag,
    Message,
    Line,
    Process,
    Level,
    Age,
    Is,
    Name,
    Pid,
    Tid,
    Buffer,
}

impl FilterKey {
    fn from_str(s: &str) -> Option<Self> {
        match s.to_ascii_lowercase().as_str() {
            "package" | "pkg" => Some(FilterKey::Package),
            "tag" => Some(FilterKey::Tag),
            "message" | "msg" => Some(FilterKey::Message),
            "line" => Some(FilterKey::Line),
            "process" | "proc" => Some(FilterKey::Process),
            "level" | "lvl" => Some(FilterKey::Level),
            "age" => Some(FilterKey::Age),
            "is" => Some(FilterKey::Is),
            "name" => Some(FilterKey::Name),
            "pid" => Some(FilterKey::Pid),
            "tid" => Some(FilterKey::Tid),
            "buffer" | "buf" => Some(FilterKey::Buffer),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchMode {
    Contains,
    Exact,
    Regex,
}

#[derive(Debug, Clone)]
pub enum Matcher {
    Text {
        value: String,
        value_lower: String,
        exact: bool,
    },
    Regex(Regex),
}

impl Matcher {
    fn new(pattern: &str, mode: MatchMode, case_sensitive: bool) -> Result<Self, String> {
        match mode {
            MatchMode::Regex => {
                let re = RegexBuilder::new(pattern)
                    .case_insensitive(!case_sensitive)
                    .build()
                    .map_err(|e| format!("Invalid regex '{pattern}': {e}"))?;
                Ok(Matcher::Regex(re))
            }
            MatchMode::Exact => Ok(Matcher::Text {
                value: pattern.to_string(),
                value_lower: pattern.to_ascii_lowercase(),
                exact: true,
            }),
            MatchMode::Contains => Ok(Matcher::Text {
                value: pattern.to_string(),
                value_lower: pattern.to_ascii_lowercase(),
                exact: false,
            }),
        }
    }

    fn matches(&self, target: &str, case_sensitive: bool) -> bool {
        match self {
            Matcher::Regex(re) => re.is_match(target),
            Matcher::Text {
                value,
                value_lower,
                exact,
            } => {
                if *exact {
                    if case_sensitive {
                        target == value
                    } else {
                        target.eq_ignore_ascii_case(value)
                    }
                } else if case_sensitive {
                    target.contains(value.as_str())
                } else {
                    target.to_ascii_lowercase().contains(value_lower.as_str())
                }
            }
        }
    }
}

#[derive(Debug, Clone)]
pub enum IsKind {
    Crash,
    Stacktrace,
    Firebase,
}

#[derive(Debug, Clone)]
pub enum Predicate {
    True,
    Field {
        key: FilterKey,
        matcher: Matcher,
        raw_value: String,
        mode: MatchMode,
    },
    Level {
        level: LogLevel,
        exact: bool,
    },
    Age {
        max_age_secs: i64,
    },
    Is(IsKind),
    Pid(u32),
    Tid(u32),
    AnyText(Matcher),
}

#[derive(Debug, Clone)]
pub enum Expr {
    True,
    Not(Box<Expr>),
    And(Box<Expr>, Box<Expr>),
    Or(Box<Expr>, Box<Expr>),
    Atom(Predicate),
}

#[derive(Debug, Clone)]
pub struct CompiledQuery {
    pub expr: Expr,
    pub case_sensitive: bool,
    pub name: Option<String>,
    pub has_age_filter: bool,
    pub has_negated_age: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Token {
    LParen,
    RParen,
    And,
    Or,
    Term {
        negated: bool,
        key: Option<(FilterKey, MatchMode)>,
        value: String,
        has_colon_key: bool,
    },
}

fn tokenize(input: &str) -> Result<Vec<Token>, String> {
    let mut tokens = Vec::new();
    let chars: Vec<char> = input.chars().collect();
    let n = chars.len();
    let mut i = 0;

    while i < n {
        if chars[i].is_whitespace() {
            i += 1;
            continue;
        }
        match chars[i] {
            '(' => {
                tokens.push(Token::LParen);
                i += 1;
            }
            ')' => {
                tokens.push(Token::RParen);
                i += 1;
            }
            '&' => {
                tokens.push(Token::And);
                i += 1;
            }
            '|' => {
                tokens.push(Token::Or);
                i += 1;
            }
            _ => {
                let (tok, next_i) = read_term(&chars, i)?;
                tokens.push(tok);
                i = next_i;
            }
        }
    }
    Ok(tokens)
}

fn read_quoted(chars: &[char], start: usize, quote: char) -> Result<(String, usize), String> {
    let mut out = String::new();
    let mut i = start + 1;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && i + 1 < chars.len() {
            out.push(chars[i + 1]);
            i += 2;
            continue;
        }
        if c == quote {
            return Ok((out, i + 1));
        }
        out.push(c);
        i += 1;
    }
    Err(format!("Unclosed quote {quote}"))
}

fn read_bare_until_delim(chars: &[char], start: usize) -> (String, usize) {
    let mut out = String::new();
    let mut i = start;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() || c == '(' || c == ')' || c == '&' || c == '|' {
            break;
        }
        if c == '\\' && i + 1 < chars.len() {
            out.push(chars[i + 1]);
            i += 2;
            continue;
        }
        out.push(c);
        i += 1;
    }
    (out, i)
}

fn read_term(chars: &[char], start: usize) -> Result<(Token, usize), String> {
    let mut i = start;
    let mut negated = false;
    if chars[i] == '-' && i + 1 < chars.len() && !chars[i + 1].is_whitespace() {
        negated = true;
        i += 1;
    }

    if i < chars.len() && (chars[i] == '"' || chars[i] == '\'') {
        let quote = chars[i];
        let (val, next_i) = read_quoted(chars, i, quote)?;
        return Ok((
            Token::Term {
                negated,
                key: None,
                value: val,
                has_colon_key: false,
            },
            next_i,
        ));
    }

    // Check if there is a `key[=|~]:` prefix before any whitespace/parens/operators
    let mut probe = i;
    let mut prefix = String::new();
    let mut found_colon = None;
    while probe < chars.len() {
        let c = chars[probe];
        if c.is_whitespace() || c == '(' || c == ')' || c == '&' || c == '|' || c == '"' || c == '\'' {
            break;
        }
        if c == ':' {
            found_colon = Some(probe);
            break;
        }
        prefix.push(c);
        probe += 1;
    }

    if let Some(colon_idx) = found_colon {
        let (key_str, mode) = if let Some(stripped) = prefix.strip_suffix('~') {
            (stripped, MatchMode::Regex)
        } else if let Some(stripped) = prefix.strip_suffix('=') {
            (stripped, MatchMode::Exact)
        } else {
            (prefix.as_str(), MatchMode::Contains)
        };

        if let Some(fk) = FilterKey::from_str(key_str) {
            let val_start = colon_idx + 1;
            let (val, next_i) = if val_start < chars.len()
                && (chars[val_start] == '"' || chars[val_start] == '\'')
            {
                let q = chars[val_start];
                read_quoted(chars, val_start, q)?
            } else {
                read_bare_until_delim(chars, val_start)
            };
            return Ok((
                Token::Term {
                    negated,
                    key: Some((fk, mode)),
                    value: val,
                    has_colon_key: true,
                },
                next_i,
            ));
        }
    }

    let (val, next_i) = read_bare_until_delim(chars, i);
    Ok((
        Token::Term {
            negated,
            key: None,
            value: val,
            has_colon_key: false,
        },
        next_i,
    ))
}

struct Parser {
    tokens: Vec<Token>,
    pos: usize,
    case_sensitive: bool,
    query_name: Option<String>,
}

impl Parser {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.pos)
    }

    fn next(&mut self) -> Option<Token> {
        let tok = self.tokens.get(self.pos).cloned();
        if tok.is_some() {
            self.pos += 1;
        }
        tok
    }

    fn parse_or(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_and()?;
        while matches!(self.peek(), Some(Token::Or)) {
            self.next();
            let right = self.parse_and()?;
            left = Expr::Or(Box::new(left), Box::new(right));
        }
        Ok(left)
    }

    fn parse_and(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_primary()?;
        loop {
            match self.peek() {
                Some(Token::And) => {
                    self.next();
                    let right = self.parse_primary()?;
                    left = Expr::And(Box::new(left), Box::new(right));
                }
                // Implicit AND on adjacent terms or '('
                Some(Token::Term { .. }) | Some(Token::LParen) => {
                    let right = self.parse_primary()?;
                    left = Expr::And(Box::new(left), Box::new(right));
                }
                _ => break,
            }
        }
        Ok(left)
    }

    fn parse_primary(&mut self) -> Result<Expr, String> {
        match self.next() {
            Some(Token::LParen) => {
                let inner = self.parse_or()?;
                match self.next() {
                    Some(Token::RParen) => Ok(inner),
                    _ => Err("Missing closing ')'".to_string()),
                }
            }
            Some(Token::Term {
                negated,
                key,
                value,
                has_colon_key,
            }) => {
                let expr = self.build_term(key, value, has_colon_key)?;
                Ok(if negated {
                    Expr::Not(Box::new(expr))
                } else {
                    expr
                })
            }
            Some(Token::RParen) => Err("Unexpected ')'".to_string()),
            Some(Token::And) => Err("Unexpected '&'".to_string()),
            Some(Token::Or) => Err("Unexpected '|'".to_string()),
            None => Err("Unexpected end of query".to_string()),
        }
    }

    fn build_term(
        &mut self,
        key: Option<(FilterKey, MatchMode)>,
        value: String,
        has_colon_key: bool,
    ) -> Result<Expr, String> {
        if has_colon_key && value.is_empty() {
            // Smooth UX while user is typing `tag:` before the value
            return Ok(Expr::True);
        }

        let Some((fk, mode)) = key else {
            // Support `/regex/` literal or plain substring
            let (matcher, _) = if value.len() >= 2 && value.starts_with('/') && value.ends_with('/') {
                let inner = &value[1..value.len() - 1];
                (
                    Matcher::new(inner, MatchMode::Regex, self.case_sensitive)?,
                    true,
                )
            } else {
                (
                    Matcher::new(&value, MatchMode::Contains, self.case_sensitive)?,
                    false,
                )
            };
            return Ok(Expr::Atom(Predicate::AnyText(matcher)));
        };

        let pred = match fk {
            FilterKey::Name => {
                self.query_name = Some(value);
                Predicate::True
            }
            FilterKey::Level => {
                let level = LogLevel::from_str_loose(&value)
                    .ok_or_else(|| format!("Unknown log level '{value}' (expected verbose/debug/info/warn/error/assert)"))?;
                Predicate::Level {
                    level,
                    exact: mode == MatchMode::Exact,
                }
            }
            FilterKey::Age => {
                let secs = parse_age_secs(&value)?;
                Predicate::Age { max_age_secs: secs }
            }
            FilterKey::Is => {
                let kind = match value.to_ascii_lowercase().as_str() {
                    "crash" => IsKind::Crash,
                    "stacktrace" => IsKind::Stacktrace,
                    "firebase" => IsKind::Firebase,
                    _ => {
                        return Err(format!(
                            "Unknown qualifier 'is:{value}' (expected crash, stacktrace, firebase)"
                        ))
                    }
                };
                Predicate::Is(kind)
            }
            FilterKey::Pid => Predicate::Pid(
                value
                    .trim()
                    .parse()
                    .map_err(|_| format!("Invalid pid '{value}' (expected a number)"))?,
            ),
            FilterKey::Tid => Predicate::Tid(
                value
                    .trim()
                    .parse()
                    .map_err(|_| format!("Invalid tid '{value}' (expected a number)"))?,
            ),
            FilterKey::Package
            | FilterKey::Tag
            | FilterKey::Message
            | FilterKey::Line
            | FilterKey::Process
            | FilterKey::Buffer => {
                let matcher = Matcher::new(&value, mode, self.case_sensitive)?;
                Predicate::Field {
                    key: fk,
                    matcher,
                    raw_value: value,
                    mode,
                }
            }
        };

        Ok(Expr::Atom(pred))
    }
}

fn parse_age_secs(raw: &str) -> Result<i64, String> {
    let trimmed = raw.trim();
    if trimmed.len() < 2 {
        return Err(format!("Invalid age '{raw}' (expected e.g. 30s, 5m, 2h, 1d)"));
    }
    let (num_str, unit) = trimmed.split_at(trimmed.len() - 1);
    let num: i64 = num_str
        .parse()
        .map_err(|_| format!("Invalid age number '{raw}'"))?;
    if num < 0 {
        return Err(format!("Age cannot be negative '{raw}'"));
    }
    let multiplier = match unit.to_ascii_lowercase().as_str() {
        "s" => 1,
        "m" => 60,
        "h" => 3600,
        "d" => 86_400,
        _ => return Err(format!("Invalid age unit in '{raw}' (use s, m, h, d)")),
    };
    Ok(num * multiplier)
}

pub fn compile_query(query: &str, case_sensitive: bool) -> Result<CompiledQuery, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(CompiledQuery {
            expr: Expr::True,
            case_sensitive,
            name: None,
            has_age_filter: false,
            has_negated_age: false,
        });
    }
    let tokens = tokenize(trimmed)?;
    if tokens.is_empty() {
        return Ok(CompiledQuery {
            expr: Expr::True,
            case_sensitive,
            name: None,
            has_age_filter: false,
            has_negated_age: false,
        });
    }
    let mut parser = Parser {
        tokens,
        pos: 0,
        case_sensitive,
        query_name: None,
    };
    let expr = parser.parse_or()?;
    if parser.peek().is_some() {
        return Err("Unexpected trailing token in query".to_string());
    }
    let (has_age_filter, has_negated_age) = inspect_age_expr(&expr, false);
    Ok(CompiledQuery {
        expr,
        case_sensitive,
        name: parser.query_name,
        has_age_filter,
        has_negated_age,
    })
}

fn inspect_age_expr(expr: &Expr, negated: bool) -> (bool, bool) {
    match expr {
        Expr::True => (false, false),
        Expr::Not(inner) => inspect_age_expr(inner, !negated),
        Expr::And(a, b) | Expr::Or(a, b) => {
            let (ha, na) = inspect_age_expr(a, negated);
            let (hb, nb) = inspect_age_expr(b, negated);
            (ha || hb, na || nb)
        }
        Expr::Atom(Predicate::Age { .. }) => (true, negated),
        Expr::Atom(_) => (false, false),
    }
}

impl CompiledQuery {
    pub fn matches(
        &self,
        entry: &LogEntry,
        aliases: &PackageAliasMap,
        now_sec: i64,
    ) -> bool {
        eval_expr(&self.expr, entry, aliases, self.case_sensitive, now_sec)
    }
}

fn eval_expr(
    expr: &Expr,
    entry: &LogEntry,
    aliases: &PackageAliasMap,
    case_sensitive: bool,
    now_sec: i64,
) -> bool {
    match expr {
        Expr::True => true,
        Expr::Not(inner) => !eval_expr(inner, entry, aliases, case_sensitive, now_sec),
        Expr::And(a, b) => {
            eval_expr(a, entry, aliases, case_sensitive, now_sec)
                && eval_expr(b, entry, aliases, case_sensitive, now_sec)
        }
        Expr::Or(a, b) => {
            eval_expr(a, entry, aliases, case_sensitive, now_sec)
                || eval_expr(b, entry, aliases, case_sensitive, now_sec)
        }
        Expr::Atom(pred) => eval_pred(pred, entry, aliases, case_sensitive, now_sec),
    }
}

fn eval_pred(
    pred: &Predicate,
    entry: &LogEntry,
    aliases: &PackageAliasMap,
    case_sensitive: bool,
    now_sec: i64,
) -> bool {
    match pred {
        Predicate::True => true,
        Predicate::Level { level, exact } => {
            // Process lifecycle banners carry no real severity; a level filter must not hide them.
            if entry.entry_type != crate::models::EntryType::Log {
                return true;
            }
            if *exact {
                entry.level == *level
            } else {
                entry.level >= *level
            }
        }
        Predicate::Age { max_age_secs } => entry.timestamp_sec >= (now_sec - *max_age_secs),
        Predicate::Pid(p) => entry.pid == *p,
        Predicate::Tid(t) => entry.tid == *t,
        Predicate::Is(kind) => match kind {
            IsKind::Crash => entry.is_crash,
            IsKind::Stacktrace => entry.is_stacktrace,
            IsKind::Firebase => {
                entry.tag.contains("Firebase")
                    || entry.tag == "FA"
                    || entry.tag == "FA-SVC"
                    || entry.message.contains("Firebase")
                    || entry.message.contains("Crashlytics")
            }
        },
        Predicate::AnyText(matcher) => {
            matcher.matches(&entry.message, case_sensitive)
                || matcher.matches(&entry.tag, case_sensitive)
                || matcher.matches(&entry.package_name, case_sensitive)
                || matcher.matches(&entry.process_name, case_sensitive)
        }
        Predicate::Field {
            key,
            matcher,
            raw_value,
            mode,
        } => match key {
            FilterKey::Tag => matcher.matches(&entry.tag, case_sensitive),
            FilterKey::Message | FilterKey::Line => matcher.matches(&entry.message, case_sensitive),
            FilterKey::Process => matcher.matches(&entry.process_name, case_sensitive),
            FilterKey::Package => {
                // Check if raw_value matches a configured package alias (e.g. `mine`, `eu`, `us`)
                if *mode != MatchMode::Regex {
                    if let Some((_, targets)) = aliases
                        .iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case(raw_value))
                    {
                        return match_alias_targets(
                            targets,
                            &entry.package_name,
                            &entry.process_name,
                            *mode == MatchMode::Exact,
                        );
                    }
                }
                let pkg = if entry.package_name.is_empty() {
                    &entry.process_name
                } else {
                    &entry.package_name
                };
                matcher.matches(pkg, case_sensitive)
            }
            FilterKey::Buffer => matcher.matches(&entry.buffer, case_sensitive),
            FilterKey::Level
            | FilterKey::Age
            | FilterKey::Is
            | FilterKey::Name
            | FilterKey::Pid
            | FilterKey::Tid => true,
        },
    }
}

fn match_alias_targets(
    targets: &[String],
    package_name: &str,
    process_name: &str,
    exact_only: bool,
) -> bool {
    if targets.is_empty() {
        return false;
    }
    let candidate = if package_name.is_empty() {
        process_name
    } else {
        package_name
    };
    if candidate.is_empty() {
        return false;
    }
    targets.iter().any(|t| {
        let target = t.trim();
        if target.is_empty() {
            return false;
        }
        if target.contains('*') {
            return glob_match(target, candidate);
        }
        if exact_only {
            candidate.eq_ignore_ascii_case(target)
        } else {
            candidate.eq_ignore_ascii_case(target)
                || candidate
                    .to_ascii_lowercase()
                    .starts_with(&format!("{}:", target.to_ascii_lowercase()))
        }
    })
}

fn glob_match(pattern: &str, text: &str) -> bool {
    let mut regex_str = String::from("^");
    for ch in pattern.chars() {
        match ch {
            '*' => regex_str.push_str(".*"),
            '?' => regex_str.push('.'),
            c => regex_str.push_str(&regex::escape(&c.to_string())),
        }
    }
    regex_str.push('$');
    RegexBuilder::new(&regex_str)
        .case_insensitive(true)
        .build()
        .is_ok_and(|re| re.is_match(text))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::EntryType;

    fn sample_entry(tag: &str, pkg: &str, level: LogLevel, msg: &str) -> LogEntry {
        LogEntry {
            id: 1,
            entry_type: EntryType::Log,
            timestamp_sec: 1700000000,
            timestamp_nanos: 0,
            pid: 100,
            tid: 100,
            uid: None,
            level,
            tag: tag.to_string(),
            package_name: pkg.to_string(),
            process_name: pkg.to_string(),
            message: msg.to_string(),
            is_crash: msg.contains("FATAL EXCEPTION"),
            is_stacktrace: msg.contains("\tat "),
            line_count: 1,
            buffer: String::new(),
        }
    }

    #[test]
    fn test_query_aliases_mine_eu_us() {
        let mut aliases = PackageAliasMap::new();
        aliases.insert("mine".into(), vec!["com.acme.app".into()]);
        aliases.insert("eu".into(), vec!["com.acme.app.eu".into()]);
        aliases.insert("us".into(), vec!["com.acme.app.us".into()]);

        let e_eu = sample_entry("Main", "com.acme.app.eu", LogLevel::Info, "hello eu");
        let e_eu_push = sample_entry("Push", "com.acme.app.eu:push", LogLevel::Info, "push");
        let e_us = sample_entry("Main", "com.acme.app.us", LogLevel::Error, "hello us");

        let q_eu = compile_query("package:eu", false).unwrap();
        assert!(q_eu.matches(&e_eu, &aliases, 1700000010));
        assert!(q_eu.matches(&e_eu_push, &aliases, 1700000010));
        assert!(!q_eu.matches(&e_us, &aliases, 1700000010));

        let q_combo = compile_query("(package:eu | package:us) & level:error", false).unwrap();
        assert!(!q_combo.matches(&e_eu, &aliases, 1700000010));
        assert!(q_combo.matches(&e_us, &aliases, 1700000010));
    }

    #[test]
    fn test_negation_regex_exact_and_age() {
        let aliases = PackageAliasMap::new();
        let e = sample_entry("OkHttp", "com.demo", LogLevel::Warn, "GET /api/v1/user");
        let q = compile_query("tag=:OkHttp -message~:/v2/ age:30s", false).unwrap();
        assert!(q.matches(&e, &aliases, 1700000010));
        assert!(!q.matches(&e, &aliases, 1700000100));
    }

    #[test]
    fn test_level_filter_keeps_lifecycle_banners() {
        let aliases = PackageAliasMap::new();
        let mut e = sample_entry("", "com.demo", LogLevel::Info, "PROCESS ENDED (1) for package com.demo");
        e.entry_type = EntryType::ProcessEnded;
        assert!(compile_query("level:error", false).unwrap().matches(&e, &aliases, 0));
        assert!(compile_query("package:com.demo level:error", false).unwrap().matches(&e, &aliases, 0));
        assert!(!compile_query("package:other level:error", false).unwrap().matches(&e, &aliases, 0));
        // A regular info log is still excluded by the same level filter.
        let log = sample_entry("Net", "com.demo", LogLevel::Info, "hello");
        assert!(!compile_query("level:error", false).unwrap().matches(&log, &aliases, 0));
    }

    #[test]
    fn test_pid_tid_buffer_filters() {
        let aliases = PackageAliasMap::new();
        let mut e = sample_entry("Net", "com.demo", LogLevel::Info, "hello");
        e.pid = 4242;
        e.tid = 77;
        e.buffer = "crash".to_string();
        assert!(compile_query("pid:4242 tid:77 buffer:crash", false).unwrap().matches(&e, &aliases, 0));
        assert!(!compile_query("pid:1", false).unwrap().matches(&e, &aliases, 0));
        assert!(!compile_query("buffer:main", false).unwrap().matches(&e, &aliases, 0));
        assert!(compile_query("-pid:1", false).unwrap().matches(&e, &aliases, 0));
        assert!(compile_query("pid:abc", false).is_err());
    }

    #[test]
    fn test_name_and_is_crash() {
        let aliases = PackageAliasMap::new();
        let e = sample_entry("AndroidRuntime", "com.demo", LogLevel::Error, "FATAL EXCEPTION: main");
        let q = compile_query("name:\"Crash Watch\" is:crash", false).unwrap();
        assert_eq!(q.name.as_deref(), Some("Crash Watch"));
        assert!(q.matches(&e, &aliases, 1700000010));
    }
}
