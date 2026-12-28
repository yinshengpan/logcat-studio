/**
 * @file 独立「网络抓包」窗口与代理引擎 IPC 子模块
 * 对应后端 `src-tauri/src/session/proxy.rs` 与 `lib.rs` 窗口命令。
 * 保持零顶层副作用，确保 Node 环境下的 Vitest 安全导入。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  ProxyAppTrustCheck,
  ProxyBreakpointHit,
  ProxyBreakpointResolution,
  ProxyDebugConfig,
  ProxyDeviceCaStatus,
  ProxyFlowDetail,
  ProxyFlowFilter,
  ProxyFlowListPage,
  ProxyFlowUpdateEvent,
  ProxyJumpLogcatEvent,
  ProxyReplayRequest,
  ProxySslPolicy,
  ProxyStartOptions,
  ProxyStatusSnapshot,
  ProxyUpstreamConfig,
  ProxyWindowLaunch,
} from "../types";

/** 打开或聚焦独立的「网络抓包」窗口 */
export function openNetworkProxyWindow(launch?: ProxyWindowLaunch): Promise<void> {
  return invoke<void>("open_network_proxy_window", { launch: launch ?? null });
}

/** 关闭独立「网络抓包」窗口 */
export function closeNetworkProxyWindow(): Promise<void> {
  return invoke<void>("close_network_proxy_window");
}

/** 原子消费独立「网络抓包」窗口挂载时的初始启动目标 */
export function takePendingProxyLaunch(): Promise<ProxyWindowLaunch | null> {
  return invoke<ProxyWindowLaunch | null>("take_pending_proxy_launch");
}

/** 监听主窗口向独立「网络抓包」窗口投递的新目标载荷 */
export function onProxyOpenTarget(
  handler: (launch: ProxyWindowLaunch) => void
): Promise<UnlistenFn> {
  return listen<ProxyWindowLaunch>("proxy-open-target", (ev) => handler(ev.payload));
}

/** 获取当前抓包引擎运行状态与 CA 信息 */
export function proxyGetStatus(): Promise<ProxyStatusSnapshot> {
  return invoke<ProxyStatusSnapshot>("proxy_get_status");
}

/** 启动 HTTP / HTTPS MITM / WebSocket / SSE 抓包代理 */
export function proxyStart(options: ProxyStartOptions): Promise<ProxyStatusSnapshot> {
  return invoke<ProxyStatusSnapshot>("proxy_start", { options });
}

/** 停止抓包代理并自动还原已绑定设备的全局代理与 `adb reverse` */
export function proxyStop(): Promise<ProxyStatusSnapshot> {
  return invoke<ProxyStatusSnapshot>("proxy_stop");
}

/** 热更新运行中的 SSL 策略与上游二级代理配置 */
export function proxyUpdatePolicy(
  sslPolicy: ProxySslPolicy,
  upstream: ProxyUpstreamConfig
): Promise<ProxyStatusSnapshot> {
  return invoke<ProxyStatusSnapshot>("proxy_update_policy", { sslPolicy, upstream });
}

/** 按条件查询内存抓包列表摘要 */
export function proxyListFlows(filter: ProxyFlowFilter): Promise<ProxyFlowListPage> {
  return invoke<ProxyFlowListPage>("proxy_list_flows", { filter });
}

/** 获取单条抓包流的完整解压详情、WebSocket 帧与 cURL 命令 */
export function proxyGetFlowDetail(flowId: number): Promise<ProxyFlowDetail> {
  return invoke<ProxyFlowDetail>("proxy_get_flow_detail", { flowId });
}

/** 清空内存抓包记录 */
export function proxyClearFlows(): Promise<void> {
  return invoke<void>("proxy_clear_flows");
}

/** 导出全部或指定 ID 列表的抓包记录为标准 HAR 1.2 文件 */
export function proxyExportHar(destPath: string, flowIds?: number[]): Promise<number> {
  return invoke<number>("proxy_export_har", {
    destPath,
    flowIds: flowIds ?? null,
  });
}

/** 将指定抓包流的请求体、响应体或 WebSocket 帧载荷原子保存至本地文件 */
export function proxyExportFlowBody(params: {
  flowId: number;
  side: "request" | "response" | "ws";
  wsFrameId?: number | null;
  decoded?: boolean;
  destPath: string;
}): Promise<number> {
  return invoke<number>("proxy_export_flow_body", {
    flowId: params.flowId,
    side: params.side,
    wsFrameId: params.wsFrameId ?? null,
    decoded: params.decoded ?? true,
    destPath: params.destPath,
  });
}

/** 探测目标设备上当前本机 CA 的安装状态与 root 能力 */
export function proxyCheckDeviceCa(serial: string): Promise<ProxyDeviceCaStatus> {
  return invoke<ProxyDeviceCaStatus>("proxy_check_device_ca", { serial });
}

/** 一键向目标设备安装 CA 证书（`"user"` 或 `"system"` overlay） */
export function proxyInstallDeviceCa(
  serial: string,
  mode: "user" | "system"
): Promise<string> {
  return invoke<string>("proxy_install_device_ca", { serial, mode });
}

/** 将本机 Root CA 公钥证书导出为本地 `.crt` / `.pem` 文件 */
export function proxyExportCa(destPath: string): Promise<void> {
  return invoke<void>("proxy_export_ca", { destPath });
}

/** 重新生成本机 Root CA 证书 */
export function proxyResetCa(): Promise<ProxyStatusSnapshot> {
  return invoke<ProxyStatusSnapshot>("proxy_reset_ca");
}

/** 检查目标应用 `AndroidManifest.xml` 对用户 CA 信任配置的声明 */
export function proxyCheckAppTrust(
  serial: string,
  packageName: string
): Promise<ProxyAppTrustCheck> {
  return invoke<ProxyAppTrustCheck>("proxy_check_app_trust", { serial, packageName });
}

/** 唤起主窗口并派发按抓包时间段筛选 Logcat 的事件 */
export function proxyJumpToLogcat(params: {
  serial: string;
  startedAtMs: number;
  durationMs: number;
  host: string;
}): Promise<void> {
  return invoke<void>("proxy_jump_to_logcat", params);
}

/** 监听后端节流推送的抓包流量更新事件 */
export function onProxyFlowUpdated(
  handler: (event: ProxyFlowUpdateEvent) => void
): Promise<UnlistenFn> {
  return listen<ProxyFlowUpdateEvent>("proxy-flow-updated", (ev) => handler(ev.payload));
}

/** 热更新运行中的主动调试配置（Map Local/Remote、断点规则与弱网限速） */
export function proxyUpdateDebugConfig(
  debugConfig: ProxyDebugConfig
): Promise<ProxyStatusSnapshot> {
  return invoke<ProxyStatusSnapshot>("proxy_update_debug_config", { debugConfig });
}

/** 获取当前挂起等待人工放行的断点列表 */
export function proxyListBreakpoints(): Promise<ProxyBreakpointHit[]> {
  return invoke<ProxyBreakpointHit[]>("proxy_list_breakpoints");
}

/** 提交对指定挂起断点的处理决策（继续 / 放行 / 中止） */
export function proxyResolveBreakpoint(
  breakpointId: string,
  resolution: ProxyBreakpointResolution
): Promise<void> {
  return invoke<void>("proxy_resolve_breakpoint", { breakpointId, resolution });
}

/** 主动重放或手工发送一次 HTTP/HTTPS 请求 */
export function proxyReplayRequest(request: ProxyReplayRequest): Promise<number> {
  return invoke<number>("proxy_replay_request", { request });
}

/** 监听后端推送的新命中断点事件 */
export function onProxyBreakpointHit(
  handler: (hit: ProxyBreakpointHit) => void
): Promise<UnlistenFn> {
  return listen<ProxyBreakpointHit>("proxy-breakpoint-hit", (ev) => handler(ev.payload));
}

/** 主窗口监听从网络抓包窗口发起的时间段跳转 Logcat 事件 */
export function onProxyJumpLogcat(
  handler: (event: ProxyJumpLogcatEvent) => void
): Promise<UnlistenFn> {
  return listen<ProxyJumpLogcatEvent>("proxy-jump-logcat", (ev) => handler(ev.payload));
}
