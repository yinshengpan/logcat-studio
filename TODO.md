# Logcat Studio 优化与功能清单 (TODO)

按 Review 报告整理的完整修复、性能优化、跨平台兼容与功能补充清单。每完成一项并验证通过后标记为 `[x]`。

---

## 阶段一：严重漏洞、并发安全与逻辑 Bug 修复

- [x] **1.1 修复 `pane_caches` 与 `StreamStore` 的 AB-BA 异步死锁** — 统一 `get_pane_slice`、`get_pane_crashes` 与其他命令的加锁顺序，避免高并发死锁
- [x] **1.2 修复 `LruSet::order` 无界内存泄漏** — 在 `order.len() > max_len * 2` 时压缩清理过期版本项并补充单元测试
- [x] **1.3 修复录屏取消保存泄漏、停止信号兼容性与进程托管** — 取消保存时仍终止并清理设备端录屏；兼容 `pkill -INT/-2/killall -2`；重复录制先停旧会话并加 `kill_on_drop(true)`
- [x] **1.4 修复页内查找（Cmd/Ctrl+F）被实时日志反复拉回首条匹配 + 正则错误提示** — 区分参数变化与 `evalVersion` 更新；非法正则时展示红框与错误提示
- [x] **1.5 修复右侧分屏工具栏弹窗固定 `left: 38px` 错位与外部点击关闭** — 动态锚定按钮位置并在点击外部时关闭格式/导入导出菜单
- [x] **1.6 修复清空 R8 `mappingPath` 未清空后端映射表** — `mappingPath` 为空时调用 `load_mapping_file({ path: "" })`
- [x] **1.7 修复 `LogViewport` 在 `useMemo` 渲染阶段调用 `setState`** — 将选区重置/平移移入 `useEffect`
- [x] **1.8 修复切换设备未重置暂停态与折叠展开态 + `restart_device_stream` 清理 `cache.stats`** — 避免残留旧设备状态
- [x] **1.9 修复日志静默时 `age:` 过滤器不随时间自动过期** — 查询含 `age:` 时每秒驱动一次 `runSync()`
- [x] **1.10 支持关闭/移除已导入的离线文件流以释放内存** — 新增 `remove_offline_device` 命令与 UI 移除按钮
- [x] **1.11 修复重连同毫秒去重吞日志与 `-v long` 跨年时间戳跳变** — 引入同毫秒指纹去重并修正跨年日期推算
- [x] **1.12 修复未定义 CSS 变量 `--bg-panel` 与补齐后端参数校验** — 修正 `.crash-item` 背景色；为 `serial`、`buffers`、无线地址补齐白名单校验

---

## 阶段二：前后端性能优化

- [x] **2.1 消除通配符别名每行正则编译与大小写不敏感子串分配** — 实现零分配 `glob_match` 与 ASCII 大小写不敏感子串匹配
- [x] **2.2 优化 `evaluate_pane` 折叠与统计增量计算 + 堆栈跳转按需查询** — 缓存已编译折叠规则、尾部增量折叠、无折叠增量统计与 `find_next_stacktrace` 按需命令
- [x] **2.3 阻塞式 IO/编解码/目录扫描迁移至 `spawn_blocking` 并消除二次加锁** — 覆盖导入导出、PNG 解码剪贴板、文件写入、编辑器查找及 `commit_batch`
- [x] **2.4 优化前端高频渲染与持久化开销** — JSON 提取结果按 `entry.id` LRU 缓存；合并切片 tick；`localStorage` 防抖 + `beforeunload` 刷盘；`seenPackages` 去重更新

---

## 阶段三：Windows 与 macOS 跨平台深度兼容

- [x] **3.1 Windows 标题栏深浅主题同步与 `data-tauri-drag-region` 隔离** — 新增 `platform.ts` 与 `set_window_theme` 命令，仅 macOS 挂载拖拽区
- [x] **3.2 跨平台细滚动条定制 & `.marker-track` 与滚动条物理分离** — 适配深/浅主题细滚动条，错误标尺改为独立 flex 槽位
- [x] **3.3 增强 `open_in_external_editor` 跨平台启动能力 + 设置页编辑器预设** — 支持 Windows `.cmd`/`.bat` 与 `CREATE_NO_WINDOW`、macOS `.app` CLI 探测及一键预设
- [x] **3.4 跨平台快捷键、IME 冲突规避与 WebView2 浏览器热键拦截** — 新增 `Alt+/` 与 `Ctrl+Shift+Space` 补全；拦截 `F5`/`Ctrl+R`/`Ctrl+P`；动态文案 `Cmd`/`Ctrl`
- [x] **3.5 查询框字体、退出清理子进程、原生剪贴板命令与 Windows ADB 探测增强** — 补齐 `Consolas` 字体；`RunEvent::Exit` 清理子进程；`copy_text_to_clipboard` 兜底；探测 Scoop/Chocolatey

---

## 阶段四：核心功能补充（P0 / P1 / P2）

- [x] **4.1 支持导入纯文本日志（`.txt` / `.log`）及窗口拖放打开文件** — 支持 `threadtime`/`time`/`brief`/`long`/导出文本五种格式及窗口拖放
- [x] **4.2 自定义关键词高亮规则（Highlight Rules）与日志行书签（Bookmarks）** — 支持规则配置、行高亮、书签标记/标尺刻度/上下跳转
- [x] **4.3 一键「跟踪当前前台应用（Top / Focus App）」** — 新增 `get_foreground_package` 命令与工具栏快捷按钮
- [x] **4.4 单行日志详情检查器（Detail Inspector Drawer）** — 非模态底部抽屉，支持元信息、正文、JSON 树/美化、R8 还原与源码跳转
- [x] **4.5 多选行时间差测量（Δ Time）** — 多选 2 行及以上时在状态栏显示选中行数与首尾时间差
- [x] **4.6 右键时间范围快捷过滤 + `from:` / `to:` 查询语法** — 前后端支持时间区间过滤与右键快捷切片
- [x] **4.7 增强 Wi-Fi ADB（mDNS 自动发现 + 一键 USB 转无线 `tcpip 5555`）** — 自动发现局域网调试设备并支持 USB 一键切换无线连接
- [x] **4.8 快捷级别筛选芯片条（All / Warn+ / Error+ / Crash）** — 互斥切换级别/崩溃过滤条件
- [x] **4.9 配置导入 / 导出（JSON 团队共享备份）** — 支持别名、折叠规则、高亮规则、收藏筛选与设置导入导出
- [x] **4.10 完善快捷键与录屏体验（计时器 + 分辨率/码率/显示触摸点）** — 补齐 `Cmd/Ctrl+1~9`/`0`/`B`/上下方向键；录屏时长计时器与参数配置

---

## 阶段五：IDEA / Android Studio New UI 设计标准与交互打磨

- [x] **5.1 全局 `color-scheme` + 全弹窗 `Esc` 关闭 + 屏蔽底层全局快捷键** — 消除 Windows 暗色原生控件发白与弹窗快捷键穿透
- [x] **5.2 查找栏 `Cmd/Ctrl+F` 重复聚焦全选与选区带入 + `Cmd/Ctrl+L` 聚焦筛选框** — 还原 IDEA 核心键盘流肌肉记忆
- [x] **5.3 表头与正文统一字号列宽对齐 + 多行垂直 Level 色条** — 解决缩放错位，实现 Logcat V2 标志性多行级别色带
- [x] **5.4 合并底部抽屉为单容器可拖拽调高多 Tab Tool Window** — 统一管理 Crash/ANR 与 Log Detail，防止小窗口被挤爆
- [x] **5.5 自绘 New UI 风格设备选择器 + 主题化危险确认框** — 替换原生 `<select>` 与 `window.confirm`
- [x] **5.6 统一 Lucide 图标线宽（`strokeWidth={1.5}`）+ 补全列表 `scrollIntoView`** — 视觉粗细一致，补全键盘导航自动滚动
- [x] **5.7 右键菜单真实尺寸防裁切 + `Esc` 关闭 + 智能空状态引导** — 动态计算弹出位置，无 ADB/无设备/无匹配时提供一键动作
- [x] **5.8 窗格头部窄屏防挤压 + 标签页中键关闭/右键菜单 + 双击分屏线恢复 50/50** — 完善桌面端经典手势
- [x] **5.9 升级 Toast 为 JetBrains Balloon 风格通知条 + 状态栏录屏计时器** — 统一通知质感并缓解窄工具栏拥挤
- [x] **5.10 更新使用指南并完成全套构建测试验证** — 同步文档并通过 `tsc`/`build`/`vitest`/`cargo test`

---

## 阶段六：深度代码审查缺陷修复、Clippy 零告警与质量治理

- [x] **6.1 修复 `DeviceSelector` 键盘导航与悬停高亮弹回 Bug** — 拆分初始化 effect，使用 `activeIdxRef` 稳定键盘回调
- [x] **6.2 修复 `jsonPayloadCache` 跨流键碰撞 + `LogViewport` 定时器清理** — 缓存键加 `streamKey:` 前缀并清理 toast 定时器
- [x] **6.3 后端新增 `resolve_entry_indices` 重构书签跳转与标尺展示** — 替代 200 次串行切片扫描，书签标尺滚离缓存也不消失
- [x] **6.4 安全加固配置 JSON 导入导出** — 新增 `configBackup.ts` 白名单校验并剔除本机路径/命令字段；后端收紧为仅允许 `.json`
- [x] **6.5 修复 `ConfirmModal` 快捷键隔离、异步错误捕获与关闭状态泄漏** — 增加 `[aria-modal="true"]` 拦截、补全 `try/catch`、`mapping` 失败提示及清理残留窗格状态
- [x] **6.6 抽离重复逻辑（`stackLink.ts`、`splitTree.ts`）并补充单元测试** — 消除重复堆栈跳转代码并覆盖分屏树与配置校验测试
- [x] **6.7 消除硬编码英文文案与清理无用死代码** — 补齐 i18n 键并移除 `foldedRowText`、`addEuUsPreset`、`App.css`、`react.svg`
- [x] **6.8 Rust 全面通过 `cargo clippy --all-targets -- -D warnings`** — 清理全部 38 处告警
