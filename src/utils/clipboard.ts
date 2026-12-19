/**
 * @file 跨平台剪贴板写入封装模块
 * 优先尝试浏览器原生 `navigator.clipboard.writeText`，在 Windows WebView2 权限受限或非安全上下文失败时
 * 自动回退至 Rust 后端的 `arboard` 命令 `copy_text_to_clipboard`。
 */
import { invoke } from "@tauri-apps/api/core";

/**
 * 将纯文本可靠地复制到系统剪贴板。
 * @param text 待复制的文本内容
 */
export async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // 浏览器剪贴板 API 失败时静默回退到 Rust 原生剪贴板
  }
  await invoke("copy_text_to_clipboard", { text });
}
