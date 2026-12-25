# TODO — 后续规划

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
