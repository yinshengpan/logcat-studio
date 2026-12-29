//! 网络抓包代理（HTTP/HTTPS MITM / WebSocket / 规则 / 断点 / 解密）数据模型。

use super::log::default_true;
use serde::{Deserialize, Serialize};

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
