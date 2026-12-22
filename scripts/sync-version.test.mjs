/**
 * @file `scripts/sync-version.mjs` 的版本号一致性与精准替换回归测试。
 */
import { describe, expect, it } from "vitest";
import {
  extractVersionsFromRepo,
  isValidVersion,
  replaceCargoLockVersion,
  replaceCargoTomlVersion,
  replaceJsonVersion,
} from "./sync-version.mjs";

describe("sync-version", () => {
  it("keeps all repository manifest versions valid and aligned", () => {
    const versions = extractVersionsFromRepo();
    expect(isValidVersion(versions.packageJson)).toBe(true);
    expect(versions.tauriConf).toBe(versions.packageJson);
    expect(versions.cargoToml).toBe(versions.packageJson);
    expect(versions.cargoLock).toBe(versions.packageJson);
  });

  it("updates only logcat-studio version and preserves CRLF line endings", () => {
    const jsonSample = '{\r\n  "name": "logcat-studio",\r\n  "version": "0.5.0",\r\n  "nested": { "version": "1.2.3" }\r\n}\r\n';
    expect(replaceJsonVersion(jsonSample, "0.6.0")).toBe(
      '{\r\n  "name": "logcat-studio",\r\n  "version": "0.6.0",\r\n  "nested": { "version": "1.2.3" }\r\n}\r\n'
    );

    const tomlSample = [
      "[package]",
      'name = "logcat-studio"',
      'version = "0.5.0"',
      "",
      "[dependencies]",
      'some-dep = { version = "0.5.0" }',
    ].join("\r\n");
    const tomlNext = replaceCargoTomlVersion(tomlSample, "0.6.0");
    expect(tomlNext).toContain('version = "0.6.0"');
    expect(tomlNext).toContain('some-dep = { version = "0.5.0" }');
    expect(tomlNext).toContain("\r\n");

    const lockSample = [
      "[[package]]",
      'name = "other-crate"',
      'version = "0.5.0"',
      "",
      "[[package]]",
      'name = "logcat-studio"',
      'version = "0.5.0"',
      "",
      "[[package]]",
      'name = "another-crate"',
      'version = "0.5.0"',
    ].join("\r\n");
    const lockNext = replaceCargoLockVersion(lockSample, "0.6.0");
    expect(lockNext).toContain('name = "other-crate"\r\nversion = "0.5.0"');
    expect(lockNext).toContain('name = "logcat-studio"\r\nversion = "0.6.0"');
    expect(lockNext).toContain('name = "another-crate"\r\nversion = "0.5.0"');
  });
});
