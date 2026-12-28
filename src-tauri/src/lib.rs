#[cfg(windows)]
mod overlay;

// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().plugin(tauri_plugin_opener::init());

    #[cfg(windows)]
    let builder = builder
        .invoke_handler(tauri::generate_handler![
            greet,
            overlay::diagnostics::overlay_activity,
            overlay::overlay_basics,
            overlay::set_overlay_hitbox,
            overlay::move_creature,
            overlay::terrain_interest,
            overlay::tray::watch_overlay,
            overlay::tray::watch_playground
        ])
        .setup(overlay::setup);

    #[cfg(not(windows))]
    let builder = builder.invoke_handler(tauri::generate_handler![greet]);

    builder
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
