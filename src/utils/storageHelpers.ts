/**
 * @file 应用存储检查器纯逻辑与数据转换工具模块
 * 聚合 SQLite / SharedPreferences / DataStore 的路径识别、包名推导、CSV/JSON 导出序列化、
 * JSON 单元格预扫描、KV 类型合法性校验与本地 SQL 历史读写，便于独立单测与复用。
 */
import type {
  KvEntry,
  SqliteCellValue,
  SqliteQueryResult,
  StorageKind,
  StorageOpenSource,
} from "../types";
import { findFirstJsonSlice, type JsonPayloadSlice } from "./formatters";
import { STORAGE_KEYS } from "./storageKeys";

/** 侧栏「直接打开文件」条目 */
export interface DirectFileItem {
  id: string;
  name: string;
  kind: StorageKind;
  source: StorageOpenSource;
  displayPath: string;
}

/** SQLite 检查区标签页类型 */
export type SqliteTab = "data" | "sql" | "schema";

/** 表格单元格文本预览最大字符数（点击复制与 JSON 弹窗仍保留完整值） */
export const MAX_CELL_PREVIEW_CHARS = 1000;
export const MAX_SQL_HISTORY_PER_DB = 8;
/** SQL 历史字典最多保留的数据库键数（超限时按最久未使用淘汰，防止 localStorage 配额膨胀） */
export const MAX_SQL_HISTORY_DBS = 40;

/** 判断本地文件路径是否为受支持的 SQLite / SharedPreferences / DataStore 文件 */
export function isSupportedStorageLocalPath(path: string): boolean {
  return /\.(db|sqlite|sqlite3|db3|xml|preferences_pb|pb)$/i.test(path);
}

/** 预计算查询结果中每个文本单元格的首个 JSON 切片，避免筛选输入或弹出提示时重复扫描 */
export function computeResultJsonSlices(
  result: SqliteQueryResult | null
): (JsonPayloadSlice | null)[][] {
  if (!result) return [];
  return result.rows.map((row) =>
    row.map((cell) => {
      if (cell.kind !== "text") return null;
      const text = cell.value.text;
      if (text.length < 2 || !text.includes('"') || (!text.includes("{") && !text.includes("["))) {
        return null;
      }
      return findFirstJsonSlice(text);
    })
  );
}

/** 根据文件扩展名推导存储检查器类型 */
export function inferKindFromPath(path: string): StorageKind {
  const lower = path.toLowerCase();
  if (lower.endsWith(".xml")) return "shared_prefs";
  if (lower.endsWith(".preferences_pb") || lower.endsWith(".pb")) return "datastore";
  return "sqlite";
}

/** 从 `/data/data/<pkg>/...`、`/data/user/<uid>/<pkg>/...`、`/data/user_de/<uid>/<pkg>/...` 中自动推导包名 */
export function inferPackageFromDevicePath(path: string): string | null {
  const m = path.match(
    /^\/data\/(?:data|user\/\d+|user_de\/\d+)\/([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)(?:\/|$)/
  );
  return m ? m[1] : null;
}

/** 生成指定表名的默认只读预览 SQL 语句 */
export function buildSelectAllSql(tableName: string): string {
  return `SELECT * FROM "${tableName.replace(/"/g, '""')}" LIMIT 100;`;
}

/** 将单个 SQLite 单元格转换为纯文本表示（用于复制与 CSV 导出） */
export function cellToPlainText(cell: SqliteCellValue): string {
  switch (cell.kind) {
    case "null":
      return "";
    case "integer":
    case "real":
      return String(cell.value);
    case "text":
      return cell.value.text;
    case "blob":
      return `<BLOB ${cell.value.size} B: ${cell.value.hexPreview}>`;
  }
}

/** RFC 4180 CSV 单元格转义 */
export function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** 将 SQLite 查询结果序列化为 CRLF 分隔的 CSV 文本 */
export function buildCsv(result: SqliteQueryResult): string {
  const header = result.columns.map(escapeCsvCell).join(",");
  const lines = result.rows.map((row) =>
    row.map((cell) => escapeCsvCell(cellToPlainText(cell))).join(",")
  );
  return [header, ...lines].join("\r\n");
}

/** 将 SQLite 查询结果序列化为格式化 JSON 数组（对同名列自动追加序号避免覆写丢数据） */
export function buildJsonRows(result: SqliteQueryResult): string {
  const seen = new Map<string, number>();
  const uniqueCols = result.columns.map((col) => {
    const count = (seen.get(col) ?? 0) + 1;
    seen.set(col, count);
    return count === 1 ? col : `${col}_${count}`;
  });
  const objs = result.rows.map((row) => {
    const obj: Record<string, unknown> = {};
    uniqueCols.forEach((col, idx) => {
      const cell = row[idx];
      if (!cell || cell.kind === "null") obj[col] = null;
      else if (cell.kind === "integer" || cell.kind === "real") obj[col] = cell.value;
      else if (cell.kind === "text") obj[col] = cell.value.text;
      else obj[col] = `<BLOB ${cell.value.size} B>`;
    });
    return obj;
  });
  return JSON.stringify(objs, null, 2);
}

/** 为存储打开来源构造稳定唯一键（用于 SQL 历史索引） */
export function getStorageSourceKey(source: StorageOpenSource | null): string {
  if (!source) return "";
  return source.kind === "local"
    ? `local:${source.localPath}`
    : `device:${source.serial}:${source.remotePath}`;
}

/** 从 `localStorage` 安全读取按数据库分组的 SQL 执行历史 */
export function loadSqlHistoryMap(): Record<string, string[]> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(STORAGE_KEYS.STORAGE_SQL_HISTORY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        out[k] = v
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .slice(0, MAX_SQL_HISTORY_PER_DB);
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** 将 SQL 历史字典持久化至 `localStorage`（受数据库键数上限约束） */
export function saveSqlHistoryMap(map: Record<string, string[]>): void {
  try {
    if (typeof localStorage === "undefined") return;
    const entries = Object.entries(map);
    const bounded =
      entries.length > MAX_SQL_HISTORY_DBS
        ? Object.fromEntries(entries.slice(entries.length - MAX_SQL_HISTORY_DBS))
        : map;
    localStorage.setItem(STORAGE_KEYS.STORAGE_SQL_HISTORY, JSON.stringify(bounded));
  } catch {
    // 忽略受限存储异常
  }
}

/** 截断超长单元格文本以便表格预览渲染 */
export function truncatePreviewText(text: string): { display: string; clipped: boolean } {
  if (text.length <= MAX_CELL_PREVIEW_CHARS) return { display: text, clipped: false };
  return { display: `${text.slice(0, MAX_CELL_PREVIEW_CHARS)}…`, clipped: true };
}

/** 精确比对两个存储来源（区分 local 与不同设备的同路径文件，防止多设备侧边栏串台） */
export function isSameStorageSource(
  a: StorageOpenSource | null | undefined,
  b: StorageOpenSource
): boolean {
  if (!a || a.kind !== b.kind) return false;
  if (a.kind === "local" && b.kind === "local") {
    return a.localPath === b.localPath;
  }
  if (a.kind === "device" && b.kind === "device") {
    return a.serial === b.serial && a.remotePath === b.remotePath;
  }
  return false;
}

/**
 * 校验 SharedPreferences / Preferences DataStore 条目值是否符合目标类型约束。
 * - `int`：32 位有符号整数
 * - `long`：64 位有符号整数（BigInt 精确校验）
 * - `float`：须在 IEEE 754 `f32` 有限范围内（与 Rust `f32::parse` 一致）
 * - `string_set`：须为 JSON 字符串数组
 */
export function validateKvValue(valueType: string, raw: string): boolean {
  const trimmed = raw.trim();
  switch (valueType) {
    case "string":
      return true;
    case "boolean":
      return trimmed === "true" || trimmed === "false";
    case "int":
      return (
        /^-?\d+$/.test(trimmed) &&
        Number(trimmed) >= -2147483648 &&
        Number(trimmed) <= 2147483647
      );
    case "long":
      try {
        if (!/^-?\d+$/.test(trimmed)) return false;
        const bi = BigInt(trimmed);
        return bi >= -9223372036854775808n && bi <= 9223372036854775807n;
      } catch {
        return false;
      }
    case "float": {
      if (!trimmed) return false;
      if (trimmed === "NaN" || trimmed === "Infinity" || trimmed === "-Infinity") return true;
      const n = Number(trimmed);
      return Number.isFinite(n) && Number.isFinite(Math.fround(n));
    }
    case "double": {
      if (!trimmed) return false;
      if (trimmed === "NaN" || trimmed === "Infinity" || trimmed === "-Infinity") return true;
      const n = Number(trimmed);
      return Number.isFinite(n);
    }
    case "string_set":
      try {
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed) && parsed.every((x) => typeof x === "string");
      } catch {
        return false;
      }
    default:
      return false;
  }
}

/** KV 保存前合并草稿与未提交表单的输入参数 */
export interface PrepareKvSaveParams {
  origEntries: KvEntry[];
  draftEntries: KvEntry[] | null;
  editingKvKey: string | null;
  editKvValue: string;
  addingKv: boolean;
  newKvKey: string;
  newKvType: string;
  newKvValue: string;
}

/** KV 保存前合并校验结果 */
export type PrepareKvSaveResult =
  | { ok: true; entries: KvEntry[]; changed: boolean }
  | { ok: false; reason: "invalid_key" | "duplicate_key" | "invalid_value" };

/**
 * 合并已暂存草稿、当前尚未点勾的行内编辑与未点新增的新增表单，并判定是否与原始内容存在净差异。
 * 保证首次直接编辑后点击「保存」即可一次校验并合入，避免因 `draftEntries === null` 静默早退。
 */
export function prepareKvEntriesForSave({
  origEntries,
  draftEntries,
  editingKvKey,
  editKvValue,
  addingKv,
  newKvKey,
  newKvType,
  newKvValue,
}: PrepareKvSaveParams): PrepareKvSaveResult {
  let entries: KvEntry[] = draftEntries ? [...draftEntries] : [...origEntries];

  if (editingKvKey !== null) {
    const target = entries.find((e) => e.key === editingKvKey);
    if (target) {
      if (!validateKvValue(target.valueType, editKvValue)) {
        return { ok: false, reason: "invalid_value" };
      }
      const normalized =
        target.valueType === "string" || target.valueType === "string_set"
          ? editKvValue
          : editKvValue.trim();
      entries = entries.map((e) =>
        e.key === editingKvKey ? { ...e, value: normalized } : e
      );
    }
  }

  if (addingKv && (newKvKey.trim().length > 0 || newKvValue.length > 0)) {
    const key = newKvKey.trim();
    if (!key) return { ok: false, reason: "invalid_key" };
    if (entries.some((e) => e.key === key)) return { ok: false, reason: "duplicate_key" };
    if (!validateKvValue(newKvType, newKvValue)) return { ok: false, reason: "invalid_value" };
    const normalized =
      newKvType === "string" || newKvType === "string_set" ? newKvValue : newKvValue.trim();
    entries = [...entries, { key, valueType: newKvType, value: normalized }];
  }

  const origMap = new Map(origEntries.map((e) => [e.key, `${e.valueType}:${e.value}`]));
  const nextMap = new Map(entries.map((e) => [e.key, `${e.valueType}:${e.value}`]));
  let changed = origMap.size !== nextMap.size;
  if (!changed) {
    for (const [k, v] of nextMap) {
      if (origMap.get(k) !== v) {
        changed = true;
        break;
      }
    }
  }
  return { ok: true, entries, changed };
}
