/**
 * @file 网络抓包代理（HTTP/HTTPS MITM/WebSocket/规则/断点/解密）类型模块。
 */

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
