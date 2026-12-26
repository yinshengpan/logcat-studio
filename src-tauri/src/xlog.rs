//! Tencent Mars Xlog 文件扫描与纯 Rust 解密/解压引擎。
//!
//! 完整对齐官方 `decode_mars_crypt_log_file.py` 协议规范，支持：
//! - 全系列 Magic Header（`0x03`–`0x0D` 及尾标记 `0x00`）
//! - `secp256k1` ECDH 密钥协商 + 16 轮 TEA 对称解密（`delta = 0x9e3779b9`）
//! - `zlib`（raw deflate，`Z_SYNC_FLUSH` 流式容错）与 `zstd` 双解压器
//! - 单文件与目录批量解密、损坏块滑窗恢复及实时进度事件推送

use flate2::{Decompress, FlushDecompress, Status};
use k256::ecdh::diffie_hellman;
use k256::{PublicKey, SecretKey};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{AppHandle, Emitter};
use zeroize::Zeroizing;

const MAX_BLOCK_COMPRESSED_BYTES: usize = 64 * 1024 * 1024;
const MAX_DECODED_BYTES_PER_FILE: usize = 256 * 1024 * 1024;
const MAX_XLOG_SOURCE_FILE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_XLOG_SCAN_DEPTH: usize = 16;
const MAX_XLOG_SCAN_FILES: usize = 5_000;
const MAX_LOG_START_LOOKAHEAD: usize = 64 * 1024;

/// 维护进行中的 Xlog 解密任务取消令牌，支持前端并发隔离与中途取消。
#[derive(Default)]
pub struct XlogJobRegistry(Mutex<HashMap<String, Arc<AtomicBool>>>);

impl XlogJobRegistry {
    fn register(&self, job_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = self.0.lock()
            && let Some(prev) = map.insert(job_id.to_string(), flag.clone())
        {
            // 同 ID 重复登记时主动取消旧令牌，防止旧任务脱管无法再被 cancel_xlog_decode 终止
            prev.store(true, Ordering::SeqCst);
        }
        flag
    }

    fn cancel(&self, job_id: &str) {
        if let Ok(map) = self.0.lock()
            && let Some(flag) = map.get(job_id)
        {
            flag.store(true, Ordering::Relaxed);
        }
    }

    fn remove(&self, job_id: &str, flag: &Arc<AtomicBool>) {
        if let Ok(mut map) = self.0.lock()
            && map
                .get(job_id)
                .is_some_and(|existing| Arc::ptr_eq(existing, flag))
        {
            map.remove(job_id);
        }
    }

    /// 取消当前所有进行中的 Xlog 解密任务（供独立 Xlog 窗口销毁时调用）。
    pub fn cancel_all(&self) {
        if let Ok(map) = self.0.lock() {
            for flag in map.values() {
                flag.store(true, Ordering::Relaxed);
            }
        }
    }
}

/// 单个文件的解码输出与块级失败计数。
#[derive(Debug, Clone)]
#[cfg(test)]
pub struct DecodedXlog {
    pub bytes: Vec<u8>,
    pub failed_blocks: usize,
}

const MAGIC_END: u8 = 0x00;
const MAGIC_NO_COMPRESS_START: u8 = 0x03;
const MAGIC_COMPRESS_START: u8 = 0x04;
const MAGIC_COMPRESS_START1: u8 = 0x05;
const MAGIC_NO_COMPRESS_START1: u8 = 0x06;
const MAGIC_COMPRESS_START2: u8 = 0x07;
const MAGIC_NO_COMPRESS_NO_CRYPT_START: u8 = 0x08;
const MAGIC_COMPRESS_NO_CRYPT_START: u8 = 0x09;
const MAGIC_SYNC_ZSTD_START: u8 = 0x0A;
const MAGIC_SYNC_NO_CRYPT_ZSTD_START: u8 = 0x0B;
const MAGIC_ASYNC_ZSTD_START: u8 = 0x0C;
const MAGIC_ASYNC_NO_CRYPT_ZSTD_START: u8 = 0x0D;

const TEA_DELTA: u32 = 0x9e37_79b9;
const TEA_ROUNDS: u32 = 16;

/// 返回指定 Magic 字节对应的头部总长度（含 1B magic + 2B seq + 2B hours + 4B len + 4B/64B pubkey）。
fn header_len_for_magic(magic: u8) -> Option<usize> {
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
fn hex_decode(input: &str) -> Result<Vec<u8>, String> {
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

fn hex_nibble(b: u8) -> Option<u8> {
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
fn ecdh_tea_key(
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
type EcdhKeyCache = Option<([u8; 64], Zeroizing<[u32; 4]>)>;

/// 基于单条目公钥缓存获取 TEA 会话密钥；若与缓存公钥一致则直接复用，避免重复 `secp256k1` 标量乘。
fn resolve_tea_key_cached(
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
fn tea_decipher(v: [u32; 2], k: &[u32; 4]) -> [u32; 2] {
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
fn tea_decrypt(data: &[u8], key: &[u32; 4]) -> Vec<u8> {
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
enum BlockDecodeError {
    Fatal(String),
    Recoverable(String),
}

/// 使用 `FlushDecompress::Sync` 流式解压 Mars raw deflate 数据，兼容不含 `BFINAL=1` 终止块的 `Z_SYNC_FLUSH` 流。
fn decompress_raw_deflate(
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
fn decompress_zstd(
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
fn decompress_chunked_raw_deflate(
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

/// 递归校验 `buf[offset..]` 是否满足连续 `count` 个合法 Mars Xlog 日志块结构。
fn is_good_log_buffer(buf: &[u8], offset: usize, count: usize) -> bool {
    if offset >= buf.len() {
        return false;
    }
    let magic = buf[offset];
    let Some(header_len) = header_len_for_magic(magic) else {
        return false;
    };
    if offset + header_len + 1 > buf.len() {
        return false;
    }
    // 校验头部时间小时字段合法性（0..=23），降低损坏区假 Magic 命中率
    let begin_hour = buf[offset + 3];
    let end_hour = buf[offset + 4];
    if begin_hour > 23 || end_hour > 23 {
        return false;
    }
    let length = u32::from_le_bytes([
        buf[offset + 5],
        buf[offset + 6],
        buf[offset + 7],
        buf[offset + 8],
    ]) as usize;
    if length == 0 || length > MAX_BLOCK_COMPRESSED_BYTES {
        return false;
    }
    let Some(end_pos) = offset
        .checked_add(header_len)
        .and_then(|p| p.checked_add(length))
    else {
        return false;
    };
    if end_pos >= buf.len() || buf[end_pos] != MAGIC_END {
        return false;
    }
    if count <= 1 {
        return true;
    }
    let next = end_pos + 1;
    if next >= buf.len() {
        return true;
    }
    is_good_log_buffer(buf, next, count - 1)
}

/// 从 `start` 起扫描下一个合法 Xlog 日志块起始偏移（优先连续 2 块确认，有界前瞻防 O(N²) 退化，支持取消）。
fn find_log_start(buf: &[u8], start: usize, cancel_flag: Option<&AtomicBool>) -> Option<usize> {
    let mut first_single: Option<usize> = None;
    for i in start..buf.len() {
        if (i - start) & 0x3FFF == 0 && cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
            return None;
        }
        if let Some(fs) = first_single
            && i.saturating_sub(fs) > MAX_LOG_START_LOOKAHEAD
        {
            return Some(fs);
        }
        if header_len_for_magic(buf[i]).is_some() && is_good_log_buffer(buf, i, 1) {
            if is_good_log_buffer(buf, i, 2) {
                return Some(i);
            }
            if first_single.is_none() {
                first_single = Some(i);
            }
        }
    }
    first_single
}

/// 向流式输出写入诊断占位行并严格执行体积上限，避免畸形输入触发错误行内存放大。
fn write_diagnostic_line<W: Write>(
    writer: &mut W,
    written_bytes: &mut usize,
    args: std::fmt::Arguments<'_>,
    max_bytes: usize,
) -> Result<(), String> {
    if *written_bytes >= max_bytes {
        return Err("Decoded file exceeded maximum allowed size (256 MB)".to_string());
    }
    let mut line = String::new();
    let _ = std::fmt::Write::write_fmt(&mut line, args);
    line.push('\n');
    let next = written_bytes.saturating_add(line.len());
    if next > max_bytes {
        return Err("Decoded file exceeded maximum allowed size (256 MB)".to_string());
    }
    writer
        .write_all(line.as_bytes())
        .map_err(|e| format!("Failed to write decoded output: {e}"))?;
    *written_bytes = next;
    Ok(())
}

/// 向内存缓冲追加诊断占位行（供单测与内存路径复用）。
#[cfg(test)]
fn push_diagnostic_line(
    out: &mut Vec<u8>,
    args: std::fmt::Arguments<'_>,
    max_bytes: usize,
) -> Result<(), String> {
    let mut written = out.len();
    write_diagnostic_line(out, &mut written, args, max_bytes)
}

/// 已通过基础合法性校验的文件尾部截断块头信息。
struct TruncatedTailHeader {
    offset: usize,
    magic: u8,
    seq: u16,
    header_len: usize,
}

/// 校验文件尾部被截断的 Xlog 块头（常见于 App 崩溃瞬间尚未写完尾标 `MAGIC_END` 的最后一块）。
/// 仅在合法小时范围、`length <= MAX_BLOCK_COMPRESSED_BYTES` 且确实越过 EOF 时命中。
fn try_parse_truncated_tail_header(buf: &[u8], offset: usize) -> Option<TruncatedTailHeader> {
    if offset >= buf.len() {
        return None;
    }
    let magic = buf[offset];
    let header_len = header_len_for_magic(magic)?;
    if offset.checked_add(header_len)? >= buf.len() {
        return None;
    }
    let begin_hour = buf[offset + 3];
    let end_hour = buf[offset + 4];
    if begin_hour > 23 || end_hour > 23 {
        return None;
    }
    let length = u32::from_le_bytes([
        buf[offset + 5],
        buf[offset + 6],
        buf[offset + 7],
        buf[offset + 8],
    ]) as usize;
    if length == 0 || length > MAX_BLOCK_COMPRESSED_BYTES {
        return None;
    }
    let end_pos = offset.checked_add(header_len)?.checked_add(length)?;
    if end_pos < buf.len() {
        return None;
    }
    let seq = u16::from_le_bytes([buf[offset + 1], buf[offset + 2]]);
    Some(TruncatedTailHeader {
        offset,
        magic,
        seq,
        header_len,
    })
}

/// 尽最大努力挽救文件尾部截断块中的可读日志正文（支持无压缩、raw deflate/zstd 与 8 字节对齐的加密块前缀）。
/// 取消、256 MB 超限与加密尾块缺私钥等致命错误会立即向上传播，仅块级损坏/解压失败返回 `Ok(None)`。
fn recover_truncated_tail_block(
    buf: &[u8],
    header: &TruncatedTailHeader,
    secret_key: Option<&SecretKey>,
    ecdh_cache: &mut EcdhKeyCache,
    remaining_budget: usize,
    cancel_flag: Option<&AtomicBool>,
) -> Result<Option<Vec<u8>>, String> {
    let payload_start = match header.offset.checked_add(header.header_len) {
        Some(p) if p < buf.len() => p,
        _ => return Ok(None),
    };
    let payload = &buf[payload_start..];
    let decode_res: Result<Vec<u8>, BlockDecodeError> = match header.magic {
        MAGIC_NO_COMPRESS_START
        | MAGIC_NO_COMPRESS_START1
        | MAGIC_NO_COMPRESS_NO_CRYPT_START
        | MAGIC_SYNC_ZSTD_START
        | MAGIC_SYNC_NO_CRYPT_ZSTD_START => {
            let capped = payload.len().min(remaining_budget);
            Ok(payload[..capped].to_vec())
        }
        MAGIC_COMPRESS_START | MAGIC_COMPRESS_NO_CRYPT_START => {
            decompress_raw_deflate(payload, remaining_budget, cancel_flag)
        }
        MAGIC_COMPRESS_START1 => {
            decompress_chunked_raw_deflate(payload, remaining_budget, cancel_flag, true)
        }
        MAGIC_ASYNC_NO_CRYPT_ZSTD_START => decompress_zstd(payload, remaining_budget, cancel_flag),
        MAGIC_COMPRESS_START2 | MAGIC_ASYNC_ZSTD_START => {
            let Some(sk) = secret_key else {
                return Err(format!(
                    "Encrypted xlog block detected (0x{:02x}). Please select an App profile with a valid private key.",
                    header.magic
                ));
            };
            let aligned_len = payload.len() & !7;
            if aligned_len == 0 {
                return Ok(None);
            }
            let tea_key = match resolve_tea_key_cached(
                sk,
                &buf[header.offset + 9..header.offset + 73],
                ecdh_cache,
            ) {
                Ok(k) => k,
                Err(_) => return Ok(None),
            };
            let decrypted = tea_decrypt(&payload[..aligned_len], &tea_key);
            if header.magic == MAGIC_COMPRESS_START2 {
                decompress_raw_deflate(&decrypted, remaining_budget, cancel_flag)
            } else {
                decompress_zstd(&decrypted, remaining_budget, cancel_flag)
            }
        }
        _ => return Ok(None),
    };
    match decode_res {
        Ok(recovered) if !recovered.is_empty() => Ok(Some(recovered)),
        Ok(_) | Err(BlockDecodeError::Recoverable(_)) => Ok(None),
        Err(BlockDecodeError::Fatal(err)) => Err(err),
    }
}

/// 解密并解压整份 Mars Xlog 二进制内容（支持取消令牌与块级成功/失败计数）。
#[cfg(test)]
pub fn decode_xlog_bytes_cancellable(
    buf: &[u8],
    secret_key: Option<&SecretKey>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<DecodedXlog, String> {
    decode_xlog_bytes_with_limit(buf, secret_key, cancel_flag, MAX_DECODED_BYTES_PER_FILE)
}

/// 解密并解压整份 Mars Xlog 二进制内容（内存模式，供单测与离线解析复用）。
#[cfg(test)]
fn decode_xlog_bytes_with_limit(
    buf: &[u8],
    secret_key: Option<&SecretKey>,
    cancel_flag: Option<&AtomicBool>,
    max_decoded_bytes: usize,
) -> Result<DecodedXlog, String> {
    let mut out = Vec::with_capacity(
        buf.len()
            .saturating_mul(2)
            .min(16 * 1024 * 1024)
            .min(max_decoded_bytes.max(1)),
    );
    let failed_blocks =
        decode_xlog_bytes_to_writer(buf, secret_key, cancel_flag, max_decoded_bytes, &mut out)?;
    Ok(DecodedXlog {
        bytes: out,
        failed_blocks,
    })
}

/// 流式解密并解压 Mars Xlog 二进制内容到任意 `Write`（避免数百 MB 中间 `Vec<u8>` 驻留内存），返回 `failed_blocks` 计数。
fn decode_xlog_bytes_to_writer<W: Write>(
    buf: &[u8],
    secret_key: Option<&SecretKey>,
    cancel_flag: Option<&AtomicBool>,
    max_decoded_bytes: usize,
    writer: &mut W,
) -> Result<usize, String> {
    if buf.is_empty() {
        return Ok(0);
    }
    let mut offset = match find_log_start(buf, 0, cancel_flag) {
        Some(off) => off,
        None => {
            if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
                return Err("CANCELLED".to_string());
            }
            // 单块崩溃截断文件可能缺少末尾 MAGIC_END，仅在起始偏移 0 匹配合法块头时尝试挽救，避免随机二进制误命中
            try_parse_truncated_tail_header(buf, 0)
                .map(|h| h.offset)
                .ok_or_else(|| "No valid Mars xlog header found in file".to_string())?
        }
    };
    let mut written_bytes = 0usize;
    let mut last_seq: u16 = 0;
    let mut decoded_blocks = 0usize;
    let mut failed_blocks = 0usize;
    let mut ecdh_cache: EcdhKeyCache = None;

    while offset < buf.len() {
        if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
            return Err("CANCELLED".to_string());
        }
        if !is_good_log_buffer(buf, offset, 1) {
            if let Some(next_start) = find_log_start(buf, offset + 1, cancel_flag) {
                write_diagnostic_line(
                    writer,
                    &mut written_bytes,
                    format_args!(
                        "[F]decode error: skipped {} corrupted byte(s) between offset {} and {}",
                        next_start - offset,
                        offset,
                        next_start
                    ),
                    max_decoded_bytes,
                )?;
                offset = next_start;
                continue;
            }
            if let Some(header) = try_parse_truncated_tail_header(buf, offset) {
                let remaining_budget = max_decoded_bytes.saturating_sub(written_bytes);
                let seq = header.seq;
                if let Some(recovered) = recover_truncated_tail_block(
                    buf,
                    &header,
                    secret_key,
                    &mut ecdh_cache,
                    remaining_budget,
                    cancel_flag,
                )? {
                    if written_bytes.saturating_add(recovered.len()) > max_decoded_bytes {
                        return Err(
                            "Decoded file exceeded maximum allowed size (256 MB)".to_string()
                        );
                    }
                    writer
                        .write_all(&recovered)
                        .map_err(|e| format!("Failed to write decoded output: {e}"))?;
                    written_bytes += recovered.len();
                    decoded_blocks += 1;
                    failed_blocks += 1;
                    write_diagnostic_line(
                        writer,
                        &mut written_bytes,
                        format_args!(
                            "[W]recovered truncated tail block seq {seq} ({} byte(s))",
                            recovered.len()
                        ),
                        max_decoded_bytes,
                    )?;
                } else {
                    failed_blocks += 1;
                    write_diagnostic_line(
                        writer,
                        &mut written_bytes,
                        format_args!(
                            "[F]decode error: truncated tail block seq {seq} could not be recovered"
                        ),
                        max_decoded_bytes,
                    )?;
                }
            }
            break;
        }

        let magic = buf[offset];
        let header_len = header_len_for_magic(magic).unwrap_or(13);
        let seq = u16::from_le_bytes([buf[offset + 1], buf[offset + 2]]);
        let length = u32::from_le_bytes([
            buf[offset + 5],
            buf[offset + 6],
            buf[offset + 7],
            buf[offset + 8],
        ]) as usize;
        let payload_start = offset + header_len;
        let payload_end = payload_start + length;
        let payload = &buf[payload_start..payload_end];

        if seq != 0 && seq != 1 && last_seq != 0 && seq != last_seq.wrapping_add(1) {
            write_diagnostic_line(
                writer,
                &mut written_bytes,
                format_args!(
                    "[F]log seq:{}-{} is missing!",
                    last_seq.wrapping_add(1),
                    seq.wrapping_sub(1)
                ),
                max_decoded_bytes,
            )?;
        }
        if seq != 0 {
            last_seq = seq;
        }

        let remaining_budget = max_decoded_bytes.saturating_sub(written_bytes);
        // 使用局部闭包隔离单块内的 `?`，确保单块公钥头损坏或解压失败仅计入 failed_blocks 并继续恢复后续块；
        // 但超限、取消与缺私钥等致命错误必须立即中止整文件解码。
        let decoded_res: Result<Vec<u8>, BlockDecodeError> = (|| match magic {
            MAGIC_NO_COMPRESS_START
            | MAGIC_NO_COMPRESS_START1
            | MAGIC_NO_COMPRESS_NO_CRYPT_START
            | MAGIC_SYNC_ZSTD_START
            | MAGIC_SYNC_NO_CRYPT_ZSTD_START => Ok(payload.to_vec()),
            MAGIC_COMPRESS_START | MAGIC_COMPRESS_NO_CRYPT_START => {
                decompress_raw_deflate(payload, remaining_budget, cancel_flag)
            }
            MAGIC_COMPRESS_START1 => {
                decompress_chunked_raw_deflate(payload, remaining_budget, cancel_flag, false)
            }
            MAGIC_ASYNC_NO_CRYPT_ZSTD_START => {
                decompress_zstd(payload, remaining_budget, cancel_flag)
            }
            MAGIC_COMPRESS_START2 => {
                let sk = secret_key.ok_or_else(|| {
                    BlockDecodeError::Fatal(
                        "Encrypted xlog block detected (0x07). Please select an App profile with a valid private key."
                            .to_string(),
                    )
                })?;
                let tea_key =
                    resolve_tea_key_cached(sk, &buf[offset + 9..offset + 73], &mut ecdh_cache)
                        .map_err(BlockDecodeError::Recoverable)?;
                let decrypted = tea_decrypt(payload, &tea_key);
                decompress_raw_deflate(&decrypted, remaining_budget, cancel_flag)
            }
            MAGIC_ASYNC_ZSTD_START => {
                let sk = secret_key.ok_or_else(|| {
                    BlockDecodeError::Fatal(
                        "Encrypted xlog block detected (0x0C). Please select an App profile with a valid private key."
                            .to_string(),
                    )
                })?;
                let tea_key =
                    resolve_tea_key_cached(sk, &buf[offset + 9..offset + 73], &mut ecdh_cache)
                        .map_err(BlockDecodeError::Recoverable)?;
                let decrypted = tea_decrypt(payload, &tea_key);
                decompress_zstd(&decrypted, remaining_budget, cancel_flag)
            }
            _ => Ok(Vec::new()),
        })();

        match decoded_res {
            Ok(bytes) => {
                if written_bytes.saturating_add(bytes.len()) > max_decoded_bytes {
                    return Err("Decoded file exceeded maximum allowed size (256 MB)".to_string());
                }
                writer
                    .write_all(&bytes)
                    .map_err(|e| format!("Failed to write decoded output: {e}"))?;
                written_bytes += bytes.len();
                decoded_blocks += 1;
            }
            Err(BlockDecodeError::Fatal(err)) => {
                return Err(err);
            }
            Err(BlockDecodeError::Recoverable(err)) => {
                failed_blocks += 1;
                write_diagnostic_line(
                    writer,
                    &mut written_bytes,
                    format_args!("[F]decode error at seq {seq}: {err}"),
                    max_decoded_bytes,
                )?;
            }
        }

        offset = payload_end + 1;
    }

    // 全部块都失败（常见于选错 App 私钥）时拒绝写出垃圾文件并明确报错
    if decoded_blocks == 0 && failed_blocks > 0 {
        return Err(
            "All log blocks failed to decode — please verify that the selected App private key matches this xlog file."
                .to_string(),
        );
    }

    Ok(failed_blocks)
}

/// 将单个 Xlog 文件流式解密写入同级临时文件后再原子替换 `dst`（出错或取消自动清理临时文件）。
fn decode_xlog_file_streaming(
    src: &Path,
    dst: &Path,
    secret_key: Option<&SecretKey>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<usize, String> {
    let raw = crate::logcat_io::read_regular_file_bounded(
        src,
        MAX_XLOG_SOURCE_FILE_BYTES,
        "Source xlog file is too large (> 256 MB)",
    )
    .map_err(|e| format!("Failed to read source file: {e}"))?;
    if let Some(parent) = dst.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create output directory: {e}"))?;
    }
    let file_name = dst
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "decoded.log".to_string());
    let seq = crate::session::next_temp_seq_pub();
    let tmp_dst = dst.with_file_name(format!(
        ".{file_name}.lc_xlog.{}.{seq}.tmp",
        std::process::id()
    ));
    let res = (|| -> Result<usize, String> {
        let file = File::create(&tmp_dst)
            .map_err(|e| format!("Failed to create decoded temp file: {e}"))?;
        let mut writer = std::io::BufWriter::with_capacity(64 * 1024, file);
        let failed = decode_xlog_bytes_to_writer(
            &raw,
            secret_key,
            cancel_flag,
            MAX_DECODED_BYTES_PER_FILE,
            &mut writer,
        )?;
        writer
            .flush()
            .map_err(|e| format!("Failed to flush decoded file: {e}"))?;
        drop(writer);
        // Windows 下杀软/索引器可能瞬态占用目标文件，短退避重试避免误报失败
        let mut last_err = None;
        for attempt in 0..3 {
            match fs::rename(&tmp_dst, dst) {
                Ok(()) => {
                    last_err = None;
                    break;
                }
                Err(e) => {
                    last_err = Some(e);
                    if attempt < 2 {
                        std::thread::sleep(std::time::Duration::from_millis(30 * (attempt + 1)));
                    }
                }
            }
        }
        if let Some(e) = last_err {
            return Err(format!("Failed to finalize decoded file: {e}"));
        }
        Ok(failed)
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp_dst);
    }
    res
}

/// 解密并解压整份 Mars Xlog 二进制内容。
#[cfg(test)]
pub fn decode_xlog_bytes(buf: &[u8], secret_key: Option<&SecretKey>) -> Result<Vec<u8>, String> {
    decode_xlog_bytes_cancellable(buf, secret_key, None).map(|d| d.bytes)
}

/// 嗅探文件内合法 Xlog 块是否包含任一需要私钥解密的加密块。
/// 同时校验块尾 `MAGIC_END` 并在初始明文同步块超过 128 KB 时向后 seek 继续探测（上限 64 个块），
/// 避免随机字节误报或“前大段明文块 + 后加密块”漏判。
fn detect_requires_key(path: &Path) -> bool {
    const SAMPLE_LEN: usize = 128 * 1024;
    const MAX_BLOCKS_TO_SCAN: usize = 64;
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let file_len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if file_len < 14 {
        return false;
    }
    let mut sample = vec![0u8; SAMPLE_LEN];
    let mut file_off: u64 = 0;
    let mut blocks_seen: usize = 0;

    while file_off < file_len && blocks_seen < MAX_BLOCKS_TO_SCAN {
        if file.seek(SeekFrom::Start(file_off)).is_err() {
            return false;
        }
        let Ok(n) = file.read(&mut sample) else {
            return false;
        };
        if n < 14 {
            return false;
        }
        let mut i = 0usize;
        let mut at_block_boundary = true;
        let mut jumped = false;
        while i < n && blocks_seen < MAX_BLOCKS_TO_SCAN {
            let magic = sample[i];
            let Some(header_len) = header_len_for_magic(magic) else {
                at_block_boundary = false;
                i += 1;
                continue;
            };
            if i + header_len + 1 > n {
                // 若当前位于合法块边界且文件后续仍够容纳完整头部与尾标记，重新以该边界为起点 seek 读取下一窗口
                let abs_pos = file_off.saturating_add(i as u64);
                if at_block_boundary
                    && i > 0
                    && abs_pos.saturating_add(header_len as u64).saturating_add(1) <= file_len
                {
                    file_off = abs_pos;
                    jumped = true;
                }
                break;
            }
            if sample[i + 3] <= 23 && sample[i + 4] <= 23 {
                let len = u32::from_le_bytes([
                    sample[i + 5],
                    sample[i + 6],
                    sample[i + 7],
                    sample[i + 8],
                ]) as usize;
                if len > 0 && len <= MAX_BLOCK_COMPRESSED_BYTES {
                    let end_pos_u64 = file_off
                        .saturating_add(i as u64)
                        .saturating_add(header_len as u64)
                        .saturating_add(len as u64);
                    if end_pos_u64 >= file_len {
                        // 文件被截断或仍在写入中：位于合法块边界且为加密魔数时仍按需要私钥处理
                        if at_block_boundary
                            && matches!(magic, MAGIC_COMPRESS_START2 | MAGIC_ASYNC_ZSTD_START)
                        {
                            return true;
                        }
                    } else {
                        let end_ok = if end_pos_u64 < file_off + n as u64 {
                            sample[(end_pos_u64 - file_off) as usize] == MAGIC_END
                        } else {
                            let mut b = [0u8; 1];
                            file.seek(SeekFrom::Start(end_pos_u64)).is_ok()
                                && file.read_exact(&mut b).is_ok()
                                && b[0] == MAGIC_END
                        };
                        if end_ok {
                            blocks_seen += 1;
                            if matches!(magic, MAGIC_COMPRESS_START2 | MAGIC_ASYNC_ZSTD_START) {
                                return true;
                            }
                            let next_off = end_pos_u64.saturating_add(1);
                            if next_off < file_off + n as u64 {
                                i = (next_off - file_off) as usize;
                                at_block_boundary = true;
                                continue;
                            }
                            file_off = next_off;
                            jumped = true;
                            break;
                        }
                    }
                }
            }
            at_block_boundary = false;
            i += 1;
        }
        if !jumped {
            break;
        }
    }
    false
}

/// 判断路径是否可能为 Mars Xlog 文件：`.xlog` 直接放行，常见非 xlog 扩展名跳过，其余嗅探头部与尾标记。
fn is_likely_xlog_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
        let lower = ext.to_ascii_lowercase();
        if lower == "xlog" {
            return true;
        }
        if matches!(
            lower.as_str(),
            "log"
                | "txt"
                | "json"
                | "logcat"
                | "zip"
                | "gz"
                | "png"
                | "jpg"
                | "jpeg"
                | "mp4"
                | "pdf"
                | "ds_store"
                | "md"
        ) {
            return false;
        }
    }
    if path
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case(".DS_Store"))
    {
        return false;
    }

    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut header = [0u8; 80];
    let Ok(n) = file.read(&mut header) else {
        return false;
    };
    if n < 14 {
        return false;
    }
    let Some(header_len) = header_len_for_magic(header[0]) else {
        return false;
    };
    if n <= header_len {
        return false;
    }
    let begin_hour = header[3];
    let end_hour = header[4];
    if begin_hour > 23 || end_hour > 23 {
        return false;
    }
    let length = u32::from_le_bytes([header[5], header[6], header[7], header[8]]) as u64;
    let Ok(file_len) = file.metadata().map(|m| m.len()) else {
        return false;
    };
    let Some(end_pos) = (header_len as u64).checked_add(length) else {
        return false;
    };
    if end_pos >= file_len {
        return false;
    }
    if file.seek(SeekFrom::Start(end_pos)).is_err() {
        return false;
    }
    let mut tail = [0u8; 1];
    file.read_exact(&mut tail).is_ok() && tail[0] == MAGIC_END
}

/// 收集目录下所有待解密的 Xlog 文件并按路径排序（不跟踪符号链接目录，带深度与文件数上限防死循环/OOM）。
fn collect_xlog_files(dir: &Path, recursive: bool) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![(dir.to_path_buf(), 0usize)];
    while let Some((cur, depth)) = stack.pop() {
        if depth > MAX_XLOG_SCAN_DEPTH || out.len() >= MAX_XLOG_SCAN_FILES {
            continue;
        }
        let Ok(rd) = fs::read_dir(&cur) else {
            continue;
        };
        for entry in rd.flatten() {
            if out.len() >= MAX_XLOG_SCAN_FILES {
                break;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let p = entry.path();
            if ft.is_dir() && !ft.is_symlink() {
                if recursive && depth < MAX_XLOG_SCAN_DEPTH {
                    stack.push((p, depth + 1));
                }
            } else if ft.is_file() && is_likely_xlog_file(&p) {
                out.push(p);
            }
        }
    }
    out.sort();
    out
}

/// 尽力规范化路径；目标文件尚未创建时规范化其父目录并拼接文件名，避免符号链接/相对路径绕过同路径校验。
fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(path) {
        return canon;
    }
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        let base = if parent.as_os_str().is_empty() {
            Path::new(".")
        } else {
            parent
        };
        if let Ok(parent_canon) = fs::canonicalize(base) {
            return parent_canon.join(name);
        }
    }
    path.to_path_buf()
}

/// 规范化路径分隔与符号链接用于同文件/同级目录比对（兼容尚未创建的目标文件）。
fn paths_equal_normalized(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    canonicalize_best_effort(a) == canonicalize_best_effort(b)
}

/// Xlog 目标扫描结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XlogScanResult {
    pub is_dir: bool,
    pub input_path: String,
    pub file_count: usize,
    pub total_bytes: u64,
    pub preview_files: Vec<String>,
    pub default_save_path: String,
    pub default_save_dir: String,
    pub suggested_subdir_name: Option<String>,
    pub requires_key: bool,
    pub is_likely_xlog: bool,
}

/// Xlog 解密进度事件载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XlogDecodeProgress {
    pub job_id: String,
    pub current: usize,
    pub total: usize,
    pub file_name: String,
}

/// 单个文件解密失败记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XlogFileError {
    pub file: String,
    pub error: String,
}

/// Xlog 解密完成汇总结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XlogDecodeResult {
    pub total: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub warning_blocks: usize,
    pub cancelled: bool,
    pub output_path: String,
    pub output_files: Vec<String>,
    pub errors: Vec<XlogFileError>,
    pub elapsed_ms: u64,
}

/// 请求取消正在进行的指定 Xlog 解密任务。
#[tauri::command]
pub fn cancel_xlog_decode(state: tauri::State<'_, XlogJobRegistry>, job_id: String) {
    state.cancel(job_id.trim());
}

/// 扫描用户选择的 Xlog 文件或目录，返回文件数、总大小、是否需私钥及默认保存位置建议。
#[tauri::command]
pub async fn scan_xlog_target(path: String, recursive: bool) -> Result<XlogScanResult, String> {
    tokio::task::spawn_blocking(move || {
        let p = PathBuf::from(path.trim());
        if !p.exists() {
            return Err("Selected path does not exist".to_string());
        }
        if p.is_file() {
            let meta =
                fs::metadata(&p).map_err(|e| format!("Failed to read file metadata: {e}"))?;
            let parent = p.parent().unwrap_or_else(|| Path::new("."));
            let file_name = p
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "decoded.xlog".to_string());
            let default_save = parent.join(format!("{file_name}.log"));
            let likely = is_likely_xlog_file(&p);
            let requires_key = likely && detect_requires_key(&p);
            Ok(XlogScanResult {
                is_dir: false,
                input_path: p.to_string_lossy().to_string(),
                file_count: 1,
                total_bytes: meta.len(),
                preview_files: vec![file_name],
                default_save_path: default_save.to_string_lossy().to_string(),
                default_save_dir: parent.to_string_lossy().to_string(),
                suggested_subdir_name: None,
                requires_key,
                is_likely_xlog: likely,
            })
        } else {
            let files = collect_xlog_files(&p, recursive);
            let total_bytes: u64 = files
                .iter()
                .filter_map(|f| fs::metadata(f).ok().map(|m| m.len()))
                .sum();
            let preview_files: Vec<String> = files
                .iter()
                .take(8)
                .map(|f| {
                    f.strip_prefix(&p)
                        .unwrap_or(f)
                        .to_string_lossy()
                        .to_string()
                })
                .collect();
            let requires_key = files.iter().take(5).any(|f| detect_requires_key(f));
            let parent = p.parent().unwrap_or(&p);
            let dir_name = p
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "xlog".to_string());
            let subdir = format!("{dir_name}_decoded");
            let default_save_path = parent.join(&subdir);
            Ok(XlogScanResult {
                is_dir: true,
                input_path: p.to_string_lossy().to_string(),
                file_count: files.len(),
                total_bytes,
                preview_files,
                default_save_path: default_save_path.to_string_lossy().to_string(),
                default_save_dir: parent.to_string_lossy().to_string(),
                suggested_subdir_name: Some(subdir),
                requires_key,
                is_likely_xlog: !files.is_empty(),
            })
        }
    })
    .await
    .map_err(|e| format!("Scan task failed: {e}"))?
}

/// 解密单个 Xlog 文件或批量解密目录下的全部 Xlog 文件（支持中途取消与块级告警统计）。
///
/// 优先使用 `profile_id` 直接从后端受保护凭据库读取私钥（明文不经 WebView 回传）；
/// 同时保留 `private_key_hex` 可选参数以兼容单次直传场景。
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn decode_xlog_files(
    app: AppHandle,
    state: tauri::State<'_, XlogJobRegistry>,
    job_id: String,
    input_path: String,
    output_path: String,
    profile_id: Option<String>,
    private_key_hex: Option<String>,
    recursive: bool,
) -> Result<XlogDecodeResult, String> {
    let resolved_key_hex = if let Some(pid) = profile_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    {
        let app_for_vault = app.clone();
        Some(
            tokio::task::spawn_blocking(move || {
                crate::xlog_vault::load_profile_secret_by_id(&app_for_vault, &pid)
            })
            .await
            .map_err(|e| format!("Failed to load Xlog profile secret: {e}"))??,
        )
    } else {
        private_key_hex.map(Zeroizing::new)
    };
    let secret_key = match resolved_key_hex.as_ref().map(|s| s.trim()) {
        Some("") => return Err("Private key cannot be empty when selected".to_string()),
        Some(hex) => Some(parse_private_key(hex)?),
        None => None,
    };
    // 解析为 SecretKey 后立即释放并擦零十六进制私钥字符串，缩短敏感数据驻留窗口
    drop(resolved_key_hex);

    let clean_job_id = job_id.trim().to_string();
    let cancel_flag = state.register(&clean_job_id);
    let cancel_flag_bg = Arc::clone(&cancel_flag);
    let progress_job_id = clean_job_id.clone();

    /// 确保即使 Future 被取消或提前返回也能可靠清理对应取消令牌（仅当注册表仍指向本令牌）。
    struct JobCleanupGuard<'a> {
        registry: &'a XlogJobRegistry,
        job_id: String,
        flag: Arc<AtomicBool>,
    }
    impl Drop for JobCleanupGuard<'_> {
        fn drop(&mut self) {
            self.registry.remove(&self.job_id, &self.flag);
        }
    }
    let _job_guard = JobCleanupGuard {
        registry: &state,
        job_id: clean_job_id.clone(),
        flag: Arc::clone(&cancel_flag),
    };

    let join_res = tokio::task::spawn_blocking(move || {
        let start = Instant::now();
        let src = PathBuf::from(input_path.trim());
        let dst = PathBuf::from(output_path.trim());
        if !src.exists() {
            return Err("Source path does not exist".to_string());
        }

        if src.is_file() {
            let valid_ext = dst
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("log") || e.eq_ignore_ascii_case("txt"));
            if !valid_ext {
                return Err("Output file path must end with .log or .txt".to_string());
            }
            if paths_equal_normalized(&src, &dst) {
                return Err("Output file path cannot be the same as source file".to_string());
            }
            let file_name = src
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            let _ = app.emit(
                "xlog-decode-progress",
                XlogDecodeProgress {
                    job_id: progress_job_id,
                    current: 1,
                    total: 1,
                    file_name,
                },
            );
            let warning_blocks_single = match decode_xlog_file_streaming(
                &src,
                &dst,
                secret_key.as_ref(),
                Some(&cancel_flag_bg),
            ) {
                Ok(warns) => warns,
                Err(e) if e == "CANCELLED" => {
                    return Ok(XlogDecodeResult {
                        total: 1,
                        succeeded: 0,
                        failed: 0,
                        warning_blocks: 0,
                        cancelled: true,
                        output_path: dst.to_string_lossy().to_string(),
                        output_files: Vec::new(),
                        errors: Vec::new(),
                        elapsed_ms: start.elapsed().as_millis() as u64,
                    });
                }
                Err(e) => return Err(e),
            };
            let dst_str = dst.to_string_lossy().to_string();
            return Ok(XlogDecodeResult {
                total: 1,
                succeeded: 1,
                failed: 0,
                warning_blocks: warning_blocks_single,
                cancelled: false,
                output_path: dst_str.clone(),
                output_files: vec![dst_str],
                errors: Vec::new(),
                elapsed_ms: start.elapsed().as_millis() as u64,
            });
        }

        let files = collect_xlog_files(&src, recursive);
        if files.is_empty() {
            return Err("No xlog files found in selected directory".to_string());
        }

        // 若用户选择的是源目录的父目录（同级位置），自动创建 `<源目录名>_decoded` 子目录以免散落污染
        let base_out = if let Some(parent) = src.parent()
            && paths_equal_normalized(&dst, parent)
        {
            let dir_name = src
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "xlog".to_string());
            dst.join(format!("{dir_name}_decoded"))
        } else {
            dst
        };
        fs::create_dir_all(&base_out)
            .map_err(|e| format!("Failed to create output directory: {e}"))?;

        let total = files.len();
        let mut succeeded = 0usize;
        let mut failed = 0usize;
        let mut warning_blocks = 0usize;
        let mut cancelled = false;
        let mut output_files = Vec::new();
        let mut errors = Vec::new();

        for (idx, file_path) in files.iter().enumerate() {
            if cancel_flag_bg.load(Ordering::Relaxed) {
                cancelled = true;
                break;
            }
            let rel = file_path.strip_prefix(&src).unwrap_or(file_path);
            let rel_str = rel.to_string_lossy().to_string();
            let _ = app.emit(
                "xlog-decode-progress",
                XlogDecodeProgress {
                    job_id: progress_job_id.clone(),
                    current: idx + 1,
                    total,
                    file_name: rel_str.clone(),
                },
            );

            let out_name = format!(
                "{}.log",
                file_path
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_else(|| "decoded.xlog".to_string())
            );
            let out_file = if let Some(rel_parent) = rel.parent() {
                base_out.join(rel_parent).join(out_name)
            } else {
                base_out.join(out_name)
            };

            let res = (|| -> Result<(String, usize), String> {
                let warns = decode_xlog_file_streaming(
                    file_path,
                    &out_file,
                    secret_key.as_ref(),
                    Some(&cancel_flag_bg),
                )?;
                Ok((out_file.to_string_lossy().to_string(), warns))
            })();

            match res {
                Ok((path_str, warns)) => {
                    succeeded += 1;
                    warning_blocks += warns;
                    output_files.push(path_str);
                }
                Err(err) if err == "CANCELLED" => {
                    cancelled = true;
                    break;
                }
                Err(err) => {
                    failed += 1;
                    errors.push(XlogFileError {
                        file: rel_str,
                        error: err,
                    });
                }
            }
        }

        Ok(XlogDecodeResult {
            total,
            succeeded,
            failed,
            warning_blocks,
            cancelled,
            output_path: base_out.to_string_lossy().to_string(),
            output_files,
            errors,
            elapsed_ms: start.elapsed().as_millis() as u64,
        })
    })
    .await;

    join_res.map_err(|e| format!("Decode task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compress, Compression, FlushCompress};
    use k256::elliptic_curve::sec1::ToEncodedPoint;

    fn tea_encipher(v: [u32; 2], k: &[u32; 4]) -> [u32; 2] {
        let mut v0 = v[0];
        let mut v1 = v[1];
        let mut sum: u32 = 0;
        for _ in 0..TEA_ROUNDS {
            sum = sum.wrapping_add(TEA_DELTA);
            v0 = v0.wrapping_add(
                (v1 << 4).wrapping_add(k[0]) ^ v1.wrapping_add(sum) ^ (v1 >> 5).wrapping_add(k[1]),
            );
            v1 = v1.wrapping_add(
                (v0 << 4).wrapping_add(k[2]) ^ v0.wrapping_add(sum) ^ (v0 >> 5).wrapping_add(k[3]),
            );
        }
        [v0, v1]
    }

    fn tea_encrypt(data: &[u8], key: &[u32; 4]) -> Vec<u8> {
        let mut out = Vec::with_capacity(data.len());
        let (blocks, rem) = data.as_chunks::<8>();
        for block in blocks {
            let v0 = u32::from_le_bytes([block[0], block[1], block[2], block[3]]);
            let v1 = u32::from_le_bytes([block[4], block[5], block[6], block[7]]);
            let [e0, e1] = tea_encipher([v0, v1], key);
            out.extend_from_slice(&e0.to_le_bytes());
            out.extend_from_slice(&e1.to_le_bytes());
        }
        out.extend_from_slice(rem);
        out
    }

    fn raw_deflate_sync(data: &[u8]) -> Vec<u8> {
        let mut comp = Compress::new(Compression::default(), false);
        let mut out = vec![0u8; data.len() + 128];
        let _ = comp.compress(data, &mut out, FlushCompress::Sync).unwrap();
        out.truncate(comp.total_out() as usize);
        out
    }

    fn wrap_block(magic: u8, seq: u16, pubkey_64: &[u8; 64], payload: &[u8]) -> Vec<u8> {
        let mut block = Vec::with_capacity(73 + payload.len() + 1);
        block.push(magic);
        block.extend_from_slice(&seq.to_le_bytes());
        block.push(12);
        block.push(12);
        block.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        block.extend_from_slice(pubkey_64);
        block.extend_from_slice(payload);
        block.push(MAGIC_END);
        block
    }

    fn key_from_scalar_bytes(bytes: [u8; 32]) -> (SecretKey, [u8; 64]) {
        let sk = SecretKey::from_slice(&bytes).unwrap();
        let encoded = sk.public_key().to_encoded_point(false);
        let mut pub64 = [0u8; 64];
        pub64.copy_from_slice(&encoded.as_bytes()[1..65]);
        (sk, pub64)
    }

    #[test]
    fn test_tea_roundtrip_with_remainder() {
        let key = [0x1122_3344, 0x5566_7788, 0x99aa_bbcc, 0xddee_ff00];
        let plain = b"Hello Mars Xlog TEA cipher!";
        let enc = tea_encrypt(plain, &key);
        assert_ne!(enc, plain);
        assert_eq!(tea_decrypt(&enc, &key), plain);
    }

    #[test]
    fn test_ecdh_tea_zlib_0x07_roundtrip() {
        let (server_sk, _server_pub) = key_from_scalar_bytes([1u8; 32]);
        let (client_sk, client_pub64) = key_from_scalar_bytes([2u8; 32]);

        let server_pub_point = server_sk.public_key();
        let shared = diffie_hellman(client_sk.to_nonzero_scalar(), server_pub_point.as_affine());
        let raw = shared.raw_secret_bytes();
        let tea_key = [
            u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]),
            u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]),
            u32::from_le_bytes([raw[8], raw[9], raw[10], raw[11]]),
            u32::from_le_bytes([raw[12], raw[13], raw[14], raw[15]]),
        ];

        let plain = b"[I][2026-12-19 12:00:00.000][Main] Encrypted zlib log line\n";
        let compressed = raw_deflate_sync(plain);
        let encrypted = tea_encrypt(&compressed, &tea_key);
        let file_bytes = wrap_block(MAGIC_COMPRESS_START2, 1, &client_pub64, &encrypted);

        let decoded = decode_xlog_bytes(&file_bytes, Some(&server_sk)).unwrap();
        assert_eq!(decoded, plain);

        // 缺少私钥时必须返回清晰错误
        assert!(decode_xlog_bytes(&file_bytes, None).is_err());
    }

    #[test]
    fn test_ecdh_tea_zstd_0x0c_roundtrip() {
        let (server_sk, _server_pub) = key_from_scalar_bytes([3u8; 32]);
        let (client_sk, client_pub64) = key_from_scalar_bytes([4u8; 32]);

        let shared = diffie_hellman(
            client_sk.to_nonzero_scalar(),
            server_sk.public_key().as_affine(),
        );
        let raw = shared.raw_secret_bytes();
        let tea_key = [
            u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]),
            u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]),
            u32::from_le_bytes([raw[8], raw[9], raw[10], raw[11]]),
            u32::from_le_bytes([raw[12], raw[13], raw[14], raw[15]]),
        ];

        let plain = b"[E][2026-12-19 12:01:00.000][Net] Encrypted zstd log line!\n";
        let compressed = zstd::stream::encode_all(&plain[..], 3).unwrap();
        let encrypted = tea_encrypt(&compressed, &tea_key);
        let file_bytes = wrap_block(MAGIC_ASYNC_ZSTD_START, 1, &client_pub64, &encrypted);

        let decoded = decode_xlog_bytes(&file_bytes, Some(&server_sk)).unwrap();
        assert_eq!(decoded, plain);
    }

    #[test]
    fn test_unencrypted_variants_and_garbage_recovery() {
        let zero_pub = [0u8; 64];
        let p1 = b"sync plain\n";
        let p2 = b"nocrypt zlib line\n";
        let p3 = b"nocrypt zstd line\n";

        let mut buf = b"GARBAGE_PREFIX".to_vec();
        buf.extend_from_slice(&wrap_block(MAGIC_NO_COMPRESS_START1, 1, &zero_pub, p1));
        buf.extend_from_slice(&wrap_block(
            MAGIC_COMPRESS_NO_CRYPT_START,
            2,
            &zero_pub,
            &raw_deflate_sync(p2),
        ));
        buf.extend_from_slice(&wrap_block(
            MAGIC_ASYNC_NO_CRYPT_ZSTD_START,
            3,
            &zero_pub,
            &zstd::stream::encode_all(&p3[..], 1).unwrap(),
        ));

        let decoded = decode_xlog_bytes(&buf, None).unwrap();
        let text = String::from_utf8_lossy(&decoded);
        assert!(text.contains("sync plain\n"));
        assert!(text.contains("nocrypt zlib line\n"));
        assert!(text.contains("nocrypt zstd line\n"));
    }

    #[test]
    fn test_collect_xlog_files_filters_properly() {
        let root =
            std::env::temp_dir().join(format!("logcat_studio_xlog_scan_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let sub = root.join("sub");
        fs::create_dir_all(&sub).unwrap();

        let valid_block = wrap_block(MAGIC_NO_COMPRESS_START1, 1, &[0u8; 64], b"ok\n");
        let f_xlog = root.join("app.xlog");
        let f_custom = sub.join("app.bin");
        let f_plain = root.join("plain.log");
        fs::write(&f_xlog, &valid_block).unwrap();
        fs::write(&f_custom, &valid_block).unwrap();
        fs::write(&f_plain, b"already plain").unwrap();

        assert_eq!(collect_xlog_files(&root, false), vec![f_xlog.clone()]);
        assert_eq!(collect_xlog_files(&root, true), vec![f_xlog, f_custom]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_parse_private_key_validation() {
        assert!(parse_private_key("").is_err());
        assert!(parse_private_key("abcd").is_err());
        assert!(parse_private_key(&"g".repeat(64)).is_err());
        assert!(parse_private_key(&"0".repeat(64)).is_err()); // zero scalar invalid on secp256k1
        assert!(parse_private_key(&"1".repeat(64)).is_ok());
    }

    #[test]
    fn test_wrong_private_key_fails_instead_of_false_success() {
        let (server_sk, _) = key_from_scalar_bytes([5u8; 32]);
        let (wrong_sk, _) = key_from_scalar_bytes([6u8; 32]);
        let (client_sk, client_pub64) = key_from_scalar_bytes([7u8; 32]);

        let shared = diffie_hellman(
            client_sk.to_nonzero_scalar(),
            server_sk.public_key().as_affine(),
        );
        let raw = shared.raw_secret_bytes();
        let tea_key = [
            u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]),
            u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]),
            u32::from_le_bytes([raw[8], raw[9], raw[10], raw[11]]),
            u32::from_le_bytes([raw[12], raw[13], raw[14], raw[15]]),
        ];
        let plain = b"[I][2026-12-19 +8.0 12:00:00.000][1, 2][Tag] secret\n";

        let enc_zlib = wrap_block(
            MAGIC_COMPRESS_START2,
            1,
            &client_pub64,
            &tea_encrypt(&raw_deflate_sync(plain), &tea_key),
        );
        assert!(decode_xlog_bytes(&enc_zlib, Some(&wrong_sk)).is_err());

        let enc_zstd = wrap_block(
            MAGIC_ASYNC_ZSTD_START,
            1,
            &client_pub64,
            &tea_encrypt(&zstd::stream::encode_all(&plain[..], 3).unwrap(), &tea_key),
        );
        assert!(decode_xlog_bytes(&enc_zstd, Some(&wrong_sk)).is_err());
    }

    #[test]
    fn test_invalid_hour_rejected_and_detect_requires_key_and_cancel() {
        let mut bad_hour = wrap_block(MAGIC_NO_COMPRESS_START1, 1, &[0u8; 64], b"ok\n");
        bad_hour[3] = 24;
        assert!(!is_good_log_buffer(&bad_hour, 0, 1));

        let root =
            std::env::temp_dir().join(format!("logcat_studio_xlog_reqkey_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let f_enc = root.join("enc.xlog");
        let f_plain = root.join("plain.xlog");
        let f_zstd_enc = root.join("enc_zstd.xlog");
        fs::write(
            &f_enc,
            wrap_block(MAGIC_COMPRESS_START2, 1, &[0u8; 64], b"12345678"),
        )
        .unwrap();
        fs::write(
            &f_zstd_enc,
            wrap_block(MAGIC_ASYNC_ZSTD_START, 1, &[0u8; 64], b"12345678"),
        )
        .unwrap();
        fs::write(
            &f_plain,
            wrap_block(MAGIC_NO_COMPRESS_START1, 1, &[0u8; 64], b"ok\n"),
        )
        .unwrap();
        assert!(detect_requires_key(&f_enc));
        assert!(detect_requires_key(&f_zstd_enc));
        assert!(!detect_requires_key(&f_plain));
        let _ = fs::remove_dir_all(&root);

        let valid = wrap_block(MAGIC_NO_COMPRESS_START1, 1, &[0u8; 64], b"ok\n");
        let cancelled = AtomicBool::new(true);
        assert_eq!(
            decode_xlog_bytes_cancellable(&valid, None, Some(&cancelled)).unwrap_err(),
            "CANCELLED"
        );
    }

    /// 回归测试：`collect_xlog_files` 遇到指向父目录的符号链接时不得死循环。
    #[cfg(unix)]
    #[test]
    fn test_collect_xlog_files_ignores_symlink_cycles() {
        let root =
            std::env::temp_dir().join(format!("logcat_studio_xlog_cycle_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let sub = root.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let _ = std::os::unix::fs::symlink(&root, sub.join("loop"));
        let files = collect_xlog_files(&root, true);
        let _ = fs::remove_dir_all(&root);
        assert!(files.is_empty());
    }

    #[test]
    fn test_push_diagnostic_line_enforces_max_bytes() {
        let mut out = Vec::new();
        assert!(push_diagnostic_line(&mut out, format_args!("hello"), 16).is_ok());
        assert_eq!(out.len(), 6);
        assert!(push_diagnostic_line(&mut out, format_args!("123456789012"), 16).is_err());
        assert_eq!(out.len(), 6);
        assert!(push_diagnostic_line(&mut out, format_args!("123456789"), 16).is_ok());
        assert_eq!(out.len(), 16);
        assert!(push_diagnostic_line(&mut out, format_args!("x"), 16).is_err());
        assert_eq!(out.len(), 16);
    }

    /// 回归测试：单个加密块公钥头损坏时应记录 failed_blocks 并继续恢复后续正常日志块；无私钥仍早退报错。
    #[test]
    fn test_corrupt_ecdh_pubkey_recovers_subsequent_block() {
        let server_sk = SecretKey::from_slice(&[7u8; 32]).unwrap();
        let bad_pub64 = [0xFFu8; 64]; // 非法 secp256k1 点
        let mut stream = wrap_block(MAGIC_COMPRESS_START2, 1, &bad_pub64, b"12345678");
        stream.extend_from_slice(&wrap_block(
            MAGIC_NO_COMPRESS_START1,
            2,
            &[0u8; 64],
            b"recovered line\n",
        ));

        // 无私钥时遇到加密块仍需明确报错早退
        let err = decode_xlog_bytes(&stream, None).unwrap_err();
        assert!(err.contains("private key"));

        // 有私钥时第 1 块容错计入 failed_blocks，第 2 块正常恢复
        let decoded = decode_xlog_bytes_cancellable(&stream, Some(&server_sk), None).unwrap();
        assert_eq!(decoded.failed_blocks, 1);
        let text = String::from_utf8_lossy(&decoded.bytes);
        assert!(text.contains("decode error at seq 1"));
        assert!(text.contains("recovered line"));
    }

    /// 回归测试：混合“前明文同步块 + 后加密异步块”的 `.xlog` 必须判定为需要私钥。
    #[test]
    fn test_detect_requires_key_handles_mixed_plain_and_encrypted_blocks() {
        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_xlog_mixed_{}.xlog",
            std::process::id()
        ));
        let mut mixed = wrap_block(MAGIC_NO_COMPRESS_START1, 1, &[0u8; 64], b"plain header\n");
        mixed.extend_from_slice(&wrap_block(
            MAGIC_COMPRESS_START2,
            2,
            &[0u8; 64],
            b"12345678",
        ));
        fs::write(&tmp, &mixed).unwrap();
        assert!(detect_requires_key(&tmp));

        let plain_only = wrap_block(MAGIC_NO_COMPRESS_START1, 1, &[0u8; 64], b"plain only\n");
        fs::write(&tmp, &plain_only).unwrap();
        assert!(!detect_requires_key(&tmp));
        let _ = fs::remove_file(&tmp);
    }

    #[test]
    fn test_registry_remove_checks_token_identity() {
        let reg = XlogJobRegistry::default();
        let old_flag = reg.register("job-1");
        assert!(!old_flag.load(Ordering::Relaxed));
        let new_flag = reg.register("job-1");
        // 覆盖登记同 ID 时旧令牌应被自动取消，避免旧任务脱管；且旧任务释放 remove 不得误删新令牌
        assert!(old_flag.load(Ordering::Relaxed));
        assert!(!new_flag.load(Ordering::Relaxed));
        reg.remove("job-1", &old_flag);
        reg.cancel("job-1");
        assert!(new_flag.load(Ordering::Relaxed));
        reg.remove("job-1", &new_flag);
    }

    #[test]
    fn test_detect_requires_key_after_large_plain_block() {
        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_xlog_large_plain_{}.xlog",
            std::process::id()
        ));
        let big_plain = vec![b'A'; 140 * 1024];
        let mut mixed = wrap_block(MAGIC_NO_COMPRESS_START1, 1, &[0u8; 64], &big_plain);
        mixed.extend_from_slice(&wrap_block(
            MAGIC_COMPRESS_START2,
            2,
            &[0u8; 64],
            b"12345678",
        ));
        fs::write(&tmp, &mixed).unwrap();
        assert!(detect_requires_key(&tmp));

        // 截断的加密块（缺失末尾 MAGIC_END）仍应判定为需要私钥
        let mut truncated = wrap_block(MAGIC_COMPRESS_START2, 1, &[0u8; 64], b"12345678");
        truncated.pop();
        fs::write(&tmp, &truncated).unwrap();
        assert!(detect_requires_key(&tmp));

        // 73B 加密块头恰好跨越 128 KB 窗口边界时仍必须判定为需要私钥
        let plain_header_len = 73usize;
        let payload_len = (128 * 1024 - 30) - plain_header_len - 1;
        let mut boundary = wrap_block(
            MAGIC_NO_COMPRESS_START1,
            1,
            &[0u8; 64],
            &vec![b'B'; payload_len],
        );
        boundary.extend_from_slice(&wrap_block(
            MAGIC_COMPRESS_START2,
            2,
            &[0u8; 64],
            b"12345678",
        ));
        fs::write(&tmp, &boundary).unwrap();
        assert!(detect_requires_key(&tmp));

        let _ = fs::remove_file(&tmp);
    }

    #[test]
    fn test_decompress_bomb_aborts_file_decode_and_respects_cancel() {
        // 1 个正常小块 + 1 个超出上限的 raw-deflate 块：必须立即返回 Err 而非降级为占位行继续解码
        let mut bomb_file = wrap_block(MAGIC_NO_COMPRESS_START1, 1, &[0u8; 64], b"hello ok\n");
        let compressed_bomb = raw_deflate_sync(&vec![b'Z'; 4096]);
        bomb_file.extend_from_slice(&wrap_block(
            MAGIC_COMPRESS_NO_CRYPT_START,
            2,
            &[0u8; 64],
            &compressed_bomb,
        ));
        let err = decode_xlog_bytes_with_limit(&bomb_file, None, None, 1024).unwrap_err();
        assert!(
            err.contains("exceeded maximum allowed size"),
            "unexpected err: {err}"
        );

        // 取消标志在解压循环入口生效
        let cancelled = AtomicBool::new(true);
        let err_c = match decompress_raw_deflate(&compressed_bomb, 1024 * 1024, Some(&cancelled)) {
            Ok(_) => panic!("expected CANCELLED error"),
            Err(BlockDecodeError::Fatal(msg)) => msg,
            Err(BlockDecodeError::Recoverable(msg)) => panic!("expected Fatal, got {msg}"),
        };
        assert_eq!(err_c, "CANCELLED");

        let zstd_payload = zstd::bulk::compress(&vec![b'Z'; 4096], 1).unwrap();
        let err_z = match decompress_zstd(&zstd_payload, 1024 * 1024, Some(&cancelled)) {
            Ok(_) => panic!("expected CANCELLED error"),
            Err(BlockDecodeError::Fatal(msg)) => msg,
            Err(BlockDecodeError::Recoverable(msg)) => panic!("expected Fatal, got {msg}"),
        };
        assert_eq!(err_z, "CANCELLED");
    }

    #[test]
    fn test_recovers_truncated_crash_tail_block() {
        let mut trunc_plain = wrap_block(
            MAGIC_NO_COMPRESS_START1,
            7,
            &[0u8; 64],
            b"FATAL EXCEPTION: main\n",
        );
        trunc_plain.pop(); // 模拟崩溃截断丢失末尾 MAGIC_END
        let decoded = decode_xlog_bytes_cancellable(&trunc_plain, None, None).unwrap();
        let text = String::from_utf8_lossy(&decoded.bytes);
        assert!(text.contains("FATAL EXCEPTION: main"));
        assert!(text.contains("[W]recovered truncated tail block seq 7"));
        assert_eq!(decoded.failed_blocks, 1);

        let compressed = raw_deflate_sync(b"ANR in com.demo.app\n");
        let mut trunc_comp = wrap_block(MAGIC_COMPRESS_NO_CRYPT_START, 8, &[0u8; 64], &compressed);
        trunc_comp.pop();
        let decoded_c = decode_xlog_bytes_cancellable(&trunc_comp, None, None).unwrap();
        let text_c = String::from_utf8_lossy(&decoded_c.bytes);
        assert!(text_c.contains("ANR in com.demo.app"));
        assert_eq!(decoded_c.failed_blocks, 1);

        // 加密截断尾块缺私钥时必须报错，不能静默降级为 Recoverable
        let mut trunc_enc = wrap_block(MAGIC_COMPRESS_START2, 9, &[0u8; 64], b"12345678");
        trunc_enc.pop();
        let err = decode_xlog_bytes_cancellable(&trunc_enc, None, None).unwrap_err();
        assert!(err.contains("private key"), "unexpected err: {err}");

        // 声明长度超过 MAX_BLOCK_COMPRESSED_BYTES 的伪造尾块必须被拒绝
        let mut huge_len = wrap_block(MAGIC_NO_COMPRESS_START1, 10, &[0u8; 64], b"x");
        let huge = (MAX_BLOCK_COMPRESSED_BYTES as u32 + 1).to_le_bytes();
        huge_len[5..9].copy_from_slice(&huge);
        assert!(try_parse_truncated_tail_header(&huge_len, 0).is_none());
    }

    #[test]
    fn test_ecdh_cache_handles_repeated_and_rotated_pubkeys() {
        let server_sk = SecretKey::from_slice(&[0x11; 32]).unwrap();
        let client1_sk = SecretKey::from_slice(&[0x22; 32]).unwrap();
        let client2_sk = SecretKey::from_slice(&[0x33; 32]).unwrap();
        let pub1 = client1_sk.public_key().to_encoded_point(false);
        let pub2 = client2_sk.public_key().to_encoded_point(false);
        let pub1_64: &[u8; 64] = pub1.as_bytes()[1..65].try_into().unwrap();
        let pub2_64: &[u8; 64] = pub2.as_bytes()[1..65].try_into().unwrap();

        let mut cache: EcdhKeyCache = None;
        let k1a = resolve_tea_key_cached(&server_sk, pub1_64, &mut cache).unwrap();
        let k1b = resolve_tea_key_cached(&server_sk, pub1_64, &mut cache).unwrap();
        let k2 = resolve_tea_key_cached(&server_sk, pub2_64, &mut cache).unwrap();
        assert_eq!(&*k1a, &*k1b);
        assert_ne!(&*k1a, &*k2);

        let p1 = tea_encrypt(&raw_deflate_sync(b"block1\n"), &k1a);
        let p2 = tea_encrypt(&raw_deflate_sync(b"block2\n"), &k1b);
        let p3 = tea_encrypt(&raw_deflate_sync(b"block3\n"), &k2);
        let mut combined = wrap_block(MAGIC_COMPRESS_START2, 1, pub1_64, &p1);
        combined.extend_from_slice(&wrap_block(MAGIC_COMPRESS_START2, 2, pub1_64, &p2));
        combined.extend_from_slice(&wrap_block(MAGIC_COMPRESS_START2, 3, pub2_64, &p3));

        let mut out = Vec::new();
        let failed = decode_xlog_bytes_to_writer(
            &combined,
            Some(&server_sk),
            None,
            MAX_DECODED_BYTES_PER_FILE,
            &mut out,
        )
        .unwrap();
        assert_eq!(failed, 0);
        assert_eq!(String::from_utf8_lossy(&out), "block1\nblock2\nblock3\n");
    }

    #[test]
    fn test_recovers_truncated_chunked_start1_and_matches_nonexistent_dest_path() {
        let compressed = raw_deflate_sync(b"chunked crash line\n");
        let mut chunked_payload = Vec::new();
        let mid = compressed.len() / 2;
        chunked_payload.extend_from_slice(&(mid as u16).to_le_bytes());
        chunked_payload.extend_from_slice(&compressed[..mid]);
        // 故意宣称更大分块长度以模拟末尾分块被截断
        chunked_payload.extend_from_slice(&((compressed.len() - mid + 16) as u16).to_le_bytes());
        chunked_payload.extend_from_slice(&compressed[mid..]);
        // MAGIC_COMPRESS_START1 使用 13 字节头（无 64 字节公钥段）
        let mut stream = Vec::with_capacity(13 + chunked_payload.len());
        stream.push(MAGIC_COMPRESS_START1);
        stream.extend_from_slice(&5u16.to_le_bytes());
        stream.push(12);
        stream.push(12);
        stream.extend_from_slice(&(chunked_payload.len() as u32).to_le_bytes());
        stream.extend_from_slice(&[0u8; 4]);
        stream.extend_from_slice(&chunked_payload);
        // 不附加 MAGIC_END，模拟末尾分块被截断
        let decoded = decode_xlog_bytes_cancellable(&stream, None, None).unwrap();
        assert!(String::from_utf8_lossy(&decoded.bytes).contains("chunked crash line"));

        let base =
            std::env::temp_dir().join(format!("logcat_studio_xlog_path_eq_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let src = base.join("a.xlog");
        fs::write(&src, b"stub").unwrap();
        let same_via_dot = base.join(".").join("a.xlog");
        assert!(paths_equal_normalized(&src, &same_via_dot));
        let nonexistent_dst = base.join("out.log");
        assert!(!paths_equal_normalized(&src, &nonexistent_dst));
        let _ = fs::remove_dir_all(&base);
    }
}
