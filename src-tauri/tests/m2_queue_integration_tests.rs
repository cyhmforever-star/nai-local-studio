use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageBuffer, ImageFormat, Rgba};
use nai_studio::{
    db::StudioDb,
    domain::{
        CharacterCard, CharacterPosition, CharacterPrompt, DenoisingFrame, EffortMode,
        EncodedVibePayload, GeneratedArtifact, GenerationRecipe, ModelId, QueueItem, QueueStatus,
        Snippet, StudioSettings, TagSuggestion, Wildcard, XyAxis, XyParameter, XySweepSpec,
    },
    error::StudioError,
    gateway::{FakeNovelAiGateway, GatewayCall, HttpNovelAiGateway, NovelAiGateway},
    queue::{store, RecordingEventSink},
    studio::StudioCore,
    vault::MemoryCredentialVault,
    vibe::{image_sha256, params_sha256},
};
use serde_json::json;
use std::{collections::HashSet, fs, io::Cursor, sync::Arc, time::Duration};
use tempfile::TempDir;

const TEST_TOKEN: &str = "pst-test-m2-queue-token-9876543210";

fn opus_subscription() -> serde_json::Value {
    json!({
        "tier": 3,
        "active": true,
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
    store::insert_queue_items(&db, &[stale_paid, stale_free]).unwrap();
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
    assert_eq!(recovered.len(), 2);
    assert_eq!(recovered[0].status, QueueStatus::MaybeProcessed);
    assert_eq!(recovered[1].status, QueueStatus::Paused);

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
