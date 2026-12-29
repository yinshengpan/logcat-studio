/**
 * @file 核心领域类型与默认配置常量模块
 * 定义日志条目、设备信息、查询统计、分屏树、格式化视图及应用设置等前后端共享结构。
 */

/** Android Logcat 标准日志级别 */
export type LogLevel = "VERBOSE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "ASSERT";

/** 日志流中的条目类型（普通日志、进程启停分隔行或系统提示） */
export type EntryType = "log" | "process_started" | "process_ended" | "system_notice";

/** 单条解析后的 Logcat 日志条目 */
export interface LogEntry {
  /** 后端分配的全局递增唯一条目 ID */
  id: number;
  /** 条目类型 */
  entryType: EntryType;
  /** 日志时间戳（秒级 Unix 时间） */
  timestampSec: number;
  /** 日志时间戳的纳秒偏移部分 */
  timestampNanos: number;
  /** 进程 ID */
  pid: number;
  /** 线程 ID */
  tid: number;
  /** 可选的用户 UID */
  uid?: number | null;
  /** 日志级别 */
  level: LogLevel;
  /** 日志标签（Tag） */
  tag: string;
  /** 解析出的应用包名 */
  packageName: string;
  /** 进程名称 */
  processName: string;
  /** 日志正文（多行堆栈会合并在此字段） */
  message: string;
  /** 来源日志缓冲区（如 main / system / crash / events / radio） */
  buffer?: string;
  /** 是否属于应用崩溃或 Tombstone 日志 */
  isCrash: boolean;
  /** 是否包含 Java/Kotlin 异常堆栈 */
  isStacktrace: boolean;
  /** 该条目包含的物理行数 */
  lineCount: number;
}

/** 设备操作系统平台分类 */
export type DevicePlatform = "android" | "ios";

/** 由后端根据设备平台与宿主机 OS 下发的能力声明 */
export interface DeviceCapabilities {
  logs: boolean;
  screenshot: boolean;
  screenRecord: boolean;
  clipboardPull: boolean;
  clipboardPush: boolean;
  clearDeviceBuffer: boolean;
  scrcpy: boolean;
  foregroundApp: boolean;
  processActions: boolean;
  storageInspector: boolean;
  apkInspector: boolean;
  mapping: boolean;
  buffers: boolean;
  deviceExplorer?: boolean;
  devicePair?: boolean;
  bugreport?: boolean;
  networkProxy?: boolean;
}

const DEFAULT_ANDROID_CAPS: DeviceCapabilities = {
  logs: true,
  screenshot: true,
  screenRecord: true,
  clipboardPull: true,
  clipboardPush: true,
  clearDeviceBuffer: true,
  scrcpy: true,
  foregroundApp: true,
  processActions: true,
  storageInspector: true,
  apkInspector: true,
  mapping: true,
  buffers: true,
  deviceExplorer: true,
  devicePair: false,
  bugreport: true,
  networkProxy: true,
};

const DEFAULT_IOS_ONLINE_CAPS: DeviceCapabilities = {
  logs: true,
  screenshot: true,
  screenRecord: false,
  clipboardPull: true,
  clipboardPush: true,
  clearDeviceBuffer: false,
  scrcpy: false,
  foregroundApp: false,
  processActions: true,
  storageInspector: false,
  apkInspector: false,
  mapping: false,
  buffers: false,
  deviceExplorer: true,
  devicePair: true,
  bugreport: false,
  networkProxy: false,
};

const DEFAULT_OFFLINE_CAPS: DeviceCapabilities = {
  logs: false,
  screenshot: false,
  screenRecord: false,
  clipboardPull: false,
  clipboardPush: false,
  clearDeviceBuffer: false,
  scrcpy: false,
  foregroundApp: false,
  processActions: false,
  storageInspector: false,
  apkInspector: false,
  mapping: true,
  buffers: false,
  deviceExplorer: false,
  devicePair: false,
  bugreport: false,
  networkProxy: false,
};

/** 判断设备记录是否属于在线/实时 iOS 设备（显式排除离线文件，兼容 `platform` 与 `ios://` 前缀）。 */
export function isIosDeviceInfo(device?: DeviceInfo | null): boolean {
  return Boolean(
    device && !device.isOfflineFile && (device.platform === "ios" || device.serial.startsWith("ios://"))
  );
}

/** 判断设备是否为在线可用的 Android（ADB）设备（排除离线文件与 iOS 设备）。 */
export function isOnlineAndroidDevice(device?: DeviceInfo | null): boolean {
  return Boolean(
    device && !device.isOfflineFile && device.state === "device" && !isIosDeviceInfo(device)
  );
}

/**
 * 解析当前设备生效的能力集合（优先使用后端下发的 `capabilities`，缺省时按平台兜底以兼容旧测试或无设备态）。
 */
export function resolveDeviceCapabilities(device?: DeviceInfo | null): DeviceCapabilities {
  if (device?.capabilities) return device.capabilities;
  if (!device) return DEFAULT_ANDROID_CAPS;
  if (device.isOfflineFile) return DEFAULT_OFFLINE_CAPS;
  if (isIosDeviceInfo(device)) {
    return DEFAULT_IOS_ONLINE_CAPS;
  }
  return DEFAULT_ANDROID_CAPS;
}

/** 已连接设备或导入的离线日志源信息 */
export interface DeviceInfo {
  /** 设备序列号（Android 序列号、`ios://<udid>` 或离线文件虚拟标识） */
  serial: string;
  /** 设备状态（如 device / offline / unauthorized） */
  state: string;
  /** 设备型号名称 */
  model: string;
  /** 设备产品代号（Android product 或 iOS ProductType） */
  product: string;
  /** 系统版本号（Android 如 14，iOS 如 18.2） */
  androidVersion: string;
  /** 可选的 Android API Level */
  apiLevel?: number | null;
  /** 连接方式（如 usb / wifi / emulator / file） */
  connectionType: string;
  /** 是否为导入的离线 .logcat 文件 */
  isOfflineFile: boolean;
  /** 离线文件导入时因超出缓冲上限被淘汰的开头行数（未截断时为 undefined） */
  offlineTruncatedCount?: number;
  /** 设备平台（缺省为 android） */
  platform?: DevicePlatform;
  /** 由后端下发的功能能力声明 */
  capabilities?: DeviceCapabilities;
}

/** 包名别名映射表（如 mine -> ["com.example.app"]） */
export type PackageAliases = Record<string, string[]>;

/** 经过折叠规则处理后的单行渲染数据 */
export interface DisplayRow {
  /** 原始日志条目（折叠组时为代表行） */
  entry: LogEntry;
  /** 当前行代表的折叠组总行数（未折叠时为 1，折叠时为合并后的组内行数 `run_len`） */
  foldedCount: number;
  /** 命中折叠规则的提示标签 */
  foldedLabel?: string | null;
  /** 是否为已展开折叠组的合成标题行 */
  foldedExpanded?: boolean;
}

/** 滚动条右侧时间轴上的错误/警告标记刻度 */
export interface MarkerTick {
  /** 在当前过滤结果列表中的行索引 */
  filteredIndex: number;
  /** 对应的日志级别数值（用于决定标记颜色） */
  level: number;
}

/** 按目标时间戳在窗格中定位最接近行时的结果（含命中时间戳与有符号毫秒偏差） */
export interface TimestampMatchResult {
  /** 在当前窗格过滤槽位中的行索引 */
  index: number;
  /** 命中行时间戳（秒） */
  matchedSec: number;
  /** 命中行时间戳（纳秒偏移） */
  matchedNanos: number;
  /** 命中行时间戳减去目标时间戳的有符号毫秒差（`matched - target`） */
  deltaMs: number;
}

/** 后端执行查询过滤后的汇总结果与尾部预览数据 */
export interface QueryEvalResult {
  /** 当前缓冲区中保留的日志总条数 */
  totalBuffered: number;
  /** 满足当前筛选条件的日志总条数 */
  filteredCount: number;
  /** 当前可见过滤结果中第一条日志的 ID（无匹配行时为 0） */
  firstEntryId?: number;
  /** 底层流缓冲区中实际保留的首条日志 ID（空流时为 0，用于判断软清屏历史是否仍在缓存内） */
  bufferFirstEntryId?: number;
  /** 相对于上次查询在队列头部被淘汰的条目数 */
  frontEvicted?: number;
  /** 随结果返回的尾部切片起始索引 */
  tailStartIndex?: number;
  /** 随结果附带的尾部日志行切片，减少额外往返请求 */
  tailEntries?: DisplayRow[];
  /** 过滤结果中 ERROR/ASSERT 级别总数 */
  errorCount: number;
  /** 过滤结果中 WARN 级别总数 */
  warnCount: number;
  /** 过滤结果中崩溃条目总数 */
  crashCount: number;
  /** 当前缓冲区占用的内存字节数 */
  bufferBytes: number;
  /** 错误与警告在时间轴上的位置刻度列表 */
  markers: MarkerTick[];
  /** 查询语法错误提示信息 */
  queryError?: string | null;
  /** 通过 name:xxx 指定的自定义查询显示名称 */
  queryName?: string | null;
}

/** 崩溃或 ANR 事件分类 */
export type CrashKind = "java_crash" | "native_crash" | "anr";

/** 崩溃/ANR 汇总抽屉中的单条摘要项 */
export interface CrashSummaryItem {
  /** 在当前过滤列表中的行索引（用于点击直达） */
  filteredIndex: number;
  /** 对应的日志条目 ID */
  entryId: number;
  /** 崩溃事件分类 */
  kind: CrashKind;
  /** 发生时间（秒） */
  timestampSec: number;
  /** 发生时间（纳秒部分） */
  timestampNanos: number;
  /** 发生崩溃的进程 PID */
  pid: number;
  /** 关联日志 Tag */
  tag: string;
  /** 关联包名 */
  packageName: string;
  /** 提取后的首行崩溃摘要 */
  summary: string;
  /** 完整崩溃日志正文 */
  message: string;
}

/** 来自设备活跃日志的自动补全候选集合 */
export interface AutocompleteSuggestions {
  /** 候选 Tag 列表 */
  tags: string[];
  /** 候选包名列表 */
  packages: string[];
  /** 候选进程名列表 */
  processes: string[];
}

/** 单个分屏窗格的日志列显示格式配置 */
export interface FormattingOptions {
  /** 格式预设模式 */
  preset: "standard" | "compact" | "custom";
  /** 是否显示时间戳列 */
  showTimestamp: boolean;
  /** 时间戳格式：完整日期时间或仅时分秒毫秒 */
  timestampFormat: "datetime" | "time";
  /** 是否显示行级耗时差（`+Δt`）列 */
  showDeltaTime?: boolean;
  /** 是否显示进程 PID 列 */
  showPid: boolean;
  /** 是否在 PID 后同时显示线程 TID */
  showTid: boolean;
  /** 是否显示 Tag 列 */
  showTag: boolean;
  /** Tag 列固定显示宽度（字符数） */
  tagWidth: number;
  /** 相邻行 Tag 相同时是否重复显示 */
  showRepeatedTags: boolean;
  /** 是否显示包名列 */
  showPackage: boolean;
  /** 包名列固定显示宽度（字符数） */
  packageWidth: number;
  /** 相邻行包名相同时是否重复显示 */
  showRepeatedPackages: boolean;
  /** 日志正文是否开启自动换行 */
  softWrap: boolean;
}

/** 标准视图默认格式化配置 */
export const STANDARD_FORMATTING: FormattingOptions = {
  preset: "standard",
  showTimestamp: true,
  timestampFormat: "datetime",
  showDeltaTime: false,
  showPid: true,
  showTid: true,
  showTag: true,
  tagWidth: 23,
  showRepeatedTags: true,
  showPackage: true,
  packageWidth: 26,
  showRepeatedPackages: true,
  softWrap: false,
};

/** 精简视图默认格式化配置 */
export const COMPACT_FORMATTING: FormattingOptions = {
  preset: "compact",
  showTimestamp: true,
  timestampFormat: "time",
  showDeltaTime: false,
  showPid: false,
  showTid: false,
  showTag: false,
  tagWidth: 23,
  showRepeatedTags: false,
  showPackage: false,
  packageWidth: 32,
  showRepeatedPackages: false,
  softWrap: false,
};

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

/** Xlog 解密用的 App 密钥摘要配置（私钥仅保存在后端受保护凭据库，前端只持有脱敏预览） */
export interface XlogAppProfile {
  id: string;
  name: string;
  /** 脱敏后的私钥预览（仅保留首尾 6 位） */
  keyPreview: string;
  /** 后端凭据库中是否存在有效私钥 */
  hasKey: boolean;
}

/** 历史遗留在 localStorage 中的明文 Xlog Profile 结构（仅用于一次性无感迁移后立即擦除） */
export interface LegacyXlogAppProfile {
  id: string;
  name: string;
  privateKey: string;
}

/** 扫描 Xlog 文件或目录后的元数据与默认保存位置建议 */
export interface XlogScanResult {
  isDir: boolean;
  inputPath: string;
  fileCount: number;
  totalBytes: number;
  previewFiles: string[];
  defaultSavePath: string;
  defaultSaveDir: string;
  suggestedSubdirName?: string | null;
  requiresKey: boolean;
  isLikelyXlog: boolean;
}

/** Xlog 解密实时进度事件载荷 */
export interface XlogDecodeProgress {
  jobId: string;
  current: number;
  total: number;
  fileName: string;
}

/** 单个 Xlog 文件解密失败信息 */
export interface XlogFileError {
  file: string;
  error: string;
}

/** Xlog 解密完成汇总结果 */
export interface XlogDecodeResult {
  total: number;
  succeeded: number;
  failed: number;
  warningBlocks: number;
  cancelled: boolean;
  outputPath: string;
  outputFiles: string[];
  errors: XlogFileError[];
  elapsedMs: number;
}

/** ADB 工具箱 - 单个已安装应用详情 */
export interface AdbPackageInfo {
  packageName: string;
  versionName: string;
  versionCode: string;
  targetSdk: string;
  minSdk: string;
  appName: string;
  isSystem: boolean;
  isDebuggable: boolean;
  installer: string;
  firstInstallTime: string;
  lastUpdateTime: string;
}

/** ADB 工具箱 - 批量提取的单个应用安装/更新时间 */
export interface AdbPackageTimestamps {
  firstInstallTime: string;
  lastUpdateTime: string;
}

/** 探测到的宿主机系统 HTTP 代理信息 */
export interface HostProxyInfo {
  /** 宿主机系统配置中的原始代理地址（如 `127.0.0.1:1080`） */
  rawProxy: string;
  /** 可下发给手机的代理地址（回环地址已自动替换为宿主机局域网 IP；无局域网 IP 时为空字符串） */
  deviceProxy: string;
  /** 是否将回环地址替换为宿主机局域网 IP */
  rewrittenLoopback: boolean;
  /** 代理来源标记（`"macos"` / `"windows"` / `"gnome"` / `"env"`） */
  source: string;
}

/** 宿主机局域网 IP 与系统代理检测快照 */
export interface HostProxySnapshot {
  hostLanIp: string;
  hostProxy: HostProxyInfo | null;
}

/** ADB 工具箱 - 设备运行概览与高频开发者开关快照 */
export interface AdbDeviceOverview {
  model: string;
  manufacturer: string;
  androidVersion: string;
  apiLevel: string;
  abi: string;
  resolution: string;
  density: string;
  ipAddress: string;
  wifiSsid: string;
  batteryLevel: number | null;
  batteryTempC: number | null;
  isCharging: boolean;
  storageSummary: string;
  showLayoutBounds: boolean;
  showTouches: boolean;
  pointerLocation: boolean;
  overdrawMode: string;
  stayAwake: boolean;
  animatorScale: string;
  httpProxy: string;
  nightMode: string;
  fontScale: string;
  hostLanIp: string;
  hostProxy: HostProxyInfo | null;
}

/** ADB 工具箱 - 当前顶层前台 Activity */
export interface AdbTopActivity {
  packageName: string;
  activityName: string;
  rawLine: string;
}

/** ADB 工具箱 - 支持的开发者开关与代理键 */
export type AdbDevToggleKind =
  | "layout_bounds"
  | "show_touches"
  | "pointer_location"
  | "overdraw"
  | "stay_awake"
  | "animator_scale"
  | "http_proxy"
  | "night_mode"
  | "font_scale";

/** ADB 工具箱 - 支持的快捷动作类型 */
export type AdbQuickActionKind =
  | "deeplink"
  | "input_text"
  | "input_text_enter"
  | "open_dev_settings"
  | "launch_app";

/** ADB 工具箱 - 独立窗口侧边栏分区标识 */
export type AdbToolsTabId = "apps" | "device" | "proxy" | "actions" | "bugreport";

/** 独立「ADB 工具箱」窗口启动/聚焦载荷 */
export interface AdbToolsWindowLaunch {
  serial?: string | null;
  apkPath?: string | null;
  tab?: AdbToolsTabId | null;
}

/** 独立「Xlog 解密」窗口启动/聚焦载荷 */
export interface XlogWindowLaunch {
  path?: string | null;
}

/** ADB 工具箱 - Bugreport 后台采集状态 */
export type BugreportJobStatus = "running" | "done" | "cancelled" | "error";

/** ADB 工具箱 - Bugreport 后台采集进度事件载荷 */
export interface BugreportProgressEvent {
  jobId: string;
  serial: string;
  status: BugreportJobStatus;
  percent: number | null;
  stage: string;
  outputPath: string;
  fileSizeBytes: number | null;
  startedAtMs?: number | null;
  error: string | null;
}

/** 设备文件浏览器 - 单个目录项 */
export interface DeviceFileEntry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  linkTarget?: string | null;
  permissions: string;
  size: number;
  modified: string;
}

/** 设备文件浏览器 - 只读预览结果 */
export interface DeviceFilePreview {
  path: string;
  content: string;
  truncated: boolean;
  isBinary: boolean;
  bytesRead: number;
}

/** 分片日志（Android `ChunkedDebugTree`：`[#<seq> <index>/<total>] <body?>`）按需拼装结果 */
export interface ChunkedJsonResult {
  /** 分片组短编号 */
  seq: number;
  /** 分片总数 N */
  total: number;
  /** 缓冲中实际命中的 1-based 分片序号（升序） */
  foundIndices: number[];
  /** 是否在未超上限的前提下集齐全部分片 */
  complete: boolean;
  /** 拼装正文是否超过 2 MiB 安全上限 */
  tooLarge: boolean;
  /** 已收集分片正文的字节总和 */
  totalBytes: number;
  /** 按 1..N 排序、已剥离前缀的正文列表（仅 `complete === true` 时非空） */
  chunks: string[];
}

/** 应用存储检查器 - 存储文件类型 */
export type StorageKind = "sqlite" | "shared_prefs" | "datastore";

/** 跨窗口启动/聚焦「应用存储检查器」时的目标载荷 */
export interface StorageWindowLaunch {
  serial?: string | null;
  packageName?: string | null;
  remotePath?: string | null;
  localPath?: string | null;
  localPaths?: string[] | null;
  kind?: StorageKind | null;
}

/** 打开 SQLite 或 KV 文件的数据来源 */
export type StorageOpenSource =
  | {
      kind: "device";
      serial: string;
      remotePath: string;
      runAsPkg?: string | null;
    }
  | {
      kind: "local";
      localPath: string;
    };

/** 应用私有目录下的单个存储文件项 */
export interface StorageFileEntry {
  name: string;
  remotePath: string;
  size: number;
  modified: string;
  kind: StorageKind;
  hasWal: boolean;
  walSize: number;
}

/** 应用存储文件分类清单 */
export interface AppStorageCatalog {
  packageName: string;
  userId?: string | null;
  databases: StorageFileEntry[];
  sharedPrefs: StorageFileEntry[];
  dataStores: StorageFileEntry[];
}

/** SQLite 表列元信息 */
export interface SqliteColumnInfo {
  name: string;
  colType: string;
  notNull: boolean;
  defaultValue?: string | null;
  primaryKey: boolean;
}

/** SQLite 表或视图元信息 */
export interface SqliteTableMeta {
  name: string;
  tableType: string;
  rowCount: number;
  sql: string;
  columns: SqliteColumnInfo[];
}

/** SQLite 快照概览 */
export interface SqliteSnapshotInfo {
  snapshotId: string;
  displayName: string;
  sourcePath: string;
  fileSize: number;
  hasWal: boolean;
  walSize: number;
  sqliteVersion: string;
  tables: SqliteTableMeta[];
}

/** SQLite 单元格值（与 Rust tagged enum 一一对应） */
export type SqliteCellValue =
  | { kind: "null" }
  | { kind: "integer"; value: number }
  | { kind: "real"; value: number }
  | { kind: "text"; value: { text: string; truncated: boolean } }
  | { kind: "blob"; value: { size: number; hexPreview: string } };

/** SQLite 查询结果 */
export interface SqliteQueryResult {
  columns: string[];
  rows: SqliteCellValue[][];
  totalRows: number;
  elapsedMs: number;
  truncated: boolean;
}

/** SharedPreferences / DataStore 解析后的单条键值 */
export interface KvEntry {
  key: string;
  valueType: string;
  value: string;
}

/** SharedPreferences / DataStore 文件解析结果 */
export interface KvFileContent {
  displayName: string;
  sourcePath: string;
  fileSize: number;
  format: string;
  detectedSchema: string;
  entries: KvEntry[];
  /** 是否允许编辑写回（仅明文 SharedPreferences XML 与 Preferences DataStore 为 true） */
  editable: boolean;
  /** 只读原因标识（如 `encrypted_shared_prefs` / `proto_wire_readonly`） */
  readOnlyReason?: string | null;
}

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
  showTrayIcon: false,
  hideDockIcon: false,
  closeToTray: false,
  darkColors: DEFAULT_DARK_COLORS,
  lightColors: DEFAULT_LIGHT_COLORS,
};

/** 独立「APK 检查器 / 反编译」窗口启动时投递的目标上下文 */
export interface ApkInspectorWindowLaunch {
  serial?: string;
  packageName?: string;
  apkPath?: string;
  targetClass?: string;
  targetMember?: string;
  exceptionSummary?: string;
}

/** 本机 jadx / jadx-gui 探测状态 */
export interface JadxStatus {
  available: boolean;
  path: string | null;
  guiPath: string | null;
  version: string | null;
  source: string;
  error: string | null;
}

/** APK 索引中的包名前缀分组统计 */
export interface ApkPackageGroup {
  prefix: string;
  classCount: number;
}

/** 已打开 APK / AAB / DEX 会话摘要 */
export interface ApkSessionSummary {
  sessionId: string;
  sourceLabel: string;
  apkPath: string;
  isPulledFromDevice: boolean;
  dexCount: number;
  classCount: number;
  methodCount: number;
  fieldCount: number;
  topPackages: ApkPackageGroup[];
  splitApkCount: number;
}

/** APK 类检索单条摘要 */
export interface ApkClassSummary {
  className: string;
  simpleName: string;
  packageName: string;
  mappedOriginal: string | null;
  dexName: string;
  sourceFile: string | null;
  accessFlags: string;
  fieldCount: number;
  methodCount: number;
}

/** APK 类检索结果 */
export interface ApkClassSearchResult {
  totalMatched: number;
  items: ApkClassSummary[];
}

/** DEX 类字段元信息 */
export interface ApkFieldInfo {
  name: string;
  mappedName: string | null;
  fieldType: string;
  modifiers: string;
  isStatic: boolean;
}

/** DEX 类方法元信息 */
export interface ApkMethodInfo {
  name: string;
  mappedName: string | null;
  returnType: string;
  params: string[];
  modifiers: string;
  isDirect: boolean;
  hasCode: boolean;
}

/** 单个类的完整 DEX 结构详情与声明存根代码 */
export interface ApkClassDetail {
  className: string;
  mappedOriginal: string | null;
  dexName: string;
  sourceFile: string | null;
  modifiers: string;
  superclass: string | null;
  interfaces: string[];
  fields: ApkFieldInfo[];
  methods: ApkMethodInfo[];
  stubCode: string;
}

/** R8/ProGuard 四态诊断结论 */
export interface SymbolDiagnostic {
  status: "kept" | "obfuscated" | "stripped" | "member_missing";
  queriedClass: string;
  queriedMember: string | null;
  resolvedDexClass: string | null;
  mappedOriginalClass: string | null;
  mappedObfuscatedClass: string | null;
  matchedMembers: string[];
  hasMapping: boolean;
  suggestedKeepRules: string[];
  similarClasses: string[];
}

/** jadx 单类按需反编译或工作区缓存直读结果 */
export interface ApkDecompileResult {
  className: string;
  decompiledClassName: string;
  code: string;
  usedMapping: boolean;
  cached: boolean;
  fromWorkspace: boolean;
  fallbackNote: string | null;
}

/** 当前全局已加载 R8 Mapping 摘要状态 */
export interface ApkMappingStatus {
  loaded: boolean;
  path: string | null;
  classes: number;
  methods: number;
}

/** 整包反编译导出模式（仅输出独立文件夹） */
export type ApkExportMode = "full" | "sources_only" | "gradle";

/** 整包 `jadx` 反编译导出选项 */
export interface ApkFullExportOptions {
  mode: ApkExportMode;
  useMapping: boolean;
  deobf: boolean;
}

/** 整包 `jadx` 反编译导出进度与结果事件载荷 */
export interface ApkExportProgressEvent {
  jobId: string;
  sessionId: string;
  status: "running" | "done" | "cancelled" | "error";
  percent: number | null;
  stage: string;
  outputDir: string;
  elapsedMs: number;
  errorCount: number | null;
  note: string | null;
  error: string | null;
}

/** 后台整包反编译工作区缓存任务进度与状态载荷 */
export interface ApkWorkspaceDecompileStatus {
  jobId: string;
  sessionId: string;
  status: "running" | "ready" | "cancelled" | "error";
  percent: number | null;
  stage: string;
  elapsedMs: number;
  usedMapping: boolean;
  mappingRev: number;
  errorCount: number | null;
  note: string | null;
  error: string | null;
}

/** 后台反编译工作区全包源码全文检索单条命中 */
export interface ApkWorkspaceSearchHit {
  className: string;
  relPath: string;
  lineNo: number;
  preview: string;
}

/** 后台反编译工作区全包源码全文检索结果 */
export interface ApkWorkspaceSearchResult {
  hits: ApkWorkspaceSearchHit[];
  scannedFiles: number;
  truncated: boolean;
}

/** APK / AAB 压缩包条目体积分类标识 */
export type ApkEntryCategory =
  | "dex"
  | "native"
  | "res"
  | "assets"
  | "arsc"
  | "meta"
  | "other";

/** 压缩包内单个条目元数据 */
export interface ApkArchiveEntry {
  path: string;
  category: ApkEntryCategory;
  rawSize: number;
  compressedSize: number;
  compressionMethod: number;
  crc32: number;
  dataOffset: number;
}

/** 包体分类体积汇总 */
export interface ApkCategoryStat {
  category: ApkEntryCategory;
  rawSize: number;
  compressedSize: number;
  fileCount: number;
}

/** AndroidManifest.xml 中 <queries> 的单条包可见性声明 */
export interface ApkManifestQueryItem {
  kind: "package" | "intent" | "provider";
  value: string;
  detail: string | null;
}

/** AndroidManifest.xml 中的 <meta-data> 元数据条目 */
export interface ApkManifestMetaData {
  scope: string;
  name: string;
  value: string;
}

/** AndroidManifest.xml 中的 <uses-feature> 声明 */
export interface ApkManifestFeature {
  name: string;
  required: boolean | null;
}

/** AndroidManifest.xml 中的 <uses-library> / <uses-native-library> 声明 */
export interface ApkManifestLibrary {
  name: string;
  required: boolean | null;
  native: boolean;
}

/** 解码自二进制 AndroidManifest.xml 的摘要信息与核心声明列表 */
export interface ApkManifestSummary {
  packageName: string | null;
  versionCode: string | null;
  versionName: string | null;
  minSdk: number | null;
  targetSdk: number | null;
  compileSdk: number | null;
  debuggable: boolean | null;
  extractNativeLibs: boolean | null;
  applicationLabel: string | null;
  permissions: string[];
  queries: ApkManifestQueryItem[];
  metaData: ApkManifestMetaData[];
  usesFeatures: ApkManifestFeature[];
  usesLibraries: ApkManifestLibrary[];
  activityCount: number;
  serviceCount: number;
  receiverCount: number;
  providerCount: number;
}

/** APK 签名方案检测结果（v1 / v2 / v3 / v3.1） */
export interface ApkSigningInfo {
  v1: boolean;
  v2: boolean;
  v3: boolean;
  v31: boolean;
  certFiles: string[];
}

/** ELF PT_LOAD 段对齐信息 */
export interface ApkElfLoadSegment {
  offset: number;
  vaddr: number;
  filesz: number;
  memsz: number;
  align: number;
  flags: number;
  aligned16k: boolean;
}

/** 单个 Native .so 的体积与 16 KB 页对齐检查结果 */
export interface ApkNativeLibInfo {
  path: string;
  libName: string;
  abi: string;
  is64bit: boolean;
  rawSize: number;
  compressedSize: number;
  isStored: boolean;
  zipDataOffset: number;
  zipAligned16k: boolean;
  zipAligned4k: boolean;
  elfValid: boolean;
  elfClass: number;
  minLoadAlign: number;
  elfAligned16k: boolean;
  loadSegments: ApkElfLoadSegment[];
  stripStatus: "stripped" | "has_debug" | "unknown";
  status:
    | "compatible"
    | "incompatible"
    | "zip_unaligned"
    | "not_applicable_32bit"
    | "invalid_elf";
  detail: string;
}

/** Native .so 疑似来源依赖提示 */
export interface ApkNativeDepHint {
  name: string;
  coordinate: string | null;
  source: "known_lib" | "meta_inf" | "jni_package" | "caller_package";
}

/** DEX 中定位到的 loadLibrary / System.load 调用点 */
export interface ApkNativeLoaderCall {
  className: string;
  originalClassName: string | null;
  methodName: string;
  loadApi: string;
  dexName: string;
}

/** ELF .dynsym 导出的 JNI 类及其方法 */
export interface ApkNativeJniClass {
  className: string;
  originalClassName: string | null;
  methods: string[];
  inDex: boolean;
}

/** .so 的 DT_NEEDED 正向依赖或 required_by 反向依赖条目 */
export interface ApkNativeLibDep {
  libName: string;
  inApkPath: string | null;
  isSystem: boolean;
}

/** 单个 .so 的完整来源与调用归因报告 */
export interface ApkNativeOriginReport {
  path: string;
  libName: string;
  abi: string;
  soname: string | null;
  hasJniOnload: boolean;
  dependencyHints: ApkNativeDepHint[];
  loaderCalls: ApkNativeLoaderCall[];
  jniClasses: ApkNativeJniClass[];
  neededLibs: ApkNativeLibDep[];
  requiredBy: ApkNativeLibDep[];
  elfSymbolsTruncated: boolean;
}

/** 按 ABI 汇总的 Native 库体积与未对齐数 */
export interface ApkAbiStat {
  abi: string;
  is64bit: boolean;
  libCount: number;
  rawSize: number;
  compressedSize: number;
  unalignedCount: number;
}

/** APK 16 KB 页大小适配总览 */
export interface Apk16kSummary {
  total64bitLibs: number;
  compatibleLibs: number;
  elfIncompatibleLibs: number;
  zipUnalignedLibs: number;
  has64bitLibs: boolean;
  extractNativeLibs: boolean | null;
  overallStatus: "compatible" | "incompatible" | "warning" | "no_native";
}

/** CRC-32 重复文件分组 */
export interface ApkDuplicateGroup {
  crc32: number;
  rawSize: number;
  wastedRawBytes: number;
  wastedCompressedBytes: number;
  paths: string[];
}

/** 单个 classes*.dex 头部 64K 引用上限与体积统计 */
export interface ApkDexFileStat {
  dexName: string;
  rawSize: number;
  compressedSize: number;
  stringIds: number;
  typeIds: number;
  protoIds: number;
  fieldIds: number;
  methodIds: number;
  classDefs: number;
  definedMethods: number;
  definedFields: number;
}

/** 按包名前缀统计的 DEX 体积估算 */
export interface ApkDexPackageStat {
  prefix: string;
  classCount: number;
  methodCount: number;
  fieldCount: number;
  estimatedBytes: number;
}

/** 完整 APK / AAB / DEX 包体分析报告 */
export interface ApkAnalysisReport {
  sessionId: string;
  sourceLabel: string;
  isArchive: boolean;
  apkFileSize: number;
  totalRawSize: number;
  estimatedDownloadSize: number;
  fileCount: number;
  categories: ApkCategoryStat[];
  entries: ApkArchiveEntry[];
  manifest: ApkManifestSummary | null;
  signing: ApkSigningInfo;
  nativeLibs: ApkNativeLibInfo[];
  abiStats: ApkAbiStat[];
  page16k: Apk16kSummary;
  duplicates: ApkDuplicateGroup[];
  totalDuplicateWastedRaw: number;
  totalDuplicateWastedCompressed: number;
  dexFiles: ApkDexFileStat[];
  dexPackages: ApkDexPackageStat[];
}

/** `resources.arsc` 单个资源类型聚合摘要 */
export interface ApkArscTypeGroup {
  typeId: number;
  typeName: string;
  entryCount: number;
  definedValues: number;
  configs: string[];
}

/** `resources.arsc` 单个资源包结构摘要 */
export interface ApkArscPackageSummary {
  packageId: number;
  packageName: string;
  totalEntries: number;
  totalConfigs: number;
  types: ApkArscTypeGroup[];
}

/** `resources.arsc` 顶层解析摘要 */
export interface ApkArscSummary {
  globalStringCount: number;
  globalStringPoolBytes: number;
  totalEntries: number;
  totalConfigs: number;
  packages: ApkArscPackageSummary[];
}

/** `resources.arsc` 单条资源明细 */
export interface ApkArscEntryItem {
  resId: string;
  name: string;
  config: string;
  valueType: string;
  value: string;
}

/** `resources.arsc` 分页检索结果 */
export interface ApkArscEntriesPage {
  totalMatched: number;
  offset: number;
  hasMore: boolean;
  items: ApkArscEntryItem[];
}

/** 包内单文件就地预览结果 */
export interface ApkEntryPreview {
  path: string;
  kind: "image" | "xml" | "text" | "dex" | "native" | "arsc" | "binary";
  rawSize: number;
  compressedSize: number;
  compressionMethod: number;
  crc32: number;
  mime: string | null;
  dataUri: string | null;
  imageWidth: number | null;
  imageHeight: number | null;
  textContent: string | null;
  previewedBytes: number;
  truncated: boolean;
  dexStat: ApkDexFileStat | null;
  nativeInfo: ApkNativeLibInfo | null;
  arscSummary: ApkArscSummary | null;
}

/** 双 APK 分类差异 */
export interface ApkCategoryDiff {
  category: ApkEntryCategory;
  oldRawSize: number;
  newRawSize: number;
  rawDelta: number;
  oldCompressedSize: number;
  newCompressedSize: number;
  compressedDelta: number;
}

/** 双 APK 单文件差异 */
export interface ApkFileDiffEntry {
  path: string;
  category: ApkEntryCategory;
  status: "added" | "removed" | "modified";
  oldRawSize: number;
  newRawSize: number;
  rawDelta: number;
  oldCompressedSize: number;
  newCompressedSize: number;
  compressedDelta: number;
}

/** 双 APK 版本对比报告 */
export interface ApkCompareReport {
  oldLabel: string;
  newLabel: string;
  oldFileSize: number;
  newFileSize: number;
  fileSizeDelta: number;
  oldRawSize: number;
  newRawSize: number;
  rawSizeDelta: number;
  oldDownloadSize: number;
  newDownloadSize: number;
  downloadSizeDelta: number;
  categories: ApkCategoryDiff[];
  old16kUnaligned: number;
  new16kUnaligned: number;
  fixed16kLibs: string[];
  regressed16kLibs: string[];
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  files: ApkFileDiffEntry[];
}

/** 打开独立「网络抓包」窗口时的可选启动载荷 */
export interface ProxyWindowLaunch {
  serial?: string;
  packageName?: string;
}

/** HTTPS SSL 解密策略配置 */
export interface ProxySslPolicy {
  mode: "all" | "allowlist" | "passthrough_all";
  passthroughHosts: string[];
  decryptHosts: string[];
}

/** 上游二级代理配置 */
export interface ProxyUpstreamConfig {
  mode: "direct" | "system" | "manual";
  hostPort: string;
}

/** Map Local / Map Remote 流量重写规则 */
export interface ProxyRewriteRule {
  id: string;
  name: string;
  enabled: boolean;
  kind: "map_local" | "map_remote";
  matchPattern: string;
  method: string | null;
  localStatus: number;
  localContentType: string;
  localHeaders: ProxyHeaderPair[];
  localBodySource: "inline" | "file";
  localBody: string;
  localFilePath: string;
  remoteTarget: string;
}

/** 请求/响应断点规则 */
export interface ProxyBreakpointRule {
  id: string;
  name: string;
  enabled: boolean;
  matchPattern: string;
  method: string | null;
  breakRequest: boolean;
  breakResponse: boolean;
}

/** 弱网延迟、带宽限速与丢包模拟配置 */
export interface ProxyThrottleConfig {
  enabled: boolean;
  preset: "off" | "4g_lossy" | "3g" | "edge" | "offline" | "custom";
  latencyMs: number;
  downKbps: number;
  upKbps: number;
  packetLossPct: number;
}

/** 声明式字段信封解密配置（覆盖表单/JSON 提取、动态算法、验签模板、GZIP 解压与批量子项展开） */
export interface ProxyDecryptEnvelope {
  reqSource: "auto" | "form" | "json" | "body";
  reqField: string;
  resSource: "json" | "body";
  resField: string;
  algorithm: "aes_gcm" | "aes_ecb";
  algorithmField: string;
  algorithmMap: Record<string, string>;
  resCompressHeader: string;
  resSignField: string;
  resSignTemplate: string;
  batchArrayField: string;
  batchIdField: string;
  batchCipherField: string;
  batchAlgorithmField: string;
  labelFields?: string;
}

/** 按域名匹配的通用请求/响应载荷解密规则 */
export interface ProxyDecryptRule {
  id: string;
  name: string;
  enabled: boolean;
  hostPattern: string;
  pathPattern: string;
  preset: "aes_gcm" | "aes_ecb" | "envelope";
  keySource: "header" | "static";
  headerName: string;
  staticKey: string;
  stripHeader: boolean;
  envelope?: ProxyDecryptEnvelope | null;
}

/** 主动调试聚合配置 */
export interface ProxyDebugConfig {
  rewriteRules: ProxyRewriteRule[];
  breakpointRules: ProxyBreakpointRule[];
  breakpointsEnabled: boolean;
  throttle: ProxyThrottleConfig;
  decryptRules: ProxyDecryptRule[];
}

/** 命中的挂起断点快照 */
export interface ProxyBreakpointHit {
  id: string;
  flowId: number;
  phase: "request" | "response";
  method: string;
  url: string;
  status: number | null;
  headers: ProxyHeaderPair[];
  bodyText: string;
  bodyTruncated: boolean;
  createdAtMs: number;
}

/** 对挂起断点的处理决策 */
export interface ProxyBreakpointResolution {
  action: "continue" | "passthrough" | "abort";
  method?: string | null;
  url?: string | null;
  status?: number | null;
  headers?: ProxyHeaderPair[] | null;
  bodyText?: string | null;
}

/** 单次重放或手工构造发送请求 */
export interface ProxyReplayRequest {
  method: string;
  url: string;
  headers: ProxyHeaderPair[];
  body: string;
}

/** 启动网络抓包代理选项 */
export interface ProxyStartOptions {
  port: number;
  bindMode: "usb" | "lan";
  serial: string | null;
  sslPolicy: ProxySslPolicy;
  upstream: ProxyUpstreamConfig;
  debugConfig?: ProxyDebugConfig;
}

/** 网络抓包引擎运行状态快照 */
export interface ProxyStatusSnapshot {
  running: boolean;
  port: number;
  bindMode: "usb" | "lan";
  attachedSerial: string | null;
  lanIp: string | null;
  caCertPath: string;
  caSubjectHash: string;
  caFingerprint: string;
  flowCount: number;
  totalBytes: number;
  sslPolicy: ProxySslPolicy;
  upstream: ProxyUpstreamConfig;
  debugConfig: ProxyDebugConfig;
  pendingBreakpoints: number;
}

/** HTTP 请求/响应头键值对 */
export interface ProxyHeaderPair {
  name: string;
  value: string;
}

/** WebSocket 数据帧记录 */
export interface ProxyWsFrame {
  id: number;
  timestampMs: number;
  direction: "send" | "recv";
  opcode: "text" | "binary" | "ping" | "pong" | "close";
  size: number;
  payloadText: string | null;
  isJson: boolean;
  truncated: boolean;
}

/** 抓包列表单行摘要 */
export interface ProxyFlowSummary {
  id: number;
  startedAtMs: number;
  durationMs: number;
  method: string;
  scheme: "http" | "https" | "ws" | "wss" | "tunnel";
  host: string;
  port: number;
  path: string;
  url: string;
  status: number | null;
  contentType: string;
  reqSize: number;
  resSize: number;
  state: "pending" | "active" | "paused" | "done" | "error";
  error: string | null;
  tlsHandshakeFailed: boolean;
  wsFrameCount: number;
  isSse: boolean;
  rewrittenBy?: "map_local" | "map_remote" | "breakpoint" | "replay" | null;
  decrypted?: boolean;
  decryptStatus?: "ok" | "error" | "sign_fail" | "matched" | null;
  decryptLabel?: string | null;
}

/** 抓包列表筛选条件 */
export interface ProxyFlowFilter {
  query?: string | null;
  method?: string | null;
  statusGroup?: string | null;
  onlyJson?: boolean;
  host?: string | null;
  includeHosts?: string[];
  excludeHosts?: string[];
}

/** 抓包列表查询页 */
export interface ProxyFlowListPage {
  totalCount: number;
  totalBytes: number;
  items: ProxyFlowSummary[];
}

/** `multipart/form-data` 解析出的单个分段 */
export interface ProxyMultipartPart {
  name: string;
  filename: string | null;
  contentType: string | null;
  size: number;
  kind: "text" | "json" | "image" | "binary";
  text: string | null;
  dataUri: string | null;
  truncated: boolean;
}

/** 解压解码后的 Body 预览 */
export interface ProxyDecodedBody {
  kind: "empty" | "json" | "text" | "image" | "binary" | "multipart";
  text: string | null;
  dataUri: string | null;
  mime: string | null;
  rawSize: number;
  decodedSize: number;
  truncated: boolean;
  encoding: string | null;
  multipartParts?: ProxyMultipartPart[];
}

/** 单侧（请求或响应）载荷自动解密结果视图 */
export interface ProxyDecryptedView {
  status: "ok" | "error";
  ruleName: string;
  algorithm: string;
  signatureValid?: boolean | null;
  gunzipped?: boolean;
  batchDecryptedCount?: number | null;
  batchTotalCount?: number | null;
  batchErrors?: string[];
  warnings?: string[];
  body?: ProxyDecodedBody | null;
  error?: string | null;
}

/** 单条抓包流完整详情 */
export interface ProxyFlowDetail {
  summary: ProxyFlowSummary;
  reqHeaders: ProxyHeaderPair[];
  resHeaders: ProxyHeaderPair[];
  reqBody: ProxyDecodedBody;
  resBody: ProxyDecodedBody;
  reqDecrypted?: ProxyDecryptedView | null;
  resDecrypted?: ProxyDecryptedView | null;
  wsFrames: ProxyWsFrame[];
  curl: string;
}

/** 抓包流量节流更新事件 */
export interface ProxyFlowUpdateEvent {
  flowCount: number;
  totalBytes: number;
  latestId: number;
  /** 当前挂起中的断点总数（超时或断连清理时同步给前端） */
  pendingBreakpoints?: number;
}

/** 设备上 CA 证书安装状态探测结果 */
export interface ProxyDeviceCaStatus {
  serial: string;
  sdkInt: number;
  caHash: string;
  userInstalled: boolean;
  systemInstalled: boolean;
  /** 非 Root 设备 ADB 无权读取用户 CA 目录，无法判定是否已安装 */
  userCheckRestricted?: boolean;
  canInstallSystem: boolean;
  isEmulator: boolean;
  detail: string;
}

/** 目标应用 Manifest 证书信任配置检查结果 */
export interface ProxyAppTrustCheck {
  packageName: string;
  debuggable: boolean | null;
  hasNetworkSecurityConfig: boolean;
  /** 目标应用 targetSdkVersion（≤23 时在免 Root 设备默认兼容用户 CA） */
  targetSdk?: number | null;
  status:
    | "debuggable_has_nsc"
    | "debuggable_no_nsc"
    | "release_has_nsc"
    | "release_legacy_target"
    | "release_restricted"
    | "unknown";
  detail: string;
}

/** 跨窗口按抓包时间段跳转 Logcat 事件载荷 */
export interface ProxyJumpLogcatEvent {
  serial: string;
  fromTime: string;
  toTime: string;
  host: string;
}
