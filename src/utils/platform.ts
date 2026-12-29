/**
 * @file 跨平台操作系统检测兼容出口
 * 统一从 `hostPlatform.ts` 重导出，保持既有业务模块导入路径 100% 兼容。
 */
export {
  HOST_OS,
  IS_LINUX,
  IS_MAC,
  IS_WINDOWS,
  MOD_KEY_LABEL,
  type HostOs,
} from "./hostPlatform";
