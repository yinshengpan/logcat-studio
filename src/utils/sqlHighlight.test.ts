/**
 * @file SQLite 词法高亮分词与标识符转义单元测试。
 */
import { describe, expect, it } from "vitest";
import { quoteSqlIdentifier, tokenizeSqlForHighlight } from "./sqlHighlight";

function joinTokens(sql: string): string {
  return tokenizeSqlForHighlight(sql)
    .map((t) => t.text)
    .join("");
}

describe("tokenizeSqlForHighlight", () => {
  it("对复杂多行 SQL 严格保持原始文本 100% 字符保真", () => {
    const sample = `-- 最近日志统计
WITH recent AS (
  SELECT "user id", payload ->> '$.name' AS name, 0x1a AS flags, 3.14e-2 AS ratio
  FROM [event_logs] AS e /* block
    comment */
  WHERE e.msg LIKE '%it''s ok%'
    AND e.cost >= 10
    AND e.code != 0
)
SELECT name, count(*) AS cnt
FROM recent
GROUP BY name
ORDER BY cnt DESC
LIMIT 50;
`;
    expect(joinTokens(sample)).toBe(sample);
  });

  it("正确区分关键词、函数、字符串、数字、注释、标识符与运算符", () => {
    const tokens = tokenizeSqlForHighlight(
      "select COUNT(*), replace(name, 'a''b', ''), \"order\", 42, .5, 0xFF, payload->'$.x', payload->>'$.y' -- tail"
    );

    expect(tokens.filter((t) => t.kind === "keyword").map((t) => t.text)).toEqual(["select"]);
    expect(tokens.filter((t) => t.kind === "function").map((t) => t.text)).toEqual([
      "COUNT",
      "replace",
    ]);
    expect(tokens.filter((t) => t.kind === "string").map((t) => t.text)).toEqual([
      "'a''b'",
      "''",
      "'$.x'",
      "'$.y'",
    ]);
    expect(tokens.filter((t) => t.kind === "identifier").map((t) => t.text)).toEqual(['"order"']);
    expect(tokens.filter((t) => t.kind === "number").map((t) => t.text)).toEqual([
      "42",
      ".5",
      "0xFF",
    ]);
    expect(tokens.filter((t) => t.kind === "operator").map((t) => t.text)).toEqual([
      "*",
      "->",
      "->>",
    ]);
    expect(tokens.filter((t) => t.kind === "comment").map((t) => t.text)).toEqual(["-- tail"]);
  });

  it("核心关键词后紧跟括号仍识别为 keyword，自定义函数调用识别为 function", () => {
    const tokens = tokenizeSqlForHighlight("SELECT CAST(x AS INTEGER), my_helper(x) FROM t WHERE EXISTS (SELECT 1)");
    const kindOf = (word: string) => tokens.find((t) => t.text === word)?.kind;
    expect(kindOf("CAST")).toBe("keyword");
    expect(kindOf("EXISTS")).toBe("keyword");
    expect(kindOf("my_helper")).toBe("function");
    expect(kindOf("INTEGER")).toBe("keyword");
  });

  it("未闭合块注释与未闭合字符串安全消费至末尾且不死循环", () => {
    const unclosedComment = "SELECT 1 /* never closed";
    expect(joinTokens(unclosedComment)).toBe(unclosedComment);
    const commentTokens = tokenizeSqlForHighlight(unclosedComment);
    expect(commentTokens[commentTokens.length - 1]).toEqual({
      kind: "comment",
      text: "/* never closed",
    });

    const unclosedString = "SELECT 'unterminated '' value";
    expect(joinTokens(unclosedString)).toBe(unclosedString);
    const stringTokens = tokenizeSqlForHighlight(unclosedString);
    expect(stringTokens[stringTokens.length - 1]).toEqual({
      kind: "string",
      text: "'unterminated '' value",
    });
  });

  it("连续 plain 文本会被合并以减少 DOM 节点", () => {
    const tokens = tokenizeSqlForHighlight("foo,   bar\n  baz");
    expect(tokens).toEqual([{ kind: "plain", text: "foo,   bar\n  baz" }]);
  });

  it("PRAGMA 与 EXPLAIN QUERY PLAN 正确高亮", () => {
    const pragmaTokens = tokenizeSqlForHighlight("PRAGMA table_info('users');");
    expect(pragmaTokens[0]).toEqual({ kind: "keyword", text: "PRAGMA" });
    expect(pragmaTokens[2]).toEqual({ kind: "function", text: "table_info" });

    const explainTokens = tokenizeSqlForHighlight("EXPLAIN QUERY PLAN SELECT * FROM users");
    expect(explainTokens.filter((t) => t.kind === "keyword").map((t) => t.text)).toEqual([
      "EXPLAIN",
      "QUERY",
      "PLAN",
      "SELECT",
      "FROM",
    ]);
  });
});

describe("quoteSqlIdentifier", () => {
  it("普通非关键词标识符原样返回，关键词与特殊字符安全加双引号并转义", () => {
    expect(quoteSqlIdentifier("user_events")).toBe("user_events");
    expect(quoteSqlIdentifier("table")).toBe('"table"');
    expect(quoteSqlIdentifier("my table")).toBe('"my table"');
    expect(quoteSqlIdentifier('a"b')).toBe('"a""b"');
  });
});
