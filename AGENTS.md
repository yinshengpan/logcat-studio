# AGENTS.md — Logcat Studio 开发准则

> Tauri v2 + Rust (2024 edition) + React 19 + TypeScript + Vite 8 桌面端 Android Logcat 与 Mars Xlog 查看器。

## 按需查阅的深层不变量（Context Pointers）

在修改对应目录前，**先读取**对应参考文档，避免返工：

- 修改 `src/` 下任何前端代码、样式或测试前 → 读取 [docs/agent/frontend-invariants.md](docs/agent/frontend-invariants.md)
- 修改 `src-tauri/src/` 下任何 Rust 代码或 Tauri 配置前 → 读取 [docs/agent/rust-invariants.md](docs/agent/rust-invariants.md)
- 接入新的设备平台（如 HarmonyOS）或宿主机 OS 前 → 读取 [docs/agent/extending-platforms.md](docs/agent/extending-platforms.md)

## 架构边界

1. **单一 IPC 契约**：所有 `invoke` / `listen` 调用及 `@tauri-apps/api/(core|event)` 导入收敛在 `src/api/{window,device,pane,xlog,adbTools,storage,apkInspector,proxy}.ts` 并由 `src/api/tauri.ts` 统一重导出（当前后端注册 162 个命令、前端封装 162 个命令与 25 个事件）；保持 `src/api/*` **无顶层副作用**，以便 Node 环境下的 Vitest 安全导入依赖它的工具模块。
2. **职责内聚**：新增逻辑优先复用既有 Hook 与工具模块；文件出现多职责耦合时及时拆分到 `src/hooks/`、`src/components/modals/settings/`、`src/components/storage/`、`src/components/apk/`、`src/components/proxy/` 或 `src-tauri/src/session/`，保持单文件职责清晰。
3. **样式分层**：CSS 按域维护在 `src/styles/tokens.css`、`layout.css`、`viewport.css`、`modals.css`、`guide-modal.css`、`adb-tools.css`、`tool-window.css`、`storage.css`、`apk-inspector.css`、`proxy.css`；新增颜色一律使用 `tokens.css` 中同时定义在 `dark` 与 `light` 主题的语义变量。

## 注释与文档规范（中文优先）

- **前端（`.ts` / `.tsx` / `.css`）**：文件顶部保留简体中文 `/** @file ... */` 说明；导出的类型、接口、Hook、组件及非平凡函数补充简洁 `/** ... */` JSDoc（说明职责、契约与边界条件）。
- **后端（`.rs`）**：每个模块顶部使用 `//!` 模块文档；公开结构体、命令及关键私有辅助函数紧贴目标项上方写 `///` 文档（保持文档注释与目标项之间无其他常量或无关定义插入）。
- **注释内容原则**：解释 **为什么** 与不变量（锁顺序、ID 连续性、IME/捕获阶段守卫、哨兵上界），避免复述显而易见的代码；修改用户可见行为或目录结构时，同一变更内同步更新受影响的注释、`README.md` 与 `README.zh-CN.md`。

## 跨层同步清单

一次改动命中以下任一类别时，在**同一轮提交**内同步全部关联文件：

| 变更类型 | 必须同步的位置 |
| :--- | :--- |
| 新增/修改 Tauri 命令或事件 | `src-tauri/src/session/*.rs`（或对应模块）→ `src-tauri/src/lib.rs`（`generate_handler!`）→ `src-tauri/src/models/`（`#[serde(rename_all = "camelCase")]`）→ `src/api/tauri.ts` → `src/types/` |
| 新增/修改 `AppSettings` 字段 | `src/types/workspace.ts`（`AppSettings` & `DEFAULT_SETTINGS`）→ `src/utils/configBackup.ts`（加入白名单或显式 `sensitiveKey` 剥离 + 单测）→ `src/hooks/useWorkspacePersistence.ts`（需迁移时递增 `settingsVersion`）→ `src/components/modals/settings/*` |
| 新增/修改可自定义快捷键 | `src/types/workspace.ts`（`ShortcutActionId`）→ `src/utils/keymap.ts` & `keymap.test.ts` → `src/components/modals/settings/SettingsKeymapSection.tsx` → `src/i18n/`（`en.ts` & `zh.ts`）→ 动态 Tooltip（`withShortcutTooltip(parseTooltipContent(...).label, ...)`）→ 若含新标点，同步更新 `GlobalTooltip.tsx` 的 `SHORTCUT_SUFFIX_RE` |
| 新增/修改界面文案 | 同时更新 `src/i18n/en.ts` 与 `src/i18n/zh.ts`（键名、类型、函数参数个数、非空约束由 `src/i18n.test.ts` 强制校验） |

## 安全与 Git 守卫

- **输入与资源边界**：外部参数进入 ADB、文件系统或外部编辑器前必须完成校验；读取文件前先校验 `metadata().len()`；Xlog 私钥与会话密钥使用 `Zeroizing` 包装，绝不写入日志或错误文案；导入配置 JSON 时继续由 `configBackup.ts` 剥离本机路径与命令模板。
- **敏感文件与 Git 操作**：严禁读取、修改或暂存密钥、证书、`.env*` 或 `local.properties`；允许按需读取、修改与暂存 CI 脚本及工作流配置（如 `.github/workflows/*`）；提交时仅按**显式文件路径**暂存（使用 `git add -- <paths>`），禁止 `git push`、`git tag`、强推或改写历史。

## 测试准则

- **只测核心逻辑**：仅在涉及复杂算法、协议/语法解析、状态机、跨端匹配、安全/并发不变量（如查询编译、Logcat/Xlog 解密、Retrace 还原、增量评估与折叠去重、快捷键匹配/冲突、配置安全白名单），或修复真实回归 Bug 时新增或补充单测。
- **拒绝冗余测试**：纯 UI 展示、透传包装、常量表、简单数组/路径拼接或显而易见的小工具函数不单独创建 `*.test.ts` / `#[cfg(test)]`，避免测试噪音与维护负担。

## 完成定义（交付前必跑）

- **前端改动**：`pnpm version:check`、`pnpm lint`、`pnpm build`（`tsc && vite build`，严格模式 0 错误）与 `pnpm test`（`vitest run` 全部通过）。
- **Rust 改动**：`pnpm fmt:check`、`cargo test --manifest-path src-tauri/Cargo.toml` 与 `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`（0 警告）。
- **全量自检**：`pnpm check`（串联 `version:check`、`lint`、`test`、`build`、`fmt:check`、`cargo test` 与 `cargo clippy -- -D warnings`）。
- **打包安装（仅按需）**：`pnpm package:mac:install`（macOS）/ `pnpm package:win`（Windows）/ `pnpm package:linux`（Linux）。
- **Linux 构建与运行备注**：Ubuntu/Debian 需安装 `build-essential curl wget file libxdo-dev libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev patchelf pkg-config`；真机 USB 权限需 `android-sdk-platform-tools-common`（或 `udev` 规则），NVIDIA + Wayland 渲染异常可设置 `WEBKIT_DISABLE_DMABUF_RENDERER=1`。
