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

mod crypto;
mod decoder;

pub(crate) use crypto::parse_private_key;
use decoder::{decode_xlog_file_streaming, detect_requires_key, is_likely_xlog_file};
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

    pub fn has_active_jobs(&self) -> bool {
        self.0.try_lock().map(|map| !map.is_empty()).unwrap_or(true)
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
mod tests;
