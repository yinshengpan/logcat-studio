/**
 * @file 网络抓包前端公共辅助工具（proxyHelpers）
 * 收敛多处弹窗与主窗口复用的 Header 文本解析、重放跳点 Header 过滤与 HTTP 状态码钳位逻辑。
 */
import type { ProxyHeaderPair } from "../../types";

const HOP_BY_HOP_REPLAY_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "proxy-connection",
]);

/** 将多行 `Name: Value` 文本解析为 Header 键值列表（忽略空行与无冒号行）。 */
export function parseHeadersText(raw: string): ProxyHeaderPair[] {
  const out: ProxyHeaderPair[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (name) out.push({ name, value });
  }
  return out;
}

/** 过滤不宜原样重放的逐跳请求头（交由 Rust HTTP 客户端重新生成）。 */
export function filterReplayHeaders(headers: ProxyHeaderPair[]): ProxyHeaderPair[] {
  return headers.filter((h) => !HOP_BY_HOP_REPLAY_HEADERS.has(h.name.toLowerCase()));
}

/** 将 HTTP 状态码输入钳位至合法范围 `100..=599`，防止越界值导致 Rust `u16` 反序列化报错。 */
export function clampHttpStatus(raw: string | number, fallback = 200): number {
  const parsed =
    typeof raw === "number" ? Math.trunc(raw) : Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(100, Math.min(599, parsed));
}
