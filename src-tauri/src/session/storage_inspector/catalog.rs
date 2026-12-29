//! 应用存储检查器目录扫描模块（列举 SQLite、`SharedPreferences` 与 `DataStore` 文件）。

use super::*;

/// 扫描指定应用包名在设备上的 SQLite 数据库、`SharedPreferences` 与 `DataStore` 文件清单。
#[tauri::command]
pub async fn storage_list_app_files(
    state: tauri::State<'_, AppState>,
    serial: String,
    package_name: String,
    user_id: Option<String>,
) -> Result<AppStorageCatalog, String> {
    let serial = super::driver::PlatformDriver::require_android_serial(&serial)?;
    let pkg = package_name.trim().to_string();
    if !is_valid_package_name(&pkg) {
        return Err(format!("Invalid package name: {pkg}"));
    }
    let clean_uid = user_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "0" && s.bytes().all(|b| b.is_ascii_digit()))
        .map(str::to_string);

    let ce_base = match clean_uid.as_deref() {
        Some(uid) => format!("/data/user/{uid}/{pkg}"),
        None => format!("/data/data/{pkg}"),
    };
    let de_base = match clean_uid.as_deref() {
        Some(uid) => format!("/data/user_de/{uid}/{pkg}"),
        None => format!("/data/user_de/0/{pkg}"),
    };

    let mut databases = Vec::new();
    let mut shared_prefs = Vec::new();
    let mut data_stores = Vec::new();
    let mut fatal_err: Option<String> = None;
    let mut any_ok = false;

    // 并发扫描前先预热一次 shell -T 安全探测缓存，并用信号量限流并发度为 3，避免无线 ADB 拉起探测风暴
    let app_state: &AppState = &state;
    if let Some(adb) = app_state.get_adb_path().await {
        let _ = is_shell_t_binary_safe_cached(app_state, &adb, &serial).await;
    }
    let sem = Arc::new(tokio::sync::Semaphore::new(3));
    let scan_one = |dir: String| {
        let sem_c = Arc::clone(&sem);
        let serial_c = serial.clone();
        let pkg_c = pkg.clone();
        // 装箱子 Future，避免 8 路 tokio::join! 将子状态机内联叠加到主命令 Future 栈帧
        Box::pin(async move {
            let _permit = sem_c.acquire().await.ok();
            list_device_dir_internal(app_state, &serial_c, &dir, Some(pkg_c)).await
        })
    };

    let ce_db_dir = format!("{ce_base}/databases");
    let de_db_dir = format!("{de_base}/databases");
    let ce_prefs_dir = format!("{ce_base}/shared_prefs");
    let de_prefs_dir = format!("{de_base}/shared_prefs");
    let ce_ds_dir = format!("{ce_base}/files/datastore");
    let de_ds_dir = format!("{de_base}/files/datastore");
    let ce_files_dir = format!("{ce_base}/files");
    let de_files_dir = format!("{de_base}/files");

    let (ce_db, de_db, ce_prefs, de_prefs, ce_ds, de_ds, ce_files, de_files) = tokio::join!(
        scan_one(ce_db_dir),
        scan_one(de_db_dir),
        scan_one(ce_prefs_dir),
        scan_one(de_prefs_dir),
        scan_one(ce_ds_dir),
        scan_one(de_ds_dir),
        scan_one(ce_files_dir),
        scan_one(de_files_dir),
    );

    // 1. 聚合 databases/（自动关联 -wal 大小与标记）
    for res in [ce_db, de_db] {
        match res {
            Ok(list) => {
                any_ok = true;
                let wal_sizes: HashMap<String, u64> = list
                    .iter()
                    .filter(|e| !e.is_dir && e.name.to_ascii_lowercase().ends_with("-wal"))
                    .map(|e| (e.name.clone(), e.size))
                    .collect();
                for e in list {
                    if e.is_dir || is_sqlite_companion(&e.name) {
                        continue;
                    }
                    let wal_name = format!("{}-wal", e.name);
                    let wal_size = wal_sizes.get(&wal_name).copied().unwrap_or(0);
                    let has_wal = wal_sizes.contains_key(&wal_name);
                    if !databases
                        .iter()
                        .any(|d: &StorageFileEntry| d.remote_path == e.path)
                    {
                        databases.push(StorageFileEntry {
                            name: e.name,
                            remote_path: e.path,
                            size: e.size,
                            modified: e.modified,
                            kind: StorageKind::Sqlite,
                            has_wal,
                            wal_size,
                        });
                    }
                }
            }
            Err(err) => {
                if !is_missing_dir_error(&err) && fatal_err.is_none() {
                    fatal_err = Some(err);
                }
            }
        }
    }

    // 2. 聚合 shared_prefs/*.xml
    for res in [ce_prefs, de_prefs] {
        match res {
            Ok(list) => {
                any_ok = true;
                for e in list {
                    if e.is_dir || !e.name.to_ascii_lowercase().ends_with(".xml") {
                        continue;
                    }
                    if !shared_prefs
                        .iter()
                        .any(|d: &StorageFileEntry| d.remote_path == e.path)
                    {
                        shared_prefs.push(StorageFileEntry {
                            name: e.name,
                            remote_path: e.path,
                            size: e.size,
                            modified: e.modified,
                            kind: StorageKind::SharedPrefs,
                            has_wal: false,
                            wal_size: 0,
                        });
                    }
                }
            }
            Err(err) => {
                if !is_missing_dir_error(&err) && fatal_err.is_none() {
                    fatal_err = Some(err);
                }
            }
        }
    }

    // 3. 聚合 files/datastore/* 与 files/*.preferences_pb
    for res in [ce_ds, de_ds] {
        match res {
            Ok(list) => {
                any_ok = true;
                for e in list {
                    if e.is_dir {
                        continue;
                    }
                    let lower = e.name.to_ascii_lowercase();
                    if (lower.ends_with(".preferences_pb") || lower.ends_with(".pb"))
                        && !data_stores
                            .iter()
                            .any(|d: &StorageFileEntry| d.remote_path == e.path)
                    {
                        data_stores.push(StorageFileEntry {
                            name: e.name,
                            remote_path: e.path,
                            size: e.size,
                            modified: e.modified,
                            kind: StorageKind::Datastore,
                            has_wal: false,
                            wal_size: 0,
                        });
                    }
                }
            }
            Err(err) => {
                if !is_missing_dir_error(&err) && fatal_err.is_none() {
                    fatal_err = Some(err);
                }
            }
        }
    }
    for list in [ce_files, de_files].into_iter().flatten() {
        any_ok = true;
        for e in list {
            if e.is_dir {
                continue;
            }
            if e.name.to_ascii_lowercase().ends_with(".preferences_pb")
                && !data_stores
                    .iter()
                    .any(|d: &StorageFileEntry| d.remote_path == e.path)
            {
                data_stores.push(StorageFileEntry {
                    name: e.name,
                    remote_path: e.path,
                    size: e.size,
                    modified: e.modified,
                    kind: StorageKind::Datastore,
                    has_wal: false,
                    wal_size: 0,
                });
            }
        }
    }

    if !any_ok && let Some(err) = fatal_err {
        return Err(err);
    }

    databases.sort_by_key(|a| a.name.to_ascii_lowercase());
    shared_prefs.sort_by_key(|a| a.name.to_ascii_lowercase());
    data_stores.sort_by_key(|a| a.name.to_ascii_lowercase());

    Ok(AppStorageCatalog {
        package_name: pkg,
        user_id: clean_uid,
        databases,
        shared_prefs,
        data_stores,
    })
}
