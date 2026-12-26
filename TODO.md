# TODO — 整改方案与后续规划

---

## v0.8.0 架构治理、代码质量提升与隐患清零方案（A1–A12）

> 本文档基于 v0.8.0 全仓架构评审（Rust 31 个模块 / ~30.6k LOC + 前端 97 个文件 / ~43.1k LOC + 构建脚本）整理，按 **P0 隐患止血 → P1 降耦去重 → P2 安全与架构演进** 分为三个批次共 **12 项任务（A1–A12）**。每项均附带代码级锚点、确定性实施步骤与验收标准，按批次推进并在每批次交付前执行全量 `pnpm check`（0 错误 0 警告）。

### 总览索引

| 编号 | 批次 | 主题 | 涉及层 | 核心文件 |
| :--- | :--- | :--- | :--- | :--- |
| **A1** | P0 | 工具窗口快捷键守卫、工作区反序列化防卫、跨流复制与 `usePaneStreamSync` 闭包修复 | React / Test | `useToolWindowEnv.ts`, `useWorkspacePersistence.ts`, `LogViewport.tsx`, `usePaneStreamSync.ts` |
| **A2** | P0 | 原生文件弹窗重入锁、z-index 层级、IME 守卫与 `QueryBar` `React.memo` 恢复 | React / CSS | `LogcatPane.tsx`, `App.tsx`, `AdbAppsSection.tsx`, `StorageInspectorApp.tsx`, `storage.css`, `layout.css` |
| **A3** | P0 | Rust 增量热路径去持锁 O(N) 扫描 & 清除 UI/异步线程同步磁盘 I/O | Rust / Test | `session/pane.rs`, `tray.rs`, `session/mod.rs`, `session/device_explorer.rs`, `session/media.rs` |
| **A4** | P0 | 离线导入总内存配额、并发竞态与跨平台边界小隐患清零 | Rust / Scripts / Test | `session/io.rs`, `session/bugreport.rs`, `retrace.rs`, `adb.rs`, `xlog.rs`, `splash.rs`, `scrcpy.rs`, `package-windows.ps1` |
| **A5** | P0 | 注释规范（`@file` / `///`）、文档计数与 `@types/node` 构建配置对齐 | Docs / TS / Rust | `AGENTS.md`, `vite.config.ts`, `package.json`, `tauri.ts`, 4 前端文件 & 3 Rust 文件 |
| **A6** | P1 | 后端独立工具窗口表驱动注册、公共工具归位与 `device_explorer.rs` 去重 | Rust | `lib.rs`, `session/mod.rs`, `session/tools.rs`, `xlog.rs`, `session/device_explorer.rs`, `session/io.rs` |
| **A7** | P1 | 后端 IPC 错误码标准化与前后端多语言翻译闭环 | Rust / React / i18n | `session/media.rs`, `storage.rs`, `session/clipboard.rs`, `session/device_explorer.rs`, `src/utils/errorMessages.ts`, `src/i18n.ts` |
| **A8** | P1 | 前端高频状态 Store 解耦（消除 9Hz 根重渲染）、强类型事件总线与 `api/tauri.ts` 分域 | React / TS | `src/stores/paneRuntimeStore.ts`, `src/utils/appEvents.ts`, `src/utils/storageKeys.ts`, `src/api/*`, `App.tsx` |
| **A9** | P1 | 拆解 `StorageInspectorApp.tsx`、沉淀跨窗口通用 Hooks 与理顺副窗口 CSS 分层 | React / CSS / Test | `src/components/storage/*`, `src/utils/storageHelpers.ts`, `src/hooks/useToolWindow*.ts`, `src/styles/tool-window.css` |
| **A10** | P2 | Xlog secp256k1 私钥退出 `localStorage` 明文，迁入受保护后端凭据存储 | Rust / IPC / React | `src-tauri/src/xlog.rs`, `src/api/tauri.ts`, `src/utils/xlogProfiles.ts`, `src/components/modals/XlogDecodeApp.tsx` |
| **A11** | P2 | 后端 `AppState`（29 字段）领域 Service 拆分与 `evaluate_pane_with_source` 瘦身 | Rust | `src-tauri/src/session/mod.rs`, `src-tauri/src/lib.rs`, `src-tauri/src/session/pane.rs` |
| **A12** | P2 | 核心状态机与编排层自动化回归测试补齐 | Test (TS + Rust) | `usePaneStreamSync.test.ts`, `usePaneSearch.test.ts`, `useWorkspacePersistence.test.ts`, `session/io.rs`, `storage_inspector.rs` |

---

### 批次一（P0 · 隐患清零、并发/I/O 止血与规范补齐）

#### - [x] A1. 修复前端高危交互隐患（工具窗口快捷键、工作区反序列化、跨流复制与流同步闭包）

- **现状根因**：
  1. `src/hooks/useToolWindowEnv.ts:209-219`：`isDefaultClose || isCustomClose` 导致解绑/改绑 `closePaneOrTab` 后 `Cmd/Ctrl+W` 仍强制关窗；且缺少 `isEditableTarget` 与 macOS `Option` / Windows `AltGraph` 守卫（若绑定 `Alt+<key>`，在 SQL/KV/Xlog 输入框打字会误关窗）；`useToolWindowEnv.ts:75` 将 `fontSize` 夹紧在 `10–20px`，与主窗口 `10–22px` 不一致。
  2. `src/hooks/useWorkspacePersistence.ts:54-149`：`JSON.parse(raw) as PersistedState` 直接展开 `...pane` / `...rawSettings`，未校验基础字段类型或夹紧数值范围，持久化字段损坏（如 `query: null`）会导致首帧崩溃。
  3. `src/components/LogViewport.tsx:535-565, 1291-1298`：`copySelectedRows` 等待异步 `getPaneSlice` 后仅检查 `mountedRef.current`，未校验 `cacheResetKey` / `streamKey`；点击折叠组行未更新/清空 `anchorTimestampMsRef` / `activeTimestampMsRef`。
  4. `src/hooks/usePaneStreamSync.ts:268, 400-428, 446`：`runSync` 与流启动 `useEffect` 直接捕获 `t` 导致热切换语言后错误提示停留在旧语言；同步 effect deps 同时包含 `aliases` 与 `aliasesSyncedTick`，修改别名时额外触发一次过期查询。
- **实施步骤**：
  1. `useToolWindowEnv.ts`：
     - 将 `fontSize` 夹紧上限改为 `22`（与 `SettingsModal` / `useGlobalShortcuts` / `configBackup` 一致）；
     - 关闭判断改由 `resolvedKeymap.closePaneOrTab` 单一驱动（未自定义时默认已为 `Mod+W`，解绑为 `""` 时不再误关），并复用 `isEditableTarget` 与 `Option`/`AltGraph` 守卫逻辑。
  2. `useWorkspacePersistence.ts`：
     - 抽取 `sanitizePersistedPane` / `sanitizePersistedSettings` 纯函数（对字符串/布尔/数组字段做运行时类型校验，夹紧 `fontSize` `10..22`、`maxBufferMb` `1..256`、`recordBitRateMb` 合法区间）。
  3. `LogViewport.tsx`：
     - `copySelectedRows` 发起 `getPaneSlice` 前捕获 `startResetKey = cacheResetKey` 与 `startStreamKey = streamKey`，返回后比对最新 ref，若已切换则静默放弃写剪贴板；
     - 点击折叠组行时同步更新 `anchorTimestampMsRef` / `activeTimestampMsRef`（取折叠首行时间戳或置 `null`）。
  4. `usePaneStreamSync.ts`：
     - 新增 `tRef` 并在流启动 `useEffect` 与 `runSync` 错误分支通过 `tRef.current` 读取最新文案；
     - 同步 effect 依赖项移除 `aliases`，仅保留 `aliasesSyncedTick`。
- **验收与单测**：
  - 在 `useWorkspacePersistence` 对应测试中覆盖损坏字段（`query: null`、`fontSize: 999`）安全回退默认值；
  - 验证工具窗口解绑 `closePaneOrTab` 后 `Cmd/Ctrl+W` 不再关窗，输入框内按 `Alt` 组合不误关窗。

#### - [x] A2. 修复原生弹窗重入锁、z-index 倒挂、IME 守卫与 `QueryBar` 渲染退化

- **现状根因**：
  1. `LogcatPane.tsx:937-990, 1615-1627`、`App.tsx:1079-1091`、`useWorkspacePersistence.ts:346-435` 调用原生 `openDialog` / `saveDialog` 缺少重入锁与卸载守卫，双击可叠开多个系统文件弹窗。
  2. `LogcatPane.tsx:1371-1373` 向 `React.memo(QueryBar)` 传递内联箭头函数 `onChangeQuery` / `onToggleCaseSensitive`，使 `QueryBar` 每次父组件刷新均重渲染。
  3. `src/styles/storage.css:654` `.xlog-portal-dropdown` 的 `z-index: 2500` 高于 `.tw-drop-overlay`（`1300`）、`.tw-toast`（`1200`）与 `.modal-backdrop`（`1100`）；`src/styles/layout.css:152` `.workspace-root` 硬编码 `calc(100vh - 38px - 24px)`。
  4. `AdbAppsSection.tsx:108-117` 硬编码 `Mod+F` 忽略自定义 `keymap.findInPane`；`StorageInspectorApp.tsx:1511, 2059`、`BookmarksDrawer.tsx:194`、`SplitView.tsx:117`、`LogViewport.tsx:862, 1299` 缺少 IME 拼词守卫。
- **实施步骤**：
  1. 在 `LogcatPane.tsx`、`App.tsx`、`useWorkspacePersistence.ts` 为所有原生文件选择器加上 `pickingDialogRef` 重入防抖与 `mountedRef` 卸载保护。
  2. 在 `LogcatPane.tsx` 中用 `useCallback` 稳定 `handleChangeQuery` 与 `handleToggleCaseSensitive` 后传入 `QueryBar`。
  3. 将 `.xlog-portal-dropdown` 的 `z-index` 降至 `950`（低于模态框 `1100`、Toast `1200` 与拖放遮罩 `1300`）；将 `.workspace-root` 高度改为 `flex: 1; min-height: 0;`。
  4. `AdbAppsSection.tsx` 改用 `matchesShortcut(e, prefs.keymap.findInPane)`；为上述 5 处次级键盘回调补齐 `e.nativeEvent.isComposing || e.keyCode === 229` 守卫。
- **验收**：`pnpm check` 通过；手动验证 Xlog 下拉打开时拖入文件遮罩位于顶层、双击导出不会叠开多个对话框。

#### - [x] A3. 消除 Rust 异步热路径持锁 O(N) 扫描与 UI/异步线程同步磁盘 I/O

- **现状根因**：
  1. `src-tauri/src/session/pane.rs:408-455, 1016-1078, 1140-1156, 1388-1457`：增量路径在持 `StreamStore` + `PaneCache` 双锁时于 Tokio worker 执行 `build_marker_ticks`（每 200ms）、`count_pane_crashes` 与 `front_eviction_hits_expanded` 全量重建；`find_index_by_timestamp` 在非单调时间戳下亦持双锁做 O(N) 线性扫描。
  2. `src-tauri/src/tray.rs:444-460`：`set_app_tray_mode` 为同步命令，在 UI 主线程执行磁盘读写。
  3. `src-tauri/src/session/mod.rs:762-763`：`AppState::get_adb_info` 在每次 ADB 调用的异步热路径上同步执行 `cached.path.is_file()`。
  4. `src-tauri/src/session/device_explorer.rs:1419`：`direct_adb_pull` 在 `async fn` 中同步调用 `Path::is_dir()`。
  5. `src-tauri/src/session/media.rs:568-604`：`RunEvent::Exit` 阶段若 `CACHED_DIR` 尚未初始化，3 个 `cleanup_*_temp_dir_on_exit()` 会在主线程触发同步创建/删除探测文件。
- **实施步骤**：
  1. `pane.rs`：
     - `sync_pane_query` 在大缓冲（`scan_len >= HEAVY_SCAN_THRESHOLD`）且涉及 `markers` 过期刷新、大批量淘汰或展开组命中淘汰时，同样走 `EvalStoreSnapshot` 脱锁 + `run_cpu_bound`；
     - `find_index_by_timestamp` 对大缓冲场景（`display_slots.len() >= HEAVY_SCAN_THRESHOLD`）先短锁快照必要 `(entry_id, timestamp)` 或 `EvalStoreSnapshot` 后放锁用 `run_cpu_bound` 执行查找，不长时间阻塞 `StreamStore`。
  2. `tray.rs`：将 `set_app_tray_mode` 改为 `pub async fn`，先更新内存原子态，再通过 `tokio::task::spawn_blocking` 异步落盘 `save_persisted_tray_config`。
  3. `session/mod.rs`：`AppState::get_adb_info` 命中缓存直接返回 `Some(cached)`（不再每帧同步 `stat`），若实际 spawn 报 `ErrorKind::NotFound` 时触发 `invalidate_adb_cache()` 自动重探。
  4. `device_explorer.rs`：`direct_adb_pull` 改用 `tokio::fs::metadata(target_str).await.is_ok_and(|m| m.is_dir())`。
  5. `media.rs`：新增 `pub(super) fn cached_ascii_pull_temp_dir_if_initialized() -> Option<&'static PathBuf>`（仅调用 `CACHED_DIR.get()`），`storage_inspector.rs`、`bugreport.rs`、`device_explorer.rs` 的退出清理函数改调此接口，未初始化过则直接跳过。
- **验收**：`cargo test` 与 `cargo clippy --all-targets -- -D warnings` 0 警告；确认 `pane_tests.rs` 全部通过。

#### - [x] A4. 离线导入总内存配额、并发竞态与跨平台小隐患清零

- **现状根因**：
  1. `src-tauri/src/session/io.rs:147-169`：离线文件可无限叠加导入，每路最高 512 MiB，无累计内存或流数上限。
  2. `src-tauri/src/session/io.rs:269-281`：`remove_offline_device` 放锁后按 `pane_id` 删除缓存，未二次校验 `stream_key == serial`。
  3. `src-tauri/src/session/bugreport.rs:124`：`move_temp_bugreport` 跨卷临时名缺少 `super::next_temp_seq()`。
  4. `src-tauri/src/retrace.rs:473-485`：`index_mapping_file` 先 `metadata` 后 `File::open` 存在 TOCTOU。
  5. `src-tauri/src/adb.rs:103-112`：Unix 无 `HOME` 回退 `/tmp` 目录时未检查符号链接与属主 UID。
  6. `src-tauri/src/xlog.rs:38-44`：`XlogJobRegistry::register` 覆盖同 `job_id` 时未取消旧任务 token。
  7. `src-tauri/src/splash.rs:329-358`：Windows `splash` 窗口被用户手动关闭（Alt+F4）时未重置 `state.active`。
  8. `src-tauri/src/session/scrcpy.rs:254-269`：`probe_scrcpy_version` 漏调 `crate::restore_host_xdg_env(&mut cmd)`。
  9. `scripts/package-windows.ps1:69`：`$PortableStage` 未使用 `try { ... } finally { ... }` 保证异常清理。
- **实施步骤**：
  1. `session/io.rs`：新增离线流总额上限（例如 `MAX_OFFLINE_STREAMS = 8`、`MAX_TOTAL_OFFLINE_BYTES = 1024 * 1024 * 1024`），导入前统计现存 `offline://` 内存总量，超限时返回清晰错误提示引导关闭旧离线文件；`remove_offline_device` 改为先短锁每个候选 `PaneCache` 将 `stream_key == serial` 的置空/重置并回收，仅移除确认仍绑定该离线流的缓存，杜绝误删已切到实时流的新缓存。
  2. `bugreport.rs`：临时文件命名为 `format!("zip.part.{}.{}", std::process::id(), super::next_temp_seq())`。
  3. `retrace.rs`：改为先 `File::open(path)` 再检查 `file.metadata()`（`is_file()` 与大小上限）。
  4. `adb.rs`（Unix）：校验 `/tmp` 回退目录非 symlink 且 `metadata.uid() == current_uid`（否则追加随机/PID 隔离目录或拒绝复用他人目录）。
  5. `xlog.rs`：`register` 替换旧 entry 时对旧 `AtomicBool` 执行 `store(true, Ordering::SeqCst)`。
  6. `splash.rs`（Windows）：为 `"splash"` 窗口绑定 `on_window_event`，在 `WindowEvent::Destroyed` 时将 `state.active.store(false, Ordering::SeqCst)`。
  7. `scrcpy.rs`：`probe_scrcpy_version` 补齐 `crate::restore_host_xdg_env(&mut cmd)`；`package-windows.ps1` 用 `try/finally` 包裹压缩与 `$PortableStage` 清理。
- **验收**：为 `io.rs` 配额上限与 `xlog.rs` 同 ID 覆盖取消补充 Rust 单测，通过 `pnpm check`。

#### - [x] A5. 代码规范、注释文档与构建配置对齐

- **实施步骤**：
  1. 前端 4 个文件补齐规范中文 `/** @file ... */` 头注释：`src/components/LogcatPane.tsx`、`src/components/LogViewport.tsx`、`src/components/CrashSummaryDrawer.tsx`、`src/styles/intellij-new-ui.css`。
  2. Rust 4 处补齐/修正 `///` 文档注释：`session/storage_inspector.rs`（`storage_open_sqlite`）、`retrace.rs`（`index_mapping_file`）、`session/device.rs`（`clear_stream_buffer`、`apply_max_buffer_to_store`）。
  3. 在 `package.json` `devDependencies` 添加 `@types/node`，移除 `vite.config.ts:6-13` 的 4 处 `@ts-expect-error`。
  4. 更新 `AGENTS.md` 与 `src/api/tauri.ts` 顶部注释中的命令与事件数量（准确反映最新计数）。
- **验收**：`pnpm check` 0 错误 0 警告。

---

### 批次二（P1 · 降耦合、消重复与性能结构升级）

#### - [x] A6. 后端独立工具窗口表驱动注册、公共工具归位与 `device_explorer.rs` 去重

- **实施步骤**：
  1. **工具窗口表驱动化**（`src-tauri/src/lib.rs`、`session/mod.rs`）：抽取统一的 `TOOL_WINDOW_LABELS: &[&str]` 常量与通用 `ToolWindowSpec`（label、title、尺寸、URL query、对应槽位），消除 `lib.rs:756` 硬编码数组与 `open_tool_window_impl` 中的重复分支。
  2. **通用 OS 工具归位**：将 `reveal_in_file_manager` 从 `src-tauri/src/xlog.rs` 移入 `src-tauri/src/session/tools.rs`（更新 `lib.rs` `generate_handler!` 引用）；抽取公共 `spawn_linux_xdg_open`（复用于 `open_external_url` 与 `reveal_in_file_manager`）与公共 `strip_windows_verbatim_prefix`（复用于 `adb.rs` 与 `normalize_reveal_path`）。
  3. **消除 `device_explorer.rs` 与 `io.rs` 重复代码**：将 `adb_fs_push` 与 `push_bytes_to_device_file_internal` 合并至共享流式 `run-as` / Root 回退上传助手（消除 ~100 行重复）；`session/io.rs:50-63` 改调 `PauseSnapshot::get_arc_by_id` 与 `StreamStore::get_arc_by_id`。
- **验收**：`cargo test` 与 `cargo clippy --all-targets -- -D warnings` 全绿，行为 100% 兼容。

#### - [x] A7. 后端 IPC 错误码标准化与前后端多语言翻译闭环

- **实施步骤**：
  1. 梳理后端所有面向用户的中文报错与前缀码（`media.rs`、`storage.rs`、`clipboard.rs`、`device_explorer.rs`、`retrace.rs`、`session/io.rs`），统一约定可机读错误码前缀（如 `ERR_CODE:<CODE>|<detail>` 或结构化序列化错误），移除后端硬编码中文。
  2. 前端新增 `src/utils/errorMessages.ts` 将已知错误码映射到 `src/i18n.ts`（`en` / `zh` 同步），未知错误原样降级展示；为 `errorMessages.ts` 补充单测并确保 `src/i18n.test.ts` 通过。
- **验收**：英文模式下所有后端错误提示均以英文呈现，无中文泄漏；`pnpm check` 全绿。

#### - [x] A8. 前端高频状态解耦（消除 9Hz 根重渲染）、强类型事件总线与 `api/tauri.ts` 分域

- **实施步骤**：
  1. **高频状态外置**：新建 `src/stores/paneRuntimeStore.ts`（基于 React 19 `useSyncExternalStore`），承载 `paneStats`、`paneSelections`、`paneRecordings`、`paneStreamIssues`。`LogcatPane` 直接向 Store 写入，仅底部状态栏独立订阅展示，彻底消除实时流 110ms 周期触发 `App.tsx` 全树重渲染。
  2. **透传 `resolvedKeymap`**：`App.tsx` 计算一次 `resolvedKeymap` 并传入 `LogcatPane`，消除每个窗格重复执行 `resolveKeymap(settings.keymap)`。
  3. **强类型应用事件总线**：新建 `src/utils/appEvents.ts`，为 `logcat-focus-find`、`logcat-focus-query`、`logcat-clear-pane`、`logcat-stream-restarted`、`logcat-adb-restarted`、`logcat-stream-cleared` 定义强类型 `emitAppEvent` / `onAppEvent` 载荷契约。
  4. **`src/api/tauri.ts` 按域拆分子文件 + 统一 `storageKeys.ts`**：将 `src/api/tauri.ts` 拆分为 `src/api/{device,pane,storage,adbTools,xlog,window}.ts`，由 `src/api/tauri.ts` 统一 barrel 重导出（业务层仍只从 `src/api/tauri` 导入，保持单一 IPC 契约与零顶层副作用）；所有 `logcat_studio_*` 键名收敛至 `src/utils/storageKeys.ts`。
- **验收**：`pnpm check` 全绿；确认非 `src/api/*` 模块零导入 `@tauri-apps/api/(core|event)`。

#### - [x] A9. 拆解 `StorageInspectorApp.tsx`、沉淀跨窗口通用 Hooks 与理顺副窗口 CSS 分层

- **实施步骤**：
  1. **拆解 `StorageInspectorApp.tsx`（2,656 行）**：
     - 抽出纯逻辑 `src/utils/storageHelpers.ts`（`validateKvValue`、`buildCsv`、`buildJsonRows`、`inferPackageFromDevicePath`、`computeResultJsonSlices`）并补齐 `storageHelpers.test.ts`；
     - 按职责拆出 `StorageSidebar.tsx`、`SqliteViewer.tsx`、`KvEditor.tsx`，主壳 `StorageInspectorApp.tsx` 收敛至编排层（目标 < 700 行）。
  2. **沉淀跨窗口复用 Hooks**：
     - `src/hooks/useToolWindowDevices.ts`（设备列表拉取 + `onDevicesChanged` + 在线回退，供 `AdbToolsApp` / `StorageInspectorApp` 复用）；
     - `src/hooks/useSingleFlightLaunch.ts`（单飞冷启动 `takePending*` + 热事件防竞态，供 3 个工具窗口复用）；
     - `src/hooks/useTauriFileDrop.ts`（统一 Tauri 原生文件拖拽监听）；
     - `src/hooks/useAnchoredPopup.ts`（统一 Portal 锚点定位、视口夹紧、外点关闭与方向键导航，优先替换 `XlogDecodeApp` / `AdbExplorerSection` 重复实现）。
  3. **理顺副窗口 CSS 分层**：将 `src/styles/storage.css` 中通用的 `.tw-*` 外壳样式抽离至 `src/styles/tool-window.css`，并从 `intellij-new-ui.css` 按层引入，明确 `modals.css` 与 `storage.css` 归属。
- **验收**：`pnpm check` 全绿，三大工具窗口（存储检查器 / ADB 工具箱 / Xlog 解密）冷启、拖拽、编辑与暗/亮主题视觉无回归。

---

### 批次三（P2 · 安全纵深、领域拆分与核心测试补齐）

#### - [ ] A10. Xlog secp256k1 私钥退出 `localStorage` 明文，迁入受保护后端凭据存储

- **现状根因**：`src/utils/xlogProfiles.ts:75-88` 将 64 位十六进制私钥明文写入 WebView `localStorage`，与 Rust 侧 `Zeroizing` 安全等级不对等。
- **实施步骤**：
  1. 在 Rust 侧新增受保护 Xlog Profile 私钥读写命令（优先使用 OS 钥匙串或应用私有目录 `0600` 加密存储，读取后内存中严格 `Zeroizing`，仅返回脱敏摘要/是否存在标记给前端，解密时按 `profileId` 由后端直接取钥不回传明文给前端）。
  2. 在 `src/utils/xlogProfiles.ts` 与 `XlogDecodeApp.tsx` 实现平滑无感迁移：首次检测到 `localStorage` 旧格式含明文 `privateKey` 时，自动调用后端落盘安全存储并立即擦除 `localStorage` 中的明文私钥字段。
- **验收**：迁移后 `localStorage` 中不再出现 64 位十六进制私钥；现有 Xlog 解密工作流无感可用；新增迁移与脱敏逻辑单测。

#### - [ ] A11. 后端 `AppState` 领域 Service 拆分与 `evaluate_pane_with_source` 瘦身

- **实施步骤**：
  1. 将 `session/mod.rs` 中的 29 字段 `AppState` 拆分为 4 个聚焦的 Tauri `.manage()` 状态：`AdbService`、`LogStreamService`、`DeviceToolsState`、`StorageInspectorState`（同步更新 `docs/agent/rust-invariants.md` 锁序文档）。
  2. 将 `session/pane.rs` 中 ~680 行的 `evaluate_pane_with_source` 拆分为 4 个清晰的私有阶段函数（快照与重建判定 → 匹配与折叠槽位维护 → 统计与滚动条标记维护 → 尾部载荷构建），降低单函数圈复杂度。
- **验收**：`cargo test`、`cargo clippy --all-targets -- -D warnings` 及全部前端联调无回归。

#### - [ ] A12. 核心状态机与编排层自动化回归测试补齐

- **实施步骤**：
  1. 前端补齐核心逻辑单测（不写纯 UI 展示测试）：
     - `src/hooks/usePaneStreamSync.test.ts`（或纯状态转移 helper 测试：单飞合并、清屏水位线、暂停快照、重启防乱序）；
     - `src/hooks/usePaneSearch.test.ts`（满缓冲淘汰偏移、锚点维持与过期在途响应丢弃）；
     - `src/hooks/useWorkspacePersistence.test.ts`（v1→v3 迁移、损坏 JSON/字段防卫与孤儿窗格清理）；
     - `src/hooks/useToolWindowEnv.test.ts`（快捷键解绑、AltGr/输入框守卫、字号夹紧）。
  2. 后端补齐核心单测：
     - `session/io.rs`：离线总配额拒收与 `remove_offline_device` 并发安全；
     - `session/storage_inspector.rs`：SQLite 中断超时与 KV 两阶段写回校验；
     - `lib.rs`：工具窗口单飞启动与待消费载荷竞态。
- **验收**：`pnpm check` 全部通过且无 flaky 用例。

---

## v0.7.0 代码审查与用户体验整改方案（AI 零误差执行规范）

> 本文档为全量代码审查（`src-tauri/` 全部 31 个模块、`scripts/` 全部 5 个脚本、`src/` 全部前端模块与样式）后经**逐符号源码核验**整理的**可执行工程规格说明书**，按三个批次共 **17 项任务（R1–R17）** 拆解。每项均标注精确文件路径、符号名、行号锚点、并发/跨层约束、确定性实现方案与验收标准，供后续迭代由开发者或 AI 严格按条零误差落地。

### 执行前置约束（实施任何条目之前必读）

1. **先读不变量文档**：
   - 修改 `src/` 前必须阅读 `AGENTS.md` 与 `docs/agent/frontend-invariants.md`；
   - 修改 `src-tauri/src/` 前必须阅读 `AGENTS.md` 与 `docs/agent/rust-invariants.md`。
2. **严守架构红线**：
   - **单一 IPC 契约**：所有 `invoke` / `listen` 及 `@tauri-apps/api/(core|event)` 仅允许出现在 `src/api/tauri.ts`，且该文件保持**无顶层副作用**；新增或修改命令/事件须同步更新 `src-tauri/src/lib.rs`（`generate_handler!`）、`src-tauri/src/models.rs`（`#[serde(rename_all = "camelCase")]`）、`src/api/tauri.ts`、`src/types.ts`。
   - **严格锁顺序**：`streams` → `StreamStore` → `PaneCache`；外层 `pane_caches` Map 锁仅瞬时拷贝句柄后立即释放；禁止在持任何业务锁期间执行 ADB、文件 I/O、网络或阻塞 `.await`；`prop_cache` / `offline_devices` / `pkg_apk_cache` / `app_label_cache` 为叶子锁。
   - **跨平台守卫**：每个 `tokio::process::Command` 调用 `configure_background_command(&mut cmd)` 且 `.kill_on_drop(true)`；异步函数内禁止跨 `.await` 持有 `>= 4 KiB` 栈数组。
   - **前端与文案同步**：新增/修改界面文案必须同时更新 `src/i18n.ts` 的 `en` 与 `zh`（由 `src/i18n.test.ts` 强校验）；新增 CSS 颜色必须使用 `src/styles/tokens.css` 中 dark/light 双主题对称定义的语义变量；中文 JSDoc / Rust `///` 注释须同步更新。
3. **测试与交付门禁**：
   - 仅为核心逻辑（并发/缓存/解析/查询/状态机/配置安全/回归缺陷）补充单测，拒绝为纯 UI 展示写冗余测试；
   - 每完成一个条目或批次，必须运行 **`pnpm check`**（`version:check` + `vitest` + `tsc & vite build` + `cargo test` + `cargo clippy --all-targets -- -D warnings`）并保证 **0 错误 0 警告**；完成后勾选对应 `- [ ]`。

### 总览索引与跨层同步矩阵

| 编号 | 批次 | 主题 | 涉及层 | 核心文件 |
| :--- | :--- | :--- | :--- | :--- |
| **R1** | P0 | 孤儿实时流 3 条漏回收路径 + 周期兜底 GC | Rust / Test | `session/tools.rs`, `session/pane.rs`, `session/stream.rs` |
| **R2** | P0 | 虚拟列表 `softWrap` / 长堆栈动态测高贴底失步 | React | `LogViewport.tsx` |
| **R3** | P0 | 硬清屏关联状态残留、兄弟分屏撕裂与旧日志回冒 | Rust / React / Test | `session/device.rs`, `usePaneStreamSync.ts` |
| **R4** | P0 | `SettingsModal` 快捷键录制 + `Tab` + `Esc` 穿透丢草稿 | React | `SettingsKeymapSection.tsx` |
| **R5** | P0 | 存储检查器系统关闭按钮未保存 KV 草稿确认拦截 | Rust / IPC / React | `session/mod.rs`, `lib.rs`, `tray.rs`, `api/tauri.ts`, `StorageInspectorApp.tsx` |
| **R6** | P0 | 中文界面日志表头与列宽拖拽线全角字符错位 | React / CSS / i18n | `LogViewport.tsx`, `styles/viewport.css`, `i18n.ts` |
| **R7** | P1 | 缩短 `StreamStore` 持锁窗口 + 含展开折叠组尾部增量折叠 | Rust / Test | `session/pane.rs`, `session/pane_tests.rs` |
| **R8** | P1 | Linux 便携模式 XDG 隔离、AppImage 探测与编辑器路径探测 | Rust / IPC / React / Test | `lib.rs`, `tray.rs`, `adb.rs`, `xlog.rs`, `session/tools.rs`, `api/tauri.ts`, `App.tsx`, `GuideModal.tsx` |
| **R9** | P1 | Mars Xlog 时区/尾 `]` 修正、单条消息上限与大文件流式导入 | Rust / Test | `logcat_io.rs` |
| **R10** | P1 | Windows WinGet 符号链接 `scrcpy.exe` 探测缺 DLL 修复 | Rust | `session/scrcpy.rs` |
| **R11** | P1 | 工作区树完整性修复、配置导入 `mine` 保护与配额溢出提示 | React / i18n / Test | `useWorkspacePersistence.ts`, `splitTree.ts`, `configBackup.ts`, `StorageInspectorApp.tsx`, `main.tsx` |
| **R12** | P1 | SQLite `-journal` & 写入撕裂检测、应用名负缓存、`adb_cache_gen` 与错误上报 | Rust / React / Test | `storage_inspector.rs`, `session/mod.rs`, `adb_tools.rs`, `stream.rs`, `useDeviceEvents.ts`, `usePaneStreamSync.ts` |
| **R13** | P2 | 打通 Retrace 弹窗、Crash 抽屉与详情搜索态堆栈源码跳转闭环 | React | `JsonCodeView.tsx`, `JsonViewerModal.tsx`, `CrashSummaryDrawer.tsx`, `LogDetailDrawer.tsx`, `App.tsx` |
| **R14** | P2 | 补齐分屏/页内查找鼠标入口 + 全链路按包名直达存储检查器 | React / i18n | `App.tsx`, `LogcatPane.tsx`, `LogContextMenu.tsx`, `AdbAppsSection.tsx`, `StorageInspectorApp.tsx` |
| **R15** | P2 | 查询引擎 `line:` / `from:` 语义对齐、补全排序与右键表达式打磨 | Rust / React / Test | `query.rs`, `session/pane.rs`, `querySyntax.ts`, `QueryBar.tsx`, `LogContextMenu.tsx` |
| **R16** | P2 | IME 守卫、查找游标锚定、PID 跟随、Xlog/多文件拖放与样式细节 | Rust / React / CSS / i18n | `AdbExplorerSection.tsx`, `StorageInspectorApp.tsx`, `usePaneSearch.ts`, `LogViewport.tsx`, `XlogDecodeApp.tsx`, `layout.css`, `viewport.css`, `SplitView.tsx`, `App.tsx`, `AdbAppsSection.tsx`, `session/media.rs` |
| **R17** | P2 | 选中行快捷键焦点盲区、全站动态快捷键 Tooltip 与副窗口偏好同步 | React / CSS | `LogViewport.tsx`, `LogcatPane.tsx`, `LogContextMenu.tsx`, `QueryBar.tsx`, `useToolWindowEnv.ts`, `StorageInspectorApp.tsx` |

---

### 批次一（P0 · 稳定性、并发与阻塞性 Bug 修复）

#### - [x] R1. 修复孤儿实时流 3 条漏回收路径并补齐周期性兜底 GC

- **现状根因**：
  - `src-tauri/src/session/tools.rs:76-133`（`ORPHAN_STREAM_GRACE = 8s`、`prune_orphan_live_streams_with_grace`）仅在 `sync_pane_query` 检测到 `cache.stream_key != stream_key` 或 `dispose_panes` 时单次触发，无周期调度。
  - **路径 1（宽限期漏杀）**：在新建流 8 秒内切换缓冲区/设备或关闭分屏，`now.duration_since(g.created_at) < 8s` 跳过回收，8 秒后不再触发检查。
  - **路径 2（`try_lock()` 瞬时冲突漏杀）**：`tools.rs:110-113` 在 `store_arc.try_lock()` 恰逢 `commit_batch`（每 25ms）或 `spawn_process_tracker`（每 2s）持锁失败时 `.unwrap_or(false)` 误判为未过期并永久放弃回收。
  - **路径 3（目标流未就绪早退）**：`src-tauri/src/session/pane.rs:179-197` 当目标 `stream_key` 尚不在 `state.streams` 中时直接返回空结果，既未清除旧 `cache.stream_key`，也未释放旧 `cache.paused_snapshot`，导致旧流继续被陈旧 `PaneCache` 引用。
- **精确改造步骤**：
  1. **修改 `src-tauri/src/session/tools.rs`**（`prune_orphan_live_streams_with_grace`，L87-129）：
     - 抽取辅助函数 `collect_referenced_stream_keys(state: &AppState) -> HashSet<String>`：快照所有 `PaneCache` 句柄，逐个短锁读取 `stream_key`，**仅插入非空串**（`!k.is_empty()`）后释放锁；
     - 在持有 `state.streams` 锁期间仅筛选 `!k.starts_with("offline://") && !referenced_keys.contains(*k)` 的候选列表 `Vec<(String, Arc<Mutex<StreamStore>>)>`，**立即释放 `state.streams` 锁**；
     - 在**无 `streams` 锁**状态下，对每个候选：当 `grace.is_zero()` 直接判过期，否则使用 `tokio::time::timeout(Duration::from_millis(50), store_arc.lock()).await` 读取 `g.created_at` 判断 `now.duration_since(g.created_at) >= grace`（避免 `try_lock()` 瞬时冲突漏杀且不违背锁序）；
     - 若存在 `expired_keys`：再次调用 `collect_referenced_stream_keys(state).await` 获取最新引用集合（先释放 `pane_caches` 锁，严守锁序），再锁 `state.streams` 二次确认 `!latest_referenced.contains(&k)` 后 `streams.remove(&k)` 收集进 `to_stop`，释放 `streams` 锁后调用 `stream::stop_stream_stores(to_stop).await`。
  2. **修改 `src-tauri/src/session/pane.rs`**（`sync_pane_query`，L179-198）：
     - 当 `store_opt` 为 `None` 时，不能直接静默返回：先调用 `state.get_pane_cache(&pane_id).await`（仅若已存在缓存），锁定 `cache_arc`：
       - 记录 `let should_prune = !cache.stream_key.is_empty() && !cache.stream_key.starts_with("offline://") && cache.stream_key != stream_key;`
       - 若 `!cache.stream_key.is_empty() && cache.stream_key != stream_key`，将 **`cache.stream_key = String::new()`**（**注意：必须置为空串而非 `stream_key.clone()`**，确保待目标流就绪后下次 `sync_pane_query` 仍触发 `needs_full_rebuild = true` 完成完整初始化），同步清空 `cache.paused_snapshot = None`、`cache.matched_ids.clear()`、`cache.display_slots.clear()`、`cache.stats = None`、`cache.last_scanned_id = 0`；
     - 释放 `cache_arc` 锁后，若 `should_prune`，调用 `prune_orphan_live_streams(&state).await`，随后返回空 `QueryEvalResult`。
  3. **修改 `src-tauri/src/session/stream.rs`**（`start_device_watcher`，L24-56）：
     - 在循环外初始化 `let mut last_orphan_prune = std::time::Instant::now();`；
     - 在每轮循环的 `if let Some(adb) = ...` **之外**（保证无 ADB 时也能回收），当 `last_orphan_prune.elapsed() >= Duration::from_secs(10)` 时更新 `last_orphan_prune = std::time::Instant::now()` 并调用 `super::prune_orphan_live_streams(&state).await`（无任何锁持有）。
- **单测与验收**：
  - 在 `src-tauri/src/session/pane_tests.rs` 新增单测：
    1. 验证后台任务短暂持锁（如 10ms）释放场景下 `prune_orphan_live_streams_with_grace` 能可靠回收孤儿实时流且不误杀 `offline://` 流；
    2. 验证 `PaneCache` 切换到不存在的 `stream_key` 时清除旧 `stream_key`（归为空串）与 `paused_snapshot`，并解除对旧实时流的引用；待新流就绪后可完整触发 `needs_full_rebuild`。

---

#### - [x] R2. 修复虚拟列表在 `softWrap` / 长崩溃堆栈动态测高下的自动贴底（`autoScroll`）失步

- **现状根因**：
  - `src/components/LogViewport.tsx:419-427` 仅在 `[autoScroll, filteredCount, tailSignature, cacheResetKey]` 变化时调用一次 `virtualizer.scrollToIndex(filteredCount - 1, { align: "end" })`；单行预估高 `estimateSize` 约 23px，末尾为 40+ 行崩溃堆栈（实高 600~900px）时，后续 `measureElement` / `ResizeObserver` 撑大 `totalSize`（`scrollHeight`）后不会再补齐 `scrollTop`。
  - `src/components/LogViewport.tsx:380-393` 切换 `softWrap`、缩放 `fontSize` 或调整列宽触发 `virtualizer.measure()` 时未刷新 `programmaticScrollUntilRef`，重排导致的 `scroll` 事件命中 `L680-690`（`!nearBottom && autoScroll && !inProgrammatic`）并误将 `autoScroll` 关闭。
- **精确改造步骤**：
  1. **修改 `src/components/LogViewport.tsx`**：
     - 新增 `autoScrollRef`（实时同步 `autoScroll`）与 `bottomAlignRafRef`（保存待清理的 `requestAnimationFrame` ID，卸载 `useEffect` cleanup 中 `cancelAnimationFrame`）；
     - 提取统一贴底辅助函数 `scrollToBottomSafely()`：
       - 设置 `programmaticScrollUntilRef.current = Date.now() + 320`、`userScrollIntentRef.current = false`；
       - 调用 `virtualizer.scrollToIndex(filteredCount - 1, { align: "end" })`；
       - 取消旧 `bottomAlignRafRef.current`，注册新 `requestAnimationFrame`：回调内再次校验 `autoScrollRef.current && !userScrollIntentRef.current`，若 `el.scrollHeight - el.scrollTop - el.clientHeight > 2`，延长 `programmaticScrollUntilRef.current = Date.now() + 320` 并直接补齐 `el.scrollTop = el.scrollHeight`；
     - 读取 `const virtualizerTotalSize = virtualizer.getTotalSize();`：
       - 在 `useEffect`（依赖 `[autoScroll, filteredCount, virtualizerTotalSize]`）中，当 `autoScroll && filteredCount > 0 && !userScrollIntentRef.current` 且滚动容器 `el.scrollHeight - el.scrollTop - el.clientHeight > 2` 时，设置 `programmaticScrollUntilRef.current = Date.now() + 320` 并将 `el.scrollTop = el.scrollHeight`（解决 Crash 停止输出后长堆栈动态测高卡在半截的问题）；
     - 在 `L380-393` 监听 `fontSize / softWrap / tagWidth / packageWidth / 列显示开关` 调用 `virtualizer.measure()` 的 `useEffect` 中：
       - 若当前 `autoScrollRef.current && filteredCount > 0`，在调用 `virtualizer.measure()` **之前**立即设置 `programmaticScrollUntilRef.current = Date.now() + 320`、`userScrollIntentRef.current = false`，并在 `virtualizer.measure()` 后调用 `scrollToBottomSafely()`（防止切 `softWrap` / 字号误关闭 `autoScroll`）；
     - 保持 `L679-706`（`handleScroll`）及 `onWheel` / `onMouseDown` 对用户主动上滚意图的即时响应，绝不抢回用户主动向上滚动的视口。
- **验收标准**：
  - 开启 `softWrap` 时注入 60 行长堆栈后停止日志流，视口自动完整贴底显示堆栈末尾；
  - `autoScroll === true` 时连续切换 `softWrap`、`Cmd/Ctrl +` / `-` 缩放字号或拖拽 Tag 列宽，`autoScroll` 始终保持开启且停留在底部；
  - 向上滚动鼠标滚轮能立即脱离贴底且不回弹。

---

#### - [x] R3. 修复硬清屏（`clearDevice: true`）窗格关联状态残留、兄弟分屏撕裂与管道旧日志回冒

- **现状根因**：
  - `src-tauri/src/session/device.rs:272-316`：`clear_stream_buffer` 在 `clear_device = true` 时先执行 `guard.clear()` 推进 `next_id`，再执行 `adb logcat -c`，期间 `spawn_logcat_reader` 管道（含 64 KiB `BufReader`）残留的旧日志会以 `>= next_id` 写入回冒；且仅重置传入的单个 `pane_id` 缓存，未广播 `stream-updated` 通知绑定同一 `stream_key` 的其他分屏。
  - `src/hooks/usePaneStreamSync.ts:575-625`：`handleClear` 在 `shouldClearDevice === true` 时未调用 `onStreamResetRef.current()`，也未像 `handleRestart` 那样通过 `window.dispatchEvent` 通知同流兄弟分屏，导致当前窗格书签角标残留 `0/N`、底部详情抽屉保留旧日志、暂停态兄弟分屏滚动时返回空白断层。
- **精确改造步骤**：
  1. **修改 `src-tauri/src/session/device.rs`**（`clear_stream_buffer`，L272-316）：
     - 为命令新增首参数 `app: AppHandle`（由 Tauri 自动注入，不改变前端 `invoke` 参数）；
     - 先短锁 `store_arc` 读取 `(serial, is_offline)` 后**立即放锁**；
     - 定义 `let is_hard_live_clear = clear_device && !is_offline && !serial.starts_with("offline://");`（**严禁对 `offline://` 离线流清空共享缓冲或误清兄弟分屏**）；
     - 若 `is_hard_live_clear`：
       1. 先在无锁状态下执行 `run_adb_capture(&adb, &["-s", &serial, "logcat", "-c"]).await`；
       2. 随后 `tokio::time::sleep(Duration::from_millis(40)).await` 让在途管道旧日志排空写入内存缓冲；
     - 再锁定 `store_arc`：若 `is_hard_live_clear` 则调用 `guard.clear()`，读取最新 `next_id` 后放锁；
     - 清理 `PaneCache`：
       - 若 `is_hard_live_clear`：通过 `state.snapshot_all_pane_caches().await` 遍历**所有** `PaneCache`，凡 `cache.stream_key == stream_key` 均复位 `min_entry_id = next_id`、`max_entry_id = None`、`paused_snapshot = None`、`matched_ids.clear()`、`display_slots.clear()`、`stats = None`、`last_scanned_id = next_id.saturating_sub(1)`；
       - 否则（软清屏或离线流局部清屏）：仅重置指定 `pane_id` 的缓存；
     - 若 `is_hard_live_clear`，通过 `let _ = app.emit("stream-updated", StreamUpdateEvent { stream_key: stream_key.clone(), total_buffered: 0, buffer_bytes: 0, latest_entry_id: next_id.saturating_sub(1), first_entry_id: 0 });` 广播一次更新事件。
  2. **修改 `src/hooks/usePaneStreamSync.ts`**：
     - 在 `handleClear` 中，当 `shouldClearDevice && !capturedStreamKey.startsWith("offline://")` 成功返回 `nextId` 后：
       - 调用 `onStreamResetRef.current()` 清理当前窗格的 `bookmarkedIds`、`expandedFoldIds`、`selectedEntry`、`crashItems`、`bookmarkIndices`；
       - 同步更新当前窗格状态含 `minEntryId: nextId, isPaused: false, pausedMaxId: null`；
       - 派发自定义跨窗格事件 `window.dispatchEvent(new CustomEvent("logcat-stream-cleared", { detail: { streamKey: capturedStreamKey, sourcePaneId: pane.id, nextId } }))`；
     - 新增 `useEffect` 监听 `logcat-stream-cleared`（与现有 `logcat-stream-restarted` 对称）：当收到 `detail.streamKey === streamKey && detail.sourcePaneId !== pane.id` 时，递增 `syncSeqRef`，调用 `onStreamResetRef.current()`，解除暂停并对齐水位 `onUpdatePane({ minEntryId: detail.nextId, isPaused: false, pausedMaxId: null })`，清空 `evalRes` 并递增 `evalVersion`。
- **单测与验收**：
  - 在 `src-tauri/src/session/pane_tests.rs` 补充单测：验证硬清屏后所有绑定同 `stream_key` 的 `PaneCache`（含已暂停带 `paused_snapshot` 的兄弟缓存）均被清零且 `next_id` 单调不回退；验证离线流清屏不清空共享缓冲且不影响兄弟分屏；
  - 实测左右分屏同设备（一侧暂停），另一侧按 `Cmd/Ctrl+K` 硬清屏，两侧书签角标、详情抽屉与视口同步清空无空白断层。

---

#### - [x] R4. 修复 `SettingsModal` 快捷键录制 + `Tab` 切焦 + `Escape` 三层监听穿透丢草稿

- **现状根因**：
  - `src/components/modals/SettingsModal.tsx:261-266` 捕获监听见 `isRecordingKeymapRef.current === true` 直接 `return`；
  - `src/components/modals/settings/SettingsKeymapSection.tsx:190-218` 捕获监听见焦点在 `INPUT`/`TEXTAREA` 时清空录制态后直接 `return`，**未调用 `e.preventDefault()` / `e.stopPropagation()`**；
  - `src/hooks/useGlobalShortcuts.ts:69-75` 冒泡监听见 `hasOpenModal && e.key === "Escape" && !e.defaultPrevented`，直接执行 `onCloseAllModals()` 关闭设置弹窗并丢弃所有未保存草稿。
- **精确改造步骤**：
  1. **修改 `src/components/modals/settings/SettingsKeymapSection.tsx`**（L190-218）：
     - 当 `activeEl` 属于可编辑元素（`INPUT` / `TEXTAREA` / `SELECT` / `isContentEditable`）时：
       - 若按键为 `Escape`（`e.key === "Escape" || e.code === "Escape"`），在清空 `recordingAction` / `findByShortcut` / `errorState` 的同时**必须调用 `e.preventDefault()` 与 `e.stopPropagation()`**，仅消费本次 `Escape` 以退出录制态，不关闭 `SettingsModal`；
       - 若为其他按键（用户已在输入框打字），仅退出录制态并放行该键继续输入（不 `preventDefault`）。
  2. **同步增强防护**：在 `SettingsKeymapSection.tsx` 中注册 `window.addEventListener("focusin", ..., true)`（仅当 `recordingAction !== null || findByShortcut` 激活时挂载）：一旦焦点移入任意可编辑元素，立即清空录制态（`setRecordingAction(null); setFindByShortcut(false);`），从根源消除“焦点在搜索框却仍显示录制中”的状态分裂。
- **验收标准**：
  - 在「设置 → 快捷键」修改若干设置不保存 → 点击某项进入录制态 → 按 `Tab` 将焦点移入搜索框 → 按 `Escape`：仅退出录制态，再按第二次 `Escape` 才走 `SettingsModal` 正常关闭/未保存提示逻辑，绝不会一次性误关弹窗丢失草稿。

---

#### - [x] R5. 补齐「应用存储检查器」系统窗口关闭按钮的未保存 KV 草稿二次确认拦截

- **现状根因**：
  - `src/components/storage/StorageInspectorApp.tsx:243-260` 与 `src/hooks/useToolWindowEnv.ts:162-176` 仅拦截 `Cmd/Ctrl+W`，点击操作系统标题栏红点 / `✕` / `Alt+F4` 会直接销毁窗口并丢失 SharedPreferences / DataStore 未保存修改。
- **精确改造步骤（采用后端 `CloseRequested` 守卫，零扩展 `capabilities/default.json` 权限）**：
  1. **修改 `src-tauri/src/session/mod.rs`**：
     - 在 `AppState` 新增字段 `pub storage_kv_dirty: std::sync::atomic::AtomicBool`（默认 `AtomicBool::new(false)`）。
  2. **修改 `src-tauri/src/tray.rs`**：
     - 为 `TrayState` 新增公开方法 `pub fn is_quitting(&self) -> bool { self.is_quitting.load(Ordering::SeqCst) }`。
  3. **修改 `src-tauri/src/lib.rs`**：
     - 新增命令 `#[tauri::command] fn set_storage_window_dirty(state: tauri::State<'_, AppState>, dirty: bool)` 并注册到 `generate_handler!`；
     - 更新 `close_storage_window`（L321）签名为 `fn close_storage_window(window: tauri::Window, state: tauri::State<'_, AppState>) -> Result<(), String>`，在 `window.close()` **之前**执行 `state.storage_kv_dirty.store(false, Ordering::SeqCst)`（确保用户确认放弃或无草稿时无条件放行）；
     - 在主窗口 `WindowEvent::Destroyed`（L634-641）循环关闭子窗口**之前**，执行 `app_handle_for_close.state::<AppState>().storage_kv_dirty.store(false, Ordering::SeqCst)`，防止主窗口关闭时子窗口被误拦截；
     - 在 `open_tool_window_impl`（L256-296）的 `win.on_window_event` 回调中：
       - 新增 `tauri::WindowEvent::CloseRequested { api, .. }` 分支（仅当 `matches!(get_slot, WindowSlotKind::Storage)`）：
         - 检查 `let st = app_for_close.state::<AppState>();` 且 `st.storage_kv_dirty.load(Ordering::SeqCst) && !app_for_close.state::<tray::TrayState>().is_quitting() && app_for_close.get_webview_window("main").is_some()`；
         - 命中时调用 `api.prevent_close()`，若能取到 `storage` 窗口则发射 `let _ = storage_win.emit("storage-close-requested", ());` 并调用 `unminimize()` / `set_focus()`；
       - 在现有 `WindowEvent::Destroyed` 的 `WindowSlotKind::Storage` 分支同步复位 `st.storage_kv_dirty.store(false, Ordering::SeqCst)`。
  4. **修改 `src/api/tauri.ts`**：
     - 新增封装 `setStorageWindowDirty(dirty: boolean): Promise<void>` 与 `onStorageCloseRequested(cb: () => void): Promise<UnlistenFn>`（保持无顶层副作用）。
  5. **修改 `src/components/storage/StorageInspectorApp.tsx`**：
     - 维护 `kvPendingChangeCountRef` 同步最新 `kvPendingChangeCount`；
     - 新增 `useEffect` 监听 `kvPendingChangeCount > 0`，调用 `setStorageWindowDirty(kvPendingChangeCount > 0).catch(() => {})`（组件卸载 cleanup 中复位 `false`）；
     - 新增 `useEffect` 订阅 `onStorageCloseRequested(() => { if (kvPendingChangeCountRef.current > 0) { setPendingDiscardAction(() => () => { void closeStorageWindow(); }); } else { void closeStorageWindow(); } })`。
- **验收标准**：
  - 在存储检查器中修改某条 SharedPreferences 键值但不保存 → 点击系统窗口关闭按钮 / `Alt+F4` / `Cmd+W` 均弹出「放弃未保存修改」确认框；
  - 点「取消」保留草稿，点「放弃」正常关闭；
  - 在主窗口触发退出应用（`Cmd+Q` / 托盘退出 / 关主窗口）时，不会因存储检查器有草稿而卡死进程退出。

---

#### - [x] R6. 修复中文界面下日志表头（`.log-col-header`）与列宽拖拽线全角字符错位

- **现状根因**：
  - `src/components/LogViewport.tsx:969-1009` 使用 `padOrTruncate(t.colTime, tsWidthChars)`（按 UTF-16 `.length` 补半角空格）拼装表头。中文环境下 `"时间戳"`（`.length = 3`，实宽 `6ch`）补 9 个空格后占据 `15ch`（下方时间列为 `12ch`），导致后续所有表头列与 `.col-resizer` 拖拽线相对日志行整体右偏 3~5 个字符；且开启 `showPid`、关闭 `showTid`（`pidWidthChars = 5`）时表头 `"PID-TID"` 被截成 `"PID-…"`。
- **精确改造步骤**：
  1. **修改 `src/components/LogViewport.tsx`**（L891-892、L961-1010、L1324-1356）：
     - 不再对表头文案调用 `padOrTruncate` 填充空格；每个固定宽度的表头单元格 `.log-col-header-cell` 直接绑定显式 `style={{ width: `${chars}ch` }}`（与下方 `.log-col` 共享 `margin-right: 6px; flex-shrink: 0;`）：
       - Timestamp 列：`width: `${tsWidthChars}ch``（`23ch` for `"datetime"`，`12ch` for `"time"`）；
       - PID 列：`width: `${pidWidthChars}ch``（`11ch` for `showTid`，`5ch` for `!showTid`），且文案在 `!formatting.showTid` 时切换为 `"PID"`（避免截断成 `"PID-…"`）；
       - Tag 列：`width: `${formatting.tagWidth}ch``；
       - Package 列：`width: `${formatting.packageWidth}ch``；
       - Level 徽章占位列保持 `width: 17, marginRight: 8`（与 `.level-col` 严格一致）；
       - Message 列：`flex: 1, minWidth: 0`；
     - 每个定宽表头单元格内将文案包在 `<span className="log-col-header-text">` 中（**不要把 `overflow: hidden` 直接设在 `.log-col-header-cell` 上**，否则会裁切 `right: -4px` 的 `.col-resizer` 拖拽线！）；
     - 同步在正文行的 `.log-col-ts` / `.log-col-pid` / `.log-col-tag` / `.log-col-pkg` 设置对应的 `width: `${chars}ch``（`box-sizing: border-box`），使含全角中文的 Tag/Package 也不会撑偏后续列；同时检查 `.log-col-header` 是否因 `fontWeight: 600` 合成加粗导致 `ch` 宽与正文偏差（必要时改为 `fontWeight: 500` 或 `400` 保持字形步进完全一致）。
  2. **修改 `src/styles/viewport.css`**（L8-39）：
     - `.log-col-header-cell` 保持 `overflow: visible; box-sizing: border-box;`；
     - 新增 `.log-col-header-text { display: block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }`。
- **验收标准**：
  - 切换中/英文界面、修改时间格式（仅时间 / 含日期）、开关 TID 列、拖拽 Tag/Package 列宽、缩放字号（10px–20px）以及日志包含中文 Tag 时，表头文字、拖拽竖线与下方数据列左边界始终像素级垂直对齐。

---

### 批次二（P1 · 性能、跨平台与解析准确性加固）

#### - [x] R7. 缩短 `sync_pane_query` 的 `StreamStore` 持锁窗口，并支持“含已展开折叠组”的尾部增量折叠

- **现状根因**：
  - `src-tauri/src/session/pane.rs:197-253`：`sync_pane_query` 在整个 `evaluate_pane_with_sig`（含大缓冲全量正则过滤、折叠、统计）期间全程独占 `store_arc.lock().await`，直接阻塞 `commit_batch`（实时日志写入）与其他同流分屏的并发查询/切片读取。
  - `src-tauri/src/session/pane.rs:233, 581`：`likely_full_rebuild` 与增量折叠条件均要求 `expanded_set.is_empty()`，只要用户展开了**任意 1 个折叠组**，每 33ms 到达新日志都会退化为 O(N) 全量持锁重建。
- **精确改造步骤**：
  1. **补齐带展开折叠组的增量尾部追加**（`src-tauri/src/session/pane.rs`）：
     - **移除 `pane.rs:233` 中 `likely_full_rebuild` 的 `|| (!cache.compiled_folds.is_empty() && has_expanded_folds)`**（防止展开折叠组后每次新日志仍走重路径）；
     - 将 `pane.rs:581` 条件从 `else if !slots_dirty && !folds_changed && expanded_set.is_empty()` 改为 `else if !slots_dirty && !folds_changed`：
       - **头部淘汰段**：若 `front_evicted_raw > 0`，先检查队首待淘汰槽位是否触及展开态折叠组（`front.folded_expanded == true` 或被淘汰后的新队首破坏了展开组首行归属）：
         - 一旦命中展开组头部淘汰（现实中极罕见），**直接回退全量 slot 重建分支**（保持 `used_incremental_slots = false`，并将 `need_full_slot_rebuild = true` 同步纳入 `front_evicted = u32::MAX as usize` 判定），彻底避免展开组合成标题行 `folded_count = run_len` 与后续 `run_len` 条成员行计数错位；
         - 否则按既有逻辑扣减/弹出普通行与收起态折叠行；
       - **尾部追加段**：遍历 `cache.matched_ids.range(new_start..)`：
         - 若新条目命中折叠规则 `label`：
           - 若尾部当前处于**展开态折叠组内**（从 `display_slots` 末尾反向跳过普通成员行，找到最近的 `folded_label.is_some()` 标题行，确认其 `folded_expanded == true && folded_label.as_deref() == Some(label)` 且其后续普通行数量恰好等于 `header.folded_count`，即中间无非成员行隔断），递增该标题行 `header.folded_count += 1`，并在 `display_slots` 末尾追加一条普通成员 `DisplaySlot`（携带真实 `level_flags`）；
           - 否则若 `display_slots.back()` 是收起态同类折叠行（`!folded_expanded && folded_label.as_deref() == Some(label)`），递增 `folded_count += 1`；
           - 否则压入新折叠槽（若 `expanded_set.contains(&eid)` 则压入展开标题行 `folded_count: 1, folded_expanded: true` + 成员行，否则压入收起行）；
         - 若未命中折叠规则，压入普通行。
     - **注意 `incremental_tail_start_slot`**：增量追加统计时 `incremental_tail_start_slot` 指向新追加的成员行与普通行，合成标题行 `folded_label.is_some()` 不计入 `err_cnt`/`warn_cnt`/`crash_cnt`，天然准确。
  2. **缩短 `StreamStore` 持锁时间并解耦 `count_pane_crashes`**（`src-tauri/src/session/pane.rs`）：
     - 为 `LogSource<'a>` 派生 `#[derive(Clone, Copy)]`，并新增轻量化快照结构体 `struct EvalStoreSnapshot { entries: Vec<Arc<LogEntry>>, total_bytes: usize, backfill_version: u64 }` 及 `LogSource::EvalSnapshot(&'a EvalStoreSnapshot)` 变体（复用与 `PauseSnapshot` 相同的 `id - front.id` O(1) 索引逻辑）；
     - 将 `count_pane_crashes`（`pane.rs:785, 843, 1367`）签名从 `count_pane_crashes(cache: &PaneCache, store: &StreamStore)` 统一重构为 `count_pane_crashes(cache: &PaneCache, source: LogSource<'_>) -> usize`；
     - 在 `sync_pane_query`（L197-253）中：
       - 严格按 `StreamStore -> PaneCache` 锁序获取 `store` 与 `cache_guard` 后先计算 `likely_full_rebuild`（微秒级）；
       - 若 `likely_full_rebuild == true`：若无需使用已有 `paused_snapshot` 且 `store.entries.len() >= HEAVY_SCAN_THRESHOLD`，克隆 `EvalStoreSnapshot`（仅 `Arc::clone` 指针，不拷贝字符串）后**立即显式 `drop(store)` 释放 `StreamStore` 锁**，再仅持 `cache_guard` 进入 `run_cpu_bound` 执行 `evaluate_pane_with_source(...)`；
       - 若 `likely_full_rebuild == false`（常规增量快路径，仅扫描几十条新增日志，耗时微秒级），保持零分配直接跑 `LogSource::Live(&store)`。
- **单测与验收**：
  - 在 `src-tauri/src/session/pane_tests.rs` 新增对比测试：覆盖“展开首组 / 中组 / 尾组 + 持续追加同类 / 异类日志 + 满缓冲头部淘汰（含触及展开组边界）”，逐字段断言增量结果与全新 `PaneCache` 全量重建结果（`display_slots`、`error_count`、`warn_count`、`crash_count`、`markers`）100% 一致。

---

#### - [x] R8. 修复 Linux 便携模式 XDG 环境污染、AppImage 便携探测与桌面启动编辑器路径探测

- **现状根因**：
  - `src-tauri/src/lib.rs:51-115`：`init_linux_portable_xdg_dirs` 通过 `unsafe { std::env::set_var("XDG_*", ...) }` 改写进程环境，但 `tauri-plugin-opener`（`App.tsx:1753`、`App.tsx:2110`、`GuideModal.tsx:832` 的 `openUrl` 及 `xlog.rs:1218` 的 `reveal_in_file_manager`）未还原 `ORIGINAL_LINUX_XDG_ENV`，导致被拉起的宿主机浏览器/文件管理器继承空配置并把缓存写进便携目录。
  - AppImage 运行时 `std::env::current_exe()` 指向只读挂载点 `/tmp/.mount_...`，忽略了 `APPIMAGE` 环境变量指向的真实 `.AppImage` 目录。
  - `src-tauri/src/session/tools.rs:416-419` Linux 下 `resolve_editor_command` 未探测 `~/.local/bin`（JetBrains Toolbox）与 `/snap/bin`。
- **精确改造步骤**：
  1. **封装跨平台可执行基目录探测函数**（`src-tauri/src/lib.rs`）：
     - 新增 `pub(crate) fn resolve_app_base_dir() -> Option<std::path::PathBuf>`：
       - 在 `#[cfg(target_os = "linux")]` 下优先读取 `std::env::var_os("APPIMAGE")`，若非空且对应路径存在，取其 `.parent()`；否则回退 `std::env::current_exe().ok()?.parent()`；
       - 其他平台直接取 `std::env::current_exe().ok()?.parent()`；
     - 将 `lib.rs`（`init_linux_portable_xdg_dirs`、`cached_portable_data_dir`）、`tray.rs:145`（`tray_config_path`）与 `adb.rs:400-409`（便携目录 `adb` 探测）统一改为调用 `crate::resolve_app_base_dir()`。
  2. **Linux 便携模式下单线程安全校验与宿主 opener 环境还原**：
     - 在 `init_linux_portable_xdg_dirs()` 调用 `unsafe { std::env::set_var(...) }` 前，读取 `/proc/self/task` 目录条目数，仅当线程数 `== 1` 时才执行 `set_var`（避免动态库 `.init_array` 构造线程引发 UB）；
     - 新增 `pub(crate) fn is_linux_portable_xdg_active() -> bool`（Linux 下返回 `ORIGINAL_LINUX_XDG_ENV.get().is_some()`，其他平台返回 `false`）；
     - 在 `src-tauri/src/xlog.rs:1218`（`reveal_in_file_manager`）的 `#[cfg(target_os = "linux")]` 分支：当 `crate::is_linux_portable_xdg_active()` 为真时，计算目标目录（文件取 `.parent()`、目录取自身），使用 `tokio::process::Command::new("xdg-open")` + `crate::restore_host_xdg_env(&mut cmd)` + `configure_background_command` + `stdin/stdout/stderr(Stdio::null())` + 异步 `spawn(child.wait())` 回收（非便携模式继续走 `app.opener().reveal_item_in_dir`）；
     - 在 `src-tauri/src/lib.rs` 新增受白名单约束的 `#[tauri::command] async fn open_external_url(app: AppHandle, url: String) -> Result<(), String>` 并注册到 `generate_handler!`：
       - 严格校验 `url == "https://github.com/yinshengpan/logcat-studio" || url.starts_with("https://github.com/yinshengpan/logcat-studio/")`（与 `capabilities/main-opener.json` 一致，拒绝任何其他 URL 或 `-` 选项注入）；
       - Linux 便携模式下使用 `restore_host_xdg_env` + `xdg-open` 拉起，其余平台继续调用 `app.opener().open_url(&url, None::<&str>)`；
     - 在 `src/api/tauri.ts` 新增 `openExternalUrl(url: string)`，并将全库**全部 3 处** `openUrl` 调用统一替换为 `openExternalUrl`：
       1. `src/App.tsx:1753`（顶栏 GitHub 图标）
       2. `src/App.tsx:2110`（更新通知弹窗确认按钮）
       3. `src/components/modals/GuideModal.tsx:832`（使用指南 GitHub 按钮）
  3. **补齐 Linux 外部编辑器路径探测**（`src-tauri/src/session/tools.rs:416-419`）：
     - 在 `#[cfg(target_os = "linux")]` 分支，当 `program` 为不含 `/` 的裸命令名且在当前 `PATH` 中找不到可执行文件时，按序探测 `~/.local/bin`、`/usr/local/bin`、`/usr/bin`、`/snap/bin`、`~/.nix-profile/bin` 下的文件（检查 `is_file()` 与可执行权限位 `mode & 0o111 != 0`），命中则返回绝对路径。
- **单测与验收**：
  - 为 `resolve_app_base_dir`、外部 URL 白名单校验函数与 Linux 编辑器路径解析补充单元测试。

---

#### - [x] R9. 修复 Mars Xlog 文本导入时区丢弃、正文末尾 `]` 误裁剪、单条续行无上限并优化大文件流式导入

- **现状根因**：
  - `src-tauri/src/logcat_io.rs:333-339`：`MARS_XLOG_RE` 用非捕获组 `(?:[+-][0-9]+(?:\.[0-9]+)?\s+)?` 丢弃了时区偏移，导致海外日志全部按宿主机本地时区偏移错位；
  - `src-tauri/src/logcat_io.rs:549-555`：Mars Xlog 正文仅带前置 `[` 无闭合 `]`，`inner.strip_suffix(']')` 会把合法业务文本（如 JSON 数组 `[{"id":1}]`、`tags=[a,b]`）末尾 `]` 截断损坏；
  - `src-tauri/src/logcat_io.rs:575-579`：`parse_plain_text_logcat` 续行拼接无字节上限，异常文本可合并出单条上百 MB 消息卡死 IPC；
  - `src-tauri/src/logcat_io.rs:280-303`：`import_logcat_auto` 导入非 JSON 纯文本日志时先整文件读入 `Vec<u8>` 再 `String::from_utf8_lossy` 复制整串，256 MB 日志导入峰值内存达 3~4 倍（~1 GB）。
- **精确改造步骤**：
  1. **修正 `MARS_XLOG_RE` 时区捕获与精确索引**（`src-tauri/src/logcat_io.rs:333-339, 545-570`）：
     - 将时区组改为捕获组：`(?:([+-][0-9]+(?:\.[0-9]+)?)\s+)?`；
     - 同步更新捕获组索引：`[1]=level`、`[2]=date`、`[3]=tz_opt`（用 `c.get(3).map(|m| m.as_str())`）、`[4]=time`、`[5]=pid`、`[6]=tid`、`[7]=tag`、`[8]=msg`；
     - 新增 `parse_xlog_datetime(year_str: &str, mm_dd: &str, tz_opt: Option<&str>, hms_frac: &str) -> Option<(i64, u32)>`：
       - 若 `tz_opt` 存在（如 `+8.0`、`-5.0`、`+5.5`、`+0`），将浮点小时数换算为 `offset_secs = (hours * 3600.0).round() as i32`（校验 `(-86399..=86399).contains(&offset_secs)`），通过 `chrono::FixedOffset::east_opt(offset_secs)` 与 `NaiveDateTime` 计算准确 UTC Unix 秒与纳秒；
       - 若 `tz_opt` 为 `None`，回退 `parse_local_datetime`。
  2. **修正 Xlog 正文括号剥离算法**（`src-tauri/src/logcat_io.rs:549-555`）：
     - 提取纯函数 `strip_xlog_message_brackets(msg_raw: &str) -> &str`：
       - 若不以 `'['` 开头，原样返回 `msg_raw`；
       - 取 `inner = &msg_raw[1..]`；
       - 仅当 `inner.ends_with(']')` 且遍历 `&inner[..inner.len() - 1]` 统计 `[`（`+1`）与 `]`（`-1`）嵌套深度**全程 `>= 0` 且结束时 `== 0`** 时，才返回 `&inner[..inner.len() - 1]`（确认为自定义外层成对包裹）；否则返回 `inner`（完整保留 JSON 数组 `[{"id":1}]`、字段 `tags=[a,b]` 的末尾 `]`）。
  3. **限制单条续行字节上限 + 流式读取纯文本大文件**（`src-tauri/src/logcat_io.rs:280-303, 575-605`）：
     - 新增常量 `const MAX_OFFLINE_ENTRY_MESSAGE_BYTES: usize = 4 * 1024 * 1024;`（与 `parser.rs:347` 对齐）；
     - 续行追加时若 `prev.message.len() >= MAX_OFFLINE_ENTRY_MESSAGE_BYTES` 直接跳过；若追加本行将超出上限，按 UTF-8 字符边界安全截断可容纳前缀并附加一次 `"\n... [truncated]"`；
     - 新增流式解析函数 `parse_plain_text_logcat_reader<R: std::io::BufRead>(reader: R, max_bytes: u64) -> Result<Vec<LogEntry>, String>`（基于 `read_until(b'\n', &mut line_buf)` 复用单行字节缓冲并累计读取字节数守住 `MAX_IMPORT_FILE_BYTES` 上限，保留 `parse_plain_text_logcat(raw: &str)` 委托它保持测试兼容）；
     - 在 `import_logcat_auto`（L280-303）中：对于非 `.logcat`/`.json` 扩展名文件，先校验 `metadata.is_file()` 与 `len <= MAX_IMPORT_FILE_BYTES`，用 `BufReader` 窥视前 256 字节跳过可选 UTF-8 BOM 与空白后检查首字符是否为 `{`：若为 `{` 尝试 JSON 解析（失败再回退流式纯文本），否则直接流式逐行解析（峰值内存降低 60%+）。
- **单测与验收**：
  - 在 `src-tauri/src/logcat_io.rs` `#[cfg(test)]` 新增单测：
    1. 验证 `+8.0`、`-5.0`、`+5.5` 时区 Xlog 行换算为精确 UTC Unix 秒（与宿主机时区无关）；
    2. 验证 `[[{"id":1}]` → `[{"id":1}]`、`[tags=[a,b]` → `tags=[a,b]`、`[hello world]` → `hello world`、`[foo [bar] baz]` → `foo [bar] baz` 全部 4 类括号边界；
    3. 验证超长续行在 `4 MiB` 处按 UTF-8 边界安全截断且不 OOM；
    4. 验证无后缀/带 BOM 的 JSON 文件与普通 `.txt` 经流式 `import_logcat_auto` 均可正确导入。

---

#### - [x] R10. 修复 Windows WinGet 符号链接 `scrcpy.exe` 版本探测缺 DLL 失败

- **现状根因**：
  - `src-tauri/src/session/scrcpy.rs:133-153, 247-260`：`resolve_scrcpy_path` 命中 `%LOCALAPPDATA%\Microsoft\WinGet\Links\scrcpy.exe` 符号链接，而 `probe_scrcpy_version` 直接以符号链接启动且未设置 `current_dir`（对比 `spawn_and_probe` 调用了 `resolve_windows_working_dir`），导致找不到同级 `SDL2.dll` 返回 `None`，静默禁用 UHID 键盘与 `--no-audio` 降级。
- **精确改造步骤**：
  1. **修改 `src-tauri/src/session/scrcpy.rs`**：
     - 在 `resolve_scrcpy_path()`（L133-146）命中候选路径后，在 `#[cfg(target_os = "windows")]` 下调用 `std::fs::canonicalize(&candidate).map(strip_windows_verbatim_prefix).unwrap_or(candidate)` 解析真实目标可执行路径；
     - 同时在 `probe_scrcpy_version(path)`（L247-260）中，在 `#[cfg(target_os = "windows")]` 下通过 `resolve_windows_working_dir(path)` 设置 `cmd.current_dir(dir)`（双保险，兼容任意快捷方式/符号链接）。
- **验收标准**：
  - Windows 通过 `winget install Genymobile.scrcpy` 安装时，`detect_scrcpy` 正常返回真实路径与版本号，`launch_scrcpy` 正常启用真机 UHID 键盘与音频降级重试。

---

#### - [x] R11. 加固工作区恢复完整性、配置导入合并保护与存储溢出提示

- **现状根因**：
  - `src/hooks/useWorkspacePersistence.ts:57-88`：`createInitialWorkspace` 未递归校验 `SplitNode` 全部叶子是否存在于 `migratedPanes`，未剔除孤儿 `panes`，且非 `"standard"` 预设缺少 `FormattingOptions` 字段默认值补全。
  - `src/hooks/useWorkspacePersistence.ts:246-261`：`QuotaExceededError` 二次写入失败静默吞错无提示；`StorageInspectorApp.tsx:169` 的 `logcat_studio_storage_sql_history_v1` 数据库键数无上限。
  - `src/hooks/useWorkspacePersistence.ts:349-355`：导入团队配置时 `setAliases((prev) => ({ ...prev, ...parsed.aliases }))` 会用模板里的空 `"mine": []` 覆盖本机已自动探测的包名且不再触发重探测；`src/utils/configBackup.ts:267-296` 未校验导入正则规则的语法合法性。
  - `src/main.tsx:166-175`：独立工具窗口异常兜底页展示「重置工作区并重载」，点击会误清主窗口 `logcat_studio_workspace_v1`。
- **精确改造步骤**：
  1. **修改 `src/utils/splitTree.ts` & `src/utils/splitTree.test.ts`**：
     - 新增纯函数 `pruneSplitTree(node: SplitNode, validPaneIds: ReadonlySet<string>): SplitNode | null`：递归裁剪无效叶子，若 `split` 仅一侧存活则提升存活侧节点，双侧皆空返回 `null`；补充单测覆盖缺叶子修复、嵌套分屏上提与全空返回 `null`。
  2. **修改 `src/hooks/useWorkspacePersistence.ts`**：
     - 在 `createInitialWorkspace()` 中：
       - 对每个 `pane` 统一按 `preset === "compact" ? COMPACT_FORMATTING : STANDARD_FORMATTING` 做浅合并兜底（`{ ...baseFmt, ...pane.formatting }`）；
       - 用 `pruneSplitTree(tb.root, validPaneIdSet)` 修正每个 `tab.root`，过滤返回 `null` 的坏标签；若 `tb.activePaneId` 不在存活叶子中则回退为 `collectPaneIds(nextRoot)[0]`；
       - 收集所有 `validTabs` 引用的 `paneId` 集合，仅保留被引用的 `panes`，彻底清理孤儿窗格；
     - 在 `writeWorkspaceToStorage` 内层 `catch` 失败时，通过节流 ref（每 30s 最多提示一次）调用 `showAppToast(tRef.current.toastStorageQuotaExceeded, 4500)`（在 `src/i18n.ts` 的 `en`/`zh` 新增该文案）；
     - 在 `handleImportConfig` 合并 `aliases` 时：对每个 `[k, v]`，若 `k === "mine"` 且导入的 `v.length === 0` 而本机 `prev.mine?.length > 0`，保留本机 `prev.mine`。
  3. **修改 `src/utils/configBackup.ts` & `src/utils/configBackup.test.ts`**：
     - 在校验导入的 `foldRules` / `highlightRules` 时，当 `kind === "regex"`（或高亮规则为正则模式）时，用 `try { new RegExp(pattern); } catch { return false; }` 过滤非法正则规则，并补充单测。
  4. **修改 `src/components/storage/StorageInspectorApp.tsx`**（约 L185-210）：
     - 为 `logcat_studio_storage_sql_history_v1` 设定上限 `MAX_SQL_HISTORY_DBS = 40`，写入时刷新当前键至对象末尾（LRU），超限时淘汰最早键。
  5. **修改 `src/main.tsx`**（`RootErrorBoundary`，约 L166-175）：
     - 独立工具窗口（`windowKind !== null`）渲染异常兜底页隐藏「重置工作区并重载」按钮，仅保留「重新加载」。
- **单测与验收**：
  - `src/utils/splitTree.test.ts` 与 `src/utils/configBackup.test.ts` 新增用例全过，`pnpm check` 零错零警。

---

#### - [x] R12. 加固 SQLite `-journal` & 活跃写入撕裂检测、应用名负缓存、`adb_cache_gen` 入表校验与错误上报

- **现状根因**：
  - `src-tauri/src/session/storage_inspector.rs:384-412, 539-645`：拉取/拷贝 SQLite 时仅处理 `-wal`，遗漏传统回滚模式（`DELETE`/`PERSIST`）的 `{db}-journal`；且活跃 checkpoint 下 `.db` 与 `-wal` 分两次 `adb` 拉取可能因 WAL salt 变更而静默丢失最新提交（不抛 `malformed`）。
  - `src-tauri/src/session/adb_tools.rs:703-723, 766-850, 884`：`extract_single_app_label` 未短路系统框架资源（`res_id >> 24 == 0x01`），且解析失败返回 `None` 时未写入 `app_label_cache` 负缓存。
  - `src-tauri/src/session/stream.rs:31-51, 95-145`：`ensure_stream_started` 在插入 `streams` 前未校验 `adb_cache_gen`（并发 `set_adb_path` 可能混跑新旧 `adb` 导致 5037 互踢）；无可用 `adb` 时 `start_device_watcher` 直接跳过不向前端同步空在线设备列表。
  - `src/hooks/useDeviceEvents.ts:91` 与 `src/hooks/usePaneStreamSync.ts:387` 静默 `.catch(() => {})` 吞掉异常。
- **精确改造步骤**：
  1. **修改 `src-tauri/src/session/storage_inspector.rs`**（L375-412、L515-645）：
     - `copy_local_sqlite_to_temp` 与 `storage_open_sqlite`（设备拉取与本地打开分支）伴随检查并拷贝/拉取 `{path}-journal`（沿用 `MAX_SQLITE_FILE_BYTES` 上限，远端/本地不存在时静默忽略；本地存在 `-wal` **或** `-journal` 时均走临时副本重放，绝不修改用户原目录）；
     - 设备拉取分支在拉取 `.db` 之前与拉取完伴随文件之后，分别通过轻量 `stat -c '%s %Y'`（失败时退化 `None` 不阻断）读取远端 `.db` 与 `-wal` 指纹：若前后指纹发生变化且 `attempt == 0`，自动清理本次临时目录并重试一次拉取；
     - 将现有 `retryable` 条件扩展为 `attempt == 0 && (has_wal || has_journal)`。
  2. **修改 `src-tauri/src/session/mod.rs` & `src-tauri/src/session/adb_tools.rs`**（**同步更新全部缓存访问点**）：
     - `session/mod.rs:607`：将 `AppState::app_label_cache` 类型从 `Mutex<HashMap<(String, String, bool), String>>` 升级为 `Mutex<HashMap<(String, String, bool), Option<String>>>`；
     - `adb_tools.rs` `extract_single_app_label` 的 `AxmlLabel::ResId(res_id)` 分支顶部增加短路：`if (res_id >> 24) == 0x01 { return None; }`（跳过最高 64 MB 的 `unzip -p`）；
     - `adb_tools.rs:766, 820-845`（`adb_get_app_labels`）：读取命中 `Some(Some(label))` 返回、命中 `Some(None)` 直接跳过不再拉取；写入时只要成功拿到 `apk`，无论 `label_opt` 是 `Some` 还是 `None` 均写入 `app_label_cache`；
     - **`adb_tools.rs:884-891`（`adb_get_package_info`，勿漏！）**：同步调整缓存读取，优先查 `key_zh` 为 `Some(Some(s))`，再回退 `!key_zh` 为 `Some(Some(s))`，否则为空串（`adb_tools.rs:968, 1007` 与 `device.rs:142` 的 `.retain` 仅按 key 过滤不受影响）。
  3. **修改 `src-tauri/src/session/stream.rs`**（L24-56、L95-145）：
     - 在 `ensure_stream_started` 中将获取 `adb_path` → 构造 `StreamStore` → 二次加锁校验与插入包入最多 2 次循环：调用 `state.get_adb_path().await` 前读取 `let adb_gen = state.adb_cache_gen.load(Ordering::SeqCst);`，二次锁定 `state.streams` 后复核 `state.adb_cache_gen.load(Ordering::SeqCst) == adb_gen`，若已变更则释放 `streams` 锁重取最新 `adb_path`；
     - 在 `start_device_watcher` 中，当 `state.get_adb_path().await` 返回 `None` 时：若 `!last_online_serials.is_empty()` 则清空并调用 `super::prune_disconnected_device_caches(&state, &[]).await`，再读取 `offline_devices` 序列化对比 `last_snapshot` 推送 `devices-changed`（清除前端幽灵在线设备）。
  4. **修改 `src/hooks/useDeviceEvents.ts`（L69-94）与 `src/hooks/usePaneStreamSync.ts`（L387-389）**：
     - `useDeviceEvents.ts`：`setAdbPath` 失败的 `.catch((e) => ...)` 中清空 `setAdbPathResolved(null)` / `setAdbSourceResolved(null)` 并调用 `showAppToast(tRef.current.toastActionFailed(String(e)), 4000)`；
     - `usePaneStreamSync.ts`：`syncPaneQuery` 的 `catch (e)` 中，若当前为离线流（`capturedStreamKey.startsWith("offline://")`）或暂停态（`isPausedRef.current`），调用 `showPaneToastRef.current(t.toastActionFailed(String(e)))`。
- **单测与验收**：
  - 在 `adb_tools.rs` 补充 `0x01` 框架资源短路与负缓存逻辑单测；在 `storage_inspector.rs` 补充含 `-journal` 本地数据库不修改原目录的只读打开测试。

---

### 批次三（P2 · 核心调试体验与产品闭环升级）

#### - [x] R13. 打通 R8 Retrace 弹窗、Crash 汇总抽屉与详情搜索态的 `(File.kt:42)` 堆栈源码点击跳转闭环

- **现状根因**：
  - `src/App.tsx:2082-2088` 将 Retrace 还原结果直接传给 `JsonViewerModal`，未接入 `STACK_LINK_RE` / `openStackLocation`；
  - `src/components/CrashSummaryDrawer.tsx:255` 展开的 `<pre className="crash-item-detail mono">{item.message}</pre>` 不可点击跳源码；
  - `src/components/LogDetailDrawer.tsx:161-170` 切换/重载 `mapping.txt` 后未清除旧 `retracedText` 缓存，且 `L707-720` 输入详情搜索词时走纯文本 `JsonCodeView` 退化丢失堆栈点击链接。
- **精确改造步骤**：
  1. **增强 `src/components/JsonCodeView.tsx`**（保持 `src/utils/stackLink.ts` 纯工具模块文件名与 `stackLink.test.ts` 不变）：
     - 新增可选 prop：`stackLinkConfig?: { externalEditorCmd: string; projectRoot: string; t: I18nMessages; onToast: (msg: string) => void }`；
     - 当 `!isJson && stackLinkConfig && text.length <= MAX_SYNTAX_HIGHLIGHT_CHARS` 时：按行识别 `STACK_LINK_RE` 区间并与 `matches` 搜索高亮区间叠加渲染——命中堆栈帧片段渲染为 `<span className="stack-link" role="link" tabIndex={0}>`（内部仍嵌套搜索 `<mark>` 高亮，点击或按 `Enter` 调用 `openStackLocation(...)` 并用 `onToast` 反馈，且保留纯文本复制无干扰）。
  2. **接入 `src/components/modals/JsonViewerModal.tsx`（L269）与 `src/App.tsx`（L2082-2088）**：
     - `JsonViewerModal` 新增可选 props `enableStackLinks?: boolean`、`externalEditorCmd?: string`、`projectRoot?: string`、`onToast?: (msg: string) => void` 并透传给 `JsonCodeView`；
     - `src/App.tsx:2082-2088` 渲染 Retrace 弹窗时传入上述 4 项 props。
  3. **接入 `src/components/CrashSummaryDrawer.tsx`（L255）**：
     - 新增 props `externalEditorCmd`、`projectRoot`、`onShowToast`（从 `LogcatPane.tsx` 透传），在 L255 的 `<pre className="crash-item-detail mono">` 中渲染 `<JsonCodeView text={item.message} isJson={false} matches={[]} activeHit={-1} stackLinkConfig={...} />`。
  4. **修复 `src/components/LogDetailDrawer.tsx`（L155-170、L707-722）**：
     - 从 `App.tsx` → `LogcatPane.tsx` → `LogDetailDrawer.tsx` 透传 `mappingReloadTick`（切换/重载 `mapping.txt` 时递增），将其加入 `LogDetailDrawer.tsx:162` 清空 `retracedText` 的 `useEffect` 依赖数组；
     - L707-722 非 JSON 分支统一通过增强后的 `JsonCodeView` 渲染，使输入搜索关键词时依然保留可点击堆栈源码链接。
- **验收标准**：
  - 对混淆崩溃点击 Retrace 后，弹窗内还原出的 `(MainActivity.kt:88)` 呈蓝色下划线可点击直达外部编辑器；
  - 底部「崩溃汇总」展开堆栈与「日志详情」输入搜索关键词时，堆栈帧均可点击跳转源码；
  - 更换或重载 `mapping.txt` 后，日志详情抽屉自动清除旧 Retrace 结果。

---

#### - [x] R14. 补齐「分屏 / 页内查找」可视化入口，并接通「按包名直达应用存储检查器」跨窗口联动

- **现状根因**：
  - 向右/向下分屏与页内查找目前零鼠标入口，仅靠快捷键触发（解绑后彻底不可达）；
  - `StorageWindowLaunch.packageName` 已在后端和 `StorageInspectorApp.tsx:651` 完整实现，但全站 3 处 `openStorageWindow` 调用均未传入 `packageName`；且 `StorageInspectorApp` 的包名列表缺少手动刷新按钮。
- **精确改造步骤**：
  1. **补齐分屏与页内查找 UI 入口**：
     - **`src/App.tsx`**：在标签页右键菜单 `tabCtxMenu`（L2134-2207）中新增「向右分屏」与「向下分屏」菜单项（调用现有 `splitPane(tabCtxMenu.tabId, targetTab.activePaneId, "horizontal" | "vertical")`，右侧附当前快捷键提示）；
     - **`src/components/LogcatPane.tsx`**：
       - 在窗格左侧工具栏顶部区域新增「页内查找」图标按钮（`lucide-react` `Search`，高亮 `pane.findOpen` 激活态，Tooltip 使用 `withShortcutTooltip(parseTooltipContent(t.findInViewTitle).label, resolvedKeymap.findInPane)`）；
       - 在窗格顶栏右侧关闭分屏按钮旁新增轻量「向右分屏 / 向下分屏」图标按钮（`Columns2` / `Rows2`，附 `withShortcutTooltip` 动态快捷键 Tooltip，由 `App.tsx` 透传 `onSplitHorizontal` / `onSplitVertical`）。
  2. **全链路接通「按包名直达应用存储检查器」**：
     - **`src/components/LogContextMenu.tsx`**（应用调试分组内，约 L371-395）：当 `isLiveDeviceOnline && hasValidPkg` 时，新增菜单项「检查应用存储（SQLite / SP / DataStore）」，点击调用 `openStorageWindow({ serial: deviceSerial, packageName: basePkg })`；
     - **`src/components/modals/adb/AdbAppsSection.tsx`**（L799 `adbToolsActFilterLogcat` 按钮旁）：新增「检查存储」按钮（`Database` 图标），点击调用 `openStorageWindow({ serial, packageName: selectedPkg })`；
     - **`src/App.tsx`**（L1660-1673 顶栏数据库图标）：当活跃窗格处于在线设备时，若查询中存在单一明确包名（或选中日志行带有效 `packageName`），自动作为 `packageName` 透传给 `openStorageWindow({ serial: s, packageName })`；
     - **`src/components/storage/StorageInspectorApp.tsx`**：在包名下拉框旁新增「刷新应用列表」图标按钮，重拉当前设备包名候选。
  3. **同步更新 `src/i18n.ts`**（`en` & `zh`）新增按钮与菜单文案。
- **验收标准**：
  - 不使用任何快捷键即可通过鼠标完成向右/向下分屏、打开页内查找；
  - 在日志右键或 ADB 工具箱应用详情点击「检查应用存储」，立即打开/聚焦存储检查器窗口并自动选中目标设备与该包名完成数据库/SP/DataStore 扫描。

---

#### - [x] R15. 查询引擎语义对齐、自动补全排序与右键过滤表达式打磨

- **现状根因**：
  - `src-tauri/src/query.rs:875`：`FilterKey::Line` 与 `FilterKey::Message` 相同仅匹配 `message`，未匹配 `tag` / `package_name` / `process_name`；
  - `src-tauri/src/query.rs:677-695`：`parse_time_bound_sec` 不支持 `.mmm` 毫秒后缀，且纯 `HH:MM:SS` 固定使用宿主机今日日期，导入历史日期离线文件时恒无匹配；
  - `src/utils/querySyntax.ts:310-352`：`package:`/`tag:`/`process:` 补全仅子串过滤未做前缀匹配优先排序，`process:` 缺 `quoteQueryValue`；
  - `src/components/QueryBar.tsx:333-360`：点击未配置 `mine` 补全项（文案提示 `"未配置 — 点击绑定"`）仅插入 `package:mine ` 而未打开 `PackageAliasesModal`；粘贴完整查询后误弹补全导致紧接按 `Enter` 改写末尾词项；
  - `src/components/LogContextMenu.tsx:260-340, 483-517`：右键时间筛选插入 10 位 Unix 秒戳且重复点击不互斥替换旧 `from:`/`to:`；右键追加 `-tag=:`/`-package:`/`tag=:`/`pid:` 在原查询含顶层 `|` 时未自动补括号，导致布尔优先级错位。
- **精确改造步骤**：
  1. **修改 `src-tauri/src/query.rs` & `src-tauri/src/session/pane.rs`**：
     - `query.rs:875`：`FilterKey::Line` 拆出独立分支，匹配 `entry.message || entry.tag || entry.package_name || entry.process_name`（与 `Predicate::AnyText` 一致，区别于 `message:` 仅查正文）；
     - 新增确定性时间边界枚举 `enum TimeBound { Absolute(i64), TimeOfDay(chrono::NaiveTime) }` 替换 `Predicate::FromTime` / `ToTime` 的裸 `i64`：
       - `parse_time_bound` 剥离可选 `.ddd...` 小数毫秒后缀，兼容 `Unix 秒`、`YYYY-MM-DD[ T_]HH:MM:SS[.mmm]`（→ `Absolute`）与 `HH:MM:SS[.mmm]`（→ `TimeOfDay`）；
       - 扩展 `CompiledQuery::matches_with_anchor(&self, entry, aliases, now_sec, anchor_date: Option<chrono::NaiveDate>) -> bool`（保留原 `matches(...)` 作为委托 `anchor_date = None` 的薄包装，零破坏所有既有单测）：遇到 `TimeOfDay(nt)` 时，使用 `anchor_date.unwrap_or_else(|| Local::now().date_naive())` 组合计算本地 Unix 秒；
       - 在 `session/pane.rs` 求值前，若 `compiled` 含 `TimeOfDay` 边界，从当前数据源末尾向前取最近一条 `timestamp_sec > 0` 条目的本地日期作为 `anchor_date` 传入（离线历史日志的 `from:14:20:00` 精准生效）。
  2. **修改 `src/utils/querySyntax.ts` & `src/components/QueryBar.tsx`**：
     - 抽离通用排序函数 `sortByPrefixFirst(list, prefix)`：对 `package:`、`tag:`、`process:` 候选统一按**前缀匹配（`startsWith`）优先 → 字典序**排序后再 `.slice(0, 25)`；`process:` 补全的 `insertText` 调用 `quoteQueryValue(p)`；
     - 在 `AutocompleteItem` 新增 `isUnconfiguredAlias?: boolean`；`QueryBar.tsx:333` `applyAutocomplete` 命中 `item.isUnconfiguredAlias` 时，完成插入并立即调用 `onOpenAliasesModal()` 打开别名绑定弹窗；
     - 在 `QueryBar.tsx` 的 `<input>` 增加 `onPaste` 处理：置 `justPastedRef.current = true`（在紧随的 `onChange` 消费后清零），粘贴时不自动弹出补全下拉，防止粘贴完整查询后按 `Enter` 被首条补全改写。
  3. **修改 `src/utils/querySyntax.ts` & `src/components/LogContextMenu.tsx`**：
     - 在 `src/utils/querySyntax.ts` 新增三个纯函数（均配单测）：
       - `appendAndCondition(prevQuery: string, clause: string): string`：若 `prevQuery` 含顶层 `|`（不在引号或括号内），自动包裹为 `(${prevQuery}) ${clause}`，否则拼接 `${prevQuery} ${clause}`；
       - `setTimeBoundsQuery(prevQuery: string, bounds: { from?: string; to?: string }): string`：词法移除已有顶层 `from:` / `to:` 并在末尾互斥写入新边界（保留外层 `|` 保护）；
       - `setPidFilterQuery(prevQuery: string, pid: number | null): string`：替换或清除已有顶层正向 `pid:` 词项（供右键「只看 PID」与 R16 进程重启切换 PID 复用，避免叠加两个互斥 `pid:`）；
     - `LogContextMenu.tsx` 的时间右键操作先校验 `entry.timestampSec > 0`，格式化为可读时间（与本地今日同日用 `HH:MM:SS`，跨日用 `YYYY-MM-DD_HH:MM:SS`）并调用 `setTimeBoundsQuery`；右键 `tag=:` / `-tag=:` / `tid:` / `-package:` 统一调用 `appendAndCondition`，`pid:` 调用 `setPidFilterQuery`。
- **单测与验收**：
  - 在 `src-tauri/src/query.rs` 补充 `line:`、`from:` 带 `.mmm` 毫秒与跨天离线日志 `anchor_date` 单测；
  - 在 `src/utils/querySyntax.test.ts` 补充前缀优先排序、`appendAndCondition`（顶层 `|`、引号内 `|`、嵌套括号）、`setTimeBoundsQuery` 与 `setPidFilterQuery` 单测。

---

#### - [x] R16. 高频交互、IME 守卫、PID 跟随、批量文件闭环与样式细节打磨

- **精确改造步骤（6 处独立小切口，可合并一次性交付）**：
  1. **补齐三处输入法（IME）`Escape` 守卫**：
     - `src/components/modals/adb/AdbExplorerSection.tsx:1024-1033`（`mkdirName` 输入框 `onKeyDown`）；
     - `src/components/storage/StorageInspectorApp.tsx:1809-1820`（SQLite 表筛选框 `onKeyDown`）；
     - `src/components/storage/StorageInspectorApp.tsx:2044-2051`（KV 键值筛选框 `onKeyDown`）；
     - 统一在 `onKeyDown` 入口顶部提前拦截 `if (e.nativeEvent.isComposing || e.keyCode === 229) return;`，确保中文拼词按 `Esc` 取消候选词时不清空筛选或关闭新建栏。
  2. **修复满缓冲前部淘汰时页内查找 `activeFindPos` 游标漂移**：
     - `src/hooks/usePaneSearch.ts:125-144`：接收 `frontEvicted` 入参并在 `evalVersion` 变化时按 `frontEvicted`（非哨兵值时）先对既有 `findHits` 同步做本地偏移过滤（`hits.map(idx => idx - frontEvicted).filter(idx => idx >= 0)`），同时将 `activeFindPos` 减去被移出的前部命中数并记录偏移锚点，消除 150ms 节流窗内的高亮/标尺错位；后端 `findInPane` 返回时优先保持原锚定条目下标不静默向后跳项。
  3. **折叠行/横幅行键盘选区联动 & 应用重启 PID 跟随**：
     - `src/components/LogViewport.tsx:1132-1215`：为 `folded-row` 与 `banner-row` 补齐 `selected` 类名（当 `isRowSelected` 为真）及点击选区处理；当焦点在 `viewportWrapperRef` 且选中行为 `folded-row` 时，按 `Enter` / `Space` 调用 `onToggleFoldGroup(entry.id)` 展开/收起；
     - 在 `banner-row`（`entry.entryType === "process_started"` 且 `entry.pid > 0`）上渲染可点击 PID 芯片按钮，点击调用 R15 的 `setPidFilterQuery(q, entry.pid)` 一键切换至新进程 PID；且在 `LogContextMenu.tsx` 对含正向 `pid:` 过滤的窗格执行 `restart` / `clear_data_restart` 成功后，弹出提示或自动清除过期旧 `pid:`（避免应用重启后画面“假死”）。
  4. **Xlog 批量目录解密打开入口 & 多文件拖放全量注册**：
     - `src/components/modals/XlogDecodeApp.tsx:1331-1342`：当 `result.outputFiles.length > 1` 时，展示「打开最新日志」主按钮并可展开已解密文件列表逐个点击「在主窗口打开」（调用既有 `openLogFileInMain`）；
     - `src/components/storage/StorageInspectorApp.tsx:696` 与 `src/App.tsx:1132`：拖入多个受支持文件（`.db`/`.xml`/`.preferences_pb` 等）时循环注册全部合法文件而非仅取 `paths[0]`。
  5. **样式层叠、窄分屏/状态栏防裁切与字体变量统一**：
     - `src/components/LogViewport.tsx:1266-1273` & `src/styles/viewport.css`：高亮规则行改写为 CSS 自定义属性 `style={{ "--row-hl-bg": `${hlColor}28`, "--row-hl-border": hlColor } as React.CSSProperties}` + `.log-row.hl-matched` 类名，确保 `.log-row:hover` 与 `.log-row.bookmarked` 层叠优先级不被内联 `background` 吞没；
     - `src/styles/layout.css:292-360`：保证 `.pane-header` 最右侧关闭分屏按钮设置 `flex-shrink: 0`，窄分屏下由 `.query-bar-wrap` / `.alias-pill-group` 优先收缩；
     - `src/styles/layout.css:815-845`：`.app-statusbar` 左右 `.status-group` 增加防溢出收敛——左侧可变长状态信息（如 R8 Mapping 统计、重连提示）设置 `min-width: 0; overflow: hidden; text-overflow: ellipsis;`，右侧核心计数（`E:/W:`）与语言/操作按钮设 `flex-shrink: 0`，避免录屏计时 + 重连徽标 + R8 Mapping + `Δ Time` 同屏时把右侧按钮挤出视口；
     - `src/styles/layout.css:455`：`.query-highlight-layer, .query-input-real` 统一使用 `font-family: var(--font-mono);`（与 `tokens.css` 完全对齐）；
     - `src/components/SplitView.tsx:47-55, 94-119`：将鼠标拖拽钳制范围与 `aria-valuemin`/`aria-valuemax` 及键盘调节统一为 `[0.15, 0.85]`（`15`–`85`），并给 `mousemove` 加上 `requestAnimationFrame` 合帧（卸载时清理 `rAF`）。
  6. **细节修补**：
     - `src/App.tsx:783`：`reopenClosedTab` 回退失效离线设备时改为优先匹配 `!d.isOfflineFile && d.state === "device"`（无在线设备再回退 `!d.isOfflineFile`）；`closeOtherTabs` / `closeTabsToRight` 将批量关闭的标签页也压入 `closedTabsRef` 撤销栈；
     - `src/components/modals/adb/AdbAppsSection.tsx:138`：语言（`resolvedLang`）热切换时清空 `appLabels` 缓存并重拉当前可见列表应用名；
     - `src-tauri/src/session/media.rs:682-716`：`cleanup_screen_records_async` 多台设备并发执行清理（`JoinSet`）替代串行等待，适配 `RunEvent::Exit` 的 `1200ms` 退出预算。
- **验收标准**：
  - `pnpm check` 全部通过（0 错误 0 警告）；
  - 上述 6 项交互均无回归，中英文文案完整通过 `src/i18n.test.ts`。

---

#### - [x] R17. 消除选中行快捷键焦点盲区、补齐全站动态快捷键 Tooltip 与同步独立工具窗口偏好

- **现状根因**：
  - `src/components/LogViewport.tsx:608-627`：`copySelected`（`Mod+C`）与 `toggleBookmark`（`Mod+B`）仅绑在 `LogViewport` 容器 `onKeyDown` 上；选中日志行后点击底部 `Log Detail`/`Bookmarks` Tab 或顶部级别芯片，日志行仍呈 `.selected` 高亮，但按 `Mod+B`/`Mod+C` 完全无响应。
  - `docs/agent/frontend-invariants.md` §2 要求可自定义快捷键统一展示动态提示，但当前 14 项 `ShortcutActionId` 仅 4 项接入 `withShortcutTooltip`，`LogContextMenu` 与部分工具栏按钮未显示当前生效的自定义快捷键。
  - `src/hooks/useToolWindowEnv.ts:16-73, 154-179`：独立工具窗口仅同步 `themeMode`、`language`、`aliases`，未同步 `keymap` 与 `fontSize`（副窗口关窗 `Mod+W` 与筛选 `Mod+F` 硬编码，用户改键后体验割裂）。
- **精确改造步骤**：
  1. **修复 `copySelected` / `toggleBookmark` 焦点盲区**（`src/components/LogViewport.tsx` & `src/components/LogcatPane.tsx`）：
     - 通过 `useImperativeHandle` 或回调 ref 向父级 `LogcatPane` 暴露 `copySelectedRows()` 与 `toggleSelectedBookmark()`；
     - 当 `LogcatPane` 处于 `isActive === true` 时，注册 `window` `keydown` 兜底监听（严守 `frontend-invariants.md` §3）：
       - 跳过 `e.defaultPrevented`（`LogViewport` 局部命中后已 `stopPropagation`/`preventDefault`，绝不双触发）、`e.isComposing || e.keyCode === 229`、`document.querySelector('[aria-modal="true"]')` 以及可编辑元素（`INPUT`/`TEXTAREA`/`SELECT`/`isContentEditable`）；
       - 命中 `matchesShortcut(e, resolvedKeymap.toggleBookmark)` 且当前窗格存在选中行时执行切换书签；
       - 命中 `matchesShortcut(e, resolvedKeymap.copySelected)` 时**必须额外检查 `!window.getSelection()?.toString()`**（放行用户在详情抽屉或弹窗中拖选文本后的原生复制），仅在无原生文本选区且存在选中日志行时执行 `copySelectedRows()`。
  2. **补齐全站动态快捷键 Tooltip 与右键菜单快捷键徽章**：
     - 审计全部 14 项 `ShortcutActionId`，确保对应 UI 入口统一经 `withShortcutTooltip(parseTooltipContent(...).label, resolvedKeymap.<action>)` 生成提示（含 R14 新增的分屏、页内查找按钮及 `QueryBar` 聚焦提示）；
     - 在 `src/components/LogContextMenu.tsx` 的「复制选中行」「切换书签」「清空视图」菜单项右侧渲染当前用户生效快捷键徽章（`<span className="popup-shortcut">{formatShortcutLabel(resolvedKeymap.<action>, IS_MAC)}</span>`，空绑定则不渲染，样式复用 `tokens.css` 语义变量）。
  3. **独立工具窗口同步 `keymap` 与 `fontSize`**（`src/hooks/useToolWindowEnv.ts` & `src/components/storage/StorageInspectorApp.tsx`）：
     - `ToolWindowPrefs` 扩展解析 `settings.keymap`（经 `resolveKeymap` 规范化）与 `settings.fontSize`（钳制在合法范围并同步至根元素 CSS 变量 `--tool-mono-font-size`）；
     - `useToolWindowEnv.ts:162-176` 的关窗监听同时匹配 `matchesShortcut(e, resolvedKeymap.closePaneOrTab)`（保留非自定义冲突下的 `Mod+W` 系统默认体验）；
     - `StorageInspectorApp.tsx` 中聚焦表/KV 筛选框的快捷键同步匹配 `matchesShortcut(e, env.prefs.keymap.findInPane)`。
- **验收标准**：
  - 在日志视口选中某行后，点击底部「详情」Tab 或顶部级别过滤芯片（不拖选文本），按 `Cmd/Ctrl+B` 可切换书签、按 `Cmd/Ctrl+C` 可复制选中行；在详情抽屉拖选局部文本后按 `Cmd/Ctrl+C` 仍正常复制所选片段；
  - 在「设置 → 快捷键」修改任意快捷键后，工具栏 Tooltip、右键菜单徽章与独立工具窗口均实时反映最新绑定。

---

## Linux 打包支持方案（已完成实现，待 Linux 宿主机验收）

### 一、目标与已定方案

- **内置 ADB 策略（方案 A）**：与 macOS / Windows 保持一致，内置精简后的 Google 官方 x86_64 Linux `adb` 与 `NOTICE.txt`（约 7~8 MB，开箱即用）。
  - Google 官方 `platform-tools-latest-linux.zip` 仅提供 **x86_64** `adb`；若后续在 Linux **arm64** 宿主机构建，脚本自动跳过内置校验并提示回退使用系统 `adb`。
- **默认打包产物**：`.deb` + `.AppImage`（覆盖 Debian/Ubuntu 与跨发行版免安装需求）。
  - `.rpm` 与便携 `.tar.gz`（含 `portable.flag` + `platform-tools/`）通过脚本参数按需开启，不纳入默认产物。
- **构建环境要求**：Tauri v2 链接系统 `libwebkit2gtk-4.1` 与 `libgtk-3`，无法在 macOS 上直接交叉打包，需在 Linux 宿主机或容器内构建。推荐 **Ubuntu 22.04 (x86_64)**（glibc 2.35 基线，`.AppImage` 对新旧发行版兼容性最佳）。

### 二、跨平台 ADB 资源隔离保证

**不同平台的 `adb` 绝不会打入同一个安装包。**

- 基础配置 `src-tauri/tauri.conf.json` **不包含** `bundle.resources`；
- Tauri v2 构建时仅合并与当前目标平台匹配的覆写配置：
  - macOS：`src-tauri/tauri.macos.conf.json` → 仅打包 `resources/platform-tools/macos/`
  - Windows：`src-tauri/tauri.windows.conf.json` → 仅打包 `resources/platform-tools/windows/`
  - Linux：`src-tauri/tauri.linux.conf.json` → 仅打包 `resources/platform-tools/linux/`
- 打包结果中的 `platform-tools/` 只会包含当前平台对应的 `adb`（及 Windows 所需的 DLL）和 `NOTICE.txt`。

### 三、当前已就绪的 Linux 基础（无需重复开发）

- **Rust 依赖跨平台**：`tauri 2`、`tauri-plugin-dialog`、`tauri-plugin-opener`、`tokio`、`reqwest (rustls)`、`rusqlite (bundled)`、`k256`、`zstd`、`flate2`、`image`、`arboard` 均原生支持 Linux。
- **ADB 与 scrcpy 探测**：
  - `src-tauri/src/adb.rs` 已探测 `ANDROID_HOME` / `ANDROID_SDK_ROOT`、`~/Android/Sdk/platform-tools/adb`、`/usr/local/bin/adb`、`/usr/bin/adb`、`PATH`，并在只读目录回退 `$XDG_CACHE_HOME` / `~/.cache` 复制赋权（兼容只读 FUSE 挂载的 AppImage）。
  - `src-tauri/src/session/scrcpy.rs` 已探测 `PATH`、`/usr/bin`、`/usr/local/bin`、`/snap/bin`、`~/.local/bin`、`~/.nix-profile/bin`。
- **窗口、快捷键与文件管理器**：
  - macOS 的 Overlay 标题栏与原生菜单均由 `#[cfg(target_os = "macos")]` 隔离，Linux 自动使用标准原生窗口边框。
  - 前端基于 `IS_MAC` 分流，Linux 自动使用 `Ctrl` 快捷键方案；文件管理器定位通过 `tauri-plugin-opener` 处理。

### 四、分步实施清单

- [x] **1. 准备精简官方 Linux `platform-tools`**
  - 目标目录：`src-tauri/resources/platform-tools/linux/`
  - 仅保留 `adb` 与 `NOTICE.txt`（参考 `macos/` 目录精简方式）：
    ```bash
    curl -fL -o /tmp/platform-tools-linux.zip \
      https://dl.google.com/android/repository/platform-tools-latest-linux.zip
    unzip -q -o /tmp/platform-tools-linux.zip -d /tmp/pt-linux
    mkdir -p src-tauri/resources/platform-tools/linux
    cp /tmp/pt-linux/platform-tools/adb /tmp/pt-linux/platform-tools/NOTICE.txt \
      src-tauri/resources/platform-tools/linux/
    chmod +x src-tauri/resources/platform-tools/linux/adb
    file src-tauri/resources/platform-tools/linux/adb   # 确认 ELF 64-bit x86-64
    ```
  - 说明：已将精简后的 `adb`（ELF 64-bit x86-64）与 `NOTICE.txt` 放入 `src-tauri/resources/platform-tools/linux/`；若在 Windows 下提交，请执行 `git update-index --chmod=+x src-tauri/resources/platform-tools/linux/adb scripts/package-linux.sh` 保留可执行位。

- [x] **2. 新增 `src-tauri/tauri.linux.conf.json`**
  - 配置默认目标与平台专属资源映射：
    ```json
    {
      "bundle": {
        "targets": ["deb", "appimage"],
        "resources": {
          "resources/platform-tools/linux/": "platform-tools/"
        },
        "linux": {
          "deb": {
            "section": "devel",
            "recommends": ["android-sdk-platform-tools-common", "scrcpy"]
          }
        }
      }
    }
    ```
  - 注：`android-sdk-platform-tools-common` 可为真机 USB 调试提供 `udev` 权限规则。

- [x] **3. 补齐 Rust 平台细节**
  - `src-tauri/src/adb.rs`：在 `resolve_bundled_adb` 的开发态 `#[cfg(all(debug_assertions, ...))]` 分支中增加 `target_os = "linux"` → `"linux"` 子目录映射（生产态 `resource_dir/platform-tools/adb` 加载与只读回退已就绪）。
  - `src-tauri/Cargo.toml`：仅为 Linux 目标启用 `arboard` 的 Wayland 剪贴板支持：
    ```toml
    [target.'cfg(target_os = "linux")'.dependencies]
    arboard = { version = "3.7.0", features = ["wayland-data-control"] }
    ```

- [x] **4. 新增 `scripts/package-linux.sh` 与 npm script**
  - 在 `package.json` 增加：`"package:linux": "bash scripts/package-linux.sh"`。
  - 脚本流程对标 `scripts/package-macos.sh` 与 `scripts/package-windows.ps1`：
    1. 前置执行 `pnpm version:check`（校验四端版本号一致）。
    2. 探测系统构建依赖（`pkg-config --exists webkit2gtk-4.1 gtk+-3.0`、`dpkg-deb` 等），缺失时打印 `apt` / `dnf` / `pacman` 安装提示并 fail-fast 退出。
    3. 架构与内置 `adb` 校验：
       - 当 `uname -m == x86_64` 时校验 `src-tauri/resources/platform-tools/linux/adb` 存在、可执行且为 `x86-64` ELF（防止误塞其他架构二进制）；
       - 非 `x86_64` 宿主机（如 `aarch64`）输出警告并临时通过 `--config` 清空 `bundle.resources`（回退系统 `adb`）。
    4. 参数支持：`--bundles deb,appimage[,rpm]`（默认 `deb,appimage`）、`--portable`（可选产出带 `portable.flag` 的 `.tar.gz`）。
    5. AppImage 兼容兜底：必要时设置 `NO_STRIP="true"` 规避 Ubuntu 24.04 / Fedora 40+ 新版 `strip` 与 `linuxdeploy` 的 `RELR` 兼容问题。
    6. 将构建产物统一归档至 `releases/` 并输出文件体积。

- [x] **5. 同步更新文档**
  - 更新 `README.md`、`README.zh-CN.md`、`AGENTS.md`：
    - Linux 编译依赖安装命令（Ubuntu/Debian：`libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev patchelf pkg-config`）。
    - 打包命令：`pnpm package:linux`。
    - Android 真机 USB 权限排障：提示安装 `android-sdk-platform-tools-common` 或配置 `udev` 规则并重新插拔。
    - NVIDIA + Wayland 黑屏/渲染异常排障：`WEBKIT_DISABLE_DMABUF_RENDERER=1`。

### 五、Linux 环境验收清单

- [ ] 在 Ubuntu 22.04 (x86_64) 上成功执行 `pnpm package:linux`，产出 `.deb` 与 `.AppImage` 并归档至 `releases/`。
- [ ] 验证安装包内 `platform-tools/` 仅包含 Linux `adb` + `NOTICE.txt`（不含 macOS / Windows 文件）。
- [ ] X11 与 Wayland 双环境下实测：
  - [ ] 主窗口渲染、滚动、弹窗、浅色/深色主题与自定义细滚动条显示正常。
  - [ ] 无系统 `adb` 时内置 `adb` 自动生效（AppImage 只读挂载回退 `$XDG_CACHE_HOME` 赋权验证）。
  - [ ] 文本与 PNG 截图复制粘贴到系统剪贴板正常（重点测 Wayland）。
  - [ ] `scrcpy` 自动探测、启动（含 `--window-width 360`）、双向剪贴板复制、退出主应用自动关闭投屏窗口。
  - [ ] 独立工具窗口（`storage` / `adb-tools` / `xlog`）冷启动、`Cmd/Ctrl+W` 关闭、主窗口退出联动关闭正常。
  - [ ] Xlog 解密后「在文件管理器中定位」正常打开目录。
  - [ ] GitHub Actions 手动构建（`build_deb` / `build_appimage` / `build_linux_portable`）在 `ubuntu-22.04` 产出 Linux 安装包并完成资源隔离校验。
