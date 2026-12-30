//! Logcat Studio 后端核心库，负责组织子模块、初始化 Tauri 应用上下文与系统菜单，并注册前端 IPC 命令。

mod adb;
mod apk_analyzer;
mod apk_label;
mod dex_index;
mod host;
mod ios;
mod logcat_io;
mod models;
mod net_utils;
mod parser;
mod portable;
mod project;
mod proxy;
mod query;
mod retrace;
mod session;
mod splash;
mod storage;
mod tool_windows;
mod tray;
mod update;
mod xlog;
mod xlog_vault;

use session::{
    AdbService, ApkInspectorState, AppState, DeviceToolsState, LogStreamService,
    ProxyInspectorState, StorageInspectorState, adb_cancel_bugreport, adb_detect_host_proxy,
    adb_fs_delete, adb_fs_list, adb_fs_mkdir, adb_fs_pull, adb_fs_push, adb_fs_read_preview,
    adb_fs_rename, adb_get_active_bugreports, adb_get_app_labels, adb_get_device_overview,
    adb_get_package_info, adb_get_package_timestamps, adb_get_top_activity, adb_install_apk,
    adb_list_packages, adb_open_app_settings, adb_pull_apk, adb_pull_device_clipboard,
    adb_push_device_clipboard, adb_quick_action, adb_set_dev_toggle, adb_start_bugreport,
    adb_uninstall_package, apk_analyze_package, apk_cancel_full_export,
    apk_cancel_workspace_decompile, apk_close_session, apk_compare_with_file, apk_decompile_class,
    apk_diagnose_symbol, apk_get_class_detail, apk_get_full_export_status, apk_get_mapping_status,
    apk_get_workspace_decompile_status, apk_inspect_arsc_entries, apk_inspect_native_origin,
    apk_open_in_jadx_gui, apk_open_local, apk_preview_archive_entry, apk_pull_from_device,
    apk_save_apk, apk_search_classes, apk_search_workspace, apk_start_full_export,
    apk_start_workspace_decompile, cleanup_apk_inspector_async,
    cleanup_apk_inspector_temp_dir_on_exit, cleanup_bugreport_jobs_async,
    cleanup_bugreport_temp_dir_on_exit, cleanup_explorer_temp_dir_on_exit, cleanup_proxy_async,
    cleanup_scrcpy_sessions_async, cleanup_screen_records_async, cleanup_storage_snapshots_async,
    cleanup_storage_temp_dir_on_exit, clear_stream_buffer, close_device_screen_mirror,
    collect_diagnostics_info, copy_base64_png_to_clipboard, copy_text_to_clipboard, detect_jadx,
    detect_project_packages, detect_scrcpy, dispose_panes, export_pane_logs,
    export_windows_ios_setup_script, find_in_pane, find_index_by_timestamp, finish_screen_record,
    get_autocomplete_suggestions, get_foreground_package, get_host_capabilities,
    get_installed_packages, get_ios_backend_status, get_latest_entry_id, get_pane_crashes,
    get_pane_slice, import_logcat_file, ios_mirror_window_ready, launch_scrcpy,
    list_connected_devices, list_device_screen_mirrors, list_mdns_devices, load_mapping_file,
    open_device_screen_mirror, open_in_external_editor, pair_ios_device, process_debug_action,
    proxy_check_app_trust, proxy_check_device_ca, proxy_clear_flows, proxy_export_ca,
    proxy_export_flow_body, proxy_export_har, proxy_get_flow_detail, proxy_get_status,
    proxy_install_device_ca, proxy_jump_to_logcat, proxy_list_breakpoints, proxy_list_flows,
    proxy_replay_request, proxy_reset_ca, proxy_resolve_breakpoint, proxy_start, proxy_stop,
    proxy_update_debug_config, proxy_update_policy, read_text_file, remove_offline_device,
    resolve_chunked_json, resolve_entry_indices, restart_device_stream, retrace_text,
    reveal_in_file_manager, save_base64_png, set_adb_path, set_ios_ddi_dir, set_ios_enabled,
    set_jadx_path, set_max_buffer_mb, set_package_aliases, start_device_stream,
    start_device_watcher, start_screen_record, stop_screen_record, storage_exec_sqlite_sql,
    storage_export_file, storage_list_app_files, storage_open_sqlite, storage_query_sqlite_table,
    storage_read_kv_file, storage_write_kv_file, switch_usb_to_wifi, sync_pane_query,
    take_device_screenshot, wifi_adb_connect, wifi_adb_pair, write_export_text_file,
    write_text_file,
};
use std::sync::Arc;
#[cfg(target_os = "macos")]
use tauri::menu::{MenuBuilder, SubmenuBuilder};

#[cfg(target_os = "linux")]
pub(crate) use portable::is_linux_portable_xdg_active;
pub(crate) use portable::{
    atomic_rename_with_retry, cached_portable_data_dir, resolve_app_base_dir, restore_host_xdg_env,
};
#[cfg(target_os = "linux")]
pub(crate) use portable::{
    init_linux_portable_xdg_dirs, init_linux_webkit_env, original_linux_xdg_config_home,
    spawn_linux_xdg_open,
};
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(crate) use tool_windows::open_settings_in_main;
pub(crate) use tool_windows::{
    MAIN_WINDOW_INIT_SIZE, MAIN_WINDOW_MIN_SIZE, TOOL_WINDOW_LABELS, fit_window_to_work_area,
    open_adb_tools_window_impl, open_apk_inspector_window_impl, open_network_proxy_window_impl,
    open_storage_window_impl, open_xlog_window_impl,
};

/// 首帧渲染完成后显式展示窗口（仅主窗口触发 `mark_main_window_revealed`，避免副窗口先行显窗影响主窗口兜底）。
/// macOS / Windows 小屏启动卡展示期间跳过对 `main` 的强显与抢焦，由 `dismiss_startup_splash` 统一切换。
#[tauri::command]
fn show_main_window(
    window: tauri::Window,
    tray_state: tauri::State<'_, tray::TrayState>,
    splash_state: tauri::State<'_, splash::StartupSplashState>,
    log_streams: tauri::State<'_, Arc<LogStreamService>>,
) -> Result<(), String> {
    if window.label() == "main" {
        // 主窗口完成挂载后强制 watcher 重发一次设备快照，避免冷启动首帧推送在监听就绪前被消耗
        log_streams
            .device_watcher_resync
            .store(true, std::sync::atomic::Ordering::Release);
        if splash_state.is_active() {
            return Ok(());
        }
        tray_state.mark_main_window_revealed();
    }
    window.show().map_err(|e| e.to_string())?;
    let _ = window.set_focus();
    Ok(())
}

/// 接收前端上报的运行时错误信息并输出到标准错误流，便于本地调试定位。
/// 参数 `message` 为前端传入的错误详情文本。
#[tauri::command]
fn report_frontend_error(message: String) {
    // 仅输出标准错误流；前端自身已写入 clientErrors 有界缓冲，避免导出诊断包时出现双条重复
    eprintln!("[FRONTEND_ERROR] {message}");
}

/// 初始化并启动 Tauri 应用运行时。
/// 负责挂载系统插件、注册全局会话状态 `AppState`、配置 macOS 原生菜单、启动设备连接监听，并暴露所有 Tauri IPC 命令。
pub fn run() {
    #[cfg(target_os = "linux")]
    {
        init_linux_portable_xdg_dirs();
        init_linux_webkit_env();
    }

    let adb_service = Arc::new(AdbService::new());
    let log_stream_service = Arc::new(LogStreamService::new());
    let device_tools_state = Arc::new(DeviceToolsState::new());
    let storage_inspector_state = Arc::new(StorageInspectorState::new());
    let apk_inspector_state = Arc::new(ApkInspectorState::new());
    let app_state = AppState::from_services(
        Arc::clone(&adb_service),
        Arc::clone(&log_stream_service),
        Arc::clone(&device_tools_state),
        Arc::clone(&storage_inspector_state),
    );

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(adb_service)
        .manage(log_stream_service)
        .manage(device_tools_state)
        .manage(storage_inspector_state)
        .manage(apk_inspector_state)
        .manage(app_state)
        .manage(xlog::XlogJobRegistry::default())
        .manage(tray::TrayState::default())
        .manage(splash::StartupSplashState::default())
        .setup(|app| {
            // 在主窗口创建前读取并应用托盘/Dock 激活策略，避免开启「隐藏 Dock」时冷启动闪现 Dock 图标
            let initial_tray = tray::load_persisted_tray_config(app.handle());
            if let Err(e) = tray::apply_tray_mode(app.handle(), initial_tray, false) {
                eprintln!("[TRAY_INIT_WARN] {e}");
            }

            // 在主窗口创建前注入 Tauri resource_dir，避免前端首帧 IPC（如 set_adb_path）早于 resource_dir 就绪
            {
                use tauri::Manager;
                let adb = app.state::<Arc<AdbService>>();
                if let Ok(res_dir) = app.path().resource_dir()
                    && let Ok(mut guard) = adb.resource_dir.try_write()
                {
                    *guard = Some(res_dir);
                }
                let data_dir =
                    cached_portable_data_dir().or_else(|| app.path().app_data_dir().ok());
                let ca_base = data_dir
                    .clone()
                    .unwrap_or_else(|| {
                        std::env::temp_dir()
                            .join(format!("logcat-studio-proxy-ca-{}", std::process::id()))
                    })
                    .join("proxy-ca");
                // Map Local 黑名单覆盖 proxy-ca 及应用数据/配置目录（含 xlog-profiles.vault.*）
                let mut blocked_dirs = vec![ca_base.clone()];
                for dir in [data_dir, app.path().app_config_dir().ok()]
                    .into_iter()
                    .flatten()
                {
                    if !blocked_dirs.contains(&dir) {
                        blocked_dirs.push(dir);
                    }
                }
                app.manage(Arc::new(ProxyInspectorState::new(ca_base, blocked_dirs)));
            }

            // 显式创建主窗口，以便在绿色便携模式下于 WebView 初始化前注入同级 `data/` 数据目录，
            // 预设与默认暗色主题一致的背景色以降低 Windows WebView2 冷启动白闪，
            // 且仅在 macOS 上启用 Overlay 一体化标题栏（避免 Windows 出现顶栏行为差异）。
            #[cfg_attr(target_os = "linux", allow(unused_mut))]
            let mut win_builder = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("Logcat Studio")
            .inner_size(MAIN_WINDOW_INIT_SIZE.0, MAIN_WINDOW_INIT_SIZE.1)
            .min_inner_size(MAIN_WINDOW_MIN_SIZE.0, MAIN_WINDOW_MIN_SIZE.1)
            .visible(false)
            .background_color(tauri::window::Color(0x2b, 0x2d, 0x30, 0xff));

            #[cfg(target_os = "macos")]
            {
                win_builder = win_builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true);
            }

            #[cfg(not(target_os = "linux"))]
            if let Some(data_dir) = cached_portable_data_dir() {
                win_builder = win_builder.data_directory(data_dir);
            }

            let main_window = win_builder.build()?;
            if let Ok(actual) = main_window.theme() {
                let _ = main_window.set_background_color(Some(
                    tool_windows::resolve_window_bg_color("main", Some(actual)),
                ));
            }
            // 显窗及挂载启动卡前按主显示器可用工作区裁剪尺寸并居中，规避 Windows 小屏/高缩放超出屏幕
            fit_window_to_work_area(
                &main_window,
                None,
                MAIN_WINDOW_INIT_SIZE,
                MAIN_WINDOW_MIN_SIZE,
            );

            // 主窗口关闭请求按托盘模式决定隐藏驻留或真正退出；真正销毁时联动关闭全部五个独立工具窗口（storage / adb-tools / xlog / apk-inspector / network-proxy）
            {
                use tauri::Manager;
                let app_handle_for_close = app.handle().clone();
                main_window.on_window_event(move |ev| match ev {
                    tauri::WindowEvent::ThemeChanged(new_theme) => {
                        let app_bg = app_handle_for_close.clone();
                        let theme = *new_theme;
                        tauri::async_runtime::spawn(async move {
                            if let Some(w) = app_bg.get_webview_window("main") {
                                let _ = w.set_background_color(Some(
                                    tool_windows::resolve_window_bg_color("main", Some(theme)),
                                ));
                            }
                        });
                    }
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        let tray_state = app_handle_for_close.state::<tray::TrayState>();
                        if tray_state.should_hide_on_close() {
                            tray_state.mark_main_window_revealed();
                            api.prevent_close();
                            if let Some(w) = app_handle_for_close.get_webview_window("main") {
                                let _ = w.hide();
                            }
                        }
                    }
                    tauri::WindowEvent::Destroyed => {
                        splash::cleanup_splash_on_destroy(&app_handle_for_close);
                        app_handle_for_close
                            .state::<Arc<StorageInspectorState>>()
                            .storage_kv_dirty
                            .store(false, std::sync::atomic::Ordering::SeqCst);
                        for &label in TOOL_WINDOW_LABELS {
                            if let Some(sub_win) = app_handle_for_close.get_webview_window(label) {
                                let _ = sub_win.close();
                            }
                        }
                        // 主窗口销毁时同步关闭全部动态标签 `ios-mirror-*` 只读投屏预览窗口
                        for (label, win) in app_handle_for_close.webview_windows() {
                            if label.starts_with("ios-mirror-") {
                                let _ = win.close();
                            }
                        }
                    }
                    _ => {}
                });
            }

            // macOS / Windows：先弹出 IDEA 风格小屏启动卡，待前端首帧合成完成后由 `dismiss_startup_splash` 切大屏主窗口（4000ms 兜底防永久遮挡）。
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            {
                use tauri::Manager;
                let splash_state = app.state::<splash::StartupSplashState>();
                splash::attach_main_window_splash(&main_window, &splash_state);
                app.state::<tray::TrayState>().mark_main_window_revealed();
                if splash_state.is_active() {
                    let app_for_splash = app.handle().clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(4000)).await;
                        splash::dismiss_main_window_splash(app_for_splash, true).await;
                    });
                } else {
                    // 小屏启动卡异常创建失败时立即回退展示主窗口，避免用户干等兜底定时器
                    let _ = main_window.show();
                    let _ = main_window.set_focus();
                }
            }

            // Linux：规避 Wayland 下无边框窗口自居中限制，继续走主窗口内 HTML `#app-splash` + 1800ms 兜底显窗策略
            #[cfg(target_os = "linux")]
            {
                let fallback_win = main_window.clone();
                let app_for_fallback = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    use tauri::Manager;
                    tokio::time::sleep(std::time::Duration::from_millis(1800)).await;
                    let tray_state = app_for_fallback.state::<tray::TrayState>();
                    if !tray_state.is_main_window_revealed()
                        && !fallback_win.is_visible().unwrap_or(true)
                    {
                        tray_state.mark_main_window_revealed();
                        let _ = fallback_win.show();
                    }
                });
            }

            // macOS 需要显式注册包含 Edit/Window 的原生菜单，否则复制/粘贴等系统快捷键无法正常工作
            #[cfg(target_os = "macos")]
            {
                let app_menu = SubmenuBuilder::new(app, "Logcat Studio")
                    .about(None)
                    .separator()
                    .services()
                    .separator()
                    .hide()
                    .hide_others()
                    .show_all()
                    .separator()
                    .quit()
                    .build()?;

                let edit_menu = SubmenuBuilder::new(app, "Edit")
                    .undo()
                    .redo()
                    .separator()
                    .cut()
                    .copy()
                    .paste()
                    .select_all()
                    .build()?;

                // 注意：刻意不注册 `.close_window()`，避免 macOS 原生菜单在进入 WebView 前劫持 Cmd+W，
                // 让 Cmd+W 透传给前端 `useGlobalShortcuts`（仅关闭当前分屏/标签页，不关闭主窗口）。
                let window_menu = SubmenuBuilder::new(app, "Window")
                    .minimize()
                    .maximize()
                    .build()?;

                let menu = MenuBuilder::new(app)
                    .items(&[&app_menu, &edit_menu, &window_menu])
                    .build()?;
                app.set_menu(menu)?;
            }

            // 预热 macOS CoreMediaIO 屏幕采集插件，降低首次 iOS 录屏/预览时未及时发现设备的概率
            crate::ios::macos_capture::prewarm_macos_capture();

            // 启动后台设备轮询任务，及时向前端推送设备插拔与状态变更
            let shutdown_rx = {
                use tauri::Manager;
                app.state::<Arc<LogStreamService>>().shutdown_tx.subscribe()
            };
            start_device_watcher(app.handle().clone(), shutdown_rx);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            report_frontend_error,
            tool_windows::set_window_theme,
            portable::open_external_url,
            portable::open_log_url,
            tray::set_app_tray_mode,
            show_main_window,
            splash::dismiss_startup_splash,
            tool_windows::open_storage_window,
            tool_windows::close_storage_window,
            tool_windows::set_storage_window_dirty,
            tool_windows::take_pending_storage_launch,
            tool_windows::open_adb_tools_window,
            tool_windows::close_adb_tools_window,
            tool_windows::take_pending_adb_tools_launch,
            tool_windows::filter_package_in_main,
            tool_windows::open_xlog_window,
            tool_windows::close_xlog_window,
            tool_windows::take_pending_xlog_launch,
            tool_windows::open_apk_inspector_window,
            tool_windows::close_apk_inspector_window,
            tool_windows::take_pending_apk_inspector_launch,
            detect_jadx,
            set_jadx_path,
            apk_get_mapping_status,
            apk_open_local,
            apk_pull_from_device,
            apk_close_session,
            apk_search_classes,
            apk_search_workspace,
            apk_get_class_detail,
            apk_diagnose_symbol,
            apk_decompile_class,
            apk_open_in_jadx_gui,
            apk_save_apk,
            apk_start_full_export,
            apk_cancel_full_export,
            apk_get_full_export_status,
            apk_start_workspace_decompile,
            apk_cancel_workspace_decompile,
            apk_get_workspace_decompile_status,
            apk_analyze_package,
            apk_preview_archive_entry,
            apk_inspect_arsc_entries,
            apk_inspect_native_origin,
            apk_compare_with_file,
            tool_windows::open_network_proxy_window,
            tool_windows::close_network_proxy_window,
            tool_windows::take_pending_proxy_launch,
            proxy_get_status,
            proxy_start,
            proxy_stop,
            proxy_update_policy,
            proxy_update_debug_config,
            proxy_list_breakpoints,
            proxy_resolve_breakpoint,
            proxy_replay_request,
            proxy_list_flows,
            proxy_get_flow_detail,
            proxy_clear_flows,
            proxy_export_har,
            proxy_export_flow_body,
            proxy_export_ca,
            proxy_check_device_ca,
            proxy_install_device_ca,
            proxy_reset_ca,
            proxy_check_app_trust,
            proxy_jump_to_logcat,
            tool_windows::open_log_file_in_main,
            storage_list_app_files,
            storage_open_sqlite,
            storage_query_sqlite_table,
            storage_exec_sqlite_sql,
            storage_export_file,
            storage_read_kv_file,
            storage_write_kv_file,
            set_adb_path,
            detect_scrcpy,
            launch_scrcpy,
            open_device_screen_mirror,
            close_device_screen_mirror,
            ios_mirror_window_ready,
            list_device_screen_mirrors,
            list_connected_devices,
            get_host_capabilities,
            get_ios_backend_status,
            pair_ios_device,
            set_ios_ddi_dir,
            set_ios_enabled,
            list_mdns_devices,
            switch_usb_to_wifi,
            get_foreground_package,
            wifi_adb_connect,
            wifi_adb_pair,
            start_device_stream,
            restart_device_stream,
            clear_stream_buffer,
            dispose_panes,
            set_package_aliases,
            set_max_buffer_mb,
            get_installed_packages,
            sync_pane_query,
            get_pane_slice,
            get_pane_crashes,
            resolve_chunked_json,
            resolve_entry_indices,
            get_latest_entry_id,
            find_in_pane,
            find_index_by_timestamp,
            load_mapping_file,
            retrace_text,
            detect_project_packages,
            get_autocomplete_suggestions,
            export_pane_logs,
            export_windows_ios_setup_script,
            import_logcat_file,
            remove_offline_device,
            write_export_text_file,
            write_text_file,
            read_text_file,
            open_in_external_editor,
            process_debug_action,
            adb_list_packages,
            adb_get_app_labels,
            adb_get_package_info,
            adb_get_package_timestamps,
            adb_detect_host_proxy,
            adb_install_apk,
            adb_uninstall_package,
            adb_pull_apk,
            adb_open_app_settings,
            adb_get_device_overview,
            adb_set_dev_toggle,
            adb_get_top_activity,
            adb_quick_action,
            adb_start_bugreport,
            adb_cancel_bugreport,
            adb_get_active_bugreports,
            adb_fs_list,
            adb_fs_read_preview,
            adb_fs_pull,
            adb_fs_push,
            adb_fs_mkdir,
            adb_fs_rename,
            adb_fs_delete,
            adb_pull_device_clipboard,
            adb_push_device_clipboard,
            take_device_screenshot,
            save_base64_png,
            copy_base64_png_to_clipboard,
            copy_text_to_clipboard,
            start_screen_record,
            finish_screen_record,
            stop_screen_record,
            xlog::scan_xlog_target,
            xlog::decode_xlog_files,
            xlog::cancel_xlog_decode,
            xlog_vault::xlog_list_profiles,
            xlog_vault::xlog_save_profile,
            xlog_vault::xlog_delete_profile,
            xlog_vault::xlog_migrate_legacy_profiles,
            reveal_in_file_manager,
            collect_diagnostics_info,
            update::fetch_latest_release_tag,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // 真正退出请求到达时标记退出态，放行后续 CloseRequested 事件
            if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
                use tauri::Manager;
                app_handle.state::<tray::TrayState>().mark_quitting();
            }
            // macOS 点击 Dock/重新激活应用时若所有窗口已隐藏，自动恢复主窗口
            #[cfg(target_os = "macos")]
            if matches!(
                event,
                tauri::RunEvent::Reopen {
                    has_visible_windows: false,
                    ..
                }
            ) {
                tray::show_main_window_and_focus(app_handle);
            }
            // 应用退出时有界等待并清理所有实时日志流与录屏子进程，防止 Windows 平台残留孤儿 adb.exe
            if matches!(event, tauri::RunEvent::Exit) {
                use tauri::Manager;
                app_handle.state::<xlog::XlogJobRegistry>().cancel_all();
                let state = app_handle.state::<AppState>();
                // 注意：`tokio::time::timeout` 在构造时即需要处于 Tokio 运行时上下文，
                // 必须放进 `block_on` 的 async 块内创建，否则在主线程调用会 panic（panic=abort 导致“意外退出”）
                tauri::async_runtime::block_on(async {
                    let _ = state.log_streams.shutdown_tx.send(true);
                    let deadline =
                        tokio::time::Instant::now() + std::time::Duration::from_millis(450);
                    let drained: Vec<_> = tokio::time::timeout_at(deadline, async {
                        let mut streams = state.log_streams.streams.lock().await;
                        streams.drain().map(|(_, s)| s).collect::<Vec<_>>()
                    })
                    .await
                    .unwrap_or_default();
                    let mut handles = Vec::new();
                    let mut pending_stores = Vec::new();
                    // 先对全部流做非阻塞 try_lock，避免单条卡住的流饿死后续流的 cancel_tx 与 abort
                    for store_arc in drained {
                        if let Ok(mut guard) = store_arc.try_lock() {
                            if let Some(tx) = guard.cancel_tx.take() {
                                let _ = tx.send(true);
                            }
                            if let Some(h) = guard.reader_handle.take() {
                                handles.push(h);
                            }
                            if let Some(h) = guard.tracker_handle.take() {
                                handles.push(h);
                            }
                        } else {
                            pending_stores.push(store_arc);
                        }
                    }
                    let _ = tokio::time::timeout_at(deadline, async {
                        for store_arc in pending_stores {
                            let mut guard = store_arc.lock().await;
                            if let Some(tx) = guard.cancel_tx.take() {
                                let _ = tx.send(true);
                            }
                            if let Some(h) = guard.reader_handle.take() {
                                handles.push(h);
                            }
                            if let Some(h) = guard.tracker_handle.take() {
                                handles.push(h);
                            }
                        }
                    })
                    .await;
                    let mut aborted = Vec::new();
                    for mut h in handles {
                        let remaining =
                            deadline.saturating_duration_since(tokio::time::Instant::now());
                        if remaining.is_zero()
                            || tokio::time::timeout(remaining, &mut h).await.is_err()
                        {
                            // 超时后显式终止仍在运行的 reader/tracker 任务，减少 Windows 退出残留孤儿 adb.exe 概率
                            h.abort();
                            aborted.push(h);
                        }
                    }
                    // 对已 abort 的任务给予极短收尾窗口（总计 50ms），让 kill_on_drop 尽量在进程退出前完成
                    if !aborted.is_empty() {
                        let abort_deadline =
                            tokio::time::Instant::now() + std::time::Duration::from_millis(50);
                        for mut h in aborted {
                            let rem = abort_deadline
                                .saturating_duration_since(tokio::time::Instant::now());
                            if rem.is_zero() {
                                break;
                            }
                            let _ = tokio::time::timeout(rem, &mut h).await;
                        }
                    }
                    let apk_state = app_handle.state::<Arc<ApkInspectorState>>();
                    let proxy_state = app_handle.state::<Arc<ProxyInspectorState>>();
                    let adb_state = app_handle.state::<Arc<AdbService>>();
                    let _ = tokio::time::timeout(std::time::Duration::from_millis(1200), async {
                        tokio::join!(
                            cleanup_screen_records_async(&state),
                            cleanup_scrcpy_sessions_async(&state),
                            cleanup_storage_snapshots_async(&state),
                            cleanup_bugreport_jobs_async(&state),
                            cleanup_apk_inspector_async(&apk_state),
                            cleanup_proxy_async(&proxy_state, &adb_state),
                            ios::display_stream::cleanup_display_sessions_async(),
                        );
                    })
                    .await;
                });
                cleanup_explorer_temp_dir_on_exit();
                cleanup_storage_temp_dir_on_exit();
                cleanup_bugreport_temp_dir_on_exit();
                cleanup_apk_inspector_temp_dir_on_exit();
                ios::macos_capture::cleanup_ios_captures_on_exit();
                ios::display_stream::cleanup_display_sessions_on_exit();
            }
        });
}
