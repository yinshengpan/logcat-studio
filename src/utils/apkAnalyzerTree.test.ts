/**
 * @file APK 包体文件树聚合、筛选排序与差值格式化单元测试
 */
import { describe, expect, it } from "vitest";
import type { ApkArchiveEntry } from "../types";
import {
  buildArchiveTree,
  collectAllDirPaths,
  flattenArchiveTree,
  formatAlignmentBytes,
  formatSignedDelta,
} from "./apkAnalyzerTree";

const SAMPLE_ENTRIES: ApkArchiveEntry[] = [
  {
    path: "classes.dex",
    category: "dex",
    rawSize: 4000,
    compressedSize: 1500,
    compressionMethod: 8,
    crc32: 1,
    dataOffset: 0,
  },
  {
    path: "lib/arm64-v8a/liba.so",
    category: "native",
    rawSize: 8000,
    compressedSize: 8000,
    compressionMethod: 0,
    crc32: 2,
    dataOffset: 16384,
  },
  {
    path: "lib/arm64-v8a/libb.so",
    category: "native",
    rawSize: 2000,
    compressedSize: 2000,
    compressionMethod: 0,
    crc32: 3,
    dataOffset: 32768,
  },
  {
    path: "res/drawable/bg.png",
    category: "res",
    rawSize: 500,
    compressedSize: 480,
    compressionMethod: 0,
    crc32: 4,
    dataOffset: 0,
  },
];

describe("apkAnalyzerTree", () => {
  it("aggregates nested directory sizes and sorts descending by compressed size", () => {
    const root = buildArchiveTree(SAMPLE_ENTRIES, "all", "");
    expect(root.rawSize).toBe(14500);
    expect(root.compressedSize).toBe(11980);
    expect(root.fileCount).toBe(4);

    const collapsed = flattenArchiveTree(root, new Set(), "compressedSize", "desc");
    expect(collapsed.map((r) => r.name)).toEqual(["lib", "classes.dex", "res"]);
    expect(collapsed[0].compressedSize).toBe(10000);
    expect(collapsed[0].fileCount).toBe(2);

    const expanded = flattenArchiveTree(
      root,
      new Set(["lib", "lib/arm64-v8a"]),
      "compressedSize",
      "desc"
    );
    expect(expanded.map((r) => `${r.depth}:${r.name}`)).toEqual([
      "0:lib",
      "1:arm64-v8a",
      "2:liba.so",
      "2:libb.so",
      "0:classes.dex",
      "0:res",
    ]);
  });

  it("filters by category and substring query and collects dir paths", () => {
    const nativeOnly = buildArchiveTree(SAMPLE_ENTRIES, "native", "libb");
    expect(nativeOnly.fileCount).toBe(1);
    expect(nativeOnly.rawSize).toBe(2000);
    expect(collectAllDirPaths(nativeOnly)).toEqual(["lib", "lib/arm64-v8a"]);
  });

  it("formats signed deltas and ELF alignment strings", () => {
    expect(formatSignedDelta(0)).toBe("0 B");
    expect(formatSignedDelta(1536)).toBe("+1.5 KB");
    expect(formatSignedDelta(-2048)).toBe("-2.0 KB");
    expect(formatAlignmentBytes(16384)).toBe("16 KB (0x4000)");
    expect(formatAlignmentBytes(4096)).toBe("4 KB (0x1000)");
    expect(formatAlignmentBytes(0)).toBe("—");
  });
});
