# Changelog

本文档记录 Logcat Studio 的主要版本演进；历史版本（`v0.1.0–v0.8.0`）请查阅 [GitHub Releases](https://github.com/yinshengpan/logcat-studio/releases)。

## v0.9.0

### 新增与优化
- **多窗格与排障时间线**：支持时间轴联动开关（含 `tabId` 与单调 `nonce` 去重、偏差浮标）、行级 `+Δt` 累计耗时差列、书签备注与 `.md` / `.txt` 排障时间线导出、以及脱敏诊断信息包导出。
- **Xlog 解密升级**：私钥 Vault 升级至 ChaCha20-Poly1305 `v2` AEAD 静态加密；接入 ECDH 会话密钥缓存、`BufWriter` 流式原子落盘（含 Windows 短退避重试）及崩溃截断尾块挽救（含 `0x05` 分块与致命错误透传）。
- **设备文件浏览器**：接入虚拟化 TreeTable、可编辑路径栏直跳（`Cmd/Ctrl+L`）、`F2` / 右键内联重命名（`run-as ... sh -c` 安全复合命令、软链与大小写兼容）、隐藏态暂停后台 ADB 探测，以及公共存储同名目录上传冲突拦截。
- **ADB 工具箱**：Tab 懒加载、虚拟化应用列表与可视区批量应用名预取、`-t` testOnly 安装、保留数据卸载、清数据并重启、单次 Shell 合并调试开关与局部状态补丁、多用户 `--user 0` 权限操作收敛及 Bugreport 并发竞态防护。
- **应用存储检查器**：本地 SQLite 采用 `file://...?immutable=1` 只读 URI（兼容 Windows UNC / 盘符与保留字符，防止 WAL `-shm` 副作用）；KV 编辑支持三方合并写回、多行值编辑以及 `NaN` / `Infinity` / `-Infinity` 校验对齐。
- **工程与发版**：接入 ESLint 10 与 `cargo fmt --check` 门禁，拆分 `vendor-icons` / `app-i18n` 分包；`scripts/sync-version.mjs` 同步校验与更新官网兜底版本；官网部署工作流联动 Release 自动发布。

### 修复
- 新增受控 `write_export_text_file` IPC 命令修复书签时间线 `.md` / `.txt` 导出失败问题。
- 修复 `LogRulerCanvas` 切换深浅主题在静态/暂停视图下不重绘、`mapping.txt` 加载失败导致前后端状态撕裂、录屏码率夹紧上限不一致（统一 24 Mbps）、`useViewportSlices` 尾部行引用复用被绕过以及无头纯文本离线日志跳过崩溃/堆栈检测等问题。
- 修复重命名栏路径样式类名失配、重命名非 Root 固定根节点丢失、应用管理手动刷新漏递增 `labelEpochRef`、HTTP 代理 `":0"` 污染输入历史与 Xlog 凭据库异常下拉按钮绕过禁用态等体验问题。
