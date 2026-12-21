# Logcat Studio 整改计划（REMEDIATION_PLAN）

- **基准提交**：`e561246`（2026-12-20）
- **覆盖范围**：停靠面板（`DeviceExplorerDock`）与 `e561246` 复核、Windows 与 macOS 跨平台兼容性审查、顶部右侧与左侧工具栏图标排序与分组优化
- **实施前必读**：按 [AGENTS.md](AGENTS.md) 要求，改动前先查阅 [docs/agent/frontend-invariants.md](docs/agent/frontend-invariants.md) 与 [docs/agent/rust-invariants.md](docs/agent/rust-invariants.md)。
- **执行状态**：全部代码整改项与自动化校验已完成（`74e70d0`、`67022fb`、`3f8c4a9`），`[UI-1]` 已采用**方案 A**；仅保留文末双端真机手工核验项待实测。

---

## 一、P0 — 必须优先修复（1 项）

- [x] **`[P0-1]` macOS `Cmd+W` 被原生 `Window → Close Window` 菜单劫持，直接关闭整个应用窗口**
  - **位置**：`src-tauri/src/lib.rs:141-147`、`src/utils/keymap.ts:39`、`src/hooks/useGlobalShortcuts.ts:81-91`
  - **根因**：`muda 0.22.3` 的 `.close_window()` 会将 `Cmd+W` 绑定到 AppKit 选择器 `performClose:`。macOS 原生菜单 `performKeyEquivalent:` 在事件进入 WebView 之前即拦截该按键，导致在打开多个分屏/标签页时按 `Cmd+W` 直接关闭主窗口（且快捷键设置中无法录制 `Cmd+W`）；而 Windows 无原生菜单，`Ctrl+W` 正常关闭当前分屏或标签页。
  - **修复方案**：移除 macOS `Window` 菜单中的 `.close_window()`（或替换为无快捷键/`Cmd+Shift+W` 的自定义菜单项），让 `Cmd+W` 完整透传至 `useGlobalShortcuts`。
  - **验收点**：macOS 打开多个标签页与分屏时按 `Cmd+W` 仅关闭当前分屏或标签页，不关闭主窗口；快捷键设置页可正常录制 `Cmd+W`。

---

## 二、P1 — 停靠面板与跨平台功能缺陷（8 项）

- [x] **`[P1-1]` 停靠面板默认 `400px` 宽下 `colSpan={4}` 压扁文件名列**
  - **位置**：`src/components/modals/adb/AdbExplorerSection.tsx:783-809`、`src/styles/modals.css:1660-1672`
  - **根因**：表格启用 `table-layout: fixed` 并通过 `@container` CSS `display: none` 隐藏「修改时间」（`<=500px`）与「权限」（`<=380px`）列，默认 `400px` 宽度下实际可见列已变为 3 列；但空目录/加载中/报错状态行仍硬编码 `colSpan={4}`，迫使浏览器在右侧生成幽灵 `auto` 列，将「名称」列压至 `50%`（`<=500px`）或 `33%`（`<=380px`）。
  - **修复方案**：通过传入 dock `width` prop 或 `ResizeObserver` 测量容器宽度，按宽度断点在 JSX 中条件渲染「权限 / 修改时间」列的 `<th>`/`<td>` 并动态计算 `colSpan`，不再仅靠 CSS `display: none` 隐藏单元格。
  - **验收点**：停靠面板在 `400px`、`360px`、`540px` 三种宽度下，加载中/空目录/报错状态行与表头列宽严格对齐，名称列占据完整剩余宽度。

- [x] **`[P1-2]` 设备文件停靠面板隐藏时仍同步 `preferredSerial`，导致后台刷新并清空已保留的目录树**
  - **位置**：`src/components/DeviceExplorerDock.tsx:50-64`、`src/components/modals/adb/AdbExplorerSection.tsx:257-276`
  - **根因**：`DeviceExplorerDock` 通过 `display: none` 隐藏以保留状态，但同步 `preferredSerial` 的 `useEffect` 未判断 `visible`，收起期间切换不同设备的日志窗格仍会更新 `selectedSerial`，触发后台 `adbFsList` 并重置原设备的展开树与预览状态；且自动切换设备时未清空底部 `feedback`。
  - **修复方案**：在同步 `useEffect` 顶部添加 `if (!visible) return;`，并在自动切换 `selectedSerial` 时同步调用 `setFeedback(null)`。
  - **验收点**：展开设备 A 目录树后收起面板 → 切换到设备 B 日志窗格 → 再展开面板，设备 A 的目录树、选中项与滚动位置保持不变，且无过期反馈文案残留。

- [x] **`[P1-3]` 窗口缩窄时停靠面板可能压扁主日志区，且持久化宽度上限不一致**
  - **位置**：`src/App.tsx:174-182, 968-992`、`src/styles/layout.css:153-163`
  - **根因**：拖拽缩放上限为视口宽度的 `65%`，但 `localStorage` 恢复逻辑硬编码上限 `960px`（宽屏拖过 960px 后重启被重置为 400px）；同时 `.device-explorer-dock` 缺少最大宽度约束与 `window.resize` 夹紧，窗口缩窄时主日志区 `.workspace-main` 可被压至 `0px`。
  - **修复方案**：给 `.device-explorer-dock` 添加 `max-width: min(65vw, calc(100vw - 320px))`，监听 `window` `resize` 事件将当前宽度夹紧到合法区间，并统一拖拽上限与 `localStorage` 读取上限。
  - **验收点**：宽屏拖拽宽度超过 `960px` 重启后正确保持（在合法上限内）；缩小窗口至最小尺寸时主日志区宽度始终不低于 `320px`。

- [x] **`[P1-4]` 设备文件右键菜单 `z-index: 2500` 压过模态弹窗，且捕获阶段 `Escape` 抢占焦点**
  - **位置**：`src/styles/modals.css:1654-1658`、`src/components/modals/adb/AdbExplorerSection.tsx:314-322`
  - **根因**：`.adb-explorer-ctx-menu` 的 `z-index: 2500` 高于模态弹窗层（`1100`），且其 `window` 捕获阶段 `Escape` 监听未检查当前是否存在打开的弹窗。
  - **修复方案**：将 `.adb-explorer-ctx-menu` 的 `z-index` 降至弹窗层以下（如 `900`），并在 `Escape` 监听中加入 `if (getModalStackSize() > 0) return;`（复用 `src/hooks/useFocusTrap.ts`）。
  - **验收点**：右键菜单打开时弹出设置/ADB 工具箱/确认框，菜单位于弹窗之下；按 `Escape` 优先关闭顶层弹窗而不被菜单拦截。

- [x] **`[P1-5]` Windows 外部编辑器解析导致 Android Studio 预设开箱失败，及路径/批处理分隔符缺陷**
  - **位置**：`src-tauri/src/session/tools.rs:201-243`、`src/components/modals/settings/SettingsToolsSection.tsx:13-17`
  - **根因**：
    1. 与 macOS 分支（会兜底检查 `/Applications/*.app/...`）不同，Windows 分支仅搜索 `PATH`。Android Studio 默认安装于 `C:\Program Files\Android\Android Studio\bin\` 或 `%LOCALAPPDATA%\Programs\Android Studio\bin\`（可执行文件为 `studio64.exe` / `studio.exe`）且不写入 `PATH`，内置 `studio` 预设必然失败；VS Code / Cursor 非 `PATH` 安装同样无法解析。
    2. 用户填写无扩展名完整路径（如 `C:\...\VS Code\bin\code`）时，`has_path` 跳过 `.cmd`/`.bat` 探测，`CreateProcess` 会命中 POSIX shell 脚本而失败。
    3. `build_windows_cmd_raw_arg` 未对 `cmd.exe` 批处理参数分隔符 `,`、`;`、`=` 加引号，无空格但含上述字符的路径会被错误拆分。
  - **修复方案**：在 Windows 分支补齐 Android Studio（`studio64.exe`/`studio.exe`）、VS Code（`%LOCALAPPDATA%\Programs\Microsoft VS Code\bin\code.cmd`、`C:\Program Files\Microsoft VS Code\bin\code.cmd`）、Cursor（`%LOCALAPPDATA%\Programs\cursor\resources\app\bin\cursor.cmd`）常见安装目录兜底查找；对无扩展名完整路径补充 `.exe`/`.cmd`/`.bat` 探测；在 `build_windows_cmd_raw_arg` 中将 `,`、`;`、`=` 纳入加引号字符集并补充对应 Rust 单测。
  - **验收点**：Windows 未将 `studio`/`code`/`cursor` 加入 `PATH` 时点击堆栈链接可正常唤起对应编辑器；含 `,`/`;`/`=` 的文件路径不发生参数拆分；`cargo test` 通过新增单测。

- [x] **`[P1-6]` Windows WebView2 浏览器原生快捷键泄漏（`Ctrl+Shift+R`、`Ctrl+R`/`Ctrl+P`、`Ctrl+G`/`F3`/`F7`）**
  - **位置**：`src/hooks/useGlobalShortcuts.ts:56-75, 164-171`
  - **根因**：`Ctrl+R` / `Ctrl+P` 的防御性拦截位于 `hasOpenModal`、`[aria-modal="true"]`、`editingTabId !== null` 早退守卫之后，且限制了 `!e.shiftKey`。在 Windows WebView2 中，任意位置按 `Ctrl+Shift+R` 会硬刷新应用并丢失内存日志流；弹窗打开或重命名标签时按 `Ctrl+R`/`Ctrl+P` 会触发刷新或打印；`Ctrl+G`/`F3`/`F7`（浏览器查找与光标浏览）也未阻止。
  - **修复方案**：将 `F5`、`Ctrl+R`、`Ctrl+Shift+R`、`Ctrl+P`、`Ctrl+G`、`F3`、`F7` 的防御性 `preventDefault()` 统一提前到弹窗与重命名早退守卫之前。
  - **验收点**：Windows WebView2 下无论焦点位于主界面、弹窗内还是标签重命名输入框，上述按键均不会触发硬刷新、打印弹窗、浏览器查找栏或光标浏览提示。

- [x] **`[P1-7]` Windows 设备文件下载：未清洗 Android 非法文件名 + 目录拉取缺少中文路径兜底**
  - **位置**：`src/components/modals/adb/AdbExplorerSection.tsx:504-510`、`src-tauri/src/session/device_explorer.rs:946`
  - **根因**：
    1. `handleDownload` 直接将 Android 原始文件名（如含 `:` 的时间戳 `log_12:30:00.txt` 或 `* ? " < > |`）传给 `saveDialog({ defaultPath: entry.name })`，Windows NTFS 对话框会拒绝或截断。
    2. `direct_adb_pull` 当 `is_dir == true` 时显式跳过了 ASCII 临时目录中转逻辑，导致 Windows 中文用户名路径（如 `C:\Users\张三\Desktop\logs`）拉取**目录**失败（单文件可成功）。
  - **修复方案**：前端调用 `saveDialog` 前清洗 Windows 非法文件名字符（`: * ? " < > |`）；后端 `direct_adb_pull` 对 `is_dir == true` 且目标为非 ASCII 路径的场景补齐 ASCII 临时目录中转与目录搬移（完成后清理临时目录）。
  - **验收点**：Windows 上下载名称含 `:` 的文件时保存弹窗正常预填合法文件名；向含中文字符的目录导出远端文件夹成功。

- [x] **`[P1-8]` `adb shell -T` 二进制流在 Android ≤ 6（API < 24）或旧版 `adb` 下可能破坏二进制数据**
  - **位置**：`src-tauri/src/session/adb_tools.rs:640-658`、`src-tauri/src/session/device_explorer.rs:827`
  - **根因**：内置新版 `adb` + Android 7+ 走 `shell_v2` 二进制通道无异常；但在缺少 `shell_v2` 的 Android 5.x/6.x 设备或系统 `PATH` 中旧版 `adb.exe` 下，`adb shell -T` 会退回 legacy PTY 并把 `\n` 转为 `\r\n`，导致 `unzip -p` 提取的 AXML/ARSC（应用名解析）和 `run-as` 拉取的二进制文件（`.xlog`、`.db`、`.png`）损坏。
  - **修复方案**：评估对纯二进制输出通道（`extract_single_app_label` 与 `stream_pull_once`）改用 `adb exec-out`（API 21+ 无 PTY 转换），或在检测 `shell -T` 异常时自动回退至 `exec-out`（并注意区分 stderr）。
  - **验收点**：Android 5/6 与 Android 7+ 设备上均能无损提取二进制文件并正确解析 APK 应用名。

---

## 三、P2 — 边界体验与工程细节打磨（7 项）

- [x] **`[P2-1]` 停靠面板拖拽缩放补充卸载/`blur` 清理与光标锁定**
  - **位置**：`src/App.tsx:968-992`
  - **修复方案**：在拖拽期间监听 `window` `blur` 并在组件卸载时清理监听器与 `isDraggingExplorerDock` 状态；拖拽时给 `document.body` 施加 `col-resize` 光标与 `user-select: none`，防止拖过日志行时闪烁文本光标或误选中文字。

- [x] **`[P2-2]` 小窗口高度下设备文件预览区被裁切**
  - **位置**：`src/styles/modals.css:1469`
  - **修复方案**：将 `.adb-tree-wrap` 的 `min-height: 280px` 下调至 `120px`（或 `0`），保证最小窗口高度（`560px–679px`）下 `.adb-explorer-preview` 可见且布局正常。

- [x] **`[P2-3]` `df` 存储解析边缘情况与老版本 Android 兼容**
  - **位置**：`src-tauri/src/session/adb_tools.rs:247-287`
  - **修复方案**：`format_df_token` 规范化 `Gi`/`Mi`/`Ki`/`Ti` 与 `B` 后缀，拒绝 `".G"` 等非法数值；修正 `1048575 KiB` 舍入输出 `1024.0 MB` 的进位问题；命令追加 `|| df /data 2>/dev/null` 以兼容不支持 `-kP` 的 Android ≤ 5.x `toolbox df`；为 `format_storage_bytes` 与 `format_df_token` 补充 Rust 单测。

- [x] **`[P2-4]` 死代码清理与停靠面板专用空设备文案**
  - **位置**：`src/components/modals/adb/AdbExplorerSection.tsx:156-157`、`src/components/DeviceExplorerDock.tsx:118`、`src/i18n.ts`
  - **修复方案**：移除未使用的 `mkdirParentRef` 与冗余 `setMenuRef`；在 `src/i18n.ts`（`en` 与 `zh` 同步）新增设备文件面板专用空设备提示文案，替换当前复用且提到「ADB 工具箱」的 `adbToolsNoOnlineDevice`。

- [x] **`[P2-5]` Windows ASCII 临时目录候选追加 `%PUBLIC%\Documents`**
  - **位置**：`src-tauri/src/session/media.rs:241-254`
  - **根因**：Windows 10/11 标准用户对 `%PUBLIC%`（`C:\Users\Public`）根目录仅有只读权限，受管企业机若同时无法写 `C:\Windows\Temp` 且无 `C:\Temp`，会退回含中文的 `%TEMP%` 导致兜底失效。
  - **修复方案**：在 `select_ascii_pull_temp_dir` 候选中追加 `%PUBLIC%\Documents`（对标准用户通常可写且为纯 ASCII 路径）。

- [x] **`[P2-6]` 快捷键保留表跨平台对称化与欧洲键盘 `AltGr` 兼容**
  - **位置**：`src/utils/keymap.ts:253-267`、`src/hooks/useGlobalShortcuts.ts:75`
  - **修复方案**：`isReservedShortcut` 按平台区分保留项（macOS 保留 `Mod+H`/`Mod+M`/`Mod+Alt+H`，Windows 保留系统不可拦截的 `Alt+F4` 且不误封 `Ctrl+H`/`Ctrl+M`）；`useGlobalShortcuts` 中对输入框场景排除 `e.getModifierState("AltGraph")`，避免 Windows 国际键盘（DE/FR/PL/ES 等）输入 `@ \ [ ] { }` 时被用户绑定的 `Mod+Alt+<key>` 误拦截。

- [x] **`[P2-7]` Windows 启动白闪、退出残留进程、打包脚本与等宽字体细节**
  - **位置**：`src-tauri/src/lib.rs:94-116, 235-261`、`scripts/package-windows.ps1:40-45`、`src/styles/tokens.css:56`
  - **修复方案**：
    - `WebviewWindowBuilder` 设置与默认暗色主题一致的初始 `.background_color(...)`，降低 Windows WebView2 冷启动白闪。
    - `RunEvent::Exit` 超时（450ms）后对尚未结束的 reader/tracker `JoinHandle` 显式调用 `abort()`，避免 Windows 退出时短暂残留 `adb.exe` 孤儿进程。
    - `scripts/package-windows.ps1` 根据目标架构命名便携包（避免写死 `_x64_portable.zip`），并在缺少 `platform-tools` 目录时报错中止构建。
    - `src/styles/tokens.css` 的 `--font-mono` 补入 `"Cascadia Mono"`，与 `layout.css:409` 保持一致。

---

## 四、界面图标排序与分组整改方案（待确认后实施）

- [x] **`[UI-1]` 顶部右侧全局图标栏增加细竖分隔线并调整分组排序**
  - **位置**：`src/App.tsx:1273-1375`、`src/styles/layout.css`
  - **现状问题**：9 个单色图标平铺无分隔线（`[设备文件] [ADB工具箱] [Xlog解密] [检查更新] [GitHub] [使用指南] [语言] [主题] [设置]`）；低频帮助/更新/GitHub 夹在高频工具与设置之间；控制最右侧滑出面板的「设备文件」按钮位于右侧图标群的最左边，空间映射反直觉。
  - **样式建议**：新增 `.tabbar-sep`（`1px × 14px` 语义色竖线）分隔不同职责分组。
  - **布局二选一（实施前确认）**：
    - **方案 A（推荐 — 空间一致，对齐 IDEA / VS Code 右侧边栏习惯）**：
      `[ADB 工具箱] [Xlog 解密]` `|` `[语言] [主题] [设置]` `|` `[使用指南] [检查更新] [GitHub]` `|` `[设备文件]`
    - **方案 B（备选 — 工具集中、设置居最右）**：
      `[ADB 工具箱] [Xlog 解密] [设备文件]` `|` `[使用指南] [检查更新] [GitHub]` `|` `[语言] [主题] [设置]`

- [x] **`[UI-2]` 左侧窗格工具栏 `.left-toolbar` 由 5 组精简为 4 组，将 `R8 Mapping` 移入异常分析组**
  - **位置**：`src/components/LogcatPane.tsx:943-1360`
  - **现状问题**：原第 2 组混杂了行跳转（上下堆栈/书签）与底部抽屉开关（崩溃汇总/日志详情）；高频使用的 `R8 Mapping` 位于最底部第 5 组末尾，在上下分屏时容易滚出视口；4 条分隔线占用额外纵向高度。
  - **推荐 4 组方案（自上而下，对齐 Android Studio Logcat 肌肉记忆）**：
    1. **流控制**：清空、暂停/继续、重启、滚到底部
    2. **视图与分屏**：软换行、格式选项、向右分屏、向下分屏（合并原第 3、4 组）
    3. **异常分析与导航**：崩溃汇总、日志详情、**R8 Mapping**、上一处堆栈、下一处堆栈、下一个书签、（清除书签）
    4. **采证与归档**：截屏、录屏、导出/导入

---

## 五、建议实施顺序与交付验证清单

### 建议执行顺序

1. **第一批（低风险止血 & 停靠面板核心缺陷）**：`[P0-1]` → `[P1-1]` `[P1-2]` `[P1-3]` `[P1-4]` → `[P2-1]` `[P2-2]` `[P2-4]`
2. **第二批（Windows 跨平台兼容性修复）**：`[P1-5]` `[P1-6]` `[P1-7]` `[P1-8]` → `[P2-3]` `[P2-5]` `[P2-6]` `[P2-7]`
3. **第三批（图标排序与分组优化，需确认 `[UI-1]` 方案 A/B）**：`[UI-1]` `[UI-2]`

### 测试与同步约束（遵循 `AGENTS.md`）

- 仅对**核心逻辑与真实回归**补测（如 `build_windows_cmd_raw_arg`、Windows 文件名清洗、`format_storage_bytes` / `format_df_token`、跨平台 `isReservedShortcut` 判定），不为纯 UI 展示或简单样式调整新增冗余测试。
- 新增/修改 `src/i18n.ts` 文案时必须同时更新 `en` 与 `zh`。
- 提交时按显式文件路径 `git add -- <paths>`，严禁触碰敏感文件或执行 `git push`。

### 交付前必跑命令

- [x] `pnpm build`（`tsc && vite build`，0 错误）
- [x] `pnpm test`（`vitest run` 全部通过）
- [x] `cargo test --manifest-path src-tauri/Cargo.toml`
- [x] `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`（0 警告）

### 双端手工核验项

- [ ] **macOS**：`Cmd+W` 仅关闭当前分屏/标签页；设备文件停靠面板在 `400px` 宽、收起切设备、弹窗叠加右键菜单时表现正常；小窗口高度下预览框可见。
- [ ] **Windows**：未配 `PATH` 时 Android Studio 预设可直接跳转源码；`Ctrl+Shift+R` / 弹窗内 `Ctrl+R` / `Ctrl+P` / `Ctrl+G` / `F3` / `F7` 不触发浏览器默认行为；含 `:` 文件名下载与中文目录文件夹导出均成功；冷启动暗色模式无明显白闪。
