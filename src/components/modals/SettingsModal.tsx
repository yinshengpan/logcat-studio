/**
 * @file 全局设置弹窗组件（IntelliJ IDEA New UI 双栏布局）。
 * 左侧支持关键字实时检索与六大分类导航，右侧按分区渲染外观、工具链、配色、规则、快捷键与媒体备份子模块；
 * 集中管理草稿隔离编辑、未保存状态提示、应用不关闭（Apply）与快捷键保存逻辑。
 */
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { IS_MAC } from "../../utils/platform";
import {
  Filter,
  Keyboard,
  Palette,
  Search,
  SlidersHorizontal,
  Terminal,
  Video,
  X,
} from "lucide-react";
import { AppSettings, FoldRule, HighlightRule, type JadxStatus } from "../../types";
import { I18nMessages } from "../../i18n";
import type { AdbSource, IosBackendStatus } from "../../api/tauri";
import { dedupeFoldRules } from "../../utils/foldRules";
import { isTopMostModal, useFocusTrap } from "../../hooks/useFocusTrap";
import { SettingsAppearanceSection } from "./settings/SettingsAppearanceSection";
import { SettingsToolsSection } from "./settings/SettingsToolsSection";
import { SettingsColorsSection } from "./settings/SettingsColorsSection";
import { SettingsRulesSection } from "./settings/SettingsRulesSection";
import { SettingsKeymapSection } from "./settings/SettingsKeymapSection";
import { SettingsMediaSection } from "./settings/SettingsMediaSection";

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
  /** 导出脱敏诊断信息包回调。 */
  onExportDiagnostics?: () => Promise<void> | void;
  /** 当前后端实际探测/生效的 ADB 可执行文件路径（未就绪时为 null）。 */
  adbPathResolved?: string | null;
  /** 当前后端精确上报的 ADB 来源分类（手动指定 / 系统 SDK / 内置 ADB）。 */
  adbSourceResolved?: AdbSource | null;
  /** 宿主机 iOS usbmuxd / AMDS 服务探测状态。 */
  iosBackendStatus?: IosBackendStatus | null;
  /** 当前宿主机是否具备使用 iOS 功能的平台权限（非管理员 Windows 为 false）。 */
  iosSupported?: boolean;
  /** 主窗口统一托管的本机 jadx 探测状态。 */
  jadxStatus?: JadxStatus | null;
  /** 配置 JSON 导入成功后的递增版本号，用于触发草稿同步刷新避免保存倒灌覆盖。 */
  importRevision?: number;
  /** 打开设置弹窗时默认选中的导航分区。 */
  initialSection?: SettingsSectionId;
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
}

export type SettingsSectionId =
  | "appearance"
  | "tools"
  | "colors"
  | "rules"
  | "keymap"
  | "media";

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
  onExportDiagnostics,
  adbPathResolved = null,
  adbSourceResolved = null,
  iosBackendStatus = null,
  iosSupported = true,
  jadxStatus = null,
  importRevision = 0,
  initialSection = "appearance",
  onClose,
}) => {
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  useFocusTrap(cardRef, true);

  // 对嵌套对象（如 darkColors/lightColors/buffers）做深拷贝作为草稿，确保点击取消时不污染外部状态
  const [draft, setDraft] = useState<AppSettings>(() => JSON.parse(JSON.stringify(settings)));
  // 复制折叠/高亮规则数组作为草稿，支持在保存前自由增删与开关规则
  const [rules, setRules] = useState<FoldRule[]>(() => foldRules.map((r) => ({ ...r })));
  const [hlRules, setHlRules] = useState<HighlightRule[]>(() =>
    highlightRules.map((r) => ({ ...r }))
  );

  // 左侧双栏导航与搜索关键字
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(initialSection);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const isRecordingKeymapRef = useRef(false);
  const handleKeymapRecordingChange = useCallback((recording: boolean) => {
    isRecordingKeymapRef.current = recording;
  }, []);

  useEffect(() => {
    setActiveSection(initialSection);
  }, [initialSection]);

  // 日志配色页预览/编辑模式（提升到壳层，切换分区时不丢失选择）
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
            "appearance general theme 主题 dark light system language 语言 auto zh en font 字号 size buffer 缓存 缓冲 default filter tab tray 托盘 dock menu menubar 菜单栏 close minimize 驻留",
        },
        {
          id: "tools" as const,
          label: t.settingsNavTools,
          icon: Terminal,
          keywords: iosSupported
            ? "adb sdk path 路径 bundled system custom buffers main crash events radio clear device editor 编辑器 vscode cursor android studio mapping r8 proguard source 源码 root project jadx apk decompile 反编译 ios idevice usbmuxd apple amds iphone ipad 苹果 ddi disk image 镜像"
            : "adb sdk path 路径 bundled system custom buffers main crash events radio clear device editor 编辑器 vscode cursor android studio mapping r8 proguard source 源码 root project jadx apk decompile 反编译",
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
          id: "keymap" as const,
          label: t.settingsNavKeymap,
          icon: Keyboard,
          keywords:
            "keymap shortcut shortcuts 快捷键 hotkey keybinding 热键 键位 binding tab split find clear zoom bookmark copy settings autocomplete",
        },
        {
          id: "media" as const,
          label: t.settingsNavMedia,
          icon: Video,
          keywords:
            "record 录屏 recording resolution bitrate mbps touches backup 备份 restore export 导出 import 导入 json config diagnostics 诊断 排障 bug report 脱敏",
        },
      ] as const,
    [
      t.settingsNavAppearance,
      t.settingsNavTools,
      t.settingsNavColors,
      t.settingsNavRules,
      t.settingsNavKeymap,
      t.settingsNavMedia,
      iosSupported,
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
    clamped.fontSize = Math.max(10, Math.min(22, Math.round(Number(clamped.fontSize) || 12)));
    clamped.maxBufferMb = Math.max(1, Math.min(256, Math.round(Number(clamped.maxBufferMb) || 20)));
    clamped.recordBitRateMb = Math.max(1, Math.min(24, Math.round(Number(clamped.recordBitRateMb) || 4)));
    setDraft(clamped);
    onSaveSettings(clamped);
    const dedupedRules = dedupeFoldRules(rules).map((r) => ({ ...r }));
    setRules(dedupedRules);
    onSaveFoldRules(dedupedRules);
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
      // 快捷键录制或按快捷键查找期间，交由 Keymap 分区处理键盘事件
      if (isRecordingKeymapRef.current) return;
      // 仅当本弹窗处于 LIFO 栈顶时响应快捷键，避免上方 ConfirmModal 弹出时误关本窗口
      if (!isTopMostModal(cardRef.current)) return;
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
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (mod && e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        saveAndCloseRef.current();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, []);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={cardRef}
        tabIndex={-1}
        className="modal-card settings-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span id={titleId}>{t.settingsModalTitle}</span>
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

        {/* IntelliJ IDEA New UI 双栏设置主体 */}
        <div className="settings-layout">
          {/* 左侧搜索 + 分类导航栏 */}
          <aside className="settings-sidebar">
            <div className="settings-search-wrap">
              <Search size={13} strokeWidth={1.5} className="settings-search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                className="ij-input settings-search-input"
                placeholder={t.settingsSearchPlaceholder}
                aria-label={t.settingsSearchPlaceholder}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="icon-btn"
                  title={t.clearFilterTip}
                  aria-label={t.clearFilterTip}
                  style={{ position: "absolute", right: 2, width: 20, height: 20 }}
                  onClick={() => {
                    setSearchQuery("");
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={12} aria-hidden="true" />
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
                      aria-current={isActive ? "page" : undefined}
                      onClick={() => setActiveSection(item.id)}
                    >
                      <Icon size={14} strokeWidth={1.5} style={{ flexShrink: 0 }} aria-hidden="true" />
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
              <SettingsAppearanceSection t={t} draft={draft} setDraft={setDraft} />
            )}

            {effectiveSection === "tools" && (
              <SettingsToolsSection
                t={t}
                draft={draft}
                setDraft={setDraft}
                savedAdbPath={settings.adbPath}
                jadxStatus={jadxStatus}
                adbPathResolved={adbPathResolved}
                adbSourceResolved={adbSourceResolved}
                savedIosEnabled={settings.iosEnabled}
                iosBackendStatus={iosBackendStatus}
                iosSupported={iosSupported}
              />
            )}

            {effectiveSection === "colors" && (
              <SettingsColorsSection
                t={t}
                draft={draft}
                setDraft={setDraft}
                previewMode={previewMode}
                onChangePreviewMode={setPreviewMode}
              />
            )}

            {effectiveSection === "rules" && (
              <SettingsRulesSection
                t={t}
                rules={rules}
                setRules={setRules}
                hlRules={hlRules}
                setHlRules={setHlRules}
              />
            )}

            {effectiveSection === "keymap" && (
              <SettingsKeymapSection
                t={t}
                draft={draft}
                setDraft={setDraft}
                modalRef={cardRef}
                onRecordingChange={handleKeymapRecordingChange}
              />
            )}

            {effectiveSection === "media" && (
              <SettingsMediaSection
                t={t}
                draft={draft}
                setDraft={setDraft}
                onExportConfig={onExportConfig}
                onImportConfig={onImportConfig}
                onExportDiagnostics={onExportDiagnostics}
              />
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
                <span className="settings-unsaved-dot" aria-hidden="true" />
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
