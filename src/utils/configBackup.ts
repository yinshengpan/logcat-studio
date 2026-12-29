/**
 * @file 配置备份 JSON 导入白名单校验与净化模块
 * 防止导入畸形配置破坏工作区状态，同时默认剥离本机路径与可执行命令字段（避免跨机路径覆写与命令注入风险）。
 */
import {
  AppSettings,
  FilterHistoryItem,
  FoldRule,
  HighlightRule,
  KeymapOverrides,
  LogColorScheme,
  LogLevel,
  PackageAliases,
  ShortcutActionId,
} from "../types";
import { isValidAliasName } from "./aliases";
import { dedupeFoldRules, validateRustFoldRegex } from "./foldRules";
import {
  DEFAULT_KEYMAP,
  findShortcutConflict,
  normalizeShortcutString,
  SHORTCUT_ACTION_IDS,
} from "./keymap";
import { IS_MAC } from "./hostPlatform";

const LOG_LEVELS: LogLevel[] = ["VERBOSE", "DEBUG", "INFO", "WARN", "ERROR", "ASSERT"];
const VALID_BUFFERS = new Set(["main", "system", "crash", "events", "radio"]);
const VALID_RULE_KINDS = new Set(["tag", "message_contains", "regex"]);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;

/** 涉及本机环境路径或可执行命令模板的敏感设置字段，导出与导入均统一剥离 */
export const SENSITIVE_SETTING_KEYS = [
  "adbPath",
  "projectRoot",
  "mappingPath",
  "jadxPath",
  "iosDdiDir",
  "externalEditorCmd",
] as const;

export interface SanitizedConfigImport {
  settings?: Partial<AppSettings>;
  aliases?: PackageAliases;
  foldRules?: FoldRule[];
  highlightRules?: HighlightRule[];
  favorites?: FilterHistoryItem[];
  skippedSensitiveKeys: string[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sanitizeColorScheme(v: unknown): LogColorScheme | null {
  if (!isRecord(v)) return null;
  const clean = {} as LogColorScheme;
  for (const lvl of LOG_LEVELS) {
    const item = v[lvl];
    if (
      !isRecord(item) ||
      typeof item.fg !== "string" ||
      !HEX_COLOR_RE.test(item.fg) ||
      typeof item.badgeBg !== "string" ||
      !HEX_COLOR_RE.test(item.badgeBg) ||
      typeof item.badgeFg !== "string" ||
      !HEX_COLOR_RE.test(item.badgeFg)
    ) {
      return null;
    }
    clean[lvl] = {
      fg: item.fg,
      badgeBg: item.badgeBg,
      badgeFg: item.badgeFg,
    };
  }
  return clean;
}

function sanitizeRuleBase(
  item: unknown,
  prefix: string,
  idx: number
): { id: string; kind: "tag" | "message_contains" | "regex"; pattern: string; enabled: boolean } | null {
  if (!isRecord(item)) return null;
  if (typeof item.kind !== "string" || !VALID_RULE_KINDS.has(item.kind)) return null;
  if (typeof item.pattern !== "string" || !item.pattern.trim()) return null;
  const pattern = item.pattern.trim();
  if (item.kind === "regex") {
    if (prefix === "fold") {
      // 折叠规则由后端 Rust regex crate 执行，必须使用与设置页一致的校验避免误删 (?i)/(?P<...>)
      if (!validateRustFoldRegex(pattern).ok) return null;
    } else {
      try {
        new RegExp(pattern);
      } catch {
        return null;
      }
    }
  }
  return {
    id: typeof item.id === "string" && item.id.trim() ? item.id : `${prefix}-${Date.now()}-${idx}`,
    kind: item.kind as "tag" | "message_contains" | "regex",
    pattern,
    enabled: typeof item.enabled === "boolean" ? item.enabled : true,
  };
}

/**
 * 规范化托盘/菜单栏与 Dock 显示模式设置，守住“无入口绝不隐身”不变量。
 * 若输入字段已满足不变量则原样返回，避免无意义的新对象分配。
 */
export function normalizeTraySettings<
  T extends Pick<AppSettings, "showTrayIcon" | "hideDockIcon" | "closeToTray">,
>(settings: T, isMac: boolean = IS_MAC): T {
  const showTrayIcon = Boolean(settings.showTrayIcon);
  const hideDockIcon = isMac && showTrayIcon && Boolean(settings.hideDockIcon);
  const closeToTray = showTrayIcon && (hideDockIcon || Boolean(settings.closeToTray));
  if (
    settings.showTrayIcon === showTrayIcon &&
    settings.hideDockIcon === hideDockIcon &&
    settings.closeToTray === closeToTray
  ) {
    return settings;
  }
  return {
    ...settings,
    showTrayIcon,
    hideDockIcon,
    closeToTray,
  };
}

/**
 * 净化包名别名映射（供配置导入与启动恢复 `localStorage` 共用，剔除非对象/非数组与非法键名）。
 */
export function sanitizePackageAliases(raw: unknown): PackageAliases {
  if (!isRecord(raw)) return {};
  const cleanAliases: PackageAliases = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidAliasName(k) || !Array.isArray(v)) continue;
    cleanAliases[k] = v.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  }
  return cleanAliases;
}

/**
 * 净化折叠规则列表（剔除损坏条目并执行保序去重）。
 */
export function sanitizeFoldRules(raw: unknown): FoldRule[] {
  if (!Array.isArray(raw)) return [];
  return dedupeFoldRules(
    raw
      .map((item, idx) => sanitizeRuleBase(item, "fold", idx))
      .filter((r): r is FoldRule => r !== null)
  );
}

/**
 * 净化高亮规则列表（剔除损坏条目并将色值规范化为 `#rrggbb`）。
 */
export function sanitizeHighlightRules(raw: unknown): HighlightRule[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item, idx) => {
      const base = sanitizeRuleBase(item, "hl", idx);
      if (!base || !isRecord(item)) return null;
      const rawBg = typeof item.bgColor === "string" ? item.bgColor.trim() : "";
      const bg = /^#[0-9a-fA-F]{6}$/.test(rawBg)
        ? rawBg.toLowerCase()
        : /^#[0-9a-fA-F]{3}$/.test(rawBg)
          ? `#${rawBg[1]}${rawBg[1]}${rawBg[2]}${rawBg[2]}${rawBg[3]}${rawBg[3]}`.toLowerCase()
          : "#3b82f6";
      return { ...base, bgColor: bg };
    })
    .filter((r): r is HighlightRule => r !== null);
}

/**
 * 对外部导入的配置 JSON 执行严格白名单净化，并剔除敏感本机路径与外部命令模板。
 */
export function sanitizeImportedConfig(
  raw: unknown,
  isMac: boolean = IS_MAC
): SanitizedConfigImport {
  if (!isRecord(raw)) {
    throw new Error("Config file root must be a JSON object");
  }

  const result: SanitizedConfigImport = { skippedSensitiveKeys: [] };

  if (isRecord(raw.settings)) {
    const s = raw.settings;
    const clean: Partial<AppSettings> = {};
    // 显式剥离本机路径与可执行命令模板，防止导入不可信 JSON 触发任意命令执行或覆写本机环境
    for (const sensitiveKey of SENSITIVE_SETTING_KEYS) {
      if (sensitiveKey in s && typeof s[sensitiveKey] === "string" && s[sensitiveKey].trim()) {
        result.skippedSensitiveKeys.push(sensitiveKey);
      }
    }
    if (s.themeMode === "system" || s.themeMode === "dark" || s.themeMode === "light") {
      clean.themeMode = s.themeMode;
    }
    if (s.language === "auto" || s.language === "zh" || s.language === "en") {
      clean.language = s.language;
    }
    if (typeof s.fontSize === "number" && Number.isFinite(s.fontSize)) {
      clean.fontSize = Math.max(10, Math.min(22, Math.round(s.fontSize)));
    }
    if (typeof s.maxBufferMb === "number" && Number.isFinite(s.maxBufferMb)) {
      clean.maxBufferMb = Math.max(1, Math.min(256, Math.round(s.maxBufferMb)));
    }
    if (Array.isArray(s.buffers)) {
      const bufs = s.buffers.filter(
        (b): b is string => typeof b === "string" && VALID_BUFFERS.has(b)
      );
      if (bufs.length > 0) clean.buffers = Array.from(new Set(bufs));
    }
    if (typeof s.defaultNewTabQuery === "string") {
      clean.defaultNewTabQuery = s.defaultNewTabQuery;
    }
    if (typeof s.clearDeviceOnClear === "boolean") {
      clean.clearDeviceOnClear = s.clearDeviceOnClear;
    }
    if (typeof s.iosEnabled === "boolean") {
      clean.iosEnabled = s.iosEnabled;
    }
    if (typeof s.recordSize === "string") {
      const size = s.recordSize.trim();
      if (size === "" || /^\d{2,5}x\d{2,5}$/.test(size)) {
        clean.recordSize = size;
      }
    }
    if (typeof s.recordBitRateMb === "number" && Number.isFinite(s.recordBitRateMb)) {
      clean.recordBitRateMb = Math.max(1, Math.min(24, Math.round(s.recordBitRateMb)));
    }
    if (typeof s.recordShowTouches === "boolean") {
      clean.recordShowTouches = s.recordShowTouches;
    }
    if (typeof s.recordIosAudio === "boolean") {
      clean.recordIosAudio = s.recordIosAudio;
    }
    if (typeof s.showTrayIcon === "boolean") {
      clean.showTrayIcon = s.showTrayIcon;
    }
    if (typeof s.hideDockIcon === "boolean") {
      clean.hideDockIcon = s.hideDockIcon;
    }
    if (typeof s.closeToTray === "boolean") {
      clean.closeToTray = s.closeToTray;
    }
    if (!isMac && "hideDockIcon" in clean) {
      clean.hideDockIcon = false;
    }
    if (clean.showTrayIcon === false) {
      clean.hideDockIcon = false;
      clean.closeToTray = false;
    } else if (clean.hideDockIcon === true) {
      clean.closeToTray = true;
    }
    const cleanDark = sanitizeColorScheme(s.darkColors);
    if (cleanDark) clean.darkColors = cleanDark;
    const cleanLight = sanitizeColorScheme(s.lightColors);
    if (cleanLight) clean.lightColors = cleanLight;
    if (isRecord(s.keymap)) {
      const validIds = new Set<string>(SHORTCUT_ACTION_IDS);
      const cleanKeymap: KeymapOverrides = {};
      const effective: Record<ShortcutActionId, string> = { ...DEFAULT_KEYMAP };
      const entries: Array<[ShortcutActionId, string]> = [];
      // 两遍校验：第 1 遍先释放所有待覆写动作的原默认键位并应用解绑，避免合法互换/重排绑定被旧默认值误拦
      for (const [k, v] of Object.entries(s.keymap)) {
        if (!validIds.has(k) || typeof v !== "string") continue;
        const actionId = k as ShortcutActionId;
        const normalized = normalizeShortcutString(v, isMac);
        if (normalized === null) continue;
        entries.push([actionId, normalized]);
        effective[actionId] = "";
        if (normalized === "" && DEFAULT_KEYMAP[actionId] !== "") {
          cleanKeymap[actionId] = "";
        }
      }
      // 第 2 遍按当前平台规则（区分 macOS Ctrl 与 Mod）检验并写入非空绑定
      const accepted = new Map<ShortcutActionId, string>();
      const rejected: ShortcutActionId[] = [];
      for (const [actionId, normalized] of entries) {
        if (normalized === "") continue;
        if (findShortcutConflict(effective, actionId, normalized, isMac)) {
          rejected.push(actionId);
          continue;
        }
        effective[actionId] = normalized;
        accepted.set(actionId, normalized);
      }
      // 第 3 遍：被冲突跳过的动作在最终 resolveKeymap 中会回退默认值；
      // 若其默认值已被前面接纳的导入项占用，则迭代撤销对应占用项，保证最终结果严格无任何重复绑定。
      if (rejected.length > 0) {
        const pendingRestore = [...rejected];
        while (pendingRestore.length > 0) {
          const actionId = pendingRestore.pop()!;
          const fallback = DEFAULT_KEYMAP[actionId];
          if (!fallback) continue;
          const conflictId = findShortcutConflict(effective, actionId, fallback, isMac);
          if (conflictId && accepted.has(conflictId)) {
            accepted.delete(conflictId);
            effective[conflictId] = "";
            pendingRestore.push(conflictId);
          }
          effective[actionId] = fallback;
        }
      }
      for (const [actionId, normalized] of accepted) {
        if (normalized !== DEFAULT_KEYMAP[actionId]) {
          cleanKeymap[actionId] = normalized;
        }
      }
      // 显式保留 keymap 字段（含空对象 {}），确保导入全默认配置时能清除本机旧自定义覆写
      clean.keymap = cleanKeymap;
    }

    if (Object.keys(clean).length > 0) {
      result.settings = clean;
    }
  }

  if (isRecord(raw.aliases)) {
    const cleanAliases = sanitizePackageAliases(raw.aliases);
    if (Object.keys(cleanAliases).length > 0) {
      result.aliases = cleanAliases;
    }
  }

  if (Array.isArray(raw.foldRules)) {
    result.foldRules = sanitizeFoldRules(raw.foldRules);
  }

  if (Array.isArray(raw.highlightRules)) {
    result.highlightRules = sanitizeHighlightRules(raw.highlightRules);
  }

  if (Array.isArray(raw.favorites)) {
    result.favorites = raw.favorites
      .map((item, idx): FilterHistoryItem | null => {
        if (!isRecord(item) || typeof item.query !== "string" || !item.query.trim()) {
          return null;
        }
        return {
          id: typeof item.id === "string" && item.id ? item.id : `fav-${Date.now()}-${idx}`,
          query: item.query.trim(),
          name: typeof item.name === "string" ? item.name : undefined,
          starred: true,
          lastUsedAt:
            typeof item.lastUsedAt === "number" && Number.isFinite(item.lastUsedAt)
              ? item.lastUsedAt
              : Date.now(),
        };
      })
      .filter((x): x is FilterHistoryItem => x !== null);
  }

  return result;
}
