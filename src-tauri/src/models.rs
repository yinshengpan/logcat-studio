//! 核心数据模型定义模块，包含前后端 IPC 通信所需的日志条目、设备信息、查询结果与事件载荷结构。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Android Logcat 日志优先级枚举，按严重程度从低到高排序（支持比较运算符）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum LogLevel {
    /// 详尽调试日志（V）
    Verbose = 0,
    /// 调试日志（D）
    Debug = 1,
    /// 常规信息日志（I）
    Info = 2,
    /// 警告日志（W）
    Warn = 3,
    /// 错误日志（E）
    Error = 4,
    /// 断言 / 致命错误日志（A / F）
    Assert = 5,
}

impl LogLevel {
    /// 从单字符日志级别缩写（如 `'D'`、`'E'`、`'F'`）解析 `LogLevel`。
    /// 未知字符默认回退为 `LogLevel::Info`，以保证解析不中断。
    pub fn from_char(c: char) -> Self {
        match c.to_ascii_uppercase() {
            'V' => LogLevel::Verbose,
            'D' => LogLevel::Debug,
            'I' => LogLevel::Info,
            'W' => LogLevel::Warn,
            'E' => LogLevel::Error,
            'A' | 'F' => LogLevel::Assert,
            _ => LogLevel::Info,
        }
    }

    /// 宽松解析日志级别字符串（支持缩写、全称及常见同义词如 `warning`、`fatal`）。
    /// 解析失败返回 `None`，常用于查询语法中的 `level:` 校验。
    pub fn from_str_loose(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "v" | "verbose" => Some(LogLevel::Verbose),
            "d" | "debug" => Some(LogLevel::Debug),
            "i" | "info" => Some(LogLevel::Info),
            "w" | "warn" | "warning" => Some(LogLevel::Warn),
            "e" | "error" => Some(LogLevel::Error),
            "a" | "assert" | "f" | "fatal" => Some(LogLevel::Assert),
            _ => None,
        }
    }

    /// 返回单字母简写（`"V"` ~ `"A"`），用于纯文本导出与紧凑展示。
    pub fn short_letter(self) -> &'static str {
        match self {
            LogLevel::Verbose => "V",
            LogLevel::Debug => "D",
            LogLevel::Info => "I",
            LogLevel::Warn => "W",
            LogLevel::Error => "E",
            LogLevel::Assert => "A",
        }
    }

    /// 返回符合 Android Studio `.logcat` JSON 规范的大写级别字符串。
    pub fn as_logcat_json_str(self) -> &'static str {
        match self {
            LogLevel::Verbose => "VERBOSE",
            LogLevel::Debug => "DEBUG",
            LogLevel::Info => "INFO",
            LogLevel::Warn => "WARN",
            LogLevel::Error => "ERROR",
            LogLevel::Assert => "ASSERT",
        }
    }
}

/// 日志条目类型，用于区分普通日志与进程生命周期分隔横幅或系统提示。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryType {
    /// 普通 Logcat 日志条目
    Log,
    /// 进程启动分隔标识（由后台进程监控或 ActivityManager 日志生成）
    ProcessStarted,
    /// 进程退出分隔标识
    ProcessEnded,
    /// 系统状态通知（如缓冲区清理、流连接提示等）
    SystemNotice,
}

/// 单条结构化 Logcat 日志记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    /// 会话内单调递增的条目唯一 ID
    pub id: u64,
    /// 条目类型（普通日志或进程启停/系统横幅）
    pub entry_type: EntryType,
    /// Unix 时间戳秒数部分
    pub timestamp_sec: i64,
    /// 时间戳纳秒偏移部分（0 ~ 999_999_999）
    pub timestamp_nanos: u32,
    /// 产生日志的进程 ID（PID）
    pub pid: u32,
    /// 产生日志的线程 ID（TID）
    pub tid: u32,
    /// 可选的 Android 用户/应用 UID（导入旧 `.logcat` 文件时可能存在）
    pub uid: Option<u32>,
    /// 日志严重级别
    pub level: LogLevel,
    /// 日志标签（Tag）
    pub tag: String,
    /// 关联的应用包名（通过进程映射或进程名反推）
    pub package_name: String,
    /// 关联的进程名称（可能包含 `:process` 后缀）
    pub process_name: String,
    /// 日志正文内容（多行日志以 `\n` 拼接）
    pub message: String,
    /// 是否命中崩溃或 ANR 特征
    pub is_crash: bool,
    /// 是否包含异常堆栈（或本身属于崩溃条目）
    pub is_stacktrace: bool,
    /// 正文包含的文本行数（至少为 1）
    pub line_count: usize,
    /// 所属 Logcat 环形缓冲区名称（如 `main`、`system`、`crash`）
    #[serde(default)]
    pub buffer: String,
}

impl LogEntry {
    /// 估算单条 `LogEntry` 在内存环形缓冲区中的近似字节占用（结构体固定开销 + 变长字符串长度）。
    /// 用于限制全局内存上限，避免长时间抓包导致 OOM。
    pub fn approx_bytes(&self) -> usize {
        std::mem::size_of::<LogEntry>()
            + self.tag.len()
            + self.package_name.len()
            + self.process_name.len()
            + self.message.len()
            + self.buffer.len()
    }
}

/// 已连接设备或离线日志会话的描述信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    /// 设备序列号（USB 序列号、Wi-Fi `ip:port` 或离线文件标识）
    pub serial: String,
    /// ADB 设备状态（如 `device`、`offline`、`unauthorized`）
    pub state: String,
    /// 设备型号名称（如 `Pixel 8`）
    pub model: String,
    /// 设备产品代号（来自 `adb devices -l` 的 `product:` 字段）
    pub product: String,
    /// Android 系统版本号（如 `14`）
    pub android_version: String,
    /// Android API Level（如 `34`）
    pub api_level: Option<u32>,
    /// 连接方式：`usb` | `wifi` | `emulator` | `file`
    pub connection_type: String,
    /// 是否为导入离线 `.logcat` 文件创建的虚拟设备会话
    pub is_offline_file: bool,
    /// 离线文件导入时因超过缓存上限被淘汰的开头日志行数（仅在发生截断时返回）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offline_truncated_count: Option<u64>,
}

/// 包名别名映射表：键为别名（如 `mine`、`eu`、`us`），值为对应的包名或通配符列表。
pub type PackageAliasMap = HashMap<String, Vec<String>>;

/// 前端下发的日志折叠规则配置项。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FoldRuleInput {
    /// 规则唯一标识
    pub id: String,
    /// 匹配维度（如按 Tag、消息前缀或正则）
    pub kind: String,
    /// 匹配模式字符串
    pub pattern: String,
    /// 是否启用该折叠规则
    pub enabled: bool,
}

/// 经过折叠规则合并后供前端虚拟列表渲染的单行数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayRow {
    /// 代表性日志条目（被折叠组中的首条或主条目）
    pub entry: LogEntry,
    /// 当前行代表的折叠组总行数（未折叠时为 `1`，折叠时为合并后的组内行数 `run_len`）
    pub folded_count: usize,
    /// 折叠组展示标签（例如命中的折叠规则名称或摘要）
    pub folded_label: Option<String>,
    /// 当为已展开折叠组的合成标题行时为 `true`
    #[serde(default)]
    pub folded_expanded: bool,
}

/// 滚动条小地图（Minimap / Gutter）上的异常标记刻度。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkerTick {
    /// 在当前过滤结果列表中的行索引
    pub filtered_index: usize,
    /// 标记严重度等级编码
    pub level: u8,
}

/// 某个窗格同步执行查询过滤后的汇总结果与尾部切片。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryEvalResult {
    /// 底层流缓冲区当前保留的总条目数
    pub total_buffered: usize,
    /// 命中当前查询与折叠后的可见总行数
    pub filtered_count: usize,
    /// 当前可见过滤结果中首条日志的条目 ID（无匹配行时为 0）
    pub first_entry_id: u64,
    /// 底层流缓冲区中实际保留的首条日志 ID（空流时为 0，用于精确判断软清屏历史是否仍在缓存内）
    pub buffer_first_entry_id: u64,
    /// 自上次同步以来从缓冲区头部淘汰的条目数
    pub front_evicted: usize,
    /// 本次随结果附带的尾部切片在过滤列表中的起始索引
    pub tail_start_index: usize,
    /// 尾部可见行数据（减少前端额外二次拉取的往返延迟）
    pub tail_entries: Vec<DisplayRow>,
    /// 过滤结果中 Error/Assert 级别条目计数
    pub error_count: usize,
    /// 过滤结果中 Warn 级别条目计数
    pub warn_count: usize,
    /// 过滤结果中崩溃/ANR 条目计数
    pub crash_count: usize,
    /// 底层流缓冲区当前估算总字节数
    pub buffer_bytes: usize,
    /// 异常日志标记刻度集合
    pub markers: Vec<MarkerTick>,
    /// 查询语法解析失败时的错误提示
    pub query_error: Option<String>,
    /// 通过 `name:...` 语法提取出的标签页/查询名称
    pub query_name: Option<String>,
}

/// 崩溃与 ANR 汇总抽屉面板中的单条摘要项。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashSummaryItem {
    /// 在当前过滤结果中的行索引（用于点击直达）
    pub filtered_index: usize,
    /// 对应的日志条目 ID
    pub entry_id: u64,
    /// 异常分类（如 Java Crash、Native Crash、ANR）
    pub kind: String,
    /// 发生时间 Unix 秒数
    pub timestamp_sec: i64,
    /// 发生时间纳秒部分
    pub timestamp_nanos: u32,
    /// 发生异常的进程 PID
    pub pid: u32,
    /// 日志 Tag
    pub tag: String,
    /// 关联应用包名
    pub package_name: String,
    /// 提炼后的单行异常摘要（如异常类名与原因）
    pub summary: String,
    /// 完整日志正文（包含堆栈，支持 R8 还原）
    pub message: String,
}

/// 查询输入框自动补全候选项集合。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutocompleteSuggestions {
    /// 已知日志 Tag 列表
    pub tags: Vec<String>,
    /// 已知应用包名列表
    pub packages: Vec<String>,
    /// 已知进程名列表
    pub processes: Vec<String>,
}

/// 推送给前端的实时日志流缓冲增量更新事件载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamUpdateEvent {
    /// 日志流唯一键（通常对应设备序列号或离线会话键）
    pub stream_key: String,
    /// 当前缓冲区总条目数
    pub total_buffered: usize,
    /// 当前缓冲区估算字节数
    pub buffer_bytes: usize,
    /// 当前已分配的最新日志条目 ID（`next_id - 1`，单调递增，不受环形淘汰影响）
    pub latest_entry_id: u64,
    /// 当前缓冲区首条存活日志条目 ID（缓冲为空时为 `0`）
    pub first_entry_id: u64,
}

/// scrcpy 探测结果（未安装时 `path` 与 `version` 均为空）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrcpyStatus {
    /// scrcpy 可执行文件的绝对路径
    pub path: Option<String>,
    /// `scrcpy --version` 解析出的版本号（如 `3.1`），探测失败时为空
    pub version: Option<String>,
    /// 当前正在投屏中的设备序列号列表（已排序）
    pub active_serials: Vec<String>,
}

/// scrcpy 在启动探针通过后短时间内异常退出时推送给前端的错误事件载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrcpyErrorEvent {
    /// 对应设备序列号
    pub serial: String,
    /// 提取后的错误摘要
    pub message: String,
}

/// 推送给前端的日志流连接状态变更事件载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamStatusEvent {
    /// 日志流唯一键
    pub stream_key: String,
    /// 连接状态：`connecting`（连接中）| `streaming`（采集中）| `reconnecting`（重连中）| `error`（异常）
    pub state: String,
    /// 可选的状态说明或错误信息
    pub message: Option<String>,
    /// 当前重连尝试次数
    pub attempt: u32,
}

/// ADB 工具箱返回的单个已安装应用详情。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbPackageInfo {
    /// 应用包名
    pub package_name: String,
    /// 版本名称（`versionName`）
    pub version_name: String,
    /// 版本号（`versionCode`）
    pub version_code: String,
    /// 目标 SDK 版本
    pub target_sdk: String,
    /// 最低兼容 SDK 版本
    pub min_sdk: String,
    /// 应用显示名称（从 APK 清单/资源表解析，未解析到时为空字符串）
    pub app_name: String,
    /// 是否为系统应用
    pub is_system: bool,
    /// 是否包含 DEBUGGABLE 标记（决定能否 `run-as` 浏览沙盒）
    pub is_debuggable: bool,
    /// 安装来源包名（如 `com.android.vending`，未知时为空）
    pub installer: String,
    /// 首次安装时间（`firstInstallTime`，优先 User 0，未知时为空）
    pub first_install_time: String,
    /// 最近更新时间（`lastUpdateTime`，未知时为空）
    pub last_update_time: String,
}

/// ADB 工具箱批量提取的单个应用安装/更新时间。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AdbPackageTimestamps {
    /// 首次安装时间（优先 User 0，未知时为空）
    pub first_install_time: String,
    /// 最近更新时间（未知时为空）
    pub last_update_time: String,
}

/// 探测到的宿主机系统 HTTP 代理信息。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostProxyInfo {
    /// 宿主机系统配置中的原始代理地址（如 `127.0.0.1:1080` 或 `10.0.0.5:8080`）
    pub raw_proxy: String,
    /// 可下发给手机的代理地址（若原始地址为回环地址，已自动替换为宿主机局域网 IP；无局域网 IP 时为空字符串）
    pub device_proxy: String,
    /// 是否将回环地址替换为宿主机局域网 IP
    pub rewritten_loopback: bool,
    /// 代理来源标记（`"macos"` / `"windows"` / `"gnome"` / `"env"`）
    pub source: String,
}

/// 宿主机局域网 IP 与系统代理检测快照。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostProxySnapshot {
    /// 宿主机当前活跃局域网 IPv4（未探测到时为空）
    pub host_lan_ip: String,
    /// 探测到的宿主机 HTTP 代理信息（未开启时为 `None`）
    pub host_proxy: Option<HostProxyInfo>,
}

/// ADB 工具箱返回的设备运行概览与高频开发者开关快照。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbDeviceOverview {
    /// 设备型号
    pub model: String,
    /// 制造商
    pub manufacturer: String,
    /// Android 版本号（如 `14`）
    pub android_version: String,
    /// API Level（如 `34`）
    pub api_level: String,
    /// 主 CPU ABI（如 `arm64-v8a`）
    pub abi: String,
    /// 屏幕分辨率（优先 Override，如 `1080x2400`）
    pub resolution: String,
    /// 屏幕密度 DPI（如 `420`）
    pub density: String,
    /// `wlan0` 局域网 IPv4 地址
    pub ip_address: String,
    /// 当前已连接的 Wi-Fi 名称（SSID，未连接或不可用时为空）
    pub wifi_ssid: String,
    /// 当前电量百分比（0~100）
    pub battery_level: Option<u32>,
    /// 电池温度（摄氏度）
    pub battery_temp_c: Option<f32>,
    /// 是否正在充电（AC / USB / Wireless）
    pub is_charging: bool,
    /// `/data` 存储占用摘要
    pub storage_summary: String,
    /// 是否开启显示布局边界
    pub show_layout_bounds: bool,
    /// 是否开启显示触摸点
    pub show_touches: bool,
    /// 是否开启指针位置
    pub pointer_location: bool,
    /// GPU 过度绘制模式（`""` / `"show"` / `"show_deuteranomaly"`）
    pub overdraw_mode: String,
    /// 是否开启充电时屏幕常亮
    pub stay_awake: bool,
    /// 动画缩放倍率（`0` / `0.5` / `1` 等）
    pub animator_scale: String,
    /// 当前全局 HTTP 代理（如 `192.168.1.5:8888`，无代理为空字符串）
    pub http_proxy: String,
    /// 深色模式状态（`"yes"` / `"no"` / `"auto"` / `""`）
    pub night_mode: String,
    /// 系统字体缩放倍率（如 `"1.0"`、`"1.15"`）
    pub font_scale: String,
    /// 宿主机活跃局域网 IPv4（供 HTTP 代理一键填充，未探测到时为空）
    pub host_lan_ip: String,
    /// 探测到的宿主机系统 HTTP 代理（未开启时为 `None`）
    pub host_proxy: Option<HostProxyInfo>,
}

/// ADB 工具箱返回的当前顶层前台 Activity 信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbTopActivity {
    /// 顶层应用包名
    pub package_name: String,
    /// 顶层 Activity 类名
    pub activity_name: String,
    /// 原始匹配行（便于复制排查）
    pub raw_line: String,
}

/// 独立「ADB 工具箱」窗口启动时由主窗口投递的目标上下文载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbToolsWindowLaunch {
    /// 目标在线设备序列号
    pub serial: Option<String>,
    /// 待自动填入安装框的本地 `.apk` 路径
    pub apk_path: Option<String>,
    /// 初始打开的侧边栏分区：`apps` | `device` | `actions` | `bugreport`
    pub tab: Option<String>,
}

/// 独立「Xlog 解密」窗口启动时由主窗口投递的初始目标载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XlogWindowLaunch {
    /// 待自动扫描的本地 `.xlog` 文件或目录路径
    pub path: Option<String>,
}

/// 推送给前端的 ADB Bugreport 后台采集进度事件载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BugreportProgressEvent {
    /// 本次采集任务唯一 ID
    pub job_id: String,
    /// 目标设备序列号
    pub serial: String,
    /// 任务状态：`running` | `done` | `cancelled` | `error`
    pub status: String,
    /// 解析到的百分比进度（0~100，无法解析时为 `None`）
    pub percent: Option<u8>,
    /// 当前阶段描述文本
    pub stage: String,
    /// 用户选择的最终 `.zip` 保存路径
    pub output_path: String,
    /// 完成后生成的 `.zip` 文件大小（字节）
    pub file_size_bytes: Option<u64>,
    /// 任务启动时的 Unix 毫秒时间戳（供独立窗口重开后准确恢复已耗时）
    pub started_at_ms: Option<i64>,
    /// 失败时的错误摘要
    pub error: Option<String>,
}

/// 设备文件浏览器（Device Explorer）中的单个目录项。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceFileEntry {
    /// 文件或目录名
    pub name: String,
    /// 设备端完整规范路径
    pub path: String,
    /// 是否为目录
    pub is_dir: bool,
    /// 是否为符号链接
    pub is_symlink: bool,
    /// 符号链接指向的目标路径（非软链为 `None`）
    pub link_target: Option<String>,
    /// Unix 权限字符串（如 `drwxrwx--x`）
    pub permissions: String,
    /// 文件大小（字节）
    pub size: u64,
    /// 修改时间展示文本
    pub modified: String,
}

/// `adb reverse --list` 解析后的单条端口转发映射规则。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AdbReverseRule {
    /// 设备端监听端点（如 `tcp:8081`）
    pub remote: String,
    /// 宿主机目标端点（如 `tcp:8081`）
    pub local: String,
}

/// 设备文件只读快速预览结果（受字节上限保护）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceFilePreview {
    /// 设备端完整路径
    pub path: String,
    /// 解码后的 UTF-8 预览文本（二进制文件为空字符串）
    pub content: String,
    /// 是否因超过预览上限而被截断
    pub truncated: bool,
    /// 是否判定为二进制文件
    pub is_binary: bool,
    /// 实际读取的字节数
    pub bytes_read: usize,
}

/// 分片日志（Android `ChunkedDebugTree`：`[#<seq> <index>/<total>] <body?>`）按需拼装结果。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChunkedJsonResult {
    /// 分片组短编号（来自 `[#<seq> <index>/<total>]`）
    pub seq: u64,
    /// 分片总数 `N`
    pub total: usize,
    /// 实际在缓冲中找到的分片序号列表（1-based，升序）
    pub found_indices: Vec<usize>,
    /// 是否在未超体积上限的前提下集齐了 `1..=total` 全部分片
    pub complete: bool,
    /// 拼装后的总字节数是否超过 2 MiB 安全上限
    pub too_large: bool,
    /// 已收集分片正文的字节总和
    pub total_bytes: usize,
    /// 按 `1..=total` 排序并剥离前缀后的分片正文（仅在 `complete == true` 时填充）
    pub chunks: Vec<String>,
}

/// 按目标时间戳在窗格中定位最接近行时的结果（含命中行时间戳与有符号毫秒偏差）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimestampMatchResult {
    /// 在当前窗格过滤槽位中的行索引
    pub index: usize,
    /// 命中行时间戳（秒）
    pub matched_sec: i64,
    /// 命中行时间戳（纳秒偏移）
    pub matched_nanos: u32,
    /// 命中行时间戳减去目标时间戳的有符号毫秒差（`matched - target`）
    pub delta_ms: i64,
}

/// 脱敏诊断信息包中的后端运行时摘要（纯内存采集，绝不读取凭据/私钥/Vault）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsInfo {
    /// 应用版本号
    pub app_version: String,
    /// 操作系统标识
    pub os: String,
    /// CPU 架构
    pub arch: String,
    /// 是否运行在便携模式
    pub portable_mode: bool,
    /// ADB 是否可用
    pub adb_ready: bool,
    /// ADB 来源分类（custom / system / bundled）
    pub adb_source: Option<String>,
    /// 脱敏后的 ADB 路径
    pub adb_path_redacted: Option<String>,
    /// 活跃日志流数量
    pub active_stream_count: usize,
    /// 活跃窗格缓存数量
    pub active_pane_cache_count: usize,
    /// 单设备环形缓冲上限（MB）
    pub max_buffer_mb: usize,
    /// 当前可无阻塞读取的已缓冲总字节数
    pub total_buffered_bytes: usize,
    /// 活跃录屏会话数量
    pub active_recording_count: usize,
    /// 活跃 scrcpy 投屏数量
    pub active_scrcpy_count: usize,
    /// 是否已加载 R8 Mapping 文件
    pub mapping_loaded: bool,
    /// 最近记录并已脱敏截断的错误摘要
    pub recent_backend_errors: Vec<String>,
}

/// 独立「APK 检查器 / 反编译」窗口启动时由主窗口投递的目标上下文载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkInspectorWindowLaunch {
    /// 目标在线设备序列号（可选，用于自动拉取应用 APK）
    pub serial: Option<String>,
    /// 目标应用包名（可选）
    pub package_name: Option<String>,
    /// 本地 `.apk` / `.aab` / `.dex` 文件路径（可选）
    pub apk_path: Option<String>,
    /// 待诊断的 Java/Kotlin 目标全限定类名（可选）
    pub target_class: Option<String>,
    /// 待诊断的目标方法或字段名（可选）
    pub target_member: Option<String>,
    /// 触发入口处的异常摘要文案（可选，用于在界面顶部提示上下文）
    pub exception_summary: Option<String>,
}

/// 本机 `jadx` / `jadx-gui` 探测状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JadxStatus {
    /// 是否探测到可用的 `jadx` CLI
    pub available: bool,
    /// 生效的 `jadx` 可执行文件路径
    pub path: Option<String>,
    /// 探测到的同源 `jadx-gui` 路径（若有）
    pub gui_path: Option<String>,
    /// `jadx --version` 返回的版本号
    pub version: Option<String>,
    /// 来源分类：`custom` | `system` | `none`
    pub source: String,
    /// 探测失败或未安装时的诊断信息
    pub error: Option<String>,
}

/// APK 索引中的包名前缀分组统计。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkPackageGroup {
    /// 二/三级包名前缀
    pub prefix: String,
    /// 该前缀下的类数量
    pub class_count: usize,
}

/// 已打开 APK / AAB / DEX 会话的摘要信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkSessionSummary {
    /// 后端会话唯一 ID
    pub session_id: String,
    /// 来源展示标签（文件名或包名）
    pub source_label: String,
    /// 本地 APK/AAB/DEX 文件路径
    pub apk_path: String,
    /// 是否由设备临时拉取（关闭会话/退出应用时自动删除）
    pub is_pulled_from_device: bool,
    /// 解析到的 `classes*.dex` 数量
    pub dex_count: usize,
    /// 索引类总数
    pub class_count: usize,
    /// 方法定义总数
    pub method_count: usize,
    /// 字段定义总数
    pub field_count: usize,
    /// 业务类数量靠前的包名前缀列表
    pub top_packages: Vec<ApkPackageGroup>,
    /// 设备端检测到的额外 Split APK 数量（大于 0 时仅拉取了 `base.apk`，用于提示动态分包类可能缺失）
    pub split_apk_count: usize,
}

/// APK 类检索结果中的单条类摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkClassSummary {
    /// DEX 中真实全限定类名（如 `a.b.c` 或 `com.demo.MainActivity`）
    pub class_name: String,
    /// 简单类名（末段名称）
    pub simple_name: String,
    /// 所属包名
    pub package_name: String,
    /// 通过当前 `mapping.txt` 还原出的原始类名（若存在）
    pub mapped_original: Option<String>,
    /// 所在 DEX 文件名（如 `classes.dex`）
    pub dex_name: String,
    /// DEX 元数据中的源文件名
    pub source_file: Option<String>,
    /// 修饰符标签（如 `public final class`）
    pub access_flags: String,
    /// 类自身字段数量
    pub field_count: usize,
    /// 类自身方法数量
    pub method_count: usize,
}

/// APK 类检索响应载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkClassSearchResult {
    /// 命中总数（可能大于 `items.len()`）
    pub total_matched: usize,
    /// 分页截断后的展示列表
    pub items: Vec<ApkClassSummary>,
}

/// DEX 类字段元信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkFieldInfo {
    /// DEX 中真实字段名
    pub name: String,
    /// 通过 `mapping.txt` 还原出的原始字段名（若有）
    pub mapped_name: Option<String>,
    /// 转换后的 Java 类型名称
    pub field_type: String,
    /// 访问修饰符文本
    pub modifiers: String,
    /// 是否为静态字段
    pub is_static: bool,
}

/// DEX 类方法元信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkMethodInfo {
    /// DEX 中真实方法名
    pub name: String,
    /// 通过 `mapping.txt` 还原出的原始方法名列表（若有）
    pub mapped_name: Option<String>,
    /// 转换后的返回值类型
    pub return_type: String,
    /// 参数类型列表
    pub params: Vec<String>,
    /// 访问修饰符文本
    pub modifiers: String,
    /// 是否为 direct 方法（构造器 / static / private）
    pub is_direct: bool,
    /// 是否携带字节码实现（`abstract` / `native` 方法为 `false`）
    pub has_code: bool,
}

/// 单个类的完整 DEX 结构详情与声明存根代码。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkClassDetail {
    /// DEX 中真实全限定类名
    pub class_name: String,
    /// 通过 `mapping.txt` 还原出的原始类名（若有）
    pub mapped_original: Option<String>,
    /// 所在 DEX 文件名
    pub dex_name: String,
    /// DEX 元数据记录的源文件名
    pub source_file: Option<String>,
    /// 类修饰符与关键字（如 `public final class`）
    pub modifiers: String,
    /// 父类全限定类名
    pub superclass: Option<String>,
    /// 实现的接口列表
    pub interfaces: Vec<String>,
    /// 类字段清单
    pub fields: Vec<ApkFieldInfo>,
    /// 类方法清单
    pub methods: Vec<ApkMethodInfo>,
    /// 由纯 Rust 索引直接拼装的 Java 声明存根代码（无 JADX 时即时可见）
    pub stub_code: String,
}

/// R8/ProGuard 四态混淆/裁剪诊断结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolDiagnostic {
    /// 诊断结论：`kept` | `obfuscated` | `stripped` | `member_missing`
    pub status: String,
    /// 用户查询的原始类名
    pub queried_class: String,
    /// 用户查询的目标方法或字段名（若有）
    pub queried_member: Option<String>,
    /// 在 DEX 中实际命中的全限定类名
    pub resolved_dex_class: Option<String>,
    /// Mapping 还原出的原始类名
    pub mapped_original_class: Option<String>,
    /// Mapping 指向的混淆类名
    pub mapped_obfuscated_class: Option<String>,
    /// 命中的成员签名摘要列表
    pub matched_members: Vec<String>,
    /// 当前是否已加载 R8 Mapping 文件
    pub has_mapping: bool,
    /// 可直接复制到 `proguard-rules.pro` 的 `-keep` 规则建议
    pub suggested_keep_rules: Vec<String>,
    /// 类未命中时提供的相似候选类名（最多 5 条）
    pub similar_classes: Vec<String>,
}

/// `jadx` 单类按需反编译结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkDecompileResult {
    /// 用户请求反编译的类名
    pub class_name: String,
    /// 实际执行反编译的类名（内部类失败回退到外层类时会不同）
    pub decompiled_class_name: String,
    /// 反编译得到的 Java 源码
    pub code: String,
    /// 本次反编译是否应用了 `mapping.txt`
    pub used_mapping: bool,
    /// 是否命中后端内存缓存或工作区缓存
    pub cached: bool,
    /// 是否直接从整包反编译工作区磁盘秒读
    pub from_workspace: bool,
    /// 回退说明（如旧版 jadx 不支持 `--mappings-path` 或内部类回退外层类）
    pub fallback_note: Option<String>,
}

/// 当前全局已加载 R8 Mapping 的摘要状态（供 APK 检查器窗口展示）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkMappingStatus {
    /// 是否已加载映射表
    pub loaded: bool,
    /// 映射文件路径
    pub path: Option<String>,
    /// 类数量
    pub classes: usize,
    /// 方法映射条数
    pub methods: usize,
}

/// 整包 `jadx` 反编译导出选项（仅输出独立文件夹，不使用 `.zip` 打包）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkFullExportOptions {
    /// 导出模式：`full`（源码 + 资源）| `sources_only`（仅源码 `--no-res`）| `gradle`（Gradle 工程 `--export-gradle`）
    pub mode: String,
    /// 是否透传当前全局已加载的 `mapping.txt`（`--mappings-path`）
    pub use_mapping: bool,
    /// 是否开启 `jadx` 基础反混淆重命名（`--deobf`）
    pub deobf: bool,
}

/// 整包 `jadx` 反编译导出进度与结果事件载荷（通过 `apk-export-progress` 推送）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkExportProgressEvent {
    /// 后台导出任务 ID
    pub job_id: String,
    /// 关联的 APK 会话 ID
    pub session_id: String,
    /// 任务状态：`running` | `done` | `cancelled` | `error`
    pub status: String,
    /// 解析得到的反编译进度百分比（`0..=100`）
    pub percent: Option<u8>,
    /// 当前阶段摘要文本
    pub stage: String,
    /// 目标导出目录路径
    pub output_dir: String,
    /// 已耗时（毫秒）
    pub elapsed_ms: u64,
    /// 大包导出存在局部反编译错误时解析出的错误数量
    pub error_count: Option<u32>,
    /// 非致命回退提示（如旧版 `jadx` 不支持 `--mappings-path`）
    pub note: Option<String>,
    /// 失败时的错误摘要
    pub error: Option<String>,
}

/// 后台整包反编译工作区缓存任务进度与状态载荷（通过 `apk-workspace-decompile-progress` 推送）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkWorkspaceDecompileStatus {
    /// 后台工作区反编译任务 ID
    pub job_id: String,
    /// 关联的 APK 会话 ID
    pub session_id: String,
    /// 状态：`running` | `ready` | `cancelled` | `error`
    pub status: String,
    /// 解析得到的反编译进度百分比（`0..=100`）
    pub percent: Option<u8>,
    /// 当前阶段摘要文本
    pub stage: String,
    /// 已耗时（毫秒）
    pub elapsed_ms: u64,
    /// 构建工作区缓存时是否应用了 `mapping.txt`
    pub used_mapping: bool,
    /// 构建工作区缓存时的全局 Mapping 代次（用于前端判定 Mapping 是否已更新）
    pub mapping_rev: u64,
    /// 局部反编译错误计数
    pub error_count: Option<u32>,
    /// 非致命回退说明
    pub note: Option<String>,
    /// 失败时的错误摘要
    pub error: Option<String>,
}
