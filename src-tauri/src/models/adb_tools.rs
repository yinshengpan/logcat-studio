//! ADB 工具箱、Xlog 启动、Bugreport、设备文件浏览与分片 JSON 数据模型。

use serde::{Deserialize, Serialize};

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

/// 从设备剪贴板拉取到电脑剪贴板的同步结果。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceClipboardPullResult {
    /// 同步内容类型：`"empty"` | `"text"` | `"image"`
    pub kind: String,
    /// `kind == "text"` 时的同步文本内容；其他类型为空字符串
    pub text: String,
    /// `kind == "image"` 时的图片像素宽度
    pub image_width: Option<u32>,
    /// `kind == "image"` 时的图片像素高度
    pub image_height: Option<u32>,
    /// `kind == "image"` 时的 MIME 类型（如 `"image/png"`），未知时为 `None`
    pub image_mime: Option<String>,
}
