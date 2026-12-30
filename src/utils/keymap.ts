/**
 * @file 统一快捷键方案（Keymap）引擎模块
 * 负责快捷键规范化、默认方案与分组定义、跨平台事件捕获与匹配、冲突检测、
 * 以及面向键帽组件与 Tooltip 的格式化输出。
 *
 * 规范化格式采用修饰键固定顺序 `Mod -> Ctrl -> Alt -> Shift` 加主键名（如 `Mod+Shift+D`）：
 * - macOS：`Mod` 映射为 Command (`⌘`)，`Ctrl` 保留为 Control (`⌃`)；
 * - Windows / Linux：`Mod` 与 `Ctrl` 均映射为 Control (`Ctrl`)，匹配与冲突检测视为等价。
 */
import type { KeymapOverrides, ShortcutActionId } from "../types";
import { IS_MAC } from "./hostPlatform";

export type ShortcutGroupId = "tabs" | "filter" | "logs" | "view";

export interface ShortcutGroupDef {
  id: ShortcutGroupId;
  actions: ShortcutActionId[];
}

export const SHORTCUT_ACTION_IDS: readonly ShortcutActionId[] = [
  "newTab",
  "closePaneOrTab",
  "splitRight",
  "splitDown",
  "focusQuery",
  "triggerAutocomplete",
  "findInPane",
  "clearLogcat",
  "copySelected",
  "toggleBookmark",
  "zoomIn",
  "zoomOut",
  "zoomReset",
  "openSettings",
] as const;

export const DEFAULT_KEYMAP: Record<ShortcutActionId, string> = {
  newTab: "Mod+T",
  closePaneOrTab: "Mod+W",
  splitRight: "Mod+D",
  splitDown: "Mod+Shift+D",
  focusQuery: "Mod+L",
  triggerAutocomplete: "Ctrl+Space",
  findInPane: "Mod+F",
  clearLogcat: "Mod+K",
  copySelected: "Mod+C",
  toggleBookmark: "Mod+B",
  zoomIn: "Mod+=",
  zoomOut: "Mod+-",
  zoomReset: "Mod+0",
  openSettings: "Mod+,",
};

export const SHORTCUT_GROUPS: readonly ShortcutGroupDef[] = [
  { id: "tabs", actions: ["newTab", "closePaneOrTab", "splitRight", "splitDown"] },
  {
    id: "filter",
    actions: ["focusQuery", "triggerAutocomplete", "findInPane", "clearLogcat"],
  },
  { id: "logs", actions: ["copySelected", "toggleBookmark"] },
  { id: "view", actions: ["zoomIn", "zoomOut", "zoomReset", "openSettings"] },
] as const;

type ModifierToken = "Mod" | "Ctrl" | "Alt" | "Shift";
const MODIFIER_ORDER: readonly ModifierToken[] = ["Mod", "Ctrl", "Alt", "Shift"];
const PURE_MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "OS"]);
const F_KEY_RE = /^F(1[0-2]|[1-9])$/;

const VALID_NAMED_KEYS = new Set([
  "Space",
  "Enter",
  "Tab",
  "Backspace",
  "Delete",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
]);

const VALID_PUNCTUATION = new Set(["=", "-", ",", ".", "/", ";", "'", "[", "]", "\\", "`"]);

const CODE_TO_KEY_MAP: Record<string, string> = {
  Space: "Space",
  Equal: "=",
  Minus: "-",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Backquote: "`",
  Enter: "Enter",
  NumpadEnter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "ArrowUp",
  ArrowDown: "ArrowDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
  NumpadAdd: "=",
  NumpadSubtract: "-",
};

const KEY_ALIAS_MAP: Record<string, string> = {
  " ": "Space",
  space: "Space",
  spacebar: "Space",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  arrowup: "ArrowUp",
  arrowdown: "ArrowDown",
  arrowleft: "ArrowLeft",
  arrowright: "ArrowRight",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  "+": "=",
  plus: "=",
  equal: "=",
  minus: "-",
  comma: ",",
  period: ".",
  slash: "/",
  semicolon: ";",
  quote: "'",
  bracketleft: "[",
  bracketright: "]",
  backslash: "\\",
  backquote: "`",
};

interface ParsedBinding {
  mods: Set<ModifierToken>;
  key: string;
}

function normalizeModifierToken(token: string): ModifierToken | null {
  switch (token.toLowerCase()) {
    case "mod":
    case "cmd":
    case "command":
    case "meta":
    case "super":
      return "Mod";
    case "ctrl":
    case "control":
      return "Ctrl";
    case "alt":
    case "option":
    case "opt":
      return "Alt";
    case "shift":
      return "Shift";
    default:
      return null;
  }
}

function normalizeKeyToken(token: string): string | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z]$/.test(trimmed)) return trimmed.toUpperCase();
  if (/^[0-9]$/.test(trimmed)) return trimmed;
  if (F_KEY_RE.test(trimmed.toUpperCase())) return trimmed.toUpperCase();
  if (VALID_PUNCTUATION.has(trimmed)) return trimmed;
  const alias = KEY_ALIAS_MAP[trimmed.toLowerCase()];
  if (alias) return alias;
  if (VALID_NAMED_KEYS.has(trimmed)) return trimmed;
  return null;
}

function splitBindingTokens(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  // 兼容末尾为 "++" 的写法（如 "Cmd++"、"Mod++"）
  if (trimmed.endsWith("++")) {
    const prefix = trimmed.slice(0, -2);
    return prefix ? [...prefix.split("+"), "+"] : ["+"];
  }
  return trimmed.split("+");
}

function parseBindingInternal(raw: string): ParsedBinding | null {
  const parts = splitBindingTokens(raw);
  if (parts.length === 0) return null;

  const mods = new Set<ModifierToken>();
  let key: string | null = null;

  for (let i = 0; i < parts.length; i++) {
    const token = parts[i].trim();
    if (!token) return null;
    const isLast = i === parts.length - 1;
    if (!isLast) {
      const mod = normalizeModifierToken(token);
      if (!mod) return null;
      mods.add(mod);
    } else {
      const k = normalizeKeyToken(token);
      if (!k) return null;
      key = k;
    }
  }

  if (!key) return null;
  return { mods, key };
}

function serializeBinding(mods: Set<ModifierToken>, key: string): string {
  const ordered = MODIFIER_ORDER.filter((m) => mods.has(m));
  return ordered.length > 0 ? `${ordered.join("+")}+${key}` : key;
}

/**
 * 判断快捷键是否为当前平台的系统保留键（禁止绑定以免破坏退出/隐藏/最小化/关闭或刷新拦截等核心语义）。
 *
 * `eventToShortcutBinding` 与 `normalizeShortcutString` 共用同一对称判定，
 * 避免某一平台可录制但保存/解析时被静默回退并残留无效覆写。
 */
export function isReservedShortcut(binding: string, isMac: boolean = IS_MAC): boolean {
  const parsed = parseBindingInternal(binding);
  if (!parsed) return false;
  const { mods, key } = parsed;
  if (key === "F5" && mods.size === 0) return true;
  const hasSinglePrimary = mods.size === 1 && (mods.has("Mod") || mods.has("Ctrl"));
  if (hasSinglePrimary && key === "Q") return true;
  if (isMac) {
    if (mods.size === 1 && mods.has("Mod") && (key === "H" || key === "M")) {
      return true;
    }
    if (mods.size === 2 && mods.has("Mod") && mods.has("Alt") && key === "H") {
      return true;
    }
  } else if (mods.size === 1 && mods.has("Alt") && key === "F4") {
    return true;
  }
  return false;
}

function hasAllowedModifier(mods: Set<ModifierToken>, key: string): boolean {
  if (F_KEY_RE.test(key)) return true;
  return mods.has("Mod") || mods.has("Ctrl") || mods.has("Alt");
}

/**
 * 规范化快捷键字符串：
 * - 空字符串返回 `""`（代表解除绑定）；
 * - 合法组合返回标准 `Mod+Shift+D` 形式（非 F1~F12 须包含 `Mod`/`Ctrl`/`Alt` 之一，禁止纯 `Shift+<字符>` 劫持输入）；
 * - 非法键名、缺少主修饰键或系统保留键返回 `null`。
 */
export function normalizeShortcutString(
  raw: string,
  isMac: boolean = IS_MAC
): string | null {
  if (typeof raw !== "string") return null;
  if (raw.trim() === "") return "";
  const parsed = parseBindingInternal(raw);
  if (!parsed) return null;
  if (!hasAllowedModifier(parsed.mods, parsed.key)) return null;
  const serialized = serializeBinding(parsed.mods, parsed.key);
  if (isReservedShortcut(serialized, isMac)) {
    return null;
  }
  return serialized;
}

/** 校验快捷键绑定是否合法（允许空字符串表示已禁用）。 */
export function isValidShortcutBinding(
  binding: string,
  isMac: boolean = IS_MAC
): boolean {
  return normalizeShortcutString(binding, isMac) !== null;
}

/** 将默认快捷键与用户覆写表合并为完整可用映射表。 */
export function resolveKeymap(
  overrides?: KeymapOverrides,
  isMac: boolean = IS_MAC
): Record<ShortcutActionId, string> {
  const resolved: Record<ShortcutActionId, string> = { ...DEFAULT_KEYMAP };
  if (!overrides) return resolved;
  for (const id of SHORTCUT_ACTION_IDS) {
    const raw = overrides[id];
    if (typeof raw !== "string") continue;
    const normalized = normalizeShortcutString(raw, isMac);
    if (normalized !== null) {
      resolved[id] = normalized;
    }
  }
  return resolved;
}

function extractKeyToken(
  e: Pick<KeyboardEvent, "key" | "code" | "altKey">,
  isMac: boolean = IS_MAC
): string | null {
  const rawKey = e.key || "";
  // 常规 ASCII 按键优先取逻辑 `e.key`（兼容法语 AZERTY / 德语 QWERTZ / Dvorak / Colemak 等国际布局），
  // 仅在非拉丁布局（中文/西里尔/希腊）或 macOS Option 变换字符（如 Option+/ -> ÷）时回退物理 `e.code`。
  if (rawKey && rawKey !== "Dead" && rawKey !== "Process" && rawKey !== "Unidentified") {
    const isAsciiSingle =
      rawKey.length === 1 && rawKey.charCodeAt(0) >= 0x20 && rawKey.charCodeAt(0) <= 0x7e;
    if (isAsciiSingle && !(isMac && e.altKey)) {
      const norm = normalizeKeyToken(rawKey === "+" ? "=" : rawKey);
      if (norm) return norm;
    }
    if (rawKey.length > 1) {
      const normNamed = normalizeKeyToken(rawKey);
      if (normNamed) return normNamed;
    }
  }
  const code = e.code || "";
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (F_KEY_RE.test(code)) return code;
  if (code in CODE_TO_KEY_MAP) return CODE_TO_KEY_MAP[code];
  return normalizeKeyToken(rawKey);
}

/**
 * 将键盘事件转换为规范快捷键绑定字符串（用于设置页录制与“按快捷键查找”）。
 */
export function eventToShortcutBinding(
  e: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  isMac: boolean = IS_MAC
): { binding: string | null; reason?: "modifier" | "reserved" } {
  if (PURE_MODIFIER_KEYS.has(e.key)) {
    return { binding: null };
  }
  if (e.key === "Escape" || e.code === "Escape") {
    return { binding: null, reason: "reserved" };
  }
  const keyToken = extractKeyToken(e, isMac);
  if (!keyToken) {
    return { binding: null };
  }

  const mods = new Set<ModifierToken>();
  if (isMac) {
    if (e.metaKey) mods.add("Mod");
    if (e.ctrlKey) mods.add("Ctrl");
    if (e.altKey) mods.add("Alt");
    if (e.shiftKey) mods.add("Shift");
  } else {
    if (e.ctrlKey) mods.add("Mod");
    if (e.altKey) mods.add("Alt");
    if (e.shiftKey) mods.add("Shift");
  }

  if (!hasAllowedModifier(mods, keyToken)) {
    return { binding: null, reason: "modifier" };
  }

  const serialized = serializeBinding(mods, keyToken);
  if (isReservedShortcut(serialized, isMac)) {
    return { binding: null, reason: "reserved" };
  }
  return { binding: serialized };
}

/** 计算用于跨平台等价比较的签名（Windows/Linux 下将 Ctrl 统一折算为 Mod）。 */
function canonicalMatchSignature(binding: string, isMac: boolean): string | null {
  const parsed = parseBindingInternal(binding);
  if (!parsed) return null;
  const mods = new Set<ModifierToken>();
  for (const m of parsed.mods) {
    if (!isMac && m === "Ctrl") {
      mods.add("Mod");
    } else {
      mods.add(m);
    }
  }
  return serializeBinding(mods, parsed.key);
}

/**
 * 判断键盘事件是否命中指定快捷键绑定。
 * - 非 macOS 平台将 `Mod` 与 `Ctrl` 视为等价；
 * - 优先使用 `e.code` 归一化主键（兼容 macOS `Option+/` 输出 `÷` 等情况）；
 * - 对 `"="`（如放大字号 `Mod+=`），允许在 US 键盘按 `+` 时携带 `shiftKey`。
 */
export function matchesShortcut(
  e: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  binding: string,
  isMac: boolean = IS_MAC
): boolean {
  if (!binding) return false;
  const parsed = parseBindingInternal(binding);
  if (!parsed) return false;

  const keyToken = extractKeyToken(e, isMac);
  if (!keyToken || keyToken !== parsed.key) return false;

  const wantAlt = parsed.mods.has("Alt");
  const wantShift = parsed.mods.has("Shift");
  const wantMod = parsed.mods.has("Mod");
  const wantCtrl = parsed.mods.has("Ctrl");

  if (Boolean(e.altKey) !== wantAlt) return false;

  // 对未显式包含 Shift 的 "=" 快捷键，兼容按 Shift+"+" (e.key === "+") 触发
  const allowImplicitShiftForPlus =
    parsed.key === "=" && !wantShift && e.key === "+" && Boolean(e.shiftKey);
  if (!allowImplicitShiftForPlus && Boolean(e.shiftKey) !== wantShift) {
    return false;
  }

  if (isMac) {
    if (Boolean(e.metaKey) !== wantMod) return false;
    if (Boolean(e.ctrlKey) !== wantCtrl) return false;
  } else {
    const wantPrimary = wantMod || wantCtrl;
    if (Boolean(e.ctrlKey) !== wantPrimary) return false;
    if (e.metaKey) return false;
  }

  return true;
}

/**
 * 将快捷键格式化为独立键帽数组（用于设置页与使用指南 `<kbd>` 渲染）。
 */
export function formatShortcutCaps(binding: string, isMac: boolean = IS_MAC): string[] {
  if (!binding) return [];
  const parsed = parseBindingInternal(binding);
  if (!parsed) return [];

  const caps: string[] = [];
  for (const m of MODIFIER_ORDER) {
    if (!parsed.mods.has(m)) continue;
    if (isMac) {
      caps.push(m === "Mod" ? "⌘" : m === "Ctrl" ? "⌃" : m === "Alt" ? "⌥" : "⇧");
    } else {
      const label = m === "Mod" || m === "Ctrl" ? "Ctrl" : m === "Alt" ? "Alt" : "Shift";
      if (!caps.includes(label)) caps.push(label);
    }
  }
  caps.push(parsed.key === "=" ? "+" : parsed.key);
  return caps;
}

/**
 * 将快捷键格式化为兼容 `GlobalTooltip` 解析正则的括号文案（如 `Cmd+Shift+D`、`Ctrl+Space`、`Option+/`）。
 */
export function formatShortcutForTooltip(binding: string, isMac: boolean = IS_MAC): string {
  if (!binding) return "";
  const parsed = parseBindingInternal(binding);
  if (!parsed) return "";

  const parts: string[] = [];
  for (const m of MODIFIER_ORDER) {
    if (!parsed.mods.has(m)) continue;
    if (isMac) {
      parts.push(m === "Mod" ? "Cmd" : m === "Ctrl" ? "Ctrl" : m === "Alt" ? "Option" : "Shift");
    } else {
      const label = m === "Mod" || m === "Ctrl" ? "Ctrl" : m === "Alt" ? "Alt" : "Shift";
      if (!parts.includes(label)) parts.push(label);
    }
  }
  parts.push(parsed.key === "=" ? "+" : parsed.key);
  return parts.join("+");
}

/**
 * 统一判断快捷键事件是否命中“页内查找”：同时兼容标准 `Cmd/Ctrl+F` 与用户在设置中自定义的 `findInPane` 绑定。
 */
export function matchesFindShortcut(
  e: KeyboardEvent,
  customBinding?: string,
  isMac: boolean = IS_MAC
): boolean {
  const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
    return true;
  }
  return Boolean(customBinding && matchesShortcut(e, customBinding, isMac));
}

/**
 * 拼接带动态快捷键后缀的 Tooltip 文本。
 */
export function withShortcutTooltip(
  label: string,
  binding: string,
  isMac: boolean = IS_MAC
): string {
  const formatted = formatShortcutForTooltip(binding, isMac);
  return formatted ? `${label} (${formatted})` : label;
}

/**
 * 统一判断并拦截 WebView2 / 浏览器默认刷新、打印、查找、历史前进后退与生产 F12 快捷键。
 * 注意：macOS 上 `Option(+Shift)+←/→` 用于输入框按词移动/选词，仅在非 macOS 且未按 Shift 时拦截。
 * @returns 是否命中了应被阻止默认行为的浏览器快捷键
 */
export function isBrowserDefaultShortcut(
  e: KeyboardEvent,
  isProd: boolean,
  isMac: boolean = IS_MAC
): boolean {
  const keyLower = e.key.toLowerCase();
  const meta = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  const isReloadOrPrint =
    e.key === "F5" ||
    (meta && !e.altKey && (keyLower === "r" || keyLower === "p" || keyLower === "u"));
  const isFindOrCaret =
    (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "F3" || e.key === "F7")) ||
    (meta && !e.altKey && keyLower === "g");
  const isHistoryNav =
    (!isMac &&
      !e.shiftKey &&
      e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      (e.key === "ArrowLeft" || e.key === "ArrowRight")) ||
    (isMac && meta && !e.altKey && !e.shiftKey && (e.key === "[" || e.key === "]"));
  const isProdDevtools =
    isProd &&
    e.key === "F12" &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    !e.shiftKey;
  return isReloadOrPrint || isFindOrCaret || isHistoryNav || isProdDevtools;
}

/**
 * 检查候选快捷键是否与当前 keymap 中其他动作冲突，返回冲突的动作 ID 或 `null`。
 */
export function findShortcutConflict(
  keymap: Record<ShortcutActionId, string>,
  targetAction: ShortcutActionId,
  candidate: string,
  isMac: boolean = IS_MAC
): ShortcutActionId | null {
  if (!candidate) return null;
  const sig = canonicalMatchSignature(candidate, isMac);
  if (!sig) return null;
  for (const id of SHORTCUT_ACTION_IDS) {
    if (id === targetAction) continue;
    const existing = keymap[id];
    if (!existing) continue;
    if (canonicalMatchSignature(existing, isMac) === sig) {
      return id;
    }
  }
  return null;
}
