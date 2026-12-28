/**
 * @file 生成静态站点 `website/release-manifest.json` 的脚本。
 * 供 GitHub Pages 部署工作流在构建期抓取最新 Release 产物并分类，避免前端直连 GitHub API 触发限流。
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO = "yinshengpan/logcat-studio";
const DEFAULT_OUTPUT = "website/release-manifest.json";
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

/**
 * 规范化版本号（去除前缀 `v` / `V`），缺失时回退到 `package.json` 版本。
 * @param {unknown} tagName GitHub Release 的 `tag_name`
 * @param {string} fallbackVersion 回退版本号
 * @returns {string}
 */
export function normalizeReleaseVersion(tagName, fallbackVersion) {
  if (typeof tagName === "string") {
    const cleaned = tagName.trim().replace(/^[vV]+/, "");
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return String(fallbackVersion || "0.0.0").trim().replace(/^[vV]+/, "") || "0.0.0";
}

/**
 * 仅允许合法的 `https:` URL 进入静态清单，杜绝 `javascript:` 或不安全协议。
 * @param {unknown} rawUrl 原始 URL 字符串
 * @returns {boolean}
 */
export function isSafeHttpsUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 将单个 GitHub Release asset 转换为静态清单项。
 * @param {unknown} raw 原始 asset 对象
 * @returns {{ name: string, url: string, size: number } | null}
 */
function toManifestAsset(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const url = typeof raw.browser_download_url === "string" ? raw.browser_download_url.trim() : "";
  const size = typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size >= 0 ? raw.size : 0;
  if (!name || !isSafeHttpsUrl(url)) return null;
  return { name, url, size };
}

/**
 * 按平台与安装包类型归类 GitHub Release 产物。
 * 匹配规则兼容 GitHub 自动将文件名空格替换为 `.` 的情况。
 * @param {unknown} assets GitHub Release JSON 中的 `assets` 数组
 * @returns {{
 *   macosArm64: { name: string, url: string, size: number } | null,
 *   macosX64: { name: string, url: string, size: number } | null,
 *   windowsInstaller: { name: string, url: string, size: number } | null,
 *   windowsMsi: { name: string, url: string, size: number } | null,
 *   windowsPortable: { name: string, url: string, size: number } | null,
 *   linuxAppImage: { name: string, url: string, size: number } | null,
 *   linuxDeb: { name: string, url: string, size: number } | null,
 *   linuxRpm: { name: string, url: string, size: number } | null,
 *   linuxPortable: { name: string, url: string, size: number } | null,
 *   checksums: { name: string, url: string, size: number } | null
 * }}
 */
export function classifyReleaseAssets(assets) {
  const result = {
    macosArm64: null,
    macosX64: null,
    windowsInstaller: null,
    windowsMsi: null,
    windowsPortable: null,
    linuxAppImage: null,
    linuxDeb: null,
    linuxRpm: null,
    linuxPortable: null,
    checksums: null,
  };

  if (!Array.isArray(assets)) {
    return result;
  }

  let windowsMsiFallback = null;
  let genericPortableZipFallback = null;

  for (const raw of assets) {
    const asset = toManifestAsset(raw);
    if (!asset) continue;
    const name = asset.name;

    if (/\.dmg$/i.test(name)) {
      if (/(aarch64|arm64)/i.test(name) && !result.macosArm64) {
        result.macosArm64 = asset;
      } else if (/(x64|x86_64|intel)/i.test(name) && !result.macosX64) {
        result.macosX64 = asset;
      }
      continue;
    }

    if (/-setup\.exe$/i.test(name) && !result.windowsInstaller) {
      result.windowsInstaller = asset;
      continue;
    }

    if (/\.msi$/i.test(name)) {
      if (!result.windowsMsi) {
        result.windowsMsi = asset;
      }
      if (!windowsMsiFallback) {
        windowsMsiFallback = asset;
      }
      continue;
    }

    if (/windows.*portable.*\.zip$/i.test(name) && !result.windowsPortable) {
      result.windowsPortable = asset;
      continue;
    }

    if (/portable.*\.zip$/i.test(name) && !/(mac|darwin|linux)/i.test(name) && !genericPortableZipFallback) {
      genericPortableZipFallback = asset;
      continue;
    }

    if (/\.AppImage$/i.test(name) && !result.linuxAppImage) {
      result.linuxAppImage = asset;
      continue;
    }

    if (/\.deb$/i.test(name) && !result.linuxDeb) {
      result.linuxDeb = asset;
      continue;
    }

    if (/\.rpm$/i.test(name) && !result.linuxRpm) {
      result.linuxRpm = asset;
      continue;
    }

    if (/portable.*\.tar\.gz$/i.test(name) && !result.linuxPortable) {
      result.linuxPortable = asset;
      continue;
    }

    if (/(sha256|checksum).*\.(txt|sha256)$/i.test(name) && !result.checksums) {
      result.checksums = asset;
    }
  }

  if (!result.windowsInstaller && windowsMsiFallback) {
    result.windowsInstaller = windowsMsiFallback;
  }
  if (!result.windowsPortable && genericPortableZipFallback) {
    result.windowsPortable = genericPortableZipFallback;
  }

  return result;
}

/**
 * 构建确定性的站点下载清单对象（不含易变生成时间戳，避免无意义 diff）。
 * @param {Record<string, unknown> | null | undefined} releaseJson GitHub Release API 响应体
 * @param {{ repo?: string, fallbackVersion?: string }} options 配置项
 */
export function buildReleaseManifest(releaseJson, options = {}) {
  const repo = typeof options.repo === "string" && options.repo.trim() ? options.repo.trim() : DEFAULT_REPO;
  const fallbackVersion = options.fallbackVersion || "0.0.0";
  const latestUrl = `https://github.com/${repo}/releases/latest`;
  const releasesUrl = `https://github.com/${repo}/releases`;

  const hasReleaseObject = Boolean(releaseJson && typeof releaseJson === "object");
  const version = normalizeReleaseVersion(hasReleaseObject ? releaseJson.tag_name : null, fallbackVersion);
  const tagName =
    hasReleaseObject && typeof releaseJson.tag_name === "string" && releaseJson.tag_name.trim()
      ? releaseJson.tag_name.trim()
      : `v${version}`;
  const publishedAt =
    hasReleaseObject && typeof releaseJson.published_at === "string" && releaseJson.published_at.trim()
      ? releaseJson.published_at.trim()
      : null;
  const releaseUrl =
    hasReleaseObject && isSafeHttpsUrl(releaseJson.html_url) ? String(releaseJson.html_url).trim() : latestUrl;

  const assets = classifyReleaseAssets(hasReleaseObject ? releaseJson.assets : []);
  // 排除 SHA256SUMS 校验和文件，避免仅含校验和时误判定为有可下载安装包
  const hasReleaseAssets = Object.entries(assets).some(
    ([key, value]) => key !== "checksums" && Boolean(value)
  );

  return {
    repo,
    version,
    tagName,
    publishedAt,
    releaseUrl,
    releasesUrl,
    hasReleaseAssets,
    assets,
  };
}

/**
 * 读取仓库 `package.json` 中的版本号作为默认回退值。
 * @returns {string}
 */
function readPackageVersion() {
  const pkgPath = path.join(REPO_ROOT, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  return typeof pkg.version === "string" ? pkg.version : "0.0.0";
}

/**
 * 解析命令行参数。
 * @param {string[]} argv 命令行参数（不含 node 与脚本路径）
 */
function parseArgs(argv) {
  const opts = {
    input: null,
    fetch: false,
    repo: DEFAULT_REPO,
    output: DEFAULT_OUTPUT,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--fetch") {
      opts.fetch = true;
    } else if (arg === "--input" && i + 1 < argv.length) {
      opts.input = argv[++i];
    } else if (arg === "--repo" && i + 1 < argv.length) {
      opts.repo = argv[++i];
    } else if (arg === "--output" && i + 1 < argv.length) {
      opts.output = argv[++i];
    } else {
      throw new Error(`未知参数或缺少值: ${arg}`);
    }
  }

  return opts;
}

/**
 * 从 GitHub API 抓取最新正式 Release；遇 404 或网络异常时降级返回 `null`。
 * @param {string} repo `owner/repo` 格式仓库名
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function fetchLatestRelease(repo) {
  const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "logcat-studio-site-builder",
  };
  const token = process.env.GITHUB_TOKEN;
  if (typeof token === "string" && token.trim().length > 0) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }

  try {
    const response = await fetch(apiUrl, { headers });
    if (!response.ok) {
      console.warn(`[release-manifest] GitHub API responded ${response.status} for ${repo}; falling back to package.json version.`);
      return null;
    }
    return await response.json();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[release-manifest] Failed to fetch latest release for ${repo} (${message}); falling back to package.json version.`);
    return null;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const fallbackVersion = readPackageVersion();
  let releaseJson = null;

  if (opts.input) {
    const inputPath = path.resolve(process.cwd(), opts.input);
    releaseJson = JSON.parse(fs.readFileSync(inputPath, "utf8"));
  } else if (opts.fetch) {
    releaseJson = await fetchLatestRelease(opts.repo);
  }

  const manifest = buildReleaseManifest(releaseJson, {
    repo: opts.repo,
    fallbackVersion,
  });

  const outputPath = path.resolve(process.cwd(), opts.output);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  main().catch((error) => {
    console.error("[release-manifest]", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
