/**
 * @file 网络抓包前端公共辅助函数（Header 解析、重放头过滤、状态码钳位）单元测试
 */
import { describe, expect, it } from "vitest";
import {
  clampHttpStatus,
  filterReplayHeaders,
  formatAndroidVersion,
  parseHeadersText,
} from "./proxyHelpers";

describe("proxyHelpers", () => {
  it("parses valid header lines and ignores blank or malformed lines", () => {
    const raw = [
      "",
      "  Content-Type: application/json  ",
      "X-Trace: abc:123:xyz",
      "invalid-line-without-colon",
      ":missing-name",
      "Accept: */*",
    ].join("\r\n");

    expect(parseHeadersText(raw)).toEqual([
      { name: "Content-Type", value: "application/json" },
      { name: "X-Trace", value: "abc:123:xyz" },
      { name: "Accept", value: "*/*" },
    ]);
  });

  it("filters hop-by-hop headers case-insensitively before replay", () => {
    expect(
      filterReplayHeaders([
        { name: "Host", value: "api.example.com" },
        { name: "content-length", value: "42" },
        { name: "Connection", value: "keep-alive" },
        { name: "Proxy-Connection", value: "keep-alive" },
        { name: "Authorization", value: "Bearer tok" },
        { name: "X-App-Version", value: "1.0.0" },
      ])
    ).toEqual([
      { name: "Authorization", value: "Bearer tok" },
      { name: "X-App-Version", value: "1.0.0" },
    ]);
  });

  it("clamps HTTP status codes into 100..599 with fallback for invalid input", () => {
    expect(clampHttpStatus("201")).toBe(201);
    expect(clampHttpStatus(" 42 ")).toBe(100);
    expect(clampHttpStatus(999)).toBe(599);
    expect(clampHttpStatus(404.9)).toBe(404);
    expect(clampHttpStatus("abc", 204)).toBe(204);
    expect(clampHttpStatus(Number.NaN, 500)).toBe(500);
  });

  it("formats Android SDK levels into human-readable version labels", () => {
    expect(formatAndroidVersion(23)).toBe("Android 6.0 (API 23)");
    expect(formatAndroidVersion(24)).toBe("Android 7.0 (API 24)");
    expect(formatAndroidVersion(34)).toBe("Android 14 (API 34)");
    expect(formatAndroidVersion(36)).toBe("Android 16 (API 36)");
    expect(formatAndroidVersion(99)).toBe("API 99");
    expect(formatAndroidVersion(0)).toBe("");
    expect(formatAndroidVersion(-1)).toBe("");
  });
});
