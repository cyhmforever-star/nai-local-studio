use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageBuffer, ImageFormat, Rgba};
use nai_studio::{
    db::StudioDb,
    domain::{
        AccountState, EncodedVibePayload, GeneratedArtifact, GenerationRecipe, ModelId,
        QueueStatus, StudioSettings,
    },
    gateway::{FakeNovelAiGateway, GatewayCall, NovelAiGateway},
    studio::StudioCore,
    vault::MemoryCredentialVault,
    vibe::{image_sha256, params_sha256, VibeCache},
    StudioError, StudioResult,
};
use std::{fs, future::pending, io::Cursor, path::Path, sync::Arc, time::Duration};
use tempfile::TempDir;
use tokio::sync::Notify;

const FAKE_TOKEN: &str = "pst-unit-test-fixture-only-000000";

fn open(dir: &Path, gateway: &Arc<FakeNovelAiGateway>) -> StudioCore {
    StudioCore::new(
        StudioDb::open(dir.join("studio.sqlite")).unwrap(),
        Arc::new(MemoryCredentialVault::default()),
        gateway.clone(),
    )
    .unwrap()
    .with_default_archive_dir(dir.join("archive"))
    .with_retry_base_backoff(Duration::ZERO)
}

fn png(color: u8) -> Vec<u8> {
    let mut out = Cursor::new(Vec::new());
    ImageBuffer::from_pixel(8, 8, Rgba([color, 0, 0, 255]))
        .write_to(&mut out, ImageFormat::Png)
        .unwrap();
    out.into_inner()
}

#[tokio::test]
async fn ambiguous_vibe_is_blocked_on_resume_in_new_batches_and_after_reopen() {
    for error in [
        StudioError::HttpStatus(408),
        StudioError::HttpStatus(502),
        StudioError::Network,
    ] {
        let dir = TempDir::new().unwrap();
        let gateway = Arc::new(FakeNovelAiGateway::default());
        let core = open(dir.path(), &gateway);
        core.save_api_token(FAKE_TOKEN).unwrap();
        core.update_settings(StudioSettings {
            anlas_guardrail_enabled: false,
            request_interval_ms: 0,
            ..core.settings()
        })
        .unwrap();
        let recipe = GenerationRecipe {
            model: ModelId::V45Full,
            vibes: vec![core
                .prepare_vibe_from_image(STANDARD.encode(png(1)), "Test".into(), 1.0, 0.5)
                .unwrap()],
            ..Default::default()
        };
        gateway.set_vibe(Err(error));
        let batch = core.enqueue_generation(recipe.clone(), 2, None).unwrap();
        core.wait_for_queue_idle().await;
        assert_eq!(
            core.list_queue().unwrap()[0].status,
            QueueStatus::MaybeProcessed
        );
        gateway.set_vibe(Ok(EncodedVibePayload {
            model: ModelId::V45Full,
            params_sha256: String::new(),
            encoding: "test-vector".into(),
        }));
        assert!(matches!(
            core.resume_queue(None),
            Err(StudioError::MaybeProcessed(_))
        ));
        assert!(matches!(
            core.retry_queue_item(&batch[0].id, None),
            Err(StudioError::MaybeProcessed(_))
        ));
        assert!(matches!(
            core.enqueue_generation(recipe.clone(), 1, None),
            Err(StudioError::MaybeProcessed(_))
        ));
        drop(core);
        let core = open(dir.path(), &gateway);
        core.save_api_token(FAKE_TOKEN).unwrap();
        assert!(matches!(
            core.resume_queue(None),
            Err(StudioError::MaybeProcessed(_))
        ));
        assert!(matches!(
            core.enqueue_generation(recipe, 1, None),
            Err(StudioError::MaybeProcessed(_))
        ));
        assert_eq!(
            gateway
                .calls()
                .iter()
                .filter(|call| matches!(call, GatewayCall::EncodeVibe { .. }))
                .count(),
            1
        );
        assert!(!gateway
            .calls()
            .iter()
            .any(|call| matches!(call, GatewayCall::GenerateImage { .. })));
    }
}

#[derive(Default)]
struct HeldEncoding {
    received: Notify,
    fake: FakeNovelAiGateway,
}

#[async_trait::async_trait]
impl NovelAiGateway for HeldEncoding {
    async fn fetch_account_state(&self, token: &str) -> StudioResult<AccountState> {
        self.fake.fetch_account_state(token).await
    }

    async fn encode_vibe(
        &self,
        token: &str,
        model: ModelId,
        bytes: &[u8],
        info: f64,
        mask: Option<&str>,
    ) -> StudioResult<EncodedVibePayload> {
        let _ = self.fake.encode_vibe(token, model, bytes, info, mask).await;
        self.received.notify_one();
        pending().await
    }
}

#[tokio::test]
async fn dropping_an_inflight_vibe_future_leaves_a_reservation_after_reopen() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("studio.sqlite");
    let db = StudioDb::open(&path).unwrap();
    let gateway = HeldEncoding::default();
    let bytes = png(17);
    let cache = VibeCache::new(&db, &gateway);
    tokio::select! {
        response = cache.encode_or_get_cached_vibe(FAKE_TOKEN, ModelId::V45Full, &bytes, 1.0, None) =>
            panic!("encoding should still be in flight: {response:?}"),
        _ = gateway.received.notified() => {},
    }
    assert_eq!(gateway.fake.calls().len(), 1);
    drop(db);

    let db = StudioDb::open(&path).unwrap();
    assert!(matches!(
        VibeCache::new(&db, &gateway.fake)
            .encode_or_get_cached_vibe(FAKE_TOKEN, ModelId::V45Full, &bytes, 1.0, None)
            .await,
        Err(StudioError::MaybeProcessed(_))
    ));
    assert_eq!(gateway.fake.calls().len(), 1);
}

#[tokio::test]
async fn encoding_429_releases_the_reservation_and_real_cache_hits_take_precedence() {
    let dir = TempDir::new().unwrap();
    let gateway = Arc::new(FakeNovelAiGateway::default());
    let core = open(dir.path(), &gateway);
    core.save_api_token(FAKE_TOKEN).unwrap();
    core.update_settings(StudioSettings {
        anlas_guardrail_enabled: false,
        request_interval_ms: 0,
        ..core.settings()
    })
    .unwrap();
    gateway.push_vibe(Err(StudioError::RateLimited));
    gateway.set_vibe(Ok(EncodedVibePayload {
        model: ModelId::V45Full,
        params_sha256: params_sha256(1.0, None),
        encoding: "test-vector".into(),
    }));
    gateway.set_generation(Ok((
        vec![],
        GeneratedArtifact {
            images: vec![png(3)],
        },
    )));
    let bytes = png(22);
    let recipe = GenerationRecipe {
        model: ModelId::V45Full,
        vibes: vec![core
            .prepare_vibe_from_image(STANDARD.encode(&bytes), "Test".into(), 1.0, 0.5)
            .unwrap()],
        ..Default::default()
    };
    assert!(recipe.vibes[0].encodings.is_empty());
    core.enqueue_generation(recipe.clone(), 1, None).unwrap();
    core.wait_for_queue_idle().await;
    assert_eq!(core.list_queue().unwrap()[0].status, QueueStatus::Completed);

    let conn = rusqlite::Connection::open(dir.path().join("studio.sqlite")).unwrap();
    let reservations: usize = conn
        .query_row("SELECT count(*) FROM vibe_encode_reservations", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(reservations, 0);
    conn.execute(
        "INSERT INTO vibe_encode_reservations VALUES (?1, ?2, ?3)",
        rusqlite::params![
            image_sha256(&bytes),
            ModelId::V45Full.as_str(),
            params_sha256(1.0, None)
        ],
    )
    .unwrap();
    core.enqueue_generation(recipe, 1, None).unwrap();
    core.wait_for_queue_idle().await;
    assert_eq!(core.list_queue().unwrap()[1].status, QueueStatus::Completed);
    let calls = gateway.calls();
    let encodes = calls
        .iter()
        .filter(|call| matches!(call, GatewayCall::EncodeVibe { .. }))
        .count();
    let generates = calls
        .iter()
        .filter(|call| matches!(call, GatewayCall::GenerateImage { .. }))
        .count();
    assert_eq!((encodes, generates), (2, 2));
}

#[tokio::test]
async fn partial_archive_retry_after_restart_indexes_exactly_once_without_gateway_or_token() {
    partial_archive_retry(false, false).await;
}

#[tokio::test]
async fn partial_archive_retry_restores_a_missing_indexed_first_sample() {
    partial_archive_retry(true, false).await;
}

#[tokio::test]
async fn partial_archive_retry_never_overwrites_a_replacement_at_the_indexed_path() {
    partial_archive_retry(true, true).await;
}

async fn partial_archive_retry(lose_first_png: bool, replace_first_png: bool) {
    let dir = TempDir::new().unwrap();
    let gateway = Arc::new(FakeNovelAiGateway::default());
    let core = open(dir.path(), &gateway);
    core.save_api_token(FAKE_TOKEN).unwrap();
    let archive = dir.path().join("archive");
    let conn = rusqlite::Connection::open(dir.path().join("studio.sqlite")).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER fail_second_index BEFORE INSERT ON archived_images
           WHEN (SELECT count(*) FROM archived_images) = 1
           BEGIN SELECT RAISE(ABORT, 'test index failure'); END;",
    )
    .unwrap();
    let images = vec![png(32), png(64)];
    gateway.set_generation(Ok((
        vec![],
        GeneratedArtifact {
            images: images.clone(),
        },
    )));
    let recipe = GenerationRecipe {
        n_samples: 2,
        ..Default::default()
    };
    let quote = core.estimate_generation_cost(&recipe, 1).unwrap();
    assert!(quote.total_anlas > 0);
    let item = core
        .enqueue_generation(recipe, 1, quote.allow_paid_spend_token)
        .unwrap()
        .remove(0);
    core.wait_for_queue_idle().await;
    let partial = core.list_queue().unwrap().remove(0);
    assert_eq!(partial.status, QueueStatus::MaybeProcessed);
    assert_eq!(partial.archived_image_ids.len(), 1);
    assert!(core.queue_item_has_staged_images(&item.id).unwrap());
    assert!(core.remove_queue_item(&item.id).is_err());
    assert_eq!(fs::read_dir(&archive).unwrap().count(), 2); // second file published, index failed
    assert_eq!(
        gateway
            .calls()
            .iter()
            .filter(|call| matches!(call, GatewayCall::GenerateImage { .. }))
            .count(),
        1
    );
    drop(core);

    conn.execute_batch("DROP TRIGGER fail_second_index")
        .unwrap();
    let first_path: String = conn
        .query_row(
            "SELECT path FROM archived_images WHERE id=?1",
            [&partial.archived_image_ids[0]],
            |row| row.get(0),
        )
        .unwrap();
    if lose_first_png {
        // The queue checkpoint still references an indexed file deleted or replaced externally.
        fs::remove_file(&first_path).unwrap();
        if replace_first_png {
            fs::write(&first_path, png(99)).unwrap();
        }
        conn.execute(
            "UPDATE archived_images SET starred=1 WHERE id=?1",
            [&partial.archived_image_ids[0]],
        )
        .unwrap();
    } else {
        // The first index insert committed but its queue checkpoint did not.
        conn.execute(
            "UPDATE queue_items SET status='Running',
             item_json=json_set(item_json, '$.status', 'Running', '$.archivedImageIds', json('[]')) WHERE id=?1",
            [&item.id],
        ).unwrap();
    }
    let core = open(dir.path(), &gateway); // deliberately no vault token or spend confirmation
    gateway.clear_calls();
    assert_eq!(
        core.list_queue().unwrap()[0].status,
        QueueStatus::MaybeProcessed
    );
    core.pause_queue().unwrap(); // do not unpause unrelated jobs for an archive retry
    core.retry_queue_item(&item.id, None).unwrap();
    core.wait_for_queue_idle().await;
    if replace_first_png {
        assert_eq!(fs::read(&first_path).unwrap(), png(99));
        assert_eq!(
            core.list_queue().unwrap()[0].status,
            QueueStatus::MaybeProcessed
        );
        assert!(core.queue_item_has_staged_images(&item.id).unwrap());
        assert!(core.remove_queue_item(&item.id).is_err());
        assert_eq!(
            conn.query_row("SELECT count(*) FROM queue_archive_samples", [], |row| {
                row.get::<_, usize>(0)
            })
            .unwrap(),
            2
        );
        fs::remove_file(&first_path).unwrap();
        core.retry_queue_item(&item.id, None).unwrap();
        core.wait_for_queue_idle().await;
    }
    let completed = core.list_queue().unwrap().remove(0);
    assert_eq!(completed.status, QueueStatus::Completed);
    assert!(!core.queue_item_has_staged_images(&item.id).unwrap());
    let staged_pngs: usize = conn
        .query_row("SELECT count(*) FROM queue_archive_samples", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(staged_pngs, 0);
    assert_eq!(completed.archived_image_ids.len(), 2);
    assert_eq!(
        completed.archived_image_ids[0],
        partial.archived_image_ids[0]
    );
    assert_eq!(completed.resolved, partial.resolved);
    assert_eq!(fs::read_dir(&archive).unwrap().count(), 2);
    assert!(gateway.calls().is_empty());
    let gallery = core
        .list_archived_images(None, None, None, false, 10, 0)
        .unwrap();
    assert_eq!(gallery.len(), 2);
    let first = gallery
        .iter()
        .find(|image| image.id == completed.archived_image_ids[0])
        .unwrap();
    assert_eq!(first.path, first_path);
    assert_eq!(first.starred, lose_first_png);
    for (id, bytes) in completed.archived_image_ids.iter().zip(images) {
        let entry = gallery.iter().find(|image| image.id == *id).unwrap();
        assert_eq!(fs::read(&entry.path).unwrap(), bytes);
    }
}

#[tokio::test]
async fn failed_second_stage_insert_retains_private_journal_until_local_retry() {
    let dir = TempDir::new().unwrap();
    let gateway = Arc::new(FakeNovelAiGateway::default());
    let core = open(dir.path(), &gateway);
    core.save_api_token(FAKE_TOKEN).unwrap();
    let conn = rusqlite::Connection::open(dir.path().join("studio.sqlite")).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER fail_second_stage BEFORE INSERT ON queue_archive_samples
           WHEN NEW.ordinal = 1 BEGIN SELECT RAISE(ABORT, 'test staging failure'); END;",
    )
    .unwrap();
    let images = vec![png(31), png(63)];
    gateway.set_generation(Ok((
        vec![],
        GeneratedArtifact {
            images: images.clone(),
        },
    )));
    let recipe = GenerationRecipe {
        n_samples: 2,
        ..Default::default()
    };
    let quote = core.estimate_generation_cost(&recipe, 1).unwrap();
    assert!(quote.total_anlas > 0);
    let item = core
        .enqueue_generation(recipe, 1, quote.allow_paid_spend_token)
        .unwrap()
        .remove(0);
    core.wait_for_queue_idle().await;
    let failed = core.list_queue().unwrap().remove(0);
    assert_eq!(failed.status, QueueStatus::MaybeProcessed);
    assert!(failed.error.unwrap().contains("SQLite 暂存失败"));
    assert_eq!(
        conn.query_row("SELECT count(*) FROM queue_archive_samples", [], |r| r
            .get::<_, usize>(0))
            .unwrap(),
        0
    );
    assert!(core.queue_item_has_staged_images(&item.id).unwrap());
    assert!(core.remove_queue_item(&item.id).is_err());

    let spool = dir
        .path()
        .join("studio.sqlite.archive-recovery")
        .join(format!("{}.stage", item.id));
    let original = fs::read(&spool).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(spool.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&spool).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert_eq!(
        gateway
            .calls()
            .iter()
            .filter(|call| matches!(call, GatewayCall::GenerateImage { .. }))
            .count(),
        1
    );
    drop(core);
    // Simulate interruption before settlement was checkpointed to the queue.
    conn.execute("UPDATE queue_items SET status='Running', item_json=json_set(item_json, '$.status', 'Running') WHERE id=?1", [&item.id]).unwrap();
    let core = open(dir.path(), &gateway); // no credential or spend confirmation
    gateway.clear_calls();
    let recovered = core.list_queue().unwrap().remove(0);
    assert_eq!(recovered.status, QueueStatus::MaybeProcessed);
    assert!(recovered.error.unwrap().contains("图片已暂存在本机"));
    core.pause_queue().unwrap();
    core.retry_queue_item(&item.id, None).unwrap(); // the trigger still refuses the write
    core.wait_for_queue_idle().await;
    assert_eq!(
        core.list_queue().unwrap()[0].status,
        QueueStatus::MaybeProcessed
    );
    assert_eq!(fs::read(&spool).unwrap(), original);
    conn.execute_batch("DROP TRIGGER fail_second_stage")
        .unwrap();

    // A correctly sized journal with a changed payload must not become an archive.
    let mut corrupted = original.clone();
    corrupted[20] ^= 1;
    fs::write(&spool, &corrupted).unwrap();
    core.retry_queue_item(&item.id, None).unwrap();
    core.wait_for_queue_idle().await;
    assert_eq!(
        core.list_queue().unwrap()[0].status,
        QueueStatus::MaybeProcessed
    );
    assert!(core.remove_queue_item(&item.id).is_err());
    assert_eq!(fs::read(&spool).unwrap(), corrupted);
    assert!(core
        .list_archived_images(None, None, None, false, 10, 0)
        .unwrap()
        .is_empty());

    fs::write(&spool, &original).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::{symlink, PermissionsExt};
        fs::set_permissions(&spool, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(!core.queue_item_has_staged_images(&item.id).unwrap());
        assert!(core.retry_queue_item(&item.id, None).is_err());
        fs::set_permissions(&spool, fs::Permissions::from_mode(0o600)).unwrap();
        let backup = spool.with_extension("test-backup");
        fs::rename(&spool, &backup).unwrap();
        symlink(&backup, &spool).unwrap();
        assert!(!core.queue_item_has_staged_images(&item.id).unwrap());
        assert!(core.retry_queue_item(&item.id, None).is_err());
        assert!(core.remove_queue_item(&item.id).is_err());
        fs::remove_file(&spool).unwrap();
        fs::rename(&backup, &spool).unwrap();
    }
    conn.execute(
        "UPDATE queue_items SET status='Paused', item_json=json_set(item_json, '$.status', 'Paused') WHERE id=?1",
        [&item.id],
    ).unwrap();
    assert_eq!(
        core.cancel_queue_item(&item.id).unwrap()[0].status,
        QueueStatus::Cancelled
    );
    assert_eq!(core.clear_finished_queue().unwrap().len(), 1);
    assert_eq!(fs::read(&spool).unwrap(), original);
    core.retry_queue_item(&item.id, None).unwrap();
    core.wait_for_queue_idle().await;
    let completed = core.list_queue().unwrap().remove(0);
    assert_eq!(completed.status, QueueStatus::Completed);
    assert_eq!(completed.archived_image_ids.len(), images.len());
    assert!(!core.queue_item_has_staged_images(&item.id).unwrap());
    assert!(!spool.exists());
    let gallery = core
        .list_archived_images(None, None, None, false, 10, 0)
        .unwrap();
    assert_eq!(gallery.len(), 2);
    for (id, bytes) in completed.archived_image_ids.iter().zip(images) {
        let entry = gallery.iter().find(|image| image.id == *id).unwrap();
        assert_eq!(fs::read(&entry.path).unwrap(), bytes);
    }
    assert!(gateway.calls().is_empty());
}

#[tokio::test]
async fn sqlite_full_without_a_writable_journal_is_explicit_and_never_resent() {
    let dir = TempDir::new().unwrap();
    let gateway = Arc::new(FakeNovelAiGateway::default());
    let db = StudioDb::open(dir.path().join("studio.sqlite")).unwrap();
    {
        let conn = db.connection();
        let pages: u32 = conn
            .pragma_query_value(None, "page_count", |row| row.get(0))
            .unwrap();
        conn.pragma_update(None, "max_page_count", pages + 8)
            .unwrap();
    }
    // Keep the test isolated: SQLite's own page cap drives SQLITE_FULL and a
    // regular file blocks the private journal directory without filling a disk.
    let blocked_dir = dir.path().join("studio.sqlite.archive-recovery");
    fs::write(&blocked_dir, b"do not overwrite").unwrap();
    let core = StudioCore::new(
        db,
        Arc::new(MemoryCredentialVault::default()),
        gateway.clone(),
    )
    .unwrap()
    .with_default_archive_dir(dir.path().join("archive"));
    core.save_api_token(FAKE_TOKEN).unwrap();
    let mut state = 1u32;
    let image = ImageBuffer::from_fn(256, 256, |_, _| {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        Rgba(state.to_le_bytes())
    });
    let mut encoded = Cursor::new(Vec::new());
    image.write_to(&mut encoded, ImageFormat::Png).unwrap();
    assert!(encoded.get_ref().len() > 128 * 1024);
    gateway.set_generation(Ok((
        vec![],
        GeneratedArtifact {
            images: vec![encoded.into_inner(), png(7)],
        },
    )));
    let recipe = GenerationRecipe {
        n_samples: 2,
        ..Default::default()
    };
    let quote = core.estimate_generation_cost(&recipe, 1).unwrap();
    let item = core
        .enqueue_generation(recipe, 1, quote.allow_paid_spend_token)
        .unwrap()
        .remove(0);
    core.wait_for_queue_idle().await;
    let failed = core.list_queue().unwrap().remove(0);
    assert_eq!(failed.status, QueueStatus::MaybeProcessed);
    assert!(failed.error.unwrap().contains("磁盘空间不足"));
    assert_eq!(fs::read(&blocked_dir).unwrap(), b"do not overwrite");
    assert_eq!(
        gateway
            .calls()
            .iter()
            .filter(|call| matches!(call, GatewayCall::GenerateImage { .. }))
            .count(),
        1
    );
    drop(core);
    let core = open(dir.path(), &gateway);
    gateway.clear_calls();
    core.save_api_token(FAKE_TOKEN).unwrap();
    assert!(!core.queue_item_has_staged_images(&item.id).unwrap());
    assert!(matches!(
        core.retry_queue_item(&item.id, None),
        Err(StudioError::MaybeProcessed(_))
    ));
    core.resume_queue(None).unwrap();
    core.wait_for_queue_idle().await;
    assert!(gateway.calls().is_empty());
}

#[test]
fn v0_v1_v2_migrate_to_v5_without_resetting_settings_or_existing_fingerprints() {
    for version in [0, 1, 2] {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("studio.sqlite");
        let db = StudioDb::open(&path).unwrap();
        let config = StudioSettings {
            request_interval_ms: 345,
            anlas_guardrail_enabled: false,
            ..db.load_settings().unwrap()
        };
        db.save_settings(&config).unwrap();
        let bytes = png(136);
        let image = nai_studio::archive::archive_generated_png(
            &db,
            dir.path(),
            &bytes,
            &GenerationRecipe::default(),
            &Default::default(),
            None,
        )
        .unwrap();
        db.connection()
            .execute_batch(
                "DROP TABLE text_presets; DROP TABLE queue_archive_samples; DROP TABLE queue_archive_jobs;
                 DROP TABLE vibe_encode_reservations; DROP TABLE xy_sweeps;
                 DROP TABLE queue_retouch; DROP TABLE retouch_receipts; DROP TABLE retouch_history;
                 ALTER TABLE archived_images DROP COLUMN reindexed;",
            )
            .unwrap();
        if version == 1 {
            db.connection()
                .execute_batch("ALTER TABLE archived_images DROP COLUMN png_sha256")
                .unwrap();
        }
        db.connection()
            .pragma_update(None, "user_version", version)
            .unwrap();
        drop(db);

        for _ in 0..2 {
            let db = StudioDb::open(&path).unwrap();
            assert_eq!(db.load_settings().unwrap(), config);
            let conn = db.connection();
            assert_eq!(
                conn.pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))
                    .unwrap(),
                5
            );
            for table in [
                "text_presets",
                "vibe_encode_reservations",
                "queue_archive_jobs",
                "queue_archive_samples",
                "queue_retouch",
                "retouch_history",
                "retouch_receipts",
                "xy_sweeps",
            ] {
                assert_eq!(
                    conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row
                        .get::<_, i64>(0))
                        .unwrap(),
                    0
                );
            }
            let fingerprint: Option<String> = conn
                .query_row(
                    "SELECT png_sha256 FROM archived_images WHERE id=?1",
                    [&image.id],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(fingerprint, (version != 1).then(|| image_sha256(&bytes)));
        }
    }
}
