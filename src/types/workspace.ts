/**
 * @file 工作区、主题配色、分屏树、快捷键与全局应用设置类型模块。
 */
import type { FormattingOptions, LogLevel } from "./log";

/** 应用主题模式 */
export type ThemeMode = "system" | "dark" | "light";
/** 界面语言模式 */
export type LanguageMode = "auto" | "zh" | "en";

/** 单个日志级别的前景色与徽章配色定义 */
export interface LogLevelColor {
  /** 日志正文前景色 */
  fg: string;
  /** 级别徽章背景色 */
  badgeBg: string;
  /** 级别徽章文字色 */
  badgeFg: string;
}

/** 完整六级日志配色方案映射 */
export type LogColorScheme = Record<LogLevel, LogLevelColor>;

/** 筛选历史与收藏记录项 */
export interface FilterHistoryItem {
  /** 记录唯一 ID */
  id: string;
  /** 查询表达式文本 */
  query: string;
  /** 从查询中提取或用户指定的名称 */
  name?: string;
  /** 是否已标星收藏 */
  starred: boolean;
  /** 最近一次使用的时间戳（毫秒） */
  lastUsedAt: number;
}

/** 日志自动折叠规则定义 */
export interface FoldRule {
  /** 规则唯一 ID */
  id: string;
  /** 匹配类型：精确 Tag、正文包含或正则表达式 */
  kind: "tag" | "message_contains" | "regex";
  /** 匹配模式字符串 */
  pattern: string;
  /** 是否启用该规则 */
  enabled: boolean;
}

/** 日志关键词高亮规则定义 */
export interface HighlightRule {
  /** 规则唯一 ID */
  id: string;
  /** 匹配类型：精确 Tag、正文包含或正则表达式 */
  kind: "tag" | "message_contains" | "regex";
  /** 匹配模式字符串 */
  pattern: string;
  /** 命中行背景高亮色 */
  bgColor: string;
  /** 是否启用该规则 */
  enabled: boolean;
}

/** 多选日志行统计与时间差（Δ Time）快照 */
export interface SelectionInfo {
  /** 选中的总行数 */
  count: number;
  /** 首尾行时间差（毫秒，绝对值；任一端点已被前端切片缓存淘汰时为 null） */
  deltaMs: number | null;
}

/** 单个 Logcat 分屏窗格的运行时与持久化状态 */
export interface PaneState {
  /** 窗格唯一 ID */
  id: string;
  /** 当前绑定的设备序列号或离线文件标识 */
  deviceSerial: string;
  /** 当前输入的筛选查询语句 */
  query: string;
  /** 查询是否区分大小写 */
  caseSensitive: boolean;
  /** 逻辑清屏水位线 ID，仅展示大于该 ID 的日志 */
  minEntryId: number;
  /** 是否暂停日志接收更新 */
  isPaused: boolean;
  /** 暂停时刻冻结的最大条目 ID */
  pausedMaxId?: number | null;
  /** 是否自动滚动到底部最新日志 */
  autoScroll: boolean;
  /** 当前窗格的列显示格式配置 */
  formatting: FormattingOptions;
  /** 视图内查找栏是否展开 */
  findOpen: boolean;
  /** 视图内查找关键词 */
  findQuery: string;
  /** 视图内查找是否启用正则 */
  findRegex: boolean;
  /** 视图内查找是否区分大小写 */
  findCaseSensitive: boolean;
}

/** 二叉分屏布局树节点（叶子节点代表窗格，分支节点代表水平/垂直拆分） */
export type SplitNode =
  | {
      /** 叶子节点标识 */
      type: "leaf";
      /** 关联的窗格 ID */
      paneId: string;
    }
  | {
      /** 拆分容器节点标识 */
      type: "split";
      /** 拆分节点唯一 ID */
      id: string;
      /** 拆分方向：horizontal 为左右拆分，vertical 为上下拆分 */
      direction: "horizontal" | "vertical";
      /** 第一子节点的占比（0 ~ 1） */
      ratio: number;
      /** 左侧或上侧子节点 */
      first: SplitNode;
      /** 右侧或下侧子节点 */
      second: SplitNode;
    };

/** 顶部标签页状态对象 */
export interface LogcatTab {
  /** 标签页唯一 ID */
  id: string;
  /** 标签页标题 */
  title: string;
  /** 是否为用户双击重命名的自定义标题 */
  customTitle?: boolean;
  /** 该标签页内部的分屏树根节点 */
  root: SplitNode;
  /** 当前聚焦的活动窗格 ID */
  activePaneId: string;
}

/** 可自定义的快捷键动作 ID */
export type ShortcutActionId =
  | "newTab"
  | "closePaneOrTab"
  | "splitRight"
  | "splitDown"
  | "focusQuery"
  | "triggerAutocomplete"
  | "findInPane"
  | "clearLogcat"
  | "copySelected"
  | "toggleBookmark"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"
  | "openSettings";

/** 用户自定义快捷键覆写表（空字符串表示已解除绑定） */
export type KeymapOverrides = Partial<Record<ShortcutActionId, string>>;

/** 全局应用设置 */
export interface AppSettings {
  /** 设置结构版本号，用于工作区升级迁移 */
  settingsVersion?: number;
  /** 主题外观模式 */
  themeMode: ThemeMode;
  /** 界面语言设置 */
  language: LanguageMode;
  /** 日志区字体大小（px） */
  fontSize: number;
  /** 单设备环形日志缓冲区上限（MB） */
  maxBufferMb: number;
  /** 启用的 ADB 日志缓冲区列表（如 main/system/crash） */
  buffers: string[];
  /** 新建标签页时默认填入的筛选语句 */
  defaultNewTabQuery: string;
  /** 清屏时是否同时执行 adb logcat -c 清空设备缓冲 */
  clearDeviceOnClear: boolean;
  /** 手动指定的 ADB 可执行文件路径，为空时自动探测 */
  adbPath: string;
  /** 点击堆栈跳转时调用的外部编辑器命令模板 */
  externalEditorCmd: string;
  /** Android 项目源码根目录（用于源码定位与包名自动探测） */
  projectRoot: string;
  /** R8/ProGuard mapping.txt 文件路径（用于混淆堆栈还原） */
  mappingPath: string;
  /** 手动指定的 jadx 可执行文件路径，为空时自动探测 */
  jadxPath: string;
  /** 是否启用 iOS 设备发现与日志支持（关闭后跳过后台 usbmuxd 探测） */
  iosEnabled: boolean;
  /** 手动指定的本地 iOS DDI（Developer Disk Image）搜索目录，为空时自动探测 */
  iosDdiDir: string;
  /** 录屏可选分辨率（如 "720x1280"，留空为设备默认） */
  recordSize?: string;
  /** 录屏可选码率（Mbps，留空为设备默认 4Mbps） */
  recordBitRateMb?: number;
  /** 录屏期间是否临时开启系统「显示触摸点」 */
  recordShowTouches?: boolean;
  /** iOS 录屏是否尝试采集设备音频（仅 macOS USB iOS，首次开启请求麦克风权限） */
  recordIosAudio?: boolean;
  /** 是否在顶部菜单栏（macOS）或系统托盘（Windows）显示图标 */
  showTrayIcon?: boolean;
  /** 是否隐藏底部 Dock 图标（仅 macOS，依赖 showTrayIcon 开启） */
  hideDockIcon?: boolean;
  /** 关闭主窗口时是否隐藏到菜单栏/托盘而不退出应用 */
  closeToTray?: boolean;
  /** 深色主题下的日志级别配色 */
  darkColors: LogColorScheme;
  /** 浅色主题下的日志级别配色 */
  lightColors: LogColorScheme;
  /** 用户自定义快捷键覆写（未列出的项使用默认值，空字符串表示禁用） */
  keymap?: KeymapOverrides;
}

/** 默认深色主题日志级别配色（对齐 IntelliJ New UI Dark） */
export const DEFAULT_DARK_COLORS: LogColorScheme = {
  VERBOSE: { fg: "#9DA0A8", badgeBg: "#43454A", badgeFg: "#D0D2D8" },
  DEBUG: { fg: "#6897BB", badgeBg: "#253B56", badgeFg: "#6AA8F5" },
  INFO: { fg: "#6AAB73", badgeBg: "#263B2A", badgeFg: "#6CC078" },
  WARN: { fg: "#E2A83B", badgeBg: "#4A3A19", badgeFg: "#F5BD4F" },
  ERROR: { fg: "#F75464", badgeBg: "#4E2226", badgeFg: "#FF6B78" },
  ASSERT: { fg: "#FF6B68", badgeBg: "#611F24", badgeFg: "#FF8785" },
};

/** 默认浅色主题日志级别配色（对齐 IntelliJ New UI Light） */
export const DEFAULT_LIGHT_COLORS: LogColorScheme = {
  VERBOSE: { fg: "#5A5D65", badgeBg: "#E6E8EC", badgeFg: "#4E5157" },
  DEBUG: { fg: "#1D5CC2", badgeBg: "#D9E8FC", badgeFg: "#174EA6" },
  INFO: { fg: "#2E7D32", badgeBg: "#D8F0DC", badgeFg: "#1E6B23" },
  WARN: { fg: "#A66A00", badgeBg: "#FCEBC2", badgeFg: "#8A5600" },
  ERROR: { fg: "#CF222E", badgeBg: "#FADADD", badgeFg: "#B81420" },
  ASSERT: { fg: "#A40E26", badgeBg: "#F7C5CA", badgeFg: "#8E0B1F" },
};


/** 应用初始默认设置 */
export const DEFAULT_SETTINGS: AppSettings = {
  settingsVersion: 3,
  themeMode: "system",
  language: "auto",
  fontSize: 12,
  maxBufferMb: 20,
  buffers: ["main", "system", "crash"],
  defaultNewTabQuery: "",
  clearDeviceOnClear: true,
  adbPath: "",
  externalEditorCmd: "code -g {file}:{line}",
  projectRoot: "",
  mappingPath: "",
  jadxPath: "",
  iosEnabled: true,
  iosDdiDir: "",
  recordSize: "",
  recordBitRateMb: 4,
  recordShowTouches: false,
  recordIosAudio: false,
  showTrayIcon: false,
  hideDockIcon: false,
  closeToTray: false,
  darkColors: DEFAULT_DARK_COLORS,
  lightColors: DEFAULT_LIGHT_COLORS,
};

