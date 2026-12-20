/**
 * @file 应用内置快速使用指南弹窗组件。
 * 根据当前界面语言展示设备连接、包名别名、筛选语法、核心功能与快捷键速查说明。
 */
import React, { useId, useRef } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { BookOpen, ExternalLink, X } from "lucide-react";
import { I18nMessages } from "../../i18n";
import { MOD_KEY_LABEL, OS_NAME_LABEL } from "../../utils/platform";
import { GITHUB_REPO_URL } from "../../utils/updateCheck";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { GitHubIcon } from "../Icons";

/** GuideModal 组件的入参定义。 */
interface GuideModalProps {
  /** 国际化文案字典对象。 */
  t: I18nMessages;
  /** 当前界面生效语言（决定指南正文采用中文或英文条目）。 */
  lang: "zh" | "en";
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
}

/**
 * 使用指南与快捷键速查弹窗组件。
 * @param props 组件属性
 * @param props.t 国际化文案对象
 * @param props.lang 当前展示语言（"zh" 或 "en"）
 * @param props.onClose 关闭弹窗回调
 */
export const GuideModal: React.FC<GuideModalProps> = ({ t, lang, onClose }) => {
  const isZh = lang === "zh";
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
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

  // 按当前语言与操作系统准备常用快捷键速查行：[快捷键组合, 功能描述]
  const m = MOD_KEY_LABEL;
  const shortcutRows = isZh
    ? [
        [`${m} + T / ${m} + W`, "新建标签页 / 关闭当前分屏或标签页"],
        [`${m} + D / ${m} + Shift + D`, "向右分屏 / 向下分屏"],
        [`${m} + F`, "当前视图查找（支持大小写与正则）"],
        ["Enter / Shift + Enter", "查找下 / 上一个匹配"],
        [`${m} + K`, "清空日志视图及设备缓冲区"],
        ["↑ / ↓ / Shift + ↑/↓", "移动选中行 / 扩展连续多选"],
        [`Shift + 点击 / ${m} + C`, "范围多选日志 / 格式化复制选中行"],
        ["Ctrl + Space / Alt + /", "筛选框智能自动补全"],
        [`${m} + + / ${m} + - / ${m} + ,`, "放大 / 缩小字号 / 打开设置"],
        [`${m} + 1~9 / ${m} + 0`, "切换标签页 / 重置默认字号 (12px)"],
        [`${m} + L / ${m} + B`, "聚焦筛选框 / 切换行书签"],
        [`${m} + Enter / Esc`, "设置页保存并关闭 / 关闭弹窗或菜单"],
      ]
    : [
        [`${m} + T / ${m} + W`, "New tab / Close split pane or tab"],
        [`${m} + D / ${m} + Shift + D`, "Split Right / Split Down"],
        [`${m} + F`, "Find in current view (Case / Regex)"],
        ["Enter / Shift + Enter", "Next / previous find match"],
        [`${m} + K`, "Clear log view and device buffer"],
        ["↑ / ↓ / Shift + ↑/↓", "Move selection / Extend row selection"],
        [`Shift + Click / ${m} + C`, "Range select / Copy selected lines"],
        ["Ctrl + Space / Alt + /", "Trigger query autocomplete"],
        [`${m} + + / ${m} + - / ${m} + ,`, "Zoom font in / out / Open Settings"],
        [`${m} + 1~9 / ${m} + 0`, "Switch tab / Reset font size (12px)"],
        [`${m} + L / ${m} + B`, "Focus filter bar / Toggle bookmark"],
        [`${m} + Enter / Esc`, "Save & close Settings / Close modal"],
      ];

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={cardRef}
        tabIndex={-1}
        className="modal-card wide"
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
                  • <strong>ADB 与设备连接</strong>：自动优先使用本机 Android SDK / <code>PATH</code> 中的 <code>adb</code>，未找到时回退内置 <code>adb</code>（复用 <code>5037</code> 端口，与 Android Studio 共存）；可在 <strong>设置（<code>{m} + ,</code>）→ ADB 路径</strong> 手动指定并查看生效来源。点击设备栏旁的 <strong>Wi-Fi 图标</strong> 可无线配对或连接（<code>adb pair</code> / <code>adb connect</code>）。<br />
                  • <strong>包名别名与互斥筛选</strong>：默认预置 <code>mine</code>（配置<strong>源码根目录</strong>后自动识别项目 <code>applicationId</code>）；点击右侧<strong>配置图标</strong>可绑定包名或新增自定义别名（支持 <code>com.example.*</code> 通配符与多包名），也可在日志行 <strong>右键 → 绑定到别名</strong>。点击别名或<strong>抓取前台应用</strong>会自动替换上一次正向 <code>package:</code> 条件，同时保留其他筛选。
                </>
              ) : (
                <>
                  • <strong>ADB &amp; Wireless Connection</strong>: Auto-detects system Android SDK / <code>PATH</code> <code>adb</code> and falls back to the bundled <code>adb</code> (sharing port <code>5037</code> with Android Studio); override or inspect the active path under <strong>Settings (<code>{m} + ,</code>) → ADB Path</strong>. Click the <strong>Wi-Fi icon</strong> next to the device picker for <code>adb pair</code> / <code>adb connect</code>.<br />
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
                  • <strong>右键筛选与行操作</strong>：右键日志行可快速按 PID / Tag / 包名 / 时间区间筛选，或执行屏蔽、按 Tag 折叠、绑定别名、强停/重启进程及 <strong>R8 Retrace</strong> 还原。<br />
                  • <strong>JSON 预览与快速回底</strong>：自动识别行尾 <code>{"{JSON}"}</code> 一键美化查看；向上滚读或暂停时，点击右下角悬浮 <strong>回到底部</strong> 药丸即可跳回最新日志。<br />
                  • <strong>崩溃 / ANR 汇总与详情</strong>：底部面板自动归类去重 Java / Native Crash 与 ANR，支持单行详情查看与 <code>Mapping</code> 堆栈还原。<br />
                  • <strong>Mars Xlog 解密</strong>：点击顶栏钥匙图标或直接拖入 <code>.xlog</code> 文件/目录即可解密查看，支持按 App 本地管理私钥。<br />
                  • <strong>标签、分屏与常用工具</strong>：标签页支持拖拽排序、双击重命名与中键关闭；多分屏可开启<strong>时间轴同步</strong>；侧栏内置视图定制、截屏/录屏（MP4）及 <code>.logcat</code>/<code>.txt</code> 导入导出；配置源码根目录后点击蓝色 <code>(File.kt:42)</code> 可直达源码。
                </>
              ) : (
                <>
                  • <strong>Context Menu &amp; Row Actions</strong>: Right-click any row to filter by PID, Tag, Package, or time range, hide/fold tags, bind aliases, stop/restart processes, or run <strong>R8 Retrace</strong>.<br />
                  • <strong>JSON Preview &amp; Jump to Latest</strong>: Detects trailing <code>{"{JSON}"}</code> for 1-click formatted viewing; while scrolled up or paused, click the floating <strong>Latest</strong> pill to jump back.<br />
                  • <strong>Crash / ANR Summary &amp; Inspector</strong>: Bottom panel groups and deduplicates Java/Native Crashes and ANRs, with row details and R8 <code>Mapping</code> retrace.<br />
                  • <strong>Mars Xlog Decryption</strong>: Click the top-bar key icon or drag and drop <code>.xlog</code> files/folders to decrypt, with local per-app private key profiles.<br />
                  • <strong>Tabs, Splits &amp; Tools</strong>: Drag to reorder tabs, double-click to rename, or middle-click to close; toggle <strong>Sync Time</strong> across splits; toolbar includes view formatting, Screenshot/Record (MP4), and <code>.logcat</code>/<code>.txt</code> import/export; click <code>(File.kt:42)</code> to jump to source once Source Root is set.
                </>
              )}
            </div>
          </div>

          {/* 4. 常用快捷键 */}
          <div style={sectionStyle}>
            <div style={headingStyle}>
              {isZh ? `4. 常用快捷键 (${OS_NAME_LABEL})` : `4. Keyboard Shortcuts (${OS_NAME_LABEL})`}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "4px 12px" }}>
              {shortcutRows.map(([k, d]) => (
                <div key={k} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <code className="mono" style={{ color: "var(--text-primary)", fontSize: 11.5 }}>
                    {k}
                  </code>
                  <span style={{ color: "var(--text-secondary)", fontSize: 11.5, textAlign: "right" }}>
                    {d}
                  </span>
                </div>
              ))}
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
