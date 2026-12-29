/// <reference types="node" />
/**
 * @file 架构红线与防退化静态守卫测试。
 * 强制校验双轴策略注册表完整性、前端单一 IPC 边界以及前后端零平台硬编码分支外泄。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEVICE_PLATFORM_REGISTRY,
  type DevicePlatformKind,
} from "./utils/devicePlatform";
import { getHostOsAdapter, type HostOs } from "./utils/hostPlatform";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function walkFiles(dir: string, exts: string[]): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

describe("architecture invariants", () => {
  it("covers all DevicePlatformKind entries in DEVICE_PLATFORM_REGISTRY", () => {
    const kinds: DevicePlatformKind[] = ["android", "ios", "offline"];
    for (const kind of kinds) {
      const desc = DEVICE_PLATFORM_REGISTRY[kind];
      expect(desc, `missing descriptor for ${kind}`).toBeDefined();
      expect(desc.kind).toBe(kind);
    }
  });

  it("covers all HostOs entries in hostPlatform adapters", () => {
    const hostOses: HostOs[] = ["macos", "windows", "linux"];
    for (const os of hostOses) {
      const adapter = getHostOsAdapter(os);
      expect(adapter, `missing adapter for ${os}`).toBeDefined();
      expect(adapter.os).toBe(os);
    }
  });

  it("prevents raw iOS platform checks from leaking into App.tsx or components/", () => {
    const targets = [
      path.join(REPO_ROOT, "src/App.tsx"),
      ...walkFiles(path.join(REPO_ROOT, "src/components"), [".ts", ".tsx"]),
    ].filter((f) => !f.endsWith(".test.ts") && !f.endsWith(".test.tsx"));

    const forbidden = [
      /startsWith\(["']ios:\/\//,
      /platform\s*[!=]==\s*["']ios["']/,
      /live:ios:\/\//,
    ];

    const violations: string[] = [];
    for (const file of targets) {
      const content = fs.readFileSync(file, "utf8");
      const lines = content.split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (forbidden.some((re) => re.test(line))) {
          const rel = path.relative(REPO_ROOT, file);
          violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("keeps @tauri-apps/api/(core|event) imports confined to src/api/", () => {
    const files = walkFiles(path.join(REPO_ROOT, "src"), [".ts", ".tsx"]).filter((f) => {
      const rel = path.relative(REPO_ROOT, f).replace(/\\/g, "/");
      return !rel.startsWith("src/api/") && !rel.endsWith(".test.ts") && !rel.endsWith(".test.tsx");
    });

    const forbidden = /from\s+["']@tauri-apps\/api\/(?:core|event)["']/;
    const violations: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      if (forbidden.test(content)) {
        violations.push(path.relative(REPO_ROOT, file));
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps PlatformDriver::Ios and raw ios:// branches out of session orchestration", () => {
    const files = walkFiles(path.join(REPO_ROOT, "src-tauri/src/session"), [".rs"]).filter((f) => {
      const rel = path.relative(REPO_ROOT, f).replace(/\\/g, "/");
      return (
        rel !== "src-tauri/src/session/driver.rs" &&
        !rel.endsWith("_tests.rs") &&
        !rel.endsWith("/tests.rs")
      );
    });

    const violations: string[] = [];
    for (const file of files) {
      const rel = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
      const raw = fs.readFileSync(file, "utf8");
      // 跳过单元测试模块
      const prodPart = raw.split("#[cfg(test)]")[0] ?? raw;
      const lines = prodPart.split(/\r?\n/);
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//")) return;
        if (/PlatformDriver::Ios|ios:\/\//.test(trimmed)) {
          violations.push(`${rel}:${idx + 1}: ${trimmed}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("keeps dark and light theme CSS tokens strictly symmetric", () => {
    const tokensCss = fs.readFileSync(path.join(REPO_ROOT, "src/styles/tokens.css"), "utf8");
    const darkMatch = tokensCss.match(/\[data-theme=["']dark["']\]\s*\{([^}]*)\}/);
    const lightMatch = tokensCss.match(/\[data-theme=["']light["']\]\s*\{([^}]*)\}/);
    expect(darkMatch, "missing dark theme block in tokens.css").not.toBeNull();
    expect(lightMatch, "missing light theme block in tokens.css").not.toBeNull();

    const extractVars = (block: string) =>
      Array.from(new Set(block.match(/--[a-zA-Z0-9_-]+(?=\s*:)/g) ?? [])).sort();
    expect(extractVars(lightMatch![1])).toEqual(extractVars(darkMatch![1]));
  });

  it("keeps Rust generate_handler! commands and src/api invoke wrappers in 1:1 parity", () => {
    const libRs = fs.readFileSync(path.join(REPO_ROOT, "src-tauri/src/lib.rs"), "utf8");
    const handlerMatch = libRs.match(/generate_handler!\[([\s\S]*?)\]/);
    expect(handlerMatch, "missing generate_handler! in lib.rs").not.toBeNull();
    const backendCmds = Array.from(
      new Set(
        handlerMatch![1]
          .split(/\r?\n/)
          .map((line) => line.trim().replace(/,$/, ""))
          .filter((line) => line.length > 0 && !line.startsWith("//"))
          .map((line) => line.split("::").pop()!)
      )
    ).sort();

    const apiFiles = walkFiles(path.join(REPO_ROOT, "src/api"), [".ts"]);
    const frontendCmdSet = new Set<string>();
    const invokeRe = /\binvoke[\s\S]{0,180}?\(\s*["']([a-zA-Z0-9_]+)["']/g;
    for (const file of apiFiles) {
      const content = fs.readFileSync(file, "utf8");
      for (const m of content.matchAll(invokeRe)) {
        frontendCmdSet.add(m[1]);
      }
    }
    const frontendCmds = Array.from(frontendCmdSet).sort();
    expect(frontendCmds).toEqual(backendCmds);
  });

  it("covers every Rust ERR_CODE in src/utils/errorMessages.ts", () => {
    const rustFiles = walkFiles(path.join(REPO_ROOT, "src-tauri/src"), [".rs"]).filter((f) => {
      const rel = path.relative(REPO_ROOT, f).replace(/\\/g, "/");
      return !rel.endsWith("/tests.rs") && !rel.endsWith("_tests.rs");
    });
    const emittedCodes = new Set<string>();
    const codeRe = /ERR_CODE:([A-Z0-9_]+)/g;
    for (const file of rustFiles) {
      const prodPart = fs.readFileSync(file, "utf8").split("#[cfg(test)]")[0] ?? "";
      for (const m of prodPart.matchAll(codeRe)) {
        emittedCodes.add(m[1]);
      }
    }

    const errTs = fs.readFileSync(path.join(REPO_ROOT, "src/utils/errorMessages.ts"), "utf8");
    const handledCodes = new Set(Array.from(errTs.matchAll(/case\s+["']([A-Z0-9_]+)["']:/g), (m) => m[1]));
    const missing = Array.from(emittedCodes)
      .filter((code) => !handledCodes.has(code))
      .sort();
    expect(missing).toEqual([]);
  });
});
