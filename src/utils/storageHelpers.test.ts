/**
 * @file 应用存储检查器纯逻辑工具单元测试
 */
import { describe, expect, it } from "vitest";
import type { SqliteQueryResult } from "../types";
import {
  buildCsv,
  buildJsonRows,
  computeResultJsonSlices,
  inferKindFromPath,
  inferPackageFromDevicePath,
  isSameStorageSource,
  isSupportedStorageLocalPath,
  validateKvValue,
} from "./storageHelpers";

describe("storageHelpers", () => {
  it("validates KV values across all supported types and numeric bounds", () => {
    expect(validateKvValue("string", "")).toBe(true);
    expect(validateKvValue("boolean", "true")).toBe(true);
    expect(validateKvValue("boolean", " false ")).toBe(true);
    expect(validateKvValue("boolean", "1")).toBe(false);

    expect(validateKvValue("int", "2147483647")).toBe(true);
    expect(validateKvValue("int", "-2147483648")).toBe(true);
    expect(validateKvValue("int", "2147483648")).toBe(false);
    expect(validateKvValue("int", "1.5")).toBe(false);

    expect(validateKvValue("long", "9223372036854775807")).toBe(true);
    expect(validateKvValue("long", "-9223372036854775808")).toBe(true);
    expect(validateKvValue("long", "9223372036854775808")).toBe(false);

    expect(validateKvValue("float", "3.14")).toBe(true);
    expect(validateKvValue("float", "1e40")).toBe(false); // overflows f32
    expect(validateKvValue("double", "1e40")).toBe(true);
    expect(validateKvValue("float", "NaN")).toBe(true);
    expect(validateKvValue("float", "Infinity")).toBe(true);
    expect(validateKvValue("float", "-Infinity")).toBe(true);
    expect(validateKvValue("double", "NaN")).toBe(true);
    expect(validateKvValue("double", "Infinity")).toBe(true);
    expect(validateKvValue("double", "-Infinity")).toBe(true);

    expect(validateKvValue("string_set", '["a","b"]')).toBe(true);
    expect(validateKvValue("string_set", "[1,2]")).toBe(false);
    expect(validateKvValue("string_set", "not-json")).toBe(false);
    expect(validateKvValue("bytes", "deadbeef")).toBe(false);
  });

  it("infers storage kinds, supported paths, and Android sandbox package names", () => {
    expect(isSupportedStorageLocalPath("/tmp/app.db")).toBe(true);
    expect(isSupportedStorageLocalPath("/tmp/prefs.XML")).toBe(true);
    expect(isSupportedStorageLocalPath("/tmp/user.preferences_pb")).toBe(true);
    expect(isSupportedStorageLocalPath("/tmp/readme.txt")).toBe(false);

    expect(inferKindFromPath("/a/b.xml")).toBe("shared_prefs");
    expect(inferKindFromPath("/a/b.preferences_pb")).toBe("datastore");
    expect(inferKindFromPath("/a/b.sqlite3")).toBe("sqlite");

    expect(inferPackageFromDevicePath("/data/data/com.example.app/databases/main.db")).toBe(
      "com.example.app"
    );
    expect(inferPackageFromDevicePath("/data/user/10/com.demo.work/shared_prefs/a.xml")).toBe(
      "com.demo.work"
    );
    expect(inferPackageFromDevicePath("/data/user_de/0/io.test_app.v2/files/x.pb")).toBe(
      "io.test_app.v2"
    );
    expect(inferPackageFromDevicePath("/sdcard/Download/test.db")).toBeNull();
  });

  it("serializes CSV and deduplicated JSON rows with JSON slice pre-scan", () => {
    const result: SqliteQueryResult = {
      columns: ["id", "payload", "id"],
      rows: [
        [
          { kind: "integer", value: 1 },
          { kind: "text", value: { text: '{"ok":true}', truncated: false } },
          { kind: "null" },
        ],
        [
          { kind: "real", value: 2.5 },
          { kind: "text", value: { text: 'a, "b"\nc', truncated: false } },
          { kind: "blob", value: { size: 4, hexPreview: "01020304" } },
        ],
      ],
      totalRows: 2,
      elapsedMs: 3,
      truncated: false,
    };

    const csv = buildCsv(result);
    expect(csv).toBe(
      'id,payload,id\r\n1,"{""ok"":true}",\r\n2.5,"a, ""b""\nc",<BLOB 4 B: 01020304>'
    );

    const parsed = JSON.parse(buildJsonRows(result));
    expect(parsed).toEqual([
      { id: 1, payload: '{"ok":true}', id_2: null },
      { id: 2.5, payload: 'a, "b"\nc', id_2: "<BLOB 4 B>" },
    ]);

    const slices = computeResultJsonSlices(result);
    expect(slices[0][1]).not.toBeNull();
    expect(slices[0][0]).toBeNull();
    expect(slices[1][1]).toBeNull();
  });

  it("distinguishes storage sources across devices and local paths", () => {
    expect(
      isSameStorageSource(
        { kind: "device", serial: "dev-1", remotePath: "/data/data/a/db" },
        { kind: "device", serial: "dev-2", remotePath: "/data/data/a/db" }
      )
    ).toBe(false);
    expect(
      isSameStorageSource(
        { kind: "local", localPath: "/tmp/a.db" },
        { kind: "local", localPath: "/tmp/a.db" }
      )
    ).toBe(true);
  });
});
