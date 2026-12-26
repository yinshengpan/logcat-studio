//! 用于检查本地磁盘上的 Android 工程目录并提取应用包名（`applicationId`）的辅助模块。

use regex::Regex;
use std::path::PathBuf;
use std::sync::LazyLock;

/// 匹配 Gradle 构建脚本中 `applicationId` 字面量声明（兼容 `=`、空格及函数调用括号形式）的正则。
static APPLICATION_ID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"applicationId\s*[=(]?\s*["']([A-Za-z0-9_.]+)["']"#)
        .expect("valid applicationId regex")
});

/// 从单个 Gradle 构建脚本文本中提取字面量形式的 `applicationId` 列表。
/// 参数 `gradle` 为 `build.gradle` 或 `build.gradle.kts` 的文本内容；返回值保留首次出现顺序且已去重。
/// 注意点：仅识别静态字符串字面量，不会求值 Gradle 变量或拼接 `applicationIdSuffix`。
pub fn extract_application_ids(gradle: &str) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for caps in APPLICATION_ID_RE.captures_iter(gradle) {
        let id = caps[1].to_string();
        // 要求至少包含一个点号，过滤掉非标准包名或误匹配片段
        if id.contains('.') && !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids
}

/// 在有界深度与条目数限制内遍历工程根目录 `root`，从所有 `build.gradle` / `build.gradle.kts` 中收集 `applicationId`。
/// 参数 `root` 为本地 Android 工程根目录路径；返回按字典序排序并去重的包名列表。
/// 注意点：会跳过 `.git`、`build`、`node_modules` 等常见构建缓存目录，防止大型仓库扫描耗时过长。
pub fn detect_application_ids(root: &str) -> Vec<String> {
    let root = PathBuf::from(root.trim());
    if !root.is_dir() {
        return Vec::new();
    }
    let mut stack = vec![(root, 0usize)];
    let mut visited = 0usize;
    let mut ids: Vec<String> = Vec::new();

    while let Some((dir, depth)) = stack.pop() {
        // 限制最大遍历深度（6 层）与总访问条目数（20000），避免误选根目录或符号链接导致长时间阻塞
        if depth > 6 || visited > 20_000 {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited > 20_000 {
                break;
            }
            let path = entry.path();
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            let is_real_dir = entry
                .file_type()
                .is_ok_and(|t| t.is_dir() && !t.is_symlink());
            if is_real_dir {
                // 跳过版本控制、依赖缓存与构建产物目录以减少无效 I/O
                if matches!(
                    name_s.as_ref(),
                    ".git" | "node_modules" | "build" | "target" | ".gradle" | ".idea" | "dist"
                ) {
                    continue;
                }
                stack.push((path, depth + 1));
            } else if name_s == "build.gradle" || name_s == "build.gradle.kts" {
                // 跳过符号链接并使用有界普通文件读取，防止 FIFO 挂起、`/dev/zero` OOM 或 TOCTOU
                if !entry
                    .file_type()
                    .is_ok_and(|t| t.is_file() && !t.is_symlink())
                {
                    continue;
                }
                let Ok(bytes) = crate::logcat_io::read_regular_file_bounded(
                    &path,
                    512 * 1024,
                    "build.gradle too large",
                ) else {
                    continue;
                };
                let text = String::from_utf8_lossy(&bytes);
                for id in extract_application_ids(&text) {
                    if !ids.contains(&id) {
                        ids.push(id);
                    }
                }
            }
        }
    }
    ids.sort();
    ids
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试从 Groovy/Kotlin 多种格式的 Gradle 脚本中提取字面量 `applicationId`（且忽略 `applicationIdSuffix`）。
    #[test]
    fn test_extract_application_ids() {
        let gradle = r#"
            android {
                defaultConfig {
                    applicationId = "com.demo.app"
                    applicationIdSuffix ".debug"
                }
                productFlavors {
                    eu { applicationId 'com.demo.app.eu' }
                    us { applicationId("com.demo.app.us") }
                }
            }
        "#;
        let ids = extract_application_ids(gradle);
        assert_eq!(
            ids,
            vec!["com.demo.app", "com.demo.app.eu", "com.demo.app.us"]
        );
    }
}
