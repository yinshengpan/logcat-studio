# Rust Backend Invariants (`src-tauri/src/`)

修改 `src-tauri/src/` 前查阅本清单，守住并发、进程生命周期、跨平台与安全边界。

## 1. 领域状态拆分、锁层级与异步安全

- **六领域状态服务**：后端核心状态按职责拆分为 6 个独立 Tauri `.manage()` 服务（`AppState` 门面组合 `AdbService`、`LogStreamService`、`DeviceToolsState`、`StorageInspectorState` 及第 5 个字段 `ios: Arc<IosDeviceCache>`）：
  - `AdbService`（ADB 路径解析、`adb_path_lock`、`prop_cache`、`pkg_apk_cache`、`app_label_cache`、`shell_t_cache`、`clip_bridge_deployed`）；
  - `LogStreamService`（`streams`、`pane_caches`、`aliases_state`、`max_buffer_bytes`、`offline_devices`、`offline_counter`、`in_flight_stream_bindings`、`stream_bind_epoch`、`mapping`、`mapping_rev`、`shutdown_tx`）；
  - `DeviceToolsState`（`screen_records`、`bugreport_jobs`、`active_scrcpy`、`adb_tools_window`、`xlog_window`、`current_window_theme`）；
  - `StorageInspectorState`（`storage_window`、`storage_kv_dirty`、`storage_snapshots`）；
  - `ApkInspectorState`（`apk_inspector_window`、`custom_jadx_path`、`jadx_cache`、`java_home_cache`、`jadx_cache_gen`、`sessions`、`decompile_cache`、`cache_clock`、`active_decompile_cancel`、`decompile_semaphore`、`active_full_export`、`workspace_cache`、`active_workspace_job`、`workspace_op_lock`）；
  - `ProxyInspectorState`（`proxy_window`、`ca_dir`、`ca_init_lock`、`ca_authority`、`store`、`notify`、`breakpoints`、`lifecycle_lock`、`runtime`；锁顺序：`lifecycle_lock` → `ca_init_lock` / `runtime` / `store` / `breakpoints`）。
  - `AppState.ios`（`IosDeviceCache`：`poll_lock` 为最外层枚举单飞协调锁，不与 `streams` / `StreamStore` / `PaneCache` 嵌套；内部 `device_cache`、`app_cache`、`unavailable_until`、`stdio_cancels`、`ddi_mount_locks`、`ddi_mount_epochs`、`pair_locks` 与 `custom_ddi_dir` 均为叶子锁，严禁与业务锁嵌套或跨 `.await` 持锁；按 UDID 的 `Arc<tokio::sync::Mutex<()>>` 仅在引用计数 `<= 1` 时回收）。
  - `src-tauri/src/ios/{rsd,ddi,stdio,control,cache}.rs`（`tunnel.rs` 为精简门面重导出）：基于 `idevice`（`core_device_proxy` + `jktcp` + `rsd`）按需建立纯用户态 CoreDevice / RSD 隧道（零 WinTun，全平台运行免提权——Windows 经本机 AMDS `127.0.0.1:27015` 通信，标准非管理员账户在已安装 Apple Devices / iTunes 的机器上亦可直接使用；仅支持 USB 连接，Wi-Fi 同步设备返回 `ERR_CODE:IOS_REQUIRES_USB`）；仅在目标服务缺失时通过 `amfi` 检查开发者模式并解析 `BuildManifest.plist` 中的 `PersonalizedDMG`/`LoadableTrustCache`（基于 `SupportedProductTypes` 过滤 `macOS_DDI`/`tvOS_DDI`/`watchOS_DDI`/`xrOS_DDI`，兼容真实 Xcode 编号镜像及 `Image.dmg` 布局，深度上限 6，优先读取 `custom_ddi_dir` / `LOGCAT_STUDIO_IOS_DDI_DIR` / Xcode 标准路径 / `~/.pymobiledevice3` / `~/.logcat-studio/ios-ddi` / Windows `%LOCALAPPDATA%\LogcatStudio\ios-ddi` 与 `%LOCALAPPDATA%\pymobiledevice3`）自动挂载后重试一次；`restart` 时尽力附带 `OpenStdioSocketClient` 实时捕获 `stdout`/`stderr`（`buffer = "app"`、`tag = "stdout"`），会话结束或取消时显式调用 `AdapterHandle::close().await` 停止后台泵任务，图像解码与目录扫描放入 `spawn_blocking`。
- **严格锁顺序**：`log_streams.streams` → `StreamStore` → `PaneCache`（外层 `log_streams.pane_caches` Map 锁仅瞬时克隆 `Arc` 句柄并立即释放），严禁逆序加锁。从 `PaneCache` 出发的逻辑必须先拷贝所需 ID / 状态并释放 `PaneCache`，再获取 `StreamStore`。
- 禁止在持有 `StreamStore`、`streams`、`adb.prop_cache`、`device_tools.screen_records` 等锁期间执行任何 ADB、文件、网络或 `.await` 阻塞操作。
- `adb.*`（`prop_cache` / `pkg_apk_cache` / `app_label_cache` / `shell_t_cache` / `clip_bridge_deployed`）、`log_streams.offline_devices`、`device_tools.*`（`bugreport_jobs` / `active_scrcpy`）与 `storage.storage_snapshots` 均为叶子锁，不与其他业务锁嵌套。

## 2. `StreamStore` 环形缓冲与连续 ID 不变量

- `StreamStore::get_by_id` 与 `evaluate_pane` 通过 `id - front.id` 直接索引 `VecDeque`，必须保持条目 ID 严格连续：
  - 仅在尾部 `push`、头部 `pop` 淘汰，严禁删除缓冲区中间元素；
  - `clear()` 保留 `next_id` 递增序列，绝不归零；
  - 原地回填 `LogEntry` 字段（如 PID → 包名回填）时，必须同步更新 `total_bytes`、重新约束 `total_bytes <= max_bytes`，并递增 `backfill_version`。

## 3. Tokio 线程、退出处理与 `panic = "abort"`

- 同步 `#[tauri::command]` 运行在**主 UI 线程**，仅用于瞬时无阻塞操作；文件管理器定位、重 I/O、解压/解密、剪贴板（`arboard`）与目录扫描必须改为 `async` + `tokio::task::spawn_blocking`。
- 大缓冲区（最高 `256 MB`）的全量查询、正则查找、崩溃扫描与导入解析同样应避免长时间阻塞 Tokio worker 或持锁扫描。
- release 配置为 `panic = "abort"`：在 `RunEvent::Exit` 中构造 `tokio::time::timeout` 时，必须写在 `tauri::async_runtime::block_on(async { ... })` **内部**。
- 流重启、切换 ADB 或清理孤儿流时，发送 `cancel_tx` 后需配合退出同步（或世代号/handle await），防止旧 reader/tracker 针对同一 `stream_key` 发射过期 `stream-updated`。
- 录屏会话（`session/media.rs`）避免并发覆盖同一设备远端路径；异步收尾期间禁止先移除再盲插回，避免与并发 `stop_screen_record` / `start_screen_record` 产生竞态误删。

## 4. 跨平台（Windows）与子进程生命周期

- 每个 `tokio::process::Command` 必须调用 `configure_background_command(&mut cmd)`，每个 `std::process::Command` 在 Windows 上必须设置 `CREATE_NO_WINDOW (0x0800_0000)`，杜绝弹窗闪烁。
- 禁止在 `async fn` 内跨 `.await` 持有 `>= 4 KiB` 的栈数组（如 `[0u8; 16 * 1024]`），一律改为 `vec![0u8; ...]`，多路 `tokio::join!` 必要时使用 `Box::pin`，防范 Windows 1 MB 默认线程栈溢出。
- 所有 spawned 子进程设置 `.kill_on_drop(true)`，并排空或丢弃 `stderr`（防止管道填满导致死锁）。
- Windows 内置 `adb.exe` 依赖同目录的 `AdbWinApi.dll` 与 `AdbWinUsbApi.dll`；传递给 Windows API 或 `adb` 前需剥离 `\\?\` 逐字前缀（保留 `\\?\UNC\`）；保留 `adb pull` 的纯 ASCII 临时目录回退逻辑。
- `AdbService::resource_dir` 必须在 `lib.rs` 的 `setup()` 中、窗口 `build()?` **之前**初始化；变更 ADB 路径时统一通过 `state.invalidate_adb_cache().await` 递增 `adb_cache_gen`，防止旧探测结果回写覆盖。

## 5. 查询引擎、序列化契约与精度

- 修改 `evaluate_pane` 的增量路径后，结果必须与全量重建逐项一致（以 `src-tauri/src/session/pane_tests.rs` 为基线）。
- 向前端 JS `Number` 传递全量失效哨兵时统一使用 `u32::MAX as usize`（而非 `usize::MAX`，避免 IEEE 754 精度丢失）。
- 所有跨 IPC 返回的 Payload 结构体均标注 `#[serde(rename_all = "camelCase")]`。
- 进程启停分隔行时间戳基于上一条设备日志时间 `+ 1ns`（`next_banner_timestamp`），避免使用宿主机时钟导致时间轴乱序。
- 保持 `count_pane_crashes` 与 `collect_pane_crashes` 复用同一套折叠/去重判定逻辑，避免两处漂移。
- 当前实际契约：`DisplayRow.folded_count` 对未折叠行返回 `1`，对折叠组返回组内总行数 `run_len`（改动时需同步更新 `models/log.rs` 与 `src/types/log.ts` 注释及前端渲染）。

## 6. 安全与资源上限

- 传给 `adb` 的 `serial`、`package`、`buffers`、`wifi` 地址必须先经白名单函数校验；保存路径参数拒绝以 `-` 开头（防选项注入）并校验目标扩展名（如 `.mp4`、`.logcat`、`.png`）。
- 解析 `live:<serial>:<buffers>` 时统一使用 `rsplit_once(':')`（Wi-Fi / IPv6 序列号包含 `:`）；严禁对 `offline://` 流执行 `adb` 命令或按孤儿流回收。
- 读取文件前先检查 `metadata().len()` 上限，再执行 `fs::read()`。
- 解压/解密等输出缓冲（如 `xlog/decoder.rs`）必须在**正常输出与错误/占位行分支**同时受上限保护，防止畸形输入触发内存放大。
- `set_adb_path` 与外部编辑器命令执行路径须收紧可执行名与首个参数检查（禁止直接执行项目文件或脚本解释器逃逸）。
- Xlog 私钥与衍生密钥使用 `Zeroizing` 包装，错误信息中严禁回显密钥内容；导出任务注册表（`XlogJobRegistry`）需在任务 panic 或提前返回时也能可靠清理。

## 7. 独立工具窗口、便携目录与托盘生命周期

- 独立工具窗口（`storage` / `adb-tools` / `xlog` / `apk-inspector` / `network-proxy`）的并发打开与暂存载荷消费统一收敛在 `ToolWindowSlot<T>`（`lock` + `state: Mutex<(bool, Option<T>)>`），由 `open_tool_window_impl` 与 `take_pending_tool_launch` 原子化读写，避免热聚焦与冷启动竞态丢载荷；`reset_slot_on_destroy` 仅在检查并重置槽位时持有 `slot.lock`，释放后再执行耗时清理（如代理 ADB 还原），避免阻塞重开窗口。
- 动态多设备预览窗口（`ios-mirror-*`）由 `ios/display_stream.rs` 管理：使用按 UDID 的异步互斥锁 `MIRROR_WINDOW_LOCKS` 串行开/关并配合 `mirror_gen` 世代号防止旧窗口销毁事件误清状态，构建时注入便携版 `data_directory` 与 450ms 兜底显窗；主窗口 `WindowEvent::Destroyed` 同步关闭全部 `ios-mirror-*` 窗口，`RunEvent::Exit` 在 `tokio::join!` 中先执行 `cleanup_display_sessions_async()` 停流释放 MP4 写句柄，再调用 `cleanup_display_sessions_on_exit()` 清理临时文件。
- 便携版数据目录探测通过 `cached_portable_data_dir()`（`OnceLock`）缓存，避免多窗口重复探测文件系统。
- Linux 便携版需在启动早期初始化并隔离 XDG 数据/配置目录，在外部拉起子进程或结束时保持/恢复原环境语义，避免污染用户宿主目录。
- 托盘与隐藏 Dock 状态集中在 `TrayState` 中维护：拦截窗口关闭事件隐藏到托盘前必须检查 `is_quitting` 标志，确保应用退出时可靠释放窗口与子进程而非卡在后台。
