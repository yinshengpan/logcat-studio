/**
 * @file 轻量更新检查工具
 * 通过 GitHub `releases/latest` 重定向查询最新正式版本，仅提示用户前往下载页手动安装（无自动下载/安装、无需签名密钥）。
 */
import { fetchLatestReleaseTag } from "../api/tauri";

/** GitHub 仓库标识 */
export const GITHUB_REPO = "yinshengpan/logcat-studio";
/** GitHub 仓库主页链接 */
export const GITHUB_REPO_URL = `https://github.com/${GITHUB_REPO}`;
/** Release 列表页（兜底下载页） */
export const RELEASES_PAGE_URL = `${GITHUB_REPO_URL}/releases`;
/** 官方网站与在线预览链接 */
export const OFFICIAL_WEBSITE_URL = "https://logcat.pc.ci";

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
 * 由 Release tag 构造最新版本信息；tag 非法（如非版本号）时返回 `null`。
 * @param tag 例如 `v0.2.0`
 */
export function releaseFromTag(tag: string | null | undefined): LatestRelease | null {
  if (!tag || parseVersion(tag).length === 0) return null;
  const t = tag.trim();
  return {
    version: t.replace(/^v/i, ""),
    url: `${RELEASES_PAGE_URL}/tag/${encodeURIComponent(t)}`,
  };
}

/**
 * 通过后端查询 GitHub 最新正式版并与当前版本比较（后端走 `releases/latest` 重定向，不受 API 限流影响）。
 * 仓库尚无 Release 时视为已是最新。
 * @param current 当前应用版本
 * @throws 网络失败或响应非法时抛出错误
 */
export async function checkForUpdate(current: string): Promise<UpdateCheckResult> {
  const tag = await fetchLatestReleaseTag();
  if (tag === null) {
    return { hasUpdate: false, current, latest: current, url: RELEASES_PAGE_URL };
  }
  const latest = releaseFromTag(tag);
  if (!latest) throw new Error(`Unrecognized release tag: ${tag}`);
  return {
    hasUpdate: compareVersions(latest.version, current) > 0,
    current,
    latest: latest.version,
    url: latest.url,
  };
}
