pub mod archive;
pub mod commands;
pub mod data;
pub mod db;
pub mod domain;
pub mod error;
pub mod gateway;
pub mod imaging;
pub mod library;
pub mod metadata;
pub mod pricing;
pub mod protocol;
pub mod queue;
pub mod studio;
pub mod tags;
pub mod vault;
pub mod vibe;
pub mod xy;

pub use error::{StudioError, StudioResult};
use std::sync::Arc;
pub use studio::StudioCore;
use tauri::Manager;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let core = StudioCore::new(
                db::StudioDb::open(dir.join("studio.sqlite"))?,
                Arc::new(vault::OsKeyringVault),
                Arc::new(gateway::HttpNovelAiGateway::new()?),
            )?;
            app.manage(core);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_bootstrap_state,
            commands::save_api_token,
            commands::clear_api_token,
            commands::refresh_account_state,
            commands::update_settings
        ])
        .run(tauri::generate_context!())
        .expect("failed to run NAI Local Studio");
}
