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
  screenMirror?: boolean;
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

