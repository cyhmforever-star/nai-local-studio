use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageBuffer, ImageFormat, Rgba};
use nai_studio::{
    db::StudioDb,
    domain::{
        AccountState, ArchivedImage, CharacterCard, CharacterPosition, CharacterPrompt,
        CostEstimate, DenoisingFrame, EffortMode, EncodedVibePayload, GeneratedArtifact,
        GenerationRecipe, ModelId, QueueItem, QueueStatus, Snippet, StudioSettings, TagSuggestion,
        Wildcard, XyAxis, XyParameter, XySweepSpec,
    },
    error::StudioError,
    gateway::{FakeNovelAiGateway, GatewayCall, HttpNovelAiGateway, NovelAiGateway},
    queue::{store, RecordingEventSink, StudioEventSink},
    studio::StudioCore,
    vault::MemoryCredentialVault,
    vibe::{image_sha256, params_sha256},
};
use serde_json::json;
use std::{
    collections::HashSet,
    fs,
    io::Cursor,
    sync::{Arc, Mutex},
    time::Duration,
};
use tempfile::TempDir;

const TEST_TOKEN: &str = "pst-test-m2-queue-token-9876543210";

fn opus_subscription() -> serde_json::Value {
    json!({
        "tier": 3,
        "active": true,
        "expiresAt": 4_102_444_800_i64,
        "trainingStepsLeft": {
            "fixedTrainingStepsLeft": 10000,
            "purchasedTrainingSteps": 2500
        },
        "usage": {
            "percent": 100.0,
            "isNegative": false
        }
    })
}

fn make_png(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
    let img = ImageBuffer::from_fn(width, height, |_, _| Rgba(rgba));
    let mut out = Cursor::new(Vec::new());
    img.write_to(&mut out, ImageFormat::Png).unwrap();
    out.into_inner()
}

fn make_png_with_nai_comment(width: u32, height: u32, prompt: &str, seed: u64) -> Vec<u8> {
    let base = make_png(width, height, [40, 80, 140, 255]);
    let iend_offset = base.len() - 12;
    let mut out = Vec::with_capacity(base.len() + 512);
    out.extend_from_slice(&base[..iend_offset]);
    let write_text = |buf: &mut Vec<u8>, key: &str, val: &str| {
        let mut data = Vec::with_capacity(key.len() + 1 + val.len());
        data.extend_from_slice(key.as_bytes());
        data.push(0);
        data.extend_from_slice(val.as_bytes());
        buf.extend_from_slice(&(data.len() as u32).to_be_bytes());
        buf.extend_from_slice(b"tEXt");
        buf.extend_from_slice(&data);
        let mut hasher_bytes = Vec::with_capacity(4 + data.len());
        hasher_bytes.extend_from_slice(b"tEXt");
        hasher_bytes.extend_from_slice(&data);
        let crc = crc32(&hasher_bytes);
        buf.extend_from_slice(&crc.to_be_bytes());
    };
    write_text(&mut out, "Software", "NovelAI");
    write_text(&mut out, "Source", "NovelAI Diffusion V4.5 4BDE2A90");
    let comment = json!({
        "prompt": prompt,
        "uc": "lowres, bad anatomy",
        "steps": 28,
        "height": 832,
        "width": 1216,
        "scale": 5.5,
        "seed": seed,
        "sampler": "k_euler_ancestral",
        "noise_schedule": "karras"
    })
    .to_string();
    write_text(&mut out, "Comment", &comment);
    out.extend_from_slice(&base[iend_offset..]);
    out
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

async fn setup_studio() -> (
    StudioCore,
    Arc<FakeNovelAiGateway>,
    Arc<RecordingEventSink>,
    TempDir,
) {
    let temp = TempDir::new().unwrap();
    let archive_dir = temp.path().join("archive");
    fs::create_dir_all(&archive_dir).unwrap();
    let db = StudioDb::in_memory().unwrap();
    let vault = Arc::new(MemoryCredentialVault::default());
    let gateway = Arc::new(FakeNovelAiGateway::default());
    let sink = Arc::new(RecordingEventSink::default());
    gateway.set_subscription(Ok(opus_subscription()));

    let core = StudioCore::new(db, vault, gateway.clone())
        .unwrap()
        .with_event_sink(sink.clone())
        .with_default_archive_dir(archive_dir.clone())
        .with_retry_base_backoff(Duration::from_millis(10));

    core.save_api_token(TEST_TOKEN).unwrap();
    core.refresh_account_state().await.unwrap();
    core.update_settings(StudioSettings {
        archive_dir: archive_dir.to_string_lossy().into_owned(),
        anlas_guardrail_enabled: true,
        default_model: ModelId::V5Full,
        stream_previews: true,
        request_interval_ms: 0,
    })
    .unwrap();
    sink.clear();
    gateway.clear_calls();
    (core, gateway, sink, temp)
}

fn successful_image(gateway: &FakeNovelAiGateway) {
    gateway.set_generation(Ok((
        vec![],
        GeneratedArtifact {
            images: vec![make_png(32, 32, [1, 2, 3, 255])],
        },
    )));
}

fn depleted_subscription() -> serde_json::Value {
    let mut subscription = opus_subscription();
    subscription["usage"]["isNegative"] = json!(true);
    subscription
}

fn paid_confirmation(err: StudioError) -> String {
    match err {
        StudioError::GuardrailConfirmationRequired(est) => est.allow_paid_spend_token.unwrap(),
        other => panic!("expected a paid confirmation, got {other:?}"),
    }
}

#[tokio::test]
async fn plain_png_is_not_a_vibe_card_or_implicit_encoding_request() {
    let (core, gateway, _, _temp) = setup_studio().await;
    let plain = STANDARD.encode(make_png(32, 32, [1, 2, 3, 255]));
    assert!(matches!(
        core.import_vibe_file(plain, "plain.png".into()),
        Err(StudioError::NoMetadata(_))
    ));
    assert!(gateway.calls().is_empty());
}

#[tokio::test]
async fn pricing_and_encoder_agree_when_source_has_a_parameterless_vector() {
    let (core, gateway, _, _temp) = setup_studio().await;
    let mut vibe = core
        .prepare_vibe_from_image(
            STANDARD.encode(make_png(32, 32, [40, 70, 10, 255])),
            "Ink".into(),
            1.0,
            0.7,
        )
        .unwrap();
    vibe.encodings.push(EncodedVibePayload {
        model: ModelId::V45Full,
        params_sha256: String::new(),
        encoding: "legacy".into(),
    });
    let recipe = GenerationRecipe {
        model: ModelId::V45Full,
        vibes: vec![vibe],
        ..Default::default()
    };
    let quote = core.estimate_generation_cost(&recipe, 3).unwrap();
    assert_eq!(quote.total_anlas, 2);
    assert!(core.estimate_generation_cost(&recipe, 0).is_err());
    assert!(core.estimate_generation_cost(&recipe, 101).is_err());
    let token = paid_confirmation(
        core.enqueue_generation(recipe.clone(), 3, None)
            .unwrap_err(),
    );
    assert_eq!(quote.allow_paid_spend_token, Some(token.clone()));
    assert!(gateway.calls().is_empty());
    gateway.set_vibe(Err(StudioError::HttpStatus(408)));
    let batch = core.enqueue_generation(recipe, 3, Some(token)).unwrap();
    assert_eq!(
        batch
            .iter()
            .map(|item| item.estimated_anlas)
            .collect::<Vec<_>>(),
        [2, 0, 0]
    );
    core.wait_for_queue_idle().await;
    let queue = core.list_queue().unwrap();
    assert_eq!(queue[0].status, QueueStatus::MaybeProcessed);
    assert!(queue[1..]
        .iter()
        .all(|item| item.status == QueueStatus::Paused));
}

#[tokio::test]
async fn the_last_v5_image_updates_the_battery_without_resending() {
    for response in [Ok(depleted_subscription()), Err(StudioError::Network)] {
        let (core, gateway, sink, _temp) = setup_studio().await;
        let refresh_failed = response.is_err();
        gateway.push_subscription(Ok(opus_subscription()));
        gateway.set_subscription(response);
        successful_image(&gateway);
        let recipe = GenerationRecipe::default();
        core.enqueue_generation(recipe.clone(), 1, None).unwrap();
        core.wait_for_queue_idle().await;
        assert_eq!(core.list_queue().unwrap()[0].status, QueueStatus::Completed);
        assert!(core.estimate_cost(&recipe).unwrap().total_anlas > 0);
        let account = sink.accounts().pop().flatten().unwrap();
        assert_eq!(account.stale, refresh_failed);
        // A failed read retains the previous gauge for display only.
        assert_eq!(account.usage_battery.available, Some(refresh_failed));
        assert!(matches!(
            gateway.calls().as_slice(),
            [
                GatewayCall::FetchAccountState,
                GatewayCall::GenerateImage { .. },
                GatewayCall::FetchAccountState
            ]
        ));
    }
}

#[tokio::test]
async fn a_missing_expiry_or_disputed_battery_stops_discounted_jobs_before_post() {
    for (field, value) in [
        ("expiresAt", serde_json::Value::Null),
        ("usage", serde_json::Value::Null),
        (
            "usage",
            json!({"isNegative": false, "percent": 62, "available": false}),
        ),
    ] {
        let (core, gateway, _, _temp) = setup_studio().await;
        let mut body = opus_subscription();
        body[field] = value;
        gateway.set_subscription(Ok(body));
        successful_image(&gateway);
        core.enqueue_generation(GenerationRecipe::default(), 2, None)
            .unwrap();
        core.wait_for_queue_idle().await;
        assert_eq!(gateway.calls(), [GatewayCall::FetchAccountState]);
        assert!(core
            .list_queue()
            .unwrap()
            .iter()
            .all(|item| item.status == QueueStatus::Paused));
        paid_confirmation(core.resume_queue(None).unwrap_err());
    }
}

struct OnQueueUpdate<F>(F);

impl<F: Fn(&[QueueItem]) + Send + Sync> StudioEventSink for OnQueueUpdate<F> {
    fn emit_account(&self, _: Option<AccountState>) {}
    fn emit_archive_indexed(&self, _: ArchivedImage) {}
    fn emit_guardrail(&self, _: CostEstimate) {}
    fn emit_denoising_frame(&self, _: DenoisingFrame) {}
    fn emit_queue(&self, items: Vec<QueueItem>) {
        (self.0)(&items);
    }
}

#[tokio::test]
async fn stopping_between_v5_images_refreshes_the_battery_before_idle() {
    for stop in [QueueStatus::Paused, QueueStatus::Cancelled] {
        let (core, gateway, _, _temp) = setup_studio().await;
        core.update_settings(StudioSettings {
            request_interval_ms: 5,
            ..core.settings()
        })
        .unwrap();
        gateway.push_subscription(Ok(opus_subscription()));
        gateway.set_subscription(Ok(depleted_subscription()));
        successful_image(&gateway);

        // Intervene just after settlement took its Pending snapshot, before
        // the interval ends. No timer races or real account access.
        let controller = Mutex::new(Some(core.clone()));
        let core = core.with_event_sink(Arc::new(OnQueueUpdate(move |items: &[QueueItem]| {
            if items[0].status == QueueStatus::Completed && items[1].status == QueueStatus::Pending
            {
                let core = controller.lock().unwrap().take().unwrap();
                if stop == QueueStatus::Paused {
                    core.pause_queue().unwrap();
                } else {
                    core.cancel_queue_item(&items[1].id).unwrap();
                }
            }
        })));
        let recipe = GenerationRecipe::default();
        core.enqueue_generation(recipe.clone(), 2, None).unwrap();
        core.wait_for_queue_idle().await;

        let queue = core.list_queue().unwrap();
        assert_eq!(queue[0].status, QueueStatus::Completed);
        assert_eq!(queue[1].status, stop);
        assert!(
            core.estimate_cost(&recipe).unwrap().total_anlas > 0,
            "{stop:?}"
        );
        let blocked = if stop == QueueStatus::Paused {
            core.resume_queue(None)
        } else {
            core.retry_queue_item(&queue[1].id, None)
        };
        paid_confirmation(blocked.unwrap_err());
        assert!(matches!(
            gateway.calls().as_slice(),
            [
                GatewayCall::FetchAccountState,
                GatewayCall::GenerateImage { .. },
                GatewayCall::FetchAccountState
            ]
        ));
    }
}

#[tokio::test]
async fn a_failed_second_job_leaves_no_unverified_v5_discount_or_extra_retry() {
    for invalid_image in [false, true] {
        let (core, gateway, _, _temp) = setup_studio().await;
        gateway.push_subscription(Ok(opus_subscription()));
        // Fail the second preflight, or the final read when local validation
        // prevents that preflight. A third read would restore the free fixture.
        gateway.push_subscription(Err(StudioError::Network));
        successful_image(&gateway);
        let recipe = GenerationRecipe::default();
        let mut second = recipe.clone();
        if invalid_image {
            second.img2img = Some(nai_studio::domain::Img2Img {
                image_base64: STANDARD.encode(b"broken image"),
                strength: 0.5,
                noise: 0.0,
            });
        }
        let batch = vec![recipe.clone(), second];
        // Even a broken Img2Img input must receive explicit approval before
        // entering the queue. The local decode then fails before any paid POST.
        let approval = invalid_image.then(|| {
            let token = paid_confirmation(core.enqueue_recipes(batch.clone(), None).unwrap_err());
            assert!(gateway.calls().is_empty());
            assert!(core.list_queue().unwrap().is_empty());
            token
        });
        core.enqueue_recipes(batch, approval).unwrap();
        core.wait_for_queue_idle().await;
        let queue = core.list_queue().unwrap();
        assert_eq!(queue[0].status, QueueStatus::Completed);
        assert_eq!(
            queue[1].status,
            if invalid_image {
                QueueStatus::Failed
            } else {
                QueueStatus::Paused
            }
        );
        assert!(core.account_state().unwrap().stale);
        assert!(core.estimate_cost(&recipe).unwrap().total_anlas > 0);
        assert!(matches!(
            gateway.calls().as_slice(),
            [
                GatewayCall::FetchAccountState,
                GatewayCall::GenerateImage { .. },
                GatewayCall::FetchAccountState
            ]
        ));
    }
}

#[tokio::test]
async fn a_refresh_after_preflight_can_revoke_the_discount_before_post() {
    use futures_util::FutureExt;

    let (core, gateway, _, _temp) = setup_studio().await;
    let controller = Mutex::new(Some(core.clone()));
    let core = core.with_event_sink(Arc::new(OnQueueUpdate(move |items: &[QueueItem]| {
        if items
            .iter()
            .any(|item| item.status == QueueStatus::Running && item.resolved.is_some())
        {
            // Simulate a concurrent manual refresh after the item was priced.
            let core = controller.lock().unwrap().take().unwrap();
            core.refresh_account_state()
                .now_or_never()
                .unwrap()
                .unwrap();
        }
    })));
    gateway.push_subscription(Ok(opus_subscription()));
    gateway.set_subscription(Ok(depleted_subscription()));
    successful_image(&gateway);
    core.enqueue_generation(GenerationRecipe::default(), 1, None)
        .unwrap();
    core.wait_for_queue_idle().await;
    assert_eq!(core.list_queue().unwrap()[0].status, QueueStatus::Paused);
    assert_eq!(
        gateway.calls(),
        [
            GatewayCall::FetchAccountState,
            GatewayCall::FetchAccountState
        ]
    );
    paid_confirmation(core.resume_queue(None).unwrap_err());
}

#[tokio::test]
async fn a_429_does_not_reuse_a_depleted_discount() {
    let (core, gateway, _, _temp) = setup_studio().await;
    gateway.push_subscription(Ok(opus_subscription()));
    gateway.set_subscription(Ok(depleted_subscription()));
    gateway.push_generation(Err(StudioError::RateLimited));
    successful_image(&gateway);
    core.enqueue_generation(GenerationRecipe::default(), 1, None)
        .unwrap();
    core.wait_for_queue_idle().await;
    assert_eq!(core.list_queue().unwrap()[0].status, QueueStatus::Paused);
    assert_eq!(
        gateway
            .calls()
            .iter()
            .filter(|call| matches!(call, GatewayCall::GenerateImage { .. }))
            .count(),
        1
    );
}

#[tokio::test]
async fn an_unarchivable_response_is_not_a_safe_failure_or_a_reason_to_keep_spending() {
    let (core, gateway, _, _temp) = setup_studio().await;
    let recipe = GenerationRecipe {
        steps: 32,
        effort: EffortMode::High,
        ..Default::default()
    };
    let quote = core.estimate_generation_cost(&recipe, 2).unwrap();
    gateway.set_generation(Ok((
        vec![],
        GeneratedArtifact {
            images: vec![b"partial png".to_vec()],
        },
    )));
    core.enqueue_generation(recipe, 2, quote.allow_paid_spend_token)
        .unwrap();
    core.wait_for_queue_idle().await;
    let queue = core.list_queue().unwrap();
    assert_eq!(queue[0].status, QueueStatus::MaybeProcessed);
    assert_eq!(queue[1].status, QueueStatus::Paused);
    assert_eq!(
        gateway
            .calls()
            .iter()
            .filter(|call| matches!(call, GatewayCall::GenerateImage { .. }))
            .count(),
        1
    );
}

#[tokio::test]
async fn archive_indexes_wire_model_but_preserves_editable_recipe() {
    let (core, gateway, _, _temp) = setup_studio().await;
    successful_image(&gateway);
    let recipe = GenerationRecipe {
        model: ModelId::V5Full,
        effort: EffortMode::Medium,
        prompt: "forest".into(),
        prompt_group: Some(nai_studio::domain::LibrarySource {
            id: "private-prompt-id".into(),
            name: "private-prompt-name".into(),
        }),
        characters: vec![CharacterPrompt {
            prompt: "traveler".into(),
            uc: String::new(),
            source_card: Some(nai_studio::domain::LibrarySource {
                id: "private-card-id".into(),
                name: "private-card-name".into(),
            }),
            outfit: None,
            position: None,
            enabled: true,
        }],
        ..Default::default()
    };
    core.enqueue_generation(recipe.clone(), 1, None).unwrap();
    core.wait_for_queue_idle().await;
    let indexed = core
        .list_archived_images(None, None, Some(ModelId::V5FullMedium), false, 20, 0)
        .unwrap();
    assert_eq!(indexed.len(), 1);
    assert_eq!(indexed[0].recipe, recipe);
    assert_eq!(core.archived_recipe(&indexed[0].id).unwrap(), recipe);
    assert_eq!(core.list_queue().unwrap()[0].recipe, recipe);
    assert!(!serde_json::to_string(&indexed[0].resolved)
        .unwrap()
        .contains("private-"));
    assert!(gateway.calls().iter().any(|call| matches!(
        call, GatewayCall::GenerateImage { request, .. } if !request.to_string().contains("private-")
    )));
    assert!(indexed[0].path.contains("_v5medium_"));
}

#[tokio::test]
async fn archive_scope_is_the_configured_directory_not_siblings_or_descendants() {
    let (core, gateway, _, temp) = setup_studio().await;
    successful_image(&gateway);
    let dirs = ["scope_%", "scope_AX", "scope_%/child"];
    let mut ids = Vec::new();
    for name in dirs {
        let path = temp.path().join(name);
        fs::create_dir_all(&path).unwrap();
        core.update_settings(StudioSettings {
            archive_dir: path.to_string_lossy().into(),
            ..core.settings()
        })
        .unwrap();
        core.enqueue_generation(GenerationRecipe::default(), 1, None)
            .unwrap();
        core.wait_for_queue_idle().await;
        let images = core
            .list_archived_images(None, None, None, false, 50, 0)
            .unwrap();
        assert_eq!(images.len(), 1);
        ids.push(images[0].id.clone());
    }
    core.update_settings(StudioSettings {
        archive_dir: temp.path().join(dirs[0]).to_string_lossy().into(),
        ..core.settings()
    })
    .unwrap();
    let rows = core
        .list_archived_images(None, None, None, false, 50, 0)
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, ids[0]);
    for foreign in &ids[1..] {
        assert!(core.read_archived_image_data_url(foreign).is_err());
        assert!(core.archive_thumbnail(foreign).is_err());
        assert!(core.archived_recipe(foreign).is_err());
        assert!(core.archive_details(foreign).is_err());
        assert!(core.star_archive_summary(foreign, true).is_err());
        assert!(core.toggle_archived_star(foreign, true).is_err());
        assert!(core.delete_archived_image(foreign, true).is_err());
    }
}

#[tokio::test]
async fn gallery_summaries_omit_recipes_and_thumbnails_are_bounded_and_verified() {
    let (core, _, _, temp) = setup_studio().await;
    let path = temp.path().join("archive/large.png");
    let bytes = make_png_with_nai_comment(1024, 512, "forest", 17);
    fs::write(&path, &bytes).unwrap();
    assert_eq!(core.reindex_archive().unwrap(), 1);
    let rows = core
        .archive_summaries(None, None, None, false, 50, 0)
        .unwrap();
    assert_eq!(rows.len(), 1);
    let id = &rows[0].id;
    for row in [&rows[0], &core.star_archive_summary(id, true).unwrap()] {
        let json = serde_json::to_string(row).unwrap();
        assert!(!json.contains("recipe") && !json.contains("imageBase64"));
    }
    let details = core.archive_details(id).unwrap();
    assert_eq!(details.steps, 28);
    assert_eq!(details.prompt, "forest");
    assert_eq!(core.archived_recipe(id).unwrap().prompt, "forest");
    let url = core.archive_thumbnail(id).unwrap();
    let thumb = STANDARD
        .decode(url.strip_prefix("data:image/png;base64,").unwrap())
        .unwrap();
    let image = image::load_from_memory(&thumb).unwrap();
    assert_eq!((image.width(), image.height()), (320, 160));
    assert!(!thumb.windows(7).any(|w| w == b"Comment"));
    assert_eq!(fs::read(&path).unwrap(), bytes);
    fs::write(&path, make_png(8, 8, [0; 4])).unwrap();
    assert!(core.archive_thumbnail(id).is_err());
}

#[tokio::test]
async fn gallery_refuses_replaced_files_and_symlinks_but_can_remove_the_index() {
    let (core, gateway, _, temp) = setup_studio().await;
    successful_image(&gateway);
    core.enqueue_generation(GenerationRecipe::default(), 1, None)
        .unwrap();
    core.wait_for_queue_idle().await;
    let images = core
        .list_archived_images(None, None, None, false, 20, 0)
        .unwrap();
    let image = &images[0];
    core.read_archived_image_data_url(&image.id).unwrap();
    let replacement = make_png(32, 32, [200, 30, 2, 255]);
    fs::write(&image.path, &replacement).unwrap();
    assert!(core.delete_archived_image(&image.id, true).is_err());
    assert_eq!(fs::read(&image.path).unwrap(), replacement);
    fs::write(&image.path, b"not a PNG").unwrap();
    assert!(core.read_archived_image_data_url(&image.id).is_err());
    let untouched = temp.path().join("unrelated.png");
    fs::write(&untouched, &replacement).unwrap();
    #[cfg(unix)]
    {
        fs::remove_file(&image.path).unwrap();
        std::os::unix::fs::symlink(&untouched, &image.path).unwrap();
        assert!(core.read_archived_image_data_url(&image.id).is_err());
        assert!(core.delete_archived_image(&image.id, true).is_err());
    }
    core.delete_archived_image(&image.id, false).unwrap();
    assert_eq!(fs::read(untouched).unwrap(), replacement);
}

#[test]
fn a_second_studio_cannot_recover_another_instances_live_queue() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("studio.sqlite");
    let db = StudioDb::open(&path).unwrap();
    let running = QueueItem {
        id: "being-generated".into(),
        recipe: GenerationRecipe::default(),
        resolved: None,
        status: QueueStatus::Running,
        estimated_anlas: 17,
        error: None,
        sweep_id: None,
        archived_image_ids: vec![],
        created_at: 1,
    };
    store::insert_queue_items(&db, &[running]).unwrap();
    let reopen = || {
        StudioCore::new(
            StudioDb::open(&path)?,
            Arc::new(MemoryCredentialVault::default()),
            Arc::new(FakeNovelAiGateway::default()),
        )
    };
    let second = reopen();
    assert_eq!(
        store::load_queue_items(&db).unwrap()[0].status,
        QueueStatus::Running
    );
    assert!(matches!(second, Err(StudioError::DatabaseInUse)));
    drop(db);
    let recovered = reopen().unwrap();
    assert_eq!(
        recovered.list_queue().unwrap()[0].status,
        QueueStatus::MaybeProcessed
    );
}

#[test]
fn legacy_gallery_is_upgraded_without_removing_or_rewriting_originals() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("studio.sqlite");
    let db = StudioDb::open(&path).unwrap();
    let png = make_png(32, 32, [20, 90, 40, 255]);
    let image = nai_studio::archive::archive_generated_png(
        &db,
        temp.path(),
        &png,
        &GenerationRecipe::default(),
        &Default::default(),
        None,
    )
    .unwrap();
    nai_studio::archive::set_archived_image_starred(&db, &image.id, true).unwrap();
    db.connection()
        .execute_batch(
            "ALTER TABLE archived_images DROP COLUMN png_sha256; PRAGMA user_version = 1;",
        )
        .unwrap();
    drop(db);

    let open = || {
        StudioCore::new(
            StudioDb::open(&path).unwrap(),
            Arc::new(MemoryCredentialVault::default()),
            Arc::new(FakeNovelAiGateway::default()),
        )
        .unwrap()
        .with_default_archive_dir(temp.path().to_path_buf())
    };
    let core = open();
    let favourites = core
        .list_archived_images(None, None, None, true, 10, 0)
        .unwrap();
    assert_eq!(favourites.len(), 1);
    assert_eq!(favourites[0].id, image.id);
    assert!(core.delete_archived_image(&image.id, true).is_err());
    assert_eq!(fs::read(&image.path).unwrap(), png);
    core.read_archived_image_data_url(&image.id).unwrap();
    drop(core);

    // A first preview binds the old row permanently, even across a restart.
    let core = open();
    let replacement = make_png(32, 32, [90, 90, 40, 255]);
    fs::write(&image.path, &replacement).unwrap();
    assert!(core.read_archived_image_data_url(&image.id).is_err());
    assert!(core.delete_archived_image(&image.id, true).is_err());
    assert_eq!(fs::read(&image.path).unwrap(), replacement);
    fs::write(&image.path, png).unwrap();
    core.delete_archived_image(&image.id, true).unwrap();
    assert!(!std::path::Path::new(&image.path).exists());
}

#[derive(Default)]
struct HeldGateway {
    started: tokio::sync::Notify,
    finish: tokio::sync::Notify,
}

#[async_trait::async_trait]
impl NovelAiGateway for HeldGateway {
    async fn fetch_account_state(
        &self,
        _token: &str,
    ) -> nai_studio::StudioResult<nai_studio::domain::AccountState> {
        nai_studio::gateway::parse_subscription(&opus_subscription())
    }

    async fn generate_image(
        &self,
        _token: &str,
        _request: serde_json::Value,
        _stream: bool,
        _preview: nai_studio::gateway::PreviewCallback,
    ) -> nai_studio::StudioResult<GeneratedArtifact> {
        self.started.notify_one();
        self.finish.notified().await;
        Ok(GeneratedArtifact {
            images: vec![make_png(32, 32, [7, 9, 20, 255])],
        })
    }
}

async fn held_batch() -> (StudioCore, Arc<HeldGateway>, TempDir) {
    let temp = TempDir::new().unwrap();
    let gateway = Arc::new(HeldGateway::default());
    let core = StudioCore::new(
        StudioDb::in_memory().unwrap(),
        Arc::new(MemoryCredentialVault::default()),
        gateway.clone(),
    )
    .unwrap();
    core.save_api_token(TEST_TOKEN).unwrap();
    core.refresh_account_state().await.unwrap();
    core.update_settings(StudioSettings {
        request_interval_ms: 0,
        archive_dir: temp.path().to_string_lossy().into_owned(),
        ..core.settings()
    })
    .unwrap();
    core.enqueue_generation(GenerationRecipe::default(), 2, None)
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), gateway.started.notified())
        .await
        .unwrap();
    (core, gateway, temp)
}

#[tokio::test]
async fn in_flight_request_settles_once_after_cancel_and_credential_change() {
    let (core, gateway, _dir) = held_batch().await;
    let id = &core.list_queue().unwrap()[0].id;
    assert_eq!(
        core.cancel_queue_item(id).unwrap()[0].status,
        QueueStatus::Running
    );
    assert!(core.remove_queue_item(id).is_err());
    assert!(core.retry_queue_item(id, None).is_err());
    assert_eq!(core.clear_finished_queue().unwrap().len(), 2);
    core.clear_api_token().unwrap();
    assert_eq!(core.list_queue().unwrap()[1].status, QueueStatus::Paused);
    gateway.finish.notify_one();
    tokio::time::timeout(Duration::from_secs(5), core.wait_for_queue_idle())
        .await
        .unwrap();
    let queue = core.list_queue().unwrap();
    assert_eq!(queue[0].status, QueueStatus::Completed);
    assert_eq!(queue[0].archived_image_ids.len(), 1);
    assert_eq!(queue[1].status, QueueStatus::Paused);
    assert!(core.account_state().is_none());
}

#[tokio::test]
async fn archive_loss_after_post_does_not_recreate_the_directory_or_resubmit() {
    let (core, gateway, dir) = held_batch().await;
    fs::remove_dir(dir.path()).unwrap();
    gateway.finish.notify_one();
    tokio::time::timeout(Duration::from_secs(5), core.wait_for_queue_idle())
        .await
        .unwrap();
    let queue = core.list_queue().unwrap();
    assert_eq!(queue[0].status, QueueStatus::MaybeProcessed);
    assert_eq!(queue[1].status, QueueStatus::Paused);
    assert!(!dir.path().exists());

    let replacement = TempDir::new().unwrap();
    core.update_settings(StudioSettings {
        archive_dir: replacement.path().to_string_lossy().into_owned(),
        ..core.settings()
    })
    .unwrap();
    core.clear_api_token().unwrap();
    core.retry_queue_item(&queue[0].id, None).unwrap();
    tokio::time::timeout(Duration::from_secs(5), core.wait_for_queue_idle())
        .await
        .unwrap();
    let recovered = core.list_queue().unwrap();
    assert_eq!(recovered[0].status, QueueStatus::Completed);
    assert_eq!(recovered[1].status, QueueStatus::Paused);
    assert_eq!(recovered[0].resolved, queue[0].resolved);
    assert_eq!(recovered[0].archived_image_ids.len(), 1);
    assert_eq!(fs::read_dir(replacement.path()).unwrap().count(), 1);
    assert!(!dir.path().exists());
}

#[tokio::test]
async fn invalid_local_generation_input_is_rejected_before_paid_vibe_encoding() {
    let (core, gateway, _, _dir) = setup_studio().await;
    let vibe = core
        .prepare_vibe_from_image(
            STANDARD.encode(make_png(32, 32, [40, 70, 10, 255])),
            "Ink".into(),
            1.0,
            0.7,
        )
        .unwrap();
    let recipe = GenerationRecipe {
        model: ModelId::V45Full,
        vibes: vec![vibe],
        img2img: Some(nai_studio::domain::Img2Img {
            image_base64: STANDARD.encode(b"broken image"),
            strength: 0.5,
            noise: 0.0,
        }),
        ..Default::default()
    };
    let token = paid_confirmation(
        core.enqueue_generation(recipe.clone(), 1, None)
            .unwrap_err(),
    );
    core.enqueue_generation(recipe, 1, Some(token)).unwrap();
    core.wait_for_queue_idle().await;
    assert!(!gateway.calls().iter().any(|c| matches!(
        c,
        GatewayCall::EncodeVibe { .. } | GatewayCall::GenerateImage { .. }
    )));
    assert_eq!(core.list_queue().unwrap()[0].status, QueueStatus::Failed);
}

#[tokio::test]
async fn sync_command_thread_can_start_the_worker() {
    let (core, gateway, _, _temp) = setup_studio().await;
    successful_image(&gateway);
    let caller = core.clone();
    std::thread::spawn(move || caller.enqueue_generation(GenerationRecipe::default(), 1, None))
        .join()
        .unwrap()
        .unwrap();
    core.wait_for_queue_idle().await;
    assert_eq!(core.list_queue().unwrap()[0].status, QueueStatus::Completed);
}

#[tokio::test]
async fn depleted_battery_stops_the_next_free_request_and_resume_persists_new_price() {
    let (core, gateway, _, _temp) = setup_studio().await;
    successful_image(&gateway);
    gateway.push_subscription(Ok(opus_subscription()));
    gateway.set_subscription(Ok(depleted_subscription()));
    core.enqueue_generation(GenerationRecipe::default(), 2, None)
        .unwrap();
    core.wait_for_queue_idle().await;
    let queue = core.list_queue().unwrap();
    assert_eq!(queue[0].status, QueueStatus::Completed);
    assert_eq!(queue[1].status, QueueStatus::Paused);
    assert!(queue[1].error.is_some());
    assert_eq!(
        gateway
            .calls()
            .iter()
            .filter(|call| matches!(call, GatewayCall::GenerateImage { .. }))
            .count(),
        1
    );

    let token = paid_confirmation(core.resume_queue(None).unwrap_err());
    gateway.set_generation(Err(StudioError::Network));
    gateway.clear_calls();
    let resumed = core.resume_queue(Some(token)).unwrap();
    assert!(resumed[1].estimated_anlas > 0);
    core.wait_for_queue_idle().await;
    let after = core.list_queue().unwrap();
    assert_eq!(after[1].status, QueueStatus::MaybeProcessed);
    assert_eq!(after[1].estimated_anlas, resumed[1].estimated_anlas);
    assert!(matches!(
        gateway.calls().as_slice(),
        [
            GatewayCall::GenerateImage { .. },
            GatewayCall::FetchAccountState
        ]
    ));
}

#[tokio::test]
async fn disabled_confirmation_does_not_turn_an_unverified_discount_into_consent() {
    for response in [Err(StudioError::Network), Ok(depleted_subscription())] {
        let (core, gateway, _, _temp) = setup_studio().await;
        let mut settings = core.settings();
        settings.anlas_guardrail_enabled = false;
        core.update_settings(settings).unwrap();
        successful_image(&gateway);
        gateway.set_subscription(response);
        core.enqueue_generation(GenerationRecipe::default(), 1, None)
            .unwrap();
        core.wait_for_queue_idle().await;
        assert_eq!(core.list_queue().unwrap()[0].status, QueueStatus::Paused);
        assert!(!gateway
            .calls()
            .iter()
            .any(|call| matches!(call, GatewayCall::GenerateImage { .. })));
    }
}

#[tokio::test]
async fn rejected_generation_invalidates_the_displayed_account() {
    let (core, gateway, _, _temp) = setup_studio().await;
    gateway.set_generation(Err(StudioError::Unauthorized));
    core.enqueue_generation(GenerationRecipe::default(), 1, None)
        .unwrap();
    core.wait_for_queue_idle().await;
    assert!(core.account_state().is_none());
}

#[tokio::test]
async fn unverifiable_free_quota_never_sends_a_generation() {
    let (core, gateway, _, _temp) = setup_studio().await;
    successful_image(&gateway);
    gateway.set_subscription(Err(StudioError::Network));
    core.enqueue_generation(GenerationRecipe::default(), 1, None)
        .unwrap();
    core.wait_for_queue_idle().await;
    assert_eq!(core.list_queue().unwrap()[0].status, QueueStatus::Paused);
    assert!(!gateway
        .calls()
        .iter()
        .any(|call| matches!(call, GatewayCall::GenerateImage { .. })));
}

#[tokio::test]
async fn paid_vibe_updates_the_balance_after_cancellation_but_a_cache_hit_does_not() {
    let (core, gateway, _, _temp) = setup_studio().await;
    let recipe = GenerationRecipe {
        model: ModelId::V45Full,
        steps: 32, // No Opus preflight to update the account after encoding.
        vibes: vec![core
            .prepare_vibe_from_image(
                STANDARD.encode(make_png(32, 32, [10, 22, 120, 255])),
                "Ink".into(),
                1.0,
                0.6,
            )
            .unwrap()],
        ..Default::default()
    };
    gateway.set_vibe(Ok(EncodedVibePayload {
        model: ModelId::V45Full,
        params_sha256: params_sha256(1.0, None),
        encoding: "vector".into(),
    }));
    let mut after = opus_subscription();
    after["trainingStepsLeft"]["fixedTrainingStepsLeft"] = json!(9998);
    gateway.set_subscription(Ok(after));
    let first = core.estimate_cost(&recipe).unwrap().total_anlas;

    for cached in [false, true] {
        gateway.clear_calls();
        let controller = Mutex::new(Some(core.clone()));
        let core =
            core.clone()
                .with_event_sink(Arc::new(OnQueueUpdate(move |items: &[QueueItem]| {
                    if let Some(item) = items.iter().find(|item| {
                        item.status == QueueStatus::Running
                            && item.resolved.is_some()
                            && item.error.is_none()
                    }) {
                        let core = controller.lock().unwrap().take().unwrap();
                        core.cancel_queue_item(&item.id).unwrap();
                    }
                })));
        let price = core.estimate_cost(&recipe).unwrap();
        assert_eq!(price.total_anlas, if cached { first - 2 } else { first });
        core.enqueue_generation(recipe.clone(), 1, price.allow_paid_spend_token)
            .unwrap();
        core.wait_for_queue_idle().await;
        let last = core.list_queue().unwrap().pop().unwrap();
        assert_eq!(last.status, QueueStatus::Cancelled);
        assert!(last.archived_image_ids.is_empty());
        assert_eq!(core.account_state().unwrap().anlas_balance, 12498);
        if cached {
            assert!(gateway.calls().is_empty());
        } else {
            assert!(matches!(
                gateway.calls().as_slice(),
                [
                    GatewayCall::EncodeVibe { .. },
                    GatewayCall::FetchAccountState
                ]
            ));
        }
    }
}

#[tokio::test]
async fn uncertain_paid_vibe_is_not_implicitly_repeated_by_the_next_item() {
    let (core, gateway, _, _temp) = setup_studio().await;
    let vibe = core
        .prepare_vibe_from_image(
            STANDARD.encode(make_png(32, 32, [1, 2, 3, 255])),
            "Watercolor".into(),
            1.0,
            0.6,
        )
        .unwrap();
    let recipe = GenerationRecipe {
        model: ModelId::V45Full,
        vibes: vec![vibe],
        ..Default::default()
    };
    gateway.set_vibe(Err(StudioError::Network));
    let token = paid_confirmation(
        core.enqueue_generation(recipe.clone(), 2, None)
            .unwrap_err(),
    );
    core.enqueue_generation(recipe, 2, Some(token)).unwrap();
    core.wait_for_queue_idle().await;
    let queue = core.list_queue().unwrap();
    assert_eq!(queue[0].status, QueueStatus::MaybeProcessed);
    assert_eq!(queue[1].status, QueueStatus::Paused);
    assert_eq!(
        gateway
            .calls()
            .iter()
            .filter(|call| matches!(call, GatewayCall::EncodeVibe { .. }))
            .count(),
        1
    );
    assert!(matches!(
        core.resume_queue(None),
        Err(StudioError::MaybeProcessed(_))
    ));
    assert!(matches!(
        gateway.calls().as_slice(),
        [
            GatewayCall::FetchAccountState,
            GatewayCall::EncodeVibe { .. },
            GatewayCall::FetchAccountState
        ]
    ));
}

#[tokio::test]
async fn disconnected_archive_stops_before_spending_or_recreating_the_folder() {
    let (core, gateway, _, temp) = setup_studio().await;
    successful_image(&gateway);
    let archive = temp.path().join("archive");
    fs::remove_dir(&archive).unwrap();
    let recipe = GenerationRecipe {
        steps: 32,
        effort: EffortMode::High,
        ..Default::default()
    };
    let token = paid_confirmation(
        core.enqueue_generation(recipe.clone(), 2, None)
            .unwrap_err(),
    );
    core.enqueue_generation(recipe, 2, Some(token)).unwrap();
    core.wait_for_queue_idle().await;
    assert!(gateway.calls().is_empty());
    assert!(!archive.exists());
    assert!(core
        .list_queue()
        .unwrap()
        .iter()
        .all(|item| item.status == QueueStatus::Paused));
}

#[tokio::test]
async fn changing_credentials_invalidates_old_paid_confirmation() {
    let (core, gateway, _, _temp) = setup_studio().await;
    let recipe = GenerationRecipe {
        steps: 32,
        effort: EffortMode::High,
        ..Default::default()
    };
    let token = paid_confirmation(
        core.enqueue_generation(recipe.clone(), 1, None)
            .unwrap_err(),
    );
    core.save_api_token("pst-test-replacement-7654321").unwrap();
    core.refresh_account_state().await.unwrap();
    gateway.clear_calls();
    let new_token = paid_confirmation(
        core.enqueue_generation(recipe, 1, Some(token.clone()))
            .unwrap_err(),
    );
    assert_ne!(token, new_token);
    assert!(core.list_queue().unwrap().is_empty());
    assert!(gateway.calls().is_empty());
}

#[tokio::test]
async fn opus_zero_anlas_batch_expands_wildcards_streams_previews_and_archives_verbatim() {
    let (core, gateway, sink, _temp) = setup_studio().await;

    let snippet = core
        .upsert_snippet(Snippet {
            id: String::new(),
            name: "Lighting".into(),
            text: "cinematic lighting".into(),
        })
        .unwrap();
    core.upsert_wildcard(Wildcard {
        id: String::new(),
        name: "hair".into(),
        entries: vec![
            "silver hair".into(),
            "crimson hair".into(),
            "cobalt hair".into(),
            "emerald hair".into(),
            "golden hair".into(),
            "violet hair".into(),
            "obsidian hair".into(),
            "amber hair".into(),
        ],
    })
    .unwrap();

    let png_bytes = make_png(64, 64, [24, 160, 210, 255]);
    let preview_frame = DenoisingFrame {
        step: 1,
        total_steps: 23,
        image_base64: STANDARD.encode(&png_bytes),
    };
    gateway.set_generation(Ok((
        vec![preview_frame.clone()],
        GeneratedArtifact {
            images: vec![png_bytes.clone()],
        },
    )));

    let recipe = GenerationRecipe {
        prompt: "1girl, __hair__, ||smile|grin||".into(),
        snippet_ids: vec![snippet.id],
        ..Default::default()
    };

    let est = core.estimate_cost(&recipe).unwrap();
    assert_eq!(est.total_anlas, 0);
    assert!(est.allow_paid_spend_token.is_none());

    let queued = core.enqueue_generation(recipe, 6, None).unwrap();
    assert_eq!(queued.len(), 6);
    core.wait_for_queue_idle().await;

    let items = core.list_queue().unwrap();
    assert_eq!(items.len(), 6);
    // Each subsequent preflight covers the preceding image. Only one extra
    // account read is needed at the end of the whole batch.
    assert_eq!(
        gateway
            .calls()
            .iter()
            .filter(|call| matches!(call, GatewayCall::FetchAccountState))
            .count(),
        7
    );
    let mut resolved_prompts = HashSet::new();
    for item in &items {
        assert_eq!(item.status, QueueStatus::Completed);
        assert_eq!(item.archived_image_ids.len(), 1);
        let resolved = item.resolved.as_ref().expect("resolved prompt recorded");
        assert!(
            !resolved.prompt.contains("__hair__"),
            "wildcard must be expanded: {}",
            resolved.prompt
        );
        assert!(
            !resolved.prompt.contains("||"),
            "inline choice must be expanded: {}",
            resolved.prompt
        );
        assert!(
            resolved.prompt.contains("cinematic lighting"),
            "snippet text must be appended: {}",
            resolved.prompt
        );
        resolved_prompts.insert(resolved.prompt.clone());
    }
    assert!(
        resolved_prompts.len() >= 2,
        "expected distinct wildcard/choice draws across 6 runs, got {:?}",
        resolved_prompts
    );

    // Streaming previews and archive events were emitted.
    assert_eq!(sink.denoising_frames().len(), 6);
    assert_eq!(sink.denoising_frames()[0], preview_frame);
    assert_eq!(sink.archived_images().len(), 6);
    assert!(!sink.queue_updates().is_empty());

    // Archived PNGs are stored byte-for-byte on disk and indexed in SQLite.
    let archived = core
        .list_archived_images(None, None, None, false, 20, 0)
        .unwrap();
    assert_eq!(archived.len(), 6);
    for entry in &archived {
        assert_eq!(fs::read(&entry.path).unwrap(), png_bytes);
    }

    // Star toggle and reindex work through StudioCore (0 new when already indexed, +1 for an external PNG).
    let starred = core.toggle_archived_star(&archived[0].id, true).unwrap();
    assert!(starred.starred);
    let only_starred = core
        .list_archived_images(None, None, None, true, 20, 0)
        .unwrap();
    assert_eq!(only_starred.len(), 1);
    assert_eq!(core.reindex_archive().unwrap(), 0);
    let external_png = make_png_with_nai_comment(64, 64, "1girl, external reindex", 12345);
    fs::write(
        _temp.path().join("archive").join("external.png"),
        external_png,
    )
    .unwrap();
    assert_eq!(core.reindex_archive().unwrap(), 1);
}

#[tokio::test]
async fn guardrail_blocks_paid_spend_until_confirmed_with_matching_token() {
    let (core, gateway, sink, _temp) = setup_studio().await;

    let png_bytes = make_png(64, 64, [200, 90, 40, 255]);
    gateway.set_generation(Ok((
        vec![],
        GeneratedArtifact {
            images: vec![png_bytes],
        },
    )));

    // V5 High with 32 steps exceeds the 28-step Opus free ceiling -> paid Anlas cost.
    let paid_recipe = GenerationRecipe {
        prompt: "1girl, starry sky".into(),
        effort: EffortMode::High,
        steps: 32,
        ..Default::default()
    };

    let blocked = core.enqueue_generation(paid_recipe.clone(), 1, None);
    let estimate = match blocked {
        Err(StudioError::GuardrailConfirmationRequired(est)) => est,
        other => panic!("expected GuardrailConfirmationRequired, got {other:?}"),
    };
    assert!(estimate.total_anlas > 0);
    let token = estimate
        .allow_paid_spend_token
        .clone()
        .expect("confirmation token present");

    // Guardrail event emitted and ZERO gateway calls occurred.
    assert_eq!(sink.guardrails().len(), 1);
    assert!(gateway.calls().is_empty());

    // Wrong confirmation token is also rejected with zero gateway calls.
    let wrong = core.enqueue_generation(paid_recipe.clone(), 1, Some("wrong-token".into()));
    assert!(matches!(
        wrong,
        Err(StudioError::GuardrailConfirmationRequired(_))
    ));
    assert!(gateway.calls().is_empty());

    // Matching token allows execution and triggers best-effort post-spend account refresh.
    let queued = core
        .enqueue_generation(paid_recipe, 1, Some(token))
        .unwrap();
    assert_eq!(queued.len(), 1);
    core.wait_for_queue_idle().await;

    let items = core.list_queue().unwrap();
    assert_eq!(items[0].status, QueueStatus::Completed);
    let gen_calls = gateway
        .calls()
        .into_iter()
        .filter(|c| matches!(c, GatewayCall::GenerateImage { .. }))
        .count();
    let acct_calls = gateway
        .calls()
        .into_iter()
        .filter(|c| matches!(c, GatewayCall::FetchAccountState))
        .count();
    assert_eq!(gen_calls, 1);
    assert_eq!(acct_calls, 1);
}

#[tokio::test]
async fn v45_vibe_cache_encodes_once_and_reuses_sqlite_cache_across_batch() {
    let (core, gateway, _sink, _temp) = setup_studio().await;

    let vibe_source_png = make_png(32, 32, [10, 220, 120, 255]);
    let vibe = core
        .prepare_vibe_from_image(
            STANDARD.encode(&vibe_source_png),
            "Watercolor".into(),
            1.0,
            0.6,
        )
        .unwrap();
    assert!(vibe.encodings.is_empty());
    assert!(vibe
        .thumbnail
        .as_deref()
        .unwrap_or_default()
        .starts_with("data:image/"));

    let cached_vector = "VIBE_ENCODED_VECTOR_BASE64_PAYLOAD".to_owned();
    let p_sha = params_sha256(1.0, None);
    gateway.set_vibe(Ok(EncodedVibePayload {
        model: ModelId::V45Full,
        params_sha256: p_sha.clone(),
        encoding: cached_vector.clone(),
    }));
    let gen_png = make_png(64, 64, [15, 30, 60, 255]);
    gateway.set_generation(Ok((
        vec![],
        GeneratedArtifact {
            images: vec![gen_png],
        },
    )));

    let recipe = GenerationRecipe {
        model: ModelId::V45Full,
        prompt: "1girl, watercolor".into(),
        vibes: vec![vibe],
        ..Default::default()
    };

    // First batch of 3 items should charge 2 Anlas ONCE for the uncached Vibe.
    let err = core
        .enqueue_generation(recipe.clone(), 3, None)
        .unwrap_err();
    let est = match err {
        StudioError::GuardrailConfirmationRequired(est) => est,
        other => panic!("expected guardrail for uncached vibe, got {other:?}"),
    };
    assert_eq!(est.total_anlas, 2);

    core.enqueue_generation(recipe, 3, est.allow_paid_spend_token)
        .unwrap();
    core.wait_for_queue_idle().await;

    let items = core.list_queue().unwrap();
    assert_eq!(items.len(), 3);
    assert!(items.iter().all(|i| i.status == QueueStatus::Completed));

    let calls = gateway.calls();
    let vibe_calls: Vec<_> = calls
        .iter()
        .filter(|c| matches!(c, GatewayCall::EncodeVibe { .. }))
        .collect();
    let gen_calls: Vec<_> = calls
        .iter()
        .filter_map(|c| match c {
            GatewayCall::GenerateImage { request, .. } => Some(request),
            _ => None,
        })
        .collect();
    assert_eq!(
        vibe_calls.len(),
        1,
        "Vibe encoding must be called once and reused via SQLite SHA-256 cache"
    );
    assert_eq!(gen_calls.len(), 3);
    for req in gen_calls {
        assert_eq!(
            req["parameters"]["reference_image_multiple"][0],
            cached_vector
        );
    }

    // Preparing the same image again picks up the cached encoding from SQLite immediately -> 0 Anlas!
    let cached_vibe = core
        .prepare_vibe_from_image(
            STANDARD.encode(&vibe_source_png),
            "Watercolor Again".into(),
            1.0,
            0.6,
        )
        .unwrap();
    assert_eq!(cached_vibe.encodings.len(), 1);
    assert_eq!(cached_vibe.encodings[0].encoding, cached_vector);
    assert_eq!(cached_vibe.encodings[0].params_sha256, p_sha);
    let _ = image_sha256(&vibe_source_png);

    // Export and re-import round-trip through StudioCore.
    let exported = core
        .export_vibe_bundle(vec![cached_vibe.clone()], false)
        .unwrap();
    let reimported = core
        .import_vibe_file(
            STANDARD.encode(exported.as_bytes()),
            "watercolor.naiv4vibe".into(),
        )
        .unwrap();
    assert_eq!(reimported.len(), 1);
    assert_eq!(reimported[0].encodings[0].encoding, cached_vector);

    let cached_recipe = GenerationRecipe {
        model: ModelId::V45Full,
        vibes: vec![cached_vibe],
        ..Default::default()
    };
    let second_est = core.estimate_cost(&cached_recipe).unwrap();
    assert_eq!(second_est.total_anlas, 0);
}

#[tokio::test]
async fn rate_limit_retries_while_paid_5xx_and_network_halt_as_maybe_processed() {
    let (core, gateway, _sink, _temp) = setup_studio().await;

    let ok_png = make_png(64, 64, [90, 180, 90, 255]);
    // Item 1: 429 -> 429 -> Ok (3 gateway calls)
    gateway.push_generation(Err(StudioError::RateLimited));
    gateway.push_generation(Err(StudioError::RateLimited));
    gateway.push_generation(Ok((
        vec![],
        GeneratedArtifact {
            images: vec![ok_png],
        },
    )));
    // Item 2 (paid): HTTP 502 -> MUST NOT retry -> MaybeProcessed (1 gateway call)
    gateway.push_generation(Err(StudioError::HttpStatus(502)));
    // Item 3 (paid): Network drop -> MUST NOT retry -> MaybeProcessed (1 gateway call)
    gateway.push_generation(Err(StudioError::Network));

    let paid_recipe = GenerationRecipe {
        prompt: "1girl, rainy window".into(),
        effort: EffortMode::High,
        steps: 32,
        ..Default::default()
    };

    let est = match core.enqueue_generation(paid_recipe.clone(), 3, None) {
        Err(StudioError::GuardrailConfirmationRequired(est)) => est,
        other => panic!("expected guardrail, got {other:?}"),
    };
    core.enqueue_generation(paid_recipe, 3, est.allow_paid_spend_token)
        .unwrap();
    core.wait_for_queue_idle().await;

    let items = core.list_queue().unwrap();
    assert_eq!(items.len(), 3);
    assert_eq!(items[0].status, QueueStatus::Completed);
    assert_eq!(items[1].status, QueueStatus::MaybeProcessed);
    assert_eq!(items[2].status, QueueStatus::MaybeProcessed);

    let gen_call_count = gateway
        .calls()
        .into_iter()
        .filter(|c| matches!(c, GatewayCall::GenerateImage { .. }))
        .count();
    assert_eq!(
        gen_call_count, 5,
        "expected 3 calls for 429-retried item 1 + 1 call each for MaybeProcessed items 2 & 3"
    );
}

#[tokio::test]
async fn xy_sweep_2x2_locks_seed_archives_cells_and_composes_xy_grid() {
    let (core, gateway, sink, _temp) = setup_studio().await;

    let colors = [
        [220, 60, 60, 255],
        [60, 220, 60, 255],
        [60, 60, 220, 255],
        [220, 200, 60, 255],
    ];
    for color in colors {
        gateway.push_generation(Ok((
            vec![],
            GeneratedArtifact {
                images: vec![make_png(64, 64, color)],
            },
        )));
    }

    let base = GenerationRecipe {
        prompt: "1girl, sunset".into(),
        seed: None,
        ..Default::default()
    };

    let spec = XySweepSpec {
        recipe: base,
        x: XyAxis {
            parameter: XyParameter::Scale,
            values: vec!["4.5".into(), "6.0".into()],
        },
        y: Some(XyAxis {
            parameter: XyParameter::Steps,
            values: vec!["20".into(), "28".into()],
        }),
    };

    // Free Opus 2x2 sweep runs directly without guardrail block.
    let est = core.estimate_xy_cost(&spec).unwrap();
    assert_eq!(est.total_anlas, 0);

    let queued = core.enqueue_xy_sweep(spec, None).unwrap();
    assert_eq!(queued.len(), 4);
    let sweep_id = queued[0].sweep_id.clone().expect("sweep_id assigned");
    assert!(queued
        .iter()
        .all(|q| q.sweep_id.as_deref() == Some(sweep_id.as_str())));

    core.wait_for_queue_idle().await;

    let items = core.list_queue().unwrap();
    assert!(items.iter().all(|i| i.status == QueueStatus::Completed));

    // All 4 wire requests must carry the exact same locked seed.
    let seeds: HashSet<u64> = gateway
        .calls()
        .into_iter()
        .filter_map(|c| match c {
            GatewayCall::GenerateImage { request, .. } => request["parameters"]["seed"].as_u64(),
            _ => None,
        })
        .collect();
    assert_eq!(
        seeds.len(),
        1,
        "XY sweep must lock one seed across all cells"
    );

    // Archive holds 4 individual cells + 1 composite XY grid PNG tagged "xy-grid".
    let archived = core
        .list_archived_images(None, None, None, false, 20, 0)
        .unwrap();
    assert_eq!(archived.len(), 5);
    assert_eq!(sink.archived_images().len(), 5);

    let grids = core
        .list_archived_images(None, Some("xy-grid".into()), None, false, 10, 0)
        .unwrap();
    assert_eq!(grids.len(), 1);
    let grid_bytes = fs::read(&grids[0].path).unwrap();
    let grid_img = image::load_from_memory(&grid_bytes).unwrap();
    assert!(
        grid_img.width() > 128 && grid_img.height() > 128,
        "composite 2x2 grid must be larger than 2x2 64px cells + axis headers"
    );

    // Also verify paid XY sweep guardrail token determinism when `spec.recipe.seed` is None.
    let paid_base = GenerationRecipe {
        prompt: "1girl, neon".into(),
        seed: None,
        effort: EffortMode::High,
        steps: 32,
        ..Default::default()
    };
    let paid_spec = XySweepSpec {
        recipe: paid_base,
        x: XyAxis {
            parameter: XyParameter::Scale,
            values: vec!["5.0".into(), "6.0".into()],
        },
        y: None,
    };
    let est_before = core.estimate_xy_cost(&paid_spec).unwrap();
    assert!(est_before.total_anlas > 0);
    let token = est_before
        .allow_paid_spend_token
        .clone()
        .expect("token present");
    gateway.set_generation(Ok((
        vec![],
        GeneratedArtifact {
            images: vec![make_png(64, 64, [100, 100, 100, 255])],
        },
    )));
    let paid_items = core.enqueue_xy_sweep(paid_spec, Some(token)).unwrap();
    assert_eq!(paid_items.len(), 2);
    core.wait_for_queue_idle().await;
}

#[tokio::test]
async fn read_archived_image_data_url_serves_indexed_png_and_rejects_unknown_id() {
    let (core, gateway, _sink, _temp) = setup_studio().await;
    let png = make_png(32, 32, [12, 34, 56, 255]);
    gateway.set_generation(Ok((
        vec![],
        GeneratedArtifact {
            images: vec![png.clone()],
        },
    )));

    core.enqueue_generation(GenerationRecipe::default(), 1, None)
        .unwrap();
    core.wait_for_queue_idle().await;

    let archived = core
        .list_archived_images(None, None, None, false, 10, 0)
        .unwrap();
    assert_eq!(archived.len(), 1);

    let data_url = core.read_archived_image_data_url(&archived[0].id).unwrap();
    let encoded = data_url
        .strip_prefix("data:image/png;base64,")
        .expect("png data url prefix");
    assert_eq!(STANDARD.decode(encoded).unwrap(), png);

    assert!(matches!(
        core.read_archived_image_data_url("unknown-id"),
        Err(StudioError::NotFound(_))
    ));
    assert!(matches!(
        core.read_archived_image_data_url("/etc/passwd"),
        Err(StudioError::NotFound(_))
    ));
}

#[tokio::test]
async fn crash_recovery_pause_resume_cancel_tags_library_and_reverse_import() {
    let temp = TempDir::new().unwrap();
    let db_path = temp.path().join("crash.sqlite");
    let db = StudioDb::open(&db_path).unwrap();

    // Seed two stale `Running` items simulating a crash: 1 paid, 1 free.
    let stale_paid = QueueItem {
        id: "stale-paid".into(),
        recipe: GenerationRecipe::default(),
        resolved: None,
        status: QueueStatus::Running,
        estimated_anlas: 5,
        error: None,
        sweep_id: None,
        archived_image_ids: vec![],
        created_at: 1,
    };
    let stale_free = QueueItem {
        id: "stale-free".into(),
        recipe: GenerationRecipe::default(),
        resolved: None,
        status: QueueStatus::Running,
        estimated_anlas: 0,
        error: None,
        sweep_id: None,
        archived_image_ids: vec![],
        created_at: 2,
    };
    let unsent = QueueItem {
        id: "stale-pending".into(),
        status: QueueStatus::Pending,
        ..stale_paid.clone()
    };
    store::insert_queue_items(&db, &[stale_paid, stale_free, unsent]).unwrap();
    drop(db);

    // Reopen DB inside StudioCore: paid Running -> MaybeProcessed, free Running -> Paused.
    let db2 = StudioDb::open(&db_path).unwrap();
    let vault = Arc::new(MemoryCredentialVault::default());
    let gateway = Arc::new(FakeNovelAiGateway::default());
    gateway.set_subscription(Ok(opus_subscription()));
    let core = StudioCore::new(db2, vault, gateway.clone())
        .unwrap()
        .with_default_archive_dir(temp.path().join("archive"));
    core.save_api_token(TEST_TOKEN).unwrap();
    core.refresh_account_state().await.unwrap();

    let recovered = core.list_queue().unwrap();
    assert_eq!(recovered.len(), 3);
    assert_eq!(recovered[0].status, QueueStatus::MaybeProcessed);
    assert_eq!(recovered[1].status, QueueStatus::Paused);
    assert_eq!(recovered[2].status, QueueStatus::Paused);
    core.cancel_queue_item("stale-pending").unwrap();

    // Cancel and clear_finished_queue (`MaybeProcessed` is retained for user inspection).
    core.cancel_queue_item("stale-free").unwrap();
    let after_clear = core.clear_finished_queue().unwrap();
    assert_eq!(after_clear.len(), 1);
    assert_eq!(after_clear[0].id, "stale-paid");
    core.remove_queue_item("stale-paid").unwrap();
    assert!(core.list_queue().unwrap().is_empty());

    // InsufficientAnlas fails item 1 and pauses remaining batch items.
    gateway.push_generation(Err(StudioError::InsufficientAnlas));
    gateway.push_generation(Ok((
        vec![],
        GeneratedArtifact {
            images: vec![make_png(32, 32, [0, 0, 0, 255])],
        },
    )));
    core.enqueue_generation(GenerationRecipe::default(), 2, None)
        .unwrap();
    core.wait_for_queue_idle().await;
    let items = core.list_queue().unwrap();
    assert_eq!(items[0].status, QueueStatus::Failed);
    assert_eq!(items[1].status, QueueStatus::Paused);

    // Resuming runs the paused 0-Anlas item cleanly.
    core.resume_queue(None).unwrap();
    core.wait_for_queue_idle().await;
    let resumed = core.list_queue().unwrap();
    assert_eq!(resumed[1].status, QueueStatus::Completed);

    // Character card CRUD, bilingual tags (offline + online merge + fallback), weight adjust.
    let card = core
        .upsert_character_card(CharacterCard {
            id: String::new(),
            name: "Rei".into(),
            character: CharacterPrompt {
                prompt: "girl, silver hair".into(),
                source_card: None,
                outfit: None,
                uc: "hat".into(),
                position: Some(CharacterPosition { x: 0.3, y: 0.5 }),
                enabled: true,
            },
            precise_references: vec![],
            vibes: vec![],
        })
        .unwrap();
    assert_eq!(core.list_character_cards().unwrap().len(), 1);
    core.delete_character_card(&card.id).unwrap();
    assert!(core.list_character_cards().unwrap().is_empty());

    gateway.set_tags(Ok(vec![TagSuggestion {
        tag: "grey_hair_online".into(),
        aliases: vec![],
        count: 9000,
        confidence: 0.99,
    }]));
    let merged = core
        .suggest_tags("grey hair", ModelId::V5Full, false, true)
        .await
        .unwrap();
    assert!(merged.iter().any(|t| t.tag == "grey_hair"));
    assert!(merged.iter().any(|t| t.tag == "grey_hair_online"));

    // Online error falls back cleanly to offline Chinese bilingual suggestions.
    gateway.set_tags(Err(StudioError::Network));
    let cn_fallback = core
        .suggest_tags("银发", ModelId::V5Full, false, true)
        .await
        .unwrap();
    assert!(cn_fallback.iter().any(|t| t.tag == "grey_hair"));

    let weighted = core.adjust_tag_weight("1girl, silver hair", 7, 18, 0.05);
    assert_eq!(weighted.prompt, "1girl, 1.05::silver hair::");

    // Reverse metadata import from PNG tEXt chunk through StudioCore.
    let annotated_png = make_png_with_nai_comment(64, 64, "1girl, moonlit lake", 777_888);
    let imported = core
        .reverse_import_image(STANDARD.encode(&annotated_png))
        .unwrap();
    assert_eq!(imported.recipe.model, ModelId::V45Full);
    assert_eq!(imported.recipe.seed, Some(777_888));
    assert!(imported.recipe.prompt.contains("moonlit lake"));

    // Verify HttpNovelAiGateway validates token before touching the network.
    let http_gw = HttpNovelAiGateway::new().unwrap();
    assert!(matches!(
        http_gw
            .suggest_tags("bad-token", ModelId::V5Full, false, "1girl")
            .await,
        Err(StudioError::InvalidToken)
    ));
}
