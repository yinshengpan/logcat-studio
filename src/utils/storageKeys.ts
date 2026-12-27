/**
 * @file 本地持久化键名集中注册表
 * 统一管理全应用使用的 `localStorage` 键名，避免散落字符串字面量导致拼写漂移或迁移遗漏。
 */

export const STORAGE_KEYS = {
  /** 主工作区快照（标签页、窗格布局、应用设置、包名别名与查询历史） */
  WORKSPACE: "logcat_studio_workspace_v1",
  /** 主窗口右侧设备文件面板宽度 */
  EXPLORER_DOCK_WIDTH: "logcat_studio_explorer_width_v1",
  /** 查询历史浮层中「收藏/最近」分组折叠状态 */
  FILTER_SECTIONS: "logcat_studio_filter_sections_v1",
  /** ADB 工具箱最近打开的 DeepLink 列表 */
  RECENT_DEEPLINKS: "logcat_studio_recent_deeplinks_v1",
  /** ADB 工具箱最近使用的全局代理地址列表 */
  RECENT_PROXIES: "logcat_studio_recent_proxies_v1",
  /** 应用存储检查器最近执行的只读 SQL 历史 */
  STORAGE_SQL_HISTORY: "logcat_studio_storage_sql_history_v1",
  /** 历史遗留的 `mine` 工程根目录键名 */
  MINE_ROOT: "logcat_studio_mine_root",
  /** 最近使用过的 R8/ProGuard `mapping.txt` 路径列表 */
  RECENT_MAPPINGS: "logcat_studio_recent_mappings_v1",
  /** Xlog 解密应用密钥 Profile 列表 */
  XLOG_PROFILES: "logcat_studio_xlog_profiles_v1",
  /** Xlog 解密窗口上次选中的 Profile ID */
  XLOG_LAST_APP: "logcat_studio_xlog_last_app_v1",
  /** 网络抓包窗口轻量偏好（端口、USB/LAN 模式与上游代理） */
  PROXY_PREFS: "logcat_studio_proxy_prefs_v1",
  /** 网络抓包主动调试规则（Map Local/Remote、断点规则与弱网限速） */
  PROXY_DEBUG_RULES: "logcat_studio_proxy_debug_rules_v1",
  /** APK 检查器左侧类列表栏宽度 */
  APK_SIDEBAR_WIDTH: "logcat_studio_apk_sidebar_w",
  /** APK 检查器是否自动触发整包反编译偏好 */
  APK_AUTO_DECOMPILE: "logcat_studio_apk_auto_decompile_v2",
  /** APK 包体分析右侧单文件预览抽屉宽度 */
  APK_PREVIEW_WIDTH: "logcat_studio_apk_preview_w",
  /** APK 整包反编译导出上次选择的父目录 */
  APK_EXPORT_PARENT_DIR: "logcat_studio_apk_export_parent_dir",
} as const;
