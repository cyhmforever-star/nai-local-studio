use nai_studio::{
    db::StudioDb,
    domain::{
        EncodedVibePayload, GenerationRecipe, ModelId, QueueItem, QueueStatus, StudioSettings,
        VibeItem,
    },
    gateway::FakeNovelAiGateway,
    queue::store::insert_queue_items,
    studio::StudioCore,
    vault::MemoryCredentialVault,
    vibe::{image_sha256, params_key, VibeCache},
    StudioError,
};
use std::sync::Arc;
use tempfile::tempdir;

const MODEL: ModelId = ModelId::V45Full;
const TOKEN: &str = "pst-unit-test-fixture-only-000000";

#[tokio::test]
async fn wire_equivalent_masks_share_the_paid_reservation_and_completed_cache() {
    let masks = ["YQ==", "data:image/png;base64,YQ==\n", "Y Q==\r\n"];
    // A portable file hashes its stored text, not the wire form.
    assert_ne!(
        params_key(1.0, Some(masks[0])),
        params_key(1.0, Some(masks[1]))
    );
    for ambiguous in [true, false] {
        let temp = tempdir().unwrap();
        let gateway = FakeNovelAiGateway::default();
        gateway.set_vibe(if ambiguous {
            Err(StudioError::HttpStatus(408))
        } else {
            Ok(EncodedVibePayload {
                model: MODEL,
                params_sha256: String::new(),
                encoding: "cached-vector".into(),
            })
        });
        for mask in masks {
            let db = StudioDb::open(temp.path().join("test.sqlite")).unwrap();
            let result = VibeCache::new(&db, &gateway)
                .encode_or_get_cached_vibe(TOKEN, MODEL, b"source", 1.0, Some(mask))
                .await;
            if ambiguous {
                assert!(matches!(result, Err(StudioError::MaybeProcessed(_))));
            } else {
                assert_eq!(result.unwrap().encoding, "cached-vector");
            }
        }
        assert_eq!(gateway.calls().len(), 1);
    }
}

#[tokio::test]
async fn wrapped_mask_v2_cache_hit_does_not_require_a_new_encoding() {
    let mask = "YQ==\n";
    let db = StudioDb::in_memory().unwrap();
    db.connection().execute(
        "INSERT INTO vibe_cache(image_sha256, model, params_sha256, encoding) VALUES (?1, ?2, ?3, 'legacy-vector')",
        rusqlite::params![image_sha256(b"source"), MODEL.as_str(), params_key(1.0, Some(&image_sha256(mask.as_bytes())))],
    ).unwrap();
    let gateway = FakeNovelAiGateway::default();
    let hit = VibeCache::new(&db, &gateway)
        .encode_or_get_cached_vibe(TOKEN, MODEL, b"source", 1.0, Some(mask))
        .await
        .unwrap();
    assert_eq!(hit.encoding, "legacy-vector");
    assert!(gateway.calls().is_empty());
}

#[tokio::test]
async fn legacy_ambiguous_encoding_is_not_reposted_by_resume_after_migration() {
    for status in [QueueStatus::MaybeProcessed, QueueStatus::Running] {
        let temp = tempdir().unwrap();
        let path = temp.path().join("test.sqlite");
        let db = StudioDb::open(&path).unwrap();
        let recipe = GenerationRecipe {
            model: MODEL,
            vibes: vec![VibeItem {
                id: "local".into(),
                name: "Test".into(),
                image_base64: Some("YQ==".into()),
                thumbnail: None,
                information_extracted: 1.0,
                strength: 0.5,
                mask: Some("Yg==".into()),
                encodings: vec![],
                enabled: true,
            }],
            ..Default::default()
        };
        let item = QueueItem {
            id: "ambiguous".into(),
            recipe: recipe.clone(),
            resolved: None,
            status,
            estimated_anlas: 1,
            error: Some("Vibe encoding HTTP 502".into()),
            sweep_id: None,
            archived_image_ids: vec![],
            created_at: 0,
        };
        let paused = QueueItem {
            id: "paused".into(),
            status: QueueStatus::Paused,
            error: None,
            ..item.clone()
        };
        insert_queue_items(&db, &[item, paused]).unwrap();
        db.connection()
            .execute_batch("DROP TABLE vibe_encode_reservations; PRAGMA user_version = 2;")
            .unwrap();
        drop(db);
        let gateway = Arc::new(FakeNovelAiGateway::default());
        let core = StudioCore::new(
            StudioDb::open(&path).unwrap(),
            Arc::new(MemoryCredentialVault::default()),
            gateway.clone(),
        )
        .unwrap()
        .with_default_archive_dir(temp.path().join("archive"));
        core.save_api_token(TOKEN).unwrap();
        core.update_settings(StudioSettings {
            anlas_guardrail_enabled: false,
            request_interval_ms: 0,
            ..core.settings()
        })
        .unwrap();
        assert!(matches!(
            core.resume_queue(None),
            Err(StudioError::MaybeProcessed(_))
        ));
        assert!(matches!(
            core.enqueue_generation(recipe, 1, None),
            Err(StudioError::MaybeProcessed(_))
        ));
        core.wait_for_queue_idle().await;
        assert!(gateway.calls().is_empty());
    }
}
