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
    #[serde(default = "default_false")]
    pub screen_mirror: bool,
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

/// 从 iOS 版本字符串解析 `(major, minor)` 整数元组（如 `"17.4.1"` -> `Some((17, 4))`）。
fn parse_ios_major_minor_opt(version: &str) -> Option<(u32, u32)> {
    let mut parts = version.trim().split('.');
    let major: u32 = parts.next()?.trim().parse().ok()?;
    let minor: u32 = parts
        .next()
        .and_then(|p| {
            let digits: String = p
                .trim()
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if digits.is_empty() {
                None
            } else {
                digits.parse().ok()
            }
        })
        .unwrap_or(0);
    Some((major, minor))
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
            screen_mirror: false,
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
            screen_mirror: false,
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

    /// 按连接方式（`"usb"` / `"wifi"`）与系统版本精确计算在线 iOS 设备能力：
    /// CoreDevice/RSD 能力（剪贴板与进程控制）仅在 USB + iOS 17.4+（或版本未知时）开放；
    /// 截屏在 USB 全版本开放，Wi-Fi 下仅 iOS ≤ 16 可走 Lockdown `screenshotr`；
    /// 配对仅在 USB 下开放；
    /// 原生 MP4 录屏与只读投屏预览在 macOS + USB 全版本开放（免开发者模式、免 DDI），
    /// 在 Windows / Linux 下于 USB + iOS 26+（或版本未知）经 CoreDevice `displayservice` 开放。
    pub fn ios_online_for(connection_type: &str, os_version: &str) -> Self {
        let is_wifi = connection_type.eq_ignore_ascii_case("wifi");
        let parsed_ver = parse_ios_major_minor_opt(os_version);
        let major = parsed_ver
            .map(|(m, _)| m)
            .or_else(|| parse_ios_major_version(os_version));
        let is_legacy_ios = matches!(major, Some(m) if m < 17);
        let pre_core_device = matches!(parsed_ver, Some((m, n)) if m < 17 || (m == 17 && n < 4));
        let core_device_ready = !is_wifi && !pre_core_device;
        let macos_usb_capture = cfg!(target_os = "macos") && !is_wifi;
        let display_service_ready = !is_wifi && !matches!(major, Some(m) if m < 26);
        let display_capture_ready = macos_usb_capture || display_service_ready;
        Self {
            screenshot: !is_wifi || is_legacy_ios,
            screen_record: display_capture_ready,
            screen_mirror: display_capture_ready,
            clipboard_pull: core_device_ready,
            clipboard_push: core_device_ready,
            process_actions: core_device_ready,
            device_pair: !is_wifi,
            ..Self::ios_online()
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
            screen_mirror: false,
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

pub(super) fn default_true() -> bool {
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

/// 从 iOS 版本字符串（如 `"18.3.1"`）提取主版本号。
fn parse_ios_major_version(os_version: &str) -> Option<u32> {
    os_version.trim().split('.').next()?.parse::<u32>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ios_online_for_scopes_capabilities_by_connection_and_os_version() {
        let usb_26 = DeviceCapabilities::ios_online_for("usb", "26.2");
        assert!(usb_26.screenshot);
        assert!(usb_26.screen_record);
        assert!(usb_26.screen_mirror);
        assert!(usb_26.clipboard_pull);
        assert!(usb_26.clipboard_push);
        assert!(usb_26.process_actions);

        let usb_18 = DeviceCapabilities::ios_online_for("usb", "18.3.1");
        assert!(usb_18.screenshot);
        assert_eq!(usb_18.screen_record, cfg!(target_os = "macos"));
        assert_eq!(usb_18.screen_mirror, cfg!(target_os = "macos"));
        assert!(usb_18.clipboard_pull);
        assert!(usb_18.clipboard_push);
        assert!(usb_18.process_actions);

        let usb_16 = DeviceCapabilities::ios_online_for("usb", "16.7.8");
        assert!(usb_16.screenshot);
        assert_eq!(usb_16.screen_record, cfg!(target_os = "macos"));
        assert_eq!(usb_16.screen_mirror, cfg!(target_os = "macos"));
        assert!(!usb_16.clipboard_pull);
        assert!(!usb_16.clipboard_push);
        assert!(!usb_16.process_actions);

        let usb_unknown = DeviceCapabilities::ios_online_for("usb", "");
        assert!(usb_unknown.screenshot);
        assert!(usb_unknown.screen_record);
        assert!(usb_unknown.screen_mirror);
        assert!(usb_unknown.clipboard_pull);
        assert!(usb_unknown.clipboard_push);
        assert!(usb_unknown.process_actions);

        let wifi_18 = DeviceCapabilities::ios_online_for("wifi", "18.0");
        assert!(!wifi_18.screenshot);
        assert!(!wifi_18.screen_record);
        assert!(!wifi_18.screen_mirror);
        assert!(!wifi_18.clipboard_pull);
        assert!(!wifi_18.clipboard_push);
        assert!(!wifi_18.process_actions);

        let wifi_16 = DeviceCapabilities::ios_online_for("wifi", "16.6");
        assert!(wifi_16.screenshot);
        assert!(!wifi_16.screen_record);
        assert!(!wifi_16.screen_mirror);
        assert!(!wifi_16.clipboard_pull);
        assert!(!wifi_16.clipboard_push);
        assert!(!wifi_16.process_actions);

        let wifi_unknown = DeviceCapabilities::ios_online_for("WIFI", "");
        assert!(!wifi_unknown.screenshot);
        assert!(!wifi_unknown.screen_record);
        assert!(!wifi_unknown.screen_mirror);
        assert!(!wifi_unknown.clipboard_pull);
        assert!(!wifi_unknown.clipboard_push);
        assert!(!wifi_unknown.process_actions);
    }
}
