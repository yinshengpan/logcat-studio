/**
 * @file 应用内置快速使用指南弹窗组件。
 * 根据当前界面语言展示设备连接、包名别名、筛选语法、核心功能与快捷键速查说明。
 */
import React, { useId, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { BookOpen, ExternalLink, Keyboard, X } from "lucide-react";
import type { ShortcutActionId } from "../../types";
import { I18nMessages } from "../../i18n";
import { DEFAULT_KEYMAP, formatShortcutCaps } from "../../utils/keymap";
import { IS_MAC } from "../../utils/platform";
import { GITHUB_REPO_URL } from "../../utils/updateCheck";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { GitHubIcon } from "../Icons";

interface CoreShortcutItem {
  id: string;
  desc: string;
  actionId: ShortcutActionId;
}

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
  const [shortcutOs, setShortcutOs] = useState<"mac" | "win">(() => (IS_MAC ? "mac" : "win"));
  useFocusTrap(cardRef, true, { onEscape: onClose });

  // 各指南区块的统一样式
  const sectionStyle: React.CSSProperties = {
    border: "1px solid var(--border-subtle)",
    borderRadius: 7,
    padding: "10px 12px",
    background: "var(--bg-editor)",
    display: "flex",
    flexDirection: "column",
    gap: 6,
  };

  // 各指南区块的小标题样式
  const headingStyle: React.CSSProperties = {
    fontWeight: 600,
    fontSize: 12.5,
    color: "var(--accent)",
    display: "flex",
    alignItems: "center",
    gap: 6,
  };

  // 按当前语言准备查询语法速查行：[示例表达式, 含义说明]
  const syntaxRows = isZh
    ? [
        ["package:mine / tag:OkHttp", "按包名别名或 Tag 包含匹配"],
        ["tag=:MainActivity", "= 精确匹配字段内容"],
        ["tag~:^Http.*  或  /regex/", "~ 或 /.../ 正则表达式匹配"],
        ["-tag:Chatty  /  -package:com.android.systemui", "- 前缀取反排除指定条件"],
        ["level:warn  /  level=:error", "匹配该级别及以上；=: 仅匹配精确级别"],
        ["age:5m  /  from:12:00:00  to:12:05:00", "按相对时间或起止时间区间筛选"],
        ["is:crash / is:stacktrace / is:firebase", "匹配崩溃、堆栈或 Firebase 日志"],
        ["pid:1234  /  tid:5", "按进程 ID / 线程 ID 精确筛选"],
        ["buffer:crash  /  buf:main", "按日志缓冲区筛选：main / system / crash / events / radio"],
        ['name:"支付链路"  (tag:Pay | level:error)', "自定义筛选名 + & / | / () 逻辑组合"],
      ]
    : [
        ["package:mine / tag:OkHttp", "Substring match on package alias or tag"],
        ["tag=:MainActivity", "= Exact match on field"],
        ["tag~:^Http.*  or  /regex/", "~ or /.../ Regular expression match"],
        ["-tag:Chatty  /  -package:com.android.systemui", "- Negation to exclude matching logs"],
        ["level:warn  /  level=:error", "Minimum severity level; =: for exact level"],
        ["age:5m  /  from:12:00:00  to:12:05:00", "Filter by relative window or time range"],
        ["is:crash / is:stacktrace / is:firebase", "Match crashes, stacktraces, or Firebase logs"],
        ["pid:1234  /  tid:5", "Exact process ID / thread ID match"],
        ["buffer:crash  /  buf:main", "Filter by log buffer: main / system / crash / events / radio"],
        ['name:"Pay Flow"  (tag:Pay | level:error)', "Display name + &, |, () boolean logic"],
      ];

  // 精简保留 8 个高频核心快捷键，动态读取当前生效的 Keymap 配置
  const isMacView = shortcutOs === "mac";
  const settingsCaps = formatShortcutCaps(keymap.openSettings, IS_MAC);
  const settingsShortcutLabel =
    settingsCaps.length > 0 ? settingsCaps.join(IS_MAC ? " " : " + ") : t.keymapUnassigned;
  const coreShortcuts: CoreShortcutItem[] = [
    { id: "newTab", actionId: "newTab", desc: t.keymapActNewTab },
    { id: "focusQuery", actionId: "focusQuery", desc: t.keymapActFocusQuery },
    { id: "findInPane", actionId: "findInPane", desc: t.keymapActFindInPane },
    { id: "clearLogcat", actionId: "clearLogcat", desc: t.keymapActClearLogcat },
    { id: "splitRight", actionId: "splitRight", desc: t.keymapActSplitRight },
    { id: "triggerAutocomplete", actionId: "triggerAutocomplete", desc: t.keymapActTriggerAutocomplete },
    { id: "toggleBookmark", actionId: "toggleBookmark", desc: t.keymapActToggleBookmark },
    {
      id: "openSettings",
      actionId: "openSettings",
      desc: t.keymapActOpenSettings,
    },
  ];

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={cardRef}
        tabIndex={-1}
        className="modal-card wide"
        style={{ width: 760 }}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span id={titleId} style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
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

        <div className="modal-body" style={{ gap: 10, fontSize: 12, lineHeight: 1.55 }}>
          {/* 1. 设备连接与包名别名 */}
          <div style={sectionStyle}>
            <div style={headingStyle}>
              {isZh ? "1. 设备连接与包名别名" : "1. Device Connection & Package Aliases"}
            </div>
            <div>
              {isZh ? (
                <>
                  • <strong>ADB 与设备连接</strong>：自动优先使用本机 Android SDK / <code>PATH</code> 中的 <code>adb</code>，未找到时回退内置 <code>adb</code>（复用 <code>5037</code> 端口，与 Android Studio 共存）；可在 <strong>设置（<code>{settingsShortcutLabel}</code>）→ ADB 路径</strong> 手动指定并查看生效来源。点击设备栏旁的 <strong>Wi-Fi 图标</strong> 可无线配对或连接（<code>adb pair</code> / <code>adb connect</code>）。<br />
                  • <strong>包名别名与互斥筛选</strong>：默认预置 <code>mine</code>（配置<strong>源码根目录</strong>后自动识别项目 <code>applicationId</code>）；点击右侧<strong>配置图标</strong>可绑定包名或新增自定义别名（支持 <code>com.example.*</code> 通配符与多包名），也可在日志行 <strong>右键 → 绑定到别名</strong>。点击别名或<strong>抓取前台应用</strong>会自动替换上一次正向 <code>package:</code> 条件，同时保留其他筛选。
                </>
              ) : (
                <>
                  • <strong>ADB &amp; Wireless Connection</strong>: Auto-detects system Android SDK / <code>PATH</code> <code>adb</code> and falls back to the bundled <code>adb</code> (sharing port <code>5037</code> with Android Studio); override or inspect the active path under <strong>Settings (<code>{settingsShortcutLabel}</code>) → ADB Path</strong>. Click the <strong>Wi-Fi icon</strong> next to the device picker for <code>adb pair</code> / <code>adb connect</code>.<br />
                  • <strong>Package Aliases &amp; Switching</strong>: Built-in <code>mine</code> auto-detects project <code>applicationId</code>s when <strong>Source Root</strong> is set; click the <strong>config icon</strong> next to it to bind packages or add custom aliases (supports <code>com.example.*</code> wildcards &amp; multi-package bindings), or right-click a row → <strong>Bind to alias</strong>. Clicking an alias chip or <strong>foreground app</strong> replaces the previous positive <code>package:</code> filter while keeping other conditions.
                </>
              )}
            </div>
          </div>

          {/* 2. 筛选查询语法 */}
          <div style={sectionStyle}>
            <div style={headingStyle}>
              {isZh ? "2. 筛选查询语法" : "2. Query Syntax"}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "4px 12px" }}>
              {syntaxRows.map(([code, desc]) => (
                <div key={code} style={{ display: "flex", flexDirection: "column", padding: "2px 0" }}>
                  <code className="mono" style={{ color: "var(--syn-key)", fontSize: 11.5 }}>
                    {code}
                  </code>
                  <span style={{ color: "var(--text-secondary)", fontSize: 11.5 }}>{desc}</span>
                </div>
              ))}
            </div>
          </div>

          {/* 3. 核心功能与高效交互 */}
          <div style={sectionStyle}>
            <div style={headingStyle}>
              {isZh ? "3. 核心功能与高效交互" : "3. Core Features & Interactions"}
            </div>
            <div>
              {isZh ? (
                <>
                  • <strong>右键筛选与行操作</strong>：右键日志行可快速按 PID / Tag / 包名 / 时间区间筛选，或执行屏蔽、按 Tag 折叠、绑定别名、强停/重启进程及 <strong>R8 Retrace</strong> 还原；筛选栏自动保留最近 <strong>20 条</strong>去重历史，点击星标可永久收藏并置顶。<br />
                  • <strong>JSON 预览与快速回底</strong>：自动识别正文任意位置（开头/中间/末尾）的结构化 JSON，<code>{"{JSON}"}</code> 标签固定在正文开头（免横向滚动，不污染复制）一键美化查看；向上滚读或暂停时，点击右下角悬浮 <strong>回到底部</strong> 药丸即可跳回最新日志。<br />
                  • <strong>崩溃 / ANR 汇总与详情</strong>：底部面板自动归类去重 Java / Native Crash 与 ANR，支持单行详情查看与 <code>Mapping</code> 堆栈还原（可在左侧工具栏 <strong>Mapping 图标</strong> 或底部状态栏一键切换不同版本的 <code>mapping.txt</code> 与最近记录）。<br />
                  • <strong>设备文件、ADB 工具箱与 Xlog 解密</strong>：点击顶栏<strong>目录树图标</strong>在右侧停靠展开类似 Android Studio 的<strong>设备文件浏览器</strong>（收起再开保留状态，展示修改时间与大小、悬停文件名可看权限，支持右键菜单、多用户 <code>run-as</code> 沙盒探测并可一键在左侧打开 <code>.log</code> / 解密 <code>.xlog</code>）；点击<strong>扳手图标</strong>打开 ADB 工具箱（应用管理直接展示应用名并支持拖入 <code>.apk</code> 安装、调试与代理含设备概览与开发者开关、页面与输入含顶层 Activity 与 DeepLink）；点击<strong>钥匙图标</strong>或拖入 <code>.xlog</code> 解密查看。<br />
                  • <strong>应用存储检查器（独立窗口）</strong>：点击顶栏<strong>数据库图标</strong>，或在设备文件浏览器右键/双击 <code>.db</code> / <code>.sqlite</code> / <code>shared_prefs/*.xml</code> / <code>.preferences_pb</code>（亦支持直接拖入 <code>.db</code> / <code>.sqlite</code> / <code>.xml</code> / <code>.preferences_pb</code> / <code>.pb</code>），在独立窗口以只读快照模式查看 <strong>SQLite</strong>（自动连带 <code>-wal</code> 并在独立临时快照中重放且绝不修改原文件、分页排序筛选、Schema DDL、支持 <code>Cmd/Ctrl+Enter</code> 运行与 12s 超时中断保护的只读 SQL、导出 CSV/JSON）、<strong>SharedPreferences</strong> 与 <strong>Jetpack DataStore</strong>，可用 <code>Cmd/Ctrl+W</code> 快捷关闭（主窗口关闭自动联动关闭）。<br />
                  • <strong>双向剪贴板同步</strong>：左侧工具栏提供<strong>一键拉取手机剪贴板</strong>与<strong>推送电脑剪贴板</strong>按钮（通过内嵌 <code>app_process</code> DEX 桥直连系统剪贴板，免装辅助 APK）；若小米/OPPO 等机型提示权限被拒，请在开发者选项开启「USB 调试（安全设置）」。<br />
                  • <strong>标签、分屏与常用工具</strong>：标签页支持拖拽排序、双击重命名与中键关闭；多分屏可通过快捷键（<code>Cmd/Ctrl+D</code> / <code>Cmd/Ctrl+Shift+D</code>）快速创建并开启<strong>时间轴同步</strong>；配置导入/导出自动剥离本机路径与外部命令模板；侧栏内置视图定制、截屏、加固版录屏（MP4，含精确 PID 封尾与完整性/时长校验）及 <code>.logcat</code>/<code>.txt</code> 导入导出；配置源码根目录后点击蓝色 <code>(File.kt:42)</code> 可直达源码。
                </>
              ) : (
                <>
                  • <strong>Context Menu &amp; Row Actions</strong>: Right-click any row to filter by PID, Tag, Package, or time range, hide/fold tags, bind aliases, stop/restart processes, or run <strong>R8 Retrace</strong>; the filter bar keeps the latest <strong>20 deduplicated</strong> queries automatically, and starred items stay pinned permanently.<br />
                  • <strong>JSON Preview &amp; Jump to Latest</strong>: Detects structured JSON payloads anywhere in a log message (start, middle, or end) and pins the <code>{"{JSON}"}</code> chip at the start of the message (no horizontal scrolling, never pollutes copy selection); while scrolled up or paused, click the floating <strong>Latest</strong> pill to jump back.<br />
                  • <strong>Crash / ANR Summary &amp; Inspector</strong>: Bottom panel groups and deduplicates Java/Native Crashes and ANRs, with row details and R8 <code>Mapping</code> retrace (switch <code>mapping.txt</code> versions or recent files right from the left sidebar <strong>Mapping</strong> button or status bar).<br />
                  • <strong>Device Explorer, ADB Tools &amp; Mars Xlog</strong>: Click the top-bar <strong>folder-tree icon</strong> to dock an Android Studio-style <strong>Device Explorer</strong> on the right (keeps tree state across toggles, displays Modified time &amp; Size with permissions on hover, context menu, multi-user <code>run-as</code> sandbox access, and 1-click open for <code>.log</code> / decrypt for <code>.xlog</code> right beside your logs); click the <strong>wrench icon</strong> for ADB Tools (App Manager with app names &amp; drag-and-drop <code>.apk</code> install, Debug &amp; Proxy, Activity &amp; Input); click the <strong>key icon</strong> or drag and drop <code>.xlog</code> files/folders to decrypt.<br />
                  • <strong>App Storage Inspector (Standalone Window)</strong>: Click the top-bar <strong>database icon</strong>, right-click/double-click <code>.db</code> / <code>.sqlite</code> / <code>shared_prefs/*.xml</code> / <code>.preferences_pb</code> in Device Explorer, or drag local <code>.db</code> / <code>.sqlite</code> / <code>.xml</code> / <code>.preferences_pb</code> / <code>.pb</code> files into the app to inspect read-only snapshots of <strong>SQLite</strong> (pulls sibling <code>-wal</code> and replays in an isolated temp snapshot without modifying originals, pagination, sorting, filtering, Schema DDL, read-only SQL with <code>Cmd/Ctrl+Enter</code> &amp; 12s timeout interrupt, CSV/JSON export), <strong>SharedPreferences</strong>, and <strong>Jetpack DataStore</strong>; close quickly with <code>Cmd/Ctrl+W</code> (also closes automatically when the main window exits).<br />
                  • <strong>Bidirectional Clipboard Sync</strong>: Left-sidebar buttons let you <strong>pull device clipboard to PC</strong> or <strong>push PC clipboard to device</strong> in one click via an embedded <code>app_process</code> DEX bridge (no helper APK required). On Xiaomi/OPPO ROMs, enable <em>USB debugging (Security settings)</em> if access is denied.<br />
                  • <strong>Tabs, Splits &amp; Tools</strong>: Drag to reorder tabs, double-click to rename, or middle-click to close; split quickly via <code>Cmd/Ctrl+D</code> / <code>Cmd/Ctrl+Shift+D</code> and toggle <strong>Sync Time</strong> across splits; config export/import automatically strips local paths and external editor templates; toolbar includes view formatting, Screenshot, hardened MP4 Record (exact PID finalize &amp; integrity/duration validation), and <code>.logcat</code>/<code>.txt</code> import/export; click <code>(File.kt:42)</code> to jump to source once Source Root is set.
                </>
              )}
            </div>
          </div>

          {/* 4. 常用快捷键（精简高频核心项，动态跟随 Keymap 设置） */}
          <div style={sectionStyle}>
            <div className="guide-shortcut-header">
              <div style={headingStyle}>
                {isZh ? "4. 常用快捷键" : "4. Keyboard Shortcuts"}
              </div>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <div
                  className="ij-segmented"
                  role="radiogroup"
                  aria-label={isZh ? "快捷键平台" : "Shortcut platform"}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={shortcutOs === "mac"}
                    className={`ij-segmented-btn ${shortcutOs === "mac" ? "active" : ""}`}
                    style={{ height: 22, fontSize: 11, padding: "0 9px" }}
                    onClick={() => setShortcutOs("mac")}
                  >
                    macOS{IS_MAC ? (isZh ? " (当前)" : " (Current)") : ""}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={shortcutOs === "win"}
                    className={`ij-segmented-btn ${shortcutOs === "win" ? "active" : ""}`}
                    style={{ height: 22, fontSize: 11, padding: "0 9px" }}
                    onClick={() => setShortcutOs("win")}
                  >
                    Windows / Linux{!IS_MAC ? (isZh ? " (当前)" : " (Current)") : ""}
                  </button>
                </div>
                {onOpenKeymapSettings && (
                  <button
                    type="button"
                    className="ij-btn"
                    style={{ height: 24, fontSize: 11, padding: "0 9px", gap: 4 }}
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

            <div className="guide-shortcut-tip">
              {isZh
                ? "以上为高频核心快捷键，已实时同步你在「设置 → 快捷键」中的自定义修改；完整快捷键列表（含复制、分屏、字号缩放等）请点击右上角「自定义快捷键」查看与编辑。"
                : "These core shortcuts reflect your live configuration in Settings → Keymap. Click \"Customize Shortcuts\" above to view or rebind the full list."}
            </div>
          </div>
        </div>

        <div className="modal-footer" style={{ justifyContent: "space-between" }}>
          <button
            type="button"
            className="ij-btn"
            title={GITHUB_REPO_URL}
            onClick={() => void openUrl(GITHUB_REPO_URL).catch(() => {})}
          >
            <GitHubIcon size={13} />
            <span>{t.guideGithubLink}</span>
            <ExternalLink size={11} strokeWidth={1.6} aria-hidden="true" style={{ opacity: 0.7 }} />
          </button>
          <button type="button" className="ij-btn primary" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
};
