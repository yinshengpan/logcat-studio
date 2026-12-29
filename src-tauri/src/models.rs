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

/// 设备操作系统平台分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DevicePlatform {
    #[default]
    Android,
    Ios,
}

/// 由后端根据设备平台与当前宿主机 OS 计算下发的能力声明，
/// 统一驱动前端工具栏、右键菜单与快捷键显隐，避免各处散落平台判断。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCapabilities {
    pub logs: bool,
    pub screenshot: bool,
    pub screen_record: bool,
    pub clipboard_pull: bool,
    pub clipboard_push: bool,
    pub clear_device_buffer: bool,
    pub scrcpy: bool,
    pub foreground_app: bool,
    pub process_actions: bool,
    pub storage_inspector: bool,
    pub apk_inspector: bool,
    pub mapping: bool,
    pub buffers: bool,
    #[serde(default = "default_false")]
    pub device_explorer: bool,
    #[serde(default = "default_false")]
    pub device_pair: bool,
    #[serde(default = "default_false")]
    pub bugreport: bool,
    #[serde(default = "default_false")]
    pub network_proxy: bool,
}

fn default_false() -> bool {
    false
}

impl DeviceCapabilities {
    /// 在线 Android 设备的默认完整能力集合。
    pub fn android_online() -> Self {
        Self {
            logs: true,
            screenshot: true,
            screen_record: true,
            clipboard_pull: true,
            clipboard_push: true,
            clear_device_buffer: true,
            scrcpy: true,
            foreground_app: true,
            process_actions: true,
            storage_inspector: true,
            apk_inspector: true,
            mapping: true,
            buffers: true,
            device_explorer: true,
            device_pair: false,
            bugreport: true,
            network_proxy: true,
        }
    }

    /// iOS 设备当前开放的能力集合：实时日志流、截屏、双向剪贴板同步、强停/重启应用、配对与沙盒文件浏览
    /// （截屏/剪贴板/进程控制通过纯用户态 CoreDevice / RSD 隧道按需连接，零 WinTun）。
    pub fn ios_online() -> Self {
        Self {
            logs: true,
            screenshot: true,
            screen_record: false,
            clipboard_pull: true,
            clipboard_push: true,
            clear_device_buffer: false,
            scrcpy: false,
            foreground_app: false,
            process_actions: true,
            storage_inspector: false,
            apk_inspector: false,
            mapping: false,
            buffers: false,
            device_explorer: true,
            device_pair: true,
            bugreport: false,
            network_proxy: false,
        }
    }

    /// 离线导入日志会话的能力集合（仅支持本地视图与 R8 Mapping 还原）。
    pub fn offline() -> Self {
        Self {
            logs: false,
            screenshot: false,
            screen_record: false,
            clipboard_pull: false,
            clipboard_push: false,
            clear_device_buffer: false,
            scrcpy: false,
            foreground_app: false,
            process_actions: false,
            storage_inspector: false,
            apk_inspector: false,
            mapping: true,
            buffers: false,
            device_explorer: false,
            device_pair: false,
            bugreport: false,
            network_proxy: false,
        }
    }

    /// 离线导入的 iOS `.logcat` 会话能力集合（隐藏 R8 Mapping，保留本地视图与系统噪音过滤）。
    pub fn offline_ios() -> Self {
        Self {
            mapping: false,
            ..Self::offline()
        }
    }
}

impl Default for DeviceCapabilities {
    fn default() -> Self {
        Self::android_online()
    }
}

fn default_true() -> bool {
    true
}

/// 宿主机操作系统分类（与前端 `HostOs` 1:1 对齐）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HostOs {
    Macos,
    Windows,
    Linux,
}

/// 宿主机运行环境与平台能力快照（通过 `get_host_capabilities` 下发前端）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCapabilities {
    pub os: HostOs,
    pub arch: String,
    pub portable_mode: bool,
    pub supports_tray: bool,
    pub supports_hide_dock: bool,
    pub ios_platform_allowed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ios_restricted_reason: Option<String>,
}

/// 宿主机 iOS 设备连接服务（`usbmuxd` / AMDS）可用性探测结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IosBackendStatus {
    pub available: bool,
    pub detail: Option<String>,
    /// 当前宿主机是否具备使用 iOS 功能的平台权限（非管理员 Windows 为 `false`）。
    #[serde(default = "default_true")]
    pub supported: bool,
    /// 平台级受限原因标识（如 `"windows_admin_required"`），不受限时为 `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restricted_reason: Option<String>,
}

/// 已连接设备或离线日志会话的描述信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    /// 设备序列号（USB 序列号、Wi-Fi `ip:port`、`ios://<udid>` 或离线文件标识）
    pub serial: String,
    /// 设备状态（如 `device`、`offline`、`unauthorized`）
    pub state: String,
    /// 设备型号名称（如 `Pixel 8`、`iPhone 15 Pro`）
    pub model: String,
    /// 设备产品代号（Android `product:` 或 iOS `ProductType`）
    pub product: String,
    /// 系统版本号（Android 如 `14`，iOS 如 `18.2`；保留原字段名兼容既有序列化与测试）
    pub android_version: String,
    /// Android API Level（如 `34`；iOS 为 `None`）
    pub api_level: Option<u32>,
    /// 连接方式：`usb` | `wifi` | `emulator` | `file`
    pub connection_type: String,
    /// 是否为导入离线 `.logcat` 文件创建的虚拟设备会话
    pub is_offline_file: bool,
    /// 离线文件导入时因超过缓存上限被淘汰的开头日志行数（仅在发生截断时返回）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offline_truncated_count: Option<u64>,
    /// 设备平台（缺省为 `android` 以兼容既有测试与离线配置）
    #[serde(default)]
    pub platform: DevicePlatform,
    /// 设备可用能力声明（缺省为在线 Android 完整能力集合）
    #[serde(default)]
    pub capabilities: DeviceCapabilities,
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
    /// 初始打开的侧边栏分区：`apps` | `device` | `proxy` | `actions` | `bugreport`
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

/// 后台反编译工作区全包源码全文检索单条命中。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkWorkspaceSearchHit {
    /// 由 `sources/` 相对路径还原的类全限定名（如 `com.example.MainActivity`）
    pub class_name: String,
    /// 相对工作区 `sources/` 的文件路径
    pub rel_path: String,
    /// 命中行号（`1`-based）
    pub line_no: usize,
    /// 命中行文本预览（最长 200 字符）
    pub preview: String,
}

/// 后台反编译工作区全包源码全文检索结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkWorkspaceSearchResult {
    /// 命中条目列表（受 `limit` 上限保护）
    pub hits: Vec<ApkWorkspaceSearchHit>,
    /// 本次实际扫描的源码文件数
    pub scanned_files: usize,
    /// 是否因达到结果上限或超时上限而提前终止扫描
    pub truncated: bool,
}

/// 压缩包（APK / AAB）内单个条目的元信息记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkArchiveEntry {
    /// ZIP 内相对路径
    pub path: String,
    /// 归类：`dex` | `native` | `res` | `assets` | `arsc` | `meta` | `other`
    pub category: String,
    /// 未压缩原始字节大小
    pub raw_size: u64,
    /// 压缩后字节大小
    pub compressed_size: u64,
    /// ZIP 压缩算法（`0` = STORED，`8` = DEFLATE）
    pub compression_method: u16,
    /// ZIP CRC-32 校验值
    pub crc32: u32,
    /// 条目数据区在包内的起始字节偏移（未读取 Local Header 时为 `0`）
    pub data_offset: u64,
}

/// 包体体积分类统计。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkCategoryStat {
    /// 归类标识：`dex` | `native` | `res` | `assets` | `arsc` | `meta` | `other`
    pub category: String,
    /// 原始总大小（字节）
    pub raw_size: u64,
    /// 压缩后总大小（字节）
    pub compressed_size: u64,
    /// 文件数量
    pub file_count: usize,
}

/// `AndroidManifest.xml` 中 `<queries>` 的单条可见性声明。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkManifestQueryItem {
    /// 类型：`package` | `intent` | `provider`
    pub kind: String,
    /// 主值（包名、authorities 或 intent action 摘要）
    pub value: String,
    /// 补充明细（仅 `intent` 包含 category/scheme/host/mimeType 时填写）
    pub detail: Option<String>,
}

/// `AndroidManifest.xml` 中的 `<meta-data>` 键值对条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkManifestMetaData {
    /// 所属作用域（如 `application` 或 `activity: .MainActivity`）
    pub scope: String,
    /// `android:name`
    pub name: String,
    /// 解码后的 `android:value` 或 `android:resource`
    pub value: String,
}

/// `AndroidManifest.xml` 中的 `<uses-feature>` 声明。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkManifestFeature {
    /// 特性名称或 OpenGL ES 版本描述
    pub name: String,
    /// `android:required`（未声明时为 `None`，Android 默认为 `true`）
    pub required: Option<bool>,
}

/// `AndroidManifest.xml` 中的 `<uses-library>` / `<uses-native-library>` 声明。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkManifestLibrary {
    /// 库名称
    pub name: String,
    /// `android:required`
    pub required: Option<bool>,
    /// 是否为 `<uses-native-library>`
    pub native: bool,
}

/// 解析自二进制 `AndroidManifest.xml` 的关键清单摘要与核心声明列表。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkManifestSummary {
    /// 应用包名（`manifest@package`）
    pub package_name: Option<String>,
    /// 版本号（`android:versionCode`）
    pub version_code: Option<String>,
    /// 版本名（`android:versionName`）
    pub version_name: Option<String>,
    /// `minSdkVersion`
    pub min_sdk: Option<u32>,
    /// `targetSdkVersion`
    pub target_sdk: Option<u32>,
    /// `compileSdkVersion`
    pub compile_sdk: Option<u32>,
    /// `android:debuggable`
    pub debuggable: Option<bool>,
    /// `android:extractNativeLibs`（影响未压缩 `.so` 的 16 KB ZIP 对齐要求）
    pub extract_native_libs: Option<bool>,
    /// 应用显示名（优先通过 `resources.arsc` 解码）
    pub application_label: Option<String>,
    /// 去重后的 `uses-permission` 权限列表
    pub permissions: Vec<String>,
    /// `<queries>` 包可见性声明列表
    pub queries: Vec<ApkManifestQueryItem>,
    /// `<meta-data>` 元数据键值对列表
    pub meta_data: Vec<ApkManifestMetaData>,
    /// `<uses-feature>` 特性声明列表
    pub uses_features: Vec<ApkManifestFeature>,
    /// `<uses-library>` / `<uses-native-library>` 声明列表
    pub uses_libraries: Vec<ApkManifestLibrary>,
    /// `<activity>` 与 `<activity-alias>` 数量
    pub activity_count: usize,
    /// `<service>` 数量
    pub service_count: usize,
    /// `<receiver>` 数量
    pub receiver_count: usize,
    /// `<provider>` 数量（排除 `<queries>` 内声明的 provider）
    pub provider_count: usize,
}

/// APK 签名方案检测结果（v1 / v2 / v3 / v3.1）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkSigningInfo {
    /// 是否包含 JAR v1 签名（`META-INF/*.SF` + 证书文件）
    pub v1: bool,
    /// 是否包含 APK Signature Scheme v2 块（`0x7109871a`）
    pub v2: bool,
    /// 是否包含 APK Signature Scheme v3 块（`0xf05368c0`）
    pub v3: bool,
    /// 是否包含 APK Signature Scheme v3.1 块（`0x1b93ad61`）
    pub v31: bool,
    /// 检测到的 v1 证书文件列表
    pub cert_files: Vec<String>,
}

/// ELF `PT_LOAD` 段对齐信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkElfLoadSegment {
    /// 段文件偏移 `p_offset`
    pub offset: u64,
    /// 段虚拟地址 `p_vaddr`
    pub vaddr: u64,
    /// 段文件大小 `p_filesz`
    pub filesz: u64,
    /// 段内存大小 `p_memsz`
    pub memsz: u64,
    /// 段对齐值 `p_align`
    pub align: u64,
    /// 段权限标志 `p_flags`
    pub flags: u32,
    /// 是否满足 16 KB 页对齐（`p_align >= 16384 && p_offset % 16384 == p_vaddr % 16384`）
    pub aligned_16k: bool,
}

/// 单个 Native `.so` 库的体积、ZIP 偏移与 ELF 16 KB 页对齐检查结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkNativeLibInfo {
    /// 包内完整路径（如 `lib/arm64-v8a/libfoo.so`）
    pub path: String,
    /// 库文件名（如 `libfoo.so`）
    pub lib_name: String,
    /// ABI 架构目录名（如 `arm64-v8a` / `armeabi-v7a` / `x86_64`）
    pub abi: String,
    /// 是否属于 64 位 ABI（Google Play 16 KB 强制要求针对 64 位库）
    pub is_64bit: bool,
    /// 未压缩大小（字节）
    pub raw_size: u64,
    /// 压缩后大小（字节）
    pub compressed_size: u64,
    /// 是否为 `STORED`（未压缩直映）
    pub is_stored: bool,
    /// ZIP 数据区在 APK 文件内的精确起始字节偏移
    pub zip_data_offset: u64,
    /// `zip_data_offset % 16384 == 0`
    pub zip_aligned_16k: bool,
    /// `zip_data_offset % 4096 == 0`
    pub zip_aligned_4k: bool,
    /// ELF 头是否解析成功
    pub elf_valid: bool,
    /// ELF 位数：`0`（无效）、`32` 或 `64`
    pub elf_class: u8,
    /// 所有 `PT_LOAD` 段中的最小 `p_align`
    pub min_load_align: u64,
    /// 所有 `PT_LOAD` 段是否均满足 16 KB 对齐
    pub elf_aligned_16k: bool,
    /// 解析出的 `PT_LOAD` 段列表
    pub load_segments: Vec<ApkElfLoadSegment>,
    /// 调试符号裁剪状态：`stripped` | `has_debug` | `unknown`
    pub strip_status: String,
    /// 综合结论：`compatible` | `incompatible` | `zip_unaligned` | `not_applicable_32bit` | `invalid_elf`
    pub status: String,
    /// 可读诊断说明
    pub detail: String,
}

/// Native `.so` 疑似来源依赖提示。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkNativeDepHint {
    /// 展示名称（SDK 名、Artifact 名或包名前缀）
    pub name: String,
    /// 可选 Maven 坐标（如 `com.tencent:mmkv`）
    pub coordinate: Option<String>,
    /// 推断依据：`known_lib` | `meta_inf` | `jni_package` | `caller_package`
    pub source: String,
}

/// DEX 中定位到的 `loadLibrary` / `System.load` 调用点。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkNativeLoaderCall {
    /// DEX 内实际类名（混淆后）
    pub class_name: String,
    /// 若已加载 `mapping.txt` 且存在映射，则为还原后原类名
    pub original_class_name: Option<String>,
    /// 发起加载的方法名（如 `<clinit>` / `load`）
    pub method_name: String,
    /// 加载 API 简称（如 `System.loadLibrary` / `ReLinker.loadLibrary`）
    pub load_api: String,
    /// 所在 DEX 文件名
    pub dex_name: String,
}

/// ELF `.dynsym` 中导出的 JNI 类及其方法清单。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkNativeJniClass {
    /// 解码自 `Java_*` 符号的类名
    pub class_name: String,
    /// 若已加载 `mapping.txt` 且存在映射，则为还原后原类名
    pub original_class_name: Option<String>,
    /// 该类对应的导出 JNI 方法名列表
    pub methods: Vec<String>,
    /// 当前 APK 的 DEX 索引中是否包含该类
    pub in_dex: bool,
}

/// `.so` 的 `DT_NEEDED` 或反向依赖（`required_by`）条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkNativeLibDep {
    /// 共享库文件名（如 `libc++_shared.so` / `liblog.so`）
    pub lib_name: String,
    /// 若存在于同 ABI 目录下，则为完整归档路径（支持点击跳转）
    pub in_apk_path: Option<String>,
    /// 是否属于 Android NDK 系统自带库
    pub is_system: bool,
}

/// 单个 `.so` 库的完整来源依赖与调用归因报告。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkNativeOriginReport {
    /// `.so` 在归档内的完整路径
    pub path: String,
    /// 库文件名
    pub lib_name: String,
    /// 所属 ABI 目录名
    pub abi: String,
    /// ELF `DT_SONAME`（若有）
    pub soname: Option<String>,
    /// 是否导出了 `JNI_OnLoad`（动态注册 JNI）
    pub has_jni_onload: bool,
    /// 疑似所属依赖 / SDK 提示
    pub dependency_hints: Vec<ApkNativeDepHint>,
    /// DEX `loadLibrary` / `load` 调用点
    pub loader_calls: Vec<ApkNativeLoaderCall>,
    /// ELF 导出的 `Java_*` JNI 类与方法
    pub jni_classes: Vec<ApkNativeJniClass>,
    /// 正向依赖库（`DT_NEEDED`）
    pub needed_libs: Vec<ApkNativeLibDep>,
    /// 同 ABI 下反向依赖此库的 `.so`
    pub required_by: Vec<ApkNativeLibDep>,
    /// 是否因体积或符号数上限被截断
    pub elf_symbols_truncated: bool,
}

/// 按 ABI 汇总的 Native 库体积与 16 KB 适配情况。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkAbiStat {
    /// ABI 名称
    pub abi: String,
    /// 是否为 64 位 ABI
    pub is_64bit: bool,
    /// 该 ABI 下 `.so` 文件数
    pub lib_count: usize,
    /// 原始总大小（字节）
    pub raw_size: u64,
    /// 压缩后总大小（字节）
    pub compressed_size: u64,
    /// 未满足 16 KB 对齐要求的 64 位库数量
    pub unaligned_count: usize,
}

/// APK 16 KB 页大小适配总览。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Apk16kSummary {
    /// 64 位 `.so` 总数
    pub total_64bit_libs: usize,
    /// 满足 ELF + ZIP 16 KB 对齐的 64 位库数量
    pub compatible_libs: usize,
    /// ELF `PT_LOAD` 未对齐 16 KB 的 64 位库数量
    pub elf_incompatible_libs: usize,
    /// ELF 合格但 ZIP 数据偏移未对齐 16 KB 的 64 位库数量
    pub zip_unaligned_libs: usize,
    /// 是否包含 64 位 Native 库
    pub has_64bit_libs: bool,
    /// 清单中的 `android:extractNativeLibs` 值
    pub extract_native_libs: Option<bool>,
    /// 总体状态：`compatible` | `incompatible` | `warning` | `no_native`
    pub overall_status: String,
}

/// 基于 ZIP CRC-32 与原始大小检测出的重复文件分组。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkDuplicateGroup {
    /// CRC-32 校验值
    pub crc32: u32,
    /// 单份文件原始字节大小
    pub raw_size: u64,
    /// 冗余浪费的原始总大小（`raw_size * (count - 1)`）
    pub wasted_raw_bytes: u64,
    /// 冗余浪费的压缩后总大小
    pub wasted_compressed_bytes: u64,
    /// 内容相同的包内路径列表
    pub paths: Vec<String>,
}

/// 单个 `classes*.dex` 文件的 64K 引用上限与体积统计。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkDexFileStat {
    /// DEX 文件名（如 `classes.dex`）
    pub dex_name: String,
    /// 未压缩大小（字节）
    pub raw_size: u64,
    /// 压缩后大小（字节）
    pub compressed_size: u64,
    /// 字符串引用表大小
    pub string_ids: u32,
    /// 类型引用表大小
    pub type_ids: u32,
    /// 方法原型表大小
    pub proto_ids: u32,
    /// 字段引用表大小（64K 上限约束）
    pub field_ids: u32,
    /// 方法引用表大小（64K 上限约束）
    pub method_ids: u32,
    /// 类定义数量
    pub class_defs: u32,
    /// 自身定义的方法数
    pub defined_methods: usize,
    /// 自身定义的字段数
    pub defined_fields: usize,
}

/// DEX 按包名前缀聚合的体积估算与方法数分布。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkDexPackageStat {
    /// 2–3 段包名前缀（加载 `mapping.txt` 时使用还原后原包名）
    pub prefix: String,
    /// 类数量
    pub class_count: usize,
    /// 定义的方法数量
    pub method_count: usize,
    /// 定义的字段数量
    pub field_count: usize,
    /// 按类成员权重估算占用的 DEX 字节数
    pub estimated_bytes: u64,
}

/// 完整的 APK / AAB / DEX 包体分析报告。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkAnalysisReport {
    /// 关联会话 ID
    pub session_id: String,
    /// 来源展示标签
    pub source_label: String,
    /// 是否为 ZIP 归档（`.apk` / `.aab` 为 `true`，独立 `.dex` 为 `false`）
    pub is_archive: bool,
    /// 磁盘文件总大小（字节）
    pub apk_file_size: u64,
    /// 所有条目未压缩大小总和（字节）
    pub total_raw_size: u64,
    /// 估算下载体积（所有条目压缩大小总和，不含 ZIP 头与签名块开销）
    pub estimated_download_size: u64,
    /// 文件条目总数
    pub file_count: usize,
    /// 分类体积汇总
    pub categories: Vec<ApkCategoryStat>,
    /// 全量 ZIP 条目列表（供前端虚拟化树表与大文件榜使用）
    pub entries: Vec<ApkArchiveEntry>,
    /// 解析后的清单摘要（仅归档含 `AndroidManifest.xml` 时存在）
    pub manifest: Option<ApkManifestSummary>,
    /// 签名方案检测结果
    pub signing: ApkSigningInfo,
    /// 所有 Native `.so` 详细检查结果
    pub native_libs: Vec<ApkNativeLibInfo>,
    /// 按 ABI 汇总的体积与未对齐数
    pub abi_stats: Vec<ApkAbiStat>,
    /// 16 KB 页大小适配总览
    pub page_16k: Apk16kSummary,
    /// 重复文件分组（按浪费压缩体积降序）
    pub duplicates: Vec<ApkDuplicateGroup>,
    /// 重复文件浪费的原始字节总数
    pub total_duplicate_wasted_raw: u64,
    /// 重复文件浪费的压缩字节总数
    pub total_duplicate_wasted_compressed: u64,
    /// 各 DEX 文件 64K 统计
    pub dex_files: Vec<ApkDexFileStat>,
    /// 按包名前缀统计的 DEX 分布
    pub dex_packages: Vec<ApkDexPackageStat>,
}

/// `resources.arsc` 中单个资源类型（如 `string`、`drawable`、`color`）的聚合摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkArscTypeGroup {
    /// 资源类型 ID（如 `0x01` ~ `0xFF`）
    pub type_id: u8,
    /// 资源类型名称（如 `string` / `drawable` / `color`）
    pub type_name: String,
    /// 逻辑资源槽位总数（取 `typeSpec` 与各配置块的最大 `entry_count`）
    pub entry_count: usize,
    /// 跨所有配置限定符的实际非空值条目总数
    pub defined_values: usize,
    /// 已出现的配置限定符列表（`"default"` 置顶）
    pub configs: Vec<String>,
}

/// `resources.arsc` 中单个资源包（`ResTable_package`）的结构摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkArscPackageSummary {
    /// 包 ID（通常主包为 `0x7f`）
    pub package_id: u32,
    /// 资源包名（如 `com.example.app`）
    pub package_name: String,
    /// 逻辑资源总条目数
    pub total_entries: usize,
    /// 资源类型配置块总数
    pub total_configs: usize,
    /// 按常用优先级排序的资源类型列表
    pub types: Vec<ApkArscTypeGroup>,
}

/// `resources.arsc` 顶层解析摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkArscSummary {
    /// 全局字符串池条目数量
    pub global_string_count: usize,
    /// 全局字符串池原始字节大小
    pub global_string_pool_bytes: u64,
    /// 全部资源包逻辑条目总数
    pub total_entries: usize,
    /// 全部资源包配置块总数
    pub total_configs: usize,
    /// 资源包列表
    pub packages: Vec<ApkArscPackageSummary>,
}

/// `resources.arsc` 单条资源明细记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkArscEntryItem {
    /// 十六进制资源 ID（如 `0x7f0e0001`）
    pub res_id: String,
    /// 资源键名（如 `app_name`）
    pub name: String,
    /// 配置限定符（如 `default` / `zh-rCN` / `night-xxhdpi`）
    pub config: String,
    /// 值类型：`string` | `color` | `dimen` | `ref` | `attr` | `bool` | `int` | `hex` | `float` | `fraction` | `bag` | `null` | `raw`
    pub value_type: String,
    /// 解码后的可读值字符串
    pub value: String,
}

/// `resources.arsc` 按类型分页检索结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkArscEntriesPage {
    /// 匹配过滤条件的总条目数
    pub total_matched: usize,
    /// 当前分页起始偏移
    pub offset: usize,
    /// 是否仍有后续条目
    pub has_more: bool,
    /// 当前页条目列表
    pub items: Vec<ApkArscEntryItem>,
}

/// 包内单条文件的就地预览结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkEntryPreview {
    /// 条目路径
    pub path: String,
    /// 预览类型：`image` | `xml` | `text` | `dex` | `native` | `arsc` | `binary`
    pub kind: String,
    /// 未压缩大小
    pub raw_size: u64,
    /// 压缩大小
    pub compressed_size: u64,
    /// ZIP 压缩方式
    pub compression_method: u16,
    /// CRC-32
    pub crc32: u32,
    /// MIME 类型（图片预览时返回）
    pub mime: Option<String>,
    /// Base64 Data URI（图片预览时返回）
    pub data_uri: Option<String>,
    /// 图片像素宽
    pub image_width: Option<u32>,
    /// 图片像素高
    pub image_height: Option<u32>,
    /// 解码后的 XML / 文本内容 / Hex Dump
    pub text_content: Option<String>,
    /// 本次预览实际读取/展示的字节数（便于准确区分头部 Hex 预览与超大文本截断）
    pub previewed_bytes: u64,
    /// 是否因体积极限被截断
    pub truncated: bool,
    /// 若为 `.dex`，附加头部 64K 统计
    pub dex_stat: Option<ApkDexFileStat>,
    /// 若为 `.so`，附加 16 KB 与 `PT_LOAD` 详情
    pub native_info: Option<ApkNativeLibInfo>,
    /// 若为 `resources.arsc`，附加结构化资源表摘要
    pub arsc_summary: Option<ApkArscSummary>,
}

/// 双 APK 对比中的分类体积变化。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkCategoryDiff {
    /// 分类标识
    pub category: String,
    /// 基线原始大小
    pub old_raw_size: u64,
    /// 当前原始大小
    pub new_raw_size: u64,
    /// 原始大小变化量（`new - old`）
    pub raw_delta: i64,
    /// 基线压缩大小
    pub old_compressed_size: u64,
    /// 当前压缩大小
    pub new_compressed_size: u64,
    /// 压缩大小变化量（`new - old`）
    pub compressed_delta: i64,
}

/// 双 APK 对比中的单个文件差异条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkFileDiffEntry {
    /// 条目路径
    pub path: String,
    /// 分类标识
    pub category: String,
    /// 变更状态：`added` | `removed` | `modified`
    pub status: String,
    /// 基线原始大小
    pub old_raw_size: u64,
    /// 当前原始大小
    pub new_raw_size: u64,
    /// 原始大小变化量（`new - old`）
    pub raw_delta: i64,
    /// 基线压缩大小
    pub old_compressed_size: u64,
    /// 当前压缩大小
    pub new_compressed_size: u64,
    /// 压缩大小变化量（`new - old`）
    pub compressed_delta: i64,
}

/// 双 APK 版本对比分析报告。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkCompareReport {
    /// 基线 APK 标签
    pub old_label: String,
    /// 当前 APK 标签
    pub new_label: String,
    /// 基线 APK 文件大小
    pub old_file_size: u64,
    /// 当前 APK 文件大小
    pub new_file_size: u64,
    /// APK 文件大小差值
    pub file_size_delta: i64,
    /// 基线未压缩总大小
    pub old_raw_size: u64,
    /// 当前未压缩总大小
    pub new_raw_size: u64,
    /// 未压缩总大小差值
    pub raw_size_delta: i64,
    /// 基线估算下载体积
    pub old_download_size: u64,
    /// 当前估算下载体积
    pub new_download_size: u64,
    /// 估算下载体积差值
    pub download_size_delta: i64,
    /// 分类体积差异列表
    pub categories: Vec<ApkCategoryDiff>,
    /// 基线未适配 16 KB 的 64 位 `.so` 数量
    pub old_16k_unaligned: usize,
    /// 当前未适配 16 KB 的 64 位 `.so` 数量
    pub new_16k_unaligned: usize,
    /// 由未适配变为已适配的 `.so` 路径列表
    pub fixed_16k_libs: Vec<String>,
    /// 由已适配退化为未适配（或新增未适配）的 `.so` 路径列表
    pub regressed_16k_libs: Vec<String>,
    /// 新增文件数
    pub added_count: usize,
    /// 删除文件数
    pub removed_count: usize,
    /// 修改文件数
    pub modified_count: usize,
    /// 按压缩体积变化绝对值降序排列的文件差异明细
    pub files: Vec<ApkFileDiffEntry>,
}

/// 打开独立「网络抓包」窗口时的可选初始目标载荷。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyWindowLaunch {
    /// 目标在线设备序列号（可选）
    pub serial: Option<String>,
    /// 目标应用包名（可选，用于快捷检测证书信任配置）
    pub package_name: Option<String>,
}

/// HTTPS SSL 解密策略配置。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxySslPolicy {
    /// 策略模式：`all`（默认解密除透传外全部）| `allowlist`（仅解密白名单）| `passthrough_all`（全部透传）
    pub mode: String,
    /// 强制透传的域名列表（支持 `*.example.com` 通配）
    pub passthrough_hosts: Vec<String>,
    /// 仅解密模式下生效的域名列表（支持 `*.example.com` 通配）
    pub decrypt_hosts: Vec<String>,
}

impl Default for ProxySslPolicy {
    fn default() -> Self {
        Self {
            mode: "all".to_string(),
            passthrough_hosts: Vec::new(),
            decrypt_hosts: Vec::new(),
        }
    }
}

/// 上游二级代理配置（用于电脑本身开启科学上网/公司代理时串联出网）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyUpstreamConfig {
    /// 模式：`direct`（直连）| `system`（跟随系统代理）| `manual`（手动指定）
    pub mode: String,
    /// 手动模式下的 `host:port`
    pub host_port: String,
}

impl Default for ProxyUpstreamConfig {
    fn default() -> Self {
        Self {
            mode: "direct".to_string(),
            host_port: String::new(),
        }
    }
}

/// 启动网络抓包代理的请求参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyStartOptions {
    /// 代理监听端口（默认 `8888`）
    pub port: u16,
    /// 绑定模式：`usb`（仅监听 `127.0.0.1` 并通过 `adb reverse` 接入）| `lan`（监听 `0.0.0.0`）
    pub bind_mode: String,
    /// 自动设置并绑定代理的在线设备序列号（可选）
    pub serial: Option<String>,
    /// HTTPS 解密策略
    pub ssl_policy: ProxySslPolicy,
    /// 上游二级代理配置
    pub upstream: ProxyUpstreamConfig,
    /// 主动调试配置（Map Local/Remote、断点与弱网限速）
    #[serde(default)]
    pub debug_config: ProxyDebugConfig,
}

/// Map Local / Map Remote 流量重写规则。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyRewriteRule {
    /// 规则唯一 ID
    pub id: String,
    /// 规则名称
    pub name: String,
    /// 是否启用
    pub enabled: bool,
    /// 规则类型：`map_local` | `map_remote`
    pub kind: String,
    /// URL 匹配模式（支持 `*` 通配或子串）
    pub match_pattern: String,
    /// 可选 HTTP 方法过滤（空或 `ALL` 表示全部）
    pub method: Option<String>,
    /// Map Local 返回状态码
    pub local_status: u16,
    /// Map Local 返回 `Content-Type`
    pub local_content_type: String,
    /// Map Local 额外响应头
    pub local_headers: Vec<ProxyHeaderPair>,
    /// Map Local 响应体来源：`inline` | `file`
    pub local_body_source: String,
    /// Map Local 内联响应体文本
    pub local_body: String,
    /// Map Local 本地文件路径
    pub local_file_path: String,
    /// Map Remote 目标基地址或完整 URL（`http://` 或 `https://`）
    pub remote_target: String,
}

/// 请求/响应断点拦截规则。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyBreakpointRule {
    /// 规则唯一 ID
    pub id: String,
    /// 规则名称
    pub name: String,
    /// 是否启用
    pub enabled: bool,
    /// URL 匹配模式（支持 `*` 通配或子串）
    pub match_pattern: String,
    /// 可选 HTTP 方法过滤
    pub method: Option<String>,
    /// 是否在请求阶段中断
    pub break_request: bool,
    /// 是否在响应阶段中断
    pub break_response: bool,
}

/// 弱网延迟、带宽限速与丢包模拟配置。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyThrottleConfig {
    /// 是否启用弱网模拟
    pub enabled: bool,
    /// 预设名称：`off` | `4g_lossy` | `3g` | `edge` | `offline` | `custom`
    pub preset: String,
    /// 固定附加延迟（毫秒）
    pub latency_ms: u64,
    /// 下行限速（KB/s，`0` 表示不限速）
    pub down_kbps: u64,
    /// 上行限速（KB/s，`0` 表示不限速）
    pub up_kbps: u64,
    /// 随机丢包率（`0..=100`）
    pub packet_loss_pct: u8,
}

impl Default for ProxyThrottleConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            preset: "off".to_string(),
            latency_ms: 0,
            down_kbps: 0,
            up_kbps: 0,
            packet_loss_pct: 0,
        }
    }
}

fn default_decrypt_preset() -> String {
    "aes_gcm".to_string()
}

fn default_envelope_req_source() -> String {
    "form".to_string()
}

fn default_envelope_res_source() -> String {
    "json".to_string()
}

fn default_decrypt_key_source() -> String {
    "header".to_string()
}

fn default_decrypt_header_name() -> String {
    "X-Logcat-Studio-Decrypt-Key".to_string()
}

/// 声明式字段信封解密配置（用于表单/JSON 提取、动态算法映射、响应验签、GZIP 解压、批量子载荷展开与业务标签提取）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyDecryptEnvelope {
    /// 请求密文来源：`auto` | `form` | `json` | `body`
    #[serde(default = "default_envelope_req_source")]
    pub req_source: String,
    /// 请求密文字段名（支持嵌套路径 `a.b` 与逗号分隔候选如 `postData,data`；`form` / `json` / `auto` 模式必填）
    #[serde(default)]
    pub req_field: String,
    /// 响应密文来源：`json` | `body`
    #[serde(default = "default_envelope_res_source")]
    pub res_source: String,
    /// 响应密文字段名（支持嵌套路径 `a.b` 与逗号分隔候选；`json` 模式必填）
    #[serde(default)]
    pub res_field: String,
    /// 默认对称算法：`aes_gcm` | `aes_ecb`
    #[serde(default = "default_decrypt_preset")]
    pub algorithm: String,
    /// 可选：决定动态算法的请求字段名（支持嵌套路径与逗号候选；也会回退查询串与请求头）
    #[serde(default)]
    pub algorithm_field: String,
    /// 可选：动态算法字段值到 `aes_gcm` / `aes_ecb` 的映射表
    #[serde(default)]
    pub algorithm_map: std::collections::HashMap<String, String>,
    /// 可选：触发解密后 GZIP 解压的响应头名（同时自动识别 `1f 8b` 魔数兜底）
    #[serde(default)]
    pub res_compress_header: String,
    /// 可选：响应 JSON 中的 MD5 验签字段名
    #[serde(default)]
    pub res_sign_field: String,
    /// 可选：响应 MD5 验签模板（支持 `{{field}}` 与 `{{key}}` 占位符）
    #[serde(default)]
    pub res_sign_template: String,
    /// 可选：解密后请求/响应 JSON 中的批量子载荷数组字段名（支持嵌套路径）
    #[serde(default)]
    pub batch_array_field: String,
    /// 可选：批量子项 ID 字段名（匹配 Debug Header 的 `subKeys`，支持嵌套路径）
    #[serde(default)]
    pub batch_id_field: String,
    /// 可选：批量子项密文字段名（支持嵌套路径）
    #[serde(default)]
    pub batch_cipher_field: String,
    /// 可选：批量子项算法字段名（支持嵌套路径）
    #[serde(default)]
    pub batch_algorithm_field: String,
    /// 可选：逗号分隔的列表摘要标签字段（从 Query/表单/JSON/解密明文中提取，如 `api,a,v`）
    #[serde(default)]
    pub label_fields: String,
}

/// 按域名匹配的通用请求/响应载荷解密规则。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyDecryptRule {
    /// 规则唯一 ID
    pub id: String,
    /// 规则名称
    #[serde(default)]
    pub name: String,
    /// 是否启用
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// 域名匹配模式（精确或通配 `*.example.com`）
    pub host_pattern: String,
    /// 可选路径匹配模式（如 `/api/v1`）
    #[serde(default)]
    pub path_pattern: String,
    /// 解密模式：`aes_gcm` | `aes_ecb` | `envelope`
    #[serde(default = "default_decrypt_preset")]
    pub preset: String,
    /// 密钥来源：`header` | `static`
    #[serde(default = "default_decrypt_key_source")]
    pub key_source: String,
    /// 调试密钥请求头名（默认 `X-Logcat-Studio-Decrypt-Key`）
    #[serde(default = "default_decrypt_header_name")]
    pub header_name: String,
    /// 静态密钥（仅 `key_source == "static"` 时使用）
    #[serde(default)]
    pub static_key: String,
    /// 转发给上游前是否强制剥离调试头
    #[serde(default = "default_true")]
    pub strip_header: bool,
    /// 字段信封配置（仅 `preset == "envelope"` 时使用）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub envelope: Option<ProxyDecryptEnvelope>,
}

/// 主动调试聚合配置（热更新无需重启代理）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyDebugConfig {
    /// Map Local / Map Remote 重写规则表（按顺序首个命中生效）
    #[serde(default)]
    pub rewrite_rules: Vec<ProxyRewriteRule>,
    /// 断点规则表
    #[serde(default)]
    pub breakpoint_rules: Vec<ProxyBreakpointRule>,
    /// 断点全局总开关
    #[serde(default)]
    pub breakpoints_enabled: bool,
    /// 弱网限速配置
    #[serde(default)]
    pub throttle: ProxyThrottleConfig,
    /// 按域名自动解密规则表
    #[serde(default)]
    pub decrypt_rules: Vec<ProxyDecryptRule>,
}

/// 命中并挂起中的断点快照（推送给前端编辑器）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyBreakpointHit {
    /// 断点会话唯一 ID（如 `bp-1`）
    pub id: String,
    /// 关联的抓包流 ID
    pub flow_id: u64,
    /// 命中阶段：`request` | `response`
    pub phase: String,
    /// HTTP 方法
    pub method: String,
    /// 请求 URL
    pub url: String,
    /// 响应状态码（仅 `response` 阶段）
    pub status: Option<u16>,
    /// 可编辑头列表
    pub headers: Vec<ProxyHeaderPair>,
    /// 可编辑正文（已按编码自动解压为 UTF-8 文本）
    pub body_text: String,
    /// 正文是否因上限被截断
    pub body_truncated: bool,
    /// 命中时间戳（毫秒）
    pub created_at_ms: i64,
}

/// 用户对挂起断点做出的处理决策。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyBreakpointResolution {
    /// 动作：`continue`（应用修改继续）| `passthrough`（原样放行）| `abort`（中止返回 502）
    pub action: String,
    /// 修改后的 HTTP 方法（请求阶段）
    pub method: Option<String>,
    /// 修改后的目标 URL（请求阶段）
    pub url: Option<String>,
    /// 修改后的响应状态码（响应阶段）
    pub status: Option<u16>,
    /// 修改后的头列表
    pub headers: Option<Vec<ProxyHeaderPair>>,
    /// 修改后的正文文本
    pub body_text: Option<String>,
}

/// 单次重放或手工构造发送的 HTTP/HTTPS 请求参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyReplayRequest {
    /// HTTP 方法
    pub method: String,
    /// 完整目标 URL（`http://` 或 `https://`）
    pub url: String,
    /// 请求头列表
    pub headers: Vec<ProxyHeaderPair>,
    /// 请求体文本
    pub body: String,
}

/// 网络抓包引擎当前运行状态快照。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyStatusSnapshot {
    /// 代理是否正在监听
    pub running: bool,
    /// 实际监听端口
    pub port: u16,
    /// 当前绑定模式：`usb` | `lan`
    pub bind_mode: String,
    /// 当前已自动配置代理的设备序列号（停止/退出时自动还原）
    pub attached_serial: Option<String>,
    /// 探测到的本机局域网 IPv4 地址（LAN 模式展示）
    pub lan_ip: Option<String>,
    /// 本机根证书 `.crt` 文件路径
    pub ca_cert_path: String,
    /// Android 兼容的 `subject_hash_old`（8 位小写十六进制）
    pub ca_subject_hash: String,
    /// CA 证书 MD5 指纹（前 8 字节冒号分隔缩写）
    pub ca_fingerprint: String,
    /// 当前内存中保留的抓包条数
    pub flow_count: usize,
    /// 当前内存中保留的抓包体估算总字节数
    pub total_bytes: usize,
    /// 当前生效的 SSL 策略
    pub ssl_policy: ProxySslPolicy,
    /// 当前生效的上游代理配置
    pub upstream: ProxyUpstreamConfig,
    /// 当前生效的主动调试配置
    pub debug_config: ProxyDebugConfig,
    /// 当前等待人工放行的断点数
    pub pending_breakpoints: usize,
}

/// HTTP 请求/响应头键值对（保留原始大小写与重复头）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyHeaderPair {
    /// 头名称
    pub name: String,
    /// 头值
    pub value: String,
}

/// WebSocket 实时数据帧记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyWsFrame {
    /// 帧序号（会话内递增）
    pub id: u64,
    /// 毫秒级 Unix 时间戳
    pub timestamp_ms: i64,
    /// 方向：`send`（客户端→服务端）| `recv`（服务端→客户端）
    pub direction: String,
    /// 帧类型：`text` | `binary` | `ping` | `pong` | `close`
    pub opcode: String,
    /// 原始有效载荷字节数
    pub size: usize,
    /// 可读文本（或 Binary 预览 Hex）
    pub payload_text: Option<String>,
    /// 文本载荷是否为合法 JSON
    pub is_json: bool,
    /// 是否超过单帧预览上限被截断
    pub truncated: bool,
    /// 二进制帧原始载荷字节（仅后端导出使用，不经 IPC 序列化给前端）
    #[serde(skip)]
    pub raw_payload: Option<Vec<u8>>,
}

/// 抓包列表单行摘要信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyFlowSummary {
    /// 流 ID（严格递增）
    pub id: u64,
    /// 请求开始时间戳（毫秒）
    pub started_at_ms: i64,
    /// 请求总耗时（毫秒）
    pub duration_ms: u64,
    /// HTTP 方法（隧道透传为 `CONNECT`）
    pub method: String,
    /// 协议：`http` | `https` | `ws` | `wss` | `tunnel`
    pub scheme: String,
    /// 目标主机名
    pub host: String,
    /// 目标端口
    pub port: u16,
    /// 请求路径与查询串
    pub path: String,
    /// 完整 URL
    pub url: String,
    /// 响应状态码
    pub status: Option<u16>,
    /// 响应 `Content-Type`（精简 MIME）
    pub content_type: String,
    /// 请求体字节数
    pub req_size: u64,
    /// 响应体字节数
    pub res_size: u64,
    /// 流状态：`pending` | `active` | `done` | `error`
    pub state: String,
    /// 错误摘要（若有）
    pub error: Option<String>,
    /// 是否为客户端不信任 CA / SSL Pinning 导致的握手失败
    pub tls_handshake_failed: bool,
    /// 已捕获的 WebSocket 帧数
    pub ws_frame_count: usize,
    /// 是否为 SSE 流式响应
    pub is_sse: bool,
    /// 改写/来源标记：`map_local` | `map_remote` | `breakpoint` | `replay`
    #[serde(default)]
    pub rewritten_by: Option<String>,
    /// 是否捕获到了匹配的解密上下文或命中了静态解密规则（列表角标展示用）
    #[serde(default)]
    pub decrypted: bool,
    /// 解密结果状态：`ok` | `error` | `sign_fail` | `matched`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decrypt_status: Option<String>,
    /// 从 Query/表单/JSON/明文提取的业务摘要标签（如统一网关路径下的接口名与版本）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decrypt_label: Option<String>,
}

/// 抓包列表筛选条件。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyFlowFilter {
    /// 关键字（匹配 URL / Host / Path / Method / Content-Type）
    pub query: Option<String>,
    /// 方法过滤（如 `GET` / `POST`）
    pub method: Option<String>,
    /// 状态分组：`2xx` | `3xx` | `4xx` | `5xx` | `ws` | `error`
    pub status_group: Option<String>,
    /// 仅展示 JSON 请求/响应
    pub only_json: Option<bool>,
    /// 指定主机名过滤（旧单串子串匹配，保留兼容）
    pub host: Option<String>,
    /// 包含域名规则列表（非空时仅保留命中任意一条的域名；支持精确匹配与 `*.example.com` 通配）
    #[serde(default)]
    pub include_hosts: Vec<String>,
    /// 排除域名规则列表（命中任意一条即排除；优先于 `include_hosts`）
    #[serde(default)]
    pub exclude_hosts: Vec<String>,
}

/// 抓包列表查询返回结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyFlowListPage {
    /// 当前缓冲总条数（未过滤）
    pub total_count: usize,
    /// 当前缓冲估算总字节数
    pub total_bytes: usize,
    /// 命中筛选条件的流摘要列表
    pub items: Vec<ProxyFlowSummary>,
}

/// `multipart/form-data` 解析出的单个分段。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyMultipartPart {
    /// 表单字段名
    pub name: String,
    /// 上传文件名（仅文件字段存在）
    pub filename: Option<String>,
    /// 分段 MIME 类型
    pub content_type: Option<String>,
    /// 分段原始字节数
    pub size: usize,
    /// 分段内容类型：`text` | `json` | `image` | `binary`
    pub kind: String,
    /// 解码文本（JSON / 文本 / Hex Dump）
    pub text: Option<String>,
    /// 图片内联 Data URI（仅 `image` 且不超限时存在）
    pub data_uri: Option<String>,
    /// 预览文本或图片是否被上限截断
    pub truncated: bool,
}

/// 解压解码后的请求/响应体预览结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyDecodedBody {
    /// 内容类型：`empty` | `json` | `text` | `image` | `binary` | `multipart`
    pub kind: String,
    /// 解码文本（JSON / 文本 / Hex Dump）
    pub text: Option<String>,
    /// 图片内联 Data URI（仅 `image` 或 `image/svg+xml` 且不超限时存在）
    pub data_uri: Option<String>,
    /// MIME 类型
    pub mime: Option<String>,
    /// 原始传输字节数
    pub raw_size: usize,
    /// 解压后展示字节数
    pub decoded_size: usize,
    /// 是否被大小上限截断
    pub truncated: bool,
    /// 识别到的 `Content-Encoding`（如 `gzip` / `br` / `zstd`）
    pub encoding: Option<String>,
    /// `multipart/form-data` 解析出的分段列表（非 multipart 时省略）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub multipart_parts: Vec<ProxyMultipartPart>,
}

/// 单侧（请求或响应）载荷自动解密结果视图。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyDecryptedView {
    /// 状态：`ok` | `error`
    pub status: String,
    /// 命中的规则名称
    pub rule_name: String,
    /// 解密算法说明（如 `AES-GCM`、`AES-GCM (ver=3)`）
    pub algorithm: String,
    /// 响应 MD5 模板验签结果（仅响应侧且规则配置了验签模板时存在）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature_valid: Option<bool>,
    /// 解密后是否命中响应解压头并自动 GZIP 解压
    #[serde(default)]
    pub gunzipped: bool,
    /// 批量嵌套载荷已成功解密的子项数量
    #[serde(skip_serializing_if = "Option::is_none")]
    pub batch_decrypted_count: Option<usize>,
    /// 批量嵌套载荷子项总数量
    #[serde(skip_serializing_if = "Option::is_none")]
    pub batch_total_count: Option<usize>,
    /// 批量嵌套载荷子项解密失败或缺失子密钥的简要明细（不含任何密钥内容）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub batch_errors: Vec<String>,
    /// 非致命诊断提示（如未知动态算法值回退、响应头声明 gzip 但明文非 gzip）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    /// 解密后的展示正文
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<ProxyDecodedBody>,
    /// 解密失败说明（不包含任何密钥字节）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// 单条抓包流的完整详情。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyFlowDetail {
    /// 摘要信息
    pub summary: ProxyFlowSummary,
    /// 请求头列表
    pub req_headers: Vec<ProxyHeaderPair>,
    /// 响应头列表
    pub res_headers: Vec<ProxyHeaderPair>,
    /// 请求体解码预览
    pub req_body: ProxyDecodedBody,
    /// 响应体解码预览
    pub res_body: ProxyDecodedBody,
    /// 请求体自动解密视图（命中解密规则且存在可解密载荷时返回）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub req_decrypted: Option<ProxyDecryptedView>,
    /// 响应体自动解密视图（命中解密规则且存在可解密载荷时返回）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub res_decrypted: Option<ProxyDecryptedView>,
    /// WebSocket 帧列表
    pub ws_frames: Vec<ProxyWsFrame>,
    /// 等价 POSIX `curl` 命令
    pub curl: String,
}

/// 后端节流推送的抓包更新事件载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyFlowUpdateEvent {
    /// 当前缓冲总条数
    pub flow_count: usize,
    /// 当前缓冲估算总字节数
    pub total_bytes: usize,
    /// 最新流 ID
    pub latest_id: u64,
    /// 当前挂起中的断点总数（供前端在超时或客户端断连后自动清理幽灵断点）
    #[serde(default)]
    pub pending_breakpoints: usize,
}

/// 设备上本机 CA 证书的安装状态探测结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyDeviceCaStatus {
    /// 设备序列号
    pub serial: String,
    /// Android SDK 版本（`ro.build.version.sdk`）
    pub sdk_int: u32,
    /// 当前 CA 的 `<subject_hash_old>`
    pub ca_hash: String,
    /// 是否已安装至用户证书区
    pub user_installed: bool,
    /// 是否已安装至系统证书区（含 Android 14+ APEX）
    pub system_installed: bool,
    /// 非 Root 设备因 `/data/misc/user/0` 权限受限，ADB 无法读取用户 CA 目录（无法判定是否已安装）
    #[serde(default)]
    pub user_check_restricted: bool,
    /// 当前是否具备 root / 模拟器权限一键注入系统 CA
    pub can_install_system: bool,
    /// 是否为模拟器
    pub is_emulator: bool,
    /// 可读说明
    pub detail: String,
}

/// 目标应用 `AndroidManifest.xml` 对用户 CA 信任配置的检测结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyAppTrustCheck {
    /// 目标应用包名
    pub package_name: String,
    /// 是否为 `debuggable="true"`
    pub debuggable: Option<bool>,
    /// 是否声明了 `android:networkSecurityConfig`
    pub has_network_security_config: bool,
    /// 目标应用 `targetSdkVersion`（Android 6.0 / API 23 及以下在免 Root 设备仍兼容用户 CA）
    #[serde(default)]
    pub target_sdk: Option<u32>,
    /// 综合状态：`debuggable_has_nsc` | `debuggable_no_nsc` | `release_has_nsc` | `release_legacy_target` | `release_restricted` | `unknown`
    pub status: String,
    /// 可读说明
    pub detail: String,
}

/// 从抓包窗口跳转到主窗口 Logcat 时间段的跨窗口事件载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyJumpLogcatEvent {
    /// 关联设备序列号
    pub serial: String,
    /// 起始时间（`HH:MM:SS`）
    pub from_time: String,
    /// 结束时间（`HH:MM:SS`）
    pub to_time: String,
    /// 来源域名（用于提示）
    pub host: String,
}
