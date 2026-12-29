//! Mars Xlog 块解码、损坏尾块恢复与流式解密输出。

use super::crypto::*;
use super::*;

/// 递归校验 `buf[offset..]` 是否满足连续 `count` 个合法 Mars Xlog 日志块结构。
pub(super) fn is_good_log_buffer(buf: &[u8], offset: usize, count: usize) -> bool {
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
pub(super) fn find_log_start(
    buf: &[u8],
    start: usize,
    cancel_flag: Option<&AtomicBool>,
) -> Option<usize> {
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
pub(super) fn write_diagnostic_line<W: Write>(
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
pub(super) fn push_diagnostic_line(
    out: &mut Vec<u8>,
    args: std::fmt::Arguments<'_>,
    max_bytes: usize,
) -> Result<(), String> {
    let mut written = out.len();
    write_diagnostic_line(out, &mut written, args, max_bytes)
}

/// 已通过基础合法性校验的文件尾部截断块头信息。
pub(super) struct TruncatedTailHeader {
    offset: usize,
    magic: u8,
    seq: u16,
    header_len: usize,
}

/// 校验文件尾部被截断的 Xlog 块头（常见于 App 崩溃瞬间尚未写完尾标 `MAGIC_END` 的最后一块）。
/// 仅在合法小时范围、`length <= MAX_BLOCK_COMPRESSED_BYTES` 且确实越过 EOF 时命中。
pub(super) fn try_parse_truncated_tail_header(
    buf: &[u8],
    offset: usize,
) -> Option<TruncatedTailHeader> {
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
pub(super) fn recover_truncated_tail_block(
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
pub(super) fn decode_xlog_bytes_with_limit(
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
pub(super) fn decode_xlog_bytes_to_writer<W: Write>(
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
pub(super) fn decode_xlog_file_streaming(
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
pub(super) fn detect_requires_key(path: &Path) -> bool {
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
pub(super) fn is_likely_xlog_file(path: &Path) -> bool {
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
