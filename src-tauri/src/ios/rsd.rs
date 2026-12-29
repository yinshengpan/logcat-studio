//! CoreDeviceProxy / RSD 纯用户态隧道建立、remoted 抢占退避与错误映射。
//!
//! 每次控制操作结束或失败时调用 [`IosRsdSession::close`] 主动关闭 `jktcp` 后台泵任务。

use crate::ios::ddi::ensure_ios_developer_ready;
use crate::ios::{
    IosDeviceCache, is_device_locked_idevice_error, is_pairing_or_trust_idevice_error,
};
use idevice::provider::{RsdProvider, UsbmuxdProvider};
use idevice::services::core_device_proxy::CoreDeviceProxy;
use idevice::services::rsd::RsdHandshake;
use idevice::tcp::handle::AdapterHandle;
use idevice::{IdeviceError, IdeviceService, ReadWrite};
use std::time::Duration;

/// CoreDeviceProxy + RSD 握手超时。
pub(crate) const TUNNEL_CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
/// RSD 服务名常量。
pub(crate) const RSD_SCREEN_CAPTURE: &str = "com.apple.coredevice.screencaptureservice";
pub(crate) const RSD_DVT_SERVICE_HUB: &str = "com.apple.instruments.dtservicehub";
pub(crate) const RSD_PASTEBOARD: &str = "com.apple.coredevice.pasteboardservice";
pub(crate) const RSD_APP_SERVICE: &str = "com.apple.coredevice.appservice";
pub(crate) const RSD_OPEN_STDIO_SOCKET: &str = "com.apple.coredevice.openstdiosocket";
pub(crate) const RSD_CRYPTEXD: &str = "com.apple.security.cryptexd.remote";
pub(crate) const RSD_DISPLAY_SERVICE: &str = "com.apple.coredevice.displayservice";

/// 已建立的纯用户态 CoreDevice / RSD 会话封装。
pub(crate) struct IosRsdSession {
    pub(crate) handle: AdapterHandle,
    pub(crate) handshake: RsdHandshake,
}

impl IosRsdSession {
    /// 主动通知 `jktcp` 后台泵任务终止，确保单次操作后不遗留后台连接。
    pub(crate) async fn close(&mut self) {
        let _ = self.handle.close().await;
    }
}

/// 按服务名查找 RSD 端口并经 `AdapterHandle` 直接建立流连接，避开 `RsdHandshake::connect`
/// 与 `RsdService::connect_rsd`（缺少 `+ Send` 约束）导致的异步命令 `Send` 推导失败。
pub(crate) async fn connect_rsd_stream(
    session: &mut IosRsdSession,
    service_name: &str,
) -> Result<Box<dyn ReadWrite>, IdeviceError> {
    let port = session
        .handshake
        .services
        .get(service_name)
        .ok_or(IdeviceError::ServiceNotFound)?
        .port;
    session.handle.connect_to_service_port(port).await
}

/// 将 `idevice::IdeviceError` 映射为前端可本地化的结构化错误文案。
pub(crate) fn map_ios_idevice_error(err: &IdeviceError, context: &str) -> String {
    if matches!(err, IdeviceError::DeveloperModeNotEnabled) {
        return "ERR_CODE:IOS_DEV_MODE_OFF".to_string();
    }
    if is_device_locked_idevice_error(err) {
        return "ERR_CODE:IOS_LOCKED".to_string();
    }
    if is_pairing_or_trust_idevice_error(err) {
        return "ERR_CODE:IOS_UNTRUSTED".to_string();
    }
    format!("{context}: {err}")
}

/// 判定错误是否属于服务缺失/未就绪（用于触发旧版回退或 DDI 挂载检查；排除开发者模式关闭）。
pub(crate) fn is_service_unavailable_error(err: &IdeviceError) -> bool {
    if matches!(err, IdeviceError::DeveloperModeNotEnabled) {
        return false;
    }
    match err {
        IdeviceError::ServiceNotFound | IdeviceError::ImageNotMounted => true,
        IdeviceError::UnknownErrorType(msg) => {
            let lower = msg.to_ascii_lowercase();
            lower.contains("invalidservice") || lower.contains("service not found")
        }
        _ => false,
    }
}

/// 建立纯用户态 `CoreDeviceProxy` + `jktcp` + `RsdHandshake` 会话。
/// 在 macOS 上若遇系统 `remoted` 短暂抢占通道特征错误，退避 250ms 自动重试一次。
pub(crate) async fn open_rsd_session(
    provider: &UsbmuxdProvider,
) -> Result<IosRsdSession, IdeviceError> {
    match open_rsd_session_once(provider).await {
        Ok(session) => Ok(session),
        Err(err) if crate::host::is_remoted_contention_error(&err.to_string()) => {
            tokio::time::sleep(Duration::from_millis(250)).await;
            open_rsd_session_once(provider).await
        }
        Err(err) => Err(err),
    }
}

/// 单次建立 `CoreDeviceProxy` + `jktcp` + `RsdHandshake` 会话。
async fn open_rsd_session_once(provider: &UsbmuxdProvider) -> Result<IosRsdSession, IdeviceError> {
    let proxy = CoreDeviceProxy::connect(provider).await?;
    let rsd_port = proxy.tunnel_info().server_rsd_port;
    let adapter = proxy.create_software_tunnel()?;
    let mut handle = adapter.to_async_handle();
    let rsd_stream = match handle.connect_to_service_port(rsd_port).await {
        Ok(s) => s,
        Err(e) => {
            let _ = handle.close().await;
            return Err(e);
        }
    };
    let handshake = match RsdHandshake::new(rsd_stream).await {
        Ok(h) => h,
        Err(e) => {
            let _ = handle.close().await;
            return Err(e);
        }
    };
    Ok(IosRsdSession { handle, handshake })
}

/// 在 macOS 上针对疑似 `remoted`/Xcode 抢占的隧道错误附加排障提示。
fn err_with_remoted_hint(raw: String) -> String {
    if crate::host::is_remoted_contention_error(&raw)
        && let Some(hint) = crate::host::remoted_contention_hint()
    {
        return format!("{raw} ({hint})");
    }
    raw
}

/// 生成带宿主机 `remoted`/Xcode 排障提示的 `ERR_CODE:IOS_TUNNEL_UNAVAILABLE` 结构化错误。
pub(crate) fn format_tunnel_unavailable(detail: impl Into<String>) -> String {
    let enriched = err_with_remoted_hint(detail.into());
    format!("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|{enriched}")
}

/// 统一映射建立 `CoreDeviceProxy` / RSD 隧道失败的错误变体，避免调用点遗漏锁屏判定或排障提示。
pub(crate) fn map_rsd_open_error(
    err: &IdeviceError,
    treat_service_unavailable_as_ios17: bool,
) -> String {
    if is_device_locked_idevice_error(err) {
        "ERR_CODE:IOS_LOCKED".to_string()
    } else if is_pairing_or_trust_idevice_error(err) {
        "ERR_CODE:IOS_UNTRUSTED".to_string()
    } else if treat_service_unavailable_as_ios17 && is_service_unavailable_error(err) {
        "ERR_CODE:IOS_REQUIRES_IOS17".to_string()
    } else {
        format_tunnel_unavailable(err.to_string())
    }
}

/// 打开并确保目标 RSD 服务已就绪（按需触发开发者模式检查与本地 DDI 自动挂载重试一次）。
pub(crate) async fn open_rsd_for_service(
    cache: &IosDeviceCache,
    provider: &UsbmuxdProvider,
    service_name: &'static str,
    short_label: &'static str,
) -> Result<IosRsdSession, String> {
    let mut session = tokio::time::timeout(TUNNEL_CONNECT_TIMEOUT, open_rsd_session(provider))
        .await
        .map_err(|_| format_tunnel_unavailable("Timed out opening CoreDevice RSD tunnel"))?
        .map_err(|e| map_rsd_open_error(&e, true))?;

    if session.handshake.services.contains_key(service_name) {
        return Ok(session);
    }

    let mounted = ensure_ios_developer_ready(cache, provider, Some(&mut session)).await;
    session.close().await;
    if !mounted? {
        return Err(format!("ERR_CODE:IOS_SERVICE_UNSUPPORTED|{short_label}"));
    }

    let mut retry_session =
        tokio::time::timeout(TUNNEL_CONNECT_TIMEOUT, open_rsd_session(provider))
            .await
            .map_err(|_| format_tunnel_unavailable("Timed out reopening CoreDevice RSD tunnel"))?
            .map_err(|e| map_rsd_open_error(&e, false))?;

    if !retry_session.handshake.services.contains_key(service_name) {
        retry_session.close().await;
        return Err(format!("ERR_CODE:IOS_SERVICE_UNSUPPORTED|{short_label}"));
    }
    Ok(retry_session)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_rsd_open_errors_and_appends_remoted_hint_on_macos() {
        assert_eq!(
            map_rsd_open_error(&IdeviceError::DeviceLocked, true),
            "ERR_CODE:IOS_LOCKED"
        );
        assert_eq!(
            map_rsd_open_error(&IdeviceError::PasswordProtected, false),
            "ERR_CODE:IOS_LOCKED"
        );
        assert_eq!(
            map_rsd_open_error(&IdeviceError::InvalidHostID, true),
            "ERR_CODE:IOS_UNTRUSTED"
        );
        assert_eq!(
            map_rsd_open_error(&IdeviceError::ServiceNotFound, true),
            "ERR_CODE:IOS_REQUIRES_IOS17"
        );
        assert!(
            map_rsd_open_error(&IdeviceError::ServiceNotFound, false)
                .starts_with("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|")
        );

        let timeout_msg = format_tunnel_unavailable("Timed out opening CoreDevice RSD tunnel");
        assert!(timeout_msg.starts_with("ERR_CODE:IOS_TUNNEL_UNAVAILABLE|"));
        #[cfg(target_os = "macos")]
        assert!(timeout_msg.contains("remoted/Xcode"));
    }
}
