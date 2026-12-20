/**
 * @file 全局设置弹窗组件（IntelliJ IDEA New UI 双栏布局）。
 * 左侧支持关键字实时检索与五大分类导航，右侧按分区呈现外观与通用、ADB 与工具链、
 * 带实时预览的日志级别配色编辑器、折叠/高亮规则管理以及录屏与配置备份，
 * 支持草稿隔离编辑、未保存状态提示、应用不关闭（Apply）与快捷键操作。
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  Download,
  Filter,
  FolderOpen,
  HelpCircle,
  Minus,
  Palette,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Terminal,
  Trash2,
  Upload,
  Video,
  X,
} from "lucide-react";
import {
  AppSettings,
  DEFAULT_DARK_COLORS,
  DEFAULT_LIGHT_COLORS,
  FoldRule,
  HighlightRule,
  LogColorScheme,
  LogLevel,
} from "../../types";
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
  /** 当前后端精确上报的 ADB 来源分类（手动指定 / 系统 SDK / 内置 ADB）。 */
  adbSourceResolved?: "custom" | "system" | "bundled" | null;
  /** 配置 JSON 导入成功后的递增版本号，用于触发草稿同步刷新避免保存倒灌覆盖。 */
  importRevision?: number;
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
}

type SettingsSectionId = "appearance" | "tools" | "colors" | "rules" | "media";

/** 支持订阅的 Android logcat 环形缓冲区列表。 */
const ALL_BUFFERS = ["main", "system", "crash", "events", "radio"];
/** 支持自定义配色的标准 Logcat 日志级别列表。 */
const LOG_LEVELS: LogLevel[] = ["VERBOSE", "DEBUG", "INFO", "WARN", "ERROR", "ASSERT"];
/** 高亮规则快捷柔和色板。 */
const HIGHLIGHT_SWATCHES = ["#3b82f6", "#22c55e", "#eab308", "#f97316", "#ef4444", "#a855f7"];
/** 外部编辑器常用快捷命令预设。 */
const EDITOR_PRESETS = [
  { label: "VS Code", cmd: "code -g {file}:{line}" },
  { label: "Cursor", cmd: "cursor -g {file}:{line}" },
  { label: "Android Studio", cmd: "studio --line {line} {file}" },
] as const;

/** 实时配色预览用的模拟 Logcat 日志行。 */
const PREVIEW_SAMPLE_LOGS: ReadonlyArray<{
  level: LogLevel;
  time: string;
  tag: string;
  message: string;
}> = [
  {
    level: "VERBOSE",
    time: "14:20:01.042",
    tag: "OkHttp",
    message: "--> GET https://api.example.com/v2/devices",
  },
  {
    level: "DEBUG",
    time: "14:20:01.189",
    tag: "MainActivity",
    message: "onResume: restored 3 active panes",
  },
  {
    level: "INFO",
    time: "14:20:01.304",
    tag: "ActivityManager",
    message: "Displayed com.example.app/.MainActivity: +142ms",
  },
  {
    level: "WARN",
    time: "14:20:02.015",
    tag: "Choreographer",
    message: "Skipped 38 frames! The application may be doing too much work.",
  },
  {
    level: "ERROR",
    time: "14:20:02.411",
    tag: "NetworkClient",
    message: "java.net.SocketTimeoutException: failed to connect after 10000ms",
  },
  {
    level: "ASSERT",
    time: "14:20:02.890",
    tag: "AndroidRuntime",
    message: "FATAL EXCEPTION: main (Process: com.example.app, PID: 4821)",
  },
];

/** 根据当前应用主题推导配色编辑器默认展示的深/浅方案。 */
function resolveInitialPreviewMode(themeMode: AppSettings["themeMode"]): "dark" | "light" {
  if (themeMode === "dark" || themeMode === "light") return themeMode;
  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-theme");
    if (attr === "light" || attr === "dark") return attr;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return "dark";
}

/** 深拷贝颜色方案，避免引用默认常量导致意外修改。 */
function cloneColorScheme(scheme: LogColorScheme): LogColorScheme {
  return JSON.parse(JSON.stringify(scheme));
}

/**
 * 全局应用设置与规则管理弹窗组件。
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
  adbSourceResolved = null,
  importRevision = 0,
  onClose,
}) => {
  // 对嵌套对象（如 darkColors/lightColors/buffers）做深拷贝作为草稿，确保点击取消时不污染外部状态
  const [draft, setDraft] = useState<AppSettings>(() => JSON.parse(JSON.stringify(settings)));
  // 复制折叠规则数组作为草稿，支持在保存前自由增删与开关规则
  const [rules, setRules] = useState<FoldRule[]>(() => foldRules.map((r) => ({ ...r })));
  const [newRulePattern, setNewRulePattern] = useState("");
  const [newRuleKind, setNewRuleKind] = useState<FoldRule["kind"]>("tag");
  const [foldRuleError, setFoldRuleError] = useState<string | null>(null);
  // 高亮规则草稿
  const [hlRules, setHlRules] = useState<HighlightRule[]>(() =>
    highlightRules.map((r) => ({ ...r }))
  );
  const [newHlPattern, setNewHlPattern] = useState("");
  const [newHlKind, setNewHlKind] = useState<HighlightRule["kind"]>("message_contains");
  const [newHlColor, setNewHlColor] = useState("#3b82f6");
  const [hlRuleError, setHlRuleError] = useState<string | null>(null);

  // 左侧双栏导航与搜索关键字
  const [activeSection, setActiveSection] = useState<SettingsSectionId>("appearance");
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  // 日志配色页预览/编辑模式（默认跟随当前激活主题）
  const [previewMode, setPreviewMode] = useState<"dark" | "light">(() =>
    resolveInitialPreviewMode(settings.themeMode)
  );

  // 仅当导入配置版本号递增时同步刷新本地草稿，避免普通重渲染冲掉用户未保存的编辑
  const lastImportRevRef = useRef(importRevision);
  useEffect(() => {
    if (importRevision === lastImportRevRef.current) return;
    lastImportRevRef.current = importRevision;
    setDraft(JSON.parse(JSON.stringify(settings)));
    setRules(foldRules.map((r) => ({ ...r })));
    setHlRules(highlightRules.map((r) => ({ ...r })));
  }, [importRevision, settings, foldRules, highlightRules]);

  // 检测草稿与当前生效设置是否存在未保存差异
  const isDirty = useMemo(() => {
    return (
      JSON.stringify(draft) !== JSON.stringify(settings) ||
      JSON.stringify(rules) !== JSON.stringify(foldRules) ||
      JSON.stringify(hlRules) !== JSON.stringify(highlightRules)
    );
  }, [draft, rules, hlRules, settings, foldRules, highlightRules]);

  // 左侧导航项定义及中英文检索关键词
  const navItems = useMemo(
    () =>
      [
        {
          id: "appearance" as const,
          label: t.settingsNavAppearance,
          icon: SlidersHorizontal,
          keywords:
            "appearance general theme 主题 dark light system language 语言 auto zh en font 字号 size buffer 缓存 缓冲 default filter tab",
        },
        {
          id: "tools" as const,
          label: t.settingsNavTools,
          icon: Terminal,
          keywords:
            "adb sdk path 路径 bundled system custom buffers main crash events radio clear device editor 编辑器 vscode cursor android studio mapping r8 proguard source 源码 root project",
        },
        {
          id: "colors" as const,
          label: t.settingsNavColors,
          icon: Palette,
          keywords:
            "color colors 配色 颜色 scheme level 级别 verbose debug info warn error assert badge 徽章 text background preview dark light reset",
        },
        {
          id: "rules" as const,
          label: t.settingsNavRules,
          icon: Filter,
          keywords:
            "fold 折叠 folding highlight 高亮 keyword rule 规则 rules tag regex contains pattern color",
        },
        {
          id: "media" as const,
          label: t.settingsNavMedia,
          icon: Video,
          keywords:
            "record 录屏 recording resolution bitrate mbps touches backup 备份 restore export 导出 import 导入 json config",
        },
      ] as const,
    [
      t.settingsNavAppearance,
      t.settingsNavTools,
      t.settingsNavColors,
      t.settingsNavRules,
      t.settingsNavMedia,
    ]
  );

  const filteredNavItems = useMemo(() => {
    const tokens = searchQuery
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 0) return navItems;
    return navItems.filter((item) => {
      const haystack = `${item.label} ${item.keywords}`.toLowerCase();
      return tokens.every((tok) => haystack.includes(tok));
    });
  }, [navItems, searchQuery]);

  // 搜索过滤掉当前选中分组时，自动切换到第一个匹配项
  useEffect(() => {
    if (filteredNavItems.length === 0) return;
    if (!filteredNavItems.some((item) => item.id === activeSection)) {
      setActiveSection(filteredNavItems[0].id);
    }
  }, [filteredNavItems, activeSection]);

  const effectiveSection: SettingsSectionId =
    filteredNavItems.some((item) => item.id === activeSection)
      ? activeSection
      : (filteredNavItems[0]?.id ?? activeSection);

  // 保存草稿到外部但不关闭弹窗（Apply）；保存时统一钳制所有数值范围防止空/越界输入
  const applyChanges = () => {
    const clamped: AppSettings = JSON.parse(JSON.stringify(draft));
    clamped.fontSize = Math.max(10, Math.min(22, Number(clamped.fontSize) || 12));
    clamped.maxBufferMb = Math.max(1, Math.min(256, Number(clamped.maxBufferMb) || 20));
    clamped.recordBitRateMb = Math.max(1, Math.min(24, Number(clamped.recordBitRateMb) || 4));
    setDraft(clamped);
    onSaveSettings(clamped);
    onSaveFoldRules(rules.map((r) => ({ ...r })));
    onSaveHighlightRules(hlRules.map((r) => ({ ...r })));
  };

  // 保存并关闭弹窗（Save Settings / Cmd+Enter）
  const saveAndClose = () => {
    applyChanges();
    onClose();
  };

  // 使用 Ref 保持捕获阶段全局键盘监听始终访问最新状态，无需频繁重绑
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const saveAndCloseRef = useRef(saveAndClose);
  saveAndCloseRef.current = saveAndClose;

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        if (
          document.activeElement === searchInputRef.current &&
          searchQueryRef.current.length > 0
        ) {
          e.preventDefault();
          e.stopPropagation();
          setSearchQuery("");
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        saveAndCloseRef.current();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, []);

  const formatRuleKind = (kind: FoldRule["kind"] | HighlightRule["kind"]): string => {
    switch (kind) {
      case "tag":
        return t.foldKindTag;
      case "message_contains":
        return t.foldKindContains;
      case "regex":
        return t.foldKindRegex;
    }
  };

  const addFoldRule = () => {
    const pattern = newRulePattern.trim();
    if (!pattern) return;
    if (newRuleKind === "regex") {
      try {
        new RegExp(pattern);
      } catch (e) {
        setFoldRuleError(String(e));
        return;
      }
    }
    setFoldRuleError(null);
    setRules((prev) => [
      ...prev,
      {
        id: `fold-${Date.now()}`,
        kind: newRuleKind,
        pattern,
        enabled: true,
      },
    ]);
    setNewRulePattern("");
  };

  const addHighlightRule = () => {
    const pattern = newHlPattern.trim();
    if (!pattern) return;
    if (newHlKind === "regex") {
      try {
        new RegExp(pattern);
      } catch (e) {
        setHlRuleError(String(e));
        return;
      }
    }
    setHlRuleError(null);
    setHlRules((prev) => [
      ...prev,
      {
        id: `hl-${Date.now()}`,
        kind: newHlKind,
        pattern,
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

  const browseAdb = async () => {
    const picked = await openDialog({ multiple: false, title: t.selectAdbDialogTitle });
    if (typeof picked === "string") {
      setDraft((prev) => ({ ...prev, adbPath: picked }));
    }
  };

  const browseMapping = async () => {
    const picked = await openDialog({ multiple: false, title: t.selectMappingDialogTitle });
    if (typeof picked === "string") {
      setDraft((prev) => ({ ...prev, mappingPath: picked }));
    }
  };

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

  // 优先使用后端精确上报的来源分类（草稿手动填写了自定义路径时立即显示“手动指定”）
  const adbSourceBadge = useMemo(() => {
    if (draft.adbPath.trim()) return t.settingsAdbSourceCustom;
    if (!adbPathResolved) return null;
    if (adbSourceResolved === "bundled") return t.settingsAdbSourceBundled;
    if (adbSourceResolved === "system") return t.settingsAdbSourceSystem;
    if (adbSourceResolved === "custom") return t.settingsAdbSourceCustom;
    return null;
  }, [
    draft.adbPath,
    adbPathResolved,
    adbSourceResolved,
    t.settingsAdbSourceCustom,
    t.settingsAdbSourceBundled,
    t.settingsAdbSourceSystem,
  ]);

  const activeColorScheme = previewMode === "dark" ? draft.darkColors : draft.lightColors;

  const updateLevelColor = (
    lvl: LogLevel,
    field: "fg" | "badgeBg" | "badgeFg",
    value: string
  ) => {
    const schemeKey = previewMode === "dark" ? "darkColors" : "lightColors";
    setDraft((prev) => ({
      ...prev,
      [schemeKey]: {
        ...prev[schemeKey],
        [lvl]: {
          ...prev[schemeKey][lvl],
          [field]: value,
        },
      },
    }));
  };

  const resetActiveColors = () => {
    if (previewMode === "dark") {
      setDraft((prev) => ({ ...prev, darkColors: cloneColorScheme(DEFAULT_DARK_COLORS) }));
    } else {
      setDraft((prev) => ({ ...prev, lightColors: cloneColorScheme(DEFAULT_LIGHT_COLORS) }));
    }
  };

  const previewBg = previewMode === "dark" ? "#1e1f22" : "#ffffff";
  const previewMetaColor = previewMode === "dark" ? "#8c8f96" : "#5a5d65";

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal-card settings-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span id="settings-modal-title">{t.settingsModalTitle}</span>
          <button type="button" className="icon-btn" title={t.close} onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        {/* IntelliJ IDEA New UI 双栏设置主体 */}
        <div className="settings-layout">
          {/* 左侧搜索 + 分类导航栏 */}
          <aside className="settings-sidebar">
            <div className="settings-search-wrap">
              <Search size={13} strokeWidth={1.5} className="settings-search-icon" />
              <input
                ref={searchInputRef}
                type="text"
                className="ij-input settings-search-input"
                placeholder={t.settingsSearchPlaceholder}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="icon-btn"
                  title={t.clearFilterTip}
                  style={{ position: "absolute", right: 2, width: 20, height: 20 }}
                  onClick={() => {
                    setSearchQuery("");
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <nav className="settings-nav-list" aria-label={t.settingsModalTitle}>
              {filteredNavItems.length === 0 ? (
                <div
                  style={{
                    padding: "12px 10px",
                    fontSize: 11.5,
                    color: "var(--text-muted)",
                    textAlign: "center",
                  }}
                >
                  {t.settingsNoSearchMatch}
                </div>
              ) : (
                filteredNavItems.map((item) => {
                  const Icon = item.icon;
                  const isActive = effectiveSection === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`settings-nav-item ${isActive ? "active" : ""}`}
                      onClick={() => setActiveSection(item.id)}
                    >
                      <Icon size={14} strokeWidth={1.5} style={{ flexShrink: 0 }} />
                      <span
                        style={{
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {item.label}
                      </span>
                    </button>
                  );
                })
              )}
            </nav>
          </aside>

          {/* 右侧设置详情页 */}
          <div className="settings-content">
            {effectiveSection === "appearance" && (
              <>
                <div className="settings-page-title">{t.settingsNavAppearance}</div>

                <div className="settings-divider-title">{t.settingsSecAppearance}</div>
                <div className="settings-form-grid">
                  {/* 主题模式分段控件 */}
                  <div className="settings-row">
                    <span className="settings-row-label">{t.themeLabel}</span>
                    <div className="ij-segmented" role="radiogroup" aria-label={t.themeLabel}>
                      {(
                        [
                          { id: "system", label: t.themeAuto },
                          { id: "dark", label: t.themeDark },
                          { id: "light", label: t.themeLight },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={draft.themeMode === opt.id}
                          className={`ij-segmented-btn ${draft.themeMode === opt.id ? "active" : ""}`}
                          onClick={() => setDraft((prev) => ({ ...prev, themeMode: opt.id }))}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 界面语言分段控件 */}
                  <div className="settings-row">
                    <span className="settings-row-label">{t.languageLabel}</span>
                    <div className="ij-segmented" role="radiogroup" aria-label={t.languageLabel}>
                      {(
                        [
                          { id: "auto", label: t.langAuto },
                          { id: "zh", label: t.langZh },
                          { id: "en", label: t.langEn },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={(draft.language || "auto") === opt.id}
                          className={`ij-segmented-btn ${(draft.language || "auto") === opt.id ? "active" : ""}`}
                          onClick={() => setDraft((prev) => ({ ...prev, language: opt.id }))}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="settings-divider-title">{t.settingsSecBehavior}</div>
                <div className="settings-form-grid">
                  {/* 字号调节 + 实时等宽预览 */}
                  <div className="settings-row align-top">
                    <span className="settings-row-label">{t.settingsFontSizeLabel}</span>
                    <div style={{ display: "flex", flexDirection: "column", gap: 7, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <button
                          type="button"
                          className="ij-btn"
                          style={{ width: 26, height: 26, padding: 0 }}
                          disabled={draft.fontSize <= 10}
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              fontSize: Math.max(10, prev.fontSize - 1),
                            }))
                          }
                        >
                          <Minus size={12} strokeWidth={1.75} />
                        </button>
                        <input
                          type="number"
                          min={10}
                          max={22}
                          className="ij-input mono"
                          style={{ width: 56, height: 26, textAlign: "center" }}
                          value={draft.fontSize || ""}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setDraft((prev) => ({
                              ...prev,
                              fontSize: raw === "" ? (0 as number) : Number(raw),
                            }));
                          }}
                          onBlur={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              fontSize: Math.max(10, Math.min(22, Number(e.target.value) || 12)),
                            }))
                          }
                        />
                        <button
                          type="button"
                          className="ij-btn"
                          style={{ width: 26, height: 26, padding: 0 }}
                          disabled={draft.fontSize >= 22}
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              fontSize: Math.min(22, prev.fontSize + 1),
                            }))
                          }
                        >
                          <Plus size={12} strokeWidth={1.75} />
                        </button>
                        <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>px</span>
                      </div>
                      <div
                        className="mono"
                        style={{
                          fontSize: `${Math.max(10, Math.min(22, Number(draft.fontSize) || 12))}px`,
                          lineHeight: 1.45,
                          padding: "6px 10px",
                          borderRadius: 5,
                          border: "1px solid var(--border-subtle)",
                          background: "var(--bg-surface)",
                          color: "var(--text-log)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        14:20:05.128  MainActivity  I  Logcat Studio
                      </div>
                    </div>
                  </div>

                  {/* 单设备缓冲上限 */}
                  <div className="settings-row">
                    <span className="settings-row-label">{t.settingsBufferLabel}</span>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <input
                        type="number"
                        min={1}
                        max={256}
                        className="ij-input mono"
                        style={{ width: 76 }}
                        value={draft.maxBufferMb || ""}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setDraft((prev) => ({
                            ...prev,
                            maxBufferMb: raw === "" ? (0 as number) : Number(raw),
                          }));
                        }}
                        onBlur={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            maxBufferMb: Math.max(1, Math.min(256, Number(e.target.value) || 20)),
                          }))
                        }
                      />
                      <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                        {t.mbUnit}
                      </span>
                    </div>
                  </div>

                  {/* 新建标签页默认筛选条件 */}
                  <div className="settings-row align-top">
                    <span className="settings-row-label">{t.defaultFilterLabel}</span>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                      <input
                        className="ij-input mono"
                        style={{ width: "100%" }}
                        placeholder={t.defaultFilterPlaceholder}
                        value={draft.defaultNewTabQuery}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, defaultNewTabQuery: e.target.value }))
                        }
                      />
                      <div className="settings-field-hint">{t.defaultFilterHint}</div>
                    </div>
                  </div>
                </div>
              </>
            )}

            {effectiveSection === "tools" && (
              <>
                <div className="settings-page-title">{t.settingsNavTools}</div>

                <div className="settings-divider-title">{t.settingsSecAdb}</div>
                <div className="settings-form-grid">
                  {/* ADB 可执行文件路径 + 来源状态条 */}
                  <div className="settings-row align-top">
                    <span className="settings-row-label">
                      <span>{t.adbPathLabel}</span>
                      <span className="settings-help-icon" data-tooltip={t.adbPathTooltip}>
                        <HelpCircle size={12} strokeWidth={1.6} />
                      </span>
                    </span>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                      <div style={{ display: "flex", gap: 6 }}>
                        <input
                          className="ij-input mono"
                          style={{ flex: 1, minWidth: 0 }}
                          placeholder={t.adbPathPlaceholder}
                          value={draft.adbPath}
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, adbPath: e.target.value }))
                          }
                        />
                        <button
                          type="button"
                          className="ij-btn"
                          title={t.selectAdbDialogTitle}
                          onClick={browseAdb}
                        >
                          <FolderOpen size={13} strokeWidth={1.5} />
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
                        {adbSourceBadge && (
                          <span className="settings-adb-badge">{adbSourceBadge}</span>
                        )}
                        <span className="settings-adb-status-text mono">
                          {adbPathResolved ? t.adbEffectivePath(adbPathResolved) : t.adbNotFound}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* ADB 日志缓冲区胶囊多选 */}
                  <div className="settings-row">
                    <span className="settings-row-label">{t.adbBuffersLabel}</span>
                    <div className="settings-buffer-pills">
                      {ALL_BUFFERS.map((buf) => {
                        const active = draft.buffers.includes(buf);
                        return (
                          <button
                            key={buf}
                            type="button"
                            className={`settings-buffer-pill mono ${active ? "active" : ""}`}
                            aria-pressed={active}
                            onClick={() => toggleBuffer(buf)}
                          >
                            {buf}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* 清屏时同步清空设备缓冲区 */}
                  <div className="settings-row">
                    <span className="settings-row-label" />
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <label
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          fontSize: 12,
                          cursor: "pointer",
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={draft.clearDeviceOnClear}
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, clearDeviceOnClear: e.target.checked }))
                          }
                        />
                        <span>{t.clearDeviceCheck}</span>
                      </label>
                      <span className="settings-help-icon" data-tooltip={t.clearDeviceTooltip}>
                        <HelpCircle size={12} strokeWidth={1.6} />
                      </span>
                    </div>
                  </div>
                </div>

                <div className="settings-divider-title">{t.settingsSecSource}</div>
                <div className="settings-form-grid">
                  {/* 项目源码根目录 */}
                  <div className="settings-row align-top">
                    <span className="settings-row-label">{t.projectRootLabel}</span>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                      <div style={{ display: "flex", gap: 6, minWidth: 0 }}>
                        <input
                          className="ij-input mono"
                          style={{ flex: 1, minWidth: 0 }}
                          placeholder={t.projectRootPlaceholder}
                          value={draft.projectRoot || ""}
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, projectRoot: e.target.value }))
                          }
                        />
                        <button
                          type="button"
                          className="ij-btn"
                          title={t.selectProjectRootDialogTitle}
                          onClick={browseProjectRoot}
                        >
                          <FolderOpen size={13} strokeWidth={1.5} />
                        </button>
                      </div>
                      <div className="settings-field-hint">{t.projectRootHint}</div>
                    </div>
                  </div>

                  {/* R8 / ProGuard mapping.txt 路径 */}
                  <div className="settings-row align-top">
                    <span className="settings-row-label">{t.mappingPathLabel}</span>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                      <div style={{ display: "flex", gap: 6, minWidth: 0 }}>
                        <input
                          className="ij-input mono"
                          style={{ flex: 1, minWidth: 0 }}
                          placeholder={t.mappingPathPlaceholder}
                          value={draft.mappingPath || ""}
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, mappingPath: e.target.value }))
                          }
                        />
                        <button
                          type="button"
                          className="ij-btn"
                          title={t.selectMappingDialogTitle}
                          onClick={browseMapping}
                        >
                          <FolderOpen size={13} strokeWidth={1.5} />
                        </button>
                      </div>
                      <div className="settings-field-hint">{t.mappingPathHint}</div>
                    </div>
                  </div>
                </div>

                <div className="settings-divider-title">{t.settingsSecEditor}</div>
                <div className="settings-form-grid">
                  {/* 外部编辑器命令与快捷预设 */}
                  <div className="settings-row align-top">
                    <span className="settings-row-label">{t.editorCmdLabel}</span>
                    <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
                      <input
                        className="ij-input mono"
                        style={{ width: "100%" }}
                        placeholder="code -g {file}:{line}"
                        value={draft.externalEditorCmd}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, externalEditorCmd: e.target.value }))
                        }
                      />
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {EDITOR_PRESETS.map((preset) => (
                          <button
                            key={preset.label}
                            type="button"
                            className={`alias-chip ${draft.externalEditorCmd === preset.cmd ? "active" : ""}`}
                            style={{ border: "1px solid var(--border-subtle)" }}
                            onClick={() =>
                              setDraft((prev) => ({ ...prev, externalEditorCmd: preset.cmd }))
                            }
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                      <div className="settings-field-hint">{t.editorCmdHint}</div>
                    </div>
                  </div>
                </div>
              </>
            )}

            {effectiveSection === "colors" && (
              <>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    flexWrap: "wrap",
                  }}
                >
                  <div className="settings-page-title">{t.settingsNavColors}</div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <div className="ij-segmented">
                      <button
                        type="button"
                        className={`ij-segmented-btn ${previewMode === "dark" ? "active" : ""}`}
                        onClick={() => setPreviewMode("dark")}
                      >
                        {t.settingsPreviewDark}
                      </button>
                      <button
                        type="button"
                        className={`ij-segmented-btn ${previewMode === "light" ? "active" : ""}`}
                        onClick={() => setPreviewMode("light")}
                      >
                        {t.settingsPreviewLight}
                      </button>
                    </div>
                    <button
                      type="button"
                      className="ij-btn"
                      style={{ height: 26, fontSize: 11.5 }}
                      onClick={resetActiveColors}
                    >
                      <RotateCcw size={12} strokeWidth={1.5} />
                      <span>{t.resetDefaults}</span>
                    </button>
                  </div>
                </div>

                {/* 六级日志配色编辑表 */}
                <div className="settings-color-table">
                  {LOG_LEVELS.map((lvl) => {
                    const colorCfg = activeColorScheme[lvl];
                    return (
                      <div key={lvl} className="settings-color-row">
                        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 96 }}>
                          <span
                            className="level-badge mono"
                            style={{
                              backgroundColor: colorCfg.badgeBg,
                              color: colorCfg.badgeFg,
                              marginTop: 0,
                            }}
                          >
                            {lvl[0]}
                          </span>
                          <span style={{ fontWeight: 500, fontSize: 12 }}>{lvl}</span>
                        </div>

                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 12,
                            flexWrap: "wrap",
                          }}
                        >
                          <label
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 5,
                              fontSize: 11,
                              color: "var(--text-secondary)",
                            }}
                          >
                            <span>{t.settingsColorText}</span>
                            <input
                              type="color"
                              className="settings-color-input"
                              value={colorCfg.fg}
                              onChange={(e) => updateLevelColor(lvl, "fg", e.target.value)}
                            />
                          </label>

                          <label
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 5,
                              fontSize: 11,
                              color: "var(--text-secondary)",
                            }}
                          >
                            <span>{t.settingsColorBadgeBg}</span>
                            <input
                              type="color"
                              className="settings-color-input"
                              value={colorCfg.badgeBg}
                              onChange={(e) => updateLevelColor(lvl, "badgeBg", e.target.value)}
                            />
                          </label>

                          <label
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 5,
                              fontSize: 11,
                              color: "var(--text-secondary)",
                            }}
                          >
                            <span>{t.settingsColorBadgeFg}</span>
                            <input
                              type="color"
                              className="settings-color-input"
                              value={colorCfg.badgeFg}
                              onChange={(e) => updateLevelColor(lvl, "badgeFg", e.target.value)}
                            />
                          </label>

                          <span
                            className="mono"
                            style={{
                              width: 58,
                              textAlign: "right",
                              fontSize: 11,
                              color: "var(--text-secondary)",
                            }}
                          >
                            {colorCfg.fg.toUpperCase()}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* 实时 Logcat 效果预览窗格 */}
                <div className="settings-divider-title">{t.settingsLivePreview}</div>
                <div
                  className="settings-color-preview"
                  style={{
                    background: previewBg,
                    fontSize: `${Math.max(10, Math.min(22, Number(draft.fontSize) || 12))}px`,
                  }}
                >
                  {PREVIEW_SAMPLE_LOGS.map((sample) => {
                    const c = activeColorScheme[sample.level];
                    return (
                      <div
                        key={sample.level}
                        className="mono"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          whiteSpace: "nowrap",
                        }}
                      >
                        <span style={{ color: previewMetaColor, flexShrink: 0 }}>
                          {sample.time}
                        </span>
                        <span
                          style={{
                            color: previewMetaColor,
                            width: 112,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            flexShrink: 0,
                          }}
                        >
                          {sample.tag}
                        </span>
                        <span
                          className="level-badge"
                          style={{
                            backgroundColor: c.badgeBg,
                            color: c.badgeFg,
                            marginTop: 0,
                          }}
                        >
                          {sample.level[0]}
                        </span>
                        <span style={{ color: c.fg }}>{sample.message}</span>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {effectiveSection === "rules" && (
              <>
                <div className="settings-page-title">{t.settingsNavRules}</div>

                {/* 行折叠规则 */}
                <div className="settings-divider-title">{t.foldRulesLabel}</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <select
                      className="ij-select"
                      style={{ height: 28, maxWidth: "none" }}
                      value={newRuleKind}
                      onChange={(e) => setNewRuleKind(e.target.value as FoldRule["kind"])}
                    >
                      <option value="tag">{t.foldKindTag}</option>
                      <option value="message_contains">{t.foldKindContains}</option>
                      <option value="regex">{t.foldKindRegex}</option>
                    </select>
                    <input
                      className={`ij-input mono ${foldRuleError ? "has-error" : ""}`}
                      style={{ flex: 1, minWidth: 0 }}
                      placeholder={t.foldPatternPlaceholder}
                      value={newRulePattern}
                      onChange={(e) => {
                        setNewRulePattern(e.target.value);
                        if (foldRuleError) setFoldRuleError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                          e.preventDefault();
                          addFoldRule();
                        }
                      }}
                    />
                    <button type="button" className="ij-btn" onClick={addFoldRule}>
                      {t.addRule}
                    </button>
                  </div>
                  {foldRuleError && (
                    <div style={{ fontSize: 11, color: "var(--marker-error)" }}>
                      {foldRuleError}
                    </div>
                  )}

                  <div className="settings-rule-list">
                    {rules.length === 0 ? (
                      <div style={{ padding: 6, fontSize: 11.5, color: "var(--text-muted)" }}>
                        {t.noFoldRules}
                      </div>
                    ) : (
                      rules.map((r) => (
                        <div key={r.id} className="popup-item">
                          <label
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 8,
                              minWidth: 0,
                              flex: 1,
                              cursor: "pointer",
                            }}
                          >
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
                            <span className="settings-rule-kind">
                              {formatRuleKind(r.kind)}
                            </span>
                            <span
                              className="mono"
                              title={r.pattern}
                              style={{
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {r.pattern}
                            </span>
                          </label>
                          <button
                            type="button"
                            className="icon-btn"
                            title={t.deleteRuleTip}
                            onClick={() => setRules((prev) => prev.filter((x) => x.id !== r.id))}
                          >
                            <Trash2 size={12} strokeWidth={1.5} />
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>

                {/* 关键词高亮规则 */}
                <div className="settings-divider-title">{t.highlightRulesLabel}</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <select
                      className="ij-select"
                      style={{ height: 28, maxWidth: "none" }}
                      value={newHlKind}
                      onChange={(e) => setNewHlKind(e.target.value as HighlightRule["kind"])}
                    >
                      <option value="message_contains">{t.foldKindContains}</option>
                      <option value="tag">{t.foldKindTag}</option>
                      <option value="regex">{t.foldKindRegex}</option>
                    </select>
                    <input
                      className={`ij-input mono ${hlRuleError ? "has-error" : ""}`}
                      style={{ flex: 1, minWidth: 0 }}
                      placeholder={t.highlightPatternPlaceholder}
                      value={newHlPattern}
                      onChange={(e) => {
                        setNewHlPattern(e.target.value);
                        if (hlRuleError) setHlRuleError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                          e.preventDefault();
                          addHighlightRule();
                        }
                      }}
                    />
                    <button type="button" className="ij-btn" onClick={addHighlightRule}>
                      {t.addRule}
                    </button>
                  </div>
                  {hlRuleError && (
                    <div style={{ fontSize: 11, color: "var(--marker-error)" }}>
                      {hlRuleError}
                    </div>
                  )}

                  {/* 柔和预设色点 + 自定义取色器 */}
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <div className="settings-swatch-dots">
                      {HIGHLIGHT_SWATCHES.map((swatch) => (
                        <button
                          key={swatch}
                          type="button"
                          className={`settings-swatch-dot ${newHlColor.toLowerCase() === swatch ? "active" : ""}`}
                          style={{ backgroundColor: swatch }}
                          title={swatch}
                          aria-label={swatch}
                          onClick={() => setNewHlColor(swatch)}
                        />
                      ))}
                    </div>
                    <input
                      type="color"
                      className="settings-color-input"
                      value={newHlColor}
                      onChange={(e) => setNewHlColor(e.target.value)}
                    />
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                      {newHlColor.toUpperCase()}
                    </span>
                  </div>

                  <div className="settings-rule-list">
                    {hlRules.length === 0 ? (
                      <div style={{ padding: 6, fontSize: 11.5, color: "var(--text-muted)" }}>
                        {t.noHighlightRules}
                      </div>
                    ) : (
                      hlRules.map((r) => (
                        <div key={r.id} className="popup-item">
                          <label
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 8,
                              minWidth: 0,
                              flex: 1,
                              cursor: "pointer",
                            }}
                          >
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
                            <span className="settings-rule-kind">
                              {formatRuleKind(r.kind)}
                            </span>
                            <span
                              className="mono"
                              title={r.pattern}
                              style={{
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {r.pattern}
                            </span>
                          </label>
                          <button
                            type="button"
                            className="icon-btn"
                            title={t.deleteRuleTip}
                            onClick={() => setHlRules((prev) => prev.filter((x) => x.id !== r.id))}
                          >
                            <Trash2 size={12} strokeWidth={1.5} />
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </>
            )}

            {effectiveSection === "media" && (
              <>
                <div className="settings-page-title">{t.settingsNavMedia}</div>

                {/* 录屏参数设置 */}
                <div className="settings-divider-title">{t.recordOptionsLabel}</div>
                <div className="settings-form-grid">
                  <div className="settings-row">
                    <span className="settings-row-label">{t.recordSizeLabel}</span>
                    <input
                      className="ij-input mono"
                      style={{ width: 160 }}
                      placeholder={t.recordSizePlaceholder}
                      value={draft.recordSize || ""}
                      onChange={(e) =>
                        setDraft((prev) => ({ ...prev, recordSize: e.target.value }))
                      }
                    />
                  </div>

                  <div className="settings-row">
                    <span className="settings-row-label">{t.recordBitRateLabel}</span>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <input
                        type="number"
                        min={1}
                        max={24}
                        className="ij-input mono"
                        style={{ width: 80 }}
                        value={draft.recordBitRateMb === 0 ? "" : (draft.recordBitRateMb ?? 4)}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setDraft((prev) => ({
                            ...prev,
                            recordBitRateMb: raw === "" ? (0 as number) : Number(raw),
                          }));
                        }}
                        onBlur={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            recordBitRateMb: Math.max(1, Math.min(24, Number(e.target.value) || 4)),
                          }))
                        }
                      />
                      <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                        {t.mbpsUnit}
                      </span>
                    </div>
                  </div>

                  <div className="settings-row">
                    <span className="settings-row-label" />
                    <label
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                        fontSize: 12,
                        cursor: "pointer",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={Boolean(draft.recordShowTouches)}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, recordShowTouches: e.target.checked }))
                        }
                      />
                      <span>{t.recordShowTouchesLabel}</span>
                    </label>
                  </div>
                </div>

                {/* 配置备份与恢复 */}
                {(onImportConfig || onExportConfig) && (
                  <>
                    <div className="settings-divider-title">{t.configBackupLabel}</div>
                    <div className="settings-section-card">
                      <div
                        style={{
                          fontSize: 11.5,
                          color: "var(--text-secondary)",
                          lineHeight: 1.5,
                        }}
                      >
                        {t.configBackupDesc}
                      </div>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                        {onImportConfig && (
                          <button
                            type="button"
                            className="ij-btn"
                            onClick={() => onImportConfig()}
                          >
                            <Upload size={13} strokeWidth={1.5} />
                            <span>{t.importConfigBtn}</span>
                          </button>
                        )}
                        {onExportConfig && (
                          <button
                            type="button"
                            className="ij-btn"
                            onClick={() => onExportConfig()}
                          >
                            <Download size={13} strokeWidth={1.5} />
                            <span>{t.exportConfigBtn}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        </div>

        {/* 底部操作栏：左侧未保存指示；右侧 Cancel / Apply / Save */}
        <div className="modal-footer" style={{ justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            {isDirty && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  fontSize: 11.5,
                  color: "var(--text-secondary)",
                  whiteSpace: "nowrap",
                }}
              >
                <span className="settings-unsaved-dot" />
                <span>{t.settingsUnsavedHint}</span>
              </span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button type="button" className="ij-btn" onClick={onClose}>
              {t.cancel}
            </button>
            <button
              type="button"
              className="ij-btn"
              disabled={!isDirty}
              onClick={applyChanges}
            >
              {t.settingsApplyBtn}
            </button>
            <button type="button" className="ij-btn primary" onClick={saveAndClose}>
              {t.saveSettings}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});

SettingsModal.displayName = "SettingsModal";
