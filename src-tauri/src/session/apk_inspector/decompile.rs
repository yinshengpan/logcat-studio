//! 工作区磁盘源码直读与 `jadx --single-class` 按需反编译子模块。

use super::*;

/// 在 `jadx` 输出目录中递归查找生成的第一个 `.java` 文件（带深度与条目数上限）。
fn find_generated_java_file(dir: &Path, depth: usize, visited: &mut usize) -> Option<PathBuf> {
    if depth > MAX_SOURCE_WALK_DEPTH || *visited >= MAX_SOURCE_WALK_ENTRIES {
        return None;
    }
    let entries = std::fs::read_dir(dir).ok()?;
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        *visited += 1;
        if *visited >= MAX_SOURCE_WALK_ENTRIES {
            return None;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_file()
            && path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("java"))
        {
            return Some(path);
        }
        if ft.is_dir() {
            subdirs.push(path);
        }
    }
    for sub in subdirs {
        if let Some(found) = find_generated_java_file(&sub, depth + 1, visited) {
            return Some(found);
        }
    }
    None
}

async fn run_jadx_single_class(
    jadx_bin: &Path,
    apk_path: &Path,
    target_class: &str,
    mapping_path: Option<&Path>,
    out_dir: &Path,
    java_home: Option<&Path>,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<String, String> {
    if *cancel_rx.borrow() {
        return Err("DECOMPILE_CANCELLED".to_string());
    }
    let out_str = out_dir.to_string_lossy().to_string();
    let apk_str = apk_path.to_string_lossy().to_string();
    let map_str = mapping_path.map(|p| p.to_string_lossy().to_string());

    let mut args = vec!["--single-class", target_class, "--no-res", "-d", &out_str];
    if let Some(ref ms) = map_str {
        args.push("--mappings-path");
        args.push(ms);
    }
    args.push(&apk_str);

    let mut cmd = build_jadx_command(jadx_bin, &args, java_home)?;
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn jadx: {e}"))?;
    #[cfg(target_os = "windows")]
    let child_pid = child.id();
    let out_h = child
        .stdout
        .take()
        .map(|s| tokio::spawn(read_bounded_stream(s, MAX_JADX_OUTPUT_BYTES)));
    let err_h = child
        .stderr
        .take()
        .map(|s| tokio::spawn(read_bounded_stream(s, MAX_JADX_OUTPUT_BYTES)));
    let status = tokio::select! {
        biased;
        _ = cancel_rx.changed() => {
            if let Some(ref h) = out_h {
                h.abort();
            }
            if let Some(ref h) = err_h {
                h.abort();
            }
            #[cfg(target_os = "windows")]
            terminate_windows_process_tree(child_pid).await;
            let _ = tokio::time::timeout(Duration::from_secs(2), child.kill()).await;
            return Err("DECOMPILE_CANCELLED".to_string());
        }
        _ = tokio::time::sleep(JADX_DECOMPILE_TIMEOUT) => {
            if let Some(ref h) = out_h {
                h.abort();
            }
            if let Some(ref h) = err_h {
                h.abort();
            }
            #[cfg(target_os = "windows")]
            terminate_windows_process_tree(child_pid).await;
            let _ = tokio::time::timeout(Duration::from_secs(2), child.kill()).await;
            return Err("jadx decompilation timed out after 45s".to_string());
        }
        res = child.wait() => res.map_err(|e| format!("Failed waiting for jadx: {e}"))?,
    };
    let stdout = match out_h {
        Some(h) => tokio::time::timeout(Duration::from_secs(1), h)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default(),
        None => Vec::new(),
    };
    let stderr = match err_h {
        Some(h) => tokio::time::timeout(Duration::from_secs(1), h)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default(),
        None => Vec::new(),
    };
    let out_dir_clone = out_dir.to_path_buf();
    let java_file = tokio::task::spawn_blocking(move || {
        let mut visited = 0usize;
        let sources_dir = out_dir_clone.join("sources");
        if sources_dir.is_dir() {
            find_generated_java_file(&sources_dir, 0, &mut visited)
        } else {
            find_generated_java_file(&out_dir_clone, 0, &mut visited)
        }
    })
    .await
    .map_err(|e| format!("Locate jadx output failed: {e}"))?;

    let Some(java_path) = java_file else {
        let err_text = String::from_utf8_lossy(&stderr).trim().to_string();
        let out_text = String::from_utf8_lossy(&stdout).trim().to_string();
        let detail = if !err_text.is_empty() {
            err_text
        } else if !out_text.is_empty() {
            out_text
        } else {
            format!("jadx exited with {status} and produced no .java file")
        };
        return Err(detail);
    };

    tokio::task::spawn_blocking(move || read_bounded_java_file(&java_path))
        .await
        .map_err(|e| format!("Read jadx output failed: {e}"))?
}

/// 在隔离临时目录中执行一次 `jadx --single-class` 并在结束后立即清理输出目录。
async fn run_jadx_in_temp_dir(
    jadx_bin: &Path,
    apk_path: &Path,
    target_class: &str,
    mapping_path: Option<&Path>,
    java_home: Option<&Path>,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<String, String> {
    let out_dir = apk_inspector_temp_root().join(format!(
        "jadx_{}_{}_{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis(),
        next_temp_seq()
    ));
    let dir_c = out_dir.clone();
    tokio::task::spawn_blocking(move || create_private_dir_sync(&dir_c))
        .await
        .map_err(|e| format!("Temp dir task failed: {e}"))??;
    let res = run_jadx_single_class(
        jadx_bin,
        apk_path,
        target_class,
        mapping_path,
        &out_dir,
        java_home,
        cancel_rx,
    )
    .await;
    let _ = tokio::fs::remove_dir_all(&out_dir).await;
    res
}

/// 在整包反编译工作区缓存目录中按类名定位对应的 `.java` 源码文件（支持 Mapping 还原名、内部类 `$` 与 `defpackage`）。
pub(super) fn resolve_workspace_java_file(
    cache_dir: &Path,
    dex_class: &str,
    mapped_original: Option<&str>,
) -> Option<(PathBuf, String)> {
    let sources_dir = cache_dir.join("sources");
    if !sources_dir.is_dir() {
        return None;
    }
    let mut candidates: Vec<String> = Vec::with_capacity(4);
    let mut push_unique = |name: &str| {
        if is_valid_java_class_name(name) && !candidates.iter().any(|c| c == name) {
            candidates.push(name.to_string());
        }
    };
    if let Some(orig) = mapped_original {
        push_unique(orig);
        if let Some((outer, _)) = orig.split_once('$') {
            push_unique(outer);
        }
    }
    push_unique(dex_class);
    if let Some((outer, _)) = dex_class.split_once('$') {
        push_unique(outer);
    }

    for cls in candidates {
        let mut try_paths = Vec::with_capacity(2);
        if let Some((pkg, simple)) = cls.rsplit_once('.') {
            let mut p = sources_dir.clone();
            for seg in pkg.split('.') {
                p.push(seg);
            }
            p.push(format!("{simple}.java"));
            try_paths.push(p);
        } else {
            try_paths.push(sources_dir.join("defpackage").join(format!("{cls}.java")));
            try_paths.push(sources_dir.join(format!("{cls}.java")));
        }

        for p in try_paths {
            if let Ok(meta) = std::fs::metadata(&p)
                && meta.is_file()
                && meta.len() > 0
                && meta.len() <= MAX_DECOMPILED_JAVA_BYTES
            {
                return Some((p, cls));
            }
        }
    }
    None
}

/// 读取已定位的反编译 `.java` 文件文本（带字节上限保护）。
fn read_bounded_java_file(path: &Path) -> Result<String, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("Failed to open output: {e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed to stat output: {e}"))?;
    if meta.len() > MAX_DECOMPILED_JAVA_BYTES {
        return Err("Decompiled Java file exceeds 8 MiB limit".to_string());
    }
    let mut text = String::new();
    std::io::Read::read_to_string(
        &mut std::io::Read::take(file, MAX_DECOMPILED_JAVA_BYTES + 1),
        &mut text,
    )
    .map_err(|e| format!("Failed to read decompiled Java: {e}"))?;
    if text.len() as u64 > MAX_DECOMPILED_JAVA_BYTES {
        return Err("Decompiled Java file exceeds 8 MiB limit".to_string());
    }
    Ok(text)
}

/// 读取类源码：优先命中整包反编译工作区缓存（<5ms 直读磁盘），其次单类 LRU 缓存；
/// 若工作区正在反编译当前会话且未指定 `force_single=true`，则不另起 JVM，返回 `ERR_CODE:APK_WORKSPACE_DECOMPILING`。
#[tauri::command]
pub async fn apk_decompile_class(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    log_streams: tauri::State<'_, Arc<LogStreamService>>,
    session_id: String,
    class_name: String,
    use_mapping: bool,
    force_single: Option<bool>,
) -> Result<ApkDecompileResult, String> {
    let target = class_name.trim().to_string();
    if !is_valid_java_class_name(&target) {
        return Err("Invalid Java class name".to_string());
    }
    let session = get_session_entry(&apk_state, &session_id).await?;
    let (mapping, mapping_path, mapping_rev) =
        read_mapping_snapshot(&log_streams, use_mapping).await;
    let effective_use_mapping = mapping_path.is_some();
    let mapping_key = mapping_path
        .as_ref()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let mapped_original = mapping
        .as_ref()
        .and_then(|m| m.lookup_original_name(&target))
        .filter(|orig| orig != &target && is_valid_java_class_name(orig));

    // 1. 仅当整包工作区已就绪（ready == true）时从磁盘直接读取，避免读到 jadx 正在写入的半截文件
    let ws_match = {
        let guard = apk_state.workspace_cache.lock().await;
        guard.as_ref().and_then(|ws| {
            let map_ok = (!effective_use_mapping && !ws.used_mapping)
                || (effective_use_mapping
                    && ((ws.used_mapping && ws.mapping_rev == mapping_rev) || ws.mapping_fallback));
            if ws.session_id == session_id && ws.ready && map_ok {
                Some((Arc::clone(&ws.cache_dir), ws.used_mapping, ws.note.clone()))
            } else {
                None
            }
        })
    };
    if let Some((ws_dir, ws_used_map, ws_note)) = ws_match {
        let target_c = target.clone();
        let orig_c = mapped_original.clone();
        let ws_hit = tokio::task::spawn_blocking(move || {
            let (java_path, actual_cls) =
                resolve_workspace_java_file(ws_dir.path(), &target_c, orig_c.as_deref())?;
            let text = read_bounded_java_file(&java_path).ok()?;
            Some((actual_cls, text))
        })
        .await
        .ok()
        .flatten();
        if let Some((actual_cls, code)) = ws_hit {
            if let Some(prev_tx) = apk_state.active_decompile_cancel.lock().await.take() {
                let _ = prev_tx.send(true);
            }
            let fallback_note = if actual_cls != target
                && Some(actual_cls.as_str()) != mapped_original.as_deref()
            {
                Some(match ws_note {
                    Some(n) => format!("{n} Showing outer class '{actual_cls}'."),
                    None => format!("Showing outer class '{actual_cls}'."),
                })
            } else {
                ws_note
            };
            return Ok(ApkDecompileResult {
                class_name: target,
                decompiled_class_name: actual_cls,
                code,
                used_mapping: ws_used_map,
                cached: true,
                from_workspace: true,
                fallback_note,
            });
        }
    }

    let cache_key = DecompileCacheKey {
        session_id: session_id.clone(),
        class_name: target.clone(),
        use_mapping: effective_use_mapping,
        mapping_key,
        mapping_rev,
    };

    // 2. 命中单类内存 LRU 缓存
    let cached_hit = {
        let mut cache = apk_state.decompile_cache.lock().await;
        if let Some((last_used, cached_ref)) = cache.get_mut(&cache_key) {
            *last_used = apk_state.cache_clock.fetch_add(1, Ordering::Relaxed);
            let mut cached = cached_ref.clone();
            cached.cached = true;
            Some(cached)
        } else {
            None
        }
    };
    if let Some(cached) = cached_hit {
        // 切回已缓存类时同步取消此前仍在后台运行的大类反编译任务，释放 CPU/内存
        if let Some(prev_tx) = apk_state.active_decompile_cancel.lock().await.take() {
            let _ = prev_tx.send(true);
        }
        return Ok(cached);
    }

    // 3. 若后台工作区正在整包反编译当前会话且未强制单类反编译，则避免再启动第二个 JVM 争抢内存
    if !force_single.unwrap_or(false) {
        let ws_running = apk_state
            .active_workspace_job
            .lock()
            .await
            .as_ref()
            .is_some_and(|j| j.session_id == session_id && !j.handle.inner().is_finished());
        if ws_running {
            return Err("ERR_CODE:APK_WORKSPACE_DECOMPILING".to_string());
        }
    }

    let custom = apk_state.custom_jadx_path.read().await.clone();
    let (jadx_bin, _, _) = resolve_jadx_with_gui_async(custom)
        .await
        .ok_or_else(|| "ERR_CODE:JADX_NOT_FOUND".to_string())?;
    let java_home = resolve_java_home_cached(&apk_state).await;

    // 异步探测完成后在 workspace_op_lock 下复查会话存活并原子写入取消通道，消除与关窗/关闭会话的 TOCTOU 竞态
    let (cancel_tx, mut cancel_rx) = watch::channel(false);
    let prev_tx = {
        let _op_guard = apk_state.workspace_op_lock.lock().await;
        if !apk_state.sessions.lock().await.contains_key(&session_id) {
            return Err("APK session was closed".to_string());
        }
        apk_state
            .active_decompile_cancel
            .lock()
            .await
            .replace(cancel_tx)
    };
    if let Some(prev) = prev_tx {
        let _ = prev.send(true);
    }

    let _permit = tokio::select! {
        biased;
        _ = cancel_rx.changed() => return Err("DECOMPILE_CANCELLED".to_string()),
        p = apk_state.decompile_semaphore.acquire() => {
            p.map_err(|_| "DECOMPILE_CANCELLED".to_string())?
        }
    };

    let mut fallback_notes: Vec<String> = Vec::new();
    let mut decompiled_class = target.clone();
    let mut used_mapping = effective_use_mapping;

    let mut attempt_res = run_jadx_in_temp_dir(
        &jadx_bin,
        &session.apk_path,
        &target,
        mapping_path.as_deref(),
        java_home.as_deref(),
        &mut cancel_rx,
    )
    .await;

    // 若旧版 jadx 不支持 `--mappings-path`，先去 mapping 重试同一目标类
    if let Err(ref first_err) = attempt_res {
        if first_err == "DECOMPILE_CANCELLED" {
            return Err("DECOMPILE_CANCELLED".to_string());
        }
        if used_mapping && is_mappings_flag_unsupported(first_err) {
            used_mapping = false;
            fallback_notes.push(
                "Installed jadx does not support --mappings-path; showing obfuscated output."
                    .to_string(),
            );
            attempt_res = run_jadx_in_temp_dir(
                &jadx_bin,
                &session.apk_path,
                &target,
                None,
                java_home.as_deref(),
                &mut cancel_rx,
            )
            .await;
        }
    }

    // 不同版本 jadx 加载 mapping 后对 `--single-class` 接受「混淆名 vs 还原名」不一致，失败时回退原始类名重试一次
    if let Err(ref prev_err) = attempt_res {
        if prev_err == "DECOMPILE_CANCELLED" {
            return Err("DECOMPILE_CANCELLED".to_string());
        }
        if used_mapping && let Some(ref orig_cls) = mapped_original {
            match run_jadx_in_temp_dir(
                &jadx_bin,
                &session.apk_path,
                orig_cls,
                mapping_path.as_deref(),
                java_home.as_deref(),
                &mut cancel_rx,
            )
            .await
            {
                Ok(c) => {
                    decompiled_class = orig_cls.clone();
                    attempt_res = Ok(c);
                }
                Err(e) if e == "DECOMPILE_CANCELLED" => {
                    return Err("DECOMPILE_CANCELLED".to_string());
                }
                Err(_) => {}
            }
        }
    }

    // 若仍失败且目标本身含 `$` 或经 R8 拍平前的原始类名含 `$`，继续回退反编译外层类（可与去 mapping 回退叠加）
    let code = match attempt_res {
        Ok(c) => c,
        Err(err) => {
            if err == "DECOMPILE_CANCELLED" {
                return Err(err);
            }
            let outer_candidate: Option<String> = target
                .split_once('$')
                .map(|(o, _)| o.to_string())
                .filter(|o| o != &target && is_valid_java_class_name(o))
                .or_else(|| {
                    let (orig_outer, _) = mapped_original.as_deref()?.split_once('$')?;
                    if let Some(obf_outer) = mapping
                        .as_ref()
                        .and_then(|m| m.lookup_obfuscated_name(orig_outer))
                        .filter(|o| o != &target && is_valid_java_class_name(o))
                    {
                        Some(obf_outer)
                    } else if used_mapping
                        && orig_outer != target
                        && is_valid_java_class_name(orig_outer)
                    {
                        Some(orig_outer.to_string())
                    } else {
                        None
                    }
                });
            if let Some(outer_s) = outer_candidate {
                let res = run_jadx_in_temp_dir(
                    &jadx_bin,
                    &session.apk_path,
                    &outer_s,
                    if used_mapping {
                        mapping_path.as_deref()
                    } else {
                        None
                    },
                    java_home.as_deref(),
                    &mut cancel_rx,
                )
                .await
                .map_err(|e| if e == "DECOMPILE_CANCELLED" { e } else { err })?;
                decompiled_class = outer_s;
                fallback_notes.push(format!(
                    "Inner class '{target}' could not be emitted alone; showing outer class '{decompiled_class}'."
                ));
                res
            } else {
                return Err(err);
            }
        }
    };

    let result = ApkDecompileResult {
        class_name: target,
        decompiled_class_name: decompiled_class,
        code,
        used_mapping,
        cached: false,
        from_workspace: false,
        fallback_note: (!fallback_notes.is_empty()).then(|| fallback_notes.join(" ")),
    };

    // 仅在会话仍处于打开状态时写回缓存，防止关闭会话后的在途任务泄漏内存
    let still_open = apk_state.sessions.lock().await.contains_key(&session_id);
    if still_open {
        let mut cache = apk_state.decompile_cache.lock().await;
        let stamp = apk_state.cache_clock.fetch_add(1, Ordering::Relaxed);
        if cache.len() >= MAX_DECOMPILE_CACHE_ENTRIES
            && !cache.contains_key(&cache_key)
            && let Some(evict_key) = cache
                .iter()
                .min_by_key(|(_, (used, _))| *used)
                .map(|(k, _)| k.clone())
        {
            cache.remove(&evict_key);
        }
        cache.insert(cache_key, (stamp, result.clone()));
    }

    Ok(result)
}

/// 工作区全文检索单文件大小上限（5 MiB）。
const MAX_WORKSPACE_SEARCH_FILE_BYTES: u64 = 5 * 1024 * 1024;
/// 工作区全文检索最大结果条数。
const MAX_WORKSPACE_SEARCH_LIMIT: usize = 200;
/// 工作区全文检索最大扫描耗时（8 秒）。
const MAX_WORKSPACE_SEARCH_DURATION: Duration = Duration::from_secs(8);
/// 工作区全文检索最大遍历目录深度。
const MAX_WORKSPACE_SEARCH_DEPTH: usize = 32;
/// 工作区全文检索单行预览最大字符数。
const MAX_WORKSPACE_SEARCH_PREVIEW_CHARS: usize = 200;

/// 将 `sources/` 相对路径还原为 Java 类全限定名（如 `com/foo/Bar.java` -> `com.foo.Bar`）。
fn rel_source_path_to_class_name(rel_path: &str) -> String {
    let trimmed = rel_path
        .strip_suffix(".java")
        .or_else(|| rel_path.strip_suffix(".kt"))
        .unwrap_or(rel_path);
    trimmed.replace(['/', '\\'], ".")
}

/// 在工作区 `sources/` 目录内递归扫描 `.java`/`.kt` 源码并收集关键字命中。
pub(super) fn scan_workspace_sources(
    sources_dir: &Path,
    query: &str,
    case_sensitive: bool,
    limit: usize,
) -> crate::models::ApkWorkspaceSearchResult {
    let started = std::time::Instant::now();
    let needle = if case_sensitive {
        query.to_string()
    } else {
        query.to_lowercase()
    };
    let mut hits = Vec::new();
    let mut scanned_files = 0usize;
    let mut truncated = false;
    let mut stack: Vec<(PathBuf, usize)> = vec![(sources_dir.to_path_buf(), 0)];

    while let Some((dir, depth)) = stack.pop() {
        if started.elapsed() >= MAX_WORKSPACE_SEARCH_DURATION || hits.len() >= limit {
            truncated = true;
            break;
        }
        if depth > MAX_WORKSPACE_SEARCH_DEPTH {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if started.elapsed() >= MAX_WORKSPACE_SEARCH_DURATION || hits.len() >= limit {
                truncated = true;
                break;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            // 严禁跟随符号链接逃逸工作区目录
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            if ft.is_dir() {
                stack.push((path, depth + 1));
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let is_src = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("java") || e.eq_ignore_ascii_case("kt"));
            if !is_src {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() > MAX_WORKSPACE_SEARCH_FILE_BYTES {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&path) else {
                continue;
            };
            scanned_files += 1;
            let rel_path = path
                .strip_prefix(sources_dir)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            let class_name = rel_source_path_to_class_name(&rel_path);

            for (idx, line) in text.lines().enumerate() {
                let matched = if case_sensitive {
                    line.contains(&needle)
                } else {
                    line.to_lowercase().contains(&needle)
                };
                if matched {
                    let preview: String = line
                        .trim()
                        .chars()
                        .take(MAX_WORKSPACE_SEARCH_PREVIEW_CHARS)
                        .collect();
                    hits.push(crate::models::ApkWorkspaceSearchHit {
                        class_name: class_name.clone(),
                        rel_path: rel_path.clone(),
                        line_no: idx + 1,
                        preview,
                    });
                    if hits.len() >= limit {
                        truncated = true;
                        break;
                    }
                }
            }
        }
    }

    crate::models::ApkWorkspaceSearchResult {
        hits,
        scanned_files,
        truncated,
    }
}

/// 在已就绪的整包 `jadx` 反编译工作区 `sources/` 目录中执行受限全文检索。
#[tauri::command]
pub async fn apk_search_workspace(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    session_id: String,
    query: String,
    case_sensitive: Option<bool>,
    limit: Option<usize>,
) -> Result<crate::models::ApkWorkspaceSearchResult, String> {
    let trimmed = query.trim().to_string();
    if trimmed.is_empty() {
        return Ok(crate::models::ApkWorkspaceSearchResult {
            hits: Vec::new(),
            scanned_files: 0,
            truncated: false,
        });
    }
    let eff_limit = limit.unwrap_or(100).clamp(1, MAX_WORKSPACE_SEARCH_LIMIT);
    let cs = case_sensitive.unwrap_or(false);

    // 仅持有缓存句柄克隆，立即释放锁后再进入阻塞线程池扫描磁盘
    let cache_dir = {
        let ws = apk_state.workspace_cache.lock().await;
        match ws.as_ref() {
            Some(c) if c.session_id == session_id && c.ready => Arc::clone(&c.cache_dir),
            _ => return Err("WORKSPACE_NOT_READY".to_string()),
        }
    };

    tokio::task::spawn_blocking(move || {
        let sources_dir = cache_dir.path().join("sources");
        if !sources_dir.is_dir() {
            return Err("WORKSPACE_NOT_READY".to_string());
        }
        Ok(scan_workspace_sources(
            &sources_dir,
            &trimmed,
            cs,
            eff_limit,
        ))
    })
    .await
    .map_err(|e| format!("Workspace search task failed: {e}"))?
}
