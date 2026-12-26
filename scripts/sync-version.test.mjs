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
  replaceWebsiteAppJsVersion,
  replaceWebsiteHtmlVersion,
} from "./sync-version.mjs";

describe("sync-version", () => {
  it("keeps all repository manifest versions valid and aligned", () => {
    const versions = extractVersionsFromRepo();
    expect(isValidVersion(versions.packageJson)).toBe(true);
    expect(versions.tauriConf).toBe(versions.packageJson);
    expect(versions.cargoToml).toBe(versions.packageJson);
    expect(versions.cargoLock).toBe(versions.packageJson);
    expect(versions.websiteHtml).toBe(versions.packageJson);
    expect(versions.websiteAppJs).toBe(versions.packageJson);
  });

  it("updates website fallback versions cleanly", () => {
    const htmlSample = [
      '<script type="application/ld+json">{"softwareVersion":"0.9.0"}</script>',
      '<link rel="stylesheet" href="styles.css?v=0.9.0" />',
      '<span id="hero-version-label">v0.9.0</span><span id="release-version-label" class="pill">v0.9.0</span>',
      '<script src="app.js?v=0.9.0" defer></script>',
    ].join("\n");
    const htmlNext = replaceWebsiteHtmlVersion(htmlSample, "1.0.0");
    expect(htmlNext).toContain('"softwareVersion":"1.0.0"');
    expect(htmlNext).toContain('href="styles.css?v=1.0.0"');
    expect(htmlNext).toContain('src="app.js?v=1.0.0"');
    expect(htmlNext).toContain('<span id="hero-version-label">v1.0.0</span>');
    expect(htmlNext).toContain('<span id="release-version-label" class="pill">v1.0.0</span>');

    const jsSample = [
      '      version: "0.9.0",',
      '      tagName: "v0.9.0",',
      '      var tag = m.tagName || "v" + (m.version || "0.9.0");',
    ].join("\n");
    const jsNext = replaceWebsiteAppJsVersion(jsSample, "1.0.0");
    expect(jsNext).toContain('version: "1.0.0"');
    expect(jsNext).toContain('tagName: "v1.0.0"');
    expect(jsNext).toContain('m.version || "1.0.0"');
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
