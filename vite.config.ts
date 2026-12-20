/**
 * @file Vite 构建与开发服务器配置文件。
 * 针对 Tauri 桌面端开发场景配置固定开发端口、清屏策略及 Rust 目录监听忽略规则。
 */
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error 未安装 @types/node 包时忽略 Node 内置模块的类型检查错误
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// Vite 配置参考：https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react()],

  // 拆分稳定第三方依赖，避免入口主包超过 500 kB 告警阈值并提升跨版本缓存命中率
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "vendor-react",
              test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
            },
            {
              name: "vendor-virtual",
              test: /[\\/]node_modules[\\/]@tanstack[\\/]/,
            },
          ],
        },
      },
    },
  },

  // 专为 Tauri 开发定制的 Vite 选项，仅在 `tauri dev` 或 `tauri build` 期间生效
  //
  // 1. 防止 Vite 清屏从而掩盖 Rust 编译期输出或报错信息
  clearScreen: false,
  // 2. Tauri 依赖固定开发端口；若端口被占用则直接失败，避免端口漂移导致前端无法加载
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. 告知 Vite 忽略监听 `src-tauri` 目录，避免 Rust 文件变更触发前端无效热重载
      ignored: ["**/src-tauri/**"],
    },
  },
}));
