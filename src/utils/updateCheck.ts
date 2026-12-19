/**
 * @file 轻量更新检查工具
 * 通过 GitHub Releases API 查询最新正式版本，仅提示用户前往下载页手动安装（无自动下载/安装、无需签名密钥）。
 */

/** GitHub 仓库标识 */
export const GITHUB_REPO = "yinshengpan/logcat-studio";
/** 最新 Release 查询接口 */
export const LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
/** Release 列表页（兜底下载页） */
export const RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases`;

/** 最新版本信息 */
export interface LatestRelease {
  /** 规范化版本号（不含前导 `v`） */
  version: string;
  /** Release 页面链接 */
  url: string;
}

/** 更新检查结果 */
export interface UpdateCheckResult {
  /** 是否存在比当前版本更新的发布 */
  hasUpdate: boolean;
  /** 当前版本 */
  current: string;
  /** 最新版本 */
  latest: string;
  /** 下载页链接 */
  url: string;
}

/**
 * 解析版本号为数字段数组，忽略前导 `v` 与 `-`/`+` 之后的预发布/构建后缀。
 * @param v 版本字符串，如 `v1.2.3`
 * @returns 数字段数组；非法输入返回空数组
 */
function parseVersion(v: string): number[] {
  const core = v.trim().replace(/^v/i, "").split(/[-+]/)[0];
  if (!/^\d+(\.\d+)*$/.test(core)) return [];
  return core.split(".").map((n) => Number.parseInt(n, 10));
}

/**
 * 比较两个语义化版本号。
 * @returns 正数表示 a > b，负数表示 a < b，0 表示相等；任一非法时返回 0
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa.length === 0 || pb.length === 0) return 0;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * 校验并提取 GitHub Release 响应；草稿与预发布版本一律忽略。
 * @param data API 返回的 JSON
 * @returns 合法的最新版本信息，否则 `null`
 */
export function parseLatestRelease(data: unknown): LatestRelease | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.draft === true || d.prerelease === true) return null;
  if (typeof d.tag_name !== "string" || parseVersion(d.tag_name).length === 0) return null;
  const url =
    typeof d.html_url === "string" && d.html_url.startsWith(`https://github.com/${GITHUB_REPO}/`)
      ? d.html_url
      : RELEASES_PAGE_URL;
  return { version: d.tag_name.trim().replace(/^v/i, ""), url };
}

/**
 * 查询 GitHub 最新 Release 并与当前版本比较。
 * @param current 当前应用版本
 * @param timeoutMs 请求超时毫秒数
 * @throws 网络失败、限流或响应非法时抛出错误
 */
export async function checkForUpdate(current: string, timeoutMs = 8000): Promise<UpdateCheckResult> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(LATEST_RELEASE_API, {
      headers: { Accept: "application/vnd.github+json" },
      signal: ctrl.signal,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const latest = parseLatestRelease(await resp.json());
    if (!latest) throw new Error("Invalid release response");
    return {
      hasUpdate: compareVersions(latest.version, current) > 0,
      current,
      latest: latest.version,
      url: latest.url,
    };
  } finally {
    window.clearTimeout(timer);
  }
}
