//! 应用存储检查器 KV（`SharedPreferences` XML / Jetpack DataStore）读取、预校验与两阶段安全写回模块。

use super::*;

/// 读取并解析设备端或本地的 `SharedPreferences` XML / Jetpack DataStore 文件。
#[tauri::command]
pub async fn storage_read_kv_file(
    state: tauri::State<'_, AppState>,
    source: StorageOpenSource,
    format: StorageKind,
) -> Result<KvFileContent, String> {
    let (display_name, source_path, bytes) = match source {
        StorageOpenSource::Device {
            serial,
            remote_path,
            run_as_pkg,
        } => {
            let serial = super::driver::PlatformDriver::require_android_serial(&serial)?;
            let display_name = extract_display_name(&remote_path);
            let tmp_dir = storage_local_temp_root();
            let td_mk = tmp_dir.clone();
            tokio::task::spawn_blocking(move || create_private_dir_sync(&td_mk))
                .await
                .map_err(|e| format!("Failed to create temp dir: {e}"))??;
            let tmp_file = tmp_dir.join(format!(
                "kv_{}_{}_{}",
                chrono::Utc::now().timestamp_millis(),
                super::next_temp_seq(),
                sanitize_storage_filename(&display_name)
            ));
            if let Err(err) = pull_device_file_to_path_internal(
                &state,
                &serial,
                &remote_path,
                &tmp_file,
                run_as_pkg,
                MAX_KV_FILE_BYTES,
            )
            .await
            {
                let _ = tokio::fs::remove_file(&tmp_file).await;
                return Err(err);
            }
            let meta = match tokio::fs::metadata(&tmp_file).await {
                Ok(m) => m,
                Err(e) => {
                    let _ = tokio::fs::remove_file(&tmp_file).await;
                    return Err(format!("Failed to stat temp file: {e}"));
                }
            };
            let len = meta.len();
            if len > MAX_KV_FILE_BYTES {
                let _ = tokio::fs::remove_file(&tmp_file).await;
                return Err(format!(
                    "File exceeds 8 MiB limit ({:.1} MiB)",
                    len as f64 / (1024.0 * 1024.0)
                ));
            }
            let data = tokio::fs::read(&tmp_file).await;
            let _ = tokio::fs::remove_file(&tmp_file).await;
            let bytes = data.map_err(|e| format!("Failed to read temp file: {e}"))?;
            (display_name, remote_path, bytes)
        }
        StorageOpenSource::Local { local_path } => {
            let trimmed = local_path.trim();
            if trimmed.is_empty() || trimmed.starts_with('-') {
                return Err("Invalid local file path".to_string());
            }
            let path = PathBuf::from(trimmed);
            let display_name = extract_display_name(trimmed);
            let bytes = tokio::task::spawn_blocking(move || {
                crate::logcat_io::read_regular_file_bounded(
                    &path,
                    MAX_KV_FILE_BYTES,
                    "File exceeds 8 MiB limit",
                )
            })
            .await
            .map_err(|e| format!("Read file task failed: {e}"))??;
            (display_name, trimmed.to_string(), bytes)
        }
    };

    let file_size = bytes.len() as u64;
    let dname_for_parse = display_name.clone();
    let (format_str, detected_schema, entries, editable, read_only_reason) =
        tokio::task::spawn_blocking(move || match format {
            StorageKind::SharedPrefs => {
                let items = parse_shared_prefs_xml(&bytes)?;
                let encrypted = is_encrypted_shared_prefs(&items);
                Ok::<_, String>((
                    "shared_prefs".to_string(),
                    "shared_prefs_xml".to_string(),
                    items,
                    !encrypted,
                    if encrypted {
                        Some("encrypted_shared_prefs".to_string())
                    } else {
                        None
                    },
                ))
            }
            StorageKind::Datastore => {
                let (schema, items) = parse_datastore_bytes(&bytes, &dname_for_parse)?;
                let can_edit = schema == "preferences_datastore"
                    && dname_for_parse
                        .to_ascii_lowercase()
                        .ends_with(".preferences_pb");
                Ok((
                    "datastore".to_string(),
                    schema,
                    items,
                    can_edit,
                    if can_edit {
                        None
                    } else {
                        Some("proto_wire_readonly".to_string())
                    },
                ))
            }
            StorageKind::Sqlite => Err("Use storage_open_sqlite for SQLite files".to_string()),
        })
        .await
        .map_err(|e| format!("KV parse task failed: {e}"))??;

    Ok(KvFileContent {
        display_name,
        source_path,
        file_size,
        format: format_str,
        detected_schema,
        entries,
        editable,
        read_only_reason,
    })
}

/// 从设备端拉取 KV 文件原始字节，失败或本地读取失败时显式返回错误（绝不回退空字节绕过加密保护）。
async fn pull_kv_bytes_checked(
    state: &AppState,
    serial: &str,
    norm_remote: &str,
    display_name: &str,
    run_as_pkg: Option<String>,
) -> Result<Vec<u8>, String> {
    let tmp_dir = storage_local_temp_root();
    let td_mk = tmp_dir.clone();
    tokio::task::spawn_blocking(move || create_private_dir_sync(&td_mk))
        .await
        .map_err(|e| format!("Failed to create temp dir: {e}"))??;
    let tmp_file = tmp_dir.join(format!(
        "kv_cur_{}_{}_{}",
        chrono::Utc::now().timestamp_millis(),
        super::next_temp_seq(),
        sanitize_storage_filename(display_name)
    ));
    let pull_res = pull_device_file_to_path_internal(
        state,
        serial,
        norm_remote,
        &tmp_file,
        run_as_pkg,
        MAX_KV_FILE_BYTES,
    )
    .await;
    match pull_res {
        Ok(()) => {
            let meta = match tokio::fs::metadata(&tmp_file).await {
                Ok(m) => m,
                Err(e) => {
                    let _ = tokio::fs::remove_file(&tmp_file).await;
                    return Err(format!("Failed to stat temp file: {e}"));
                }
            };
            if meta.len() > MAX_KV_FILE_BYTES {
                let _ = tokio::fs::remove_file(&tmp_file).await;
                return Err(format!(
                    "File exceeds 8 MiB limit ({:.1} MiB)",
                    meta.len() as f64 / (1024.0 * 1024.0)
                ));
            }
            let read_res = tokio::fs::read(&tmp_file).await;
            let _ = tokio::fs::remove_file(&tmp_file).await;
            read_res.map_err(|e| format!("Failed to read pulled KV file: {e}"))
        }
        Err(err) => {
            let _ = tokio::fs::remove_file(&tmp_file).await;
            Err(err)
        }
    }
}

/// KV 两阶段写回的预校验与序列化核心：拒绝加密 SharedPreferences、只读自定义 Proto 与非法值类型。
pub(super) fn validate_and_serialize_kv_bytes(
    format: StorageKind,
    existing_bytes: &[u8],
    display_name: &str,
    entries: &[KvEntry],
) -> Result<Vec<u8>, String> {
    match format {
        StorageKind::SharedPrefs => {
            let existing = parse_shared_prefs_xml(existing_bytes)?;
            if is_encrypted_shared_prefs(&existing) {
                return Err("EncryptedSharedPreferences cannot be edited".to_string());
            }
            serialize_shared_prefs_xml(entries)
        }
        StorageKind::Datastore => {
            let (schema, _) = parse_datastore_bytes(existing_bytes, display_name)?;
            if schema != "preferences_datastore" {
                return Err("Custom Proto DataStore (.pb) is read-only".to_string());
            }
            let preserved = extract_datastore_raw_bytes(existing_bytes);
            serialize_preferences_datastore(entries, &preserved)
        }
        StorageKind::Sqlite => Err("SQLite databases are read-only".to_string()),
    }
}

/// 按三方 diff 将用户草稿（`draft` 相对 `base` 的增删改）合并到最新底层条目（`current`）上，
/// 防止编辑期间目标应用写入的新键或未修改键在保存时被旧全量快照静默覆写。
pub(super) fn merge_kv_entries(
    base: &[KvEntry],
    draft: &[KvEntry],
    current: &[KvEntry],
) -> Vec<KvEntry> {
    let base_map: HashMap<&str, (&str, &str)> = base
        .iter()
        .map(|e| (e.key.as_str(), (e.value_type.as_str(), e.value.as_str())))
        .collect();
    let draft_map: HashMap<&str, &KvEntry> = draft.iter().map(|e| (e.key.as_str(), e)).collect();

    let mut deleted: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for key in base_map.keys() {
        if !draft_map.contains_key(key) {
            deleted.insert(*key);
        }
    }

    let mut upserted: HashMap<&str, &KvEntry> = HashMap::new();
    for entry in draft {
        let key = entry.key.as_str();
        let changed = match base_map.get(key) {
            Some(&(bt, bv)) => bt != entry.value_type.as_str() || bv != entry.value.as_str(),
            None => true,
        };
        if changed {
            upserted.insert(key, entry);
        }
    }

    let mut merged: Vec<KvEntry> = Vec::with_capacity(current.len() + upserted.len());
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for cur in current {
        let key = cur.key.as_str();
        if deleted.contains(key) {
            continue;
        }
        seen.insert(key);
        if let Some(updated) = upserted.get(key) {
            merged.push((*updated).clone());
        } else {
            merged.push(cur.clone());
        }
    }
    for entry in draft {
        let key = entry.key.as_str();
        if upserted.contains_key(key) && !seen.contains(key) {
            merged.push(entry.clone());
        }
    }
    merged
}

/// 校验当前文件内容是否允许编辑，执行三方合并（保留设备端并发修改的新键）并序列化回目标字节格式。
fn merge_and_serialize_kv(
    format: StorageKind,
    current_bytes: &[u8],
    display_name: &str,
    base_entries: Option<&[KvEntry]>,
    entries: Vec<KvEntry>,
) -> Result<Vec<u8>, String> {
    match format {
        StorageKind::SharedPrefs => {
            let existing = parse_shared_prefs_xml(current_bytes)?;
            if is_encrypted_shared_prefs(&existing) {
                return Err("EncryptedSharedPreferences cannot be edited".to_string());
            }
            let effective = match base_entries {
                Some(base) => merge_kv_entries(base, &entries, &existing),
                None => entries,
            };
            serialize_shared_prefs_xml(&effective)
        }
        StorageKind::Datastore => {
            let (schema, existing) = parse_datastore_bytes(current_bytes, display_name)?;
            if schema != "preferences_datastore" {
                return Err("Custom Proto DataStore (.pb) is read-only".to_string());
            }
            let effective = match base_entries {
                Some(base) => merge_kv_entries(base, &entries, &existing),
                None => entries,
            };
            let preserved = extract_datastore_raw_bytes(current_bytes);
            serialize_preferences_datastore(&effective, &preserved)
        }
        StorageKind::Sqlite => Err("SQLite databases are read-only".to_string()),
    }
}

/// 将编辑后的 `SharedPreferences` XML 或 `Preferences DataStore`（`.preferences_pb`）原子写回目标文件。
/// 设备端沙盒文件会先预校验加密锁定与用户输入，再执行 `am force-stop <pkg>` 并重新拉取最终状态做 diff 合并后写回，
/// 写入 `SharedPreferences` 后强制清理 `.bak` 防止重启回滚。
#[tauri::command]
pub async fn storage_write_kv_file(
    state: tauri::State<'_, AppState>,
    source: StorageOpenSource,
    format: StorageKind,
    entries: Vec<KvEntry>,
    restart_app: bool,
    base_entries: Option<Vec<KvEntry>>,
) -> Result<KvFileContent, String> {
    if matches!(format, StorageKind::Sqlite) {
        return Err("SQLite databases are read-only".to_string());
    }

    match source {
        StorageOpenSource::Device {
            serial,
            remote_path,
            run_as_pkg,
        } => {
            let serial = super::driver::PlatformDriver::require_android_serial(&serial)?;
            let norm_remote =
                super::device_explorer::normalize_and_validate_device_path(&remote_path)?;
            let lower = norm_remote.to_ascii_lowercase();
            match format {
                StorageKind::SharedPrefs if !lower.ends_with(".xml") => {
                    return Err("SharedPreferences file must end with .xml".to_string());
                }
                StorageKind::Datastore if !lower.ends_with(".preferences_pb") => {
                    return Err("Only .preferences_pb DataStore files are editable".to_string());
                }
                _ => {}
            }
            let adb = state
                .get_adb_path()
                .await
                .ok_or_else(|| "ADB not found".to_string())?;
            let display_name = extract_display_name(&norm_remote);
            let clean_run_as = run_as_pkg
                .as_deref()
                .map(str::trim)
                .filter(|p| is_valid_package_name(p))
                .map(str::to_string);
            let inferred = super::device_explorer::infer_run_as_target(&norm_remote);
            let non_default_user = inferred.as_ref().and_then(|t| t.user_id.clone());
            let pkg = clean_run_as.clone().or_else(|| inferred.map(|t| t.package));

            // 1. 强停前先做只读预校验，避免用户输入非法值或编辑加密文件时无端强杀应用
            let precheck_bytes = pull_kv_bytes_checked(
                &state,
                &serial,
                &norm_remote,
                &display_name,
                clean_run_as.clone(),
            )
            .await?;
            let dname_pre = display_name.clone();
            let entries_pre = entries.clone();
            tokio::task::spawn_blocking(move || {
                let _ = validate_and_serialize_kv_bytes(
                    format,
                    &precheck_bytes,
                    &dname_pre,
                    &entries_pre,
                )?;
                Ok::<_, String>(())
            })
            .await
            .map_err(|e| format!("KV precheck task failed: {e}"))??;

            // 2. 写入前强停目标应用（失败必须阻断写入，防止内存缓存立刻刷盘覆盖结果；多用户/工作资料精确携带 `--user`）
            if let Some(ref p) = pkg {
                let stop_res = if let Some(ref uid) = non_default_user {
                    run_adb_capture_timeout(
                        &adb,
                        &["-s", &serial, "shell", "am", "force-stop", "--user", uid, p],
                        Duration::from_secs(10),
                    )
                    .await
                } else {
                    run_adb_capture_timeout(
                        &adb,
                        &["-s", &serial, "shell", "am", "force-stop", p],
                        Duration::from_secs(10),
                    )
                    .await
                };
                stop_res.map_err(|e| format!("Failed to force-stop {p} before saving: {e}"))?;
            }

            // 3. 强停后再次拉取最新原文件，确保拿取退出刷盘后的最终加密态与 DataStore 原始 `bytes`
            let current_bytes = pull_kv_bytes_checked(
                &state,
                &serial,
                &norm_remote,
                &display_name,
                clean_run_as.clone(),
            )
            .await?;

            let dname_for_ser = display_name.clone();
            let serialized = tokio::task::spawn_blocking(move || {
                merge_and_serialize_kv(
                    format,
                    &current_bytes,
                    &dname_for_ser,
                    base_entries.as_deref(),
                    entries,
                )
            })
            .await
            .map_err(|e| format!("KV serialize task failed: {e}"))??;

            // 4. 原子写回设备文件
            push_bytes_to_device_file_internal(
                &state,
                &serial,
                &norm_remote,
                clean_run_as.clone(),
                &serialized,
            )
            .await?;

            // 5. 清理 SharedPreferences `.bak` 备份文件，失败时显式报错以免重启静默回滚
            if matches!(format, StorageKind::SharedPrefs) {
                remove_device_file_if_exists_internal(
                    &state,
                    &serial,
                    &format!("{norm_remote}.bak"),
                    clean_run_as,
                )
                .await
                .map_err(|e| format!("Saved file, but failed to remove .bak backup: {e}"))?;
            }

            // 6. 仅在默认用户（user 0）下按选项尝试重启应用，避免在工作资料路径下误启 user 0
            if restart_app
                && non_default_user.is_none()
                && let Some(ref p) = pkg
            {
                let _ = super::actions::launch_app(&adb, &serial, p).await;
            }

            let file_size = serialized.len() as u64;
            let dname_parse = display_name.clone();
            let (format_str, detected_schema, final_entries) =
                tokio::task::spawn_blocking(move || match format {
                    StorageKind::SharedPrefs => {
                        let items = parse_shared_prefs_xml(&serialized)?;
                        Ok::<_, String>((
                            "shared_prefs".to_string(),
                            "shared_prefs_xml".to_string(),
                            items,
                        ))
                    }
                    StorageKind::Datastore => {
                        let (schema, items) = parse_datastore_bytes(&serialized, &dname_parse)?;
                        Ok(("datastore".to_string(), schema, items))
                    }
                    StorageKind::Sqlite => Err("SQLite databases are read-only".to_string()),
                })
                .await
                .map_err(|e| format!("KV re-parse task failed: {e}"))??;

            Ok(KvFileContent {
                display_name,
                source_path: norm_remote,
                file_size,
                format: format_str,
                detected_schema,
                entries: final_entries,
                editable: true,
                read_only_reason: None,
            })
        }
        StorageOpenSource::Local { local_path } => {
            let trimmed = local_path.trim();
            if trimmed.is_empty() || trimmed.starts_with('-') {
                return Err("Invalid local file path".to_string());
            }
            let path = PathBuf::from(trimmed);
            let lower = trimmed.to_ascii_lowercase();
            match format {
                StorageKind::SharedPrefs if !lower.ends_with(".xml") => {
                    return Err("SharedPreferences file must end with .xml".to_string());
                }
                StorageKind::Datastore if !lower.ends_with(".preferences_pb") => {
                    return Err("Only .preferences_pb DataStore files are editable".to_string());
                }
                _ => {}
            }
            let display_name = extract_display_name(trimmed);
            let dname_ser = display_name.clone();
            let source_path = trimmed.to_string();
            let (file_size, format_str, detected_schema, final_entries) =
                tokio::task::spawn_blocking(
                    move || -> Result<(u64, String, String, Vec<KvEntry>), String> {
                        let current_bytes = crate::logcat_io::read_regular_file_bounded(
                            &path,
                            MAX_KV_FILE_BYTES,
                            "File exceeds 8 MiB limit",
                        )?;
                        let serialized = merge_and_serialize_kv(
                            format,
                            &current_bytes,
                            &dname_ser,
                            base_entries.as_deref(),
                            entries,
                        )?;
                        // 同目录保留原文件名加唯一后缀，避免同名不同扩展名 KV 并发写入冲突
                        let file_name = path
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_else(|| "kv".to_string());
                        let tmp_path = path.with_file_name(format!(
                            ".{file_name}.lc_tmp.{}.{}",
                            std::process::id(),
                            super::next_temp_seq()
                        ));
                        if let Err(e) = std::fs::write(&tmp_path, &serialized) {
                            let _ = std::fs::remove_file(&tmp_path);
                            return Err(format!("Failed to write temp file: {e}"));
                        }
                        // 针对 Windows 杀软或索引器短暂占用文件做最多 3 次短退避重试
                        let mut rename_err = None;
                        for attempt in 0..3 {
                            match std::fs::rename(&tmp_path, &path) {
                                Ok(()) => {
                                    rename_err = None;
                                    break;
                                }
                                Err(e) => {
                                    rename_err = Some(e);
                                    if attempt < 2 {
                                        std::thread::sleep(Duration::from_millis(
                                            50 * (attempt as u64 + 1),
                                        ));
                                    }
                                }
                            }
                        }
                        if let Some(e) = rename_err {
                            let _ = std::fs::remove_file(&tmp_path);
                            return Err(format!("Failed to replace file: {e}"));
                        }
                        let size = serialized.len() as u64;
                        match format {
                            StorageKind::SharedPrefs => Ok((
                                size,
                                "shared_prefs".to_string(),
                                "shared_prefs_xml".to_string(),
                                parse_shared_prefs_xml(&serialized)?,
                            )),
                            StorageKind::Datastore => {
                                let (schema, items) =
                                    parse_datastore_bytes(&serialized, &dname_ser)?;
                                Ok((size, "datastore".to_string(), schema, items))
                            }
                            StorageKind::Sqlite => {
                                Err("SQLite databases are read-only".to_string())
                            }
                        }
                    },
                )
                .await
                .map_err(|e| format!("KV write task failed: {e}"))??;

            Ok(KvFileContent {
                display_name,
                source_path,
                file_size,
                format: format_str,
                detected_schema,
                entries: final_entries,
                editable: true,
                read_only_reason: None,
            })
        }
    }
}
