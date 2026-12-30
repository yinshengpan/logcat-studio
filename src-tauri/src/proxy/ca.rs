//! 本机 Root CA 管理、动态域名叶子证书签发（FIFO 缓存）与 Android `subject_hash_old` 计算。
//!
//! 私钥采用 ECDSA P-256 并以 `0o600`（Unix 原子创建）落盘于私有目录，内存中以 `Zeroizing` 包装，
//! 加载/写盘完成后立即释放清零；严禁写入日志、错误文案、配置备份或诊断导出。

use base64::Engine;
use chrono::Datelike;
use md5::{Digest, Md5};
use rcgen::{
    BasicConstraints, CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa,
    KeyPair, KeyUsagePurpose, SanType, date_time_ymd,
};
use rustls_pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

const CA_CERT_FILE: &str = "logcat-studio-ca.crt";
const CA_KEY_FILE: &str = "logcat-studio-ca.key";
const MAX_CA_FILE_BYTES: u64 = 64 * 1024;
const MAX_LEAF_CACHE_ENTRIES: usize = 256;

static CA_TMP_SEQ: AtomicU64 = AtomicU64::new(1);
static SHARED_UPSTREAM_TLS: tokio::sync::OnceCell<Arc<rustls::ClientConfig>> =
    tokio::sync::OnceCell::const_new();

type LeafCertCache = (HashMap<String, Arc<rustls::ServerConfig>>, VecDeque<String>);

/// 持有 CA 证书与签名私钥的内存机构，并按 Host FIFO 缓存签发好的 `rustls::ServerConfig`。
pub struct ProxyCaAuthority {
    pub cert_path: PathBuf,
    pub cert_pem: String,
    pub cert_der: Vec<u8>,
    pub subject_hash_old: String,
    pub fingerprint: String,
    ca_cert: rcgen::Certificate,
    ca_key: KeyPair,
    leaf_cache: Mutex<LeafCertCache>,
    provider: Arc<rustls::crypto::CryptoProvider>,
}

/// 生成 MD5 冒号分隔缩写指纹（用于 UI 核对证书变更）。
fn format_md5_fingerprint(cert_der: &[u8]) -> String {
    let md = Md5::digest(cert_der);
    let mut parts = Vec::with_capacity(8);
    for b in &md[..8] {
        parts.push(format!("{b:02X}"));
    }
    format!("MD5:{}", parts.join(":"))
}

/// 解析 DER TLV 元素，返回 `(tag, content_start, total_end)`。
fn read_der_tlv(data: &[u8], off: usize) -> Option<(u8, usize, usize)> {
    let tag = *data.get(off)?;
    let len_byte = *data.get(off + 1)?;
    let (len, content_start) = if (len_byte & 0x80) == 0 {
        (len_byte as usize, off + 2)
    } else {
        let num_bytes = (len_byte & 0x7F) as usize;
        if num_bytes == 0 || num_bytes > 4 {
            return None;
        }
        let mut val = 0usize;
        for i in 0..num_bytes {
            val = val
                .checked_shl(8)?
                .checked_add(*data.get(off + 2 + i)? as usize)?;
        }
        (val, off + 2 + num_bytes)
    };
    let end = content_start.checked_add(len)?;
    if end > data.len() {
        return None;
    }
    Some((tag, content_start, end))
}

/// 计算与 OpenSSL `x509 -subject_hash_old` 及 Android 系统证书目录完全一致的 8 位小写十六进制哈希。
///
/// 算法：对 `TBSCertificate.subject` 原始 DER TLV 字节计算 MD5，取前 4 字节按小端 `u32` 格式化。
pub fn compute_android_subject_hash_old(cert_der: &[u8]) -> Option<String> {
    let (outer_tag, outer_start, outer_end) = read_der_tlv(cert_der, 0)?;
    if outer_tag != 0x30 {
        return None;
    }
    let outer = &cert_der[outer_start..outer_end];
    let (tbs_tag, tbs_start, tbs_end) = read_der_tlv(outer, 0)?;
    if tbs_tag != 0x30 {
        return None;
    }
    let tbs = &outer[tbs_start..tbs_end];
    let mut pos = 0usize;

    // 跳过可选的 [0] EXPLICIT version
    if let Some((tag, _, end)) = read_der_tlv(tbs, pos)
        && tag == 0xA0
    {
        pos = end;
    }
    // 依次跳过 serialNumber / signature / issuer / validity
    for _ in 0..4 {
        let (_, _, end) = read_der_tlv(tbs, pos)?;
        pos = end;
    }
    // 读取 subject 完整 TLV
    let (subj_tag, _, subj_end) = read_der_tlv(tbs, pos)?;
    if subj_tag != 0x30 {
        return None;
    }
    let subject_tlv = &tbs[pos..subj_end];
    let hash = Md5::digest(subject_tlv);
    let val = u32::from_le_bytes([hash[0], hash[1], hash[2], hash[3]]);
    Some(format!("{val:08x}"))
}

/// 解析 DER 证书中的 `TBSCertificate.serialNumber` 内容字节（若存在）。
fn read_der_serial_bytes(cert_der: &[u8]) -> Option<Vec<u8>> {
    let (outer_tag, outer_start, outer_end) = read_der_tlv(cert_der, 0)?;
    if outer_tag != 0x30 {
        return None;
    }
    let outer = &cert_der[outer_start..outer_end];
    let (tbs_tag, tbs_start, tbs_end) = read_der_tlv(outer, 0)?;
    if tbs_tag != 0x30 {
        return None;
    }
    let tbs = &outer[tbs_start..tbs_end];
    let mut pos = 0usize;
    if let Some((tag, _, end)) = read_der_tlv(tbs, pos)
        && tag == 0xA0
    {
        pos = end;
    }
    let (serial_tag, s_start, s_end) = read_der_tlv(tbs, pos)?;
    if serial_tag != 0x02 {
        return None;
    }
    Some(tbs[s_start..s_end].to_vec())
}

/// 解析 PEM 区块为 DER 字节（用于保留磁盘原有 CA DER 字节）。
fn decode_pem_block(pem: &str) -> Option<Vec<u8>> {
    let mut b64 = String::new();
    let mut inside = false;
    for line in pem.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("-----BEGIN ") {
            inside = true;
            continue;
        }
        if trimmed.starts_with("-----END ") {
            break;
        }
        if inside {
            b64.push_str(trimmed);
        }
    }
    if b64.is_empty() {
        return None;
    }
    base64::engine::general_purpose::STANDARD.decode(&b64).ok()
}

/// 构建 CA 证书参数（ECDSA P-256，10 年有效期）。
fn build_ca_params() -> CertificateParams {
    let mut params = CertificateParams::default();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "Logcat Studio Proxy CA");
    dn.push(DnType::OrganizationName, "Logcat Studio");
    params.distinguished_name = dn;
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    params.not_before = date_time_ymd(2024, 1, 1);
    params.not_after = date_time_ymd(2036, 12, 31);
    params
}

/// 原子写入文件（使用唯一临时文件名防 `.crt`/`.key` 碰撞；Unix 私钥以 `0o600` 原子创建）。
fn write_file_secure(path: &Path, content: &[u8], secret: bool) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Failed to create CA dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("Failed to secure CA dir permissions: {e}"))?;
        }
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("ca-file");
    let seq = CA_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!("{file_name}.{}.{seq}.tmp", std::process::id()));

    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mode = if secret { 0o600 } else { 0o644 };
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&tmp)
            .map_err(|e| format!("Failed to create CA temp file: {e}"))?;
        if let Err(e) = f.write_all(content) {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("Failed to write CA file: {e}"));
        }
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&tmp, content).map_err(|e| format!("Failed to write CA file: {e}"))?;
        let is_portable_path =
            crate::cached_portable_data_dir().is_some_and(|dir| path.starts_with(&dir));
        if secret && !is_portable_path {
            let _ = crate::host::restrict_file_to_current_user(&tmp);
        }
    }

    crate::atomic_rename_with_retry(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Failed to finalize CA file: {e}")
    })
}

/// 尝试从 `ca_dir` 加载现有 CA；不存在或损坏时自动重新生成。
pub fn ensure_or_load_ca(
    ca_dir: &Path,
    force_regenerate: bool,
) -> Result<ProxyCaAuthority, String> {
    let cert_path = ca_dir.join(CA_CERT_FILE);
    let key_path = ca_dir.join(CA_KEY_FILE);
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());

    if !force_regenerate && cert_path.is_file() && key_path.is_file() {
        let c_len = std::fs::metadata(&cert_path)
            .map(|m| m.len())
            .unwrap_or(u64::MAX);
        let k_len = std::fs::metadata(&key_path)
            .map(|m| m.len())
            .unwrap_or(u64::MAX);
        if c_len > 0
            && c_len <= MAX_CA_FILE_BYTES
            && k_len > 0
            && k_len <= MAX_CA_FILE_BYTES
            && let (Ok(cert_pem), Ok(key_raw)) = (
                std::fs::read_to_string(&cert_path),
                std::fs::read_to_string(&key_path),
            )
        {
            let key_pem = Zeroizing::new(key_raw);
            if let Ok(ca_key) = KeyPair::from_pem(&key_pem)
                && let Ok(mut params) = CertificateParams::from_ca_cert_pem(&cert_pem)
            {
                // 保留磁盘原始 PEM / DER（包括原始序列号与签名），避免重启后导致设备上已安装的 CA 失效
                let disk_der = decode_pem_block(&cert_pem);
                if let Some(ref d) = disk_der
                    && let Some(serial) = read_der_serial_bytes(d)
                {
                    params.serial_number = Some(rcgen::SerialNumber::from_slice(&serial));
                }
                if let Ok(ca_cert) = params.self_signed(&ca_key) {
                    let key_pub = ca_key.public_key_der();
                    let final_der = disk_der.unwrap_or_else(|| ca_cert.der().to_vec());
                    // 校验磁盘证书内嵌 SPKI 与加载私钥的公钥字节一致，防止崩溃中断导致公私钥错配静默失效
                    let pair_matches = !key_pub.is_empty()
                        && final_der
                            .windows(key_pub.len())
                            .any(|w| w == key_pub.as_slice());
                    if pair_matches {
                        let subject_hash_old = compute_android_subject_hash_old(&final_der)
                            .unwrap_or_else(|| "00000000".to_string());
                        let fingerprint = format_md5_fingerprint(&final_der);
                        return Ok(ProxyCaAuthority {
                            cert_path,
                            cert_pem,
                            cert_der: final_der,
                            subject_hash_old,
                            fingerprint,
                            ca_cert,
                            ca_key,
                            leaf_cache: Mutex::new((HashMap::new(), VecDeque::new())),
                            provider,
                        });
                    }
                }
            }
        }
    }

    let ca_key = KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
        .map_err(|e| format!("CA keygen failed: {e}"))?;
    let ca_cert = build_ca_params()
        .self_signed(&ca_key)
        .map_err(|e| format!("CA cert generation failed: {e}"))?;
    let cert_pem = ca_cert.pem();
    let key_pem = Zeroizing::new(ca_key.serialize_pem());
    let cert_der = ca_cert.der().to_vec();

    write_file_secure(&cert_path, cert_pem.as_bytes(), false)?;
    write_file_secure(&key_path, key_pem.as_bytes(), true)?;

    let subject_hash_old =
        compute_android_subject_hash_old(&cert_der).unwrap_or_else(|| "00000000".to_string());
    let fingerprint = format_md5_fingerprint(&cert_der);

    Ok(ProxyCaAuthority {
        cert_path,
        cert_pem,
        cert_der,
        subject_hash_old,
        fingerprint,
        ca_cert,
        ca_key,
        leaf_cache: Mutex::new((HashMap::new(), VecDeque::new())),
        provider,
    })
}

impl ProxyCaAuthority {
    /// 为目标主机名或 IPv4/IPv6 动态签发并缓存叶子 TLS `ServerConfig`（ALPN 固定 `http/1.1`）。
    #[cfg(test)]
    pub fn sign_leaf_for_host(&self, host: &str) -> Result<Arc<rustls::ServerConfig>, String> {
        self.sign_leaf_for_host_and_sni(host, None)
    }

    /// 快速查询叶子证书缓存（无阻塞密钥生成），未命中时由调用方转交 `spawn_blocking`。
    pub fn get_cached_leaf(
        &self,
        host: &str,
        sni: Option<&str>,
    ) -> Option<Arc<rustls::ServerConfig>> {
        let clean = |s: &str| {
            s.trim()
                .trim_matches(|c| c == '[' || c == ']')
                .to_ascii_lowercase()
        };
        let host_key = clean(host);
        if host_key.is_empty() {
            return None;
        }
        let sni_key = sni.map(clean).filter(|s| !s.is_empty() && *s != host_key);
        let key = match &sni_key {
            Some(s) => format!("{host_key}|{s}"),
            None => host_key,
        };
        self.leaf_cache
            .lock()
            .ok()
            .and_then(|guard| guard.0.get(&key).map(Arc::clone))
    }

    /// 同 [`Self::sign_leaf_for_host`]，并可附带客户端 `ClientHello` 的 SNI：
    /// 当 `CONNECT` 目标为 IP 而客户端实际访问域名时，证书 CN/SAN 同时覆盖 SNI 与目标主机。
    pub fn sign_leaf_for_host_and_sni(
        &self,
        host: &str,
        sni: Option<&str>,
    ) -> Result<Arc<rustls::ServerConfig>, String> {
        let clean = |s: &str| {
            s.trim()
                .trim_matches(|c| c == '[' || c == ']')
                .to_ascii_lowercase()
        };
        let host_key = clean(host);
        if host_key.is_empty() {
            return Err("Empty TLS host".to_string());
        }
        let sni_key = sni.map(clean).filter(|s| !s.is_empty() && *s != host_key);
        let key = match &sni_key {
            Some(s) => format!("{host_key}|{s}"),
            None => host_key.clone(),
        };
        if let Ok(guard) = self.leaf_cache.lock()
            && let Some(cached) = guard.0.get(&key)
        {
            return Ok(Arc::clone(cached));
        }

        let mut params = CertificateParams::default();
        let mut dn = DistinguishedName::new();
        dn.push(
            DnType::CommonName,
            sni_key.clone().unwrap_or_else(|| host_key.clone()),
        );
        params.distinguished_name = dn;
        // 标准 X.509v3 终端实体：BasicConstraints CA:FALSE + SKI/AKI，避免严格 TLS 栈拒绝
        params.is_ca = IsCa::ExplicitNoCa;
        params.use_authority_key_identifier_extension = true;
        params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        let now = chrono::Utc::now();
        let not_before = now - chrono::Duration::days(1);
        let not_after = now + chrono::Duration::days(365);
        params.not_before = date_time_ymd(
            not_before.year(),
            not_before.month() as u8,
            not_before.day() as u8,
        );
        params.not_after = date_time_ymd(
            not_after.year(),
            not_after.month() as u8,
            not_after.day() as u8,
        );

        let mut sans = Vec::new();
        for name in std::iter::once(&host_key).chain(sni_key.iter()) {
            if let Ok(ip) = name.parse::<IpAddr>() {
                sans.push(SanType::IpAddress(ip));
            } else {
                let ia5 = name
                    .clone()
                    .try_into()
                    .map_err(|e| format!("Invalid DNS SAN '{name}': {e}"))?;
                sans.push(SanType::DnsName(ia5));
            }
        }
        params.subject_alt_names = sans;

        let leaf_key = KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
            .map_err(|e| format!("Leaf keygen failed: {e}"))?;
        let leaf_cert = params
            .signed_by(&leaf_key, &self.ca_cert, &self.ca_key)
            .map_err(|e| format!("Leaf cert sign failed: {e}"))?;

        let cert_chain = vec![
            CertificateDer::from(leaf_cert.der().to_vec()),
            CertificateDer::from(self.cert_der.clone()),
        ];
        let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der()));

        let mut server_cfg =
            rustls::ServerConfig::builder_with_provider(Arc::clone(&self.provider))
                .with_safe_default_protocol_versions()
                .map_err(|e| format!("TLS protocol version init failed: {e}"))?
                .with_no_client_auth()
                .with_single_cert(cert_chain, key_der)
                .map_err(|e| format!("TLS server config init failed: {e}"))?;
        server_cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
        let arc_cfg = Arc::new(server_cfg);

        if let Ok(mut guard) = self.leaf_cache.lock()
            && !guard.0.contains_key(&key)
        {
            while guard.1.len() >= MAX_LEAF_CACHE_ENTRIES {
                if let Some(evicted) = guard.1.pop_front() {
                    guard.0.remove(&evicted);
                }
            }
            guard.0.insert(key.clone(), Arc::clone(&arc_cfg));
            guard.1.push_back(key);
        }

        Ok(arc_cfg)
    }
}

/// 构建连向上游 HTTPS 服务器的 `rustls::ClientConfig`（加载宿主机原生信任根，ALPN `http/1.1`）。
pub fn build_upstream_tls_config() -> Result<Arc<rustls::ClientConfig>, String> {
    let mut root_store = rustls::RootCertStore::empty();
    let loaded = rustls_native_certs::load_native_certs();
    for cert in loaded.certs {
        let _ = root_store.add(cert);
    }
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let mut cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("TLS protocol version init failed: {e}"))?
        .with_root_certificates(root_store)
        .with_no_client_auth();
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(cfg))
}

/// 异步获取进程级共享缓存的上游 `rustls::ClientConfig`（在阻塞线程池加载系统根证书）。
pub async fn get_shared_upstream_tls_config() -> Result<Arc<rustls::ClientConfig>, String> {
    SHARED_UPSTREAM_TLS
        .get_or_try_init(|| async {
            tokio::task::spawn_blocking(build_upstream_tls_config)
                .await
                .map_err(|e| format!("Upstream TLS init task failed: {e}"))?
        })
        .await
        .cloned()
}
