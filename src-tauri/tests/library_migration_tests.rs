use nai_studio::{
    db::StudioDb, domain::QueueStatus, gateway::FakeNovelAiGateway, vault::MemoryCredentialVault,
    StudioCore, StudioError,
};
use rusqlite::Connection;
use serde_json::json;
use std::{fs, sync::Arc};
use tempfile::tempdir;

#[tokio::test]
async fn v3_staged_image_with_legacy_characters_recovers_locally_after_upgrade() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("studio.sqlite");
    let png = include_bytes!("../icons/32x32.png").as_slice();
    // Preserve the pre-wardrobe JSON shape on both sides of an interrupted run.
    let character = json!({
        "prompt": "silver hair", "uc": "hat", "enabled": true, "position": {"x": 0.2, "y": 0.4}
    });
    let item = json!({
        "id": "legacy", "status": "Running", "estimatedAnlas": 10, "createdAt": 1234,
        "recipe": {"prompt": "night", "effort": "high", "characters": [character]},
        "resolved": {
            "prompt": "night", "negativePrompt": "noise", "seed": 42, "characters": [character]
        },
        "archivedImageIds": []
    });
    {
        let db = StudioDb::open(&path).unwrap();
        let conn = db.connection();
        conn.execute_batch(
            "DROP TABLE text_presets;
             UPDATE settings SET request_interval_ms = 345;
             PRAGMA user_version = 3;",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO queue_items (id, status, item_json) VALUES ('legacy', 'Running', ?1)",
            [item.to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO queue_archive_jobs VALUES ('legacy', 'nai-diffusion-5-full', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO queue_archive_samples (item_id, ordinal, archive_id, png)
             VALUES ('legacy', 0, 'saved-png', ?1)",
            [png],
        )
        .unwrap();
    }
    let gateway = Arc::new(FakeNovelAiGateway::default());
    let core = StudioCore::new(
        StudioDb::open(&path).unwrap(),
        Arc::new(MemoryCredentialVault::default()),
        gateway.clone(),
    )
    .unwrap()
    .with_default_archive_dir(dir.path().join("archive"));
    assert_eq!(core.settings().request_interval_ms, 345);
    assert!(core.list_text_presets().unwrap().is_empty());
    assert_eq!(
        core.list_queue().unwrap()[0].status,
        QueueStatus::MaybeProcessed
    );
    assert!(core.queue_item_has_staged_images("legacy").unwrap());
    core.retry_queue_item("legacy", None).unwrap();
    core.wait_for_queue_idle().await;
    assert_eq!(core.list_queue().unwrap()[0].status, QueueStatus::Completed);
    assert!(!core.queue_item_has_staged_images("legacy").unwrap());
    let gallery = core
        .list_archived_images(None, None, None, false, 10, 0)
        .unwrap();
    assert_eq!(gallery.len(), 1);
    let image = &gallery[0];
    assert_eq!(image.id, "saved-png");
    assert_eq!(image.seed, 42);
    assert_eq!(
        serde_json::to_value(&image.recipe.characters[0]).unwrap(),
        character
    );
    assert_eq!(image.resolved.characters, image.recipe.characters);
    assert_eq!(fs::read(&image.path).unwrap(), png);
    assert!(gateway.calls().is_empty());
}

#[test]
fn incompatible_presets_table_does_not_commit_an_unusable_schema_upgrade() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("studio.sqlite");
    {
        let db = StudioDb::open(&path).unwrap();
        // The columns exist, but a case-sensitive unique key would let two
        // copies of the same preset name through on desktop.
        db.connection()
            .execute_batch(
                "DROP TABLE text_presets;
                 CREATE TABLE text_presets (
                     id TEXT PRIMARY KEY, kind TEXT, name TEXT, prompt TEXT, negative_prompt TEXT,
                     UNIQUE (kind, name)
                 );
                 INSERT INTO text_presets VALUES ('a', 'artist', 'Ink', 'keep', '');
                 PRAGMA user_version = 3;",
            )
            .unwrap();
    }
    assert!(matches!(StudioDb::open(&path), Err(StudioError::Database)));
    let conn = Connection::open(path).unwrap();
    assert_eq!(
        conn.pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))
            .unwrap(),
        3
    );
    assert_eq!(
        conn.query_row("SELECT prompt FROM text_presets", [], |row| row
            .get::<_, String>(0))
            .unwrap(),
        "keep"
    );
}
