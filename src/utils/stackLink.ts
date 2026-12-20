/**
 * @file 堆栈源码链接识别与外部编辑器跳转公共工具模块
 * 消除 `LogViewport` 与 `LogDetailDrawer` 中重复的正则表达式与跳转逻辑。
 */
import { invoke } from "@tauri-apps/api/core";
import { copyText } from "./clipboard";

/** 匹配 Java/Kotlin/C++ 堆栈括号内源文件名与行号，如 `(MainActivity.kt:42)` */
export const STACK_LINK_RE = /(\([A-Za-z0-9_.$]+\.(?:kt|java|cpp|c|h):\d+\))/g;

/** 从堆栈括号前一段文本中提取全限定包名提示，用于多模块同名文件精准匹配 */
export function extractPackageHint(prevText: string): string | undefined {
  const pkgMatch = prevText.match(
    /([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+)\.[A-Za-z0-9_$]+\.[A-Za-z0-9_$<>-]+\s*$/
  );
  return pkgMatch?.[1];
}

/**
 * 尝试通过外部编辑器打开堆栈源码位置；失败或未配置工程根目录时回退复制位置文本到剪贴板。
 * @returns `"opened"` 表示成功拉起外部编辑器，`"copied"` 表示已回退复制位置文本
 */
export async function openStackLocation(
  rawParen: string,
  externalEditorCmd: string,
  projectRoot: string,
  packageHint?: string
): Promise<{ status: "opened" | "copied"; label: string }> {
  const clean = rawParen.slice(1, -1);
  const colon = clean.lastIndexOf(":");
  if (colon > 0) {
    const fileName = clean.slice(0, colon);
    const line = parseInt(clean.slice(colon + 1), 10) || 1;
    try {
      const opened = await invoke<boolean>("open_in_external_editor", {
        commandTemplate: externalEditorCmd,
        projectRoot: projectRoot || null,
        fileName,
        line,
        packageHint: packageHint || null,
      });
      if (opened) {
        return { status: "opened", label: clean };
      }
    } catch {
      // 外部编辑器启动失败时静默回退复制剪贴板
    }
  }
  await copyText(clean).catch(() => {});
  return { status: "copied", label: clean };
}
