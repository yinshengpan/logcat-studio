/**
 * @file 应用内置快速使用指南弹窗组件。
 * 采用 Markdown 分层卡片排版展示设备连接、包名别名、筛选语法、核心功能（含可一键复制的 scrcpy 安装命令）与快捷键速查，
 * 并提供吸顶快速跳转目录与读屏复制播报。
 */
import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { openExternalUrl } from "../../api/tauri";
import {
  BookOpen,
  Check,
  Copy,
  ExternalLink,
  Globe,
  Keyboard,
  MonitorSmartphone,
  X,
} from "lucide-react";
import type { ShortcutActionId } from "../../types";
import { I18nMessages } from "../../i18n";
import { copyText } from "../../utils/clipboard";
import { DEFAULT_KEYMAP, formatShortcutCaps } from "../../utils/keymap";
import { IS_MAC } from "../../utils/platform";
import { GITHUB_REPO_URL, OFFICIAL_WEBSITE_URL } from "../../utils/updateCheck";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { GitHubIcon } from "../Icons";

type TocSectionId = "connect" | "syntax" | "features" | "scrcpy" | "shortcuts";

interface CoreShortcutItem {
  id: string;
  desc: string;
  actionId: ShortcutActionId;
}

interface SyntaxRow {
  display: string;
  copyValue: string;
  desc: string;
}

interface CopyableCommandProps {
  osLabel: string;
  command: string;
  copyLabel: string;
  copiedLabel: string;
  ariaLabel: string;
  onCopied: (text: string) => void;
}

/** 终端命令复制块：支持直接划选与一键复制到系统剪贴板。 */
const CopyableCommand: React.FC<CopyableCommandProps> = ({
  osLabel,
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
        <span className="guide-cmd-os">{osLabel}</span>
        <code className="guide-cmd-text" title={command}>
          {command}
        </code>
      </div>
      <button
        type="button"
        className={`guide-cmd-copy ${copied ? "copied" : ""}`}
        aria-label={ariaLabel}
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
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
}

/**
 * 使用指南与快捷键速查弹窗组件。
 * @param props 组件属性
 * @param props.t 国际化文案对象
 * @param props.lang 当前展示语言（"zh" 或 "en"）
 * @param props.keymap 当前生效快捷键表
 * @param props.onOpenKeymapSettings 跳转至自定义快捷键设置回调
 * @param props.onClose 关闭弹窗回调
 */
export const GuideModal: React.FC<GuideModalProps> = ({
  t,
  lang,
  keymap = DEFAULT_KEYMAP,
  onOpenKeymapSettings,
  onClose,
}) => {
  const isZh = lang === "zh";
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const sectionRefs = useRef<Partial<Record<TocSectionId, HTMLElement | null>>>({});
  const [shortcutOs, setShortcutOs] = useState<"mac" | "win">(() => (IS_MAC ? "mac" : "win"));
  const [activeToc, setActiveToc] = useState<TocSectionId>("connect");
  const [copyLiveMsg, setCopyLiveMsg] = useState("");
  const liveTimerRef = useRef<number | null>(null);
  useFocusTrap(cardRef, true, { onEscape: onClose });

  useEffect(() => {
    return () => {
      if (liveTimerRef.current !== null) window.clearTimeout(liveTimerRef.current);
    };
  }, []);

  const announceCopied = useCallback(
    (text: string) => {
      setCopyLiveMsg(t.guideCopiedAnnounce(text));
      if (liveTimerRef.current !== null) window.clearTimeout(liveTimerRef.current);
      liveTimerRef.current = window.setTimeout(() => setCopyLiveMsg(""), 1800);
    },
    [t]
  );

  const tocItems: { id: TocSectionId; label: string }[] = isZh
    ? [
        { id: "connect", label: "连接与别名" },
        { id: "syntax", label: "筛选语法" },
        { id: "features", label: "核心功能" },
        { id: "scrcpy", label: "scrcpy 投屏" },
        { id: "shortcuts", label: "快捷键" },
      ]
    : [
        { id: "connect", label: "Connection" },
        { id: "syntax", label: "Query Syntax" },
        { id: "features", label: "Features" },
        { id: "scrcpy", label: "scrcpy" },
        { id: "shortcuts", label: "Shortcuts" },
      ];

  const handleJumpSection = (id: TocSectionId) => {
    setActiveToc(id);
    sectionRefs.current[id]?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleBodyScroll = () => {
    const container = bodyRef.current;
    if (!container) return;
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

  // 按当前语言准备查询语法速查行（含可直接复制的示例表达式）
  const syntaxRows: SyntaxRow[] = isZh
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
      ];

  const scrcpyInstallCmds = IS_MAC
    ? [
        { osLabel: "macOS (Homebrew)", command: "brew install scrcpy" },
        { osLabel: "Windows (WinGet)", command: "winget install Genymobile.scrcpy" },
        { osLabel: "Windows (Scoop)", command: "scoop install scrcpy" },
        { osLabel: "Linux (Debian / Ubuntu)", command: "sudo apt install scrcpy" },
      ]
    : [
        { osLabel: "Windows (WinGet)", command: "winget install Genymobile.scrcpy" },
        { osLabel: "Windows (Scoop)", command: "scoop install scrcpy" },
        { osLabel: "macOS (Homebrew)", command: "brew install scrcpy" },
        { osLabel: "Linux (Debian / Ubuntu)", command: "sudo apt install scrcpy" },
      ];

  // 精简保留 8 个高频核心快捷键，动态读取当前生效的 Keymap 配置
  const isMacView = shortcutOs === "mac";
  const settingsShortcutLabel = formatLiveShortcut(keymap.openSettings, t.keymapUnassigned);
  const splitShortcutLabel = formatLiveShortcut(keymap.splitRight, t.keymapUnassigned);
  const coreShortcuts: CoreShortcutItem[] = [
    { id: "newTab", actionId: "newTab", desc: t.keymapActNewTab },
    { id: "focusQuery", actionId: "focusQuery", desc: t.keymapActFocusQuery },
    { id: "findInPane", actionId: "findInPane", desc: t.keymapActFindInPane },
    { id: "clearLogcat", actionId: "clearLogcat", desc: t.keymapActClearLogcat },
    { id: "splitRight", actionId: "splitRight", desc: t.keymapActSplitRight },
    { id: "triggerAutocomplete", actionId: "triggerAutocomplete", desc: t.keymapActTriggerAutocomplete },
    { id: "toggleBookmark", actionId: "toggleBookmark", desc: t.keymapActToggleBookmark },
    { id: "openSettings", actionId: "openSettings", desc: t.keymapActOpenSettings },
  ];

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={cardRef}
        tabIndex={-1}
        className="modal-card wide guide-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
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

        {/* 吸顶快速跳转目录 */}
        <nav className="guide-toc" aria-label={isZh ? "使用指南目录" : "Guide sections"}>
          {tocItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`guide-toc-pill ${activeToc === item.id ? "active" : ""}`}
              aria-current={activeToc === item.id ? "true" : undefined}
              onClick={() => handleJumpSection(item.id)}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <span className="guide-sr-only" role="status" aria-live="polite">
          {copyLiveMsg}
        </span>

        <div ref={bodyRef} className="modal-body guide-doc" onScroll={handleBodyScroll}>
          {/* 1. 设备连接与包名别名 */}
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
              <div className="guide-card">
                <div className="guide-card-title">
                  {isZh ? "ADB 与无线连接" : "ADB & Wireless Connection"}
                </div>
                {isZh ? (
                  <ul className="guide-list">
                    <li>
                      优先复用本机 Android SDK / <code className="guide-code">PATH</code> 中的{" "}
                      <code className="guide-code">adb</code>，未探测到时自动回退内置版本（复用{" "}
                      <code className="guide-code">5037</code> 端口，与 Android Studio 共存）。
                    </li>
                    <li>
                      可在 <strong>设置</strong>（<code className="guide-code">{settingsShortcutLabel}</code>）
                      <strong> → 工具与 ADB → ADB 路径</strong> 手动指定并查看当前生效来源。
                    </li>
                    <li>
                      点击设备栏旁的 <strong>Wi-Fi 图标</strong> 可直接进行{" "}
                      <code className="guide-code">adb pair</code> 配对或{" "}
                      <code className="guide-code">adb connect</code> 无线连接。
                    </li>
                  </ul>
                ) : (
                  <ul className="guide-list">
                    <li>
                      Auto-detects system Android SDK / <code className="guide-code">PATH</code>{" "}
                      <code className="guide-code">adb</code> and falls back to the bundled binary
                      (shares port <code className="guide-code">5037</code> with Android Studio).
                    </li>
                    <li>
                      Override or inspect the active source under <strong>Settings</strong> (
                      <code className="guide-code">{settingsShortcutLabel}</code>)
                      <strong> → Tools &amp; ADB → ADB Path</strong>.
                    </li>
                    <li>
                      Click the <strong>Wi-Fi icon</strong> beside the device picker for{" "}
                      <code className="guide-code">adb pair</code> /{" "}
                      <code className="guide-code">adb connect</code>.
                    </li>
                  </ul>
                )}
              </div>

              <div className="guide-card">
                <div className="guide-card-title">
                  {isZh ? "包名别名与互斥筛选" : "Package Aliases & Switching"}
                </div>
                {isZh ? (
                  <ul className="guide-list">
                    <li>
                      默认预置 <code className="guide-code">mine</code>，配置<strong>源码根目录</strong>后自动识别项目{" "}
                      <code className="guide-code">applicationId</code>。
                    </li>
                    <li>
                      点击别名旁的<strong>配置图标</strong>可绑定多包名或通配符（如{" "}
                      <code className="guide-code">com.example.*</code>），也可在日志行{" "}
                      <strong>右键 → 绑定到别名</strong>。
                    </li>
                    <li>
                      点击别名芯片或<strong>抓取前台应用</strong>会互斥替换上一次正向{" "}
                      <code className="guide-code">package:</code> 条件，同时保留其余筛选条件。
                    </li>
                  </ul>
                ) : (
                  <ul className="guide-list">
                    <li>
                      Built-in <code className="guide-code">mine</code> auto-detects project{" "}
                      <code className="guide-code">applicationId</code>s once <strong>Source Root</strong> is set.
                    </li>
                    <li>
                      Click the <strong>config icon</strong> next to aliases to bind multiple packages or
                      wildcards (<code className="guide-code">com.example.*</code>), or right-click a row →{" "}
                      <strong>Bind to alias</strong>.
                    </li>
                    <li>
                      Clicking an alias chip or <strong>foreground app</strong> replaces the previous positive{" "}
                      <code className="guide-code">package:</code> filter while keeping other conditions.
                    </li>
                  </ul>
                )}
              </div>
            </div>
          </section>

          {/* 2. 筛选查询语法 */}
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
              {syntaxRows.map((row) => (
                <div key={row.display} className="guide-syntax-item">
                  <div className="guide-syntax-main">
                    <code className="mono guide-syntax-code">{row.display}</code>
                    <span className="guide-syntax-desc">{row.desc}</span>
                  </div>
                  <SyntaxCopyButton
                    copyValue={row.copyValue}
                    ariaLabel={t.guideCopySyntaxAria(row.copyValue)}
                    onCopied={announceCopied}
                  />
                </div>
              ))}
            </div>
          </section>

          {/* 3. 核心功能与高效交互 */}
          <section
            ref={(el) => {
              sectionRefs.current.features = el;
            }}
            className="guide-section"
          >
            <div className="guide-heading">
              {isZh ? "3. 核心功能与高效交互" : "3. Core Features & Interactions"}
            </div>

            <div className="guide-card-grid">
              {/* 卡片 1：右键筛选与历史 */}
              <div className="guide-card">
                <div className="guide-card-title">
                  {isZh ? "右键筛选与筛选历史" : "Context Menu & History"}
                </div>
                {isZh ? (
                  <ul className="guide-list">
                    <li>
                      右键日志行可按 PID / Tag / 包名 / 时间区间快捷筛选，或执行屏蔽、按 Tag 折叠、强停/重启进程与 <strong>R8 Retrace</strong>。
                    </li>
                    <li>
                      筛选栏自动保留最近 <strong>20 条</strong>去重历史，点击星标永久收藏并置顶。
                    </li>
                  </ul>
                ) : (
                  <ul className="guide-list">
                    <li>
                      Right-click any row to filter by PID, Tag, Package, or time range, hide/fold tags, stop/restart processes, or run <strong>R8 Retrace</strong>.
                    </li>
                    <li>
                      The filter bar keeps the latest <strong>20 deduplicated</strong> queries; starred items stay pinned permanently.
                    </li>
                  </ul>
                )}
              </div>

              {/* 卡片 2：JSON 预览与回底 */}
              <div className="guide-card">
                <div className="guide-card-title">
                  {isZh ? "JSON 预览与快速回底" : "JSON Preview & Latest Pill"}
                </div>
                {isZh ? (
                  <ul className="guide-list">
                    <li>
                      自动识别正文任意位置的结构化 JSON 与分片日志，<code className="guide-code">{"{JSON}"}</code> 按钮固定在行首且不污染复制内容；详情抽屉可合并查看完整分片日志。
                    </li>
                    <li>
                      上滑查阅历史或暂停时，点击右下角悬浮 <strong>回到底部</strong> 胶囊即可跳回最新日志。
                    </li>
                  </ul>
                ) : (
                  <ul className="guide-list">
                    <li>
                      Detects structured JSON anywhere in a message (including chunked logs) and pins <code className="guide-code">{"{JSON}"}</code> at the start without polluting copy selection; the detail drawer merges full chunked entries.
                    </li>
                    <li>
                      While scrolled up or paused, click the floating <strong>Latest</strong> pill to jump back to live logs.
                    </li>
                  </ul>
                )}
              </div>

              {/* 卡片 3：崩溃 / ANR 与堆栈还原 */}
              <div className="guide-card">
                <div className="guide-card-title">
                  {isZh ? "崩溃 / ANR 与堆栈还原" : "Crash / ANR & Retrace"}
                </div>
                {isZh ? (
                  <ul className="guide-list">
                    <li>
                      底部面板自动归类去重 Java / Native Crash 与 ANR，支持单行详情查看。
                    </li>
                    <li>
                      通过左侧工具栏 <strong>Mapping 图标</strong>或状态栏快速切换 <code className="guide-code">mapping.txt</code>；配置源码根目录后点击蓝色 <code className="guide-code">(File.kt:42)</code> 直达源码。
                    </li>
                  </ul>
                ) : (
                  <ul className="guide-list">
                    <li>
                      Bottom panel groups and deduplicates Java/Native Crashes and ANRs with row detail inspection.
                    </li>
                    <li>
                      Switch <code className="guide-code">mapping.txt</code> from the left toolbar <strong>Mapping</strong> button or status bar; click blue <code className="guide-code">(File.kt:42)</code> frames to jump to source.
                    </li>
                  </ul>
                )}
              </div>

              {/* 卡片 4：设备文件、ADB 工具箱与 Xlog */}
              <div className="guide-card">
                <div className="guide-card-title">
                  {isZh ? "设备文件、ADB 工具箱与 Xlog" : "Device Explorer, ADB Tools & Xlog"}
                </div>
                {isZh ? (
                  <ul className="guide-list">
                    <li>
                      顶栏<strong>目录树图标</strong>在右侧停靠展开<strong>设备文件浏览器</strong>（保留树状态、<code className="guide-code">Cmd/Ctrl+L</code> 路径直跳、<code className="guide-code">F2</code> 行内重命名、悬停看权限、多用户 <code className="guide-code">run-as</code> 探测、一键打开 <code className="guide-code">.log</code> / <code className="guide-code">.xlog</code>）。
                    </li>
                    <li>
                      <strong>扳手图标</strong>打开 ADB 工具箱（应用管理与拖入安装 <code className="guide-code">.apk</code>、代理/开发者开关、DeepLink、故障报告 <code className="guide-code">.zip</code>）；<strong>钥匙图标</strong>或拖入 <code className="guide-code">.xlog</code> 解密。
                    </li>
                  </ul>
                ) : (
                  <ul className="guide-list">
                    <li>
                      <strong>Folder-tree icon</strong> docks the <strong>Device Explorer</strong> on the right (keeps tree state, <code className="guide-code">Cmd/Ctrl+L</code> path jump, <code className="guide-code">F2</code> inline rename, permissions on hover, multi-user <code className="guide-code">run-as</code>, 1-click open for <code className="guide-code">.log</code> / <code className="guide-code">.xlog</code>).
                    </li>
                    <li>
                      <strong>Wrench icon</strong> opens ADB Tools (app manager &amp; drag-drop <code className="guide-code">.apk</code> install, proxy/toggles, DeepLink, Bugreport <code className="guide-code">.zip</code>); <strong>Key icon</strong> or drag-drop <code className="guide-code">.xlog</code> to decrypt.
                    </li>
                  </ul>
                )}
              </div>

              {/* 卡片 5：应用存储检查器 */}
              <div className="guide-card">
                <div className="guide-card-title">
                  {isZh ? "应用存储检查器（独立窗口）" : "App Storage Inspector (Standalone Window)"}
                </div>
                {isZh ? (
                  <ul className="guide-list">
                    <li>
                      点击顶栏<strong>数据库图标</strong>，或双击/拖入 <code className="guide-code">.db</code> / <code className="guide-code">.sqlite</code> / <code className="guide-code">.xml</code> / <code className="guide-code">.preferences_pb</code> 在独立窗口打开。
                    </li>
                    <li>
                      以只读快照查看 <strong>SQLite</strong>（自动重放 <code className="guide-code">-wal</code>、只读 SQL <code className="guide-code">Cmd/Ctrl+Enter</code>、12s 超时保护、导出 CSV/JSON）、<strong>SharedPreferences</strong> 与 <strong>DataStore</strong>。
                    </li>
                  </ul>
                ) : (
                  <ul className="guide-list">
                    <li>
                      Click the <strong>database icon</strong>, or double-click/drop <code className="guide-code">.db</code> / <code className="guide-code">.sqlite</code> / <code className="guide-code">.xml</code> / <code className="guide-code">.preferences_pb</code> to open in a standalone window.
                    </li>
                    <li>
                      Inspect read-only snapshots of <strong>SQLite</strong> (<code className="guide-code">-wal</code> replay, SQL <code className="guide-code">Cmd/Ctrl+Enter</code> with 12s timeout, CSV/JSON export), <strong>SharedPreferences</strong>, and <strong>DataStore</strong>.
                    </li>
                  </ul>
                )}
              </div>

              {/* 卡片 6：剪贴板与工作区效率 */}
              <div className="guide-card">
                <div className="guide-card-title">
                  {isZh ? "剪贴板与工作区效率" : "Clipboard & Workspace"}
                </div>
                {isZh ? (
                  <ul className="guide-list">
                    <li>
                      侧栏一键<strong>拉取/推送设备剪贴板</strong>（免装辅助 APK）；小米/OPPO 若遇拦截请在开发者选项开启「USB 调试（安全设置）」。
                    </li>
                    <li>
                      标签支持拖拽排序、双击重命名与中键关闭；<code className="guide-code">{splitShortcutLabel}</code> 分屏并支持<strong>时间轴同步</strong>；内置截屏、加固版 MP4 录屏及 <code className="guide-code">.logcat</code> / <code className="guide-code">.txt</code> 导入导出。
                    </li>
                  </ul>
                ) : (
                  <ul className="guide-list">
                    <li>
                      Left toolbar supports 1-click <strong>Device ↔ PC clipboard sync</strong> (no helper APK); enable <em>USB debugging (Security settings)</em> on Xiaomi/OPPO ROMs if blocked.
                    </li>
                    <li>
                      Drag/rename/middle-click tabs, split via <code className="guide-code">{splitShortcutLabel}</code> with <strong>Sync Time</strong>, plus Screenshot, hardened MP4 Record, and <code className="guide-code">.logcat</code> / <code className="guide-code">.txt</code> import/export.
                    </li>
                  </ul>
                )}
              </div>
            </div>

            {/* 整宽专项卡片：scrcpy 实时投屏（含可一键复制安装命令） */}
            <div
              ref={(el) => {
                sectionRefs.current.scrcpy = el;
              }}
              className="guide-card guide-scrcpy-card"
            >
              <div className="guide-card-title">
                <MonitorSmartphone size={14} strokeWidth={1.6} aria-hidden="true" />
                <span>{isZh ? "scrcpy 实时投屏" : "scrcpy Screen Mirror"}</span>
                <span className="guide-badge">
                  {isZh ? "自动探测 · 不随包捆绑" : "Auto-detected · Not bundled"}
                </span>
              </div>

              <p className="guide-scrcpy-desc">
                {isZh ? (
                  <>
                    安装完成后切回本应用将自动探测，并在<strong>左侧工具栏（截屏 / 录屏旁）</strong>显示投屏图标，点击即可复用当前生效的 <code className="guide-code">adb</code> 启动投屏：
                  </>
                ) : (
                  <>
                    After installing, switch back to this app to auto-detect scrcpy. A mirror icon will appear in the <strong>left toolbar (next to Screenshot / Record)</strong> and launch using the active <code className="guide-code">adb</code>:
                  </>
                )}
              </p>

              <div className="guide-cmd-grid">
                {scrcpyInstallCmds.map((item) => (
                  <CopyableCommand
                    key={item.command}
                    osLabel={item.osLabel}
                    command={item.command}
                    copyLabel={t.guideCopyCmd}
                    copiedLabel={t.guideCopiedCmd}
                    ariaLabel={t.guideCopyCmdAria(item.command)}
                    onCopied={announceCopied}
                  />
                ))}
              </div>

              {isZh ? (
                <ul className="guide-list">
                  <li>
                    默认保留双向文本复制粘贴（<code className="guide-code">Cmd/Ctrl+C</code>、<code className="guide-code">Cmd/Ctrl+V</code>），并以合理初始宽度打开窗口（可自由拖拽缩放）。
                  </li>
                  <li>
                    支持<strong>多设备同时投屏</strong>与单设备防重，<strong>关闭主应用时投屏窗口随之关闭</strong>，并自动适配模拟器、高分屏与音视频兼容降级。
                  </li>
                </ul>
              ) : (
                <ul className="guide-list">
                  <li>
                    Keeps bidirectional clipboard copy/paste enabled (<code className="guide-code">Cmd/Ctrl+C</code>, <code className="guide-code">Cmd/Ctrl+V</code>) and opens with a balanced default width (freely resizable).
                  </li>
                  <li>
                    Supports <strong>multiple devices concurrently</strong> with per-device deduplication, <strong>closes automatically when Logcat Studio exits</strong>, and handles emulator, resolution, and audio fallbacks automatically.
                  </li>
                </ul>
              )}

              <div className="guide-callout">
                {isZh ? (
                  <>
                    <strong>提示：</strong>小米 / OPPO 等机型若遇到无法操控或剪贴板同步受限，请在手机开发者选项中开启「USB 调试（安全设置）」。
                  </>
                ) : (
                  <>
                    <strong>Tip:</strong> On Xiaomi/OPPO ROMs, enable <em>USB debugging (Security settings)</em> in Developer Options if input control or clipboard sync is blocked.
                  </>
                )}
              </div>
            </div>
          </section>

          {/* 4. 常用快捷键（精简高频核心项，动态跟随 Keymap 设置） */}
          <section
            ref={(el) => {
              sectionRefs.current.shortcuts = el;
            }}
            className="guide-section"
          >
            <div className="guide-shortcut-header">
              <div className="guide-heading guide-heading-bare">
                {isZh ? "4. 常用快捷键" : "4. Keyboard Shortcuts"}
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

            <div className="guide-shortcut-group">
              <div className="guide-shortcut-grid">
                {coreShortcuts.map((item) => {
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

            <div className="guide-callout">
              {isZh
                ? "以上为高频核心快捷键，已实时同步你在「设置 → 快捷键」中的自定义修改；完整快捷键列表（含复制、分屏、字号缩放等）请点击右上角「自定义快捷键」查看与编辑。"
                : "These core shortcuts reflect your live configuration in Settings → Keymap. Click \"Customize Shortcuts\" above to view or rebind the full list."}
            </div>
          </section>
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
          </div>
          <button type="button" className="ij-btn primary" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
};
