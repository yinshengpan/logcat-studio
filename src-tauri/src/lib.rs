mod adb;
mod logcat_io;
mod models;
mod parser;
mod query;
mod session;

use session::{
    clear_stream_buffer, copy_base64_png_to_clipboard, export_pane_logs, find_in_pane,
    get_adb_status, get_autocomplete_suggestions, get_installed_packages, get_latest_entry_id,
    get_pane_slice, import_logcat_file, list_connected_devices, restart_device_stream,
    save_base64_png, set_adb_path, set_max_buffer_mb, set_package_aliases, start_device_stream,
    start_device_watcher, start_screen_record, stop_screen_record, sync_pane_query,
    take_device_screenshot, wifi_adb_connect, wifi_adb_pair, AppState,
};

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
            set_package_aliases,
            set_max_buffer_mb,
            get_installed_packages,
            sync_pane_query,
            get_pane_slice,
            get_latest_entry_id,
            find_in_pane,
            get_autocomplete_suggestions,
            export_pane_logs,
            import_logcat_file,
            take_device_screenshot,
            save_base64_png,
            copy_base64_png_to_clipboard,
            start_screen_record,
            stop_screen_record,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
