# Logcat Studio

基于 **Tauri v2 + React + TypeScript + Rust** 构建的跨平台桌面端 Android Logcat 日志查看与分析工具，界面风格对标 IntelliJ New UI，提供比原生 Logcat 更丰富的检索、调试与排障能力。

---

## 核心功能

### 1. 设备连接与日志流管理
- **实时设备监听**：自动探测本机 `adb`（支持自定义路径），实时监听 USB 真机与模拟器上线、离线与未授权状态提示。
- **Wi-Fi 无线调试**：内置无线配对（Android 11+ `adb pair`）与连接（`adb connect`）弹窗。
- **稳健日志流**：优先使用 `adb logcat -v long -v epoch` 采集并兼容回退至 `-v long`，支持多缓冲区（`main` / `system` / `crash` / `events` / `radio`）、自动识别 `--------- beginning of / switch to` 缓冲区切换、指数退避重连及连接状态横幅提示。
- **离线文件分析**：支持导入与导出兼容 Android Studio 的 `.logcat`（JSON 格式）文件及纯文本 `.txt`。

### 2. 强力筛选语法与智能补全
- **丰富查询键**：支持 `package:` / `pkg:`、`tag:`、`message:` / `msg:`、`line:`、`process:` / `proc:`、`level:` / `lvl:`、`age:`（如 `30s` / `5m` / `2h` / `1d`）、`is:`（`crash` / `stacktrace` / `firebase`）、`pid:`、`tid:`、`buffer:` / `buf:` 以及自定义筛选命名 `name:"..."`。
- **匹配修饰符与逻辑组合**：支持子串匹配、精确匹配（`=:`）、正则匹配（`~:` 或 `/regex/`）、取反排除（`-` 前缀），以及 `&`（AND）、`|`（OR）、`()` 分组括号。
- **包名别名与自动识别**：内置 `package:mine` 等自定义别名管理，支持通配符（如 `com.app.eu*`）与多包名绑定；在设置中配置项目源码根目录后，可自动解析 `build.gradle` / `build.gradle.kts` 中的 `applicationId` 生成 `package:mine`。
- **实时高亮与补全**：双层语义高亮输入框 + `Ctrl+Space` / 键入自动补全（别名、设备包名、Tag、进程名、级别、时间窗、缓冲区），支持收藏夹与查询历史。

### 3. 崩溃 / ANR 排障与进程调试
- **非模态崩溃 / ANR 汇总面板**：工具栏一键展开当前过滤流中的所有 Java Crash、Native Crash 与 ANR 汇总抽屉（带角标计数、按类型筛选、正序/倒序、堆栈展开、复制与点击直达定位）。
- **R8 / ProGuard 堆栈还原 (Retrace)**：在设置中选择 `mapping.txt` 后，支持类/方法/行号区间与内联帧还原；可在日志右键菜单或崩溃汇总面板中一键查看还原后的堆栈。
- **进程生命周期分隔行**：基于进程表轮询及 `ActivityManager` 死亡日志即时刷新，自动在日志流中插入绿色 `▶ PROCESS STARTED` 与红色 `■ PROCESS ENDED` 分隔行（不被常规 `level:` 过滤隐藏）。
- **进程快捷调试操作**：右键目标应用日志即可执行「强制停止 / 重启应用 / 清除数据 / 清除数据并重启 / 授予或撤销运行时权限」。

### 4. 分屏对比、视图定制与辅助工具
- **多标签与递归分屏**：支持横向/纵向无限分屏、拖拽调节比例与**分屏时间轴同步**（滚动/点击对齐各分屏时间戳）。
- **高性能虚拟滚动**：基于环形字节缓存（可配上限）与后端 `VecDeque` 增量过滤槽位、降采样滚动条错误/警告标尺、`Cmd+F` 视图内查找（支持正则与大小写）。
- **日志增强交互**：自动换行（Soft-Wrap）、Standard / Compact / 自定义列格式与列宽拖拽、规则折叠（按 Tag / 包含文本 / 正则）、`{JSON}` 载荷格式化检视、点击堆栈行号跳转至外部编辑器（支持 `{file}` / `{line}`）。
- **媒体工具与界面**：一键设备截屏（支持复制到剪贴板与保存 PNG）、设备录屏（MP4）、IntelliJ New UI 深/浅色自动跟随与中/英双语切换。

---

## 环境要求

### 通用依赖

- **Node.js**（建议 20+）
- **pnpm**（仓库使用 `pnpm-lock.yaml` 管理依赖）
- **Rust 工具链**（通过 [rustup](https://rustup.rs/) 安装，包含 `rustc` 与 `cargo`）
- **Android Platform Tools (`adb`)**：应用运行依赖 `adb`，请确保已安装并配置到系统 `PATH`（或在应用设置中手动指定）

### 平台系统依赖

- **macOS**：安装 Xcode Command Line Tools
  ```bash
  xcode-select --install
  ```
- **Windows**：
  - 安装 [Microsoft C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)（勾选「使用 C++ 的桌面开发」）
  - 安装 **WebView2 Runtime**（Windows 10/11 通常已预装；如缺失可从微软官网安装 Evergreen Bootstrapper）

---

## 本地开发与测试

1. 安装前端依赖：
   ```bash
   pnpm install
   ```
2. 启动桌面应用开发模式（自动拉起 Vite 前端与 Tauri Rust 后端）：
   ```bash
   pnpm tauri dev
   ```
3. 类型检查与前端构建：
   ```bash
   npx tsc --noEmit && pnpm build
   ```
4. 运行前后端单元测试：
   ```bash
   # 前端测试（Vitest）
   pnpm exec vitest run

   # 后端测试（Cargo）
   cargo test --manifest-path src-tauri/Cargo.toml
   ```

---

## 目录结构

```text
├── src/                        # React + TypeScript 前端源码
│   ├── components/
│   │   ├── LogcatPane.tsx      # 单窗格工具栏、查询同步、媒体与导入导出控制
│   │   ├── LogViewport.tsx     # 虚拟滚动日志视口、右键菜单、标尺定位与列拖拽
│   │   ├── CrashSummaryDrawer.tsx # 非模态崩溃/ANR 汇总抽屉面板
│   │   ├── QueryBar.tsx        # 双层语义高亮查询栏、自动补全与历史收藏
│   │   ├── SplitView.tsx       # 递归二叉树分屏布局与拖拽分割条
│   │   └── modals/             # 设置、别名管理、视图定制、Wi-Fi ADB、截图、JSON/Retrace、指南弹窗
│   ├── utils/                  # 查询词法/补全、格式化与 mine 别名辅助工具（含 Vitest 单测）
│   ├── styles/                 # IntelliJ New UI 主题变量与布局样式
│   ├── App.tsx                 # 多标签页状态、工作区持久化、全局快捷键与事件监听
│   ├── i18n.ts                 # 中/英文国际化文案
│   └── types.ts                # 前后端共享数据模型与默认配置
└── src-tauri/src/              # Rust 后端核心引擎（Tauri v2）
    ├── session/                # 会话与状态管理子模块
    │   ├── mod.rs              # AppState、环形缓存 StreamStore 与全局状态定义
    │   ├── stream.rs           # adb logcat 异步读取、指数退避重连与进程生命周期跟踪
    │   ├── pane.rs             # 增量查询评估 (evaluate_pane)、折叠分组、标尺统计与崩溃汇总
    │   ├── device.rs           # 设备列表、Wi-Fi ADB、缓冲控制与别名/容量配置命令
    │   ├── io.rs               # 过滤日志导出与离线文件导入命令
    │   ├── media.rs            # 设备截屏、剪贴板写入与 MP4 录屏会话管理
    │   ├── actions.rs          # 进程调试操作（强停/重启/清数据/权限）与参数安全校验
    │   ├── tools.rs            # R8 Retrace、Gradle 包名探测、窗格清理与外部编辑器跳转
    │   └── pane_tests.rs       # 增量一致性、淘汰、重连退避与崩溃汇总单元测试
    ├── parser.rs               # logcat -v epoch/-v long 行组装与 Crash/ANR 识别状态机
    ├── query.rs                # 布尔表达式查询编译器与求值器
    ├── retrace.rs              # R8/ProGuard mapping.txt 解析与混淆堆栈还原
    ├── project.rs              # Gradle 脚本 applicationId 自动探测
    ├── logcat_io.rs            # Android Studio .logcat JSON 与纯文本编解码
    ├── adb.rs                  # 跨平台 adb 路径探测与设备信息采集
    ├── models.rs               # 序列化前后端数据结构
    └── lib.rs                  # Tauri 命令注册与原生菜单构建
```

---

## 打包构建

> [!NOTE]
> Tauri 桌面端打包依赖各平台的原生编译器与系统 SDK，**需要在对应操作系统上构建对应平台的安装包**（macOS 包在 macOS 上构建，Windows 包在 Windows 上构建）。
> 本项目 `src-tauri/tauri.conf.json` 中已配置 `"targets": "all"`，默认会生成当前平台的所有标准安装包格式；仓库亦配置了 `.github/workflows/build.yml`，推送 `v*` 标签或手动触发时可自动构建 macOS（Apple Silicon / Intel）与 Windows 安装包。

### macOS 打包

在 macOS 环境下安装好依赖后，执行：

```bash
pnpm install
pnpm tauri build
```

#### 指定目标架构

- **Apple Silicon (arm64)**：
  ```bash
  pnpm tauri build --target aarch64-apple-darwin
  ```
- **Intel (x86_64)**：
  ```bash
  pnpm tauri build --target x86_64-apple-darwin
  ```
- **Universal Binary（同时支持 Apple Silicon 与 Intel）**：
  ```bash
  rustup target add aarch64-apple-darwin x86_64-apple-darwin
  pnpm tauri build --target universal-apple-darwin
  ```

#### 产物路径

- 默认本机构建产物位于 `src-tauri/target/release/bundle/`（若传入 `--target`，则位于 `src-tauri/target/<target>/release/bundle/`）：
  - `macos/Logcat Studio.app`（应用程序包）
  - `dmg/Logcat Studio_<version>_<arch>.dmg`（DMG 磁盘映像安装包）

> **关于未签名提示**：若未配置 Apple Developer 证书签名与公证，其他设备首次打开 `.app` / `.dmg` 时可能会触发 macOS Gatekeeper 安全提示。如需分发，可配置 `APPLE_SIGNING_IDENTITY` 等环境变量进行签名和公证（详见 [Tauri macOS Code Signing 文档](https://v2.tauri.app/distribute/sign/macos/)）。

---

### Windows 打包

在 Windows 环境下安装好依赖后，执行：

```bash
pnpm install
pnpm tauri build
```

#### 指定格式或架构

- **仅打包指定安装包格式**：
  ```bash
  # 仅生成 NSIS 安装包 (.exe)
  pnpm tauri build --bundles nsis

  # 仅生成 MSI 安装包 (.msi)
  pnpm tauri build --bundles msi
  ```
- **指定目标架构**：
  ```bash
  # 64 位 x64（默认常见目标）
  pnpm tauri build --target x86_64-pc-windows-msvc

  # Windows ARM64（需提前执行 rustup target add aarch64-pc-windows-msvc）
  pnpm tauri build --target aarch64-pc-windows-msvc
  ```

#### 产物路径

- 默认本机构建产物位于 `src-tauri/target/release/bundle/`（若传入 `--target`，则位于 `src-tauri/target/<target>/release/bundle/`）：
  - `nsis/Logcat Studio_<version>_x64-setup.exe`（NSIS 安装程序）
  - `msi/Logcat Studio_<version>_x64_en-US.msi`（Windows Installer 安装包）

#### 企业无管理员权限与绿色便携版分发

- **用户目录免管理员安装版（推荐）**：`pnpm tauri build --bundles nsis`
  - `src-tauri/tauri.conf.json` 已显式配置 `bundle.windows.nsis.installMode = "currentUser"`，安装包默认安装至 `%LOCALAPPDATA%\Logcat Studio\`，仅写入当前用户快捷方式与 `HKCU`，**不会触发 UAC 管理员提权**。
  - 注意：`msi` 安装包默认面向机器级 `Program Files`，通常需要管理员权限（仅适合 IT 统一静默下发）。
- **绿色便携版（Portable `.zip`）**：
  - 将 `src-tauri/target/release/logcat-studio.exe`（单文件自包含，无额外业务 DLL）直接打包成 `.zip`，解压到任意用户可写目录即可运行。
  - **可选内置 ADB**：将 Android Platform Tools（`adb.exe`、`AdbWinApi.dll`、`AdbWinUsbApi.dll`）放在 `.exe` 同级目录或 `platform-tools/`、`adb/` 子目录下，应用会优先自动识别。
  - **可选配置随身携带**：在 `.exe` 同级目录放置空文件 `portable.flag`（或 `portable`、`portable.txt`，或预先创建 `data/` 目录），应用会自动将 WebView 数据与工作区配置存放在 `<exe_dir>/data/` 中，拷走整个文件夹即可带走全部配置。
- **内网离线无 WebView2 机器方案**：
  - 若目标老旧 Win10 LTSC / 离线内网机未预装 Edge WebView2 Runtime，可从微软官网下载对应架构的 **WebView2 Fixed Version Runtime**，并将 `src-tauri/tauri.conf.json` 的 `bundle.windows.webviewInstallMode` 改为：
    ```json
    { "type": "fixedRuntime", "path": "path/to/Microsoft.WebView2.FixedVersionRuntime..." }
    ```
    即可打出免联网、免提权的全内置包（体积会增加约 100–140 MB）。
- **无权安装手机 USB 驱动的替代方案**：
  - 企业电脑若禁止普通用户安装 OEM USB 驱动，可直接使用内置的 **Wi-Fi ADB 无线配对（Android 11+）与 mDNS 自动发现**功能，无需 USB 驱动即可实时抓包调试。

---

## 发版前检查

- **版本号同步**：更新版本时建议同步修改 `package.json`、`src-tauri/tauri.conf.json` 与 `src-tauri/Cargo.toml` 中的 `version` 字段。
- **质量验证**：发布前确认 `npx tsc --noEmit`、`pnpm build`、`pnpm exec vitest run` 与 `cargo test --manifest-path src-tauri/Cargo.toml` 全部通过。
- **应用图标**：图标资源位于 `src-tauri/icons/`，已包含 `icon.icns`（macOS）、`icon.ico`（Windows）及各尺寸 PNG。
