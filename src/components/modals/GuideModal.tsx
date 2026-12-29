/**
 * @file 应用内置快速使用指南弹窗组件。
 * 采用 IntelliJ New UI 风格 Master-Detail 双栏布局：左侧 6 大主题导航，右侧宽松单栏阅读区；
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

type GuideSectionId = "quickstart" | "tools" | "syntax" | "features" | "scrcpy" | "shortcuts";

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

  const handleSelectNav = (id: GuideSectionId) => {
    setActiveSection(id);
    if (searchQuery.trim()) setSearchQuery("");
    if (contentRef.current) contentRef.current.scrollTop = 0;
  };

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
              desc: "点击 mine 别名或级别芯片过滤噪音，配合语法补全精准定位。",
            },
            {
              num: 3,
              title: "深入排障工具",
              desc: "右键日志行执行 Retrace / 折叠，或从顶栏打开网络抓包与 APK 检查器。",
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
              desc: "Click the mine alias or level chips to cut noise and pinpoint issues.",
            },
            {
              num: 3,
              title: "Inspect deeper",
              desc: "Right-click rows for Retrace/folding, or launch Network Proxy & APK Inspector.",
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
                  优先复用本机 Android SDK / <code className="guide-code">PATH</code> 的{" "}
                  <code className="guide-code">adb</code>，共享 <code className="guide-code">5037</code> 端口与 Android Studio 共存。
                </li>
                <li>
                  在 <strong>设置</strong>（<code className="guide-code">{settingsShortcutLabel}</code>）
                  <strong> → 工具与 ADB</strong> 查看生效路径；点击设备栏旁 <strong>Wi-Fi</strong> 图标配对或直连。
                </li>
              </ul>
            ) : (
              <ul className="guide-list">
                <li>
                  Reuses your local Android SDK / <code className="guide-code">PATH</code>{" "}
                  <code className="guide-code">adb</code> first on shared port{" "}
                  <code className="guide-code">5037</code>, falling back to bundled binaries.
                </li>
                <li>
                  Override in <strong>Settings</strong> (
                  <code className="guide-code">{settingsShortcutLabel}</code>)
                  <strong> → Tools &amp; ADB</strong>; use the <strong>Wi-Fi</strong> button to pair or connect.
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
              keywords:
                "ios iphone ipad usbmuxd amds apple devices ddi private stdout logger 信任 配对 脱敏",
              body: (
                <>
                  {isZh ? (
                    <ul className="guide-list">
                      <li>
                        macOS 直接复用系统 <code className="guide-code">usbmuxd</code> 并自动探测 Xcode DDI；Windows 需安装 <strong>Apple Devices</strong> 或 <strong>iTunes</strong>（AMDS，运行免提权、零 WinTun，标准用户亦可直接使用）；Linux 请启动 <code className="guide-code">usbmuxd</code> 并检查 udev 权限。非 macOS 可在 <strong>设置 → 工具 → iOS DDI 目录</strong> 指定本地 DDI。
                      </li>
                      <li>
                        实时日志与文件浏览支持 USB 和 Wi-Fi 同步；macOS 下 USB 直连支持原生 <strong>60fps MP4 录屏与实时只读投屏预览</strong>（免开发者模式、免 DDI，可选在「设置 → 媒体与备份」开启音频采集）；Windows / Linux 下 USB 直连且广播 <code className="guide-code">displayservice</code> 的设备（如 iOS 26/27+）支持免提权 CoreDevice <strong>HEVC MP4 录屏与 WebCodecs 只读投屏预览</strong>（需开发者模式 + DDI）；截屏在 macOS 遇未开开发者模式或缺少 DDI 时自动回退 CoreMediaIO 抓帧（有活跃 <code className="guide-code">stdout</code> 捕获且已授相机权限时免抢占隧道）；双向剪贴板及强停/重启应用需使用 <strong>USB 数据线</strong>（首次个性化签名需直连 <code className="guide-code">gs.apple.com</code>）。
                      </li>
                      <li>
                        出现 <code className="guide-code">&lt;private&gt;</code> 脱敏时：① 在 Swift <code className="guide-code">Logger</code> / <code className="guide-code">os_log</code> 标记 <code className="guide-code">privacy: .public</code> 或 <code className="guide-code">%&#123;public&#125;@</code>；② 使用右键「重启应用（捕获 stdout）」获取 <code className="guide-code">print()</code> 明文；③ 通过设备文件浏览器 <code className="guide-code">/Apps/&lt;Bundle ID&gt;</code> 直接查看沙盒日志文件。
                      </li>
                    </ul>
                  ) : (
                    <ul className="guide-list">
                      <li>
                        macOS reuses native <code className="guide-code">usbmuxd</code> and auto-detects Xcode DDIs; Windows needs <strong>Apple Devices</strong> or <strong>iTunes</strong> (AMDS, no elevation, no WinTun, works for standard users when installed); Linux requires running <code className="guide-code">usbmuxd</code> with udev access. On Windows/Linux, set <strong>Settings → Tools → iOS DDI Directory</strong> if needed.
                      </li>
                      <li>
                        Live logs and File Explorer work over USB and Wi-Fi sync; on macOS, USB-connected devices also support native <strong>60fps MP4 recording &amp; live read-only screen preview</strong> (no Developer Mode or DDI required; optional audio capture under <strong>Settings → Media &amp; Backup</strong>); on Windows/Linux, USB devices exposing <code className="guide-code">displayservice</code> (e.g. iOS 26/27+) support driverless CoreDevice <strong>HEVC MP4 recording &amp; WebCodecs read-only screen preview</strong> (requires Developer Mode + DDI); screenshots fall back to CoreMediaIO on macOS when Developer Mode/DDI is unavailable (and reuse it while <code className="guide-code">stdout</code> capture is active if Camera permission is already granted); clipboard sync and force-stop/restart require a <strong>USB cable</strong> (initial DDI personalization requires direct access to <code className="guide-code">gs.apple.com</code>).
                      </li>
                      <li>
                        When seeing <code className="guide-code">&lt;private&gt;</code> redactions: (1) mark debug values with <code className="guide-code">privacy: .public</code> / <code className="guide-code">%&#123;public&#125;@</code>; (2) use context menu <strong>Restart App (Capture stdout)</strong> for plain <code className="guide-code">print()</code> output; (3) open sandbox log files under <code className="guide-code">/Apps/&lt;Bundle ID&gt;</code> in Device Explorer.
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
              id: "ios-windows",
              title: isZh
                ? "Windows 免管理员配置 iOS 指南（零基础可用）"
                : "Windows Setup for iOS (No Admin · Zero-Env Guide)",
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
                "windows ios amds apple devices itunes 27015 winget msstore store ddi pymobiledevice3 python pip venv cryptex usbmuxd hevc script 管理员 驱动 代理 最小化 开发者模式 录屏 投屏 微软商店 脚本 体检",
              body: (
                <>
                  <div className="guide-callout guide-win-script-callout">
                    <div className="guide-win-script-copy">
                      {isZh ? (
                        <>
                          <strong>推荐（零环境一键配置）：</strong>导出明文自引导 <code className="guide-code">.cmd</code> 脚本后<strong>直接双击运行</strong>，全程免管理员权限（0 UAC）、不改 PowerShell 执行策略；内置交互菜单可一键完成 7 项环境体检、安装 Apple 设备（无 <code className="guide-code">winget</code> 自动跳转微软商店）、安装用户级 Python 3.12 隔离虚拟环境与 <code className="guide-code">pymobiledevice3</code>、透传公司系统代理并挂载 DDI（也可在 macOS / Linux 上导出发给 Windows 同事）。
                        </>
                      ) : (
                        <>
                          <strong>Recommended (zero-env 1-click setup):</strong> Export the plaintext self-bootstrapping <code className="guide-code">.cmd</code> script and <strong>double-click to run</strong>—zero admin privileges (0 UAC) and no PowerShell execution-policy changes required. Includes an interactive menu for the 7-point health check, Apple Devices install (falls back to Microsoft Store when <code className="guide-code">winget</code> is absent), user-level Python 3.12 isolated venv with <code className="guide-code">pymobiledevice3</code>, corporate proxy passthrough, and DDI auto-mount (you can also export it on macOS/Linux to share with Windows teammates).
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
                  {isZh ? (
                    <ul className="guide-list">
                      <li>
                        <strong>第 1 步 · 安装并激活 Apple USB 通信（免管理员）：</strong>按 <code className="guide-code">Win + X</code> 打开「终端 / PowerShell」，执行下方命令 1 安装 <strong>Apple 设备（Apple Devices）</strong>（若无 <code className="guide-code">winget</code> 或商店源受限，执行命令 2 直接打开微软商店点「获取」；<strong>请勿与旧版桌面 iTunes 同时混装</strong>）。安装后<strong>打开「Apple 设备」并最小化保持后台运行（切勿关闭窗口）</strong>。首次插线需等待 Windows Update 自动安装 Apple USB 驱动（约 10–60 秒），解锁 iPhone 点击「信任」，再执行命令 3 确认输出包含 <strong><code className="guide-code">TcpTestSucceeded : True</code></strong>。
                      </li>
                      <li>
                        <strong>第 2 步 · 能力边界（零 WinTun、免提权）：</strong>实时日志、一键信任配对、文件浏览器（<code className="guide-code">/CrashReports</code>、<code className="guide-code">/Apps</code>、<code className="guide-code">/Media</code>、二进制 <code className="guide-code">.plist</code> 预览与 SQLite 只读查看）在 USB 与 Wi-Fi 下开箱即用；截屏、双向剪贴板、强停/重启应用捕获 <code className="guide-code">stdout</code>，以及免驱动 <strong>HEVC MP4 录屏 / WebCodecs 只读投屏预览</strong>（需设备广播 <code className="guide-code">displayservice</code>，如 iOS 26/27+）需 <strong>USB + 开发者模式 + DDI</strong>（支持 <strong>iOS 17.4+</strong> 及 <strong>iOS ≤16</strong> 截屏；iOS 17.0–17.3 强制需管理员内核隧道，暂不支持；Windows 投屏预览需系统具备 HEVC 视频扩展，但 MP4 录屏不依赖解码器）。
                      </li>
                      <li>
                        <strong>第 3 步 · iPhone 开启「开发者模式」：</strong>该开关在 iPhone「设置 → 隐私与安全性」下<strong>默认隐藏</strong>。请先在 Logcat Studio 触发一次截屏/控制（或通过一键脚本菜单 <code className="guide-code">[4]</code> / <code className="guide-code">python -m pymobiledevice3 amfi reveal-developer-mode</code>）令开关显现，开启后按提示<strong>重启手机并在重启后二次确认</strong>。
                      </li>
                      <li>
                        <strong>第 4 步 · 准备或挂载 DDI（二选一）：</strong>① <strong>离线拷贝（推荐内网/隔离机）：</strong>从 Mac 拷贝 Xcode DDI 到 <code className="guide-code">%LOCALAPPDATA%\LogcatStudio\ios-ddi</code>（或在 <strong>设置 → 工具 → iOS DDI 目录</strong> 指定）；② <strong>纯 Windows / 公司代理：</strong>推荐使用上方一键脚本（自动规避 <code className="guide-code">WindowsApps</code> 假 <code className="guide-code">python</code> 别名与 <code className="guide-code">Scripts</code> 未入 <code className="guide-code">PATH</code> 问题），或手动安装 <strong>Python 3.12（用户级）</strong> 后执行 <code className="guide-code">python -m pip install --user -U pymobiledevice3</code> 再运行命令 4（需可访问 GitHub 与 <code className="guide-code">gs.apple.com</code>，支持 <code className="guide-code">$env:HTTPS_PROXY</code>，缓存至 <code className="guide-code">%USERPROFILE%\.pymobiledevice3</code> 并被 Logcat Studio 自动复用；注：Logcat Studio 内置 TSS 挂载需直连 <code className="guide-code">http://gs.apple.com</code>，不走系统代理）。
                      </li>
                      <li>
                        <strong>日常与企业策略注意：</strong>彻底关闭「Apple 设备」窗口会断开 <code className="guide-code">27015</code>；iPhone 重启后 DDI 会卸载，重跑脚本菜单 <code className="guide-code">[4]</code> 或在 Logcat Studio 触发自动挂载即可。若公司组策略禁用微软商店或驱动更新，联系 IT 一次性安装 Apple Devices 或 AMDS 驱动；跨机器发送 <code className="guide-code">.cmd</code> 如遇 SmartScreen 提示，点「更多信息 → 仍要运行」。
                      </li>
                    </ul>
                  ) : (
                    <ul className="guide-list">
                      <li>
                        <strong>Step 1 · Install &amp; activate Apple USB transport (no admin):</strong> Press <code className="guide-code">Win + X</code> to open Terminal / PowerShell and run command 1 below to install <strong>Apple Devices</strong> (if <code className="guide-code">winget</code> is missing or the <code className="guide-code">msstore</code> source is blocked, run command 2 to open Microsoft Store and click <strong>Get</strong>; <strong>avoid mixing with legacy desktop iTunes</strong>). After installing, <strong>open Apple Devices and keep it minimized in the background (do not close it)</strong>. Wait 10–60s on first plug-in for Windows Update to install the Apple USB driver, unlock your iPhone and tap <strong>Trust</strong>, then run command 3 and verify <strong><code className="guide-code">TcpTestSucceeded : True</code></strong>.
                      </li>
                      <li>
                        <strong>Step 2 · Capability scope (zero WinTun, no elevation):</strong> Live logs, 1-click pairing, and File Explorer (<code className="guide-code">/CrashReports</code>, <code className="guide-code">/Apps</code>, <code className="guide-code">/Media</code>, binary <code className="guide-code">.plist</code> preview, read-only SQLite) work out of the box over USB and Wi-Fi. Screenshot, clipboard sync, force-stop/restart with <code className="guide-code">stdout</code> capture, plus driverless <strong>HEVC MP4 recording &amp; WebCodecs read-only screen preview</strong> (requires device <code className="guide-code">displayservice</code>, e.g. iOS 26/27+) require <strong>USB + Developer Mode + DDI</strong> (<strong>iOS 17.4+</strong> or <strong>iOS ≤16</strong> screenshot; iOS 17.0–17.3 requires an admin kernel tunnel and is unsupported; live preview needs the HEVC Video Extension in WebView2, while MP4 recording works without a decoder).
                      </li>
                      <li>
                        <strong>Step 3 · Enable Developer Mode on iPhone:</strong> The toggle under <strong>Settings → Privacy &amp; Security → Developer Mode</strong> is <strong>hidden by default</strong>. Trigger a screenshot/control action in Logcat Studio once (or run menu option <code className="guide-code">[4]</code> in the setup script / <code className="guide-code">python -m pymobiledevice3 amfi reveal-developer-mode</code>) to reveal it, enable it, <strong>reboot the iPhone, and confirm after reboot</strong>.
                      </li>
                      <li>
                        <strong>Step 4 · Provide or mount DDI (pick one):</strong> (1) <strong>Offline copy (best for isolated networks):</strong> copy Xcode DDIs from a Mac into <code className="guide-code">%LOCALAPPDATA%\LogcatStudio\ios-ddi</code> (or pick any folder in <strong>Settings → Tools → iOS DDI Directory</strong>); (2) <strong>Windows-only / corporate proxy:</strong> use the 1-click script above (avoids the <code className="guide-code">WindowsApps</code> fake <code className="guide-code">python</code> alias and missing <code className="guide-code">Scripts</code> <code className="guide-code">PATH</code>), or install user-level <strong>Python 3.12</strong>, run <code className="guide-code">python -m pip install --user -U pymobiledevice3</code>, and run command 4 below (requires GitHub + <code className="guide-code">gs.apple.com</code>, honors <code className="guide-code">$env:HTTPS_PROXY</code>, caches into <code className="guide-code">%USERPROFILE%\.pymobiledevice3</code> for automatic reuse; note: built-in <code className="guide-code">idevice</code> TSS calls <code className="guide-code">http://gs.apple.com</code> directly without system proxy).
                      </li>
                      <li>
                        <strong>Daily &amp; enterprise policy tips:</strong> Closing Apple Devices stops <code className="guide-code">27015</code>. Rebooting the iPhone unmounts the DDI—rerun script option <code className="guide-code">[4]</code> or trigger auto-mount in Logcat Studio. If Group Policy blocks Microsoft Store or driver updates, ask IT for a one-time Apple Devices or AMDS install. If SmartScreen warns on a shared <code className="guide-code">.cmd</code>, choose <strong>More info → Run anyway</strong>.
                      </li>
                    </ul>
                  )}
                  <div className="guide-cmd-grid is-single" style={{ marginTop: 8 }}>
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
                      osLabel={isZh ? "2. 无 winget 兜底：打开微软商店" : "2. Fallback without winget: Open Microsoft Store"}
                      command="start ms-windows-store://pdp/?ProductId=9NP83LWLPZ9K"
                      copyLabel={t.guideCopyCmd}
                      copiedLabel={t.guideCopiedCmd}
                      ariaLabel={t.guideCopyCmdAria(
                        "start ms-windows-store://pdp/?ProductId=9NP83LWLPZ9K"
                      )}
                      onCopied={announceCopied}
                    />
                    <CopyableCommand
                      osLabel={isZh ? "3. 验证 27015 端口（需 TcpTestSucceeded : True）" : "3. Check Port 27015 (expect TcpTestSucceeded : True)"}
                      command="Test-NetConnection -ComputerName 127.0.0.1 -Port 27015"
                      copyLabel={t.guideCopyCmd}
                      copiedLabel={t.guideCopiedCmd}
                      ariaLabel={t.guideCopyCmdAria(
                        "Test-NetConnection -ComputerName 127.0.0.1 -Port 27015"
                      )}
                      onCopied={announceCopied}
                    />
                    <CopyableCommand
                      osLabel={isZh ? "4. 手动挂载 DDI（已装 Python 3.12 + pymobiledevice3）" : "4. Mount DDI (requires Python 3.12 + pymobiledevice3)"}
                      command="python -m pymobiledevice3 mounter auto-mount"
                      copyLabel={t.guideCopyCmd}
                      copiedLabel={t.guideCopiedCmd}
                      ariaLabel={t.guideCopyCmdAria("python -m pymobiledevice3 mounter auto-mount")}
                      onCopied={announceCopied}
                    />
                  </div>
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
                  </div>
                </>
              ),
            },
          ]
        : []),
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
    ],
    [
      isZh,
      iosSupported,
      settingsShortcutLabel,
      onOpenSettingsSection,
      onOpenAliases,
      announceCopied,
      handleExportWindowsIosScript,
      t,
    ]
  );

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
                支持 USB <code className="guide-code">adb reverse</code>（停止/退出自动还原代理不断网）、Wi-Fi LAN 与上游代理；一键推送用户 CA 或 Root 系统 CA 覆盖。
              </>,
              <>
                内置 Map Local / Remote、编辑重放、请求/响应断点、弱网限速丢包、HAR 1.2 导出及一键关联 Logcat (±2s)。
              </>,
            ]
          : [
              <>
                USB <code className="guide-code">adb reverse</code> (auto-restores device proxy on stop/exit), Wi-Fi LAN, and upstream chaining with 1-click User CA or Root System CA overlay.
              </>,
              <>
                Includes Map Local / Remote, Edit &amp; Replay, request/response breakpoints, weak-network throttling, HAR 1.2 export, and View in Logcat (±2s).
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
                纯 Rust 包体分析：体积占比、Native <code className="guide-code">.so</code> 16 KB 对齐检查与依赖归因、ARSC 资源浏览、Manifest 清单、DEX 64K、重复文件与双 APK 对比。
              </>,
              <>
                支持 DEX 符号检索、四态 R8 <code className="guide-code">mapping.txt</code> 诊断与按需整包 <code className="guide-code">jadx</code> 反编译导出。
              </>,
            ]
          : [
              <>
                Pure-Rust analyzer: size breakdown, Native <code className="guide-code">.so</code> 16 KB alignment &amp; origin attribution, ARSC explorer, Manifest lists, DEX 64K, duplicates &amp; dual-APK diff.
              </>,
              <>
                DEX symbol search, 4-state R8 <code className="guide-code">mapping.txt</code> diagnostics, and on-demand <code className="guide-code">jadx</code> export.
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
                SQLite 只读快照自动重放 <code className="guide-code">-wal</code>，支持 12s 超时保护只读 SQL（<code className="guide-code">Cmd/Ctrl+Enter</code>）与 CSV/JSON 导出。
              </>,
              <>
                SharedPreferences XML 与 DataStore 写入前强停应用并做三方合并校验，加密文件保持只读保护。
              </>,
            ]
          : [
              <>
                Read-only SQLite snapshots replay <code className="guide-code">-wal</code> with 12s-guarded SQL (<code className="guide-code">Cmd/Ctrl+Enter</code>) and CSV/JSON export.
              </>,
              <>
                SharedPreferences XML &amp; DataStore force-stop before 3-way-merge atomic writes; encrypted entries stay read-only.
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
                右侧停靠式文件浏览器：虚拟化 TreeTable、<code className="guide-code">Cmd/Ctrl+L</code> 跳转、<code className="guide-code">F2</code> 重命名与多用户 <code className="guide-code">run-as</code> 沙盒直开日志。
              </>,
              <>
                ADB 工具箱：应用管理与拖入装 APK（支持 <code className="guide-code">-t</code>）、设备调试开关、HTTP 代理同步、DeepLink 推送及后台 Bugreport 采集。
              </>,
            ]
          : [
              <>
                Docked Explorer: virtualized TreeTable, <code className="guide-code">Cmd/Ctrl+L</code> jump, <code className="guide-code">F2</code> rename, and multi-user <code className="guide-code">run-as</code> log preview.
              </>,
              <>
                ADB Tools: App Manager with drop-to-install APK (<code className="guide-code">-t</code>), Device Debug toggles, HTTP Proxy sync, DeepLinks &amp; background Bugreport capture.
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
                纯 Rust 原生实现 <code className="guide-code">secp256k1</code> ECDH + 16 轮 TEA 与 <code className="guide-code">zlib</code>/<code className="guide-code">zstd</code> 流式解密，支持崩溃尾块挽救与批量目录模式。
              </>,
              <>
                私钥档案使用本机 Vault v2 AEAD 加密保存，绝不上传；可直接拖入 <code className="guide-code">.xlog</code> 解密并一键在主窗口打开。
              </>,
            ]
          : [
              <>
                Pure-Rust <code className="guide-code">secp256k1</code> ECDH + 16-round TEA and <code className="guide-code">zlib</code>/<code className="guide-code">zstd</code> streaming decryptor with crash-tail recovery and batch folder mode.
              </>,
              <>
                Key profiles stay encrypted locally with Vault v2 AEAD; drag <code className="guide-code">.xlog</code> files in to decrypt and open directly.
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
        title: isZh ? "崩溃 / ANR 与 R8 堆栈还原" : "Crash / ANR & R8 Retrace",
        icon: <Bug size={13} strokeWidth={1.6} className="guide-card-icon" aria-hidden="true" />,
        keywords: "crash anr native tombstone mapping retrace source 崩溃 堆栈 源码 映射 还原",
        body: isZh ? (
          <ul className="guide-list">
            <li>底部面板自动归类去重 Java / Native Crash 与 ANR，支持划选复制。</li>
            <li>加载 <code className="guide-code">mapping.txt</code> 后，点击蓝色栈帧 <code className="guide-code">(File.kt:42)</code> 跳转源码。</li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>Bottom drawer groups and deduplicates Java/Native Crashes and ANRs.</li>
            <li>After loading <code className="guide-code">mapping.txt</code>, click blue <code className="guide-code">(File.kt:42)</code> links to open source.</li>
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
            <li><code className="guide-code">{splitShortcutLabel}</code> 递归分屏与时间轴同步，支持 <code className="guide-code">+Δt</code>、书签导出 <code className="guide-code">.md</code>、截屏与录屏。</li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>APK-free <strong>Device ↔ PC clipboard sync</strong> (enable <em>USB debugging (Security settings)</em> on Xiaomi/OPPO).</li>
            <li>Split via <code className="guide-code">{splitShortcutLabel}</code> with timeline sync, <code className="guide-code">+Δt</code>, Markdown bookmarks, screenshot &amp; MP4 record.</li>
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
      label: isZh ? "scrcpy 投屏" : "scrcpy Mirror",
      icon: <MonitorSmartphone size={14} strokeWidth={1.6} aria-hidden="true" />,
    },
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
                        <span>{isZh ? "scrcpy 投屏" : "scrcpy Mirror"}</span>
                      </div>
                      {renderScrcpyContent()}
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
                      <strong>抓包版本提示：</strong>非 Debug 正式包在免 Root 设备上最高仅支持{" "}
                      <code className="guide-code">Android 6.0 (API 23)</code>；Android 7–16+ 免 Root 抓包请在{" "}
                      <code className="guide-code">app/src/debug/</code> 目录下新增{" "}
                      <code className="guide-code">res/xml/network_security_config_debug.xml</code> 与{" "}
                      <code className="guide-code">AndroidManifest.xml</code>（仅 Debug 生效，不影响 Release 包），或在 Root / 模拟器一键安装系统 CA。
                    </>
                  ) : (
                    <>
                      <strong>Capture Tip:</strong> Non-debug release apps without root only support up to{" "}
                      <code className="guide-code">Android 6.0 (API 23)</code>. For non-root capture on Android 7–16+, add{" "}
                      <code className="guide-code">res/xml/network_security_config_debug.xml</code> and{" "}
                      <code className="guide-code">AndroidManifest.xml</code> under{" "}
                      <code className="guide-code">app/src/debug/</code> (Debug-only, zero Release impact), or use 1-click System CA on Root / Emulators.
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
                      ? "对齐 Android Studio Logcat 过滤语法，支持一键填入当前窗格「试一下」或复制表达式。"
                      : "Matches Android Studio Logcat query syntax. Click Try to apply directly to the active pane or copy."}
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
                    <span>{isZh ? "scrcpy 实时投屏" : "scrcpy Screen Mirror"}</span>
                    <span className="guide-badge">
                      {isZh ? "自动探测 · 不随包捆绑" : "Auto-detected · Not bundled"}
                    </span>
                  </h2>
                  <p className="guide-pane-desc">
                    {isZh
                      ? "安装后切回应用即可在左侧工具栏（截屏 / 录屏旁）直接启动，并自动复用当前 adb。"
                      : "Switch back after installing to launch scrcpy from the left toolbar using your active adb."}
                  </p>
                </div>

                {renderScrcpyContent()}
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
