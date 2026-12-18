mod adb;
mod logcat_io;
mod models;
mod parser;
mod project;
mod query;
mod retrace;
mod session;

use session::{
    clear_stream_buffer, copy_base64_png_to_clipboard, detect_project_packages, dispose_panes,
    export_pane_logs, load_mapping_file, retrace_text,
    find_in_pane, find_index_by_timestamp, get_adb_status, get_autocomplete_suggestions, get_installed_packages,
    get_latest_entry_id, get_pane_crashes, get_pane_slice, import_logcat_file, list_connected_devices,
    open_in_external_editor, process_debug_action, restart_device_stream, save_base64_png, set_adb_path,
    set_max_buffer_mb, set_package_aliases, start_device_stream, start_device_watcher,
    start_screen_record, stop_screen_record, sync_pane_query, take_device_screenshot,
    wifi_adb_connect, wifi_adb_pair, AppState,
};
#[cfg(target_os = "macos")]
use tauri::menu::{MenuBuilder, SubmenuBuilder};

#[tauri::command]
fn report_frontend_error(message: String) {
    eprintln!("[FRONTEND_ERROR] {message}");
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::new())
        .setup(|app| {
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

            start_device_watcher(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            report_frontend_error,
            get_adb_status,
            set_adb_path,
            list_connected_devices,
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
            get_latest_entry_id,
            find_in_pane,
            find_index_by_timestamp,
            load_mapping_file,
            retrace_text,
            detect_project_packages,
            get_autocomplete_suggestions,
            export_pane_logs,
            import_logcat_file,
            open_in_external_editor,
            process_debug_action,
            take_device_screenshot,
            save_base64_png,
            copy_base64_png_to_clipboard,
            start_screen_record,
            stop_screen_record,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
