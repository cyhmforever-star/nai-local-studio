pub mod agy;
pub mod archive;
pub mod commands;
pub mod data;
pub mod db;
pub mod domain;
pub mod error;
mod export;
pub mod gateway;
pub mod imaging;
pub mod library;
pub mod metadata;
pub mod pricing;
pub mod protocol;
pub mod queue;
pub mod retouch;
pub mod retouch_history;
pub mod retouch_pixels;
pub mod retouch_tools;
pub mod studio;
pub mod tags;
mod updater;
pub mod vault;
pub mod vibe;
pub mod xy;

pub use error::{StudioError, StudioResult};
use std::sync::Arc;
pub use studio::StudioCore;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(updater::Updates::default())
        .manage(agy::Assistant::default())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let db = match db::StudioDb::open(dir.join("studio.sqlite")) {
                Ok(db) => db,
                Err(StudioError::DatabaseInUse) => {
                    if let Some(window) = app.get_webview_window("main") {
                        window.hide()?;
                    }
                    let handle = app.handle().clone();
                    app.dialog()
                        .message("工作室已在运行，请切换到已打开的窗口。")
                        .show(move |_| handle.exit(0));
                    return Ok(());
                }
                Err(err) => return Err(err.into()),
            };
            let sink = Arc::new(commands::TauriEventSink::new(app.handle().clone()));
            let core = StudioCore::new(
                db,
                Arc::new(vault::OsKeyringVault),
                Arc::new(gateway::HttpNovelAiGateway::new()?),
            )?
            .with_default_archive_dir(dir.join("archive"))
            .with_event_sink(sink);
            app.manage(core);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            updater::check_for_update,
            updater::install_update,
            commands::get_bootstrap_state,
            commands::save_api_token,
            commands::clear_api_token,
            commands::refresh_account_state,
            commands::update_settings,
            agy::ask_assistant,
            agy::cancel_assistant,
            commands::estimate_retouch_cost,
            commands::enqueue_retouch,
            commands::retouch_history,
            commands::retouch_version,
            commands::retouch_source,
            commands::set_retouch_gallery,
            commands::delete_retouch_versions,
            commands::estimate_cost,
            commands::estimate_xy_cost,
            commands::enqueue_generation,
            commands::enqueue_xy_sweep,
            commands::list_queue,
            commands::pause_queue,
            commands::resume_queue,
            commands::cancel_queue_item,
            commands::retry_queue_item,
            commands::remove_queue_item,
            commands::clear_finished_queue,
            commands::prepare_vibe_from_image,
            commands::import_vibe_file,
            commands::export_vibe_bundle,
            export::save_vibe_bundle,
            export::save_archived_vibe_png,
            commands::reverse_import_image,
            commands::list_archived_images,
            commands::read_archive_thumbnail,
            commands::get_archive_details,
            commands::get_archived_recipe,
            commands::read_archived_image_data_url,
            commands::toggle_archived_star,
            commands::delete_archived_image,
            commands::reindex_archive,
            commands::list_snippets,
            commands::upsert_snippet,
            commands::delete_snippet,
            commands::list_text_presets,
            commands::upsert_text_preset,
            commands::delete_text_preset,
            commands::list_character_cards,
            commands::upsert_character_card,
            commands::delete_character_card,
            commands::list_wildcards,
            commands::upsert_wildcard,
            commands::delete_wildcard,
            commands::suggest_tags,
            commands::adjust_tag_weight,
        ])
        .run(tauri::generate_context!())
        .expect("failed to run NAI Local Studio");
}
