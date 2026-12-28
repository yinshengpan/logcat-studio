/**
 * @file 网络抓包窗口静态预设与 `localStorage` 持久化工具（proxyStorage）
 * 收敛默认 SSL/上游/调试配置、弱网预设表与偏好读写逻辑，保持主组件 `NetworkProxyApp` 职责聚焦。
 */
import type {
  ProxyDebugConfig,
  ProxyDecryptRule,
  ProxySslPolicy,
  ProxyThrottleConfig,
  ProxyUpstreamConfig,
} from "../../types";
import { normalizeDecryptRule } from "./proxyDecryptExt";
import { STORAGE_KEYS } from "../../utils/storageKeys";

export const DEFAULT_PORT = 8888;
export const DEFAULT_SPLIT_RATIO = 0.56;
export const DEFAULT_VERTICAL_SPLIT_RATIO = 0.5;
export const MIN_SPLIT_RATIO = 0.28;
export const MAX_SPLIT_RATIO = 0.78;

export const DEFAULT_SSL_POLICY: ProxySslPolicy = {
  mode: "all",
  passthroughHosts: [],
  decryptHosts: [],
};

export const DEFAULT_UPSTREAM: ProxyUpstreamConfig = {
  mode: "direct",
  hostPort: "",
};

export const DEFAULT_THROTTLE: ProxyThrottleConfig = {
  enabled: false,
  preset: "off",
  latencyMs: 0,
  downKbps: 0,
  upKbps: 0,
  packetLossPct: 0,
};

export const DEFAULT_DEBUG_CONFIG: ProxyDebugConfig = {
  rewriteRules: [],
  breakpointRules: [],
  breakpointsEnabled: false,
  throttle: DEFAULT_THROTTLE,
  decryptRules: [],
};

export const THROTTLE_PRESETS: Record<
  Exclude<ProxyThrottleConfig["preset"], "custom">,
  ProxyThrottleConfig
> = {
  off: { enabled: false, preset: "off", latencyMs: 0, downKbps: 0, upKbps: 0, packetLossPct: 0 },
  "4g_lossy": {
    enabled: true,
    preset: "4g_lossy",
    latencyMs: 120,
    downKbps: 512,
    upKbps: 256,
    packetLossPct: 5,
  },
  "3g": {
    enabled: true,
    preset: "3g",
    latencyMs: 300,
    downKbps: 180,
    upKbps: 90,
    packetLossPct: 2,
  },
  edge: {
    enabled: true,
    preset: "edge",
    latencyMs: 600,
    downKbps: 30,
    upKbps: 15,
    packetLossPct: 5,
  },
  offline: {
    enabled: true,
    preset: "offline",
    latencyMs: 0,
    downKbps: 0,
    upKbps: 0,
    packetLossPct: 100,
  },
};

export type SplitLayout = "horizontal" | "vertical";

export interface SavedProxyPrefs {
  port: number;
  bindMode: "usb" | "lan";
  upstream: ProxyUpstreamConfig;
  splitLayout: SplitLayout;
  splitRatio: number;
  reqHeadersOpen?: boolean;
  resHeadersOpen?: boolean;
  queryOpen?: boolean;
  bodyLineNumbers?: boolean;
  includeHosts?: string[];
  excludeHosts?: string[];
}

/** 将换行/逗号/分号分隔的域名规则文本归一化为去重小写数组。 */
export function parseHostPatterns(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,;]+/)) {
    const clean = part.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/** 归一化持久化读取到的域名规则列表。 */
function normalizeHostPatternList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return parseHostPatterns(
    raw.filter((item): item is string => typeof item === "string").join("\n")
  );
}

/** 将分栏比例钳位至安全范围 `[MIN_SPLIT_RATIO, MAX_SPLIT_RATIO]`。 */
export function clampSplitRatio(val: number): number {
  return Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, val));
}

/** 读取本地持久化的主动调试规则（Map Local/Remote、断点规则与弱网限速）。 */
export function loadSavedDebugConfig(): ProxyDebugConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.PROXY_DEBUG_RULES);
    if (!raw) return DEFAULT_DEBUG_CONFIG;
    const p = JSON.parse(raw) as Partial<ProxyDebugConfig>;
    const decryptRules: ProxyDecryptRule[] = Array.isArray(p.decryptRules)
      ? (p.decryptRules as unknown[])
          .filter((r): r is Partial<ProxyDecryptRule> => Boolean(r && typeof r === "object"))
          .map((r, i) => normalizeDecryptRule(r, `dec-${i}`))
      : [];
    return {
      rewriteRules: Array.isArray(p.rewriteRules) ? p.rewriteRules : [],
      breakpointRules: Array.isArray(p.breakpointRules) ? p.breakpointRules : [],
      breakpointsEnabled: Boolean(p.breakpointsEnabled),
      decryptRules,
      throttle:
        p.throttle && typeof p.throttle === "object"
          ? {
              enabled: Boolean(p.throttle.enabled),
              preset: p.throttle.preset ?? "off",
              latencyMs: Number(p.throttle.latencyMs) || 0,
              downKbps: Number(p.throttle.downKbps) || 0,
              upKbps: Number(p.throttle.upKbps) || 0,
              packetLossPct: Math.max(0, Math.min(100, Number(p.throttle.packetLossPct) || 0)),
            }
          : { ...DEFAULT_THROTTLE },
    };
  } catch {
    return DEFAULT_DEBUG_CONFIG;
  }
}

/** 持久化主动调试规则。 */
export function saveDebugConfig(cfg: ProxyDebugConfig): void {
  try {
    localStorage.setItem(STORAGE_KEYS.PROXY_DEBUG_RULES, JSON.stringify(cfg));
  } catch {
    // 忽略存储不可用
  }
}

/** 读取本地持久化的抓包窗口轻量偏好（端口、模式、上游代理、分栏方向与比例）。 */
export function loadSavedProxyPrefs(): SavedProxyPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.PROXY_PREFS);
    if (!raw) {
      return {
        port: DEFAULT_PORT,
        bindMode: "usb",
        upstream: { ...DEFAULT_UPSTREAM },
        splitLayout: "horizontal",
        splitRatio: DEFAULT_SPLIT_RATIO,
      };
    }
    const parsed = JSON.parse(raw) as Partial<SavedProxyPrefs>;
    const port =
      typeof parsed.port === "number" && Number.isInteger(parsed.port)
        ? Math.max(1024, Math.min(65535, parsed.port))
        : DEFAULT_PORT;
    const bindMode = parsed.bindMode === "lan" ? "lan" : "usb";
    const mode = parsed.upstream?.mode;
    const upstream: ProxyUpstreamConfig = {
      mode: mode === "system" || mode === "manual" ? mode : "direct",
      hostPort: typeof parsed.upstream?.hostPort === "string" ? parsed.upstream.hostPort : "",
    };
    const splitLayout: SplitLayout =
      parsed.splitLayout === "vertical" ? "vertical" : "horizontal";
    const splitRatio =
      typeof parsed.splitRatio === "number" && Number.isFinite(parsed.splitRatio)
        ? clampSplitRatio(parsed.splitRatio)
        : splitLayout === "vertical"
          ? DEFAULT_VERTICAL_SPLIT_RATIO
          : DEFAULT_SPLIT_RATIO;
    const reqHeadersOpen =
      typeof parsed.reqHeadersOpen === "boolean" ? parsed.reqHeadersOpen : true;
    const resHeadersOpen =
      typeof parsed.resHeadersOpen === "boolean" ? parsed.resHeadersOpen : true;
    const queryOpen = typeof parsed.queryOpen === "boolean" ? parsed.queryOpen : true;
    const bodyLineNumbers =
      typeof parsed.bodyLineNumbers === "boolean" ? parsed.bodyLineNumbers : false;
    const includeHosts = normalizeHostPatternList(parsed.includeHosts);
    const excludeHosts = normalizeHostPatternList(parsed.excludeHosts);
    return {
      port,
      bindMode,
      upstream,
      splitLayout,
      splitRatio,
      reqHeadersOpen,
      resHeadersOpen,
      queryOpen,
      bodyLineNumbers,
      includeHosts,
      excludeHosts,
    };
  } catch {
    return {
      port: DEFAULT_PORT,
      bindMode: "usb",
      upstream: { ...DEFAULT_UPSTREAM },
      splitLayout: "horizontal",
      splitRatio: DEFAULT_SPLIT_RATIO,
    };
  }
}

/** 持久化抓包窗口轻量偏好。 */
export function saveProxyPrefs(prefs: SavedProxyPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEYS.PROXY_PREFS, JSON.stringify(prefs));
  } catch {
    // 忽略存储不可用
  }
}
