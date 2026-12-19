/**
 * @file 全局设置弹窗组件。
 * 管理界面语言、主题模式、字体大小、单设备缓冲上限、默认查询语句、ADB/编辑器/源码/R8 映射路径、
 * ADB 日志缓冲区、各级别颜色方案以及日志自动折叠规则，支持草稿隔离编辑与一键恢复默认配色。
 */
import React, { useEffect, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FolderOpen, Trash2, X } from "lucide-react";
import { AppSettings, DEFAULT_DARK_COLORS, DEFAULT_LIGHT_COLORS, FoldRule, HighlightRule, LogLevel } from "../../types";
import { I18nMessages } from "../../i18n";

/** SettingsModal 组件的入参定义。 */
interface SettingsModalProps {
  /** 国际化文案字典对象。 */
  t: I18nMessages;
  /** 当前全局生效的应用设置对象。 */
  settings: AppSettings;
  /** 当前全局生效的日志折叠规则列表。 */
  foldRules: FoldRule[];
  /** 当前全局生效的关键词高亮规则列表。 */
  highlightRules: HighlightRule[];
  /** 点击保存后回传更新后的应用设置。 */
  onSaveSettings: (next: AppSettings) => void;
  /** 点击保存后回传更新后的折叠规则列表。 */
  onSaveFoldRules: (rules: FoldRule[]) => void;
  /** 点击保存后回传更新后的高亮规则列表。 */
  onSaveHighlightRules: (rules: HighlightRule[]) => void;
  /** 导出完整配置 JSON 备份回调。 */
  onExportConfig?: () => Promise<void> | void;
  /** 导入完整配置 JSON 备份回调。 */
  onImportConfig?: () => Promise<void> | void;
  /** 当前后端实际探测/生效的 ADB 可执行文件路径（未就绪时为 null）。 */
  adbPathResolved?: string | null;
  /** 配置 JSON 导入成功后的递增版本号，用于触发草稿同步刷新避免保存倒灌覆盖。 */
  importRevision?: number;
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
}

/** 支持订阅的 Android logcat 环形缓冲区列表。 */
const ALL_BUFFERS = ["main", "system", "crash", "events", "radio"];
/** 支持自定义前景色配色的标准 Logcat 日志级别列表。 */
const LOG_LEVELS: LogLevel[] = ["VERBOSE", "DEBUG", "INFO", "WARN", "ERROR", "ASSERT"];

/**
 * 全局应用设置与折叠规则管理弹窗组件。
 * @param props 组件属性
 * @param props.t 国际化文案对象
 * @param props.settings 当前应用设置
 * @param props.foldRules 当前日志折叠规则列表
 * @param props.onSaveSettings 保存应用设置回调
 * @param props.onSaveFoldRules 保存折叠规则回调
 * @param props.onClose 关闭弹窗回调
 */
export const SettingsModal: React.FC<SettingsModalProps> = React.memo(({
  t,
  settings,
  foldRules,
  highlightRules,
  onSaveSettings,
  onSaveFoldRules,
  onSaveHighlightRules,
  onExportConfig,
  onImportConfig,
  adbPathResolved = null,
  importRevision = 0,
  onClose,
}) => {
  // 对嵌套对象（如 darkColors/lightColors/buffers）做深拷贝作为草稿，确保点击取消时不污染外部状态
  const [draft, setDraft] = useState<AppSettings>(() => JSON.parse(JSON.stringify(settings)));
  // 复制折叠规则数组作为草稿，支持在保存前自由增删与开关规则
  const [rules, setRules] = useState<FoldRule[]>(() => foldRules.map((r) => ({ ...r })));
  // 新增折叠规则输入框内容
  const [newRulePattern, setNewRulePattern] = useState("");
  // 新增折叠规则匹配类型（Tag 匹配 / 消息包含 / 正则表达式）
  const [newRuleKind, setNewRuleKind] = useState<FoldRule["kind"]>("tag");
  // 高亮规则草稿
  const [hlRules, setHlRules] = useState<HighlightRule[]>(() => highlightRules.map((r) => ({ ...r })));
  const [newHlPattern, setNewHlPattern] = useState("");
  const [newHlKind, setNewHlKind] = useState<HighlightRule["kind"]>("message_contains");
  const [newHlColor, setNewHlColor] = useState("#3b82f6");
  // 设置页轻量分组 Tab
  const [activeTab, setActiveTab] = useState<"general" | "rules" | "media">("general");
  // 仅当导入配置版本号递增时同步刷新本地草稿，避免普通重渲染冲掉用户未保存的编辑
  const lastImportRevRef = useRef(importRevision);
  useEffect(() => {
    if (importRevision === lastImportRevRef.current) return;
    lastImportRevRef.current = importRevision;
    setDraft(JSON.parse(JSON.stringify(settings)));
    setRules(foldRules.map((r) => ({ ...r })));
    setHlRules(highlightRules.map((r) => ({ ...r })));
  }, [importRevision, settings, foldRules, highlightRules]);

  const addFoldRule = () => {
    if (!newRulePattern.trim()) return;
    setRules((prev) => [
      ...prev,
      {
        id: `fold-${Date.now()}`,
        kind: newRuleKind,
        pattern: newRulePattern.trim(),
        enabled: true,
      },
    ]);
    setNewRulePattern("");
  };

  const addHighlightRule = () => {
    if (!newHlPattern.trim()) return;
    setHlRules((prev) => [
      ...prev,
      {
        id: `hl-${Date.now()}`,
        kind: newHlKind,
        pattern: newHlPattern.trim(),
        bgColor: newHlColor,
        enabled: true,
      },
    ]);
    setNewHlPattern("");
  };

  // 切换 ADB 缓冲区勾选状态；若全部取消则兜底保留 main，避免 logcat 启动参数为空
  const toggleBuffer = (buf: string) => {
    setDraft((prev) => {
      const has = prev.buffers.includes(buf);
      const next = has ? prev.buffers.filter((b) => b !== buf) : [...prev.buffers, buf];
      return { ...prev, buffers: next.length > 0 ? next : ["main"] };
    });
  };

  // 打开系统文件选择器指定自定义 adb 可执行文件路径
  const browseAdb = async () => {
    const picked = await openDialog({ multiple: false, title: t.selectAdbDialogTitle });
    if (typeof picked === "string") {
      setDraft((prev) => ({ ...prev, adbPath: picked }));
    }
  };

  // 打开系统文件选择器指定 R8/ProGuard mapping.txt 混淆映射文件（用于崩溃堆栈反混淆还原）
  const browseMapping = async () => {
    const picked = await openDialog({ multiple: false, title: t.selectMappingDialogTitle });
    if (typeof picked === "string") {
      setDraft((prev) => ({ ...prev, mappingPath: picked }));
    }
  };

  // 打开系统目录选择器指定本地项目源码根目录（用于点击堆栈文件名跳转源码）
  const browseProjectRoot = async () => {
    const picked = await openDialog({
      directory: true,
      multiple: false,
      title: t.selectProjectRootDialogTitle,
    });
    if (typeof picked === "string") {
      setDraft((prev) => ({ ...prev, projectRoot: picked }));
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card wide" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{t.settingsModalTitle}</span>
          <button className="icon-btn" title={t.close} onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        {/* 轻量 Tab 分组导航，减少纵向滚动 */}
        <div className="settings-tabs">
          {(
            [
              { id: "general", label: t.settingsTabGeneral },
              { id: "rules", label: t.settingsTabRules },
              { id: "media", label: t.settingsTabMedia },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`settings-tab ${activeTab === tab.id ? "active" : ""}`}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="modal-body" style={{ gap: 12, minHeight: 370 }}>
          {activeTab === "general" && (
            <>
              {/* 基础外观与性能：语言、主题、字号及单设备缓冲上限 */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.25fr)",
                  gap: 12,
                  alignItems: "end",
                }}
              >
                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    {t.languageLabel}
                  </div>
                  <select
                    className="ij-select"
                    style={{ width: "100%" }}
                    value={draft.language || "auto"}
                    onChange={(e) =>
                      setDraft({ ...draft, language: e.target.value as AppSettings["language"] })
                    }
                  >
                    <option value="auto">{t.langAuto}</option>
                    <option value="zh">{t.langZh}</option>
                    <option value="en">{t.langEn}</option>
                  </select>
                </div>

                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    {t.themeLabel}
                  </div>
                  <select
                    className="ij-select"
                    style={{ width: "100%" }}
                    value={draft.themeMode}
                    onChange={(e) =>
                      setDraft({ ...draft, themeMode: e.target.value as AppSettings["themeMode"] })
                    }
                  >
                    <option value="system">{t.themeAuto}</option>
                    <option value="dark">{t.themeDark}</option>
                    <option value="light">{t.themeLight}</option>
                  </select>
                </div>

                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    {t.fontAndBufferLabel}
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      type="number"
                      min={10}
                      max={22}
                      className="ij-input"
                      style={{ width: 58 }}
                      value={draft.fontSize}
                      onChange={(e) =>
                        setDraft({ ...draft, fontSize: Math.max(10, Math.min(22, Number(e.target.value) || 12)) })
                      }
                    />
                    <input
                      type="number"
                      min={1}
                      max={256}
                      className="ij-input"
                      style={{ width: 64 }}
                      value={draft.maxBufferMb}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          maxBufferMb: Math.max(1, Math.min(256, Number(e.target.value) || 10)),
                        })
                      }
                    />
                    <span style={{ alignSelf: "center", fontSize: 11, color: "var(--text-secondary)", whiteSpace: "nowrap", flexShrink: 0 }}>
                      {t.mbPerDevice}
                    </span>
                  </div>
                </div>
              </div>

              {/* 默认新建标签页筛选条件与 ADB 路径配置 */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                  gap: 12,
                  alignItems: "start",
                }}
              >
                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    {t.defaultFilterLabel}
                  </div>
                  <input
                    className="ij-input mono"
                    style={{ width: "100%" }}
                    placeholder="e.g. package:mine"
                    value={draft.defaultNewTabQuery}
                    onChange={(e) => setDraft({ ...draft, defaultNewTabQuery: e.target.value })}
                  />
                </div>

                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    {t.adbPathLabel}
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      className="ij-input mono"
                      style={{ flex: 1, minWidth: 0 }}
                      placeholder={t.adbPathPlaceholder}
                      value={draft.adbPath}
                      onChange={(e) => setDraft({ ...draft, adbPath: e.target.value })}
                    />
                    <button className="ij-btn" onClick={browseAdb}>
                      <FolderOpen size={13} />
                    </button>
                  </div>
                  <div
                    className="settings-adb-status"
                    title={adbPathResolved || t.adbNotFound}
                  >
                    <span
                      className={`status-dot ${adbPathResolved ? "ok" : "err"}`}
                      style={{ flexShrink: 0, marginRight: 2 }}
                    />
                    <span className="settings-adb-status-text mono">
                      {adbPathResolved ? t.adbEffectivePath(adbPathResolved) : t.adbNotFound}
                    </span>
                  </div>
                </div>
              </div>

              {/* 项目源码根目录与 R8 混淆映射文件配置（两列对称） */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                  gap: 12,
                  alignItems: "end",
                }}
              >
                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    {t.projectRootLabel}
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      className="ij-input mono"
                      style={{ flex: 1, minWidth: 0 }}
                      placeholder={t.projectRootPlaceholder}
                      value={draft.projectRoot || ""}
                      onChange={(e) => setDraft({ ...draft, projectRoot: e.target.value })}
                    />
                    <button className="ij-btn" onClick={browseProjectRoot}>
                      <FolderOpen size={13} />
                    </button>
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    {t.mappingPathLabel}
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      className="ij-input mono"
                      style={{ flex: 1, minWidth: 0 }}
                      placeholder={t.mappingPathPlaceholder}
                      value={draft.mappingPath || ""}
                      onChange={(e) => setDraft({ ...draft, mappingPath: e.target.value })}
                    />
                    <button className="ij-btn" onClick={browseMapping}>
                      <FolderOpen size={13} />
                    </button>
                  </div>
                </div>
              </div>

              {/* 外部编辑器命令（通栏 + 标题同行预设标签） */}
              <div>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                    marginBottom: 4,
                  }}
                >
                  <span style={{ fontSize: 12, fontWeight: 600 }}>{t.editorCmdLabel}</span>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {[
                      { label: "VS Code", cmd: "code -g {file}:{line}" },
                      { label: "Cursor", cmd: "cursor -g {file}:{line}" },
                      { label: "Android Studio", cmd: "studio --line {line} {file}" },
                    ].map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        className="alias-chip"
                        style={{ border: "1px solid var(--border-subtle)" }}
                        onClick={() => setDraft({ ...draft, externalEditorCmd: preset.cmd })}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>
                <input
                  className="ij-input mono"
                  style={{ width: "100%" }}
                  placeholder="code -g {file}:{line}"
                  value={draft.externalEditorCmd}
                  onChange={(e) => setDraft({ ...draft, externalEditorCmd: e.target.value })}
                />
              </div>

              {/* ADB 日志缓冲区与清空设备日志行为配置 */}
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 14, alignItems: "center" }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>{t.adbBuffersLabel}</span>
                  {ALL_BUFFERS.map((buf) => (
                    <label key={buf} style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <input
                        type="checkbox"
                        checked={draft.buffers.includes(buf)}
                        onChange={() => toggleBuffer(buf)}
                      />
                      <span className="mono" style={{ fontSize: 12 }}>
                        {buf}
                      </span>
                    </label>
                  ))}
                </div>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={draft.clearDeviceOnClear}
                    onChange={(e) => setDraft({ ...draft, clearDeviceOnClear: e.target.checked })}
                  />
                  <span>{t.clearDeviceCheck}</span>
                </label>
              </div>
            </>
          )}

          {activeTab === "rules" && (
            <>
              {/* 各日志级别在暗色/亮色主题下的文字前景色配置 */}
              <div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>{t.levelColorsLabel}</span>
                  <button
                    className="ij-btn"
                    style={{ height: 22, fontSize: 11 }}
                    onClick={() =>
                      setDraft({
                        ...draft,
                        darkColors: DEFAULT_DARK_COLORS,
                        lightColors: DEFAULT_LIGHT_COLORS,
                      })
                    }
                  >
                    {t.resetDefaults}
                  </button>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(6, minmax(0, 1fr))", gap: 8 }}>
                  {LOG_LEVELS.map((lvl) => (
                    <div
                      key={lvl}
                      style={{
                        padding: 6,
                        border: "1px solid var(--border-subtle)",
                        borderRadius: 5,
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        gap: 4,
                      }}
                    >
                      <span style={{ fontSize: 11, fontWeight: 600 }}>{lvl}</span>
                      <div style={{ display: "flex", gap: 4 }}>
                        <input
                          type="color"
                          className="settings-color-input"
                          title={t.darkTextColorTip}
                          value={draft.darkColors[lvl].fg}
                          onChange={(e) =>
                            setDraft({
                              ...draft,
                              darkColors: {
                                ...draft.darkColors,
                                [lvl]: { ...draft.darkColors[lvl], fg: e.target.value },
                              },
                            })
                          }
                        />
                        <input
                          type="color"
                          className="settings-color-input"
                          title={t.lightTextColorTip}
                          value={draft.lightColors[lvl].fg}
                          onChange={(e) =>
                            setDraft({
                              ...draft,
                              lightColors: {
                                ...draft.lightColors,
                                [lvl]: { ...draft.lightColors[lvl], fg: e.target.value },
                              },
                            })
                          }
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* 重复/冗余日志自动折叠规则配置 */}
              <div>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
                  {t.foldRulesLabel}
                </div>
                <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
                  <select
                    className="ij-select"
                    value={newRuleKind}
                    onChange={(e) => setNewRuleKind(e.target.value as FoldRule["kind"])}
                  >
                    <option value="tag">{t.foldKindTag}</option>
                    <option value="message_contains">{t.foldKindContains}</option>
                    <option value="regex">{t.foldKindRegex}</option>
                  </select>
                  <input
                    className="ij-input mono"
                    style={{ flex: 1, minWidth: 0 }}
                    placeholder={t.foldPatternPlaceholder}
                    value={newRulePattern}
                    onChange={(e) => setNewRulePattern(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                        e.preventDefault();
                        addFoldRule();
                      }
                    }}
                  />
                  <button className="ij-btn" onClick={addFoldRule}>
                    {t.addRule}
                  </button>
                </div>
                <div
                  style={{
                    maxHeight: 112,
                    overflowY: "auto",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: 5,
                    padding: 4,
                  }}
                >
                  {rules.length === 0 ? (
                    <div style={{ padding: 6, fontSize: 11.5, color: "var(--text-muted)" }}>
                      {t.noFoldRules}
                    </div>
                  ) : (
                    rules.map((r) => (
                      <div key={r.id} className="popup-item">
                        <label style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                          <input
                            type="checkbox"
                            checked={r.enabled}
                            onChange={(e) =>
                              setRules((prev) =>
                                prev.map((x) =>
                                  x.id === r.id ? { ...x, enabled: e.target.checked } : x
                                )
                              )
                            }
                          />
                          <span style={{ fontSize: 11, color: "var(--text-secondary)", flexShrink: 0 }}>
                            [{r.kind}]
                          </span>
                          <span
                            className="mono"
                            title={r.pattern}
                            style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                          >
                            {r.pattern}
                          </span>
                        </label>
                        <button
                          className="icon-btn"
                          title={t.deleteRuleTip}
                          onClick={() => setRules((prev) => prev.filter((x) => x.id !== r.id))}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* 关键词高亮规则配置 */}
              <div>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
                  {t.highlightRulesLabel}
                </div>
                <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
                  <select
                    className="ij-select"
                    value={newHlKind}
                    onChange={(e) => setNewHlKind(e.target.value as HighlightRule["kind"])}
                  >
                    <option value="message_contains">{t.foldKindContains}</option>
                    <option value="tag">{t.foldKindTag}</option>
                    <option value="regex">{t.foldKindRegex}</option>
                  </select>
                  <input
                    className="ij-input mono"
                    style={{ flex: 1, minWidth: 0 }}
                    placeholder={t.highlightPatternPlaceholder}
                    value={newHlPattern}
                    onChange={(e) => setNewHlPattern(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                        e.preventDefault();
                        addHighlightRule();
                      }
                    }}
                  />
                  <input
                    type="color"
                    className="settings-color-input"
                    value={newHlColor}
                    onChange={(e) => setNewHlColor(e.target.value)}
                    style={{ width: 32, height: 28 }}
                  />
                  <button className="ij-btn" onClick={addHighlightRule}>
                    {t.addRule}
                  </button>
                </div>
                <div
                  style={{
                    maxHeight: 112,
                    overflowY: "auto",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: 5,
                    padding: 4,
                  }}
                >
                  {hlRules.length === 0 ? (
                    <div style={{ padding: 6, fontSize: 11.5, color: "var(--text-muted)" }}>
                      {t.noHighlightRules}
                    </div>
                  ) : (
                    hlRules.map((r) => (
                      <div key={r.id} className="popup-item">
                        <label style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                          <input
                            type="checkbox"
                            checked={r.enabled}
                            onChange={(e) =>
                              setHlRules((prev) =>
                                prev.map((x) =>
                                  x.id === r.id ? { ...x, enabled: e.target.checked } : x
                                )
                              )
                            }
                          />
                          <span
                            style={{
                              width: 12,
                              height: 12,
                              borderRadius: 3,
                              background: r.bgColor,
                              display: "inline-block",
                              border: "1px solid var(--border-strong)",
                              flexShrink: 0,
                            }}
                          />
                          <span style={{ fontSize: 11, color: "var(--text-secondary)", flexShrink: 0 }}>
                            [{r.kind}]
                          </span>
                          <span
                            className="mono"
                            title={r.pattern}
                            style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                          >
                            {r.pattern}
                          </span>
                        </label>
                        <button
                          className="icon-btn"
                          title={t.deleteRuleTip}
                          onClick={() => setHlRules((prev) => prev.filter((x) => x.id !== r.id))}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </>
          )}

          {activeTab === "media" && (
            <>
              {/* 录屏参数设置 */}
              <div className="settings-section-card">
                <div style={{ fontSize: 12, fontWeight: 600 }}>
                  {t.recordOptionsLabel}
                </div>
                <div style={{ display: "flex", gap: 14, alignItems: "center", flexWrap: "wrap" }}>
                  <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                    <span>{t.recordSizeLabel}</span>
                    <input
                      className="ij-input mono"
                      style={{ width: 110, height: 24 }}
                      placeholder="720x1280"
                      value={draft.recordSize || ""}
                      onChange={(e) => setDraft({ ...draft, recordSize: e.target.value })}
                    />
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                    <span>{t.recordBitRateLabel}</span>
                    <input
                      type="number"
                      min={1}
                      max={24}
                      className="ij-input"
                      style={{ width: 60, height: 24 }}
                      value={draft.recordBitRateMb ?? 4}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          recordBitRateMb: Math.max(1, Math.min(24, Number(e.target.value) || 4)),
                        })
                      }
                    />
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={Boolean(draft.recordShowTouches)}
                      onChange={(e) => setDraft({ ...draft, recordShowTouches: e.target.checked })}
                    />
                    <span>{t.recordShowTouchesLabel}</span>
                  </label>
                </div>
              </div>

              {/* 配置备份与导入导出 */}
              {(onImportConfig || onExportConfig) && (
                <div className="settings-section-card">
                  <div style={{ fontSize: 12, fontWeight: 600 }}>
                    {t.configBackupLabel}
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
                    {t.configBackupDesc}
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {onImportConfig && (
                      <button className="ij-btn" onClick={() => onImportConfig()}>
                        {t.importConfigBtn}
                      </button>
                    )}
                    {onExportConfig && (
                      <button className="ij-btn" onClick={() => onExportConfig()}>
                        {t.exportConfigBtn}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        <div className="modal-footer" style={{ justifyContent: "space-between" }}>
          <div style={{ display: "flex", gap: 6 }}>
            {onImportConfig && (
              <button className="ij-btn" onClick={() => onImportConfig()}>
                {t.importConfigBtn}
              </button>
            )}
            {onExportConfig && (
              <button className="ij-btn" onClick={() => onExportConfig()}>
                {t.exportConfigBtn}
              </button>
            )}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="ij-btn" onClick={onClose}>
              {t.cancel}
            </button>
            <button
              className="ij-btn primary"
              onClick={() => {
                onSaveSettings(draft);
                onSaveFoldRules(rules);
                onSaveHighlightRules(hlRules);
                onClose();
              }}
            >
              {t.saveSettings}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});

SettingsModal.displayName = "SettingsModal";
