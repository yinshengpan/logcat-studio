/**
 * @file 网络抓包前端公共辅助工具（proxyHelpers）
 * 收敛多处弹窗与主窗口复用的 Header 文本解析、重放跳点 Header 过滤与 HTTP 状态码钳位逻辑。
 */
import type { ProxyDecodedBody, ProxyHeaderPair } from "../../types";

/** 构造用于放大弹窗或内嵌 JSON 预览的虚拟 `ProxyDecodedBody` 对象。 */
export function makeVirtualJsonBody(
  jsonText: string,
  rawSize?: number
): ProxyDecodedBody {
  return {
    kind: "json",
    text: jsonText,
    dataUri: null,
    mime: "application/json",
    rawSize: rawSize ?? jsonText.length,
    decodedSize: jsonText.length,
    truncated: false,
    encoding: null,
  };
}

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

const ANDROID_API_VERSION_MAP: Record<number, string> = {
  21: "5.0",
  22: "5.1",
  23: "6.0",
  24: "7.0",
  25: "7.1",
  26: "8.0",
  27: "8.1",
  28: "9",
  29: "10",
  30: "11",
  31: "12",
  32: "12L",
  33: "13",
  34: "14",
  35: "15",
  36: "16",
};

/** 将 Android SDK API 等级格式化为可读系统版本文案（如 `34 -> "Android 14 (API 34)"`）。 */
export function formatAndroidVersion(sdkInt: number): string {
  if (!Number.isFinite(sdkInt) || sdkInt <= 0) return "";
  const api = Math.trunc(sdkInt);
  const ver = ANDROID_API_VERSION_MAP[api];
  return ver ? `Android ${ver} (API ${api})` : `API ${api}`;
}
