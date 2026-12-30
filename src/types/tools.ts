/**
 * @file Xlog 解密、ADB 工具箱、Bugreport、设备文件浏览器与分片 JSON 类型模块。
 */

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

/** 从设备剪贴板拉取到电脑剪贴板的同步结果 */
export interface DeviceClipboardPullResult {
  /** 同步内容类型 */
  kind: "empty" | "text" | "image";
  /** `kind === "text"` 时的同步文本内容；其他类型为空字符串 */
  text: string;
  /** `kind === "image"` 时的图片像素宽度 */
  imageWidth?: number | null;
  /** `kind === "image"` 时的图片像素高度 */
  imageHeight?: number | null;
  /** `kind === "image"` 时的 MIME 类型（如 `"image/png"`） */
  imageMime?: string | null;
}

