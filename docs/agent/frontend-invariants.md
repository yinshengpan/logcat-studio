# Frontend Invariants (`src/`)

修改 `src/` 前查阅本清单，确保新代码一次符合项目前端不变量。

## 1. IPC 与测试环境隔离

- `invoke`、`listen`、`@tauri-apps/api/core`、`@tauri-apps/api/event` 仅允许出现在 `src/api/` 目录（按域拆分并由 `src/api/tauri.ts` 统一重导出）。
- 保持 `src/api/*` 无顶层副作用（不自动注册监听器或读取 `window`），确保 Node Vitest 可安全导入依赖它的模块。
- 插件 API（`@tauri-apps/plugin-dialog`、`@tauri-apps/api/webview`、`@tauri-apps/api/app`）可在业务组件或 Hook 中按需调用。

## 2. `GlobalTooltip` 与动态快捷键 Tooltip

- `src/components/GlobalTooltip.tsx` 在悬停时将原生 `title` 移至 `data-ij-title` 并用 `SHORTCUT_SUFFIX_RE` 提取末尾括号快捷键渲染为 `<kbd>`；不要依赖悬停节点上原生 `title` 持续存在。
- 凡涉及可自定义快捷键的按钮，统一使用：
  `withShortcutTooltip(parseTooltipContent(t.xxx).label, resolvedKeymap.action)`
- 向 `src/utils/keymap.ts` 的 `VALID_PUNCTUATION` 新增标点时，同步将其加入 `GlobalTooltip.tsx` 的 `SHORTCUT_SUFFIX_RE` 字符集，避免退化为纯文本。

## 3. Keymap 与捕获阶段键盘协同

- **跨平台保留键对称**：`eventToShortcutBinding` 与 `normalizeShortcutString` 必须使用同一套保留键规则，防止某平台可录制但被 `resolveKeymap` 静默回退并留下“假脏状态”。
- **保护文本输入与 IME**：全局快捷键监听 `src/hooks/useGlobalShortcuts.ts` 处理前必须忽略输入法拼词态（`e.isComposing || e.keyCode === 229`）；允许绑定到单键/纯 `Shift+<可打印字符>` 前需拒绝或在可编辑节点（`input`、`textarea`、`[contenteditable]`）内跳过。
- **冲突检测覆盖所有赋值路径**：录制赋值与单项「恢复默认」都要经过 `findShortcutConflict`，防止出现重复绑定。
- **避免双触发**：局部组件（`QueryBar`、`LogViewport`）命中动态快捷键时同时调用 `e.preventDefault()` 与 `e.stopPropagation()`，避免继续冒泡触发全局快捷键；备用兜底键（如 `Alt+/`）需严格校验其余修饰键未按下。
- **捕获监听协同**：`useFocusTrap`、`SettingsModal`、`SettingsKeymapSection` 均在捕获阶段监听 `window` `keydown`（按注册顺序执行）。带内嵌按键录制的弹窗必须：
  1. 在自身监听器内检查 `isTopMostModal(cardRef.current)`；
  2. 检查录制态 ref（如 `isRecordingKeymapRef.current`）；
  3. 不把 `onEscape` 直接交给 `useFocusTrap`。

## 4. 无障碍（A11y）与 `useFocusTrap`

- 每个模态弹窗必须使用 `useFocusTrap(cardRef, true, ...)`，并在弹窗容器上设置 `tabIndex={-1}`、`role="dialog" | "alertdialog"`、`aria-modal="true"`（`useGlobalShortcuts` 依赖该属性隔离背景快捷键）与 `aria-labelledby`。
- 弹窗内部通过 `createPortal(..., document.body)` 渲染的下拉浮层，必须将浮层 ref 传入 `allowOutsideRefs`（独立窗口内同类 Portal 菜单需同步维护 `Escape`/`Tab` 键盘收起）。
- `prevFocused` 在渲染阶段捕获以兼容 React StrictMode 与 `autoFocus`，不要移入仅在 commit 后运行的 `useEffect`。
- `useFocusTrap` 仅拦截纯 `Tab` / `Shift+Tab`，忽略携带 `Ctrl` / `Meta` / `Alt` 的组合键，避免录制期间抢走焦点。
- 可点击工具栏图标与状态栏操作优先使用 `<button type="button">` 并提供 `aria-label`；自定义右键/工具栏弹出菜单补齐 `role="menu"` / `menuitem` 与方向键、`Escape`、`Tab` 键盘导航。

## 5. 流同步与虚拟列表（`usePaneStreamSync` / `useViewportSlices`）

- `usePaneStreamSync.ts` 中订阅 `onStreamUpdated` 的 `useEffect` **仅依赖 `[streamKey]`**，通过 ref（如 `runSyncRef`、`isPausedRef`）读取最新状态，避免输入筛选词时反复解绑重绑 Tauri 事件。
- 执行清屏、重启或切换日志流时，在发起异步 IPC **之前**递增 `syncSeqRef`，用于丢弃在途的旧 `sync_pane_query` 响应。
- 任何影响过滤结果行集合、顺序或折叠身份的输入都必须进入 `cacheResetKey`。
- `useViewportSlices.ts` 依赖 `(evalVersion, cacheResetKey)` 幂等与 `cacheGenerationRef` / `evictionEpochRef` 保证 StrictMode 安全：禁止在 `useMemo` 内直接修改 `cacheRef` 或调用 `setState`；后端 `frontEvicted > 1_000_000_000` 代表全量失效哨兵，清空前端分片缓存。

## 6. 工作区持久化、备份、国际化与 CSS Token

- `createInitialWorkspace()` 必须包在 `useMemo` 中仅运行一次，保证初始 `tabs`、`panes`、`activeTabId` 中的随机 ID 一致。
- 新增 `AppSettings` 字段时同步检查 `configBackup.ts` 白名单与 `settingsVersion` 迁移逻辑；导入配置成功后必须递增 `configImportRevision`，使已打开的 `SettingsModal` 同步刷新草稿而不冲掉普通重渲染中的编辑。
- `src/i18n/en.ts` 与 `src/i18n/zh.ts`（经 `src/i18n.ts` 门面导出）严格 1:1 对齐（由 `src/i18n.test.ts` 校验）。
- 编写样式时先核对 `src/styles/tokens.css` 确认变量已在 dark 与 light 两套主题中同时定义（例如错误色 `--border-error` / `--marker-error`、警告色 `--marker-warn`），避免使用未定义的 CSS 变量或硬编码主题色。

## 7. 独立工具窗口（ADB 工具箱 / Xlog 解密 / 应用存储检查器 / APK 检查器 / 网络抓包）

- 五个独立窗口统一复用 `src/components/window/ToolWindowShell.tsx` 与 `src/hooks/useToolWindowEnv.ts`，保持顶栏、工具栏、侧栏、错误横幅、状态栏与 Toast 的一致体验。
- 独立窗口不要调用 `setWindowTheme`（主题统一由主窗口/系统偏好下发并通过 `useToolWindowEnv` 响应变化）。
- 窗口冷启动首帧展示遵循后端 `setTimeout(..., 0)` / reveal 延迟策略，避免白屏闪现；冷启动暂存载荷（`takePending*Launch`）统一通过模块级单飞 Promise 消费，兼容 React 19 StrictMode 双挂载。
- 在独立窗口内按 `Cmd/Ctrl+W` 关闭当前工具窗口（不误关主窗口）。
