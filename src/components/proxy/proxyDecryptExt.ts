/**
 * @file 域名解密扩展规则的归一化与 `.json` 导入/导出工具（proxyDecryptExt）
 * 保持 Logcat Studio 内核 100% 通用：复杂协议规则通过声明式 `ProxyDecryptEnvelope` JSON 扩展包导入/导出。
 */
import type { ProxyDecryptEnvelope, ProxyDecryptRule } from "../../types";

export const DEFAULT_DECRYPT_HEADER_NAME = "X-Logcat-Studio-Decrypt-Key";

export const DEFAULT_ENVELOPE: ProxyDecryptEnvelope = {
  reqSource: "form",
  reqField: "",
  resSource: "json",
  resField: "",
  algorithm: "aes_gcm",
  algorithmField: "",
  algorithmMap: {},
  resCompressHeader: "",
  resSignField: "",
  resSignTemplate: "",
  batchArrayField: "",
  batchIdField: "",
  batchCipherField: "",
  batchAlgorithmField: "",
  labelFields: "",
};

/** 归一化声明式字段信封配置，确保所有字段类型安全。 */
export function normalizeEnvelope(
  raw?: Partial<ProxyDecryptEnvelope> | null
): ProxyDecryptEnvelope {
  const reqSource =
    raw?.reqSource === "auto" || raw?.reqSource === "json" || raw?.reqSource === "body"
      ? raw.reqSource
      : "form";
  const resSource = raw?.resSource === "body" ? "body" : "json";
  const algorithm = raw?.algorithm === "aes_ecb" ? "aes_ecb" : "aes_gcm";
  const algorithmMap: Record<string, string> = {};
  if (raw?.algorithmMap && typeof raw.algorithmMap === "object" && !Array.isArray(raw.algorithmMap)) {
    for (const [k, v] of Object.entries(raw.algorithmMap)) {
      const ck = k.trim();
      if (!ck || typeof v !== "string") continue;
      algorithmMap[ck] = v.trim().toLowerCase() === "aes_ecb" ? "aes_ecb" : "aes_gcm";
    }
  }
  return {
    reqSource,
    reqField: typeof raw?.reqField === "string" ? raw.reqField.trim() : "",
    resSource,
    resField: typeof raw?.resField === "string" ? raw.resField.trim() : "",
    algorithm,
    algorithmField: typeof raw?.algorithmField === "string" ? raw.algorithmField.trim() : "",
    algorithmMap,
    resCompressHeader:
      typeof raw?.resCompressHeader === "string" ? raw.resCompressHeader.trim() : "",
    resSignField: typeof raw?.resSignField === "string" ? raw.resSignField.trim() : "",
    resSignTemplate: typeof raw?.resSignTemplate === "string" ? raw.resSignTemplate : "",
    batchArrayField: typeof raw?.batchArrayField === "string" ? raw.batchArrayField.trim() : "",
    batchIdField: typeof raw?.batchIdField === "string" ? raw.batchIdField.trim() : "",
    batchCipherField: typeof raw?.batchCipherField === "string" ? raw.batchCipherField.trim() : "",
    batchAlgorithmField:
      typeof raw?.batchAlgorithmField === "string" ? raw.batchAlgorithmField.trim() : "",
    labelFields: typeof raw?.labelFields === "string" ? raw.labelFields.trim() : "",
  };
}

/** 归一化单条域名解密规则（兼容缺失字段与旧预设平滑回退为 `aes_gcm`）。 */
export function normalizeDecryptRule(
  raw: Partial<ProxyDecryptRule>,
  fallbackId: string
): ProxyDecryptRule {
  const preset: ProxyDecryptRule["preset"] =
    raw.preset === "envelope" || raw.preset === "aes_ecb" || raw.preset === "aes_gcm"
      ? raw.preset
      : "aes_gcm";
  const headerName =
    typeof raw.headerName === "string" && raw.headerName.trim()
      ? raw.headerName.trim()
      : DEFAULT_DECRYPT_HEADER_NAME;
  return {
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : fallbackId,
    name: typeof raw.name === "string" ? raw.name.trim() : "",
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
    hostPattern: typeof raw.hostPattern === "string" ? raw.hostPattern.trim() : "",
    pathPattern: typeof raw.pathPattern === "string" ? raw.pathPattern.trim() : "",
    preset,
    keySource: raw.keySource === "static" ? "static" : "header",
    headerName,
    staticKey: typeof raw.staticKey === "string" ? raw.staticKey : "",
    stripHeader: typeof raw.stripHeader === "boolean" ? raw.stripHeader : true,
    envelope: preset === "envelope" ? normalizeEnvelope(raw.envelope) : null,
  };
}

/** 解析导入的扩展 `.json` 文本（支持 `{ rules: [...] }`、数组或单条规则对象）。 */
export function parseDecryptExtensionJson(rawText: string): ProxyDecryptRule[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("Invalid JSON syntax");
  }

  let items: unknown[];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.rules)) {
      items = obj.rules;
    } else if (typeof obj.hostPattern === "string") {
      items = [obj];
    } else {
      throw new Error("Extension JSON must contain a rules array or a rule with hostPattern");
    }
  } else {
    throw new Error("Extension JSON must be an object or array");
  }

  const out: ProxyDecryptRule[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Rule #${i + 1} is not a valid object`);
    }
    const rule = normalizeDecryptRule(
      item as Partial<ProxyDecryptRule>,
      `ext-${Date.now().toString(36)}-${i}`
    );
    if (!rule.hostPattern) {
      throw new Error(`Rule #${i + 1} is missing hostPattern`);
    }
    out.push(rule);
  }

  if (out.length === 0) {
    throw new Error("No decrypt rules found in extension JSON");
  }
  return out;
}

/** 序列化解密规则扩展包（自动剥离 `staticKey`，防止导出分享时泄露静态密钥）。 */
export function serializeDecryptExtensionJson(rules: ProxyDecryptRule[]): string {
  const sanitized = rules.map((r) => ({
    ...r,
    staticKey: "",
    ...(r.preset === "envelope" ? { envelope: normalizeEnvelope(r.envelope) } : { envelope: undefined }),
  }));
  return JSON.stringify({ version: 1, rules: sanitized }, null, 2);
}

/** 将动态算法映射表格式化为单行简写（如 `3=aes_gcm, 0.0.2=aes_ecb`）。 */
export function formatAlgorithmMap(map?: Record<string, string> | null): string {
  if (!map) return "";
  return Object.entries(map)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
}

/** 解析单行算法映射文本（如 `3=aes_gcm, 0.0.2=aes_ecb`）。 */
export function parseAlgorithmMap(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of text.split(/[,;\n]/)) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim().toLowerCase();
    if (!key) continue;
    out[key] = val === "aes_ecb" || val === "ecb" ? "aes_ecb" : "aes_gcm";
  }
  return out;
}
