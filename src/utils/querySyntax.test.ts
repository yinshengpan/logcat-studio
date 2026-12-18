/**
 * @file 查询语法工具单元测试
 * 验证查询语句高亮分词与自动补全（包名别名、过滤键、缓冲区及否定前缀）的正确性。
 */

import { describe, expect, it } from "vitest";
import { computeAutocomplete, tokenizeQueryForHighlight } from "./querySyntax";

// 测试基础查询高亮与包名别名补全行为
describe("querySyntax", () => {
  const aliases = {
    mine: ["com.demo.app"],
    eu: ["com.demo.app.eu"],
    us: ["com.demo.app.us"],
  };

  // 意图：验证复合布尔表达式中的过滤键、正则修饰符、逻辑操作符及自定义包名别名能被准确分类高亮
  it("highlights keys, modifiers, operators, and custom package aliases", () => {
    const tokens = tokenizeQueryForHighlight(
      '(package:eu | package:us) & -tag~:"^Http.*" level:error',
      aliases
    );
    expect(tokens.some((t) => t.kind === "alias" && t.text === "eu")).toBe(true);
    expect(tokens.some((t) => t.kind === "alias" && t.text === "us")).toBe(true);
    expect(tokens.some((t) => t.kind === "key" && t.text === "tag")).toBe(true);
    expect(tokens.some((t) => t.kind === "regex")).toBe(true);
    expect(tokens.some((t) => t.kind === "operator" && t.text === "|")).toBe(true);
  });

  // 意图：验证输入 package: 前缀时优先提示匹配的别名，并在 detail 中展示映射包名
  it("suggests configured aliases for package: prefix", () => {
    const suggestions = {
      tags: ["OkHttp"],
      packages: ["com.demo.app.eu", "com.android.systemui"],
      processes: [],
    };
    const items = computeAutocomplete("package:e", 9, suggestions, aliases);
    expect(items[0].kind).toBe("alias");
    expect(items[0].label).toBe("eu");
    expect(items[0].detail).toContain("com.demo.app.eu");
  });
});

// 测试新增过滤键 pid / tid / buffer（含缩写 buf）的高亮与补全逻辑
describe("querySyntax: pid / tid / buffer", () => {
  const suggestions = { tags: [], packages: [], processes: [] };

  // 意图：验证 pid、tid、buffer 与 buf 均被识别为语法关键字 key
  it("highlights pid, tid, buffer and buf as keys", () => {
    for (const key of ["pid", "tid", "buffer", "buf"]) {
      const tokens = tokenizeQueryForHighlight(`${key}:1`, {});
      expect(tokens.some((t) => t.kind === "key" && t.text === key)).toBe(true);
    }
  });

  // 意图：验证输入首字母前缀时能在键名补全列表中推荐 pid: / tid: / buffer:
  it("suggests the new keys when typing a key prefix", () => {
    const labels = computeAutocomplete("p", 1, suggestions, {}).map((i) => i.label);
    expect(labels).toContain("pid:");
    expect(computeAutocomplete("t", 1, suggestions, {}).map((i) => i.label)).toContain("tid:");
    expect(computeAutocomplete("b", 1, suggestions, {}).map((i) => i.label)).toContain("buffer:");
  });

  // 意图：验证 buffer: 与 buf: 能列出五类日志缓冲区并按输入前缀过滤
  it("suggests log buffers for buffer: and buf:", () => {
    const all = computeAutocomplete("buffer:", 7, suggestions, {});
    expect(all.map((i) => i.label)).toEqual(["main", "system", "crash", "events", "radio"]);
    expect(all.every((i) => i.kind === "buffer")).toBe(true);

    const filtered = computeAutocomplete("buf:c", 5, suggestions, {});
    expect(filtered.map((i) => i.label)).toEqual(["crash"]);
  });

  // 意图：验证带否定前缀 `-buffer:` 时补全仍可匹配且 replaceStart 精确定位在冒号之后，保留 `-buffer:`
  it("supports negation with the new keys", () => {
    const items = computeAutocomplete("-buffer:r", 9, suggestions, {});
    expect(items.map((i) => i.label)).toEqual(["radio"]);
    expect(items[0].replaceStart).toBe("-buffer:".length);
  });
});
