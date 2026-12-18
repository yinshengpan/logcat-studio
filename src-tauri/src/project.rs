//! Helpers that inspect an Android project checkout on disk.

use regex::Regex;
use std::path::PathBuf;
use std::sync::LazyLock;

static APPLICATION_ID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"applicationId\s*[=(]?\s*["']([A-Za-z0-9_.]+)["']"#).expect("valid applicationId regex")
});

/// Extracts literal `applicationId` values from a Gradle build script.
pub fn extract_application_ids(gradle: &str) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for caps in APPLICATION_ID_RE.captures_iter(gradle) {
        let id = caps[1].to_string();
        if id.contains('.') && !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids
}

/// Walks `root` (bounded) and collects `applicationId`s from every `build.gradle(.kts)`.
pub fn detect_application_ids(root: &str) -> Vec<String> {
    let root = PathBuf::from(root.trim());
    if !root.is_dir() {
        return Vec::new();
    }
    let mut stack = vec![(root, 0usize)];
    let mut visited = 0usize;
    let mut ids: Vec<String> = Vec::new();

    while let Some((dir, depth)) = stack.pop() {
        if depth > 6 || visited > 20_000 {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            let path = entry.path();
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            if path.is_dir() {
                if matches!(
                    name_s.as_ref(),
                    ".git" | "node_modules" | "build" | "target" | ".gradle" | ".idea" | "dist"
                ) {
                    continue;
                }
                stack.push((path, depth + 1));
            } else if name_s == "build.gradle" || name_s == "build.gradle.kts" {
                let Ok(bytes) = std::fs::read(&path) else {
                    continue;
                };
                if bytes.len() > 512 * 1024 {
                    continue;
                }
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
        assert_eq!(ids, vec!["com.demo.app", "com.demo.app.eu", "com.demo.app.us"]);
    }
}
