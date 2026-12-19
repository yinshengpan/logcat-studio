//! Logcat Studio 后端核心库，负责组织子模块、初始化 Tauri 应用上下文与系统菜单，并注册前端 IPC 命令。

mod adb;
mod logcat_io;
mod models;
mod parser;
mod project;
mod query;
mod retrace;
mod session;

use session::{
    clear_stream_buffer, copy_base64_png_to_clipboard, copy_text_to_clipboard, detect_project_packages,
    dispose_panes, export_pane_logs, load_mapping_file, retrace_text,
    find_in_pane, find_index_by_timestamp, find_next_stacktrace, get_adb_status,
    get_autocomplete_suggestions, get_foreground_package, get_installed_packages,
    get_latest_entry_id, get_pane_crashes, get_pane_slice, import_logcat_file,
    list_connected_devices, list_mdns_devices, open_in_external_editor, process_debug_action,
    read_text_file, remove_offline_device, restart_device_stream, save_base64_png, set_adb_path,
    set_max_buffer_mb, set_package_aliases, start_device_stream, start_device_watcher,
    start_screen_record, stop_screen_record, switch_usb_to_wifi, sync_pane_query,
    take_device_screenshot, wifi_adb_connect, wifi_adb_pair, write_text_file, AppState,
};
#[cfg(target_os = "macos")]
use tauri::menu::{MenuBuilder, SubmenuBuilder};

/// 同步原生窗口主题（Windows 原生标题栏与边框可随应用深/浅色自动切换）。
#[tauri::command]
fn set_window_theme(window: tauri::Window, theme: String) -> Result<(), String> {
    let target = match theme.to_ascii_lowercase().as_str() {
        "dark" => Some(tauri::Theme::Dark),
        "light" => Some(tauri::Theme::Light),
        _ => None,
    };
    window.set_theme(target).map_err(|e| e.to_string())
}

/// 接收前端上报的运行时错误信息并输出到标准错误流，便于本地调试定位。
/// 参数 `message` 为前端传入的错误详情文本。
#[tauri::command]
fn report_frontend_error(message: String) {
    eprintln!("[FRONTEND_ERROR] {message}");
}

/// 初始化并启动 Tauri 应用运行时。
/// 负责挂载系统插件、注册全局会话状态 `AppState`、配置 macOS 原生菜单、启动设备连接监听，并暴露所有 Tauri IPC 命令。
/// 注意点：移动端目标平台会通过 `mobile_entry_point` 属性接入。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::new())
        .setup(|app| {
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

                let window_menu = SubmenuBuilder::new(app, "Window")
                    .minimize()
                    .maximize()
                    .separator()
                    .close_window()
                    .build()?;

                let menu = MenuBuilder::new(app)
                    .items(&[&app_menu, &edit_menu, &window_menu])
                    .build()?;
                app.set_menu(menu)?;
            }

            // 启动后台设备轮询任务，及时向前端推送设备插拔与状态变更
            start_device_watcher(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            report_frontend_error,
            set_window_theme,
            get_adb_status,
            set_adb_path,
            list_connected_devices,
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
            find_next_stacktrace,
            get_latest_entry_id,
            find_in_pane,
            find_index_by_timestamp,
            load_mapping_file,
            retrace_text,
            detect_project_packages,
            get_autocomplete_suggestions,
            export_pane_logs,
            import_logcat_file,
            remove_offline_device,
            write_text_file,
            read_text_file,
            open_in_external_editor,
            process_debug_action,
            take_device_screenshot,
            save_base64_png,
            copy_base64_png_to_clipboard,
            copy_text_to_clipboard,
            start_screen_record,
            stop_screen_record,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // 应用退出时清理所有实时日志流与录屏子进程，防止 Windows 平台残留孤儿 adb.exe
            if matches!(event, tauri::RunEvent::Exit) {
                use tauri::Manager;
                let state = app_handle.state::<AppState>();
                if let Ok(mut streams) = state.streams.try_lock() {
                    for (_, store_arc) in streams.drain() {
                        if let Ok(mut guard) = store_arc.try_lock() {
                            if let Some(tx) = guard.cancel_tx.take() {
                                let _ = tx.send(true);
                            }
                        }
                    }
                }
                if let Ok(mut recs) = state.screen_records.try_lock() {
                    for (_, mut session) in recs.drain() {
                        let _ = session.child.start_kill();
                    }
                }
            }
        });
}
