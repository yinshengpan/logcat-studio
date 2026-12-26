<div align="center">

<img src="src-tauri/icons/128x128.png" width="96" alt="Logcat Studio" />

# Logcat Studio

**为 Android 开发者打造的现代化桌面 Logcat 日志分析工具**

IntelliJ IDEA New UI 风格 · 1:1 Android Studio 查询语法 · 零配置内置 ADB · 崩溃 / ANR 自动汇总

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)](https://tauri.app) [![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev) [![Rust](https://img.shields.io/badge/Rust-2024-000000?logo=rust&logoColor=white)](https://www.rust-lang.org) [![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)](#打包与发布)

**简体中文** | [English](README.md)

[官网与下载](https://yinshengpan.github.io/logcat-studio/) · [核心亮点](#核心亮点) · [查询语法](#查询语法速查) · [快捷键](#常用快捷键速查) · [本地开发](#本地开发与测试) · [打包与发布](#打包与发布)

<br />

<img src="docs/images/screenshot.png" alt="Logcat Studio 显示已连接 Pixel 5 的实时 Android 日志" width="900" />

</div>

## 简介

**Logcat Studio** 基于 **Tauri v2 + React 19 + TypeScript + Vite + Rust** 构建，是一款跨平台桌面端 Android Logcat 日志查看与分析工具。界面与交互对标 **IntelliJ IDEA New UI**，提供 1:1 Android Studio Logcat 查询语法、零配置内置 ADB、纯 Rust Mars Xlog 解密、崩溃 / ANR 自动去重汇总与多窗格分屏分析能力。

| ⚡ 高性能 | 🔍 强大筛选 | 🧰 开箱即用 |
| --- | --- | --- |
| 虚拟滚动 + Rust 增量过滤，百万行日志依然流畅 | 兼容 Android Studio 查询语法，语义高亮与智能补全 | 内置 ADB、Wi-Fi 无线调试、Xlog 解密、Retrace 还原、应用存储检查器 |

---

## 安装

前往 [**项目官网**](https://yinshengpan.github.io/logcat-studio/)（自动识别系统与架构）或 [**Releases**](https://github.com/yinshengpan/logcat-studio/releases) 页面下载最新安装包（`website/` 目录在推送至 `main` 或发布 Release 时由 GitHub Pages 自动部署）：

- **macOS**：`.dmg`（Apple Silicon 选 `arm64`，Intel 选 `x64`），打开后将 **Logcat Studio** 拖入 **应用程序** 文件夹。
- **Windows**：`.exe` / `.msi` 安装包，或绿色便携版 `.zip`。
- **Linux**：`.deb`（Debian/Ubuntu）或 `.AppImage`（跨发行版免安装）。在 Ubuntu 22.04 / 24.04 上直接运行 `.AppImage` 需安装 FUSE 2（22.04 执行 `sudo apt install libfuse2`，24.04 执行 `sudo apt install libfuse2t64`），或附加 `--appimage-extract-and-run` 参数启动。

> [!IMPORTANT]
> **macOS 提示「“Logcat Studio”已损坏，无法打开。你应该将它移到废纸篓」**
>
> 应用暂未使用 Apple Developer ID 签名与公证，从网络下载后 macOS Gatekeeper 会显示这条具有误导性的提示。**文件并没有损坏，请不要点击「移到废纸篓」**。请点击 **「取消」**，然后在终端执行以下命令，再重新打开应用：
>
> ```bash
> xattr -cr "/Applications/Logcat Studio.app"
> ```
>
> **Windows：** 若 SmartScreen 提示「Windows 已保护你的电脑」，点击 **「更多信息」→「仍要运行」** 即可。

---

## 核心亮点

- **IntelliJ IDEA New UI 体验、冷启动启动卡与双栏设置**：支持跟随系统 / 深色 / 浅色主题、中/英双语切换、IDE 风格冷启动小屏启动卡（**macOS** 原生 AppKit `600×375` 深色插画启动卡 + 透明预热主窗口 `0.22s` 交叉淡入、**Windows** 独立无边框零脚本 `splash.html` 窗口、**Linux** 主窗口内平滑淡出遮罩）、可选的 **macOS 顶部菜单栏图标与隐藏底部 Dock 模式** / **Windows 系统托盘模式**（默认普通模式，左键显隐主窗口、右键弹出菜单，本地持久化消除冷启动 Dock 闪现），设置面板采用左侧分类导航 + 右侧表单的双栏结构（外观、工具与 ADB、日志配色、折叠与高亮规则、快捷键、媒体），并支持配置 JSON 导入/导出（导出与导入均自动剥离 ADB / 源码目录 / Mapping 等本机路径及外部编辑器命令模板，Xlog 私钥档案仅存本机）。
- **1:1 Android Studio Logcat 查询语法**：双层语义高亮输入框 + `Ctrl+Space` 智能补全 + 收藏全量保留与最近 20 条去重筛选历史（支持「收藏」与「最近筛选」分组展开/收起，状态持久化并跨分屏同步）；完整支持 `package:`、`tag:`、`message:`、`line:`、`process:`、`level:`、`age:`、`from:` / `to:`、`is:`、`pid:`、`tid:`、`buffer:`、`name:"..."` 与逻辑运算 `&` / `|` / `()` / `-` / `=:` / `~:`；内置 `package:mine` 及自定义包名别名（支持通配符与从 `build.gradle(.kts)` 自动探测 `applicationId`），点击别名芯片或前台应用按钮自动互斥替换旧的正向 `package:` 条件并保留其他筛选。
- **零配置内置 ADB（macOS、Windows & Linux x86_64）**：优先复用本机 Android SDK / `PATH` 中的 `adb`，未安装时自动回退至随包内置的官方精简 `platform-tools`（Linux `arm64` 回退系统 `adb`），默认共享 `5037` 端口与 Android Studio 和平共存；同时支持 Wi-Fi ADB 无线配对（`adb pair` / `adb connect`）、mDNS 服务发现、顶栏一键呼出的右侧停靠式**设备文件浏览器**（可拖拽调宽、收起再开保留状态、支持常用路径快捷跳转、展示修改时间与大小列并支持悬停查看权限、多用户 `run-as` 沙盒探测、右键菜单、预览、上传下载并一键在左侧打开 `.log`/解密 `.xlog`），以及内置 **ADB 工具箱（独立窗口，亦支持从顶部菜单栏/托盘右键打开）**，含应用管理（列表默认秒显包名并按需解析应用名、支持拖入 `.apk` 安装）、调试与代理（设备概览、开发者开关与直达开发者选项入口、HTTP 代理实时状态）、页面、按键与端口转发（自动获取顶层 Activity、DeepLink 跳转、支持中文/Emoji/多行的文本推送、**物理快捷按键** `Back` / `Home` / `Recents` / `Power` / `Vol+` / `Vol-` 及 **`adb reverse` 端口转发**查看/新增/单条或一键清空）与后台 **Bugreport** `.zip` 采集（实时进度与取消）。
- **多标签页、递归分屏、书签备注与时间轴同步**：标签页支持中键关闭、双击空白处新建（Windows/Linux；macOS 保留原生顶栏双击缩放）、拖拽排序、双击重命名与 **`Cmd/Ctrl+Shift+T` 撤销关闭标签页**；支持横向/纵向无限递归分屏、拖拽调节比例、底部**书签抽屉**（`Cmd/Ctrl+B`，显示相邻书签 Δ 时间差、内联备注编辑、筛选隐藏数量提示、一键跳转及导出 **Markdown / 纯文本排障时间线**），以及**分屏时间轴同步**（带防循环守卫与偏差浮标提示），在多设备或多过滤视图之间联动对齐时间戳。
- **纯 Rust Mars Xlog 解密引擎（独立窗口）**：原生实现 `secp256k1` ECDH + 16 轮 TEA 解密及 `zlib`（raw deflate）/ `zstd` 双解压，支持从顶栏或顶部菜单栏/托盘右键直接打开，提供单文件或目录批量解密、按 App 管理本地私钥档案（仅存本机，不随配置导出）、损坏块滑窗恢复、实时进度取消及直接拖拽 `.xlog` 文件/目录打开。
- **崩溃 / ANR 汇总抽屉与自动去重**：底部工具窗口实时汇总当前过滤流中的 **Java Crash**、**Native Crash**（覆盖 tombstone、`Fatal signal`、Scudo ERROR、ART `Abort message` 等并自动合并同一次崩溃碎片）与 **ANR**（自动归并 `ActivityManager` / `AnrHelper` / `InputDispatcher` 重复上报），支持按类型筛选、正/倒序切换、堆栈展开、复制与一键定位。
- **R8 / ProGuard Retrace 堆栈还原**：支持在左侧工具栏 **Mapping 图标**（含最近版本切换、重载与卸载）或设置中快速配置 `mapping.txt`，在日志右键菜单或崩溃汇总面板中直接还原混淆类、方法、行号区间与内联帧；采用流式类偏移索引与按需单类解析，最高支持 **2 GiB** 超大 `mapping.txt`（低内存占用、秒级建索引，自动检测文件外部变更）。
- **轻量更新检查**：启动时（或点击顶部工具栏按钮）查询 GitHub 最新 Release，发现新版本时提示前往下载页，不会自动下载或安装。
- **应用存储检查器（独立窗口）**：内置 **SQLite** 只读快照检视器（`rusqlite` bundled，自动连带 `-wal` 并在独立临时快照中重放且绝不修改原文件、表/视图浏览、分页排序筛选、Schema DDL、支持 `Cmd/Ctrl+Enter` 执行与 12s 超时中断保护的只读 SQL 及 PRAGMA 白名单、导出 UTF-8 BOM CSV / JSON），并支持 **SharedPreferences XML** 与 **Jetpack Preferences DataStore（`.preferences_pb`）强停事务编辑**（写入前强停应用防内存缓存覆写，支持增删改键值、保存后可选自动重启应用，未保存草稿在切换/刷新/关窗前二次确认；`EncryptedSharedPreferences`、`bytes` 字段与自定义 Proto `.pb` 保持安全只读并支持通用 Proto Wire 解码）。支持顶栏一键打开、设备文件浏览器联动与拖入本地文件检视。
- **高效日志阅读与调试交互**：
  - 高性能虚拟滚动、环形字节缓存（**默认 20 MB/设备**，可在设置中调整为 `1–256 MB`）、后端 `VecDeque` 增量过滤、降采样错误/警告标尺与 `Cmd/Ctrl+F` 视图内查找（大小写/正则，支持**一键「转为筛选条件」**且保留正则转义语义）。
  - **软清屏、行级耗时差（`+Δt`）与离线截断提示横幅**：支持「仅清空当前视图」并在顶部展示**恢复显示历史**横幅（区别于清空设备日志缓冲）；支持在视图格式中启用可选 **`+Δt` 耗时差列**并右键「设为耗时基准行」查看相对累计耗时；大型离线文件超出缓冲上限时显示离线截断提示横幅。
  - **智能 `{JSON}` 预览与检视**：识别正文任意位置（开头、中间或末尾）具备实际结构的 JSON 对象/数组，`{JSON}` 标签固定在正文开头（不随长行滚出视野且不污染拖选复制），自动拼装 `ChunkedDebugTree` 多片 JSON，并在日志详情与 JSON 弹窗中提供**语法高亮与 JSON 内关键词搜索导航**；自动忽略 `[pid]`、空容器及纯标量噪声。
  - **悬浮「回到底部 / N 条新日志」药丸**：向上翻阅历史或暂停时自动出现，一键跳回最新日志。
  - 右键快捷操作：仅看 PID / Tag / 包名、按时间边界（之后/之前/±5s）筛选、绑定别名、规则折叠、关键字高亮、进程调试（强停/重启/清数据/权限管理）及点击堆栈蓝色 `(File.kt:42)` 跳转外部编辑器。
  - **进程生命周期分隔行**：自动插入 `▶ PROCESS STARTED` / `■ PROCESS ENDED` 分隔标识，且不受常规级别过滤隐藏。
  - **双向剪贴板同步与媒体 / 离线文件**：侧栏一键**设备 ↔ 电脑双向剪贴板同步**（内嵌 `app_process` DEX 桥，免装辅助 APK，兼容 Android 6~17 与 macOS/Windows/Linux；小米/OPPO 等机型遇权限拦截可在开发者选项开启「USB 调试（安全设置）」）、一键截屏（支持复制剪贴板与保存 PNG）、加固版设备录屏（MP4，精确 PID `SIGINT` 封尾、优先写入 `/data/local/tmp/` 并回退 `/sdcard/`、内置 MP4 完整性与时长校验），支持导入/导出及拖拽打开 `.logcat`（兼容 Android Studio JSON）、`.json`、`.txt`、`.log`、`.xlog`、`.apk`（自动打开 ADB 工具箱应用管理并填入）以及 `.db` / `.sqlite` / `.sqlite3` / `.db3` / `.xml` / `.preferences_pb` / `.pb`（直接在应用存储检查器中打开）。
  - **scrcpy 实时投屏（系统自动探测，不随包捆绑）**：自动扫描 `PATH` 及常见包管理器目录（Homebrew / Scoop / WinGet / Chocolatey，Windows 优先真实安装目录而非 shims），检测到后在左侧工具栏（截屏 / 录屏旁）显示投屏图标，点击复用当前生效 `adb` 启动投屏；默认保留双向剪贴板文本复制粘贴，支持多台设备并发投屏与单设备防重、随主应用退出自动关闭、模拟器跳过 UHID、`/dev/uhid` 静默失效检测及定向降级重试（`--no-audio`、`-m 1920`、关闭 UHID）。
  - **一键导出脱敏诊断信息包**：在 **设置 → 媒体与备份** 中提供脱敏诊断包导出（JSON），汇总应用版本、OS、ADB/scrcpy 状态、脱敏设备摘要与最近错误日志；严格不读取任何凭据、私钥或 Vault 文件。

---

## 内置 ADB 探测策略

应用后端（`src-tauri/src/adb.rs`）按以下优先级自动解析可用 `adb`：

1. **用户自定义路径**：设置页中显式指定的 `adb` 可执行文件或其所在目录。
2. **Android SDK 环境变量**：`ANDROID_HOME`、`ANDROID_SDK_ROOT` 下的 `platform-tools/adb(.exe)`。
3. **平台默认 SDK 与常见包管理器路径**：如 macOS `~/Library/Android/sdk/platform-tools` / Homebrew，Windows `%LOCALAPPDATA%\Android\Sdk\platform-tools` / Scoop / Chocolatey，Linux `~/Android/Sdk/platform-tools`。
4. **系统 `PATH` 环境变量**：扫描系统 `PATH` 中的可执行 `adb`。
5. **便携目录兜底**：探测应用可执行文件同级目录、`platform-tools/` 或 `adb/` 子目录。
6. **随包内置官方精简 `platform-tools` 最终兜底**：读取 Tauri `resource_dir` 中打包的官方精简 `adb`（macOS：`adb`；Windows：`adb.exe`、`AdbWinApi.dll`、`AdbWinUsbApi.dll`；Linux x86_64：`adb`）。

> [!NOTE]
> 所有模式均默认共享标准 ADB 守护进程端口 `5037`，优先复用本机 Android SDK 的 `adb` 版本，避免与 Android Studio 发生端口或守护进程版本冲突；在未安装 Android SDK 的测试机/办公机上则无需任何配置即可开箱即用。

---

## 查询语法速查

| 语法示例 | 说明 |
| --- | --- |
| `package:mine` / `pkg:com.demo` | 按包名别名或包名子串筛选 |
| `tag:OkHttp` / `tag=:MainActivity` | Tag 子串匹配 / `=:` 精确匹配 |
| `tag~:^Http.*` 或 `/regex/` | `~:` 或 `/.../` 正则匹配 |
| `message:timeout` / `line:error` / `process:app` | 按消息正文、整行内容或进程名匹配 |
| `-tag:Chatty` / `-package:eu` | `-` 前缀取反排除 |
| `level:warn` / `level=:error` | 最低日志级别（`verbose`/`debug`/`info`/`warn`/`error`/`assert`）；`=:` 仅匹配精确级别 |
| `age:5m` | 相对时间窗口（支持 `s` / `m` / `h` / `d`） |
| `from:12:00:00 to:12:05:00` | 绝对时间边界（支持 `HH:MM:SS`、`YYYY-MM-DD_HH:MM:SS`、`YYYY-MM-DDTHH:MM:SS`、Unix 秒） |
| `is:crash` / `is:stacktrace` / `is:firebase` | 筛选崩溃、堆栈或 Firebase 日志 |
| `pid:1234` / `tid:5` | 按进程 ID 或线程 ID 精确筛选 |
| `buffer:crash` / `buf:main` | 按日志缓冲区筛选（`main` / `system` / `crash` / `events` / `radio`） |
| `name:"支付链路" (tag:Pay \| level:error)` | 指定筛选显示名称 + `&`（AND）、`\|`（OR）、`()` 分组组合 |

---

## 常用快捷键速查

macOS 使用 `⌘ (Cmd)`（不劫持系统文本框常用的 `⌃` 编辑键），Windows / Linux 使用 `Ctrl`；常用快捷键均可在 **设置 → 快捷键** 中搜索、反查与自定义：

| macOS | Windows / Linux | 功能 |
| --- | --- | --- |
| `⌘ T` / `⌘ W` | `Ctrl + T` / `Ctrl + W` | 新建标签页 / 关闭当前分屏、标签页或独立工具窗口 |
| `⌘ ⇧ T` | `Ctrl + Shift + T` | 撤销关闭上一个标签页 |
| `⌘ D` / `⌘ ⇧ D` | `Ctrl + D` / `Ctrl + Shift + D` | 向右分屏 / 向下分屏 |
| `⌘ 1–9` | `Ctrl + 1–9` | 快速切换第 1~9 个标签页 |
| `⌘ L` | `Ctrl + L` | 聚焦筛选输入框 |
| `⌃ Space` / `⌥ /` | `Ctrl + Space` / `Alt + /` | 触发筛选栏智能自动补全 |
| `⌘ F` | `Ctrl + F` | 当前视图内查找（支持区分大小写与正则，带入选区） |
| `Enter` / `⇧ Enter` | `Enter` / `Shift + Enter` | 在查找结果中跳转下 / 上一个匹配 |
| `⌘ K` | `Ctrl + K` | 清空日志视图（按设置可选同时清空设备缓冲区） |
| `↑` / `↓` | `↑` / `↓` | 上下移动选中行 |
| `⇧ ↑/↓` / `⇧ 点击` | `Shift + ↑/↓` / `Shift + 点击` | 扩展连续多选日志行 |
| `⌘ C` | `Ctrl + C` | 格式化复制选中日志行 |
| `⌘ B` | `Ctrl + B` | 切换当前行书签 |
| `⌘ +` / `⌘ -` / `⌘ 0` | `Ctrl + +` / `Ctrl + -` / `Ctrl + 0` | 放大字号 / 缩小字号 / 重置默认字号 (12px) |
| `⌘ ,` | `Ctrl + ,` | 打开设置弹窗 |
| `⌘ Enter` | `Ctrl + Enter` | 设置保存 / 开始 Xlog 解密 / 执行存储检查器只读 SQL |
| `Esc` | `Esc` | 关闭弹窗、下拉菜单或右键菜单 |

---

## 技术架构与目录结构

- **前端 (`src/`)**：React 19 + TypeScript + Vite 8 + `@tanstack/react-virtual` + `lucide-react`
- **后端 (`src-tauri/`)**：Tauri v2 + Rust（Edition 2024），依赖 `tokio`、`regex`、`chrono`、`rusqlite`、`quick-xml`、`k256`、`flate2`、`zstd`、`arboard`、`image`、`reqwest`

```text
├── splash.html                           # Windows 独立无边框零脚本静态启动卡入口
├── src/                                  # React 19 + TypeScript 前端源码
│   ├── api/
│   │   └── tauri.ts                      # 统一 Tauri IPC 契约层（102 个命令 + 14 个事件，按域拆分子模块）
│   ├── hooks/                            # 抽离的核心 Hooks（useWorkspacePersistence、useWorkspaceTabs、useDeviceEvents、
│   │                                     # useDeviceExplorer、useGlobalShortcuts、usePaneStreamSync、usePaneRecording、
│   │                                     # usePaneMediaActions、usePaneSearch、useViewportSlices、useFocusTrap、useToolWindowEnv 及单测）
│   ├── components/
│   │   ├── AppModals.tsx                 # 主窗口全局懒加载模态弹窗与错误边界容器
│   │   ├── LogcatPane.tsx                # 单窗格编排、设备绑定、书签与崩溃联动
│   │   ├── LogcatPaneToolbar.tsx         # 单窗格左侧垂直工具栏与锚点菜单
│   │   ├── LogViewport.tsx               # 虚拟滚动日志视口、选区、悬浮最新药丸与列拖拽
│   │   ├── LogRulerCanvas.tsx            # 右侧边缘 Error/Warn/Find/书签定位标尺 Canvas
│   │   ├── LogContextMenu.tsx            # Portal 右键菜单（完整键盘导航与无障碍支持）
│   │   ├── QueryBar.tsx                  # 双层语义高亮查询栏、校验提示、补全与收藏历史
│   │   ├── SplitView.tsx                 # 递归二叉树分屏布局与拖拽分割条
│   │   ├── BottomToolWindow.tsx          # 底部工具窗口容器（崩溃汇总 / 日志详情 / 书签切换）
│   │   ├── BookmarksDrawer.tsx           # 书签列表抽屉（相邻 Δ 时间差、隐藏数量提示与快速跳转）
│   │   ├── CrashSummaryDrawer.tsx        # Java / Native / ANR 崩溃汇总面板（含单测）
│   │   ├── LogDetailDrawer.tsx           # 单行日志详情、ChunkedDebugTree 分片拼装与 JSON 搜索
│   │   ├── JsonCodeView.tsx              # JSON 语法高亮与关键词搜索高亮渲染组件
│   │   ├── DeviceSelector.tsx            # 设备与离线文件选择器（支持键盘导航）
│   │   ├── DeviceExplorerDock.tsx        # 右侧停靠式设备文件浏览器面板（收起保留状态）
│   │   ├── GlobalTooltip.tsx             # 全局自定义 Tooltip（含单测）
│   │   ├── window/                       # 独立工具窗口统一外壳（ToolWindowShell）
│   │   ├── storage/                      # 独立「应用存储检查器」窗口（StorageInspectorApp、StoragePackageCombobox）
│   │   └── modals/                       # Settings（含 settings/ 6 个分区子组件，含 Keymap）、adb/（独立 AdbToolsApp 窗口与 4 个分区，含 Bugreport 及共享 AdbExplorerSection）、
│   │                                     # PackageAliases、ModifyViews、WifiAdb、XlogDecode（独立 XlogDecodeApp 窗口）、Screenshot、JsonViewer、Guide、Confirm
│   ├── utils/                            # querySyntax、keymap、foldRules、filterHistory、mappingHistory、formatters、bookmarkTimeline、diagnostics、aliases、splitTree、findHighlight、jsonHighlight、
│   │                                     # startupSplash、configBackup、xlogProfiles、updateCheck、clipboard、stackLink、evalResult、platform
│   ├── styles/                           # intellij-new-ui.css 入口（按序导入 tokens/layout/viewport/modals/guide-modal/adb-tools/tool-window/storage）
│   ├── App.tsx                           # 多标签页管理、弹窗编排、拖拽打开、顶栏与状态栏
│   ├── i18n.ts                           # 中/英文完整国际化文案（含 i18n.test.ts 一致性测试）
│   └── types.ts                          # 前后端共享数据模型与默认配置
├── src-tauri/                            # Tauri v2 + Rust 后端引擎
│   ├── src/
│   │   ├── session/                      # 会话状态与命令子模块
│   │   │   ├── mod.rs                    # AppState、环形缓存 StreamStore 与全局状态定义
│   │   │   ├── stream.rs                 # adb logcat 异步流读取、退避重连与进程生命周期跟踪
│   │   │   ├── pane/                     # 增量查询评估、折叠、源抽象、标尺统计与崩溃/ANR 去重汇总子模块
│   │   │   ├── chunked.rs                # ChunkedDebugTree 分片 JSON 按需拼装
│   │   │   ├── device.rs                 # 设备监听、Wi-Fi ADB、ADB 路径切换与别名配置命令
│   │   │   ├── io.rs                     # 日志导出与离线文件导入命令
│   │   │   ├── media.rs                  # 截屏、剪贴板写入与加固版 MP4 录屏会话（精确 PID 封尾与 box 校验）
│   │   │   ├── clipboard.rs              # 设备 ↔ 电脑双向剪贴板同步（内嵌 ClipBridge DEX）
│   │   │   ├── scrcpy.rs                 # 本机 scrcpy 自动探测与兼容启动（含降级重试）
│   │   │   ├── actions.rs                # 进程调试操作（强停/重启/清数据/权限）
│   │   │   ├── adb_tools.rs              # ADB 工具箱命令（APK/应用管理、设备概览、调试开关、代理、DeepLink、Unicode 文本推送、快捷按键与 reverse 端口转发）
│   │   │   ├── bugreport.rs              # 后台 adb bugreport .zip 采集（流式进度解析与取消清理）
│   │   │   ├── device_explorer/          # 设备文件浏览器子模块（path_parse/list_preview/transfer/mutation/tests）
│   │   │   ├── storage_inspector.rs      # 独立「应用存储检查器」会话编排（SQLite 只读 / SP 与 Preferences DataStore 事务编辑）
│   │   │   ├── tools.rs                  # R8 Retrace、Gradle 包名探测与外部编辑器跳转
│   │   │   └── pane_tests.rs             # 增量一致性、重连与崩溃去重单元测试
│   │   ├── adb.rs                        # 跨平台 6 级 ADB 探测、进程表、mDNS 与设备属性解析
│   │   ├── apk_label.rs                  # 基于 AXML/ARSC 解析的设备端应用显示名称提取
│   │   ├── storage/                      # SQLite 只读快照、SharedPreferences XML 与 DataStore 编解码子模块
│   │   ├── parser.rs                     # logcat -v epoch/-v long 行解析与 Crash/ANR 识别状态机
│   │   ├── query.rs                      # 布尔查询语法编译器与求值器
│   │   ├── xlog.rs                       # 纯 Rust Tencent Mars Xlog 扫描与 ECDH+TEA+zlib/zstd 解密
│   │   ├── retrace.rs                    # R8/ProGuard mapping.txt 流式类偏移索引与按需堆栈还原
│   │   ├── project.rs                    # Gradle applicationId 自动探测
│   │   ├── logcat_io.rs                  # Android Studio .logcat JSON 与纯文本编解码
│   │   ├── update.rs                     # 轻量 GitHub Releases 更新检查（reqwest）
│   │   ├── models.rs                     # 前后端序列化数据结构
│   │   ├── splash.rs                     # 冷启动小屏启动卡管理（macOS 原生 AppKit / Windows splash.html）
│   │   ├── tray.rs                       # 可选 macOS 顶部菜单栏 / 隐藏 Dock 与 Windows 系统托盘管理
│   │   └── lib.rs                        # Tauri 命令注册、窗口创建与菜单初始化
│   ├── resources/
│   │   ├── clip-bridge/                  # 内嵌 ClipBridge.java 与 clip-bridge.dex（免装 APK 剪贴板桥）
│   │   └── platform-tools/               # 随包内置官方精简 adb（macos/、windows/、linux/）
│   ├── tauri.conf.json                   # Tauri 公共构建与打包配置
│   ├── tauri.macos.conf.json             # macOS 专属资源覆盖配置（打包 macos platform-tools）
│   ├── tauri.windows.conf.json           # Windows 专属资源覆盖配置（打包 windows platform-tools）
│   └── tauri.linux.conf.json             # Linux 专属资源覆盖配置（打包 linux platform-tools）
└── releases/                             # 本地发布的安装包产物归档目录（如 .dmg）
```

---

## 环境要求

### 通用依赖

- **Node.js**（建议 22.12+）与 **pnpm**（仓库使用 `pnpm-lock.yaml` 锁定依赖）
- **Rust 工具链**（MSRV **1.94**，支持 Rust Edition 2024，包含 `rustc`、`cargo`、`clippy`）
- **Android Platform Tools (`adb`)**：可选；未安装时应用会自动回退至随包内置的 `adb`

### 平台系统依赖

- **macOS**：Xcode Command Line Tools（`xcode-select --install`）
- **Windows**：Microsoft C++ Build Tools（勾选「使用 C++ 的桌面开发」）及 WebView2 Runtime（Win10/11 通常已预装）
- **Linux（Ubuntu/Debian）**：
  ```bash
  sudo apt update && sudo apt install -y \
    build-essential curl wget file libxdo-dev \
    libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
    librsvg2-dev libssl-dev patchelf pkg-config
  ```

---

## 本地开发与测试

```bash
# 1. 安装前端依赖
pnpm install

# 2. 启动桌面应用开发模式（自动拉起 Vite 与 Tauri Rust 后端）
pnpm tauri dev

# 3. 前端类型检查与生产构建
pnpm build

# 4. 运行前端单元测试（Vitest）
pnpm test

# 5. 运行 Rust 后端库单元测试
cargo test --manifest-path src-tauri/Cargo.toml

# 6. 运行 Rust Clippy 静态检查（零告警）
cd src-tauri && cargo clippy --all-targets -- -D warnings

# 或一键串联全部检查（版本校验 + 单测 + 构建 + cargo test + clippy）
pnpm check
```

---

## 打包与发布

> [!NOTE]
> Tauri 桌面端打包依赖原生平台编译器与系统 SDK，**需要在对应操作系统上构建对应平台的安装包**。`src-tauri/tauri.macos.conf.json`、`src-tauri/tauri.windows.conf.json` 与 `src-tauri/tauri.linux.conf.json` 会由 Tauri CLI 在对应平台构建时自动合并，仅将当前平台的精简 `platform-tools` 打入应用资源包。

### macOS 打包

推荐直接使用一键打包脚本（会自动清理残留临时 DMG 挂载、处理偶发 `hdiutil` 占用重试，并归档至 `releases/`）：

```bash
# 仅打包并归档 DMG 到 releases/
pnpm package:mac

# 打包、归档并覆盖安装到 /Applications/Logcat Studio.app（自动验证内置 adb）
pnpm package:mac:install
```

如需手动指定架构：

```bash
pnpm install
pnpm tauri build --target aarch64-apple-darwin   # Apple Silicon
pnpm tauri build --target x86_64-apple-darwin    # Intel
pnpm tauri build --target universal-apple-darwin # Universal Binary（需先安装双目标）
```

- 产物默认位于 `src-tauri/target/release/bundle/`（或 `src-tauri/target/<target>/release/bundle/`）：
  - `macos/Logcat Studio.app`
  - `dmg/Logcat Studio_<version>_<arch>.dmg`
- 本地归档发布的安装包统一放置于仓库根目录的 `releases/` 下（已加入 `.gitignore`）。

### Windows 打包

```bash
pnpm install
pnpm package:win      # 一键打包脚本（scripts/package-windows.ps1）
# 或直接构建：
pnpm tauri build
```

- `src-tauri/tauri.windows.conf.json` 已设置 `"targets": ["nsis"]`，`tauri.conf.json` 已显式配置 `installMode: "currentUser"`，因此直接运行 `pnpm tauri build` 默认生成免管理员提权的 NSIS 安装包（安装至 `%LOCALAPPDATA%\Logcat Studio\`，无需 UAC 提权）；如需 `.msi`，请显式传入 `pnpm tauri build --bundles msi` 或 `pnpm tauri build --bundles nsis,msi`。
- 产物默认位于 `src-tauri/target/release/bundle/`：
  - `nsis/Logcat Studio_<version>_x64-setup.exe`
  - `msi/Logcat Studio_<version>_x64_en-US.msi`（使用 `--bundles msi` / `nsis,msi` 时生成）
- **绿色便携模式**：`pnpm package:win` 会额外产出带顶层目录封装的便携版 `.zip`（`Logcat-Studio-<version>-windows-<arch>-portable.zip`，内含 `logcat-studio.exe`、`platform-tools/` 与空文件 `portable.flag`；也可预先创建 `data/` 目录），应用会将配置与 WebView 数据保存在 `<exe_dir>/data/` 中随身携带。

### Linux 打包

推荐在 **Ubuntu 22.04 (`x86_64`)** 上构建，基于 glibc 2.35 基线，产出的 `.AppImage` 对新旧发行版兼容性最佳。

```bash
pnpm install
pnpm package:linux                                   # 默认产出 .deb + .AppImage 并归档至 releases/
# 可选参数：
bash scripts/package-linux.sh --bundles deb,appimage,rpm
bash scripts/package-linux.sh --portable             # 额外产出含 portable.flag 与 platform-tools/ 的便携 .tar.gz
bash scripts/package-linux.sh --bundles none --portable  # 仅构建便携 .tar.gz
```

- 在 Ubuntu 24.04 / Fedora 40+ 上打包 `.AppImage` 时，脚本默认设置 `NO_STRIP="true"`，规避新版 `strip` 与 `linuxdeploy` 的 `RELR` 兼容问题。
- 在 Linux `arm64` 宿主机上，因 Google 官方 `platform-tools` 仅提供 `x86_64` `adb`，脚本会自动跳过内置资源并提示回退使用系统 `adb`。
- **Android 真机 USB 权限排障**：若设备显示 `no permissions`，请安装 `android-sdk-platform-tools-common`（或配置 `udev` 规则）后重新插拔设备。
- **NVIDIA + Wayland 黑屏/渲染异常排障**：使用 `WEBKIT_DISABLE_DMABUF_RENDERER=1` 启动应用。

### 未签名安装包首次运行提示

自用或内部分发尚未接入 Apple Developer ID 公证与 Windows 代码签名时，首次打开可能出现系统安全拦截：

- **macOS**：若提示“无法验证开发者”或“应用已损坏”，请执行以下命令移除隔离属性后重试：
  ```bash
  xattr -cr "/Applications/Logcat Studio.app"
  ```
- **Windows**：若 SmartScreen 弹出“Windows 已保护你的电脑”，点击 **「更多信息」→「仍要运行」** 即可。

### GitHub Actions 手动打包与发布（macOS / Windows / Linux）

仓库内置的 [`.github/workflows/build.yml`](.github/workflows/build.yml) **仅支持手动触发（`workflow_dispatch`）**，不会在 `push` 或打 Tag 时自动打包：

1. 打开 GitHub 仓库 → **Actions → Manual Build & Release → Run workflow**。
2. 按需勾选打包类型（可单选或多选，至少选一项）：
   - **`build_dmg`**：macOS 安装包（`arm64` & `x64` `.dmg`）
   - **`build_exe`**：Windows 安装版（NSIS `.exe`）
   - **`build_portable`**：Windows 绿色便携版（含 `logcat-studio.exe`、`platform-tools/`、`portable.flag` 的 `.zip`）
   - **`build_msi`**：Windows 安装版（`.msi`）
   - **`build_deb`**：Linux 安装包（`.deb` / Ubuntu & Debian `x64`，基于 `ubuntu-22.04` 构建）
   - **`build_appimage`**：Linux 跨发行版免安装版（`.AppImage` `x64`，基于 `ubuntu-22.04` 构建）
   - **`build_linux_portable`**：Linux 便携版（含 `logcat-studio`、`platform-tools/`、`portable.flag` 的 `.tar.gz` `x64`）
   - **`draft_release`**：新建 Release 时是否先存为草稿
3. 工作流的 `prepare` 任务会先运行 `node scripts/sync-version.mjs --check` 校验四端清单版本号一致，再读取 `src-tauri/tauri.conf.json` 中的 `version`，自动定位或创建对应 **`v<version>`** 的 GitHub Release。
4. **同类型产物唯一替换**：在同一版本 Release 中，每种类型（`arm64 DMG` / `x64 DMG` / `.exe` / `.msi` / `.zip` / Linux `x64 .deb` / `.AppImage` / `.tar.gz`）仅保留最新一份——上传新产物前会自动删除该版本下同类型的旧文件，其他未勾选的类型保持不变。

### 发版前检查

1. 运行 `pnpm version:bump <x.y.z>`（或修改 `package.json` 后运行 `pnpm version:sync`）一键同步 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 与 `src-tauri/Cargo.lock` 中的 `logcat-studio` 版本，并可用 `pnpm version:check` 校验一致性。
2. 确认以下检查全部零错误、零告警通过：
   - `pnpm build`
   - `pnpm test`
   - `cargo test --manifest-path src-tauri/Cargo.toml`
   - `cd src-tauri && cargo clippy --all-targets -- -D warnings`

---

## 许可证

基于 [MIT License](LICENSE) 开源。
