/**
 * @file `scripts/generate-site-release-manifest.mjs` 的资产分类与安全 URL 校验测试。
 */
import { describe, expect, it } from "vitest";
import {
  buildReleaseManifest,
  classifyReleaseAssets,
  isSafeHttpsUrl,
  normalizeReleaseVersion,
} from "./generate-site-release-manifest.mjs";

describe("generate-site-release-manifest", () => {
  it("normalizes tag versions and validates https urls", () => {
    expect(normalizeReleaseVersion("v0.9.0", "0.8.0")).toBe("0.9.0");
    expect(normalizeReleaseVersion("V1.2.3-rc.1", "0.8.0")).toBe("1.2.3-rc.1");
    expect(normalizeReleaseVersion("", "0.9.0")).toBe("0.9.0");

    expect(isSafeHttpsUrl("https://github.com/yinshengpan/logcat-studio/releases")).toBe(true);
    expect(isSafeHttpsUrl("http://example.com/file.dmg")).toBe(false);
    expect(isSafeHttpsUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpsUrl("")).toBe(false);
  });

  it("classifies real cross-platform packaging asset names and drops unsafe urls", () => {
    const base = "https://github.com/yinshengpan/logcat-studio/releases/download/v0.9.0";
    const assets = classifyReleaseAssets([
      { name: "Logcat Studio_0.9.0_aarch64.dmg", browser_download_url: `${base}/Logcat.Studio_0.9.0_aarch64.dmg`, size: 12000000 },
      { name: "Logcat.Studio_0.9.0_x64.dmg", browser_download_url: `${base}/Logcat.Studio_0.9.0_x64.dmg`, size: 12500000 },
      { name: "Logcat Studio_0.9.0_x64-setup.exe", browser_download_url: `${base}/Logcat.Studio_0.9.0_x64-setup.exe`, size: 14000000 },
      { name: "Logcat-Studio-0.9.0-windows-x64.msi", browser_download_url: `${base}/Logcat-Studio-0.9.0-windows-x64.msi`, size: 14500000 },
      { name: "Logcat-Studio-0.9.0-windows-x64-portable.zip", browser_download_url: `${base}/Logcat-Studio-0.9.0-windows-x64-portable.zip`, size: 15000000 },
      { name: "logcat-studio_0.9.0_amd64.AppImage", browser_download_url: `${base}/logcat-studio_0.9.0_amd64.AppImage`, size: 90000000 },
      { name: "logcat-studio_0.9.0_amd64.deb", browser_download_url: `${base}/logcat-studio_0.9.0_amd64.deb`, size: 16000000 },
      { name: "logcat-studio-0.9.0-1.x86_64.rpm", browser_download_url: `${base}/logcat-studio-0.9.0-1.x86_64.rpm`, size: 17000000 },
      { name: "logcat-studio_0.9.0_amd64_portable.tar.gz", browser_download_url: `${base}/logcat-studio_0.9.0_amd64_portable.tar.gz`, size: 15500000 },
      { name: "SHA256SUMS.txt", browser_download_url: `${base}/SHA256SUMS.txt`, size: 1024 },
      { name: "unsafe.dmg", browser_download_url: "javascript:alert(1)", size: 10 },
    ]);

    expect(assets.macosArm64?.name).toBe("Logcat Studio_0.9.0_aarch64.dmg");
    expect(assets.macosX64?.name).toBe("Logcat.Studio_0.9.0_x64.dmg");
    expect(assets.windowsInstaller?.name).toBe("Logcat Studio_0.9.0_x64-setup.exe");
    expect(assets.windowsMsi?.name).toBe("Logcat-Studio-0.9.0-windows-x64.msi");
    expect(assets.windowsPortable?.name).toBe("Logcat-Studio-0.9.0-windows-x64-portable.zip");
    expect(assets.linuxAppImage?.name).toBe("logcat-studio_0.9.0_amd64.AppImage");
    expect(assets.linuxDeb?.name).toBe("logcat-studio_0.9.0_amd64.deb");
    expect(assets.linuxRpm?.name).toBe("logcat-studio-0.9.0-1.x86_64.rpm");
    expect(assets.linuxPortable?.name).toBe("logcat-studio_0.9.0_amd64_portable.tar.gz");
    expect(assets.checksums?.name).toBe("SHA256SUMS.txt");
  });

  it("falls back windowsInstaller to msi when setup exe is absent", () => {
    const base = "https://github.com/yinshengpan/logcat-studio/releases/download/v0.9.0";
    const assets = classifyReleaseAssets([
      { name: "Logcat-Studio-0.9.0-windows-x64.msi", browser_download_url: `${base}/Logcat-Studio-0.9.0-windows-x64.msi`, size: 11464704 },
    ]);

    expect(assets.windowsInstaller?.name).toBe("Logcat-Studio-0.9.0-windows-x64.msi");
    expect(assets.windowsMsi?.name).toBe("Logcat-Studio-0.9.0-windows-x64.msi");
  });

  it("falls back cleanly when release payload is absent or empty", () => {
    const manifest = buildReleaseManifest(null, {
      repo: "yinshengpan/logcat-studio",
      fallbackVersion: "0.9.0",
    });

    expect(manifest.version).toBe("0.9.0");
    expect(manifest.tagName).toBe("v0.9.0");
    expect(manifest.publishedAt).toBeNull();
    expect(manifest.hasReleaseAssets).toBe(false);
    expect(manifest.releaseUrl).toBe("https://github.com/yinshengpan/logcat-studio/releases/latest");
    expect(manifest.assets.macosArm64).toBeNull();
  });

  it("marks hasReleaseAssets true and uses release html_url when valid", () => {
    const manifest = buildReleaseManifest(
      {
        tag_name: "v1.0.0",
        published_at: "2026-12-26T00:00:00Z",
        html_url: "https://github.com/yinshengpan/logcat-studio/releases/tag/v1.0.0",
        assets: [
          {
            name: "Logcat Studio_1.0.0_aarch64.dmg",
            browser_download_url: "https://github.com/yinshengpan/logcat-studio/releases/download/v1.0.0/Logcat.Studio_1.0.0_aarch64.dmg",
            size: 12345678,
          },
        ],
      },
      { repo: "yinshengpan/logcat-studio", fallbackVersion: "0.9.0" }
    );

    expect(manifest.version).toBe("1.0.0");
    expect(manifest.hasReleaseAssets).toBe(true);
    expect(manifest.releaseUrl).toBe("https://github.com/yinshengpan/logcat-studio/releases/tag/v1.0.0");
    expect(manifest.publishedAt).toBe("2026-12-26T00:00:00Z");
  });

  it("marks hasReleaseAssets false when only SHA256SUMS checksum file exists", () => {
    const manifest = buildReleaseManifest(
      {
        tag_name: "v1.0.0",
        published_at: "2026-12-26T00:00:00Z",
        html_url: "https://github.com/yinshengpan/logcat-studio/releases/tag/v1.0.0",
        assets: [
          {
            name: "SHA256SUMS.txt",
            browser_download_url: "https://github.com/yinshengpan/logcat-studio/releases/download/v1.0.0/SHA256SUMS.txt",
            size: 1024,
          },
        ],
      },
      { repo: "yinshengpan/logcat-studio", fallbackVersion: "0.9.0" }
    );

    expect(manifest.hasReleaseAssets).toBe(false);
    expect(manifest.assets.checksums).not.toBeNull();
  });
});
