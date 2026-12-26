# TODO — v0.9.0 规划与后续演进

> 历史整改记录（v0.7.0 `R1–R17` 与 v0.8.0 `A1–A12`）已完整归档至 [docs/archive/TODO-v0.7-v0.8.md](docs/archive/TODO-v0.7-v0.8.md)。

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
