/**
 * @file 日志格式化工具单元测试
 * 验证字节换算、级别简写、定宽截断、JSON 载荷提取、整行文本拼接及折叠规则匹配逻辑。
 */

import { describe, expect, it } from "vitest";
import {
  extractFirstJsonPayload,
  extractJsonFromChunks,
  findFirstJsonSlice,
  findLargestJsonInChunks,
  formatBytes,
  formatCompactCount,
  formatDeltaTime,
  formatJsonSlice,
  formatLogEntryAsText,
  formatMissingChunkIndices,
  hasUnclosedJsonStart,
  levelShort,
  padOrTruncate,
  parseChunkHeader,
  sanitizeDownloadFilename,
} from "./formatters";
import { LogEntry, STANDARD_FORMATTING } from "../types";

/** 构造测试用标准 LogEntry 对象的工厂辅助函数 */
function entry(over: Partial<LogEntry> = {}): LogEntry {
  return {
    id: 1,
    entryType: "log",
    timestampSec: 1_700_000_000,
    timestampNanos: 0,
    pid: 10,
    tid: 11,
    level: "INFO",
    tag: "Net",
    packageName: "com.demo",
    processName: "com.demo",
    message: "hello",
    isCrash: false,
    isStacktrace: false,
    lineCount: 1,
    ...over,
  };
}

// 测试日志展示相关的基础格式化函数
describe("formatters", () => {
  // 意图：验证 B / KB / MB 三档字节大小的单位换算与小数精度
  it("formats bytes with units", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.00 MB");
  });

  // 意图：验证日志级别到单字母缩写（W / A）的映射准确性
  it("maps levels to a single letter", () => {
    expect(levelShort("WARN")).toBe("W");
    expect(levelShort("ASSERT")).toBe("A");
  });

  // 意图：验证定宽对齐时的右侧补空格、超长省略号截断及极窄宽度直接裁剪行为
  it("pads and truncates to a fixed width", () => {
    expect(padOrTruncate("ab", 4)).toBe("ab  ");
    expect(padOrTruncate("abcdef", 4)).toBe("abc…");
    expect(padOrTruncate("abcdef", 2)).toBe("ab");
  });

  // 意图：验证行内任意位置（开头、中间、末尾）的有意义 JSON 提取、前置非结构化容器跳过与各类误报拦截
  it("extracts and pretty-prints meaningful JSON payloads anywhere in a log line", () => {
    expect(
      extractFirstJsonPayload('[OkHttp] <-- 200 {"code":200,"data":{"id":1}}')
    ).toBe(JSON.stringify({ code: 200, data: { id: 1 } }, null, 2));
    expect(
      extractFirstJsonPayload(
        'mqtt_protocol deviceUpdate dataId: bfbdfb979ad38cbcbcfb4q payload: {"data":{"dps":{"106":"1"}},"protocol":4,"t":1797823346} fromCloud: true'
      )
    ).toBe(
      JSON.stringify({ data: { dps: { "106": "1" } }, protocol: 4, t: 1797823346 }, null, 2)
    );
    expect(extractFirstJsonPayload('resp: {"a":1} trailing text')).toBe(
      JSON.stringify({ a: 1 }, null, 2)
    );
    expect(extractFirstJsonPayload('tags: ["alpha", "beta"] count=2')).toBe(
      JSON.stringify(["alpha", "beta"], null, 2)
    );
    expect(extractFirstJsonPayload('flags=[0, 1] payload={"a":1} done')).toBe(
      JSON.stringify({ a: 1 }, null, 2)
    );
    expect(extractFirstJsonPayload('empty: {} data: {"k":"v"} end')).toBe(
      JSON.stringify({ k: "v" }, null, 2)
    );
    expect(extractFirstJsonPayload('resp: {"a":1,"b":[2]};')).toBe(
      JSON.stringify({ a: 1, b: [2] }, null, 2)
    );
    expect(extractFirstJsonPayload('resp: {"a":1,"b":[2]}  ;  ')).toBe(
      JSON.stringify({ a: 1, b: [2] }, null, 2)
    );
    expect(extractFirstJsonPayload('items: [{"id":1},{"id":2}]')).toBe(
      JSON.stringify([{ id: 1 }, { id: 2 }], null, 2)
    );
    expect(extractFirstJsonPayload('tags: ["alpha", "beta"]')).toBe(
      JSON.stringify(["alpha", "beta"], null, 2)
    );
    expect(extractFirstJsonPayload('outer { invalid {"a":1}')).toBe(
      JSON.stringify({ a: 1 }, null, 2)
    );
    expect(extractFirstJsonPayload('[OkHttp] <-- 200 [{"id":1},{"id":2}]')).toBe(
      JSON.stringify([{ id: 1 }, { id: 2 }], null, 2)
    );

    const midLine = 'prefix {"x":1,"y":"z"} suffix';
    const slice = findFirstJsonSlice(midLine);
    expect(slice).toEqual({ start: 7, end: 22 });
    expect(slice ? formatJsonSlice(midLine, slice) : null).toBe(
      JSON.stringify({ x: 1, y: "z" }, null, 2)
    );
  });

  // 意图：验证拒绝紧贴标识符的括号、空容器、单元素/纯数字短数组以及被截断的外层 JSON
  it("rejects identifier-attached, empty, non-meaningful, and truncated JSON fragments", () => {
    expect(
      extractFirstJsonPayload("libminijail[24207]: allowing syscall: fcntl")
    ).toBeNull();
    expect(extractFirstJsonPayload("libminijail[24207]")).toBeNull();
    expect(extractFirstJsonPayload('foo{"a":1}')).toBeNull();
    expect(extractFirstJsonPayload('{"a":1}trailing')).toBeNull();
    expect(extractFirstJsonPayload("status: [24207]")).toBeNull();
    expect(extractFirstJsonPayload('status: ["ok"]')).toBeNull();
    expect(extractFirstJsonPayload("flags=[0, 1]")).toBeNull();
    expect(extractFirstJsonPayload("empty: {}")).toBeNull();
    expect(extractFirstJsonPayload("list: []")).toBeNull();
    expect(extractFirstJsonPayload('braces in "{str}" only')).toBeNull();
    expect(extractFirstJsonPayload("no json here")).toBeNull();
    expect(extractFirstJsonPayload('{"broken": ')).toBeNull();
    expect(
      extractFirstJsonPayload('{"meta":{"code":200,"message":"ok"},"data":[{"panelId":"4fbd')
    ).toBeNull();
  });

  // 意图：验证 JSON 字符串值内部包含闭合花括号与转义引号时不会提前截断括号匹配
  it("handles braces and escapes inside JSON strings", () => {
    const out = extractFirstJsonPayload('{"k":"a}b"}');
    expect(out).toBe(JSON.stringify({ k: "a}b" }, null, 2));
    expect(extractFirstJsonPayload('{"k":"a\\"b}c","p":"x\\\\"}')).toBe(
      JSON.stringify({ k: 'a"b}c', p: "x\\" }, null, 2)
    );
  });

  // 意图：验证根据 FormattingOptions 开关裁剪并拼接各列字段为文本行
  it("formats a log line according to formatting options", () => {
    const text = formatLogEntryAsText(entry(), {
      ...STANDARD_FORMATTING,
      showTimestamp: false,
      showPid: true,
      showTid: true,
      showTag: true,
      showPackage: false,
    });
    expect(text).toBe("10-11  Net  I  hello");
  });

  // 意图：验证非普通日志条目（如分隔行/系统提示）直接原样返回 message
  it("returns non-log entries verbatim", () => {
    expect(formatLogEntryAsText(entry({ entryType: "marker" as LogEntry["entryType"], message: "--- x ---" }), STANDARD_FORMATTING)).toBe("--- x ---");
  });

  // 意图：验证下载文件名清洗 Windows NTFS 非法字符、尾部点空格与系统保留设备名
  it("sanitizes Android filenames for Windows save dialogs", () => {
    expect(sanitizeDownloadFilename("log_12:30:00.txt")).toBe("log_12_30_00.txt");
    expect(sanitizeDownloadFilename('a*b?c"d<e>f|g.log')).toBe("a_b_c_d_e_f_g.log");
    expect(sanitizeDownloadFilename("trailing. .")).toBe("trailing");
    expect(sanitizeDownloadFilename("CON.txt")).toBe("_CON.txt");
    expect(sanitizeDownloadFilename("nul")).toBe("_nul");
    expect(sanitizeDownloadFilename("...")).toBe("device_file");
  });

  // 意图：验证紧凑耗时差格式化（0、正负毫秒、秒、分秒与小时）
  it("formats signed delta times compactly", () => {
    expect(formatDeltaTime(0)).toBe("+0 ms");
    expect(formatDeltaTime(128.4)).toBe("+128 ms");
    expect(formatDeltaTime(-42)).toBe("-42 ms");
    expect(formatDeltaTime(1450)).toBe("+1.45 s");
    expect(formatDeltaTime(-3200)).toBe("-3.20 s");
    expect(formatDeltaTime(125_000)).toBe("+2m 05s");
    expect(formatDeltaTime(5_400_000)).toBe("+1.5 h");
  });
});

// 测试 Android ChunkedDebugTree 分片头解析与多策略 JSON 拼接还原
describe("chunked JSON helpers", () => {
  it("parses valid and empty chunk headers and rejects invalid ones", () => {
    expect(parseChunkHeader('[#1 1/3] {"a":1')).toEqual({
      seq: 1,
      index: 1,
      total: 3,
      body: '{"a":1',
    });
    expect(parseChunkHeader("[#42 12/1500] ")).toEqual({
      seq: 42,
      index: 12,
      total: 1500,
      body: "",
    });
    expect(parseChunkHeader("[#7 2/2]")).toEqual({
      seq: 7,
      index: 2,
      total: 2,
      body: "",
    });

    expect(parseChunkHeader("[1/2] no seq")).toBeNull();
    expect(parseChunkHeader("[#1 1/1] single")).toBeNull();
    expect(parseChunkHeader("[#1 3/2] overflow")).toBeNull();
    expect(parseChunkHeader("[#1 0/2] zero")).toBeNull();
    expect(parseChunkHeader("[#1 1/1501] too many")).toBeNull();
    expect(parseChunkHeader("[#1 1/2]nospace")).toBeNull();
    expect(parseChunkHeader("prefix [#1 1/2] x")).toBeNull();
  });

  it("detects unclosed JSON starts including mixed prefix with closed small JSON", () => {
    expect(hasUnclosedJsonStart('{"code":200,"data":{"name":"alice')).toBe(true);
    expect(hasUnclosedJsonStart('resp: [{"id":1},{"id":2')).toBe(true);
    expect(hasUnclosedJsonStart('meta={"uid":1} body={"items":[{"id":1')).toBe(true);
    expect(hasUnclosedJsonStart('{"code":200,"ok":true}')).toBe(false);
    expect(hasUnclosedJsonStart("at com.demo.App.onCreate(App.kt:10)")).toBe(false);
    expect(hasUnclosedJsonStart("plain text without json")).toBe(false);
  });

  it("reassembles hard-split, newline-split, glued-prefix, and mixed chunked JSON", () => {
    // 1. 单行压缩 JSON 在中文/Emoji/字符串/数字中间硬切
    const obj = { msg: "设备同步完成😀🚀", count: 123456, nested: { ok: true } };
    const compact = JSON.stringify(obj);
    const hardChunks = [
      `resp: ${compact.slice(0, 12)}`,
      compact.slice(12, 24),
      compact.slice(24),
    ];
    expect(extractJsonFromChunks(hardChunks)).toBe(JSON.stringify(obj, null, 2));

    // 2. 多行美化 JSON 在 \n / \r\n 边界断开（换行被吞）
    const prettyLines = JSON.stringify(obj, null, 2).split("\n");
    const nlChunks = [
      prettyLines.slice(0, 3).join("\n"),
      prettyLines.slice(3).join("\n"),
    ];
    expect(extractJsonFromChunks(nlChunks)).toBe(JSON.stringify(obj, null, 2));

    // 3. 日志前缀在 \n 处断开导致的 `ResponseBody{...}` 粘连
    expect(extractJsonFromChunks(["ResponseBody", '{"code":200,"data":{"id":1}}'])).toBe(
      JSON.stringify({ code: 200, data: { id: 1 } }, null, 2)
    );

    // 4. 混合场景：前缀在 \n 断开 + 后片在字符串中间硬切
    const mixedChunks = [
      "ResponseBody",
      '{"text":"hello ',
      'world","items":[1,2,3]}',
    ];
    expect(extractJsonFromChunks(mixedChunks)).toBe(
      JSON.stringify({ text: "hello world", items: [1, 2, 3] }, null, 2)
    );

    // 5. 首片含前置小 JSON + 跨片大 JSON 时优先返回最长 JSON
    const big = { items: [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }] };
    const bigStr = JSON.stringify(big);
    expect(
      extractJsonFromChunks([
        `meta={"uid":1} body=${bigStr.slice(0, 20)}`,
        bigStr.slice(20),
      ])
    ).toBe(JSON.stringify(big, null, 2));

    // 6. 非 JSON 多片文本快速返回 null
    expect(extractJsonFromChunks(["Error stack line 1", "at foo.Bar.baz(Bar.kt:12)"])).toBeNull();

    // 7. 前置小 JSON + 粘连大 JSON：不能被第 1 级的 {"uid":1} 截胡
    const gluedBig = { payload: "x".repeat(60), ok: true };
    expect(
      extractJsonFromChunks([
        'meta={"uid":1} ResponseBody',
        JSON.stringify(gluedBig),
      ])
    ).toBe(JSON.stringify(gluedBig, null, 2));

    // 8. 非 JSON 前缀含奇数个双引号 + 粘连 + 字符串中间硬切
    expect(
      extractJsonFromChunks([
        'note="raw\nResponseBody',
        '{"text":"hello ',
        'world"}',
      ])
    ).toBe(JSON.stringify({ text: "hello world" }, null, 2));

    // 9. 前缀粘连解粘后，字符串内 `foo` + `{bar` 不能被误插换行符
    expect(
      extractJsonFromChunks([
        'note="raw\nResponseBody',
        '{"text":"foo',
        '{bar"}',
      ])
    ).toBe(JSON.stringify({ text: "foo{bar" }, null, 2));

    // 10. 粘连发生在第 2、3 片边界时，不能被第 2 片前置小 JSON 提前短路
    const lateBig = { payload: "z".repeat(40), ok: true };
    expect(
      extractJsonFromChunks([
        "prefix ",
        'meta={"a":1} Body',
        JSON.stringify(lateBig),
      ])
    ).toBe(JSON.stringify(lateBig, null, 2));
  });

  it("losslessly joins leading spaces and mid-word splits and reuses prejoined text", () => {
    const rawLines = [
      "[#10 1/3] rawData={a=1,",
      "[#10 2/3]  b=2, na",
      "[#10 3/3] me=ok}",
    ];
    const bodies = rawLines.map((line) => parseChunkHeader(line)!.body);
    const merged = bodies.join("");
    expect(merged).toBe("rawData={a=1, b=2, name=ok}");
    expect(findLargestJsonInChunks(bodies, merged)).toBeNull();

    const gluedChunks = [
      'meta={"uid":1} ResponseBody',
      JSON.stringify({ payload: "x".repeat(40), ok: true }),
    ];
    const gluedJoined = gluedChunks.join("");
    expect(findLargestJsonInChunks(gluedChunks, gluedJoined)).toEqual(
      findLargestJsonInChunks(gluedChunks)
    );
  });

  it("compresses missing chunk indices into readable ranges", () => {
    expect(formatMissingChunkIndices(8, [1, 2, 4, 8])).toBe("3, 5-7");
    expect(formatMissingChunkIndices(20, [1])).toBe("2-20");
    expect(formatMissingChunkIndices(20, [2, 4, 6, 8, 10, 12, 14, 16, 18, 20])).toBe(
      "1, 3, 5, 7, 9, 11…"
    );
  });
});

describe("formatCompactCount", () => {
  it("abbreviates counts >= 1000 using floor truncation with k/M suffixes", () => {
    expect(formatCompactCount(0)).toBe("0");
    expect(formatCompactCount(999)).toBe("999");
    expect(formatCompactCount(1000)).toBe("1k");
    expect(formatCompactCount(1050)).toBe("1k");
    expect(formatCompactCount(1234)).toBe("1.2k");
    expect(formatCompactCount(9999)).toBe("9.9k");
    expect(formatCompactCount(10000)).toBe("10k");
    expect(formatCompactCount(128450)).toBe("128k");
    expect(formatCompactCount(999999)).toBe("999k");
    expect(formatCompactCount(1000000)).toBe("1M");
    expect(formatCompactCount(1520000)).toBe("1.5M");
    expect(formatCompactCount(12345678)).toBe("12M");
  });
});
