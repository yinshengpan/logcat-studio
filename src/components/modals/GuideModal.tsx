/**
 * @file 应用内置快速使用指南弹窗组件。
 * 采用分层卡片排版展示 30 秒上手引导、设备连接与别名、可交互筛选语法（支持一键「试一下」与复制）、
 * 核心功能、scrcpy 投屏安装与快捷键速查（含内置固定键），并提供吸顶目录与弹窗内即时搜索。
 */
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { openExternalUrl } from "../../api/tauri";
import {
  ArrowRight,
  BookOpen,
  Braces,
  Bug,
  Check,
  Clipboard,
  Copy,
  Database,
  ExternalLink,
  Filter,
  Globe,
  KeyRound,
  Keyboard,
  MonitorSmartphone,
  PackageSearch,
  Play,
  Radio,
  Search,
  Wrench,
  X,
} from "lucide-react";
import type { ShortcutActionId } from "../../types";
import { I18nMessages } from "../../i18n";
import { copyText } from "../../utils/clipboard";
import { DEFAULT_KEYMAP, formatShortcutCaps } from "../../utils/keymap";
import { IS_MAC, IS_WINDOWS } from "../../utils/platform";
import { GITHUB_REPO_URL, OFFICIAL_WEBSITE_URL } from "../../utils/updateCheck";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { GitHubIcon } from "../Icons";
import type { SettingsSectionId } from "./SettingsModal";

export type GuideToolWindowId = "proxy" | "apk" | "storage" | "adb" | "xlog";

type TocSectionId = "connect" | "syntax" | "features" | "tools" | "scrcpy" | "shortcuts";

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
  tag?: string;
  icon: React.ReactNode;
  keywords: string;
  body: React.ReactNode;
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
 * 使用指南与快捷键速查弹窗组件。
 */
export const GuideModal: React.FC<GuideModalProps> = ({
  t,
  lang,
  keymap = DEFAULT_KEYMAP,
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
  const bodyRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const sectionRefs = useRef<Partial<Record<TocSectionId, HTMLElement | null>>>({});
  const [shortcutOs, setShortcutOs] = useState<"mac" | "win">(() => (IS_MAC ? "mac" : "win"));
  const [activeToc, setActiveToc] = useState<TocSectionId>("connect");
  const [isScrolled, setIsScrolled] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const searchQueryRef = useRef("");
  searchQueryRef.current = searchQuery;
  const [copyToast, setCopyToast] = useState("");
  const toastTimerRef = useRef<number | null>(null);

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
    if (
      (e.metaKey || e.ctrlKey) &&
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

  const announceCopied = useCallback(
    (text: string) => {
      const compact = text.length > 36 ? `${text.slice(0, 36)}…` : text;
      setCopyToast(`${t.guideCopiedCmd}: ${compact}`);
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => setCopyToast(""), 1800);
    },
    [t]
  );

  const tocItems: { id: TocSectionId; label: string }[] = isZh
    ? [
        { id: "connect", label: "连接与别名" },
        { id: "syntax", label: "筛选语法" },
        { id: "features", label: "日志与分析" },
        { id: "tools", label: "工具窗口" },
        { id: "scrcpy", label: "scrcpy 投屏" },
        { id: "shortcuts", label: "快捷键" },
      ]
    : [
        { id: "connect", label: "Connection" },
        { id: "syntax", label: "Query Syntax" },
        { id: "features", label: "Logcat" },
        { id: "tools", label: "Tool Suite" },
        { id: "scrcpy", label: "scrcpy" },
        { id: "shortcuts", label: "Shortcuts" },
      ];

  const handleJumpSection = (id: TocSectionId) => {
    setActiveToc(id);
    if (searchQuery.trim()) {
      setSearchQuery("");
      window.requestAnimationFrame(() => {
        sectionRefs.current[id]?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      return;
    }
    sectionRefs.current[id]?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleBodyScroll = () => {
    const container = bodyRef.current;
    if (!container) return;
    setIsScrolled(container.scrollTop > 4);
    if (searchQuery.trim()) return;
    // 滚动触底时直接高亮最后一项（防止末尾分节高度小于视口导致无法跨过顶部阈值）
    if (
      container.scrollTop + container.clientHeight >= container.scrollHeight - 4 &&
      tocItems.length > 0
    ) {
      const lastId = tocItems[tocItems.length - 1].id;
      setActiveToc((prev) => (prev === lastId ? prev : lastId));
      return;
    }
    const threshold = container.getBoundingClientRect().top + 48;
    let current: TocSectionId = "connect";
    for (const item of tocItems) {
      const el = sectionRefs.current[item.id];
      if (el && el.getBoundingClientRect().top <= threshold) {
        current = item.id;
      }
    }
    setActiveToc((prev) => (prev === current ? prev : current));
  };

  const settingsShortcutLabel = formatLiveShortcut(keymap.openSettings, t.keymapUnassigned);
  const splitShortcutLabel = formatLiveShortcut(keymap.splitRight, t.keymapUnassigned);

  const q = searchQuery.trim().toLowerCase();
  const matchesQuery = useCallback((text: string) => !q || text.toLowerCase().includes(q), [q]);

  // 第 1 节卡片
  const connectCards: GuideCardEntry[] = useMemo(
    () => [
      {
        id: "adb",
        title: isZh ? "ADB 与无线连接" : "ADB & Wireless Connection",
        icon: null,
        keywords: "adb sdk path 5037 wifi pair connect wireless 无线 配对 端口",
        body: (
          <>
            {isZh ? (
              <ul className="guide-list">
                <li>
                  优先复用本机 Android SDK / <code className="guide-code">PATH</code> 中的{" "}
                  <code className="guide-code">adb</code>，未探测到时自动回退内置版本（共享{" "}
                  <code className="guide-code">5037</code> 端口）。
                </li>
                <li>
                  在 <strong>设置</strong>（<code className="guide-code">{settingsShortcutLabel}</code>）
                  <strong> → 工具与 ADB</strong> 指定路径并查看生效来源；点击设备栏旁 <strong>Wi-Fi 图标</strong> 配对或直连。
                </li>
              </ul>
            ) : (
              <ul className="guide-list">
                <li>
                  Auto-detects system Android SDK / <code className="guide-code">PATH</code>{" "}
                  <code className="guide-code">adb</code> and falls back to the bundled binary
                  (shares port <code className="guide-code">5037</code>).
                </li>
                <li>
                  Override under <strong>Settings</strong> (
                  <code className="guide-code">{settingsShortcutLabel}</code>)
                  <strong> → Tools &amp; ADB</strong>; click the <strong>Wi-Fi icon</strong> for{" "}
                  <code className="guide-code">adb pair</code> / <code className="guide-code">connect</code>.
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
        icon: null,
        keywords: "alias mine package applicationId wildcard 别名 包名 前台 互斥 通配符",
        body: (
          <>
            {isZh ? (
              <ul className="guide-list">
                <li>
                  预置 <code className="guide-code">mine</code>，配置<strong>源码根目录</strong>后自动识别{" "}
                  <code className="guide-code">applicationId</code>；支持绑定多包名或通配符（如{" "}
                  <code className="guide-code">com.example.*</code>）。
                </li>
                <li>
                  点击别名芯片或<strong>前台应用</strong>按钮会互斥替换旧正向{" "}
                  <code className="guide-code">package:</code> 条件，同时保留其余筛选条件。
                </li>
              </ul>
            ) : (
              <ul className="guide-list">
                <li>
                  Built-in <code className="guide-code">mine</code> detects{" "}
                  <code className="guide-code">applicationId</code>s once <strong>Source Root</strong> is set;
                  supports multiple packages and wildcards (<code className="guide-code">com.example.*</code>).
                </li>
                <li>
                  Clicking an alias chip or <strong>foreground app</strong> replaces the previous positive{" "}
                  <code className="guide-code">package:</code> filter while keeping other conditions.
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
    [isZh, settingsShortcutLabel, onOpenSettingsSection, onOpenAliases, t]
  );

  // 第 2 节语法速查行
  const syntaxRows: SyntaxRow[] = useMemo(
    () =>
      isZh
        ? [
            { display: "package:mine / tag:OkHttp", copyValue: "package:mine", desc: "按包名别名或 Tag 包含匹配" },
            { display: "tag=:MainActivity", copyValue: "tag=:MainActivity", desc: "= 精确匹配字段内容" },
            { display: "tag~:^Http.*  或  /regex/", copyValue: "tag~:^Http.*", desc: "~ 或 /.../ 正则表达式匹配" },
            { display: "-tag:Chatty  /  -package:com.android.systemui", copyValue: "-tag:Chatty", desc: "- 前缀取反排除指定条件" },
            { display: "level:warn  /  level=:error", copyValue: "level:warn", desc: "匹配该级别及以上；=: 仅匹配精确级别" },
            { display: "age:5m  /  from:12:00:00  to:12:05:00", copyValue: "age:5m", desc: "按相对时间或起止时间区间筛选" },
            { display: "is:crash / is:stacktrace / is:firebase", copyValue: "is:crash", desc: "匹配崩溃、堆栈或 Firebase 日志" },
            { display: "pid:1234  /  tid:5", copyValue: "pid:1234", desc: "按进程 ID / 线程 ID 精确筛选" },
            { display: "buffer:crash  /  buf:main", copyValue: "buffer:crash", desc: "按日志缓冲区筛选：main / system / crash / events / radio" },
            { display: 'name:"支付链路"  (tag:Pay | level:error)', copyValue: 'name:"支付链路" (tag:Pay | level:error)', desc: "自定义筛选名 + & / | / () 逻辑组合" },
          ]
        : [
            { display: "package:mine / tag:OkHttp", copyValue: "package:mine", desc: "Substring match on package alias or tag" },
            { display: "tag=:MainActivity", copyValue: "tag=:MainActivity", desc: "= Exact match on field" },
            { display: "tag~:^Http.*  or  /regex/", copyValue: "tag~:^Http.*", desc: "~ or /.../ Regular expression match" },
            { display: "-tag:Chatty  /  -package:com.android.systemui", copyValue: "-tag:Chatty", desc: "- Negation to exclude matching logs" },
            { display: "level:warn  /  level=:error", copyValue: "level:warn", desc: "Minimum severity level; =: for exact level" },
            { display: "age:5m  /  from:12:00:00  to:12:05:00", copyValue: "age:5m", desc: "Filter by relative window or time range" },
            { display: "is:crash / is:stacktrace / is:firebase", copyValue: "is:crash", desc: "Match crashes, stacktraces, or Firebase logs" },
            { display: "pid:1234  /  tid:5", copyValue: "pid:1234", desc: "Exact process ID / thread ID match" },
            { display: "buffer:crash  /  buf:main", copyValue: "buffer:crash", desc: "Filter by log buffer: main / system / crash / events / radio" },
            { display: 'name:"Pay Flow"  (tag:Pay | level:error)', copyValue: 'name:"Pay Flow" (tag:Pay | level:error)', desc: "Display name + &, |, () boolean logic" },
          ],
    [isZh]
  );

  // 第 3 节功能卡片
  const featureCards: GuideCardEntry[] = useMemo(
    () => [
      {
        id: "context",
        title: isZh ? "右键筛选与筛选历史" : "Context Menu & History",
        icon: <Filter size={13} strokeWidth={1.6} className="guide-card-icon" aria-hidden="true" />,
        keywords: "right click context menu pid tag fold retrace history star 右键 折叠 历史 收藏 强停",
        body: isZh ? (
          <ul className="guide-list">
            <li>右键日志行快捷按 PID / Tag / 包名 / 时间区间筛选、屏蔽、折叠与 <strong>R8 Retrace</strong>。</li>
            <li>筛选栏保留最近 <strong>20 条</strong>去重历史，点击星标永久置顶收藏。</li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>Right-click any row to filter by PID/Tag/Package/time, fold tags, stop/restart, or run <strong>R8 Retrace</strong>.</li>
            <li>Keeps the latest <strong>20 deduplicated</strong> queries; starred items stay pinned permanently.</li>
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
            <li>自动识别结构化与分片 JSON，<code className="guide-code">{"{JSON}"}</code> 固定在行首且不污染复制；详情抽屉自动拼装全文。</li>
            <li>上滑或暂停时，点击右下角悬浮 <strong>回到底部</strong> 胶囊直达最新日志。</li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>Detects structured and chunked JSON with row-start <code className="guide-code">{"{JSON}"}</code> badges that stay out of copy selection.</li>
            <li>While scrolled up or paused, click the floating <strong>Latest</strong> pill to return to live logs.</li>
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
            <li>底部面板自动归类去重 Java / Native Crash 与 ANR，支持划选堆栈复制。</li>
            <li>在左栏 <strong>Mapping</strong> 或状态栏切换 <code className="guide-code">mapping.txt</code>；点击蓝色 <code className="guide-code">(File.kt:42)</code> 跳转源码。</li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>Bottom panel groups and deduplicates Java/Native Crashes and ANRs with selectable stacks.</li>
            <li>Switch <code className="guide-code">mapping.txt</code> from the left toolbar or status bar; click blue <code className="guide-code">(File.kt:42)</code> frames to open source.</li>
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
            <li>左栏一键<strong>双向同步设备剪贴板</strong>（免 APK）；小米/OPPO 若被拦请开启「USB 调试（安全设置）」。</li>
            <li><code className="guide-code">{splitShortcutLabel}</code> 递归分屏与<strong>时间轴同步</strong>；视图选项可开行级 <code className="guide-code">+Δt</code>；书签支持导出 <code className="guide-code">.md</code>，含截屏与 MP4 录屏。</li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>1-click <strong>Device ↔ PC clipboard sync</strong> (no helper APK); enable <em>USB debugging (Security settings)</em> on Xiaomi/OPPO if blocked.</li>
            <li>Split via <code className="guide-code">{splitShortcutLabel}</code> with <strong>Sync Time</strong>; toggle row <code className="guide-code">+Δt</code> in Modify Views; export bookmarks to <code className="guide-code">.md</code>, plus Screenshot &amp; MP4 Record.</li>
          </ul>
        ),
      },
    ],
    [isZh, splitShortcutLabel]
  );

  // 第 4 节独立工具窗口套件卡片（支持从指南内直达）
  const toolSuiteCards: GuideCardEntry[] = useMemo(
    () => [
      {
        id: "tool-proxy",
        title: isZh ? "网络抓包（HTTP / HTTPS / WS / SSE）" : "Network Proxy (HTTP/HTTPS/WS/SSE)",
        tag: "MITM · Breakpoints",
        icon: <Radio size={13} strokeWidth={1.6} className="guide-card-icon" aria-hidden="true" />,
        keywords:
          "proxy network capture http https mitm websocket sse ca cert certificate ssl pinning map local remote mock breakpoint replay throttle har curl 抓包 代理 证书 断点 重放 弱网 丢包 限速 透传 关联日志",
        body: isZh ? (
          <ul className="guide-list">
            <li>
              <strong>一键接入与证书</strong>：USB <code className="guide-code">adb reverse</code> 抓包（停止/退出自动还原代理，不断网）或 Wi-Fi LAN + 上游代理；支持一键装用户 CA / Root <strong>系统 CA</strong> 与 <code className="guide-code">http://logcat.proxy/ca.crt</code>。
            </li>
            <li>
              <strong>主动调试与联动</strong>：<strong>Map Local / Remote</strong>、请求重放与编辑重发、请求/响应<strong>断点拦截</strong>、<strong>弱网延迟/限速/丢包</strong>、HAR 1.2 导出与一键<strong>关联 Logcat (±2s)</strong>。
            </li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>
              <strong>1-Click Capture &amp; CA</strong>: USB <code className="guide-code">adb reverse</code> (auto-restores device proxy on stop/exit) or Wi-Fi LAN + upstream chaining; 1-click User CA / Root <strong>System CA</strong> &amp; <code className="guide-code">http://logcat.proxy/ca.crt</code>.
            </li>
            <li>
              <strong>Active Debugging</strong>: <strong>Map Local / Remote</strong>, Repeat &amp; Edit-and-Replay, <strong>Request/Response Breakpoints</strong>, <strong>Weak-Network Throttling</strong>, HAR 1.2 export &amp; <strong>View in Logcat (±2s)</strong>.
            </li>
          </ul>
        ),
        action: onOpenToolWindow
          ? { label: t.guideOpenProxyBtn, onClick: () => onOpenToolWindow("proxy") }
          : undefined,
      },
      {
        id: "tool-apk",
        title: isZh ? "APK 检查器（分析 & 反编译）" : "APK Inspector (Analyze & Decompile)",
        tag: "16 KB · JADX",
        icon: <PackageSearch size={13} strokeWidth={1.6} className="guide-card-icon" aria-hidden="true" />,
        keywords:
          "apk aab analyzer decompile 16kb so elf jni origin arsc resources manifest permission dex 64k diff jadx r8 mapping keep 反编译 包体分析 对齐 归因 权限 对比 重复文件",
        body: isZh ? (
          <ul className="guide-list">
            <li>
              <strong>包体分析（纯 Rust）</strong>：体积占比、虚拟化文件树、Native <code className="guide-code">.so</code> <strong>16 KB 对齐检查</strong>与依赖/调用类归因、<code className="guide-code">resources.arsc</code> 浏览器、精简 Manifest 核心清单、DEX 64K、重复文件与双 APK 对比。
            </li>
            <li>
              <strong>代码反编译</strong>：DEX 符号检索、四态 R8 <code className="guide-code">mapping.txt</code> 诊断与 <code className="guide-code">-keep</code> 建议，按需触发整包 <code className="guide-code">jadx</code> 反编译缓存与导出源码。
            </li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>
              <strong>Analyzer (Pure Rust)</strong>: size breakdown, virtual tree, Native <code className="guide-code">.so</code> <strong>16 KB alignment</strong> + origin/caller attribution, <code className="guide-code">resources.arsc</code> explorer, core Manifest lists, DEX 64K, duplicates &amp; dual-APK diff.
            </li>
            <li>
              <strong>Code Decompile</strong>: DEX symbol search, 4-state R8 <code className="guide-code">mapping.txt</code> diagnosis &amp; <code className="guide-code">-keep</code> suggestions, on-demand <code className="guide-code">jadx</code> cache &amp; export.
            </li>
          </ul>
        ),
        action: onOpenToolWindow
          ? { label: t.guideOpenApkBtn, onClick: () => onOpenToolWindow("apk") }
          : undefined,
      },
      {
        id: "tool-storage",
        title: isZh ? "应用存储检查器" : "App Storage Inspector",
        tag: "SQLite · KV",
        icon: <Database size={13} strokeWidth={1.6} className="guide-card-icon" aria-hidden="true" />,
        keywords: "storage sqlite wal sql xml sharedprefs datastore preferences_pb csv json 存储 数据库 只读 偏好设置",
        body: isZh ? (
          <ul className="guide-list">
            <li>顶栏<strong>数据库图标</strong>，或拖入 <code className="guide-code">.db</code> / <code className="guide-code">.sqlite</code> / <code className="guide-code">.xml</code> / <code className="guide-code">.preferences_pb</code> 打开。</li>
            <li>SQLite 只读快照（重放 <code className="guide-code">-wal</code>、SQL <code className="guide-code">Cmd/Ctrl+Enter</code>、12s 超时、CSV/JSON 导出）；KV 强停三方合并安全写回。</li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>Click the <strong>database icon</strong>, or drop <code className="guide-code">.db</code> / <code className="guide-code">.sqlite</code> / <code className="guide-code">.xml</code> / <code className="guide-code">.preferences_pb</code>.</li>
            <li>Read-only SQLite (<code className="guide-code">-wal</code> replay, SQL <code className="guide-code">Cmd/Ctrl+Enter</code>, 12s timeout, CSV/JSON); force-stop 3-way-merge KV editing.</li>
          </ul>
        ),
        action: onOpenToolWindow
          ? { label: t.guideOpenStorageBtn, onClick: () => onOpenToolWindow("storage") }
          : undefined,
      },
      {
        id: "tool-adb",
        title: isZh ? "ADB 工具箱 & 设备文件浏览器" : "ADB Tools & Device Explorer",
        tag: "ADB · Explorer",
        icon: <Wrench size={13} strokeWidth={1.6} className="guide-card-icon" aria-hidden="true" />,
        keywords: "adb explorer run-as rename f2 path apk install toggle proxy deeplink reverse bugreport 文件 沙盒 重命名 安装 调试开关 代理 故障报告",
        body: isZh ? (
          <ul className="guide-list">
            <li><strong>文件浏览器</strong>（右侧停靠）：虚拟化树、<code className="guide-code">Cmd/Ctrl+L</code> 跳转、<code className="guide-code">F2</code> 重命名、多用户 <code className="guide-code">run-as</code>、直开 <code className="guide-code">.log</code>/<code className="guide-code">.xlog</code>。</li>
            <li><strong>ADB 工具箱</strong>：应用管理、拖入安装 <code className="guide-code">.apk</code>（支持 <code className="guide-code">-t</code>）、设备调试、HTTP 代理同步、DeepLink、端口转发及 <strong>Bugreport</strong>。</li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li><strong>Device Explorer</strong> (docked): virtualized tree, <code className="guide-code">Cmd/Ctrl+L</code> jump, <code className="guide-code">F2</code> rename, multi-user <code className="guide-code">run-as</code>, direct <code className="guide-code">.log</code>/<code className="guide-code">.xlog</code> open.</li>
            <li><strong>ADB Tools</strong>: App Manager, drop <code className="guide-code">.apk</code> install (<code className="guide-code">-t</code>), Device Debug, HTTP Proxy sync, DeepLinks, <code className="guide-code">adb reverse</code> &amp; <strong>Bugreport</strong>.</li>
          </ul>
        ),
        action: onOpenToolWindow
          ? { label: t.guideOpenAdbToolsBtn, onClick: () => onOpenToolWindow("adb") }
          : undefined,
      },
      {
        id: "tool-xlog",
        title: isZh ? "Mars Xlog 流式解密" : "Mars Xlog Decryptor",
        tag: "ECDH · TEA",
        icon: <KeyRound size={13} strokeWidth={1.6} className="guide-card-icon" aria-hidden="true" />,
        keywords: "xlog mars decrypt ecdh tea zlib zstd crash tail vault key 解密 私钥 批量 崩溃尾块",
        body: isZh ? (
          <ul className="guide-list">
            <li>纯 Rust 原生实现 <code className="guide-code">secp256k1</code> ECDH + 16 轮 TEA 与 <code className="guide-code">zlib</code>/<code className="guide-code">zstd</code> 流式解密，支持崩溃尾块挽救与批量目录模式。</li>
            <li>私钥档案加密保存于本机私有目录；点击顶栏<strong>钥匙图标</strong>或直接拖入 <code className="guide-code">.xlog</code> 即可解密查看。</li>
          </ul>
        ) : (
          <ul className="guide-list">
            <li>Pure-Rust <code className="guide-code">secp256k1</code> ECDH + 16-round TEA &amp; <code className="guide-code">zlib</code>/<code className="guide-code">zstd</code> streaming decryptor with crash-tail recovery and batch folder mode.</li>
            <li>Key profiles stay encrypted locally; click the <strong>Key icon</strong> or drop <code className="guide-code">.xlog</code> files to decrypt and inspect.</li>
          </ul>
        ),
        action: onOpenToolWindow
          ? { label: t.guideOpenXlogBtn, onClick: () => onOpenToolWindow("xlog") }
          : undefined,
      },
    ],
    [isZh, onOpenToolWindow, t]
  );

  // 第 5 节 scrcpy 命令（当前平台置顶高亮，其他平台默认折叠）
  const scrcpyAllCmds = useMemo(
    () => [
      { id: "mac", match: IS_MAC, osLabel: "macOS (Homebrew)", command: "brew install scrcpy" },
      { id: "win-wg", match: IS_WINDOWS, osLabel: "Windows (WinGet)", command: "winget install Genymobile.scrcpy" },
      { id: "win-sc", match: IS_WINDOWS, osLabel: "Windows (Scoop)", command: "scoop install scrcpy" },
      { id: "linux", match: !IS_MAC && !IS_WINDOWS, osLabel: "Linux (Debian / Ubuntu)", command: "sudo apt install scrcpy" },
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

  // 第 6 节快捷键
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
        desc: isZh ? "在指南 / JSON / APK 检查器内搜索" : "Search inside Guide / JSON / APK Inspector",
        macKeys: ["⌘", "F"],
        winKeys: ["Ctrl", "F"],
      },
    ],
    [isZh]
  );

  const visibleConnectCards = connectCards.filter(
    (c) => matchesQuery(c.title) || matchesQuery(c.keywords)
  );
  const visibleSyntaxRows = syntaxRows.filter(
    (r) => matchesQuery(r.display) || matchesQuery(r.copyValue) || matchesQuery(r.desc)
  );
  const visibleFeatureCards = featureCards.filter(
    (c) => matchesQuery(c.title) || matchesQuery(c.keywords)
  );
  const visibleToolCards = toolSuiteCards.filter(
    (c) =>
      matchesQuery(c.title) ||
      matchesQuery(c.keywords) ||
      (c.tag ? matchesQuery(c.tag) : false)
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
    visibleSyntaxRows.length +
    visibleFeatureCards.length +
    visibleToolCards.length +
    (q && showScrcpySection ? 1 : 0) +
    visibleCoreShortcuts.length +
    visibleBuiltInShortcuts.length;
  const hasAnyResults =
    visibleConnectCards.length > 0 ||
    visibleSyntaxRows.length > 0 ||
    visibleFeatureCards.length > 0 ||
    visibleToolCards.length > 0 ||
    showScrcpySection ||
    visibleCoreShortcuts.length > 0 ||
    visibleBuiltInShortcuts.length > 0;

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={cardRef}
        tabIndex={-1}
        className="modal-card wide guide-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={handleCardKeyDown}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span id={titleId} className="guide-modal-title">
            <BookOpen size={15} aria-hidden="true" />
            {t.guideModalTitle}
          </span>
          <button
            type="button"
            className="icon-btn"
            title={t.close}
            aria-label={t.close}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        {/* 吸顶快速跳转目录 + 指南内即时搜索 */}
        <nav
          className={`guide-toc ${isScrolled ? "is-scrolled" : ""}`}
          aria-label={isZh ? "使用指南目录" : "Guide sections"}
        >
          <div className="guide-toc-pills">
            {tocItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`guide-toc-pill ${!q && activeToc === item.id ? "active" : ""}`}
                aria-current={!q && activeToc === item.id ? "true" : undefined}
                onClick={() => handleJumpSection(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className="guide-search-wrap">
            <Search size={12} strokeWidth={1.7} className="guide-search-icon" aria-hidden="true" />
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
        </nav>

        <span className="guide-sr-only" role="status" aria-live="polite">
          {copyToast}
        </span>

        <div ref={bodyRef} className="modal-body guide-doc" onScroll={handleBodyScroll}>
          {/* 30 秒快速上手引导（搜索时隐藏以聚焦结果） */}
          {!q && (
            <div className="guide-quickstart" aria-label={isZh ? "快速上手" : "Quick start"}>
              <div className="guide-qs-step">
                <span className="guide-qs-num">1</span>
                <span>
                  {isZh
                    ? "连接设备，或拖入 .logcat / .xlog / .apk / .aab / .db"
                    : "Connect a device or drop .logcat / .xlog / .apk / .aab / .db"}
                </span>
              </div>
              <div className="guide-qs-step">
                <span className="guide-qs-num">2</span>
                <span>
                  {isZh
                    ? "点击 mine 别名或级别芯片快速聚焦"
                    : "Click mine alias or level chips to focus"}
                </span>
              </div>
              <div className="guide-qs-step">
                <span className="guide-qs-num">3</span>
                <span>
                  {isZh
                    ? "右键行折叠/Retrace，或打开网络抓包与 APK 检查器"
                    : "Right-click rows, or open Network Proxy & APK Inspector"}
                </span>
              </div>
            </div>
          )}

          {!hasAnyResults && (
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
          )}

          {/* 1. 设备连接与包名别名 */}
          {visibleConnectCards.length > 0 && (
            <section
              ref={(el) => {
                sectionRefs.current.connect = el;
              }}
              className="guide-section"
            >
              <div className="guide-heading">
                {isZh ? "1. 设备连接与包名别名" : "1. Device Connection & Package Aliases"}
              </div>
              <div className="guide-card-grid">
                {visibleConnectCards.map((card) => (
                  <div key={card.id} className="guide-card">
                    <div className="guide-card-title">{card.title}</div>
                    {card.body}
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* 2. 筛选查询语法 */}
          {visibleSyntaxRows.length > 0 && (
            <section
              ref={(el) => {
                sectionRefs.current.syntax = el;
              }}
              className="guide-section"
            >
              <div className="guide-heading">
                {isZh ? "2. 筛选查询语法" : "2. Query Syntax"}
              </div>
              <div className="guide-syntax-grid">
                {visibleSyntaxRows.map((row) => (
                  <div key={row.display} className="guide-syntax-item">
                    <div className="guide-syntax-main">
                      <code className="mono guide-syntax-code">{row.display}</code>
                      <span className="guide-syntax-desc">{row.desc}</span>
                    </div>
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
            </section>
          )}

          {/* 3. 日志与分析 */}
          {visibleFeatureCards.length > 0 && (
            <section
              ref={(el) => {
                sectionRefs.current.features = el;
              }}
              className="guide-section"
            >
              <div className="guide-heading">
                {isZh ? "3. 日志与分析" : "3. Logcat & Analysis"}
              </div>
              <div className="guide-card-grid">
                {visibleFeatureCards.map((card) => (
                  <div key={card.id} className="guide-card">
                    <div className="guide-card-title">
                      {card.icon}
                      <span>{card.title}</span>
                    </div>
                    {card.body}
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* 4. 独立工具窗口套件 */}
          {visibleToolCards.length > 0 && (
            <section
              ref={(el) => {
                sectionRefs.current.tools = el;
              }}
              className="guide-section"
            >
              <div className="guide-heading">
                {isZh ? "4. 独立工具窗口套件" : "4. Standalone Tool Suite"}
              </div>
              <div className="guide-card-grid">
                {visibleToolCards.map((card) => (
                  <div key={card.id} className="guide-card">
                    <div className="guide-card-title">
                      {card.icon}
                      <span>{card.title}</span>
                      {card.tag && <span className="guide-card-tag mono">{card.tag}</span>}
                    </div>
                    {card.body}
                    {card.action && (
                      <button
                        type="button"
                        className="guide-card-action"
                        onClick={card.action.onClick}
                      >
                        <span>{card.action.label}</span>
                        <ArrowRight size={11} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <div className="guide-callout">
                {isZh ? (
                  <>
                    <strong>抓包提示：</strong>Android 7+ 应用默认不信任用户 CA；调试包可复制弹窗内{" "}
                    <code className="guide-code">network_security_config.xml</code>，Root / 模拟器可直接一键安装为系统 CA。停止抓包或退出应用会自动清理设备代理，避免断网；任意独立窗口按{" "}
                    <code className="guide-code">Cmd/Ctrl+W</code> 仅关闭当前工具窗口。
                  </>
                ) : (
                  <>
                    <strong>Capture Tip:</strong> Android 7+ apps ignore user CAs by default—use the copyable{" "}
                    <code className="guide-code">network_security_config.xml</code> for debug builds, or 1-click System CA overlay on Root/Emulators. Device proxy auto-restores on stop or exit; press{" "}
                    <code className="guide-code">Cmd/Ctrl+W</code> inside any tool window to close only that window.
                  </>
                )}
              </div>
            </section>
          )}

          {/* 5. scrcpy 实时投屏（独立章节，与吸顶目录 1:1 对应） */}
          {showScrcpySection && (
            <section
              ref={(el) => {
                sectionRefs.current.scrcpy = el;
              }}
              className="guide-section"
            >
              <div className="guide-heading">
                <MonitorSmartphone size={14} strokeWidth={1.6} aria-hidden="true" />
                <span>{isZh ? "5. scrcpy 实时投屏" : "5. scrcpy Screen Mirror"}</span>
                <span className="guide-badge">
                  {isZh ? "自动探测 · 不随包捆绑" : "Auto-detected · Not bundled"}
                </span>
              </div>

              <p className="guide-scrcpy-desc">
                {isZh ? (
                  <>
                    安装后切回应用将自动探测，并在<strong>左侧工具栏（截屏 / 录屏旁）</strong>显示投屏图标，点击即可复用当前 <code className="guide-code">adb</code> 启动：
                  </>
                ) : (
                  <>
                    Switch back after installing to auto-detect scrcpy. A mirror icon appears in the <strong>left toolbar (next to Screenshot / Record)</strong> using your active <code className="guide-code">adb</code>:
                  </>
                )}
              </p>

              <div className="guide-cmd-grid">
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
                  <div className="guide-cmd-grid" style={{ marginTop: 6 }}>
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
                    <strong>提示：</strong>支持多设备同时投屏、双向剪贴板同步并随主应用退出关闭。小米 / OPPO 若无法操控，请在开发者选项开启「USB 调试（安全设置）」。
                  </>
                ) : (
                  <>
                    <strong>Tip:</strong> Supports concurrent devices, clipboard sync, and auto-close on exit. On Xiaomi/OPPO ROMs, enable <em>USB debugging (Security settings)</em> if input is blocked.
                  </>
                )}
              </div>
            </section>
          )}

          {/* 6. 常用快捷键（动态 Keymap + 内置固定键） */}
          {(visibleCoreShortcuts.length > 0 || visibleBuiltInShortcuts.length > 0) && (
            <section
              ref={(el) => {
                sectionRefs.current.shortcuts = el;
              }}
              className="guide-section"
            >
              <div className="guide-shortcut-header">
                <div className="guide-heading guide-heading-bare">
                  {isZh ? "6. 常用快捷键" : "6. Keyboard Shortcuts"}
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
                      Windows / Linux{!IS_MAC ? (isZh ? " (当前)" : " (Current)") : ""}
                    </button>
                  </div>
                  {onOpenKeymapSettings && (
                    <button
                      type="button"
                      className="ij-btn guide-customize-btn"
                      onClick={onOpenKeymapSettings}
                    >
                      <Keyboard size={12} strokeWidth={1.6} aria-hidden="true" />
                      <span>{t.guideCustomizeShortcuts} →</span>
                    </button>
                  )}
                </div>
              </div>

              {visibleCoreShortcuts.length > 0 && (
                <div className="guide-shortcut-group">
                  <div className="guide-shortcut-grid">
                    {visibleCoreShortcuts.map((item) => {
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
                </div>
              )}

              {visibleBuiltInShortcuts.length > 0 && (
                <div className="guide-shortcut-group">
                  <div className="guide-shortcut-subtitle">{t.guideBuiltInShortcutsTitle}</div>
                  <div className="guide-shortcut-grid">
                    {visibleBuiltInShortcuts.map((item) => (
                      <div key={item.id} className="guide-shortcut-row">
                        <span className="guide-shortcut-desc">{item.desc}</span>
                        {renderKeyCombos([isMacView ? item.macKeys : item.winKeys], isMacView)}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="guide-callout">
                {isZh
                  ? "以上核心项已实时同步「设置 → 快捷键」中的自定义修改；点击右上角「自定义快捷键」可查看与重绑全部快捷键。"
                  : "Core shortcuts reflect your live Settings → Keymap configuration. Click \"Customize Shortcuts\" to view or rebind the full list."}
              </div>
            </section>
          )}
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
