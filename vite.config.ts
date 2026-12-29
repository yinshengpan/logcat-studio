/**
 * @file Vite 构建与开发服务器配置文件。
 * 针对 Tauri 桌面端开发场景配置固定开发端口、清屏策略及 Rust 目录监听忽略规则。
 */
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const host = process.env.TAURI_DEV_HOST;
const configDir = path.dirname(fileURLToPath(import.meta.url));
const SPLASH_ICON_PLACEHOLDER = "%APP_ICON_DATA_URI%";
const SPLASH_ART_PLACEHOLDER = "%APP_SPLASH_ART_DATA_URI%";
const SPLASH_VERSION_PLACEHOLDER = "%APP_VERSION%";

/**
 * 构建与开发期将真实应用图标（PNG Data URI）、启动插画（仅 `splash.html`）与版本号注入 HTML 入口，
 * 避免冷启动首帧因额外资源请求产生空白或图标闪烁，同时保持 `dist/index.html` 体积精简。
 */
function inlineAppSplashIconPlugin() {
  const iconPath = path.resolve(configDir, "src-tauri/icons/128x128@2x.png");
  const artPath = path.resolve(configDir, "src-tauri/icons/splash-art.jpg");
  const pkgPath = path.resolve(configDir, "package.json");
  let cachedIconUri: string | null = null;
  let cachedArtUri: string | null = null;
  let cachedVersion: string | null = null;
  const getIconDataUri = () => {
    if (cachedIconUri === null) {
      const base64 = fs.readFileSync(iconPath).toString("base64");
      cachedIconUri = `data:image/png;base64,${base64}`;
    }
    return cachedIconUri;
  };
  const getSplashArtDataUri = () => {
    if (cachedArtUri === null) {
      const base64 = fs.readFileSync(artPath).toString("base64");
      cachedArtUri = `data:image/jpeg;base64,${base64}`;
    }
    return cachedArtUri;
  };
  const getAppVersion = () => {
    if (cachedVersion === null) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
      cachedVersion = pkg.version || "0.0.0";
    }
    return cachedVersion;
  };
  return {
    name: "inline-app-splash-icon",
    transformIndexHtml(html: string) {
      let out = html
        .split(SPLASH_ICON_PLACEHOLDER)
        .join(getIconDataUri())
        .split(SPLASH_VERSION_PLACEHOLDER)
        .join(getAppVersion());
      if (out.includes(SPLASH_ART_PLACEHOLDER)) {
        out = out.split(SPLASH_ART_PLACEHOLDER).join(getSplashArtDataUri());
      }
      return out;
    },
  };
}

// Vite 配置参考：https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), inlineAppSplashIconPlugin()],

  // 拆分稳定第三方依赖，避免入口主包超过 500 kB 告警阈值并提升跨版本缓存命中率；
  // 同时构建独立的 `splash.html` 静态页供 Windows 小屏启动卡窗口加载。
  build: {
    rolldownOptions: {
      input: {
        main: path.resolve(configDir, "index.html"),
        splash: path.resolve(configDir, "splash.html"),
      },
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
            {
              name: "vendor-icons",
              test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
            },
            {
              name: "app-i18n",
              test: /[\\/]src[\\/]i18n(?:\.ts|[\\/])/,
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
