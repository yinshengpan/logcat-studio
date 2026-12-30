/**
 * @file 国际化（i18n）文案与语言解析门面模块
 * 英文与简体中文词典已按语言拆分至 `src/i18n/{en,zh}.ts`，此处保持既有导出契约不变。
 */
import { enMessages } from "./i18n/en";
import { zhMessages } from "./i18n/zh";
import type { LanguageMode } from "./types";

/** 实际解析后的界面语言标识 */
export type ResolvedLang = "zh" | "en";

/**
 * 将用户语言设置解析为具体的展示语言（中文或英文）。
 * 当设置为 `"auto"` 时根据浏览器/系统语言前缀自动回退。
 */
export function resolveLanguage(mode: LanguageMode | undefined): ResolvedLang {
  if (mode === "zh" || mode === "en") return mode;
  return navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";
}

/** 单语国际化文案字典结构类型 */
export type I18nMessages = typeof enMessages;

/** 界面英文与简体中文双语词典 */
export const I18N: Record<ResolvedLang, I18nMessages> = {
  en: enMessages,
  zh: zhMessages,
};
