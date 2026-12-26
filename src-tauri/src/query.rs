//! 结构化 Logcat 查询 DSL（兼容 Android Studio 查询语法）的词法分析、语法解析与求值引擎模块。
//! 支持布尔运算符（`&`、`|`、隐式空格与、`()`、`-` 取反）、字段限定（`tag:`、`package=:`、`message~:` 等）、
//! 包名别名展开（如 `mine`、`eu`）以及时间窗口过滤（`age:30s`）。

use crate::models::{LogEntry, LogLevel, PackageAliasMap};
use regex::{Regex, RegexBuilder};

/// 查询语法支持的过滤字段键枚举。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilterKey {
    Package,
    Tag,
    Message,
    Line,
    Process,
    Level,
    Age,
    From,
    To,
    Is,
    Name,
    Pid,
    Tid,
    Buffer,
}

impl FilterKey {
    /// 从字段名（大小写不敏感，支持常用简写如 `pkg`、`msg`、`proc`、`lvl`、`buf`）解析 `FilterKey`。
    fn from_str(s: &str) -> Option<Self> {
        match s.to_ascii_lowercase().as_str() {
            "package" | "pkg" => Some(FilterKey::Package),
            "tag" => Some(FilterKey::Tag),
            "message" | "msg" => Some(FilterKey::Message),
            "line" => Some(FilterKey::Line),
            "process" | "proc" => Some(FilterKey::Process),
            "level" | "lvl" => Some(FilterKey::Level),
            "age" => Some(FilterKey::Age),
            "from" => Some(FilterKey::From),
            "to" => Some(FilterKey::To),
            "is" => Some(FilterKey::Is),
            "name" => Some(FilterKey::Name),
            "pid" => Some(FilterKey::Pid),
            "tid" => Some(FilterKey::Tid),
            "buffer" | "buf" => Some(FilterKey::Buffer),
            _ => None,
        }
    }
}

/// 字符串字段的匹配模式枚举。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchMode {
    /// 子串包含匹配（默认 `key:val`）
    Contains,
    /// 全值精确匹配（`key=:val`）
    Exact,
    /// 正则表达式匹配（`key~:val`）
    Regex,
}

/// 预编译的文本或正则匹配器。
#[derive(Debug, Clone)]
pub enum Matcher {
    /// 普通文本匹配；预先缓存 `value_lower` 以免在过滤数万条日志时重复小写化模式串
    Text {
        value: String,
        value_lower: String,
        exact: bool,
    },
    /// 预编译正则表达式匹配
    Regex(Regex),
}

const MAX_QUERY_BYTES: usize = 8 * 1024;
const MAX_QUERY_TOKENS: usize = 256;
const MAX_QUERY_DEPTH: usize = 64;
const MAX_REGEX_SIZE: usize = 2 * 1024 * 1024;

impl Matcher {
    /// 根据匹配模式与大小写敏感配置构造 `Matcher`（正则语法非法或超限时返回错误信息）。
    fn new(pattern: &str, mode: MatchMode, case_sensitive: bool) -> Result<Self, String> {
        match mode {
            MatchMode::Regex => {
                let re = RegexBuilder::new(pattern)
                    .case_insensitive(!case_sensitive)
                    .size_limit(MAX_REGEX_SIZE)
                    .build()
                    .map_err(|e| format!("Invalid regex '{pattern}': {e}"))?;
                Ok(Matcher::Regex(re))
            }
            MatchMode::Exact => Ok(Matcher::Text {
                value: pattern.to_string(),
                value_lower: pattern.to_lowercase(),
                exact: true,
            }),
            MatchMode::Contains => Ok(Matcher::Text {
                value: pattern.to_string(),
                value_lower: pattern.to_lowercase(),
                exact: false,
            }),
        }
    }

    /// 判断目标字符串 `target` 是否满足当前匹配器条件。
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
                    } else if target.is_ascii() && value.is_ascii() {
                        target.eq_ignore_ascii_case(value)
                    } else {
                        target.to_lowercase() == *value_lower
                    }
                } else if case_sensitive {
                    target.contains(value.as_str())
                } else {
                    contains_ignore_case(target, value_lower.as_str())
                }
            }
        }
    }
}

/// `is:<kind>` 语义快捷过滤谓词的种类。
#[derive(Debug, Clone)]
pub enum IsKind {
    Crash,
    Stacktrace,
    Firebase,
}

/// `from:` / `to:` 时间边界表示：区分绝对 Unix 秒与无日期的纯当日时间（`HH:MM:SS`）。
/// 纯时间边界在求值时优先锚定到日志流最新有效条目的本地日期（无有效时间戳时回退宿主机今日），
/// 确保导入历史日期离线文件时 `from:14:20:00` 准确生效。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeBound {
    /// 绝对 Unix 时间戳（秒）
    Absolute(i64),
    /// 不含日期的当日时间（本地时区）
    TimeOfDay(chrono::NaiveTime),
}

impl TimeBound {
    /// 按给定基准日期（缺失时回退本机今日）解析为 Unix 秒时间戳。
    fn resolve_sec(self, anchor_date: Option<chrono::NaiveDate>) -> i64 {
        match self {
            Self::Absolute(sec) => sec,
            Self::TimeOfDay(nt) => {
                let date = anchor_date.unwrap_or_else(|| chrono::Local::now().date_naive());
                let ndt = chrono::NaiveDateTime::new(date, nt);
                crate::parser::local_naive_to_timestamp(ndt)
            }
        }
    }
}

/// 叶子过滤谓词定义。
#[derive(Debug, Clone)]
pub enum Predicate {
    /// 恒真谓词（用于空查询或仅包含 `name:` 修饰符的查询）
    True,
    /// 按字段匹配（Tag / Message / Line / Package / Process / Buffer）
    Field {
        key: FilterKey,
        matcher: Matcher,
        raw_value: String,
        mode: MatchMode,
    },
    /// 日志级别过滤（默认 `>= level`，带 `=` 时为精确等于）
    Level { level: LogLevel, exact: bool },
    /// 最近 N 秒时间窗口过滤（`age:30s`）
    Age { max_age_secs: i64 },
    /// 时间下界过滤（`from:HH:MM:SS[.mmm]` / `from:YYYY-MM-DD_HH:MM:SS[.mmm]` / Unix 秒）
    FromTime { bound: TimeBound },
    /// 时间上界过滤（`to:HH:MM:SS[.mmm]` / `to:YYYY-MM-DD_HH:MM:SS[.mmm]` / Unix 秒）
    ToTime { bound: TimeBound },
    /// 语义特征快捷过滤（`is:crash` 等）
    Is(IsKind),
    /// 精确匹配进程 PID
    Pid(u32),
    /// 精确匹配线程 TID
    Tid(u32),
    /// 无字段前缀的全局关键字/正则匹配（同时检索正文、Tag、包名与进程名）
    AnyText(Matcher),
}

/// 查询布尔表达式抽象语法树（AST）：扁平化 `And`/`Or` 防止长序列空格词项导致深度 N 递归栈溢出。
#[derive(Debug, Clone)]
pub enum Expr {
    True,
    Not(Box<Expr>),
    And(Vec<Expr>),
    Or(Vec<Expr>),
    Atom(Predicate),
}

/// 编译完成的可复用查询对象，包含 AST 及运行时调度所需的元标志。
#[derive(Debug, Clone)]
pub struct CompiledQuery {
    /// 解析后的布尔表达式树
    pub expr: Expr,
    /// 是否大小写敏感
    pub case_sensitive: bool,
    /// 由 `name:...` 指定的自定义查询名称（用于在窗格标签显示）
    pub name: Option<String>,
    /// 查询中是否包含 `age:` 时间过滤（用于判断是否需要随时间推移定时重算）
    pub has_age_filter: bool,
    /// 查询中是否包含被取反的 `age:`（如 `-age:5m`），随时间推移会有新日志进入匹配范围
    pub has_negated_age: bool,
    /// 查询中是否包含无日期的纯时间边界（如 `from:14:20:00`），用于在求值前推导流锚定基准日期
    pub has_time_of_day_filter: bool,
}

/// 词法分析器产出的 Token 类型。
#[derive(Debug, Clone, PartialEq, Eq)]
enum Token {
    LParen,
    RParen,
    And,
    Or,
    Not,
    Term {
        negated: bool,
        key: Option<(FilterKey, MatchMode)>,
        value: String,
        has_colon_key: bool,
        quoted: bool,
    },
}

/// 将原始查询字符串切分为词法 Token 序列，遇到未闭合引号或超限输入时返回 `Err`。
fn tokenize(input: &str) -> Result<Vec<Token>, String> {
    if input.len() > MAX_QUERY_BYTES {
        return Err(format!("Query is too long (> {} bytes)", MAX_QUERY_BYTES));
    }
    let mut tokens = Vec::new();
    let chars: Vec<char> = input.chars().collect();
    let n = chars.len();
    let mut i = 0;

    while i < n {
        if chars[i].is_whitespace() {
            i += 1;
            continue;
        }
        if tokens.len() >= MAX_QUERY_TOKENS {
            return Err(format!(
                "Query has too many tokens (> {})",
                MAX_QUERY_TOKENS
            ));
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
            '-' if i + 1 < n && chars[i + 1] == '(' => {
                tokens.push(Token::Not);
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

/// 从指定引号位置读取带引号的字符串，返回 `(内容, 结束后的下一索引)`。
/// 当 `preserve_regex_escapes` 为 `true` 时，仅解转义当前引号本身，完整保留 `\d`/`\s`/`\.`/`\\` 等正则转义序列。
fn read_quoted(
    chars: &[char],
    start: usize,
    quote: char,
    preserve_regex_escapes: bool,
) -> Result<(String, usize), String> {
    let mut out = String::new();
    let mut i = start + 1;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && i + 1 < chars.len() {
            let next = chars[i + 1];
            if preserve_regex_escapes && next != quote {
                out.push('\\');
            }
            out.push(next);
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

/// 读取无引号词项直到遇到空白或语法分隔符（`(`、`)`、`&`、`|`），支持反斜杠转义。
/// 当 `preserve_regex_escapes` 为 `true` 时完整保留 `\x` 序列供正则引擎解析，且转义的分隔符不截断词项。
fn read_bare_until_delim(
    chars: &[char],
    start: usize,
    preserve_regex_escapes: bool,
) -> (String, usize) {
    let mut out = String::new();
    let mut i = start;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() || c == '(' || c == ')' || c == '&' || c == '|' {
            break;
        }
        if c == '\\' && i + 1 < chars.len() {
            if preserve_regex_escapes {
                out.push('\\');
            }
            out.push(chars[i + 1]);
            i += 2;
            continue;
        }
        out.push(c);
        i += 1;
    }
    (out, i)
}

/// 尝试从 `/` 起点读取裸正则字面量 `/pattern/`，保留 `\d`/`\s`/`\.` 等正则转义并将 `\/` 还原为 `/`。
/// 若未遇到闭合 `/` 则返回 `None`，由调用方回退为普通裸词项。
fn read_regex_literal(chars: &[char], start: usize) -> Option<(String, usize)> {
    let mut out = String::from('/');
    let mut i = start + 1;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && i + 1 < chars.len() {
            let next = chars[i + 1];
            if next == '/' {
                out.push('/');
            } else {
                out.push('\\');
                out.push(next);
            }
            i += 2;
            continue;
        }
        if c == '/' {
            out.push('/');
            return (out.len() > 2).then_some((out, i + 1));
        }
        out.push(c);
        i += 1;
    }
    None
}

/// 解析单个查询词项（支持 `-` 取反前缀、`key[=|~]:value` 键值对以及带引号或裸文本关键字）。
fn read_term(chars: &[char], start: usize) -> Result<(Token, usize), String> {
    let mut i = start;
    let mut negated = false;
    // 仅当 `-` 紧接非空白且非语法分隔符字符时视为取反前缀，避免孤立连字符误触发取反
    if chars[i] == '-'
        && i + 1 < chars.len()
        && !chars[i + 1].is_whitespace()
        && !matches!(chars[i + 1], '(' | ')' | '&' | '|')
    {
        negated = true;
        i += 1;
    }

    if i < chars.len() && (chars[i] == '"' || chars[i] == '\'') {
        let quote = chars[i];
        let (val, next_i) = read_quoted(chars, i, quote, false)?;
        return Ok((
            Token::Term {
                negated,
                key: None,
                value: val,
                has_colon_key: false,
                quoted: true,
            },
            next_i,
        ));
    }

    if i < chars.len()
        && chars[i] == '/'
        && let Some((val, next_i)) = read_regex_literal(chars, i)
    {
        return Ok((
            Token::Term {
                negated,
                key: None,
                value: val,
                has_colon_key: false,
                quoted: false,
            },
            next_i,
        ));
    }

    // 在遇到空白、括号或逻辑运算符之前，探测是否存在 `key[=|~]:` 字段前缀
    let mut probe = i;
    let mut prefix = String::new();
    let mut found_colon = None;
    while probe < chars.len() {
        let c = chars[probe];
        if c.is_whitespace()
            || c == '('
            || c == ')'
            || c == '&'
            || c == '|'
            || c == '"'
            || c == '\''
        {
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

        // 仅当冒号前为合法已知字段键时才按键值条件解析；未知前缀（如搜索时间 `12:34` 或 URL `https://`）回退为普通全文检索词
        if let Some(fk) = FilterKey::from_str(key_str) {
            let preserve_regex = mode == MatchMode::Regex;
            let val_start = colon_idx + 1;
            let (val, quoted, next_i) = if val_start < chars.len()
                && (chars[val_start] == '"' || chars[val_start] == '\'')
            {
                let q = chars[val_start];
                let (v, ni) = read_quoted(chars, val_start, q, preserve_regex)?;
                (v, true, ni)
            } else {
                let (v, ni) = read_bare_until_delim(chars, val_start, preserve_regex);
                (v, false, ni)
            };
            return Ok((
                Token::Term {
                    negated,
                    key: Some((fk, mode)),
                    value: val,
                    has_colon_key: true,
                    quoted,
                },
                next_i,
            ));
        }
    }

    let (val, next_i) = read_bare_until_delim(chars, i, false);
    Ok((
        Token::Term {
            negated,
            key: None,
            value: val,
            has_colon_key: false,
            quoted: false,
        },
        next_i,
    ))
}

/// 递归下降语法分析器：按 `|`（最低优先级）-> `&`/隐式邻接与 -> 括号/取反/原子谓词 的优先级构建 AST。
struct Parser {
    tokens: Vec<Token>,
    pos: usize,
    depth: usize,
    case_sensitive: bool,
    query_name: Option<String>,
}

impl Parser {
    /// 窥视当前指针位置的 Token 而不消费。
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.pos)
    }

    /// 消费并返回当前 Token，同时前移指针。
    fn next(&mut self) -> Option<Token> {
        let tok = self.tokens.get(self.pos).cloned();
        if tok.is_some() {
            self.pos += 1;
        }
        tok
    }

    /// 解析或表达式（`expr | expr`），扁平化为 `Expr::Or(Vec<Expr>)`。
    fn parse_or(&mut self) -> Result<Expr, String> {
        let mut items = vec![self.parse_and()?];
        while matches!(self.peek(), Some(Token::Or)) {
            self.next();
            items.push(self.parse_and()?);
        }
        if items.len() == 1 {
            Ok(items.pop().unwrap_or(Expr::True))
        } else {
            Ok(Expr::Or(items))
        }
    }

    /// 解析与表达式（显式 `expr & expr` 以及空格分隔的隐式邻接与），扁平化为 `Expr::And(Vec<Expr>)`。
    fn parse_and(&mut self) -> Result<Expr, String> {
        let mut items = vec![self.parse_primary()?];
        loop {
            match self.peek() {
                Some(Token::And) => {
                    self.next();
                    items.push(self.parse_primary()?);
                }
                // 相邻词项、左括号或一元取反 `-(...)` 之间默认按隐式 AND 组合
                Some(Token::Term { .. }) | Some(Token::LParen) | Some(Token::Not) => {
                    items.push(self.parse_primary()?);
                }
                _ => break,
            }
        }
        if items.len() == 1 {
            Ok(items.pop().unwrap_or(Expr::True))
        } else {
            Ok(Expr::And(items))
        }
    }

    /// 解析原子主表达式（括号子表达式、一元取反组或带可选取反前缀的词项）。
    fn parse_primary(&mut self) -> Result<Expr, String> {
        match self.next() {
            Some(Token::Not) => {
                self.depth += 1;
                if self.depth > MAX_QUERY_DEPTH {
                    return Err(format!("Query nesting too deep (> {})", MAX_QUERY_DEPTH));
                }
                let inner = self.parse_primary()?;
                self.depth -= 1;
                Ok(Expr::Not(Box::new(inner)))
            }
            Some(Token::LParen) => {
                self.depth += 1;
                if self.depth > MAX_QUERY_DEPTH {
                    return Err(format!("Query nesting too deep (> {})", MAX_QUERY_DEPTH));
                }
                let inner = self.parse_or()?;
                self.depth -= 1;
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
                quoted,
            }) => {
                // 输入未加引号的半截 `-tag:` 时直接视为恒真，避免被包成 `Not(True)` 导致日志列表闪空；
                // 显式 `-tag:""` 则保留为非空过滤语义
                if has_colon_key && !quoted && value.is_empty() {
                    return Ok(Expr::True);
                }
                let expr = self.build_term(key, value, has_colon_key, quoted)?;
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

    /// 将词法 `Term` 编译为对应的语义 `Expr`（含字段值校验、正则编译以及 `name:` 元信息提取）。
    fn build_term(
        &mut self,
        key: Option<(FilterKey, MatchMode)>,
        value: String,
        has_colon_key: bool,
        quoted: bool,
    ) -> Result<Expr, String> {
        if has_colon_key && !quoted && value.is_empty() {
            // 当用户刚输入 `tag:` 尚未键入过滤值时视为恒真条件，避免输入过程频繁报错或列表闪烁清空
            return Ok(Expr::True);
        }

        let Some((fk, mode)) = key else {
            // 无字段前缀时，仅对未加引号且长度 > 2 的 `/regex/` 按正则解析，避免误伤 `"/api/v1/"` 或裸 `"//"`
            let (matcher, _) =
                if !quoted && value.len() > 2 && value.starts_with('/') && value.ends_with('/') {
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
            FilterKey::From => {
                let bound = parse_time_bound(&value)?;
                Predicate::FromTime { bound }
            }
            FilterKey::To => {
                let bound = parse_time_bound(&value)?;
                Predicate::ToTime { bound }
            }
            FilterKey::Is => {
                let kind = match value.to_ascii_lowercase().as_str() {
                    "crash" => IsKind::Crash,
                    "stacktrace" => IsKind::Stacktrace,
                    "firebase" => IsKind::Firebase,
                    _ => {
                        return Err(format!(
                            "Unknown qualifier 'is:{value}' (expected crash, stacktrace, firebase)"
                        ));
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

/// 剥离时间字符串末尾可选的小数秒部分（如 `.123`、`.123456`），仅保留精确到秒的前缀。
fn strip_optional_fractional_secs(s: &str) -> &str {
    if let Some((head, frac)) = s.rsplit_once('.')
        && !frac.is_empty()
        && frac.chars().all(|c| c.is_ascii_digit())
    {
        return head;
    }
    s
}

/// 解析 `from:` / `to:` 时间边界，兼容 Unix 秒、`HH:MM:SS[.mmm]`、`YYYY-MM-DD_HH:MM:SS[.mmm]`、`YYYY-MM-DDTHH:MM:SS[.mmm]`。
fn parse_time_bound(raw: &str) -> Result<TimeBound, String> {
    use chrono::{NaiveDateTime, NaiveTime};
    let t = raw.trim();
    if let Ok(unix) = t.parse::<i64>() {
        return Ok(TimeBound::Absolute(unix));
    }
    let normalized = t.replace(['T', '_'], " ");
    let without_frac = strip_optional_fractional_secs(&normalized);
    if let Ok(ndt) = NaiveDateTime::parse_from_str(without_frac, "%Y-%m-%d %H:%M:%S") {
        return Ok(TimeBound::Absolute(
            crate::parser::local_naive_to_timestamp(ndt),
        ));
    }
    if let Ok(nt) = NaiveTime::parse_from_str(without_frac, "%H:%M:%S") {
        return Ok(TimeBound::TimeOfDay(nt));
    }
    Err(format!(
        "Invalid time '{raw}' (expected unix seconds, HH:MM:SS[.mmm], or YYYY-MM-DD_HH:MM:SS[.mmm])"
    ))
}

/// 解析时间跨度字面量（支持 `s`/`m`/`h`/`d` 后缀，如 `30s`、`5m`、`2h`、`1d`），换算为非负秒数。
fn parse_age_secs(raw: &str) -> Result<i64, String> {
    let trimmed = raw.trim();
    let mut chars = trimmed.chars();
    let Some(unit) = chars.next_back() else {
        return Err(format!(
            "Invalid age '{raw}' (expected e.g. 30s, 5m, 2h, 1d)"
        ));
    };
    let num_str = chars.as_str();
    if num_str.is_empty() {
        return Err(format!(
            "Invalid age '{raw}' (expected e.g. 30s, 5m, 2h, 1d)"
        ));
    }
    let num: i64 = num_str
        .parse()
        .map_err(|_| format!("Invalid age number '{raw}'"))?;
    if num < 0 {
        return Err(format!("Age cannot be negative '{raw}'"));
    }
    let multiplier: i64 = match unit.to_ascii_lowercase() {
        's' => 1,
        'm' => 60,
        'h' => 3600,
        'd' => 86_400,
        _ => return Err(format!("Invalid age unit in '{raw}' (use s, m, h, d)")),
    };
    num.checked_mul(multiplier)
        .ok_or_else(|| format!("Age value is too large: '{raw}'"))
}

/// 将用户查询字符串编译为可重复求值的 `CompiledQuery`。
/// 参数 `query` 为原始查询表达式，`case_sensitive` 控制文本与正则默认是否区分大小写。
/// 注意点：空查询会直接编译为恒真 `Expr::True`；若存在未消费的尾部 Token（如多余的 `)`）将返回语法错误。
pub fn compile_query(query: &str, case_sensitive: bool) -> Result<CompiledQuery, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(CompiledQuery {
            expr: Expr::True,
            case_sensitive,
            name: None,
            has_age_filter: false,
            has_negated_age: false,
            has_time_of_day_filter: false,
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
            has_time_of_day_filter: false,
        });
    }
    let mut parser = Parser {
        tokens,
        pos: 0,
        depth: 0,
        case_sensitive,
        query_name: None,
    };
    let expr = parser.parse_or()?;
    if parser.peek().is_some() {
        return Err("Unexpected trailing token in query".to_string());
    }
    let (has_age_filter, has_negated_age, has_time_of_day_filter) =
        inspect_expr_flags(&expr, false);
    Ok(CompiledQuery {
        expr,
        case_sensitive,
        name: parser.query_name,
        has_age_filter,
        has_negated_age,
        has_time_of_day_filter,
    })
}

/// 递归检查 AST 中是否包含 `age:`、取反 `age:` 以及纯 `TimeOfDay` 边界。
/// 传入 `negated` 追踪取反奇偶性，用于上层会话判断是否需要在时间推进时重新扫描早期日志。
fn inspect_expr_flags(expr: &Expr, negated: bool) -> (bool, bool, bool) {
    match expr {
        Expr::True => (false, false, false),
        Expr::Not(inner) => inspect_expr_flags(inner, !negated),
        Expr::And(items) | Expr::Or(items) => {
            let mut has_age = false;
            let mut has_neg = false;
            let mut has_tod = false;
            for item in items {
                let (h, n, t) = inspect_expr_flags(item, negated);
                has_age |= h;
                has_neg |= n;
                has_tod |= t;
            }
            (has_age, has_neg, has_tod)
        }
        Expr::Atom(Predicate::Age { .. }) => (true, negated, false),
        Expr::Atom(Predicate::FromTime {
            bound: TimeBound::TimeOfDay(_),
        })
        | Expr::Atom(Predicate::ToTime {
            bound: TimeBound::TimeOfDay(_),
        }) => (false, false, true),
        Expr::Atom(_) => (false, false, false),
    }
}

/// 递归克隆并预解析表达式 AST 中所有 `TimeBound::TimeOfDay` 为绝对 Unix 秒时间戳，
/// 避免大缓冲循环对每条日志重复执行 OS 本地时区转换。
fn bind_expr_time_anchor(expr: &Expr, anchor_date: Option<chrono::NaiveDate>) -> Expr {
    match expr {
        Expr::True => Expr::True,
        Expr::Not(inner) => Expr::Not(Box::new(bind_expr_time_anchor(inner, anchor_date))),
        Expr::And(items) => Expr::And(
            items
                .iter()
                .map(|e| bind_expr_time_anchor(e, anchor_date))
                .collect(),
        ),
        Expr::Or(items) => Expr::Or(
            items
                .iter()
                .map(|e| bind_expr_time_anchor(e, anchor_date))
                .collect(),
        ),
        Expr::Atom(Predicate::FromTime { bound }) => Expr::Atom(Predicate::FromTime {
            bound: TimeBound::Absolute(bound.resolve_sec(anchor_date)),
        }),
        Expr::Atom(Predicate::ToTime { bound }) => Expr::Atom(Predicate::ToTime {
            bound: TimeBound::Absolute(bound.resolve_sec(anchor_date)),
        }),
        Expr::Atom(other) => Expr::Atom(other.clone()),
    }
}

impl CompiledQuery {
    /// 将查询中所有纯 `HH:MM:SS` 时间边界一次性绑定为绝对 Unix 秒时间戳（不含时分秒边界时零拷贝借用 `self`）。
    pub fn bind_time_anchor(
        &self,
        anchor_date: Option<chrono::NaiveDate>,
    ) -> std::borrow::Cow<'_, CompiledQuery> {
        if !self.has_time_of_day_filter {
            return std::borrow::Cow::Borrowed(self);
        }
        std::borrow::Cow::Owned(CompiledQuery {
            expr: bind_expr_time_anchor(&self.expr, anchor_date),
            case_sensitive: self.case_sensitive,
            name: self.name.clone(),
            has_age_filter: self.has_age_filter,
            has_negated_age: self.has_negated_age,
            has_time_of_day_filter: false,
        })
    }

    /// 判断单条 `LogEntry` 在给定包名别名表 `aliases` 和当前参考时间戳 `now_sec` 下是否命中查询（不指定日期锚点，供单测使用）。
    #[cfg(test)]
    pub fn matches(&self, entry: &LogEntry, aliases: &PackageAliasMap, now_sec: i64) -> bool {
        self.matches_with_anchor(entry, aliases, now_sec, None)
    }

    /// 判断单条 `LogEntry` 是否命中查询，支持传入纯 `HH:MM:SS` 时间边界的锚定基准本地日期 `anchor_date`。
    pub fn matches_with_anchor(
        &self,
        entry: &LogEntry,
        aliases: &PackageAliasMap,
        now_sec: i64,
        anchor_date: Option<chrono::NaiveDate>,
    ) -> bool {
        eval_expr(
            &self.expr,
            entry,
            aliases,
            self.case_sensitive,
            now_sec,
            anchor_date,
        )
    }
}

/// 递归对布尔表达式 AST 进行短路求值。
fn eval_expr(
    expr: &Expr,
    entry: &LogEntry,
    aliases: &PackageAliasMap,
    case_sensitive: bool,
    now_sec: i64,
    anchor_date: Option<chrono::NaiveDate>,
) -> bool {
    match expr {
        Expr::True => true,
        Expr::Not(inner) => !eval_expr(inner, entry, aliases, case_sensitive, now_sec, anchor_date),
        Expr::And(items) => items
            .iter()
            .all(|e| eval_expr(e, entry, aliases, case_sensitive, now_sec, anchor_date)),
        Expr::Or(items) => items
            .iter()
            .any(|e| eval_expr(e, entry, aliases, case_sensitive, now_sec, anchor_date)),
        Expr::Atom(pred) => eval_pred(pred, entry, aliases, case_sensitive, now_sec, anchor_date),
    }
}

/// 对单个叶子谓词 `Predicate` 求值，匹配日志条目的对应字段或语义特征。
fn eval_pred(
    pred: &Predicate,
    entry: &LogEntry,
    aliases: &PackageAliasMap,
    case_sensitive: bool,
    now_sec: i64,
    anchor_date: Option<chrono::NaiveDate>,
) -> bool {
    match pred {
        Predicate::True => true,
        Predicate::Level { level, exact } => {
            // 进程启停分隔行和系统提示不具有真实日志级别，级别过滤器不应将其隐藏
            if entry.entry_type != crate::models::EntryType::Log {
                return true;
            }
            if *exact {
                entry.level == *level
            } else {
                entry.level >= *level
            }
        }
        Predicate::Age { max_age_secs } => {
            entry.timestamp_sec >= now_sec.saturating_sub(*max_age_secs)
        }
        Predicate::FromTime { bound } => entry.timestamp_sec >= bound.resolve_sec(anchor_date),
        Predicate::ToTime { bound } => entry.timestamp_sec <= bound.resolve_sec(anchor_date),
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
            FilterKey::Message => matcher.matches(&entry.message, case_sensitive),
            FilterKey::Line => {
                matcher.matches(&entry.message, case_sensitive)
                    || matcher.matches(&entry.tag, case_sensitive)
                    || matcher.matches(&entry.package_name, case_sensitive)
                    || matcher.matches(&entry.process_name, case_sensitive)
            }
            FilterKey::Process => matcher.matches(&entry.process_name, case_sensitive),
            FilterKey::Package => {
                // 在非正则模式下，优先检查查询值是否命中已配置的包名别名（如 `mine`、`eu`、`us`）
                if *mode != MatchMode::Regex
                    && let Some((_, targets)) = aliases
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
                // 若未能解析出应用包名（例如原生/系统守护进程），回退使用进程名参与包名过滤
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
            | FilterKey::From
            | FilterKey::To
            | FilterKey::Is
            | FilterKey::Name
            | FilterKey::Pid
            | FilterKey::Tid => true,
        },
    }
}

/// 将条目包名/进程名与别名展开后的目标包名列表进行匹配。
/// 支持 `*` 通配符匹配；非精确模式下，允许 `com.pkg:subproc` 形式的多进程子进程名命中主包名 `com.pkg`。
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
                || (candidate.len() > target.len()
                    && candidate.as_bytes()[target.len()] == b':'
                    && candidate.is_char_boundary(target.len())
                    && candidate[..target.len()].eq_ignore_ascii_case(target))
        }
    })
}

/// 零分配 ASCII 大小写不敏感子串匹配（当模式含非 ASCII 字符时回退为 Unicode 小写比较）。
pub(crate) fn contains_ignore_case(haystack: &str, needle_lower: &str) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    if needle_lower.is_ascii() {
        let h = haystack.as_bytes();
        let n = needle_lower.as_bytes();
        if n.len() > h.len() {
            return false;
        }
        let first = n[0];
        let limit = h.len() - n.len();
        let mut i = 0;
        while i <= limit {
            if h[i].to_ascii_lowercase() == first {
                let mut matched = true;
                for j in 1..n.len() {
                    if h[i + j].to_ascii_lowercase() != n[j] {
                        matched = false;
                        break;
                    }
                }
                if matched {
                    return true;
                }
            }
            i += 1;
        }
        false
    } else {
        haystack.to_lowercase().contains(needle_lower)
    }
}

/// 零堆分配的大小写不敏感通配符匹配（支持 `*` 匹配任意长度序列、`?` 匹配单字符）。
fn glob_match(pattern: &str, text: &str) -> bool {
    let p = pattern.as_bytes();
    let t = text.as_bytes();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_idx: Option<usize> = None;
    let mut match_ti = 0usize;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == b'?' || p[pi].eq_ignore_ascii_case(&t[ti])) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == b'*' {
            star_idx = Some(pi);
            match_ti = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_ti += 1;
            ti = match_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }
    pi == p.len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::EntryType;

    /// 构造测试用的最小 `LogEntry` 样本。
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

    /// 测试 `mine`/`eu`/`us` 包名别名展开、多进程 `:push` 匹配以及 `|`/`&` 组合查询。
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

    /// 测试精确匹配（`=:`）、取反正配（`-key~:`）以及时间窗口（`age:`）过滤逻辑。
    #[test]
    fn test_negation_regex_exact_and_age() {
        let aliases = PackageAliasMap::new();
        let e = sample_entry("OkHttp", "com.demo", LogLevel::Warn, "GET /api/v1/user");
        let q = compile_query("tag=:OkHttp -message~:/v2/ age:30s", false).unwrap();
        assert!(q.matches(&e, &aliases, 1700000010));
        assert!(!q.matches(&e, &aliases, 1700000100));
    }

    /// 测试级别过滤器不会隐藏进程启停横幅，但仍能正常过滤普通日志和跨包名横幅。
    #[test]
    fn test_level_filter_keeps_lifecycle_banners() {
        let aliases = PackageAliasMap::new();
        let mut e = sample_entry(
            "",
            "com.demo",
            LogLevel::Info,
            "PROCESS ENDED (1) for package com.demo",
        );
        e.entry_type = EntryType::ProcessEnded;
        assert!(
            compile_query("level:error", false)
                .unwrap()
                .matches(&e, &aliases, 0)
        );
        assert!(
            compile_query("package:com.demo level:error", false)
                .unwrap()
                .matches(&e, &aliases, 0)
        );
        assert!(
            !compile_query("package:other level:error", false)
                .unwrap()
                .matches(&e, &aliases, 0)
        );
        // 同样的级别过滤条件仍然会排除普通的 Info 级别日志。
        let log = sample_entry("Net", "com.demo", LogLevel::Info, "hello");
        assert!(
            !compile_query("level:error", false)
                .unwrap()
                .matches(&log, &aliases, 0)
        );
    }

    /// 测试 `pid:`、`tid:`、`buffer:` 过滤及非法数字参数时的报错行为。
    #[test]
    fn test_pid_tid_buffer_filters() {
        let aliases = PackageAliasMap::new();
        let mut e = sample_entry("Net", "com.demo", LogLevel::Info, "hello");
        e.pid = 4242;
        e.tid = 77;
        e.buffer = "crash".to_string();
        assert!(
            compile_query("pid:4242 tid:77 buffer:crash", false)
                .unwrap()
                .matches(&e, &aliases, 0)
        );
        assert!(
            !compile_query("pid:1", false)
                .unwrap()
                .matches(&e, &aliases, 0)
        );
        assert!(
            !compile_query("buffer:main", false)
                .unwrap()
                .matches(&e, &aliases, 0)
        );
        assert!(
            compile_query("-pid:1", false)
                .unwrap()
                .matches(&e, &aliases, 0)
        );
        assert!(compile_query("pid:abc", false).is_err());
    }

    /// 测试零分配通配符 `glob_match` 的 `*`、`?`、大小写不敏感及边界情况。
    #[test]
    fn test_glob_match_zero_alloc() {
        assert!(glob_match("com.app.eu*", "com.app.eu"));
        assert!(glob_match("com.app.eu*", "COM.APP.EU.beta"));
        assert!(glob_match("com.*.eu?", "com.demo.eua"));
        assert!(!glob_match("com.*.eu?", "com.demo.eu"));
        assert!(glob_match("*", "anything"));
        assert!(glob_match("", ""));
        assert!(!glob_match("", "a"));
    }

    /// 测试 `from:` / `to:` 绝对时间边界过滤。
    #[test]
    fn test_from_to_time_filters() {
        let aliases = PackageAliasMap::new();
        let e = sample_entry("Net", "com.demo", LogLevel::Info, "ping");
        assert!(
            compile_query("from:1699999990 to:1700000010", false)
                .unwrap()
                .matches(&e, &aliases, 1700000020)
        );
        assert!(
            !compile_query("from:1700000005", false)
                .unwrap()
                .matches(&e, &aliases, 1700000020)
        );
        assert!(
            !compile_query("to:1699999999", false)
                .unwrap()
                .matches(&e, &aliases, 1700000020)
        );
        assert!(compile_query("from:2026-12-18_10:00:00", false).is_ok());
        assert!(compile_query("from:not-a-time", false).is_err());
    }

    /// 测试 `name:` 查询命名提取与 `is:crash` 快捷谓词匹配。
    #[test]
    fn test_name_and_is_crash() {
        let aliases = PackageAliasMap::new();
        let e = sample_entry(
            "AndroidRuntime",
            "com.demo",
            LogLevel::Error,
            "FATAL EXCEPTION: main",
        );
        let q = compile_query("name:\"Crash Watch\" is:crash", false).unwrap();
        assert_eq!(q.name.as_deref(), Some("Crash Watch"));
        assert!(q.matches(&e, &aliases, 1700000010));
    }

    /// 回归测试：多字节中文单位与超大 `age:` 值必须安全返回 Err，不得发生 UTF-8 边界 panic 或整数溢出。
    #[test]
    fn test_age_multibyte_and_overflow_safe() {
        assert!(compile_query("age:5秒", false).is_err());
        assert!(compile_query("age:中文", false).is_err());
        assert!(compile_query("age:9999999999999999d", false).is_err());
        assert!(compile_query("age:s", false).is_err());
        assert!(compile_query("age:5m", false).is_ok());
    }

    /// 回归测试：括号组取反 `-(a | b)`、查询深度/长度限制以及长扁平化词项不栈溢出。
    #[test]
    fn test_negated_group_and_query_limits() {
        let aliases = PackageAliasMap::new();
        let e_a = sample_entry("Alpha", "com.demo", LogLevel::Info, "msg");
        let e_c = sample_entry("Gamma", "com.demo", LogLevel::Info, "msg");
        let q = compile_query("-(tag:Alpha | tag:Beta)", false).unwrap();
        assert!(!q.matches(&e_a, &aliases, 0));
        assert!(q.matches(&e_c, &aliases, 0));

        let q_combined = compile_query("level:info -(tag:Alpha | tag:Beta)", false).unwrap();
        assert!(!q_combined.matches(&e_a, &aliases, 0));
        assert!(q_combined.matches(&e_c, &aliases, 0));

        let deep = format!("{}{}{}", "(".repeat(70), "tag:A", ")".repeat(70));
        assert!(compile_query(&deep, false).is_err());
        assert!(compile_query(&"a".repeat(MAX_QUERY_BYTES + 10), false).is_err());

        let many_terms = (0..200)
            .map(|i| format!("msg{i}"))
            .collect::<Vec<_>>()
            .join(" ");
        assert!(compile_query(&many_terms, false).is_ok());
    }

    /// 回归测试：正则词法必须保留 `\d`、`\s`、`\.` 等反斜杠转义，避免静默退化为字面字符。
    #[test]
    fn test_regex_escapes_preserved_in_lexer() {
        let aliases = PackageAliasMap::new();
        let e_digits = sample_entry("com.demo", "com.demo", LogLevel::Info, "order 12345 ready");
        let e_letters = sample_entry("comXdemo", "com.demo", LogLevel::Info, "order ddd ready");

        let q_bare = compile_query(r"message~:\d+", false).unwrap();
        assert!(q_bare.matches(&e_digits, &aliases, 0));
        assert!(!q_bare.matches(&e_letters, &aliases, 0));

        let q_quoted = compile_query(r#"message~:"\d+""#, false).unwrap();
        assert!(q_quoted.matches(&e_digits, &aliases, 0));
        assert!(!q_quoted.matches(&e_letters, &aliases, 0));

        let q_slash = compile_query(r"/\s+12345\s+/", false).unwrap();
        assert!(q_slash.matches(&e_digits, &aliases, 0));
        assert!(!q_slash.matches(&e_letters, &aliases, 0));

        let q_dot = compile_query(r"tag~:^com\.demo$", false).unwrap();
        assert!(q_dot.matches(&e_digits, &aliases, 0));
        assert!(!q_dot.matches(&e_letters, &aliases, 0));
    }

    #[test]
    fn test_unicode_exact_and_incomplete_negated_terms() {
        let aliases = PackageAliasMap::new();
        let e = sample_entry("Übung", "com.demo", LogLevel::Info, "hello - world");

        let q_uni = compile_query("tag=:übung", false).unwrap();
        assert!(q_uni.matches(&e, &aliases, 0));

        let q_incomplete_neg = compile_query("-tag:", false).unwrap();
        assert!(q_incomplete_neg.matches(&e, &aliases, 0));

        // 显式引号空串不应被折叠为恒真：`-tag=:""`（精确匹配）应筛选 tag 非空，`-tag:""`（包含空串取反）恒假
        let e_empty_tag = sample_entry("", "com.demo", LogLevel::Info, "hello");
        let q_non_empty_tag = compile_query(r#"-tag=:"""#, false).unwrap();
        assert!(q_non_empty_tag.matches(&e, &aliases, 0));
        assert!(!q_non_empty_tag.matches(&e_empty_tag, &aliases, 0));
        let q_neg_contains_empty = compile_query(r#"-tag:"""#, false).unwrap();
        assert!(!q_neg_contains_empty.matches(&e, &aliases, 0));

        let q_bare_dash_paren = compile_query("(-)", false).unwrap();
        assert!(q_bare_dash_paren.matches(&e, &aliases, 0));
    }

    #[test]
    fn test_quoted_slash_path_and_double_slash_are_literal() {
        let aliases = PackageAliasMap::new();
        let e_path = sample_entry("Http", "com.demo", LogLevel::Info, "GET /api/v1/users");
        let e_no_slash = sample_entry("Http", "com.demo", LogLevel::Info, "GET apiXv1Yusers");
        let e_bracket = sample_entry("Path", "com.demo", LogLevel::Info, "dir /foo[bar/ end");
        let e_comment = sample_entry("Url", "com.demo", LogLevel::Info, "https://example.com");

        let q_quoted = compile_query(r#""/api/v1/""#, false).unwrap();
        assert!(q_quoted.matches(&e_path, &aliases, 0));
        assert!(!q_quoted.matches(&e_no_slash, &aliases, 0));

        let q_bracket = compile_query(r#""/foo[bar/""#, false).unwrap();
        assert!(q_bracket.matches(&e_bracket, &aliases, 0));
        assert!(!q_bracket.matches(&e_path, &aliases, 0));

        let q_double_slash = compile_query("//", false).unwrap();
        assert!(q_double_slash.matches(&e_comment, &aliases, 0));
        assert!(!q_double_slash.matches(&e_path, &aliases, 0));
    }

    #[test]
    fn test_line_matches_full_fields_and_time_bounds_support_ms_and_anchor_date() {
        let aliases = PackageAliasMap::new();
        let mut e = sample_entry(
            "PaymentTag",
            "com.acme.pay",
            LogLevel::Info,
            "order created",
        );
        // 锚定历史日期 2024-06-15 14:20:05 本地时间
        let hist_date = chrono::NaiveDate::from_ymd_opt(2024, 6, 15).unwrap();
        let hist_ts =
            crate::parser::local_naive_to_timestamp(hist_date.and_hms_opt(14, 20, 5).unwrap());
        e.timestamp_sec = hist_ts;

        // line: 检索整行（含 tag / package / process / message），而 message: 仅检索正文
        let q_line_tag = compile_query("line:PaymentTag", false).unwrap();
        let q_line_pkg = compile_query("line:com.acme.pay", false).unwrap();
        let q_msg_tag = compile_query("message:PaymentTag", false).unwrap();
        assert!(q_line_tag.matches(&e, &aliases, 0));
        assert!(q_line_pkg.matches(&e, &aliases, 0));
        assert!(!q_msg_tag.matches(&e, &aliases, 0));

        // from:/to: 兼容毫秒后缀，且纯 HH:MM:SS.mmm 支持按离线历史日期锚定
        let q_ms_abs = compile_query(
            r#"from:"2024-06-15 14:20:05.128" to:"2024-06-15 14:20:06.999""#,
            false,
        )
        .unwrap();
        assert!(q_ms_abs.matches(&e, &aliases, 0));

        let q_tod = compile_query("from:14:20:00.500 to:14:21:00.000", false).unwrap();
        assert!(q_tod.has_time_of_day_filter);
        assert!(q_tod.matches_with_anchor(&e, &aliases, 0, Some(hist_date)));
        let other_date = chrono::NaiveDate::from_ymd_opt(2024, 6, 16).unwrap();
        assert!(!q_tod.matches_with_anchor(&e, &aliases, 0, Some(other_date)));
    }
}
