//! `xlog` 单元测试模块。

use super::crypto::*;
use super::decoder::*;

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
    let root = std::env::temp_dir().join(format!("logcat_studio_xlog_scan_{}", std::process::id()));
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
