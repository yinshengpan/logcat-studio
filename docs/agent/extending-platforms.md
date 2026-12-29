# 多平台扩展指南（Device Platform × Host OS 正交双轴）

本指南说明如何在**零侵入核心编排与 UI 组件**的前提下，为 Logcat Studio 接入新的设备平台或宿主机操作系统。

---

## 一、正交双轴架构总览

- **轴 A：设备平台多态内核（Device Platform Axis）**
  - 后端：`src-tauri/src/session/driver.rs`（`DevicePlatformDriver`、`StreamDriver`、`DeviceDiscoverySnapshot`、`PlatformDriver`）
  - 前端：`src/utils/devicePlatform.ts`（唯一真相源 `DEVICE_PLATFORM_REGISTRY` 与 `DevicePlatformDescriptor`）
- **轴 B：宿主机运行平台抽象层（Host OS Axis）**
  - 后端：`src-tauri/src/host/{mod,macos,windows,linux}.rs`（通过 `get_host_capabilities` 下发 `HostCapabilities`）
  - 前端：`src/utils/hostPlatform.ts`（`HOST_OS`、`IS_MAC` / `IS_WINDOWS` / `IS_LINUX` 与 `HostOsAdapter`）

---

## 二、接入新设备平台（以 HarmonyOS `hdc` / `hilog` 为例）

### 后端最小改动清单

1. **新增驱动实现模块**：创建 `src-tauri/src/harmony/`（设备发现、日志流、文件浏览与控制实现）。
2. **扩展平台枚举与能力预设**：在 `src-tauri/src/models/log.rs` 中：
   - 为 `DevicePlatform` 增加 `Harmony`；
   - 为 `DeviceCapabilities` 增加 `harmony_online()` 预设。
3. **注册到多态驱动核心**：仅修改 `src-tauri/src/session/driver.rs`：
   - 新增 `HarmonyDeviceDriver` 并实现 `DevicePlatformDriver` 与 `StreamDriver`（含 `normalize_stream_spec`、`supports_device_buffer_clear`、`clear_device_buffer`、`start_live_stream`）；
   - 在 `PlatformDriver` 枚举、`resolve`、`stream_key_platform` 与 `DeviceDiscoverySnapshot::platform_order` / `discover_live_devices` 中注册新变体；
   - 保持所有 Android 专属命令继续通过 `PlatformDriver::require_android` 显式拦截并返回 `ERR_CODE:PLATFORM_ACTION_UNSUPPORTED`。
4. **无需改动的核心模块**：
   - `session/stream.rs`、`session/actions.rs`、`session/clipboard.rs`、`session/media.rs`、`session/device_explorer/*`。

### 前端最小改动清单

1. **扩展类型**：在 `src/types/log.ts`（经 `src/types.ts` 重导出）中将 `DevicePlatform` 扩展为 `"android" | "ios" | "harmony"`。
2. **注册策略描述符**：在 `src/utils/devicePlatform.ts` 中：
   - 将 `DevicePlatformKind` 扩展为 `"android" | "ios" | "harmony" | "offline"`；
   - 定义并注册 `HARMONY_DESCRIPTOR`（含 `defaultCaps`、`requiresAdb`、`storageOpenMode`、`processActions`、`explorer` 策略、`matchesSerial`、`matchesStreamKey`、`streamBuffersKey`、`pidColumnWidth`、`adjustQueryOnEnter/Leave` 等）。
3. **补齐双语文案**：在 `src/i18n/en.ts` 与 `src/i18n/zh.ts` 同步补充新平台相关提示（由 `src/i18n.test.ts` 校验）。
4. **无需改动的核心组件**：
   - `App.tsx`、`LogcatPane.tsx`、`LogViewport.tsx`、`DeviceSelector.tsx`、`DeviceExplorerDock.tsx`、`LogContextMenu.tsx`、`AdbExplorerSection.tsx`、`usePaneStreamSync.ts`。

### 架构不变量核查

- 运行 `pnpm test` 确保 `src/architecture.test.ts` 通过（强制检查注册表完整性、IPC 边界与零硬编码平台分支外泄）。
- 遵循 `streams -> StreamStore -> PaneCache` 锁序；绝不跨 `.await` 持有 `std::sync::Mutex`。
- 所有用户可见错误通过 `ERR_CODE:<CODE>[|<detail>]` 协议并在 `src/utils/errorMessages.ts` 注册翻译。

---

## 三、接入新宿主机操作系统

### 后端最小改动清单

1. 新增 `src-tauri/src/host/<os>.rs`，实现当前 OS 下的：
   - `is_ios_platform_allowed()` 与 `ios_restricted_reason()`
   - `is_symlink_or_junction()`
   - `check_local_path_length()`
   - `default_ios_ddi_search_roots()`
   - `usbmuxd_addr()` / `format_usbmuxd_probe_error()`
   - `supports_tray()` / `supports_hide_dock()`
2. 在 `src-tauri/src/host/mod.rs` 增加 `#[cfg(target_os = "...")]` 分派，并在 `src-tauri/src/models/log.rs` 的 `HostOs` 增加对应枚举值。

### 前端最小改动清单

1. 在 `src/utils/hostPlatform.ts` 中扩展 `HostOs` 类型与 `HOST_OS_ADAPTERS` 映射（含 `supportsTray`、`supportsHideDock`、`getAppearanceSearchKeywords`、`getIosUnavailableMessage`）。
2. 在 `src/i18n/en.ts` 与 `src/i18n/zh.ts` 同步补齐对应提示文案。
3. 运行 `src/utils/hostPlatform.test.ts` 与 `src/architecture.test.ts` 验证全平台覆盖。
