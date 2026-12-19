//! 轻量更新检查：请求 GitHub `releases/latest` 页面的 302 重定向，从 `Location` 中解析最新正式版 tag。
//!
//! 相比 `api.github.com`，该入口不受匿名 API 限流（共享出口 IP/代理下极易 403）影响，
//! 且 `releases/latest` 天然只指向最新的非草稿、非预发布版本。

use std::time::Duration;

const LATEST_URL: &str = "https://github.com/yinshengpan/logcat-studio/releases/latest";

/// 从重定向 `Location` 中提取 tag（如 `.../releases/tag/v0.2.0` → `v0.2.0`）；无 tag 时返回 `None`。
fn parse_tag_from_location(location: &str) -> Option<String> {
    let tag = location.split("/releases/tag/").nth(1)?;
    let tag = tag.split(['?', '#', '/']).next()?.trim();
    (!tag.is_empty()).then(|| tag.to_string())
}

/// 查询最新正式版 tag。仓库尚无任何 Release 时返回 `Ok(None)`。
#[tauri::command]
pub async fn fetch_latest_release_tag() -> Result<Option<String>, String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .user_agent(concat!("logcat-studio/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(LATEST_URL).send().await.map_err(|e| e.to_string())?;
    let status = resp.status();
    if status.is_redirection() {
        let loc = resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        return Ok(parse_tag_from_location(loc));
    }
    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    Err(format!("HTTP {status}"))
}

#[cfg(test)]
mod tests {
    use super::parse_tag_from_location;

    #[test]
    fn parses_tag_from_location() {
        assert_eq!(
            parse_tag_from_location("https://github.com/o/r/releases/tag/v0.2.0"),
            Some("v0.2.0".to_string())
        );
        assert_eq!(
            parse_tag_from_location("https://github.com/o/r/releases/tag/v1.0.0?x=1"),
            Some("v1.0.0".to_string())
        );
        assert_eq!(parse_tag_from_location("https://github.com/o/r/releases"), None);
        assert_eq!(parse_tag_from_location(""), None);
    }
}
