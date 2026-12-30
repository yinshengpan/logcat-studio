<div align="center">

<img src="src-tauri/icons/128x128.png" width="88" alt="Logcat Studio" />

# Logcat Studio

**面向移动开发者的现代桌面 Android / iOS 日志与 Mars Xlog 分析工具**

[![Release](https://img.shields.io/github/v/release/yinshengpan/logcat-studio?color=3574f0)](https://github.com/yinshengpan/logcat-studio/releases/latest) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)](https://tauri.app) [![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev) [![Rust](https://img.shields.io/badge/Rust-2024-000000?logo=rust&logoColor=white)](https://www.rust-lang.org) [![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)](#安装)

**简体中文** | [English](README.md)

[在线预览与官网](https://logcat.pc.ci) · [安装](#安装) · [核心能力](#核心能力) · [查询语法](#查询语法) · [快捷键](#快捷键) · [架构与开发](#架构与开发)

<br />

<img src="docs/images/screenshot.png" alt="Logcat Studio 显示已连接 Pixel 5 的实时 Android 日志" width="900" />

<br />

| `20 MB` | `2 GiB` | `Rust` | `:5037` |
| :---: | :---: | :---: | :---: |
| 默认环形缓冲（可调 `1–256 MB`） | 流式 R8 `mapping.txt` 索引 | 原生 Mars Xlog 解密 | 共享 ADB 端口，与 AS 共存 |

</div>

---

## 安装

前往 [**logcat.pc.ci**](https://logcat.pc.ci)（提供在线交互预览与自动识别系统下载）或 [**GitHub Releases**](https://github.com/yinshengpan/logcat-studio/releases) 获取最新安装包：

| 平台 | 安装包 | 说明 |
| :--- | :--- | :--- |
| **macOS** | `.dmg`（Apple Silicon 选 `arm64`，Intel 选 `x64`） | 打开后将 **Logcat Studio** 拖入 **应用程序** 文件夹 |
| **Windows** | NSIS `.exe`、`.msi` 或便携版 `.zip` | 默认当前用户安装（无需 UAC 提权）；便携版解压即用 |
| **Linux** | `.AppImage`、`.deb`、`.rpm` 或便携版 `.tar.gz` | Ubuntu 22.04/24.04 运行 `.AppImage` 需 `libfuse2` / `libfuse2t64` 或 `--appimage-extract-and-run`；`arm64` 回退系统 `adb` |

> [!IMPORTANT]
> **未签名安装包首次运行提示**
>
> 应用暂未使用 Apple Developer ID 签名公证与 Windows 代码签名：
> - **macOS** 若提示「“Logcat Studio”已损坏，无法打开」，**请勿点击「移到废纸篓」**，点击取消后在终端执行：
>   ```bash
>   xattr -cr "/Applications/Logcat Studio.app"
>   ```
> - **Windows** 若 SmartScreen 提示「Windows 已保护你的电脑」，点击 **「更多信息」→「仍要运行」** 即可。

---

## 核心能力

- **IntelliJ IDEA New UI 与原生桌面体验**：跟随系统/深色/浅色主题、中英双语、各平台冷启动小屏启动卡、可选菜单栏/系统托盘模式，以及自动剥离本机路径与私钥的 JSON 配置导入导出。
- **1:1 Android Studio 查询语法**：双层语义高亮、`Ctrl+Space` 智能补全、收藏全量保留与最近 20 条去重历史，内置 `package:mine` 及从 `build.gradle(.kts)` 自动探测 `applicationId`。
- **零配置内置 ADB 与设备工具**：优先复用本机 SDK 并回退随包精简 `platform-tools`（共享 `:5037`），支持 Wi-Fi 配对/mDNS、右侧停靠式设备文件浏览器、独立 ADB 工具箱与 `scrcpy` 自动探测。
- **iOS 实时日志、配对、CoreDevice 控制与沙盒浏览（纯 Rust `idevice` / `usbmuxd`）**：无需 Xcode 即可发现 USB/Wi-Fi iOS 设备（全平台运行免提权；Windows 经本机 AMDS `127.0.0.1:27015` + 纯用户态 `jktcp` 通信、零 WinTun，标准非管理员账户安装微软商店版「Apple 设备（Apple Devices）」后**打开并保持后台最小化**即可直接使用，免提权 CoreDevice 隧道支持 **iOS 17.4+（含 iOS 27+ Cryptex1）**，并可自动复用 `%USERPROFILE%\.pymobiledevice3` DDI 缓存；内置「使用指南」支持一键导出免管理员 Windows 安装与 7 项环境体检脚本 `scripts/windows-ios-setup.cmd`），提供一键「请求信任配对」（补齐 Windows 首次信任断点），优先通过 `os_trace_relay` 采集结构化 `os_log`（异常自动回退 `syslog_relay`）、映射 Bundle ID，切入 iOS 默认启用「仅应用」（`-buffer:system`）过滤 `com.apple.*` 与裸名 Apple 框架噪音并支持 Darwin 崩溃识别；在右侧设备文件浏览器中免越狱开放 `/CrashReports`（`.ips`/`.crash`）、`/Apps/<bundle_id>`（Debuggable 开发包或开启文件共享的应用沙盒，支持二进制 `.plist` 自动转 XML 预览及 SQLite 只读打开）与 `/Media`。在 **macOS** 下，USB 直连的 iOS 真机还通过原生 `CoreMediaIO` + `AVFoundation` 开放 **60fps MP4 录屏**（可选音频采集，开启后按需请求麦克风权限）与**实时只读投屏预览**（免开发者模式、免 DDI、不抢 CoreDevice 隧道，首次使用需授予相机权限），并在截屏遇未开开发者模式 / 缺少 DDI 时自动回退 `CoreMediaIO` 抓帧（活跃 `stdout` 捕获期间若已授相机权限也会优先保活抓帧）。在 **Windows / Linux** 下，USB 直连且开放 `com.apple.coredevice.displayservice` 的设备（如 iOS 26/27+）通过纯 Rust `idevice display_stream` + 用户态 `jktcp` 隧道提供免管理员、零 WinTun 的原生 **HEVC MP4 录屏**与 **WebCodecs 只读投屏预览**（需开发者模式 + DDI），支持**按真实视频比例自动适配窗口**、**断线静默自动重连**、**跟随深浅主题背景**、**纯净设备名（型号）窗口标题 + 顶栏系统版本展示**，以及**投屏/录屏期间复用 RSD 隧道**（双向剪贴板与截屏无需退出投屏）；内置使用指南提供面向非技术/技术双人群的独立 **「Windows 连接 iPhone 指南」** 页签（两档傻瓜流程 + 折叠进阶命令）。同时基于纯用户态 `CoreDeviceProxy` + `jktcp` RSD 隧道（零 WinTun）提供**设备截屏**（iOS 17+ `screencaptureservice` / DVT 回退；iOS ≤16 `screenshotr`）、**双向剪贴板同步**（iOS 17+ `pasteboardservice`）以及**应用强制停止与重启**（iOS 17+ `appservice`，重启时尽力挂载 `openstdiosocket` 实时捕获 `stdout`/`stderr` 明文输出）；仅在服务未就绪时按需检查开发者模式并自动挂载本机 DDI（解析 `BuildManifest.plist` 兼容新版 Xcode 编号镜像，也可在「设置 → 工具 → iOS DDI 目录」指定，或使用 `%LOCALAPPDATA%\LogcatStudio\ios-ddi` / `~/.logcat-studio/ios-ddi` / `LOGCAT_STUDIO_IOS_DDI_DIR`；首次个性化签名需直连 `http://gs.apple.com`，`idevice` TSS 不走系统 HTTP 代理）。
- **多窗格分屏与时间轴分析**：支持横向/纵向递归分屏与防循环时间轴同步、`+Δt` 耗时差列、书签备注与 Markdown 时间线导出，以及智能 `{JSON}` 预览与 `ChunkedDebugTree` 自动拼装。
- **崩溃 / ANR 去重与 R8 Retrace**：自动汇总并去重 Java Crash、Native Crash（tombstone / Scudo / ART Abort）与重复 ANR；流式索引最高支持 `2 GiB` `mapping.txt`，点击蓝色栈帧跳转外部编辑器。
- **纯 Rust Mars Xlog 解密**：独立窗口原生实现 `secp256k1` ECDH（会话密钥缓存）+ 16 轮 TEA 与 `zlib` / `zstd` 解压，采用流式 `BufWriter` 原子输出、支持批量目录解密、损坏块与崩溃尾块挽救，私钥档案仅存本机。
- **应用存储检查器**：独立窗口提供 SQLite 只读快照检视（自动重放 `-wal`、双层 **SQL 关键词高亮编辑器**、内置 **15 组分类 SQL 使用说明弹窗**支持自动代入当前表与一键填入/复制、12s 超时只读 SQL、CSV/JSON 导出），并支持 SharedPreferences XML 与 Jetpack DataStore（`.preferences_pb`）强停事务编辑。
- **APK 检查器、包体分析与反编译（16 KB 适配、R8 & JADX）**：独立双模式窗口（**包体分析** / **代码反编译**）。包体分析基于纯 Rust 零外部依赖引擎，支持分类体积占比条、虚拟化文件树、大文件排行、Native `.so` **16 KB 页大小联合检查**（ELF `PT_LOAD` + ZIP 偏移 + `extractNativeLibs`）、DEX 64K 方法数上限与包体积估算（联动 `mapping.txt`）、CRC-32 重复文件检测、`AndroidManifest.xml` 核心声明清单（`uses-permission` / `queries` / `meta-data` / 特性与依赖库）与签名方案（v1/v2/v3/v3.1）、`resources.arsc` 结构化解析浏览器、图片/XML/文本/Hex 就地预览以及双 APK 对比；代码反编译支持 DEX 符号检索、四态 R8 混淆诊断及 `-keep` 规则建议、按需后台整包 `jadx` 工作区缓存与复用直拷导出。
- **纯 Rust Android 网络抓包（HTTP / HTTPS MITM / WebSocket / SSE）**：独立窗口零外部运行时（`hyper` + `tokio-rustls` + `rcgen`），支持一键 USB `adb reverse` 抓包（停止/退出自动还原设备代理）、可选 Wi-Fi LAN 模式、上游二级代理串联、自动检测设备 CA 状态并一键安装用户 CA / Root `tmpfs` 系统 CA 覆盖（含 `http://logcat.proxy/ca.crt` 直下）、域名 SSL 解密/透传规则、透明 RFC 6455 WebSocket 帧嗅探、SSE 流式预览、`gzip`/`deflate`/`zstd`/`br` 自动解压、**Map Local / Map Remote**、**请求重放与编辑重发**、**请求/响应实时断点拦截**、**弱网限速/延迟/丢包模拟**、复制 cURL、导出 HAR 1.2 及一键**跳转 Logcat（±2s）**。
- **剪贴板桥、媒体录制与诊断包**：Android 内嵌免 APK 的 `app_process` 与 iOS 17+ USB `pasteboardservice` 双向剪贴板同步（两端拉取手机剪贴板时均自动识别**文本与图片**直写电脑剪贴板，支持 EXIF 方向校正以及 HEIC/HEIF/AVIF 的 Android 设备端 `BitmapFactory` / macOS `CoreImage` / iOS 按需 JPEG 转码兜底）、一键截屏与加固版 MP4 录屏、拖拽打开 `.logcat` / `.xlog` / `.apk` / `.db` / `.xml` / `.preferences_pb` 与脱敏诊断信息包导出。

<details>
<summary>展开完整功能细节与内置 ADB 探测策略</summary>

### 深度功能细节

- **冷启动与托盘**：macOS 原生 AppKit `600×375` 深色插画启动卡 + 透明预热主窗口 `0.22s` 交叉淡入；Windows 独立无边框零脚本 `splash.html` 窗口；Linux 主窗口平滑淡出遮罩。可选 macOS 顶部菜单栏隐藏 Dock / Windows 系统托盘模式（左键显隐、右键菜单，本地持久化消除启动闪现）。
- **查询替换与视图交互**：点击包名别名芯片或前台应用按钮自动互斥替换旧正向 `package:` 条件；标签页支持紧贴标签栏的新建 `+` 按钮、中键关闭、双击空白新建（Windows/Linux；macOS 保留原生双击缩放）、拖拽排序与 `Cmd/Ctrl+Shift+T` 撤销关闭，缓冲水位统一在底部固定高度状态栏局部订阅展示（零抖动）；视图内查找（`Cmd/Ctrl+F`）支持一键转为筛选条件且保留正则转义；软清屏顶部展示恢复历史横幅，大型离线文件超限展示截断提示；自动插入不受级别过滤隐藏的 `▶ PROCESS STARTED` / `■ PROCESS ENDED` 分隔行，向上翻阅出现悬浮「回到底部 / N 条新日志」药丸。
- **设备文件浏览器与 ADB 工具箱**：右侧停靠式浏览器支持拖拽调宽、隐藏态按需探测 ADB、收起保留树状态、虚拟化 TreeTable 渲染、常用路径快捷跳转、路径栏编辑直跳（`Cmd/Ctrl+L`）、行内重命名（`F2`）、修改时间与大小列（悬停看权限）、多用户 `run-as` 沙盒探测及右键直接打开 `.log`/`.xlog`；独立 ADB 工具箱按 Tab 懒加载并在切回时自动刷新顶层 Activity，含应用管理（虚拟滚动列表与可视区批量解析应用名、首次安装与最近更新时间展示及排序、拖入 `.apk` 安装含 `-t` testOnly 选项、`可调试`/安装来源标识、卸载保留数据 `-k`、清数据并重启及批量权限变更计数回显）、设备调试（设备概览、Wi-Fi 名称、布局边界、深色模式、字体缩放）、独立 HTTP 代理分区（全局代理开关、最近记录、电脑系统代理自动检测与一键同步、本机局域网 IP 快捷端口填充及网络抓包直达入口）、DeepLink 与中文/Emoji/多行文本推送及后台 **Bugreport** `.zip` 采集（实时进度与取消）；内置使用指南弹窗底栏同时提供官方网站（`logcat.pc.ci`）直达入口。
- **应用存储安全边界**：SQLite 使用 `rusqlite` bundled，只读 SQL 支持实时关键词高亮、15 组分类 SQL 使用说明弹窗、`Cmd/Ctrl+Enter` 与 PRAGMA 白名单，导出 UTF-8 BOM CSV/JSON；XML 与 `.preferences_pb` 写入前强停应用防内存覆写，保存后可选自动重启，未保存草稿切换/刷新/关窗前二次确认；`EncryptedSharedPreferences`、`bytes` 字段与自定义 Proto `.pb` 保持只读并支持通用 Proto Wire 解码。
- **双向剪贴板与 `scrcpy`**：剪贴板 DEX 桥兼容 Android 6~17 与三端桌面（小米/OPPO 遇拦截可在开发者选项开启「USB 调试（安全设置）」）；`scrcpy` 自动扫描 `PATH` 与 Homebrew / Scoop / WinGet / Chocolatey（Windows 优先真实目录而非 shims），复用当前 `adb` 并默认开启剪贴板同步，支持多设备并发与防重、随主应用退出关闭、模拟器跳过 UHID 及定向降级重试（`--no-audio`、`-m 1920`、关闭 UHID）。
- **配置备份、轻量更新与脱敏诊断**：配置导入/导出自动剥离 ADB / 源码目录 / Mapping / `jadx` 等本机路径及外部编辑器命令模板；启动时或手动检查 GitHub 最新 Release（仅提示跳转，不自动下载安装）；**设置 → 媒体与备份** 可导出脱敏 JSON 诊断包（绝不读取凭据、私钥或 Vault 文件）。
- **JSON 预览与搜索**：识别正文任意位置具备结构的 JSON 对象/数组，`{JSON}` 标签固定行首不随长行滚出且不污染拖选复制，自动忽略 `[pid]`、空容器与纯标量噪声；详情抽屉与 JSON 弹窗均支持语法高亮与关键词搜索导航。

### 内置 ADB 6 级探测优先级（`src-tauri/src/adb.rs`）

1. **用户自定义路径**：设置页中显式指定的 `adb` 可执行文件或其所在目录。
2. **Android SDK 环境变量**：`ANDROID_HOME`、`ANDROID_SDK_ROOT` 下的 `platform-tools/adb(.exe)`。
3. **平台默认 SDK 与包管理器目录**：macOS `~/Library/Android/sdk/platform-tools` / Homebrew，Windows `%LOCALAPPDATA%\Android\Sdk\platform-tools` / Scoop / Chocolatey，Linux `~/Android/Sdk/platform-tools`。
4. **系统 `PATH`**：扫描 `PATH` 中的可执行 `adb`。
5. **便携目录兜底**：应用同级目录、`platform-tools/` 或 `adb/` 子目录。
6. **随包官方精简 `platform-tools`**：读取 Tauri `resource_dir`（macOS: `adb`；Windows: `adb.exe`、`AdbWinApi.dll`、`AdbWinUsbApi.dll`；Linux x86_64: `adb`）。

所有模式默认共享标准 ADB 端口 `5037`，优先复用本机 Android SDK 版本避免与 Android Studio 冲突；未安装 SDK 时开箱即用。

</details>

---

## 查询语法

| 语法示例 | 说明 |
| :--- | :--- |
| `package:mine` / `pkg:com.demo` | 按包名别名或包名子串筛选 |
| `tag:OkHttp` / `tag=:MainActivity` | Tag 子串匹配 / `=:` 精确匹配 |
| `tag~:^Http.*` 或 `/regex/` | `~:` 或 `/.../` 正则匹配 |
| `message:timeout` / `line:error` / `process:app` | 按消息正文、整行内容或进程名匹配 |
| `-tag:Chatty` / `-package:eu` | `-` 前缀取反排除 |
| `level:warn` / `level=:error` | 最低日志级别（`verbose`/`debug`/`info`/`warn`/`error`/`assert`）；`=:` 精确匹配 |
| `age:5m` | 相对时间窗口（支持 `s` / `m` / `h` / `d`） |
| `from:12:00:00 to:12:05:00` | 绝对时间边界（`HH:MM:SS`、`YYYY-MM-DD_HH:MM:SS`、`YYYY-MM-DDTHH:MM:SS`、Unix 秒） |
| `is:crash` / `is:stacktrace` / `is:firebase` | 筛选崩溃、堆栈或 Firebase 日志 |
| `pid:1234` / `tid:5` | 按进程 ID 或线程 ID 精确筛选 |
| `buffer:crash` / `buf:main` | 按日志缓冲区筛选（`main` / `system` / `crash` / `events` / `radio`） |
| `name:"支付链路" (tag:Pay \| level:error)` | 指定筛选显示名称 + `&`（AND）、`\|`（OR）、`()` 分组组合 |

---

## 快捷键

macOS 使用 `⌘ (Cmd)`（不劫持系统文本框常用的 `⌃` 编辑键），Windows / Linux 使用 `Ctrl`；常用绑定均可在 **设置 → 快捷键** 中搜索与自定义：

| macOS | Windows / Linux | 功能 |
| :--- | :--- | :--- |
| `⌘ T` / `⌘ W` | `Ctrl + T` / `Ctrl + W` | 新建标签页 / 关闭当前分屏、标签页或独立工具窗口 |
| `⌘ ⇧ T` | `Ctrl + Shift + T` | 撤销关闭上一个标签页 |
| `⌘ D` / `⌘ ⇧ D` | `Ctrl + D` / `Ctrl + Shift + D` | 向右分屏 / 向下分屏 |
| `⌘ 1–9` | `Ctrl + 1–9` | 快速切换第 1~9 个标签页 |
| `⌘ L` | `Ctrl + L` | 聚焦筛选输入框 |
| `⌃ Space` / `⌥ /` | `Ctrl + Space` / `Alt + /` | 触发筛选栏智能自动补全 |
| `⌘ F` | `Ctrl + F` | 当前视图内查找（大小写/正则，带入选区） |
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

## 架构与开发

- **前端 (`src/`)**：React 19 + TypeScript + Vite 8 + `@tanstack/react-virtual` + `lucide-react`
- **后端 (`src-tauri/`)**：Tauri v2 + Rust (Edition 2024)，核心依赖 `tokio`、`regex`、`chrono`、`rusqlite`、`quick-xml`、`k256`、`flate2`、`zstd`、`arboard`、`image`、`reqwest`

```text
Android (ADB :5037) / iOS (usbmuxd / CoreDevice) / Offline Files (.logcat, .xlog, .db, .xml, .preferences_pb)
            │
            ▼
Rust Backend (src-tauri/)
  ├─ stream / parser / query     (VecDeque 增量过滤 · 环形缓冲 · 崩溃/ANR 去重)
  ├─ ios                         (usbmuxd · os_trace · AFC · CoreDevice / display_stream)
  ├─ retrace / xlog / storage    (2 GiB 流式索引 · ECDH+TEA 解密 · SQLite WAL 快照)
  ├─ apk_analyzer / dex_index    (ZIP/ZIP64 · ELF 16 KB 检查 · AXML 与 ARSC 浏览器 · DEX 64K)
  ├─ proxy                       (hyper + rustls MITM · WS/SSE 嗅探 · CA 安装 · HAR 1.2)
  └─ adb / explorer / bugreport  (6 级探测 · ClipBridge DEX · scrcpy 自动探测)
            │  Tauri IPC (163 commands · 25 events)
            ▼
React 19 UI (src/)
  └─ Virtual Viewport · QueryBar · SplitView · Crash/Bookmarks · Standalone Tool Windows
```

```bash
pnpm install     # 安装前端依赖
pnpm tauri dev   # 启动桌面开发模式（Vite + Rust 后端）
pnpm check       # 全量自检：version:check + lint + test + build + fmt:check + cargo test + clippy
```

<details>
<summary>目录结构概览</summary>

```text
├── splash.html                  # Windows 独立无边框零脚本静态启动卡入口
├── src/                         # React 19 + TypeScript 前端源码
│   ├── api/                     # 统一 Tauri IPC 契约层（按域拆分子模块，由 tauri.ts 重导出）
│   ├── hooks/                   # 核心状态与交互 Hooks（持久化、标签页、搜索、设备浏览器、快捷键等）
│   ├── components/              # 视口、查询栏、递归分屏、底部抽屉、设备浏览器、独立工具窗口外壳与弹窗
│   ├── utils/                   # 查询语法、快捷键、折叠规则、书签导出、脱敏诊断、配置备份等工具及单测
│   ├── styles/                  # 主题令牌与按域拆分的样式层（tokens/layout/viewport/modals/storage...）
│   └── i18n/ / types/           # 完整中英文文案（含一致性校验）与按领域拆分的共享类型模型
├── src-tauri/                   # Tauri v2 + Rust 后端引擎
│   ├── src/
│   │   ├── session/             # 会话状态、流式读取、driver.rs、pane/ 增量引擎、device_explorer/、adb_tools/、storage_inspector/ 与媒体命令
│   │   ├── host/                # 宿主机 OS 抽象层（macOS / Windows / Linux）
│   │   ├── ios/                 # 纯 Rust iOS 发现、os_trace/syslog 流、AFC 沙盒浏览与 CoreDevice/RSD 隧道
│   │   ├── apk_analyzer/        # 纯 Rust APK/AAB 包体分析器（AXML、ARSC、ELF 16 KB、Diff）
│   │   ├── proxy/               # 纯 Rust HTTP/HTTPS MITM 代理、WS/SSE 嗅探、CA、规则与 HAR 1.2
│   │   ├── storage/             # SQLite 只读快照、SharedPreferences XML 与 DataStore 编解码
│   │   ├── models/ / dex_index/ / xlog/  # 按领域拆分的 IPC 模型、DEX 符号索引与 Mars Xlog 解密
│   │   ├── adb.rs / parser.rs / query.rs / xlog_vault.rs / retrace.rs / logcat_io.rs / apk_label.rs
│   │   ├── portable.rs / tool_windows.rs / project.rs / update.rs / splash/ / tray/ / lib.rs
│   ├── resources/               # 内嵌 clip-bridge.dex 与各平台官方精简 platform-tools
│   └── tauri.*.conf.json        # 公共与分平台打包资源覆盖配置
├── scripts/                     # 版本同步、三端打包脚本与官网 Release 清单生成脚本
├── website/                     # 官网与交互式预览静态站点（GitHub Pages 自动部署）
└── releases/                    # 本地归档安装包目录（已忽略）
```

</details>

<details>
<summary>环境要求与平台系统依赖</summary>

- **通用**：Node.js **22.12+** 与 `pnpm`（`pnpm-lock.yaml` 锁版）；Rust 工具链（MSRV **1.94**，Edition 2024，含 `clippy`）；`adb` 可选（未安装自动回退内置）。
- **macOS**：Xcode Command Line Tools（`xcode-select --install`）。
- **Windows**：Microsoft C++ Build Tools（「使用 C++ 的桌面开发」）与 WebView2 Runtime（Win10/11 通常已预装）。
- **Linux（Ubuntu/Debian）**：
  ```bash
  sudo apt update && sudo apt install -y \
    build-essential curl wget file libxdo-dev \
    libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
    librsvg2-dev libssl-dev patchelf pkg-config
  ```

</details>

<details>
<summary>三端本地打包与 GitHub Actions 发布</summary>

> Tauri 依赖原生编译器与系统 SDK，**需要在对应操作系统上构建对应平台的安装包**。各平台 `tauri.<os>.conf.json` 会自动合并，仅打包当前平台的精简 `platform-tools`。

#### macOS

```bash
pnpm package:mac          # 打包并归档 DMG 到 releases/
pnpm package:mac:install  # 打包、归档并覆盖安装至 /Applications（自动验证内置 adb）
# 通过打包脚本指定架构（自动复用本地/ad-hoc 签名与 hdiutil DMG 逻辑）：
bash scripts/package-macos.sh --target aarch64-apple-darwin   # Apple Silicon
bash scripts/package-macos.sh --target x86_64-apple-darwin    # Intel
bash scripts/package-macos.sh --target universal-apple-darwin # Universal Binary
```

> macOS 本地打包会自动探测名为 `Logcat Studio Local`（或通过 `LOGCAT_MACOS_SIGN_IDENTITY` 指定）的本地代码签名证书，以便在重打包后持久保留相机权限；未配置时自动回退为绑定 `Entitlements.plist` 的标准 ad-hoc 签名（正式发布签名可传入 `APPLE_SIGNING_IDENTITY`）。

#### Windows

```bash
pnpm package:win   # 一键打包 NSIS 安装包 + 便携 .zip（scripts/package-windows.ps1）
pnpm tauri build   # 默认生成免提权 currentUser NSIS 安装包；需 MSI 请传 --bundles msi
```

便携版 `.zip` 内含 `logcat-studio.exe`、`platform-tools/` 与 `portable.flag`（或预先创建 `data/` 目录），数据保存在 `<exe_dir>/data/`。

#### Linux

建议在 **Ubuntu 22.04 (`x86_64`, glibc 2.35)** 基线构建：

```bash
pnpm package:linux                                       # 默认产出 .deb + .AppImage 至 releases/
bash scripts/package-linux.sh --bundles deb,appimage,rpm # 可选叠加 .rpm
bash scripts/package-linux.sh --portable                 # 额外产出含 portable.flag 的便携 .tar.gz
```

- Ubuntu 24.04 / Fedora 40+ 默认设置 `NO_STRIP="true"` 规避 `linuxdeploy` 的 `RELR` 兼容问题。
- Linux `arm64` 因官方 `platform-tools` 仅提供 `x86_64` `adb`，会自动跳过内置资源并回退系统 `adb`。
- USB 真机报 `no permissions` 请安装 `android-sdk-platform-tools-common` 或配置 `udev` 规则；NVIDIA + Wayland 渲染异常可加 `WEBKIT_DISABLE_DMABUF_RENDERER=1`。

#### GitHub Actions 工作流

- **手动打包与发布**（[`.github/workflows/build.yml`](.github/workflows/build.yml)，仅 `workflow_dispatch` 触发）：在 **Actions → Manual Build & Release → Run workflow** 按需勾选 `build_dmg` / `build_exe` / `build_portable` / `build_msi` / `build_deb` / `build_appimage` / `build_linux_portable` / `draft_release`。`prepare` 任务会校验 6 处清单与官网兜底版本一致性并定位或创建 `v<version>` Release；同类型产物仅保留最新一份（上传前自动替换旧文件）。macOS 任务在单台 `macos-latest` runner 上通过 `scripts/package-macos.sh --target <triple>` 串行构建 `arm64` 与 `x64` DMG；可选配置仓库 Secrets `MACOS_LOCAL_CERT_BASE64`、`MACOS_LOCAL_CERT_PASSWORD` 与 `MACOS_LOCAL_SIGN_IDENTITY` 在临时钥匙串导入本地自签证书（或配置 `APPLE_SIGNING_IDENTITY` 走正式发布签名），未配置时（如 Fork 仓库）自动回退标准 ad-hoc 签名。
- **官网自动部署**（[`.github/workflows/deploy-site.yml`](.github/workflows/deploy-site.yml)）：推送 `website/` 等相关改动到 `main`、`Manual Build & Release` 运行成功（`workflow_run`）、手动更新 Release 或手动触发 `workflow_dispatch` 时，自动抓取最新产物清单（`release-manifest.json`）并部署至 GitHub Pages（`https://logcat.pc.ci`）。

#### 发版前检查

1. 运行 `pnpm version:bump <x.y.z>` 一键同步 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`website/index.html` 与 `website/app.js`（可用 `pnpm version:check` 校验）。
2. 确保 `pnpm check` 零错误、零告警通过。

</details>

---

## 许可证

基于 [MIT License](LICENSE) 开源。
