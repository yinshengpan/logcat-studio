/**
 * @file 统一版本号同步与一致性校验脚本（以 `package.json` 为单一版本源）。
 * 仅操作 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、
 * `src-tauri/Cargo.lock` 中的 `logcat-studio` 条目以及官网兜底版本（`website/index.html`、`website/app.js`），
 * 严格保留原始缩进与换行符（LF/CRLF），且在内容无变化时跳过写盘，避免刷新 `Cargo.toml` mtime 触发无意义 Rust 重编译。
 * 注：`website/release-manifest.json` 刻意不纳入本脚本校验，由 `generate-site-release-manifest.mjs` /
 * `deploy-site.yml` 随已发布 GitHub Release 动态生成，避免本地提版尚未发版时与实际 Release 资产错位。
 *
 * 用法：
 *   node scripts/sync-version.mjs <x.y.z>   # 一键将 6 处同步为指定三段数字版本
 *   node scripts/sync-version.mjs --sync    # 以 package.json 为源同步其余 5 处
 *   node scripts/sync-version.mjs --check   # 只读校验 6 处版本合法且一致
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 严格三段数字语义版本正则（兼容 Windows WiX MSI 与 NSIS 打包约束）。 */
export const SEMVER_RE = /^\d+\.\d+\.\d+$/;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 校验版本号是否为合法的三段数字格式（如 `0.5.0`）。
 * @param {string} version 待校验的版本号字符串
 * @returns {boolean} 是否合法
 */
export function isValidVersion(version) {
  return typeof version === "string" && SEMVER_RE.test(version);
}

/**
 * 替换 JSON 文件顶层 `"version": "..."` 字段值，保留原有缩进与换行符。
 * @param {string} content JSON 原文本
 * @param {string} nextVersion 目标版本号
 * @returns {string} 替换后的文本
 */
export function replaceJsonVersion(content, nextVersion) {
  const re = /^([ \t]{2}"version"\s*:\s*")[^"]+(")/m;
  if (!re.test(content)) {
    throw new Error('Could not locate top-level "version" field in JSON');
  }
  return content.replace(re, `$1${nextVersion}$2`);
}

/**
 * 替换 `Cargo.toml` 中 `[package]` 区块下的首个 `version = "..."`，绝不触碰 `[dependencies]`。
 * @param {string} content Cargo.toml 原文本
 * @param {string} nextVersion 目标版本号
 * @returns {string} 替换后的文本
 */
export function replaceCargoTomlVersion(content, nextVersion) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  let inPackage = false;
  let replaced = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inPackage = trimmed === "[package]";
      continue;
    }
    if (inPackage && /^version\s*=\s*"[^"]+"/.test(trimmed)) {
      lines[i] = lines[i].replace(/^(\s*version\s*=\s*")[^"]+(")/, `$1${nextVersion}$2`);
      replaced = true;
      break;
    }
  }

  if (!replaced) {
    throw new Error("Could not locate [package] version in Cargo.toml");
  }
  return lines.join(eol);
}

/**
 * 替换 `Cargo.lock` 中 `name = "logcat-studio"` 紧跟的 `version = "..."`，绝不误改第三方依赖。
 * @param {string} content Cargo.lock 原文本
 * @param {string} nextVersion 目标版本号
 * @returns {string} 替换后的文本
 */
export function replaceCargoLockVersion(content, nextVersion) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  let inSelfPackage = false;
  let replaced = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "[[package]]") {
      inSelfPackage = false;
      continue;
    }
    if (trimmed === 'name = "logcat-studio"') {
      inSelfPackage = true;
      continue;
    }
    if (inSelfPackage && /^version\s*=\s*"[^"]+"/.test(trimmed)) {
      lines[i] = lines[i].replace(/^(\s*version\s*=\s*")[^"]+(")/, `$1${nextVersion}$2`);
      replaced = true;
      break;
    }
  }

  if (!replaced) {
    throw new Error('Could not locate [[package]] version for "logcat-studio" in Cargo.lock');
  }
  return lines.join(eol);
}

/**
 * 替换 `website/index.html` 中 `#hero-version-label`、`#release-version-label` 的兜底版本号，
 * 并同步可选的 JSON-LD `softwareVersion` 与静态资源缓存版本串（`styles.css?v=`、`app.js?v=`）。
 * @param {string} content HTML 原文本
 * @param {string} nextVersion 目标版本号
 * @returns {string} 替换后的文本
 */
export function replaceWebsiteHtmlVersion(content, nextVersion) {
  let replaced = 0;
  let next = content.replace(
    /(id="(?:hero|release)-version-label"[^>]*>)v\d+\.\d+\.\d+(<\/span>)/g,
    (_, open, close) => {
      replaced += 1;
      return `${open}v${nextVersion}${close}`;
    }
  );
  if (replaced < 2) {
    throw new Error("Could not locate hero/release fallback version labels in website/index.html");
  }
  next = next.replace(/("softwareVersion"\s*:\s*")\d+\.\d+\.\d+(")/g, `$1${nextVersion}$2`);
  next = next.replace(/((?:styles\.css|app\.js)\?v=)\d+\.\d+\.\d+/g, `$1${nextVersion}`);
  return next;
}

/**
 * 替换 `website/app.js` 中 `state.manifest` 兜底 `version` / `tagName` 与 `renderReleaseState` 兜底版本。
 * @param {string} content JS 原文本
 * @param {string} nextVersion 目标版本号
 * @returns {string} 替换后的文本
 */
export function replaceWebsiteAppJsVersion(content, nextVersion) {
  const reVersion = /^([ \t]*version:\s*")\d+\.\d+\.\d+(")/m;
  const reTag = /^([ \t]*tagName:\s*"v)\d+\.\d+\.\d+(")/m;
  const reFallback = /(m\.version\s*\|\|\s*")\d+\.\d+\.\d+(")/;
  if (!reVersion.test(content) || !reTag.test(content) || !reFallback.test(content)) {
    throw new Error("Could not locate fallback version fields in website/app.js");
  }
  return content
    .replace(reVersion, `$1${nextVersion}$2`)
    .replace(reTag, `$1${nextVersion}$2`)
    .replace(reFallback, `$1${nextVersion}$2`);
}

/**
 * 只读解析仓库清单与官网兜底文件中的当前版本号。
 * @param {string} rootDir 仓库根目录绝对路径
 * @returns {{ packageJson: string | null, tauriConf: string | null, cargoToml: string | null, cargoLock: string | null, websiteHtml: string | null, websiteAppJs: string | null }}
 */
export function extractVersionsFromRepo(rootDir = REPO_ROOT) {
  const pkgRaw = fs.readFileSync(path.join(rootDir, "package.json"), "utf8");
  const tauriRaw = fs.readFileSync(path.join(rootDir, "src-tauri/tauri.conf.json"), "utf8");
  const cargoTomlRaw = fs.readFileSync(path.join(rootDir, "src-tauri/Cargo.toml"), "utf8");
  const cargoLockRaw = fs.readFileSync(path.join(rootDir, "src-tauri/Cargo.lock"), "utf8");
  const websiteHtmlRaw = fs.readFileSync(path.join(rootDir, "website/index.html"), "utf8");
  const websiteAppJsRaw = fs.readFileSync(path.join(rootDir, "website/app.js"), "utf8");

  const pkgVer = pkgRaw.match(/^[ \t]{2}"version"\s*:\s*"([^"]+)"/m)?.[1] ?? null;
  const tauriVer = tauriRaw.match(/^[ \t]{2}"version"\s*:\s*"([^"]+)"/m)?.[1] ?? null;
  const websiteHeroVer =
    websiteHtmlRaw.match(/id="hero-version-label"[^>]*>v(\d+\.\d+\.\d+)<\/span>/)?.[1] ?? null;
  const websiteReleaseVer =
    websiteHtmlRaw.match(/id="release-version-label"[^>]*>v(\d+\.\d+\.\d+)<\/span>/)?.[1] ?? null;
  const hasLdVer = /"softwareVersion"\s*:/.test(websiteHtmlRaw);
  const hasCssVer = /styles\.css\?v=/.test(websiteHtmlRaw);
  const hasJsVer = /app\.js\?v=/.test(websiteHtmlRaw);
  const websiteLdVer =
    websiteHtmlRaw.match(/"softwareVersion"\s*:\s*"(\d+\.\d+\.\d+)"/)?.[1] ?? null;
  const websiteCssVer = websiteHtmlRaw.match(/styles\.css\?v=(\d+\.\d+\.\d+)/)?.[1] ?? null;
  const websiteJsVer = websiteHtmlRaw.match(/app\.js\?v=(\d+\.\d+\.\d+)/)?.[1] ?? null;
  const optionalOk =
    (!hasLdVer || websiteLdVer === websiteHeroVer) &&
    (!hasCssVer || websiteCssVer === websiteHeroVer) &&
    (!hasJsVer || websiteJsVer === websiteHeroVer);
  const websiteHtmlVer =
    websiteHeroVer && websiteHeroVer === websiteReleaseVer && optionalOk ? websiteHeroVer : null;
  const appManifestVer = websiteAppJsRaw.match(/^[ \t]*version:\s*"(\d+\.\d+\.\d+)"/m)?.[1] ?? null;
  const appTagVer = websiteAppJsRaw.match(/^[ \t]*tagName:\s*"v(\d+\.\d+\.\d+)"/m)?.[1] ?? null;
  const appFallbackVer = websiteAppJsRaw.match(/m\.version\s*\|\|\s*"(\d+\.\d+\.\d+)"/)?.[1] ?? null;
  const websiteAppJsVer =
    appManifestVer && appManifestVer === appTagVer && appManifestVer === appFallbackVer
      ? appManifestVer
      : null;

  let cargoTomlVer = null;
  let inPackage = false;
  for (const line of cargoTomlRaw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inPackage = trimmed === "[package]";
      continue;
    }
    if (inPackage) {
      const m = trimmed.match(/^version\s*=\s*"([^"]+)"/);
      if (m) {
        cargoTomlVer = m[1];
        break;
      }
    }
  }

  let cargoLockVer = null;
  let inSelf = false;
  for (const line of cargoLockRaw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "[[package]]") {
      inSelf = false;
      continue;
    }
    if (trimmed === 'name = "logcat-studio"') {
      inSelf = true;
      continue;
    }
    if (inSelf) {
      const m = trimmed.match(/^version\s*=\s*"([^"]+)"/);
      if (m) {
        cargoLockVer = m[1];
        break;
      }
    }
  }

  return {
    packageJson: pkgVer,
    tauriConf: tauriVer,
    cargoToml: cargoTomlVer,
    cargoLock: cargoLockVer,
    websiteHtml: websiteHtmlVer,
    websiteAppJs: websiteAppJsVer,
  };
}

/**
 * 命令行入口。
 */
function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    console.error("Usage: node scripts/sync-version.mjs <x.y.z | --sync | --check>");
    process.exit(1);
  }

  const arg = args[0];

  if (arg === "--check") {
    const versions = extractVersionsFromRepo(REPO_ROOT);
    const entries = Object.entries(versions);
    const bad = entries.filter(([, v]) => !v || !isValidVersion(v));
    const unique = new Set(entries.map(([, v]) => v));
    if (bad.length > 0 || unique.size !== 1) {
      console.error("Version mismatch or invalid format detected:");
      for (const [key, val] of entries) {
        console.error(`  ${key}: ${val ?? "<missing>"}`);
      }
      console.error("Run `pnpm version:sync` (or `pnpm version:bump <x.y.z>`) to align all manifests.");
      process.exit(1);
    }
    const [ver] = unique;
    console.log(`All manifest versions are aligned: ${ver}`);
    return;
  }

  let targetVersion;
  if (arg === "--sync") {
    const { packageJson } = extractVersionsFromRepo(REPO_ROOT);
    if (!packageJson || !isValidVersion(packageJson)) {
      console.error(
        `Invalid package.json version "${packageJson ?? "<missing>"}". Expected MAJOR.MINOR.PATCH (e.g. 0.5.0).`
      );
      process.exit(1);
    }
    targetVersion = packageJson;
  } else {
    if (!isValidVersion(arg)) {
      console.error(`Invalid version "${arg}". Expected MAJOR.MINOR.PATCH (e.g. 0.5.0).`);
      process.exit(1);
    }
    targetVersion = arg;
  }

  const targets = [
    { rel: "package.json", replacer: replaceJsonVersion },
    { rel: "src-tauri/tauri.conf.json", replacer: replaceJsonVersion },
    { rel: "src-tauri/Cargo.toml", replacer: replaceCargoTomlVersion },
    { rel: "src-tauri/Cargo.lock", replacer: replaceCargoLockVersion },
    { rel: "website/index.html", replacer: replaceWebsiteHtmlVersion },
    { rel: "website/app.js", replacer: replaceWebsiteAppJsVersion },
  ];

  // 先在内存中完成全部 6 个文件的替换校验，避免中途抛错导致部分文件已改写
  const planned = targets.map((t) => {
    const full = path.join(REPO_ROOT, t.rel);
    const before = fs.readFileSync(full, "utf8");
    const after = t.replacer(before, targetVersion);
    return { rel: t.rel, full, before, after };
  });

  const changed = [];
  for (const item of planned) {
    if (item.before !== item.after) {
      fs.writeFileSync(item.full, item.after, "utf8");
      changed.push(item.rel);
    }
  }

  if (changed.length === 0) {
    console.log(`Already aligned at ${targetVersion} (no files written).`);
  } else {
    console.log(`Synced version to ${targetVersion}: ${changed.join(", ")}`);
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main();
}
