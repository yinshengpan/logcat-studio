/**
 * @file 应用内置快速使用指南弹窗组件。
 * 采用 IntelliJ New UI 风格 Master-Detail 双栏布局：左侧主题导航（含独立 Windows iOS 环境页签），右侧宽松单栏阅读区；
 * 输入搜索词时自动切换为跨分区结果视图，支持一键「试一下」查询语法、复制命令与直达独立工具窗口。
 */
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { exportWindowsIosSetupScript, openExternalUrl } from "../../api/tauri";
import {
  ArrowRight,
  BookOpen,
  Braces,
  Bug,
  Check,
  Clipboard,
  Copy,
  Database,
  Download,
  ExternalLink,
  FileKey2,
  Filter,
  Globe,
  Keyboard,
  Layers,
  MonitorSmartphone,
  PackageSearch,
  Play,
  Radio,
  Search,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import type { ShortcutActionId } from "../../types";
import type { I18nMessages } from "../../i18n";
import { copyText } from "../../utils/clipboard";
import { formatBackendError } from "../../utils/errorMessages";
import { DEFAULT_KEYMAP, formatShortcutCaps } from "../../utils/keymap";
import { IS_LINUX, IS_MAC, IS_WINDOWS } from "../../utils/hostPlatform";
import { GITHUB_REPO_URL, OFFICIAL_WEBSITE_URL } from "../../utils/updateCheck";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { GitHubIcon } from "../Icons";
import type { SettingsSectionId } from "./SettingsModal";

export type GuideToolWindowId = "proxy" | "apk" | "storage" | "adb" | "xlog";

type GuideSectionId =
  | "quickstart"
  | "tools"
  | "syntax"
  | "features"
  | "scrcpy"
  | "ios-windows"
  | "shortcuts";

interface CoreShortcutItem {
  id: string;
  desc: string;
  actionId: ShortcutActionId;
}

interface BuiltInShortcutItem {
  id: string;
  desc: string;
  macKeys: string[];
  winKeys: string[];
}

interface SyntaxRow {
  display: string;
  copyValue: string;
  desc: string;
}

interface GuideCardEntry {
  id: string;
  title: string;
  icon: React.ReactNode;
  keywords: string;
  fullWidth?: boolean;
  body: React.ReactNode;
}

interface GuideToolEntry {
  id: string;
  title: string;
  tag: string;
  icon: React.ReactNode;
  keywords: string;
  lines: React.ReactNode[];
  action?: { label: string; onClick: () => void };
}

interface CopyableCommandProps {
  osLabel: string;
  badge?: string;
  command: string;
  copyLabel: string;
  copiedLabel: string;
  ariaLabel: string;
  onCopied: (text: string) => void;
}

/** 终端命令复制块：支持直接划选与一键复制到系统剪贴板。 */
const CopyableCommand: React.FC<CopyableCommandProps> = ({
  osLabel,
  badge,
  command,
  copyLabel,
  copiedLabel,
  ariaLabel,
  onCopied,
}) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    try {
      await copyText(command);
      setCopied(true);
      onCopied(command);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="guide-cmd-block">
      <div className="guide-cmd-main">
        <span className="guide-cmd-os-row">
          <span className="guide-cmd-os">{osLabel}</span>
          {badge && <span className="guide-badge guide-badge-sm">{badge}</span>}
        </span>
        <code className="guide-cmd-text" title={command}>
          {command}
        </code>
      </div>
      <button
        type="button"
        className={`guide-cmd-copy ${copied ? "copied" : ""}`}
        aria-label={ariaLabel}
        title={command}
        onClick={() => void handleCopy()}
      >
        {copied ? (
          <Check size={12} strokeWidth={2} aria-hidden="true" />
        ) : (
          <Copy size={12} strokeWidth={1.6} aria-hidden="true" />
        )}
        <span>{copied ? copiedLabel : copyLabel}</span>
      </button>
    </div>
  );
};

interface SyntaxCopyButtonProps {
  copyValue: string;
  ariaLabel: string;
  onCopied: (text: string) => void;
}

/** 筛选语法示例的紧凑复制按钮。 */
const SyntaxCopyButton: React.FC<SyntaxCopyButtonProps> = ({
  copyValue,
  ariaLabel,
  onCopied,
}) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    try {
      await copyText(copyValue);
      setCopied(true);
      onCopied(copyValue);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  };

  return (
    <button
      type="button"
      className={`guide-syntax-copy ${copied ? "copied" : ""}`}
      aria-label={ariaLabel}
      title={ariaLabel}
      onClick={() => void handleCopy()}
    >
      {copied ? (
        <Check size={12} strokeWidth={2} aria-hidden="true" />
      ) : (
        <Copy size={12} strokeWidth={1.6} aria-hidden="true" />
      )}
    </button>
  );
};

function renderKeyCombos(combos: string[][], isMacPlatform: boolean) {
  return (
    <span className="guide-shortcut-keys">
      {combos.map((combo, cIdx) => (
        <React.Fragment key={cIdx}>
          {cIdx > 0 && <span className="guide-kbd-sep">/</span>}
          <span className="guide-kbd-combo">
            {combo.map((key, kIdx) => {
              const showPlus =
                kIdx > 0 && (!isMacPlatform || key === "Click" || key === "点击");
              return (
                <React.Fragment key={`${cIdx}-${kIdx}`}>
                  {showPlus && <span className="guide-kbd-sep">+</span>}
                  <kbd className="guide-kbd">{key}</kbd>
                </React.Fragment>
              );
            })}
          </span>
        </React.Fragment>
      ))}
    </span>
  );
}

function formatLiveShortcut(binding: string, fallback: string): string {
  const caps = formatShortcutCaps(binding, IS_MAC);
  return caps.length > 0 ? caps.join(IS_MAC ? " " : " + ") : fallback;
}

/** GuideModal 组件的入参定义。 */
interface GuideModalProps {
  /** 国际化文案字典对象。 */
  t: I18nMessages;
  /** 当前界面生效语言（决定指南正文采用中文或英文条目）。 */
  lang: "zh" | "en";
  /** 当前生效的快捷键映射表（缺省使用默认方案）。 */
  keymap?: Record<ShortcutActionId, string>;
  /** 当前宿主机是否具备使用 iOS 功能的平台权限。 */
  iosSupported?: boolean;
  /** 跳转打开「设置 → 快捷键」回调。 */
  onOpenKeymapSettings?: () => void;
  /** 跳转打开指定设置分区回调。 */
  onOpenSettingsSection?: (section: SettingsSectionId) => void;
  /** 跳转打开包名别名配置弹窗回调。 */
  onOpenAliases?: () => void;
  /** 将筛选示例一键填入当前激活窗格并关闭指南。 */
  onApplyQuery?: (expr: string) => void;
  /** 从指南卡片直接打开对应独立工具窗口。 */
  onOpenToolWindow?: (tool: GuideToolWindowId) => void;
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
}

/**
 * 使用指南与快捷键速查弹窗组件（Master-Detail 双栏布局）。
 */
export const GuideModal: React.FC<GuideModalProps> = ({
  t,
  lang,
  keymap = DEFAULT_KEYMAP,
  iosSupported = true,
  onOpenKeymapSettings,
  onOpenSettingsSection,
  onOpenAliases,
  onApplyQuery,
  onOpenToolWindow,
  onClose,
}) => {
  const isZh = lang === "zh";
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const backdropPressRef = useRef(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [shortcutOs, setShortcutOs] = useState<"mac" | "win">(() => (IS_MAC ? "mac" : "win"));
  const [activeSection, setActiveSection] = useState<GuideSectionId>("quickstart");
  const [searchQuery, setSearchQuery] = useState("");
  const searchQueryRef = useRef("");
  searchQueryRef.current = searchQuery;
  const [copyToast, setCopyToast] = useState("");
  const toastTimerRef = useRef<number | null>(null);
  const exportingScriptRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleEscape = useCallback(() => {
    if (searchQueryRef.current.trim()) {
      setSearchQuery("");
      searchInputRef.current?.focus();
      return;
    }
    onClose();
  }, [onClose]);

  useFocusTrap(cardRef, true, { onEscape: handleEscape });

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  // 弹窗内支持 Cmd/Ctrl+F 聚焦搜索框（阻断冒泡避免触发底层窗格查找）
  const handleCardKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (
      mod &&
      !e.altKey &&
      !e.shiftKey &&
      e.key.toLowerCase() === "f"
    ) {
      e.preventDefault();
      e.stopPropagation();
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }
  };

  const announceToast = useCallback((message: string, durationMs = 2200) => {
    setCopyToast(message);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setCopyToast(""), durationMs);
  }, []);

  const announceCopied = useCallback(
    (text: string) => {
      const compact = text.length > 36 ? `${text.slice(0, 36)}…` : text;
      announceToast(`${t.guideCopiedCmd}: ${compact}`, 1800);
    },
    [announceToast, t]
  );

  const handleExportWindowsIosScript = useCallback(async () => {
    if (exportingScriptRef.current) return;
    exportingScriptRef.current = true;
    try {
      const filePath = await save({
        title: t.guideExportWinIosScriptDialogTitle,
        defaultPath: "logcat-studio-windows-ios-setup.cmd",
        filters: [
          {
            name: "Windows Command Script",
            extensions: ["cmd"],
          },
        ],
      });
      if (!filePath || !mountedRef.current) return;
      await exportWindowsIosSetupScript(filePath);
      if (mountedRef.current) {
        announceToast(t.guideExportWinIosScriptSuccess, 3200);
      }
    } catch (e) {
      if (mountedRef.current) {
        announceToast(t.guideExportWinIosScriptFailed(formatBackendError(e, t)), 3600);
      }
    } finally {
      exportingScriptRef.current = false;
    }
  }, [announceToast, t]);

  const handleSelectNav = useCallback((id: GuideSectionId) => {
    setActiveSection(id);
    if (searchQueryRef.current.trim()) setSearchQuery("");
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, []);

  const settingsShortcutLabel = formatLiveShortcut(keymap.openSettings, t.keymapUnassigned);
  const splitShortcutLabel = formatLiveShortcut(keymap.splitRight, t.keymapUnassigned);

  const q = searchQuery.trim().toLowerCase();
  const matchesQuery = useCallback((text: string) => !q || text.toLowerCase().includes(q), [q]);

  // 1. 快速上手与连接别名
  const quickSteps = useMemo(
    () =>
      isZh
        ? [
            {
              num: 1,
              title: "接入设备或文件",
              desc: "连接 USB / Wi-Fi 设备，或直接拖入 .logcat / .xlog / .apk / .db 文件。",
            },
            {
              num: 2,
              title: "聚焦目标日志",
              desc: "点击日志级别按钮或常用包名（如 mine）过滤无关日志，输入时带自动补全。",
            },
            {
              num: 3,
              title: "深入排障工具",
              desc: "右键日志行可快速筛选、折叠或还原混淆堆栈（Retrace），顶栏可打开抓包与 APK 检查器。",
            },
          ]
        : [
            {
              num: 1,
              title: "Connect or drop",
              desc: "Attach a USB / Wi-Fi device, or drag in .logcat / .xlog / .apk / .db files.",
            },
            {
              num: 2,
              title: "Focus logs",
              desc: "Click level chips or common package names (like mine) to cut noise, with autocomplete.",
            },
            {
              num: 3,
              title: "Inspect deeper",
              desc: "Right-click rows to filter, fold, or deobfuscate stacktraces (Retrace), or open Proxy & APK Inspector.",
            },
          ],
    [isZh]
  );

  const connectCards: GuideCardEntry[] = useMemo(
    () => [
      {
        id: "adb",
        title: isZh ? "ADB 与无线连接" : "ADB & Wireless Connection",
        icon: <Wrench size={13} strokeWidth={1.6} className="guide-card-icon" aria-hidden="true" />,
        keywords: "adb sdk path 5037 wifi pair connect wireless 无线 配对 端口",
        body: (
          <>
            {isZh ? (
              <ul className="guide-list">
                <li>
                  手机开启 <strong>开发者选项 → USB 调试</strong> 并插线点「允许」即可识别；也可点击设备栏旁 <strong>Wi-Fi</strong> 图标无线配对或直连。
                </li>
                <li>
                  自动复用本机 Android SDK / <code className="guide-code">PATH</code> 的{" "}
                  <code className="guide-code">adb</code>（共享 <code className="guide-code">5037</code> 端口与 Android Studio 共存），可在 <strong>设置</strong>（<code className="guide-code">{settingsShortcutLabel}</code>）<strong> → 工具与 ADB</strong> 自定义路径。
                </li>
              </ul>
            ) : (
              <ul className="guide-list">
                <li>
                  Turn on <strong>Developer options → USB debugging</strong> on Android and tap <strong>Allow</strong> when plugged in, or use the <strong>Wi-Fi</strong> button to pair wirelessly.
                </li>
                <li>
                  Reuses local Android SDK / <code className="guide-code">PATH</code>{" "}
                  <code className="guide-code">adb</code> (shared port <code className="guide-code">5037</code> with Android Studio). Override in <strong>Settings</strong> (<code className="guide-code">{settingsShortcutLabel}</code>) <strong>→ Tools &amp; ADB</strong>.
                </li>
              </ul>
            )}
            {onOpenSettingsSection && (
              <button
                type="button"
                className="guide-card-action"
                onClick={() => onOpenSettingsSection("tools")}
              >
                <span>{t.guideOpenSettingsBtn}</span>
                <ArrowRight size={11} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
          </>
        ),
      },
      {
        id: "aliases",
        title: isZh ? "包名别名与互斥筛选" : "Package Aliases & Switching",
        icon: <Layers size={13} strokeWidth={1.6} className="guide-card-icon" aria-hidden="true" />,
        keywords: "alias mine package applicationId wildcard 别名 包名 前台 互斥 通配符",
        body: (
          <>
            {isZh ? (
              <ul className="guide-list">
                <li>
                  预置 <code className="guide-code">mine</code>，配置<strong>源码根目录</strong>后自动识别{" "}
                  <code className="guide-code">applicationId</code>，支持多包名与通配符。
                </li>
                <li>
                  点击别名芯片或<strong>前台应用</strong>按钮会自动替换旧正向{" "}
                  <code className="guide-code">package:</code> 条件，保留其余筛选条件。
                </li>
              </ul>
            ) : (
              <ul className="guide-list">
                <li>
                  Built-in <code className="guide-code">mine</code> detects{" "}
                  <code className="guide-code">applicationId</code>s from <strong>Source Root</strong>;
                  supports multiple packages and wildcards.
                </li>
                <li>
                  Clicking an alias chip or <strong>foreground app</strong> replaces the previous positive{" "}
                  <code className="guide-code">package:</code> filter while preserving other terms.
                </li>
              </ul>
            )}
            {onOpenAliases && (
              <button type="button" className="guide-card-action" onClick={onOpenAliases}>
                <span>{t.guideOpenAliasesBtn}</span>
                <ArrowRight size={11} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
          </>
        ),
      },
      ...(iosSupported
        ? [
            {
              id: "ios",
              title: isZh ? "iOS 真机连接与日志" : "iOS Devices & Logging",
              icon: (
                <MonitorSmartphone
                  size={13}
                  strokeWidth={1.6}
                  className="guide-card-icon"
                  aria-hidden="true"
                />
              ),
              fullWidth: true,
              keywords:
                "ios iphone ipad usbmuxd amds apple devices ddi private stdout logger 信任 配对 脱敏",
              body: (
                <>
                  {isZh ? (
                    <ul className="guide-list">
                      <li>
                        <strong>平台接入：</strong>macOS 插线即用（录屏与投屏无需开发者模式，自动探测 Xcode DDI）；Windows 免管理员配置请点下方 <strong>Windows 连接 iPhone 指南</strong>；Linux 启动 <code className="guide-code">usbmuxd</code> 并检查 udev 权限。
                      </li>
                      <li>
                        <strong>能力分工：</strong>实时日志与文件浏览支持 USB 和 Wi-Fi；截屏、录屏、投屏、双向剪贴板及强停/重启应用需使用 <strong>USB 数据线</strong>（macOS 录屏可选音频采集，Windows / Linux 录屏与投屏需较新 iOS + 开发者模式 + DDI）。
                      </li>
                      <li>
                        <strong>日志脱敏（&lt;private&gt;）：</strong>① Swift <code className="guide-code">Logger</code> / <code className="guide-code">os_log</code> 标 <code className="guide-code">privacy: .public</code> / <code className="guide-code">%&#123;public&#125;@</code>；② 右键「重启应用（捕获 stdout）」看 <code className="guide-code">print()</code> 明文；③ 在文件浏览器 <code className="guide-code">/Apps/&lt;Bundle ID&gt;</code> 直接看沙盒日志文件。
                      </li>
                    </ul>
                  ) : (
                    <ul className="guide-list">
                      <li>
                        <strong>Platform setup:</strong> macOS works out of the box over USB (no Developer Mode needed for record/mirror, auto-detects Xcode DDIs); on Windows, click <strong>Connect iPhone on Windows</strong> below; on Linux, run <code className="guide-code">usbmuxd</code> with udev access.
                      </li>
                      <li>
                        <strong>USB vs Wi-Fi:</strong> Live logs and File Explorer work over USB and Wi-Fi; screenshot, record, mirror, clipboard sync, and force-stop/restart require a <strong>USB cable</strong> (macOS supports optional audio recording; Windows/Linux record &amp; mirror need newer iOS + Developer Mode + DDI).
                      </li>
                      <li>
                        <strong>Redacted &lt;private&gt; logs:</strong> (1) mark debug values with <code className="guide-code">privacy: .public</code> / <code className="guide-code">%&#123;public&#125;@</code>; (2) use context menu <strong>Restart App (Capture stdout)</strong> for plain <code className="guide-code">print()</code> output; (3) open sandbox log files under <code className="guide-code">/Apps/&lt;Bundle ID&gt;</code> in File Explorer.
                      </li>
                    </ul>
                  )}
                  <div className="guide-card-actions">
                    {onOpenSettingsSection && (
                      <button
                        type="button"
                        className="guide-card-action"
                        onClick={() => onOpenSettingsSection("tools")}
                      >
                        <span>{t.guideOpenSettingsBtn}</span>
                        <ArrowRight size={11} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      className="guide-card-action"
                      onClick={() => handleSelectNav("ios-windows")}
                    >
                      <span>{isZh ? "Windows 连接 iPhone 指南" : "Connect iPhone on Windows"}</span>
                      <ArrowRight size={11} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  </div>
                </>
              ),
            },
          ]
        : []),
    ],
    [
      isZh,
      iosSupported,
      settingsShortcutLabel,
      onOpenSettingsSection,
      onOpenAliases,
      handleSelectNav,
      t.guideOpenSettingsBtn,
      t.guideOpenAliasesBtn,
    ]
  );

  // 1b. Windows 连接 iPhone 指南（面向非技术用户的两档傻瓜流程 + 折叠进阶命令）
  const winIosSteps = useMemo(
    () =>
      isZh
        ? [
            {
              num: 1,
              title: "安装「Apple 设备」",
              desc: "在微软商店安装并打开，最小化放到后台，千万别关窗口。",
            },
            {
              num: 2,
              title: "插线点「信任」",
              desc: "数据线连接 iPhone 并点击信任，此时已可直接看日志、导文件。",
            },
            {
              num: 3,
              title: "按需点一键脚本",
              desc: "若还要截屏/录屏/投屏/剪贴板，双击一键脚本并开启开发者模式。",
            },
          ]
        : [
            {
              num: 1,
              title: "Install Apple Devices",
              desc: "Get it from Microsoft Store, open it, and keep it minimized—do not close it.",
            },
            {
              num: 2,
              title: "Plug in & tap Trust",
              desc: "Connect your iPhone by USB and tap Trust to start reading logs and files.",
            },
            {
              num: 3,
              title: "Run 1-click script (optional)",
              desc: "For screenshot, record, mirror, or clipboard, double-click the script and turn on Developer Mode.",
            },
          ],
    [isZh]
  );

  const winIosScriptCallout = useMemo(
    () => (
      <div className="guide-callout guide-win-script-callout">
        <div className="guide-win-script-copy">
          {isZh ? (
            <>
              <strong>双击运行即可（不用管理员密码、不改系统设置）：</strong>
              若弹出蓝色提示「Windows 已保护你的电脑」，点击 <strong>「更多信息 → 仍要运行」</strong>。也可以在 macOS / Linux 上导出后发给 Windows 同事。
            </>
          ) : (
            <>
              <strong>Double-click to run (no admin password, no system changes):</strong>{" "}
              If Windows SmartScreen shows a blue warning, click <strong>More info → Run anyway</strong>. You can also export it on macOS/Linux to share with Windows teammates.
            </>
          )}
        </div>
        <button
          type="button"
          className="ij-btn primary guide-script-export-btn"
          onClick={() => void handleExportWindowsIosScript()}
        >
          <Download size={12} strokeWidth={1.8} aria-hidden="true" />
          <span>{t.guideExportWinIosScriptBtn}</span>
        </button>
      </div>
    ),
    [isZh, handleExportWindowsIosScript, t.guideExportWinIosScriptBtn]
  );

  const winIosCards: GuideCardEntry[] = useMemo(
    () =>
      iosSupported
        ? [
            {
              id: "win-ios-basic",
              title: isZh
                ? "方案 A · 只看日志 / 导文件（2 分钟搞定，不用装脚本）"
                : "Option A · Logs & Files Only (2 min, No Script Needed)",
              icon: (
                <MonitorSmartphone
                  size={13}
                  strokeWidth={1.6}
                  className="guide-card-icon"
                  aria-hidden="true"
                />
              ),
              fullWidth: true,
              keywords:
                "windows iphone ios apple devices itunes msstore store 微软商店 信任 最小化 日志 文件",
              body: isZh ? (
                <ul className="guide-list">
                  <li>
                    <strong>第 1 步：</strong>打开电脑的 <strong>Microsoft Store（微软商店）</strong>，搜索 <strong>Apple 设备</strong>（英文 <code className="guide-code">Apple Devices</code>）并点击安装；如果之前装过旧版桌面 iTunes，请先卸载以免冲突。
                  </li>
                  <li>
                    <strong>第 2 步：</strong>从开始菜单打开 <strong>Apple 设备</strong>，<strong>点击右上角最小化放到后台（不要关闭窗口）</strong>。
                  </li>
                  <li>
                    <strong>第 3 步：</strong>用数据线把 iPhone 连到电脑，解锁手机并在弹窗中点 <strong>信任</strong>（首次连接等 10–30 秒让系统自动装完驱动），回到 Logcat Studio 即可直接看实时日志和浏览文件（<code className="guide-code">/CrashReports</code>、<code className="guide-code">/Apps</code>、<code className="guide-code">/Media</code>、<code className="guide-code">.plist</code>、SQLite）。
                  </li>
                </ul>
              ) : (
                <ul className="guide-list">
                  <li>
                    <strong>Step 1:</strong> Open <strong>Microsoft Store</strong>, search for <strong>Apple Devices</strong>, and install it. Uninstall legacy desktop iTunes first if present to avoid conflicts.
                  </li>
                  <li>
                    <strong>Step 2:</strong> Launch <strong>Apple Devices</strong> from the Start menu and <strong>minimize it to the background (do not close the window)</strong>.
                  </li>
                  <li>
                    <strong>Step 3:</strong> Connect your iPhone via USB, unlock it, and tap <strong>Trust</strong> (wait 10–30s on first plug-in for automatic driver setup). Switch back to Logcat Studio to view live logs and browse files (<code className="guide-code">/CrashReports</code>, <code className="guide-code">/Apps</code>, <code className="guide-code">/Media</code>, <code className="guide-code">.plist</code>, SQLite).
                  </li>
                </ul>
              ),
            },
            {
              id: "win-ios-full",
              title: isZh
                ? "方案 B · 还要截屏 / 录屏 / 投屏 / 剪贴板（一键脚本，不用敲命令）"
                : "Option B · Screenshot, Record, Mirror & Clipboard (1-Click Script)",
              icon: (
                <Sparkles
                  size={13}
                  strokeWidth={1.6}
                  className="guide-card-icon"
                  aria-hidden="true"
                />
              ),
              fullWidth: true,
              keywords:
                "windows iphone ios script smartscreen hevc 开发者模式 截屏 录屏 投屏 剪贴板 一键脚本 蓝框",
              body: (
                <>
                  {winIosScriptCallout}
                  {isZh ? (
                    <ul className="guide-list" style={{ marginTop: 8 }}>
                      <li>
                        <strong>1. 运行脚本自动准备：</strong>在弹出的中文菜单中按提示操作，会自动体检并完成所需组件准备（无需自己安装 Python 或手动敲命令）。
                      </li>
                      <li>
                        <strong>2. 手机开启「开发者模式」：</strong>在 iPhone 打开 <strong>设置 → 隐私与安全性 → 开发者模式</strong>，开启后手机会重启，重启完成后在弹窗再点一次 <strong>开启</strong> 并输入锁屏密码（如果菜单里暂时看不到这一项，先在 Logcat Studio 里点一次截屏或运行一次脚本就会显现）。
                      </li>
                      <li>
                        <strong>3. 支持范围提示：</strong>支持 <strong>iOS 17.4 及以上</strong> 与 <strong>iOS 16 及以下</strong>（iOS 17.0–17.3 暂不支持截屏/投屏，但仍可正常看日志）；Windows 投屏预览需系统已安装微软商店的 <strong>HEVC 视频扩展</strong>（MP4 录屏无需该扩展）。
                      </li>
                    </ul>
                  ) : (
                    <ul className="guide-list" style={{ marginTop: 8 }}>
                      <li>
                        <strong>1. Let the script prepare everything:</strong> Follow the interactive menu to run the health check and install required components automatically—no manual Python setup or typing commands.
                      </li>
                      <li>
                        <strong>2. Turn on Developer Mode on iPhone:</strong> Go to <strong>Settings → Privacy &amp; Security → Developer Mode</strong>, enable it, reboot your iPhone, then tap <strong>Turn On</strong> and enter your passcode after restart (if the toggle is hidden, trigger a screenshot in Logcat Studio or run the script once to reveal it).
                      </li>
                      <li>
                        <strong>3. Compatibility note:</strong> Supports <strong>iOS 17.4+</strong> and <strong>iOS 16 or earlier</strong> (iOS 17.0–17.3 cannot use screenshot/mirror on Windows, though live logs still work). Live preview requires the Microsoft Store <strong>HEVC Video Extension</strong> (MP4 recording does not).
                      </li>
                    </ul>
                  )}
                </>
              ),
            },
            {
              id: "win-ios-tips",
              title: isZh ? "日常使用 3 条提醒" : "3 Daily Reminders",
              icon: (
                <Layers
                  size={13}
                  strokeWidth={1.6}
                  className="guide-card-icon"
                  aria-hidden="true"
                />
              ),
              keywords: "最小化 重启 公司 策略 IT 提醒 日常",
              body: isZh ? (
                <ul className="guide-list">
                  <li>
                    <strong>别关闭「Apple 设备」窗口：</strong>平时最小化放任务栏即可，彻底关闭窗口后电脑会暂时搜不到 iPhone。
                  </li>
                  <li>
                    <strong>手机重启后点一下恢复：</strong>iPhone 重启或升级系统后，截屏/投屏所需镜像会失效，重新双击脚本点一下即可秒级恢复。
                  </li>
                  <li>
                    <strong>公司电脑受限时：</strong>如果微软商店或驱动更新被公司策略禁用，联系 IT 一次性帮忙安装 <strong>Apple 设备</strong>（或 Apple USB 驱动）即可，后续日常使用不再需要管理员权限。
                  </li>
                </ul>
              ) : (
                <ul className="guide-list">
                  <li>
                    <strong>Keep Apple Devices open:</strong> Minimize it to the taskbar—closing the window disconnects your iPhone from the PC.
                  </li>
                  <li>
                    <strong>After rebooting iPhone:</strong> Restarting or updating iOS clears the temporary helper image; just double-click the script to restore it in seconds.
                  </li>
                  <li>
                    <strong>Managed work PCs:</strong> If Microsoft Store or driver updates are blocked by company policy, ask IT for a one-time install of <strong>Apple Devices</strong> (or the Apple USB driver). Daily use needs no admin rights.
                  </li>
                </ul>
              ),
            },
            {
              id: "win-ios-offline",
              title: isZh ? "有 Mac 同事？可离线配置（可选）" : "Have a Mac Teammate? Offline Option",
              icon: (
                <Wrench
                  size={13}
                  strokeWidth={1.6}
                  className="guide-card-icon"
                  aria-hidden="true"
                />
              ),
              keywords: "mac xcode offline ddi 内网 断网 离线 镜像 设置",
              body: (
                <>
                  {isZh ? (
                    <ul className="guide-list">
                      <li>
                        处于完全断网或严格内网环境时，可直接从 Mac 拷贝 Xcode 的 iOS 开发者镜像目录放到 <code className="guide-code">%LOCALAPPDATA%\LogcatStudio\ios-ddi</code>。
                      </li>
                      <li>
                        也可以点击下方按钮，在 <strong>设置 → 工具 → iOS DDI 目录</strong> 手动指定文件夹。
                      </li>
                    </ul>
                  ) : (
                    <ul className="guide-list">
                      <li>
                        On isolated or offline networks, copy Xcode&apos;s iOS Developer Disk Image folder from a Mac into <code className="guide-code">%LOCALAPPDATA%\LogcatStudio\ios-ddi</code>.
                      </li>
                      <li>
                        Or click below to pick any folder in <strong>Settings → Tools → iOS DDI Directory</strong>.
                      </li>
                    </ul>
                  )}
                  {onOpenSettingsSection && (
                    <div className="guide-card-actions">
                      <button
                        type="button"
                        className="guide-card-action"
                        onClick={() => onOpenSettingsSection("tools")}
                      >
                        <span>{t.guideOpenSettingsBtn}</span>
                        <ArrowRight size={11} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </>
              ),
            },
          ]
        : [],
    [isZh, iosSupported, winIosScriptCallout, onOpenSettingsSection, t.guideOpenSettingsBtn]
  );

  const winIosAdvancedKeywords =
    "winget get-appxpackage appleinc 27015 usb pnp driver python pip uv path usbmux developer-mode-status pymobiledevice3 ddi cryptex mounter auto-mount rsd proxy https_proxy no_proxy usbmuxd_socket_address amds wintun 端口 驱动 代理 环境变量 命令行 排障 进阶";
  const winIosAdvancedMatches = iosSupported && matchesQuery(winIosAdvancedKeywords);

  // 2. 独立工具套件（单列横排卡片，统一图标语义与视觉节奏）
  const toolSuiteCards: GuideToolEntry[] = useMemo(
    () => [
      {
        id: "tool-proxy",
        title: isZh ? "网络抓包（HTTP / HTTPS / WS / SSE）" : "Network Proxy (HTTP / HTTPS / WS / SSE)",
        tag: "MITM · Breakpoints",
        icon: <Radio size={15} strokeWidth={1.6} aria-hidden="true" />,
        keywords:
          "proxy network capture http https mitm websocket sse ca cert certificate ssl pinning map local remote mock breakpoint replay throttle har curl 抓包 代理 证书 断点 重放 弱网 丢包 限速 透传 关联日志",
        lines: isZh
          ? [
              <>
                查看并调试手机发出的网络请求，停止或退出时自动还原系统代理不断网。
              </>,
              <>
                支持 USB <code className="guide-code">adb reverse</code> / Wi-Fi / 上游代理、一键装 CA、Map Local / Remote、断点重放、弱网限速丢包、HAR 1.2 导出及关联 Logcat (±2s)。
              </>,
            ]
          : [
              <>
                Inspect and debug mobile network requests; device proxy settings restore automatically when you stop or quit.
              </>,
              <>
                Supports USB <code className="guide-code">adb reverse</code>, Wi-Fi LAN, upstream chaining, 1-click CA, Map Local/Remote, breakpoints, throttling, HAR 1.2 export, and View in Logcat (±2s).
              </>,
            ],
        action: onOpenToolWindow
          ? { label: t.guideOpenProxyBtn, onClick: () => onOpenToolWindow("proxy") }
          : undefined,
      },
      {
        id: "tool-apk",
        title: isZh ? "APK 检查器（分析 & 反编译）" : "APK Inspector (Analyze & Decompile)",
        tag: "16 KB · JADX",
        icon: <PackageSearch size={15} strokeWidth={1.6} aria-hidden="true" />,
        keywords:
          "apk aab analyzer decompile 16kb so elf jni origin arsc resources manifest permission dex 64k diff jadx r8 mapping keep 反编译 包体分析 对齐 归因 权限 对比 重复文件",
        lines: isZh
          ? [
              <>
                拖入 APK / AAB 快速查看包体积占比、权限清单与双包对比，无需安装 Android Studio。
              </>,
              <>
                纯 Rust 分析：Native <code className="guide-code">.so</code> 16 KB 对齐与归因、ARSC 资源 / DEX 64K、四态 R8 <code className="guide-code">mapping.txt</code> 诊断与按需 <code className="guide-code">jadx</code> 反编译导出。
              </>,
            ]
          : [
              <>
                Drop in an APK/AAB to inspect size breakdown, permissions, and side-by-side diffs without Android Studio.
              </>,
              <>
                Pure-Rust analyzer: Native <code className="guide-code">.so</code> 16 KB alignment &amp; attribution, ARSC/DEX 64K, 4-state R8 <code className="guide-code">mapping.txt</code> diagnostics, and on-demand <code className="guide-code">jadx</code> export.
              </>,
            ],
        action: onOpenToolWindow
          ? { label: t.guideOpenApkBtn, onClick: () => onOpenToolWindow("apk") }
          : undefined,
      },
      {
        id: "tool-storage",
        title: isZh ? "应用存储检查器" : "App Storage Inspector",
        tag: "SQLite · KV",
        icon: <Database size={15} strokeWidth={1.6} aria-hidden="true" />,
        keywords: "storage sqlite wal sql xml sharedprefs datastore preferences_pb csv json 存储 数据库 只读 偏好设置",
        lines: isZh
          ? [
              <>
                直接查看手机 App 的数据库（SQLite）和本地配置，支持关键词高亮 SQL、内置语法说明与导出 CSV / JSON。
              </>,
              <>
                SQLite 只读快照自动重放 <code className="guide-code">-wal</code>（12s 超时保护，<code className="guide-code">Cmd/Ctrl+Enter</code>）；XML / DataStore 写入前强停应用并三方合并校验，加密项保持只读。
              </>,
            ]
          : [
              <>
                Browse app SQLite databases and local preferences with syntax-highlighted SQL, built-in SQL guide, and CSV/JSON export.
              </>,
              <>
                Read-only snapshots replay <code className="guide-code">-wal</code> (12s guard, <code className="guide-code">Cmd/Ctrl+Enter</code>); XML/DataStore force-stop before 3-way-merge writes; encrypted entries stay read-only.
              </>,
            ],
        action: onOpenToolWindow
          ? { label: t.guideOpenStorageBtn, onClick: () => onOpenToolWindow("storage") }
          : undefined,
      },
      {
        id: "tool-adb",
        title: isZh ? "ADB 工具箱 & 设备文件浏览器" : "ADB Tools & Device Explorer",
        tag: "ADB · Explorer",
        icon: <Wrench size={15} strokeWidth={1.6} aria-hidden="true" />,
        keywords: "adb explorer run-as rename f2 path apk install toggle proxy deeplink bugreport 文件 沙盒 重命名 安装 调试开关 代理 故障报告",
        lines: isZh
          ? [
              <>
                像电脑资源管理器一样浏览/传输手机文件，或拖入装 APK（支持 <code className="guide-code">-t</code>）、切换调试开关及采集故障报告。
              </>,
              <>
                文件浏览器支持 <code className="guide-code">Cmd/Ctrl+L</code> 跳转、<code className="guide-code">F2</code> 重命名、多用户 <code className="guide-code">run-as</code> 沙盒直开日志、HTTP 代理同步与 DeepLink 推送。
              </>,
            ]
          : [
              <>
                Browse and transfer device files like a file manager, drop APKs to install (<code className="guide-code">-t</code>), toggle debug flags, and capture bugreports.
              </>,
              <>
                Supports <code className="guide-code">Cmd/Ctrl+L</code> path jump, <code className="guide-code">F2</code> rename, multi-user <code className="guide-code">run-as</code> sandbox preview, HTTP proxy sync, and DeepLinks.
              </>,
            ],
        action: onOpenToolWindow
          ? { label: t.guideOpenAdbToolsBtn, onClick: () => onOpenToolWindow("adb") }
          : undefined,
      },
      {
        id: "tool-xlog",
        title: isZh ? "Mars Xlog 流式解密" : "Mars Xlog Decryptor",
        tag: "ECDH · TEA",
        icon: <FileKey2 size={15} strokeWidth={1.6} aria-hidden="true" />,
        keywords: "xlog mars decrypt ecdh tea zlib zstd crash tail vault key 解密 私钥 批量 崩溃尾块",
        lines: isZh
          ? [
              <>
                拖入加密的 <code className="guide-code">.xlog</code> 日志一键解密，并在主窗口直接搜索查看。
              </>,
              <>
                纯 Rust 流式实现 <code className="guide-code">secp256k1</code> ECDH + TEA 与 <code className="guide-code">zlib</code>/<code className="guide-code">zstd</code>（含崩溃尾块挽救与批量目录），私钥由本机 Vault v2 AEAD 加密保管。
              </>,
            ]
          : [
              <>
                Drag in encrypted <code className="guide-code">.xlog</code> files to decrypt in one click and open directly in the main window.
              </>,
              <>
                Pure-Rust streaming <code className="guide-code">secp256k1</code> ECDH + TEA and <code className="guide-code">zlib</code>/<code className="guide-code">zstd</code> (crash-tail recovery, batch folders); keys stay encrypted locally with Vault v2 AEAD.
              </>,
            ],
        action: onOpenToolWindow
          ? { label: t.guideOpenXlogBtn, onClick: () => onOpenToolWindow("xlog") }
          : undefined,
      },
    ],
    [isZh, onOpenToolWindow, t]
  );

  // 3. 筛选查询语法（单列整齐对齐）
  const syntaxRows: SyntaxRow[] = useMemo(
    () =>
      isZh
        ? [
            { display: "package:mine / tag:OkHttp", copyValue: "package:mine", desc: "按包名别名或 Tag 包含匹配" },
            { display: "tag=:MainActivity", copyValue: "tag=:MainActivity", desc: "=: 精确匹配字段内容" },
            { display: "tag~:^Http.*  或  /regex/", copyValue: "tag~:^Http.*", desc: "~: 或 /.../ 正则表达式匹配" },
            { display: "-tag:Chatty  -package:com.android.systemui", copyValue: "-tag:Chatty", desc: "- 前缀取反排除指定条件" },
            { display: "level:warn  /  level=:error", copyValue: "level:warn", desc: "最低级别或精确级别筛选" },
            { display: "age:5m  /  from:12:00:00 to:12:05:00", copyValue: "age:5m", desc: "相对时间窗口或起止区间" },
            { display: "is:crash / is:stacktrace / is:firebase", copyValue: "is:crash", desc: "匹配崩溃、堆栈或 Firebase 日志" },
            { display: "pid:1234  /  tid:5", copyValue: "pid:1234", desc: "按进程 ID / 线程 ID 精确筛选" },
            { display: "buffer:crash  /  buf:main", copyValue: "buffer:crash", desc: "按日志缓冲区筛选（main/system/crash/events/radio）" },
            { display: 'name:"支付链路" (tag:Pay | level:error)', copyValue: 'name:"支付链路" (tag:Pay | level:error)', desc: "自定义名称与逻辑组合" },
          ]
        : [
            { display: "package:mine / tag:OkHttp", copyValue: "package:mine", desc: "Substring match on alias or tag" },
            { display: "tag=:MainActivity", copyValue: "tag=:MainActivity", desc: "=: Exact match on field" },
            { display: "tag~:^Http.*  or  /regex/", copyValue: "tag~:^Http.*", desc: "~: or /.../ Regular expression match" },
            { display: "-tag:Chatty  -package:com.android.systemui", copyValue: "-tag:Chatty", desc: "- Negation to exclude logs" },
            { display: "level:warn  /  level=:error", copyValue: "level:warn", desc: "Minimum or exact severity level" },
            { display: "age:5m  /  from:12:00:00 to:12:05:00", copyValue: "age:5m", desc: "Relative window or time range" },
            { display: "is:crash / is:stacktrace / is:firebase", copyValue: "is:crash", desc: "Crashes, stacktraces, or Firebase logs" },
            { display: "pid:1234  /  tid:5", copyValue: "pid:1234", desc: "Exact process ID / thread ID" },
            { display: "buffer:crash  /  buf:main", copyValue: "buffer:crash", desc: "Log buffer (main/system/crash/events/radio)" },
            { display: 'name:"Pay Flow" (tag:Pay | level:error)', copyValue: 'name:"Pay Flow" (tag:Pay | level:error)', desc: "Display name with boolean logic" },
          ],
    [isZh]
  );

  // 4. 日志与分析卡片
  const featureCards: GuideCardEntry[] = useMemo(
    () => [
      {
        id: "context",
        title: isZh ? "右键筛选与筛选历史" : "Context Menu & History",
        icon: <Filter size={13} strokeWidth={1.6} className="guide-card-icon" aria-hidden="true" />,
        keywords: "right click context menu pid tag fold retrace history star 右键 折叠 历史 收藏 强停",
        body: isZh ? (
          <ul className="guide-list">
            <li>右键日志行快捷按 PID / Tag / 包名 / 时间区间筛选、折叠或执行 <strong>R8 Retrace</strong>。</li>
            <li>保留最近 <strong>20 条</strong>去重历史，点击星标永久置顶收藏。</li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>Right-click any row to filter by PID/Tag/Package/time, fold tags, or run <strong>R8 Retrace</strong>.</li>
            <li>Keeps the latest <strong>20 deduplicated</strong> queries; starred items stay pinned.</li>
          </ul>
        ),
      },
      {
        id: "json",
        title: isZh ? "JSON 预览与快速回底" : "JSON Preview & Latest Pill",
        icon: <Braces size={13} strokeWidth={1.6} className="guide-card-icon" aria-hidden="true" />,
        keywords: "json chunked copy latest pill scroll 分片 复制 回底 悬浮",
        body: isZh ? (
          <ul className="guide-list">
            <li>自动识别结构化与分片 JSON，<code className="guide-code">{"{JSON}"}</code> 标签固定行首且不污染复制。</li>
            <li>上滑或暂停时，点击右下角悬浮 <strong>回到底部</strong> 胶囊直达最新日志。</li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>Detects structured and chunked JSON with row-start <code className="guide-code">{"{JSON}"}</code> badges kept out of copy selection.</li>
            <li>Click the floating <strong>Latest</strong> pill while scrolled up or paused to jump back live.</li>
          </ul>
        ),
      },
      {
        id: "crash",
        title: isZh ? "崩溃 / ANR 与混淆堆栈还原（R8 Retrace）" : "Crash / ANR & Deobfuscation (R8 Retrace)",
        icon: <Bug size={13} strokeWidth={1.6} className="guide-card-icon" aria-hidden="true" />,
        keywords: "crash anr native tombstone mapping retrace source 崩溃 堆栈 源码 映射 还原 混淆",
        body: isZh ? (
          <ul className="guide-list">
            <li>底部面板自动归类去重 Java / Native Crash 与 ANR，支持划选复制。</li>
            <li>加载 <code className="guide-code">mapping.txt</code> 后，自动把混淆堆栈还原为真实类名与行号，点击蓝色栈帧 <code className="guide-code">(File.kt:42)</code> 跳转源码。</li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>Bottom drawer groups and deduplicates Java/Native Crashes and ANRs.</li>
            <li>Load <code className="guide-code">mapping.txt</code> to deobfuscate stacktraces into real classes and line numbers; click blue <code className="guide-code">(File.kt:42)</code> links to jump to source.</li>
          </ul>
        ),
      },
      {
        id: "workspace",
        title: isZh ? "双向剪贴板、分屏与书签" : "Clipboard, Splits & Bookmarks",
        icon: <Clipboard size={13} strokeWidth={1.6} className="guide-card-icon" aria-hidden="true" />,
        keywords: "clipboard xiaomi oppo split tab bookmark markdown delta 剪贴板 小米 分屏 时间轴 书签 录屏 截屏 耗时差",
        body: isZh ? (
          <ul className="guide-list">
            <li>免 APK <strong>双向同步设备剪贴板</strong>；小米/OPPO 被拦截时需开启「USB 调试（安全设置）」。</li>
            <li><code className="guide-code">{splitShortcutLabel}</code> 多窗格分屏对比（支持时间轴联动），选中多行自动计算耗时差 <code className="guide-code">+Δt</code>，支持书签导出 <code className="guide-code">.md</code>、截屏与录屏。</li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>APK-free <strong>Device ↔ PC clipboard sync</strong> (enable <em>USB debugging (Security settings)</em> on Xiaomi/OPPO).</li>
            <li>Split panes via <code className="guide-code">{splitShortcutLabel}</code> with synced timelines; select rows to measure elapsed time <code className="guide-code">+Δt</code>, export Markdown bookmarks, screenshot &amp; record MP4.</li>
          </ul>
        ),
      },
    ],
    [isZh, splitShortcutLabel]
  );

  // 5. scrcpy 命令
  const scrcpyAllCmds = useMemo(
    () => [
      { id: "mac", match: IS_MAC, osLabel: "macOS (Homebrew)", command: "brew install scrcpy" },
      { id: "win-wg", match: IS_WINDOWS, osLabel: "Windows (WinGet)", command: "winget install Genymobile.scrcpy" },
      { id: "win-sc", match: IS_WINDOWS, osLabel: "Windows (Scoop)", command: "scoop install scrcpy" },
      { id: "linux", match: IS_LINUX, osLabel: "Linux (Debian / Ubuntu)", command: "sudo apt install scrcpy" },
    ],
    []
  );
  const primaryScrcpyCmds = scrcpyAllCmds.filter((c) => c.match);
  const otherScrcpyCmds = scrcpyAllCmds.filter((c) => !c.match);
  const scrcpyTextKeywords = "scrcpy mirror 投屏 剪贴板 小米 oppo homebrew winget scoop apt 录屏";
  const scrcpyPrimaryMatches =
    matchesQuery(scrcpyTextKeywords) ||
    primaryScrcpyCmds.some((c) => matchesQuery(`${c.osLabel} ${c.command}`));
  const scrcpyOtherMatches = otherScrcpyCmds.filter((c) => matchesQuery(`${c.osLabel} ${c.command}`));
  const showScrcpySection = !q || scrcpyPrimaryMatches || scrcpyOtherMatches.length > 0;

  // 6. 快捷键速查
  const isMacView = shortcutOs === "mac";
  const coreShortcuts: CoreShortcutItem[] = useMemo(
    () => [
      { id: "newTab", actionId: "newTab", desc: t.keymapActNewTab },
      { id: "focusQuery", actionId: "focusQuery", desc: t.keymapActFocusQuery },
      { id: "findInPane", actionId: "findInPane", desc: t.keymapActFindInPane },
      { id: "clearLogcat", actionId: "clearLogcat", desc: t.keymapActClearLogcat },
      { id: "splitRight", actionId: "splitRight", desc: t.keymapActSplitRight },
      { id: "triggerAutocomplete", actionId: "triggerAutocomplete", desc: t.keymapActTriggerAutocomplete },
      { id: "toggleBookmark", actionId: "toggleBookmark", desc: t.keymapActToggleBookmark },
      { id: "openSettings", actionId: "openSettings", desc: t.keymapActOpenSettings },
    ],
    [t]
  );

  const builtInShortcuts: BuiltInShortcutItem[] = useMemo(
    () => [
      {
        id: "reopenTab",
        desc: isZh ? "恢复最近关闭的标签页" : "Reopen closed tab",
        macKeys: ["⌘", "⇧", "T"],
        winKeys: ["Ctrl", "Shift", "T"],
      },
      {
        id: "switchTab",
        desc: isZh ? "切换第 1–9 个标签页" : "Switch tabs 1–9",
        macKeys: ["⌘", "1–9"],
        winKeys: ["Ctrl", "1–9"],
      },
      {
        id: "explorerPath",
        desc: isZh ? "编辑设备文件路径并跳转" : "Edit Explorer path & jump",
        macKeys: ["⌘", "L"],
        winKeys: ["Ctrl", "L"],
      },
      {
        id: "explorerRename",
        desc: isZh ? "重命名选中的设备文件" : "Rename selected device item",
        macKeys: ["F2"],
        winKeys: ["F2"],
      },
      {
        id: "contextSubmit",
        desc: isZh ? "保存设置 / 执行 SQL / 开始解密" : "Save settings / Run SQL / Decrypt",
        macKeys: ["⌘", "↵"],
        winKeys: ["Ctrl", "Enter"],
      },
      {
        id: "escape",
        desc: isZh ? "关闭弹窗 / 菜单 / 清空搜索" : "Close modal / menu / clear search",
        macKeys: ["Esc"],
        winKeys: ["Esc"],
      },
      {
        id: "closeToolWindow",
        desc: isZh ? "关闭当前独立工具窗口" : "Close active tool window",
        macKeys: ["⌘", "W"],
        winKeys: ["Ctrl", "W"],
      },
      {
        id: "inPanelSearch",
        desc: isZh ? "在指南 / JSON / APK 检查器内搜索" : "Search in Guide / JSON / APK Inspector",
        macKeys: ["⌘", "F"],
        winKeys: ["Ctrl", "F"],
      },
    ],
    [isZh]
  );

  // 搜索过滤
  const visibleConnectCards = connectCards.filter(
    (c) => matchesQuery(c.title) || matchesQuery(c.keywords)
  );
  const visibleWinIosCards = iosSupported
    ? winIosCards.filter((c) => matchesQuery(c.title) || matchesQuery(c.keywords))
    : [];
  const visibleToolCards = toolSuiteCards.filter(
    (c) => matchesQuery(c.title) || matchesQuery(c.keywords) || matchesQuery(c.tag)
  );
  const visibleSyntaxRows = syntaxRows.filter(
    (r) => matchesQuery(r.display) || matchesQuery(r.copyValue) || matchesQuery(r.desc)
  );
  const visibleFeatureCards = featureCards.filter(
    (c) => matchesQuery(c.title) || matchesQuery(c.keywords)
  );
  const visibleCoreShortcuts = coreShortcuts.filter(
    (s) =>
      matchesQuery(s.desc) ||
      matchesQuery(s.id) ||
      matchesQuery(keymap[s.actionId] ?? "")
  );
  const visibleBuiltInShortcuts = builtInShortcuts.filter(
    (s) =>
      matchesQuery(s.desc) ||
      matchesQuery(s.macKeys.join(" ")) ||
      matchesQuery(s.winKeys.join(" "))
  );
  const totalMatches =
    visibleConnectCards.length +
    visibleWinIosCards.length +
    (q && winIosAdvancedMatches ? 1 : 0) +
    visibleToolCards.length +
    visibleSyntaxRows.length +
    visibleFeatureCards.length +
    (q && showScrcpySection ? 1 : 0) +
    visibleCoreShortcuts.length +
    visibleBuiltInShortcuts.length;

  const navItems: { id: GuideSectionId; label: string; icon: React.ReactNode; count?: number }[] = [
    {
      id: "quickstart",
      label: isZh ? "快速上手" : "Quick Start",
      icon: <Sparkles size={14} strokeWidth={1.6} aria-hidden="true" />,
    },
    {
      id: "tools",
      label: isZh ? "独立工具套件" : "Tool Suite",
      icon: <Layers size={14} strokeWidth={1.6} aria-hidden="true" />,
      count: toolSuiteCards.length,
    },
    {
      id: "syntax",
      label: isZh ? "筛选查询语法" : "Query Syntax",
      icon: <Filter size={14} strokeWidth={1.6} aria-hidden="true" />,
      count: syntaxRows.length,
    },
    {
      id: "features",
      label: isZh ? "日志与分析" : "Logcat & Analysis",
      icon: <Braces size={14} strokeWidth={1.6} aria-hidden="true" />,
      count: featureCards.length,
    },
    {
      id: "scrcpy",
      label: isZh ? "Android 投屏 (scrcpy)" : "Android Mirror (scrcpy)",
      icon: <MonitorSmartphone size={14} strokeWidth={1.6} aria-hidden="true" />,
    },
    ...(iosSupported
      ? [
          {
            id: "ios-windows" as const,
            label: isZh ? "Windows 连接 iPhone" : "iPhone on Windows",
            icon: <MonitorSmartphone size={14} strokeWidth={1.6} aria-hidden="true" />,
          },
        ]
      : []),
    {
      id: "shortcuts",
      label: isZh ? "快捷键速查" : "Shortcuts",
      icon: <Keyboard size={14} strokeWidth={1.6} aria-hidden="true" />,
    },
  ];

  const renderConnectCards = (cards: GuideCardEntry[]) => (
    <div className="guide-card-grid">
      {cards.map((card) => (
        <div key={card.id} className={`guide-card ${card.fullWidth ? "guide-card-full" : ""}`}>
          <div className="guide-card-title">
            {card.icon}
            <span>{card.title}</span>
          </div>
          {card.body}
        </div>
      ))}
    </div>
  );

  const renderToolList = (cards: GuideToolEntry[]) => (
    <div className="guide-tool-list">
      {cards.map((card) => (
        <div key={card.id} className="guide-tool-row">
          <div className="guide-tool-icon-box">{card.icon}</div>
          <div className="guide-tool-main">
            <div className="guide-tool-head">
              <span className="guide-tool-title">{card.title}</span>
              <span className="guide-card-tag mono">{card.tag}</span>
            </div>
            {card.lines.map((line, idx) => (
              <p key={idx} className="guide-tool-desc">
                {line}
              </p>
            ))}
          </div>
          {card.action && (
            <button
              type="button"
              className="ij-btn guide-tool-open-btn"
              onClick={card.action.onClick}
            >
              <span>{card.action.label}</span>
              <ArrowRight size={11} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </div>
      ))}
    </div>
  );

  const renderSyntaxList = (rows: SyntaxRow[]) => (
    <div className="guide-syntax-list">
      {rows.map((row) => (
        <div key={row.display} className="guide-syntax-row">
          <code className="mono guide-syntax-code">{row.display}</code>
          <span className="guide-syntax-desc">{row.desc}</span>
          <div className="guide-syntax-actions">
            {onApplyQuery && (
              <button
                type="button"
                className="guide-syntax-try"
                aria-label={t.guideTrySyntaxAria(row.copyValue)}
                title={t.guideTrySyntaxAria(row.copyValue)}
                onClick={() => onApplyQuery(row.copyValue)}
              >
                <Play size={10} strokeWidth={2} aria-hidden="true" />
                <span>{t.guideTrySyntax}</span>
              </button>
            )}
            <SyntaxCopyButton
              copyValue={row.copyValue}
              ariaLabel={t.guideCopySyntaxAria(row.copyValue)}
              onCopied={announceCopied}
            />
          </div>
        </div>
      ))}
    </div>
  );

  const renderWinIosAdvanced = () => (
    <details className="guide-other-os" open={Boolean(q && winIosAdvancedMatches)}>
      <summary>
        {isZh
          ? "手动命令行与排障参考（进阶 / 技术人员）"
          : "Manual CLI & Troubleshooting (Advanced)"}
      </summary>

      <div className="guide-shortcut-subtitle" style={{ marginTop: 10, marginBottom: 6 }}>
        {isZh
          ? "一、安装并验证「Apple 设备」与 27015 端口"
          : "1. Install & Verify Apple Devices and Port 27015"}
      </div>
      <div className="guide-cmd-grid is-single">
        <CopyableCommand
          osLabel={isZh ? "1. 安装 Apple 设备（winget）" : "1. Install Apple Devices (winget)"}
          command="winget install --id 9NP83LWLPZ9K --source msstore --accept-package-agreements --accept-source-agreements"
          copyLabel={t.guideCopyCmd}
          copiedLabel={t.guideCopiedCmd}
          ariaLabel={t.guideCopyCmdAria(
            "winget install --id 9NP83LWLPZ9K --source msstore --accept-package-agreements --accept-source-agreements"
          )}
          onCopied={announceCopied}
        />
        <CopyableCommand
          osLabel={
            isZh
              ? "2. 验证安装成功（输出包含 AppleInc.AppleDevices）"
              : "2. Verify install (expect AppleInc.AppleDevices)"
          }
          command="Get-AppxPackage *Apple* | Select-Object Name, Version"
          copyLabel={t.guideCopyCmd}
          copiedLabel={t.guideCopiedCmd}
          ariaLabel={t.guideCopyCmdAria("Get-AppxPackage *Apple* | Select-Object Name, Version")}
          onCopied={announceCopied}
        />
        <CopyableCommand
          osLabel={isZh ? "3. 无 winget 兜底：打开微软商店" : "3. Fallback without winget: Open Microsoft Store"}
          command="start ms-windows-store://pdp/?ProductId=9NP83LWLPZ9K"
          copyLabel={t.guideCopyCmd}
          copiedLabel={t.guideCopiedCmd}
          ariaLabel={t.guideCopyCmdAria("start ms-windows-store://pdp/?ProductId=9NP83LWLPZ9K")}
          onCopied={announceCopied}
        />
        <CopyableCommand
          osLabel={
            isZh
              ? "4. 启动「Apple 设备」并最小化放后台后，验证 27015 端口（期望 TcpTestSucceeded : True）"
              : "4. Launch Apple Devices (keep minimized), then check port 27015 (expect TcpTestSucceeded : True)"
          }
          command="Test-NetConnection -ComputerName 127.0.0.1 -Port 27015"
          copyLabel={t.guideCopyCmd}
          copiedLabel={t.guideCopiedCmd}
          ariaLabel={t.guideCopyCmdAria("Test-NetConnection -ComputerName 127.0.0.1 -Port 27015")}
          onCopied={announceCopied}
        />
        <CopyableCommand
          osLabel={
            isZh
              ? "5. 检查 Apple USB 通信驱动（需出现 USBDevice / Apple Mobile Device；仅 WPD 说明驱动未就绪）"
              : "5. Check Apple USB driver (expect USBDevice / Apple Mobile Device; WPD only means driver not ready)"
          }
          command="Get-PnpDevice -PresentOnly | Where-Object { $_.FriendlyName -match 'Apple|iPhone' } | Format-Table Status, Class, FriendlyName -AutoSize"
          copyLabel={t.guideCopyCmd}
          copiedLabel={t.guideCopiedCmd}
          ariaLabel={t.guideCopyCmdAria(
            "Get-PnpDevice -PresentOnly | Where-Object { $_.FriendlyName -match 'Apple|iPhone' } | Format-Table Status, Class, FriendlyName -AutoSize"
          )}
          onCopied={announceCopied}
        />
      </div>

      <div className="guide-shortcut-subtitle" style={{ marginTop: 12, marginBottom: 6 }}>
        {isZh
          ? "二、安装 pymobiledevice3 并检查设备与开发者模式"
          : "2. Install pymobiledevice3 & Check Device / Developer Mode"}
      </div>
      <div className="guide-cmd-grid is-single">
        <CopyableCommand
          osLabel={
            isZh
              ? "方式 1（已有 Python 环境，用户级安装）"
              : "Option 1 (existing Python, user scope)"
          }
          command="pip install --user -U pymobiledevice3"
          copyLabel={t.guideCopyCmd}
          copiedLabel={t.guideCopiedCmd}
          ariaLabel={t.guideCopyCmdAria("pip install --user -U pymobiledevice3")}
          onCopied={announceCopied}
        />
        <CopyableCommand
          osLabel={
            isZh
              ? "方式 2（使用单文件包管理器 uv，不依赖系统 Python）"
              : "Option 2 (uv tool manager, no system Python needed)"
          }
          command="uv tool install pymobiledevice3"
          copyLabel={t.guideCopyCmd}
          copiedLabel={t.guideCopiedCmd}
          ariaLabel={t.guideCopyCmdAria("uv tool install pymobiledevice3")}
          onCopied={announceCopied}
        />
        <CopyableCommand
          osLabel={
            isZh
              ? "列出已连接设备（提示命令未识别时：加入用户 PATH / 运行 uv tool update-shell / 改用 python -m pymobiledevice3）"
              : "List connected devices (if not found: add user Scripts/.local\\bin to PATH, run uv tool update-shell, or use python -m pymobiledevice3)"
          }
          command="pymobiledevice3 usbmux list"
          copyLabel={t.guideCopyCmd}
          copiedLabel={t.guideCopiedCmd}
          ariaLabel={t.guideCopyCmdAria("pymobiledevice3 usbmux list")}
          onCopied={announceCopied}
        />
        <CopyableCommand
          osLabel={
            isZh
              ? "检查 iPhone 开发者模式（返回 true 即已开启；未开启请在「设置 → 隐私与安全性 → 开发者模式」打开并重启）"
              : "Check Developer Mode (expect true; otherwise enable Settings → Privacy & Security → Developer Mode and reboot)"
          }
          command="pymobiledevice3 amfi developer-mode-status"
          copyLabel={t.guideCopyCmd}
          copiedLabel={t.guideCopiedCmd}
          ariaLabel={t.guideCopyCmdAria("pymobiledevice3 amfi developer-mode-status")}
          onCopied={announceCopied}
        />
      </div>

      <div className="guide-shortcut-subtitle" style={{ marginTop: 12, marginBottom: 6 }}>
        {isZh ? "三、自动下载并挂载 DDI" : "3. Auto-Mount DDI"}
      </div>
      <div className="guide-cmd-grid is-single">
        <CopyableCommand
          osLabel={
            isZh
              ? "自动挂载 DDI（验收用 pymobiledevice3 mounter list；iOS 27+ 用 pymobiledevice3 cryptex list）"
              : "Auto-mount DDI (verify with pymobiledevice3 mounter list, or cryptex list on iOS 27+)"
          }
          command="pymobiledevice3 mounter auto-mount"
          copyLabel={t.guideCopyCmd}
          copiedLabel={t.guideCopiedCmd}
          ariaLabel={t.guideCopyCmdAria("pymobiledevice3 mounter auto-mount")}
          onCopied={announceCopied}
        />
      </div>

      <div className="guide-callout" style={{ marginTop: 8 }}>
        {isZh ? (
          <>
            <strong>代理与环境变量：</strong>公司网络需代理时，执行前先设{" "}
            <code className="guide-code">$env:HTTPS_PROXY=&quot;http://代理:端口&quot;</code> 与{" "}
            <code className="guide-code">$env:NO_PROXY=&quot;localhost,127.0.0.1,::1&quot;</code>（防止本地 <code className="guide-code">27015</code> 被误走代理；遇 SSL 拦截可切手机热点）；若连接 <code className="guide-code">usbmuxd</code> 异常，检查 <code className="guide-code">$env:USBMUXD_SOCKET_ADDRESS</code> 是否被改写。iOS 27+ 经免管理员用户态 RSD 隧道安装，提示 <code className="guide-code">no-root userspace tunnel</code> 属正常现象。
          </>
        ) : (
          <>
            <strong>Proxy &amp; env:</strong> Behind a corporate proxy, set{" "}
            <code className="guide-code">$env:HTTPS_PROXY=&quot;http://host:port&quot;</code> and{" "}
            <code className="guide-code">$env:NO_PROXY=&quot;localhost,127.0.0.1,::1&quot;</code> first (keeps local <code className="guide-code">27015</code> off proxy; use a hotspot on SSL inspection). If <code className="guide-code">usbmuxd</code> fails to connect, verify <code className="guide-code">$env:USBMUXD_SOCKET_ADDRESS</code> is unset or points to <code className="guide-code">127.0.0.1:27015</code>. On iOS 27+, seeing <code className="guide-code">no-root userspace tunnel</code> is expected.
          </>
        )}
      </div>
    </details>
  );

  const renderScrcpyContent = () => (
    <>
      <div className={`guide-cmd-grid ${primaryScrcpyCmds.length <= 1 ? "is-single" : ""}`}>
        {primaryScrcpyCmds.map((item) => (
          <CopyableCommand
            key={item.command}
            osLabel={item.osLabel}
            badge={t.guideCurrentOsBadge}
            command={item.command}
            copyLabel={t.guideCopyCmd}
            copiedLabel={t.guideCopiedCmd}
            ariaLabel={t.guideCopyCmdAria(item.command)}
            onCopied={announceCopied}
          />
        ))}
      </div>

      {otherScrcpyCmds.length > 0 && (
        <details
          className="guide-other-os"
          open={Boolean(q && scrcpyOtherMatches.length > 0)}
        >
          <summary>{t.guideOtherPlatforms}</summary>
          <div className="guide-cmd-grid" style={{ marginTop: 8 }}>
            {(q && scrcpyOtherMatches.length > 0 ? scrcpyOtherMatches : otherScrcpyCmds).map(
              (item) => (
                <CopyableCommand
                  key={item.command}
                  osLabel={item.osLabel}
                  command={item.command}
                  copyLabel={t.guideCopyCmd}
                  copiedLabel={t.guideCopiedCmd}
                  ariaLabel={t.guideCopyCmdAria(item.command)}
                  onCopied={announceCopied}
                />
              )
            )}
          </div>
        </details>
      )}

      <div className="guide-callout">
        {isZh ? (
          <>
            <strong>提示：</strong>支持多设备同时投屏、双向剪贴板同步并随主应用退出自动关闭。小米 / OPPO 若无法操控，请在开发者选项开启「USB 调试（安全设置）」。
          </>
        ) : (
          <>
            <strong>Tip:</strong> Supports concurrent devices, clipboard sync, and auto-close on exit. On Xiaomi/OPPO ROMs, enable <em>USB debugging (Security settings)</em> if input is blocked.
          </>
        )}
      </div>
    </>
  );

  const renderShortcutsContent = (
    core: CoreShortcutItem[],
    builtIn: BuiltInShortcutItem[]
  ) => (
    <>
      <div className="guide-shortcut-grid">
        {core.length > 0 && (
          <div className="guide-shortcut-group">
            <div className="guide-shortcut-subtitle">
              {isZh ? "核心操作（实时同步设置）" : "Core Actions (Live Keymap)"}
            </div>
            {core.map((item) => {
              const binding = keymap[item.actionId];
              const caps = binding ? formatShortcutCaps(binding, isMacView) : [];
              return (
                <div key={item.id} className="guide-shortcut-row">
                  <span className="guide-shortcut-desc">{item.desc}</span>
                  {caps.length > 0 ? (
                    renderKeyCombos([caps], isMacView)
                  ) : (
                    <span className="settings-keymap-unassigned">{t.keymapUnassigned}</span>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {builtIn.length > 0 && (
          <div className="guide-shortcut-group">
            <div className="guide-shortcut-subtitle">{t.guideBuiltInShortcutsTitle}</div>
            {builtIn.map((item) => (
              <div key={item.id} className="guide-shortcut-row">
                <span className="guide-shortcut-desc">{item.desc}</span>
                {renderKeyCombos([isMacView ? item.macKeys : item.winKeys], isMacView)}
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        backdropPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropPressRef.current && e.target === e.currentTarget) onClose();
        backdropPressRef.current = false;
      }}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        className="modal-card guide-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={handleCardKeyDown}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header guide-header">
          <span id={titleId} className="guide-modal-title">
            <BookOpen size={15} strokeWidth={1.6} aria-hidden="true" />
            {t.guideModalTitle}
          </span>
          <div className="guide-header-actions">
            <div className="guide-search-wrap">
              <Search size={12} strokeWidth={1.6} className="guide-search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                className={`guide-search-input ${searchQuery ? "has-query" : ""}`}
                placeholder={t.guideSearchPlaceholder}
                aria-label={t.guideSearchPlaceholder}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {q && (
                <span className="guide-search-count mono" aria-live="polite">
                  {t.guideSearchCount(totalMatches)}
                </span>
              )}
              {searchQuery && (
                <button
                  type="button"
                  className="guide-search-clear"
                  title={t.guideSearchClear}
                  aria-label={t.guideSearchClear}
                  onClick={() => {
                    setSearchQuery("");
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={11} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
            </div>
            <button
              type="button"
              className="icon-btn"
              title={t.close}
              aria-label={t.close}
              onClick={onClose}
            >
              <X size={15} strokeWidth={1.6} aria-hidden="true" />
            </button>
          </div>
        </div>

        <span className="guide-sr-only" role="status" aria-live="polite">
          {copyToast}
        </span>

        <div className="guide-split">
          <nav
            className="guide-nav"
            aria-label={isZh ? "使用指南目录" : "Guide sections"}
          >
            {navItems.map((item) => {
              const isActive = !q && activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`guide-nav-item ${isActive ? "active" : ""}`}
                  aria-current={isActive ? "page" : undefined}
                  onClick={() => handleSelectNav(item.id)}
                >
                  {item.icon}
                  <span className="guide-nav-label">{item.label}</span>
                  {item.count !== undefined && (
                    <span className="guide-nav-count mono">{item.count}</span>
                  )}
                </button>
              );
            })}
          </nav>

          <div ref={contentRef} className="guide-content">
            {q ? (
              totalMatches === 0 ? (
                <div className="guide-empty">
                  <span>{t.guideSearchEmpty(searchQuery.trim())}</span>
                  <button
                    type="button"
                    className="ij-btn"
                    onClick={() => {
                      setSearchQuery("");
                      searchInputRef.current?.focus();
                    }}
                  >
                    {t.guideSearchClear}
                  </button>
                </div>
              ) : (
                <>
                  {visibleConnectCards.length > 0 && (
                    <section className="guide-search-group">
                      <div className="guide-search-group-head">
                        <span>{isZh ? "连接与别名" : "Connection & Aliases"}</span>
                        <span className="guide-search-group-count mono">{visibleConnectCards.length}</span>
                      </div>
                      {renderConnectCards(visibleConnectCards)}
                    </section>
                  )}

                  {visibleToolCards.length > 0 && (
                    <section className="guide-search-group">
                      <div className="guide-search-group-head">
                        <span>{isZh ? "独立工具套件" : "Tool Suite"}</span>
                        <span className="guide-search-group-count mono">{visibleToolCards.length}</span>
                      </div>
                      {renderToolList(visibleToolCards)}
                    </section>
                  )}

                  {visibleSyntaxRows.length > 0 && (
                    <section className="guide-search-group">
                      <div className="guide-search-group-head">
                        <span>{isZh ? "筛选查询语法" : "Query Syntax"}</span>
                        <span className="guide-search-group-count mono">{visibleSyntaxRows.length}</span>
                      </div>
                      {renderSyntaxList(visibleSyntaxRows)}
                    </section>
                  )}

                  {visibleFeatureCards.length > 0 && (
                    <section className="guide-search-group">
                      <div className="guide-search-group-head">
                        <span>{isZh ? "日志与分析" : "Logcat & Analysis"}</span>
                        <span className="guide-search-group-count mono">{visibleFeatureCards.length}</span>
                      </div>
                      {renderConnectCards(visibleFeatureCards)}
                    </section>
                  )}

                  {showScrcpySection && (
                    <section className="guide-search-group">
                      <div className="guide-search-group-head">
                        <span>{isZh ? "Android 投屏 (scrcpy)" : "Android Mirror (scrcpy)"}</span>
                      </div>
                      {renderScrcpyContent()}
                    </section>
                  )}

                  {(visibleWinIosCards.length > 0 || winIosAdvancedMatches) && (
                    <section className="guide-search-group">
                      <div className="guide-search-group-head">
                        <span>
                          {isZh ? "Windows 连接 iPhone 指南" : "Connect iPhone on Windows"}
                        </span>
                        <span className="guide-search-group-count mono">
                          {visibleWinIosCards.length + (winIosAdvancedMatches ? 1 : 0)}
                        </span>
                      </div>
                      {visibleWinIosCards.length > 0 && renderConnectCards(visibleWinIosCards)}
                      {winIosAdvancedMatches && renderWinIosAdvanced()}
                    </section>
                  )}

                  {(visibleCoreShortcuts.length > 0 || visibleBuiltInShortcuts.length > 0) && (
                    <section className="guide-search-group">
                      <div className="guide-search-group-head">
                        <span>{isZh ? "快捷键速查" : "Shortcuts"}</span>
                        <span className="guide-search-group-count mono">
                          {visibleCoreShortcuts.length + visibleBuiltInShortcuts.length}
                        </span>
                      </div>
                      {renderShortcutsContent(visibleCoreShortcuts, visibleBuiltInShortcuts)}
                    </section>
                  )}
                </>
              )
            ) : activeSection === "quickstart" ? (
              <div className="guide-pane">
                <div className="guide-pane-head">
                  <h2 className="guide-pane-title">
                    {isZh ? "快速上手" : "Quick Start"}
                  </h2>
                  <p className="guide-pane-desc">
                    {isZh
                      ? "30 秒完成设备接入、噪声过滤与核心排障工具定位。"
                      : "Connect your device, filter noise, and reach core diagnostics in 30 seconds."}
                  </p>
                </div>

                <div className="guide-quickstart" aria-label={isZh ? "快速上手步骤" : "Quick start steps"}>
                  {quickSteps.map((step) => (
                    <div key={step.num} className="guide-qs-step">
                      <div className="guide-qs-top">
                        <span className="guide-qs-num">{step.num}</span>
                        <span className="guide-qs-title">{step.title}</span>
                      </div>
                      <span className="guide-qs-desc">{step.desc}</span>
                    </div>
                  ))}
                </div>

                {renderConnectCards(connectCards)}
              </div>
            ) : activeSection === "tools" ? (
              <div className="guide-pane">
                <div className="guide-pane-head">
                  <h2 className="guide-pane-title">
                    {isZh ? "独立工具窗口套件" : "Standalone Tool Suite"}
                  </h2>
                  <p className="guide-pane-desc">
                    {isZh
                      ? "每个工具均以独立窗口运行；按 Cmd/Ctrl+W 仅关闭当前工具窗口。"
                      : "Each tool runs in its own window; press Cmd/Ctrl+W to close only that window."}
                  </p>
                </div>

                {renderToolList(toolSuiteCards)}

                <div className="guide-callout">
                  {isZh ? (
                    <>
                      <strong>为什么部分正式版 App 抓不到 HTTPS？</strong>Android 7+ 默认不信任用户证书，需使用 Debug 测试包或 Root / 模拟器。研发配置：在{" "}
                      <code className="guide-code">app/src/debug/</code> 下新增{" "}
                      <code className="guide-code">res/xml/network_security_config_debug.xml</code> 与{" "}
                      <code className="guide-code">AndroidManifest.xml</code>（仅 Debug 生效，不影响 Release 包），或在 Root / 模拟器一键安装系统 CA。
                    </>
                  ) : (
                    <>
                      <strong>Why can&apos;t some release apps be captured?</strong> Android 7+ ignores user certificates by default—use a Debug build or Root / Emulator. Developer setup: add{" "}
                      <code className="guide-code">res/xml/network_security_config_debug.xml</code> and{" "}
                      <code className="guide-code">AndroidManifest.xml</code> under{" "}
                      <code className="guide-code">app/src/debug/</code> (Debug-only, zero Release impact), or install System CA on Root / Emulators.
                    </>
                  )}
                </div>
              </div>
            ) : activeSection === "syntax" ? (
              <div className="guide-pane">
                <div className="guide-pane-head">
                  <h2 className="guide-pane-title">
                    {isZh ? "筛选查询语法" : "Query Syntax"}
                  </h2>
                  <p className="guide-pane-desc">
                    {isZh
                      ? "直接输入任意关键词即可搜日志；需要精准过滤时可用下方语法（对齐 Android Studio Logcat），点右侧「试一下」可立即体验。"
                      : "Type any keyword to search logs immediately. Use the syntax below (matching Android Studio Logcat) for precise filtering, or click Try."}
                  </p>
                </div>

                {renderSyntaxList(syntaxRows)}
              </div>
            ) : activeSection === "features" ? (
              <div className="guide-pane">
                <div className="guide-pane-head">
                  <h2 className="guide-pane-title">
                    {isZh ? "日志与分析" : "Logcat & Analysis"}
                  </h2>
                  <p className="guide-pane-desc">
                    {isZh
                      ? "围绕高频排障打磨的右键动作、结构化 JSON、崩溃还原与多窗格协作。"
                      : "Everyday workflows built around context actions, smart JSON, crash retrace, and split views."}
                  </p>
                </div>

                {renderConnectCards(featureCards)}
              </div>
            ) : activeSection === "scrcpy" ? (
              <div className="guide-pane">
                <div className="guide-pane-head">
                  <h2 className="guide-pane-title">
                    <span>{isZh ? "Android 投屏 (scrcpy)" : "Android Mirror (scrcpy)"}</span>
                    <span className="guide-badge">
                      {isZh ? "Android 专用 · 自动探测" : "Android Only · Auto-detected"}
                    </span>
                  </h2>
                  <p className="guide-pane-desc">
                    {isZh
                      ? "用于 Android 手机实时投屏（iPhone 无需安装，直接点左侧工具栏投屏按钮即可）。安装后切回应用即可启动，也可在「设置 → 工具与 ADB」手动指定路径。"
                      : "Live mirror for Android devices (iPhone needs no scrcpy—click the left-toolbar mirror button directly). Switch back after installing, or set a custom path in Settings → Tools & ADB."}
                  </p>
                </div>

                {renderScrcpyContent()}
              </div>
            ) : activeSection === "ios-windows" && iosSupported ? (
              <div className="guide-pane">
                <div className="guide-pane-head">
                  <h2 className="guide-pane-title">
                    <span>
                      {isZh
                        ? "Windows 连接 iPhone 指南"
                        : "Connect iPhone on Windows"}
                    </span>
                    <span className="guide-badge">
                      {isZh ? "无需管理员权限" : "No Admin Required"}
                    </span>
                  </h2>
                  <p className="guide-pane-desc">
                    {isZh
                      ? "只需 2–3 分钟即可在 Windows 电脑上连 iPhone 看日志、导文件，或开启截屏、录屏、投屏与剪贴板同步。"
                      : "Connect your iPhone on Windows in 2–3 minutes for logs & files, or enable screenshot, recording, mirror, and clipboard sync."}
                  </p>
                </div>

                <div
                  className="guide-quickstart"
                  aria-label={isZh ? "Windows 连接 iPhone 步骤" : "Windows iPhone setup steps"}
                >
                  {winIosSteps.map((step) => (
                    <div key={step.num} className="guide-qs-step">
                      <div className="guide-qs-top">
                        <span className="guide-qs-num">{step.num}</span>
                        <span className="guide-qs-title">{step.title}</span>
                      </div>
                      <span className="guide-qs-desc">{step.desc}</span>
                    </div>
                  ))}
                </div>

                {renderConnectCards(winIosCards)}

                {renderWinIosAdvanced()}
              </div>
            ) : (
              <div className="guide-pane">
                <div className="guide-pane-head guide-pane-head-row">
                  <div className="guide-pane-title-wrap">
                    <h2 className="guide-pane-title">
                      {isZh ? "常用快捷键" : "Keyboard Shortcuts"}
                    </h2>
                    <p className="guide-pane-desc">
                      {isZh
                        ? "核心项实时同步「设置 → 快捷键」中的自定义绑定。"
                        : "Core items reflect your live Settings → Keymap bindings."}
                    </p>
                  </div>
                  <div className="guide-shortcut-controls">
                    <div
                      className="ij-segmented"
                      role="radiogroup"
                      aria-label={isZh ? "快捷键平台" : "Shortcut platform"}
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={shortcutOs === "mac"}
                        className={`ij-segmented-btn guide-segmented-btn ${shortcutOs === "mac" ? "active" : ""}`}
                        onClick={() => setShortcutOs("mac")}
                      >
                        macOS{IS_MAC ? (isZh ? " (当前)" : " (Current)") : ""}
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={shortcutOs === "win"}
                        className={`ij-segmented-btn guide-segmented-btn ${shortcutOs === "win" ? "active" : ""}`}
                        onClick={() => setShortcutOs("win")}
                      >
                        Win / Linux{!IS_MAC ? (isZh ? " (当前)" : " (Current)") : ""}
                      </button>
                    </div>
                    {onOpenKeymapSettings && (
                      <button
                        type="button"
                        className="ij-btn guide-customize-btn"
                        onClick={onOpenKeymapSettings}
                      >
                        <Keyboard size={12} strokeWidth={1.6} aria-hidden="true" />
                        <span>{t.guideCustomizeShortcuts}</span>
                      </button>
                    )}
                  </div>
                </div>

                {renderShortcutsContent(coreShortcuts, builtInShortcuts)}
              </div>
            )}
          </div>
        </div>

        <div className="modal-footer guide-modal-footer">
          <div className="guide-footer-links">
            <button
              type="button"
              className="ij-btn"
              title={OFFICIAL_WEBSITE_URL}
              onClick={() => void openExternalUrl(OFFICIAL_WEBSITE_URL).catch(() => {})}
            >
              <Globe size={13} strokeWidth={1.6} aria-hidden="true" />
              <span>{t.guideWebsiteLink}</span>
              <ExternalLink
                size={11}
                strokeWidth={1.6}
                aria-hidden="true"
                className="guide-external-icon"
              />
            </button>
            <button
              type="button"
              className="ij-btn"
              title={GITHUB_REPO_URL}
              onClick={() => void openExternalUrl(GITHUB_REPO_URL).catch(() => {})}
            >
              <GitHubIcon size={13} />
              <span>{t.guideGithubLink}</span>
              <ExternalLink
                size={11}
                strokeWidth={1.6}
                aria-hidden="true"
                className="guide-external-icon"
              />
            </button>
            {copyToast && (
              <span className="guide-copy-toast mono">
                <Check size={11} strokeWidth={2.2} aria-hidden="true" />
                <span>{copyToast}</span>
              </span>
            )}
          </div>
          <button type="button" className="ij-btn primary" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
};
