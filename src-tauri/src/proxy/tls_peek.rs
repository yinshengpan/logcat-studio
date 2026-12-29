//! TLS ClientHello 窥探、SNI 提取、回环防自激与 SSL 域名解密策略判定。

use super::server::ProxySharedCtx;
use super::upstream::wait_shutdown;
use crate::models::ProxySslPolicy;
use crate::net_utils::{is_local_interface_ip, is_loopback_host, normalize_ip};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite};
use tokio::sync::watch;

pub(super) const MAX_TLS_CLIENT_HELLO_BYTES: usize = 16 * 1024;

/// 将已预读的字节前缀重新拼接回底层异步流，供 `LazyConfigAcceptor` 无损解析 TLS `ClientHello`。
pub(super) struct PrefixedIo<IO> {
    prefix: Vec<u8>,
    pos: usize,
    inner: IO,
}

impl<IO> PrefixedIo<IO> {
    pub(super) fn new(prefix: Vec<u8>, inner: IO) -> Self {
        Self {
            prefix,
            pos: 0,
            inner,
        }
    }
}

impl<IO: AsyncRead + Unpin> AsyncRead for PrefixedIo<IO> {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let this = self.get_mut();
        if this.pos < this.prefix.len() {
            let rem = &this.prefix[this.pos..];
            let take = rem.len().min(buf.remaining());
            buf.put_slice(&rem[..take]);
            this.pos += take;
            return std::task::Poll::Ready(Ok(()));
        }
        std::pin::Pin::new(&mut this.inner).poll_read(cx, buf)
    }
}

impl<IO: AsyncWrite + Unpin> AsyncWrite for PrefixedIo<IO> {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

/// 从原始 TLS Handshake record 字节中安全提取 `ClientHello` 的 `server_name`（SNI）。
pub(crate) fn extract_sni_from_client_hello(data: &[u8]) -> Option<String> {
    // TLS record header: type(1) == 0x16, version(2) == 0x03 0x00..=0x04, length(2)
    if data.len() < 9 || data[0] != 0x16 || data[1] != 0x03 {
        return None;
    }
    let rec_len = u16::from_be_bytes([data[3], data[4]]) as usize;
    let rec_end = (5 + rec_len).min(data.len());
    let hs = data.get(5..rec_end)?;
    // Handshake type == ClientHello(0x01)
    if hs.len() < 4 || hs[0] != 0x01 {
        return None;
    }
    let hs_len = ((hs[1] as usize) << 16) | ((hs[2] as usize) << 8) | (hs[3] as usize);
    let body = hs.get(4..(4 + hs_len).min(hs.len()))?;
    // legacy_version(2) + random(32)
    let mut pos = 34;
    if pos >= body.len() {
        return None;
    }
    let sid_len = *body.get(pos)? as usize;
    pos = pos.checked_add(1 + sid_len)?;
    let cipher_len = u16::from_be_bytes([*body.get(pos)?, *body.get(pos + 1)?]) as usize;
    pos = pos.checked_add(2 + cipher_len)?;
    let comp_len = *body.get(pos)? as usize;
    pos = pos.checked_add(1 + comp_len)?;
    let ext_total = u16::from_be_bytes([*body.get(pos)?, *body.get(pos + 1)?]) as usize;
    pos = pos.checked_add(2)?;
    let ext_end = pos.checked_add(ext_total)?.min(body.len());
    while pos + 4 <= ext_end {
        let ext_type = u16::from_be_bytes([body[pos], body[pos + 1]]);
        let ext_len = u16::from_be_bytes([body[pos + 2], body[pos + 3]]) as usize;
        pos += 4;
        if pos + ext_len > ext_end {
            break;
        }
        if ext_type == 0x0000 {
            let ext = &body[pos..pos + ext_len];
            if ext.len() < 2 {
                return None;
            }
            let list_len = u16::from_be_bytes([ext[0], ext[1]]) as usize;
            let mut ep = 2;
            let list_end = (2 + list_len).min(ext.len());
            while ep + 3 <= list_end {
                let name_type = ext[ep];
                let name_len = u16::from_be_bytes([ext[ep + 1], ext[ep + 2]]) as usize;
                ep += 3;
                if ep + name_len > list_end {
                    break;
                }
                if name_type == 0 {
                    let s = std::str::from_utf8(&ext[ep..ep + name_len]).ok()?;
                    let trimmed = s.trim().to_ascii_lowercase();
                    return (!trimmed.is_empty()).then_some(trimmed);
                }
                ep += name_len;
            }
            return None;
        }
        pos += ext_len;
    }
    None
}

/// 读取首段 TLS `ClientHello` record 字节（非 TLS 时立即返回已读前缀，受 16 KiB 与截止时间保护）。
pub(super) async fn peek_tls_client_hello<IO: AsyncRead + Unpin>(
    io: &mut IO,
    deadline: tokio::time::Instant,
    shutdown: &mut Option<watch::Receiver<bool>>,
) -> Result<(Vec<u8>, Option<String>), String> {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = vec![0u8; 2048];
    let mut expected_total: Option<usize> = None;
    loop {
        let read_res = tokio::select! {
            _ = wait_shutdown(shutdown) => return Err("Proxy stopped".to_string()),
            r = tokio::time::timeout_at(deadline, io.read(&mut tmp)) => r,
        };
        let n = match read_res {
            Ok(Ok(n)) => n,
            Ok(Err(e)) => return Err(format!("TLS ClientHello read failed ({e})")),
            Err(_) => return Err("TLS ClientHello timed out".to_string()),
        };
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.len() >= 5 {
            if buf[0] != 0x16 || buf[1] != 0x03 {
                return Ok((buf, None));
            }
            if expected_total.is_none() {
                let rec_len = u16::from_be_bytes([buf[3], buf[4]]) as usize;
                expected_total = Some((5 + rec_len).min(MAX_TLS_CLIENT_HELLO_BYTES));
            }
        }
        if expected_total.is_some_and(|need| buf.len() >= need)
            || buf.len() >= MAX_TLS_CLIENT_HELLO_BYTES
        {
            break;
        }
    }
    let sni = extract_sni_from_client_hello(&buf);
    Ok((buf, sni))
}

/// 判断目标 `(host, port)` 是否指向代理自身监听地址（防自代理死循环，兼容 IPv4-mapped IPv6）。
pub(super) fn is_self_target(ctx: &ProxySharedCtx, host: &str, port: u16) -> bool {
    let Some((is_lan, listen_port, lan_ip)) = ctx.listen_info.read().ok().and_then(|g| g.clone())
    else {
        return false;
    };
    if port != listen_port {
        return false;
    }
    let clean = host
        .trim()
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    if is_loopback_host(&clean) {
        return true;
    }
    if is_lan {
        if let Some(ref lip) = lan_ip {
            if clean == lip.to_ascii_lowercase() {
                return true;
            }
            if let (Ok(target_ip), Ok(local_ip)) = (
                clean.parse::<std::net::IpAddr>(),
                lip.parse::<std::net::IpAddr>(),
            ) && normalize_ip(target_ip) == normalize_ip(local_ip)
            {
                return true;
            }
        }
        if let Ok(target_ip) = clean.parse::<std::net::IpAddr>()
            && is_local_interface_ip(target_ip)
        {
            return true;
        }
    }
    false
}

/// 判断主机名是否匹配单个通配模式（支持精确匹配与 `*.example.com`）。
pub fn host_matches_pattern(host: &str, pattern: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    let p = pattern.trim().to_ascii_lowercase();
    if h.is_empty() || p.is_empty() {
        return false;
    }
    if let Some(suffix) = p.strip_prefix("*.") {
        h == suffix || h.ends_with(&format!(".{suffix}"))
    } else {
        h == p
    }
}

/// 按 SSL 策略判定目标域名是否需要执行 HTTPS MITM 解密。
pub fn should_decrypt_host(host: &str, policy: &ProxySslPolicy) -> bool {
    if policy.mode == "passthrough_all" {
        return false;
    }
    if policy
        .passthrough_hosts
        .iter()
        .any(|p| host_matches_pattern(host, p))
    {
        return false;
    }
    if policy.mode == "allowlist" {
        return policy
            .decrypt_hosts
            .iter()
            .any(|p| host_matches_pattern(host, p));
    }
    true
}
