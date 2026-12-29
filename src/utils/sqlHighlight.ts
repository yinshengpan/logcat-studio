/**
 * @file SQLite 词法高亮分词与标识符安全引用工具。
 * 供 `SqliteViewer` 双层高亮编辑器与 `SqlGuideModal` 示例代码块共用，
 * 保证编辑区与说明弹窗的 SQL 配色规则完全一致，且分词结果对原始文本 100% 字符保真。
 */

export type SqlTokenKind =
  | "keyword"
  | "function"
  | "string"
  | "number"
  | "comment"
  | "identifier"
  | "operator"
  | "plain";

export interface SqlToken {
  kind: SqlTokenKind;
  text: string;
}

/** 语法 Token 对应的 CSS 类名（`plain` 返回 `null`，直接渲染裸文本节点） */
export const SQL_TOKEN_CLASS: Record<SqlTokenKind, string | null> = {
  keyword: "sql-tok-kw",
  function: "sql-tok-fn",
  string: "sql-tok-str",
  number: "sql-tok-num",
  comment: "sql-tok-cmt",
  identifier: "sql-tok-id",
  operator: "sql-tok-op",
  plain: null,
};

/** 常见 SQLite 关键词集合（统一大写比对） */
const SQL_KEYWORDS = new Set([
  "SELECT",
  "FROM",
  "WHERE",
  "WITH",
  "RECURSIVE",
  "AS",
  "DISTINCT",
  "ALL",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "OUTER",
  "CROSS",
  "NATURAL",
  "ON",
  "USING",
  "GROUP",
  "BY",
  "HAVING",
  "ORDER",
  "ASC",
  "DESC",
  "NULLS",
  "FIRST",
  "LAST",
  "LIMIT",
  "OFFSET",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "AND",
  "OR",
  "NOT",
  "IN",
  "IS",
  "NULL",
  "TRUE",
  "FALSE",
  "LIKE",
  "GLOB",
  "MATCH",
  "REGEXP",
  "ESCAPE",
  "BETWEEN",
  "EXISTS",
  "CAST",
  "COLLATE",
  "PRAGMA",
  "EXPLAIN",
  "QUERY",
  "PLAN",
  "OVER",
  "PARTITION",
  "ROWS",
  "RANGE",
  "GROUPS",
  "UNBOUNDED",
  "PRECEDING",
  "FOLLOWING",
  "CURRENT",
  "ROW",
  "WINDOW",
  "FILTER",
  "VALUES",
  "INDEXED",
  "ISNULL",
  "NOTNULL",
  "INSERT",
  "INTO",
  "UPDATE",
  "SET",
  "DELETE",
  "CREATE",
  "TABLE",
  "VIEW",
  "INDEX",
  "TRIGGER",
  "DROP",
  "ALTER",
  "ADD",
  "COLUMN",
  "RENAME",
  "TO",
  "ATTACH",
  "DETACH",
  "VACUUM",
  "REINDEX",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "PRIMARY",
  "KEY",
  "FOREIGN",
  "REFERENCES",
  "UNIQUE",
  "CHECK",
  "DEFAULT",
  "CONSTRAINT",
  "AUTOINCREMENT",
  "INTEGER",
  "TEXT",
  "REAL",
  "BLOB",
  "NUMERIC",
  "BOOLEAN",
  "VARCHAR",
]);

/** 常见 SQLite 聚合 / 标量 / JSON / 时间 / 窗口函数集合（统一大写比对） */
const SQL_FUNCTIONS = new Set([
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "COALESCE",
  "IFNULL",
  "NULLIF",
  "IIF",
  "LENGTH",
  "SUBSTR",
  "SUBSTRING",
  "INSTR",
  "LOWER",
  "UPPER",
  "TRIM",
  "LTRIM",
  "RTRIM",
  "REPLACE",
  "PRINTF",
  "FORMAT",
  "ABS",
  "ROUND",
  "TYPEOF",
  "HEX",
  "QUOTE",
  "GROUP_CONCAT",
  "DATE",
  "TIME",
  "DATETIME",
  "JULIANDAY",
  "UNIXEPOCH",
  "STRFTIME",
  "JSON",
  "JSON_EXTRACT",
  "JSON_TYPE",
  "JSON_ARRAY_LENGTH",
  "JSON_EACH",
  "JSON_TREE",
  "JSON_VALID",
  "ROW_NUMBER",
  "RANK",
  "DENSE_RANK",
  "LAG",
  "LEAD",
  "FIRST_VALUE",
  "LAST_VALUE",
  "NTILE",
  "TOTAL",
  "UNICODE",
  "CHAR",
  "ZEROBLOB",
  "CHANGES",
  "RANDOM",
]);

/** 多字符运算符优先匹配列表 */
const MULTI_CHAR_OPS = ["->>", "->", "<>", "!=", "<=", ">=", "||", "<<", ">>", "=="];

const SINGLE_CHAR_OPS = new Set(["=", "<", ">", "+", "-", "*", "/", "%", "&", "|", "~"]);

function isIdentStart(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_";
}

function isIdentPart(ch: string): boolean {
  return (
    isIdentStart(ch) ||
    (ch >= "0" && ch <= "9") ||
    ch === "$"
  );
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isHexDigit(ch: string): boolean {
  return isDigit(ch) || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function pushToken(out: SqlToken[], kind: SqlTokenKind, text: string): void {
  if (!text) return;
  if (kind === "plain" && out.length > 0 && out[out.length - 1].kind === "plain") {
    out[out.length - 1].text += text;
    return;
  }
  out.push({ kind, text });
}

function scanQuoted(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

function scanNumber(sql: string, start: number): number {
  let i = start;
  if (sql[i] === "0" && (sql[i + 1] === "x" || sql[i + 1] === "X") && i + 2 < sql.length && isHexDigit(sql[i + 2])) {
    i += 2;
    while (i < sql.length && isHexDigit(sql[i])) i += 1;
    return i;
  }
  if (sql[i] === ".") {
    i += 1;
    while (i < sql.length && isDigit(sql[i])) i += 1;
  } else {
    while (i < sql.length && isDigit(sql[i])) i += 1;
    if (sql[i] === ".") {
      i += 1;
      while (i < sql.length && isDigit(sql[i])) i += 1;
    }
  }
  if ((sql[i] === "e" || sql[i] === "E") && i + 1 < sql.length) {
    let exp = i + 1;
    if (sql[exp] === "+" || sql[exp] === "-") exp += 1;
    if (exp < sql.length && isDigit(sql[exp])) {
      i = exp;
      while (i < sql.length && isDigit(sql[i])) i += 1;
    }
  }
  return i;
}

/**
 * 将 SQLite 语句切分为带语法类别的 Token 流。
 * 不抛异常且对未闭合注释/字符串安全降级；拼接所有 token.text 恒等于原始输入。
 */
export function tokenizeSqlForHighlight(sql: string): SqlToken[] {
  const out: SqlToken[] = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";

    // 单行注释：-- ...（不含换行符）
    if (ch === "-" && next === "-") {
      let end = i + 2;
      while (end < len && sql[end] !== "\n") end += 1;
      pushToken(out, "comment", sql.slice(i, end));
      i = end;
      continue;
    }

    // 块注释：/* ... */（未闭合时消费至末尾）
    if (ch === "/" && next === "*") {
      const closeIdx = sql.indexOf("*/", i + 2);
      const end = closeIdx === -1 ? len : closeIdx + 2;
      pushToken(out, "comment", sql.slice(i, end));
      i = end;
      continue;
    }

    // 单引号字符串字面量（支持 '' 转义）
    if (ch === "'") {
      const end = scanQuoted(sql, i, "'");
      pushToken(out, "string", sql.slice(i, end));
      i = end;
      continue;
    }

    // 双引号 / 反引号标识符（支持双写转义）
    if (ch === '"' || ch === "`") {
      const end = scanQuoted(sql, i, ch);
      pushToken(out, "identifier", sql.slice(i, end));
      i = end;
      continue;
    }

    // SQLite 方括号标识符 [...]
    if (ch === "[") {
      const closeIdx = sql.indexOf("]", i + 1);
      const end = closeIdx === -1 ? len : closeIdx + 1;
      pushToken(out, "identifier", sql.slice(i, end));
      i = end;
      continue;
    }

    // 数字字面量（避免把标识符后缀数字或字段名误判为数字）
    const prev = i > 0 ? sql[i - 1] : "";
    const startsNumber =
      (isDigit(ch) || (ch === "." && isDigit(next))) && (!prev || !isIdentPart(prev));
    if (startsNumber) {
      const end = scanNumber(sql, i);
      pushToken(out, "number", sql.slice(i, end));
      i = end;
      continue;
    }

    // 标识符 / 关键词 / 函数调用
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < len && isIdentPart(sql[end])) end += 1;
      const word = sql.slice(i, end);
      const upper = word.toUpperCase();

      let lookahead = end;
      while (lookahead < len && isWhitespace(sql[lookahead])) lookahead += 1;
      const followedByParen = sql[lookahead] === "(";

      if (SQL_FUNCTIONS.has(upper) && followedByParen) {
        pushToken(out, "function", word);
      } else if (followedByParen && !SQL_KEYWORDS.has(upper)) {
        pushToken(out, "function", word);
      } else if (SQL_KEYWORDS.has(upper)) {
        pushToken(out, "keyword", word);
      } else if (SQL_FUNCTIONS.has(upper)) {
        pushToken(out, "function", word);
      } else {
        pushToken(out, "plain", word);
      }
      i = end;
      continue;
    }

    // 多字符运算符
    let matchedMulti = "";
    for (const op of MULTI_CHAR_OPS) {
      if (sql.startsWith(op, i)) {
        matchedMulti = op;
        break;
      }
    }
    if (matchedMulti) {
      pushToken(out, "operator", matchedMulti);
      i += matchedMulti.length;
      continue;
    }

    // 单字符运算符
    if (SINGLE_CHAR_OPS.has(ch)) {
      pushToken(out, "operator", ch);
      i += 1;
      continue;
    }

    // 其他空白 / 标点合并为 plain
    pushToken(out, "plain", ch);
    i += 1;
  }

  return out;
}

const SIMPLE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 将 SQLite 表名/列名安全格式化为 SQL 标识符：
 * 普通非关键词标识符原样返回；含特殊字符或命中关键词时使用双引号包裹并转义 `"`。
 */
export function quoteSqlIdentifier(name: string): string {
  if (SIMPLE_IDENT_RE.test(name) && !SQL_KEYWORDS.has(name.toUpperCase())) {
    return name;
  }
  return `"${name.replace(/"/g, '""')}"`;
}
