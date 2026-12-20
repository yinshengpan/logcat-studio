/**
 * @file 应用内置快速使用指南弹窗组件。
 * 根据当前界面语言展示设备连接、包名别名、筛选语法、核心功能与快捷键速查说明。
 */
import React from "react";
import { BookOpen, X } from "lucide-react";
import { I18nMessages } from "../../i18n";
import { MOD_KEY_LABEL, OS_NAME_LABEL } from "../../utils/platform";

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
        className="modal-card wide"
        role="dialog"
        aria-modal="true"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
            <BookOpen size={15} />
            {t.guideModalTitle}
          </span>
          <button className="icon-btn" title={t.close} onClick={onClose}>
            <X size={15} />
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
                  • <strong>ADB 路径复用与全局配置</strong>：全局配置入口为 <strong>设置 → ADB 与工具链 → ADB 路径</strong>（<code>{m} + ,</code>），支持直接填写 <code>adb</code> 可执行文件或所在目录（如 <code>.../platform-tools</code>）。留空时按以下顺序自动探测：<code>ANDROID_HOME</code> / <code>ANDROID_SDK_ROOT</code> → 平台默认 SDK 与包管理器目录（macOS：<code>~/Library/Android/sdk</code>、<code>/opt/homebrew/bin</code>、<code>/usr/local/bin</code>、<code>/usr/bin</code>；Windows：<code>%LOCALAPPDATA%\Android\Sdk</code>、Scoop、Chocolatey）→ 系统 <code>PATH</code> → 可执行文件同级便携目录（<code>./</code>、<code>./platform-tools</code>、<code>./adb</code>）→ 随包内置官方 <code>adb</code>。设置页下方会实时显示当前<strong>来源徽章</strong>（手动指定 / 系统 SDK / 内置 ADB）与<strong>生效路径</strong>；与 Android Studio 使用同一 <code>adb</code>（或同主版本）并共享默认 <code>5037</code> 端口可复用同一 <code>adb server</code>，避免互相重启连接。点击设备下拉框旁的 <strong>Wi-Fi 图标</strong> 可无线配对或连接（<code>adb pair</code> / <code>adb connect</code>）。<br />
                  • <strong>包名别名与互斥筛选</strong>：默认仅预置 <code>mine</code> 别名（在设置中配置<strong>源码根目录</strong>后会自动探测项目 <code>applicationId</code> 并合并到 <code>mine</code>）。点击 <code>mine</code> 右侧 <strong>配置图标</strong> 可手动绑定包名，或按需新增自定义别名（如 <code>dev</code>、<code>staging</code>、<code>demo</code>，支持通配符如 <code>com.example.*</code> 及多包名绑定）；点击别名芯片或<strong>抓取前台应用</strong>按钮会自动替换掉上一次的正向 <code>package:</code> 条件，同时保留 <code>level:</code> / <code>tag:</code> / <code>-package:</code> 等其他筛选。也可在任意日志行上 <strong>右键 → 绑定到别名</strong> 一键添加。
                </>
              ) : (
                <>
                  • <strong>ADB Resolution &amp; Global Config</strong>: Configure globally under <strong>Settings → ADB &amp; Toolchain → ADB Path</strong> (<code>{m} + ,</code>); accepts either the <code>adb</code> binary path or its directory (e.g. <code>.../platform-tools</code>). When left empty, it resolves in order: <code>ANDROID_HOME</code> / <code>ANDROID_SDK_ROOT</code> → platform SDK &amp; package manager paths (macOS: <code>~/Library/Android/sdk</code>, <code>/opt/homebrew/bin</code>, <code>/usr/local/bin</code>, <code>/usr/bin</code>; Windows: <code>%LOCALAPPDATA%\Android\Sdk</code>, Scoop, Chocolatey) → system <code>PATH</code> → portable dirs next to the binary (<code>./</code>, <code>./platform-tools</code>, <code>./adb</code>) → bundled official <code>adb</code>. The Settings pane shows the live <strong>source badge</strong> (Custom / System SDK / Bundled) and <strong>active path</strong>; reusing the same <code>adb</code> binary (or major version) on default port <code>5037</code> shares the running <code>adb server</code> with Android Studio without restarts. Click the <strong>Wi-Fi icon</strong> next to the device picker for <code>adb pair</code> / <code>adb connect</code>.<br />
                  • <strong>Package Aliases &amp; Exclusive Switching</strong>: Only <code>mine</code> is built in by default (setting <strong>Source Root</strong> auto-detects project <code>applicationId</code>s and merges them into <code>mine</code>). Click the <strong>alias config icon</strong> next to the <code>mine</code> chip to bind packages or create custom aliases (e.g. <code>dev</code>, <code>staging</code>, wildcards like <code>com.example.*</code>, and multi-package bindings). Clicking an alias chip or the <strong>foreground app</strong> button cleanly replaces any previous positive <code>package:</code> filter while preserving other conditions (<code>level:</code>, <code>tag:</code>, <code>-package:</code>). Right-click any log row → <strong>Bind to alias</strong> for 1-click assignment.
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
                  • <strong>右键筛选与行操作</strong>：右键日志行支持 <strong>仅看 PID</strong> / 仅看或屏蔽 Tag、仅看包名、按时间前后/区间筛选、绑定包名别名、按 Tag 折叠同类日志、强制停止/重启进程及 <strong>R8 Retrace</strong> 堆栈还原。<br />
                  • <strong>智能行尾 <code>{"{JSON}"}</code> 预览与浮层定位</strong>：自动识别行尾有效 JSON 对象/数组（忽略 <code>[pid]</code>、空容器与纯标量噪声）一键美化查看；向上滚读或暂停时，右下角出现悬浮 <strong>回到底部 / N 条新日志</strong> 药丸提示，点击即刻跳回最新日志。<br />
                  • <strong>崩溃 / ANR 汇总与详情面板</strong>：底部工具窗口按 Java Crash、Native Crash（支持 Scudo / ART Abort 识别及 tombstone 自动去重）与 ANR（自动归并 <code>ActivityManager</code> / <code>AnrHelper</code> / <code>InputDispatcher</code> 重复上报）分类汇总，并支持查看单行详情与 <code>Mapping</code> 还原混淆堆栈。<br />
                  • <strong>纯 Rust Mars Xlog 解密</strong>：点击顶栏钥匙图标可解密单文件或整目录 <code>.xlog</code>，支持按 App 管理本地私钥档案（不随配置导出），也可直接拖拽 <code>.xlog</code> 文件或目录到窗口打开。<br />
                  • <strong>标签栏、分屏与工具栏</strong>：标签页支持<strong>中键关闭</strong>、<strong>双击空白处新建</strong>（Windows/Linux）、<strong>拖拽排序</strong>与双击重命名；多分屏可开启顶栏<strong>时间轴同步</strong>联动对齐时间戳；单设备默认环形缓存为 <strong>20 MB</strong>（可在设置中调整为 1–256 MB）；左侧工具栏集成清空、暂停、重启流、自动换行、视图定制、截屏/录屏（MP4）与 <code>.logcat</code>/<code>.txt</code> 导入导出；配置源码根目录与编辑器命令后，点击堆栈蓝色 <code>(File.kt:42)</code> 可直达源码。
                </>
              ) : (
                <>
                  • <strong>Context-Menu Filtering &amp; Actions</strong>: Right-click any row to <strong>Filter by PID</strong>, filter/hide Tag, filter Package, filter by time range (from/to/±5s), bind to alias, fold similar lines, run process actions, or run <strong>R8 Retrace</strong>.<br />
                  • <strong>Smart Tail <code>{"{JSON}"}</code> Preview &amp; Latest Pill</strong>: Detects meaningful trailing JSON objects/arrays (ignoring <code>[pid]</code>, empty containers, and scalar noise) for 1-click formatted inspection; when scrolled up or paused, a floating <strong>Latest / N new</strong> pill jumps right back to the bottom.<br />
                  • <strong>Crash / ANR Summary &amp; Inspector</strong>: Bottom tool window groups Java Crashes, Native Crashes (including Scudo / ART Abort detection &amp; automatic tombstone deduplication), and ANRs (deduplicating <code>ActivityManager</code> / <code>AnrHelper</code> / <code>InputDispatcher</code> reports), alongside row inspection and R8 <code>Mapping</code> retrace.<br />
                  • <strong>Pure-Rust Mars Xlog Decryption</strong>: Click the top-bar key icon to decrypt a single <code>.xlog</code> file or an entire folder with local per-app private key profiles (excluded from config exports), or drag and drop <code>.xlog</code> files/folders directly onto the window.<br />
                  • <strong>Tabs, Split Panes &amp; Toolbar</strong>: <strong>Middle-click</strong> a tab to close, <strong>double-click blank area</strong> for a new tab (Windows/Linux), <strong>drag</strong> to reorder, or double-click a title to rename; toggle <strong>Sync Time</strong> to align timestamps across split panes. Default per-device ring buffer is <strong>20 MB</strong> (configurable 1–256 MB in Settings). Left toolbar provides Clear, Pause, Restart, Soft-Wrap, View Formatting, Screenshot/Record (MP4), <code>.logcat</code>/<code>.txt</code> Import/Export, and clickable <code>(File.kt:42)</code> source jump.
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

        <div className="modal-footer">
          <button className="ij-btn primary" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
};
