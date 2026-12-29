//! Mars Xlog 协议 Magic 常量、ECDH+TEA 解密与 zlib/zstd 流式解压。

use super::*;

pub(super) const MAGIC_END: u8 = 0x00;
pub(super) const MAGIC_NO_COMPRESS_START: u8 = 0x03;
pub(super) const MAGIC_COMPRESS_START: u8 = 0x04;
pub(super) const MAGIC_COMPRESS_START1: u8 = 0x05;
pub(super) const MAGIC_NO_COMPRESS_START1: u8 = 0x06;
pub(super) const MAGIC_COMPRESS_START2: u8 = 0x07;
pub(super) const MAGIC_NO_COMPRESS_NO_CRYPT_START: u8 = 0x08;
pub(super) const MAGIC_COMPRESS_NO_CRYPT_START: u8 = 0x09;
pub(super) const MAGIC_SYNC_ZSTD_START: u8 = 0x0A;
pub(super) const MAGIC_SYNC_NO_CRYPT_ZSTD_START: u8 = 0x0B;
pub(super) const MAGIC_ASYNC_ZSTD_START: u8 = 0x0C;
pub(super) const MAGIC_ASYNC_NO_CRYPT_ZSTD_START: u8 = 0x0D;

pub(super) const TEA_DELTA: u32 = 0x9e37_79b9;
pub(super) const TEA_ROUNDS: u32 = 16;

/// 返回指定 Magic 字节对应的头部总长度（含 1B magic + 2B seq + 2B hours + 4B len + 4B/64B pubkey）。
pub(super) fn header_len_for_magic(magic: u8) -> Option<usize> {
    match magic {
        MAGIC_NO_COMPRESS_START | MAGIC_COMPRESS_START | MAGIC_COMPRESS_START1 => Some(13),
        MAGIC_NO_COMPRESS_START1
        | MAGIC_COMPRESS_START2
        | MAGIC_NO_COMPRESS_NO_CRYPT_START
        | MAGIC_COMPRESS_NO_CRYPT_START
        | MAGIC_SYNC_ZSTD_START
        | MAGIC_SYNC_NO_CRYPT_ZSTD_START
        | MAGIC_ASYNC_ZSTD_START
        | MAGIC_ASYNC_NO_CRYPT_ZSTD_START => Some(73),
        _ => None,
    }
}

/// 将十六进制字符串解码为字节向量，严格校验偶长度与合法 ASCII hex 字符。
pub(super) fn hex_decode(input: &str) -> Result<Vec<u8>, String> {
    let s = input.trim();
    if s.is_empty() || !s.len().is_multiple_of(2) {
        return Err("Private key must be a 64-character hex string".to_string());
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.as_chunks::<2>().0 {
        let hi = hex_nibble(pair[0])
            .ok_or_else(|| "Private key contains non-hexadecimal characters".to_string())?;
        let lo = hex_nibble(pair[1])
            .ok_or_else(|| "Private key contains non-hexadecimal characters".to_string())?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

pub(super) fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// 解析 64 位 Hex 格式的 `secp256k1` 私钥；报错信息绝不包含私钥明文，临时缓冲退出自动清零。
pub(crate) fn parse_private_key(hex_key: &str) -> Result<SecretKey, String> {
    let trimmed = hex_key.trim();
    if trimmed.len() != 64 {
        return Err("Private key must be exactly 64 hex characters (32 bytes)".to_string());
    }
    let raw = Zeroizing::new(hex_decode(trimmed)?);
    SecretKey::from_slice(&raw).map_err(|_| "Invalid secp256k1 private key".to_string())
}

/// 通过 `secp256k1` ECDH 与块头 64 字节未压缩公钥协商生成 16 字节 TEA 会话密钥（退出自动清零）。
pub(super) fn ecdh_tea_key(
    secret: &SecretKey,
    client_pubkey_64: &[u8],
) -> Result<Zeroizing<[u32; 4]>, String> {
    if client_pubkey_64.len() != 64 {
        return Err("Invalid client public key length in xlog header".to_string());
    }
    let mut sec1 = [0u8; 65];
    sec1[0] = 0x04;
    sec1[1..].copy_from_slice(client_pubkey_64);
    let peer_pub = PublicKey::from_sec1_bytes(&sec1)
        .map_err(|_| "Invalid client public key point in xlog header".to_string())?;
    let shared = diffie_hellman(secret.to_nonzero_scalar(), peer_pub.as_affine());
    let raw = shared.raw_secret_bytes();
    let mut key = Zeroizing::new([0u32; 4]);
    for (i, slot) in key.iter_mut().enumerate() {
        let base = i * 4;
        *slot = u32::from_le_bytes([raw[base], raw[base + 1], raw[base + 2], raw[base + 3]]);
    }
    Ok(key)
}

/// 按 64 字节客户端公钥缓存派生后的 TEA 会话密钥（自动 `Zeroizing`），避免同会话多块重复执行 `secp256k1` 标量乘。
pub(super) type EcdhKeyCache = Option<([u8; 64], Zeroizing<[u32; 4]>)>;

/// 基于单条目公钥缓存获取 TEA 会话密钥；若与缓存公钥一致则直接复用，避免重复 `secp256k1` 标量乘。
pub(super) fn resolve_tea_key_cached(
    secret: &SecretKey,
    client_pubkey_64: &[u8],
    cache: &mut EcdhKeyCache,
) -> Result<Zeroizing<[u32; 4]>, String> {
    if client_pubkey_64.len() != 64 {
        return Err("Invalid client public key length in xlog header".to_string());
    }
    if let Some((cached_pub, cached_key)) = cache.as_ref()
        && cached_pub.as_slice() == client_pubkey_64
    {
        return Ok(cached_key.clone());
    }
    let key = ecdh_tea_key(secret, client_pubkey_64)?;
    let mut pub_arr = [0u8; 64];
    pub_arr.copy_from_slice(client_pubkey_64);
    *cache = Some((pub_arr, key.clone()));
    Ok(key)
}

/// 16 轮标准 TEA 单块解密（8 字节小端 `(v0, v1)`）。
pub(super) fn tea_decipher(v: [u32; 2], k: &[u32; 4]) -> [u32; 2] {
    let mut v0 = v[0];
    let mut v1 = v[1];
    let mut sum = TEA_DELTA.wrapping_mul(TEA_ROUNDS);
    for _ in 0..TEA_ROUNDS {
        v1 = v1.wrapping_sub(
            (v0 << 4).wrapping_add(k[2]) ^ v0.wrapping_add(sum) ^ (v0 >> 5).wrapping_add(k[3]),
        );
        v0 = v0.wrapping_sub(
            (v1 << 4).wrapping_add(k[0]) ^ v1.wrapping_add(sum) ^ (v1 >> 5).wrapping_add(k[1]),
        );
        sum = sum.wrapping_sub(TEA_DELTA);
    }
    [v0, v1]
}

/// 按 8 字节分块执行 TEA 解密，末尾不足 8 字节的数据按 Mars 规范原样保留。
pub(super) fn tea_decrypt(data: &[u8], key: &[u32; 4]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    let (blocks, rem) = data.as_chunks::<8>();
    for block in blocks {
        let v0 = u32::from_le_bytes([block[0], block[1], block[2], block[3]]);
        let v1 = u32::from_le_bytes([block[4], block[5], block[6], block[7]]);
        let [d0, d1] = tea_decipher([v0, v1], key);
        out.extend_from_slice(&d0.to_le_bytes());
        out.extend_from_slice(&d1.to_le_bytes());
    }
    out.extend_from_slice(rem);
    out
}

/// 单块解码错误分类：致命错误（超限、取消、缺私钥）必须立即中止整文件解码，可恢复错误仅记为占位告警行。
pub(super) enum BlockDecodeError {
    Fatal(String),
    Recoverable(String),
}

/// 使用 `FlushDecompress::Sync` 流式解压 Mars raw deflate 数据，兼容不含 `BFINAL=1` 终止块的 `Z_SYNC_FLUSH` 流。
pub(super) fn decompress_raw_deflate(
    input: &[u8],
    max_bytes: usize,
    cancel_flag: Option<&AtomicBool>,
) -> Result<Vec<u8>, BlockDecodeError> {
    if input.is_empty() {
        return Ok(Vec::new());
    }
    let mut decomp = Decompress::new(false);
    // 限制初始预分配上限为 16 MiB，防止 64 MB 畸形块在解压前即申请 256 MB 连续内存
    let mut out = Vec::with_capacity(
        input
            .len()
            .saturating_mul(4)
            .clamp(1024, 16 * 1024 * 1024)
            .min(max_bytes.max(1)),
    );
    let mut scratch = vec![0u8; 32 * 1024];
    let mut in_pos = 0usize;

    loop {
        if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
            return Err(BlockDecodeError::Fatal("CANCELLED".to_string()));
        }
        let prev_in = decomp.total_in();
        let prev_out = decomp.total_out();
        let status = decomp
            .decompress(&input[in_pos..], &mut scratch, FlushDecompress::Sync)
            .map_err(|e| BlockDecodeError::Recoverable(format!("zlib inflate error: {e}")))?;
        let consumed = (decomp.total_in() - prev_in) as usize;
        let produced = (decomp.total_out() - prev_out) as usize;
        in_pos += consumed;
        if produced > 0 {
            if out.len().saturating_add(produced) > max_bytes {
                return Err(BlockDecodeError::Fatal(
                    "Decoded block exceeded maximum allowed size (256 MB)".to_string(),
                ));
            }
            out.extend_from_slice(&scratch[..produced]);
        }
        match status {
            Status::StreamEnd => break,
            Status::Ok => {
                if consumed == 0 && produced == 0 {
                    break;
                }
            }
            Status::BufError => {
                if in_pos >= input.len() && produced == 0 {
                    break;
                }
                if produced == 0 && consumed == 0 {
                    break;
                }
            }
        }
    }
    Ok(out)
}

/// 解压 Zstandard 帧；若已成功输出部分明文但尾帧未封闭（常见于异步截断块），允许宽容返回已解出数据。
pub(super) fn decompress_zstd(
    input: &[u8],
    max_bytes: usize,
    cancel_flag: Option<&AtomicBool>,
) -> Result<Vec<u8>, BlockDecodeError> {
    if input.is_empty() {
        return Ok(Vec::new());
    }
    let mut decoder = zstd::stream::read::Decoder::new(input)
        .map_err(|e| BlockDecodeError::Recoverable(format!("zstd init error: {e}")))?;
    // 限制初始预分配上限为 16 MiB，避免单帧解压峰值叠加造成 OOM
    let mut out = Vec::with_capacity(
        input
            .len()
            .saturating_mul(4)
            .clamp(1024, 16 * 1024 * 1024)
            .min(max_bytes.max(1)),
    );
    let mut buf = [0u8; 16 * 1024];
    loop {
        if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
            return Err(BlockDecodeError::Fatal("CANCELLED".to_string()));
        }
        match decoder.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if out.len().saturating_add(n) > max_bytes {
                    return Err(BlockDecodeError::Fatal(
                        "Decoded zstd block exceeded maximum allowed size (256 MB)".to_string(),
                    ));
                }
                out.extend_from_slice(&buf[..n]);
            }
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof && !out.is_empty() => break,
            Err(e) => {
                return Err(BlockDecodeError::Recoverable(format!(
                    "zstd decompress error: {e}"
                )));
            }
        }
    }
    Ok(out)
}

/// 解码 `MAGIC_COMPRESS_START1`（0x05）分块长度前缀的 raw deflate 负载；
/// `allow_truncated` 为 `true` 时保留末尾被崩溃截断的残余字节以供尽力解压挽救。
pub(super) fn decompress_chunked_raw_deflate(
    payload: &[u8],
    max_bytes: usize,
    cancel_flag: Option<&AtomicBool>,
    allow_truncated: bool,
) -> Result<Vec<u8>, BlockDecodeError> {
    let mut combined = Vec::with_capacity(payload.len());
    let mut pos = 0usize;
    while pos + 2 <= payload.len() {
        if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
            return Err(BlockDecodeError::Fatal("CANCELLED".to_string()));
        }
        let chunk_len = u16::from_le_bytes([payload[pos], payload[pos + 1]]) as usize;
        pos += 2;
        if pos + chunk_len > payload.len() {
            if allow_truncated {
                combined.extend_from_slice(&payload[pos..]);
                break;
            }
            return Err(BlockDecodeError::Recoverable(
                "Truncated chunk in MAGIC_COMPRESS_START1 block".to_string(),
            ));
        }
        combined.extend_from_slice(&payload[pos..pos + chunk_len]);
        pos += chunk_len;
    }
    decompress_raw_deflate(&combined, max_bytes, cancel_flag)
}
