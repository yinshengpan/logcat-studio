# Logcat Studio

基于 **Tauri v2 + React + TypeScript + Rust** 构建的跨平台桌面端 Android Logcat 日志查看与分析工具。

## 环境要求

### 通用依赖

- **Node.js**（建议 20+）
- **pnpm**（仓库使用 `pnpm-lock.yaml` 管理依赖）
- **Rust 工具链**（通过 [rustup](https://rustup.rs/) 安装，包含 `rustc` 与 `cargo`）
- **Android Platform Tools (`adb`)**：应用运行依赖 `adb`，请确保已安装并配置到系统 `PATH`

### 平台系统依赖

- **macOS**：安装 Xcode Command Line Tools
  ```bash
  xcode-select --install
  ```
- **Windows**：
  - 安装 [Microsoft C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)（勾选「使用 C++ 的桌面开发」）
  - 安装 **WebView2 Runtime**（Windows 10/11 通常已预装；如缺失可从微软官网安装 Evergreen Bootstrapper）

---

## 本地开发

1. 安装前端依赖：
   ```bash
   pnpm install
   ```
2. 启动桌面应用开发模式（自动拉起 Vite 前端与 Tauri Rust 后端）：
   ```bash
   pnpm tauri dev
   ```
3. 仅检查/构建前端：
   ```bash
   pnpm build
   ```

---

## 打包构建

> [!NOTE]
> Tauri 桌面端打包依赖各平台的原生编译器与系统 SDK，**需要在对应操作系统上构建对应平台的安装包**（macOS 包在 macOS 上构建，Windows 包在 Windows 上构建）。
> 本项目 `src-tauri/tauri.conf.json` 中已配置 `"targets": "all"`，默认会生成当前平台的所有标准安装包格式。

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

---

## 发版前检查

- **版本号同步**：更新版本时建议同步修改 `package.json`、`src-tauri/tauri.conf.json` 与 `src-tauri/Cargo.toml` 中的 `version` 字段。
- **应用图标**：图标资源位于 `src-tauri/icons/`，已包含 `icon.icns`（macOS）、`icon.ico`（Windows）及各尺寸 PNG。
