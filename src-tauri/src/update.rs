//! 轻量更新检查：请求 GitHub `releases/latest` 页面的 302 重定向，从 `Location` 中解析最新正式版 tag。
//!
//! 相比 `api.github.com`，该入口不受匿名 API 限流（共享出口 IP/代理下极易 403）影响，
//! 且 `releases/latest` 天然只指向最新的非草稿、非预发布版本。

use std::sync::LazyLock;
use std::time::Duration;

const LATEST_URL: &str = "https://github.com/yinshengpan/logcat-studio/releases/latest";
const EXPECTED_TAG_PREFIX: &str = "https://github.com/yinshengpan/logcat-studio/releases/tag/";

static UPDATE_CLIENT: LazyLock<Option<reqwest::Client>> = LazyLock::new(|| {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .user_agent(concat!("logcat-studio/", env!("CARGO_PKG_VERSION")))
        .build()
        .ok()
});

/// 校验并从 GitHub `Location` 重定向头提取正式版 tag（限制预期仓库前缀与安全字符集，防代理/劫持重定向）。
fn parse_tag_from_location(location: &str) -> Option<String> {
    let rest = location.strip_prefix(EXPECTED_TAG_PREFIX)?;
    let tag = rest.split(['?', '#', '/']).next()?.trim();
    if tag.is_empty()
        || tag.len() > 64
        || !tag
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-'))
    {
        return None;
    }
    Some(tag.to_string())
}

/// 查询最新正式版 tag。仓库尚无任何 Release 时返回 `Ok(None)`。
#[tauri::command]
pub async fn fetch_latest_release_tag() -> Result<Option<String>, String> {
    let client = UPDATE_CLIENT
        .as_ref()
        .ok_or_else(|| "Failed to initialize HTTP client".to_string())?;
    let resp = client
        .get(LATEST_URL)
        .send()
        .await
        .map_err(|e| e.to_string())?;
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
            parse_tag_from_location(
                "https://github.com/yinshengpan/logcat-studio/releases/tag/v0.2.0"
            ),
            Some("v0.2.0".to_string())
        );
        assert_eq!(
            parse_tag_from_location(
                "https://github.com/yinshengpan/logcat-studio/releases/tag/v1.0.0?x=1"
            ),
            Some("v1.0.0".to_string())
        );
        assert_eq!(
            parse_tag_from_location(
                "https://evil.example/yinshengpan/logcat-studio/releases/tag/v9.9.9"
            ),
            None
        );
        assert_eq!(
            parse_tag_from_location(
                "https://github.com/yinshengpan/logcat-studio/releases/tag/v1.0;bad"
            ),
            None
        );
        assert_eq!(
            parse_tag_from_location("https://github.com/yinshengpan/logcat-studio/releases"),
            None
        );
        assert_eq!(parse_tag_from_location(""), None);
    }
}
