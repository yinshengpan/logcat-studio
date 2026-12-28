/**
 * @file 域名解密扩展 `.json` 导入/导出与归一化工具单元测试。
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DECRYPT_HEADER_NAME,
  formatAlgorithmMap,
  normalizeDecryptRule,
  parseAlgorithmMap,
  parseDecryptExtensionJson,
  serializeDecryptExtensionJson,
} from "./proxyDecryptExt";

describe("proxyDecryptExt", () => {
  it("parses an extension bundle with envelope configuration", () => {
    const raw = JSON.stringify({
      version: 1,
      rules: [
        {
          id: "ext-1",
          name: "RPC Envelope",
          hostPattern: "*.example.com",
          pathPattern: "/rpc",
          preset: "envelope",
          keySource: "header",
          envelope: {
            reqSource: "auto",
            reqField: "postData, data",
            resSource: "json",
            resField: "result.payload, payload",
            algorithm: "aes_gcm",
            algorithmField: "ver",
            algorithmMap: { "3": "aes_gcm", "2": "aes_ecb" },
            resCompressHeader: "x-compress",
            resSignField: "sig",
            resSignTemplate: "payload={{payload}}||t={{t}}||{{key}}",
            batchArrayField: "items",
            batchIdField: "id",
            batchCipherField: "body",
            batchAlgorithmField: "ver",
            labelFields: " api, v ",
          },
        },
      ],
    });
    const rules = parseDecryptExtensionJson(raw);
    expect(rules).toHaveLength(1);
    expect(rules[0].preset).toBe("envelope");
    expect(rules[0].headerName).toBe(DEFAULT_DECRYPT_HEADER_NAME);
    expect(rules[0].stripHeader).toBe(true);
    expect(rules[0].envelope?.reqSource).toBe("auto");
    expect(rules[0].envelope?.labelFields).toBe("api, v");
    expect(rules[0].envelope?.algorithmMap).toEqual({ "3": "aes_gcm", "2": "aes_ecb" });
    expect(rules[0].envelope?.batchArrayField).toBe("items");
  });

  it("parses a single rule object and rejects invalid input", () => {
    const single = parseDecryptExtensionJson(
      JSON.stringify({ hostPattern: "api.example.com", preset: "aes_ecb" })
    );
    expect(single).toHaveLength(1);
    expect(single[0].preset).toBe("aes_ecb");

    expect(() => parseDecryptExtensionJson("{bad json")).toThrow();
    expect(() => parseDecryptExtensionJson(JSON.stringify({ rules: [] }))).toThrow();
    expect(() => parseDecryptExtensionJson(JSON.stringify({ rules: [{ name: "x" }] }))).toThrow();
  });

  it("strips staticKey when exporting extension JSON", () => {
    const rule = normalizeDecryptRule(
      {
        id: "s1",
        name: "Static Rule",
        hostPattern: "s.example.com",
        preset: "aes_gcm",
        keySource: "static",
        staticKey: "0123456789abcdef",
      },
      "fallback"
    );
    const exported = JSON.parse(serializeDecryptExtensionJson([rule])) as {
      version: number;
      rules: Array<{ staticKey: string }>;
    };
    expect(exported.version).toBe(1);
    expect(exported.rules[0].staticKey).toBe("");
  });

  it("round-trips algorithm map text", () => {
    const parsed = parseAlgorithmMap("3=aes_gcm, 2=ecb; 1=aes_ecb");
    expect(parsed).toEqual({ "3": "aes_gcm", "2": "aes_ecb", "1": "aes_ecb" });
    expect(formatAlgorithmMap(parsed)).toContain("3=aes_gcm");
  });
});
