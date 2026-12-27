//! APK 包体分析、条目就地预览与双 APK 版本对比 Tauri IPC 命令子模块。

use super::*;
use crate::apk_analyzer::{
    MAX_ARSC_BYTES, analyze_archive_path, arsc, compare_apk_reports, elf16k, native_origin,
    preview_archive_entry_with_arsc, read_archive_entry_bytes,
};
use crate::models::{
    ApkAnalysisReport, ApkArscEntriesPage, ApkCompareReport, ApkEntryPreview, ApkNativeOriginReport,
};

/// 计算或读取指定会话的基础包体分析报告缓存（不含持锁阻塞 I/O）。
async fn get_or_build_base_analysis(
    session: &Arc<ApkSessionEntry>,
    session_id: &str,
) -> Result<Arc<ApkAnalysisReport>, String> {
    if let Some(cached) = session.analysis_cache.lock().await.clone() {
        return Ok(cached);
    }
    let path = session.apk_path.clone();
    let label = session.index.source_label.clone();
    let sid = session_id.to_string();
    let idx = Arc::clone(&session.index);
    let built = tokio::task::spawn_blocking(move || {
        analyze_archive_path(&path, sid, label, Some(&idx), None)
    })
    .await
    .map_err(|e| format!("APK analysis task failed: {e}"))??;
    let arc = Arc::new(built);
    let mut guard = session.analysis_cache.lock().await;
    Ok(Arc::clone(guard.get_or_insert_with(|| Arc::clone(&arc))))
}

/// 分析当前会话 APK / AAB / DEX 的包体体积、分类、Manifest、签名、16 KB 对齐、重复文件与 DEX 64K 分布。
///
/// 底层归档扫描结果按会话缓存；若全局已加载 `mapping.txt`，每次返回时都会按最新映射刷新 `dexPackages` 还原名称。
#[tauri::command]
pub async fn apk_analyze_package(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    log_streams: tauri::State<'_, Arc<LogStreamService>>,
    session_id: String,
    force_refresh: Option<bool>,
) -> Result<ApkAnalysisReport, String> {
    let session = get_session_entry(&apk_state, &session_id).await?;
    if force_refresh.unwrap_or(false) {
        *session.analysis_cache.lock().await = None;
        *session.arsc_cache.lock().await = None;
        session.native_elf_cache.lock().await.clear();
        session.native_abi_deps_cache.lock().await.clear();
        *session.native_loaders_cache.lock().await = None;
    }
    let base = get_or_build_base_analysis(&session, &session_id).await?;
    let mapping = log_streams.mapping.read().await.clone();

    let mut report = (*base).clone();
    if let Some(m_clone) = mapping {
        let idx = Arc::clone(&session.index);
        report.dex_packages =
            tokio::task::spawn_blocking(move || idx.compute_dex_package_stats(Some(&m_clone)))
                .await
                .map_err(|e| format!("DEX package stats failed: {e}"))?;
    }
    Ok(report)
}

/// 按包内路径就地预览单个归档条目（图片、解码 AXML、文本、`resources.arsc` 摘要、DEX 统计、`.so` 16 KB 详情或 Hex Dump）。
#[tauri::command]
pub async fn apk_preview_archive_entry(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    session_id: String,
    entry_path: String,
    max_bytes: Option<u64>,
) -> Result<ApkEntryPreview, String> {
    let session = get_session_entry(&apk_state, &session_id).await?;
    let is_native = entry_path.ends_with(".so");
    let extract_native_libs = if let Some(cached) = session.analysis_cache.lock().await.clone() {
        cached.manifest.as_ref().and_then(|m| m.extract_native_libs)
    } else if is_native {
        get_or_build_base_analysis(&session, &session_id)
            .await
            .ok()
            .and_then(|r| r.manifest.as_ref().and_then(|m| m.extract_native_libs))
    } else {
        None
    };
    let path = session.apk_path.clone();
    let req_path = entry_path.clone();
    let idx = Arc::clone(&session.index);
    let (preview, arsc_bytes) = tokio::task::spawn_blocking(move || {
        preview_archive_entry_with_arsc(
            &path,
            &req_path,
            Some(&idx),
            extract_native_libs,
            max_bytes,
        )
    })
    .await
    .map_err(|e| format!("Archive entry preview failed: {e}"))??;
    if let Some(bytes) = arsc_bytes {
        *session.arsc_cache.lock().await = Some((entry_path, Arc::new(bytes)));
    }
    Ok(preview)
}

/// 按包 ID、资源类型 ID、配置限定符与搜索关键词分页查询 `resources.arsc` 条目明细。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn apk_inspect_arsc_entries(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    session_id: String,
    entry_path: String,
    package_id: u32,
    type_id: u8,
    config_filter: Option<String>,
    query: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<ApkArscEntriesPage, String> {
    let session = get_session_entry(&apk_state, &session_id).await?;
    let cached_arsc = {
        let guard = session.arsc_cache.lock().await;
        guard
            .as_ref()
            .filter(|(p, _)| p == &entry_path)
            .map(|(_, b)| Arc::clone(b))
    };
    let arsc_bytes = match cached_arsc {
        Some(b) => b,
        None => {
            let path = session.apk_path.clone();
            let ep = entry_path.clone();
            let (bytes, truncated) = tokio::task::spawn_blocking(move || {
                read_archive_entry_bytes(&path, &ep, MAX_ARSC_BYTES)
            })
            .await
            .map_err(|e| format!("Failed to read resources.arsc: {e}"))??;
            if truncated {
                return Err("resources.arsc exceeds 64 MiB limit".to_string());
            }
            if !arsc::is_binary_arsc(&bytes) {
                return Err("Target file is not a valid binary resources.arsc table".to_string());
            }
            let arc = Arc::new(bytes);
            *session.arsc_cache.lock().await = Some((entry_path, Arc::clone(&arc)));
            arc
        }
    };
    tokio::task::spawn_blocking(move || {
        arsc::inspect_arsc_type_entries(
            &arsc_bytes,
            package_id,
            type_id,
            config_filter.as_deref(),
            query.as_deref(),
            offset.unwrap_or(0),
            limit.unwrap_or(100),
        )
    })
    .await
    .map_err(|e| format!("ARSC inspect task failed: {e}"))?
}

/// 按需分析单个 `.so` 库的来源依赖、`loadLibrary` 调用点、JNI 导出符号与正反向 `DT_NEEDED` 依赖链。
///
/// 全部重 I/O 均在 `spawn_blocking` 中执行并按会话分层缓存（单个 `.so` ELF、同 ABI 依赖表、全包 DEX 加载点），
/// 打开 APK 时零开销，重复点击同库或同 ABI 其他库可瞬时返回。
#[tauri::command]
pub async fn apk_inspect_native_origin(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    log_streams: tauri::State<'_, Arc<LogStreamService>>,
    session_id: String,
    entry_path: String,
) -> Result<ApkNativeOriginReport, String> {
    let Some((abi, _lib_name)) = elf16k::parse_abi_and_name(&entry_path) else {
        return Err(format!("Not a native library path: {entry_path}"));
    };
    let session = get_session_entry(&apk_state, &session_id).await?;
    let base_report = get_or_build_base_analysis(&session, &session_id).await?;
    let path = session.apk_path.clone();

    // 1. 当前 .so 的 ELF 动态依赖与 JNI 导出符号（按路径缓存）
    let cached_elf = session
        .native_elf_cache
        .lock()
        .await
        .get(&entry_path)
        .cloned();
    let elf_summary = match cached_elf {
        Some(v) => v,
        None => {
            let p = path.clone();
            let ep = entry_path.clone();
            let built = tokio::task::spawn_blocking(move || {
                native_origin::inspect_elf_dynamic_from_zip(&p, &ep)
            })
            .await
            .map_err(|e| format!("ELF dynamic inspect task failed: {e}"))??;
            let arc = Arc::new(built);
            session
                .native_elf_cache
                .lock()
                .await
                .insert(entry_path.clone(), Arc::clone(&arc));
            arc
        }
    };

    // 2. 同 ABI 目录下所有 .so 的 DT_NEEDED 映射（按 ABI 缓存，用于计算 required_by）
    let cached_abi = session
        .native_abi_deps_cache
        .lock()
        .await
        .get(&abi)
        .cloned();
    let abi_needed = match cached_abi {
        Some(v) => v,
        None => {
            let p = path.clone();
            let abi_key = abi.clone();
            let built = tokio::task::spawn_blocking(move || {
                native_origin::scan_abi_needed_map(&p, &abi_key)
            })
            .await
            .map_err(|e| format!("ABI dependency scan task failed: {e}"))??;
            let arc = Arc::new(built);
            session
                .native_abi_deps_cache
                .lock()
                .await
                .insert(abi, Arc::clone(&arc));
            arc
        }
    };

    // 3. 全包 DEX loadLibrary / System.load 调用点索引（按会话缓存）
    let cached_loaders = session.native_loaders_cache.lock().await.clone();
    let dex_loaders = match cached_loaders {
        Some(v) => v,
        None => {
            let p = path.clone();
            let built = tokio::task::spawn_blocking(move || {
                native_origin::build_dex_load_library_index(&p)
            })
            .await
            .map_err(|e| format!("DEX loadLibrary scan task failed: {e}"))??;
            let arc = Arc::new(built);
            *session.native_loaders_cache.lock().await = Some(Arc::clone(&arc));
            arc
        }
    };

    let mapping = log_streams.mapping.read().await.clone();
    let idx = Arc::clone(&session.index);
    tokio::task::spawn_blocking(move || {
        native_origin::assemble_native_origin_report(
            &entry_path,
            &elf_summary,
            &abi_needed,
            &dex_loaders,
            &base_report.entries,
            &idx,
            mapping.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Native origin assembly failed: {e}"))
}

/// 将当前会话 APK 与指定的本地基线 APK / AAB 文件执行体积、分类与 16 KB 适配差异对比。
#[tauri::command]
pub async fn apk_compare_with_file(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    session_id: String,
    other_apk_path: String,
) -> Result<ApkCompareReport, String> {
    let trimmed = other_apk_path.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err("Invalid baseline APK/AAB path".to_string());
    }
    let clean_other = PathBuf::from(crate::adb::strip_windows_verbatim_prefix_str(trimmed));
    let ext_ok = clean_other
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "apk" | "aab"));
    if !ext_ok {
        return Err("Only .apk or .aab baseline files are supported for comparison".to_string());
    }
    let session = get_session_entry(&apk_state, &session_id).await?;
    let new_report = get_or_build_base_analysis(&session, &session_id).await?;
    tokio::task::spawn_blocking(move || compare_apk_reports(&clean_other, &new_report))
        .await
        .map_err(|e| format!("APK compare task failed: {e}"))?
}
