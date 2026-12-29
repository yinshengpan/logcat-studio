# Logcat Studio 多平台内核与跨 OS 架构整改计划

> 基线提交：`f7c31b8`（2026-12-29）
> 适用范围：Rust Tauri v2 后端（`src-tauri/`）+ React 19 / TypeScript 前端（`src/`）+ 三端打包脚本与文档

---

## 一、演进目标与正交双轴设计

当前项目已支持 **Android + iOS + Offline** 设备会话，并运行在 **macOS + Windows + Linux** 三大桌面平台。随着后续可能引入 **HarmonyOS（`hdc` / `hilog`）**、嵌入式串口/SSH 日志源、云真机或新的宿主机环境，现有“半过渡态”多态结构会在每新增一个平台时成倍放大改动面。

本计划通过**正交双轴抽象**实现一次重构、长期低成本扩展：

1. **轴 A：设备平台多态内核（Device Platform Axis）**
   - 内核以**统一驱动契约 + 声明式能力描述符**管理所有设备平台（Android / iOS / HarmonyOS / Offline）。
   - 前端保持 **1 套统一 UI**，仅消费后端下发的 `DeviceCapabilities` 与前端 `DevicePlatformRegistry` 策略描述符，消除组件层 `if (isIos)` / `startsWith("ios://")` 硬编码判断。
2. **轴 B：宿主机运行平台抽象层（Host OS Axis）**
   - 将 macOS / Windows / Linux 差异收敛到后端 `src-tauri/src/host/` 与前端 `src/utils/hostPlatform.ts`，并通过 `get_host_capabilities` IPC 统一向 UI 暴露平台能力与受限原因。
   - 后续扩展新的宿主机系统或远程后端模式时，仅需新增一个 host 模块与前端适配器条目。

### 五条架构红线（不变量）

1. **单一 IPC 契约**：所有 `invoke` / `listen` 与 `@tauri-apps/api/(core|event)` 严格收敛在 `src/api/*` 且无顶层副作用。
2. **锁序与内存上界**：严格遵守 `streams → StreamStore → PaneCache` 锁序；绝不跨 `.await` 持有 `std::sync::Mutex`；任何对 `StreamStore.entries` 的原地修改（含包名回填）必须同步更新 `total_bytes` 并执行 `max_bytes` 淘汰。
3. **零 `if isIos` 外泄**：除 `driver.rs` / 各平台驱动模块与前端 `devicePlatform.ts` 注册表外，业务编排与 UI 组件禁止出现平台二元分支或裸序列号前缀匹配。
4. **显式平台门控**：禁止依赖序列号字符白名单（如 `/` 不在白名单里）“碰巧拦截”非目标平台；所有平台专属命令必须通过显式门控函数并返回结构化 `ERR_CODE:`。
5. **文档与实现同批同步**：每批涉及命令数量、权限语义、目录结构或平台行为变化时，在同一批次内同步更新 `AGENTS.md`、`README.md`、`README.zh-CN.md` 与 `docs/agent/*.md`。

---

## 二、现状诊断与痛点全景表

### 2.1 P0 / P1 真实缺陷与竞态

| 编号 | 级别 | 位置 | 问题描述 | 影响 |
| :--- | :--- | :--- | :--- | :--- |
| D-1 | **P0** | `src/hooks/useDeviceEvents.ts:59, 85-92`、`src-tauri/src/session/device.rs:236-239` | `iosSupported` 乐观初始化为 `true`，首帧无条件调用 `setIosDdiDir(null)`，无管理员权限 Windows 立即收到 `ERR_CODE:IOS_WINDOWS_ADMIN_REQUIRED` 并弹出 4 秒报错 Toast。 | 每次冷启动必弹错误提示；伴随空态文案、监听注册与设置页 iOS 区块闪烁。 |
| D-2 | **P0** | `src-tauri/src/ios/stream.rs:264-281` | 后台刷新 `IosAppIndex` 回填 `item.package_name` 时未累加 `pkg.len()` 到 `guard.total_bytes`，也未重新校验 `max_bytes` 触发头部淘汰。 | 破坏 `rust-invariants.md` 内存上界不变量；后续淘汰扣减更大字节数导致 `total_bytes` 负向漂移归零。 |
| D-3 | **P1** | `src-tauri/src/ios/tunnel.rs:1244-1607, 1857-1865` | `take_ios_screenshot`、`pull_ios_clipboard`、`push_ios_clipboard` 直接建 `CoreDeviceProxy` 隧道，未与 `spawn_ios_stdio_pump` 协调，也无 per-device `tunnel_lock`。 | 重启应用挂起 `stdio` 后截屏/同步剪贴板，或并发控制操作，易互顶报错 `ERR_CODE:IOS_TUNNEL_UNAVAILABLE`。 |
| D-4 | **P1** | `src/components/AppModals.tsx:261-271`、`src/components/modals/GuideModal.tsx:426-481`、`src/i18n.ts:408-409, 2247-2248`、`README.md:56`、`README.zh-CN.md:56` | `GuideModal` 未接收 `iosSupported`（无管理员权限 Windows 仍展示 iOS 卡片且跳转设置页为空）；多处文案仍声称「免提权 / requires no admin elevation」。 | 与后端权限门控直接矛盾，误导用户。 |
| D-5 | **P1** | `src-tauri/src/session/device.rs:371-405` | `restart_device_stream` 未前置校验 `ensure_allowed()` 即销毁旧流并清空 `pane_caches`，直到末尾调 `ensure_stream_started` 才返回禁用/受限错误。 | 受限或停用状态下触发重启会破坏窗格状态。 |
| D-6 | **P1** | `src/hooks/useDeviceEvents.ts:112, 421, 445` | `setAdbPath` 回调、`handleRefreshDevices`、`handleSelectWifiDevice` 三处拉取设备后直接 `setDevices(list)`，未按 `!iosEnabled \|\| !iosSupported` 过滤 `isLiveIosSerial`。 | 停用/受限并发窗口期可能闪现失效 iOS 设备。 |
| D-7 | **P1** | `src/hooks/useDeviceExplorer.ts:949`、`src/types.ts:117-119` | `isIosDeviceInfo(d)` 未排除 `isOfflineFile`，文件浏览器过滤在线设备仅靠后端 `state: "offline_file"` 侥幸兜底。 | 一旦状态字段变化会误把离线 iOS 文件纳入在线浏览器列表。 |
| D-8 | **P1** | `src/utils/diagnostics.ts:127-130`、`src/App.tsx:964, 1006`、`src/utils/configBackup.ts:224-226` | 诊断包 `ios.enabled` 上报原始 `settings.iosEnabled` 而非实际生效的 `iosEffectiveEnabled`；配置导入直接透传 `iosEnabled` 在受限 Windows 上无提示。 | 排障信息失真。 |

### 2.2 多态设计与扩展性痛点

| 编号 | 层级 | 位置 | 问题描述 |
| :--- | :--- | :--- | :--- |
| A-1 | 后端 | `src-tauri/src/session/driver.rs:166-227` | **伪多态（违背 LSP）**：`AndroidDeviceDriver` 的 7 个 `fs_*` 方法全部返回 `Err("Use Android filesystem command path with run_as_pkg")`，导致 `device_explorer/{list_preview,mutation,transfer}.rs` 全部写 `if let PlatformDriver::Ios(d)` 绕过 trait。 |
| A-2 | 后端 | `src-tauri/src/session/{actions,clipboard,device,media}.rs` | `PlatformDriver` 未自身实现 `DevicePlatformDriver` 委托，调用方每次重复手写 `match drv { Android(d) => ..., Ios(d) => ... }`。 |
| A-3 | 后端 | `src-tauri/src/session/{stream,device,io}.rs`、`src-tauri/src/logcat_io.rs` | 除 `driver.rs` 外仍有 **9 个文件、25+ 处**硬编码 Android/iOS 二元分支：日志流生命周期（`ensure_stream_started`、`set_adb_path`、`set_ios_enabled`、`restart_device_stream`、`clear_stream_buffer`）、离线导入与崩溃检测。 |
| A-4 | 后端 | `src-tauri/src/session/driver.rs:400-420` | `discover_live_devices` 返回硬编码二元组 `(Option<Result<Vec<DeviceInfo>, String>>, IosListResult)`，强耦合 `device.rs`、`stream.rs`、`io.rs` 三处解包。 |
| A-5 | 后端 | `adb_tools.rs`、`storage_inspector.rs`、`scrcpy.rs`、`bugreport.rs`、`media.rs`、`device.rs` | Android 专属命令仅调用 `is_valid_serial`，依赖 `/` 不在白名单里**碰巧挡住** `ios://`；未来若接入不含 `/` 的前缀（如 `hdc:xxx`）会被直接拼入 `adb -s`。 |
| A-6 | 后端 | `src-tauri/src/models.rs:196, 278` | `DeviceInfo.android_version` 混存 iOS 版本；`DeviceCapabilities::ios_phase1()` 沿用过期阶段名且缺 `device_explorer`/`device_pair`/`bugreport`/`network_proxy` 能力位。 |
| A-7 | 前端 | `src/types.ts:51-138` vs `src/utils/devicePlatform.ts:10-113` | **双套重叠抽象并存**；`isAndroidToolEligible` 与 `isOnlineAndroidDevice` 完全等价且前者与 `isOfflineSerial`、`resolveDevicePlatform`、`DevicePlatformKind`、`DevicePlatformAdapter` 在业务代码中 **0 调用**。 |
| A-8 | 前端 | `src/App.tsx`（8 处）、`DeviceExplorerDock.tsx:73`、`DeviceSelector.tsx:252-304`、`LogViewport.tsx:1205`、`LogContextMenu.tsx:263-273`、`AdbExplorerSection.tsx:170-180, 519-560`、`LogcatPane.tsx`、`usePaneStreamSync.ts` | 大量裸 `ios://` / `offline://` 前缀匹配与 `isIos ? A : B` 二元分支外泄；存储能力在 `DeviceCapabilities` / `supportsStorageKind` / `App.tsx` 拉取逻辑三层割裂。 |
| A-9 | 前端 | `src/utils/querySyntax.ts:750-762`、`src/utils/diagnostics.ts:137-140` | 切换设备查询调整写死 `{ prevIsIos, nextIsIos }`；诊断包写死 `platform: isIos ? "ios" : "android"`。 |

### 2.3 三端宿主机 OS（macOS / Windows / Linux）支持缺口

| 平台 | 位置 | 问题描述 |
| :--- | :--- | :--- |
| **Windows** | `src-tauri/src/ios/mod.rs:132-149` | 仅凭 `elev_type == TokenElevationTypeLimited` 返回 `true`，会误放行 `Power Users` / `Backup Operators` / `Network Configuration Operators` 等非 `Administrators` 分裂令牌组。 |
| **Windows** | `src-tauri/src/ios/tunnel.rs:482-488` | 过滤全部 `FILE_ATTRIBUTE_REPARSE_POINT (0x0400)` 会误杀 OneDrive Files On-Demand 同步目录（如 `Desktop`/`Documents`）。 |
| **Windows** | `src-tauri/src/ios/explorer.rs:789-858` | 递归拉取深达 32 层沙盒目录时未防护 260 字符 `MAX_PATH` 限制。 |
| **Windows** | `src-tauri/Cargo.toml:77` | `Win32_System_Memory` 为多余未用 feature（`LocalFree` 已在 `Win32_Foundation`）。 |
| **macOS** | `src-tauri/src/ios/tunnel.rs:1344-1355` | macOS 14+ 下 Xcode/Finder/`devicectl` 触发 `remoted` 抢占 USB CoreDevice 通道时，直接透传底层错误，无退避重试与针对性引导。 |
| **macOS** | `src-tauri/src/ios/tunnel.rs:437-449` | DDI 扫描未覆盖 `~/Library/Developer/DeveloperDiskImages`、`Xcode.app/Contents/Resources/CoreDeviceDDI` 与 `xcode-select -p` 路径。 |
| **Linux** | `src/utils/platform.ts:1-17` | 缺少显式 `IS_LINUX` 常量，业务代码只能靠 `!IS_MAC && !IS_WINDOWS` 反推。 |
| **Linux** | `src-tauri/src/ios/mod.rs:78-80, 640-665`、`src-tauri/tauri.linux.conf.json:10` | `usbmuxd` 默认硬编码 `/var/run/usbmuxd` 缺少 `/run/usbmuxd` 回退；探测失败未区分服务未启动与 `udev`/`plugdev` 权限不足；`deb.recommends` 未列 `usbmuxd`。 |
| **Linux** | `src-tauri/src/ios/tunnel.rs:451-467`、`src/i18n.ts:412-413, 1088`、`GuideModal.tsx:442` | DDI 搜索未探测 `$XDG_DATA_HOME/logcat-studio/ios-ddi`（便携模式关键）；DDI/连接服务/配对文案仅覆盖 macOS 与 Windows。 |
| **跨 OS** | `src/components/modals/SettingsModal.tsx:168` | 外观分区搜索词未按 OS 裁剪，Linux 搜 `tray/托盘`、Windows 搜 `dock/menubar` 会空命中。 |

### 2.4 代码规范、体量与文档维护债

- **超大单文件膨胀**：
  - 后端：`src-tauri/src/ios/tunnel.rs`（2,377 行）、`ios/mod.rs`（1,278 行）、`ios/explorer.rs`（1,223 行）、`proxy/server.rs`（2,757 行）、`session/adb_tools.rs`（2,609 行）。
  - 前端：`ApkInspectorApp.tsx`（3,108 行）、`NetworkProxyApp.tsx`（2,388 行）、`App.tsx`（2,387 行）、`LogViewport.tsx`（2,030 行）、`types.ts`（1,784 行）、`LogcatPane.tsx`（1,762 行）。
- **错误契约混用**：`session/tools.rs:97` 返回无前缀 `"NO_MAPPING"`；`ios/{mod,explorer,tunnel}.rs` 部分超时/断连错误为裸英文串，未能统一走前端 `ERR_CODE:` 国际化映射。
- **文档与实现脱节**：
  - 命令数：实际 `lib.rs` 注册 **157 个命令**（22 个事件），而 `AGENTS.md:14` 写 154、`README*.md:153` 写 151。
  - `README*.md:54-56`、`docs/agent/rust-invariants.md:12-14` 未更新 Windows 管理员权限限制、`AppState` 第 5 字段 `ios` 与目录树中的 `ios/`、`xlog_vault.rs`。

---

## 三、目标架构蓝图

```mermaid
flowchart TD
    subgraph UI["1 套统一 UI（React 19）"]
        Pane["LogcatPane / LogViewport / DeviceSelector"]
        Explorer["AdbExplorerSection / DeviceExplorerDock"]
        Modals["SettingsModal / GuideModal / Tool Windows"]
    end

    subgraph FE_ABS["前端双轴策略层"]
        DevReg["DevicePlatformRegistry\n(src/utils/devicePlatform.ts)"]
        HostFE["HostOsAdapter\n(src/utils/hostPlatform.ts)"]
        IPC["单一 IPC 契约\n(src/api/*.ts)"]
    end

    subgraph BE_ABS["后端双轴抽象层（Rust）"]
        HostBE["HostPlatform 模块\n(src-tauri/src/host/{mod,macos,windows,linux}.rs)"]
        DevCore["DeviceDriverRegistry\n(PlatformDriver / StreamDriver / Discovery)"]
    end

    subgraph DRIVERS["具体设备驱动（可插拔扩展）"]
        Android["AndroidDeviceDriver (ADB)"]
        Ios["IosDeviceDriver (idevice + per-device tunnel_lock)"]
        Harmony["HarmonyDeviceDriver (未来: hdc / hilog)"]
        Offline["OfflineSession (只读文件流)"]
    end

    UI --> DevReg
    UI --> HostFE
    UI --> IPC
    DevReg --> IPC
    HostFE --> IPC
    IPC --> DevCore
    IPC --> HostBE
    DevCore --> Android
    DevCore --> Ios
    DevCore -. "未来零侵入接入" .-> Harmony
    DevCore --> Offline
    Ios --> HostBE
    Android --> HostBE
```

### 3.1 后端核心契约草案

#### A. 宿主机 OS 抽象层：`src-tauri/src/host/mod.rs`

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HostOs {
    Macos,
    Windows,
    Linux,
    // 未来扩展：FreeBsd / Remote 等
}

/// 通过 `get_host_capabilities` 命令一次性下发前端的宿主机能力快照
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

/// 按目标 OS 分文件实现的底层能力函数契约（`host/{macos,windows,linux}.rs`）
/// - `is_ios_platform_allowed() -> bool`（Windows 精确核验 `TokenGroups` + `SE_GROUP_USE_FOR_DENY_ONLY`）
/// - `is_symlink_or_junction(meta: &std::fs::Metadata) -> bool`（Windows 仅拦截 MOUNT_POINT/SYMLINK，放行 OneDrive Cloud Files）
/// - `check_local_path_length(path: &Path) -> Result<(), String>`（Windows 防护 `MAX_PATH` 或按需转换 `\\?\`）
/// - `default_ios_ddi_search_roots() -> Vec<PathBuf>`（macOS 含 `xcode-select -p`；Linux 含 `$XDG_DATA_HOME`）
/// - `probe_usbmuxd_endpoints() -> Vec<UsbmuxdEndpoint>`（Linux 支持 `/var/run/usbmuxd` -> `/run/usbmuxd` 回退）
/// - `classify_usbmuxd_error(err: &std::io::Error) -> &'static str`（区分未安装/未启动/权限不足）
```

#### B. 设备多态内核：`src-tauri/src/session/driver.rs`

```rust
/// 统一文件系统调用选项，消除 Android `run_as_pkg` 旁路
pub(crate) struct FsOptions<'a> {
    pub run_as_pkg: Option<&'a str>,
}

/// 跨平台在线设备驱动契约（所有方法均为真实实现，零死桩）
pub(crate) trait DevicePlatformDriver {
    async fn take_screenshot(&self, state: &AppState, id: &str) -> Result<String, String>;
    async fn pull_clipboard_text(&self, state: &AppState, id: &str) -> Result<String, String>;
    async fn push_clipboard_text(&self, state: &AppState, id: &str, text: &str) -> Result<String, String>;
    async fn process_debug_action(&self, app: AppHandle, state: &AppState, serial: &str, id: &str, action: &str, pkg: Option<&str>) -> Result<String, String>;
    async fn get_installed_packages(&self, state: &AppState, id: &str) -> Result<Vec<String>, String>;
    async fn fs_list(&self, state: &AppState, id: &str, path: &str, opts: FsOptions<'_>) -> Result<Vec<DeviceFileEntry>, String>;
    async fn fs_read_preview(&self, state: &AppState, id: &str, path: &str, limit: usize, opts: FsOptions<'_>) -> Result<DeviceFilePreview, String>;
    async fn fs_mkdir(&self, state: &AppState, id: &str, remote_path: &str, opts: FsOptions<'_>) -> Result<(), String>;
    async fn fs_rename(&self, state: &AppState, id: &str, from: &str, to: &str, opts: FsOptions<'_>) -> Result<(), String>;
    async fn fs_delete(&self, state: &AppState, id: &str, remote_path: &str, is_dir: bool, opts: FsOptions<'_>) -> Result<(), String>;
    async fn fs_pull(&self, state: &AppState, id: &str, remote_path: &str, local_path: Option<String>, is_dir: bool, opts: FsOptions<'_>) -> Result<String, String>;
    async fn fs_push(&self, state: &AppState, id: &str, local_path: &str, remote_dir: &str, opts: FsOptions<'_>) -> Result<String, String>;
}

/// 流生命周期契约：收敛 `session/stream.rs` 与 `session/device.rs` 的硬编码分支
pub(crate) trait StreamDriver {
    fn stream_key(&self, serial: &str, buffers: &[String]) -> Result<String, String>;
    fn is_stream_key_of_platform(stream_key: &str) -> bool;
    async fn clear_device_buffer(&self, state: &AppState, id: &str) -> Result<(), String>;
    async fn spawn_reader(&self, app: AppHandle, state: &AppState, serial: &str, id: &str, stream_key: &str, store: Arc<Mutex<StreamStore>>, cancel_rx: watch::Receiver<bool>) -> Result<JoinHandle<()>, String>;
}

/// 静态多态枚举直接 `impl DevicePlatformDriver for PlatformDriver` 与 `impl StreamDriver for PlatformDriver`
/// 并提供显式门控方法：
impl PlatformDriver {
    pub(crate) fn resolve(state: &AppState, serial: &str) -> Result<(Self, String), String>;
    pub(crate) fn require_android(state: &AppState, serial: &str) -> Result<String, String>;
}

/// 可扩展设备发现快照，取代 `(Option<Result<Vec<DeviceInfo>, String>>, IosListResult)` 二元组
pub(crate) enum PlatformDiscoveryResult {
    Ok(Vec<DeviceInfo>),
    Unavailable,
    TransientError,
}

pub(crate) struct DeviceDiscoverySnapshot {
    pub by_platform: HashMap<DevicePlatform, PlatformDiscoveryResult>,
}
```

#### C. 模型演进：`src-tauri/src/models.rs`

- `DeviceCapabilities::ios_phase1()` 重命名为 `DeviceCapabilities::ios_online()`；
- 新增声明式能力位：`device_explorer`、`device_pair`、`bugreport`、`network_proxy`、`supported_process_actions: Vec<String>`、`supported_storage_kinds: Vec<String>`（`#[serde(default)]` 保证向后兼容）；
- `DeviceInfo` 新增 `os_version` 或保留 `#[serde(alias = "androidVersion")]` 分步过渡，彻底消除“iOS 版本写在 `androidVersion` 里”的语义债。

### 3.2 前端核心契约草案

#### A. 宿主机 OS 抽象层：`src/utils/hostPlatform.ts`

```ts
export type HostOs = "macos" | "windows" | "linux";

export const HOST_OS: HostOs;
export const IS_MAC: boolean;
export const IS_WINDOWS: boolean;
export const IS_LINUX: boolean;
export const MOD_KEY_LABEL: string;

export interface HostOsAdapter {
  readonly os: HostOs;
  readonly supportsTray: boolean;
  readonly supportsHideDock: boolean;
  getAppearanceSearchKeywords(): string;
  getIosUnavailableMessage(t: I18nMessages): string;
  getIosDdiHint(t: I18nMessages): string;
}
```

#### B. 唯一设备平台策略注册表：`src/utils/devicePlatform.ts`

合并原 `src/types.ts` 中的 `DeviceCapabilities` 兜底表、`isIosDeviceInfo`、`isOnlineAndroidDevice` 与 `src/utils/devicePlatform.ts` 为**唯一真相源**：

```ts
export type DevicePlatformKind = "android" | "ios" | "offline"; // 未来可扩展 "harmony"

export interface ExplorerPlatformPolicy {
  protectedPaths: (path: string) => boolean;
  noCreateDirPaths: (path: string) => boolean;
  quickShortcuts: Array<{ labelKey: string; path: string }>;
  supportsJumpForeground: boolean;
  supportsRunAsPackage: boolean;
}

export interface DevicePlatformDescriptor {
  readonly kind: DevicePlatformKind;
  readonly badgeLabel?: string;
  readonly defaultCaps: DeviceCapabilities;
  matchesSerial(serial: string): boolean;
  pidColumnWidth(showTid: boolean): number;
  streamBuffersKey(settingsBuffers: string[]): string;
  supportsStorageKind(storageKind: StorageKind): boolean;
  storageOpenMode: "direct" | "pull_with_sidecars" | "none";
  explorer: ExplorerPlatformPolicy;
  processActions: Array<"force_stop" | "restart" | "clear_data" | "clear_data_restart" | "grant_permissions" | "revoke_permissions" | "revoke_permissions_restart">;
  formatTriggerTitle(device: DeviceInfo, t: I18nMessages): string;
  formatSubtitle(device: DeviceInfo): string;
  formatUnauthorizedStateLabel(t: I18nMessages): string;
  adjustQueryOnEnter?(query: string): string | undefined;
  adjustQueryOnLeave?(query: string): string | undefined;
}
```

- 提供 `registerDevicePlatform(desc)`、`getDevicePlatformDescriptor(device, serial)`、`isOnlinePlatformDevice(device, kind)`、`isAndroidToolEligible(device)`。
- `querySyntax.ts` 中的 `adjustQueryForDeviceSwitch` 不再接收 `{ prevIsIos, nextIsIos }`，改为接收 `prevDesc` / `nextDesc` 并调用其 `adjustQueryOnLeave` / `adjustQueryOnEnter`。

---

## 四、分批次执行计划（Batch 1 ～ Batch 6）

> 执行原则：每批**独立可编译、可验证、可独立回滚/提交**；批内严格遵循 `AGENTS.md` 完成定义（前端 `version:check + lint + test + build`；后端 `fmt:check + cargo test + clippy -D warnings`）。

### Batch 1：P0/P1 紧急缺陷止血与文档对齐

- **状态**：`[x] 已完成`
- **风险与规模**：低风险，小范围精确修复，可立即执行
- **修复内容**：
  1. **`src/hooks/useDeviceEvents.ts`**：
     - `iosSupported` 改为三态 `boolean | null`（初始 `null`）；`iosEffectiveEnabled = iosSupported === true && settings.iosEnabled`；
     - `setIosDdiDir` 仅在 `iosSupported === true` 时触发，消除非管理员 Windows 冷启动必弹 Toast 与闪现；
     - `getIosBackendStatus()` 异常分支也收敛 `iosSupported` 状态；
     - 补齐 `setAdbPath` 回调、`handleRefreshDevices`、`handleSelectWifiDevice` 三处设备列表的 `isLiveIosSerial` 过滤。
  2. **`src/App.tsx` / `src/components/AppModals.tsx` / `src/components/modals/GuideModal.tsx`**：
     - 透传 `iosSupported` 给 `GuideModal`，在 `iosSupported === false` 时隐藏 iOS 连接卡片与搜索关键词；
     - `diagnosticsCtxRef` 上报实际生效的 `iosEffectiveEnabled`；
     - 配置导入（`configBackup.ts`）保持安全透传，但在受限 Windows 提示/忽略失效开关。
  3. **`src/types.ts`**：`isIosDeviceInfo(device)` 显式增加 `!device.isOfflineFile`。
  4. **`src-tauri/src/ios/stream.rs`**：后台回填 `package_name` 时记录变更前后 `approx_bytes()` 差值累加至 `guard.total_bytes`，循环后执行 `while guard.total_bytes > guard.max_bytes && guard.entries.len() > 1 { pop_front }`。
  5. **`src-tauri/src/session/device.rs`**：`restart_device_stream` 入口前置调用 `PlatformDriver::resolve(&state, &serial)?`，杜绝未授权/禁用态先销毁旧流与 `pane_caches`。
  6. **`src-tauri/Cargo.toml`**：移除未使用的 `Win32_System_Memory` feature。
  7. **文案与文档对齐**：
     - 修正 `src/i18n.ts`（`iosBackendUnavailableWin`）、`GuideModal.tsx`、`README.md`、`README.zh-CN.md` 中矛盾的「免提权 / requires no admin elevation」表述，准确说明「Windows 需管理员账户（普通双击或提权均可），无管理员权限的标准账户自动禁用 iOS」；
     - 同步 `AGENTS.md`（157 命令 / 22 事件）、`README*.md`（157 命令 + 目录树补 `ios/` 与 `xlog_vault.rs`）、`docs/agent/rust-invariants.md`（`AppState` 第 5 字段 `ios` 与 `IosDeviceCache` 锁清单）。
- **验收标准**：
  - 无管理员权限 Windows 模拟（`supported: false`）冷启动零 Toast、零 iOS 闪烁、`GuideModal` 无 iOS 卡片。
  - `ios/stream.rs` 新增单测验证回填 `package_name` 后 `total_bytes` 与实际条目字节总和精确一致且触发 `max_bytes` 淘汰。
  - 前端 + 后端全量校验全绿。

### Batch 2：宿主机 OS 抽象层（`host/` + `hostPlatform.ts`）与三端补强

- **状态**：`[x] 已完成`
- **依赖**：Batch 1 完成
- **核心改动**：
  1. **新增 `src-tauri/src/host/{mod,macos,windows,linux}.rs`**：
     - 暴露 `HostOs`、`HostCapabilities` 与 Tauri 命令 `get_host_capabilities`（同步更新 `lib.rs`、`src/api/device.ts`、`src/api/tauri.ts`）。
     - **Windows (`host/windows.rs`)**：
       - 在 `CheckTokenMembership` 返回 false 且 `elev_type == TokenElevationTypeLimited` 时，进一步查询 `TokenGroups` 核验是否存在带 `SE_GROUP_USE_FOR_DENY_ONLY` 的 `BUILTIN\Administrators` SID（或核验 `TokenLinkedToken`），消除非管理员高权组误放行；
       - Reparse Point 检测读取 `FILE_ATTRIBUTE_TAG_INFO` / `reparse_tag`，仅拦截 `IO_REPARSE_TAG_MOUNT_POINT`（Junction）与 `IO_REPARSE_TAG_SYMLINK`，放行 OneDrive Files On-Demand 同步目录；
       - 为 `ios_fs_pull` 补充 `MAX_PATH` 边界校验或安全长路径处理。
     - **macOS (`host/macos.rs`)**：
       - DDI 探测新增 `~/Library/Developer/DeveloperDiskImages`、`Xcode.app/Contents/Resources/CoreDeviceDDI` 及 `xcode-select -p` 动态定位；
       - CoreDevice 握手失败时识别典型 `remoted` 抢占错误，执行短退避重试 1 次并附带排障提示。
     - **Linux (`host/linux.rs`)**：
       - `usbmuxd` 端点探测支持 `/var/run/usbmuxd` → `/run/usbmuxd` 自动回退；
       - `classify_usbmuxd_error` 区分“未安装/未启动 `usbmuxd` 服务”与“`udev` / `plugdev` 权限不足”；
       - DDI 探测增加 `$XDG_DATA_HOME/logcat-studio/ios-ddi` 与 `$XDG_DATA_HOME/pymobiledevice3`（兼容便携模式）；
       - `src-tauri/tauri.linux.conf.json` 的 `deb.recommends` 补充 `usbmuxd`。
  2. **新增 `src/utils/hostPlatform.ts`**（兼容导出并逐步替代 `src/utils/platform.ts`）：
     - 显式导出 `HOST_OS`、`IS_MAC`、`IS_WINDOWS`、`IS_LINUX`、`MOD_KEY_LABEL` 与 `HostOsAdapter`；
     - `SettingsModal.tsx` 外观搜索关键词按 `HostOsAdapter` 动态裁剪（Linux 不含 `tray/托盘`，Windows 不含 `dock/menubar`）；
     - `src/i18n.ts` 与 `GuideModal.tsx` 补齐 Linux 下的 `usbmuxd`/`idevicepair` 与 DDI 目录提示（修正 `errIosDdiRequired` 中把 `~/.logcat-studio/ios-ddi` 误写在 `on Windows` 括号内的问题）。
- **验收标准**：
  - `get_host_capabilities` 单测与 `hostPlatform.ts` 三端模拟单测通过。
  - macOS / Windows / Linux 各自关键路径逻辑均有清晰单一归属，无散落的 `#[cfg(target_os = ...)]` 重复实现。
  - 前端 + 后端全量校验全绿。

### Batch 3：后端设备内核真多态重构 + `CoreDeviceProxy` 隧道并发治理

- **状态**：`[x] 已完成`
- **依赖**：Batch 2 完成
- **核心改动**：
  1. **`src-tauri/src/session/driver.rs`**：
     - 直接 `impl DevicePlatformDriver for PlatformDriver` 与 `impl StreamDriver for PlatformDriver`，消除调用方全部 `match drv { Android(d) => ..., Ios(d) => ... }`；
     - 为全部 7 个 `fs_*` 方法引入 `FsOptions<'a> { run_as_pkg: Option<&'a str> }`，将 Android `device_explorer/{list_preview,mutation,transfer}.rs` 实现真正迁入 `AndroidDeviceDriver`，彻底删除 7 处死桩与 `if let PlatformDriver::Ios` 分支；
     - 新增 `PlatformDriver::require_android(state, &serial)`，替换 `adb_tools.rs`、`storage_inspector.rs`、`scrcpy.rs`、`bugreport.rs`、`media.rs:start_screen_record`、`device.rs:get_foreground_package/switch_usb_to_wifi` 中的裸 `is_valid_serial`（返回结构化 `ERR_CODE:PLATFORM_ACTION_UNSUPPORTED`）；
     - 将 `discover_live_devices` 返回类型升级为 `DeviceDiscoverySnapshot`（`HashMap<DevicePlatform, PlatformDiscoveryResult>`），重构 `session/device.rs`、`session/stream.rs:start_device_watcher`、`session/io.rs:list_connected_devices_inner`；
     - 新增 `StreamDriver` 收敛 `ensure_stream_started`、`set_adb_path`、`set_ios_enabled`、`restart_device_stream`、`clear_stream_buffer` 中全部 `live:ios://` 与 `is_ios_serial` 硬编码。
  2. **`src-tauri/src/ios/mod.rs` & `tunnel.rs`**：
     - 在 `IosDeviceCache` 新增 per-device `tunnel_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>`（在 `clear_all`/`retain_devices` 中按 `Arc::strong_count <= 1` 安全回收）；
     - `take_ios_screenshot`、`pull_ios_clipboard`、`push_ios_clipboard` 与 `ios_process_debug_action` 统一经 per-device `tunnel_lock` 协调与 `stdio_pump` 的生命周期，杜绝双 `CoreDeviceProxy` 互顶冲突。
  3. **`src-tauri/src/models.rs`**：
     - `DeviceCapabilities::ios_phase1()` → `ios_online()`，补齐 `device_explorer`、`device_pair`、`bugreport`、`network_proxy`、`supported_process_actions`、`supported_storage_kinds`；
     - `DeviceInfo` 规划平滑过渡字段（`os_version` + `#[serde(alias = "androidVersion")]`），同步更新 `logcat_io.rs` 与前端类型。
- **验收标准**：
  - `grep` 核验 `src-tauri/src/session/`（除 `driver.rs` 外）零 `strip_ios_udid` / `ios://` / `if let PlatformDriver::Ios` 分支。
  - 新增单测覆盖 `PlatformDriver::require_android` 拦截非 Android 设备（含模拟不含 `/` 的 `hdc:xxx` 序列号）与 `DeviceDiscoverySnapshot` 瞬态错误保留逻辑。
  - 前端 + 后端全量校验全绿。

### Batch 4：前端单一多态策略层收敛（零 `if isIos` 泄漏）

- **状态**：`[x] 已完成`
- **依赖**：Batch 3 完成
- **核心改动**：
  1. **合并双套抽象**：将 `src/types.ts` 中 `DEFAULT_*_CAPS`、`resolveDeviceCapabilities`、`isIosDeviceInfo`、`isOnlineAndroidDevice` 整合进 `src/utils/devicePlatform.ts` 的 `DevicePlatformRegistry`（保留必要的类型 re-export，删除无引用的 `isAndroidToolEligible` 等死代码或统一改调注册表函数）。
  2. **收敛全部散落分支**：
     - `src/App.tsx`：消除 8 处 `s && !s.startsWith("offline://") && !s.startsWith("ios://")`，统一使用适配器辅助函数 `getActiveAndroidSerial`；iOS SQLite 伴随 `-wal`/`-journal` 拉取逻辑收敛为策略驱动（`storageOpenMode === "pull_with_sidecars"`）。
     - `src/components/DeviceExplorerDock.tsx`：复用 `getDevicePlatformDescriptor(d).formatTriggerTitle(d, t)`。
     - `src/components/DeviceSelector.tsx`：复用 `formatSubtitle`、`badgeLabel`、`formatUnauthorizedStateLabel`。
     - `src/components/LogViewport.tsx`：传入 `device?: DeviceInfo` 或 `platformKind` 替代现场构造伪对象 `{ platform: "ios", serial, isOfflineFile }`。
     - `src/components/LogContextMenu.tsx`：按 `descriptor.processActions` 驱动菜单渲染，去除 `isIosDevice` 硬编码裁剪。
     - `src/components/modals/adb/AdbExplorerSection.tsx`：保护路径、禁建目录、快捷跳转芯片、`supportsJumpForeground`、`supportsRunAsPackage` 全部由 `descriptor.explorer` 驱动。
     - `src/hooks/usePaneStreamSync.ts`：使用 `descriptor.streamBuffersKey` 与 `descriptor.matchesSerial` 替代硬编码 `"os_log"` 与 `"live:ios://"`。
     - `src/components/storage/StorageInspectorApp.tsx` & `AdbToolsApp.tsx` & `useToolWindowDevices.ts`：统一复用注册表判定。
  3. **消除二元工具函数**：
     - `src/utils/querySyntax.ts`：`adjustQueryForDeviceSwitch` 改为基于 `DevicePlatformDescriptor.adjustQueryOnLeave` / `adjustQueryOnEnter`；
     - `src/utils/diagnostics.ts`：直接使用 `device.platform` 序列化，去除 `isIos ? "ios" : "android"`。
- **验收标准**：
  - `src/components/` 与 `src/App.tsx` 零裸 `startsWith("ios://")` 与 `platform === "ios"` 字符串判断。
  - `devicePlatform.test.ts`、`querySyntax.test.ts`、`diagnostics.test.ts` 全部通过并覆盖多平台策略切换。
  - 前端 + 后端全量校验全绿。

### Batch 5：后端超大模块拆分与统一 `ERR_CODE:` 错误契约

- **状态**：`[x] 已完成`
- **依赖**：Batch 3 完成（可与 Batch 4 解耦并行推进，推荐串行以降低 diff 冲突）
- **核心改动**：
  1. **拆分 `src-tauri/src/ios/tunnel.rs`（2,377 行）**：
     - `src-tauri/src/ios/ddi.rs`：Personalized/Legacy DDI 扫描、清单解析、Bounded 读盘与挂载；
     - `src-tauri/src/ios/rsd.rs`：`CoreDeviceProxy` / RSD 会话建立、per-device `tunnel_lock` 协调与 macOS `remoted` 退避；
     - `src-tauri/src/ios/control.rs`：截屏、双向剪贴板、强停/重启应用；
     - `src-tauri/src/ios/stdio.rs`：`OpenStdioSocketClient` 泵、UTF-8 尾部安全裁剪、Swift `Fatal error:` 崩溃检测；
     - `src-tauri/src/ios/tunnel.rs` 退化为精简门面重导出，保持外部调用路径兼容。
  2. **精简 `src-tauri/src/ios/mod.rs`**：将设备机型映射表（如 `model_name_for_product_type`）或缓存结构体视需要抽离至独立子模块 `ios/cache.rs` / `ios/models.rs`。
  3. **统一 `ERR_CODE:` 错误契约**：
     - `session/tools.rs:97`：`"NO_MAPPING"` → 核查前后端匹配后规范为 `ERR_CODE:NO_MAPPING`（保留兼容解析）；
     - `ios/{mod,explorer,ddi,rsd,control,stdio}.rs` 剩余裸英文超时/断连错误统一映射为 `ERR_CODE:` 常量并在 `src/utils/errorMessages.ts` + `src/i18n.ts`（en & zh）补齐对应翻译与单测。
- **验收标准**：
  - `ios/` 目录单文件均控制在职责清晰、约 ≤ 800–1,000 行内。
  - 所有用户可见后端错误均可通过 `formatBackendError` 本地化显示。
  - `cargo test`、`cargo clippy -- -D warnings`、`pnpm test` 全绿。

### Batch 6：前端超大组件减负、架构防退化守卫与扩展指南

- **状态**：`[x] 已完成`
- **依赖**：Batch 4 & Batch 5 完成
- **核心改动**：
  1. **前端超大组件减负（聚焦高收益拆分）**：
     - 从 `src/App.tsx` 抽出 `src/hooks/useToolWindowLaunchers.ts`，统一收敛 5 个独立工具窗口的启动、目标 Android 设备提取、防重入与存储文件拉取编排逻辑。
     - 评估按职责拆分 `src/components/LogcatPane.tsx` 工具栏与状态横幅区，减少单文件耦合。
  2. **新增架构防退化自动测试**：
     - `src/utils/devicePlatform.test.ts` 或 `src/architecture.test.ts` 增加轻量静态断言：
       - `DevicePlatformRegistry` 覆盖全部 `DevicePlatformKind`；
       - `src/components/` 与 `src/App.tsx` 不再新增裸 `startsWith("ios://")` / `platform === "ios"`；
       - `HostOsAdapter` 覆盖全部 `HostOs`。
  3. **产出扩展指南文档**：
     - 在 `docs/agent/extending-platforms.md` 记录：
       - 「如何接入新的设备平台（以 HarmonyOS / `hdc` + `hilog` 为例）」；
       - 「如何接入新的宿主机 OS」。
- **验收标准**：
  - 静态架构守卫测试通过，无回归。
  - `pnpm check` 全量（前后端）通过。

---

## 五、重构完成后的新平台接入最小变更清单

### 场景 1：接入 HarmonyOS（`hdc` + `hilog`）

| 层级 | 仅需改动的位置 | 无需改动的核心模块 |
| :--- | :--- | :--- |
| 后端 | 1. 新增 `src-tauri/src/harmony/`（实现发现、`DevicePlatformDriver`、`StreamDriver`）<br>2. `src-tauri/src/models.rs` 的 `DevicePlatform` 增加 `Harmony`<br>3. `src-tauri/src/session/driver.rs` 注册枚举变体与发现任务 | `session/stream.rs`、`session/device.rs`、`session/actions.rs`、`session/clipboard.rs`、`session/media.rs`、`session/device_explorer/*`（**0 改动**） |
| 前端 | 1. `src/utils/devicePlatform.ts` 注册 `HARMONY_DESCRIPTOR`<br>2. `src/i18n.ts` 补齐 Harmony 文案 | `App.tsx`、`LogcatPane.tsx`、`LogViewport.tsx`、`DeviceSelector.tsx`、`DeviceExplorerDock.tsx`、`LogContextMenu.tsx`、`AdbExplorerSection.tsx`（**0 改动**） |

### 场景 2：扩展新的宿主机操作系统

| 层级 | 仅需改动的位置 | 无需改动的核心模块 |
| :--- | :--- | :--- |
| 后端 | 1. 新增 `src-tauri/src/host/<os>.rs`<br>2. `src-tauri/src/host/mod.rs` 按 `#[cfg(target_os = "...")]` 分派 | `ios/*`、`adb/*`、`session/*`（**0 改动**） |
| 前端 | 1. `src/utils/hostPlatform.ts` 注册新 `HostOsAdapter`<br>2. `src/i18n.ts` 补齐对应提示文案 | `SettingsModal.tsx`、`GuideModal.tsx`、`useDeviceEvents.ts`（**0 改动**） |

---

## 六、批次进度追踪看板

| 批次 | 核心目标 | 风险 | 依赖 | 状态 | 提交哈希 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Batch 1** | P0/P1 紧急缺陷止血、三态 `iosSupported`、内存记账修复与文档对齐 | 低 | — | `[x] 已完成` | `e8ba015` |
| **Batch 2** | 宿主机 OS 抽象层（`host/` + `hostPlatform.ts`）与 macOS/Windows/Linux 补强 | 中 | Batch 1 | `[x] 已完成` | `45a8a2f` |
| **Batch 3** | 后端真多态内核（`FsOptions` + `StreamDriver` + `DiscoverySnapshot`）与隧道锁 | 中高 | Batch 2 | `[x] 已完成` | `bdc94b2` |
| **Batch 4** | 前端单一多态策略层收敛（合并双抽象、零 `if isIos` 外泄） | 中 | Batch 3 | `[x] 已完成` | `e719748` |
| **Batch 5** | 后端 `ios/tunnel.rs` 拆分与统一 `ERR_CODE:` 错误契约 | 中 | Batch 3 | `[x] 已完成` | `13fc57a` |
| **Batch 6** | 前端超大组件减负、架构防退化守卫测试与新平台接入指南 | 低 | Batch 4, 5 | `[x] 已完成` | `243db46` |

### Phase 2：纵深安全加固与超大模块解耦（Batch 7 ～ Batch 10）

| 批次 | 核心目标 | 风险 | 依赖 | 状态 | 提交哈希 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Batch 7** | 加固 `storage_inspector.rs` 元数据校验并收敛 iOS 剩余错误码契约 | 低 | Batch 6 | `[x] 已完成` | `9f94f74` |
| **Batch 8** | 拆分前端基础大文件 `src/i18n.ts` 与 `src/types.ts` | 低 | Batch 7 | `[x] 已完成` | `80e7a98` |
| **Batch 9** | 拆分后端超大模块 `proxy/server.rs`、`session/adb_tools.rs` 与 iOS 单测 | 中 | Batch 7 | `[x] 已完成` | `7dfa01a` |
| **Batch 10** | 拆分 `ApkInspectorApp.tsx` 与 `NetworkProxyApp.tsx` 超大工具窗口 | 中 | Batch 8, 9 | `[x] 已完成` | `d5f497e` |

### Phase 3：剩余长文件深度压缩（Batch 11 ～ Batch 13）

| 批次 | 核心目标 | 风险 | 依赖 | 状态 | 提交哈希 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Batch 11** | 拆分后端三大核心长文件 `models.rs`、`dex_index.rs` 与 `xlog.rs` | 低 | Batch 10 | `[x] 已完成` | `58f12bb` |
| **Batch 12** | 拆分 `lib.rs`（便携/独立窗口模块）与 `session/storage_inspector.rs` | 中 | Batch 11 | `[x] 已完成` | `3c12e23` |
| **Batch 13** | 压缩前端剩余大组件 `LogViewport.tsx`、`App.tsx` 与 `LogcatPane.tsx` | 中 | Batch 11 | `[x] 已完成` | `ecb4453` |

### Phase 4：架构守卫收口、平台模块拆分与前端状态机解耦（Batch 14 ～ Batch 17）

| 批次 | 核心目标 | 风险 | 依赖 | 状态 | 提交哈希 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Batch 14** | 收口架构守卫、`get_host_capabilities`、`utils/platform.ts`、`ERR_CODE:` 契约与文档 | 低 | Batch 13 | `[x] 已完成` | `ffa48b2` |
| **Batch 15** | 按宿主机平台拆分 `tray.rs` 与 `splash.rs` 为目录模块 | 中 | Batch 14 | `[x] 已完成` | `b3bd69e` |
| **Batch 16** | 从 `ApkInspectorApp.tsx` 抽离后台任务与代码导航状态 Hook | 中 | Batch 14 | `[x] 已完成` | `05c0a10` |
| **Batch 17** | 从 `NetworkProxyApp.tsx` 与 `StorageInspectorApp.tsx` 抽离核心领域状态 Hook | 中 | Batch 14 | `[x] 已完成` | `dbaa3a4` |
| **Batch 18** | 修复 Linux `tool_windows` 告警、KV 脏态保存与错误本地化，补齐三端 CI 与契约守卫 | 低 | Batch 17 | `[x] 已完成` | 随本批提交 |

---

*每完成一个批次后：跑通对应 `pnpm check`（或前后端完整验证），经人工检视后按显式路径独立提交，并更新上表状态与 Commit Hash。*
