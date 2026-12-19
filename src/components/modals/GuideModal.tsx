/**
 * @file 应用内置快速使用指南弹窗组件。
 * 根据当前界面语言展示设备连接、包名别名、筛选语法、工具栏交互与 macOS 快捷键速查说明。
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
        ["tag=:MainActivity", "= 精确匹配 Tag（不含前缀后缀）"],
        ["tag~:^Http.*  或  /regex/", "~ 或 /.../ 使用正则表达式匹配"],
        ["-tag:Chatty  /  -package:eu", "- 前缀取反排除指定条件"],
        ["level:warn  /  level=:error", "默认匹配该级别及以上；=: 仅匹配精确级别"],
        ["age:30s / 5m / 2h / 1d", "仅显示最近指定时间内的日志"],
        ["is:crash / is:stacktrace / is:firebase", "匹配崩溃异常、堆栈或 Firebase 日志"],
        ["pid:1234  /  tid:5", "按进程 ID / 线程 ID 精确筛选"],
        ["buffer:crash  /  buf:main", "按日志缓冲区筛选 (main/system/crash/events/radio)"],
        ['name:"支付链路"  (tag:Pay | level:error)', "自定义筛选名 + & / | / () 逻辑组合"],
      ]
    : [
        ["package:mine / tag:OkHttp", "Substring match on package alias or tag"],
        ["tag=:MainActivity", "= Exact match on field"],
        ["tag~:^Http.*  or  /regex/", "~ or /.../ Regular expression match"],
        ["-tag:Chatty  /  -package:eu", "- Negation to exclude matching logs"],
        ["level:warn  /  level=:error", "Minimum severity level; =: for exact level"],
        ["age:30s / 5m / 2h / 1d", "Logs within relative time window"],
        ["is:crash / is:stacktrace / is:firebase", "Match crashes, stacktraces, or Firebase logs"],
        ["pid:1234  /  tid:5", "Exact process ID / thread ID match"],
        ["buffer:crash  /  buf:main", "Filter by log buffer (main/system/crash/events/radio)"],
        ['name:"Pay Flow"  (tag:Pay | level:error)', "Display name + &, |, () boolean logic"],
      ];

  // 按当前语言与操作系统准备常用快捷键速查行：[快捷键组合, 功能描述]
  const m = MOD_KEY_LABEL;
  const shortcutRows = isZh
    ? [
        [`${m} + T / ${m} + W`, "新建标签页 / 关闭当前分屏或标签页"],
        [`${m} + D / ${m} + Shift + D`, "向右分屏 / 向下分屏"],
        [`${m} + F`, "在当前日志视图中查找（支持大小写与正则）"],
        [`${m} + K`, "清空当前日志视图及设备缓冲区"],
        [`Shift + 点击 / ${m} + C`, "连续多选多行日志并格式化复制"],
        ["Ctrl + Space / Alt + /", "在筛选框中唤起智能自动补全"],
        [`${m} + + / ${m} + - / ${m} + ,`, "放大字号 / 缩小字号 / 打开设置"],
        [`${m} + 1~9 / ${m} + 0`, "切换标签页 / 重置默认字号 (12px)"],
        [`${m} + L / Esc`, "聚焦筛选框 / 关闭弹窗或菜单"],
        [`${m} + B / ↑↓`, "添加或取消书签 / 上下移动选中行"],
      ]
    : [
        [`${m} + T / ${m} + W`, "New tab / Close split pane or tab"],
        [`${m} + D / ${m} + Shift + D`, "Split Right / Split Down"],
        [`${m} + F`, "Find in current log view (Case / Regex)"],
        [`${m} + K`, "Clear log view and device buffer"],
        [`Shift + Click / ${m} + C`, "Select multiple rows and copy formatted lines"],
        ["Ctrl + Space / Alt + /", "Trigger query autocomplete"],
        [`${m} + + / ${m} + - / ${m} + ,`, "Zoom font in / out / Open Settings"],
        [`${m} + 1~9 / ${m} + 0`, "Switch tab / Reset font size (12px)"],
        [`${m} + L / Esc`, "Focus filter bar / Close modal or menu"],
        [`${m} + B / ↑↓`, "Toggle bookmark / Move selected row"],
      ];

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card wide" onMouseDown={(e) => e.stopPropagation()}>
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
              {isZh ? "1. 设备连接与包名别名 (package:mine)" : "1. Device Connection & Package Aliases"}
            </div>
            <div>
              {isZh ? (
                <>
                  • 自动探测本机 ADB 并实时监听 USB 真机与模拟器；点击设备下拉框旁的 <strong>Wi-Fi 图标</strong> 可无线配对/连接（<code>adb pair</code> / <code>adb connect</code>）。<br />
                  • 工具栏自带 <code>mine</code> 芯片，点击最右侧的 <strong>配置图标</strong> 可为 <code>mine</code> 绑定包名，也可手动新增如 <code>eu</code>、<code>us</code>、<code>dev</code> 等自定义别名（支持通配符如 <code>com.app.eu*</code> 及多包名绑定）。<br />
                  • 在任意日志行上 <strong>右键 → 绑定到别名</strong> 即可一键把该包名加入对应别名。
                </>
              ) : (
                <>
                  • Auto-detects ADB and monitors USB devices and emulators in real time; click the <strong>Wi-Fi icon</strong> next to the device picker to run <code>adb connect</code> / <code>adb pair</code>.<br />
                  • Click the <strong>alias config icon</strong> next to the <code>mine</code> chip to bind packages to <code>mine</code> or manually add custom aliases (e.g. <code>eu</code>, <code>us</code>, wildcards like <code>com.app.eu*</code>).<br />
                  • Right-click any log row → <strong>Bind to alias</strong> for 1-click assignment.
                </>
              )}
            </div>
          </div>

          {/* 2. 筛选查询语法 */}
          <div style={sectionStyle}>
            <div style={headingStyle}>
              {isZh ? "2. 筛选查询语法（1:1 对标 Android Studio）" : "2. Query Syntax (1:1 Android Studio)"}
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

          {/* 3. 左侧工具栏与日志交互 */}
          <div style={sectionStyle}>
            <div style={headingStyle}>
              {isZh ? "3. 左侧工具栏与日志交互说明" : "3. Toolbar & Log Interactions"}
            </div>
            <div>
              {isZh ? (
                <>
                  • <strong>左侧垂直工具栏</strong>（从上到下）：清空日志、暂停/恢复、重启日志流、滚到底部、上/下一个堆栈跳转、自动换行、视图列配置（Standard / Compact / 自定义列）、向右/向下分屏、设备截屏（支持直接复制图片）、设备录屏（MP4）、导出/导入（100% 兼容 Android Studio 的 <code>.logcat</code> 文件与 <code>.txt</code>）。<br />
                  • <strong>列宽调整与折叠</strong>：可直接拖拽表头 <code>Tag</code> / <code>包名</code> 分隔线调整列宽；右键菜单支持「仅看/屏蔽 Tag 或包名」、「折叠此类日志」、以及对含 JSON 的日志行点击 <code>{"{JSON}"}</code> 格式化预览。<br />
                  • <strong>堆栈源码跳转</strong>：在设置中填写「项目源码根目录」与「外部编辑器命令（如 <code>code -g {"{file}:{line}"}</code>）」后，点击堆栈中的蓝色 <code>(MainActivity.kt:42)</code> 即可直接打开源码并定位行号。
                </>
              ) : (
                <>
                  • <strong>Left Toolbar</strong> (top to bottom): Clear, Pause/Resume, Restart, Scroll to End, Prev/Next Stack Trace, Soft-Wrap, Formatting Options (Standard / Compact / Modify Views), Split Right/Down, Screenshot (copy/save PNG), Screen Record (MP4), Export/Import Android Studio <code>.logcat</code> &amp; <code>.txt</code>.<br />
                  • <strong>Resizable Columns &amp; Folding</strong>: Drag column dividers on <code>Tag</code> / <code>Package</code> headers; right-click rows to filter/ignore, fold repetitive lines, or click <code>{"{JSON}"}</code> to inspect formatted JSON.<br />
                  • <strong>Stack Trace Jump</strong>: Set Project Source Root &amp; External Editor Command in Settings to jump straight to <code>(MainActivity.kt:42)</code>.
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
