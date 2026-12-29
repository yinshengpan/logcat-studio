/**
 * @file 查询语法工具单元测试
 * 验证查询语句高亮分词与自动补全（包名别名、过滤键、缓冲区及否定前缀）的正确性。
 */

import { describe, expect, it } from "vitest";
import {
  adjustQueryForDeviceSwitch,
  appendAndCondition,
  applyQuickLevelQuery,
  computeAutocomplete,
  detectActiveQuickLevel,
  extractConnectedWifiSerial,
  extractSinglePackageFromQuery,
  hasBufferFilter,
  isHideSystemBufferActive,
  quoteQueryValue,
  setPackageFilterQuery,
  setPidFilterQuery,
  setTimeBoundsQuery,
  toggleHideSystemBufferQuery,
  togglePackageAliasQuery,
  tokenizeQueryForHighlight,
} from "./querySyntax";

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
  // 意图：验证否定普通词项、否定正则、否定未知键均保持无损拼接不变量
  it("losslessly tokenizes negated plain terms and regexes without duplicating '-'", () => {
    const q = "-foo -/err/ -unknown:1";
    const tokens = tokenizeQueryForHighlight(q, {});
    expect(tokens.map((t) => t.text).join("")).toBe(q);
    expect(tokens.find((t) => t.text === "/err/")?.kind).toBe("regex");
  });

  it("extends replaceEnd to token boundary when autocompleting mid-token", () => {
    expect(quoteQueryValue("OkHttp")).toBe("OkHttp");
    expect(quoteQueryValue("Camera(0)")).toBe('"Camera(0)"');
    expect(quoteQueryValue('a"b\\c')).toBe('"a\\"b\\\\c"');
    // 正则转义保留模式：不对反斜杠双写
    expect(quoteQueryValue("\\d+\\s+err\\.code", true)).toBe("\\d+\\s+err\\.code");
    expect(quoteQueryValue("foo \\d+ bar", true)).toBe('"foo \\d+ bar"');
    expect(quoteQueryValue('say "hi" \\d+', true)).toBe('\'say "hi" \\d+\'');
    expect(quoteQueryValue('\\"foo\\" \'bar\'', true)).toBe('"\\"foo\\" \'bar\'"');
    expect(quoteQueryValue('\\\\"foo" \'bar\'', true)).toBe('"\\\\\\"foo\\" \'bar\'"');
    const items = computeAutocomplete(
      "tag:MainActivity",
      8,
      { tags: ["MainActivity", "MainFragment"], packages: [], processes: [] },
      {}
    );
    expect(items[0]?.replaceEnd).toBe("tag:MainActivity".length);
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

  // 意图：验证 buffer: 与 buf: 能列出 Android 与 iOS 日志缓冲区并按输入前缀过滤
  it("suggests log buffers for buffer: and buf:", () => {
    const all = computeAutocomplete("buffer:", 7, suggestions, {});
    expect(all.map((i) => i.label)).toEqual([
      "main",
      "system",
      "crash",
      "events",
      "radio",
      "app",
      "syslog",
    ]);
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

// 测试快捷级别切换与 Wi-Fi ADB 输出序列号提取工具函数
describe("querySyntax: quick levels and Wi-Fi serial", () => {
  it("detects active quick level modes", () => {
    expect(detectActiveQuickLevel("")).toBe("all");
    expect(detectActiveQuickLevel("tag:Net level:w")).toBe("warn");
    expect(detectActiveQuickLevel("level:warning")).toBe("warn");
    expect(detectActiveQuickLevel("package:mine level:error")).toBe("error");
    expect(detectActiveQuickLevel("is:crash tag:AndroidRuntime")).toBe("crash");
  });

  it("applies and toggles off quick level filters cleanly", () => {
    expect(applyQuickLevelQuery("tag:Net", "warn")).toBe("tag:Net level:warn");
    expect(applyQuickLevelQuery("tag:Net level:warn", "error")).toBe("tag:Net level:error");
    expect(applyQuickLevelQuery("tag:Net level:error", "error", true)).toBe("tag:Net");
    expect(applyQuickLevelQuery("is:crash tag:Net", "warn")).toBe("tag:Net level:warn");
    expect(applyQuickLevelQuery("level:error tag:Net", "all")).toBe("tag:Net");
    expect(applyQuickLevelQuery("package:mine", "crash")).toBe("package:mine is:crash");
    expect(applyQuickLevelQuery("package:mine is:crash", "crash", true)).toBe("package:mine");
  });

  it("extracts connected Wi-Fi ADB serial and rejects error outputs", () => {
    expect(extractConnectedWifiSerial("connected to 192.168.1.50:5555")).toBe("192.168.1.50:5555");
    expect(extractConnectedWifiSerial("already connected to 10.0.0.8:5555\n")).toBe("10.0.0.8:5555");
    expect(extractConnectedWifiSerial("cannot connect to 192.168.1.50:5555: Connection refused")).toBeNull();
    expect(extractConnectedWifiSerial("failed to connect to 192.168.1.50:5555")).toBeNull();
    expect(extractConnectedWifiSerial("unable to resolve host")).toBeNull();
  });

  it("replaces previous positive package filters when switching alias or package", () => {
    expect(
      togglePackageAliasQuery("package:com.google.android.googlequicksearchbox", "us")
    ).toBe("package:us");
    expect(
      togglePackageAliasQuery(
        "package:com.google.android.googlequicksearchbox level:error tag:Net -package:com.android.systemui",
        "us"
      )
    ).toBe("package:us level:error tag:Net -package:com.android.systemui");
    expect(togglePackageAliasQuery("package:a package:b tag:OkHttp", "us")).toBe(
      "package:us tag:OkHttp"
    );
    expect(togglePackageAliasQuery('pkg=:foo package~:"^bar.*" level:warn', "us")).toBe(
      "package:us level:warn"
    );
    expect(togglePackageAliasQuery("package:us level:error", "us")).toBe("level:error");
    expect(setPackageFilterQuery("package:us level:warn", "com.demo.app")).toBe(
      "package:com.demo.app level:warn"
    );
    // 紧邻括号 / 逻辑运算符时应正确替换并清理悬空运算符
    expect(applyQuickLevelQuery("(level:error | tag:Foo)", "warn")).toBe("(tag:Foo) level:warn");
    expect(applyQuickLevelQuery("tag:Foo&level:warn", "all")).toBe("tag:Foo");
    expect(togglePackageAliasQuery("(package:mine)", "mine")).toBe("");
    expect(togglePackageAliasQuery("package:a | level:error", "us")).toBe("package:us level:error");
    expect(togglePackageAliasQuery("package:mine&tag:Foo", "mine")).toBe("tag:Foo");
  });

  it("sorts tag/package/process autocomplete prefix matches first and quotes process names", () => {
    const tagItems = computeAutocomplete(
      "tag:Main",
      8,
      { tags: ["AbcMain", "MainActivity", "MyMainView", "Main"], packages: [], processes: [] },
      { mine: [] }
    );
    expect(tagItems.map((i) => i.label)).toEqual(["Main", "MainActivity", "AbcMain", "MyMainView"]);

    const procItems = computeAutocomplete(
      "process:com",
      11,
      { tags: [], packages: [], processes: ["x.com.app", "com.demo app"] },
      { mine: [] }
    );
    expect(procItems[0].label).toBe("com.demo app");
    expect(procItems[0].insertText).toBe('"com.demo app"');

    const aliasItems = computeAutocomplete(
      "package:m",
      9,
      { tags: [], packages: ["com.my.app"], processes: [] },
      { mine: [] }
    );
    expect(aliasItems[0].isUnconfiguredAlias).toBe(true);
  });

  it("safely appends AND conditions, replaces PID, and updates time bounds", () => {
    expect(appendAndCondition("package:mine | level:error", "-tag=:Noise")).toBe(
      "(package:mine | level:error) -tag=:Noise"
    );
    expect(appendAndCondition('message:"a | b" tag:Foo', "-tag=:Noise")).toBe(
      'message:"a | b" tag:Foo -tag=:Noise'
    );
    expect(appendAndCondition("(a | b) tag:Foo", "-tag=:Noise")).toBe(
      "(a | b) tag:Foo -tag=:Noise"
    );

    expect(setPidFilterQuery("package:mine pid:100 tag:Net", 200)).toBe(
      "package:mine tag:Net pid:200"
    );
    expect(setPidFilterQuery("package:mine pid:100", null)).toBe("package:mine");

    expect(
      setTimeBoundsQuery("from:12:00:00 to:12:05:00 tag:Net", { from: "12:01:00" })
    ).toBe("to:12:05:00 tag:Net from:12:01:00");
    expect(
      setTimeBoundsQuery("package:mine | level:error", {
        from: "2026-12-19_12:00:00",
        to: "2026-12-19_12:00:10",
      })
    ).toBe("(package:mine | level:error) from:2026-12-19_12:00:00 to:2026-12-19_12:00:10");

    expect(extractSinglePackageFromQuery("package:com.acme.demo level:error", { mine: [] })).toBe(
      "com.acme.demo"
    );
    expect(extractSinglePackageFromQuery("package:mine", { mine: ["com.acme.mine"] })).toBe(
      "com.acme.mine"
    );
    expect(extractSinglePackageFromQuery("package:mine", { mine: ["com.a", "com.b"] })).toBeNull();
  });

  it("preserves quoted literals during query rewrites, handles case-insensitive/wildcard aliases, and quotes spaced process names", () => {
    // 引号内部的 pid: / from: / package: / level: 字面量不得被误删或误提取
    expect(setPidFilterQuery('message:"pid:123" pid:456', 789)).toBe(
      'message:"pid:123" pid:789'
    );
    expect(
      setTimeBoundsQuery("message:\"from:10:00:00\" from:'11:00:00' to:'11:05:00'", {
        from: "12:00:00",
      })
    ).toBe("message:\"from:10:00:00\" to:'11:05:00' from:12:00:00");
    expect(setPackageFilterQuery('message:"package:com.fake.app" tag:Net', "my proc")).toBe(
      'package:"my proc" message:"package:com.fake.app" tag:Net'
    );
    expect(
      extractSinglePackageFromQuery('message:"package:com.fake.app" tag:Net', { mine: [] })
    ).toBeNull();
    // 别名大小写不敏感，且混合通配符的多目标别名必须拒绝提取
    expect(extractSinglePackageFromQuery("package:myapp", { MyApp: ["com.acme.one"] })).toBe(
      "com.acme.one"
    );
    expect(
      extractSinglePackageFromQuery("package:mine", { mine: ["com.acme.one", "com.acme.*"] })
    ).toBeNull();
  });

  it("toggles -buffer:system without touching quoted literals", () => {
    expect(isHideSystemBufferActive("package:mine")).toBe(false);
    expect(isHideSystemBufferActive('message:"-buffer:system" package:mine')).toBe(false);
    expect(isHideSystemBufferActive("package:mine -buffer:system")).toBe(true);
    expect(isHideSystemBufferActive("-buf:SYSTEM package:mine")).toBe(true);

    expect(toggleHideSystemBufferQuery("package:mine")).toBe("package:mine -buffer:system");
    expect(toggleHideSystemBufferQuery("package:mine | level:error")).toBe(
      "(package:mine | level:error) -buffer:system"
    );
    expect(toggleHideSystemBufferQuery("package:mine -buffer:system")).toBe("package:mine");
    expect(toggleHideSystemBufferQuery('message:"-buffer:system" -buf:system')).toBe(
      'message:"-buffer:system"'
    );

    expect(hasBufferFilter("package:mine")).toBe(false);
    expect(hasBufferFilter('message:"buffer:system"')).toBe(false);
    expect(hasBufferFilter("package:mine -buffer:system")).toBe(true);
    expect(hasBufferFilter("buf:app")).toBe(true);
    expect(hasBufferFilter("buffer=:system")).toBe(true);
  });

  it("includes iOS app and syslog buffers in buffer: autocomplete", () => {
    const empty = { tags: [], packages: [], processes: [] };
    const all = computeAutocomplete("buffer:", 7, empty, {}).map((i) => i.insertText);
    expect(all).toContain("app");
    expect(all).toContain("syslog");
    expect(all).toContain("system");
    expect(
      computeAutocomplete("buf:sy", 6, empty, {}).map((i) => i.insertText)
    ).toEqual(["system", "syslog"]);
  });

  it("adjusts queries through generic QuerySwitchPolicy hooks", () => {
    const androidPolicy = { kind: "android" };
    const iosPolicy = {
      kind: "ios",
      adjustQueryOnEnter: (q: string, prevKind: string) =>
        prevKind !== "ios" && !hasBufferFilter(q) ? toggleHideSystemBufferQuery(q) : undefined,
      adjustQueryOnLeave: (q: string, nextKind: string) =>
        nextKind !== "ios" && nextKind !== "offline" && isHideSystemBufferActive(q)
          ? toggleHideSystemBufferQuery(q)
          : undefined,
    };
    const offlinePolicy = { kind: "offline" };

    expect(adjustQueryForDeviceSwitch(androidPolicy, iosPolicy, "")).toBe("-buffer:system");
    expect(adjustQueryForDeviceSwitch(androidPolicy, iosPolicy, "buffer:app")).toBeUndefined();
    expect(
      adjustQueryForDeviceSwitch(iosPolicy, androidPolicy, "package:mine -buffer:system")
    ).toBe("package:mine");
    expect(adjustQueryForDeviceSwitch(iosPolicy, offlinePolicy, "-buffer:system")).toBeUndefined();
    expect(
      adjustQueryForDeviceSwitch(iosPolicy, androidPolicy, 'message:"-buffer:system"')
    ).toBeUndefined();
    expect(adjustQueryForDeviceSwitch(iosPolicy, iosPolicy, "")).toBeUndefined();
  });
});
