//! 跨模块共享的网络地址归一化、回环/链路本地判定与宿主机局域网 IP 探测工具。

use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};

/// 将 IPv4 映射的 IPv6（如 `::ffff:127.0.0.1`）归一化为 IPv4，其余原样返回。
pub(crate) fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
        v4 => v4,
    }
}

/// 判断 IP（归一化后）是否为回环或未指定地址。
pub(crate) fn is_loopback_ip(ip: IpAddr) -> bool {
    let ip = normalize_ip(ip);
    ip.is_loopback() || ip.is_unspecified()
}

/// 判断 IP 是否绑定在当前宿主机任一网卡上（多网卡/VPN/Docker 场景防代理自环回）。
pub(crate) fn is_local_interface_ip(ip: IpAddr) -> bool {
    let norm = normalize_ip(ip);
    if is_loopback_ip(norm) {
        return true;
    }
    UdpSocket::bind((norm, 0)).is_ok()
}

/// 判断 IP（归一化后）是否为链路本地地址（含云元数据 `169.254.169.254` 与 IPv6 `fe80::/10`）。
pub(crate) fn is_link_local_ip(ip: IpAddr) -> bool {
    match normalize_ip(ip) {
        IpAddr::V4(v4) => v4.is_link_local(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xffc0) == 0xfe80,
    }
}

/// 判断主机名或 IP 字面量是否指向本机回环或未指定地址（兼容 `[::1]`、`[::ffff:127.0.0.1]`、`*.localhost`）。
pub(crate) fn is_loopback_host(host: &str) -> bool {
    let clean = host
        .trim()
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    if clean == "localhost" || clean.ends_with(".localhost") {
        return true;
    }
    if let Ok(ip) = clean.parse::<IpAddr>() {
        return is_loopback_ip(ip);
    }
    false
}

/// 探测宿主机当前活跃局域网 IPv4（通过 UDP `connect` 纯本地内核路由查找，不发送任何数据包）。
///
/// 若传入 `preferred_peer` 且为合法 IPv4，则优先按到达该对端的路由网卡解析本机出口 IP；
/// 否则依次回退 `1.1.1.1`、`8.8.8.8`、`192.168.1.1`。
pub(crate) fn detect_host_lan_ip(preferred_peer: Option<&str>) -> Option<String> {
    let mut targets: Vec<Ipv4Addr> = Vec::with_capacity(4);
    if let Some(peer) = preferred_peer
        && let Ok(ip) = peer.trim().parse::<Ipv4Addr>()
    {
        targets.push(ip);
    }
    targets.push(Ipv4Addr::new(1, 1, 1, 1));
    targets.push(Ipv4Addr::new(8, 8, 8, 8));
    targets.push(Ipv4Addr::new(192, 168, 1, 1));

    for target in targets {
        let Ok(socket) = UdpSocket::bind("0.0.0.0:0") else {
            return None;
        };
        if socket.connect((target, 80)).is_ok()
            && let Ok(SocketAddr::V4(addr)) = socket.local_addr()
        {
            let ip = *addr.ip();
            if !ip.is_loopback() && !ip.is_unspecified() && !ip.is_link_local() {
                return Some(ip.to_string());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_ipv4_mapped_ipv6_addresses() {
        let mapped_loopback: IpAddr = "::ffff:127.0.0.1".parse().unwrap();
        assert_eq!(
            normalize_ip(mapped_loopback),
            IpAddr::V4(Ipv4Addr::LOCALHOST)
        );
        assert!(is_loopback_ip(mapped_loopback));
        assert!(is_loopback_host("[::ffff:127.0.0.1]"));

        let mapped_meta: IpAddr = "::ffff:169.254.169.254".parse().unwrap();
        assert!(is_link_local_ip(mapped_meta));
        assert!(!is_loopback_ip(mapped_meta));

        let mapped_unspec: IpAddr = "::ffff:0.0.0.0".parse().unwrap();
        assert!(is_loopback_ip(mapped_unspec));

        let v6_ll: IpAddr = "fe80::1".parse().unwrap();
        assert!(is_link_local_ip(v6_ll));
        assert!(!is_loopback_ip(v6_ll));

        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("sub.localhost"));
        assert!(is_loopback_host("[::1]"));
        assert!(is_loopback_host("127.0.0.2"));
        assert!(!is_loopback_host("example.com"));
        assert!(!is_loopback_host("192.168.1.10"));
    }
}
