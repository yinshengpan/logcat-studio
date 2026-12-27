# TODO — 全项目 Review 整改清单

> Review 日期：`2026-12-27`｜基线检查：`pnpm check` 全绿（`version:check`、`lint`、前端 156 项测试、`build`、`fmt:check`、Rust 228 项测试、`clippy --all-targets -- -D warnings` 全部通过）。
> 历史整改记录（v0.7.0 `R1–R17` 与 v0.8.0 `A1–A12`）已完整归档至 [docs/archive/TODO-v0.7-v0.8.md](docs/archive/TODO-v0.7-v0.8.md)。

## P0 / High（编译阻断 · 必现失效 · 安全与并发漏洞）

- [ ] **R1. 修复 Linux 平台必然编译失败**
  - **位置**：`src-tauri/src/session/proxy.rs:625`、`src-tauri/src/tray.rs:252-263`
  - **问题**：`tray::show_main_window_and_focus` 仅在 `#[cfg(any(target_os = "macos", target_os = "windows"))]` 下定义，而 `proxy_jump_to_logcat` 无条件调用，Linux 构建必然触发 `error[E0425]`。
  - **方向**：为 Linux 补充同名实现（或直接像 `filter_package_in_main` 那样对 `main` 窗口执行 `unminimize`/`show`/`set_focus`）。

- [ ] **R2. 修复「保存 `.crt` 证书到本地」100% 运行时失败**
  - **位置**：`src/components/proxy/ProxyCaModal.tsx:354-366`、`src-tauri/src/session/io.rs:253-336`
  - **问题**：`handleSaveCertLocal` 复用通用 `readTextFile` / `writeTextFile`，而后端出于安全收紧强制校验 `.json` 扩展名并执行 `serde_json::from_str`，导出 `.crt`/`.pem` 必然失败。
  - **方向**：新增专用 `proxy_export_ca(dest_path)` 命令，校验 `.crt`/`.pem` 扩展名与非 `-` 前缀后直接从 `ProxyInspectorState` 写入公钥证书 PEM；同步更新 `lib.rs`、`src/api/proxy.ts`、`AGENTS.md`、`README.md` 与 `README.zh-CN.md` 的 IPC 命令计数。

- [ ] **R3. 修复 Android 7+ 证书安装 Intent 回退链失效（未提交改动）**
  - **位置**：`src-tauri/src/proxy/android.rs:338-360`、`src-tauri/src/adb.rs:536-567`
  - **问题**：Android 7+（`shell_v2`）分离 `stdout`/`stderr`，`am start` 失败时将错误写入 `stderr` 且退出码仍为 `0`。`run_adb_capture_timeout` 在成功退出时丢弃 `stderr`，导致 `am_start_succeeded(&out)` 误判成功并跳过后续回退 Intent。
  - **方向**：改用 `run_adb_raw_timeout`，同时校验 `status.success() && am_start_succeeded(&stdout) && am_start_succeeded(&stderr)`。

- [ ] **R4. 修复 `ProxyRulesModal` 分段切换按钮激活态样式被覆盖（未提交改动）**
  - **位置**：`src/styles/proxy.css:949-953` vs `src/styles/proxy.css:1346-1349`
  - **问题**：后声明的 `.proxy-seg-group .proxy-mini-toggle` 与 `.proxy-mini-toggle.is-active` 同为 `(0,2,0)` 优先级，将 Body（编辑/预览）与 Headers（表格/原始文本）的激活态背景与边框覆盖为 `transparent`。
  - **方向**：将 `src/styles/proxy.css:1346` 改为 `.proxy-seg-group .proxy-mini-toggle:not(.is-active)`，或显式补充 `.proxy-seg-group .proxy-mini-toggle.is-active` 激活样式。

- [ ] **R5. 修复 LAN 模式 MITM 代理 SSRF 与自环防护绕过**
  - **位置**：`src-tauri/src/proxy/server.rs:118-148, 348-420`
  - **问题**：`Ipv6Addr::is_loopback()` 对 IPv4 映射地址（如 `[::ffff:127.0.0.1]`）返回 `false`；且 `dial_upstream_tcp` 仅校验原始 `host` 字符串后交给 `TcpStream::connect((host, port))`，DNS 解析到 `127.0.0.1` / `169.254.169.254` / 本机 LAN IP 的域名（如 `127.0.0.1.nip.io`）可绕过隔离与自环防护。
  - **方向**：在 `is_loopback_host` / `is_self_target` 中通过 `v6.to_ipv4_mapped()` 归一化 IPv6（并拦截 link-local）；直连前先 `tokio::net::lookup_host`，对所有解析出的 `SocketAddr::ip()` 执行回环/未指定/链路本地/本机 IP 校验后再按 IP 直连。

- [ ] **R6. 修复 `BreakpointHub` 在客户端断开或关闭代理时永久泄漏条目**
  - **位置**：`src-tauri/src/proxy/server.rs:1824-1850`、`src-tauri/src/session/proxy.rs:146-168`
  - **问题**：`await_breakpoint` 仅在超时分支移除 `bp_id`，客户端断连或 shutdown 取消 future 会永久残留；`cleanup_proxy_locked` 在 `shutdown_tx.send(true)` 之前调用 `release_all()`，存在在途请求新注册断点的竞态窗口。
  - **方向**：将 `BreakpointHub::pending` 改为轻量叶子 `std::sync::Mutex`，为 `await_breakpoint` 挂载 RAII `Drop` Guard 同步清理，并在 `shutdown_tx.send(true)` 之后再次 `release_all()`。

- [ ] **R7. 修复 `conn_sem` 嵌套重复获取许可导致高并发误报 `503`**
  - **位置**：`src-tauri/src/proxy/server.rs:254, 1262, 1596`
  - **问题**：外层连接持有 1 个 `conn_sem` 许可，内部 `CONNECT` 隧道与 `wss://` 升级在未释放外层许可前又向同一信号量调用 `try_acquire_owned()`，高并发时易发生自饥饿并返回 `503 Too many concurrent connections`。
  - **方向**：为升级后的长连接隧道/WebSocket 使用独立信号量，或转移原许可所有权而非重复申请。

- [ ] **R8. 修复 `NetworkProxyApp` 节流防抖竞态与失败未回滚**
  - **位置**：`src/components/proxy/NetworkProxyApp.tsx:835-866, 948-954`
  - **问题**：`handleThrottlePresetChange` 未清理 `throttleDebounceRef` 且未接 `.catch()`（`applyDebugConfig` 会 `throw e`），250ms 内切换预设会被旧定时器回写覆盖；IPC 失败时乐观更新的 `debugConfig` 与 `localStorage` 未回滚。
  - **方向**：在 `applyDebugConfig` / `handleThrottlePresetChange` 中清理 `throttleDebounceRef.current`、补齐 `.catch()`、防抖回调通过 ref 读取最新 `debugConfig`，并在失败时回滚状态。

- [ ] **R9. 修复抓包跳转 Logcat 未切换后台标签页**
  - **位置**：`src/App.tsx:661-686`
  - **问题**：`onProxyJumpLogcat` 在所有 Tab 中匹配设备 `pid` 并写入时间过滤，但未更新 `activeTabId` 与目标 Tab 的 `activePaneId`，目标位于后台 Tab 时只弹 Toast 不切页。
  - **方向**：通过 `tabsRef.current` 与 `collectPaneIds(tab.root)` 定位 `pid` 所属 Tab，调用 `setActiveTabId(tab.id)` 并同步该 Tab 的 `activePaneId`。

- [ ] **R10. 修复跨窗口 Mapping 同步未更新 `settings.mappingPath`**
  - **位置**：`src/App.tsx:351-368`、`src/components/LogcatPaneToolbar.tsx:528-600`
  - **问题**：在 APK 检查器加载/清除 `mapping.txt` 后，主窗口 `onMappingStatusChanged` 仅更新 `mappingInfo`，未同步 `settings.mappingPath`，导致工具栏 Tooltip 路径为空、重载/清除菜单隐藏，且保存设置或重启后可能丢失映射。
  - **方向**：在 `onMappingStatusChanged` 中同步 `status.path ?? ""` 到 `settings.mappingPath`，并用 ref 守卫避免反向触发 `loadMappingFile`。

---

## P1 / Medium（竞态 · 安全边界 · 交互体验）

- [ ] **R11. 收紧 `install_user_ca_on_device` 的 `download_dir` 校验与 Shell 引号（未提交改动）**
  - **位置**：`src-tauri/src/proxy/android.rs:260-282`
  - **问题**：用 `line.starts_with('/')` 提取 `download_dir` 并未加引号拼进 `format!("test -s {remote}")`，异常输出（如 `/system/bin/sh: ...`）会误命中并产生注入风险。
  - **方向**：白名单精确匹配 `"/storage/emulated/0/Download" | "/sdcard/Download"`，并用 `shell_single_quote(&remote)` 拼接命令。

- [ ] **R12. 代理策略与调试配置更新补齐 `lifecycle_lock`**
  - **位置**：`src-tauri/src/session/proxy.rs:307-332, 481-497`
  - **问题**：`proxy_update_policy` 与 `proxy_update_debug_config` 未获取 `lifecycle_lock`，在 `proxy_start` 执行 ADB I/O 期间提交的更新会被 `proxy_start` 收尾时的旧值覆盖。
  - **方向**：在两个命令中按锁层级先获取 `lifecycle_lock`，避免与 `proxy_start` 竞态乱序。

- [ ] **R13. 扩大 Map Local 读取黑名单并过滤冲突响应头**
  - **位置**：`src-tauri/src/proxy/rules.rs:218-226`、`src-tauri/src/proxy/server.rs:757`
  - **问题**：`build_map_local_payload` 仅禁止读取 `ca_dir`，未屏蔽同级应用配置/便携目录下的 `xlog-profiles.vault.*`；`server.rs:757` 传 `skip_hop_by_hop = false` 后又追加 `content-length`，自定义同名头会产生冲突。
  - **方向**：黑名单扩大到整个应用配置/便携数据目录（或至少涵盖 Vault 目录），并在 `server.rs:757` 传 `skip_hop_by_hop = true`。

- [ ] **R14. 代理握手改用总超时并消除 `WsFrameTap` 的 $O(N^2)$ 拷贝**
  - **位置**：`src-tauri/src/proxy/server.rs:394-409, 1508-1546`、`src-tauri/src/proxy/ws.rs:146-152`
  - **问题**：15s 超时加在单次 `read()` 而非整个响应头读取周期上（Slowloris 风险）；`WsFrameTap::feed` 每次 `Payload` 解析都 `to_vec()` + `drain`，小帧密集时退化为 $O(N^2)$。
  - **方向**：响应头读取循环改用 `tokio::time::timeout_at(deadline, ...)`；`consume_payload` 改为借用 `&[u8]` 返回消耗字节数。

- [ ] **R15. 加固外链白名单并清理未使用的 `plugin-opener` 能力**
  - **位置**：`src-tauri/src/lib.rs:173-190`、`src-tauri/capabilities/main-opener.json`、`package.json:29`
  - **问题**：`is_allowed_external_url` 未拒绝 `..`、`\`、`@`（如 `.../logcat-studio/../../other` 可绕过前缀校验）；前端零引用 `@tauri-apps/plugin-opener`，而 `open_external_url` 未校验调用窗口。
  - **方向**：在 `is_allowed_external_url` 中拒绝 `..`/`\`/`@`；按需在 `open_external_url` 校验 `window.label() == "main"` 并清理无用 JS 插件依赖与权限。

- [ ] **R16. 保护 `NetworkProxyApp` 启动断点竞态并合并高频流量刷新**
  - **位置**：`src/components/proxy/NetworkProxyApp.tsx:473-507, 572-645`
  - **问题**：`proxyGetStatus()` 返回 `pendingBreakpoints === 0` 可能覆盖先到达的实时断点事件；`proxy-flow-updated` 高频触发未做单飞合并，易在后端堆积重复请求。
  - **方向**：引入 `receivedLiveBpRef` 保护实时断点；为 `refreshFlowList` / `fetchFlowDetail` 补齐单飞 + dirty 标志合并（复用 `usePaneStreamSync` 模式）。

- [ ] **R17. 修复 macOS 输入框内 `Ctrl+F/K/P` 被劫持**
  - **位置**：`src/components/proxy/NetworkProxyApp.tsx:696`、`src/components/apk/ApkInspectorApp.tsx:1308-1325`
  - **问题**：键盘监听使用 `e.metaKey || e.ctrlKey` 且未按 `IS_MAC` 区分、未避开可编辑节点，在 macOS 输入框内误劫持 Cocoa/Emacs 快捷键（`NetworkProxyApp` 还漏判 `!ev.shiftKey`）。
  - **方向**：统一使用 `const meta = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;` 并要求 `!e.shiftKey`。

- [ ] **R18. 修复 `ProxyRulesModal` 的 `Tab` 键、空 `remoteTarget` 分支与无障碍属性（未提交改动）**
  - **位置**：`src/components/proxy/ProxyRulesModal.tsx:487-505, 536-552, 615-633, 783-796`
  - **问题**：Body `<textarea>` 拦截 `Tab` 插入空格时未检查 IME/修饰键且困住键盘焦点；`map_remote` 的 `remoteTarget` 为空时会误落入 `map_local` 摘要分支；分段按钮缺 `aria-pressed`，`role="group"` 缺 `aria-label`。
  - **方向**：补齐 IME 与修饰键守卫（或移除 `Tab` 拦截改用格式化按钮）；严格按 `r.kind === "map_remote"` 分支；补全 `aria-pressed` 与 `aria-label`。

- [ ] **R19. 修复 `ProxyCaModal` 重置 CA 竞态与本地保存按钮守卫**
  - **位置**：`src/components/proxy/ProxyCaModal.tsx:318-380, 513`
  - **问题**：`handleResetCa` 未递增 `caOpSeqRef.current`，在途旧检测可能回写旧安装状态；`handleSaveCertLocal` 缺少 `mountedRef.current` 校验且按钮未在 `!status?.caCertPath` 时禁用。
  - **方向**：在 `handleResetCa` 中递增 `caOpSeqRef.current`，补齐 `mountedRef` 校验与禁用态。

- [ ] **R20. 消除 `ApkInspectorApp` 重复 IPC 并补齐文件对话框防重入**
  - **位置**：`src/components/apk/ApkInspectorApp.tsx:1029-1077, 1348-1360`
  - **问题**：`handleJumpToType` 连续调用两次 `apkGetClassDetail`（第一次结果被丢弃且未校验 `sessionIdRef`）；`handleBrowseApk` / `handleBrowseMapping` 缺少 `pickingDialogRef` 防双击并发弹窗。
  - **方向**：复用首次获取的 `ApkClassDetail` 并校验 `sessionIdRef.current`，为两个浏览按钮加上 `pickingDialogRef` 守卫。

---

## P2 / Low（稳定性细节 · 架构瘦身 · 测试与清理）

- [ ] **R21. `apk_open_in_jadx_gui` 异步 `wait()` 防 zombie 并恢复宿主 XDG 环境**
  - **位置**：`src-tauri/src/session/apk_inspector/jadx.rs:686-696`
  - **方向**：转为 `tokio::process::Command`，调用 `crate::restore_host_xdg_env(&mut async_cmd)` 并 spawn 后台 `child.wait().await` 回收子进程。

- [ ] **R22. `apk_save_apk` Windows 原子替换改用非破坏性退避重试**
  - **位置**：`src-tauri/src/session/apk_inspector/export.rs:286-297`
  - **方向**：移除失败分支的 `std::fs::remove_file(&dst)`，改为与 `tray.rs` / `xlog_vault.rs` 一致的 3 次短退避 `rename` 重试。

- [ ] **R23. 大文件拆分、逻辑去重与 `localStorage` 键名收敛**
  - **位置**：`src-tauri/src/session/adb_tools.rs`（2,599 行）、`src-tauri/src/proxy/server.rs`、`src/components/apk/ApkInspectorApp.tsx`（2,375 行）、`src/App.tsx`（2,201 行）、`src/components/proxy/NetworkProxyApp.tsx`（1,932 行）、`src/components/modals/GuideModal.tsx`（1,427 行）、`src/utils/storageKeys.ts`
  - **方向**：抽离共享 `is_loopback_host` / LAN IP 探测；逐步按领域 Hook 与静态数据模块拆薄超大前端入口；将 APK 模块 4 个硬编码 `localStorage` 键名（`logcat_studio_apk_*`）收敛进 `STORAGE_KEYS`。

- [ ] **R24. 补齐 `ApkInspectorApp` 标签页与类列表无障碍语义**
  - **位置**：`src/components/apk/ApkInspectorApp.tsx:1833-1890, 2063-2076`
  - **方向**：为 `.apk-viewer-tabs` 补齐 `role="tablist"` / `role="tab"` / `aria-selected`；为 `.apk-class-list` 改用 roving `tabIndex` 或 `aria-activedescendant`。

- [ ] **R25. 补充核心逻辑单测与本次修复回归用例**
  - **位置**：`src/components/proxy/proxyHelpers.ts`、`src/hooks/useSingleFlightLaunch.ts`、`src-tauri/src/proxy/{android,server}.rs`
  - **方向**：覆盖 `parseHeadersText` / `filterReplayHeaders` / `clampHttpStatus`、单飞启动 Hook，以及 `R3`（`stderr` 回退）、`R5`（IPv4-mapped IPv6）、`R6`（断点 `Drop` 清理）等回归测试。

- [ ] **R26. 文档、注释、样式与死代码清理**
  - **位置**：`src-tauri/src/lib.rs:996`、`src-tauri/src/session/proxy.rs:423`、`scripts/sync-version.mjs`、`README*.md`、`scripts/package-*.sh`、`src/styles/proxy.css:1408-1410, 1488`、`src/styles/guide-modal.css:8`、`src/i18n.ts`、`src/api/tauri.ts:3`
  - **方向**：
    - 更新 `lib.rs:996` 注释（“四个”→“五个”独立工具窗口）、`session/proxy.rs:423` 注释（重置 CA 实际停止代理而非自动切换）与 `src/api/tauri.ts:3` 模块列表（补 `proxy`）；
    - 评估将 `website/release-manifest.json` 纳入 `scripts/sync-version.mjs` 校验，并统一 README 与打包脚本中的“4 个清单/四端版本号”表述（当前同步 6 处）；
    - 删除死样式 `.proxy-rule-meta`（`proxy.css:1408-1410`），为 `guide-modal.css:8` 与 `proxy.css:1488` 显式补 `max-width: 94vw`（避免被 `.modal-card` 的 `92vw` 截断）；
    - 清理未使用的 i18n 键 `proxyCaBtn` 与 `proxyThrottleUp`。

## 下次整改交付自检

- [ ] 修复 `R2` 新增 Tauri 命令时，同步更新 `lib.rs`、`src/api/proxy.ts`、`AGENTS.md`、`README.md`、`README.zh-CN.md` 的命令数。
- [ ] 全量跑通 `pnpm check`（含 `version:check`、`lint`、`test`、`build`、`fmt:check`、`cargo test`、`cargo clippy -- -D warnings`）。
- [ ] 提交时仅使用 `git add -- <paths>` 显式暂存目标文件，并同步勾选本清单对应条目。

---

# 已完成：v0.9.0 规划与演进（归档参考）

## 批次一（P0 · 工程门禁、分包优化与安全纵深）

- [x] **B1. 补齐前后端静态门禁与归档历史 TODO**：接入 ESLint 10（`typescript-eslint` + `eslint-plugin-react-hooks` 核心规则 + `reportUnusedDisableDirectives`），清理既有 lint 问题，将 `pnpm lint` 与 `cargo fmt --check` 纳入 `pnpm check`，归档旧 `TODO.md`。
- [x] **B2. 优化 Vite 共享分包粒度**：在 `vite.config.ts` 显式拆分 `vendor-icons`（`lucide-react`）与 `app-i18n`（`src/i18n.ts`），避免共享依赖被并入 `GlobalTooltip`。
- [x] **B3. Xlog 私钥 Vault v2 AEAD 静态加密**：`xlog_vault.rs` 落盘升级为 ChaCha20-Poly1305 `v2` 密文信封（非便携模式优先 macOS Keychain / Windows DPAPI，便携模式与 Linux 使用受限权限 `0o600` 密钥文件），兼容旧版 `v1` 明文库读时自动无感升级。

## 批次二（P1 · 超大文件二次拆解与复用收敛）

- [x] **B4. 前端核心大组件与样式瘦身**：拆解 `LogcatPane.tsx`（`LogcatPaneToolbar` / `usePaneMediaActions`）、`App.tsx`（`useWorkspaceTabs` / `AppModals`）与 `modals.css`。
- [x] **B5. 收敛文件浏览器公共逻辑**：将 `AdbExplorerSection.tsx` 与 `DeviceExplorerDock.tsx` 共有树浏览/传输/增删改收拢至共享 `useDeviceExplorer.ts`。
- [x] **B6. Rust 后端三大 2,000+ 行模块模块化**：拆解 `session/device_explorer.rs`、`storage.rs` 与 `session/pane.rs`。

## 批次三（P2 · 高频 Android 调试新特性与运维体验）

- [x] **B7. 多窗格时间戳联动滚动**：提供「时间轴联动」开关，点击/选中任一窗格日志行后其余联动窗格自动定位到最接近时间戳行（含防循环守卫与偏差提示）。
- [x] **B8. 行级耗时差（`+Δt`）列与基准行计时**：新增可选 `showDeltaTime` 列并支持右键「设为耗时基准行」查看累计耗时。
- [x] **B9. 书签备注与排障时间线导出**：支持给书签添加备注并导出 Markdown / 纯文本排障时间线。
- [x] **B10. 一键导出脱敏诊断信息包**：汇总版本、OS、ADB 状态、设备摘要及脱敏错误日志（严格不读取任何凭据/Vault）。
